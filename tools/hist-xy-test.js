/* 策略历史 → 玄学存档 的入口联调
 * 用法：node tools/hist-xy-test.js   （需要 9334 上开着 5180 的页面）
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
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };

  const dismiss = async () => {
    for (let i = 0; i < 8; i++) {
      const n = await ev(`(function(){
        var k=0;
        [].slice.call(document.querySelectorAll('button')).forEach(function(b){
          var t=b.textContent||'';
          if(t.indexOf('我已阅读')>=0||t.indexOf('知道了')>=0||t.indexOf('开始用')>=0){b.click();k++}
        });
        return k;
      })()`);
      if (!n) break;
      await sleep(900);
    }
  };
  await dismiss();

  /* 等行情 + 涨停历史，好让策略历史里有一期 */
  for (let i = 0; i < 25; i++) {
    const ok = await ev('(function(){try{return !!(ZT_HIST&&ZT_HIST.ok)&&UNIVERSE.length>0}catch(e){return false}})()');
    if (ok) break;
    await sleep(2000);
  }
  await ev('(function(){TICK_AT=0;return tickRefresh()})()');
  await sleep(1800);

  /* 造一期昨天、一期今天的策略历史 + 昨天的玄学存档 */
  console.log('seed =', await ev(`(function(){
    var t=new Date();
    var k=function(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')};
    var d0=k(t), d1=k(new Date(t.getTime()-86400000));
    var mk=function(code,name,chg,nex){return {code:code,name:name,chg:chg,nex:nex,nd:d0}};
    var pools={};
    [1,2,3,4,5].forEach(function(i){ pools[i]=[] });
    pools[1]=[mk('000001','平安银行',3.2,1.1), mk('600000','浦发银行',1.5,-0.4)];
    localStorage.setItem('alpha.history', JSON.stringify({v:1, list:[
      {date:d1, at:Date.now()-86400000, pools:{1:[mk('000002','万科A',2.0,0.8)],2:[],3:[],4:[],5:[]}},
      {date:d0, at:Date.now(), pools:pools}
    ]}));
    localStorage.setItem('alpha.xyhist', JSON.stringify({v:1, list:[
      {date:d1, sys:'liu', pool:1, span:3, day0:d1, n:2, at:Date.now()-86400000,
       html:'<div class="xy-head"><span>#</span></div><div class="xy-row" data-code="000001"><span class="nm"><b>玄学存档票</b></span></div>'}
    ]}));
    return d1;
  })()`));
  await ev('(function(){location.reload();return 1})()');
  await sleep(11000);
  await dismiss();
  for (let i = 0; i < 25; i++) {
    const ok = await ev('(function(){try{return !!(ZT_HIST&&ZT_HIST.ok)&&UNIVERSE.length>0}catch(e){return false}})()');
    if (ok) break;
    await sleep(2000);
  }

  await ev('(function(){HIST.picked=false;HIST.cur=-1;setView("history");return 1})()');
  await sleep(1800);
  console.log('按钮存在 =', await ev('!!document.getElementById("histXy")'));
  console.log('按钮文本 =', await ev('document.getElementById("histXy").textContent'));
  console.log('本期日期 =', await ev('document.getElementById("histXy").dataset.date'));
  console.log('按钮状态 =', await ev('JSON.stringify({none:document.getElementById("histXy").classList.contains("none"), title:document.getElementById("histXy").title})'));

  /* 切到昨天那一期 —— 那里有玄学存档 */
  console.log('切到昨天 =', await ev(`(function(){
    var bs=[].slice.call(document.querySelectorAll('#histSeg button'));
    var b=bs.filter(function(x){return x.dataset.i==='0'})[0];
    if(!b) return 'none'; b.click(); return b.querySelector('b').textContent;
  })()`));
  await sleep(600);
  console.log('按钮状态 =', await ev('JSON.stringify({date:document.getElementById("histXy").dataset.date, none:document.getElementById("histXy").classList.contains("none"), title:document.getElementById("histXy").title})'));

  /* 点它 */
  console.log('点击 =', await ev('(function(){document.getElementById("histXy").click();return 1})()'));
  await sleep(900);
  console.log('玄学面板可见 =', await ev('!document.getElementById("xy").hidden'));
  console.log('XY.open =', await ev('String(XY.open)'));
  console.log('XY.hdate =', await ev('String(XY.hdate)'));
  console.log('表头 =', await ev('document.getElementById("xySz").textContent.replace(/\\s+/g," ").trim().slice(0,60)'));
  console.log('正文含存档 =', await ev('document.getElementById("xyBody").textContent.indexOf("玄学存档票")>=0'));
  console.log('回看条 =', await ev('JSON.stringify([].slice.call(document.querySelectorAll("#xyHdate .hd-chip")).map(function(b){return b.textContent}))'));

  /* 关掉玄学，应该回到策略历史 */
  await ev('(function(){document.getElementById("xyClose").click();return 1})()');
  await sleep(500);
  console.log('关掉后视图 =', await ev('(document.querySelector("[data-view=\\"history\\"]")||{}).hidden'));
  console.log('页面错误 =', await ev('String(window.__err||"")'));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
