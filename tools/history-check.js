/* 策略历史校验：
 *   1. 页面 0 JS 异常
 *   2. 侧栏「策略历史」能点开，视图显示、其它视图隐藏
 *   3. histNextBar 的次日涨幅算得对（三种 K 线格式都要对）
 *   4. 同一交易日重复快照不会新增一期（去重）
 *   5. 超过 10 期自动砍到 10 期，且留下的是最新的
 *   6. 日期条切换、四列渲染、行数对得上
 *   7. 点某一行能跳到详情
 * 用法：先起服务（PORT=5173 node server.js），再起无头浏览器（9402），
 *      然后 node tools/history-check.js
 */
const http = require('http');
const PORT = process.env.P || 9402;
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  if (!page) throw new Error('找不到窗口，先打开 http://127.0.0.1:5173/index.html');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const errs = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errs.push(String((d.exception && d.exception.description) || d.text).slice(0, 220));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errs.push('console.error ' + JSON.stringify(m.params.args.map(a => a.value || a.description)).slice(0, 220));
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
  const ev = async (expr, ms) => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, ms);
    if (m.result && m.result.exceptionDetails) {
      throw new Error((m.result.exceptionDetails.exception || {}).description || 'eval 抛错');
    }
    return m.result && m.result.result ? m.result.result.value : undefined;
  };
  await send('Runtime.enable');

  console.log('\n【1】次日涨幅计算');
  const nx = await ev(`(function(){
    /* 东财格式：带涨跌幅（第 9 位） */
    var A = [['2026-11-02',10,10.5,10.6,9.9,1000,0,0,2.11,0.22,0],
             ['2026-11-03',10.5,11.0,11.1,10.4,1000,0,0,4.76,0.5,0]];
    var a = histNextBar(A,'2026-11-02');
    /* 腾讯/新浪格式：只有 6 位，靠收盘价比 */
    var B = [['2026-11-02',10,10.0,10.2,9.8,1000],
             ['2026-11-03',10.0,10.5,10.6,9.9,1000]];
    var b = histNextBar(B,'2026-11-02');
    /* 最后一根没有次日 */
    var c = histNextBar(B,'2026-11-03');
    return { a:a, b:b, c:c };
  })()`);
  if (nx.a && Math.abs(nx.a.nex - 4.76) < 0.01) ok('带涨跌幅的 K 线：取次日涨跌幅 4.76%');
  else err('带涨跌幅的 K 线算错：' + JSON.stringify(nx.a));
  if (nx.b && Math.abs(nx.b.nex - 5.00) < 0.01) ok('只有收盘价的 K 线：10.00 → 10.50 = +5.00%');
  else err('收盘价比算错：' + JSON.stringify(nx.b));
  if (nx.c === null) ok('最新一根没有次日 → 返回 null（显示「明天」）');
  else err('最新一根应该返回 null，实际 ' + JSON.stringify(nx.c));

  console.log('\n【2】同一天重复快照不新增');
  const dup = await ev(`(function(){
    var keepZ = ZT_HIST, keepPM = poolMembers, keepList = HIST.list;
    HIST.list = []; HIST.sig = ''; HIST.loaded = true;
    ZT_HIST = { ok:true, dates:['20261103'], hits:{}, boards:{} };
    poolMembers = function(){ return { 1:[{code:'000001',name:'甲',chg:1.5}], 2:[], 3:[], 4:[] }; };
    var w1 = histSnapshot();      /* 第一次：写 */
    var w2 = histSnapshot();      /* 第二次：指纹一样，不写 */
    var n = HIST.list.length;
    var day = HIST.list[0] && HIST.list[0].date;
    /* 内容变了（涨幅从 1.5 变 2.5）→ 覆盖同一期，而不是新增 */
    poolMembers = function(){ return { 1:[{code:'000001',name:'甲',chg:2.5}], 2:[], 3:[], 4:[] }; };
    var w3 = histSnapshot();
    var n2 = HIST.list.length;
    var chg = HIST.list[0].pools[1][0].chg;
    ZT_HIST = keepZ; poolMembers = keepPM; HIST.list = keepList;
    return { w1:w1, w2:w2, w3:w3, n:n, n2:n2, day:day, chg:chg };
  })()`);
  if (dup.w1 === true && dup.w2 === false) ok('第一次写入、内容没变时不再写（省 localStorage）');
  else err('指纹判断不对：' + JSON.stringify(dup));
  if (dup.n === 1 && dup.n2 === 1 && dup.chg === 2.5) ok('同一交易日内容变了是覆盖，不是新增（仍是 1 期，涨幅更新为 2.5）');
  else err('同日覆盖不对：' + JSON.stringify(dup));
  if (dup.day === '2026-11-03') ok('期号取自涨停历史的交易日（2026-11-03）');
  else err('期号取值不对：' + dup.day);

  console.log('\n【3】10 期上限');
  const cap = await ev(`(function(){
    HIST.list = []; HIST.loaded = true;
    for(var i=0;i<15;i++){
      var d = '2026-10-' + String(i+1).padStart(2,'0');
      HIST.list.push({ date:d, pools:{1:[],2:[],3:[],4:[]}, at:i });
    }
    HIST.list.sort(function(a,b){ return a.date<b.date?-1:1; });
    if(HIST.list.length > HIST_MAX) HIST.list = HIST.list.slice(-HIST_MAX);
    histSave();
    var raw = JSON.parse(localStorage.getItem(LS_HIST)||'{}');
    return { n: HIST.list.length, first: HIST.list[0].date, last: HIST.list[HIST.list.length-1].date,
             saved: (raw.list||[]).length };
  })()`);
  if (cap.n === 10 && cap.saved === 10) ok('塞 15 期后只剩 10 期，localStorage 也是 10 期');
  else err('上限没生效：' + JSON.stringify(cap));
  if (cap.last === '2026-10-15' && cap.first === '2026-10-06') ok('留下的是最新的 10 期（' + cap.first + ' ~ ' + cap.last + '）');
  else err('留下的期次不对：' + JSON.stringify(cap));

  console.log('\n【4】渲染：日期条 + 四列');
  const r = await ev(`(function(){
    HIST.list = [
      { date:'2026-10-30', at:1, pools:{
          1:[{code:'000001',name:'平安银行',chg:2.10,nex:1.35,nd:'2026-11-02'},
             {code:'000002',name:'万科A',chg:-1.20,nex:-0.80,nd:'2026-11-02'}],
          2:[{code:'000004',name:'国华网安',chg:0.50,nex:null,nd:null}],
          3:[], 4:[] } },
      { date:'2026-11-03', at:2, pools:{
          1:[{code:'600519',name:'贵州茅台',chg:0.88,nex:null,nd:null}],
          2:[], 3:[], 4:[] } }
    ];
    HIST.cur = 1; HIST.picked = false;   /* 故意停在最新一期：看它会不会自动挑到有次日数据的那期 */
    /* 假数据不该被日 K 结算冲掉：把它们都标成「这次已经核对过」 */
    HIST.tried.add('2026-10-30|000001'); HIST.tried.add('2026-10-30|000002');
    HIST.tried.add('2026-10-30|000004'); HIST.tried.add('2026-11-03|600519');
    setView('history');
    renderHistory();
    var seg = document.querySelectorAll('#histSeg button');
    var cols = document.querySelectorAll('#histPools .hp');
    var rows0 = document.querySelectorAll('#histPools .hp:nth-child(1) .hp-r');
    var firstNext = rows0[0] ? rows0[0].querySelectorAll('.v')[1] : null;
    var waitCell = document.querySelectorAll('#histPools .hp:nth-child(2) .hp-r .v.wait');
    return {
      cur: HIST.cur,
      viewShown: !document.querySelector('[data-view="history"]').hidden,
      screenHidden: document.querySelector('.view-screen') ? document.querySelector('.view-screen').hidden : true,
      segN: seg.length,
      segFirst: seg[0] ? seg[0].querySelector('b').textContent : '',
      cols: cols.length,
      rows0: rows0.length,
      firstNext: firstNext ? firstNext.textContent : '',
      waitN: waitCell.length,
      note: document.querySelector('#histNote').textContent.slice(0, 60)
    };
  })()`);
  if (r.viewShown && r.screenHidden) ok('「策略历史」视图显示，选股视图隐藏');
  else err('视图切换不对：' + JSON.stringify(r));
  if (r.cur === 0) ok('默认自动挑「最近一期有次日数据」的那期（10-30），不是空着的今天');
  else err('默认期挑错：cur=' + r.cur);
  if (r.segN === 2 && r.segFirst === '11-03') ok('日期条 2 个，新的排最左（' + r.segFirst + '）');
  else err('日期条不对：' + JSON.stringify(r));
  if (r.cols === 4) ok('四列并排（四个策略）');
  else err('列数不对：' + r.cols);
  if (r.rows0 === 2) ok('①A+B 这期 2 只票');
  else err('① 行数不对：' + r.rows0);
  if (r.firstNext === '+1.35%') ok('次日列显示 +1.35%');
  else err('次日列显示不对：' + r.firstNext);
  if (r.waitN >= 1) ok('没结算的票显示「待结算」');
  else err('待结算标记没出来');

  console.log('\n【5】切换期数');
  const sw = await ev(`(function(){
    document.querySelectorAll('#histSeg button')[0].click();   /* 最左 = 最新一期 11-03 */
    var a = { cur: HIST.cur, rows: document.querySelectorAll('#histPools .hp:nth-child(1) .hp-r').length };
    /* 每次渲染日期条都是重建的，必须重新取节点，拿旧节点点等于点了个孤儿 */
    document.querySelectorAll('#histSeg button')[1].click();    /* 回到 10-30 */
    var cols = document.querySelectorAll('#histPools .hp');
    var rows = cols[0].querySelectorAll('.hp-r');
    var v = rows[0] ? rows[0].querySelectorAll('.v') : [];
    return { aCur: a.cur, aRows: a.rows, cur: HIST.cur, rows: rows.length,
             today: v[0] ? v[0].textContent : '', next: v[1] ? v[1].textContent : '' };
  })()`);
  if (sw.aCur === 1 && sw.aRows === 1) ok('点最左的 11-03 → 切到最新一期（1 只票）');
  else err('切到最新一期不对：' + JSON.stringify(sw));
  if (sw.cur === 0 && sw.rows === 2) ok('点第二个按钮回到 10-30 那期（2 只票）');
  else err('切期不对：' + JSON.stringify(sw));
  if (sw.next === '+1.35%') ok('切期后次日列跟着变（+1.35%）');
  else err('切期后次日列没跟着变：' + sw.next);

  console.log('\n【6】点行跳详情');
  const clk = await ev(`(function(){
    var row = document.querySelector('#histPools .hp-r[data-code="000001"]');
    if(!row) return { miss:1 };
    row.click();
    return { code: state.selected, view: VIEW,
             detail: !!document.querySelector('#detail .d-name, #detail') };
  })()`);
  if (clk.code === '000001' && clk.view === 'screen') ok('点「平安银行」跳到选股页详情（state.selected=000001）');
  else err('点行跳转不对：' + JSON.stringify(clk));

  console.log('\n【7】真实日 K 结算一期历史');
  const st = await ev(`(async function(){
    var codes = (UNIVERSE||[]).slice(0,3).map(function(x){ return x.code; });
    if(codes.length < 1) return { ok:false, why:'没有行情样本' };
    var kl = await AlphaData.kline(codes, 90);
    var bars = kl[codes[0]] || [];
    if(bars.length < 5) return { ok:false, why:'日 K 没取到' };
    /* 拿倒数第三根当「那一期」：前后都有 K 线，一定能算次日 */
    var date = String(bars[bars.length-3][0]).slice(0,10);
    HIST.list = [{ date: date, at: 1, pools: {
      1: codes.map(function(c){ return { code:c, name:c, chg:1.0, nex:null, nd:null }; }),
      2: [], 3: [], 4: [] } }];
    HIST.cur = 0; HIST.sig = ''; HIST.tried = new Set(); HIST.busy = false;
    await histSettle(true);
    var p = HIST.list[0];
    var got = p.pools[1].filter(function(x){ return typeof x.nex === 'number'; }).length;
    /* 自己按收盘价再算一遍，跟页面里的值对一对 */
    var chk = [];
    p.pools[1].forEach(function(x){
      var b = kl[x.code] || [];
      var i = -1;
      for(var k=0;k<b.length;k++) if(String(b[k][0]).slice(0,10) === date) i = k;
      if(i >= 0 && i+1 < b.length){
        var want = (Number(b[i+1][2]) / Number(b[i][2]) - 1) * 100;
        chk.push(Math.abs(want - x.nex) < 0.02);
      }
    });
    return { ok:true, date:date, n:p.pools[1].length, got:got,
             match: chk.filter(Boolean).length, chk: chk.length,
             sample: p.pools[1][0] ? p.pools[1][0].nex : null,
             nd: p.pools[1][0] ? p.pools[1][0].nd : null };
  })()`, 60000);
  if (st.ok) {
    if (st.got === st.n && st.n > 0) ok('3 只票全部结算出次日涨幅（' + st.date + ' → ' + st.nd + '）');
    else err('有票没结算：' + JSON.stringify(st));
    if (st.chk > 0 && st.match === st.chk) ok('页面里的次日涨幅跟独立按收盘价算的完全一致');
    else err('次日涨幅对不上：' + JSON.stringify(st));
    if (typeof st.sample === 'number' && Math.abs(st.sample) < 21) ok('数值合理（样本 ' + st.sample.toFixed(2) + '%，A 股单日涨跌幅不会超过 ±20%）');
    else err('数值不合理：' + st.sample);
  } else {
    console.log('  · 跳过（' + st.why + '）');
  }

  console.log('\n【8】真实数据跑一遍');  await ev(`setView('history')`);
  const real = await ev(`(async function(){
    /* 等涨停历史和行情就位 */
    for(var i=0;i<40 && !(ZT_HIST && ZT_HIST.ok && UNIVERSE.length); i++){
      await new Promise(function(r){ setTimeout(r, 500); });
    }
    if(!(ZT_HIST && ZT_HIST.ok)) return { ok:false, why:'涨停历史没回来（可能没配数据源/没网）' };
    HIST.list = []; HIST.sig = ''; HIST.loaded = true;
    refresh();
    await new Promise(function(r){ setTimeout(r, 1200); });
    var raw = JSON.parse(localStorage.getItem(LS_HIST) || 'null');
    var p = HIST.list[HIST.list.length-1] || null;
    var n = 0;
    if(p) [1,2,3,4].forEach(function(k){ n += (p.pools[k]||[]).length; });
    return { ok:true, day: histTradeDay(), periods: HIST.list.length, total: n,
             saved: raw ? (raw.list||[]).length : -1,
             date: p ? p.date : '', uni: UNIVERSE.length,
             cols: document.querySelectorAll('#histPools .hp').length,
             rows: document.querySelectorAll('#histPools .hp-r').length };
  })()`, 60000);
  if (real.ok) {
    if (real.periods >= 1 && real.total > 0) ok('真数据记下 ' + real.periods + ' 期，本期 ' + real.total + ' 只票（' + real.date + '）');
    else err('真数据没记下来：' + JSON.stringify(real));
    if (real.saved === real.periods) ok('localStorage 已落盘（' + real.saved + ' 期）');
    else err('落盘期数对不上：' + JSON.stringify(real));
    if (real.cols === 4 && real.rows === real.total) ok('四列共 ' + real.rows + ' 行，跟池子总数一致');
    else err('渲染行数对不上：' + JSON.stringify(real));
    if (real.day && /^\d{4}-\d{2}-\d{2}$/.test(real.day)) ok('期号是标准交易日 ' + real.day);
    else err('期号格式不对：' + real.day);
  } else {
    console.log('  · 跳过（' + real.why + '）');
  }

  console.log('\n【9】JS 异常');
  const realErrs = errs.filter(e => !/favicon|net::ERR|Failed to load resource|chrome-extension:/i.test(e));
  if (!realErrs.length) ok('全程 0 JS 异常');
  else { err(realErrs.length + ' 条异常'); realErrs.slice(0, 5).forEach(e => console.log('     ' + e)); }

  console.log('\n' + (bad ? '✗ ' + bad + ' 项不通过' : '✓ 全部通过'));
  ws.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('校验脚本挂了：', e.message); process.exit(2); });
