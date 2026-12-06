/* 玄学三法对照：同一批票分别用 周易 / 六爻 / 梅花 排序，看前五重合度与相关性 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const P = process.env.P || '9337';
/* 玄学模板：x1 玄一（v2.7 之前）/ x2 玄二（卦气主轴）。默认玄二。
 * 两套模板的卦完全一样，只是断法与标度不同 —— 用同一份样本跑，正好看出「卦气到底改变了什么」。 */
const TPL = process.env.TPL || 'x2';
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
  await sleep(2500);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  console.log('加载行情…');
  console.log('applySource =', await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)'));
  await sleep(1500);

  /* 初始化玄学上下文（起卦日 / 目标日 / 月建日建） */
  console.log('xyRun =', await ev('(function(){try{xyRun(true);return "ok, days="+XY.dayList.length+" 起卦="+xyDateKey(XY.at)}catch(e){return "ERR "+e.message}})()'));
  await sleep(600);

  const report = await ev(`(function(){
    var SAMPLE = ${JSON.stringify(SAMPLE)};
    /* 先把模板落地再算：build 函数读的是 XY_GUAQI_W / XY_SELF_W / XY_MEI_CI_W 这几个全局量，
     * 不先 xyApplyTpl 的话，跑出来的还是面板上一次用的那套系数。 */
    XY.tpl = ${JSON.stringify(TPL)};
    xyApplyTpl();
    var byCode = {};
    UNIVERSE.forEach(function(s){ byCode[s.code] = s; });
    var list = SAMPLE.map(function(c){ return byCode[c]; }).filter(Boolean);
    var sysName = {liu:'六爻', zhou:'周易', mei:'梅花'};
    var out = {};

    ['zhou','liu','mei'].forEach(function(k){
      var build = k==='zhou'?xyZhouRow:(k==='mei'?xyMeiRow:xyLiuRow);
      var rows = list.map(function(s){ var r = build(s); r._s = s; return r; });
      rows.sort(function(a,b){ return (b.agg.score-a.agg.score)||(b.agg.up-a.agg.up)||(b.agg.zt-a.agg.zt); });
      var ups = rows.map(function(r){return r.agg.up;});
      out[k] = {
        top5: rows.slice(0,5).map(function(r){return r._s.code+':'+r._s.name+'('+r.agg.up+'%)'}),
        top10codes: rows.slice(0,10).map(function(r){return r._s.code}),
        allCodes: rows.map(function(r){return r._s.code}),
        min: Math.min.apply(null,ups), max: Math.max.apply(null,ups),
        mean: Math.round(ups.reduce(function(a,b){return a+b;},0)/ups.length*10)/10,
        distinct: (function(){var m={};ups.forEach(function(v){m[v]=1});return Object.keys(m).length;})()
      };
    });

    /* 前五 / 前十重合 */
    function ov(a,b,n){ var t={}; a.slice(0,n).forEach(function(c){t[c]=1}); return b.slice(0,n).filter(function(c){return t[c]}).length; }
    /* Spearman 秩相关（全样本） */
    function spearman(a,b){
      var n=a.length, ra={}, rb={};
      a.forEach(function(c,i){ra[c]=i;}); b.forEach(function(c,i){rb[c]=i;});
      var d2=0; a.forEach(function(c){ var d=ra[c]-rb[c]; d2+=d*d; });
      return Math.round((1-6*d2/(n*(n*n-1)))*1000)/1000;
    }
    return JSON.stringify({
      样本数: list.length,
      模板: XY.tpl + ' · ' + xyTpl().name,
      /* 玄一不该出现卦气因子（倍率 0 时干脆不生成），出现就说明模板没落地 */
      含卦气项: (function(){
        var r = xyZhouRow(list[0]);
        return r.days.some(function(d){
          return (d.factors || []).some(function(f){ return f.k === '卦气' || f.k === '卦德'; });
        });
      })(),
      前五: { 周易: out.zhou.top5, 六爻: out.liu.top5, 梅花: out.mei.top5 },
      重合: {
        '前5': { '周易∩六爻': ov(out.zhou.allCodes, out.liu.allCodes, 5), '周易∩梅花': ov(out.zhou.allCodes, out.mei.allCodes, 5), '六爻∩梅花': ov(out.liu.allCodes, out.mei.allCodes, 5) },
        '前10': { '周易∩六爻': ov(out.zhou.allCodes, out.liu.allCodes, 10), '周易∩梅花': ov(out.zhou.allCodes, out.mei.allCodes, 10), '六爻∩梅花': ov(out.liu.allCodes, out.mei.allCodes, 10) },
        '前20': { '周易∩六爻': ov(out.zhou.allCodes, out.liu.allCodes, 20), '周易∩梅花': ov(out.zhou.allCodes, out.mei.allCodes, 20), '六爻∩梅花': ov(out.liu.allCodes, out.mei.allCodes, 20) },
        '前30': { '周易∩六爻': ov(out.zhou.allCodes, out.liu.allCodes, 30), '周易∩梅花': ov(out.zhou.allCodes, out.mei.allCodes, 30), '六爻∩梅花': ov(out.liu.allCodes, out.mei.allCodes, 30) }
      },
      秩相关: {
        '周易~六爻': spearman(out.zhou.allCodes, out.liu.allCodes),
        '周易~梅花': spearman(out.zhou.allCodes, out.mei.allCodes),
        '六爻~梅花': spearman(out.liu.allCodes, out.mei.allCodes)
      },
      分值分布: {
        周易: {min:out.zhou.min, max:out.zhou.max, mean:out.zhou.mean, 不同分值数:out.zhou.distinct},
        六爻: {min:out.liu.min, max:out.liu.max, mean:out.liu.mean, 不同分值数:out.liu.distinct},
        梅花: {min:out.mei.min, max:out.mei.max, mean:out.mei.mean, 不同分值数:out.mei.distinct}
      }
    }, null, 1);
  })()`);
  console.log(report);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
