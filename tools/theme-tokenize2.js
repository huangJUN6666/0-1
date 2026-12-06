/* 第二遍：把 CSS 里 `color:#xxxxxx` 的字面量换成语义令牌
 *
 * 第一遍（theme-tokenize.js）只处理了「底色」，没管文字。
 * 结果切到浅色主题时，一批「暗底上才看得清」的浅色文字全糊了：
 *   .nw-c.up{color:#ff9aa6}   浅粉配浅底 → 对比度 1.3:1
 *   .xy-hd b{color:#e7defc}   浅紫配浅底 → 几乎看不见
 *
 * 这里按色相把 121 种文字色归成 5 类：
 *   红/粉 → --up-t      绿 → --down-t     金/橙 → --gold-t
 *   紫   → --purple-t   蓝 → --t-accent    其余灰白 → --txt / -2 / -3
 * 归类靠 HSL 算，不靠人肉列表 —— 后面再加颜色也不会漏。
 */
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, '..', 'index.html');
let h = fs.readFileSync(FILE, 'utf8');

function rgb(hex) {
  return [parseInt(hex.substr(1, 2), 16), parseInt(hex.substr(3, 2), 16), parseInt(hex.substr(5, 2), 16)];
}
function lum([r, g, b]) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
function hsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let hue = 0;
  if (d) {
    if (mx === r) hue = ((g - b) / d) % 6;
    else if (mx === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const l = (mx + mn) / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  return [hue, s, l];
}

/* 这几个不能动：
 *   #ffffff  .disc-b 在免责声明深色面板上
 *   #08111f  启动页图标里的「0 / 1」，永远压在蓝色渐变上
 * 深色（lum < 100）一律不动 —— 它们在暗底上本来就是「深字」，换了主题也不该变浅。 */
const KEEP = new Set(['#ffffff', '#08111f']);

function pick(hex) {
  const c = rgb(hex);
  const L = lum(c);
  if (KEEP.has(hex)) return null;
  if (L < 100) return null;

  const [hue, s] = hsl(c);
  /* 饱和度低于 0.18 视作灰白（#8fa3b8 这种带一点蓝的灰也算灰） */
  if (s < 0.18) {
    if (L >= 225) return 'var(--txt)';
    if (L >= 200) return 'var(--txt-2)';
    return 'var(--txt-3)';
  }
  if (hue >= 330 || hue < 18) return 'var(--up-t)';       /* 红 / 粉 */
  if (hue < 70) return 'var(--gold-t)';                    /* 金 / 橙 / 黄 */
  if (hue < 165) return 'var(--down-t)';                   /* 绿 */
  if (hue < 250) return 'var(--t-accent)';                 /* 蓝 */
  if (hue < 310) return 'var(--purple-t)';                 /* 紫 */
  return 'var(--up-t)';                                    /* 品红 → 当红处理 */
}

const seen = {};
let n = 0;

/* 只动 `color:#rrggbb`，不动 background / border / gradient。
 * 按块处理，跳过启动页（永远压在深色视频上）和令牌定义块。 */
const a = h.indexOf('<style>');
const b = h.indexOf('</style>');
let css = h.slice(a, b);

/* 注释里可能有颜色示例，先摘出去 */
const notes = [];
css = css.replace(/\/\*[\s\S]*?\*\//g, m0 => { notes.push(m0); return '\u0001' + (notes.length - 1) + '\u0002'; });

css = css.replace(/([^{}]+)\{([^{}]*)\}/g, (whole, sel, body) => {
  if (/^\s*(:root|html\[data-theme)/.test(sel)) return whole;
  if (/\.intro-/.test(sel)) return whole;
  const fixed = body.replace(/color:\s*(#[0-9a-fA-F]{6})\b/g, (m0, hex) => {
    const k = hex.toLowerCase();
    const tok = pick(k);
    if (!tok) { seen[k] = (seen[k] || 0) + 0; return m0; }
    seen[k] = (seen[k] || 0) + 1;
    n++;
    return 'color:' + tok;
  });
  return sel + '{' + fixed + '}';
});

css = css.replace(/\u0001(\d+)\u0002/g, (m0, i) => notes[+i]);
h = h.slice(0, a) + css + h.slice(b);

fs.writeFileSync(FILE, h);
console.log('已替换文字色', n, '处，涉及', Object.keys(seen).length, '种');
const grp = {};
Object.entries(seen).forEach(([k, v]) => {
  const t = pick(k) || '(保留)';
  (grp[t] = grp[t] || []).push(k + '×' + v);
});
Object.entries(grp).forEach(([t, list]) => console.log(' ', t, '←', list.join(' ')));
