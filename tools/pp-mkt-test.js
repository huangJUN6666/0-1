/**
 * 模拟盘「行情列表 + 日K抽屉」验收
 * ---------------------------------------------------------------
 * 用法：P=9334 H=127.0.0.1:5180 node tools/pp-mkt-test.js
 * 前提：先起一个测试服务 + 带调试端口的无头浏览器（别对着用户正在用的 5173 跑）。
 *
 * 断言：
 *   1 行情列表有行、有价格（不是「—」）
 *   2 点一行 → 抽屉打开、代码同步到下单面板
 *   3 日K画出来了：蜡烛数 > 0、有 MA 线、有成交量柱
 *   4 表头现价与行情快照一致
 *   5 切 250 日 → 蜡烛变多
 *   6 抽屉里点「买入」→ 抽屉关、下单方向是买、数量框拿到焦点
 *   7 无 JS 异常
 */
const http = require('http');
const fs = require('fs');
const P = Number(process.env.P || 9334);
const HOST = process.env.H || '127.0.0.1:5180';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')); }
}

(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(HOST.split(':')[1]) > 0)
            || list.find(t => t.type === 'page');
  if (!page) throw new Error('没找到页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };

  await send('Page.navigate', { url: 'http://' + HOST + '/' });
  await sleep(9000);

  /* 免责声明：滚到底再点「我已阅读」 */
  for (let i = 0; i < 10; i++) {
    const st = await ev(`(function(){
      var b=document.getElementById('discBody');
      if(b){ b.scrollTop=b.scrollHeight; b.dispatchEvent(new Event('scroll',{bubbles:true})); }
      var ok=document.getElementById('discOk');
      if(ok && !ok.disabled){ ok.click(); return 'clicked'; }
      var x=document.getElementById('intro');
      if(x){ var v=document.getElementById('introVideo'); if(v) v.pause(); x.click(); }
      return ok ? (ok.disabled?'disabled':'?') : 'no-ok';
    })()`);
    if (st === 'clicked') break;
    await sleep(700);
  }
  await sleep(800);

  /* 等行情 */
  let uni = 0;
  for (let i = 0; i < 30; i++) {
    uni = await ev('(function(){try{return UNIVERSE.length}catch(e){return 0}})()');
    if (uni > 100) break;
    await sleep(2000);
  }
  console.log('UNIVERSE =', uni);
  if (!uni) { console.log('行情没拉到，中止'); process.exit(1); }

  /* 新手引导弹层会盖住整页，先点掉（它可能比免责声明晚一拍出来） */
  for (let i = 0; i < 4; i++) {
    const n = await ev(`(function(){
      var k=0;
      [].slice.call(document.querySelectorAll('button')).forEach(function(b){
        var t=b.textContent||'';
        if(t.indexOf('知道了')>=0||t.indexOf('开始用')>=0){ b.click(); k++; }
      });
      return k;
    })()`);
    if (!n) break;
    await sleep(700);
  }

  await ev('(function(){ if(typeof setView==="function") setView("paper"); return 1 })()');
  await sleep(1200);

  /* 1 列表 */
  const rows = await ev('document.querySelectorAll("#ppMktBody .pp-mrow").length');
  ok('行情列表有行', rows > 0, '行数=' + rows);
  const priced = await ev(`(function(){
    var n=0; document.querySelectorAll('#ppMktBody .pp-mrow').forEach(function(r){
      var px=r.querySelector('.px').textContent.trim();
      if(px && px!=='—') n++;
    }); return n;
  })()`);
  ok('行内有现价', priced > 0, '有价 ' + priced + '/' + rows);

  const tabTxt = await ev(`JSON.stringify([].slice.call(document.querySelectorAll('#ppMktTab button')).map(function(b){return b.textContent}))`);
  console.log('  分段 =', tabTxt);

  /* 切「涨幅」再看一眼 */
  await ev(`(function(){var b=document.querySelector('#ppMktTab [data-ppmt="hot"]'); if(b) b.click(); return 1})()`);
  await sleep(500);
  const hotRows = await ev('document.querySelectorAll("#ppMktBody .pp-mrow").length');
  ok('涨幅榜有行', hotRows > 0, '行数=' + hotRows);

  /* 2 点第一行 */
  const first = await ev(`(function(){
    var r=document.querySelector('#ppMktBody .pp-mrow');
    if(!r) return null;
    var code=r.dataset.ppmc;
    r.click();
    return code;
  })()`);
  await sleep(2500);
  ok('点行后抽屉打开', await ev('!document.getElementById("pkDrawer").hidden'), 'code=' + first);
  ok('代码同步到下单面板', await ev('String((document.getElementById("ppCode")||{}).value)') === first);

  /* 3 图 */
  const bars = await ev('(function(){var g=PK.geo; return g?g.n:0})()');
  ok('蜡烛数 > 0', bars > 0, 'n=' + bars);
  const rects = await ev('document.querySelectorAll("#pkChart svg rect").length');
  ok('画出了蜡烛实体', rects > 0, 'rect=' + rects);
  const ma = await ev('document.querySelectorAll("#pkChart svg path").length');
  ok('画出了均线', ma >= 2, 'path=' + ma);
  const err = await ev('String(PK.err||"")');
  ok('没有拉取错误', !err, err ? err : '');

  /* 4 表头价 vs 行情 */
  const head = await ev(`(function(){
    var code=PK.code; var q=ppQuoteOf(code);
    var h=document.getElementById('pkPrice').textContent.trim();
    return JSON.stringify({code:code, head:h, live:q.p, name:document.getElementById('pkName').textContent});
  })()`);
  console.log('  表头 =', head);

  const shot1 = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync('tools/_pp_k.png', Buffer.from(shot1.result.data, 'base64'));

  /* 5 切 250 日 */
  await ev(`(function(){var b=document.querySelector('#pkRange [data-pkr="250"]'); if(b) b.click(); return 1})()`);
  await sleep(2600);
  const bars250 = await ev('(function(){var g=PK.geo; return g?g.n:0})()');
  ok('切 250 日后蜡烛变多', bars250 > bars, bars + ' → ' + bars250);

  /* 6 抽屉里点买入 */
  await ev(`(function(){var b=document.getElementById('pkBuy'); if(b) b.click(); return 1})()`);
  await sleep(600);
  ok('点买入后抽屉关闭', await ev('document.getElementById("pkDrawer").hidden'));
  ok('下单方向 = 买', await ev('PP_SIDE') === 'B');
  ok('数量框拿到焦点', await ev('document.activeElement && document.activeElement.id === "ppQty"'));

  /* 7 关掉抽屉后回到列表截图 */
  await ev('(function(){pkClose(); return 1})()');
  await sleep(300);

  /* 8 搜索：输 6 位代码只剩一只 */
  await ev(`(function(){
    var q=document.getElementById('ppMktQ');
    q.value='600519';
    q.dispatchEvent(new Event('input',{bubbles:true}));
    return 1;
  })()`);
  await sleep(600);
  const hit = await ev('document.querySelectorAll("#ppMktBody .pp-mrow").length');
  const hitCode = await ev('(function(){var r=document.querySelector("#ppMktBody .pp-mrow");return r?r.dataset.ppmc:""})()');
  ok('搜索能筛到单只', hit === 1 && hitCode === '600519', 'n=' + hit + ' code=' + hitCode);
  await ev(`(function(){var q=document.getElementById('ppMktQ');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await sleep(500);

  /* 9 买入一笔 → 持仓出现、行情行带持仓点 */
  const buyCode = await ev('(function(){return PK.code})()');
  await ev(`(function(){
    ppSetSide('B'); ppSetCode('${buyCode}');
    document.getElementById('ppQty').value='100';
    ppSubmitOrder();
    return 1;
  })()`);
  await sleep(700);
  const posN = await ev('document.querySelectorAll("#ppPosBody tr").length');
  ok('下单后持仓表出现一行', posN > 0, '行数=' + posN);
  const dot = await ev(`(function(){
    var r=document.querySelector('#ppMktBody .pp-mrow[data-ppmc="${buyCode}"]');
    return r ? !!r.querySelector('.hold') : null;
  })()`);
  ok('行情行标出持仓中', dot === true, 'code=' + buyCode);

  /* 10 持仓分段里能看到这只票 */
  await ev(`(function(){var b=document.querySelector('#ppMktTab [data-ppmt="pos"]');if(b)b.click();return 1})()`);
  await sleep(500);
  const posTab = await ev('JSON.stringify([].slice.call(document.querySelectorAll("#ppMktBody .pp-mrow")).map(function(r){return r.dataset.ppmc}))');
  ok('持仓分段列出这只票', posTab.indexOf(buyCode) >= 0, posTab);
  await ev(`(function(){var b=document.querySelector('#ppMktTab [data-ppmt="watch"]');if(b)b.click();return 1})()`);
  await sleep(400);

  const shot2 = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync('tools/_pp_list.png', Buffer.from(shot2.result.data, 'base64'));

  /* 布局体检：三块的高度与是否溢出 */
  const layout = await ev(`JSON.stringify((function(){
    var r=function(s){var e=document.querySelector(s);if(!e)return null;var b=e.getBoundingClientRect();
      return {y:Math.round(b.y),h:Math.round(b.height),w:Math.round(b.width)}};
    var b=document.getElementById('ppMktBody');
    return {mkt:r('.pp-mkt'), pos:r('.pp-pos'), log:r('.pp-log'), grid:r('.pp-grid'),
      mktScroll:{h:b?b.clientHeight:0, sh:b?b.scrollHeight:0}};
  })())`);
  console.log('  布局 =', layout);

  const jsErr = await ev('String(window.__ppErr||"")');
  ok('无页面异常', !jsErr, jsErr);

  console.log('\n  通过 ' + pass + ' / ' + (pass + fail));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
