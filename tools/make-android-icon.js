/**
 * 安卓图标生成：把 iOS 的 AppIcon 原样搬到安卓的 mipmap 里
 * ---------------------------------------------------------------
 * 用户要的是「安卓换成跟 iOS 一样的图标」。所以唯一的素材来源就是
 * ios/.../AppIcon.appiconset/icon-1024.png，不另外画一套。
 *
 * 安卓这边要产出三种东西，尺寸和用途都不一样：
 *
 *   ic_launcher.png          传统方形图标（API 24-25 用，部分第三方桌面也读它）
 *                            直接把 iOS 那张圆角方形图标缩下来即可。
 *   ic_launcher_round.png    圆形图标（android:roundIcon）
 *                            同一张图做圆形裁切。
 *   ic_launcher_foreground   自适应图标的前景层（API 26+）
 *                            108dp 画布，但只有中间 66dp 是「保证不被裁掉」的安全区
 *                            —— 直接把整张图塞进去，圆形/圆角桌面会把「ALPHA SELECTOR」
 *                            和 0-1 的两头切掉。所以这里要把设计元素从背景里抠出来，
 *                            缩到 66dp 内居中，背景交给 colors.xml 的纯色层。
 *
 * PNG 编解码见 tools/png.js（内置 zlib 手写，不引第三方包）。
 *
 * 用法：
 *   node tools/make-android-icon.js             只出资源文件
 *   node tools/make-android-icon.js --preview   顺带出一张五种形态的对照图
 */

const fs = require('fs');
const path = require('path');
const P = require('./png');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'ios/Sources/Alpha/Resources/Assets.xcassets/AppIcon.appiconset/icon-1024.png');
const RES = path.join(ROOT, 'android/app/src/main/res');
const PREVIEW = path.join(ROOT, 'preview/android-icon-preview.png');

/* 五个密度的像素尺寸：ic_launcher = 48dp，foreground = 108dp */
const DENSITIES = [
  { dir: 'mdpi', launcher: 48, foreground: 108 },
  { dir: 'hdpi', launcher: 72, foreground: 162 },
  { dir: 'xhdpi', launcher: 96, foreground: 216 },
  { dir: 'xxhdpi', launcher: 144, foreground: 324 },
  { dir: 'xxxhdpi', launcher: 192, foreground: 432 },
];

/* 自适应图标的安全区：108dp 画布里的 66dp 圆。内容按这个圆的直径来缩，
 * 无论桌面用圆形、圆角方形还是水滴形裁切，都不会切到字。 */
const SAFE_RATIO = 66 / 108;

/* 方形图标的圆角半径。iOS 的超椭圆换算成圆角矩形大约是 0.2237×边长，
 * 跟系统里那些自带圆角的图标放一起不会显得方。 */
const CORNER = 0.2237;

const art = P.decodePNG(fs.readFileSync(SRC));
const bg = [art.data[0], art.data[1], art.data[2]];

console.log('\n  安卓图标 · 从 iOS 的 AppIcon 生成');
console.log('  ────────────────────────────────');
console.log('  素材 ' + path.relative(ROOT, SRC).replace(/\\/g, '/') +
  '  ' + art.w + '×' + art.h);
console.log('  底色 #' + bg.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase());

/* 前景：抠掉底色，只留 0-1 / ALPHA / SELECTOR */
const fgFull = P.keyOut(art, bg, 30);
const bb = P.bbox(fgFull, 8);
console.log('  内容范围 ' + bb.w + '×' + bb.h + '（占画面 ' +
  Math.round(bb.w / art.w * 100) + '% × ' + Math.round(bb.h / art.h * 100) + '%）');

/* 自适应图标的前景层：把内容塞进 66dp 安全圆，居中。
 * 用对角线而不是长边做约束 —— 圆形裁切是按半径算的，只压长边的话
 * 宽高都不超，斜着就出去了。 */
const content = P.crop(fgFull, bb.x, bb.y, bb.w, bb.h);
const diag = Math.hypot(bb.w, bb.h);

for (const d of DENSITIES) {
  const dir = path.join(RES, 'mipmap-' + d.dir);

  /* 传统方形：整张图（连底色）缩下来，加 iOS 那种圆角 */
  const square = P.resize(art, d.launcher, d.launcher);
  fs.writeFileSync(path.join(dir, 'ic_launcher.png'),
    P.encodePNG(P.applyMask(square, P.maskRoundRect(d.launcher, d.launcher * CORNER))));

  /* 圆形：同一张图做圆形裁切 */
  fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'),
    P.encodePNG(P.applyMask(P.resize(art, d.launcher, d.launcher), P.maskCircle(d.launcher))));

  /* 自适应前景：透明底，内容缩到安全圆内居中 */
  const n = d.foreground;
  const k = (n * SAFE_RATIO) / diag;
  const cw = Math.max(1, Math.round(content.w * k));
  const ch = Math.max(1, Math.round(content.h * k));
  const layer = P.blank(n, n);
  P.paste(layer, P.resize(content, cw, ch), Math.round((n - cw) / 2), Math.round((n - ch) / 2));
  fs.writeFileSync(path.join(dir, 'ic_launcher_foreground.png'), P.encodePNG(layer));

  console.log('  ' + ('mipmap-' + d.dir).padEnd(16) +
    'ic_launcher ' + d.launcher + '²  round ' + d.launcher + '²  foreground ' + n + '²');
}

/* ================= 预览图 =================
 * 三种形态并排画出来：iOS 原图 / 方形 / 圆形 / 自适应(圆mask) / 自适应(方mask)。
 * 光看文件看不出「圆形桌面会不会把字切掉」，所以模拟一遍再交。
 */
if (process.argv.includes('--preview')) {
  const CELL = 200, GAP = 24, PAD = 28, cols = 5;
  const W = PAD * 2 + CELL * cols + GAP * (cols - 1);
  const H = PAD * 2 + CELL + 34;
  const sheet = P.fill(W, H, [32, 36, 44]);
  const cellX = i => PAD + i * (CELL + GAP);
  const y0 = PAD;

  /* 1. iOS 原图（系统会自己加圆角，这里按 22.37% 模拟） */
  P.paste(sheet, P.applyMask(P.resize(art, CELL, CELL), P.maskRoundRect(CELL, CELL * CORNER)), cellX(0), y0);
  /* 2. 方形 ic_launcher */
  P.paste(sheet, P.applyMask(P.resize(art, CELL, CELL), P.maskRoundRect(CELL, CELL * CORNER)), cellX(1), y0);
  /* 3. 圆形 ic_launcher_round */
  P.paste(sheet, P.applyMask(P.resize(art, CELL, CELL), P.maskCircle(CELL)), cellX(2), y0);

  /* 4/5. 自适应图标：纯色底 + 前景层，分别用圆和圆角方形裁切 */
  const n = 432;
  const k = (n * SAFE_RATIO) / diag;
  const cw = Math.round(content.w * k), ch = Math.round(content.h * k);
  const layer = P.blank(n, n);
  P.paste(layer, P.resize(content, cw, ch), Math.round((n - cw) / 2), Math.round((n - ch) / 2));

  const adaptive = P.fill(n, n, bg);
  P.paste(adaptive, layer, 0, 0);
  const asq = P.resize(adaptive, CELL, CELL);

  P.paste(sheet, P.applyMask(asq, P.maskCircle(CELL)), cellX(3), y0);
  P.paste(sheet, P.applyMask(asq, P.maskRoundRect(CELL, CELL * CORNER)), cellX(4), y0);

  fs.mkdirSync(path.dirname(PREVIEW), { recursive: true });
  fs.writeFileSync(PREVIEW, P.encodePNG(sheet));
  console.log('  预览 ' + path.relative(ROOT, PREVIEW).replace(/\\/g, '/'));
  console.log('        iOS原图 / 方形 / 圆形 / 自适应圆 / 自适应方');
}

console.log('  ────────────────────────────────');
console.log('  完成\n');
