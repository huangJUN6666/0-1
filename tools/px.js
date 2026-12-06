/* 读 PNG 取像素：Chrome 截图是 8bit RGBA 非隔行，直接解就行
 * 用法： node tools/px.js <png> <x> <y> <w> <h> [label]
 *       输出该矩形区域的平均 RGB 与最亮/最暗值，用来判断「压暗到底有没有生效」
 */
const fs = require('fs');
const zlib = require('zlib');

function decodePng(buf) {
  let i = 8, w = 0, h = 0, depth = 0, ctype = 0;
  const idat = [];
  while (i < buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    const data = buf.slice(i + 8, i + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    i += 12 + len;
  }
  if (depth !== 8) throw new Error('只支持 8bit，实际 ' + depth);
  const bpp = ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 0 ? 1 : 0;
  if (!bpp) throw new Error('不支持的颜色类型 ' + ctype);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = raw.slice(p, p + stride); p += stride;
    const cur = out.slice(y * stride, (y + 1) * stride);
    const prev = y ? out.slice((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}

const [file, xs, ys, ws, hs, label] = process.argv.slice(2);
if (!file) { console.error('用法: node tools/px.js <png> <x> <y> <w> <h> [label]'); process.exit(1); }
const img = decodePng(fs.readFileSync(file));
const x0 = Math.max(0, +xs | 0), y0 = Math.max(0, +ys | 0);
const x1 = Math.min(img.w, x0 + (+ws || 40)), y1 = Math.min(img.h, y0 + (+hs || 40));
let r = 0, g = 0, b = 0, n = 0, lum = [];
for (let y = y0; y < y1; y++) {
  for (let x = x0; x < x1; x++) {
    const o = (y * img.w + x) * img.bpp;
    r += img.data[o]; g += img.data[o + 1]; b += img.data[o + 2]; n++;
    lum.push(0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2]);
  }
}
lum.sort((a, b) => a - b);
const avg = c => (c / n).toFixed(0);
console.log((label || '') + ' 区域 ' + (x1 - x0) + 'x' + (y1 - y0)
  + ' @(' + x0 + ',' + y0 + ')  RGB(' + avg(r) + ',' + avg(g) + ',' + avg(b) + ')'
  + '  亮度 均值' + (lum.reduce((a, b) => a + b, 0) / n).toFixed(0)
  + ' 最暗' + lum[0].toFixed(0) + ' 最亮' + lum[lum.length - 1].toFixed(0)
  + '  (画布 ' + img.w + 'x' + img.h + ')');
