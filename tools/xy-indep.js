/* 三法「独立成分」检验：扣掉卦气之后，三法还剩多少相关性？
 *
 * 动机：玄二把卦气（卦德 / 卦体 / 卦宫旺衰）做成三法共用的主轴，三法一致性从 0.02 拉到 0.94。
 * 但「一致」有两种可能：
 *   ① 三套独立体系各自算出同一个答案 —— 这叫互证，是真信息；
 *   ② 我给了它们同一份底子，一致是设计出来的 —— 这叫同源，是循环论证。
 * 区分办法：把每只票的卦气项从总分里剔掉，剩下的「各法专属部分」再排一次序。
 *   若残差仍正相关 → ①；若残差趋零或转负 → ②。
 *
 * 用法：node tools/xy-indep.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const P = process.env.P || '9337';
const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'xy-sample.json'), 'utf8')).codes;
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
  await sleep(2600);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1500);
  await ev('(function(){xyRun(true);return 1})()');
  await sleep(600);

  const out = await ev(`(function(){
    var SAMPLE = ${JSON.stringify(SAMPLE)};
    var byCode = {};
    UNIVERSE.forEach(function(s){ byCode[s.code] = s; });
    var list = SAMPLE.map(function(c){ return byCode[c]; }).filter(Boolean);
    /* 卦气项：这三类都是 xyGuaQi 生成的共用底子，与各法取用无关 */
    var GQ = { '卦气':1, '卦德':1, '之卦':1, '卦体':1 };

    function spearman(a,b){
      var n=a.length, ra={}, rb={};
      a.forEach(function(c,i){ra[c]=i;}); b.forEach(function(c,i){rb[c]=i;});
      var d2=0; a.forEach(function(c){ var d=ra[c]-rb[c]; d2+=d*d; });
      return Math.round((1-6*d2/(n*(n*n-1)))*1000)/1000;
    }
    function rankBy(rows, key){
      return rows.slice().sort(function(x,y){ return (y[key]-x[key]) || (x.code<y.code?-1:1); }).map(function(r){return r.code;});
    }
    function pearson(a,b){
      var n=a.length, ma=0, mb=0;
      for(var i=0;i<n;i++){ma+=a[i];mb+=b[i];} ma/=n; mb/=n;
      var sa=0, sb=0, sab=0;
      for(var i=0;i<n;i++){var da=a[i]-ma, db=b[i]-mb; sa+=da*da; sb+=db*db; sab+=da*db;}
      return (sa&&sb) ? Math.round(sab/Math.sqrt(sa*sb)*1000)/1000 : 0;
    }

    var res = {};
    ['x1','x2'].forEach(function(tpl){
      XY.tpl = tpl; xyApplyTpl();
      var rows = { zhou:[], liu:[], mei:[] };
      list.forEach(function(s){
        [['zhou',xyZhouRow],['liu',xyLiuRow],['mei',xyMeiRow]].forEach(function(kv){
          var d = kv[1](s).days[0];
          var gq = 0, tot = 0;
          d.factors.forEach(function(f){
            tot += f.d;
            if(GQ[f.k]) gq += f.d;
          });
          rows[kv[0]].push({ code: s.code, total: tot, gq: gq, res: tot - gq });
        });
      });
      var pairs = [['周易~六爻','zhou','liu'],['周易~梅花','zhou','mei'],['六爻~梅花','liu','mei']];
      var r = { 模板: tpl, 总相关: {}, 残差相关: {}, 卦气方差占比: {} };
      pairs.forEach(function(p){
        r.总相关[p[0]] = spearman(rankBy(rows[p[1]],'total'), rankBy(rows[p[2]],'total'));
        r.残差相关[p[0]] = spearman(rankBy(rows[p[1]],'res'), rankBy(rows[p[2]],'res'));
      });
      /* 卦气占各法分数的方差比例 —— 说明「共用底子」在每一法里有多重 */
      ['zhou','liu','mei'].forEach(function(k){
        var t = rows[k].map(function(x){return x.total;});
        var g = rows[k].map(function(x){return x.gq;});
        var vg = pearson(g,g), vt = pearson(t,t);
        /* 用协方差口径：var(g)/var(t) */
        var n=t.length, mt=0, mg=0;
        for(var i=0;i<n;i++){mt+=t[i];mg+=g[i];} mt/=n; mg/=n;
        var vt2=0, vg2=0, c2=0;
        for(var i=0;i<n;i++){var dt=t[i]-mt, dg=g[i]-mg; vt2+=dt*dt; vg2+=dg*dg; c2+=dt*dg;}
        var share = vt2 ? Math.round(vg2/vt2*1000)/1000 : 0;
        r.卦气方差占比[k] = { 方差比: share, 与总分相关: vt2?Math.round(c2/Math.sqrt(vt2*vg2)*1000)/1000:0 };
      });
      res[tpl] = r;
    });
    return JSON.stringify(res, null, 1);
  })()`);
  console.log(out);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
