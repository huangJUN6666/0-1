/* 启动视频实时观察：重载页面，逐步看状态变化 */
const http = require('http');
const PORT = process.env.P || 9335;
const H = process.env.H || '127.0.0.1:5181';
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(H) > 0);
  if (!page) throw new Error('找不到页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    if (r.result && r.result.exceptionDetails) return 'EXC:' + r.result.exceptionDetails.text;
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  /* 收集控制台错误 */
  await send('Log.enable');
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      console.log('  [控制台错误]', m.params.entry.text);
    }
  });

  await send('Page.reload', { ignoreCache: true });
  await sleep(1000);

  const probe = `(function(){
    var v = document.getElementById('introVideo');
    return JSON.stringify({
      t: +(performance.now()/1000).toFixed(1),
      intro: !!document.getElementById('intro'),
      disc: !!document.getElementById('disc'),
      ct: v ? +(v.currentTime||0).toFixed(2) : -1,
      dur: v ? +(v.duration||0).toFixed(2) : -1,
      ready: v ? v.readyState : -1,
      paused: v ? v.paused : null,
      vw: v ? v.videoWidth : 0,
      vh: v ? v.videoHeight : 0,
      err: v && v.error ? v.error.code : null,
      bar: (document.getElementById('introBar')||{}).style ? document.getElementById('introBar').style.width : ''
    });
  })()`;

  for (let i = 0; i < 14; i++) {
    console.log(await ev(probe));
    await sleep(800);
  }
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
