/* 左侧导航截图 + 结构断言：三段顺序、按钮顺序、有没有溢出
 * 用法：node tools/rail-shot.js out.png
 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const OUT = process.argv[2] || 'rail.png';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pend.delete(i); rej(new Error(method + ' 超时')); }, ms || 25000);
    pend.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.error) throw new Error('CDP ' + JSON.stringify(m.error));
    const ex = m.result && m.result.exceptionDetails;
    if (ex) throw new Error('页面异常 ' + ((ex.exception && ex.exception.description) || ex.text));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.enable');
  await send('Runtime.enable');

  /* 清三层遮挡 */
  await ev('(function(){var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("discOk");if(d)d.click();return 1})()');
  await sleep(900);
  await ev('(function(){var b=[].slice.call(document.querySelectorAll("button")).filter(function(x){return x.textContent.indexOf("知道了")>=0})[0];if(b)b.click();return 1})()');
  await sleep(700);
  await ev('(function(){[].slice.call(document.querySelectorAll(".mask,#mask,.gd-mask,.disc-mask")).forEach(function(x){x.style.display="none"});return 1})()');
  await sleep(400);

  const dump = await ev(`(function(){
    var nav=document.getElementById('viewNav');
    var kids=[].slice.call(nav.children);
    var items=kids.map(function(k){
      if(k.classList.contains('rail-sep')) return {t:'sep', txt:k.textContent.trim()};
      var r=k.getBoundingClientRect();
      return {t:'btn', v:k.dataset.view, txt:k.textContent.replace(/EXT/,'').trim(),
              top:Math.round(r.top), h:Math.round(r.height),
              on:k.classList.contains('on'), core:k.classList.contains('core'),
              ext:!!k.querySelector('.ext')};
    });
    var navR=nav.getBoundingClientRect();
    return JSON.stringify({
      order: items.map(function(x){return x.t==='sep' ? ('[' + x.txt + ']') : x.txt}),
      seps: items.filter(function(x){return x.t==='sep'}).map(function(x){return x.txt}),
      cores: items.filter(function(x){return x.core}).map(function(x){return x.txt}),
      exts: items.filter(function(x){return x.ext}).map(function(x){return x.txt}),
      navTop: Math.round(navR.top), navH: Math.round(navR.height),
      scrollH: nav.scrollHeight, clientH: nav.clientHeight,
      overflow: nav.scrollHeight > nav.clientHeight + 1,
      first: items[1] && items[1].top, last: items[items.length-1].top,
      coreTops: items.filter(function(x){return x.core}).map(function(x){return x.top})
    });
  })()`);
  console.log(dump);

  const railBox = await ev(`(function(){var r=document.querySelector('.rail').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`);
  const rb = JSON.parse(railBox);
  await sleep(300);
  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: rb.x, y: rb.y, width: rb.w, height: rb.h, scale: 2 }
  }, 20000);
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
