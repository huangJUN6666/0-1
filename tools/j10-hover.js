/* 桌面端快讯条：鼠标移上去要自动展开，移开要收起（这次改 CSS 后别把电脑端弄坏）
 * 用法：PORT=5399 node server.js  →  node tools/j10-hover.js
 */
const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

const st = p => p.evaluate(() => {
  const bar = document.querySelector('#j10Bar');
  const cs = getComputedStyle(document.querySelector('#j10Pop'));
  return { open: bar.classList.contains('open'), hover: bar.matches(':hover'),
    vis: cs.visibility, hoverMQ: matchMedia('(hover:hover) and (pointer:fine)').matches };
});

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000,
    defaultViewport: { width: 1440, height: 900, isMobile: false, hasTouch: false },
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    localStorage.setItem('alpha.guided', '1');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await gate(p);
  await p.waitForFunction('document.querySelector("#j10Bar") && !document.querySelector("#j10Bar").hidden', { timeout: 60000 }).catch(() => {});
  await sleep(600);

  console.log('初始 =', JSON.stringify(await st(p)));
  const box = await p.evaluate(() => {
    const r = document.querySelector('#j10Bar').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await p.mouse.move(box.x, box.y);
  await sleep(500);
  console.log('鼠标移上去 =', JSON.stringify(await st(p)));

  await p.mouse.move(box.x + 200, 700);
  await sleep(500);
  console.log('鼠标移开 =', JSON.stringify(await st(p)));

  // 桌面点一下应该钉住（点外面再收）
  await p.mouse.click(box.x, box.y);
  await sleep(300);
  await p.mouse.move(box.x + 200, 700);
  await sleep(500);
  console.log('点击钉住后移开 =', JSON.stringify(await st(p)));
  await p.mouse.click(box.x + 200, 700);
  await sleep(400);
  console.log('点外面 =', JSON.stringify(await st(p)));

  console.log('ERRORS:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})();
