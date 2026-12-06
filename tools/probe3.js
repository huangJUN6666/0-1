/* 快速探针：打印当前页面关键状态 */
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'THROW: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : JSON.stringify(r).slice(0, 200);
  };
  const probes = {
    url: 'location.href',
    title: 'document.title',
    xyBtn: '!!document.getElementById("xyBtn")',
    xyHidden: '(function(){var x=document.getElementById("xy");return x?String(x.hidden):"none"})()',
    uni: '(function(){try{return String(UNIVERSE.length)}catch(e){return "err:"+e.message}})()',
    intro: '!!document.getElementById("intro")',
    discOpen: '(function(){var d=document.getElementById("disc");return d?String(!d.hidden):"none"})()',
    bodyText: 'document.body.innerText.slice(0,120).replace(/\\s+/g," ")'
  };
  for (const k of Object.keys(probes)) console.log(k + ':', await ev(probes[k]));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
