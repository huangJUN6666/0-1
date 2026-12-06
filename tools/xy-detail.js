/* 玄学详情页回归：点进一行，检查三法详情都渲染出因子、无长小数、无异常 */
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
    if (m.method === 'Runtime.exceptionThrown') errs.push(String(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text).split('\n')[0]);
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
  await ev('(function(){var b=document.querySelector("[data-xy]");if(b)b.click();return 1})()');
  await sleep(700);

  for (const sys of ['liu', 'zhou', 'mei']) {
    const r = await ev(`(function(){
      try{
        XY.sys='${sys}'; xyRun(true);
        var row = document.querySelector('.xy-row');
        if(!row) return 'no row';
        row.click();
        var box = document.getElementById('xyBody');
        var txt = box ? box.innerText : '';
        var long = (txt.match(/\\d+\\.\\d{4,}/g) || []).slice(0, 5);
        return JSON.stringify({
          详情容器: box ? (box.id || box.className) : '(未找到)',
          文本长度: txt.length,
          长小数: long,
          含合参: txt.indexOf('三法合参') >= 0,
          片段: txt.slice(0, 260).replace(/\\n/g, ' / ')
        }, null, 1);
      }catch(e){ return 'ERR ' + e.message; }
    })()`);
    console.log('\n===== 详情 · ' + sys + ' =====');
    console.log(r);
    await sleep(500);
  }
  console.log('\n异常数 =', errs.length, errs.slice(0, 4));
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) {
    fs.writeFileSync('tools/_xy-detail.png', Buffer.from(shot.result.data, 'base64'));
    console.log('截图 -> tools/_xy-detail.png');
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
