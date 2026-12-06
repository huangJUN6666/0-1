/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
/**
 * 生成程序图标并写入 exe
 * ---------------------------------------------------------------
 * 图标用代码画（不依赖任何图片素材）：深色底 + 「0-1」字样（0 浅、1 金）。
 * 输出标准 ICO（多尺寸 BMP 条目），再用 resedit 写进 PE 资源。
 */

const fs = require('fs');
const path = require('path');

const SIZES = [16, 24, 32, 48, 64, 128, 256];

/* ================= 绘制 ================= */
const C_BG1 = [26, 38, 56];
const C_BG2 = [8, 13, 20];
const C_ZERO = [216, 228, 243];
const C_DASH = [126, 145, 170];
const C_GOLD = [226, 179, 87];
const C_GOLD_HI = [248, 219, 156];

/* 椭圆的近似有向距离（用于画圆环） */
function ringDist(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx, dy = (y - cy) / ry;
  const d = Math.hypot(dx, dy);
  return Math.abs(d - 1) * Math.min(rx, ry);
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/* 点到线段距离（用于画带圆头的粗线） */
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + dx * t, qy = ay + dy * t;
  return Math.hypot(px - qx, py - qy);
}

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
}

/* 归一化坐标绘制，4x 超采样抗锯齿 */
function renderRGBA(size) {
  const S = 4;
  const W = size * S;
  const out = new Uint8ClampedArray(size * size * 4);

  const R = 0.215;                                  // 圆角半径（相对边长）

  /* 字形几何（归一化坐标） */
  const zero = { cx: 0.288, cy: 0.500, rx: 0.108, ry: 0.198, w: 0.028 };
  const dash = { x0: 0.452, x1: 0.552, y: 0.500, w: 0.024 };
  const stem = { x: 0.712, y0: 0.318, y1: 0.692, w: 0.036 };
  const flag = { x0: 0.620, y0: 0.400, x1: 0.712, y1: 0.318, w: 0.031 };
  const base = { x0: 0.636, y0: 0.692, x1: 0.788, y1: 0.692, w: 0.026 };

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;

      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const x = (px * S + sx + 0.5) / W;
          const y = (py * S + sy + 0.5) / W;

          if (!insideRoundRect(x, y, 0.02, 0.02, 0.98, 0.98, R)) continue;

          /* 底色：纵向渐变 */
          let col = mix(C_BG1, C_BG2, Math.min(1, Math.max(0, (y - 0.05) / 0.9)));

          /* 「0」 */
          if (ringDist(x, y, zero.cx, zero.cy, zero.rx, zero.ry) <= zero.w / 2) {
            col = mix(C_ZERO, [166, 184, 206], Math.min(1, Math.max(0, (y - 0.28) / 0.44)));
          }

          /* 「-」 */
          if (segDist(x, y, dash.x0, dash.y, dash.x1, dash.y) <= dash.w / 2) {
            col = C_DASH;
          }

          /* 「1」 */
          const inOne =
            segDist(x, y, stem.x, stem.y0, stem.x, stem.y1) <= stem.w / 2 ||
            segDist(x, y, flag.x0, flag.y0, flag.x1, flag.y1) <= flag.w / 2 ||
            segDist(x, y, base.x0, base.y0, base.x1, base.y1) <= base.w / 2;
          if (inOne) {
            col = mix(C_GOLD_HI, C_GOLD, Math.min(1, Math.max(0, (y - 0.30) / 0.42)));
          }

          ar += col[0]; ag += col[1]; ab += col[2]; aa += 1;
        }
      }

      const n = S * S;
      const idx = (py * size + px) * 4;
      if (aa === 0) {
        out[idx] = 0; out[idx + 1] = 0; out[idx + 2] = 0; out[idx + 3] = 0;
      } else {
        out[idx] = ar / aa;
        out[idx + 1] = ag / aa;
        out[idx + 2] = ab / aa;
        out[idx + 3] = (aa / n) * 255;
      }
    }
  }
  return out;
}

/* ================= ICO 编码 ================= */
function bmpEntry(size) {
  const rgba = renderRGBA(size);
  const xorSize = size * size * 4;
  const andRow = Math.ceil(size / 32) * 4;
  const andSize = andRow * size;
  const buf = Buffer.alloc(40 + xorSize + andSize);

  /* BITMAPINFOHEADER */
  buf.writeUInt32LE(40, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8);      // 高度 = 2 倍（XOR + AND）
  buf.writeUInt16LE(1, 12);
  buf.writeUInt16LE(32, 14);
  buf.writeUInt32LE(0, 16);           // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20);

  /* XOR 位图：BGRA，自下而上 */
  let o = 40;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      buf[o++] = rgba[i + 2];
      buf[o++] = rgba[i + 1];
      buf[o++] = rgba[i];
      buf[o++] = rgba[i + 3];
    }
  }
  /* AND 掩码全 0（由 alpha 通道决定透明） */
  return buf;
}

function buildIco() {
  const entries = SIZES.map(s => ({ size: s, data: bmpEntry(s) }));
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dir = Buffer.alloc(entries.length * 16);
  entries.forEach((e, i) => {
    const b = i * 16;
    dir[b] = e.size >= 256 ? 0 : e.size;
    dir[b + 1] = e.size >= 256 ? 0 : e.size;
    dir[b + 2] = 0;
    dir[b + 3] = 0;
    dir.writeUInt16LE(1, b + 4);
    dir.writeUInt16LE(32, b + 6);
    dir.writeUInt32LE(e.data.length, b + 8);
    dir.writeUInt32LE(offset, b + 12);
    offset += e.data.length;
  });

  return Buffer.concat([head, dir, ...entries.map(e => e.data)]);
}

/* 预览用：导出一张 BMP，方便肉眼检查 */
function buildPreviewBmp(size) {
  const rgba = renderRGBA(size);
  const rowSize = Math.ceil(size * 3 / 4) * 4;
  const buf = Buffer.alloc(54 + rowSize * size);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(size, 18);
  buf.writeInt32LE(size, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  let o = 54;
  for (let y = size - 1; y >= 0; y--) {
    const rowStart = o;
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const a = rgba[i + 3] / 255;
      /* 透明部分按深色底合成，便于观察 */
      buf[o++] = rgba[i + 2] * a + 10 * (1 - a);
      buf[o++] = rgba[i + 1] * a + 13 * (1 - a);
      buf[o++] = rgba[i] * a + 19 * (1 - a);
    }
    while (o - rowStart < rowSize) buf[o++] = 0;
  }
  return buf;
}

/* ================= 写入 exe ================= */
function applyIcon(exePath) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = require('resedit');

  const ico = buildIco();
  const buildDir = path.join(__dirname, 'build');
  fs.mkdirSync(buildDir, { recursive: true });
  const icoPath = path.join(buildDir, 'app.ico');
  fs.writeFileSync(icoPath, ico);

  const exe = NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = NtExecutableResource.from(exe);
  const iconFile = Data.IconFile.from(ico);
  Resource.IconGroupEntry.replaceIconsForResource(
    res.entries, 1, 1033, iconFile.icons.map(i => i.data)
  );
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  return true;
}

/* ================= 版本信息 =================
 * exe 是「复制 node.exe + 注入 blob」来的，属性页里原本写着
 * 「Node.js JavaScript Runtime / CompanyName: Node.js」——
 * 发给别人一看就觉得可疑，杀软也更容易当未知程序处理。
 * 这里把 VS_VERSIONINFO 整块重写成本程序自己的信息。
 */
function applyVersionInfo(exePath, meta) {
  const { NtExecutable, NtExecutableResource, Resource } = require('resedit');
  const m = meta || {};

  const exe = NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = NtExecutableResource.from(exe);

  /* 版本号跟界面保持一致：index.html 里 APP_VER 是什么，属性页就写什么 */
  const seg = String(m.version || '1.0.0').split('.').map(n => Number(n) || 0);
  const v4 = [seg[0] || 0, seg[1] || 0, seg[2] || 0, seg[3] || 0];
  const vStr = v4.join('.');

  const vi = Resource.VersionInfo.create(1033, {}, []);
  vi.setFileVersion(v4[0], v4[1], v4[2], v4[3]);
  vi.setProductVersion(v4[0], v4[1], v4[2], v4[3]);
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    CompanyName: m.company || '神仙道',
    FileDescription: m.desc || '0-1 · 量化辅助看盘工具',
    FileVersion: vStr,
    InternalName: m.internal || '0-1',
    LegalCopyright: m.copyright || '© 2026 神仙道 · 保留所有权利',
    LegalTrademarks: m.trademarks || '0-1',
    Comments: m.comments || '本地运行的 A 股量化辅助看盘工具，数据不上传。',
    OriginalFilename: m.filename || '0-1.exe',
    ProductName: m.product || '0-1 · 量化辅助看盘工具',
    ProductVersion: vStr
  });

  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  return true;
}

module.exports = { applyIcon, buildIco, buildPreviewBmp, applyVersionInfo };

/* 直接运行时：只导出图标文件，方便检查 */
if (require.main === module) {
  const dir = path.join(__dirname, 'build');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.ico'), buildIco());
  fs.writeFileSync(path.join(dir, 'preview.bmp'), buildPreviewBmp(256));
  console.log('已生成 build/app.ico 与 build/preview.bmp');
}
