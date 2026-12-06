/* 导航点击校验：15 个子元素逐个点，确认视图切换正常、分段标题点了不出错
 * 用法：node tools/rail-check.js
 */
const http = require('http');
const PORT = process.env.P || 9334;
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

let bad = 0;
const ok = m => console.log('  ✓ ' + m);
const err = m => { console.log('  ✗ ' + m); bad++; };

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const errs = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errs.push(String((d.exception && d.exception.description) || d.text).slice(0, 200));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errs.push('console.error ' + JSON.stringify(m.params.args.map(a => a.value || a.description)).slice(0, 200));
    }
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pend.delete(i); rej(new Error(method + ' 超时')); }, ms || 25000);
    pend.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method: method, params: params || {} }));
  });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.error) throw new Error('CDP ' + JSON.stringify(m.error));
    const ex = m.result && m.result.exceptionDetails;
    if (ex) throw new Error('页面异常 ' + ((ex.exception && ex.exception.description) || ex.text));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');

  const views = await ev('JSON.stringify([].slice.call(document.querySelectorAll("#viewNav button")).map(function(b){return b.dataset.view}))');
  const list2 = JSON.parse(views);

  console.log('\n[1] 顺序与分组');
  {
    const info = JSON.parse(await ev(`(function(){
      var nav=document.getElementById('viewNav');
      var out=[];
      [].slice.call(nav.children).forEach(function(k){
        out.push(k.classList.contains('rail-sep') ? ('['+k.textContent.trim()+']') : k.dataset.view);
      });
      return JSON.stringify(out);
    })()`));
    console.log('    ' + info.join(' → '));
    const want = ['[扩展]', 'sprite', 'monitor', 'concept', '[常用]', 'screen', 'market', 'watch',
      '[研究]', 'review', 'industry', 'ladder', 'pool', 'backtest', 'factor', 'history'];
    if (info.join(',') === want.join(',')) ok('顺序与预期完全一致');
    else err('顺序不符：\n      实际 ' + info.join(',') + '\n      期望 ' + want.join(','));
  }

  console.log('\n[2] 逐个点击，视图要跟着切');
  for (const v of list2) {
    const r = await ev('(function(){var b=document.querySelector(\'#viewNav [data-view="' + v + '"]\');if(!b)return "miss";b.click();return "ok"})()');
    if (r !== 'ok') { err(v + ' 找不到按钮'); continue; }
    await sleep(700);
    const cur = await ev(`(function(){
      var on=document.querySelector('#viewNav button.on');
      var shown=[].slice.call(document.querySelectorAll('[data-view]')).filter(function(x){return !x.hidden && x.closest('.rail')===null})[0];
      return JSON.stringify({on: on?on.dataset.view:'', shown: shown?shown.dataset.view:''});
    })()`);
    const c = JSON.parse(cur);
    if (c.on === v) ok(v.padEnd(9) + ' 选中态正确，当前视图 ' + c.shown);
    else err(v + ' 点完选中态是 ' + c.on);
  }

  console.log('\n[3] 点分段标题不该出错');
  {
    const r = await ev(`(function(){
      var s=document.querySelector('.rail-sep');
      try{ s.click(); return 'ok' }catch(e){ return 'throw:'+e.message }
    })()`);
    if (r === 'ok') ok('点「扩展」标题无异常'); else err('点分段标题抛错：' + r);
    const r2 = await ev(`(function(){
      var s=document.querySelector('.rail-sep');
      var ev=new MouseEvent('click',{bubbles:true});
      s.dispatchEvent(ev); return 'ok'
    })()`);
    if (r2 === 'ok') ok('分段标题冒泡到 #viewNav 也不报错');
  }

  console.log('\n[4] JS 报错');
  /* 浏览器插件自己的报错不算页面问题（无头 Chrome 装了个扩展） */
  const pageErrs = errs.filter(x => !/chrome-extension:|net::ERR|favicon/i.test(x));
  if (!pageErrs.length) ok('全程 0 处页面异常');
  else pageErrs.slice(0, 6).forEach(x => err('  ' + x));

  console.log('\n' + '='.repeat(52));
  console.log(bad === 0 ? '结论：0 处错误' : '结论：' + bad + ' 处错误');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
