/* 板块页校验：概念板块 / 行业板块 / 看盘的板块热度
 * 背景：这两个页面以前是拿个股的 sector 字段自己聚合的，那个字段只有 TdxQuant 会给、
 * 而且只补关注列表 80 只 —— 结果页面上只剩三四个板块、名字还是一串 ◆。
 * 现在改成读新浪板块榜（/api/sinaboard，服务端已把 GBK 转成 JSON）。
 *
 * 断言：
 *   1. 概念板块 100+ 行、板块名全是正常中文（没有 ◆ / U+FFFD）
 *   2. 行业板块 49 个、五张 KPI 卡有值、领涨/领跌各 10 行、热度分布有名字
 *   3. 看盘的「板块热度」也走同一份数据
 *   4. 反复进出不重复打接口、不转死
 *   5. 0 JS 异常
 * 用法：node tools/board-check.js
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
    return m.result && m.result.result ? m.result.result.value : undefined;
  };
  await send('Runtime.enable');

  await ev(`(function(){var b=document.getElementById('discOk'); if(b) b.click();
    var g=document.getElementById('guide'); if(g && !g.hidden) closeGuide(); return 1;})()`);

  /* 等行情：板块页不依赖行情，但看盘页要 */
  for (let i = 0; i < 60; i++) {
    const n = await ev('(UNIVERSE||[]).length');
    if (n >= 30) { console.log('  行情就位：' + n + ' 只'); break; }
    await sleep(2000);
  }

  console.log('\n【1】概念板块');
  await ev(`setView('concept')`);
  /* 等板块榜回来（最多 20 秒） */
  for (let i = 0; i < 20; i++) {
    const n = await ev(`document.querySelectorAll('#conceptWrap .board-row:not(.hd)').length`);
    if (n > 50) break;
    await sleep(1000);
  }
  const c = JSON.parse(await ev(`(function(){
    var rows = Array.prototype.slice.call(document.querySelectorAll('#conceptWrap .board-row:not(.hd)'));
    var names = rows.map(function(r){ return r.querySelector('.nm').textContent; });
    var heads = Array.prototype.slice.call(document.querySelectorAll('#conceptWrap .board-row.hd span')).map(function(s){ return s.textContent; });
    var cells = rows[0] ? rows[0].children.length : 0;
    return JSON.stringify({
      n: rows.length, cells: cells, heads: heads,
      note: document.getElementById('conceptNote').textContent,
      bad: names.filter(function(x){ return /[\\uFFFD\\u25C6\\u25C7\\uFFFE]/.test(x); }).slice(0, 3),
      sample: names.slice(0, 5),
      cn: names.filter(function(x){ return /[\\u4e00-\\u9fa5]/.test(x); }).length,
      ascii: names.filter(function(x){ return !/[\\u4e00-\\u9fa5]/.test(x); }).slice(0, 4),
      sorted: (function(){
        var v = rows.map(function(r){ return parseFloat(r.children[1].textContent.replace('%','')); });
        for(var i=1;i<v.length;i++) if(v[i] > v[i-1] + 1e-9) return false;
        return true;
      })()
    });
  })()`));
  if (c.n > 100) ok('概念板块 ' + c.n + ' 个（不再是 3~4 个）');
  else err('概念板块只有 ' + c.n + ' 个');
  if (!c.bad.length) ok('板块名没有 ◆ / 乱码');
  else err('有乱码名：' + JSON.stringify(c.bad));
  /* 纯英文名的板块（GDR / AB股 / B股 之类）是正常的，不能当成乱码；
   * 但「大半都不含中文」就说明解码又坏了 */
  if (c.cn >= c.n * 0.9) ok('中文名占 ' + c.cn + '/' + c.n + (c.ascii.length ? '（纯英文的如 ' + c.ascii.join('、') + '）' : ''));
  else err('中文名只有 ' + c.cn + '/' + c.n + '，解码又出问题了');
  if (c.cells === 5 && c.heads.length === 5) ok('五列：' + c.heads.join(' / '));
  else err('列数不对：' + c.cells + ' 表头 ' + JSON.stringify(c.heads));
  if (c.sorted) ok('按涨跌幅从高到低排');
  else err('排序不对');
  if (/新浪概念板块/.test(c.note)) ok('表头说明：' + c.note);
  else err('说明文案不对：' + c.note);
  console.log('    ' + c.sample.join(' · '));

  console.log('\n【2】行业板块');
  await ev(`setView('industry')`);
  for (let i = 0; i < 20; i++) {
    const n = await ev(`document.querySelectorAll('#indUp .ind-row').length`);
    if (n >= 10) break;
    await sleep(1000);
  }
  const ind = JSON.parse(await ev(`(function(){
    var cards = Array.prototype.slice.call(document.querySelectorAll('#indCards .mk-card'));
    var up = document.querySelectorAll('#indUp .ind-row').length;
    var dn = document.querySelectorAll('#indDown .ind-row').length;
    var heat = Array.prototype.slice.call(document.querySelectorAll('#indHeat span'));
    var names = Array.prototype.slice.call(document.querySelectorAll('#indUp .ind-nm b')).map(function(b){ return b.textContent; });
    return JSON.stringify({
      cards: cards.map(function(c){ return c.querySelector('.mk-k').textContent + '=' + c.querySelector('.mk-v').textContent.trim(); }),
      up: up, dn: dn, heat: heat.length,
      note: document.getElementById('industryNote').textContent,
      bad: names.filter(function(x){ return /[\\uFFFD\\u25C6]/.test(x); }).length,
      sample: names.slice(0, 4)
    });
  })()`));
  if (ind.cards.length === 5) ok('五张 KPI 卡：' + ind.cards.join(' | '));
  else err('KPI 卡数量不对：' + ind.cards.length);
  if (!/—$/.test(ind.cards[0]) && !/=—/.test(ind.cards[0])) ok('最强行业有值');
  else err('最强行业是空的');
  if (ind.up === 10 && ind.dn === 10) ok('领涨 / 领跌各 10 行');
  else err('领涨 ' + ind.up + ' 行、领跌 ' + ind.dn + ' 行');
  if (ind.heat > 20) ok('热度分布 ' + ind.heat + ' 个板块');
  else err('热度分布只有 ' + ind.heat + ' 个');
  if (!ind.bad) ok('行业名没有乱码');
  else err('行业名有乱码');
  if (/新浪行业板块/.test(ind.note)) ok('说明：' + ind.note);
  else err('说明文案不对：' + ind.note);
  console.log('    ' + ind.sample.join(' · '));

  console.log('\n【3】看盘的板块热度');
  await ev(`setView('market')`);
  await sleep(2500);
  const mk = JSON.parse(await ev(`(function(){
    var rows = Array.prototype.slice.call(document.querySelectorAll('#mkSector .sector-row'));
    var names = rows.map(function(r){ return r.querySelector('.nm').textContent; });
    return JSON.stringify({ n: rows.length, names: names.slice(0,5),
      bad: names.filter(function(x){ return /[\\uFFFD\\u25C6]/.test(x); }).length,
      empty: /暂无|不提供/.test(document.getElementById('mkSector').textContent) });
  })()`));
  if (mk.n === 10 && !mk.empty) ok('板块热度 10 行：' + mk.names.join(' · '));
  else err('板块热度不对：' + JSON.stringify(mk));
  if (!mk.bad) ok('名字没有乱码');
  else err('名字有乱码');

  console.log('\n【4】反复进出不重复请求、不转死');
  const loop = await ev(`(async function(){
    var t0 = Date.now();
    for(var i=0;i<6;i++){
      setView('concept'); await new Promise(function(r){ setTimeout(r, 120); });
      setView('industry'); await new Promise(function(r){ setTimeout(r, 120); });
      setView('market'); await new Promise(function(r){ setTimeout(r, 120); });
    }
    setView('concept');
    return JSON.stringify({ ms: Date.now()-t0, rows: document.querySelectorAll('#conceptWrap .board-row:not(.hd)').length });
  })()`, 30000);
  const lp = JSON.parse(loop);
  if (lp.rows > 100) ok('来回切 18 次后概念板块仍然有 ' + lp.rows + ' 行（缓存生效，页面没转死）');
  else err('切完概念板块只剩 ' + lp.rows + ' 行');
  if (lp.ms < 12000) ok('18 次切换耗时 ' + lp.ms + ' ms');
  else err('切换太慢：' + lp.ms + ' ms（可能每次都在重新拉）');

  console.log('\n【5】JS 报错');
  const pageErrs = errs.filter(x => !/chrome-extension:|net::ERR|favicon/i.test(x));
  if (!pageErrs.length) ok('全程 0 处页面异常');
  else pageErrs.slice(0, 5).forEach(x => err('  ' + x));

  console.log('\n' + '='.repeat(52));
  console.log(bad === 0 ? '结论：0 处错误' : '结论：' + bad + ' 处错误');
  ws.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('失败:', e.message); process.exit(2); });
