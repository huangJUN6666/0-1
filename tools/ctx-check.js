/* 右键「加入自选」校验：玄学列表 / 选股表格 / 空白处 / 关闭方式
 * 用法：node tools/ctx-check.js
 */
const fs = require('fs');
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
    const t = setTimeout(() => { pend.delete(i); rej(new Error(method + ' 超时')); }, ms || 30000);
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

  /* 前置：清遮挡 + 进选股 + 等行情 */
  await ev('(function(){var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("discOk");if(d)d.click();return 1})()');
  await sleep(900);
  await ev('(function(){var b=[].slice.call(document.querySelectorAll("button")).filter(function(x){return x.textContent.indexOf("知道了")>=0})[0];if(b)b.click();return 1})()');
  await sleep(600);
  await ev('(function(){try{setView("screen")}catch(e){}return 1})()');
  await sleep(1000);
  await ev('(function(){try{refresh()}catch(e){}return 1})()');
  for (let i = 0; i < 14; i++) {
    await sleep(2500);
    const n = await ev('(function(){try{return String(UNIVERSE.length)}catch(e){return "0"}})()');
    if (n !== '0') { console.log('  行情已就绪：' + n + ' 只'); break; }
  }

  /* 统一用合成事件右键，避免依赖真实鼠标 */
  const rc = sel => ev(`(function(){
    var el=document.querySelector(${JSON.stringify(sel)});
    if(!el) return 'miss';
    var r=el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
      clientX:Math.round(r.left+40),clientY:Math.round(r.top+10)}));
    return 'ok';
  })()`);
  const menuState = () => ev(`(function(){
    var m=document.getElementById('ctxMenu');
    if(!m) return JSON.stringify({none:true});
    return JSON.stringify({
      hidden: m.hidden,
      shown: m.classList.contains('show'),
      text: (m.innerText||'').replace(/\\n/g,' | '),
      left: Math.round(m.getBoundingClientRect().left),
      top: Math.round(m.getBoundingClientRect().top),
      w: Math.round(m.getBoundingClientRect().width)
    });
  })()`);
  const clickAct = act => ev(`(function(){
    var b=document.querySelector('#ctxMenu [data-act="${act}"]');
    if(!b) return 'miss';
    b.click(); return 'ok';
  })()`);
  const watched = () => ev('JSON.stringify((function(){try{return getWatch()}catch(e){return []}})())');

  console.log('\n[1] 玄学列表行右键');
  {
    /* 开玄学面板 */
    await ev('(function(){var b=document.getElementById("xyBtn");if(b&&!b.classList.contains("on"))b.click();return 1})()');
    let code = '';
    for (let i = 0; i < 10; i++) {
      await sleep(1200);
      code = await ev('(function(){var r=document.querySelector(".xy-row[data-code]");return r?r.dataset.code:""})()');
      if (code) break;
    }
    const before = JSON.parse(await watched());
    if (!code) { err('玄学列表没行'); }
    else {
      const r = await rc('.xy-row[data-code]');
      await sleep(350);
      const s = JSON.parse(await menuState());
      if (r === 'ok' && s.shown && !s.hidden) ok('右键 ' + code + ' 弹出菜单：' + s.text);
      else err('菜单没弹出：' + JSON.stringify(s));

      if (s.text && s.text.indexOf('加入自选') >= 0) ok('菜单里是「加入自选」（当前未自选）');
      else err('菜单文案不对：' + s.text);

      await clickAct('watch');
      await sleep(500);
      const after = JSON.parse(await watched());
      if (after.indexOf(code) >= 0 && before.indexOf(code) < 0) ok('点完已写入 localStorage，自选数 ' + before.length + ' → ' + after.length);
      else err('没写进自选：' + JSON.stringify(after));

      const hid = JSON.parse(await menuState());
      if (hid.hidden) ok('点完菜单自动收起'); else err('菜单没关');

      /* 再右键同一行 → 应该变「移出自选」 */
      await rc('.xy-row[data-code]');
      await sleep(350);
      const s2 = JSON.parse(await menuState());
      if (s2.text && s2.text.indexOf('移出自选') >= 0) ok('再次右键变「移出自选」');
      else err('第二次右键文案不对：' + s2.text);

      await clickAct('watch');
      await sleep(500);
      const after2 = JSON.parse(await watched());
      if (after2.indexOf(code) < 0) ok('移出自选生效，回到 ' + after2.length + ' 只');
      else err('移出没生效：' + JSON.stringify(after2));
    }
  }

  console.log('\n[2] 选股结果表格行右键');
  {
    /* 关掉玄学面板，回到普通表格 */
    await ev('(function(){var b=document.getElementById("xyClose");if(b)b.click();return 1})()');
    await sleep(600);
    const r = await rc('.prow[data-code], tr[data-code]');
    await sleep(350);
    const s = JSON.parse(await menuState());
    if (r === 'ok' && s.shown) ok('表格行右键也能弹：' + s.text);
    else err('表格行右键没弹：' + JSON.stringify(s));
    await clickAct('copy');
    await sleep(1100);
    const t = await ev('(function(){return (document.getElementById("toast")||{}).textContent||""})()');
    /* 无头环境没有剪贴板权限，execCommand 会返回 false，走到 Clipboard API 兜底也失败；
       真实窗口里第一步就成功。这里只要求「点了必须有反馈」，不强制成功文案。 */
    if (t.indexOf('复制') >= 0) ok('「复制代码」有反馈：' + t);
    else err('复制没反馈：' + t);
  }

  console.log('\n[3] 空白处不接管');
  {
    const r = await rc('.rail');
    await sleep(300);
    const s = JSON.parse(await menuState());
    if (r === 'ok' && s.hidden) ok('侧栏空白处右键不弹菜单（系统菜单照旧）');
    else err('空白处也弹了：' + JSON.stringify(s));
  }

  console.log('\n[4] 关闭方式');
  {
    await rc('.prow[data-code], tr[data-code]');
    await sleep(300);
    let s = JSON.parse(await menuState());
    if (s.shown) ok('先弹出来');
    await ev('(function(){document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));return 1})()');
    await sleep(250);
    s = JSON.parse(await menuState());
    if (s.hidden) ok('Esc 收起'); else err('Esc 没收起');

    await rc('.prow[data-code], tr[data-code]');
    await sleep(300);
    await ev('(function(){document.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,clientX:5,clientY:5}));return 1})()');
    await sleep(250);
    s = JSON.parse(await menuState());
    if (s.hidden) ok('点别处收起'); else err('点别处没收起');
  }

  console.log('\n[5] 贴边不出界');
  {
    const r = await ev(`(function(){
      var el=document.querySelector('.prow[data-code], tr[data-code]');
      if(!el) return 'miss';
      el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,
        clientX:window.innerWidth-4,clientY:window.innerHeight-4}));
      return 'ok';
    })()`);
    await sleep(300);
    const s = JSON.parse(await menuState());
    const vw = await ev('window.innerWidth'), vh = await ev('window.innerHeight');
    if (r === 'ok' && s.left + s.w <= vw && s.top < vh) ok('在右下角右键，菜单被夹回视口内（left ' + s.left + ' + w ' + s.w + ' ≤ ' + vw + '）');
    else err('菜单出界：' + JSON.stringify(s) + ' 视口 ' + vw + 'x' + vh);
  }

  console.log('\n[6] JS 报错');
  const pageErrs = errs.filter(x => !/chrome-extension:|net::ERR|favicon/i.test(x));
  if (!pageErrs.length) ok('全程 0 处页面异常');
  else pageErrs.slice(0, 6).forEach(x => err('  ' + x));

  console.log('\n' + '='.repeat(52));
  console.log(bad === 0 ? '结论：0 处错误' : '结论：' + bad + ' 处错误');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
