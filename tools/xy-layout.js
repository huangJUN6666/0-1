/* 检查：表头与数据列是否对齐 + 全市场卦象分布是否已分散 */
const http = require('http');
const P = process.env.P || '9337';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5190') > 0) || list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Page.reload', { ignoreCache: true });
  await sleep(2600);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1600);
  await ev('(function(){var b=document.querySelector("[data-xy]");if(b)b.click();return 1})()');
  await sleep(700);

  console.log('--- 表头 / 首行单元格 ---');
  console.log(await ev(`(function(){
    XY.sys='mei'; xyRun(true);
    var h = document.querySelector('.xy-row.hd') || document.querySelector('.xy-hd');
    var r = document.querySelectorAll('.xy-row')[0];
    return JSON.stringify({
      表头: h ? h.innerText.replace(/\\n/g,' | ') : '(未找到)',
      首行: r ? r.innerText.replace(/\\n/g,' | ') : '(未找到)',
      表头子元素数: h ? h.children.length : 0,
      首行子元素数: r ? r.children.length : 0
    }, null, 1);
  })()`));

  console.log('\n--- 全市场卦象分布（一数起卦）---');
  console.log(await ev(`(function(){
    var m = {}, up = {}, low = {}, dong = {};
    UNIVERSE.forEach(function(s){
      var g = xyCodeGua(s.code, 6);
      m[g.benName] = (m[g.benName]||0)+1;
      up[g.upper] = (up[g.upper]||0)+1;
      low[g.lower] = (low[g.lower]||0)+1;
      dong[g.dong] = (dong[g.dong]||0)+1;
    });
    var cnt = Object.keys(m).length;
    var vals = Object.keys(m).map(function(k){return m[k];}).sort(function(a,b){return a-b;});
    return JSON.stringify({
      总数: UNIVERSE.length,
      不同本卦数: cnt,
      上卦分布: up, 下卦分布: low, 动爻分布: dong,
      最少的卦: vals[0], 最多的卦: vals[vals.length-1],
      中位数: vals[Math.floor(vals.length/2)]
    }, null, 1);
  })()`));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
