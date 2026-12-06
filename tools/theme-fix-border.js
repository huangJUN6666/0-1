/* 修一遍误伤：theme-tokenize2 的正则 `color:#xxx` 会匹配到 `border-color:#xxx`
 * 里的那一段，把边框色换成了文字令牌（--txt / --up-t …）。
 * 这里按「同选择器、同出现次序」回原文件把边框声明捞回来，
 * 再按第一遍的规则重新令牌化（暗色 → --line-2 等）。
 */
const fs = require('fs');
const path = require('path');
const CUR = path.join(__dirname, '..', 'index.html');
const BAK = path.join(__dirname, '..', 'index.html.bak-theme');

const HEX_MAP = {
  '#080c13': 'var(--bg)', '#0b0d15': 'var(--bg)', '#0d0f1a': 'var(--bg)', '#070a10': 'var(--bg)',
  '#0b1119': 'var(--panel)', '#0c1119': 'var(--panel)', '#0c111a': 'var(--panel)', '#0d1118': 'var(--panel)',
  '#0d121b': 'var(--panel)', '#0e131c': 'var(--panel)', '#0e141d': 'var(--panel)', '#0e141f': 'var(--panel)',
  '#101722': 'var(--panel-2)', '#121a26': 'var(--panel-2)', '#131a26': 'var(--panel-2)', '#141a26': 'var(--panel-2)',
  '#141b27': 'var(--panel-2)', '#151d29': 'var(--panel-2)', '#12101f': 'var(--panel-2)', '#151327': 'var(--panel-2)',
  '#18202e': 'var(--panel-3)', '#1b2434': 'var(--panel-3)', '#1f2939': 'var(--line)',
  '#222c3d': 'var(--line-2)', '#26313f': 'var(--line-2)', '#28303f': 'var(--line-2)', '#2c3a52': 'var(--line-2)',
  '#303d51': 'var(--line-2)', '#33405a': 'var(--line-2)', '#39445a': 'var(--line-2)', '#3a4557': 'var(--line-2)',
  '#3a4860': 'var(--line-2)', '#3a4a63': 'var(--line-2)', '#3c4c66': 'var(--line-2)', '#3d4a60': 'var(--line-2)'
};
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function tokenize1(decl) {
  let out = decl.replace(/#([0-9a-fA-F]{6})\b/g, (m0, hx) => HEX_MAP['#' + hx.toLowerCase()] || m0);
  out = out.replace(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/g,
    (m0, r, g, b, a) => {
      const R = +r, G = +g, B = +b;
      if (R === 0 && G === 0 && B === 0) return m0;
      if (R === 255 && G === 255 && B === 255) return 'rgba(var(--hi),' + (a || 1) + ')';
      if (R > 200 && G > 180 && B < 160) return m0;
      if (lum(R, G, B) < 70) return 'rgba(var(--ink),' + (a || 1) + ')';
      return m0;
    });
  return out;
}

function blocks(html) {
  const a = html.indexOf('<style>'), b = html.indexOf('</style>');
  let css = html.slice(a, b);
  const notes = [];
  css = css.replace(/\/\*[\s\S]*?\*\//g, m0 => { notes.push(m0); return '\u0001' + (notes.length - 1) + '\u0002'; });
  const list = [];
  css.replace(/([^{}]+)\{([^{}]*)\}/g, (whole, sel, body) => { list.push({ sel: sel.trim(), body }); return whole; });
  return { list, restore: s => s.replace(/\u0001(\d+)\u0002/g, (m0, i) => notes[+i]) };
}

const curHtml = fs.readFileSync(CUR, 'utf8');
const bakHtml = fs.readFileSync(BAK, 'utf8');
const cur = blocks(curHtml), bak = blocks(bakHtml);

/* 同选择器可能出现多次，用出现次序对齐 */
const bakIndex = new Map();
bak.list.forEach(b => {
  if (!bakIndex.has(b.sel)) bakIndex.set(b.sel, []);
  bakIndex.get(b.sel).push(b.body);
});
const seen = new Map();

const TEXT_TOKENS = /var\(--(txt|txt-2|txt-3|up-t|down-t|gold-t|purple-t|t-accent|t-purple|t-green)\)/;
const PROPS = /^(border(-(left|right|top|bottom))?-color|caret-color|outline-color|text-decoration-color|background-color)\s*:/;

let fixed = 0, missed = 0;
const out = [];
cur.list.forEach(b => {
  const n = seen.get(b.sel) || 0;
  seen.set(b.sel, n + 1);
  const bakBody = (bakIndex.get(b.sel) || [])[n];

  if (!bakBody) { out.push(b); return; }

  const bakDecls = {};
  bakBody.split(';').forEach(d => {
    const i = d.indexOf(':');
    if (i > 0) bakDecls[d.slice(0, i).trim()] = d.slice(i + 1).trim();
  });

  const body = b.body.split(';').map(d => {
    const i = d.indexOf(':');
    if (i < 0) return d;
    const prop = d.slice(0, i).trim();
    const val = d.slice(i + 1).trim();
    if (!PROPS.test(prop + ':')) return d;
    if (!TEXT_TOKENS.test(val)) return d;
    const orig = bakDecls[prop];
    if (!orig) { missed++; return d; }
    fixed++;
    return prop + ':' + tokenize1(orig);
  }).join(';');

  out.push({ sel: b.sel, body });
});

/* 把修好的 body 写回去：按顺序替换 CSS 里的每个块 */
let idx = 0;
let css = curHtml.slice(curHtml.indexOf('<style>'), curHtml.indexOf('</style>'));
const notes = [];
css = css.replace(/\/\*[\s\S]*?\*\//g, m0 => { notes.push(m0); return '\u0001' + (notes.length - 1) + '\u0002'; });
css = css.replace(/([^{}]+)\{([^{}]*)\}/g, (whole, sel) => {
  const b = out[idx++];
  return sel + '{' + b.body + '}';
});
css = css.replace(/\u0001(\d+)\u0002/g, (m0, i) => notes[+i]);

const a = curHtml.indexOf('<style>'), b2 = curHtml.indexOf('</style>');
const html = curHtml.slice(0, a) + css + curHtml.slice(b2);
fs.writeFileSync(CUR, html);
console.log('修复边框/其他 color 属性', fixed, '处；原文找不到对应声明', missed, '处');
