/* A 版界面验证：假装服务端回 edition=A，看设置页是不是只剩「显示设置 / 许可与来源」。
 *
 * 用法：node tools/a-edition-test.js
 * 依赖本机 Edge（Chrome/Chromium 也行，改 EDGE 环境变量指向 exe）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9431;

const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8'
  : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
  : p.endsWith('.json') ? 'application/json; charset=utf-8'
  : p.endsWith('.png') ? 'image/png'
  : p.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    const json = o => res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(o));
    if (p === '/api/ping') {
      return json({ ok: true, service: 'alpha-desk', edition: 'A', ver: '1.5.69',
        android: true, licRequired: true, time: Date.now() });
    }
    if (p === '/api/state') {
      return json({ ok: true, service: 'alpha-desk', edition: 'A', android: true,
        windowOpen: true, hbAgo: 0, licRequired: true });
    }
    if (p === '/api/lic/state') {
      return json({ ok: true, edition: 'android', android: true, days: 7, batch: 'A2',
        mid: 'ABB1E9689924E2A2', active: true, left: 6,
        exp: '2026-11-16 21:00', code: '' });
    }
    return json({ ok: true, rows: [], data: {}, items: [], n: 0, total: 0 });
  }
  const rel = p === '/' ? 'index.html' : p.slice(1);
  let buf = null;
  try { buf = fs.readFileSync(path.join(ROOT, rel)); } catch (e) {}
  if (!buf) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': mime(rel), 'Cache-Control': 'no-cache' }).end(buf);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cdpConnect() {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try {
      list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json());
      if (list.length) break;
    } catch (e) {}
    await sleep(250);
  }
  if (!list) throw new Error('浏览器调试端口没起来');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { ok, bad } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? bad(new Error(JSON.stringify(m.error))) : ok(m.result);
    }
  };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  return {
    send: (method, params) => new Promise((ok, bad) => {
      const n = ++id;
      pending.set(n, { ok, bad });
      ws.send(JSON.stringify({ id: n, method, params: params || {} }));
    })
  };
}

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const profile = path.join(os.tmpdir(), 'alpha-a-test-' + Date.now());
  spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=' + DBG, '--user-data-dir=' + profile, 'about:blank'],
    { stdio: 'ignore' });

  const c = await cdpConnect();
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "window.__jsErr='';addEventListener('error',e=>{window.__jsErr=e.message});"
  });
  await c.send('Emulation.setDeviceMetricsOverride',
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  const ev = async js => {
    const r = await c.send('Runtime.evaluate',
      { expression: js, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r && r.result ? r.result.value : null;
  };

  await c.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  await sleep(5200);
  /* 片头还没播完，设置面板会被它盖住 —— 先跳过 */
  await ev(`(()=>{const b=document.querySelector('#introSkip'); if(b) b.click(); return 1})()`);
  await sleep(900);
  /* 启动闸口（许可与来源）会盖一层，先收掉 */
  await ev(`(()=>{document.querySelectorAll('.disc-mask,[role="dialog"]')
    .forEach(x=>{if(x.id!=='lic')x.hidden=true});return 1})()`);
  await ev(`(()=>{ if(typeof openSettings==='function') openSettings(); return 1; })()`);
  await sleep(800);

  const probe = `JSON.stringify((()=>{
    const vis = el => getComputedStyle(el).display !== 'none';
    const tabs = [...document.querySelectorAll('#setNav button')];
    const on = document.querySelector('.set-pane.on');
    return {
      ed: (typeof EDITION!=='undefined')?EDITION:'',
      isA: (typeof isA==='function')?isA():null,
      shown: tabs.filter(vis).map(b=>b.textContent.trim()),
      hidden: tabs.filter(b=>!vis(b)).map(b=>b.dataset.sec),
      pane: on && on.dataset ? on.dataset.sec : '',
      title: document.title,
      railVer: (document.querySelector('#railVer')||{}).textContent,
      jsErr: window.__jsErr||''
    };})())`;

  const r = JSON.parse(await ev(probe));
  console.log(JSON.stringify(r, null, 2));

  const OUT = path.join(ROOT, '_a');
  fs.mkdirSync(OUT, { recursive: true });
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'settings.png'), Buffer.from(shot.data, 'base64'));

  const checks = [
    ['服务端认出 A 版', r.ed === 'A' && r.isA === true],
    ['设置只剩两项', r.shown.length === 2
      && r.shown.some(t => t.includes('显示设置'))
      && r.shown.some(t => t.includes('许可与来源'))],
    ['默认落在显示设置', r.pane === 'ui'],
    ['数据源/AI/网络/筛选 都藏了',
      ['source', 'ai', 'net', 'scan'].every(k => r.hidden.includes(k))],
    ['标题带 A 版', /A 版/.test(r.title)],
    ['侧栏版本带 A', /·A/.test(r.railVer || '')],
    ['无 JS 异常', !r.jsErr]
  ];
  console.log('— 断言 —');
  let bad = 0;
  for (const [name, ok] of checks) {
    if (!ok) bad++;
    console.log((ok ? '  OK   ' : '  FAIL ') + name);
  }
  console.log(bad ? `\n${bad} 项没通过` : '\n全部通过');
  srv.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
