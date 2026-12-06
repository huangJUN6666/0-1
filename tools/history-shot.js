/* 策略历史截图：先造 3 期（一期已结算 / 一期部分结算 / 一期今天的待结算），
 * 再分别用夜间、日间、护眼三个主题各截一张，人眼看排版。
 * 用法：node tools/history-shot.js
 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9402;
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 30000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async (e, ms) => {
    const m = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }, ms);
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.bringToFront', {}, 3000);
  await ev(`(function(){
    var g = document.getElementById('guide'); if(g && !g.hidden) closeGuide();
    var b = document.getElementById('discOk'); if(b) b.click();
  })()`);

  /* 等行情拉完：5577 只要几十秒，轮询着等，别硬 sleep */
  for (let i = 0; i < 60; i++) {
    const n = await ev('(UNIVERSE||[]).length');
    if (n >= 30) { console.log('行情就位：' + n + ' 只'); break; }
    await sleep(2000);
  }

  const seed = await ev(`(async function(){
    for(var w=0; w<40 && (UNIVERSE||[]).length < 30; w++){ await new Promise(function(r){ setTimeout(r, 500); }); }
    var pool = (UNIVERSE||[]).slice(0, 24).map(function(x){ return { code:x.code, name:x.name, chg:+(x.chg||0).toFixed(2), nex:null, nd:null }; });
    if(pool.length < 8) return { ok:false, why:'没有行情样本' };
    function cut(a,b){ return pool.slice(a,b); }
    var p1 = { date:'2026-10-29', at:1, pools:{ 1:cut(0,5), 2:cut(5,11), 3:cut(11,17), 4:cut(17,24) } };
    var p2 = { date:'2026-10-30', at:2, pools:{ 1:cut(0,6), 2:cut(6,10), 3:cut(10,15), 4:cut(15,20) } };
    var p3 = { date: histTradeDay(), at:3, pools:{ 1:cut(0,4), 2:cut(4,9), 3:cut(9,14), 4:cut(14,19) } };
    HIST.list = [p1,p2,p3]; HIST.cur = 1; HIST.sig=''; HIST.tried = new Set(); HIST.busy = false;
    await histSettle(true);
    renderHistory();
    setView('history');
    return { periods: HIST.list.length, cur: HIST.cur,
             settled: HIST.list.map(function(p){
               var n=0,f=0; [1,2,3,4].forEach(function(k){ (p.pools[k]||[]).forEach(function(x){ n++; if(typeof x.nex==='number') f++; }); });
               return p.date+':'+f+'/'+n; }) };
  })()`, 90000);
  console.log('造数：', JSON.stringify(seed));

  for (const t of ['dark', 'light', 'eye']) {
    await ev(`applyTheme(${JSON.stringify(t)})`);
    await sleep(500);
    const shot = await send('Page.captureScreenshot', { format: 'png' }, 25000);
    const f = 'preview/history-' + t + '.png';
    fs.writeFileSync(f, Buffer.from(shot.result.data, 'base64'));
    console.log('截图:', f);
  }
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
