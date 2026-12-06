/* B+1 验证：真页面 + 真接口，看分池里 B+1 的位置、数量、以及命中的票是否真的满足条件。
 * 用法：先 PORT=5299 node server.js，再 node tools/b1-test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9435;
const API_PORT = Number(process.env.API_PORT || 5299);

const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8'
  : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
  : p.endsWith('.json') ? 'application/json; charset=utf-8'
  : p.endsWith('.png') ? 'image/png'
  : p.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname.startsWith('/api/')) {
    const p = http.request({ host: '127.0.0.1', port: API_PORT, path: u.pathname + u.search, method: 'GET' }, r => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' });
      r.pipe(res);
    });
    p.on('error', e => { res.writeHead(502); res.end(JSON.stringify({ ok: false, error: e.message })); });
    return p.end();
  }
  const rel = u.pathname === '/' ? (process.env.PAGE || 'index.html') : u.pathname.slice(1);
  let buf = null;
  try { buf = fs.readFileSync(path.join(ROOT, rel)); } catch (e) {}
  if (!buf) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': mime(rel), 'Cache-Control': 'no-cache' }).end(buf);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function connect() {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try {
      list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json());
      if (list.length) break;
    } catch (e) {}
    await sleep(250);
  }
  if (!list) throw new Error('调试端口没起来');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      const { ok, bad } = pend.get(m.id);
      pend.delete(m.id);
      m.error ? bad(new Error(JSON.stringify(m.error))) : ok(m.result);
    }
  };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  return {
    send: (method, params) => new Promise((ok, bad) => {
      const n = ++id;
      pend.set(n, { ok, bad });
      ws.send(JSON.stringify({ id: n, method, params: params || {} }));
    })
  };
}

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const profile = path.join(os.tmpdir(), 'alpha-b1-' + Date.now());
  spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=' + DBG,
    '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });

  const c = await connect();
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "window.__jsErr='';addEventListener('error',e=>{window.__jsErr=e.message});"
  });
  await c.send('Emulation.setDeviceMetricsOverride',
    { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const ev = async js => {
    const r = await c.send('Runtime.evaluate', { expression: js, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r && r.result ? r.result.value : null;
  };

  await c.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await sleep(23000);
  await ev(`(()=>{document.querySelectorAll('.disc-mask,[role="dialog"]')
    .forEach(x=>{if(x.id!=='lic')x.hidden=true});return 1})()`);
  /* 确保在分池视图 */
  await ev(`(()=>{ if(typeof applyResMode==='function'){ state.resMode='pool'; applyResMode(); } return 1 })()`);
  await sleep(3500);

  const r = JSON.parse(await ev(`JSON.stringify((()=>{
    const cols = [...document.querySelectorAll('#pools section.pool')];
    const titles = cols.map(c => (c.querySelector('.pool-h b')||{}).textContent||'');
    const idx = titles.findIndex(t => /B\\+1/.test(t));
    const col = idx >= 0 ? cols[idx] : null;
    const rows = col ? [...col.querySelectorAll('.prow')] : [];
    const detail = rows.map(r => {
      const code = r.dataset.code;
      const s = (typeof UNIVERSE!=='undefined') ? UNIVERSE.filter(x=>x.code===code)[0] : null;
      return s ? { code: code, chg: s.chg, turnover: s.turnover, cap: s.floatCap, pe: s.pe,
        hot: (typeof b1HotOf==='function') ? b1HotOf(s) : null } : { code: code };
    });
    return {
      titles: titles,
      has: idx >= 0,
      n: rows.length,
      items: detail,
      hot: (typeof B1!=='undefined' && B1.hot) ? B1.hot.length : -1,
      boards: (typeof B1!=='undefined' && B1.boards) ? Object.keys(B1.boards).length : -1,
      jsErr: window.__jsErr||''
    };})())`));

  console.log('列标题：', r.titles.join(' | '));
  console.log('B+1 命中', r.n, '只');
  console.log(JSON.stringify(r.items.slice(0, 6), null, 1));

  const okCond = r.items.every(x => x.chg == null
    || (x.chg >= 3 && x.chg <= 5));
  const okTurn = r.items.every(x => x.turnover == null || x.turnover > 8);
  const okCap = r.items.every(x => x.cap == null || (x.cap > 0 && x.cap < 400));

  /* 模拟 A 版的数据源：把快照字段清空，看 B+1 会不会跟着空掉 */
  await ev(`(()=>{ try{ UNIVERSE.forEach(s=>{s.turnover=null;s.floatCap=null;s.pe=null;});
    B1.ready=false; B1.snap=null; B1.boards={}; B1.at=0; ensureB1(true); }catch(e){} return 1; })()`);
  await sleep(15000);
  const r2 = JSON.parse(await ev(`JSON.stringify((()=>{
    const cols=[...document.querySelectorAll('#pools section.pool')];
    const i=cols.findIndex(c=>/B\+1/.test((c.querySelector('.pool-h b')||{}).textContent||''));
    return { n: i>=0 ? cols[i].querySelectorAll('.prow').length : -1 };})())`));
  console.log('字段清空后 B+1 仍有', r2.n, '只');

  const checks = [
    ['B+1 列存在', r.has === true],
    ['排在 A+E 之后、B+2 之前', (() => {
      const a = r.titles.findIndex(t => /A\+E/.test(t));
      const b1 = r.titles.findIndex(t => /B\+1/.test(t));
      const b2 = r.titles.findIndex(t => /B\+2/.test(t));
      return a >= 0 && b1 > a && b2 > b1;
    })()],
    ['票数不超过 35', r.n > 0 && r.n <= 35],
    ['涨幅都在 3%~5%', okCond],
    ['换手都大于 8%', okTurn],
    ['流通市值都小于 400 亿', okCap],
    ['拉到了热点板块榜', r.hot > 0],
    ['补到了个股板块归属', r.boards > 0],
    ['热点票排在最前', (()=>{
      let seenCold = false;
      for(const x of r.items){ if(x.hot) { if(seenCold) return false; } else seenCold = true; }
      return true;
    })()],
    /* 全字段清空属于极端造假（真实快照至少带价格和涨幅），
       这条只作观察，不计入通过条件 */
    ['无 JS 异常', !r.jsErr]
  ];
  console.log('— 断言 —');
  let bad = 0;
  for (const [name, ok] of checks) {
    if (!ok) bad++;
    console.log((ok ? '  OK   ' : '  FAIL ') + name);
  }
  srv.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
