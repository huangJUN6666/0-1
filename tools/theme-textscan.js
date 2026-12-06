/* 列出 CSS 里所有 `color:#xxxxxx` 的字面量，按亮度排，用来找浅色主题下的低对比文字 */
const fs = require('fs');
const path = require('path');
const h = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const css = h.slice(h.indexOf('<style>'), h.indexOf('</style>'));
const out = {};
const re = /color:\s*(#[0-9a-fA-F]{6})\b/g;
let m;
while ((m = re.exec(css))) { const k = m[1].toLowerCase(); out[k] = (out[k] || 0) + 1; }
const lum = k => 0.2126 * parseInt(k.substr(1, 2), 16) + 0.7152 * parseInt(k.substr(3, 2), 16) + 0.0722 * parseInt(k.substr(5, 2), 16);
const rows = Object.entries(out).sort((a, b) => lum(b[0]) - lum(a[0]));
console.log('共', rows.length, '种文字色');
rows.forEach(([k, v]) => console.log(k, String(v).padStart(2), 'lum', lum(k).toFixed(0)));
