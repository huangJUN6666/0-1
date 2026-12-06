/* 六爻 vs 梅花 背离归因：逐只打印 本卦 / 动爻 / 六爻用神 / 梅花体用 / 两法分值 */
const http = require('http');

const P = process.env.P || '9337';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5190') > 0) || list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Page.reload', { ignoreCache: true });
  await sleep(2500);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1500);
  await ev('(function(){try{xyRun(true);return "ok"}catch(e){return "ERR "+e.message}})()');
  await sleep(600);

  const out = await ev(`(function(){
    var N = 240;
    var all = UNIVERSE.slice().sort(function(a,b){ return a.code < b.code ? -1 : 1; });
    var step = Math.floor(all.length / N) || 1;
    var list = []; for(var i = 0; i < all.length && list.length < N; i += step) list.push(all[i]);
    var rows = list.map(function(s){
      var L = xyLiuRow(s), M = xyMeiRow(s), Z = xyZhouRow(s);
      var ld = L.days[0], md = M.days[0];
      return {
        code: s.code, name: s.name,
        gua: ld.gua.benName, dong: ld.dong,
        liuYong: ld.yong.elem + ld.yong.zhi + (ld.yong.shi ? '世' : ''),
        liuPos: ld.yong.pos,
        ti: md.gua.tiElem + md.gua.tiTri, yong: md.gua.yongElem + md.gua.yongTri,
        rel: md.key,
        ls: Math.round(ld.score*10)/10, ms: Math.round(md.score*10)/10, zs: Math.round(Z.days[0].score*10)/10,
        lu: ld.up, mu: md.up, zu: Z.up
      };
    });
    function sp(key){
      var a = rows.slice().sort(function(x,y){return y[key]-x[key];});
      var rank = {}; a.forEach(function(r,i){ rank[r.code]=i; });
      return rank;
    }
    var rl = sp('ls'), rm = sp('ms'), rz = sp('zs');
    function sp2(A,B){ var n=rows.length,d2=0; rows.forEach(function(r){var d=A[r.code]-B[r.code]; d2+=d*d;}); return Math.round((1-6*d2/(n*(n*n-1)))*1000)/1000; }
    /* 按 六爻用神五行 分组，看组内两法相关 */
    var groups = {};
    rows.forEach(function(r){
      var k = r.liuYong[0];
      (groups[k] = groups[k] || []).push(r);
    });
    var gstat = {};
    Object.keys(groups).forEach(function(k){
      var g = groups[k];
      var ms = g.map(function(r){return r.ms;}), ls = g.map(function(r){return r.ls;});
      var am = ms.reduce(function(a,b){return a+b;},0)/g.length;
      var al = ls.reduce(function(a,b){return a+b;},0)/g.length;
      var rels = {}; g.forEach(function(r){ rels[r.rel] = (rels[r.rel]||0)+1; });
      gstat[k] = { n: g.length, 六爻均分: Math.round(al*10)/10, 梅花均分: Math.round(am*10)/10, 梅花体用关系: rels };
    });
    /* 体五行分组 */
    var tg = {};
    rows.forEach(function(r){ var k=r.ti[0]; (tg[k]=tg[k]||[]).push(r); });
    var tstat = {};
    Object.keys(tg).forEach(function(k){
      var g = tg[k];
      tstat[k] = { n:g.length,
        六爻均分: Math.round(g.reduce(function(a,r){return a+r.ls;},0)/g.length*10)/10,
        梅花均分: Math.round(g.reduce(function(a,r){return a+r.ms;},0)/g.length*10)/10 };
    });
    return JSON.stringify({
      秩相关: { 六爻梅花: sp2(rl,rm), 六爻周易: sp2(rl,rz), 梅花周易: sp2(rm,rz) },
      按六爻用神五行分组: gstat,
      按梅花体五行分组: tstat,
      样例: rows.slice(0,20).map(function(r){ return [r.code,r.name,r.gua+'动'+r.dong,'六爻用神'+r.liuYong,'梅花体'+r.ti+'用'+r.yong,r.rel,'六爻'+r.ls,'梅花'+r.ms,'周易'+r.zs].join(' | '); })
    }, null, 1);
  })()`);
  console.log(out);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
