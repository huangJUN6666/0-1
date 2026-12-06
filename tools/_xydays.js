const puppeteer = require('puppeteer-core');
const path = require('path');
const EDGE = 'C://Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = process.argv[2] || '5220';
(async () => {
  const b = await puppeteer.launch({ executablePath: EDGE, headless: 'new', protocolTimeout: 900000, args: ['--no-sandbox','--disable-gpu'], defaultViewport: { width: 1440, height: 900 } });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 160)); });
  await p.goto('http://127.0.0.1:' + PORT + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(2600);
  await p.evaluate(() => { const b = document.getElementById('introSkip'); if (b) b.click(); });
  await sleep(1400);
  await p.evaluate(() => { const box = document.getElementById('discBody'); if (box) { box.scrollTop = box.scrollHeight; box.dispatchEvent(new Event('scroll', { bubbles: true })); } });
  await sleep(700);
  await p.evaluate(() => { const b = document.getElementById('discOk'); if (b && !b.disabled) b.click(); });
  await sleep(1200);
  await p.evaluate(() => { const b = document.getElementById('gdClose'); if (b) b.click(); });
  await sleep(1200);

  await p.evaluate(() => { const b = document.getElementById('xyBtn'); if (b && !b.classList.contains('on')) b.click(); else if (typeof xyRun === 'function') xyRun(); });
  for (let i = 0; i < 20; i++) { await sleep(1500); const n = await p.evaluate(() => document.querySelectorAll('[data-xydays]').length); if (n) break; }

  const snap = async () => p.evaluate(() => {
    const chips = [...document.querySelectorAll('[data-xydays]')].map(x => x.dataset.xydays + (x.classList.contains('on') ? '*' : ''));
    const sz = (document.querySelector('#xySz') || {}).textContent || '';
    return { chips: chips.join(' '), rows: document.querySelectorAll('#xyBody .xy-row').length,
             head: sz.replace(/\s+/g, ' ').trim().slice(0, 70) };
  });
  console.log('实时 初始:', JSON.stringify(await snap()));
  for (const n of ['3', '5', '1']) {
    await p.evaluate(n => { const el = document.querySelector('[data-xydays="' + n + '"]'); if (el) el.click(); }, n);
    await sleep(2200);
    console.log('实时 点 ' + n + '天 →', JSON.stringify(await snap()));
  }

  /* 点一行，看右侧个股面板是否跟过去 */
  const pick = await p.evaluate(() => {
    const row = document.querySelector('#xyBody .xy-row');
    if (!row) return null;
    const code = row.dataset.code, name = row.querySelector('.nm b').textContent;
    row.click();
    return { code, name };
  });
  await sleep(1200);
  const detail = await p.evaluate(() => {
    const d = document.querySelector('#detail');
    if (!d) return 'no-detail';
    return { hidden: d.hidden, w: Math.round(d.getBoundingClientRect().width), text: d.textContent.replace(/\s+/g, ' ').trim().slice(0, 80),
             onRow: (document.querySelector('#xyBody .xy-row.on') || {}).dataset };
  });
  console.log('点行:', JSON.stringify(pick), '→ 右栏:', JSON.stringify(detail));

  /* 回看模式 */
  const dates = await p.evaluate(() => [...document.querySelectorAll('#xyHdate [data-xyd]')].map(x => x.dataset.xyd).filter(Boolean));
  console.log('日期条:', JSON.stringify(dates.slice(0, 4)));
  const d = dates[0];
  if (d) {
    await p.evaluate(d => { const el = document.querySelector('#xyHdate [data-xyd="' + d + '"]'); if (el) el.click(); }, d);
    await sleep(3500);
    console.log('回看 ' + d + ' 初始:', JSON.stringify(await snap()));
    for (const n of ['3', '5', '1']) {
      await p.evaluate(n => { const el = document.querySelector('[data-xydays="' + n + '"]'); if (el) el.click(); }, n);
      await sleep(2500);
      console.log('回看 点 ' + n + '天 →', JSON.stringify(await snap()));
    }
    const el = await p.$('#xy');
    if (el) await el.screenshot({ path: path.join(__dirname, '..', 'preview', '_xy-days.png') });
  }
  console.log('报错:', errs.length ? errs.slice(0, 6).join(' | ') : '无');
  await b.close();
})().catch(e => { console.error(e.message); process.exit(1); });
