/* DSL 单元测试：从 index.html 里抽出 DSL 代码块，在 node 里跑一遍。
 * 不依赖浏览器，改完引擎先跑这个再刷新页面。 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const B = '/* ===== DSL:BEGIN ===== */';
const E = '/* ===== DSL:END ===== */';
const a = html.indexOf(B), b = html.indexOf(E);
if (a < 0 || b < 0) { console.error('找不到 DSL 代码块标记'); process.exit(1); }
const src = html.slice(a + B.length, b);

const FIELDS = {
  chg: { label: '涨跌幅', unit: '%', type: 'num' },
  rs: { label: '强于大盘', unit: '%', type: 'num' },
  secPct: { label: '行业排名', unit: '%', type: 'num' },
  turnover: { label: '换手率', unit: '%', type: 'num' },
  volRatio: { label: '量比', unit: '', type: 'num' },
  mainInflow: { label: '主力净流入', unit: '亿', type: 'num' },
  ma20Dev: { label: '20日乖离', unit: '%', type: 'num' },
  rsi: { label: 'RSI(6)', unit: '', type: 'num' },
  pe: { label: '市盈率TTM', unit: '', type: 'num' },
  floatCap: { label: '流通市值', unit: '亿', type: 'num' },
  high20: { label: '创20日新高', unit: '', type: 'bool' },
  score: { label: '综合评分', unit: '', type: 'num' }
};

const STG_DSL = new Function('FIELDS', src + '\nreturn STG_DSL;')(FIELDS);

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; }
  else { fail++; console.log('  ✗ ' + msg + (extra !== undefined ? '  →  ' + JSON.stringify(extra) : '')); }
}
function group(name) { console.log('\n' + name); }

/* ---------- 语法 ---------- */
group('语法解析');
let r = STG_DSL.parse('chg > 3 && turnover > 5');
ok(r.ok, '基本 AND', r);
ok(r.ok && r.fields.join(',') === 'chg,turnover', '字段收集', r.fields);
ok(r.ok && r.cross === false, '不含横截面');

r = STG_DSL.parse('(chg > 5 && high20) || (chg < -3 && rsi < 30)');
ok(r.ok, '括号分组', r);

r = STG_DSL.parse('chg > 3 and turnover < 5 or rsi > 70');
ok(r.ok, 'and/or 英文别名', r);

r = STG_DSL.parse('chg > rs + 2');
ok(r.ok && r.fields.join(',') === 'chg,rs', '跨字段比较', r);

r = STG_DSL.parse('pct(chg) > 90');
ok(r.ok && r.cross === true, 'pct 标记横截面', r);

r = STG_DSL.parse('between(turnover, 3, 8) && !est(ma20Dev)');
ok(r.ok, '区间 + 估算判断', r);
ok(r.ok && r.fields.indexOf('turnover') >= 0 && r.fields.indexOf('ma20Dev') >= 0, '函数里的字段也收集到', r.fields);

r = STG_DSL.parse('');
ok(r.ok && r.ast === null, '空表达式 = 全通过', r);

group('报错');
r = STG_DSL.parse('chg >');
ok(!r.ok, '写了一半应报错', r);
r = STG_DSL.parse('chg > 3 &&');
ok(!r.ok, '悬空 && 应报错', r);
r = STG_DSL.parse('(chg > 3');
ok(!r.ok && /右括号/.test(r.err.msg), '缺右括号', r.err);
r = STG_DSL.parse('volRato > 1');
ok(!r.ok && /未知字段/.test(r.err.msg), '未知字段', r.err);
ok(!r.ok && /volRatio/.test(r.err.msg), '未知字段要给出建议', r.err.msg);
r = STG_DSL.parse('pct(pct(chg)) > 1');
ok(!r.ok && /嵌套/.test(r.err.msg), '横截面不能嵌套', r.err);
r = STG_DSL.parse('abs(1, 2)');
ok(!r.ok && /参数/.test(r.err.msg), '参数个数校验', r.err);
r = STG_DSL.parse('est(1)');
ok(!r.ok && /字段名/.test(r.err.msg), 'est 参数必须是字段', r.err);
r = STG_DSL.parse('chg > 3)');
ok(!r.ok && /多余/.test(r.err.msg), '多余右括号', r.err);

group('位置换算');
const bad = STG_DSL.parse('chg > 3\n&& volRato > 1');
ok(!bad.ok, '第二行报错');
const lc = STG_DSL.lineCol('chg > 3\n&& volRato > 1', bad.err.pos);
ok(lc.line === 2, '行号 = 2', lc);

/* ---------- 求值 ---------- */
group('求值');
const U = [
  { code: 'A', chg: 6, turnover: 2, rs: 3, volRatio: 2, high20: 1, rsi: 40, ma20Dev: 1, est: {} },
  { code: 'B', chg: -4, turnover: 9, rs: -1, volRatio: 1, high20: 0, rsi: 25, ma20Dev: -2, est: {} },
  { code: 'C', chg: 1, turnover: 5, rs: 0, volRatio: 1, high20: 0, rsi: 60, ma20Dev: 0, est: { ma20Dev: true } },
  { code: 'D', chg: null, turnover: 4, rs: null, volRatio: 1, high20: 0, rsi: 50, ma20Dev: 0, est: {} }
];
const ctx = { universe: U, cache: new Map(), busy: new Set() };
function run(expr, st) {
  const p = STG_DSL.parse(expr);
  if (!p.ok) return 'PARSE_ERR';
  return STG_DSL.evalAst(p.ast, st, { universe: U, cache: new Map(), busy: new Set() });
}
ok(run('chg > 3 && turnover > 5', U[0]) === false, 'A: 换手 2 不满足');
ok(run('chg > 3 && turnover > 1', U[0]) === true, 'A: 两条都满足');
ok(run('(chg > 5 && high20) || (chg < -3 && rsi < 30)', U[1]) === true, 'B: 走第二支');
ok(run('chg > 3', U[3]) === false, '缺数据 → 不成立（不是 0）');
ok(run('!est(ma20Dev)', U[0]) === true, 'A 乖离是真实值');
ok(run('!est(ma20Dev)', U[2]) === false, 'C 乖离是估算值');
ok(run('between(turnover, 3, 8)', U[1]) === false, 'B 换手 9 不在 3~8');
ok(run('between(turnover, 3, 8)', U[2]) === true, 'C 换手 5 在区间内');
ok(run('if(chg > 0, chg, -chg) > 3', U[1]) === true, 'B 跌 4% → 绝对值 4 > 3');

group('横截面 pct/rank/z');
ok(run('pct(chg) >= 75', U[0]) === true, 'A 涨幅最高 → 分位 75+');
ok(run('pct(chg) >= 75', U[1]) === false, 'B 最弱 → 分位低');
ok(run('rank(chg) == 1', U[0]) === true, 'A 排名第 1');
ok(run('rank(chg) == 1', U[1]) === false, 'B 不是第 1');
ok(run('rank(chg) == 3', U[1]) === true, 'B 是第 3（-4 < 1 < 6）', run('rank(chg)', U[1]));
ok(run('rank(chg) == 1', U[3]) === false, 'D 缺数据 → 排名为空');
const zA = run('z(chg) > 0', U[0]);
ok(zA === true, 'A 标准分为正');

group('反解成人话');
ok(STG_DSL.explain(STG_DSL.parse('chg > 3 && turnover > 5').ast) === '(涨跌幅 > 3 且 换手率 > 5)', 'AND 文案',
  STG_DSL.explain(STG_DSL.parse('chg > 3 && turnover > 5').ast));

group('可视化 ⇄ 表达式');
const back = STG_DSL.toConds(STG_DSL.parse('chg > 3 && turnover > 5').ast);
ok(back.ok && back.conds.length === 2 && back.logic === 'AND', 'toConds 正常', back);
const back2 = STG_DSL.toConds(STG_DSL.parse('pct(chg) > 90').ast);
ok(back2.ok === false, '含函数时不能转回可视化');
const gen = STG_DSL.fromConds([{ f: 'chg', op: '>', v: 3 }, { f: 'high20', op: '=', v: 1 }], 'AND');
ok(gen === 'chg > 3 && high20 = 1', 'fromConds 输出', gen);

console.log('\n' + (fail ? '✗ ' : '✓ ') + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
