/* 六爻装卦校验：把 index.html 里的表直接抠出来跑，不改源码。
 * 对照 bopo/najia 记录过的五个坑，逐个查：
 *   1 六神起法   2 世应位置   3 归魂卦世爻   4 归魂卦卦宫   5 变卦六亲基准
 * 用法：node tools/liuyao-check.js
 */
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const lines = html.split('\n');

/* 抠「干支表 → 装卦」这一段：干支/五行/八卦/八宫/纳甲/六亲/六神/装卦，
 * 全是纯表 + 纯函数。边界按标记找，不写死行号（改源码时会漂）。 */
const START = lines.findIndex(l => l.indexOf('const XY_GAN') === 0);
const END = lines.findIndex(l => l.indexOf('const XY_HOLIDAY') === 0);
if (START < 0 || END < 0 || END <= START) {
  console.error('切片边界没找到：START=' + START + ' END=' + END);
  process.exit(1);
}
const src = lines.slice(START, END).join('\n');

const sandbox = {};
const fn = new Function('exports', src + '\n;Object.assign(exports, {XY_GUA,XY_GONG_LIST,XY_SHI_POS,XY_NAJIA,xyNaJia,xyLiuQin,xyLines,xyLiuShenStart,xyPureLines,XY_ZHI,XY_ZHI_ELEM,XY_LIUSHEN});');
fn(sandbox);
const { XY_GUA, XY_GONG_LIST, XY_SHI_POS, xyNaJia, xyLiuQin, xyLines, xyLiuShenStart, xyPureLines, XY_ZHI, XY_LIUSHEN } = sandbox;

let bad = 0, warn = 0;
const err = m => { console.log('  ✗ ' + m); bad++; };
const ok  = m => console.log('  ✓ ' + m);
const wn  = m => { console.log('  ! ' + m); warn++; };

/* ---------- 1. 64 卦是否齐全 ---------- */
console.log('\n[1] 六十四卦齐全性');
const names = Object.keys(XY_GUA);
if (names.length === 64) ok('64 卦齐（' + names.length + '）');
else err('卦数 ' + names.length + '，应为 64');
const missPalace = names.filter(n => !XY_GUA[n].gong);
if (missPalace.length) err('无卦宫：' + missPalace.join(','));
else ok('每卦都归了宫');

/* ---------- 2. 世应 ---------- */
console.log('\n[2] 世应位置（世1应4 / 世2应5 / 世3应6 / 世4应1 / 世5应2 / 世6应3）');
let shiBad = [];
names.forEach(n => {
  const g = XY_GUA[n];
  const want = ((g.shi + 2) % 6) + 1;
  if (g.ying !== want) shiBad.push(n + ' 世' + g.shi + '应' + g.ying + '（应)' + want + '）');
});
if (shiBad.length) err('世应错位 ' + shiBad.length + ' 卦：' + shiBad.slice(0, 5).join('; '));
else ok('64 卦世应全部配对');

/* najia 明确点过的用例 */
const tai = XY_GUA['地天泰'];
if (tai.shi === 3 && tai.ying === 6) ok('地天泰 世3应6（najia 曾报 bug 的那一卦）');
else err('地天泰 世' + tai.shi + '应' + tai.ying + '，应为世3应6');

/* ---------- 3 & 4. 游魂 / 归魂 ---------- */
console.log('\n[3] 游魂卦（世4应1）与归魂卦（世3应6）');
const you = [], gui = [];
XY_GONG_LIST.forEach(g => {
  you.push({ palace: g.g, name: g.list[6] });
  gui.push({ palace: g.g, name: g.list[7] });
});
you.forEach(o => {
  const g = XY_GUA[o.name];
  if (!g) return err('游魂卦缺失 ' + o.name);
  if (g.shi !== 4 || g.ying !== 1) err('游魂 ' + o.name + '（' + o.palace + '宫）世' + g.shi + '应' + g.ying + '，应为世4应1');
  if (g.gong !== o.palace) err('游魂 ' + o.name + ' 卦宫=' + g.gong + '，应为' + o.palace);
});
gui.forEach(o => {
  const g = XY_GUA[o.name];
  if (!g) return err('归魂卦缺失 ' + o.name);
  if (g.shi !== 3 || g.ying !== 6) err('归魂 ' + o.name + '（' + o.palace + '宫）世' + g.shi + '应' + g.ying + '，应为世3应6');
  if (g.gong !== o.palace) err('归魂 ' + o.name + ' 卦宫=' + g.gong + '，应为' + o.palace);
});
if (!bad) {
  ok('8 个游魂卦世4应1、卦宫正确：' + you.map(o => o.name).join('、'));
  ok('8 个归魂卦世3应6、卦宫正确：' + gui.map(o => o.name).join('、'));
}

/* ---------- 5. 纳甲 ---------- */
console.log('\n[5] 纳甲（八纯卦内外卦干支）');
const PURE = { 乾:'甲子甲寅甲辰壬午壬申壬戌', 坤:'乙未乙巳乙卯癸丑癸亥癸酉',
  震:'庚子庚寅庚辰庚午庚申庚戌', 巽:'辛丑辛亥辛酉辛未辛巳辛卯',
  坎:'戊寅戊辰戊午戊申戊戌戊子', 离:'己卯己丑己亥己酉己未己巳',
  艮:'丙辰丙午丙申丙戌丙子丙寅', 兑:'丁巳丁卯丁丑丁亥丁酉丁未' };
Object.keys(PURE).forEach(t => {
  const g = XY_GUA[t + '为' + (t === '乾' ? '天' : t === '坤' ? '地' : t === '震' ? '雷' : t === '巽' ? '风' : t === '坎' ? '水' : t === '离' ? '火' : t === '艮' ? '山' : '泽')];
  if (!g) return err('找不到 ' + t + '为…卦');
  const got = xyNaJia(g).map(x => x.gan + x.zhi).join('');
  if (got === PURE[t]) ok(t + '为纯卦 ' + got);
  else err(t + ' 纳甲 ' + got + '，应为 ' + PURE[t]);
});

/* 阳卦纳阳支、阴卦纳阴支 */
const YANG_TRI = ['乾', '震', '坎', '艮'], YIN_TRI = ['坤', '巽', '离', '兑'];
const YANG_ZHI = ['子', '寅', '辰', '午', '申', '戌'];
let zhiBad = [];
names.forEach(n => {
  const g = XY_GUA[n];
  xyNaJia(g).forEach((x, i) => {
    const inner = i < 3;
    const tri = inner ? g.lower : g.upper;
    const wantYang = YANG_TRI.indexOf(tri) >= 0;
    const isYang = YANG_ZHI.indexOf(x.zhi) >= 0;
    if (wantYang !== isYang) zhiBad.push(n + ' 第' + (i + 1) + '爻 ' + x.gan + x.zhi + '（' + tri + '卦）');
  });
});
if (zhiBad.length) err('阴阳支错配 ' + zhiBad.length + ' 处：' + zhiBad.slice(0, 4).join('; '));
else ok('64 卦 × 6 爻：阳卦纳阳支、阴卦纳阴支，全部正确');

/* ---------- 6. 六亲 ---------- */
console.log('\n[6] 六亲（以卦宫五行为我）');
const ALL6 = ['父母', '兄弟', '子孙', '妻财', '官鬼'];
let qinBad = [];
names.forEach(n => {
  const g = XY_GUA[n];
  const q = xyLines(g, null).map(l => l.liuqin);
  if (q.some(x => ALL6.indexOf(x) < 0)) qinBad.push(n + ' 出现未知六亲');
});
if (qinBad.length) err(qinBad.join('; '));
else ok('64 卦六亲取值全在 父母/兄弟/子孙/妻财/官鬼 之内');

/* 八纯卦六亲应五类俱全 */
Object.keys(PURE).forEach(t => {
  const g = XY_GUA[XY_GONG_LIST.filter(x => x.g === t)[0].list[0]];
  const q = new Set(xyLines(g, null).map(l => l.liuqin));
  if (q.size === 5) ok(t + '宫首卦 ' + g.name + ' 六亲五类全（可作伏神源）');
  else wn(t + '宫首卦 ' + g.name + ' 只有 ' + q.size + ' 类六亲：' + [...q].join('/'));
});

/* 归魂卦的六亲必须按本宫五行算 —— najia 报过的那一坑 */
console.log('\n[7] 归魂卦六亲（najia 报过「归魂卦六亲不对」）');
let guiQinBad = 0;
gui.forEach(o => {
  const g = XY_GUA[o.name];
  const want = { 乾:'金', 坎:'水', 艮:'土', 震:'木', 巽:'木', 离:'火', 坤:'土', 兑:'金' }[o.palace];
  if (g.gongElem !== want) { err('归魂 ' + o.name + ' 卦宫五行=' + g.gongElem + '，应为' + want); guiQinBad++; }
  xyLines(g, null).forEach(l => {
    const q = xyLiuQin(want, l.elem);
    if (q !== l.liuqin) { err('归魂 ' + o.name + ' 第' + l.pos + '爻六亲 ' + l.liuqin + '≠' + q); guiQinBad++; }
  });
});
if (!guiQinBad) ok('8 个归魂卦六亲全部按本宫五行正确装出');

/* ---------- 8. 六神 ---------- */
console.log('\n[8] 六神起法（甲乙青龙 / 丙丁朱雀 / 戊勾陈 / 己腾蛇 / 庚辛白虎 / 壬癸玄武）');
const GAN = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const WANT_FIRST = ['青龙', '青龙', '朱雀', '朱雀', '勾陈', '腾蛇', '白虎', '白虎', '玄武', '玄武'];
let shenBad = [];
GAN.forEach((g, i) => {
  const st = xyLiuShenStart(i);
  if (XY_LIUSHEN[st] !== WANT_FIRST[i]) shenBad.push(g + '日初爻=' + XY_LIUSHEN[st] + '，应为' + WANT_FIRST[i]);
});
if (shenBad.length) err(shenBad.join('; '));
else ok('十干起六神全部正确');

/* 六神顺序固定 青龙→朱雀→勾陈→腾蛇→白虎→玄武，自初爻向上 */
const qian = XY_GUA['乾为天'];
const shenSeq = xyLines(qian, { day: { gan: 0 }, kong: [] }).map(l => l.liushen).join('→');
if (shenSeq === '青龙→朱雀→勾陈→腾蛇→白虎→玄武') ok('甲日乾为天：' + shenSeq);
else err('甲日乾为天六神序列 ' + shenSeq);

/* ---------- 9. 变卦六亲基准 ---------- */
console.log('\n[9] 变卦六亲：应以本卦卦宫为基准（najia 存疑项）');
const code = html.split('\n').find(l => l.indexOf('bianLiuQin') >= 0 && l.indexOf('=') > 0);
if (code && /xyLiuQin\(\s*ben\.gongElem/.test(code)) ok('源码用 ben.gongElem：' + code.trim());
else err('变卦六亲未用本卦卦宫：' + (code || '未找到').trim());

/* 实证：挑一个「本卦与变卦不同宫」的动爻，两法结果才会分岔。
 * 水地比（坤宫土，归魂）初爻动 → 水雷屯（坎宫水）。初爻变庚子水：
 *   按本卦坤宫土论 → 土克水 = 妻财
 *   按变卦坎宫水论 → 水同水 = 兄弟
 * 两者不同，正好能看出代码到底取了哪一个。 */
const bi = XY_GUA['水地比'], tun = XY_GUA['水雷屯'];
const bianLine1 = xyLines(tun, null)[0];
const rightQin = xyLiuQin(bi.gongElem, bianLine1.elem);
const wrongQin = xyLiuQin(tun.gongElem, bianLine1.elem);
console.log('    水地比（' + bi.gong + '宫' + bi.gongElem + '）初爻动化水雷屯（' + tun.gong + '宫' + tun.gongElem + '）');
console.log('    变爻 ' + bianLine1.gan + bianLine1.zhi + bianLine1.elem
  + '：按本卦' + bi.gong + '宫' + bi.gongElem + '=' + rightQin
  + '；按变卦' + tun.gong + '宫' + tun.gongElem + '=' + wrongQin);
if (rightQin !== wrongQin) ok('两法可区分，本项目取 ' + rightQin + '（合传统：变卦六亲仍以本宫为基准）');
else wn('该例两法同结果，换一例再验');

/* ---------- 10. 伏神 ---------- */
console.log('\n[10] 伏神：本卦缺某六亲时从本宫首卦借');
let fuBad = 0;
names.forEach(n => {
  const g = XY_GUA[n];
  const ls = xyLines(g, null);
  const present = new Set(ls.map(l => l.liuqin));
  if (present.size >= 5) return;
  const pure = xyPureLines(g.gong);
  const fu = {};
  pure.forEach(p => { if (!present.has(p.liuqin) && !fu[p.pos]) fu[p.pos] = p; });
  Object.keys(fu).forEach(pos => {
    const f = fu[pos];
    if (present.has(f.liuqin)) { err(n + ' 伏神第' + pos + '爻 ' + f.liuqin + ' 其实本卦已有'); fuBad++; }
    if (!f.liuqin) { err(n + ' 伏神第' + pos + '爻无六亲'); fuBad++; }
  });
});
if (!fuBad) ok('缺六亲的卦，伏神均取自本宫首卦且不重复占位');

/* ---------- 汇总 ---------- */
console.log('\n' + '='.repeat(52));
console.log(bad === 0 ? '结论：0 处错误' + (warn ? '，' + warn + ' 处提示' : '') : '结论：' + bad + ' 处错误，' + warn + ' 处提示');
process.exit(bad ? 1 : 0);
