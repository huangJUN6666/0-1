const http = require('http');
const jget = u => new Promise((r, j) => http.get(u, x => { let b = ''; x.on('data', c => b += c); x.on('end', () => { try { r(JSON.parse(b)); } catch (e) { j(e); } }); }).on('error', j));

(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const p = list.find(t => t.type === 'page' && t.url.indexOf('5173') > 0);
  const ws = new WebSocket(p.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  const expr = `JSON.stringify({
    type: AlphaData.getConfig().type,
    fuyaoKey: (AlphaData.getConfig().providers.fuyao||{}).key ? 'yes' : 'no',
    tdxKey: (AlphaData.getConfig().providers.tdx||{}).key ? 'yes' : 'no',
    aiOnline: AI_ST.online,
    bar: document.getElementById('srcErr') ? document.getElementById('srcErr').innerText.slice(0,80) : null,
    srcName: document.getElementById('srcName').textContent,
    live: document.getElementById('mktLive').textContent,
    rows: document.querySelectorAll('#tbody tr').length
  })`;
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id === 1) { console.log(m.result.result.value); process.exit(0); }
  };
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
})();
