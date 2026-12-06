/* 数据源耗时实测：单源 vs 组合，把每一段分别计时
 * 用法：PORT=5399 node server.js  →  node tools/src-timing.js
 */
const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';

const CASES = (process.env.ONLY || 'sina,multi,fuyao').split(',');

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000,
    defaultViewport: { width: 390, height: 844, isMobile: true, hasTouch: true },
  });

  for (const kind of CASES) {
    const p = await b.newPage();
    const errs = [];
    p.on('pageerror', e => errs.push(e.message));
    await p.evaluateOnNewDocument((base, kind) => {
      const cfg = {
        type: kind, limit: 6000,
        providers: {
          fuyao: { url: 'https://fuyao.aicubes.cn', key: 'sk-fuyao-NpQK8LpwtVemCWp9KIYKnaz-IE1WMMoI' },
          tdx: { url: '', key: '' },
          tickflow: { url: '', key: 'tk_ee883cfb6f2a45c39487d159d19adcc0' }
        },
        comboFocus: ['000001', '600519', '000858', '300750', '002594']
      };
      localStorage.setItem('alpha.datasource', JSON.stringify(cfg));
      localStorage.setItem('alpha.proxy', base);
      localStorage.setItem('alpha.guided', '1');
    }, BASE, kind);

    const t0 = Date.now();
    await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
    await sleep(1200);
    await gate(p).catch(() => {});
    // 等首屏数据落地
    await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>100', { timeout: 180000 }).catch(() => {});
    const tFirst = Date.now() - t0;

    const info = await p.evaluate(() => ({
      n: (typeof UNIVERSE !== 'undefined') ? UNIVERSE.length : 0,
      lat: state.latency ? Math.round(state.latency) : null,
      src: state.sourceCfg ? state.sourceCfg.type : null,
      combo: (typeof AlphaData !== 'undefined' && AlphaData.comboStat) ? AlphaData.comboStat() : null,
    }));

    // 再连打三次 load，取中位数，看稳态刷新要多久
    const times = [];
    for (let i = 0; i < 3; i++) {
      const ms = await p.evaluate(async () => {
        const t = performance.now();
        try { await AlphaData.loadFresh(AlphaData.getConfig()); } catch (e) { return -1; }
        return Math.round(performance.now() - t);
      });
      times.push(ms);
      await sleep(500);
    }

    console.log(`[${kind}] 首屏 ${tFirst}ms · 源=${info.src} · ${info.n} 只 · load ${info.lat}ms`);
    console.log(`         稳态单次 load = ${times.join(' / ')} ms`);
    if (info.combo) console.log('         combo =', JSON.stringify(info.combo));
    if (errs.length) console.log('         ERR:', errs.join(' | '));
    await p.close();
  }
  console.log('SERVER =', BASE);
  await b.close();
})();
