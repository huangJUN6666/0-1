/* 手机端两件事的回归：① 快讯面板能不能滚、会不会糊出去 ② 「怎么用」还在不在
 * 用法：PORT=5399 node server.js ；node tools/app-phone-check.js */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000,
    defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true } });
  const p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    // 故意不清 alpha.guided：要验的就是「没这个标记也不弹」
    localStorage.removeItem('alpha.guided');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});

  const r = await p.evaluate(() => {
    const g = document.querySelector('#guide');
    const entry = document.querySelector('[data-guide-entry]');
    return {
      guideHidden: g ? g.hidden : null,
      guideVisible: g ? getComputedStyle(g).display !== 'none' && !g.hidden : null,
      entryDisplay: entry ? getComputedStyle(entry).display : null,
      isPhone: typeof IS_PHONE !== 'undefined' ? IS_PHONE : 'n/a',
    };
  });
  console.log('APP =', JSON.stringify(r));

  // 打开「全部功能」抽屉数一下格子
  await p.evaluate(() => { const b = document.querySelector('[data-mob="paper"]') ? document.querySelector('[data-mob="paper"]').closest('div') : null; });
  // 快讯面板
  await p.evaluate(() => { const bar = document.querySelector('.j10'); if (bar) bar.click(); });
  await sleep(1000);
  const j = await p.evaluate(() => {
    const pop = document.querySelector('#j10Pop'), body = document.querySelector('#j10List');
    return { popBottom: Math.round(pop.getBoundingClientRect().bottom),
      popH: Math.round(pop.getBoundingClientRect().height),
      bodyCH: body.clientHeight, bodySH: body.scrollHeight,
      scrollable: body.scrollHeight > body.clientHeight,
      overflow: getComputedStyle(pop).overflowY };
  });
  console.log('J10 =', JSON.stringify(j));
  await p.screenshot({ path: path.join(__dirname, '_phone-final.png') });
  console.log('ERRORS:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})();
