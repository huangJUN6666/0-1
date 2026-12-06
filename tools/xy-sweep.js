/* 权重扫描：卦气倍率 × 各法专属项收敛系数 × 梅花爻辞权重
 * 用 tools/xy-sample.json 的固定抽样（240 只），保证各档之间可比 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const P = process.env.P || '9337';
const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'xy-sample.json'), 'utf8')).codes;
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
  await sleep(1800);
  await ev('(function(){try{xyRun(true);return 1}catch(e){return "ERR "+e.message}})()');
  await sleep(500);

  const Ws = (process.env.WS || '1.7,2.2,2.8,3.4,4.0').split(',').map(Number);
  const Ls = (process.env.LS || '0.5,0.35,0.22').split(',').map(Number);
  const CIs = (process.env.CIS || '0.8').split(',').map(Number);
  const out = await ev(`(function(){
    var SAMPLE = ${JSON.stringify(SAMPLE)};
    var byCode = {};
    UNIVERSE.forEach(function(s){ byCode[s.code] = s; });
    var list = SAMPLE.map(function(c){ return byCode[c]; }).filter(Boolean);
    var lines = [];
    function run(W, L, CI){
      XY_GUAQI_W.zhou = W; XY_GUAQI_W.liu = W; XY_GUAQI_W.mei = W;
      XY_SELF_W.liuYong = L; XY_SELF_W.meiTiYong = L;
      if(typeof XY_MEI_CI_W !== 'undefined') XY_MEI_CI_W = CI;
      var codes = {};
      ['zhou','liu','mei'].forEach(function(k){
        var build = k==='zhou'?xyZhouRow:(k==='mei'?xyMeiRow:xyLiuRow);
        var rows = list.map(function(s){ var r = build(s); r._s = s; return r; });
        rows.sort(function(a,b){ return (b.agg.score-a.agg.score)||(b.agg.up-a.agg.up)||(b.agg.zt-a.agg.zt); });
        codes[k] = rows.map(function(r){ return r._s.code; });
      });
      function ov(a,b,n){ var t={}; a.slice(0,n).forEach(function(c){t[c]=1}); return b.slice(0,n).filter(function(c){return t[c]}).length; }
      function sp(a,b){
        var n=a.length, ra={}, rb={};
        a.forEach(function(c,i){ra[c]=i}); b.forEach(function(c,i){rb[c]=i});
        var d2=0; a.forEach(function(c){ var d=ra[c]-rb[c]; d2+=d*d; });
        return 1-6*d2/(n*(n*n-1));
      }
      return {
        n: list.length,
        f5: [ov(codes.zhou,codes.liu,5), ov(codes.zhou,codes.mei,5), ov(codes.liu,codes.mei,5)],
        f10:[ov(codes.zhou,codes.liu,10),ov(codes.zhou,codes.mei,10),ov(codes.liu,codes.mei,10)],
        f20:[ov(codes.zhou,codes.liu,20),ov(codes.zhou,codes.mei,20),ov(codes.liu,codes.mei,20)],
        f30:[ov(codes.zhou,codes.liu,30),ov(codes.zhou,codes.mei,30),ov(codes.liu,codes.mei,30)],
        sp: [sp(codes.zhou,codes.liu), sp(codes.zhou,codes.mei), sp(codes.liu,codes.mei)]
      };
    }
    var Ws = ${JSON.stringify(Ws)}, Ls = ${JSON.stringify(Ls)}, CIs = ${JSON.stringify(CIs)};
    var combos = [];
    Ws.forEach(function(W){ Ls.forEach(function(L){ CIs.forEach(function(C){ combos.push([W, L, C]); }); }); });
    var out = [];
    out.push('样本 ' + list.length + ' 只（固定）');
    out.push('  W    L   CI | 前5(周爻/周梅/爻梅) 前10  前20  前30 | 秩相关(周爻/周梅/爻梅)');
    combos.forEach(function(c){
      var r = run(c[0], c[1], c[2]);
      function f(a){ return a.map(function(v){return (v<10?' ':'')+v}).join('/'); }
      out.push('  ' + c[0].toFixed(1) + '  ' + c[1].toFixed(2) + '  ' + c[2].toFixed(1) + ' |  ' + f(r.f5) + '  ' + f(r.f10) + '  ' + f(r.f20) + '  ' + f(r.f30)
        + ' | ' + r.sp.map(function(v){return v.toFixed(2)}).join(' / '));
    });
    return out.join('\\n');
  })()`);
  console.log(out);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
