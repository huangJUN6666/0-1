const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';   /* 端口变了就 PP_BASE=... 跑 */
(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'], defaultViewport: { width: 1440, height: 900 } });
  const p = await b.newPage();
  p.on('pageerror', e => console.log('PAGEERROR:', e.message));
  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    localStorage.removeItem('alpha.paper');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await gate(p);
  await p.waitForFunction('typeof UNIVERSE !== "undefined" && UNIVERSE.length > 1000', { timeout: 120000 }).catch(() => {});
  await p.evaluate(() => document.querySelector('[data-view="paper"]').click());
  await sleep(300);

  const out = await p.evaluate(() => {
    const R = [];
    const snap = () => { const t = ppTotals(); return { cash: +t.cash.toFixed(2), mv: +t.mv.toFixed(2), eq: +t.equity.toFixed(2), pnl: +t.pnl.toFixed(2), cnt: t.count }; };
    const toastText = () => document.getElementById('toast').textContent;
    const push = (k, v) => R.push(k + ' → ' + JSON.stringify(v));

    PAPER = ppDefault(); ppSave(); ppRender();
    const q = ppQuoteOf('000001');
    push('现价', q.p);
    push('空账户', snap());

    ppBuy('000001', 1000);
    push('买1000后', snap());
    push('持仓', { qty: PAPER.pos['000001'].qty, avail: PAPER.pos['000001'].avail, cost: +PAPER.pos['000001'].cost.toFixed(5) });

    ppBuy('000001', 150); push('买150股(应拒绝)', toastText());
    ppBuy('000001', 999999); push('买超资金(应拒绝)', toastText());

    PAPER.pos['000001'].buyDay = '2026-11-06';
    ppRollover();
    push('隔日解冻', { avail: PAPER.pos['000001'].avail });

    ppSell('000001', 500);
    push('卖500后', snap());
    push('持仓', { qty: PAPER.pos['000001'].qty, avail: PAPER.pos['000001'].avail });
    push('卖出记录', PAPER.trades[PAPER.trades.length - 1]);

    ppSell('000001', 600); push('卖600(应拒绝)', toastText());
    ppSell('000601', 100); push('卖没持仓的票', toastText());

    push('成交笔数', PAPER.trades.length);
    push('净值点', PAPER.days);
    push('今日盈亏', +ppTotals().dayPnl.toFixed(2));

    PAPER = ppDefault(); ppSave(); ppRender();
    push('重置后', snap());
    return R;
  });
  out.forEach(x => console.log(x));
  await b.close();
})();
