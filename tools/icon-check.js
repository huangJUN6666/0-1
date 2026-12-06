/**
 * 图标校验：安卓那套图标是不是真的跟 iOS 一样、APK 里是不是真带上了
 * ---------------------------------------------------------------
 * 光「生成成功」不算数，要验的是四件事：
 *   1. 15 个资源文件都在，尺寸对（5 密度 × 3 形态）
 *   2. 方形 / 圆形图标的内容 = iOS 那张 1024 图缩下来的结果（不是另一张图）
 *   3. 自适应前景层是透明的，内容落在 66dp 安全圆内 —— 否则圆形桌面会切字
 *   4. 打出来的 APK 里，这三个图标的像素跟源文件一致（aapt2 会重编码，
 *      所以只能比像素，不能比 md5）
 *
 * 用法：node tools/icon-check.js [apk 路径]
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const P = require('./png');

const ROOT = path.resolve(__dirname, '..');
const RES = path.join(ROOT, 'android/app/src/main/res');
const SRC = path.join(ROOT, 'ios/Sources/Alpha/Resources/Assets.xcassets/AppIcon.appiconset/icon-1024.png');

const DENSITIES = [
  { dir: 'mdpi', launcher: 48, foreground: 108 },
  { dir: 'hdpi', launcher: 72, foreground: 162 },
  { dir: 'xhdpi', launcher: 96, foreground: 216 },
  { dir: 'xxhdpi', launcher: 144, foreground: 324 },
  { dir: 'xxxhdpi', launcher: 192, foreground: 432 },
];

const CORNER = 0.2237;
const SAFE_RATIO = 66 / 108;

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };
const warn = m => console.log('  · ' + m);

const art = P.decodePNG(fs.readFileSync(SRC));
const bg = [art.data[0], art.data[1], art.data[2]];

/* 两个等尺寸图在给定掩码内的最大通道差 */
function maxDiff(a, b, mask) {
  let worst = 0;
  for (let i = 0; i < a.w * a.h; i++) {
    if (mask && mask[i] < 0.99) continue;
    for (let k = 0; k < 4; k++) {
      const d = Math.abs(a.data[i * 4 + k] - b.data[i * 4 + k]);
      if (d > worst) worst = d;
    }
  }
  return worst;
}

/* 平均通道差。aapt2 打包时会把小图重编码成 8 位调色板，256 色装不下渐变的
 * 抗锯齿边，最大差能到 30 左右 —— 拿最大差当判据会天天误报。平均值稳得多：
 * 换成另一张图的话，平均值会直接飙到几十。 */
function meanDiff(a, b) {
  let sum = 0;
  const n = a.w * a.h * 4;
  for (let i = 0; i < n; i++) sum += Math.abs(a.data[i] - b.data[i]);
  return sum / n;
}

/* ================= 读 zip（不解压到磁盘） =================
 * 为什么不用 unzip：release 的资源名被混淆成两个字符，aapt2 会产出
 * `res/zr.png` 和 `res/zR.png` 这种只差大小写的名字。Windows 文件系统不区分
 * 大小写，解压时后一个直接覆盖前一个 —— 于是「APK 里少了三张图」这种假警报。
 * 在内存里按条目读就没这回事。
 */
function zipEntries(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip（找不到 EOCD）');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const list = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    list.push({ name, method, csize, lho });
    off += 46 + nameLen + extraLen + cmtLen;
  }
  return list;
}

function zipRead(buf, e) {
  const nameLen = buf.readUInt16LE(e.lho + 26);
  const extraLen = buf.readUInt16LE(e.lho + 28);
  const start = e.lho + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + e.csize);
  return e.method === 0 ? raw : zlib.inflateRawSync(raw);
}

console.log('\n  安卓图标校验');
console.log('  ════════════════════════════════════');

/* ---------- [1] 资源文件 ---------- */
console.log('\n【1】资源文件');
for (const d of DENSITIES) {
  const dir = path.join(RES, 'mipmap-' + d.dir);
  const want = [
    ['ic_launcher.png', d.launcher],
    ['ic_launcher_round.png', d.launcher],
    ['ic_launcher_foreground.png', d.foreground],
  ];
  let good = true;
  for (const [name, size] of want) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) { err('缺文件 ' + d.dir + '/' + name); good = false; continue; }
    const img = P.decodePNG(fs.readFileSync(p));
    if (img.w !== size || img.h !== size) {
      err(d.dir + '/' + name + ' 尺寸是 ' + img.w + '×' + img.h + '，应为 ' + size + '²');
      good = false;
    }
  }
  if (good) ok('mipmap-' + d.dir + ' 三件套齐全（' + d.launcher + '² / ' + d.launcher + '² / ' + d.foreground + '²）');
}

/* ---------- [2] 方形图标 = iOS 原图 ---------- */
console.log('\n【2】方形 / 圆形图标的内容');
for (const d of DENSITIES) {
  const square = P.decodePNG(fs.readFileSync(path.join(RES, 'mipmap-' + d.dir, 'ic_launcher.png')));
  const expect = P.applyMask(P.resize(art, d.launcher, d.launcher), P.maskRoundRect(d.launcher, d.launcher * CORNER));
  const diff = maxDiff(square, expect);
  if (diff <= 2) ok(d.dir + ' 方形图标 = iOS 原图缩下来（最大通道差 ' + diff + '）');
  else err(d.dir + ' 方形图标跟 iOS 原图对不上（最大通道差 ' + diff + '）');
}

/* 圆形：四个角必须全透明，圆心必须不透明 */
for (const d of DENSITIES) {
  const round = P.decodePNG(fs.readFileSync(path.join(RES, 'mipmap-' + d.dir, 'ic_launcher_round.png')));
  const n = round.w;
  const corner = Math.max(
    round.data[3], round.data[(n - 1) * 4 + 3],
    round.data[(n * (n - 1)) * 4 + 3], round.data[(n * n - 1) * 4 + 3]
  );
  const center = round.data[(Math.floor(n / 2) * n + Math.floor(n / 2)) * 4 + 3];
  if (corner === 0 && center === 255) ok(d.dir + ' 圆形图标：四角透明、圆心不透明');
  else err(d.dir + ' 圆形图标裁切不对（角 alpha=' + corner + '，心 alpha=' + center + '）');
}

/* ---------- [3] 自适应前景层 ---------- */
console.log('\n【3】自适应前景层（安全区）');
for (const d of DENSITIES) {
  const n = d.foreground;
  const fg = P.decodePNG(fs.readFileSync(path.join(RES, 'mipmap-' + d.dir, 'ic_launcher_foreground.png')));

  /* 四角必须透明：不然桌面看到的是一块方图压在纯色底上 */
  const cornerAlpha = Math.max(
    fg.data[3], fg.data[(n - 1) * 4 + 3],
    fg.data[(n * (n - 1)) * 4 + 3], fg.data[(n * n - 1) * 4 + 3]
  );

  /* 内容必须整个落在中心 66dp 圆里 */
  const bb = P.bbox(fg, 8);
  const cx = n / 2, cy = n / 2, r = n * SAFE_RATIO / 2;
  let outside = 0, total = 0;
  for (let y = bb.y; y < bb.y + bb.h; y++) {
    for (let x = bb.x; x < bb.x + bb.w; x++) {
      if (fg.data[(y * n + x) * 4 + 3] > 40) {
        total++;
        if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) > r) outside++;
      }
    }
  }
  const pct = total ? (outside / total * 100) : 0;
  const bbCx = bb.x + bb.w / 2, bbCy = bb.y + bb.h / 2;
  const off = Math.max(Math.abs(bbCx - cx), Math.abs(bbCy - cy));

  if (cornerAlpha === 0 && pct < 0.5 && off <= 1.5) {
    ok(d.dir + ' 前景层：四角透明、内容 ' + (100 - pct).toFixed(1) +
      '% 在安全圆内、居中偏差 ' + off.toFixed(1) + 'px');
  } else {
    err(d.dir + ' 前景层有问题（角 alpha=' + cornerAlpha + '，出圈 ' + pct.toFixed(1) +
      '%，偏心 ' + off.toFixed(1) + 'px）');
  }
}

/* 内容不该被缩得太小：占画布 40%~60% 之间才算正常 */
{
  const n = 432;
  const fg = P.decodePNG(fs.readFileSync(path.join(RES, 'mipmap-xxxhdpi', 'ic_launcher_foreground.png')));
  const bb = P.bbox(fg, 8);
  const ratio = Math.max(bb.w, bb.h) / n;
  if (ratio > 0.38 && ratio < 0.62) ok('内容占画布 ' + (ratio * 100).toFixed(0) + '%（安全区内，跟 iOS 的比例接近）');
  else err('内容占画布 ' + (ratio * 100).toFixed(0) + '%，明显偏大或偏小');
}

/* ---------- [4] 背景色 ---------- */
console.log('\n【4】自适应图标的底色');
{
  const xml = fs.readFileSync(path.join(RES, 'values/colors.xml'), 'utf8');
  const m = xml.match(/ic_launcher_background">#([0-9A-Fa-f]{6})</);
  const hex = m ? m[1].toUpperCase() : '';
  const want = bg.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  if (hex === want) ok('colors.xml 的 #' + hex + ' = iOS 图标底色');
  else err('colors.xml 是 #' + hex + '，iOS 图标底色是 #' + want);
}

/* ---------- [5] 自适应图标的 XML ---------- */
console.log('\n【5】自适应图标声明');
{
  const dir = path.join(RES, 'mipmap-anydpi-v26');
  for (const f of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) { err('缺 ' + f); continue; }
    const s = fs.readFileSync(p, 'utf8');
    const hasBg = /@color\/ic_launcher_background/.test(s);
    const hasFg = /@mipmap\/ic_launcher_foreground/.test(s);
    if (hasBg && hasFg) ok(f + '：背景走纯色、前景走 mipmap');
    else err(f + ' 缺 background 或 foreground');
  }
}

/* ---------- [6] APK 里到底带没带上 ---------- */
console.log('\n【6】APK 内的实际资源');
const apk = process.argv[2] || (() => {
  const dist = path.join(ROOT, 'dist');
  const list = fs.readdirSync(dist).filter(f => /^0-1-android-.*\.apk$/.test(f));
  list.sort((a, b) => {
    const va = a.match(/([\d.]+)\.apk/)[1].split('.').map(Number);
    const vb = b.match(/([\d.]+)\.apk/)[1].split('.').map(Number);
    for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i] - vb[i];
    return 0;
  });
  return list.length ? path.join(dist, list[list.length - 1]) : '';
})();

if (!apk || !fs.existsSync(apk)) {
  err('找不到 APK，先打包或把路径传进来');
} else {
  warn('APK ' + path.relative(ROOT, apk).replace(/\\/g, '/') + '  ' +
    (fs.statSync(apk).size / 1048576).toFixed(2) + ' MB');

  const buf = fs.readFileSync(apk);
  const entries = zipEntries(buf);

  /* release 开了资源优化，文件名会被改成两个字母 —— 只能按尺寸 + 像素找 */
  const found = [];
  for (const e of entries) {
    if (!/^res\/.*\.png$/.test(e.name)) continue;
    const raw = zipRead(buf, e);
    const colorType = raw[25];
    let img;
    try { img = P.decodePNG(raw); } catch (err2) { continue; }
    found.push({ name: e.name, img, colorType });
  }

  const targets = [];
  for (const d of DENSITIES) {
    targets.push({ name: 'ic_launcher(' + d.dir + ')', file: path.join(RES, 'mipmap-' + d.dir, 'ic_launcher.png') });
    targets.push({ name: 'ic_launcher_round(' + d.dir + ')', file: path.join(RES, 'mipmap-' + d.dir, 'ic_launcher_round.png') });
    targets.push({ name: 'foreground(' + d.dir + ')', file: path.join(RES, 'mipmap-' + d.dir, 'ic_launcher_foreground.png') });
  }

  let hit = 0; const miss = []; let worstMean = 0; let paletteCount = 0;
  for (const t of targets) {
    const want = P.decodePNG(fs.readFileSync(t.file));
    let best = null;
    for (const x of found) {
      if (x.img.w !== want.w || x.img.h !== want.h) continue;
      const md = meanDiff(x.img, want);
      if (!best || md < best.md) best = { x, md };
    }
    /* aapt2 会把小图重编码成 8 位调色板，抗锯齿边装不进 256 色，平均差能到 3 左右。
     * 换成另一张图的话平均差是几十，所以分两档卡：调色板 6，其余 1。 */
    const limit = best && best.x.colorType === 3 ? 6 : 1;
    if (best && best.md < limit) {
      hit++;
      if (best.x.colorType === 3) paletteCount++;
      if (best.md > worstMean) worstMean = best.md;
    } else {
      miss.push(t.name + (best ? '（最接近的平均差 ' + best.md.toFixed(2) + '）' : '（同尺寸的一张都没有）'));
    }
  }
  if (!miss.length) {
    ok('15 个图标全部在 APK 里，像素跟源文件一致（最大平均差 ' + worstMean.toFixed(2) + '/255）');
    if (paletteCount) warn(paletteCount + ' 张被打包器转成 8 位调色板，抗锯齿边有轻微量化，肉眼无差');
  } else {
    err('APK 里对不上：' + miss.join('、'));
  }
  warn('APK 里 ' + found.length + ' 张 res PNG，命中 ' + hit + '/15');
}

/* ---------- [7] 预览图 ---------- */
console.log('\n【7】预览图');
{
  const p = path.join(ROOT, 'preview/android-icon-preview.png');
  if (fs.existsSync(p)) ok('preview/android-icon-preview.png 在（' +
    (fs.statSync(p).size / 1024).toFixed(1) + ' KB）');
  else warn('没有预览图，跑 node tools/make-android-icon.js --preview 生成');
}

console.log('\n  ════════════════════════════════════');
console.log('  结论：' + (bad ? bad + ' 处错误' : '0 处错误') + '\n');
process.exit(bad ? 1 : 0);
