const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';   /* 端口变了就 PP_BASE=... 跑 */

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 600000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n')));
  p.on('console', m => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text().slice(0, 160)); });

  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
  }, BASE);

  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  console.log('gate:', JSON.stringify(await gate(p)));

  await p.waitForFunction('typeof UNIVERSE !== "undefined" && UNIVERSE.length > 1000', { timeout: 120000 })
    .catch(() => console.log('!! 等行情超时'));
  console.log('UNIVERSE =', await p.evaluate(() => (typeof UNIVERSE === 'undefined' ? 'undef' : UNIVERSE.length)));

  await p.click('[data-view="paper"]');
  await sleep(600);
  console.log('VIEW =', await p.evaluate(() => VIEW), '| cards =', await p.evaluate(() => document.querySelectorAll('#ppCards .pp-card').length));
  await p.screenshot({ path: path.join(__dirname, '_pp-empty.png') });

  const code = '000001';
  await p.click('#ppCode');
  await p.type('#ppCode', code, { delay: 20 });
  await p.click('#ppLots button[data-lot="half"]');
  await sleep(250);
  console.log('quote =', await p.evaluate(() => document.getElementById('ppQuote').textContent.trim()));
  console.log('qty   =', await p.evaluate(() => document.getElementById('ppQty').value));
  console.log('est   =', await p.evaluate(() => document.getElementById('ppEst').textContent.replace(/\s+/g, ' ').trim()));
  await p.screenshot({ path: path.join(__dirname, '_pp-order.png') });

  await p.click('#ppSubmit');
  await sleep(600);
  console.log('toast =', await p.evaluate(() => document.getElementById('toast').textContent));
  console.log('cards =', await p.evaluate(() => [...document.querySelectorAll('#ppCards .pp-card')].map(c => c.textContent.replace(/\s+/g, ' ').trim())));
  console.log('pos   =', await p.evaluate(() => [...document.querySelectorAll('#ppPosBody tr')].map(r => r.textContent.replace(/\s+/g, ' ').trim())));
  console.log('log   =', await p.evaluate(() => [...document.querySelectorAll('#ppLogBody tr')].map(r => r.textContent.replace(/\s+/g, ' ').trim())));

  await p.click('#ppPosBody tr');
  await sleep(300);
  console.log('side =', await p.evaluate(() => document.querySelector('#ppSide .on').textContent),
              '| qty =', await p.evaluate(() => document.getElementById('ppQty').value));
  await p.click('#ppSubmit');
  await sleep(400);
  console.log('T+1 toast =', await p.evaluate(() => document.getElementById('toast').textContent));

  await p.screenshot({ path: path.join(__dirname, '_pp-filled.png') });

  await p.click('#ppRules');
  await sleep(300);
  await p.screenshot({ path: path.join(__dirname, '_pp-rules.png') });
  await p.click('#ppRules');

  await p.setViewport({ width: 1090, height: 620 });
  await sleep(600);
  await p.screenshot({ path: path.join(__dirname, '_pp-1090.png') });

  console.log('ERRORS:', errs.length ? errs.join('\n---\n') : 'none');
  await b.close();
})().catch(e => { console.error('FATAL', e); process.exit(1); });
