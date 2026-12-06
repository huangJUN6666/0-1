/* 单点排查：复制动作到底走到哪一步 */
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const ws = new WebSocket(list[0].webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'THROW ' + ((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  console.log('execCommand 可用:', await ev(`(function(){
    try{
      var ta=document.createElement('textarea'); ta.value='abc';
      ta.style.cssText='position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      var r=document.execCommand('copy'); ta.remove(); return String(r);
    }catch(e){ return 'throw:'+e.message }
  })()`));

  console.log('hasFocus:', await ev('String(document.hasFocus())'));
  console.log('clipboard:', await ev('String(!!navigator.clipboard) + " / " + String(navigator.clipboard && typeof navigator.clipboard.writeText)'));

  /* 右键一行，看菜单里有没有 copy 按钮 */
  console.log('rc:', await ev(`(function(){
    var el=document.querySelector('.prow[data-code], tr[data-code]');
    if(!el) return 'no-row';
    var r=el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
      clientX:Math.round(r.left+40),clientY:Math.round(r.top+10)}));
    return 'ok';
  })()`));
  await sleep(300);
  console.log('菜单按钮:', await ev(`JSON.stringify([].slice.call(document.querySelectorAll('#ctxMenu [data-act]')).map(function(b){return b.dataset.act}))`));
  console.log('点 copy:', await ev(`(function(){
    var b=document.querySelector('#ctxMenu [data-act="copy"]');
    if(!b) return 'miss';
    b.click();
    return 'clicked';
  })()`));
  await sleep(900);
  console.log('toast:', await ev('(function(){return (document.getElementById("toast")||{}).textContent||"(空)"})()'));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
