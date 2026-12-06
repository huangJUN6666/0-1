/* 安卓使用码闸门端到端验证：用真的 index.html + 假的 /api/lic/*，
 * 把浏览器 UA 伪装成 AlphaAndroid，看页面是不是被拦在使用页、界面是不是
 * 只剩「请输入使用码 + 输入框 + 使用」（标签 / 说明 / 设备码都不显示），
 * 使用成功后是不是能进主界面。
 *
 * 用法：node tools/lic-gate-test.js
 * 依赖：本机 Edge（Chrome/Chromium 也行，改 EDGE 环境变量指向 exe）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9412;
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 AlphaAndroid/1.0';

let active = false;
const seen = [];
const bodyOf = p => {
  try { return fs.readFileSync(path.join(ROOT, p)); } catch (e) { return null; }
};
const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8'
  : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
  : p.endsWith('.json') ? 'application/json; charset=utf-8'
  : p.endsWith('.png') ? 'image/png'
  : p.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    seen.push(p);
    if (p === '/api/lic/state') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        ok: true, edition: 'android', android: true, days: 7, batch: 'A1',
        mid: 'AB12CD34EF56ABCD', total: 10, used: active ? 1 : 0, remain: active ? 9 : 10,
        active: active, left: active ? 7 : 0, exp: active ? '2026-11-16 15:10' : '',
        code: active ? 'A101-E2BT-FPR4-13AS' : ''
      }));
    }
    if (p === '/api/lic/active') {
      let b = '';
      req.on('data', c => b += c);
      return req.on('end', () => {
        let code = '';
        try { code = JSON.parse(b).code || ''; } catch (e) {}
        active = /^[0-9A-Z]{16}$/.test(code.replace(/[^0-9A-Za-z]/g, ''));
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(active ? { ok: true, fresh: true } : { ok: false, error: '码不对' }));
      });
    }
    return res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ ok: true, rows: [], data: {} }));
  }
  const rel = p === '/' ? 'index.html' : p.slice(1);
  const buf = bodyOf(rel);
  if (!buf) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': mime(rel), 'Cache-Control': 'no-cache' }).end(buf);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cdpConnect() {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try { list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json()); if (list.length) break; }
    catch (e) {}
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
    }),
    close: () => ws.close()
  };
}

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const profile = path.join(os.tmpdir(), 'alpha-lic-test-' + Date.now());
  const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=' + DBG,
    '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: 'ignore' });

  const c = await cdpConnect();
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Network.enable');
  await c.send('Network.setUserAgentOverride', { userAgent: UA });
  await c.send('Emulation.setDeviceMetricsOverride',
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "window.__jsErr='';addEventListener('error',e=>{window.__jsErr=e.message});"
  });

  const evalJs = async expr => {
    const r = await c.send('Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r && r.result ? r.result.value : null;
  };

  const probe = `JSON.stringify((()=>{const q=s=>document.querySelector(s);return {
    isAndroid: typeof IS_ANDROID!=='undefined'?IS_ANDROID:null,
    licHidden: q('#lic')?q('#lic').hidden:null,
    locked: document.documentElement.classList.contains('locked'),
    title: (q('#licTitle')||{}).textContent,
    tagHidden: q('#licTag')?q('#licTag').hidden:null,
    leadHidden: q('#licLeadWrap')?q('#licLeadWrap').hidden:null,
    midHidden: q('#licMidWrap')?q('#licMidWrap').hidden:null,
    btn: (q('#licGo')||{}).textContent,
    hintCopy: q('#licHint')?q('#licHint').dataset.copy:'',
    hintText: (q('#licHint')||{}).textContent,
    licText: q('#lic')?q('#lic').innerText:'',
    jsErr: window.__jsErr||''
  };})())`;

  await c.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  await sleep(3500);
  const before = JSON.parse(await evalJs(probe));
  console.log('— 未激活 —');
  console.log(JSON.stringify(before, null, 2));

  await evalJs(`(()=>{const i=document.querySelector('#licInput');i.value='A101-E2BT-FPR4-13AS';return licActivate();})()`);
  await sleep(2600);
  const after = JSON.parse(await evalJs(probe));
  console.log('— 激活并重载后 —');
  console.log(JSON.stringify(after, null, 2));
  console.log('接口调用：' + seen.join(' '));

  const checks = [
    ['UA 识别为安卓', before.isAndroid === true],
    ['停在使用页', before.licHidden === false && before.locked === true],
    ['标题是「请输入使用码」', before.title === '请输入使用码'],
    ['按钮是「使用」', before.btn === '使用'],
    ['授权标签已删', before.tagHidden === true],
    ['规则说明已删', before.leadHidden === true],
    ['设备码一行已删', before.midHidden === true],
    ['可见文案没有旧激活字样', !/激活|安卓授权|一次性|7 天/.test(before.licText || '')],
    ['底部点一下可复制设备码', before.hintCopy === 'AB12CD34EF56ABCD'],
    ['界面不显示设备码原文', !/AB12CD34EF56ABCD/.test(before.licText || '')],
    ['没有 JS 异常', !before.jsErr && !after.jsErr],
    ['激活接口被调用', seen.includes('/api/lic/active')],
    ['激活后放行', after.licHidden === true],
    ['放行后才问业务接口', seen.some(x => x !== '/api/lic/state' && x !== '/api/lic/active')]
  ];
  let bad = 0;
  console.log('\n— 断言 —');
  for (const [name, ok] of checks) {
    if (!ok) bad++;
    console.log((ok ? '  OK  ' : ' FAIL ') + name);
  }
  console.log(bad ? '\n结果：' + bad + ' 项不通过' : '\n结果：全部通过');

  c.close();
  edge.kill();
  srv.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  process.exit(bad ? 1 : 0);
})().catch(e => {
  console.error('ERR', e);
  srv.close();
  process.exit(1);
});
