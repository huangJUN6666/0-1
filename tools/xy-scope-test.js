/* 策略交互（玄学择时）的「测算范围」里有没有 B+1，位置对不对。
 * 用法：先 PORT=5299 node server.js，再 node tools/xy-scope-test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9439;
const API_PORT = Number(process.env.API_PORT || 5299);

const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8'
  : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
  : p.endsWith('.json') ? 'application/json; charset=utf-8'
  : p.endsWith('.png') ? 'image/png' : 'application/octet-stream';

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname.startsWith('/api/')) {
    const p = http.request({ host: '127.0.0.1', port: API_PORT, path: u.pathname + u.search, method: 'GET' }, r => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' });
      r.pipe(res);
    });
    p.on('error', e => { res.writeHead(502); res.end('{"ok":false}'); });
    return p.end();
  }
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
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
  const profile = path.join(os.tmpdir(), 'alpha-xy-' + Date.now());
  spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + DBG, '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });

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

  await c.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  await sleep(16000);
  await ev(`(()=>{document.querySelectorAll('.disc-mask,[role="dialog"]')
    .forEach(x=>{if(x.id!=='lic')x.hidden=true});return 1})()`);
  /* 打开策略交互 */
  await ev(`(()=>{ if(typeof xyOpen==='function') xyOpen(); else document.querySelector('#xyBtn').click(); return 1 })()`);
  await sleep(4000);

  const r = JSON.parse(await ev(`JSON.stringify((()=>{
    const chips = [...document.querySelectorAll('#xyPick button[data-xyp]')];
    return {
      chips: chips.map(b=>({ p: b.dataset.xyp, t: b.textContent.trim() })),
      jsErr: window.__jsErr||''
    };})())`));

  console.log('范围条：', r.chips.map(x => x.t).join(' | '));
  const order = r.chips.map(x => x.p).join(',');
  const checks = [
    ['有 B+1 这一格', r.chips.some(x => /B\+1/.test(x.t))],
    ['顺序 全市场→A+B→…→A+E→B+1→B+2', order === '0,1,2,3,4,6,5'],
    ['B+1 在 A+E 右边', (() => {
      const a = r.chips.findIndex(x => /A\+E/.test(x.t));
      const b = r.chips.findIndex(x => /B\+1/.test(x.t));
      return a >= 0 && b === a + 1;
    })()],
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
