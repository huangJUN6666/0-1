/* 诊断：查 SET.ui.intro、localStorage、以及启动层被移除的原因 */
const http = require('http');
const PORT = process.env.P || 9335;
const H = process.env.H || '127.0.0.1:5181';
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(H) > 0);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    if (r.result && r.result.exceptionDetails) return 'EXC:' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  console.log('--- 当前页面状态（未重载）');
  console.log('SET.ui.intro =', await ev('typeof SET!=="undefined" ? SET.ui.intro : "undef"'));
  console.log('localStorage alpha.settings =', await ev('localStorage.getItem("alpha.settings")'));
  console.log('localStorage alpha.introSeen =', await ev('localStorage.getItem("alpha.introSeen")'));
  console.log('introDone =', await ev('typeof introDone!=="undefined" ? introDone : "undef"'));
  console.log('intro 元素 =', await ev('!!document.getElementById("intro")'));
  console.log('INTRO_SRC =', await ev('typeof INTRO_SRC!=="undefined" ? INTRO_SRC : "undef"'));
  console.log('introInit 类型 =', await ev('typeof introInit'));

  console.log('\n--- 手动调 introInit() 看结果');
  console.log('调用返回 =', await ev('(function(){ try{ introInit(); return "ok"; }catch(e){ return "ERR: "+e.message+" @ "+e.stack.split("\\n")[1]; } })()'));
  await sleep(1500);
  console.log('intro 元素 =', await ev('!!document.getElementById("intro")'));
  console.log('video 状态 =', await ev('(function(){var v=document.getElementById("introVideo");return v?JSON.stringify({src:v.src,ready:v.readyState,dur:v.duration,ct:v.currentTime,err:v.error?v.error.code:null,paused:v.paused,muted:v.muted,vw:v.videoWidth}):"no video"})()'));
  console.log('introDone =', await ev('typeof introDone!=="undefined" ? introDone : "undef"'));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
