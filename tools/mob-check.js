/* 手机视口回归：自选页布局 / 快讯面板（金十 + 财联社）/ 个股详情高度。
 * 用法：PP_BASE=http://127.0.0.1:5399 node tools/mob-check.js
 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'], protocolTimeout: 600000,
    defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));

  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    localStorage.setItem('alpha.watch', JSON.stringify(['920000']));
    localStorage.setItem('alpha.guided', '1');
  }, BASE);

  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});

  /* --- 自选页 --- */
  await p.evaluate(() => document.querySelector('[data-view="watch"]').click());
  await sleep(700);
  const watch = await p.evaluate(() => {
    const r = s => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : null; };
    const tabs = document.querySelector('#wgTabs');
    return {
      barH: r('.watch-bar'), sumH: r('.watch-sum'), bodyH: r('.watch-body'),
      tabsH: r('#wgTabs'), tabsWrap: tabs ? tabs.scrollWidth > tabs.clientWidth : null,
      listRows: document.querySelectorAll('#watchPane tbody tr, #watchPane .wrow').length,
      viewH: Math.round(document.querySelector('.view-watch').clientHeight)
    };
  });
  console.log('WATCH =', JSON.stringify(watch));
  await p.screenshot({ path: path.join(__dirname, '_mob-watch.png') });

  /* --- 快讯面板 --- */
  await p.evaluate(() => document.querySelector('[data-view="screen"]').click());
  await sleep(600);
  await p.evaluate(() => { const b = document.querySelector('#j10Bar'); if (b) b.click(); });
  await sleep(1800);
  const j10 = await p.evaluate(() => {
    const pop = document.querySelector('#j10Pop');
    const cs = pop ? getComputedStyle(pop) : null;
    return {
      open: document.querySelector('#j10Bar') ? document.querySelector('#j10Bar').classList.contains('open') : null,
      popH: pop ? Math.round(pop.getBoundingClientRect().height) : null,
      vis: cs ? cs.visibility : null,
      close: !!document.querySelector('#j10Close'),
      tabs: [...document.querySelectorAll('#j10Tabs button')].map(x => x.textContent.trim()),
      jin: (document.querySelector('#j10List') || {}).children ? document.querySelector('#j10List').children.length : 0,
      cls: (document.querySelector('#j10List2') || {}).children ? document.querySelector('#j10List2').children.length : 0,
      clsText: (document.querySelector('#j10List2') || {}).textContent ? document.querySelector('#j10List2').textContent.slice(0, 40) : ''
    };
  });
  console.log('J10 =', JSON.stringify(j10));
  await p.screenshot({ path: path.join(__dirname, '_mob-j10.png') });

  /* 点叉能不能关 */
  await p.evaluate(() => { const x = document.querySelector('#j10Close'); if (x) x.click(); });
  await sleep(400);
  console.log('J10 closed =', await p.evaluate(() => !document.querySelector('#j10Bar').classList.contains('open')));

  /* --- 个股详情抽屉 --- */
  await p.evaluate(() => { const b = document.querySelector('#j10Bar'); if (b && b.classList.contains('open')) b.click(); });
  await sleep(300);
  await p.evaluate(() => {
    const row = document.querySelector('#screenBody tr') || document.querySelector('.prow');
    if (row) row.click();
  });
  await sleep(900);
  const det = await p.evaluate(() => {
    const d = document.querySelector('#detail');
    if (!d) return null;
    const rc = d.getBoundingClientRect();
    return {
      h: Math.round(rc.height), top: Math.round(rc.top), vh: innerHeight,
      pct: Math.round(rc.height / innerHeight * 100),
      open: d.classList.contains('open'),
      scrollable: d.scrollHeight > d.clientHeight,
      mask: !!document.querySelector('#detMask.on')
    };
  });
  console.log('DETAIL =', JSON.stringify(det));
  await p.screenshot({ path: path.join(__dirname, '_mob-detail.png') });

  console.log('ERRORS:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})();
