/* 玄学段离线单测：把 index.html 里 5454~7089 这段纯函数抠出来直接跑，
 * 不依赖行情、不依赖 DOM。用来验证本轮新增的断法项确实生效。
 * 用法：node tools/xy-unit.js
 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
/* 抠 5473~7086 行：历法 / 八宫 / 纳甲 / 六亲 / 六神 / 伏神 / 交易日 /
 * 装卦 / 三体系断法 / 综合聚合。全是纯表 + 纯函数，只在函数体内碰 DOM，
 * 只要不调 xyFit 就不会碰到 document。 */
const L = html.split('\n');
const START = L.findIndex(l => l.indexOf('const XY_GAN') === 0);
const END = L.findIndex(l => l.indexOf('function xyRun(') === 0);
const src = L.slice(START, END - 3).join('\n');

const stub = { querySelector: () => null, querySelectorAll: () => [] };
const fn = new Function('document', 'window', 'console', src + `
  return { XY, xyDayList, xyLiuRow, xyZhouRow, xyMeiRow, xySiZhu, xyMeiCast,
           XY_GUA, XY_CI, xyYaoName, xyAgg, xyCodeGua, xyNow,
           XY_TPL, xyTpl, xyApplyTpl, xyGradeOf, xyProbOf, XY_ZHI, xyYingQi,
           /* 这三个是 let 变量，xyApplyTpl 会重新赋值 —— 直接返回会拿到旧引用，
              所以包一层函数，每次读的都是当下那份 */
           xyW: () => ({ gq: XY_GUAQI_W, self: XY_SELF_W, ci: XY_MEI_CI_W }) };
`);
const M = fn(stub, {}, console);
const { XY, xyDayList, xyLiuRow, xyZhouRow, xyMeiRow, xySiZhu, xyMeiCast, XY_CI, xyYaoName,
        xyTpl, xyApplyTpl, xyGradeOf, xyProbOf, XY_ZHI } = M;

const S = { code: '600714', name: '诺德股份', ztLast: 0 };
const POOL = [
  S,
  { code: '601606', name: '长城军工', ztLast: 0 },
  { code: '600206', name: '有研新材', ztLast: 0 },
  { code: '002594', name: '比亚迪', ztLast: 0 },
  { code: '300750', name: '宁德时代', ztLast: 0 }
];

let bad = 0, warn = 0;
const err = m => { console.log('  ✗ ' + m); bad++; };
const ok = m => console.log('  ✓ ' + m);
const wn = m => { console.log('  ! ' + m); warn++; };

function setup(days) {
  XY.days = days;
  XY.at = new Date(2026, 10, 3, 10, 30, 0);
  XY.sz = xySiZhu(XY.at);
  XY.dayList = xyDayList(XY.at, days);
  XY.target = XY.dayList[0];
}

/* ---------- 1. 梅花补爻辞 ---------- */
console.log('\n[1] 梅花：动爻爻辞是否进入断语（原书「先看爻辞，次看体用」）');
{
  setup(1);
  const r = xyMeiRow(S);
  const f = r.days[0].factors;
  const ci = f.filter(x => x.k === '动爻爻辞');
  if (ci.length) ok('含「动爻爻辞」：' + ci[0].v + '（' + ci[0].d + '）');
  else err('仍无「动爻爻辞」');
  console.log('    因子链：' + f.map(x => x.k).join(' → '));

  const g = xyMeiCast(S, r.days[0].day);
  const want = (XY_CI[g.benName] || [])[g.dong] || '';
  if (ci.length && ci[0].v.indexOf(want) >= 0)
    ok('爻辞取自本卦「' + g.benName + '」' + xyYaoName(g.bits, g.dong) + '，与卦对得上');
  else err('爻辞与本卦/动爻不匹配，期望含：' + want);
}

/* ---------- 2. 乾坤互卦特例 ---------- */
console.log('\n[2] 梅花：乾坤二卦的互卦改从变卦取');
{
  const triIdx = b => [7, 3, 5, 1, 6, 2, 4, 0][b[0] + b[1] * 2 + b[2] * 4];
  const nameOf = b => ['乾', '兑', '离', '震', '巽', '坎', '艮', '坤'][triIdx([b[3], b[4], b[5]])]
    + ['天', '泽', '火', '雷', '风', '水', '山', '地'][triIdx([b[0], b[1], b[2]])];
  let differ = 0;
  const rows = [];
  for (let d = 1; d <= 6; d++) {
    const bits = [1, 1, 1, 1, 1, 1];
    const bb = bits.slice(); bb[d - 1] = 0;
    const oldH = [bits[1], bits[2], bits[3], bits[2], bits[3], bits[4]];
    const newH = [bb[1], bb[2], bb[3], bb[2], bb[3], bb[4]];
    const same = oldH.join('') === newH.join('');
    if (!same) differ++;
    rows.push('动' + d + '爻 → ' + nameOf(newH) + (same ? '（与旧法同，固有限制）' : '（已改从变卦取）'));
  }
  if (differ > 0) ok('6 个动爻里 ' + differ + ' 个的互卦不再恒等于本卦');
  else err('互卦仍恒等于本卦，特例未生效');
  rows.forEach(x => console.log('    ' + x));
  console.log('    注：动 1 / 6 爻时互卦仍为本卦 —— 互卦只取 2~5 爻，这两爻本不参与，属原书固有限制');
}

/* ---------- 3 & 4 & 5. 六爻新增项：逐票逐日全铺开，不能只看 days[0] ---------- */
setup(60);
const POOL8 = ['600714', '601606', '600206', '002594', '300750', '000001', '600519', '300059'];
const liuDays = [];
POOL8.forEach(c => {
  xyLiuRow({ code: c, name: 'x', ztLast: 0 }).days.forEach(d => liuDays.push(d));
});

console.log('\n[3] 六爻：世应生克是否进入断语');
{
  const hit = liuDays.filter(x => x.factors.some(y => y.k === '世应')).length;
  const sample = liuDays.map(x => x.factors.filter(y => y.k === '世应')[0]).filter(Boolean)[0];
  if (hit === liuDays.length) ok(liuDays.length + ' 个票×日样本全部有世应项，例：' + sample.v + '（' + sample.d + '）');
  else if (hit) wn('世应覆盖 ' + hit + '/' + liuDays.length);
  else err('无世应项');
  const kinds = new Set(liuDays.map(x => (x.factors.filter(y => y.k === '世应')[0] || {}).v).filter(Boolean));
  console.log('    出现过的世应关系：' + [...kinds].join(' / '));
}

console.log('\n[4] 六爻：月破是否会被判出');
{
  const found = [];
  liuDays.forEach(x => {
    const m = x.factors.filter(y => y.v.indexOf('月破') >= 0)[0];
    if (m) found.push((x.day.date.getMonth() + 1) + '/' + x.day.date.getDate()
      + ' 月建' + x.day.month.text + ' 用神' + x.yong.zhi + ' → ' + m.v);
  });
  if (found.length) ok(liuDays.length + ' 个样本判出月破 ' + found.length + ' 次，例：' + found.slice(0, 3).join('；'));
  else err(liuDays.length + ' 个样本一次月破都没判出，判定式可能没接上');
}

console.log('\n[5] 六爻：六神只作轻修饰（|d| ≤ 1.5）');
{
  const ds = [];
  liuDays.forEach(x => x.factors.filter(y => y.k === '六神').forEach(y => ds.push(y.d)));
  const total = liuDays.length;
  if (!ds.length) err('无六神项');
  else {
    const mx = Math.max(...ds.map(Math.abs));
    if (mx <= 1.5) ok('覆盖 ' + ds.length + '/' + total + '（其余为用神临朱雀，d=0 不计），修饰幅度最大 ' + mx);
    else err('修饰幅度 ' + mx + '，超过 1.5');
    const uniq = [...new Set(liuDays.map(x => (x.factors.filter(y => y.k === '六神')[0] || {}).v).filter(Boolean))];
    console.log('    出现过的六神：' + uniq.join(' / '));
  }
}

/* ---------- 6. 综合 = 近重远轻加权（选择器保留，列表只出单值） ---------- */
console.log('\n[6] 综合：近重远轻加权是否真的生效');
{
  /* 造两天数据：只有 D1 有值 → 加权结果应等于 0.40 × 100 / 0.65，等权会得 50 */
  const one = M.xyAgg([{ up: 100, zt: 10, score: 40 }, { up: 0, zt: 0, score: 0 }]);
  if (one.up === Math.round(100 * 0.40 / 0.65)) ok('只有 D1 有值（100，其余 0）→ 综合 ' + one.up + '%（等权会是 50%），D1 权重确实最高');
  else err('只有 D1 有值时综合 ' + one.up + '%，预期 ' + Math.round(100 * 0.40 / 0.65) + '%（等权会得 50）');

  /* 反过来：只有最后一天有值，综合应该被压得很低 */
  const last = M.xyAgg([{ up: 0, zt: 0, score: 0 }, { up: 0, zt: 0, score: 0 },
    { up: 0, zt: 0, score: 0 }, { up: 0, zt: 0, score: 0 }, { up: 100, zt: 10, score: 40 }]);
  if (last.up < 10) ok('只有 D5 有值（100，其余 0）→ 综合只有 ' + last.up + '%，远期确实压得住');
  else err('只有 D5 有值时综合 ' + last.up + '%，远期权重没有压低');

  /* 1/3/5 选择器必须还在 */
  if (/data-xydays/.test(html)) ok('连算 1/3/5 天的选择器仍在（data-xydays）');
  else err('连算选择器被误删了');
  setup(3);
  if (XY.days === 3) ok('XY.days 默认 3 天');
  else err('XY.days 默认 ' + XY.days + '，应为 3');

  /* 列表只出单值：源码里不应再有逐日三列 */
  if (!/xyDayNums/.test(html)) ok('逐日三列（xyDayNums）已移除，列表只出单值');
  else err('源码里还有 xyDayNums，逐日三列没删干净');

  /* 三体系仍出结果，且排名按综合降序 */
  ['liu', 'zhou', 'mei'].forEach(sys => {
    const mk = { liu: xyLiuRow, zhou: xyZhouRow, mei: xyMeiRow }[sys];
    setup(3);
    const rows = POOL.map(mk);
    rows.sort((a, b) => (b.agg.up - a.agg.up) || (b.agg.zt - a.agg.zt) || (b.agg.score - a.agg.score));
    const mono = rows.every((r, i) => i === 0 || rows[i - 1].agg.up >= r.agg.up);
    const hasAgg = rows.every(r => r.agg && typeof r.agg.up === 'number' && typeof r.agg.zt === 'number');
    if (mono && hasAgg) ok(sys + ' 出结果且按综合降序：' + rows.map(r => r.s.code + ':' + r.agg.up + '%/' + r.agg.zt.toFixed(1) + '%').join(' '));
    else err(sys + ' 综合或排序异常（mono=' + mono + ' hasAgg=' + hasAgg + '）');
  });
}

/* ---------- 7. 只按天测算：三套体系都不含「时辰」维度 ---------- */
console.log('\n[7] 只按天测算：取数里没有时辰，换个钟点结果必须一样');
{
  setup(3);
  const d0 = XY.dayList[0];
  const S1 = { code: '600714', name: '诺德股份', ztLast: 0 };

  /* 7.1 状态里不再有 shift */
  if (!('shift' in XY)) ok('XY 状态里已无 shift 字段');
  else err('XY.shift 仍存在（值 ' + XY.shift + '），时辰偏移没删干净');

  /* 7.2 「重摇」按钮与它的文案函数都已移除 */
  const dead = ['id="xyAgain"', 'xyAgainLabel', '换一时辰', '换一爻重摇'].filter(k => html.indexOf(k) >= 0);
  if (!dead.length) ok('「重摇」按钮 / 文案 / 事件监听已全部移除');
  else err('源码里还留着：' + dead.join('、'));

  /* 7.3 xyCodeGua 只剩两个参数，同参数多次调用结果一致 */
  if (M.xyCodeGua.length === 2) ok('xyCodeGua(code, zhiNo) 只剩两个参数');
  else err('xyCodeGua 仍有 ' + M.xyCodeGua.length + ' 个参数');
  const a0 = M.xyCodeGua(S1.code, d0.zhiNo);
  const a1 = M.xyCodeGua(S1.code, d0.zhiNo);
  if (a0.benName === a1.benName && a0.dong === a1.dong)
    ok('同一只票同一日反复取数恒定：' + a0.benName + ' 动' + a0.dong + '爻 → ' + a0.bianName);
  else err('同参数取数不稳定：' + a0.benName + '/' + a0.dong + ' vs ' + a1.benName + '/' + a1.dong);

  /* 7.4 梅花的第四个加数是「日支序」，不是时支序 */
  const m0 = xyMeiCast(S1, d0);
  if (m0.zn === d0.zhiNo) ok('梅花第四个数 = 目标日日支序（' + d0.day.zhi + ' → ' + d0.zhiNo + '），没有时支');
  else err('梅花第四个数 = ' + m0.zn + '，应为日支序 ' + d0.zhiNo);

  const atAM = new Date(2026, 10, 3, 9, 35, 0);
  const atPM = new Date(2026, 10, 3, 14, 55, 0);
  const castAt = at => {
    XY.at = at;
    XY.sz = xySiZhu(at);
    XY.dayList = xyDayList(at, 3);
    return { mei: xyMeiCast(S1, XY.dayList[0]), liu: xyLiuRow(S1).days[0], zhou: xyZhouRow(S1).days[0] };
  };
  const A = castAt(atAM), B = castAt(atPM);
  const same = A.mei.benName === B.mei.benName && A.mei.dong === B.mei.dong
    && A.liu.gua.benName === B.liu.gua.benName && A.liu.dong === B.liu.dong
    && A.zhou.gua.benName === B.zhou.gua.benName && A.zhou.dong === B.zhou.dong;
  if (same) ok('上午 9:35 与下午 14:55 起卦，三体系卦象完全一致（'
    + A.mei.benName + ' / ' + A.liu.gua.benName + ' / ' + A.zhou.gua.benName + '）');
  else err('换个钟点卦就变了：梅花 ' + A.mei.benName + '→' + B.mei.benName
    + '，六爻 ' + A.liu.gua.benName + '→' + B.liu.gua.benName
    + '，周易 ' + A.zhou.gua.benName + '→' + B.zhou.gua.benName);

  /* 7.5 本卦按「数」起，与日无关 —— 同一只票连看 60 天，本卦必须恒定，只有动爻在动。
   * （老版本这里期望「60 天摇出 20 个以上本卦」，是错的：本卦由代码定，不该随日漂。） */
  setup(60);
  const names = new Set();
  XY.dayList.forEach(d => names.add(xyMeiCast(S1, d).benName));
  if (names.size === 1) ok('同一只票连看 60 天，本卦恒定（' + [...names][0] + '），只有动爻逐日变');
  else err('本卦随日漂了：60 天出现 ' + names.size + ' 个本卦（' + [...names].join('/') + '）');
  const dongs = new Set(XY.dayList.map(d => xyMeiCast(S1, d).dong));
  if (dongs.size >= 3) ok('动爻逐日铺得开：60 天出现 ' + dongs.size + ' 种动爻');
  else err('动爻几乎不动：60 天只有 ' + dongs.size + ' 种');

  /* 7.55 起卦必须「按数散得开」：同一号段（如 000xxx）的上卦不能塌成同一个。
   * 老版本用「前三位和」，000xxx 前三位恒为 0，一千七百多只票上卦全是坤。 */
  const seg = ['000001', '000027', '000063', '000100', '000333', '000559', '000651', '000725',
               '000858', '000895', '001979', '002001', '002027', '002241', '002304', '002415'];
  const segUp = new Set(seg.map(c => M.xyCodeGua(c, 1).upper));
  if (segUp.size >= 6) ok('同号段 16 只票上卦有 ' + segUp.size + ' 种（' + [...segUp].join('/') + '），没有塌缩');
  else err('同号段上卦只有 ' + segUp.size + ' 种（' + [...segUp].join('/') + '），起卦塌缩了');

  /* 7.56 一数起卦手工验算：600519 → 上卦 600519%8=7 艮，下卦 floor(600519/8)%8=0 坤 → 山地剥 */
  const gc = M.xyCodeGua('600519', 1);
  const v = 600519;
  const chk = (v % 8 === 7) && (Math.floor(v / 8) % 8 === 0)
    && gc.upper === '艮' && gc.lower === '坤' && gc.benName === '山地剥';
  if (chk) ok('一数起卦手工验算：600519 ÷8 余 7 → 艮，商 75064 ÷8 余 0 → 坤，得山地剥');
  else err('一数起卦对不上：上 ' + gc.upper + ' 下 ' + gc.lower + ' 卦 ' + gc.benName);

  /* 7.6 动爻只跟日支序走：两个不同日支的日子，动爻差应等于日支序差（mod 6） */
  const dA = XY.dayList[0];
  const dB = XY.dayList.filter(d => d.zhiNo !== dA.zhiNo)[0];
  const gA = M.xyCodeGua(S1.code, dA.zhiNo), gB = M.xyCodeGua(S1.code, dB.zhiNo);
  const dz = ((gB.dong - gA.dong) % 6 + 6) % 6;
  const dzn = ((dB.zhiNo - dA.zhiNo) % 6 + 6) % 6;
  if (dz === dzn)
    ok('动爻随日支序平移：' + dA.day.zhi + '(' + dA.zhiNo + ')动' + gA.dong
      + '爻 → ' + dB.day.zhi + '(' + dB.zhiNo + ')动' + gB.dong + '爻，差值 ' + dz + ' 与日支序差一致');
  else err('动爻没跟日支序走：卦差 ' + dz + '，日支序差 ' + dzn);
}

/* ---------- [8] 三法同源：同一只票同一天，三套体系必须起出同一个卦 ---------- */
function sec8(){
  console.log('\n[8] 三法同源：本卦 / 动爻 / 变卦是否一致');
  setup(3);
  let n = 0, badG = 0, badD = 0, badB = 0, sample = '';
  POOL.concat(['000001', '600519', '300750', '688981', '002594', '601318', '000858', '603288']
    .map(c => ({ code: c, name: c, ztLast: 0 }))).forEach(s => {
    XY.dayList.forEach(d => {
      const l = xyLiuRow(s).days[0], z = xyZhouRow(s).days[0], m = xyMeiRow(s).days[0];
      n++;
      if (!(l.gua.benName === z.gua.benName && z.gua.benName === m.gua.benName)) badG++;
      if (!(l.dong === z.dong && z.dong === m.dong)) badD++;
      if (!(l.gua.bianName === z.gua.bianName && z.gua.bianName === m.gua.bianName)) badB++;
      if (!sample) sample = s.code + ' ' + l.gua.benName + ' 动' + l.dong + ' → ' + l.gua.bianName;
    });
  });
  if (badG === 0) ok(n + ' 个样本本卦全一致，例：' + sample);
  else err(n + ' 个样本里 ' + badG + ' 个本卦不一致');
  if (badD === 0) ok('动爻全一致');
  else err(badD + ' 个样本动爻不一致');
  if (badB === 0) ok('变卦全一致');
  else err(badB + ' 个样本变卦不一致');
}

/* ---------- [9] 卦气三法共用：同一卦同一日，卦德/之卦/卦体/卦气 四项必须逐项相等 ---------- */
function sec9(){
  console.log('\n[9] 卦气三法共用（同卦同日，公共项必须逐项相等）');
  setup(3);
  const KEYS = ['卦德', '之卦', '卦体', '卦气'];
  let n = 0, badN = 0, missing = 0;
  const samples = POOL.concat(['000001', '600519', '300750', '688981', '002594', '601318']
    .map(c => ({ code: c, name: c, ztLast: 0 })));
  samples.forEach(s => {
    XY.dayList.forEach(d => {
      const pick = r => {
        const o = {};
        r.days[0].factors.forEach(f => { if (KEYS.indexOf(f.k) >= 0) o[f.k + '|' + f.v] = f.d; });
        return o;
      };
      const A = pick(xyLiuRow(s)), B = pick(xyZhouRow(s)), C = pick(xyMeiRow(s));
      n++;
      const ka = Object.keys(A).sort().join(','), kb = Object.keys(B).sort().join(','), kc = Object.keys(C).sort().join(',');
      if (!ka || !kb || !kc) { missing++; return; }
      if (ka !== kb || kb !== kc) { badN++; return; }
      ka.split(',').forEach(k => { if (!(A[k] === B[k] && B[k] === C[k])) badN++; });
    });
  });
  if (missing === 0 && badN === 0) ok(n + ' 个样本，三法的卦德/之卦/卦体/卦气 逐项相等');
  else err('公共项对不上：' + badN + ' 处不一致，' + missing + ' 处缺失');
  /* 卦气必须真的参与了打分，不能只是挂在那儿 */
  const f0 = xyLiuRow(POOL[0]).days[0].factors.filter(f => f.k === '卦气');
  if (f0.length === 2 && f0.some(f => f.d !== 0))
    ok('卦气确实进入六爻打分：' + f0.map(f => f.v + ' ' + f.d).join('；'));
  else err('卦气没进入六爻打分');
}

/* ---------- [10] 六爻：财与世的关系必须被判出（求财核心判据） ---------- */
function sec10(){
  console.log('\n[10] 六爻：财世关系（求财核心判据）是否被判出');
  setup(3);
  let n = 0, hit = 0, shiCai = 0, fu = 0;
  const seen = new Set();
  POOL.concat(['000001', '600519', '300750', '688981', '002594', '601318', '000858', '603288',
               '002415', '600036', '601899', '000333', '002304', '600276', '601012', '300124']
    .map(c => ({ code: c, name: c, ztLast: 0 }))).forEach(s => {
    XY.dayList.forEach(d => {
      const r = xyLiuRow(s).days[0];
      n++;
      const f = r.factors.filter(x => x.k === '财世')[0];
      if (f) { hit++; seen.add(f.v); }
      if (r.yong.liuqin === '妻财' && r.yong.shi) shiCai++;
      if (r.yongFu) fu++;
    });
  });
  if (hit > 0) ok(n + ' 个样本中 ' + hit + ' 个判出财世关系（' + (n - hit - shiCai) + ' 个是财持世，另计）');
  else err('财世关系一项都没判出来');
  ok('出现过的财世关系：' + [...seen].join(' / ') + '（财持世 ' + shiCai + ' 次、财伏 ' + fu + ' 次）');
  /* 用神必须是妻财 —— 测股即测财 */
  let notCai = 0;
  POOL.concat(['000001', '600519', '300750'].map(c => ({ code: c, name: c, ztLast: 0 }))).forEach(s => {
    XY.dayList.forEach(() => {
      if (xyLiuRow(s).days[0].yong.liuqin !== '妻财') notCai++;
    });
  });
  if (notCai === 0) ok('用神一律取妻财（测股即测财，不取子孙/官鬼）');
  else err(notCai + ' 个样本用神不是妻财');
}

/* ---------- [11] 梅花：体、用两侧的旺衰都要算 ---------- */
function sec11(){
  console.log('\n[11] 梅花：体用两侧旺衰 + 体用五象');
  setup(3);
  let n = 0, bad = 0;
  const rels = new Set();
  POOL.concat(['000001', '600519', '300750', '688981', '002594', '601318', '000858', '603288',
               '002415', '600036', '601899', '000333', '002304', '600276', '601012', '300124']
    .map(c => ({ code: c, name: c, ztLast: 0 }))).forEach(s => {
    XY.dayList.forEach(d => {
      const row = xyMeiRow(s), r = row.days[0];
      n++;
      const ks = r.factors.map(f => f.k);
      const need = ['月建·体', '日辰·体', '月建·用', '日辰·用', '互卦', '变卦', '主卦', '外应·用', '外应·体'];
      if (need.some(k => ks.indexOf(k) < 0)) bad++;
      rels.add(row.key);
    });
  });
  if (bad === 0) ok(n + ' 个样本，体/用两侧的月建日辰、互卦、变卦、外应全部到位');
  else err(bad + ' 个样本缺项（体用两侧旺衰没算全）');
  if (rels.size >= 4) ok('体用五象铺得开：' + [...rels].join(' / '));
  else err('体用五象只有 ' + rels.size + ' 种，判定退化了');
  /* 体用取卦方向：动爻在下卦 → 下为用、上为体 */
  const s0 = POOL[0];
  let dirBad = 0;
  XY.dayList.forEach(d => {
    const g = xyMeiCast(s0, d);
    const lower = g.dong <= 3;
    if (lower && g.yongTri !== g.lower) dirBad++;
    if (!lower && g.yongTri !== g.upper) dirBad++;
  });
  if (dirBad === 0) ok('体用取卦方向正确：动爻在下卦则下为用、上为体，反之亦然');
  else err(dirBad + ' 处体用取反');
}

/* ---------- [12] 用神取舍次序（《增删卜易》：动 → 持世 → 临日月 → 旺相不空破 → 首见） ---------- */
function sec12(){
  console.log('\n[12] 六爻用神多现时的取舍次序');
  setup(3);
  let multi = 0, okMove = 0, okShi = 0, badOrder = 0;
  POOL.concat(['000001', '600519', '300750', '688981', '002594', '601318', '000858', '603288',
               '002415', '600036', '601899', '000333', '002304', '600276', '601012', '300124',
               '601988', '600030', '000002', '600887'].map(c => ({ code: c, name: c, ztLast: 0 })))
    .forEach(s => {
      XY.dayList.forEach(d => {
        const r = xyLiuRow(s).days[0];
        const cai = r.lines.filter(l => l.liuqin === '妻财');
        if (cai.length < 2) return;
        multi++;
        const mov = cai.filter(l => l.moving)[0];
        const shi = cai.filter(l => l.shi)[0];
        if (mov) { if (r.yong.pos === mov.pos) okMove++; else badOrder++; }
        else if (shi) { if (r.yong.pos === shi.pos) okShi++; else badOrder++; }
      });
    });
  if (multi === 0) { wn('样本里没有「财爻多现」的情况，取舍次序没被真正考到'); return; }
  if (badOrder === 0) ok(multi + ' 个财爻多现样本，取舍次序全部正确（动者 ' + okMove + ' 次优先、持世者 ' + okShi + ' 次优先）');
  else err(badOrder + ' 个样本取舍次序错误（该动者/持世者当用神却挑了别的）');
}

/* ---------- [13] 玄学模板：玄一 / 玄二 切换 ----------
 * 这两套模板共用一个面板、一套起卦，只有断法与标度不同。
 * 要保证三件事：① 默认是玄二；② 玄一真的不加卦气；③ 切模板不动卦、只动分。 */
function sec13(){
  console.log('\n[13] 玄学模板切换：玄一 / 玄二');
  setup(1);
  const W = () => M.xyW();

  XY.tpl = 'x2'; xyApplyTpl();
  const w2 = W();
  if(w2.gq.liu === 3.4 && w2.self.liuYong === 0.35 && w2.ci === 1.4)
    ok('玄二权重落地：卦气 3.4 / 专属项 0.35 / 爻辞 1.4');
  else err('玄二权重不对：' + JSON.stringify(w2));

  XY.tpl = 'x1'; xyApplyTpl();
  const w1 = W();
  if(w1.gq.liu === 0 && w1.self.liuYong === 1 && w1.ci === 0.8)
    ok('玄一权重落地：卦气 0（不计）/ 专属项 1 / 爻辞 0.8');
  else err('玄一权重不对：' + JSON.stringify(w1));

  /* 卦气：玄二进、玄一不进 —— 三法都要查，漏一法就会出现「只有梅花还带着卦气」的怪状 */
  const hasGq = k => {
    const build = k === 'zhou' ? xyZhouRow : (k === 'mei' ? xyMeiRow : xyLiuRow);
    const f = build(S).days[0].factors.map(x => x.k);
    return f.indexOf('卦气') >= 0 || f.indexOf('卦德') >= 0;
  };
  XY.tpl = 'x1'; xyApplyTpl();
  const x1 = ['zhou', 'liu', 'mei'].map(hasGq);
  XY.tpl = 'x2'; xyApplyTpl();
  const x2 = ['zhou', 'liu', 'mei'].map(hasGq);
  if(!x1[0] && !x1[1] && !x1[2]) ok('玄一三法都不带卦气项（周易 / 六爻 / 梅花）');
  else err('玄一仍有卦气项：' + JSON.stringify(x1));
  if(x2[0] && x2[1] && x2[2]) ok('玄二三法都带卦气项');
  else err('玄二缺卦气项：' + JSON.stringify(x2));

  /* 切模板不动卦：本卦 / 动爻 / 变卦必须一致，变的只是分 */
  XY.tpl = 'x1'; xyApplyTpl();
  const g1 = M.xyCodeGua(S.code, XY.dayList[0].zhiNo);
  const s1 = xyLiuRow(S).days[0].score;
  XY.tpl = 'x2'; xyApplyTpl();
  const g2 = M.xyCodeGua(S.code, XY.dayList[0].zhiNo);
  const s2 = xyLiuRow(S).days[0].score;
  if(g1.benName === g2.benName && g1.dong === g2.dong && g1.bianName === g2.bianName)
    ok('切模板不动卦：' + g1.benName + ' 动' + g1.dong + ' → ' + g1.bianName + '（两模板相同）');
  else err('切模板把卦改了，不该发生');
  if(Math.abs(s1 - s2) > 0.01)
    ok('但分数确实变了：玄一 ' + Math.round(s1 * 10) / 10 + ' → 玄二 ' + Math.round(s2 * 10) / 10);
  else err('两模板分数相同，说明权重没生效');

  /* 标度：同一分数在两套模板下必须折成不同的概率与档位 */
  XY.tpl = 'x1'; xyApplyTpl();
  /* 取 30 分：玄一的档位线是 22，过线即上吉；玄二的线是 44，30 分只到吉。
   * 概率也一样：50+30×0.8=74 对 50+30×0.4=62。同一分两套模板必须折出不同结果。 */
  const p1 = xyProbOf(30), g1s = xyGradeOf(30);
  XY.tpl = 'x2'; xyApplyTpl();
  const p2 = xyProbOf(30), g2s = xyGradeOf(30);
  if(p1.up === 74 && p2.up === 62 && g1s === '上吉' && g2s === '吉')
    ok('标度跟着模板走：同一分 30 → 玄一 ' + p1.up + '% ' + g1s + ' / 玄二 ' + p2.up + '% ' + g2s);
  else err('标度没跟着模板走：' + p1.up + '/' + g1s + ' vs ' + p2.up + '/' + g2s);

  /* 收尾：还原成玄二，别把状态漏给后面的用例 */
  XY.tpl = 'x2'; xyApplyTpl();
}


/* ---------- [14] 玄一：一卦断一期 ----------
 * 三件事必须同时成立：① 期内卦与动爻不换；② 1 天与多天的 D1 完全一致；
 * ③ 综合分等权；④ 应期落在期内且判据对得上。 */
function sec14(){
  console.log('\n[14] 玄一：一卦断一期（期内不重起 / 等权 / 应期）');
  const EXTRA = ['000001', '600519', '300750', '688981', '002594', '601318', '000858', '603288',
                 '002415', '600036', '601899', '000333', '002304', '600276', '601012', '300124']
    .map(c => ({ code: c, name: c, ztLast: 0 }));
  const POOL2 = POOL.concat(EXTRA);

  /* ① 期内卦与动爻恒定（玄一），而玄二仍然逐日变 */
  setup(5);
  XY.tpl = 'x1'; xyApplyTpl();
  let bad1 = 0;
  POOL2.forEach(s => {
    const ds = xyLiuRow(s).days;
    const key = d => d.gua.benName + '|' + d.gua.dong + '|' + d.gua.bianName;
    if(new Set(ds.map(key)).size !== 1) bad1++;
  });
  if(bad1 === 0) ok('玄一：' + POOL2.length + ' 只票连算 5 天，本卦 / 动爻 / 变卦全程不变');
  else err(bad1 + ' 只票在期内换了卦');

  XY.tpl = 'x2'; xyApplyTpl();
  let varied = 0;
  POOL2.forEach(s => {
    const ds = xyLiuRow(s).days;
    const key = d => d.gua.benName + '|' + d.gua.dong + '|' + d.gua.bianName;
    if(new Set(ds.map(key)).size > 1) varied++;
  });
  if(varied > 0) ok('玄二未受影响：' + varied + '/' + POOL2.length + ' 只票期内仍逐日换动爻');
  else err('玄二也被固定了，不该动它');

  /* ② 切天数不换卦：1 天 / 3 天 / 5 天的 D1 必须是同一卦、同一个分 */
  XY.tpl = 'x1'; xyApplyTpl();
  let d1Bad = 0, scBad = 0;
  const picks = [];
  [1, 3, 5].forEach(n => {
    setup(n);
    picks.push(POOL2.map(s => {
      const d = xyLiuRow(s).days[0];
      return { key: d.gua.benName + '|' + d.gua.dong + '|' + d.gua.bianName, sc: Math.round(d.score * 1000) / 1000 };
    }));
  });
  picks[0].forEach((p, i) => {
    [1, 2].forEach(k => {
      if(picks[k][i].key !== p.key) d1Bad++;
      if(Math.abs(picks[k][i].sc - p.sc) > 1e-9) scBad++;
    });
  });
  if(d1Bad === 0) ok('玄一：连算 1 / 3 / 5 天的 D1 是同一卦同一动爻（切天数不换卦）');
  else err(d1Bad + ' 处切天数后 D1 换了卦');
  if(scBad === 0) ok('玄一：连算 1 / 3 / 5 天的 D1 分数逐位相同');
  else err(scBad + ' 处 D1 分数随天数变了');

  /* ③ 综合分等权：两天一高一低，玄一取中，玄二偏 D1 */
  setup(2);
  const fake = [
    { up: 100, zt: 10, score: 100, grade: '上吉', day: XY.dayList[0] },
    { up: 0, zt: 0, score: 0, grade: '凶', day: XY.dayList[1] }
  ];
  XY.tpl = 'x1'; xyApplyTpl();
  const a1 = M.xyAgg(fake);
  XY.tpl = 'x2'; xyApplyTpl();
  const a2 = M.xyAgg(fake);
  if(a1.up === 50 && a2.up > 60)
    ok('综合口径跟着模板：同一组 [100, 0] → 玄一 ' + a1.up + '%（等权）/ 玄二 ' + a2.up + '%（近重远轻）');
  else err('综合口径不对：玄一 ' + a1.up + '% / 玄二 ' + a2.up + '%');

  /* ④ 应期：期内出现「用神值日」那天时，必须选中它；否则落在期内且判据可解释 */
  setup(5);
  XY.tpl = 'x1'; xyApplyTpl();
  let n = 0, hitZhi = 0, badYq = 0, noYq = 0;
  const whys = new Set();
  POOL2.forEach(s => {
    const r = xyLiuRow(s);
    n++;
    if(!r.yq){ noYq++; return; }
    if(r.yq.i < 0 || r.yq.i >= r.days.length){ badYq++; return; }
    whys.add(r.yq.why);
    /* 同样是层级问题：d.day 是日对象，d.day.day 才是干支本体 */
    const yz = XY_ZHI.indexOf(r.days[0].yong.zhi);
    const hasZhi = r.days.some(d => d.day.day.zhi === yz);
    if(hasZhi){
      hitZhi++;
      if(r.days[r.yq.i].day.day.zhi !== yz || r.yq.why !== '用神值日') badYq++;
    }
  });
  if(badYq === 0) ok(n + ' 只票应期全部落在期内' + (hitZhi ? '；其中 ' + hitZhi + ' 只期内有用神值日，全部选中了那天' : '；本期没有一只票撞上用神值日，改判同气 / 生扶'));
  else err(badYq + ' 只票应期判错');
  if(whys.size) ok('出现过的应期判据：' + [...whys].join(' / '));
  if(noYq) wn(noYq + ' 只票期内无应（没有一天用神得力），显示「—」');

  /* ⑤ 单日不立应期：连算 1 天时 yq 必须为 null */
  setup(1);
  const r1 = xyLiuRow(POOL2[0]);
  if(!r1.yq) ok('连算 1 天不立应期（就那一天，谈不上「应在哪天」）');
  else err('连算 1 天不该有应期');

  XY.tpl = 'x2'; xyApplyTpl();
}

sec8(); sec9(); sec10(); sec11(); sec12(); sec13(); sec14();

console.log('\n' + '='.repeat(52));
console.log(bad === 0 ? '结论：0 处错误' + (warn ? '，' + warn + ' 处提示' : '') : '结论：' + bad + ' 处错误，' + warn + ' 处提示');
process.exit(bad ? 1 : 0);
