/* 把 <style> 里的硬编码暗色，换成主题令牌
 *
 * 为什么要做这一步：三套主题不能靠「再写一遍 CSS」——暗色实体有 95 种，
 * 逐条覆盖必然漏，漏一条就是白底白字。这里把颜色按「用途」归成三类令牌：
 *
 *   --ink  浮层底色（面板、弹窗、遮罩的基色）  rgba(11,16,24,.72) → rgba(var(--ink),.72)
 *   --hi   高光叠加（hover、细边框、分隔线）   rgba(255,255,255,.06) → rgba(var(--hi),.06)
 *   --line/--panel/... 实体色，直接换成已有变量
 *
 * 换完之后，切主题只是改 :root 里这几个值的事。
 *
 * 两个例外不动：
 *   1. box-shadow / text-shadow 里的颜色 —— 阴影在任何主题下都该是黑的，
 *      换成 --ink 会在浅色主题里变成白色光晕。
 *   2. 启动页（.intro-*）—— 它盖在视频上，永远是深色，跟着主题变反而错。
 *
 * 用法：node tools/theme-tokenize.js [--dry]
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'index.html');
const dry = process.argv.includes('--dry');

/* 实体暗色 → 变量。分组依据是「它本来是哪一层的底色」，
 * 不是亮度排序：同一个 #0d121b 出现在面板上是 --panel，
 * 出现在更暗的夹层里就是 --bg，按亮度一刀切会串层。 */
const HEX_MAP = {
  '#080c13': 'var(--bg)',
  '#0b0d15': 'var(--bg)',
  '#0d0f1a': 'var(--bg)',
  '#070a10': 'var(--bg)',
  '#0b1119': 'var(--panel)',
  '#0c1119': 'var(--panel)',
  '#0c111a': 'var(--panel)',
  '#0d1118': 'var(--panel)',
  '#0d121b': 'var(--panel)',
  '#0e131c': 'var(--panel)',
  '#0e141d': 'var(--panel)',
  '#0e141f': 'var(--panel)',
  '#101722': 'var(--panel-2)',
  '#121a26': 'var(--panel-2)',
  '#131a26': 'var(--panel-2)',
  '#141a26': 'var(--panel-2)',
  '#141b27': 'var(--panel-2)',
  '#151d29': 'var(--panel-2)',
  '#12101f': 'var(--panel-2)',
  '#151327': 'var(--panel-2)',
  '#18202e': 'var(--panel-3)',
  '#1b2434': 'var(--panel-3)',
  '#1f2939': 'var(--line)',
  '#222c3d': 'var(--line-2)',
  '#26313f': 'var(--line-2)',
  '#28303f': 'var(--line-2)',
  '#2c3a52': 'var(--line-2)',
  '#303d51': 'var(--line-2)',
  '#33405a': 'var(--line-2)',
  '#39445a': 'var(--line-2)',
  '#3a4557': 'var(--line-2)',
  '#3a4860': 'var(--line-2)',
  '#3a4a63': 'var(--line-2)',
  '#3c4c66': 'var(--line-2)',
  '#3d4a60': 'var(--line-2)',
  /* 浅色文字：在暗底上是「提亮一档的强调色」，到浅底上必须反过来压暗，
   * 否则就是白字白底。按色相拆成三个令牌，不合并。 */
  '#cfe0ff': 'var(--t-accent)',
  '#b7ceff': 'var(--t-accent)',
  '#d8ccff': 'var(--t-purple)',
  '#e0d5ff': 'var(--t-purple)',
  '#e7defc': 'var(--t-purple)',
  '#dfe6f5': 'var(--txt)',
  '#6ee7b7': 'var(--t-green)'
};

/* 这几个在启动页里，盖在视频上，不参与主题 */
const KEEP = new Set(['#04060b', '#08111f']);

const stat = { hex: 0, ink: 0, hi: 0, keep: 0 };

function lum(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

/* 一个声明块内的处理。isShadow 时整条跳过 */
function fixDecl(decl) {
  const isShadow = /^\s*(box-shadow|text-shadow|filter|drop-shadow)\s*:/.test(decl);
  if (isShadow) return decl;
  let out = decl;

  out = out.replace(/#([0-9a-fA-F]{6})\b/g, (m0, h) => {
    const k = '#' + h.toLowerCase();
    if (KEEP.has(k)) { stat.keep++; return m0; }
    if (HEX_MAP[k]) { stat.hex++; return HEX_MAP[k]; }
    return m0;
  });

  out = out.replace(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/g,
    (m0, r, g, b, a) => {
      const R = +r, G = +g, B = +b;
      /* 纯黑是阴影和压暗层，三套主题都要黑，不动 */
      if (R === 0 && G === 0 && B === 0) return m0;
      /* 纯白是叠加高光：浅色主题下要变成黑色叠加，否则什么也看不见 */
      if (R === 255 && G === 255 && B === 255) { stat.hi++; return 'rgba(var(--hi),' + (a || 1) + ')'; }
      /* 金色光晕（渐变里的暖色点缀）留在暗色系，浅色下也读得出来 */
      if (R > 200 && G > 180 && B < 160) return m0;
      /* 剩下的暗色实体，全部归到 --ink：它们色相不同但用途一样，都是浮层底 */
      if (lum(R, G, B) < 70) { stat.ink++; return 'rgba(var(--ink),' + (a || 1) + ')'; }
      return m0;
    });

  return out;
}

let html = fs.readFileSync(FILE, 'utf8');
const a = html.indexOf('<style>');
const b = html.indexOf('</style>');
if (a < 0 || b < 0) throw new Error('找不到 <style>');

let css = html.slice(a, b);

/* 注释里带 { } ; 会把「按块切分」切歪，先换成占位符，处理完再放回去 */
const notes = [];
css = css.replace(/\/\*[\s\S]*?\*\//g, (m0) => {
  notes.push(m0);
  return '\u0001' + (notes.length - 1) + '\u0002';
});

/* 逐条声明处理：先用 ; 切开，再判断是不是阴影。
 * :root 和主题块跳过 —— 那里是令牌的定义处，把 #070a10 换成 var(--bg)
 * 会变成 --bg:var(--bg) 的循环引用。启动页也跳过，它永远盖在视频上。 */
css = css.replace(/([^{}]+)\{([^{}]*)\}/g, (whole, sel, body) => {
  if (/^\s*(:root|html\[data-theme|html\.theme)/.test(sel)) return whole;
  if (/\.intro-/.test(sel)) return whole;
  const decls = body.split(';').map(fixDecl).join(';');
  return sel + '{' + decls + '}';
});

css = css.replace(/\u0001(\d+)\u0002/g, (m0, i) => notes[+i]);

html = html.slice(0, a) + css + html.slice(b);

console.log('hex → 变量 :', stat.hex);
console.log('暗 rgba → --ink :', stat.ink);
console.log('白 rgba → --hi  :', stat.hi);
console.log('启动页保留     :', stat.keep);

if (dry) { console.log('（dry run，没有写文件）'); }
else {
  fs.writeFileSync(FILE, html);
  console.log('已写入', FILE);
}
