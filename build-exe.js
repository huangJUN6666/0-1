/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
/**
 * 把 0-1 打包成单文件 exe
 * ---------------------------------------------------------------
 * 原理：Node 官方 SEA（Single Executable Application）
 *   1. 用 --experimental-sea-config 把 server.js + 内嵌资源编译成 blob
 *   2. 复制当前 node.exe，把 blob 注入进去（postject）
 *   3. 得到不依赖 Node、不依赖任何文件的独立 exe
 *
 * 用法：node build-exe.js          普通版 → dist/0-1.exe（不带任何密钥）
 *       node build-exe.js --a      A 版   → dist/0-1-A.exe（内置本机已填的 API Key）
 * 产物：dist/0-1.exe / dist/0-1-A.exe
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');
/* A 版：把 data/secrets.json 里的 Key 一起打进 exe，拿到的人不用再配一遍。
 * 注意这是明文内嵌 —— 谁拿到 exe 都能扒出来，只适合发给信任的人。 */
const IS_A = process.argv.indexOf('--a') >= 0 || process.env.BUILD_A === '1';
const EXE_NAME = IS_A ? '0-1-A.exe' : '0-1.exe';
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
/* 默认开启保护：脚本混淆 + 策略参数加密。调试时用 --no-protect 关掉 */
const PROTECT = process.argv.indexOf('--no-protect') < 0;

function log(s) { console.log('  ' + s); }
function sh(cmd, args, opts) {
  return execFileSync(cmd, args, Object.assign({ cwd: ROOT, stdio: 'pipe' }, opts || {}));
}

/* 版本号从 index.html 的 APP_VER 取，界面和 exe 属性页共用同一个数 */
const APP_VER = (() => {
  try {
    const m = /const\s+APP_VER\s*=\s*['"]([^'"]+)['"]/.exec(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
    return m ? m[1] : '1.0.0';
  } catch (e) { return '1.0.0'; }
})();

/* ---------- 0. 环境检查 ---------- */
const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  console.error('需要 Node 20 以上（当前 ' + process.versions.node + '）。');
  process.exit(1);
}
for (const f of ['index.html', 'data.js', 'server.js']) {
  if (!fs.existsSync(path.join(ROOT, f))) {
    console.error('缺少文件：' + f);
    process.exit(1);
  }
}

console.log('\n  0-1 · 打包\n  ────────────────────────────────');
log('Node ' + process.versions.node + ' · ' + process.platform + '/' + process.arch);

/* ---------- 0.5 版本闸门预检 ----------
 * exe 里带着「这一版能用到哪天」。日期写错 = 发一个到客户手里就打不开的包，
 * 或者一个永远不会过期的包（那样「低两个版本必须打不开」就名存实亡）。
 * 所以打包前先把 VER_TTL / VER_ORDER 对一遍。 */
(function gatePreflight(){
  const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const ttlBlock = (src.match(/const\s+VER_TTL\s*=\s*\{([\s\S]*?)\};/) || [])[1] || '';
  const orderBlock = (src.match(/const\s+VER_ORDER\s*=\s*\[([^\]]*)\]/) || [])[1] || '';
  const ttl = {};
  ttlBlock.replace(/'([\d.]+)'\s*:\s*'(\d{4}-\d{2}-\d{2})'/g, (_, v, d) => { ttl[v] = d; });
  const order = (orderBlock.match(/'[\d.]+'/g) || []).map(s => s.replace(/'/g, ''));

  const ttlOf = ttl[APP_VER];
  if (!ttlOf) {
    console.error('\n  版本闸门：VER_TTL 里没有 ' + APP_VER + ' 的截止日。');
    console.error('  先在 index.html 的 VER_TTL 加一行，否则这一版发出去不会过期。\n');
    process.exit(1);
  }
  if (!order.includes(APP_VER)) {
    console.error('\n  版本闸门：VER_ORDER 里没有 ' + APP_VER + '。');
    console.error('  少了它，MIN_VER（低两个版本）就退回按补丁号硬算，容易算错。\n');
    process.exit(1);
  }

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((new Date(ttlOf + 'T00:00:00') - today) / 86400000);
  if (days < 0) {
    console.error('\n  版本闸门：' + APP_VER + ' 的截止日 ' + ttlOf + ' 已经过了（' + (-days) + ' 天前）。');
    console.error('  这样打出来的包，客户双击就是拦截页。先把日期往后推。\n');
    process.exit(1);
  }

  const idx = order.indexOf(APP_VER);
  const minV = idx >= 2 ? order[idx - 2] : '(按补丁号 -2 计算)';
  log('版本闸门 v' + APP_VER + '：可用到 ' + ttlOf + '（剩 ' + days + ' 天）· 低两个版本 = ' + minV);
  /* A 版定的是「发出去 10 天就停用」，超了就等于把体验期白送出去 */
  const TTL_MAX = 10;
  if (days > TTL_MAX) {
    log('  ⚠ 有效期 ' + days + ' 天，超过 ' + TTL_MAX + ' 天的规矩：');
    log('    这一版发出去不会按 10 天停用，「低两个版本打不开」也就落不实。');
  }
})();

/* ---------- 1. 准备目录 ---------- */
fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });

/* ---------- 2. 界面保护 ----------
 * 源码 index.html 保持可读，进 exe 的是加密版：
 *   整段脚本 AES-256-CTR 加密，页面里只剩密文 + 一个解密装载器（见 tools/protect.js --hard）。
 * 两个版本都这么处理 —— 页面和 exe 必须成对（装载器要向本机服务取密钥后半段 /__a），
 * 只给 A 版加密会让 dist/index.html 和普通版 exe 对不上，普通版打开就是白屏。
 * 需要可读的调试版：node build-exe.js --no-protect */
let PAGE_ASSET = 'index.html';
let KEY_PART = null;
/* A 版对外：先把源码页的注释、设计说明剔掉，再加密。
 * 普通版（开发版）照旧用原页面，自己看着方便。 */
if (IS_A) {
  sh(process.execPath, [path.join(ROOT, 'tools', 'strip-page.js'), 'build/a-page.html'], { stdio: 'inherit' });
  process.env.PAGE_SRC = 'build/a-page.html';
  log('A 版界面已去注释（build/a-page.html）');
}
if (PROTECT) {
  sh(process.execPath, [path.join(ROOT, 'tools', 'protect.js'), '--hard'], { stdio: 'inherit' });
  PAGE_ASSET = 'build/index.protected.html';
  const kp = path.join(BUILD, '__a');
  if (fs.existsSync(kp)) KEY_PART = 'build/__a';
  log('界面已保护（' + (fs.statSync(path.join(ROOT, PAGE_ASSET)).size / 1024).toFixed(0) + ' KB）');
} else {
  log('跳过保护（--no-protect），内嵌的是源码版界面');
}

/* ---------- 3. SEA 配置 ---------- */
const seaCfg = {
  main: 'server.js',
  output: 'build/sea-prep.blob',
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets: {
    'index.html': PAGE_ASSET,
    'data.js': 'data.js',
    /* 版本号单独存一份：页面的脚本是加密的，服务端没法再从 HTML 里
     * 正则出 APP_VER —— 而「第二次双击要不要接管旧实例」正需要它。 */
    'ver.json': 'build/ver.json'
  }
};

/* 界面密钥的后半段：页面装载器启动时向本机服务同步取一次 /__a。
 * 不放到 dist 目录，只在内嵌资源里 —— 光把 index.html 拷走解不开。 */
if (KEY_PART) {
  seaCfg.assets['__a'] = KEY_PART;
  log('内嵌密钥段 __a');
}

/* media/ 下的启动视频等素材也要进 exe，否则单文件运行时视频 404。
 * SEA 的 asset key 用相对路径（media/xxx.mp4），server.js 按同名取。
 * A 版也放片头（发出去那一版的门面），所以这里不再按版本裁剪。 */
const MEDIA_DIR = path.join(ROOT, 'media');
if (fs.existsSync(MEDIA_DIR)) {
  for (const f of fs.readdirSync(MEDIA_DIR)) {
    const full = path.join(MEDIA_DIR, f);
    if (!fs.statSync(full).isFile()) continue;
    const key = 'media/' + f;
    seaCfg.assets[key] = key;
    log('内嵌资源 ' + key + ' (' + (fs.statSync(full).size / 1024).toFixed(0) + ' KB)');
  }
}

/* A 版身份：单独写一份 edition.json。
 * 以前是靠「内嵌了 secrets.default.json」来认 A 版的，现在密钥要清掉（要上传仓库），
 * 这个判据就不能再用了 —— 否则清完密钥 A 版会自己降级成普通版，
 * 远端版本闸门跟着失效。身份和密钥彻底分开。 */
if (IS_A) {
  fs.mkdirSync(BUILD, { recursive: true });
  fs.writeFileSync(path.join(BUILD, 'edition.json'), JSON.stringify({ edition: 'A' }), 'utf8');
  seaCfg.assets['edition.json'] = 'build/edition.json';
  log('A 版身份标记 edition.json');
}

/* A 版可选：把本机已填的 Key 内嵌成 secrets.default.json。
 * 读取顺序和运行期一致：先看 dist/data（exe 实际在用的那份），再看源码目录。
 * server.js 的 readSecrets() 会拿它当兜底，本地 data/secrets.json 仍然优先覆盖。
 *
 * 默认**不内嵌**：开源包不能带作者自己的 Key，用户到「设置 → AI 设置」自己填。
 * 真要打一个带 Key 的私用包，显式给 EMBED_SECRETS=1。 */
if (IS_A && process.env.EMBED_SECRETS === '1') {
  const cands = [path.join(DIST, 'data', 'secrets.json'), path.join(ROOT, 'data', 'secrets.json')];
  let src = null;
  for (const c of cands) { if (fs.existsSync(c)) { src = c; break; } }
  let clean = {};
  if (src) {
    let sec = {};
    try { sec = JSON.parse(fs.readFileSync(src, 'utf8')) || {}; } catch (e) {
      console.error('\n  密钥文件解析失败：' + src + '\n  ' + e.message + '\n');
      process.exit(1);
    }
    /* 空值不写进去，免得把内置默认盖成空串 */
    for (const k of Object.keys(sec)) {
      const v = sec[k];
      if (v === '' || v === null || v === undefined) continue;
      clean[k] = v;
    }
  }
  if (Object.keys(clean).length) {
    const out = path.join(BUILD, 'secrets.default.json');
    fs.writeFileSync(out, JSON.stringify(clean, null, 2), 'utf8');
    seaCfg.assets['secrets.default.json'] = 'build/secrets.default.json';
    log('A 版内置密钥 ' + path.relative(ROOT, src) + '：'
      + Object.keys(clean).map(k => {
          const v = String(clean[k]);
          return k + '=' + (v.length > 10 ? v.slice(0, 4) + '…' + v.slice(-4) : v);
        }).join('  '));
  } else {
    log('A 版不带内置密钥 —— 用户自己在「设置 → AI 设置」填');
  }
}

/* 版本号落成资源文件，供 server.js 判断「端口上那个实例是不是比我旧」。
 * 不能从内嵌 HTML 里正则：页面脚本在打包时已经加密，APP_VER 是密文的一部分。 */
fs.mkdirSync(BUILD, { recursive: true });
fs.writeFileSync(path.join(BUILD, 'ver.json'), JSON.stringify({ ver: APP_VER }), 'utf8');

fs.writeFileSync(path.join(BUILD, 'sea-config.json'), JSON.stringify(seaCfg, null, 2), 'utf8');
log('生成 SEA 配置…');
sh(process.execPath, ['--experimental-sea-config', path.join(BUILD, 'sea-config.json')]);
const blob = path.join(BUILD, 'sea-prep.blob');
if (!fs.existsSync(blob)) { console.error('blob 生成失败'); process.exit(1); }
log('blob ' + (fs.statSync(blob).size / 1024).toFixed(0) + ' KB');

/* ---------- 3. 复制 node 可执行文件 ---------- */
const target = path.join(DIST, 'zero2one.exe');
fs.copyFileSync(process.execPath, target);
log('基础运行时 ' + (fs.statSync(target).size / 1024 / 1024).toFixed(1) + ' MB');

/* ---------- 4. 图标（先写图标再注入，避免改动已注入的二进制） ---------- */
try {
  const { applyIcon } = require('./build-icon.js');
  if (applyIcon(target)) log('图标已写入');
} catch (e) {
  log('图标跳过（' + String(e.message).split('\n')[0] + '）');
}

/* 版本信息：不改的话属性页写着「Node.js JavaScript Runtime / CompanyName: Node.js」，
 * 发给别人容易被当成可疑程序。跟着图标一起写，放在注入之前。 */
try {
  const { applyVersionInfo } = require('./build-icon.js');
  if (applyVersionInfo(target, {
    filename: EXE_NAME,
    internal: IS_A ? '0-1-A' : '0-1',
    desc: IS_A ? '0-1 · 量化辅助看盘工具（A 版）' : '0-1 · 量化辅助看盘工具',
    product: '0-1 · 量化辅助看盘工具',
    company: '神仙道',
    copyright: '© 2026 神仙道 · 保留所有权利',
    trademarks: '0-1',
    comments: IS_A
      ? '本地运行的 A 股量化辅助看盘工具（A 版，已内置接口配置），数据不上传。'
      : '本地运行的 A 股量化辅助看盘工具，数据不上传。',
    version: APP_VER
  })) log('版本信息已写入 v' + APP_VER + ' · © 2026 神仙道');
} catch (e) {
  log('版本信息跳过（' + String(e.message).split('\n')[0] + '）');
}

/* ---------- 5. 注入 ---------- */
const postjectCli = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
if (!fs.existsSync(postjectCli)) {
  log('安装 postject…');
  sh(process.platform === 'win32' ? 'npm.cmd' : 'npm',
     ['i', '--no-save', '--no-audit', '--no-fund', 'postject', 'resedit'], { shell: true });
}
log('注入资源…');
try {
  sh(process.execPath, [
    postjectCli, target, 'NODE_SEA_BLOB', blob,
    '--sentinel-fuse', FUSE, '--overwrite'
  ]);
} catch (e) {
  console.error('\n注入失败：');
  console.error((e.stderr || e.stdout || '').toString());
  console.error(e.message);
  process.exit(1);
}

/* ---------- 5.5 改成 GUI 子系统：双击不弹黑窗口 ----------
 * node.exe 本身是控制台程序（Subsystem=3），双击必然带一个 cmd 窗口。
 * 把 PE 头里的 Subsystem 改成 2（WINDOWS_GUI），就没有黑窗了；
 * server.js 里对 stdout 的写入已经全部兜住，无控制台也不会报错。
 */
function setGuiSubsystem(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.readUInt16LE(0) !== 0x5A4D) throw new Error('不是 PE 文件');
    const peOff = head.readUInt32LE(0x3C);
    if (head.readUInt32LE(peOff) !== 0x00004550) throw new Error('PE 签名不对');
    const optOff = peOff + 24;
    const magic = head.readUInt16LE(optOff);
    if (magic !== 0x10B && magic !== 0x20B) throw new Error('未知的 Optional Header');
    const subOff = optOff + 68;             // OptionalHeader.Subsystem
    const old = head.readUInt16LE(subOff);
    head.writeUInt16LE(2, subOff);          // 2 = IMAGE_SUBSYSTEM_WINDOWS_GUI
    fs.writeSync(fd, head, 0, head.length, 0);
    return old;
  } finally {
    fs.closeSync(fd);
  }
}

try {
  const old = setGuiSubsystem(target);
  log('子系统 ' + old + ' → 2（GUI，无控制台窗口）');
} catch (e) {
  log('子系统改写失败（' + String(e.message).split('\n')[0] + '）');
}

/* ---------- 6. 收尾 ---------- */
const finalPath = path.join(DIST, EXE_NAME);
/* 旧 exe 正在运行时，Windows 会锁住映像文件：删不掉，但**可以改名**。
 * 直接 rmSync 会抛错（本机还装了个把 rm 转成「移到回收站」的 shim，失败得更隐蔽），
 * 所以这里退一步：删不掉就改名成 0-1.old.exe，把位置让出来。
 * 用户下次关掉窗口就能把这个 .old 手动删掉，不影响新包。 */
let renamedAside = null;
try {
  fs.rmSync(finalPath, { force: true });
} catch (e) {
  /* 依次试 0-1.old.exe / 0-1.old-<时间>.exe，哪个能改名就用哪个 */
  const stem = finalPath.replace(/\.exe$/i, '');
  const cands = [stem + '.old.exe', stem + '.old-' + Date.now() + '.exe'];
  for (const c of cands) {
    try {
      if (fs.existsSync(c)) fs.rmSync(c, { force: true });
    } catch (e2) { continue; }
    try {
      fs.renameSync(finalPath, c);
      renamedAside = c;
      break;
    } catch (e3) { /* 换个名字再试 */ }
  }
  if (!renamedAside) throw new Error('旧 exe 删不掉也改不了名，请先关掉正在运行的 0-1 窗口再打包');
  log('旧 exe 正在运行，已改名为 ' + path.basename(renamedAside) + '（关掉窗口后可手动删除）');
}
fs.renameSync(target, finalPath);
try { fs.rmSync(blob, { force: true }); } catch (e) { /* 临时 blob 删不掉不影响产物 */ }

/* dist/ 下如果躺着一份 index.html / data.js（改界面时为了让正在运行的窗口
 * 按刷新就生效，会临时放一份在那里），这里跟着一起刷新，
 * 否则它会把新 exe 里内嵌的页面盖回旧版。 */
[['index.html', PAGE_ASSET], ['data.js', 'data.js']].forEach(([f, src]) => {
  const dst = path.join(DIST, f);
  try {
    if (fs.existsSync(dst)) {
      fs.copyFileSync(path.join(ROOT, src), dst);
      log('同步 dist/' + f + '（覆盖运行期临时副本）');
    }
  } catch (e) { log('同步 dist/' + f + ' 失败：' + e.message); }
});

/* 加密页和它的密钥段必须成对。dist/ 是普通版和 A 版共用的，
 * 而服务端「先读同目录文件、读不到才取内嵌」—— 只同步 index.html 不同步 __a，
 * 就会出现「A 版页面 + 普通版密钥段」这种错配，打开直接校验失败。
 * 所以这里把 __a 一起放到 dist，两个 exe 都读到同一对。 */
try {
  const dstKey = path.join(DIST, '__a');
  if (KEY_PART) {
    fs.copyFileSync(path.join(BUILD, '__a'), dstKey);
    log('同步 dist/__a（页面密钥段）');
  } else if (fs.existsSync(dstKey)) {
    fs.rmSync(dstKey, { force: true });
    log('清除 dist/__a（源码版页面用不到）');
  }
} catch (e) { log('同步 dist/__a 失败：' + e.message); }

/* 赞赏码也放一份到 dist/media：静态资源是「先读 exe 同目录、读不到才取内嵌」，
 * 这样即使开着的窗口还是老版本的 exe（内嵌资源里没有这张图），刷新也能看到码。 */
try {
  const qr = path.join(ROOT, 'media', 'reward.png');
  if (fs.existsSync(qr)) {
    fs.mkdirSync(path.join(DIST, 'media'), { recursive: true });
    fs.copyFileSync(qr, path.join(DIST, 'media', 'reward.png'));
    log('同步 dist/media/reward.png（赞赏码）');
  }
} catch (e) { log('同步赞赏码失败：' + e.message); }

const mb = (fs.statSync(finalPath).size / 1024 / 1024).toFixed(1);
console.log('  ────────────────────────────────');
console.log('  完成：dist/' + EXE_NAME + '  (' + mb + ' MB)');
console.log('  双击即可运行，无需安装 Node。\n');
