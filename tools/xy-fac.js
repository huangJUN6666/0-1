/* 逐因子对照：把同一只票的 六爻 / 梅花 / 周易 三项打分逐条摊开 */
const http = require('http');
const P = process.env.P || '9337';
const CODES = (process.env.CODES || '000001,000035,000088,000408,000716,600519,600036,300750').split(',');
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
  await sleep(2500);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1500);
  await ev('(function(){try{xyRun(true);return "ok"}catch(e){return "ERR "+e.message}})()');
  await sleep(500);

  const out = await ev(`(function(){
    var codes = ${JSON.stringify(CODES)};
    var d0 = XY.dayList[0];
    var head = '起卦日 ' + xyDateKey(XY.at) + ' | 目标日 ' + d0.text
      + ' | 月建 ' + d0.month.text + d0.month.elem + ' | 日辰 ' + d0.day.text
      + ' | 旬空 ' + d0.kong.map(function(k){return XY_ZHI[k];}).join('');
    var out = [head, ''];
    codes.forEach(function(c){
      var s = UNIVERSE.filter(function(x){return x.code===c;})[0];
      if(!s){ out.push(c + ' 未在股票池'); return; }
      var L = xyLiuRow(s), M = xyMeiRow(s), Z = xyZhouRow(s);
      var ld = L.days[0], md = M.days[0], zd = Z.days[0];
      out.push('==== ' + c + ' ' + s.name + ' | 本卦 ' + ld.gua.benName + ' 动' + ld.dong
        + ' → ' + ld.gua.bianName + ' | 总分 六爻' + Math.round(ld.score*10)/10
        + ' 梅花' + Math.round(md.score*10)/10 + ' 周易' + Math.round(zd.score*10)/10);
      out.push('  [六爻] 用神 ' + ld.yong.liuqin + ld.yong.zhi + ld.yong.elem + ' 第' + ld.yong.pos + '爻'
        + (ld.yong.shi?'持世':'') + (ld.yongFu?'（伏）':'')
        + ' | 世 ' + (ld.lines.filter(function(l){return l.shi;})[0]||{}).zhi
        + (ld.lines.filter(function(l){return l.shi;})[0]||{}).elem
        + ' | 应 ' + (ld.lines.filter(function(l){return l.ying;})[0]||{}).zhi);
      ld.factors.forEach(function(f){ out.push('      ' + (f.d>0?'+':'') + f.d + '  ' + f.k + '  ' + f.v); });
      out.push('  [梅花] 体' + md.gua.tiTri + md.gua.tiElem + ' 用' + md.gua.yongTri + md.gua.yongElem
        + ' 互' + md.gua.huName + ' 变' + md.gua.bianName + ' | 外应时局 ' + md.gua.wy.name);
      md.factors.forEach(function(f){ out.push('      ' + (f.d>0?'+':'') + (Math.round(f.d*10)/10) + '  ' + f.k + '  ' + f.v); });
      out.push('  [周易]');
      zd.factors.forEach(function(f){ out.push('      ' + (f.d>0?'+':'') + (Math.round(f.d*10)/10) + '  ' + f.k + '  ' + f.v); });
      out.push('');
    });
    return out.join('\\n');
  })()`);
  console.log(out);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
