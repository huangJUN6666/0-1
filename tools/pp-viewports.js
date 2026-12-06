/* 多视口核查：1200x720 / 1440x900 / 1090x620 / 1280x800
 * 关注三件事：持仓表能不能露出整行、下单面板有没有被切、整页有没有冒出意外的滚动条 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';   /* 端口变了就 PP_BASE=... 跑 */
const VIEWS = [[1200, 720], [1440, 900], [1090, 620], [1280, 800]];

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000, defaultViewport: { width: 1200, height: 720, deviceScaleFactor: 2 }
  });
  const p = await b.newPage();
  p.on('pageerror', e => console.log('PAGEERROR:', e.message));
  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    const days = [];
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const td = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    let eq = 100000;
    for (let i = 40; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      if (d.getDay() === 0 || d.getDay() === 6) continue;
      const k = 40 - i;
      eq = 100000 * Math.pow(2.3254, k / 41) * (1 + Math.sin(k * 1.3) * 0.012);
      days.push({ d: d.toISOString().slice(0, 10), eq: Math.round(eq * 100) / 100 });
    }
    localStorage.setItem('alpha.paper', JSON.stringify({
      v: 1, cash: 42180.5, init: 100000, seq: 4,
      pos: {
        '600519': { code: '600519', name: '贵州茅台', qty: 100, avail: 100, cost: 1620.35, buyDay: '2026-11-05' },
        '000001': { code: '000001', name: '平安银行', qty: 2000, avail: 2000, cost: 11.815, buyDay: '2026-11-04' },
        '600036': { code: '600036', name: '招商银行', qty: 500, avail: 500, cost: 39.62, buyDay: '2026-11-03' }
      },
      trades: [
        { id: 1, date: td, ts: '10:12:31', code: '000001', name: '平安银行', side: 'B', price: 11.81, qty: 2000, amount: 23620, fee: 10.25, pnl: null },
        { id: 2, date: td, ts: '13:45:02', code: '600519', name: '贵州茅台', side: 'B', price: 1620.35, qty: 100, amount: 162035, fee: 45.4, pnl: null },
        { id: 3, date: td, ts: '14:22:18', code: '000001', name: '平安银行', side: 'S', price: 11.92, qty: 500, amount: 5960, fee: 8.1, pnl: 44.2 }
      ],
      days: days
    }));
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await gate(p);
  await p.waitForFunction('typeof UNIVERSE !== "undefined" && UNIVERSE.length > 1000', { timeout: 120000 }).catch(() => {});
  await p.evaluate(() => document.querySelector('[data-view="paper"]').click());
  await sleep(700);

  for (const [w, h] of VIEWS) {
    await p.setViewport({ width: w, height: h, deviceScaleFactor: 2 });
    await sleep(600);
    const info = await p.evaluate(() => {
      const q = s => document.querySelector(s);
      const r = s => { const e = q(s); if (!e) return null; const b = e.getBoundingClientRect(); return { t: Math.round(b.top), b: Math.round(b.bottom), h: Math.round(b.height) }; };
      const box = q('.view-paper');
      const tw = q('.pp-pos .pp-tw');
      const rows = [...document.querySelectorAll('#ppPosBody tr')].map(tr => {
        const rb = tr.getBoundingClientRect(), cb = tw.getBoundingClientRect();
        return Math.round(rb.bottom) <= Math.round(cb.bottom) + 1;
      });
      const btn = q('#ppSubmit').getBoundingClientRect();
      const ord = q('.pp-ord').getBoundingClientRect();
      return {
        pageScroll: box.scrollHeight - box.clientHeight,
        cards: r('#ppCards'), pos: r('.pp-pos'), log: r('.pp-log'), cur: r('.pp-cur'),
        ord: { t: Math.round(ord.top), b: Math.round(ord.bottom), h: Math.round(ord.height) },
        submitBottom: Math.round(btn.bottom), windowH: innerHeight,
        rowsVisible: rows, logRows: document.querySelectorAll('#ppLogBody tr').length,
        posTableScroll: q('.pp-pos .pp-tw').scrollHeight - q('.pp-pos .pp-tw').clientHeight
      };
    });
    console.log(`--- ${w}x${h} ---`);
    console.log(JSON.stringify(info));
    await p.screenshot({ path: path.join(__dirname, `_pp-vp${w}x${h}.png`) });
  }
  await b.close();
})();
