/**
 * 模拟盘「持仓行内看K线」验收（1.5.76：盯盘面板已删除）
 * ---------------------------------------------------------------
 * 用法：P=9334 H=127.0.0.1:5180 node tools/pp-inline-test.js
 * 前提：先起测试服务 + 带调试端口的无头浏览器（别对着 5173 跑）。
 *
 * 断言：
 *   1 左列只剩「持仓 / 成交」两块，盯盘面板确实没了
 *   2 持仓表有行、每行带「看图」
 *   3 点「看图」→ 图挂在这一行下面（不是弹窗、不是抽屉），蜡烛/均线/量柱都画出来
 *   4 图高在合理区间，按钮变「收起」
 *   5 点名称 = 同一个开关：收起 → 再展开
 *   6 点「收起」按钮能关掉，行内占位行也一起清掉
 *   7 无 JS 异常
 */
const http = require('http');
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
  const errs = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      errs.push((d.exception && d.exception.description) || d.text || '?');
    }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };
  await send('Runtime.enable');

  await send('Page.navigate', { url: 'http://' + HOST + '/' });
  await sleep(9000);

  /* 免责声明 */
  for (let i = 0; i < 12; i++) {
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

  let uni = 0;
  for (let i = 0; i < 30; i++) {
    uni = await ev('(function(){try{return UNIVERSE.length}catch(e){return 0}})()');
    if (uni > 100) break;
    await sleep(2000);
  }
  console.log('UNIVERSE =', uni);
  if (!uni) { console.log('行情没拉到，中止'); process.exit(1); }

  /* 新手引导 */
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
  await sleep(1500);

  /* 1 盯盘面板确实删掉了，左列只剩两块 */
  ok('盯盘面板已移除', (await ev('document.getElementById("ppMktBody")===null')));
  const blocks = await ev(`JSON.stringify([].slice.call(document.querySelectorAll('.pp-col-l > section')).map(function(s){
    return (s.querySelector('.rv-hd b')||{}).textContent||'?';
  }))`);
  console.log('  左列 =', blocks);
  ok('左列只剩两块', (JSON.parse(blocks) || []).length === 2, blocks);

  /* 2 没有持仓就先买一笔（用现价能拿到的票） */
  let rows = await ev('document.querySelectorAll("#ppPosBody tr[data-ppc]").length');
  if (!rows) {
    const code = await ev(`(function(){
      try{
        var u=UNIVERSE.filter(function(x){return x.price>0 && x.price<200 && /^(60|00|30)/.test(x.code)});
        return u.length?u[0].code:'';
      }catch(e){return ''}
    })()`);
    await ev(`(function(){
      var c=document.getElementById('ppCode'), q=document.getElementById('ppQty');
      c.value=${JSON.stringify(code)};
      c.dispatchEvent(new Event('input',{bubbles:true}));
      q.value='100'; q.dispatchEvent(new Event('input',{bubbles:true}));
      document.getElementById('ppSubmit').click();
      return 1;
    })()`);
    await sleep(1500);
    rows = await ev('document.querySelectorAll("#ppPosBody tr[data-ppc]").length');
    console.log('  自动建仓：', code, '→ 行数', rows);
  }
  ok('持仓表有行', rows > 0, '行数=' + rows);
  if (!rows) { console.log('建不出持仓，后面的断言没法跑'); process.exit(1); }

  const btnTxt = await ev(`(function(){
    var b=document.querySelector('#ppPosBody button[data-ppchart]');
    return b?b.textContent.trim():'';
  })()`);
  ok('行内有「看图」按钮', btnTxt === '看图', '按钮=' + btnTxt);

  /* 3 点「看图」→ 行内展开 */
  await ev(`(function(){var b=document.querySelector('#ppPosBody button[data-ppchart]'); b.click(); return 1})()`);
  let st = null;
  for (let i = 0; i < 20; i++) {
    st = JSON.parse(await ev(`JSON.stringify((function(){
      var d=document.getElementById('pkDrawer');
      var host=d&&d.parentElement?d.parentElement.closest('tr.pk-row'):null;
      var sv=document.querySelector('#pkChart svg');
      var rects=sv?sv.querySelectorAll('rect').length:0;
      var paths=sv?sv.querySelectorAll('path').length:0;
      return {
        shown:!!d && !d.hidden,
        inline:!!d && d.classList.contains('pk-inline'),
        inRow:!!host,
        rects:rects, paths:paths,
        h:Math.round((document.querySelector('#pkChart')||{}).offsetHeight||0),
        btn:(document.querySelector('#ppPosBody button[data-ppchart]')||{}).textContent||''
      };
    })())`));
    if (st.shown && st.rects > 40) break;
    await sleep(800);
  }
  console.log('  行内图 =', JSON.stringify(st));
  ok('图开在持仓行下面', st.shown && st.inline && st.inRow);
  ok('蜡烛画出来了', st.rects > 40, 'rects=' + st.rects);
  ok('均线画出来了', st.paths >= 3, 'paths=' + st.paths);
  ok('图高合理', st.h >= 140 && st.h <= 380, 'h=' + st.h);
  ok('按钮变「收起」', st.btn.trim() === '收起', '按钮=' + st.btn.trim());

  /* 4 点名称 = 收起 */
  await ev(`(function(){
    var tr=document.querySelector('#ppPosBody tr[data-ppc]');
    (tr.querySelector('td.l .pp-nm')||tr.querySelector('td.l')).click();
    return 1;
  })()`);
  await sleep(600);
  const closed = JSON.parse(await ev(`JSON.stringify((function(){
    return {hidden:document.getElementById('pkDrawer').hidden,
            row:!!document.querySelector('#ppPosBody tr.pk-row'),
            btn:(document.querySelector('#ppPosBody button[data-ppchart]')||{}).textContent||''};
  })())`));
  ok('点名称能收起', closed.hidden && !closed.row, JSON.stringify(closed));
  ok('收起后按钮复位', closed.btn.trim() === '看图', '按钮=' + closed.btn.trim());

  /* 5 再点名称 → 又展开 */
  await ev(`(function(){
    var tr=document.querySelector('#ppPosBody tr[data-ppc]');
    (tr.querySelector('td.l .pp-nm')||tr.querySelector('td.l')).click();
    return 1;
  })()`);
  await sleep(2500);
  const reopened = JSON.parse(await ev(`JSON.stringify((function(){
    var d=document.getElementById('pkDrawer');
    return {shown:!!d&&!d.hidden, row:!!document.querySelector('#ppPosBody tr.pk-row')};
  })())`));
  ok('点名称能再展开', reopened.shown && reopened.row, JSON.stringify(reopened));

  /* 6 点「收起」按钮 */
  await ev(`(function(){var b=document.querySelector('#ppPosBody button[data-ppchart]'); b.click(); return 1})()`);
  await sleep(600);
  const closed2 = JSON.parse(await ev(`JSON.stringify((function(){
    return {hidden:document.getElementById('pkDrawer').hidden,
            row:!!document.querySelector('#ppPosBody tr.pk-row')};
  })())`));
  ok('按钮也能收起', closed2.hidden && !closed2.row, JSON.stringify(closed2));

  /* 7 页面不横向溢出 */
  const of = await ev(`JSON.stringify({sw:document.documentElement.scrollWidth, cw:document.documentElement.clientWidth})`);
  const o = JSON.parse(of);
  ok('没有横向滚动条', o.sw <= o.cw + 1, of);

  ok('无 JS 异常', errs.length === 0, errs.slice(0, 2).join(' | '));

  const s = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  require('fs').writeFileSync('tools/_pp_inline.png', Buffer.from(s.result.data, 'base64'));
  console.log('  截图: tools/_pp_inline.png');

  console.log('\n' + (fail ? '✗ ' + fail + ' 项失败' : '✓ 全部通过') + '  (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FATAL', e.message); process.exit(1); });
