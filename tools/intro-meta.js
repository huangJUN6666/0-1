/* 读启动视频的时长/分辨率（浏览器里解，省得装 ffprobe） */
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
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async (e, awaitPromise) => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: !!awaitPromise });
    if (r.result && r.result.exceptionDetails) return 'THROW ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  for (const src of ['media/intro-1920x1080.mp4', 'media/_alt/intro-1080x1920.mp4']) {
    const out = await ev(`new Promise(function(res){
      var v=document.createElement('video');
      v.preload='metadata'; v.src=${JSON.stringify(src)};
      v.onloadedmetadata=function(){ res(${JSON.stringify(src)}+' → '+v.duration.toFixed(2)+'s  '+v.videoWidth+'x'+v.videoHeight) };
      v.onerror=function(){ res(${JSON.stringify(src)}+' → 加载失败') };
      setTimeout(function(){ res(${JSON.stringify(src)}+' → 超时') }, 6000);
    })`, true);
    console.log(out);
  }
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
