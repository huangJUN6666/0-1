/* 用「可信事件」测右键菜单：CDP Input.dispatchMouseEvent 走真实鼠标路径，
 * 和用户真按右键/左键一致（合成的 el.click() 不算用户手势，剪贴板会被拦）。
 * 用法：node tools/ctx-real.js
 */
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

  /* 找一行，拿到中心坐标 */
  const pos = await ev(`(function(){
    var el=document.querySelector('.prow[data-code], tr[data-code]');
    if(!el) return '';
    var r=el.getBoundingClientRect();
    return JSON.stringify({x:Math.round(r.left+80), y:Math.round(r.top+r.height/2), code:el.dataset.code});
  })()`);
  if (!pos) { console.error('没有可点的行'); process.exit(1); }
  const p = JSON.parse(pos);
  console.log('目标行：' + p.code + ' @ ' + p.x + ',' + p.y);

  /* 真右键 */
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'right', buttons: 2, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'right', buttons: 0, clickCount: 1 });
  await sleep(400);
  console.log('菜单：', await ev(`(function(){var m=document.getElementById('ctxMenu');return m&&!m.hidden?m.innerText.replace(/\\n/g,' | '):'(没弹)'})()`));

  if (process.env.SHOT) {
    const s = await send('Page.captureScreenshot', { format: 'png' }, 20000);
    require('fs').writeFileSync(process.env.SHOT, Buffer.from(s.result.data, 'base64'));
    console.log('截图:', process.env.SHOT);
  }

  /* 菜单项坐标 */
  const item = await ev(`(function(){
    var b=document.querySelector('#ctxMenu [data-act="watch"]');
    if(!b) return '';
    var r=b.getBoundingClientRect();
    return JSON.stringify({x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)});
  })()`);
  if (!item) { console.error('菜单里没有 watch 项'); process.exit(1); }
  const it = JSON.parse(item);
  const before = await ev('JSON.stringify(getWatch())');

  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: it.x, y: it.y, button: 'left', buttons: 1, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: it.x, y: it.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(600);
  const after = await ev('JSON.stringify(getWatch())');
  console.log('自选：' + before + ' → ' + after);
  console.log('toast：', await ev('(function(){return (document.getElementById("toast")||{}).textContent||"(空)"})()'));

  /* 再右键 → 复制代码（这次是可信手势，剪贴板应该能过） */
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'right', buttons: 2, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'right', buttons: 0, clickCount: 1 });
  await sleep(400);
  const ci = await ev(`(function(){
    var b=document.querySelector('#ctxMenu [data-act="copy"]');
    if(!b) return '';
    var r=b.getBoundingClientRect();
    return JSON.stringify({x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)});
  })()`);
  if (ci) {
    const c = JSON.parse(ci);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(900);
    console.log('复制 toast：', await ev('(function(){return (document.getElementById("toast")||{}).textContent||"(空)"})()'));
  }
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
