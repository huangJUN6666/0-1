/* 打包装（index.protected.html）冒烟：只靠 DOM 操作，不调用被混淆掉的函数名
 * 用法：node tools/xy-protected-smoke.js   （需要 9334 上开着 5199 的页面）
 */
const http = require('http');
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:9334/json/list');
  /* 复用现有那个标签页，直接导航到 exe 上 —— /json/new 需要 PUT，用不了 */
  const page = list.find(t => t.type === 'page' && t.url.indexOf('127.0.0.1') > 0) || list.find(t => t.type === 'page');
  if (!page) throw new Error('没有可用的标签页');
  const send0 = async (method, params, ws) => new Promise(res => {
    const i = ++ws.__id; ws.__pend.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.__id = 0; ws.__pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && ws.__pend.has(m.id)) { ws.__pend.get(m.id)(m); ws.__pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => send0(m, p, ws);
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };

  await send('Page.navigate', { url: 'http://127.0.0.1:5199' });
  await sleep(9000);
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
  console.log('版本徽标 =', await ev('(document.getElementById("railVer")||{}).textContent'));
  console.log('页面错误 =', await ev('String(window.__err||"")'));

  /* 造一天假存档，然后重开面板 */
  console.log('seed =', await ev(`(function(){
    var t=new Date(Date.now()-86400000);
    var k=t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0');
    localStorage.setItem('alpha.xyhist', JSON.stringify({v:1,list:[{date:k,sys:'liu',pool:1,span:3,day0:k,n:1,at:Date.now(),
      html:'<div class="xy-head"><span>#</span></div><div class="xy-row" data-code="000001"><span class="nm"><b>存档票昨天</b></span></div>'}]}));
    location.reload(); return k;
  })()`));
  await sleep(11000);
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
  /* 等行情 */
  for (let i = 0; i < 25; i++) {
    const n = await ev('String(document.getElementById("resCount").textContent||"")');
    if (n && n !== '0') { console.log('行情 =', n); break; }
    await sleep(2000);
  }
  await ev('(function(){document.getElementById("xyBtn").click();return 1})()');
  await sleep(2000);
  console.log('玄学行数 =', await ev('document.querySelectorAll("#xyBody .xy-row").length'));
  console.log('回看条可见 =', await ev('!document.getElementById("xyHdate").hidden'));
  console.log('回看条 =', await ev('JSON.stringify([].slice.call(document.querySelectorAll("#xyHdate .hd-chip")).map(function(b){return b.textContent}))'));
  console.log('点昨天 =', await ev(`(function(){
    var b=[].slice.call(document.querySelectorAll('#xyHdate .hd-chip')).filter(function(x){return x.dataset.xyd})[0];
    if(!b) return 'none'; b.click(); return b.dataset.xyd;
  })()`));
  await sleep(700);
  console.log('表头 =', await ev('document.getElementById("xySz").textContent.replace(/\\s+/g," ").trim().slice(0,60)'));
  console.log('正文含存档 =', await ev('document.getElementById("xyBody").textContent.indexOf("存档票昨天")>=0'));
  console.log('范围条隐藏 =', await ev('document.getElementById("xyPick").hidden'));
  console.log('点今天 =', await ev(`(function(){
    var b=document.querySelector('#xyHdate .hd-chip.now'); if(!b) return 'none'; b.click(); return 1;
  })()`));
  await sleep(700);
  console.log('回实时行数 =', await ev('document.querySelectorAll("#xyBody .xy-row").length'));
  console.log('页面错误 =', await ev('String(window.__err||"")'));
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
