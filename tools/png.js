/**
 * 极简 PNG 工具箱（只依赖内置 zlib）
 * ---------------------------------------------------------------
 * 项目是零第三方依赖的，图标 / 预览这类「偶尔生成一次」的活儿不值得引 sharp。
 * 这里只做图标生成用得到的几件事：解码、编码、面积平均缩放、裁切、贴图、
 * 圆角/圆形掩码、抠纯色背景。
 *
 * 支持范围故意很窄：8 位色深、非隔行的灰度 / RGB / RGBA / 调色板。
 * 图标都是这几种，遇到别的直接抛错，不装作能处理。
 *
 * 调色板（colorType 3）是必须支持的：aapt2 打包时会把小尺寸的图标重新编码成
 * 8 位索引色，一张 48² 的图能从 4KB 缩到 1KB 多。少了这条，校验脚本就会
 * 把「打包器换了个编码」误判成「图标没打进去」。
 */

const zlib = require('zlib');

/* ================= CRC32 / 解码 / 编码 ================= */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let p = 8, w = 0, h = 0, bd = 0, ct = 0;
  let plte = null, trns = null;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    p += 12 + len;
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bd = data[8]; ct = data[9];
      if (data[12]) throw new Error('不支持隔行 PNG');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (bd !== 8) throw new Error('只支持 8 位色深，当前 ' + bd);
  const ch = ct === 6 ? 4 : ct === 2 ? 3 : ct === 0 ? 1 : ct === 4 ? 2 : ct === 3 ? 1 : 0;
  if (!ch) throw new Error('不支持的颜色类型 ' + ct);
  if (ct === 3 && !plte) throw new Error('调色板 PNG 缺 PLTE');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  let off = 0;

  for (let y = 0; y < h; y++) {
    const ft = raw[off++];
    const line = raw.subarray(off, off + stride);
    off += stride;
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (ch === 4) {
        out[o] = cur[x * 4]; out[o + 1] = cur[x * 4 + 1];
        out[o + 2] = cur[x * 4 + 2]; out[o + 3] = cur[x * 4 + 3];
      } else if (ct === 3) {
        /* 索引色：查 PLTE，透明走 tRNS（没有 tRNS 就是不透明） */
        const idx = cur[x];
        out[o] = plte[idx * 3]; out[o + 1] = plte[idx * 3 + 1]; out[o + 2] = plte[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else if (ch === 3) {
        out[o] = cur[x * 3]; out[o + 1] = cur[x * 3 + 1]; out[o + 2] = cur[x * 3 + 2]; out[o + 3] = 255;
      } else if (ch === 1) {
        out[o] = out[o + 1] = out[o + 2] = cur[x]; out[o + 3] = 255;
      } else {
        out[o] = out[o + 1] = out[o + 2] = cur[x * 2]; out[o + 3] = cur[x * 2 + 1];
      }
    }
    prev = cur;
  }
  return { w, h, data: out };
}

function encodePNG(img) {
  const { w, h, data } = img;
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const chunk = (type, body) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(type, 4, 'ascii');
    body.copy(b, 8);
    b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), body])), 8 + body.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ================= 基本画布运算 ================= */

function blank(w, h) {
  return { w, h, data: Buffer.alloc(w * h * 4) };
}

/* 面积平均缩放。先乘 alpha 再平均、最后除回去 —— 否则半透明边缘会往黑里沉，
 * 缩小后整张图边缘糊一圈深色。 */
function resize(src, dw, dh) {
  const out = blank(dw, dh);
  const sx = src.w / dw, sy = src.h / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = y * sy, y1 = y0 + sy;
    const iy0 = Math.floor(y0), iy1 = Math.min(src.h, Math.ceil(y1));
    for (let x = 0; x < dw; x++) {
      const x0 = x * sx, x1 = x0 + sx;
      const ix0 = Math.floor(x0), ix1 = Math.min(src.w, Math.ceil(x1));
      let r = 0, g = 0, b = 0, a = 0, wsum = 0;
      for (let iy = iy0; iy < iy1; iy++) {
        const wy = Math.min(y1, iy + 1) - Math.max(y0, iy);
        if (wy <= 0) continue;
        for (let ix = ix0; ix < ix1; ix++) {
          const wx = Math.min(x1, ix + 1) - Math.max(x0, ix);
          if (wx <= 0) continue;
          const wgt = wx * wy;
          const o = (iy * src.w + ix) * 4;
          const al = src.data[o + 3] / 255;
          r += src.data[o] * al * wgt;
          g += src.data[o + 1] * al * wgt;
          b += src.data[o + 2] * al * wgt;
          a += al * wgt;
          wsum += wgt;
        }
      }
      const o = (y * dw + x) * 4;
      if (wsum === 0 || a === 0) { out.data[o + 3] = 0; continue; }
      out.data[o] = Math.round(r / a);
      out.data[o + 1] = Math.round(g / a);
      out.data[o + 2] = Math.round(b / a);
      out.data[o + 3] = Math.round((a / wsum) * 255);
    }
  }
  return out;
}

function crop(src, x, y, w, h) {
  const out = blank(w, h);
  for (let j = 0; j < h; j++) {
    const from = ((y + j) * src.w + x) * 4;
    src.data.copy(out.data, j * w * 4, from, from + w * 4);
  }
  return out;
}

/* 把 src 贴到 dst 的 (dx,dy)，alpha over 混合 */
function paste(dst, src, dx, dy) {
  for (let y = 0; y < src.h; y++) {
    const ty = dy + y;
    if (ty < 0 || ty >= dst.h) continue;
    for (let x = 0; x < src.w; x++) {
      const tx = dx + x;
      if (tx < 0 || tx >= dst.w) continue;
      const so = (y * src.w + x) * 4;
      const sa = src.data[so + 3] / 255;
      if (sa === 0) continue;
      const to = (ty * dst.w + tx) * 4;
      const da = dst.data[to + 3] / 255;
      const oa = sa + da * (1 - sa);
      for (let k = 0; k < 3; k++) {
        dst.data[to + k] = Math.round(
          (src.data[so + k] * sa + dst.data[to + k] * da * (1 - sa)) / (oa || 1)
        );
      }
      dst.data[to + 3] = Math.round(oa * 255);
    }
  }
}

function fill(w, h, rgb) {
  const out = blank(w, h);
  for (let i = 0; i < w * h; i++) {
    out.data[i * 4] = rgb[0];
    out.data[i * 4 + 1] = rgb[1];
    out.data[i * 4 + 2] = rgb[2];
    out.data[i * 4 + 3] = 255;
  }
  return out;
}

/* ================= 掩码 ================= */

/* 覆盖率掩码：4×4 超采样，边缘不出锯齿 */
function maskRoundRect(n, radius) {
  const m = new Float32Array(n * n);
  const S = 4;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = x + (sx + 0.5) / S, py = y + (sy + 0.5) / S;
          const cx = Math.min(Math.max(px, radius), n - radius);
          const cy = Math.min(Math.max(py, radius), n - radius);
          if (Math.hypot(px - cx, py - cy) <= radius) hit++;
        }
      }
      m[y * n + x] = hit / (S * S);
    }
  }
  return m;
}

function maskCircle(n) {
  const m = new Float32Array(n * n);
  const S = 4, r = n / 2;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const px = x + (sx + 0.5) / S - r, py = y + (sy + 0.5) / S - r;
          if (Math.hypot(px, py) <= r) hit++;
        }
      }
      m[y * n + x] = hit / (S * S);
    }
  }
  return m;
}

function applyMask(img, mask) {
  const out = blank(img.w, img.h);
  out.data.set(img.data);
  for (let i = 0; i < img.w * img.h; i++) {
    out.data[i * 4 + 3] = Math.round(out.data[i * 4 + 3] * mask[i]);
  }
  return out;
}

/* ================= 抠背景 =================
 * 把接近底色的像素判成透明。边缘半透明的像素要先把底色减掉、再除回 alpha，
 * 不然白字边上会留一圈脏边。
 */
function keyOut(img, bg, tol) {
  const out = blank(img.w, img.h);
  for (let i = 0; i < img.w * img.h; i++) {
    const o = i * 4;
    const d = Math.max(
      Math.abs(img.data[o] - bg[0]),
      Math.abs(img.data[o + 1] - bg[1]),
      Math.abs(img.data[o + 2] - bg[2])
    );
    const a = Math.min(1, Math.max(0, (d - tol * 0.35) / (tol * 0.65)));
    if (a <= 0) continue;
    out.data[o + 3] = Math.round(a * 255);
    for (let k = 0; k < 3; k++) {
      const v = bg[k] + (img.data[o + k] - bg[k]) / a;
      out.data[o + k] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  return out;
}

/* 不透明像素的外接矩形 */
function bbox(img, minAlpha) {
  let x0 = img.w, y0 = img.h, x1 = -1, y1 = -1;
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      if (img.data[(y * img.w + x) * 4 + 3] > minAlpha) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

module.exports = {
  decodePNG, encodePNG, crc32,
  blank, resize, crop, paste, fill,
  maskRoundRect, maskCircle, applyMask,
  keyOut, bbox,
};
