/* 在窗口里执行一段表达式，打印返回值或异常 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const EXPR = process.env.EXPR || (process.argv[2] || '');
const FILE = process.env.FILE || '';
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const expr = FILE ? fs.readFileSync(FILE, 'utf8') : EXPR;
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '127.0.0.1:5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (m.result && m.result.exceptionDetails) {
    console.log('异常:', JSON.stringify(m.result.exceptionDetails.exception && m.result.exceptionDetails.exception.description || m.result.exceptionDetails.text));
  } else {
    console.log(typeof m.result.result.value === 'string' ? m.result.result.value : JSON.stringify(m.result.result.value));
  }
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
