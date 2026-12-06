/* 确认分池视图顶部那行说明已经消失，且顶栏没有留空档
 * 用法：H=5173 node tools/stg-shot.js out.png
 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const OUT = process.argv[2] || 'stg.png';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 20000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, 30000);
    if (m.error) throw new Error('CDP: ' + JSON.stringify(m.error));
    const ex = m.result && m.result.exceptionDetails;
    if (ex) throw new Error('页面异常: ' + (ex.exception && ex.exception.description || ex.text));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.enable', {}, 5000);
  await send('Runtime.enable', {}, 5000);
  await ev(`(function(){var i=document.getElementById('intro');if(i)i.remove();
    var d=document.getElementById('discOk');if(d)d.click();return 1})()`);
  await sleep(900);
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0})[0];if(b)b.click();return !!b})()`);
  await sleep(600);
  await ev(`(function(){[].slice.call(document.querySelectorAll('.mask,#mask,.gd-mask')).forEach(function(x){x.style.display='none'});return 1})()`);
  await ev(`(function(){try{setView('screen')}catch(e){} return 1})()`);
  await sleep(2500);

  console.log(await ev(`(function(){
    var el=document.getElementById('stgNow');
    if(!el) return 'no #stgNow';
    var r=el.getBoundingClientRect();
    var cs=getComputedStyle(el);
    return JSON.stringify({
      hidden: el.hidden,
      display: cs.display,
      text: el.innerText.replace(/\\n/g,' '),
      w: Math.round(r.width), h: Math.round(r.height),
      resMode: (typeof state!=='undefined')?state.resMode:null
    });
  })()`));

  const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
