/* 全站扫一遍：每个视图都点开，找 ① 脚本报错 ② 横向溢出（比屏宽还宽的东西）
 * 用法：PORT=5399 node server.js ；node tools/sweep.js [390x844|1440x900] */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const [W, H] = (process.argv[2] || '390x844').split('x').map(Number);
const MOB = W <= 900;

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 900000,
    defaultViewport: { width: W, height: H, isMobile: MOB, hasTouch: MOB } });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message.slice(0, 140)));
  p.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 140)); });
  await p.evaluateOnNewDocument(base => {
    localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
    localStorage.setItem('alpha.proxy', base);
    localStorage.setItem('alpha.guided', '1');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});
  await sleep(1200);

  const views = await p.evaluate(() => [...document.querySelectorAll('#viewNav [data-view]')].map(b => b.dataset.view));
  console.log('视图 =', views.join(' '));

  for (const v of views) {
    await p.evaluate(v => { const b = document.querySelector('#viewNav [data-view="' + v + '"]'); if (b) b.click(); }, v);
    await sleep(1400);
    const r = await p.evaluate(() => {
      const iw = window.innerWidth;
      const bad = [];
      const box = document.querySelector('.main-col') || document.body;
      box.querySelectorAll('*').forEach(el => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const rc = el.getBoundingClientRect();
        if (rc.width < 3 || rc.height < 3) return;
        if (rc.right > iw + 2.5 || rc.left < -2.5) {
          /* 横滑容器里的子元素不算：那是设计好的 */
          let host = el.parentElement, inScroll = false;
          while (host && host !== box) {
            const hc = getComputedStyle(host);
            if (hc.overflowX === 'auto' || hc.overflowX === 'scroll' || hc.overflowX === 'hidden') { inScroll = true; break; }
            host = host.parentElement;
          }
          if (!inScroll) bad.push((el.tagName + '.' + (el.className || '')).slice(0, 46) + '@' + Math.round(rc.right));
        }
      });
      return { docW: document.documentElement.scrollWidth, iw, scrollY: window.scrollY,
        bodyH: document.body.scrollHeight, bad: bad.slice(0, 6), n: bad.length };
    });
    console.log(v.padEnd(9), 'docW', r.docW, '>=', r.iw, r.docW > r.iw + 1 ? '  ← 横向溢出' : '', '| 越界元素', r.n,
      r.bad.length ? JSON.stringify(r.bad) : '');
  }
  console.log('ERRORS:', errs.length ? errs.slice(0, 8).join(' | ') : 'none');
  await b.close();
})().catch(e => { console.error(e.stack); process.exit(1); });
