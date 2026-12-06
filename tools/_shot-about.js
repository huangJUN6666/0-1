const puppeteer = require('puppeteer');
const path = require('path');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000, defaultViewport: { width: 1440, height: 900 } });
  const p = await b.newPage();
  await p.goto('http://127.0.0.1:5173/?t=' + Date.now() + '#settings=about', { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  await p.evaluate(() => { const b = document.getElementById('introSkip'); if (b) b.click(); });
  await sleep(1200);
  await p.evaluate(() => { const b = document.getElementById('discOk'); if (b) b.click(); });
  await sleep(1000);
  await p.evaluate(() => { const b = document.getElementById('gdClose'); if (b) b.click(); });
  await sleep(500);
  await p.evaluate(() => { const b = document.getElementById('btnSettings'); if (b) b.click(); });
  await sleep(700);
  await p.evaluate(() => { const b = document.querySelector('[data-sec="about"]'); if (b) b.click(); });
  await sleep(900);
  const txt = await p.evaluate(() => {
    const el = [...document.querySelectorAll('p')].find(x => x.textContent.includes('喝杯咖啡'));
    return el ? el.textContent.trim() : 'NOT FOUND';
  });
  console.log('文案:', txt);
  const el = await p.evaluateHandle(() => document.querySelector('.tip-box') || document.body);
  await el.asElement().screenshot({ path: path.join(__dirname, '_about-new.png') }).catch(async () => {
    await p.screenshot({ path: path.join(__dirname, '_about-new.png') });
  });
  await b.close();
  console.log('截图完成');
})().catch(e => { console.error(e.message); process.exit(1); });
