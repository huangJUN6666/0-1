/* 生成安卓 A 版要打进 APK 的加密页面。
 *
 * 流程：
 *   1. strip-page.js  → build/a-page.html（去注释、去作者 meta）
 *   2. protect.js --hard → build/index.protected.html（整段脚本 AES-256-CTR 加密 + 混淆）
 *                        + build/__a（密钥后半段，运行时由 LocalServer 的 /__a 下发）
 *   3. 拷贝到 android/app/src/a/assets/www/（a flavor 会覆盖 main 里的明文页面）
 *
 * 用法：node tools/build-android-a.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEST = path.join(ROOT, 'android', 'app', 'src', 'a', 'assets', 'www');

function run(script, args, env) {
  execFileSync(process.execPath, [path.join(ROOT, 'tools', script), ...args], {
    cwd: ROOT,
    stdio: 'inherit',
    env: Object.assign({}, process.env, env || {})
  });
}

run('strip-page.js', ['build/a-page.html']);
run('protect.js', ['--hard'], { PAGE_SRC: 'build/a-page.html' });

const page = path.join(ROOT, 'build', 'index.protected.html');
const key = path.join(ROOT, 'build', '__a');
if (!fs.existsSync(page) || !fs.existsSync(key)) {
  console.error('保护产物缺失');
  process.exit(1);
}
fs.mkdirSync(DEST, { recursive: true });
fs.copyFileSync(page, path.join(DEST, 'index.html'));
fs.copyFileSync(key, path.join(DEST, '__a'));
console.log('已写入 ' + path.relative(ROOT, DEST) + '（index.html + __a）');
