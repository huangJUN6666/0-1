/**
 * 自动交易引擎校验（服务端）
 * ---------------------------------------------------------------
 * 引擎跑在 server.js 里，页面关了也照跑。要验证它的判断，就得能把「现在几点」
 * 和「行情是什么」注入进去 —— 所以 server.js 有一个只在 AUTO_TEST=1 时存在的
 * POST /api/auto/tick：给一个假时间和一组假报价，跑一轮真实逻辑。
 *
 * 断言覆盖用户口述的每一条规则：
 *   1. 9:35 建仓，三个策略各一只，100 万均分
 *   2. 涨幅 ≥5% 的不买；9:30 以来摸过 5% 又回落的也不买
 *   3. 涨停且盈利 ≥7% 卖
 *   4. 没涨停但盈利 ≥9% 卖
 *   5. 相对成本跌 5% 加仓 20 万
 *   6. 持满 3 个交易日，第 4 个交易日 9:40 强制清仓
 *   7. 涨停但只赚 5%，留到次日 10:30，还没涨停就卖
 *   8. 卖掉的当天从同一份榜单补一只回来
 *   9. 前五都不符合条件 → 这个策略当天空着，不乱买
 *
 * 用法：
 *   PORT=5403 AUTO_TEST=1 ALPHA_NOOPEN=1 node server.js &
 *   node tools/auto-test.js
 */

const http = require('http');

const BASE = process.env.AUTO_BASE || 'http://127.0.0.1:5403';

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };
const note = m => console.log('  \u00b7 ' + m);

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + path);
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search, method: method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}
    }, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('非 JSON：' + b.slice(0, 120))); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

/* 报价简写：code, 现价, 涨幅。昨收按 现价/(1+涨幅) 反推，这样涨停价算得出来。
 * 第五个参数是最低价，只有测「绿盘有没有拉升」时才给 —— 引擎拿不到这一列
 * 会直接放行，其余用例不用跟着改。 */
function q(code, name, price, chg, low) {
  const prev = chg === 0 ? price : price / (1 + chg / 100);
  const o = { code: code, name: name, p: +price.toFixed(2), prev: +prev.toFixed(2), chg: chg };
  if (low != null) o.low = +low.toFixed(2);
  return o;
}

async function tick(now, quotes) {
  return req('POST', '/api/auto/tick', { now: now, quotes: quotes });
}

/* 一份固定的榜单：AB / AC / AD 各五只。
 * 同一个交易日只推一天不够用 —— 引擎取的是「上一个交易日」的榜，
 * 测到 11-10 就得有 11-09 那份。这里把这套名单铺到整段测试窗口上。 */
const PLAN_BODY = {
    ab: [
      { code: '600001', name: '邯郸钢铁', up: 67, zt: 13 },
      { code: '600002', name: '齐鲁石化', up: 64, zt: 11.5 },
      { code: '600003', name: '东北高速', up: 64, zt: 11.5 },
      { code: '600004', name: '白云机场', up: 62, zt: 10.3 },
      { code: '600005', name: '武钢股份', up: 62, zt: 9.9 }
    ],
    ac: [
      { code: '000001', name: '平安银行', up: 65, zt: 12.1 },
      { code: '000002', name: '万科Ａ', up: 64, zt: 11.5 },
      { code: '000003', name: '国农科技', up: 64, zt: 11.3 },
      { code: '000004', name: '国华网安', up: 63, zt: 10.5 },
      { code: '000005', name: '世纪星源', up: 62, zt: 9.9 }
    ],
    ad: [
      { code: '002001', name: '特锐德', up: 66, zt: 12.4 },
      { code: '002002', name: '神州泰岳', up: 65, zt: 11.8 },
      { code: '002003', name: '乐普医疗', up: 64, zt: 11.2 },
      { code: '002004', name: '南风股份', up: 63, zt: 10.6 },
      { code: '002005', name: '探路者', up: 62, zt: 9.7 }
    ]
};

const PLAN_DAYS = ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06',
  '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12',
  '2026-11-13', '2026-11-16', '2026-11-17'];
const PLAN = {
  plans: PLAN_DAYS.map(d => Object.assign({ date: d, days: 1 }, PLAN_BODY))
};

async function fresh(cfg) {
  await req('POST', '/api/auto/reset', { keepLog: false });
  await req('POST', '/api/auto/plan', PLAN);
  await req('POST', '/api/auto/cfg', Object.assign({ on: true }, cfg || {}));
  /* 重置会把 cfg 里的 init 落到账户上，这里再 reset 一次保证本金对 */
  await req('POST', '/api/auto/reset', { keepLog: false });
}

const codes = a => Object.keys(a.pos).sort();
const posOf = (a, c) => a.pos[c] || null;

(async () => {
  console.log('\n  自动交易引擎校验');
  console.log('  ' + '\u2550'.repeat(50));

  /* ---------- 1. 建仓 + 5% 过滤 ---------- */
  console.log('\n【1】9:35 建仓：涨幅 ≥5% 的不买');
  await fresh();
  let r = await tick('2026-11-09T09:35:00', [
    q('600001', '邯郸钢铁', 11.66, 6.2),     /* 第 1 名已涨 6.2% → 跳过 */
    q('600002', '齐鲁石化', 8.08, 1.0),      /* 第 2 名 → 买 */
    q('000001', '平安银行', 11.83, 2.0),     /* AC 第 1 名 → 买 */
    q('002001', '特锐德', 21.5, 4.9)         /* AD 第 1 名，差一点到 5% → 买 */
  ]);
  let a = r.acc;
  (codes(a).length === 3 ? ok : err)('买到了 3 只：' + codes(a).join(' / '));
  (posOf(a, '600002') && !posOf(a, '600001') ? ok : err)('AB 跳过了涨 6.2% 的第 1 名，买了第 2 名');
  const spent = a.init - a.cash;
  (spent > 900000 && spent < 1010000 ? ok : err)('建仓花了 ' + Math.round(spent) + ' 元（100 万左右）');
  (a.cash > 950000 ? ok : err)('还剩 ' + Math.round(a.cash) + ' 元留着加仓');
  const q1 = posOf(a, '600002');
  (q1 && q1.qty % 100 === 0 ? ok : err)('买入股数是整百：' + (q1 && q1.qty));
  (q1 && q1.avail === 0 ? ok : err)('今天买的当天不可卖（T+1）');

  /* ---------- 2. 摸过 5% 又回落，也不能买 ---------- */
  console.log('\n【2】9:30 摸过 5%、后面回落的票不能买');
  await fresh();
  /* 9:30 先跑一轮，让引擎记住「摸到过 5.6%」 */
  await tick('2026-11-09T09:30:30', [
    q('600001', '邯郸钢铁', 11.59, 5.6),
    q('600002', '齐鲁石化', 8.06, 0.8)
  ]);
  r = await tick('2026-11-09T09:42:00', [
    q('600001', '邯郸钢铁', 11.09, 1.0),     /* 回落了，但早上摸过 5.6% */
    q('600002', '齐鲁石化', 8.06, 0.8)
  ]);
  a = r.acc;
  (posOf(a, '600002') && !posOf(a, '600001') ? ok : err)('回落也不买第 1 名，改买第 2 名');

  /* ---------- 3. 涨停 + 盈利 7% → 卖 ---------- */
  console.log('\n【3】涨停且盈利 ≥7% → 卖');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  /* 第二天涨停：昨收 8.08 → 涨停 8.89，成本约 8.08，盈利 10% */
  r = await tick('2026-11-10T09:45:00', [
    q('600002', '齐鲁石化', 8.89, 10.0),
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  a = r.acc;
  (!posOf(a, '600002') ? ok : err)('涨停 10% 的齐鲁石化已卖出');
  const t1 = a.trades.filter(x => x.code === '600002' && x.side === 'S')[0];
  (t1 && /涨停/.test(t1.why || '') ? ok : err)('成交备注写清了原因：' + (t1 && t1.why));

  /* ---------- 4. 没涨停但盈利 9% → 卖 ---------- */
  console.log('\n【4】没涨停但盈利 ≥9% → 卖');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  r = await tick('2026-11-10T10:10:00', [
    q('600002', '齐鲁石化', 8.90, 10.15),    /* 主板涨停价 8.89，这里 8.90 算封板 */
    q('000001', '平安银行', 12.95, 9.5),     /* 涨 9.5% 但离涨停 13.01 还差 → 卖 */
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  a = r.acc;
  (!posOf(a, '000001') ? ok : err)('盈利 9.5% 的平安银行已卖出');
  const t2 = a.trades.filter(x => x.code === '000001' && x.side === 'S')[0];
  (t2 && /盈利/.test(t2.why || '') ? ok : err)('备注：' + (t2 && t2.why));

  /* ---------- 5. 跌 5% 加仓 20 万 ---------- */
  console.log('\n【5】相对成本跌 5% → 加仓 20 万');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  a = (await req('GET', '/api/auto')).acc;
  const before = posOf(a, '600002').qty;
  r = await tick('2026-11-09T13:30:00', [
    q('600002', '齐鲁石化', 7.60, -6.0),     /* 相对成本约 -5.9% */
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  a = r.acc;
  const p5 = posOf(a, '600002');
  (p5 && p5.qty > before ? ok : err)('加仓了：' + before + ' → ' + (p5 && p5.qty) + ' 股');
  (p5 && p5.adds === 1 ? ok : err)('加仓次数记成 1');
  const addTrade = a.trades.filter(x => x.code === '600002' && x.side === 'B')[1];
  (addTrade && Math.abs(addTrade.amount - 200000) < 12000 ? ok : err)('这一笔约 20 万：' + (addTrade && Math.round(addTrade.amount)));
  /* 同一天再跌一次，不应该连着加 */
  r = await tick('2026-11-09T14:00:00', [
    q('600002', '齐鲁石化', 7.20, -11.0),
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  (posOf(r.acc, '600002').adds === 1 ? ok : err)('同一天只加一次，没有连加');

  /* ---------- 6. 持满 3 个交易日，第 4 天 9:40 清仓 ---------- */
  console.log('\n【6】三个交易日没触发卖点 → 第 4 个交易日 9:40 清仓');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  const flat = [
    q('600002', '齐鲁石化', 8.10, 0.2),
    q('000001', '平安银行', 11.85, 0.2),
    q('002001', '特锐德', 21.55, 0.2)
  ];
  await tick('2026-11-10T10:00:00', flat);
  await tick('2026-11-11T10:00:00', flat);
  a = (await req('GET', '/api/auto')).acc;
  (codes(a).length === 3 ? ok : err)('第 3 个交易日仍然 3 只（' + codes(a).join('/') + '）');
  r = await tick('2026-11-12T09:35:00', flat);
  (codes(r.acc).length === 3 ? ok : err)('第 4 天 9:35 还没到点，先不动');
  r = await tick('2026-11-12T09:41:00', flat);
  const forced = r.acc.trades.filter(x => x.side === 'S' && /到期清仓/.test(x.why || ''));
  (forced.length >= 3 ? ok : err)('9:40 之后全部清仓（' + forced.length + ' 笔）');
  const back = r.acc.trades.filter(x => x.side === 'B' && x.date === '2026-11-12');
  (!back.some(x => forced.some(f => f.code === x.code)) ? ok : err)
    ('清掉的票当天没有被买回来（补的是榜单里更靠后的）');
  note('清仓后补进来的：' + (back.map(x => x.name).join(' / ') || '无'));

  /* ---------- 7. 涨停但只赚 5% → 留到次日 10:30 ---------- */
  console.log('\n【7】涨停但盈利不到 7% → 次日 10:30 没涨停就卖');
  await fresh();
  /* 关键：得挑主板（10% 涨停）。创业板是 20%，涨 10% 根本不算封板。
   * 齐鲁石化昨收 8.40，当天 3.6% 买进（8.70），午后封到 9.24 ——
   * 相对成本只赚 6.1%，正是「涨停了但不够 7%」那种情形。 */
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.70, 3.57),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.50, 4.9)
  ]);
  r = await tick('2026-11-09T14:00:00', [
    q('600002', '齐鲁石化', 9.24, 10.0),      /* 主板涨停，但只赚 6.1% */
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.50, 4.9)
  ]);
  const ztPos = posOf(r.acc, '600002');
  (ztPos ? ok : err)('涨停但盈利不够 7% → 继续持有');
  (ztPos && ztPos.ztDay === '2026-11-09' ? ok : err)('记下了封板日期：' + (ztPos && ztPos.ztDay));
  /* 次日 10:31 还没涨停 → 卖 */
  r = await tick('2026-11-10T10:31:00', [
    q('600002', '齐鲁石化', 8.90, -3.7),
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.50, 0.0)
  ]);
  (!posOf(r.acc, '600002') ? ok : err)('10:30 之后仍未涨停 → 卖出');

  /* ---------- 8. 卖掉的当天补一只 ---------- */
  console.log('\n【8】卖掉当天从同一份榜单补一只，始终维持 3 只');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  r = await tick('2026-11-10T10:05:00', [
    q('600002', '齐鲁石化', 8.95, 10.8),      /* 涨停+盈利够 → 卖，AB 空出位置 */
    q('600003', '东北高速', 6.20, 1.2),       /* AB 第 3 名，可买 */
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  a = r.acc;
  (posOf(a, '600003') ? ok : err)('AB 卖掉的空位当天补了第 3 名（东北高速）');
  (codes(a).length === 3 ? ok : err)('持仓回到 3 只：' + codes(a).join('/'));

  /* ---------- 9. 前五都不符合条件 → 空着不买 ---------- */
  console.log('\n【9】前五全都不符合条件 → 这个策略当天空着');
  await fresh();
  r = await tick('2026-11-09T09:40:00', [
    q('600001', '邯郸钢铁', 11.90, 8.0),
    q('600002', '齐鲁石化', 8.40, 5.0),
    q('600003', '东北高速', 6.50, 6.0),
    q('600004', '白云机场', 9.30, 7.2),
    q('600005', '武钢股份', 4.60, 5.5),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  a = r.acc;
  (!Object.keys(a.pos).some(c => c.indexOf('60000') === 0) ? ok : err)('AB 五只全在 5% 以上，一只没买');
  (codes(a).length === 2 ? ok : err)('另外两个策略正常建仓，共 2 只：' + codes(a).join('/'));

  /* ---------- 10. 收盘不买、非交易日不动作 ---------- */
  console.log('\n【10】边界：休市 / 收盘后不动手');
  await fresh();
  r = await tick('2026-11-09T15:30:00', [q('600002', '齐鲁石化', 8.08, 1.0)]);
  (r.skip ? ok : err)('15:30 不动作（' + (r.skip || '') + '）');
  r = await tick('2026-11-07T09:40:00', [q('600002', '齐鲁石化', 8.08, 1.0)]);
  (r.skip ? ok : err)('周六不动作（' + (r.skip || '') + '）');

  /* ---------- 11. 当天涨停卖不掉 → 次日一早卖出 → 当天补回 ---------- */
  console.log('\n【11】当天涨停卖不掉，次日一开盘触发卖出，当天补回三只');
  await fresh();
  await tick('2026-11-09T09:35:00', [
    q('600002', '齐鲁石化', 8.08, 1.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  /* 当天封板：涨 10%、盈利 10%，规则一命中，但 T+1 卖不出去 */
  r = await tick('2026-11-09T10:10:00', [
    q('600002', '齐鲁石化', 8.89, 10.0),
    q('000001', '平安银行', 11.83, 2.0),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  a = r.acc;
  (posOf(a, '600002') ? ok : err)('当天涨停卖不掉（T+1），600002 还在');

  /* 次日 9:45，再涨 3%、累计 13%，不涨停 → 规则二卖出；随后必须补回 */
  r = await tick('2026-11-10T09:45:00', [
    q('600002', '齐鲁石化', 9.16, 3.0),
    q('600003', '东北高速', 6.20, 1.2),
    q('000001', '平安银行', 11.83, 0.0),
    q('002001', '特锐德', 21.5, 0.0)
  ]);
  a = r.acc;
  (!posOf(a, '600002') ? ok : err)('次日 9:45 卖出 600002（盈利 13%）');
  (codes(a).length === 3 ? ok : err)('卖出当天就补回，仍是 3 只：' + codes(a).join('/'));
  (posOf(a, '600003') ? ok : err)('补的是 AB 榜第 3 名（东北高速），不是原票');

  /* ---------- 12. 某个池没票 → 从别的池借一只 ---------- */
  console.log('\n【12】A+B 没票，从 A+C 借一只补位，账户仍是 3 只');
  await fresh();
  r = await tick('2026-11-09T09:40:00', [
    /* AB 五只全涨过 5%，一只都不能买 */
    q('600001', '邯郸钢铁', 11.90, 6.0),
    q('600002', '齐鲁石化', 8.40, 5.5),
    q('600003', '东北高速', 6.50, 6.2),
    q('600004', '白云机场', 9.30, 7.0),
    q('600005', '武钢股份', 4.60, 5.3),
    /* AC / AD 正常，另给 AC 第 2 名留着借位 */
    q('000001', '平安银行', 11.83, 2.0),
    q('000002', '万科Ａ', 8.20, 1.5),
    q('002001', '特锐德', 21.5, 4.9)
  ]);
  a = r.acc;
  (codes(a).length === 3 ? ok : err)('账户凑满 3 只：' + codes(a).join('/'));
  (posOf(a, '000002') ? ok : err)('A+B 没票时从 A+C 借了第 2 名（万科Ａ）');
  (!Object.keys(a.pos).some(c => c.indexOf('60000') === 0) ? ok : err)('没有硬买涨过 5% 的 A+B 票');

  /* ---------- 13. 创业板一只都不买 ---------- */
  console.log('\n【13】榜单里全是创业板（300 / 301）→ 一只不买');
  await fresh();
  const GEM = { ab: [{ code: '300100', name: '测试创业板', up: 60, zt: 10 }], ac: [], ad: [] };
  await req('POST', '/api/auto/plan', {
    plans: PLAN_DAYS.map(d => Object.assign({ date: d, days: 1 }, GEM))
  });
  r = await tick('2026-11-09T09:35:00', [q('300100', '测试创业板', 10.0, 1.0)]);
  (codes(r.acc).length === 0 ? ok : err)('300 开头的一只没买：' + (codes(r.acc).join('/') || '空仓'));

  /* ---------- 14. 绿盘又没拉升 → 压到 9:40 ---------- */
  console.log('\n【14】绿盘没拉升 → 9:35 先不买，压到 9:40 才买');
  await fresh();
  /* 现价 9.80，今天最低 9.78 —— 离低点只有 0.2%，没有像样的拉升 */
  const slow = [q('600001', '邯郸钢铁', 9.80, -2.0, 9.78)];
  r = await tick('2026-11-09T09:36:00', slow);
  (codes(r.acc).length === 0 ? ok : err)('9:36 绿盘没拉升 → 空着等（实际：' + (codes(r.acc).join('/') || '空仓') + '）');
  r = await tick('2026-11-09T09:40:30', slow);
  (posOf(r.acc, '600001') ? ok : err)('压到 9:40 之后买进');

  /* ---------- 15. 绿盘但拉起来了 → 不等 ---------- */
  console.log('\n【15】绿盘但拉起来了（离低点 1.7%）→ 不等 9:40，当场买');
  await fresh();
  r = await tick('2026-11-09T09:36:00', [q('600001', '邯郸钢铁', 9.95, -1.0, 9.78)]);
  (posOf(r.acc, '600001') ? ok : err)('9:36 拉起来了，当场买进');

  console.log('\n  ' + '\u2550'.repeat(50));
  console.log('  结论：' + (bad ? bad + ' 处错误' : '0 处错误') + '\n');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
