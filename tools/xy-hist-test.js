/* 玄学「历史回看」联调：造几天假存档 → 开面板 → 点日期 → 点今天
 * 用法：node tools/xy-hist-test.js   （需要 9334 上开着 5180 的页面）
 */
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5180') > 0);
  if (!page) throw new Error('找不到 5180 的页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    const res = r.result;
    if (res && res.exceptionDetails) return 'THROW: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text);
    return res && res.result ? res.result.value : undefined;
  };

  /* 等行情到手 */
  for (let i = 0; i < 30; i++) {
    const n = await ev('(function(){try{return String(UNIVERSE.length)}catch(e){return "err:"+e.message}})()');
    if (n && n !== '0' && n.indexOf('err') !== 0) { console.log('UNIVERSE =', n); break; }
    if (i === 29) { console.log('行情没拉到，中止:', n, await ev('String(state.msg||"")')); process.exit(1); }
    await sleep(2000);
  }
  /* A+B 池子要靠涨停历史分池，等它回来再起卦 */
  for (let i = 0; i < 20; i++) {
    const ok = await ev('(function(){try{return !!(ZT_HIST&&ZT_HIST.ok)}catch(e){return false}})()');
    if (ok) { console.log('ZT_HIST ok'); break; }
    await sleep(1500);
  }
  /* 强制走一次自动刷新：这一步会把 UNIVERSE 换成新一批行对象，
   * 涨停历史必须跟着贴回去，否则 A+B 这些池子会全空（曾经的真 bug） */
  await ev('(function(){TICK_AT=0;return tickRefresh()})()');
  await sleep(1500);
  console.log('自动刷新后池子 =', await ev('JSON.stringify(xyPoolCounts())'));

  /* 造两天假存档：昨天的六爻 A+B，前天六爻 A+B。HTML 用醒目标记，方便断言 */
  console.log('seed:', await ev(`(function(){
    var mk = function(d, tag){
      return { date:d, sys:'liu', pool:1, span:3, day0:d, n:2, at:Date.now()-86400000,
        html:'<div class="xy-head"><span>#</span></div>'
          + '<div class="xy-row" data-code="000001"><span class="rk">1</span>'
          + '<span class="nm"><b>存档票' + tag + '</b><em>000001</em></span></div>' };
    };
    var t = new Date(); var d1 = new Date(t.getTime()-86400000*1), d2 = new Date(t.getTime()-86400000*2);
    var k = function(d){ return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
    localStorage.setItem('alpha.xyhist', JSON.stringify({v:1, list:[mk(k(d2),'前天'), mk(k(d1),'昨天')]}));
    return 'ok ' + k(d2) + ' / ' + k(d1);
  })()`));

  /* 重开面板，让 XYH 重新读 localStorage */
  await ev('(function(){XYH.loaded=false;XYH.list=[];return 1})()');
  await ev('(function(){if(XY.open)xyClose();return 1})()');
  await sleep(300);
  await ev('(function(){xyRun(true);return 1})()');
  await sleep(1200);

  console.log('--- 打开后 ---');
  console.log('dateKey(XY.at) =', await ev('xyDateKey(XY.at)'));
  console.log('回看条可见 =', await ev('!document.getElementById("xyHdate").hidden'));
  console.log('回看条 chips =', await ev('JSON.stringify([].slice.call(document.querySelectorAll("#xyHdate .hd-chip")).map(function(b){return b.textContent+"|"+b.dataset.xyd+"|"+(b.className)}) )'));
  console.log('存档数 =', await ev('String((JSON.parse(localStorage.getItem("alpha.xyhist")||"{}").list||[]).length)'));
  console.log('今天已入档 =', await ev('(function(){var o=JSON.parse(localStorage.getItem("alpha.xyhist")||"{}").list||[];return o.some(function(x){return x.date===xyDateKey(XY.at)})})()'));
  console.log('实时行数 =', await ev('String(document.querySelectorAll("#xyBody .xy-row").length)'));

  /* 点昨天的胶囊 */
  console.log('--- 点昨天 ---');
  console.log('click =', await ev(`(function(){
    var b=[].slice.call(document.querySelectorAll('#xyHdate .hd-chip')).filter(function(x){return x.dataset.xyd})[0];
    if(!b) return 'no-chip'; b.click(); return b.dataset.xyd;
  })()`));
  await sleep(500);
  console.log('XY.hdate =', await ev('String(XY.hdate)'));
  console.log('body.hist =', await ev('document.getElementById("xyBody").classList.contains("hist")'));
  console.log('表头 =', await ev('document.getElementById("xySz").textContent.replace(/\\s+/g," ").trim()'));
  console.log('正文含存档票 =', await ev('document.getElementById("xyBody").textContent.indexOf("存档票昨天")>=0'));
  console.log('范围条隐藏 =', await ev('document.getElementById("xyPick").hidden'));
  console.log('回看条高亮 =', await ev('document.getElementById("xyHdate").classList.contains("on")'));
  console.log('点行无效 =', await ev(`(function(){var r=document.querySelector('#xyBody .xy-row');if(!r)return 'no-row';r.click();return XY.view})()`));

  /* 切体系：六爻有存档 → 还是昨天的表；梅花那天没存档、策略历史也没那一期 → 空态 */
  console.log('--- 回看中切梅花 ---');
  await ev(`(function(){document.querySelector('[data-xysys="mei"]').click();return 1})()`);
  await sleep(400);
  console.log('XY.hdate 还在 =', await ev('String(XY.hdate)'));
  console.log('replay =', await ev('String(XY.replay)'));
  console.log('空态 =', await ev('document.getElementById("xyBody").textContent.replace(/\\s+/g," ").trim().slice(0,60)'));
  console.log('切回六爻 =', await ev(`(function(){document.querySelector('[data-xysys="liu"]').click();return document.getElementById("xyBody").textContent.indexOf("存档票昨天")>=0})()`));

  /* 回到今天 */
  console.log('--- 点今天 ---');
  await ev(`(function(){document.querySelector('#xyHdate .hd-chip.now').click();return 1})()`);
  await sleep(600);
  console.log('XY.hdate =', await ev('JSON.stringify(XY.hdate)'));
  console.log('body.hist =', await ev('document.getElementById("xyBody").classList.contains("hist")'));
  console.log('范围条可见 =', await ev('!document.getElementById("xyPick").hidden'));
  console.log('实时行数 =', await ev('String(document.querySelectorAll("#xyBody .xy-row").length)'));
  console.log('表头 =', await ev('document.getElementById("xySz").textContent.replace(/\\s+/g," ").trim().slice(0,50)'));
  console.log('页面错误 =', await ev('String(window.__err||"")'));

  /* ===== 第二阶段：那天的存档被删掉、只剩策略历史那一期 → 按池子重算 =====
   * 这正是用户报的情形：昨天没点开玄学面板，今天想回头看昨天的交互筛选。
   * 玄学存档只在「当天打开过面板」时才写（xyhSnap），所以历史上大多数期数都没有存档。 */
  console.log('--- 删掉存档，只留策略历史那一期 ---');
  console.log('造的那一期 =', await ev(`(function(){
    var k = function(d){ return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
    var t = new Date(); var dy = k(new Date(t.getTime()-86400000*1));
    var o = JSON.parse(localStorage.getItem('alpha.xyhist')||'{}');
    o.list = (o.list||[]).filter(function(x){ return x.date !== dy });
    localStorage.setItem('alpha.xyhist', JSON.stringify(o));
    /* 策略历史补一期同样的日期：3 只固定的票，卦才能复现 */
    var p = {1:[],2:[],3:[],4:[],5:[]};
    ['600519','000001','300750'].forEach(function(c,i){
      p[1].push({code:c, name:'重算票'+i, chg:1.23, nex:null, nd:null});
    });
    localStorage.setItem('alpha.history', JSON.stringify({v:1,list:[{date:dy,pools:p,miss:0,at:Date.now()}]}));
    return dy;
  })()`));
  await ev('(function(){XYH.loaded=false;XYH.list=[];HIST.loaded=false;HIST.list=[];HIST.cur=0;HIST.picked=false;return 1})()');
  await ev('(function(){if(XY.open)xyClose();return 1})()');
  await sleep(300);
  await ev('(function(){xyRun(true);return 1})()');
  await sleep(1200);
  console.log('回看条 chips =', await ev('JSON.stringify([].slice.call(document.querySelectorAll("#xyHdate .hd-chip")).map(function(b){return b.textContent+"|"+(b.className)}) )'));
  console.log('点重算日期 =', await ev(`(function(){
    var b=[].slice.call(document.querySelectorAll('#xyHdate .hd-chip.rp'))[0];
    if(!b) return 'no-chip'; b.click(); return b.dataset.xyd;
  })()`));
  await sleep(800);
  console.log('replay =', await ev('String(XY.replay)'));
  console.log('起卦日 =', await ev('String(XY.hdate)'));
  console.log('断卦日 =', await ev('XY.dayList.map(function(d){return xyDateKey(d.date)}).join(",")'));
  console.log('行数 =', await ev('String(document.querySelectorAll("#xyBody .xy-row").length)'));
  console.log('表头 =', await ev('document.getElementById("xySz").textContent.replace(/\\s+/g," ").trim().slice(0,90)'));
  console.log('正文含重算票 =', await ev('document.getElementById("xyBody").textContent.indexOf("重算票")>=0'));
  console.log('范围条可见 =', await ev('!document.getElementById("xyPick").hidden'));
  console.log('池0 禁用 =', await ev('String((document.querySelector("#xyPick [data-xyp=\'0\']")||{}).disabled)'));
  console.log('点空池 B+2 =', await ev(`(function(){
    var b=document.querySelector('#xyPick [data-xyp="5"]'); if(!b) return 'no-chip';
    b.click(); return document.getElementById("xyBody").textContent.replace(/\\s+/g," ").trim().slice(0,50);
  })()`));
  console.log('点行有效 =', await ev(`(function(){
    var b=document.querySelector('#xyPick [data-xyp="1"]'); if(b) b.click();
    var r=document.querySelector('#xyBody .xy-row'); if(!r) return 'no-row';
    r.click(); return XY.view;
  })()`));
  console.log('回今天 replay =', await ev(`(function(){
    document.querySelector('#xyHdate .hd-chip.now').click(); return String(XY.replay);
  })()`));

  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
