/* 玄学面板交互校验：连算切换 / 详情页 / 无时辰残留 / 无 JS 报错
 * 用法：node tools/xy-check.js
 */
const http = require('http');
const PORT = process.env.P || 9334;
const URLMATCH = process.env.H || '5174';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

let bad = 0;
const ok = m => console.log('  ✓ ' + m);
const err = m => { console.log('  ✗ ' + m); bad++; };

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(URLMATCH) > 0);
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
  const click = sel => ev('(function(){var b=document.querySelector(' + JSON.stringify(sel) + ');if(!b)return "miss";b.click();return "ok"})()');

  await send('Runtime.enable');
  await send('Page.enable');

  /* 前置：清遮挡 + 进选股 + 开面板 */
  await ev('(function(){var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("discOk");if(d)d.click();return 1})()');
  await sleep(800);
  await ev('(function(){var b=[].slice.call(document.querySelectorAll("button")).filter(function(x){return x.textContent.indexOf("知道了")>=0})[0];if(b)b.click();return 1})()');
  await sleep(500);
  await ev('(function(){try{setView("screen")}catch(e){}return 1})()');
  await sleep(1200);
  await ev('(function(){var b=document.getElementById("xyBtn");if(b&&!b.classList.contains("on"))b.click();return 1})()');
  await sleep(2200);
  /* 上一轮可能停在详情页，先退回排名 */
  await ev('(function(){var b=document.getElementById("xyBack");if(b)b.click();return 1})()');
  await sleep(600);

  const state = () => ev(`(function(){
    var rows=[].slice.call(document.querySelectorAll('.xy-row'));
    var on=[].slice.call(document.querySelectorAll('[data-xydays]')).filter(function(b){return b.classList.contains('on')})[0];
    return JSON.stringify({
      daysOn: on ? on.dataset.xydays : '',
      rows: rows.length,
      first: rows[0] ? rows[0].innerText.replace(/\\n/g,' | ') : '',
      sub: (document.getElementById('xySub')||{}).textContent||'',
      again: !!document.getElementById('xyAgain'),
      hourWord: /时辰|巳时|午时|时柱/.test((document.getElementById('xy')||{}).innerText||'')
    });
  })()`);

  console.log('\n[1] 面板基础结构');
  {
    const s = JSON.parse(await state());
    if (!s.again) ok('「重摇」按钮不存在'); else err('#xyAgain 还在');
    if (!s.hourWord) ok('面板内无「时辰 / 巳时 / 时柱」字样'); else err('面板里仍有时辰字样');
    if (s.rows > 0) ok('列表 ' + s.rows + ' 行'); else err('列表为空');
    ok('副标题：' + s.sub);
  }

  console.log('\n[2] 连算 1 / 3 / 5 天要真的重算');
  const seen = {};
  for (const d of ['1', '3', '5']) {
    const r = await click('[data-xydays="' + d + '"]');
    if (r !== 'ok') { err('找不到 ' + d + ' 天按钮'); continue; }
    await sleep(2400);
    const s = JSON.parse(await state());
    seen[d] = s.first;
    if (s.daysOn === d) ok(d + ' 天已选中 → ' + s.first);
    else err(d + ' 天没选中（当前 ' + s.daysOn + '）');
  }
  const vals = Object.keys(seen).map(k => seen[k]);
  if (new Set(vals).size > 1) ok('1/3/5 天的首行结果互不相同，说明每次都在重算');
  else err('1/3/5 天首行完全一样，切换没生效：' + vals[0]);

  console.log('\n[3] 点行进详情，详情里也不许出现时辰');
  {
    const r = await click('.xy-row');
    if (r === 'ok') {
      await sleep(1200);
      const det = await ev('(function(){var b=document.getElementById("xyBody");return b?(b.innerText||""):""})()');
      if (!det) err('详情为空');
      else {
        if (!/时辰|巳时|午时|时柱/.test(det)) ok('详情 ' + det.length + ' 字，无时辰字样');
        else err('详情里还有时辰字样');
        console.log('    ' + det.slice(0, 160).replace(/\n/g, ' / '));
      }
    }
  }

  console.log('\n[4] 三体系来回切，不出错');
  for (const sys of ['zhou', 'mei', 'liu']) {
    await click('[data-xysys="' + sys + '"]');
    await sleep(1800);
    const s = JSON.parse(await state());
    if (s.rows > 0 && !s.hourWord) ok(sys + '：' + s.rows + ' 行，无时辰字样');
    else err(sys + '：rows=' + s.rows + ' hourWord=' + s.hourWord);
  }

  console.log('\n[5] 右上角「历史」按钮');
  const hist = await ev(`(function(){
    var b = document.getElementById('xyHist');
    if(!b) return JSON.stringify({ miss:1 });
    var panel = document.getElementById('xy');
    var pr = panel.getBoundingClientRect(), br = b.getBoundingClientRect();
    var sys = document.getElementById('xySys').getBoundingClientRect();
    /* 位置检查：得在面板右侧、跟三个体系按钮同一行（纵向有重叠） */
    var rightSide = br.right > pr.left + pr.width * 0.6;
    var sameRow = br.top < sys.bottom && br.bottom > sys.top;
    var before = XY.open;
    b.click();
    return JSON.stringify({ miss:0, rightSide:rightSide, sameRow:sameRow, before:before,
      after: XY.open, view: VIEW,
      shown: !document.querySelector('[data-view="history"]').hidden,
      navOn: !!document.querySelector('#viewNav button[data-view="history"].on') });
  })()`);
  const h = JSON.parse(hist);
  if (h.miss) err('找不到 #xyHist');
  else {
    if (h.rightSide && h.sameRow) ok('按钮在玄学面板右上角，跟周易/六爻/梅花同一行');
    else err('位置不对：rightSide=' + h.rightSide + ' sameRow=' + h.sameRow);
    if (h.before === true && h.after === false) ok('点完玄学面板收起');
    else err('面板没收起：' + h.before + ' → ' + h.after);
    if (h.view === 'history' && h.shown && h.navOn) ok('跳到策略历史页，左侧导航「策略历史」亮起');
    else err('没跳到策略历史：' + JSON.stringify(h));
  }

  console.log('\n[6] JS 报错');
  const pageErrs = errs.filter(x => !/chrome-extension:|net::ERR|favicon/i.test(x));
  if (!pageErrs.length) ok('全程 0 处页面异常');
  else { pageErrs.slice(0, 6).forEach(x => err('  ' + x)); }

  console.log('\n' + '='.repeat(52));
  console.log(bad === 0 ? '结论：0 处错误' : '结论：' + bad + ' 处错误');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
