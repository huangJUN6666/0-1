/* 表头穿模取证：滚到中间，放大截表头那一条
 * 用法：PORT=5399 node server.js ；node tools/xy-bleed.js [shu|trend|liu] */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const MODE = process.argv[2] || 'liu';

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 900000, defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } });
  const p = await b.newPage();
  await p.evaluateOnNewDocument(base => {
    localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
    localStorage.setItem('alpha.proxy', base);
    localStorage.setItem('alpha.guided', '1');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});
  await p.evaluate(() => { document.querySelector('#topXy').click(); });
  await sleep(3000);
  if (MODE !== 'liu') { await p.evaluate(m => xyPickSys(m), MODE); await sleep(6000); }

  const geo = await p.evaluate(() => {
    const body = document.querySelector('#xyBody');
    body.scrollTop = 300;
    const head = document.querySelector('#xyBody .xy-head');
    const r = head.getBoundingClientRect();
    const br = body.getBoundingClientRect();
    return { headTop: Math.round(r.top), headH: Math.round(r.height), bodyTop: Math.round(br.top), bodyH: Math.round(br.height) };
  });
  console.log('几何 =', JSON.stringify(geo));
  await sleep(400);
  await p.screenshot({ path: path.join(__dirname, '_xy-bleed-' + MODE + '.png'),
    clip: { x: 0, y: Math.max(0, geo.headTop - 26), width: 390, height: geo.headH + 52 } });
  await b.close();
})().catch(e => { console.error(e.stack); process.exit(1); });
