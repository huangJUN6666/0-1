/* 快讯面板（市场快讯）手机端几何核查
 * 关注三件事：
 *   1) 面板盒子（.j10-pop）有没有把内容裁住 —— 不裁就会糊到下面的股票列表上
 *   2) 滚动条到底落在谁身上（应该是 .j10-pop-body，不是整页）
 *   3) 面板底边有没有压到手机底栏 / 悬浮球
 * 用法：PORT=5399 node server.js  然后  node tools/j10-check.js
 *      换端口：PP_BASE=http://127.0.0.1:xxxx
 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000,
    defaultViewport: { width: +(process.env.W || 390), height: +(process.env.H || 844), isMobile: +(process.env.W||390) < 700, hasTouch: true },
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
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});

  // 点顶部快讯条打开面板
  await p.evaluate(() => {
    const bar = document.querySelector('.j10');
    if (bar) bar.click();
  });
  await sleep(1200);

  const r1 = await p.evaluate(() => {
    const pop = document.querySelector('#j10Pop');
    const cols = document.querySelector('#j10Cols');
    const body = document.querySelector('#j10List');
    const ft = document.querySelector('.j10-pop-ft');
    const tabs = document.querySelector('#j10Tabs');
    const box = e => {
      if (!e) return null;
      const cs = getComputedStyle(e);
      const b = e.getBoundingClientRect();
      return {
        top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height),
        ch: e.clientHeight, sh: e.scrollHeight,
        ovf: cs.overflowY, disp: cs.display, flex: cs.flex,
        rows: cs.gridTemplateRows, minH: cs.minHeight,
      };
    };
    const items = document.querySelectorAll('#j10List .j10-item');
    const last = items[items.length - 1];
    return {
      open: pop ? pop.classList.contains('open') || getComputedStyle(pop).visibility === 'visible' : null,
      pop: box(pop), cols: box(cols), body: box(body), ft: box(ft), tabs: box(tabs),
      items: items.length,
      lastItemBottom: last ? Math.round(last.getBoundingClientRect().bottom) : null,
      popBottom: pop ? Math.round(pop.getBoundingClientRect().bottom) : null,
      viewH: innerHeight,
    };
  });
  console.log('=== 修前 ===');
  console.log(JSON.stringify(r1, null, 1));

  await p.screenshot({ path: path.join(__dirname, '_j10-' + (process.env.W||390) + 'x' + (process.env.H||844) + '.png') });

  // 试试能不能滚
  const scroll = await p.evaluate(() => {
    const body = document.querySelector('#j10List');
    const before = body.scrollTop;
    body.scrollTop = 300;
    return { before, after: body.scrollTop, canScroll: body.scrollHeight > body.clientHeight };
  });
  console.log('scroll =', JSON.stringify(scroll));

  // 切到财联社
  const cls = await p.evaluate(() => {
    const btn = document.querySelector('#j10Tabs button[data-jtab="cls"]');
    if (!btn) return 'no-tab';
    btn.click();
    return 'clicked';
  });
  await sleep(700);
  const r2 = await p.evaluate(() => {
    const c = document.querySelector('#j10List2');
    const vis = document.querySelector('.j10-col[data-jcol="cls"]');
    const pop = document.querySelector('#j10Pop');
    return { items: document.querySelectorAll('#j10List2 .j10-item').length,
      colShown: vis ? getComputedStyle(vis).display : null,
      ch: c ? c.clientHeight : null, sh: c ? c.scrollHeight : null,
      popBottom: Math.round(pop.getBoundingClientRect().bottom),
      popOverflow: getComputedStyle(pop).overflowY };
  });
  console.log('clsTab =', cls, JSON.stringify(r2));
  await p.screenshot({ path: path.join(__dirname, '_j10-' + (process.env.W||390) + 'x' + (process.env.H||844) + '-cls.png') });

  // 关闭
  const closed = await p.evaluate(() => {
    const x = document.querySelector('#j10Pop .j10-x');
    if (x) { x.click(); return 'clicked-x'; }
    return 'no-x';
  });
  await sleep(500);
  const afterClose = await p.evaluate(() => {
    const pop = document.querySelector('#j10Pop');
    return getComputedStyle(pop).visibility;
  });
  console.log('close =', closed, 'visibilityAfter =', afterClose);
  console.log('ERRORS:', errs.length ? errs.join(' | ') : 'none');

  await b.close();
})();
