/* 看某一档权重下，三法前十名的卦象与分值，判断分歧是「近分翻转」还是「系统性相反」 */
const http = require('http');
const P = process.env.P || '9337';
const W = Number(process.env.W || 2.8), L = Number(process.env.L || 0.35);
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
  await ev('(function(){try{xyRun(true);return 1}catch(e){return "ERR "+e.message}})()');
  await sleep(500);

  const out = await ev(`(function(){
    var N = 240, W = ${W}, L = ${L};
    var all = UNIVERSE.slice().sort(function(a,b){ return a.code < b.code ? -1 : 1; });
    var step = Math.floor(all.length / N) || 1;
    var list = []; for(var i = 0; i < all.length && list.length < N; i += step) list.push(all[i]);
    XY_GUAQI_W.zhou = W; XY_GUAQI_W.liu = W; XY_GUAQI_W.mei = W;
    XY_SELF_W.liuYong = L; XY_SELF_W.meiTiYong = L;
    var res = {};
    ['zhou','liu','mei'].forEach(function(k){
      var build = k==='zhou'?xyZhouRow:(k==='mei'?xyMeiRow:xyLiuRow);
      var rows = list.map(function(s){ var r = build(s); r._s = s; return r; });
      rows.sort(function(a,b){ return (b.agg.score-a.agg.score)||(b.agg.up-a.agg.up)||(b.agg.zt-a.agg.zt); });
      var allScores = {};
      rows.forEach(function(r){ var kk = Math.round(r.agg.score*100); allScores[kk] = (allScores[kk]||0)+1; });
      res[k] = {
        top: rows.slice(0, 12).map(function(r){
          return r._s.code + ' ' + r._s.name + ' | ' + (r.days[0].gua.benName) + '动' + r.days[0].dong
            + ' | 分' + (Math.round(r.agg.score*10)/10) + ' | ' + r.agg.up + '%';
        }),
        distinct: Object.keys(allScores).length,
        topDup: (function(){
          var ks = rows.slice(0,12).map(function(r){ return Math.round(r.agg.score*100); });
          var m = {}; ks.forEach(function(k2){ m[k2]=(m[k2]||0)+1; });
          return Object.keys(m).map(function(k2){ return k2+'×'+m[k2]; }).join(' ');
        })()
      };
    });
    var out = [];
    ['zhou','liu','mei'].forEach(function(k){
      out.push('===== ' + k + '  不同分值 ' + res[k].distinct + ' 个 | 前12分值分布 ' + res[k].topDup);
      res[k].top.forEach(function(t){ out.push('   ' + t); });
    });
    return out.join('\\n');
  })()`);
  console.log('权重 W=' + W + ' L=' + L);
  console.log(out);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
