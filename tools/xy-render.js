/* 玄学面板渲染体检：三套体系各切一遍，统计行数、异常、断语完整性 */
const http = require('http');
const fs = require('fs');
const P = process.env.P || '9337';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5190') > 0) || list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const errs = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errs.push(JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text));
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable');
  await send('Page.reload', { ignoreCache: true });
  await sleep(2600);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1600);

  /* 打开玄学面板 */
  console.log('openXy =', await ev('(function(){try{var b=document.querySelector("[data-xy]")||document.querySelector("#xyBtn");if(b){b.click();return "clicked"}return "no button"}catch(e){return "ERR "+e.message}})()'));
  await sleep(800);

  for (const sys of ['liu', 'zhou', 'mei']) {
    const r = await ev(`(function(){
      try{
        XY.sys = '${sys}';
        xyRun(true);
        var rows = document.querySelectorAll('.xy-row');
        var r0 = XY.rows[0];
        var d0 = r0 && r0.days[0];
        var fac = d0 ? d0.factors.map(function(f){return (f.d>=0?'+':'')+f.d+' '+f.k+' '+f.v;}) : [];
        return JSON.stringify({
          行数: rows.length,
          首名: r0 ? (r0.s.code + ' ' + r0.s.name) : null,
          首名概率: d0 ? d0.up : null,
          断语: d0 ? d0.duan : null,
          因子数: fac.length,
          因子: fac,
          综合: r0 ? r0.agg : null
        }, null, 1);
      }catch(e){ return 'ERR ' + e.message + '\\n' + e.stack; }
    })()`);
    console.log('\n===== ' + sys + ' =====');
    console.log(r);
    await sleep(400);
  }
  console.log('\n异常数 =', errs.length, errs.slice(0, 5));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) {
    fs.writeFileSync('tools/_xy-panel.png', Buffer.from(shot.result.data, 'base64'));
    console.log('截图 -> tools/_xy-panel.png');
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
