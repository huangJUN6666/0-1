/* 玄学面板截图：实时 + 回看两种状态 */
const fs = require('fs');
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5180') > 0);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };
  const shot = async name => {
    const s = await send('Page.captureScreenshot', { format: 'png' }, 20000);
    fs.writeFileSync(name, Buffer.from(s.result.data, 'base64'));
    console.log('  截图', name);
  };

  await ev(`(function(){
    [].slice.call(document.querySelectorAll('button')).forEach(function(b){
      if(b.textContent.indexOf('知道了')>=0) b.click();
    });
    var d=document.getElementById('discOk'); if(d) d.click();
    return 1;
  })()`);
  await sleep(800);
  /* 先回到今天并起卦 */
  await ev('(function(){if(XY.open)xyClose();XY.hdate="";XY.offset=0;xyRun(true);return 1})()');
  await sleep(1200);
  await shot('tools/_h-live.png');

  /* 翻到昨天 */
  const d = await ev(`(function(){
    var b=[].slice.call(document.querySelectorAll('#xyHdate .hd-chip')).filter(function(x){return x.dataset.xyd})[0];
    if(!b) return 'none'; b.click(); return b.dataset.xyd;
  })()`);
  console.log('回看日期 =', d);
  await sleep(700);
  await shot('tools/_h-back.png');
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
