/* 玄学面板其它路径的回归：回看中换体系、数一/数二详情里点合参、关掉再开
 * 用法：PORT=5399 node server.js ；node tools/xy-misc.js */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 900000, defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true } });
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

  const st = () => p.evaluate(() => ({ view: XY.view, sys: XY.sys, hdate: XY.hdate, replay: XY.replay,
    rows: XY.rows.length, dirty: XY.sysDirty,
    shown: document.querySelectorAll('#xyBody .xy-row').length,
    body: (document.querySelector('#xyBody') || {}).textContent.replace(/\s+/g, ' ').slice(0, 40) }));

  /* ① 回看里换体系 */
  const d = await p.evaluate(() => { const el = document.querySelector('#xyHdate [data-xyd]'); return el ? el.dataset.xyd : ''; });
  console.log('回看日期 =', d);
  if (d) {
    await p.evaluate(d => document.querySelector('#xyHdate [data-xyd="' + d + '"]').click(), d);
    await sleep(3500);
    console.log('回看初始 =', JSON.stringify(await st()));
    await p.evaluate(() => document.querySelector('[data-xysys="mei"]').click());
    await sleep(3500);
    console.log('回看换梅花 =', JSON.stringify(await st()));
    /* 回到今天 */
    await p.evaluate(() => { const t = document.querySelector('#xyHdate [data-xyd=""]'); if (t) t.click(); });
    await sleep(3500);
    console.log('回今天 =', JSON.stringify(await st()));
  }

  /* ② 数二详情里点合参（应退回榜单重算，不崩） */
  await p.evaluate(() => document.querySelector('[data-xysys="trend"]').click());
  await sleep(7000);
  console.log('数二 =', JSON.stringify(await st()));
  const r1 = await p.evaluate(() => {
    const r = document.querySelector('#xyBody .xy-row');
    if (!r) return null;
    const b = r.getBoundingClientRect();
    return { cx: Math.round(b.left + 40), cy: Math.round(b.top + b.height / 2) };
  });
  if (r1) {
    await p.evaluate(() => document.querySelector('[data-xysys="trend"]').click());  /* 先关掉数二 */
    await sleep(2500);
  }
  /* ③ 关掉面板再开（缓存路径） */
  await p.evaluate(() => document.querySelector('#xyClose').click());
  await sleep(600);
  const closed = await p.evaluate(() => ({ open: XY.open, hidden: document.querySelector('#xy').hidden }));
  await p.evaluate(() => document.querySelector('#topXy').click());
  await sleep(2500);
  console.log('关→开 =', JSON.stringify(closed), '→', JSON.stringify(await st()));

  console.log('ERRORS:', errs.length ? errs.slice(0, 5).join(' | ') : 'none');
  await b.close();
})().catch(e => { console.error(e.stack); process.exit(1); });
