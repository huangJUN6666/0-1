/* 桌面端回归：合参三颗 + 日卡片在 1440×900 下不能乱
 * 用法：PORT=5399 node server.js ；node tools/xy-desk.js */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 900000, defaultViewport: { width: 1440, height: 900 } });
  const p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.evaluateOnNewDocument(base => {
    localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
    localStorage.setItem('alpha.proxy', base);
    localStorage.setItem('alpha.guided', '1');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});
  await p.evaluate(() => { document.querySelector('#topXy').click(); });
  for (let i = 0; i < 30; i++) { await sleep(700); if (await p.evaluate(() => document.querySelectorAll('#xyBody .xy-row').length)) break; }

  /* 双击首行进详情 */
  const row = await p.$('#xyBody .xy-row');
  const box = await row.boundingBox();
  await p.mouse.click(box.x + 40, box.y + box.height / 2);
  await sleep(120);
  await p.mouse.click(box.x + 40, box.y + box.height / 2);
  await sleep(900);
  console.log('详情 =', JSON.stringify(await p.evaluate(() => ({ view: XY.view, sys: XY.sys, code: XY.sel && XY.sel.s.code }))));

  console.log('合参行 =', JSON.stringify(await p.evaluate(() => {
    const box = document.querySelector('#xyBody .hc-r');
    const br = box.getBoundingClientRect();
    return { right: Math.round(br.right), jc: getComputedStyle(box).justifyContent, ml: getComputedStyle(box).marginLeft,
      kids: [...box.children].map(k => { const r = k.getBoundingClientRect(); return { sys: k.dataset.hcsys, w: Math.round(r.width), fs: getComputedStyle(k).fontSize }; }) };
  })));
  console.log('日卡 =', JSON.stringify(await p.evaluate(() => {
    const g = document.querySelector('#xyBody .xy-days');
    return { cols: getComputedStyle(g).gridTemplateColumns, n: g.children.length,
      h: Math.round(g.getBoundingClientRect().height) };
  })));
  await p.screenshot({ path: path.join(__dirname, '_xy-desk-detail.png') });

  /* 点第二颗（周易）看看换不换、点 D3 看滚不滚 */
  await p.evaluate(() => document.querySelector('#xyBody [data-hcsys="zhou"]').click());
  await sleep(800);
  console.log('点周易 =', JSON.stringify(await p.evaluate(() => ({ view: XY.view, sys: XY.sys, dirty: XY.sysDirty }))));
  await p.evaluate(() => { const b = document.querySelector('#xyBody'); b.scrollTop = 0; });
  await p.evaluate(() => document.querySelector('#xyBody [data-xydc="2"]').click());
  await sleep(500);
  console.log('点D3 =', JSON.stringify(await p.evaluate(() => {
    const body = document.querySelector('#xyBody');
    const sec = body.querySelector('.xy-sec[data-xydi="2"]');
    return { scrollTop: Math.round(body.scrollTop), on: [...document.querySelectorAll('#xyBody .xy-day.on')].map(x => x.dataset.xydc),
      secTop: Math.round(sec.getBoundingClientRect().top), bodyTop: Math.round(body.getBoundingClientRect().top) };
  })));
  console.log('ERRORS:', errs.length ? errs.slice(0, 4).join(' | ') : 'none');
  await b.close();
})().catch(e => { console.error(e.stack); process.exit(1); });
