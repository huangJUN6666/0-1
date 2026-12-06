const puppeteer = require('puppeteer-core');
const path = require('path');
const EDGE = 'C://Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', protocolTimeout: 900000, args: ['--no-sandbox','--disable-gpu'], defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
  const p = await b.newPage();
  p.on('pageerror', e => console.log('PAGEERR', e.message));
  await p.goto('http://127.0.0.1:5220/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(2600);
  await p.evaluate(() => { const b = document.getElementById('introSkip'); if (b) b.click(); });
  await sleep(1400);
  await p.evaluate(() => { const box = document.getElementById('discBody'); if (box) { box.scrollTop = box.scrollHeight; box.dispatchEvent(new Event('scroll', { bubbles: true })); } });
  await sleep(700);
  await p.evaluate(() => { const b = document.getElementById('discOk'); if (b && !b.disabled) b.click(); });
  await sleep(1200);
  await p.evaluate(() => { const b = document.getElementById('gdClose'); if (b) b.click(); });
  await sleep(1200);
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    const n = await p.evaluate(() => (typeof UNIVERSE !== 'undefined' ? UNIVERSE.length : 0));
    if (n > 3000) break;
  }
  await p.evaluate(() => { const b = document.getElementById('xyBtn'); if (b) b.click(); });
  for (let i = 0; i < 40; i++) {
    await sleep(1500);
    const ok = await p.evaluate(() => document.querySelectorAll('#xyBody .xy-row').length);
    if (ok > 5) break;
    if (i === 6) await p.evaluate(() => { const el = document.querySelector('[data-xyp="0"]'); if (el) el.click(); });
  }
  const target = await p.evaluate(() => {
    const rows = [...document.querySelectorAll('#xyBody .xy-row')];
    const t = rows.find(r => (r.querySelector('.nm b') || {}).textContent === '中成股份') || rows[1];
    return t ? t.dataset.code : null;
  });
  console.log('target', target);

  /* 单击 */
  const rows1 = await p.$$('#xyBody .xy-row');
  const idx = await p.evaluate(() => {
    const rows = [...document.querySelectorAll('#xyBody .xy-row')];
    const t = rows.find(r => (r.querySelector('.nm b') || {}).textContent === '中成股份') || rows[1];
    return rows.indexOf(t);
  });
  await rows1[idx].click();
  await sleep(1200);
  const one = await p.evaluate(() => ({
    inDetail: !!document.querySelector('#xyBack'),
    detailName: (document.querySelector('#detail .d-name') || {}).textContent,
    onRow: (document.querySelector('#xyBody .xy-row.on .nm') || {}).textContent
  }));
  console.log('single-click', JSON.stringify(one));

  /* 手动派发 dblclick，确认监听是否挂上 */
  await p.evaluate(() => { const rows = document.querySelectorAll('#xyBody .xy-row'); rows[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  await sleep(1200);
  console.log('dispatch-dblclick', JSON.stringify(await p.evaluate(() => ({ inDetail: !!document.querySelector('#xyBack') }))));
  await p.evaluate(() => { const b = document.querySelector('#xyBack'); if (b) b.click(); });
  await sleep(800);
  /* 双击 */
  const box2 = await (await p.$$('#xyBody .xy-row'))[idx].boundingBox();
  await p.mouse.click(box2.x + 40, box2.y + 8);
  await p.mouse.click(box2.x + 40, box2.y + 8);
  await sleep(1500);
  const two = await p.evaluate(() => ({
    inDetail: !!document.querySelector('#xyBack'),
    head: ((document.querySelector('#xyBody .xy-sec-h') || {}).textContent || '') .slice(0, 60),
    sel: (() => { try { return XY.sel ? XY.sel.s.code : null; } catch (e) { return 'err'; } })()
  }));
  console.log('double-click', JSON.stringify(two));
  await p.screenshot({ path: path.join(__dirname, '..', 'preview', '_xydbl.png') });

  /* 返回排名，再确认提示文案 */
  await p.evaluate(() => { const b = document.querySelector('#xyBack'); if (b) b.click(); });
  await sleep(900);
  const back = await p.evaluate(() => ({
    list: !document.querySelector('#xyBack'),
    foot: ([...document.querySelectorAll('#xyBody .xy-loading')].pop() || {}).textContent
  }));
  console.log('back', JSON.stringify(back));
  await b.close();
  console.log('ok');
})().catch(e => { console.error(e.message); process.exit(1); });
