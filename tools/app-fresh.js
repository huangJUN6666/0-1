/* 模拟「刚装好的 APK」：localStorage 全空，看它会不会自己接上同花顺（扶摇） */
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
    defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true },
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

  await p.evaluateOnNewDocument(base => {
    localStorage.clear();
    localStorage.setItem('alpha.proxy', base);
    localStorage.setItem('alpha.guided', '1');
  }, BASE);

  const t0 = Date.now();
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1400);
  await gate(p).catch(() => {});
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>100', { timeout: 180000 }).catch(() => {});
  const tLoad = Date.now() - t0;

  const info = await p.evaluate(() => ({
    n: (typeof UNIVERSE !== 'undefined') ? UNIVERSE.length : 0,
    cfgType: AlphaData.getConfig().type,
    badge: (document.querySelector('#srcBadge') || {}).textContent,
    name: (document.querySelector('#srcName') || {}).textContent,
    nameTitle: (document.querySelector('#srcName') || {}).title,
    fuyaoKey: (AlphaData.getConfig().providers.fuyao || {}).key ? '已配' : '空',
    combo: AlphaData.comboStat ? AlphaData.comboStat() : null,
    steps: document.querySelectorAll('#setNav button').length,
  }));
  console.log('首屏 ' + tLoad + 'ms ·', JSON.stringify(info));

  // 打开设置，看导航还剩几个
  const nav = await p.evaluate(() => {
    if (typeof openSettings === 'function') openSettings('source');
    return [...document.querySelectorAll('#setNav button')].map(b => b.dataset.sec + ':' + b.textContent.trim());
  });
  await sleep(600);
  console.log('设置导航 =', nav.join(' | '));

  const panes = await p.evaluate(() => {
    const out = [];
    for (const btn of document.querySelectorAll('#setNav button')) {
      btn.click();
      const sec = btn.dataset.sec;
      const pane = document.querySelector('.set-pane[data-sec="' + sec + '"]');
      out.push(sec + '=' + (pane ? getComputedStyle(pane).display : 'NO-PANE'));
    }
    return out;
  });
  console.log('每个页签 =', panes.join(' '));
  await p.screenshot({ path: path.join(__dirname, '_set-nav.png') });

  console.log('ERRORS:', errs.length ? errs.slice(0, 6).join(' | ') : 'none');
  await b.close();
})();
