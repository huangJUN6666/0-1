/* node tools/nav.js <url> [blockPattern] —— 让调试窗口打开某个地址（可选拦某个请求） */
const http = require('http');
const PORT = process.env.P || 9334;
const url = process.argv[2];
const block = process.argv[3] || '';
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: block ? [block] : [] });
  await send('Page.enable');
  await send('Page.navigate', { url });
  console.log('navigated ' + url + (block ? '  block=' + block : ''));
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
