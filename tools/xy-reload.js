/* 在 exe 页面（5173）上触发一次刷新并等待 UNIVERSE 有数据 */
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5173') > 0) || list[0];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'THROW: ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : JSON.stringify(r).slice(0, 200);
  };
  console.log('dismiss:', await ev('(function(){var d=document.getElementById("discOk");if(d)d.click();return 1})()'));
  await sleep(800);
  console.log('refresh():', await ev('(function(){try{refresh();return "called"}catch(e){return "err:"+e.message}})()'));
  for (let i = 0; i < 12; i++) {
    await sleep(2500);
    const n = await ev('(function(){try{return String(UNIVERSE.length)}catch(e){return "err"}})()');
    console.log('  t+' + ((i + 1) * 2.5).toFixed(1) + 's UNIVERSE=' + n);
    if (n !== '0') break;
  }
  console.log('state.msg:', await ev('(function(){try{return String(state.msg||"")+" | loading="+String(state.loading)}catch(e){return "err:"+e.message}})()'));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
