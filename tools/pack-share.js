#!/usr/bin/env node
/**
 * 把编好的未签名 ipa 和安装说明打成一个可以直接发微信的压缩包。
 *
 *   node tools/pack-share.js                    # 自动找 dist/*.ipa
 *   node tools/pack-share.js path/to/xxx.ipa    # 指定文件
 *
 * 产物：dist/Alpha-体验包.zip
 *   Alpha-unsigned.ipa （保持编出来的原名，不改动）
 *   安装说明.txt        （docs/安装说明-iOS.txt，纯文本，手机记事本也能看）
 *
 * 为什么要改名、为什么要配说明：发过去的人 90% 会问「这怎么装」，
 * 一份 txt 能省掉一轮对话。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const shareDir = path.join(dist, 'share');
const pkgDir = path.join(shareDir, 'Alpha-体验包');
const zipPath = path.join(dist, 'Alpha-体验包.zip');

function fail(msg) {
  console.error('\n' + msg + '\n');
  process.exit(1);
}

/* 1. 找 ipa：命令行参数优先，其次 dist 里最新的那个 */
let ipa = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!ipa) {
  if (!fs.existsSync(dist)) fail('没有 dist/ 目录 —— 先编译出 ipa 再来。');
  const list = fs.readdirSync(dist)
    .filter(f => f.toLowerCase().endsWith('.ipa'))
    .map(f => path.join(dist, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (!list.length) {
    fail([
      'dist/ 里还没有 .ipa。',
      '',
      'ipa 只能由苹果的工具链编出来，三条路选一条：',
      '  A  cd ios && xtool dev                  （需要 WSL2，本机被禁）',
      '  B  cd ios && xcodegen generate && open Alpha.xcodeproj   （需要 Mac）',
      '  C  推到 GitHub 跑 .github/workflows/ios.yml，下载 Alpha-unsigned-ipa',
      '',
      '拿到后放回 dist/，再跑一次本脚本。详见 docs/分享给别人.md 第 5 节。',
    ].join('\n'));
  }
  ipa = list[0];
}
if (!fs.existsSync(ipa)) fail('找不到这个文件：' + ipa);

/* 2. 基本体检：ipa 就是个 zip，路径名在 zip 头里是明文，直接扫字节就够了 ——
      不依赖 unzip（Windows 的 Git Bash 里根本没这个命令）。 */
const raw = fs.readFileSync(ipa);
const asText = raw.toString('latin1');
/* 宽容一点：Windows 上打的 zip 里路径分隔符可能是反斜杠（Compress-Archive 的老毛病） */
if (!/Payload[\\/]/.test(asText)) {
  fail('这个 ipa 结构不对：里面没有 Payload/ —— 可能只是把普通 zip 改了个后缀。');
}
if (!/Payload[\\/][^\\/]+\.app[\\/]/.test(asText)) {
  fail('这个 ipa 里没有 Payload/<名字>.app/ —— 打包方式错了，不是标准 ipa。');
}
if (asText.indexOf('Info.plist') < 0) {
  fail('这个 ipa 里没有 Info.plist，装上也会立刻闪退。');
}

/* 3. 摆好目录 */
fs.rmSync(pkgDir, { recursive: true, force: true });
fs.mkdirSync(pkgDir, { recursive: true });

const ipaOut = path.join(pkgDir, 'Alpha-unsigned.ipa');
fs.copyFileSync(ipa, ipaOut);

const readmeSrc = path.join(root, 'docs', '安装说明-iOS.txt');
if (!fs.existsSync(readmeSrc)) fail('缺 docs/安装说明-iOS.txt，压缩包里没说明等于白发。');
fs.copyFileSync(readmeSrc, path.join(pkgDir, '安装说明.txt'));

/* 4. 打包。Windows 用 PowerShell 的 Compress-Archive，其他平台用 zip */
fs.rmSync(zipPath, { force: true });
if (process.platform === 'win32') {
  execFileSync('powershell', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${pkgDir}\\*' -DestinationPath '${zipPath}' -Force`,
  ], { stdio: 'inherit' });
} else {
  execFileSync('zip', ['-qry', zipPath, 'Alpha-体验包'], { cwd: shareDir, stdio: 'inherit' });
}

const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
console.log('\n打包完成');
console.log('  ipa   ' + ipa + '  (' + mb(fs.statSync(ipa).size) + ')');
console.log('  压缩包 ' + zipPath + '  (' + mb(fs.statSync(zipPath).size) + ')');
console.log('\n直接把这个 zip 发给对方，里面已经带好安装说明。');
