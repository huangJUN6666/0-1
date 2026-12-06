/* 打一个 Windows 7 能跑的包
 * ---------------------------------------------------------------
 * 为什么需要它：正式 exe 是把本机 Node 22 的 node.exe 塞进单文件（SEA），
 * 而 Node 22 的导入表里**静态依赖** KERNEL32!GetSystemTimePreciseAsFileTime ——
 * 这个 API 从 Windows 8 才有。Win7 上双击就是「无法定位程序输入点…KERNEL32.dll」。
 *
 * Win7 方案：换成 Node 14.21.3（最后一个支持 Win7 的版本，导入表里没有那个 API），
 * 以「文件夹 + node.exe + server.js」的形式跑，再用 VBS 无窗口拉起。
 * SEA 单文件做不到 —— `--experimental-sea-config` 要 Node 20 以上。
 *
 * 用法：node tools/build-win7.js
 * 产物：dist-win7/0-1-A-Win7/ 以及同名 .zip
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist-win7', '0-1-A-Win7');
let NODE14 = [
  path.join(ROOT, 'build', 'win7', 'node-v14.21.3-win-x64', 'node.exe'),
  path.join(ROOT, 'build', 'node14-runtime.exe'),          /* 上次留下来的一份 */
  path.join(ROOT, 'dist-win7', '0-1-A-Win7', 'node.exe')   /* 上一版包里那份，重打时不必再下一遍 */
].find(f => fs.existsSync(f));

if (!NODE14) {
  console.error('缺少 Node 14 运行时（build\\win7\\node-v14.21.3-win-x64\\node.exe）');
  console.error('先执行：curl -L -o build/win7/node14.zip https://nodejs.org/dist/v14.21.3/node-v14.21.3-win-x64.zip');
  process.exit(1);
}

/* 若取的是上一版包里的 node.exe，而下面第 2 步会把那个目录整个删掉重建 —— 先挪到 build\ 下存着 */
if (NODE14.indexOf(path.join(ROOT, 'dist-win7')) === 0) {
  const cache = path.join(ROOT, 'build', 'node14-runtime.exe');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.copyFileSync(NODE14, cache);
  NODE14 = cache;
}

/* 1. 生成加密页（和正式包同一套保护），顺便拿到 __a */
console.log('  · 生成加密页…');
execFileSync(process.execPath, [path.join(__dirname, 'protect.js'), '--hard'], { cwd: ROOT, stdio: 'inherit' });

/* 2. 目录 */
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

/* 3. 运行时与程序 */
fs.copyFileSync(NODE14, path.join(OUT, 'node.exe'));
for (const f of ['server.js', 'data.js']) fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f));
fs.copyFileSync(path.join(ROOT, 'build', 'index.protected.html'), path.join(OUT, 'index.html'));
fs.copyFileSync(path.join(ROOT, 'build', '__a'), path.join(OUT, '__a'));

/* 4. A 版内置密钥（和 build-exe.js 同一套清洗规则：空值不写） */
const src = [path.join(ROOT, 'dist', 'data', 'secrets.json'), path.join(ROOT, 'data', 'secrets.json')]
  .find(f => fs.existsSync(f));
if (!src) {
  console.error('没有 secrets.json，A 版包没有意义');
  process.exit(1);
}
const sec = JSON.parse(fs.readFileSync(src, 'utf8')) || {};
const clean = {};
for (const k of Object.keys(sec)) {
  const v = sec[k];
  if (v === '' || v === null || v === undefined) continue;
  clean[k] = v;
}
fs.writeFileSync(path.join(OUT, 'secrets.default.json'), JSON.stringify(clean, null, 2), 'utf8');

/* 5. 媒体素材 */
const mediaSrc = path.join(ROOT, 'media');
if (fs.existsSync(mediaSrc)) {
  fs.mkdirSync(path.join(OUT, 'media'), { recursive: true });
  for (const f of fs.readdirSync(mediaSrc)) {
    const full = path.join(mediaSrc, f);
    if (fs.statSync(full).isFile()) fs.copyFileSync(full, path.join(OUT, 'media', f));
  }
}

/* 6. 启动器：VBS 里用 Run(..., 0, False) —— 窗口模式 0，不弹黑框 */
fs.writeFileSync(path.join(OUT, '启动.vbs'), [
  'Set sh = CreateObject("WScript.Shell")',
  'p = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\\"))',
  'sh.CurrentDirectory = p',
  'sh.Run """" & p & "node.exe"" """ & p & "server.js""", 0, False'
].join('\r\n') + '\r\n', 'utf8');

/* 兜底启动（VBS 被组策略禁掉时用；会留一个最小化的黑窗） */
fs.writeFileSync(path.join(OUT, '启动（备用）.bat'), [
  '@echo off',
  'cd /d "%~dp0"',
  'start "" /min node.exe server.js',
  'exit'
].join('\r\n') + '\r\n', 'utf8');

/* 退出：只杀本目录起的那个 node，别动别人机器上其它 node 进程 */
fs.writeFileSync(path.join(OUT, '退出.bat'), [
  '@echo off',
  'wmic process where "name=\'node.exe\' and commandline like \'%%server.js%%\'" call terminate >nul 2>nul',
  'exit'
].join('\r\n') + '\r\n', 'utf8');

fs.writeFileSync(path.join(OUT, '使用说明.txt'), [
  '0-1 · 量化辅助看盘工具（A 版 · Windows 7 兼容包）',
  '────────────────────────────────────────',
  '',
  '1. 双击「启动.vbs」即可，不建议直接双击 node.exe。',
  '   如果双击 vbs 没反应（有些安全软件会拦脚本），改用「启动（备用）.bat」。',
  '',
  '2. 界面会用一个独立的浏览器窗口打开（没有地址栏）。',
  '   这台电脑需要装有 Chrome 或 Edge。Windows 7 最高只能装到 Chrome 109 / Edge 109，',
  '   老版本 IE 打不开这个界面。没有的话先装一个 Chrome 109 再启动。',
  '',
  '3. 第一次启动会在本目录下生成 data\\ 文件夹（配置、历史、缓存都在里面），',
  '   换电脑时把整个文件夹拷走即可，原样能接着用。',
  '',
  '4. 关掉界面窗口程序就退出了；如果没退干净，双击「退出.bat」。',
  '',
  '5. 为什么要用文件夹而不是单个 exe：',
  '   单个 exe 里塞的是 Node 22 运行时，它要求 Windows 8 以上',
  '   （缺 GetSystemTimePreciseAsFileTime 这个系统接口，Win7 上直接报错）。',
  '   这个包换成 Node 14 运行时，所以能在 Win7 上跑。',
  '',
  '仅供研究 · 不构成投资建议'
].join('\r\n') + '\r\n', 'utf8');

/* 7. 统计 */
const walk = (d, n = 0) => {
  for (const f of fs.readdirSync(d)) {
    const full = path.join(d, f);
    const st = fs.statSync(full);
    n += st.isDirectory() ? walk(full) : st.size;
  }
  return n;
};
console.log('  完成：' + path.relative(ROOT, OUT) + '  (' + (walk(OUT) / 1048576).toFixed(1) + ' MB)');
console.log('  压缩包由 tools/zip-win7.ps1 生成');
