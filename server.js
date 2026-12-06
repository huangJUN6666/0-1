/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
/**
 * 0-1 · 本地服务 + 数据代理
 * ---------------------------------------------------------------
 * 作用：
 *   1. 托管界面（index.html / data.js）
 *   2. 转发行情请求，绕开浏览器 CORS 限制
 *   3. 把 API Key 留在本机，不暴露给任何第三方
 *
 * 两种运行方式：
 *   A. 开发：  node server.js          (默认 http://127.0.0.1:5173)
 *   B. 打包：  由 build-exe.js 编译成单文件 exe，双击即用
 *              （界面资源内嵌在 exe 里，无需附带任何文件）
 *
 * 依赖：无（只用 Node 内置模块）
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { URL } = require('url');
const { exec, execFile } = require('child_process');
const net = require('net');

/* ---------- 控制台 ----------
 * 打包成 GUI 子系统后没有控制台，写 stdout 可能抛错，统一兜住。
 */
function say() {
  try { console.log.apply(console, arguments); } catch (e) { /* 无控制台，忽略 */ }
}
function sayErr() {
  try { console.error.apply(console, arguments); } catch (e) { /* 无控制台，忽略 */ }
}
try { process.stdout.on('error', () => {}); } catch (e) {}
try { process.stderr.on('error', () => {}); } catch (e) {}

/* ---------- 运行环境：独立 exe 还是 node server.js ---------- */
let sea = null;
try { sea = require('node:sea'); } catch (e) { /* 老版本 Node 没有此模块 */ }
const IS_SEA = !!(sea && typeof sea.isSea === 'function' && sea.isSea());

/* 编译进 exe 的资源清单（顺序无关，仅用于判断能否从内嵌资源取）
 * __a：A 版界面密钥的后半段，页面装载器启动时用同步请求取走。
 * 普通版没有这个资源，取不到就当没有 —— 普通版页面里没有装载器。 */
const BUILTIN = new Set(['index.html', 'data.js', '__a', 'ver.json']);
/* 内嵌资源目录：media/ 下的启动视频等二进制素材 */
const BUILTIN_DIRS = ['media'];

const ROOT = __dirname;
const START_PORT = Number(process.env.PORT || 5173);
const PORT_TRIES = 12;
/* 手机（iOS 的 Safari「添加到主屏幕」、或局域网里的另一台电脑）要连得上，
 * 就不能只绑回环地址。默认仍然只绑 127.0.0.1 —— 行情接口带着你自己的 Key，
 * 默认对局域网敞开等于把它挂在咖啡厅 WiFi 上。三种开法，从简到繁：
 *   data/config.json 里写 {"lan": true}  ← 双击 exe 也能生效，不用记参数
 *   --lan
 *   ALPHA_LAN=1
 * DATA_DIR 在后面才定义，这里先用 ROOT 拼一遍。 */
const CFG_LAN = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
    return j && j.lan === true;
  } catch (e) { return false; }
})();
const LAN = process.argv.includes('--lan') || process.env.ALPHA_LAN === '1' || CFG_LAN;
const BIND_HOST = LAN ? '0.0.0.0' : '127.0.0.1';

/* 界面心跳：用于判断窗口是否还开着 */
const HB = { at: 0, seen: false };
/* 本次开窗的标记。开窗时 URL 上带 ?w=<token>，页面每次心跳原样带回；
 * 只有带对 token 的心跳才算「这次开的那个窗口真的起来了」。
 * 为什么不用「数窗口句柄」：Chromium 的 app 窗口在这台机器上
 * Get-Process().MainWindowHandle 一直是 0，数出来永远是没有窗口，
 * 于是守卫会把刚开好的窗口当成失败、反复杀掉重开。
 * 为什么不用裸心跳：别处残留的标签页照样每 20 秒打一次，一样会被骗。 */
const LAUNCH = { token: '', at: 0 };

/* 本实例实际绑上的端口。第二个实例会请求 /api/open 让常驻实例开窗，
 * 开窗地址得用它拼。 */
let MY_PORT = 0;

/* 第二个实例专用：窗口是交给已在跑的那个浏览器进程开的，心跳打在第一个实例上，
 * 本进程永远收不到。这时候绝不能因为「没心跳」就退回默认浏览器。 */
let NO_BROWSER_FALLBACK = false;

/* DeepSeek 内置窗口的状态（最近一次拉起的时间/尺寸，用于防连点）
 * DS_URL 只在自测时用：指向本地 mock 页面验证「填/发/取」这条管道。 */
const DS = { url: process.env.DS_URL || 'https://chat.deepseek.com/', pid: 0, at: 0, size: null };

/* 主屏分辨率：只为了把 DeepSeek 窗口停靠到右侧。
 * 注意：这里绝对不能同步调 PowerShell —— 首次 Add-Type 要编译，
 * 同步调用会把整个 Node 事件循环按住好几秒，界面就成了「点了没反应」。
 * 所以启动后在后台探一次，路由里只读缓存，没探到就按 1920×1080 算。 */
let SCREEN = { w: 1920, h: 1080 };
let SCREEN_PROBED = false;
function probeScreen() {
  if (SCREEN_PROBED || process.platform !== 'win32') return Promise.resolve(SCREEN);
  SCREEN_PROBED = true;
  /* 返回 Promise：开窗要用真实分辨率算窗口尺寸，
   * 不 await 的话第一次启动会拿默认 1920×1080 去算，比例又对不上。 */
  return new Promise(resolve => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName System.Windows.Forms;' +
        '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($b.Width)x$($b.Height)"'],
        { timeout: 10000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
          if (!err) {
            const m = /(\d+)\s*x\s*(\d+)/.exec(String(out || ''));
            if (m) SCREEN = { w: Number(m[1]), h: Number(m[2]) };
          }
          resolve(SCREEN);
        });
    } catch (e) { resolve(SCREEN); }
  });
}
function screenSize() { return SCREEN; }

/* 主界面窗口尺寸：跟着屏幕走，固定 16:9
 * 启动视频是 1920×1080，窗口也做成 16:9，object-fit:cover 才不会裁掉左右两边。
 * 原来写死 1500×940（1.60），在 16:9 屏上等于把片子上下各切一截，
 * 大屏上又只占 58% 宽，看着又小又偏。 */
function appWindowSize() {
  const s = screenSize() || { w: 1920, h: 1080 };
  const sw = Math.max(1024, s.w || 1920);
  const sh = Math.max(700, s.h || 1080);
  const maxW = Math.min(sw * 0.88, 1760);   /* 留出桌面边距，也别无脑铺满 */
  const maxH = sh * 0.90;                    /* 任务栏 + 标题栏余量 */
  let w = Math.round(maxW / 2) * 2;
  let h = Math.round(w * 9 / 16 / 2) * 2;
  if (h > maxH) {                            /* 矮屏：按高度反推宽度 */
    h = Math.round(maxH / 2) * 2;
    w = Math.round(h * 16 / 9 / 2) * 2;
  }
  if (w < 1080) { w = 1080; h = Math.round(w * 9 / 16 / 2) * 2; }
  return { w: w, h: h };
}

/* 进程还活着吗（用来判断 DeepSeek 窗口到底有没有起来） */
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

/* ================= DeepSeek 全自动通道（CDP） =================
 * 用户的要求：不用自己管话术。程序把排盘发进去、把断卦取回来、整理排名。
 *
 * 怎么做的：
 *   1. 用 --remote-debugging-port=0 起内置窗口，Chromium 会自己选端口，
 *      并把真实端口写进 <profile>/DevToolsActivePort —— 读这个文件拿端口，
 *      不用猜、不会撞端口。
 *   2. 用 Node 自带的 WebSocket（v22 内置）连 CDP，Runtime.evaluate 注入脚本：
 *      填输入框 → 回车/点发送 → 轮询抓回复。
 *   3. 不引入 playwright / puppeteer —— 那要往 exe 里塞几十 MB 依赖。
 *
 * 网页版的 DOM 会改，所以每一步都做多路兜底：
 *   输入框 textarea → contenteditable；
 *   发送 按钮（aria-label/title 含 send/发送）→ 回车键；
 *   回复 .ds-markdown → [class*=markdown]。
 */
const DS_PORT_FILE_WAIT = 12000;

function dsPortFile(prof) {
  return path.join(prof, 'DevToolsActivePort');
}

/* 读 Chromium 写的真实调试端口；窗口没起或还没写就返回 0 */
function dsReadPort(prof) {
  try {
    const s = fs.readFileSync(dsPortFile(prof), 'utf8').split(/\r?\n/);
    const p = Number(String(s[0] || '').trim());
    if (p > 0 && p < 65536) return p;
  } catch (e) { /* 还没生成 */ }
  return 0;
}

function dsHttpGetJson(url, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const req = http.get(url, { timeout: ms || 2500 }, res => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', d => { s += d; });
      res.on('error', () => finish(null));
      res.on('end', () => {
        try { finish(JSON.parse(s)); } catch (e) { finish(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
  });
}

/* 一个够用的 CDP 客户端：一条连接、id 配对、顺手自动重连一次 */
class DsCdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pend = new Map();
    this.dead = false;
    ws.onmessage = e => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.id && this.pend.has(m.id)) {
        const p = this.pend.get(m.id);
        this.pend.delete(m.id);
        if (m.error) p.rej(new Error(m.error.message || 'CDP 错误'));
        else p.res(m.result);
      }
    };
    ws.onclose = () => {
      this.dead = true;
      this.pend.forEach(p => p.rej(new Error('CDP 连接已断开')));
      this.pend.clear();
    };
  }

  static open(wsUrl, ms) {
    return new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(wsUrl); } catch (e) { return reject(e); }
      const t = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('连 CDP 超时')); }, ms || 6000);
      ws.onopen = () => { clearTimeout(t); resolve(new DsCdp(ws)); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('连不上 CDP')); };
    });
  }

  call(method, params) {
    if (this.dead) return Promise.reject(new Error('CDP 已断开'));
    const id = ++this.seq;
    return new Promise((res, rej) => {
      this.pend.set(id, { res: res, rej: rej });
      try { this.ws.send(JSON.stringify({ id: id, method: method, params: params || {} })); }
      catch (e) { this.pend.delete(id); rej(e); }
    });
  }

  /* 在页面里跑一段表达式，拿返回值 */
  async eval(expr, awaitPromise) {
    const r = await this.call('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: !!awaitPromise,
      userGesture: true
    });
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || '页面脚本报错');
    }
    return r && r.result ? r.result.value : undefined;
  }

  close() {
    try { this.ws.close(); } catch (e) { /* 已经断了 */ }
    this.dead = true;
  }
}

/* 找到目标页面 target（按 DS.url 的 host 匹配，默认就是 chat.deepseek.com） */
async function dsFindPage(port) {
  const list = await dsHttpGetJson('http://127.0.0.1:' + port + '/json/list', 2500);
  if (!Array.isArray(list)) return null;
  let host = '';
  try { host = new URL(DS.url).host; } catch (e) { host = 'chat.deepseek.com'; }
  return list.filter(t => t.type === 'page' && (t.url || '').indexOf(host) >= 0)[0] || null;
}

/* 连上那个页面；窗口没起/页面不在就返回 null */
async function dsConnect() {
  const prof = dsProfileDir();
  if (!prof) return { err: '找不到可写的配置目录' };
  const port = dsReadPort(prof);
  if (!port) return { err: '窗口没开' };
  const page = await dsFindPage(port);
  if (!page) return { err: '窗口里没有 DeepSeek 页面' };
  try {
    const cdp = await DsCdp.open(page.webSocketDebuggerUrl);
    return { cdp: cdp, port: port, url: page.url };
  } catch (e) {
    return { err: String(e.message || e) };
  }
}

/* 页面就绪 + 是否已登录 */
const DS_PROBE = `(function(){
  var vis = function(el){ var r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  var ta = Array.prototype.filter.call(document.querySelectorAll('textarea'), function(e){ return vis(e) && !e.disabled; });
  var ce = Array.prototype.filter.call(document.querySelectorAll('[contenteditable="true"]'), function(e){ return vis(e); });
  var body = (document.body && document.body.innerText || '');
  return {
    url: location.href,
    ready: document.readyState,
    login: /sign_in|sign-in|\\/login/.test(location.href) || (!ta.length && !ce.length && /登录|扫码/.test(body)),
    textarea: ta.length,
    editable: ce.length,
    markdown: document.querySelectorAll('.ds-markdown').length,
    bodyHead: body.slice(0, 120)
  };
})()`;

/* 填入话术。返回用了哪种输入框，空串=没找到 */
const DS_FILL = text => `(function(text){
  var vis = function(el){ var r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  var ta = Array.prototype.filter.call(document.querySelectorAll('textarea'), function(e){ return vis(e) && !e.disabled && !e.readOnly; })[0];
  if (ta) {
    ta.focus();
    var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    return 'textarea';
  }
  var ce = Array.prototype.filter.call(document.querySelectorAll('[contenteditable="true"]'), function(e){ return vis(e); })[0];
  if (ce) {
    ce.focus();
    var sel = window.getSelection(), rng = document.createRange();
    rng.selectNodeContents(ce);
    sel.removeAllRanges(); sel.addRange(rng);
    var ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (!ok || !(ce.innerText || '').trim()) {
      ce.textContent = text;
      ce.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
    }
    return 'editable';
  }
  return '';
})(${JSON.stringify(String(text || ''))})`;

/* 发送：先找发送按钮，找不到就用回车 */
const DS_SEND = `(function(){
  var vis = function(el){ var r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  var all = Array.prototype.slice.call(document.querySelectorAll('button,[role="button"]'));
  var usable = all.filter(function(e){
    return vis(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true';
  });
  var hit = usable.filter(function(e){
    var s = ((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '') + ' ' + (e.className || '')).toLowerCase();
    return /send|发送|submit/.test(s);
  })[0];
  if (hit) { hit.click(); return 'click'; }
  var box = document.activeElement;
  if (box && /textarea|input/i.test(box.tagName || '')) {
    ['keydown','keypress','keyup'].forEach(function(t){
      box.dispatchEvent(new KeyboardEvent(t, { key:'Enter', code:'Enter', keyCode:13, which:13, bubbles:true, cancelable:true }));
    });
    return 'enter';
  }
  if (box && box.getAttribute && box.getAttribute('contenteditable') === 'true') {
    ['keydown','keypress','keyup'].forEach(function(t){
      box.dispatchEvent(new KeyboardEvent(t, { key:'Enter', code:'Enter', keyCode:13, which:13, bubbles:true, cancelable:true }));
    });
    return 'enter-editable';
  }
  return '';
})()`;

/* 抓最后一条回复 */
const DS_READ = `(function(){
  var nodes = Array.prototype.slice.call(document.querySelectorAll('.ds-markdown'));
  if (!nodes.length) nodes = Array.prototype.slice.call(document.querySelectorAll('[class*="markdown"]'));
  if (!nodes.length) return { n: 0, text: '' };
  var last = nodes[nodes.length - 1];
  return { n: nodes.length, text: (last.innerText || '').trim() };
})()`;

/* 还在生成中？（页面上有「停止」按钮就是没写完） */
const DS_BUSY = `(function(){
  var all = Array.prototype.slice.call(document.querySelectorAll('button,[role="button"]'));
  return all.some(function(e){
    var s = ((e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '') + ' ' + (e.innerText || '')).toLowerCase();
    return /stop|停止|中止/.test(s);
  });
})()`;

const dsSleep = ms => new Promise(r => setTimeout(r, ms));

/* 起窗口（带调试端口）。已经在跑就直接返回现有端口。 */
async function dsEnsureWindow() {
  const prof = dsProfileDir();
  if (!prof) return { err: '找不到可写的配置目录' };

  /* 已经在跑：端口文件在、探测得通 */
  const p0 = dsReadPort(prof);
  if (p0 && await dsHttpGetJson('http://127.0.0.1:' + p0 + '/json/version', 1500)) {
    return { port: p0, prof: prof, reused: true };
  }

  const bin = findChromium();
  if (!bin) return { err: '没找到 Edge / Chrome' };

  const scr = screenSize();
  const w = Math.max(560, Math.min(780, Math.round(scr.w * 0.36)));
  const h = Math.max(620, Math.min(980, scr.h - 120));
  const x = Math.max(0, scr.w - w - 24);

  const args = [
    '--app=' + DS.url,
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--window-size=' + w + ',' + h,
    '--window-position=' + x + ',48',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,msEdgeSplitScreen,msEdgeFirstRunExperience',
    '--disable-background-mode',
    /* 同上：DS 窗口也不要扩展，免得 IDM / 迅雷的浮条压到聊天窗口上 */
    '--disable-extensions',
    '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    '--user-data-dir=' + prof
  ];

  let child;
  try {
    /* 不要传 windowsHide —— 它给子进程套的是「窗口一律隐藏」的启动标志，
     * Edge 近版本把这个标志一路带到了自己的主窗口上，结果进程活着、
     * 窗口却不显示（句柄为 0），看着就是「双击没反应」。
     * msedge.exe 本来就是 GUI 程序，不会额外弹控制台，这个选项本来也不需要。 */
    child = execFile(bin, args, { detached: true, stdio: 'ignore' });
  } catch (e) {
    return { err: String(e.message || e) };
  }
  child.on('error', () => { /* 起不来靠下面等端口兜底 */ });
  child.unref();
  DS.pid = child.pid || 0;
  DS.at = Date.now();
  DS.size = { w: w, h: h, x: x, y: 48 };

  /* 等它把 DevToolsActivePort 写出来 */
  const t0 = Date.now();
  while (Date.now() - t0 < DS_PORT_FILE_WAIT) {
    await dsSleep(250);
    const p = dsReadPort(prof);
    if (p && await dsHttpGetJson('http://127.0.0.1:' + p + '/json/version', 1200)) {
      launchLog('deepseek', DS.url + '  ' + bin + '  :' + p);
      return { port: p, prof: prof, pid: DS.pid, size: DS.size };
    }
  }
  return { err: '窗口起来了但调试端口没就绪（浏览器可能被策略拦了）' };
}

/* 把一段话术发进 DeepSeek，等它写完，返回回复全文 */
async function dsAsk(prompt, opt) {
  const o = opt || {};
  const timeout = Math.max(30000, Math.min(600000, o.timeout || 300000));

  const win = await dsEnsureWindow();
  if (win.err) return { ok: false, error: win.err };

  const conn = await dsConnect();
  if (conn.err) return { ok: false, error: conn.err };
  const cdp = conn.cdp;

  try {
    /* 1. 等页面就绪 */
    let probe = null;
    for (let i = 0; i < 25; i++) {
      probe = await cdp.eval(DS_PROBE);
      if (probe && probe.ready === 'complete') break;
      await dsSleep(400);
    }
    if (!probe) return { ok: false, error: '读不到页面状态' };
    if (probe.login) {
      return { ok: false, needLogin: true, error: 'DeepSeek 还没登录 —— 在右侧窗口里登录一次（扫码或手机号），之后不用再登' };
    }

    /* 2. 等页面「稳定」再取基线。
     *    刚打开时 React 是异步渲染历史消息的，一读到就取基线会拿到 0 条，
     *    之后历史消息冒出来，就会被当成「新回复」—— 这是断出错票的根因。
     *    所以要求连续两次读到的条数一致，才算稳定。 */
    let n0 = 0, baseText = '', lastN = -1;
    for (let i = 0; i < 12; i++) {
      const r = await cdp.eval(DS_READ);
      const n = (r && r.n) || 0;
      if (n === lastN) { n0 = n; baseText = (r && r.text) || ''; break; }
      lastN = n;
      await dsSleep(400);
    }
    if (n0 === 0 && lastN > 0) n0 = lastN;   /* 兜底：始终在变就取最后一次 */
    const before = { n: n0, text: baseText };

    /* 3. 填话术 */
    const filled = await cdp.eval(DS_FILL(prompt));
    if (!filled) {
      return { ok: false, needLogin: true, error: '页面上没找到输入框（可能是登录页或界面改版）' };
    }
    await dsSleep(300);

    /* 4. 发送 */
    const sent = await cdp.eval(DS_SEND);
    if (!sent) return { ok: false, error: '没找到发送按钮，回车也没送出去' };

    /* 5. 等回复：新出现一条 + 文本不再变 + 没有「停止」按钮 */
    const t0 = Date.now();
    let last = '', stable = 0, seen = false;
    while (Date.now() - t0 < timeout) {
      await dsSleep(1200);
      const r = await cdp.eval(DS_READ);
      const txt = (r && r.text) || '';
      const n = (r && r.n) || 0;
      if (n > n0 || (n === n0 && txt && txt !== (before && before.text))) {
        seen = true;
        if (txt && txt === last) {
          const busy = await cdp.eval(DS_BUSY);
          stable = busy ? 0 : stable + 1;
          if (stable >= 2) return { ok: true, text: txt, ms: Date.now() - t0, via: filled + '/' + sent };
        } else {
          stable = 0;
          last = txt;
        }
      }
      /* 页面没反应太久，提示一下，但继续等 */
      if (!seen && Date.now() - t0 > 25000) {
        /* 可能被风控拦了或者要人工点一下 */
      }
    }
    if (last) return { ok: true, text: last, partial: true, ms: Date.now() - t0, via: filled + '/' + sent };
    return { ok: false, error: '等了 ' + Math.round(timeout / 1000) + ' 秒没等到回复（可能要人工在窗口里点一下）' };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    cdp.close();
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.mp4':  'video/mp4',
  '.webm': 'video/webm',
  /* PWA 清单：Safari 对 application/octet-stream 也能读，但规范要求这个类型，
     而且 Chrome 会拿它判断「是否可安装」 */
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

/* ---------------- 上游请求 ---------------- */
function upstream(target, method, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(target); } catch (e) { return reject(new Error('无效的目标地址: ' + target)); }
    const isHttp = u.protocol === 'http:';
    if (u.protocol !== 'https:' && !isHttp) return reject(new Error('仅支持 http/https 目标'));
    if (isHttp && !/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/.test(u.hostname)) {
      return reject(new Error('http 仅允许本机地址'));
    }

    const req = (isHttp ? http : https).request({
      hostname: u.hostname,
      port: u.port || (isHttp ? 80 : 443),
      path: u.pathname + u.search,
      method: method || 'GET',
      headers: Object.assign({
        /* 腾讯 / 东财的 WAF 会按 UA 判爬虫：原来那串「0-1/1.2」一看就不是浏览器，
         * 批量拉 K 线时整域名被拦（返回 501 页面），全市场同步直接卡死。
         * 换成正常的 Chrome UA，跟普通网页请求混在一起。 */
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          + ' (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      }, headers || {})
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      /* 上游把响应头吐完就断流（ECONNRESET / socket hang up）时，
       * 没有这个 error 监听，异常会冒到 process 上把整个服务带走 ——
       * 表现就是「行情刷到一半，软件自己没了」。 */
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('上游响应中断')));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });

    req.setTimeout(timeoutMs || 20000, () => req.destroy(new Error('上游请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* 流式转发：边收边吐给浏览器，AI 才能一个字一个字往外冒。
 * 不能复用 upstream()，那个会把整个响应缓冲完才返回。
 */
function upstreamStream(target, method, headers, body, onChunk, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(target); } catch (e) { return reject(new Error('无效的目标地址: ' + target)); }
    const isHttp = u.protocol === 'http:';
    if (u.protocol !== 'https:' && !isHttp) return reject(new Error('仅支持 http/https 目标'));
    if (isHttp && !/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/.test(u.hostname)) {
      return reject(new Error('http 仅允许本机地址'));
    }

    const req = (isHttp ? http : https).request({
      hostname: u.hostname,
      port: u.port || (isHttp ? 80 : 443),
      path: u.pathname + u.search,
      method: method || 'POST',
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) 0-1/1.3',
        'Accept': 'text/event-stream'
      }, headers || {})
    }, res => {
      res.on('data', c => { try { onChunk(c); } catch (e) { /* 浏览器那头断了 */ } });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      res.on('error', reject);
    });

    req.setTimeout(timeoutMs || 180000, () => req.destroy(new Error('上游流式请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------------- 通达信 TdxQuant：本机 Python 桥 ----------------
 * TdxQuant 是原生 TCP 私有协议，地址硬编码在 libTdxAiData.dll，
 * 认证靠把 token 写进包内 TdxAiData.ini 的 [Token] 节。
 * Node 调不了 DLL，这里起一个 python -c 子进程代为调用。
 */
const TDX_PY = [
  'import os, sys, json',
  'def fail(stage, msg):',
  '    print(json.dumps({"ok": False, "stage": stage, "error": str(msg)}, ensure_ascii=False))',
  '    sys.exit(0)',
  'try:',
  '    import tdxaidata',
  '    from tdxaidata import tqs',
  'except Exception as e:',
  '    fail("import", str(e) + " | python=" + sys.executable)',
  'key = os.environ.get("TDX_KEY", "")',
  'codes = [c for c in os.environ.get("TDX_CODES", "").split(",") if c]',
  'def set_token(text, key):',
  '    lines = text.splitlines()',
  '    sec, idx, has = None, -1, False',
  '    for i, ln in enumerate(lines):',
  '        s = ln.strip()',
  '        if s.startswith("[") and s.endswith("]"):',
  '            sec = s[1:-1].strip().lower()',
  '            if sec == "token": has = True',
  '        elif sec == "token" and s.split("=")[0].strip().lower() == "token":',
  '            idx = i',
  '    if idx >= 0:',
  '        lines[idx] = "token=" + key',
  '    elif has:',
  '        for i, ln in enumerate(lines):',
  '            s = ln.strip()',
  '            if s.startswith("[") and s.endswith("]") and s[1:-1].strip().lower() == "token":',
  '                lines.insert(i + 1, "token=" + key)',
  '                break',
  '    else:',
  '        lines.append("[Token]")',
  '        lines.append("token=" + key)',
  '    return "\\n".join(lines) + "\\n"',
  'try:',
  '    from pathlib import Path',
  '    libdir = Path(tdxaidata.__file__).resolve().parent / "lib"',
  '    libdir.mkdir(parents=True, exist_ok=True)',
  '    ini = libdir / "TdxAiData.ini"',
  '    old = ini.read_text(encoding="utf-8") if ini.exists() else ""',
  '    ini.write_text(set_token(old, key), encoding="utf-8")',
  'except Exception as e:',
  '    fail("token", e)',
  'def num(v, d=0.0):',
  '    try:',
  '        x = float(v)',
  '        return x if x == x else d',
  '    except Exception:',
  '        return d',
  'codes = [c.strip() for c in codes if c.strip()]',
  'if not codes:',
  '    codes = ["600519.SH"]',
  'snaps, errs = {}, []',
  'try:',
  '    b = tqs.get_market_snapshot_batch(codes, [], False)',
  '    if isinstance(b, dict):',
  '        for k, v in b.items():',
  '            if isinstance(v, dict) and v.get("Now") not in (None, "", "--"):',
  '                snaps[k] = v',
  'except Exception as e:',
  '    errs.append("batch: " + str(e))',
  'for c in codes:',
  '    if c in snaps:',
  '        continue',
  '    try:',
  '        v = tqs.get_market_snapshot(c)',
  '        if isinstance(v, dict) and v.get("Now") not in (None, "", "--"):',
  '            snaps[c] = v',
  '        else:',
  '            errs.append(c + ": empty")',
  '    except Exception as e:',
  '        errs.append(c + ": " + str(e))',
  'if not snaps:',
  '    fail("call", "; ".join(errs[:3]) or "empty")',
  'infos = {}',
  'try:',
  '    r = tqs.get_stock_info_batch(list(snaps.keys()))',
  '    if isinstance(r, dict):',
  '        infos = r',
  'except Exception as e:',
  '    errs.append("info: " + str(e))',
  'rows = []',
  'for c, s in snaps.items():',
  '    if not isinstance(s, dict):',
  '        continue',
  '    info = infos.get(c) or {}',
  '    price = num(s.get("Now"))',
  '    pre = num(s.get("LastClose"))',
  '    if price <= 0:',
  '        continue',
  '    vol = num(s.get("Volume"))',
  '    shares = num(info.get("ActiveCapital")) or num(s.get("Jjjz"))',
  '    eps = num(info.get("J_mgsy"))',
  '    chg = (price - pre) / pre * 100 if pre > 0 else 0.0',
  '    buy = [[num(p), num(v)] for p, v in zip(s.get("Buyp") or [], s.get("Buyv") or [])]',
  '    sell = [[num(p), num(v)] for p, v in zip(s.get("Sellp") or [], s.get("Sellv") or [])]',
  '    rows.append({',
  '        "code": c,',
  '        "name": info.get("Name") or c,',
  '        "sector": info.get("rs_hyname") or "",',
  '        "price": round(price, 3),',
  '        "preClose": pre,',
  '        "open": num(s.get("Open")),',
  '        "high": num(s.get("Max")),',
  '        "low": num(s.get("Min")),',
  '        "chg": round(chg, 2),',
  '        "volume": vol,',
  '        "amount": num(s.get("Amount")),',
  '        "avg": num(s.get("Average")),',
  '        "turnover": round(vol / shares, 3) if shares > 0 else 0,',
  '        "floatCap": round(shares * price / 10000, 1) if shares > 0 else 0,',
  '        "pe": round(price / eps, 1) if eps > 0 else 0,',
  '        "chg3": num(s.get("ZAFPre3")),',
  '        "speed": num(s.get("Zangsu")),',
  '        "inner": num(s.get("Inside")),',
  '        "outer": num(s.get("Outside")),',
  '        "depth": {"buy": buy, "sell": sell},',
  '        "time": str(s.get("RefreshTime") or "")',
  '    })',
  'if not rows:',
  '    fail("call", "; ".join(errs[:3]) or "no valid rows")',
  'print(json.dumps({"ok": True, "count": len(rows), "data": rows, "errors": errs[:5]}, ensure_ascii=False, default=str))'
].join('\n');

let PY_BIN = null;      /* 真正能 import tdxaidata 的解释器 */
let PY_ANY = null;      /* 任意 Python 3，用来给出更准的错误提示 */
let PY_TRIED = 0;

/* 候选解释器：PATH 上的可能是个没装包的阉割版，
 * 所以还要把常见的官方安装目录都试一遍，最后挑能 import 的那个。
 */
function pyCandidates() {
  const arr = [];
  if (process.platform === 'win32') {
    arr.push({ bin: 'python', args: [] }, { bin: 'py', args: ['-3'] }, { bin: 'python3', args: [] });
    const la = process.env.LOCALAPPDATA || '';
    for (const v of ['314', '313', '312', '311', '310', '39']) {
      if (la) arr.push({ bin: path.join(la, 'Programs', 'Python', 'Python' + v, 'python.exe'), args: [] });
    }
    arr.push({ bin: 'C:\\Python312\\python.exe', args: [] });
    arr.push({ bin: 'C:\\Python311\\python.exe', args: [] });
  } else {
    arr.push({ bin: 'python3', args: [] }, { bin: 'python', args: [] });
  }
  return arr;
}

/* Python 子进程的输出编码。Windows 上 stdout 被重定向时用的是系统代码页
 * （中文机器就是 cp936/GBK），而 Node 按 UTF-8 去解 —— 于是「汽车零部件」
 * 这种中文一律变成 ó + 一堆方块（U+FFFD），而且字节在解码那一步就丢了，
 * 不可逆。强制子进程用 UTF-8 输出，这是唯一可靠的解法。 */
const PY_ENV = {
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1',
  PYTHONLEGACYWINDOWSSTDIO: '0'
};

function pyRun(py, code, timeoutMs) {
  return new Promise(resolve => {
    execFile(py.bin, py.args.concat(['-c', code]), {
      timeout: timeoutMs || 8000,
      windowsHide: true,
      env: Object.assign({}, process.env, PY_ENV)
    }, (err, out) => resolve(err ? '' : String(out || '').trim()));
  });
}

/* 返回 {bin,args} 或 null。找到带 tdxaidata 的就直接缓存并返回；
 * 找不到也把「任意 Python 3」返回出去，让子进程报出真实的 import 错误。
 */
async function findPython() {
  if (PY_BIN) return PY_BIN;
  if (Date.now() - PY_TRIED < 30000 && PY_ANY) return PY_ANY;
  PY_TRIED = Date.now();
  PY_BIN = null; PY_ANY = null;
  for (const py of pyCandidates()) {
    const major = await pyRun(py, 'import sys;print(sys.version_info[0])');
    if (major !== '3') continue;
    if (!PY_ANY) PY_ANY = py;
    const ok = await pyRun(py, 'import tdxaidata;print(1)');
    if (ok === '1') { PY_BIN = py; return py; }
  }
  return PY_ANY;
}

function runPy(py, script, env, timeoutMs) {
  return new Promise(resolve => {
    execFile(py.bin, py.args.concat(['-c', script]), {
      timeout: timeoutMs || 25000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: Object.assign({}, process.env, PY_ENV, env || {})
    }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim();
      if (text) {
        try { return resolve(JSON.parse(text.split('\n').pop())); } catch (e) { /* 落到下面 */ }
      }
      resolve({
        ok: false,
        stage: 'python',
        error: (err && err.message) || String(stderr || '').slice(0, 300) || '无输出'
      });
    });
  });
}

/* ---------------- 响应工具 ---------------- */
function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 4 * 1024 * 1024) { req.destroy(new Error('请求体过大')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* ================= 历史日 K =================
 * 数据源用腾讯（web.ifzq.gtimg.cn），前复权。
 * 东财 push2his 也能用，但它会按 TLS 指纹断连（socket hang up），不适合做服务端批量拉取。
 * 腾讯每根 K 线只有 6 个字段：[日期, 开, 收, 高, 低, 成交量(手)]
 * 成交额、换手率前端用「量 × 价」「量 ÷ 流通股」近似，够回测用。
 */

function txCode(code) {
  const c = String(code).replace(/\D/g, '').slice(-6);
  /* 92xxxx 是北交所 2023 年启用的新号段（920000 起）。
   * 原来 /^[69]/ 一刀切成 sh，北交所的票全被当成沪市查，日K 一根都拿不到。 */
  if (/^9[2-9]/.test(c)) return 'bj' + c; // 920xxx 北交所
  if (/^9/.test(c)) return 'sh' + c;      // 900xxx 沪B
  if (/^6/.test(c)) return 'sh' + c;      // 60/68 沪A（含科创板）
  if (/^5/.test(c)) return 'sh' + c;      // 沪市基金
  if (/^(4|8)/.test(c)) return 'bj' + c;  // 北交所 43/83/87/88
  return 'sz' + c;                        // 00/30/12/15/16
}

function klineCacheFile(code) {
  return path.join(DATA_DIR, 'kline', code + '.json');
}

/* ---------- 5 日均量：算「真实量比」的底座 ----------
 * 量比 = 今日成交量 ÷ (过去5日平均每分钟成交量 × 当日已开盘分钟数)
 *      = 今日成交量 × 240 ÷ (5日均量 × 已开盘分钟数)
 *
 * 三个数据源（扶摇 / 新浪 / 通达信）都不给量比，以前只好填常数 1，
 * 结果「量比 > 1.5」这种最常见的条件永远是 0 只。
 * 但日 K 已经在本地缓存了 5000 多只，直接读盘就能把 5 日均量算出来，
 * 不用再打任何外部接口。
 *
 * 每只票返回 [前5日量和(截至最后一天), 前5日量和(截至今天), 最后一天量]，单位「手」。
 * 为什么要两个和：
 *   盘前测的是「最后一天」的量比 → 要用最后一天之前那 5 天；
 *   盘中测的是「今天」的量比     → 要用今天之前那 5 天（也就是最后一天往前推）。
 * 差一天，量比能差 20%，所以两个都算好，前端按场景取。
 */
let VOL5 = { at: 0, day: '', map: null };

function ymdLocal(d) {
  const t = d || new Date();
  return '' + t.getFullYear()
    + String(t.getMonth() + 1).padStart(2, '0')
    + String(t.getDate()).padStart(2, '0');
}

function buildVol5() {
  const dir = path.join(DATA_DIR, 'kline');
  const map = {};
  if (!fs.existsSync(dir)) return map;
  const today = ymdLocal(new Date());
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^\d{6}\.json$/.test(f)); } catch (e) { return map; }
  for (const f of files) {
    const code = f.slice(0, 6);
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    const bars = (o && o.bars) || [];
    /* 今天那根是半截的，不能进「过去 5 日」 */
    const hist = bars.filter(b => String(b[0]).replace(/-/g, '') < today);
    if (hist.length < 6) continue;
    const last6 = hist.slice(-6);
    const v = last6.map(b => +b[5]);
    if (v.some(x => !(x > 0))) continue;
    /* sumA = 最后一天之前 5 天；sumB = 今天之前 5 天 */
    const sumA = v[0] + v[1] + v[2] + v[3] + v[4];
    const sumB = v[1] + v[2] + v[3] + v[4] + v[5];
    map[code] = [Math.round(sumA), Math.round(sumB), Math.round(v[5])];
  }
  return map;
}

function vol5Payload() {
  const now = Date.now();
  if (!VOL5.map || now - VOL5.at > 10 * 60 * 1000) {
    VOL5.map = buildVol5();
    VOL5.at = now;
    VOL5.day = new Date().toISOString().slice(0, 10);
  }
  return VOL5;
}

/* ===== vol5 的异步版 =====
 * 老实现是同步读 data/kline 下几千个 JSON（实测 5240 个文件 / 24 MB / 5.8 秒），
 * 而且是**同步**读 —— 这 5.8 秒里整个服务端事件循环被卡死，页面同时在等的
 * 行情、日K、新闻全排在它后面，首屏就显得「拉行情特别慢」。
 *
 * 现在三件事一起做：
 *   1. 改成异步批量读（并发 32），不再阻塞事件循环；
 *   2. 算完把结果落一份 data/vol5-cache.json —— 下次启动读 1 个文件而不是 5240 个；
 *   3. 服务起来后后台预热一次，等页面来要的时候基本已经好了。
 * 缓存按「本地日期 + 日K文件数」失效：同一天内新补的日K会改变文件数，自然触发重算。 */
/* 注意：DATA_DIR 在文件更下面才声明，这里只能惰性拼路径，
 * 写成 `const VOL5_CACHE = path.join(DATA_DIR, ...)` 会在加载时 TDZ 报错。 */
function vol5CacheFile() { return path.join(DATA_DIR, 'vol5-cache.json'); }

function klineDirSig() {
  const dir = path.join(DATA_DIR, 'kline');
  try {
    return { day: ymdLocal(new Date()), n: fs.readdirSync(dir).filter(f => /^\d{6}\.json$/.test(f)).length };
  } catch (e) { return { day: ymdLocal(new Date()), n: 0 }; }
}

async function buildVol5Async() {
  const dir = path.join(DATA_DIR, 'kline');
  const map = {};
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter(f => /^\d{6}\.json$/.test(f)); } catch (e) { return map; }
  const today = ymdLocal(new Date());
  const CONC = 32;
  for (let i = 0; i < files.length; i += CONC) {
    const batch = files.slice(i, i + CONC);
    const items = await Promise.all(batch.map(async f => {
      try {
        const o = JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8'));
        return [f.slice(0, 6), o];
      } catch (e) { return null; }
    }));
    for (const it of items) {
      if (!it) continue;
      const code = it[0];
      const bars = (it[1] && it[1].bars) || [];
      /* 今天那根是半截的，不能进「过去 5 日」 */
      const hist = bars.filter(b => String(b[0]).replace(/-/g, '') < today);
      if (hist.length < 6) continue;
      const v = hist.slice(-6).map(b => +b[5]);
      if (v.some(x => !(x > 0))) continue;
      const sumA = v[0] + v[1] + v[2] + v[3] + v[4];
      const sumB = v[1] + v[2] + v[3] + v[4] + v[5];
      map[code] = [Math.round(sumA), Math.round(sumB), Math.round(v[5])];
    }
  }
  return map;
}

let VOL5_BUSY = null;
async function vol5Load() {
  const now = Date.now();
  if (VOL5.map && now - VOL5.at < 10 * 60 * 1000) return VOL5;
  if (VOL5_BUSY) return VOL5_BUSY;              /* 同一时刻只算一次，别被并发请求各算一遍 */
  VOL5_BUSY = (async () => {
    const sig = klineDirSig();
    if (!VOL5.map) {
      try {
        const c = JSON.parse(await fs.promises.readFile(vol5CacheFile(), 'utf8'));
        if (c && c.day === sig.day && c.n === sig.n && c.map && typeof c.map === 'object') {
          VOL5 = { at: now, day: sig.day, map: c.map };
          return VOL5;
        }
      } catch (e) { /* 没缓存就重算 */ }
    }
    const map = await buildVol5Async();
    VOL5 = { at: now, day: sig.day, map: map };
    try { await fs.promises.writeFile(vol5CacheFile(), JSON.stringify({ day: sig.day, n: sig.n, map: map }), 'utf8'); } catch (e) {}
    return VOL5;
  })();
  try { return await VOL5_BUSY; } finally { VOL5_BUSY = null; }
}

/* ===== 全市场快照整包（见 /api/snap） =====
 * 新浪这个接口一页最多 100 条，5500 只票 = 56 个请求，浏览器必须等最后一个回来
 * 才能排序 —— 这就是「拉行情慢」的主要体感来源。改成服务端一次拉齐、整包下发：
 * 浏览器只发 1 个请求，页面这边少 55 次往返、55 次 JSON 解析。
 * 外层再留 8 秒共享缓存，切页面重绘不会重复打上游；8 秒对分钟级盯盘没有影响。 */
let SNAP = { at: 0, rows: [] };
let SNAP_BUSY = null;
const SNAP_TTL = 8000;

function sinaPageUrl(page, per) {
  return 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/'
    + 'Market_Center.getHQNodeData?page=' + page + '&num=' + per
    + '&sort=symbol&asc=1&node=hs_a';
}

async function sinaPage(page, per) {
  const r = await upstream(sinaPageUrl(page, per), 'GET', {
    'Referer': 'https://finance.sina.com.cn/',
    'Accept': '*/*'
  }, null, 15000);
  if (r.status !== 200) throw new Error('sina HTTP ' + r.status);
  const arr = JSON.parse(r.body);
  if (!Array.isArray(arr)) throw new Error('sina 返回格式异常');
  return arr;
}

async function snapBuild() {
  const per = 100, maxPage = 80, CONC = 10;
  const first = await sinaPage(1, per);         /* 第一页单独来：拿不到就直接报错 */
  const all = first.slice();
  let page = 2;
  while (page <= maxPage) {
    const batch = [];
    for (let i = 0; i < CONC && page <= maxPage; i++, page++) batch.push(page);
    const rs = await Promise.all(batch.map(p => sinaPage(p, per).catch(() => null)));
    let short = false;
    rs.forEach(rows => {
      if (Array.isArray(rows)) {
        all.push.apply(all, rows);
        if (rows.length < per) short = true;    /* 有不满页的，说明到底了 */
      }
    });
    if (short) break;
  }
  return all;
}

/* ---------- 行业分类（补东财 f100） ----------
 * 为什么要有这一块：
 *   行业字段（sector）以前只有东财 push2 的 f100 给。东财的 qt 接口对一部分
 *   IP 是直接断连（socket hang up，TLS 握手能成、请求发出去就被掐），
 *   于是快照里 5581 只票的行业全空 —— 看着只是少一列，实际影响的是评分：
 *   sectorZt（同板块涨停数）/ sectorChg（板块涨幅中位）/ sectorSize 全部归零，
 *   「板块里 3 只涨停」这类加分永远拿不到，七档评级整体偏保守。
 *
 * 用什么补：
 *   东财另一条通道 datacenter-web 没被掐（它和 push2 是两个不同的网关）。
 *   RPT_BOARD_CONSTITUENT 里存着全量「股票 × 板块」对应关系，
 *   BOARD_TYPE_NEW="2" 就是行业，16977 条，pageSize=5000 四页拉完。
 *
 * 口径对齐：
 *   同一只票可能同时挂在三级行业上（银行Ⅱ / 银行 / 股份制银行Ⅲ）。
 *   东财 f100 给的是不带罗马数字的那一级（「银行」「通信设备」），
 *   所以优先选没有 Ⅱ/Ⅲ/Ⅳ/Ⅴ 后缀的，其次选最短的。
 *
 * 缓存：
 *   行业一天最多变一次，缓存 12 小时并落盘 data/sector-map.json；
 *   拉失败就用盘上那份（哪怕过期），总比全空强。 */
const SECTOR = { at: 0, map: null, busy: null };
const SECTOR_TTL = 12 * 3600 * 1000;
const sectorFile = () => path.join(DATA_DIR, 'sector-map.json');

/* ---------- 远端版本策略（只对 A 版） ----------
 * 要的效果：发了新版，旧版一打开就被拦下，逼着换包。
 *
 * 为什么不能只靠页面里那张 VER_TTL 表：旧包的代码已经刻在用户硬盘上了，
 * 它自己那张表永远不会更新。所以必须有一份「远端说了算」的清单。
 *
 * 页面不直接连 GitHub，只问本机 /api/version：
 *   · 桌面端由这里多源竞速（jsDelivr / ghfast / raw / ghproxy），
 *     国内直连 raw.githubusercontent.com 基本是超时，jsDelivr 通常最快；
 *   · 全部失败就回退到上一次落盘的结果（标 stale），一个源都没有才 ok:false。
 *
 * 只锁 A 版，而且必须是真打包出来的 exe（IS_SEA）。源码模式跑 node server.js
 * 时 IS_SEA=false，怎么改代码都不会被自己锁在门外。 */
const GH_OWNER = 'huangJUN6666';
const GH_REPO = '0-1';
const GH_BRANCH = 'main';
/* 缓存 5 分钟：发版后旧版最多 5 分钟就被拦下。原来 30 分钟太钝 ——
   紧急下架一个版本时，用户开开关关半小时都还在放行。 */
const VER_CACHE_MS = 5 * 60 * 1000;
/* 五个源。jsDelivr 放最后：它对 @main 有十几小时 CDN 缓存，实测会出现
   「新版本发了两小时，它还在返回旧版本号」。取最高版本的逻辑能兜住这种滞后，
   但没必要让它抢在最前面。 */
const VER_SOURCES = [
  /* 打头这个走 GitHub 官方 API，不经过任何镜像缓存 —— 实测镜像（ghfast /
     gh-proxy / jsDelivr）都会缓存 raw 内容，新版发出去几分钟内它们还在给旧号。
     API 这条路每次都是最新的，代价是每小时 60 次的匿名额度，够用。 */
  { url: 'https://api.github.com/repos/' + GH_OWNER + '/' + GH_REPO + '/contents/version.json',
    accept: 'application/vnd.github.raw' },
  'https://ghfast.top/https://raw.githubusercontent.com/' + GH_OWNER + '/' + GH_REPO + '/' + GH_BRANCH + '/version.json',
  'https://gh-proxy.com/https://raw.githubusercontent.com/' + GH_OWNER + '/' + GH_REPO + '/' + GH_BRANCH + '/version.json',
  'https://raw.githubusercontent.com/' + GH_OWNER + '/' + GH_REPO + '/' + GH_BRANCH + '/version.json',
  'https://ghproxy.net/https://raw.githubusercontent.com/' + GH_OWNER + '/' + GH_REPO + '/' + GH_BRANCH + '/version.json',
  'https://cdn.jsdelivr.net/gh/' + GH_OWNER + '/' + GH_REPO + '@' + GH_BRANCH + '/version.json'
];
const verFile = () => path.join(DATA_DIR, 'version-cache.json');
const VER = { data: null, at: 0, src: '', busy: null };

/* 极简 GET：只要文本。重定向跟一次（jsDelivr 有时 302 到 CDN 节点）。
   accept 用来问 api.github.com 要原始文件（Accept: application/vnd.github.raw）。 */
function httpText(url, timeoutMs, hop, accept) {
  return new Promise((resolve, reject) => {
    let lib;
    try { lib = new URL(url).protocol === 'https:' ? https : http; }
    catch (e) { return reject(e); }
    const req = lib.get(url, {
      headers: {
        'User-Agent': 'alpha-version-check/1.0',
        'Accept': accept || 'application/json',
        'Cache-Control': 'no-cache'
      }
    }, r => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && (hop || 0) < 2) {
        r.resume();
        let next;
        try { next = new URL(r.headers.location, url).toString(); } catch (e) { return reject(e); }
        return resolve(httpText(next, timeoutMs, (hop || 0) + 1, accept));
      }
      if (r.statusCode !== 200) {
        r.resume();
        return reject(new Error('HTTP ' + r.statusCode));
      }
      let buf = '';
      r.setEncoding('utf8');
      r.on('data', d => {
        buf += d;
        if (buf.length > 64 * 1024) { try { r.destroy(); } catch (e) {} reject(new Error('too large')); }
      });
      r.on('end', () => resolve(buf));
    });
    req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('timeout')); } catch (e) {} });
    req.on('error', reject);
  });
}

/* 校验并规整远端那份 JSON。字段不全就整份丢掉 —— 宁可不锁，也不能按半份配置乱锁。 */
function verNorm(o) {
  if (!o || typeof o !== 'object') return null;
  const ok3 = v => /^\d+\.\d+\.\d+$/.test(String(v || ''));
  if (!ok3(o.latest)) return null;
  let min = ok3(o.min) ? String(o.min) : String(o.latest);
  /* 配反了（min 比 latest 还高）以 latest 为准，别把人锁死在一个不存在的版本上 */
  if (cmpVer(min, o.latest) > 0) min = String(o.latest);
  return {
    latest: String(o.latest),
    min: min,
    url: typeof o.url === 'string' ? o.url.slice(0, 500) : '',
    note: typeof o.note === 'string' ? o.note.slice(0, 500) : '',
    pub: typeof o.pub === 'string' ? o.pub.slice(0, 40) : ''
  };
}

/* 闸门开关：真·打包 A 版才开。开发态永远放行。 */
function isGateOn() {
  try { return IS_SEA && edition() === 'A'; } catch (e) { return false; }
}

function verOut(d, src, stale) {
  return {
    ok: true,
    gate: isGateOn(),
    cur: myVer(),
    latest: d.latest,
    min: d.min,
    url: d.url,
    note: d.note,
    pub: d.pub,
    src: src || '',
    at: VER.at,
    stale: !!stale
  };
}

/* 多源并发，全部收完取「版本号最高」的那份。总预算 6 秒。
   不能"谁先到用谁"：jsDelivr 对 @main 有十几小时 CDN 缓存，发新版后它可能
   还返回旧的 min，旧版就锁不住了。取最高版本天然免疫缓存滞后 —— 只要有
   任何一个源拿到了新版本，就以新的为准。全挂则返回 null，交给上层用盘上缓存。 */
function verRace(timeoutMs) {
  return new Promise((resolve) => {
    const list = VER_SOURCES || [];
    if (!list.length) return resolve(null);

    let left = list.length;
    const got = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (!got.length) return resolve(null);
      let best = got[0];
      for (let i = 1; i < got.length; i++) {
        if (cmpVer(got[i].j.latest, best.j.latest) > 0) best = got[i];
      }
      resolve(best);
    };

    const timer = setTimeout(finish, Math.max(1200, timeoutMs || 3200));
    if (timer.unref) timer.unref();

    list.forEach(item => {
      const src = typeof item === 'string' ? item : item.url;
      const acc = typeof item === 'string' ? null : item.accept;
      httpText(src, 3000, 0, acc).then(t => {
        let j = null;
        try { j = verNorm(JSON.parse(t)); } catch (e) { j = null; }
        if (j) got.push({ j, src });
      }).catch(() => { /* 这个源挂了，等别的 */ }).then(() => {
        if (--left === 0) { clearTimeout(timer); finish(); }
      });
    });
  });
}

async function verLoad(force) {
  const now = Date.now();
  if (!force && VER.data && now - VER.at < VER_CACHE_MS) return verOut(VER.data, VER.src, false);
  if (VER.busy) return VER.busy;

  VER.busy = (async () => {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(verFile(), 'utf8')); } catch (e) { /* 没缓存 */ }
    if (!force && disk && disk.data && now - (disk.at || 0) < VER_CACHE_MS) {
      VER.data = disk.data; VER.at = disk.at || now; VER.src = 'disk';
      return verOut(VER.data, 'disk', false);
    }
    let got = null;
    try { got = await verRace(3200); } catch (e) { /* 全部源都挂了，往下用盘上的 */ }
    if (got) {
      VER.data = got.j; VER.at = now; VER.src = got.src;
      try { fs.writeFileSync(verFile(), JSON.stringify({ at: now, data: got.j })); } catch (e) { /* 只读目录就算了 */ }
      return verOut(VER.data, got.src, false);
    }
    if (disk && disk.data) {
      VER.data = disk.data; VER.at = disk.at || 0; VER.src = 'disk';
      return verOut(VER.data, 'disk', true);
    }
    return { ok: false, gate: isGateOn(), cur: myVer(), error: '版本清单取不到（网络不通或仓库不可达）' };
  })();

  try { return await VER.busy; } finally { VER.busy = null; }
}

function sectorReadDisk() {
  try {
    const o = JSON.parse(fs.readFileSync(sectorFile(), 'utf8'));
    if (o && o.map && o.at && Object.keys(o.map).length) return o;
  } catch (e) { /* 没有就算了 */ }
  return null;
}

async function sectorBuild() {
  const acc = Object.create(null);              /* code -> [{name, cnt}...] */
  const cols = 'SECURITY_CODE,BOARD_NAME,TOTAL_COUNT';
  for (let pn = 1; pn <= 8; pn++) {
    const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
      + '?reportName=RPT_BOARD_CONSTITUENT&columns=' + cols
      + '&pageSize=5000&pageNumber=' + pn
      + '&filter=' + encodeURIComponent('(BOARD_TYPE_NEW="2")');
    const r = await upstream(url, 'GET', { 'Referer': 'https://data.eastmoney.com/' }, null, 20000);
    if (r.status !== 200) throw new Error('行业报表 HTTP ' + r.status);
    let j;
    try { j = JSON.parse(r.body.toString('utf8')); }
    catch (e) { throw new Error('行业报表解析失败'); }
    if (!j || j.success === false) throw new Error('行业报表：' + ((j && j.message) || '返回异常'));
    const d = (j.result && j.result.data) || [];
    d.forEach(x => {
      const c = String(x.SECURITY_CODE || '').replace(/\D/g, '').slice(-6);
      const nm = String(x.BOARD_NAME || '').trim();
      const cnt = Number(x.TOTAL_COUNT) || 0;
      if (c.length !== 6 || !nm) return;
      (acc[c] || (acc[c] = [])).push({ name: nm, cnt: cnt });
    });
    if (d.length < 5000) break;
  }
  const map = {};
  Object.keys(acc).forEach(c => {
    const list = acc[c];
    /* 东财行业分三级，而且板块代码编不进层级（汽车 1211 是一级，乘用车 1262 却是
     * 二级），所以只能靠「成分股家数」判：一级最粗、成分最多，三级最细、成分最少。
     *   ｜中芯国际  电子 523 / 半导体 188 / 集成电路制造 8
     *   ｜宁德时代  电力设备 414 / 电池 108 / 锂电池 33
     *   ｜海康威视  计算机 3xx / 计算机设备 1xx / 安防设备 2x
     * f100 给的是**二级**，正好是中间那一档。两只票的层级就取更细的那个。
     * 银行这类二级名带罗马数字后缀（银行Ⅱ），f100 写的是「银行」，去掉后缀对齐。 */
    const sorted = list.slice().sort((a, b) => b.cnt - a.cnt);   /* 粗 → 细 */
    const pick = (sorted.length >= 2 ? sorted[1] : sorted[0]).name;
    const name = String(pick || '').replace(/[ⅡⅢⅣⅤ]+$/, '').trim();
    if (name) map[c] = name;
  });
  if (!Object.keys(map).length) throw new Error('行业报表没有数据');
  return map;
}

async function sectorLoad() {
  const now = Date.now();
  if (SECTOR.map && now - SECTOR.at < SECTOR_TTL) return SECTOR.map;
  if (SECTOR.busy) return SECTOR.busy;
  SECTOR.busy = (async () => {
    const disk = sectorReadDisk();
    if (disk && now - disk.at < SECTOR_TTL) {
      SECTOR.map = disk.map; SECTOR.at = disk.at;
      return SECTOR.map;
    }
    try {
      const map = await sectorBuild();
      SECTOR.map = map; SECTOR.at = Date.now();
      try { fs.writeFileSync(sectorFile(), JSON.stringify({ at: SECTOR.at, map: map })); }
      catch (e) { /* 写不了盘不影响本次使用 */ }
      return map;
    } catch (e) {
      if (disk && disk.map) { SECTOR.map = disk.map; SECTOR.at = disk.at; return SECTOR.map; }
      throw e;
    }
  })();
  try { return await SECTOR.busy; } finally { SECTOR.busy = null; }
}

/* 把行业贴到快照行上。快照本身是新浪的（不带行业），这里按代码补。
 * 结果按「快照时间 + 行业表时间」做记忆，别每次请求都遍历 5581 行。 */
let SNAP_SEC = { snapAt: 0, secAt: 0, rows: null };
function snapWithSector(v, sec) {
  if (!sec) return v.rows;
  if (SNAP_SEC.rows && SNAP_SEC.snapAt === v.at && SNAP_SEC.secAt === SECTOR.at) return SNAP_SEC.rows;
  const rows = v.rows.map(r => {
    if (r.sector && r.sector !== '—') return r;
    const s = sec[String(r.code || '').slice(-6)];
    return s ? Object.assign({}, r, { sector: s }) : r;
  });
  SNAP_SEC = { snapAt: v.at, secAt: SECTOR.at, rows: rows };
  return rows;
}

async function snapLoad() {
  const now = Date.now();
  if (SNAP.rows.length && now - SNAP.at < SNAP_TTL) return SNAP;
  if (SNAP_BUSY) return SNAP_BUSY;              /* 并发请求共用同一次拉取 */
  SNAP_BUSY = (async () => {
    try {
      const rows = await snapBuild();
      if (rows && rows.length) SNAP = { at: Date.now(), rows: rows };
    } catch (e) { /* 拉失败就沿用上一次的快照，别把页面直接打空 */ }
    return SNAP;
  })();
  try { return await SNAP_BUSY; } finally { SNAP_BUSY = null; }
}

/* 周期归一：day / week / month。年线不单独抓，前端拿月线 12 根聚一根。 */
function klPeriod(p) {
  const s = String(p || '').toLowerCase();
  return (s === 'week' || s === 'month') ? s : 'day';
}

/* 一只票一个 JSON，日线和月线都塞在里面：
 *   { code, at, req, bars:[...], m:{ at, req, bars:[...] } }
 * 日线在顶层是为了兼容老代码（vol5 / 异动扫描 / 回测都直接读 o.bars）。 */
function readKlineCache(code, days, period) {
  const per = klPeriod(period);
  try {
    const f = klineCacheFile(code);
    if (!fs.existsSync(f)) return null;
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    const node = per === 'day' ? o : o.m;
    if (!node) return null;
    if (node.at !== new Date().toISOString().slice(0, 10)) return null;   // 隔天就重拉
    const bars = node.bars;
    if (!Array.isArray(bars) || bars.length < Math.min(days, per === 'day' ? 30 : 12)) return null;
    /* 缓存是按「上次要了多少天」拉下来存多少根，可能比这次要的多得多。
     * 不截断的话，要 4 天会拿到从几个月前开始的一整段，取末尾当天数据的人
     * 就全错了。统一返回最近 N 根。 */
    /* 但「不够」有两种：一是上游当时少给了（腾讯 WAF 拦过、或新票只回一部分），
     * 二是这只票上市本来就没那么久。用 req 区分开 ——
     *   上次只要过 101 天 → 缓存 101 根，这次要 250 天必须重拉；
     *   上次要过 250 天还只有 101 根 → 这就是它的全部历史，别白跑一趟。
     * 老缓存没有 req 字段，按 bars.length 兜底，等于「下次要更多就重拉一次」。 */
    const req = Math.max(+node.req || 0, bars.length);
    if (bars.length < days && req < days) return null;
    return bars.slice(-Math.min(days, bars.length));
  } catch (e) { return null; }
}

/* 备用日K源：新浪。腾讯的 WAF 会在批量请求时随机拦截，被拦的那只票
 * 整条 K 线都没有，火花线和回测会空一大片。
 * 东财 push2his 用不了 —— 它按 TLS 指纹拒连 Node，只能靠新浪兜底。
 * 注意：新浪给的是不复权价，长时间跨除权的回测会有跳空。 */
async function klineFromSina(code, days) {
  const sym = txCode(code);
  const url = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/'
    + 'CN_MarketData.getKLineData?symbol=' + sym
    + '&scale=240&ma=no&datalen=' + Math.min(1000, days);
  try {
    const r = await upstream(url, 'GET', { 'Referer': 'https://finance.sina.com.cn/' }, null, 15000);
    const arr = JSON.parse(r.body);
    if (!Array.isArray(arr)) return [];
    return arr.map(o => [
      String(o.day || '').slice(0, 10),
      +o.open,
      +o.close,
      +o.high,
      +o.low,
      Math.round((+o.volume || 0) / 100)      // 新浪给股数，统一换成手
    ]).filter(a => a[0] && a[2] > 0);
  } catch (e) {
    return [];
  }
}

/* 月线专用：东财 push2his，klt=103，**不复权**。
 *
 * 为什么不用前复权：腾讯和东财的前复权都是「减法复权」（现价 − 累计分红送股），
 * 茅台这种上市二十多年、分红送股多的票，2001 年的前复权价会被算成 −312 元，
 * 画出来整张图没法定刻度（年线图上会出现 −99 的刻度线）。
 * 同花顺用的是等比复权，所以不会负；我们要么自己实现等比复权，
 * 要么直接用真实成交价。月线/年线看的是大趋势和量级，不复权更直观，
 * 图注里会写明「不复权」，不含糊。
 *
 * 东财一次能给全部历史（茅台 303 根月线，2001 年至今），比腾讯的 125 根长得多。 */
async function klineMonthFromEm(code, days) {
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + secidOf(code)
    + '&klt=103&fqt=0&beg=0&end=20500101&lmt=' + Math.min(600, Math.max(24, days))
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56';
  try {
    const r = await upstream(url, 'GET', { 'Referer': 'https://quote.eastmoney.com/' }, null, 15000);
    const j = JSON.parse(r.body.toString('utf8'));
    const k = (j && j.data && j.data.klines) || [];
    return k.map(s => {
      const a = String(s).split(',');
      return [a[0], +a[1], +a[2], +a[3], +a[4], Math.round(+a[5] || 0)];
    }).filter(b => b[0] && b[2] > 0);
  } catch (e) { return []; }
}

/* 月线第二兜底：同花顺扶摇（官方 REST，X-api-key 鉴权）。
 *
 * 只在东财给不出月线时用（限流 / 北交所历史短）。实测口径能直接对齐：
 *   adjust=none 不复权（与东财一致）
 *   volume 单位是「股」，除以 100 换成手 —— 2026-11 茅台 52932896 股 = 529329 手，
 *   与东财缓存里同一根一模一样
 *   date_ms 是「当月最后一个交易日 00:00 +08:00」的 UTC 毫秒，+8h 后取 ISO 日期即对
 *
 * 两个坑：
 *   1. 千万别用 adjust=forward。扶摇的前复权也是减法复权，茅台 2017-01 会算成 28.34 元
 *      （真实 334.15），越往前越低，迟早穿到负数 —— 和腾讯 qfqmonth 同一个毛病。
 *   2. 窗口必须 ≤10 年，超一天就回 code=1003「must span at most 10 years」。
 *      所以只取 3620 天（约 120 根月线），够 60/120 档，不够 240 档和 30 年年线。
 */
function thsCode(code) {
  const c = String(code || '').trim();
  if (/^(4|8|92)/.test(c)) return c + '.BJ';
  if (/^(6|9|5)/.test(c)) return c + '.SH';
  return c + '.SZ';
}
async function klineMonthFromFy(code, days) {
  const key = String((readSecrets() || {}).fuyaoKey || '');
  if (!key) return [];
  const end = Date.now();
  const start = end - 3620 * 864e5;            /* 留 30 天余量，稳稳在 10 年内 */
  const q = 'thscodes=' + encodeURIComponent(thsCode(code))
    + '&interval=1mo&adjust=none&start=' + start + '&end=' + end;
  try {
    const r = await upstream('https://fuyao.aicubes.cn/api/a-share/prices/historical-batch?' + q,
      'GET', { 'X-api-key': key, 'Accept': 'application/json' }, null, 20000);
    const j = JSON.parse(r.body.toString('utf8'));
    if (!j || Number(j.code) !== 0) return [];
    const groups = (j.data && j.data.item) || [];
    const raw = (groups[0] && groups[0].item) || [];
    return raw.map(b => {
      const ymd = new Date(Number(b.date_ms) + 8 * 3600e3).toISOString().slice(0, 10);
      return [ymd, +b.open_price, +b.close_price, +b.high_price, +b.low_price,
        Math.round((+b.volume || 0) / 100)];
    }).filter(b => b[0] && b[2] > 0).slice(-Math.max(24, days));
  } catch (e) { return []; }
}

/* 日 / 周 / 月线抓取。日线和周线走腾讯（前复权，跟回测口径一致），
 * 月线走东财不复权（原因见 klineMonthFromEm）。
 * 年线不抓：月线 12 根聚一根，省 1/3 的请求量，前端聚合还能跟着实时价动。 */
async function fetchKlineOne(code, days, period) {
  const per = klPeriod(period);
  const cached = readKlineCache(code, days, per);
  if (cached) return { code, bars: cached, hit: true, period: per };

  const tx = txCode(code);
  const want = Math.min(per === 'day' ? 1000 : 640, days);
  let bars = [];
  let waf = false;

  if (per === 'month') {
    bars = await klineMonthFromEm(code, want);
    /* 东财限流回空 body，或者北交所历史短得可怜 —— 先问扶摇（它是批量接口，单只也收，
     * 北交所同样给，口径和东财一模一样）。扶摇也没给，最后才退腾讯。 */
    if (bars.length < 12) {
      const fy = await klineMonthFromFy(code, want);
      if (fy.length > bars.length) bars = fy;
    }
    /* 腾讯的不复权月线（不带 qfq 参数）。
     * 北交所不走腾讯：腾讯对 bj 前缀一律回 WAF 页面，请求了也是白费，
     * 还会被误判成「被封了」触发整轮同步退避。 */
    if (!bars.length && !/^(4|8|9)/.test(code)) {
      try {
        const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='
          + tx + ',month,,,' + Math.min(640, want);
        const r = await upstream(url, 'GET', { 'Referer': 'https://gu.qq.com/' }, null, 15000);
        const txt = r.body.toString('utf8');
        if (/^\s*<(!doctype|html)/i.test(txt)) { waf = true; throw new Error('WAF'); }
        const j = JSON.parse(txt);
        const d = (j && j.data && j.data[tx]) || {};
        const raw = d.month || [];
        bars = raw.map(a => [a[0], +a[1], +a[2], +a[3], +a[4], +a[5]])
          .filter(a => a[0] && a[2] > 0);
      } catch (e) { /* 两个源都没给，就是真没有 */ }
    }
  } else {
    const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='
      + tx + ',' + per + ',,,' + want + ',qfq';
    try {
      const r = await upstream(url, 'GET', { 'Referer': 'https://gu.qq.com/' }, null, 15000);
      const txt = r.body.toString('utf8');
      /* WAF 拦下来的时候回的是 501 的 HTML，不是 JSON。当成「没数据」处理会写坏缓存，
       * 全市场同步还会把每只票都标成「已拉过」，第二天全是空图。 */
      if (/^\s*<(!doctype|html)/i.test(txt)) { waf = true; throw new Error('WAF'); }
      const j = JSON.parse(txt);
      const d = (j && j.data && j.data[tx]) || {};
      /* 前复权键是 qfqday / qfqweek，没复权的键是 day / week */
      const raw = d['qfq' + per] || d[per] || [];
      bars = raw.map(a => [
        a[0], +a[1], +a[2], +a[3], +a[4], +a[5]
      ]).filter(a => a[0] && a[2] > 0);
    } catch (e) {
      bars = [];                       /* 被 WAF 拦了就落到备用源 */
    }
  }

  /* 新浪只有日线（scale=240），月线/周线只能靠腾讯，拿不到就是没有 */
  if (per === 'day' && bars.length < Math.min(days, 60) / 3) {
    const alt = await klineFromSina(code, days);
    if (alt.length > bars.length) bars = alt;
  }

  if (bars.length) {
    try {
      const dir = path.join(DATA_DIR, 'kline');
      fs.mkdirSync(dir, { recursive: true });
      const f = klineCacheFile(code);
      const today = new Date().toISOString().slice(0, 10);
      /* 读写同一份文件：日线走的时候要把已经存好的月线原样带回去，别互相覆盖 */
      let old = null;
      try { old = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { old = null; }
      const out = (old && typeof old === 'object') ? old : {};
      out.code = code;
      out.at = today;
      if (per === 'day') { out.req = want; out.bars = bars; }
      else { out.m = { at: today, req: want, bars: bars }; }
      fs.writeFileSync(f, JSON.stringify(out), 'utf8');
    } catch (e) { /* 缓存失败不影响返回 */ }
  }
  return { code, bars, hit: false, period: per, waf };
}

/* ================= 全市场 K 线同步 =================
 * 目标：5000+ 只票的日线和月线都落进 data/kline/，
 * 点开任意一只都能立刻出图，不用等网络。
 *
 * 为什么后台慢慢跑，而不是点一次拉一次：
 *   腾讯一次只给一只票一个周期，5500 只 × 2 个周期 = 11000 个请求。
 *   页面里现场拉只覆盖得到点到的那一只，翻十只就要等十次。
 *
 * 限速：4 并发，每个请求之后停 70ms。腾讯的 WAF 对突发很敏感，
 * 比这更急会被整域名拦掉（返回 501 页面），越急反而越慢。
 *
 * 断点续跑：当天已经缓存过的直接跳过，所以中途关了软件再打开，
 * 只会补没下过的那些，不会从第一只重来。
 */
const KLS = {
  running: false, total: 0, done: 0, ok: 0, fail: 0, skip: 0,
  startedAt: 0, endedAt: 0, cur: '', stop: false, day: '', err: ''
};
let KLS_BUSY = null;
/* 2 并发 + 400ms 间隔：东财 push2his 的限流比腾讯更紧，3 并发 / 150ms
 * 跑几只就开始回空 body（月线全丢）。这个速率约 5 个请求/秒，
 * 5500 只单周期约 18 分钟，慢但能跑完。 */
const KLS_CONC = 2;
const KLS_GAP = 400;

function klsStatus() {
  return {
    running: KLS.running, total: KLS.total, done: KLS.done,
    good: KLS.ok, fail: KLS.fail, skip: KLS.skip,
    startedAt: KLS.startedAt, endedAt: KLS.endedAt,
    cur: KLS.cur, day: KLS.day, err: KLS.err,
    pct: KLS.total ? Math.round(KLS.done / KLS.total * 100) : 0
  };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* 全市场代码表：优先用新浪快照（一次拿齐 5500 只），
 * 拿不到就退回本地 data/kline 目录里已经有的文件 —— 至少能把旧的补齐。 */
async function klAllCodes() {
  let codes = [];
  try {
    const v = await snapLoad();
    codes = (v.rows || []).map(r => String(r.code || r.symbol || '').replace(/\D/g, ''))
      .filter(c => /^\d{6}$/.test(c));
  } catch (e) { codes = []; }
  if (codes.length < 1000) {
    try {
      const fs2 = fs.readdirSync(path.join(DATA_DIR, 'kline'))
        .filter(f => /^\d{6}\.json$/.test(f)).map(f => f.slice(0, 6));
      if (fs2.length > codes.length) codes = fs2;
    } catch (e) { /* 目录还没建就是空 */ }
  }
  /* 沪深票排前面、北交所排后面：北交所一天成交额还不如一只中小盘，
   * 看的人少，放在最后同步，用户先点开的那批基本都已经好了。 */
  const bj = c => (/^(4|8|9)/.test(c) ? 1 : 0);
  return Array.from(new Set(codes)).sort((a, b) => bj(a) - bj(b));
}

/* 同步一只票的两个周期。已有当天缓存就只补缺的那个。 */
async function klSyncOne(code) {
  let got = 0, waf = false;
  const d = readKlineCache(code, 600, 'day');
  if (!d) {
    const r = await fetchKlineOne(code, 800, 'day');
    if (r.bars && r.bars.length) got++;
    else { if (r.waf) waf = true; return { ok: false, skip: false, waf }; }
  } else got++;
  const m = readKlineCache(code, 200, 'month');
  if (!m) {
    let r = await fetchKlineOne(code, 320, 'month');
    /* 东财限流时是「空 body 不是报错」，隔一秒再试一次基本就过了；
     * 真没这只票（新股 / 退市）才会连着两次都空。 */
    if (!(r.bars && r.bars.length) && !r.waf) {
      await sleep(1200);
      r = await fetchKlineOne(code, 320, 'month');
    }
    if (r.bars && r.bars.length) got++;
    else if (r.waf) waf = true;
  } else got++;
  return { ok: got > 0, skip: got === 2 && !!d && !!m, waf };
}

async function klSyncRun() {
  if (KLS.running) return KLS_BUSY;
  KLS.running = true;
  KLS.stop = false;
  KLS.done = KLS.ok = KLS.fail = KLS.skip = 0;
  KLS.startedAt = Date.now();
  KLS.endedAt = 0;
  KLS.err = '';
  KLS.day = new Date().toISOString().slice(0, 10);

  KLS_BUSY = (async () => {
    let codes = [];
    try {
      codes = await klAllCodes();
      KLS.total = codes.length;
      if (!codes.length) throw new Error('拿不到全市场代码表');
      let i = 0;
      let fails = 0;                      /* 连续失败计数：连续崩就歇一会儿 */
      const worker = async () => {
        while (!KLS.stop) {
          const idx = i++;
          if (idx >= codes.length) return;
          const code = codes[idx];
          KLS.cur = code;
          try {
            const r = await klSyncOne(code);
            /* 只有「被 WAF 拦」才累计退避计数。北交所、退市票这类「本来就没数据」
             * 也会 fail，但那是个别票的问题，不该把整轮同步停下来等两分钟。 */
            if (r.waf) { KLS.fail++; fails += 3; }
            else if (r.skip) { KLS.skip++; KLS.ok++; fails = 0; }
            else if (r.ok) { KLS.ok++; fails = 0; }
            else { KLS.fail++; }
          } catch (e) {
            KLS.fail++;
          }
          KLS.done++;
          /* 连着失败几只，多半是被 WAF 拦了。腾讯的封禁按分钟算，
           * 停 2 分钟再试；硬冲只会把域名拉得更黑，后面的票全废。 */
          if (fails >= 6) { fails = 0; await sleep(120000); }
          else await sleep(KLS_GAP);
        }
      };
      await Promise.all(Array.from({ length: KLS_CONC }, worker));
    } catch (e) {
      KLS.err = String((e && e.message) || e);
    } finally {
      KLS.running = false;
      KLS.endedAt = Date.now();
      KLS.cur = '';
      KLS_BUSY = null;
    }
  })();
  return KLS_BUSY;
}

function klSyncStop() { KLS.stop = true; }

/* 本地缓存覆盖情况：日线 / 月线各有多少只，今天同步过多少只。
 * 首页显示「已同步 3,214 / 5,412」用这个。
 * 5000 多个文件同步读会卡死事件循环（buildVol5 踩过这个坑），所以异步批量读 + 20 秒缓存。 */
let KLSTAT = { at: 0, v: null };
async function klStatAsync() {
  if (KLSTAT.v && Date.now() - KLSTAT.at < 20000) return KLSTAT.v;
  const dir = path.join(DATA_DIR, 'kline');
  let files = [];
  try { files = (await fs.promises.readdir(dir)).filter(f => /^\d{6}\.json$/.test(f)); } catch (e) { files = []; }
  const today = new Date().toISOString().slice(0, 10);
  let day = 0, mon = 0, fresh = 0;
  const CONC = 48;
  for (let i = 0; i < files.length; i += CONC) {
    const part = files.slice(i, i + CONC);
    const rs = await Promise.all(part.map(f =>
      fs.promises.readFile(path.join(dir, f), 'utf8').then(t => JSON.parse(t)).catch(() => null)
    ));
    rs.forEach(o => {
      if (!o) return;
      const dOk = Array.isArray(o.bars) && o.bars.length > 0;
      const mOk = !!(o.m && Array.isArray(o.m.bars) && o.m.bars.length > 0);
      if (dOk) day++;
      if (mOk) mon++;
      if (dOk && mOk && o.at === today && o.m.at === today) fresh++;
    });
  }
  const v = { files: files.length, day, mon, fresh, total: KLS.total || files.length };
  KLSTAT = { at: Date.now(), v };
  return v;
}

/* 原样返回上游 body；带 gz=1 且客户端支持时用 gzip 压一遍 */
function sendUpstream(req, res, buf, u, ctype) {
  const headers = {
    'Content-Type': ctype || 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Vary': 'Accept-Encoding'
  };
  const acceptGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (buf.length > 1200 && u.searchParams.get('gz') === '1' && acceptGzip) {
    const gz = zlib.gzipSync(buf, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(200, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(200, headers);
  res.end(buf);
}

/* 连通性探测白名单：只允许测这些行情域名 */
const PROBE_OK = /(^|\.)(eastmoney\.com|gtimg\.cn|10jqka\.com\.cn|51ifind\.com|aicubes\.cn|tushare\.pro|sinajs\.cn)$/;

/* 本机配置文件：AI 与数据源的密钥统一放这里，方便备份与手动编辑 */
const DATA_DIR = path.join(ROOT, 'data');

/* ---------- 异动偏离值的基准指数 ----------
 * 交易所口径是「个股涨跌幅 − 对应指数同期涨跌幅」：
 *   沪市（60/68）配上证综指，深市主板（00/001/002/003）配深证成指，
 *   创业板（30）配创业板指，科创板（68）配科创 50，北交所配北证 50。
 * 这几个指数的代码跟个股撞（000001 既是上证综指又是平安银行），
 * 所以不能走 /api/kline，单独开一个 /api/idx。 */
const IDX_LIST = [
  { k: 'sh', tx: 'sh000001', name: '上证指数' },
  { k: 'sz', tx: 'sz399001', name: '深证成指' },
  { k: 'cy', tx: 'sz399006', name: '创业板指' },
  { k: 'kc', tx: 'sh000688', name: '科创50' },
  { k: 'bj', tx: 'bj899050', name: '北证50' }
];
const IDX_MEM = {};      /* 当天内存缓存：k → bars */

/* 抓一份指数日 K。当天抓过就落盘 + 进内存，后续几毫秒。 */
async function idxBars(it, days) {
  const today = new Date().toISOString().slice(0, 10);
  const want = Math.max(40, Math.min(400, days || 90));
  const mem = IDX_MEM[it.k];
  if (mem && mem.at === today && mem.bars.length >= want) return mem.bars;
  const f = path.join(DATA_DIR, 'kline', 'idx-' + it.k + '.json');
  let row = null;
  try { row = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { row = null; }
  if (row && row.at === today && Array.isArray(row.bars) && row.bars.length >= want) {
    IDX_MEM[it.k] = { at: today, bars: row.bars };
    return row.bars;
  }
  let bars = [];
  try {
    const url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='
      + it.tx + ',day,,,' + Math.min(400, want) + ',qfq';
    const r = await upstream(url, 'GET', { 'Referer': 'https://gu.qq.com/' }, null, 15000);
    const j = JSON.parse(r.body);
    const d = (j && j.data && j.data[it.tx]) || {};
    const raw = d.qfqday || d.day || [];
    bars = raw.map(a => [a[0], +a[1], +a[2], +a[3], +a[4], +a[5]]).filter(a => a[0] && a[2] > 0);
  } catch (e) {
    bars = [];
  }
  /* 腾讯的 WAF 时不时把整个域名拦掉（返回一个 501 页面而不是 JSON），
   * 指数一拦就是五条全空，偏离值全算不出来 —— 换成新浪再来一次。 */
  if (!bars.length) {
    try {
      const url2 = 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/'
        + 'CN_MarketData.getKLineData?symbol=' + it.tx
        + '&scale=240&ma=no&datalen=' + Math.min(400, want);
      const r2 = await upstream(url2, 'GET', { 'Referer': 'https://finance.sina.com.cn/' }, null, 15000);
      const arr = JSON.parse(r2.body);
      if (Array.isArray(arr)) {
        bars = arr.map(o => [
          String(o.day || '').slice(0, 10),
          +o.open, +o.close, +o.high, +o.low,
          Math.round((+o.volume || 0) / 100)
        ]).filter(a => a[0] && a[2] > 0);
      }
    } catch (e) { bars = []; }
  }
  /* 抓不到就退回上一次落盘的旧数据 —— 偏离值差一天总比整块空白强 */
  if (!bars.length && row && Array.isArray(row.bars)) bars = row.bars;
  if (bars.length) {
    try {
      fs.mkdirSync(path.join(DATA_DIR, 'kline'), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ at: today, bars }), 'utf8');
      IDX_MEM[it.k] = { at: today, bars };
    } catch (e) { /* 缓存失败不影响返回 */ }
  }
  return bars;
}

/* 多源互补：同一个交易日的同一根 K，东财给全字段、同花顺给真实成交额和换手、
 * 腾讯只给价格。逐字段合并 —— 前面那个源里有真实值的就留着，缺的从后面的源补。
 * 这样东财被限流时不至于整屏空，同花顺少当天那根时也不至于少一行。 */
function mergeDays(lists) {
  const map = new Map();
  for (const list of lists) {
    for (const x of list || []) {
      if (!x || !x.d) continue;
      const cur = map.get(x.d);
      if (!cur) { map.set(x.d, Object.assign({}, x)); continue; }
      for (const k of ['o', 'c', 'h', 'l', 'v', 'amt', 'amp', 'chg', 'turn']) {
        const bad = cur[k] == null || cur[k] === 0 || !isFinite(cur[k]);
        if (bad && x[k] != null && x[k] !== 0 && isFinite(x[k])) cur[k] = x[k];
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
}

/* ---------- 真实日线明细（个股查询那一屏用） ----------
 * 那一屏要的不是「收盘价序列」，而是每一天真实的：开高低收、涨跌幅、振幅、
 * 换手率、成交额。三个源给的字段不一样：
 *   东财 push2his   全齐（f57 成交额、f58 振幅、f59 涨跌幅、f61 换手率 都是现成的）
 *   同花顺 10jqka   给 开高低收 / 成交量 / 成交额 / 换手率，涨跌幅和振幅按前收取算
 *   腾讯 / 新浪     只有价格和量，成交额得自己折、换手率得靠流通市值反推
 * 所以按 东财 → 同花顺 → 本机日K 的顺序问，谁先给就用谁。
 */
const DK_MEM = {};        /* code → { at, src, name, rows }，10 分钟内不重复问上游 */
let DK_EM_FAIL = 0;       /* 东财上一次失败的时间：被限流后先歇一会儿 */

function secidOf(code) {
  const c = String(code).replace(/\D/g, '').slice(-6);
  /* 920xxx 是北交所新号段，东财归在 market=0（深市那一侧）。
   * 原来 /^9\d/ 一刀切成 1.xxxxxx（沪市），北交所的票全查不到月线。 */
  if (/^9[2-9]/.test(c)) return '0.' + c;
  if (/^(60|68|900|5)/.test(c)) return '1.' + c;   /* 沪市 A / 科创 / 沪 B / 沪基金 */
  return '0.' + c;                                 /* 深市 / 创业板 / 北交所 43/83/87/88 */
}

async function dkEastmoney(code, n) {
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + secidOf(code)
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'
    + '&klt=101&fqt=1&end=20500101&lmt=' + n;
  const r = await upstream(url, 'GET', { 'Referer': 'https://quote.eastmoney.com/' }, null, 12000);
  const j = JSON.parse(r.body);
  const d = (j && j.data) || null;
  if (!d || !Array.isArray(d.klines) || !d.klines.length) return null;
  const rows = d.klines.map(s => {
    const a = String(s).split(',');
    return {
      d: a[0], o: +a[1], c: +a[2], h: +a[3], l: +a[4],
      v: +a[5], amt: +a[6], amp: +a[7], chg: +a[8], turn: +a[10]
    };
  }).filter(x => x.d && x.c > 0);
  if (!rows.length) return null;
  return { src: '东方财富', name: d.name || '', rows };
}

async function dkThs(code, n) {
  const c = String(code).replace(/\D/g, '').slice(-6);
  const url = 'https://d.10jqka.com.cn/v6/line/hs_' + c + '/01/last.js';
  const r = await upstream(url, 'GET', {
    'Referer': 'https://stockpage.10jqka.com.cn/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
  }, null, 12000);
  const s = String(r.body || '');
  const i = s.indexOf('('), k = s.lastIndexOf(')');
  if (i < 0 || k <= i) return null;
  const j = JSON.parse(s.slice(i + 1, k));
  const lines = String(j.data || '').split(';').filter(Boolean);
  if (!lines.length) return null;
  const all = lines.map(t => {
    const a = t.split(',');
    const dd = a[0] || '';
    return {
      d: dd.slice(0, 4) + '-' + dd.slice(4, 6) + '-' + dd.slice(6, 8),
      o: +a[1], h: +a[2], l: +a[3], c: +a[4],
      v: Math.round((+a[5] || 0) / 100), amt: +a[6] || 0,
      turn: +a[7] || null, amp: null, chg: null
    };
  }).filter(x => x.d.length === 10 && x.c > 0);
  for (let m = 1; m < all.length; m++) {
    const p = all[m - 1].c, x = all[m];
    if (!(p > 0)) continue;
    x.chg = +((x.c / p - 1) * 100).toFixed(2);
    x.amp = +(((x.h - x.l) / p) * 100).toFixed(2);
  }
  if (!all.length) return null;

  /* last.js 收盘后才刷，经常还差当天这一根。today.js 里是当天的实时快照，
   * 字段是 7=开 8=高 9=低 11=收 13=成交量(股) 19=成交额(元) 1968584=换手率。
   * 缺今天就补上 —— 否则「今天涨多少」这行永远查不到。 */
  try {
    const r2 = await upstream(url.replace('01/last.js', '01/today.js'), 'GET', {
      'Referer': 'https://stockpage.10jqka.com.cn/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    }, null, 10000);
    const s2 = String(r2.body || '');
    const i2 = s2.indexOf('('), k2 = s2.lastIndexOf(')');
    if (i2 >= 0 && k2 > i2) {
      const t2 = JSON.parse(s2.slice(i2 + 1, k2));
      const o = t2 && t2['hs_' + c];
      if (o && o['1']) {
        const dd = String(o['1']);
        const day = dd.slice(0, 4) + '-' + dd.slice(4, 6) + '-' + dd.slice(6, 8);
        const close = +o['11'] || 0;
        if (close > 0 && !all.some(x => x.d === day)) {
          const op = +o['7'] || close, hi = +o['8'] || close, lo = +o['9'] || close;
          const prev = all[all.length - 1].c;
          all.push({
            d: day,
            o: op, c: close,
            h: Math.max(hi, op, close), l: Math.min(lo || hi, op, close),
            v: Math.round((+o['13'] || 0) / 100),
            amt: +o['19'] || 0,
            amp: prev > 0 ? +((((Math.max(hi, op, close) - Math.min(lo || hi, op, close)) / prev) * 100).toFixed(2)) : null,
            chg: prev > 0 ? +(((close / prev - 1) * 100).toFixed(2)) : null,
            turn: +o['1968584'] || null
          });
        }
      }
    }
  } catch (e) { /* 没当天快照就少这一行，不影响历史 */ }

  return { src: '同花顺', name: j.name || '', rows: all.slice(-n) };
}

async function dkLocal(code, n) {
  const r = await fetchKlineOne(code, Math.max(90, n));
  const bars = (r && r.bars) || [];
  if (bars.length < 3) return null;
  const rows = bars.map((b, i) => {
    const prev = i > 0 ? bars[i - 1][2] : 0;
    const vol = +b[5] || 0, close = +b[2] || 0;
    return {
      d: String(b[0]), o: +b[1], c: close, h: +b[3], l: +b[4], v: vol,
      amt: vol > 0 && close > 0 ? Math.round(vol * 100 * close) : 0,
      amp: prev > 0 ? +((( +b[3] - +b[4]) / prev) * 100).toFixed(2) : null,
      chg: prev > 0 ? +((close / prev - 1) * 100).toFixed(2) : null,
      turn: null
    };
  });
  return { src: '腾讯/新浪', name: '', rows };
}

/* 个股 → 用哪条指数做基准。跟页面里的 rdxIdxKey 是同一套规则，改一处要改两处。 */
function idxOfCode(code) {
  const c = String(code).replace(/\D/g, '').slice(-6);
  if (/^9[2-9]/.test(c) || /^[48]/.test(c)) return 'bj';
  if (/^68/.test(c)) return 'kc';
  if (/^6/.test(c)) return 'sh';
  if (/^30/.test(c)) return 'cy';
  return 'sz';
}

/* 个股相对指数的「k 日偏离」：涨跌幅之差，单位 %。
 * 最后两根不够就返回 null（新股 / 停牌太久的算不了）。 */
function devOf(bars, idx, k) {
  const n = bars ? bars.length : 0;
  if (n <= k) return null;
  const a = bars[n - 1 - k], b = bars[n - 1];
  if (!a || !b || !(a[2] > 0) || !(b[2] > 0)) return null;
  let ig = 0;
  if (idx && idx.length > k) {
    const ia = idx[idx.length - 1 - k], ib = idx[idx.length - 1];
    if (ia && ib && ia[2] > 0 && ib[2] > 0) ig = (ib[2] / ia[2] - 1) * 100;
  }
  return (b[2] / a[2] - 1) * 100 - ig;
}

/* 严重异动扫描：把本地日 K 缓存逐只算一遍偏离，挑离红线近的。
 * 读的是 data/kline/ 里的缓存（全市场都下过），不走网络；结果缓存 5 分钟。 */
const HEAVY = { at: 0, list: null, n: 0, day: '' };
async function heavyScan() {
  if (HEAVY.list && Date.now() - HEAVY.at < 5 * 60 * 1000) return HEAVY;
  const idxAll = {};
  for (const it of IDX_LIST) idxAll[it.k] = await idxBars(it, 90);
  const lastDay = (idxAll.sh || []).length
    ? String(idxAll.sh[idxAll.sh.length - 1][0]) : new Date().toISOString().slice(0, 10);

  const dir = path.join(DATA_DIR, 'kline');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^\d{6}\.json$/.test(f)); } catch (e) { files = []; }

  const list = [];
  for (const f of files) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    const bars = j && j.bars;
    if (!Array.isArray(bars) || bars.length < 11) continue;
    const last = bars[bars.length - 1];
    /* 只要最新交易日还在成交的：停牌 / 退市的最后那根是旧日期，混进来会排到最前面 */
    if (!last || String(last[0]) !== lastDay) continue;
    const code = f.slice(0, 6);
    const ib = idxAll[idxOfCode(code)] || [];
    const d10 = devOf(bars, ib, 10);
    const d30 = devOf(bars, ib, 30);
    if (d10 === null && d30 === null) continue;
    const prev = bars[bars.length - 2];
    const chg = (prev && prev[2] > 0) ? (last[2] / prev[2] - 1) * 100 : null;
    const hot = (d10 !== null && d10 >= 50) || (d30 !== null && d30 >= 100)
      || (d10 !== null && d10 <= -30) || (d30 !== null && d30 <= -50);
    if (!hot) continue;
    list.push({
      code,
      date: String(last[0]),
      close: +last[2],
      chg: chg === null ? null : +chg.toFixed(2),
      d10: d10 === null ? null : +d10.toFixed(2),
      d30: d30 === null ? null : +d30.toFixed(2)
    });
  }
  /* 先按 10 日偏离排，同一档再看 30 日 —— 10 日的红线更近，先看它 */
  list.sort((a, b) => Math.abs(b.d10 === null ? b.d30 || 0 : b.d10)
    - Math.abs(a.d10 === null ? a.d30 || 0 : a.d10));
  HEAVY.at = Date.now();
  HEAVY.n = files.length;
  HEAVY.day = lastDay;
  HEAVY.list = list.slice(0, 150);
  return HEAVY;
}

/* ================= 崩溃兜底 =================
 * 打包成 GUI 子系统后没有控制台，一旦冒出未捕获的异常，进程会静悄悄消失，
 * 用户看到的就是「双击闪一下没了」，这边一点线索都留不下。
 * 两件事：① 写 data/crash.log，下次能查到是什么炸的；② 不让进程直接退出 ——
 * 本地看盘工具，少一个后台请求远好过整个界面断掉。
 * 注意别吞得太死：只记录、不抛出，同一个错误最多记 200 条，免得刷爆磁盘。 */
let CRASH_N = 0;
function crashLog(kind, e) {
  if (CRASH_N++ > 200) return;
  const text = e && (e.stack || e.message) || String(e);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'crash.log'),
      new Date().toISOString() + '  [' + kind + ']  ' + text + '\n\n', 'utf8');
  } catch (e2) { /* 磁盘写不了就算了，别在兜底里再抛一次 */ }
  sayErr('  [crash] ' + text);
}
process.on('uncaughtException', e => crashLog('uncaught', e));
process.on('unhandledRejection', e => crashLog('reject', e));

/* ================= A 版授权：兑换码 =================
 * 三层，从外到内：
 *   ① 版本闸门 —— A 版的截止日 = **exe 自己的文件时间 + 3 天**，打包那一刻就定了，
 *      不用手工登记日期，也不用改源码。过了这天连激活页都不给，直接让去换新版。
 *   ② 兑换码   —— HMAC 签名的 16 位码（4-4-4-4），激活后 5 天有效；伪造不出新码。
 *   ③ 机器绑定 —— 码绑 mid（主机名 + 网卡 MAC + 安装路径的哈希），换台机器这个码不认。
 *
 * 说清楚一件事：这三层都在用户自己的机器上跑，理论上都能 patch 掉。
 * 真正挡得住的是「码由服务端签发、到期由服务端判」——那需要一台自己的服务器。
 * 这里能做到的是把门槛从「改一个 return true」抬到「得解 SEA、读代码、重算签名」，
 * 挡的是随手改的人和顺手喂给 AI 的人，不是专业的破解者。
 */
const LIC_DAYS = 5;          /* 一个码能用几天 */
const LIC_ED_DAYS = 3;       /* A 版发布后几天必须更新 */

/* 密钥拆成两段，静态扫描扫不到完整串（改密钥要同时改 tools/gen-license.js） */
const _LK1 = 'sk_9f3Ka7Lm2';
const _LK2 = 'Qv8Rt5Xb1Nc6';
const LIC_KEY = _LK1 + _LK2;

/* Crockford Base32：去掉 I L O U，避免 0/O、1/I/L 抄错 */
const LIC_AB = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function licAb(buf, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += LIC_AB[buf[i] % 32];
  return out;
}

function licSig(payload) {
  const crypto = require('crypto');
  const h = crypto.createHmac('sha256', LIC_KEY).update(payload).digest();
  return licAb(h, 8);
}

/* 归一化：用户可能填小写、带空格/横杠，也可能把 0 写成 O、1 写成 I */
function licNorm(s) {
  return String(s || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/U/g, 'V');
}

/* 校验签名，返回 payload（前 8 位）；不合法返回 null */
function licParse(code) {
  const raw = licNorm(code);
  if (raw.length !== 16) return null;
  const payload = raw.slice(0, 8);
  const sig = raw.slice(8);
  /* 定长比较，不做短路 —— 省得从耗时上猜对的位数 */
  let diff = 0;
  const want = licSig(payload);
  for (let i = 0; i < 8; i++) diff |= (want.charCodeAt(i) ^ sig.charCodeAt(i));
  return diff === 0 ? payload : null;
}

/* 机器码：主机名 + 第一块物理网卡 + 安装路径。换机器会变，换路径也会变 */
function licMid() {
  const crypto = require('crypto');
  const os = require('os');
  const nets = os.networkInterfaces();
  let mac = '';
  for (const k of Object.keys(nets)) {
    for (const n of nets[k] || []) {
      if (!n.internal && n.mac && n.mac !== '00:00:00:00:00:00') { mac = n.mac; break; }
    }
    if (mac) break;
  }
  return crypto.createHash('sha256').update([os.hostname(), mac, ROOT].join('|'))
    .digest('hex').slice(0, 16).toUpperCase();
}

/* 授权记录放两处：data/lic.json 和 %APPDATA%\0-1\lic.json。
 * 读的时候取「更早激活 / 更晚到期」的那份，删一份绕不过去。 */
function licFiles() {
  const out = [path.join(DATA_DIR, 'lic.json')];
  const appData = process.env.APPDATA;
  if (appData) out.push(path.join(appData, '0-1', 'lic.json'));
  return out;
}

function licRead() {
  for (const f of licFiles()) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && j.payload) return j;
    } catch (e) {}
  }
  return null;
}

function licWrite(rec) {
  for (const f of licFiles()) {
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(rec), 'utf8');
    } catch (e) {}
  }
}

/* A 版的截止日：exe 自己的文件时间 + 3 天。
 * 从 node 直接跑（开发态）时没有 exe，就不设限 —— 自己改代码不该被自己挡。 */
function licEditionTtl() {
  if (!IS_SEA) return '';
  try {
    const st = fs.statSync(process.execPath);
    const d = new Date(st.mtimeMs + LIC_ED_DAYS * 86400000);
    return d.toISOString().slice(0, 10);
  } catch (e) { return ''; }
}

/* 统一显示成 4-4-4-4，抄的时候不容易串行 */
function licFmt(raw) {
  const r = licNorm(raw);
  return r.length === 16
    ? r.slice(0, 4) + '-' + r.slice(4, 8) + '-' + r.slice(8, 12) + '-' + r.slice(12)
    : String(raw || '');
}

/* ================= 同花顺板块（行业 / 概念 / 地域） =================
 * 三个来源，都是同花顺自己的页面，抓下来解析：
 *   行业  http://q.10jqka.com.cn/thshy/            50 个行业，表头 12 列
 *   地域  http://q.10jqka.com.cn/dy/               31 个地域，结构与行业完全一致
 *   概念  http://data.10jqka.com.cn/funds/gnzjl/   概念资金流表，列序不一样
 *
 * 概念那块没有公开的「概念板块行情」页（/gn/index/ 要 401），
 * 但资金流表里涨跌幅、净额、领涨股、家数全都有，够用。
 *
 * 缓存各 60 秒：盘中够新，也不至于把人家站点打疼。抓不到就吐上一次的。
 */
/* ================= 龙虎榜 =================
 * 三个源各有短板，合起来才齐：
 *   东财   —— 主榜。字段最全：买入/卖出/净买额、龙虎榜成交占比、换手、
 *             上榜原因、席位解读、后续 1/2/5/10 日涨幅。只给东财自己
 *             判定的名单，偶尔漏票。
 *   同花顺 —— 全市场名单更齐（科创/北交都在），但只有现价、涨跌幅、
 *             成交金额、净买入额。用来补东财没有的票、补东财缺的价量。
 *   淘股吧 —— 没有结构化榜单，只有「【个股】龙虎榜讨论区」的帖子。
 *             取浏览/回复数当「讨论热度」，这是另外两家给不了的情绪面。
 * 合并：东财打底 → 同花顺补缺 → 淘股吧按名称挂热度。
 * 单源失败不致命，能出一家就出；warn 里写清楚缺谁、为什么。
 */
const LHB_TTL = 60 * 1000;
const LHB_CACHE = new Map();          /* date -> { at, data } */

function lhbYmd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}
function lhbLatestDay() {
  /* 周末没有榜，回退到周五；节假日让前端在日期条上自己选 */
  const d = new Date();
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return lhbYmd(d);
}
function lhbN(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}
/* 同花顺把金额写成「2.96亿 / 2010.96万」，折成元 */
function lhbMoney(v) {
  const s = String(v == null ? '' : v).replace(/,/g, '').trim();
  const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
  if (!isFinite(n)) return null;
  if (/亿/.test(s)) return n * 1e8;
  if (/万/.test(s)) return n * 1e4;
  return n;
}
function lhbTxt(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ').trim();
}

/* 东财主榜。一只票可能因多条上榜原因出现多次：按代码合并，
 * 净买额绝对值最大的那条当主记录，上榜原因拼起来。 */
async function lhbEm(date) {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
    + '?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=ALL'
    + '&filter=' + encodeURIComponent("(TRADE_DATE='" + date + "')")
    + '&pageNumber=1&pageSize=500&source=WEB&client=WEB';
  const r = await upstream(url, 'GET', {
    'Referer': 'https://data.eastmoney.com/',
    'Accept': 'application/json, text/plain, */*'
  }, null, 15000);
  if (r.status !== 200) throw new Error('东财 HTTP ' + r.status);
  let j = null;
  try { j = JSON.parse(r.body.toString('utf8')); }
  catch (e) { throw new Error('东财返回不是 JSON'); }
  if (!j || !j.success || !j.result) {
    throw new Error('东财没有 ' + date + ' 的榜：' + ((j && j.message) || '空结果'));
  }
  const arr = Array.isArray(j.result.data) ? j.result.data : [];
  const map = new Map();
  for (const x of arr) {
    const code = String(x.SECURITY_CODE || '').slice(-6);
    if (!/^\d{6}$/.test(code)) continue;
    const row = {
      code: code,
      name: lhbTxt(x.SECURITY_NAME_ABBR),
      price: lhbN(x.CLOSE_PRICE),
      chg: lhbN(x.CHANGE_RATE),
      net: lhbN(x.BILLBOARD_NET_AMT),
      buy: lhbN(x.BILLBOARD_BUY_AMT),
      sell: lhbN(x.BILLBOARD_SELL_AMT),
      deal: lhbN(x.BILLBOARD_DEAL_AMT),
      dealRatio: lhbN(x.DEAL_AMOUNT_RATIO),
      turnover: lhbN(x.TURNOVERRATE),
      reason: lhbTxt(x.EXPLANATION),
      explain: lhbTxt(x.EXPLAIN),
      d1: lhbN(x.D1_CLOSE_ADJCHRATE),
      d2: lhbN(x.D2_CLOSE_ADJCHRATE),
      d5: lhbN(x.D5_CLOSE_ADJCHRATE),
      d10: lhbN(x.D10_CLOSE_ADJCHRATE),
      market: lhbTxt(x.TRADE_MARKET),
      srcs: ['em']
    };
    const old = map.get(code);
    if (!old) { map.set(code, row); continue; }
    /* 买卖额不能相加（不同原因的统计口径不同），只保留主记录 */
    if (Math.abs(row.net || 0) > Math.abs(old.net || 0)) {
      row.reason = [old.reason, row.reason].filter(Boolean).join('；');
      map.set(code, row);
    } else if (row.reason && old.reason.indexOf(row.reason) < 0) {
      old.reason = [old.reason, row.reason].filter(Boolean).join('；');
    }
  }
  return Array.from(map.values());
}

/* 同花顺全名单。页面 GBK，表体每行 7 格：
 * 标记 | 代码 | 名称 | 现价 | 涨跌幅 | 成交金额 | 净买入额 */
async function lhbThs() {
  const r = await upstream('https://data.10jqka.com.cn/market/longhu/', 'GET', {
    'Referer': 'https://data.10jqka.com.cn/',
    'Accept': 'text/html,application/xhtml+xml'
  }, null, 15000);
  if (r.status !== 200) throw new Error('同花顺 HTTP ' + r.status);
  let html = '';
  try { html = new TextDecoder('gbk').decode(r.body); }
  catch (e) { html = r.body.toString('utf8'); }
  const out = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html))) {
    const tds = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
    let t;
    while ((t = tdRe.exec(m[1]))) tds.push(lhbTxt(t[1]));
    if (tds.length < 7 || !/^\d{6}$/.test(tds[1])) continue;
    out.push({
      code: tds[1],
      name: tds[2],
      price: lhbN(tds[3]),
      chg: lhbN(String(tds[4]).replace('%', '')),
      deal: lhbMoney(tds[5]),
      net: lhbMoney(tds[6])
    });
  }
  if (!out.length) throw new Error('同花顺页面没解析出数据');
  return out;
}

/* 淘股吧：只有个股讨论帖，按「【名称】龙虎榜讨论区」取浏览/回复。
 * 同一只票可能开过多个帖子，取浏览量最大的那次。 */
async function lhbTgb() {
  const r = await upstream('https://www.tgb.cn/blog/10172236', 'GET', {
    'Referer': 'https://www.tgb.cn/',
    'Accept': 'text/html'
  }, null, 15000);
  if (r.status !== 200) throw new Error('淘股吧 HTTP ' + r.status);
  const html = r.body.toString('utf8');
  const map = new Map();
  /* 标题后面跟「浏览/回复」和发表时间。带日期是为了不把三个月前的旧帖
   * 当成今天的热度 —— 榜单上一只票今天上榜，不代表它八月那帖还热。 */
  const re = /title="【([^】]{1,20})】龙虎榜讨论区"[\s\S]{0,400}?tittle_llhf[^>]*>(\d+)\s*\/\s*(\d+)[\s\S]{0,160}?tittle_fbshijian[^>]*>(\d{4}-\d{2}-\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const name = lhbTxt(m[1]);
    const views = Number(m[2]) || 0;
    const replies = Number(m[3]) || 0;
    const day = m[4];
    const old = map.get(name);
    if (!old || day > old.day || (day === old.day && views > old.views)) {
      map.set(name, { views: views, replies: replies, day: day });
    }
  }
  if (!map.size) throw new Error('淘股吧没有解析出讨论帖');
  return map;
}

async function lhbOne(date, force) {
  const hit = LHB_CACHE.get(date);
  if (!force && hit && Date.now() - hit.at < LHB_TTL) {
    return Object.assign({}, hit.data, { at: hit.at, cached: true });
  }
  const warn = [];
  let em = [], ths = [], tgb = new Map();
  await Promise.all([
    lhbEm(date).then(x => { em = x; }).catch(e => { warn.push('东财：' + e.message); }),
    lhbThs().then(x => { ths = x; }).catch(e => { warn.push('同花顺：' + e.message); }),
    lhbTgb().then(x => { tgb = x; }).catch(e => { warn.push('淘股吧：' + e.message); })
  ]);
  if (!em.length && !ths.length) {
    throw new Error('三个源都没取到龙虎榜' + (warn.length ? '（' + warn.join('；') + '）' : ''));
  }

  const byCode = new Map();
  for (const row of em) byCode.set(row.code, row);
  for (const r of ths) {
    const old = byCode.get(r.code);
    if (old) {
      /* 净买额两边口径不同，以东财为准；只补东财空着的字段 */
      if (old.net == null) old.net = r.net;
      if (old.deal == null) old.deal = r.deal;
      if (old.price == null) old.price = r.price;
      if (old.chg == null) old.chg = r.chg;
      if (!old.name) old.name = r.name;
      if (old.srcs.indexOf('ths') < 0) old.srcs.push('ths');
    } else {
      byCode.set(r.code, {
        code: r.code, name: r.name, price: r.price, chg: r.chg,
        net: r.net, buy: null, sell: null, deal: r.deal,
        dealRatio: null, turnover: null,
        reason: '', explain: '',
        d1: null, d2: null, d5: null, d10: null,
        market: '', srcs: ['ths']
      });
    }
  }
  const rows = Array.from(byCode.values());
  for (const r of rows) {
    const h = tgb.get(r.name);
    if (h) {
      r.views = h.views;
      r.replies = h.replies;
      r.viewDay = h.day;
      r.srcs.push('tgb');
    }
  }
  /* 净买额降序；没有净买额的沉到最后，再按成交额排 */
  rows.sort((a, b) => {
    const an = a.net == null ? -Infinity : a.net;
    const bn = b.net == null ? -Infinity : b.net;
    if (bn !== an) return bn - an;
    return (b.deal || 0) - (a.deal || 0);
  });

  const netSum = rows.reduce((s, r) => s + (r.net || 0), 0);
  const inN = rows.filter(r => (r.net || 0) > 0).length;
  const outN = rows.filter(r => (r.net || 0) < 0).length;
  const hotN = rows.filter(r => r.views != null).length;
  const top = rows.find(r => r.net != null) || null;

  const data = {
    ok: true,
    date: date,
    at: Date.now(),
    rows: rows,
    stat: {
      total: rows.length,
      inN: inN,
      outN: outN,
      netSum: netSum,
      hotN: hotN,
      topCode: top ? top.code : '',
      topName: top ? top.name : '',
      topNet: top ? top.net : null
    },
    src: { em: em.length, ths: ths.length, tgb: tgb.size },
    warn: warn.join('；')
  };
  LHB_CACHE.set(date, { at: data.at, data: data });
  return data;
}

/* ---------- 席位：买入前五 / 卖出前五营业部 ----------
 * 榜单只告诉你「谁上榜了、净买多少」，看不出钱是谁的。同花顺的做法是点进
 * 个股看买卖各五个营业部 —— 这里就用东财的席位明细补上这块。
 * 「机构专用」是交易所给机构席位统一用的名字，靠它认机构，不用另接数据。
 */
const SEAT_TTL = 120 * 1000;
const SEAT_CACHE = new Map();          /* code|date -> { at, data } */

async function lhbSeatSide(report, code, date, side) {
  /* filter 里代码必须用双引号，单引号东财会回「参数预处理错误」 */
  const filter = "(TRADE_DATE='" + date + "')(SECURITY_CODE=\"" + code + "\")";
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get'
    + '?reportName=' + report + '&columns=ALL'
    + '&filter=' + encodeURIComponent(filter)
    + '&pageNumber=1&pageSize=10&source=WEB&client=WEB';
  const r = await upstream(url, 'GET', {
    'Referer': 'https://data.eastmoney.com/',
    'Accept': 'application/json, text/plain, */*'
  }, null, 12000);
  if (r.status !== 200) throw new Error('东财 HTTP ' + r.status);
  let j = null;
  try { j = JSON.parse(r.body.toString('utf8')); }
  catch (e) { throw new Error('东财席位返回不是 JSON'); }
  if (!j || !j.success || !j.result) return [];
  const arr = Array.isArray(j.result.data) ? j.result.data : [];
  const key = side === 'buy' ? 'BUY' : 'SELL';
  return arr.map(x => ({
    name: lhbTxt(x.OPERATEDEPT_NAME),
    buy: lhbN(x.BUY),
    sell: lhbN(x.SELL),
    net: lhbN(x.NET),
    ratio: lhbN(side === 'buy' ? x.TOTAL_BUYRIO : x.TOTAL_SELLRIO),
    /* 「机构专用」是交易所给机构席位的统一名称；个别券商自营也挂这个名 */
    inst: /机构专用|机构席位/.test(String(x.OPERATEDEPT_NAME || '')),
    /* 北向走「深股通专用 / 沪股通专用」，单独标一下，别和游资混在一起 */
    north: /股通专用/.test(String(x.OPERATEDEPT_NAME || ''))
  })).sort((a, b) => (b[key.toLowerCase()] || 0) - (a[key.toLowerCase()] || 0));
}

async function lhbSeats(code, date, force) {
  const cacheKey = code + '|' + date;
  const hit = SEAT_CACHE.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < SEAT_TTL) {
    return Object.assign({}, hit.data, { at: hit.at, cached: true });
  }
  const warn = [];
  let buy = [], sell = [];
  await Promise.all([
    lhbSeatSide('RPT_BILLBOARD_DAILYDETAILSBUY', code, date, 'buy')
      .then(x => { buy = x; }).catch(e => { warn.push('买入席位：' + e.message); }),
    lhbSeatSide('RPT_BILLBOARD_DAILYDETAILSSELL', code, date, 'sell')
      .then(x => { sell = x; }).catch(e => { warn.push('卖出席位：' + e.message); })
  ]);
  if (!buy.length && !sell.length) {
    throw new Error(warn.length ? warn.join('；') : '这一天查不到席位明细');
  }
  const sum = (arr, k) => arr.reduce((s, x) => s + (x[k] || 0), 0);
  const buyInst = buy.filter(x => x.inst);
  const sellInst = sell.filter(x => x.inst);
  const data = {
    ok: true,
    code: code,
    date: date,
    at: Date.now(),
    buy: buy,
    sell: sell,
    stat: {
      buyTotal: sum(buy, 'buy'),
      sellTotal: sum(sell, 'sell'),
      net: sum(buy, 'buy') - sum(sell, 'sell'),
      buyInstN: buyInst.length,
      sellInstN: sellInst.length,
      buyInstAmt: sum(buyInst, 'buy'),
      sellInstAmt: sum(sellInst, 'sell'),
      netInst: sum(buyInst, 'buy') - sum(sellInst, 'sell')
    },
    warn: warn.join('；')
  };
  SEAT_CACHE.set(cacheKey, { at: data.at, data: data });
  return data;
}

const BOARD_TTL = 60 * 1000;
const BOARD_CACHE = { hy: { at: 0, data: null }, gn: { at: 0, data: null }, dy: { at: 0, data: null } };

/* 东财被拦时压一段时间，别让每一次翻页都去撞同一堵墙 */
const EM_DOWN = { until: 0, why: '' };
const BOARD_URL = {
  hy: 'http://q.10jqka.com.cn/thshy/',
  dy: 'http://q.10jqka.com.cn/dy/',
  gn: 'http://data.10jqka.com.cn/funds/gnzjl/'
};

function boardFetchHtml(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Referer': 'http://q.10jqka.com.cn/'
      },
      timeout: 12000
    }, r => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('同花顺 HTTP ' + r.statusCode)); }
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('error', reject);
      r.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('同花顺超时')); });
  });
}

/* 把一张 m-table 拆成二维数组。表头和表体的 td/th 结构不一样，
 * 这里只取「以序号开头」的那些行 —— 表头第一格是「序号」两个字，正好被排除。 */
function boardCells(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html))) {
    const tds = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g;
    let t;
    while ((t = tdRe.exec(m[1]))) tds.push(String(t[1]).replace(/<[^>]+>/g, '').trim());
    if (tds.length >= 8 && /^\d+$/.test(tds[0])) rows.push(tds);
  }
  return rows;
}

function boardNum(v) {
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : null;
}

/* 行业 / 地域：序号 板块 涨跌幅 成交量 成交额 净流入 上涨 下跌 均价 领涨股 最新价 涨跌幅 */
function boardParseHyDy(buf) {
  let text = '';
  try { text = new TextDecoder('gbk').decode(buf); }
  catch (e) { text = buf.toString('utf8'); }
  return boardCells(text).map(c => ({
    name: c[1],
    chg: boardNum(c[2]),
    amount: boardNum(c[4]),
    inflow: boardNum(c[5]),
    up: boardNum(c[6]),
    down: boardNum(c[7]),
    lead: c[9] || '',
    leadChg: boardNum(c[11])
  })).filter(o => o.name);
}

/* 概念：序号 概念 指数 涨跌幅 流入 流出 净额 家数 领涨股 涨跌幅 当前价 */
function boardParseGn(buf) {
  let text = '';
  try { text = new TextDecoder('gbk').decode(buf); }
  catch (e) { text = buf.toString('utf8'); }
  return boardCells(text).map(c => ({
    name: c[1],
    chg: boardNum(c[3]),
    amount: null,
    inflow: boardNum(c[6]),
    up: null,
    down: null,
    n: boardNum(c[7]),
    lead: c[8] || '',
    leadChg: boardNum(c[9])
  })).filter(o => o.name);
}

async function boardRows(kind, force) {
  const k = ['hy', 'gn', 'dy'].indexOf(kind) >= 0 ? kind : 'hy';
  const slot = BOARD_CACHE[k];
  if (!force && slot.data && Date.now() - slot.at < BOARD_TTL) return slot.data;
  const buf = await boardFetchHtml(BOARD_URL[k]);
  const rows = k === 'gn' ? boardParseGn(buf) : boardParseHyDy(buf);
  if (!rows.length) throw new Error('同花顺「' + k + '」板块解析出 0 行（页面结构可能变了）');
  slot.data = rows;
  slot.at = Date.now();
  return rows;
}

/* 当前状态：给页面启动时问一次 */
function licState() {
  const mid = licMid();
  const rec = licRead();
  const now = Date.now();
  const base = {
    ed: IS_SEA ? 'A' : 'dev',
    mid: mid,
    ttl: licEditionTtl(),
    days: LIC_DAYS,
    active: false,
    exp: '',
    left: 0,
    code: ''
  };
  if (!rec) return base;
  /* 换机器了（mid 对不上）：这份授权不认，但仍然把记录回给前端，
   * 好让页面说清楚「这个码绑的是另一台机器」而不是笼统的「未激活」。 */
  base.boundMid = rec.mid || '';
  base.code = rec.code || '';
  if (rec.mid && rec.mid !== mid) return base;
  const exp = Number(rec.exp || 0);
  if (!exp || now > exp) { base.expired = true; base.exp = new Date(exp).toISOString(); return base; }
  base.active = true;
  base.exp = new Date(exp).toISOString();
  base.left = Math.ceil((exp - now) / 86400000);
  return base;
}

const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');

/* 界面状态镜像：自选 / 策略 / 策略池 / 数据源配置 等 localStorage 内容
 * 存在这里的一份副本。
 * 为什么需要它：桌面窗口用的是 0-1 自己的浏览器配置目录（见 openApp），
 * 那个目录的 localStorage 是全新的。有了这份副本，换窗口、换电脑、误清缓存
 * 都能把设置捞回来，不至于让用户重新配一遍数据源。
 */
const STORE_FILE = path.join(DATA_DIR, 'store.json');
/* 策略历史 / B+2 存档 / 名称字典 / 玄学存档也在镜像里，加起来一两 MB 是正常量，
 * 上限给到 8 MB；再大就说明前端写疯了，照样拒收。 */
const STORE_MAX = 8 * 1024 * 1024;      // 超过 8 MB 拒收，防止前端死循环写爆磁盘

/* A 版内置密钥：打包时把 secrets.default.json 塞进 SEA 资源里，
 * 拿到 exe 的人第一次打开就已经配好数据源和 API，不用再问一遍。
 * 优先级：本机 data/secrets.json > 内置默认 —— 用户自己改过的永远以他为准。
 * 普通版没有这个资源，getAsset 会抛错，当作没有内置值处理即可。 */
function readBuiltinSecrets() {
  if (!IS_SEA) {
    /* 源码模式：读项目根下的同名文件，方便本地验证 A 版合并逻辑 */
    try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'secrets.default.json'), 'utf8')) || {}; }
    catch (e) { return {}; }
  }
  try {
    const raw = sea.getAsset('secrets.default.json');
    if (raw) return JSON.parse(Buffer.from(raw).toString('utf8')) || {};
  } catch (e) { /* 普通版没有内嵌密钥，正常 */ }
  return {};
}

/* 版本版次：内置了密钥资源的叫 A 版，界面上要标出来。
 * 只算一次，别每 20 秒心跳都去解析一遍资源。 */
let EDITION_CACHE = null;
function edition() {
  if (EDITION_CACHE === null) {
    /* 1) 先看打包时写下的身份文件。
     * 密钥清空之后，「有没有内置 Key」已经不能用来认 A 版了 ——
     * 照旧判会把 A 版误判成普通版，远端版本闸门跟着失效。 */
    try {
      let raw = null;
      if (IS_SEA) raw = sea.getAsset('edition.json');
      else {
        const f = path.join(ROOT, 'edition.json');
        if (fs.existsSync(f)) raw = fs.readFileSync(f, 'utf8');
      }
      if (raw) {
        const j = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
        if (j && j.edition) { EDITION_CACHE = String(j.edition); return EDITION_CACHE; }
      }
    } catch (e) { /* 老包没有这个资源，往下走 */ }
    /* 2) 老包回退：内置密钥非空就算 A 版 */
    try { EDITION_CACHE = Object.keys(readBuiltinSecrets()).length ? 'A' : ''; }
    catch (e) { EDITION_CACHE = ''; }
  }
  return EDITION_CACHE;
}

function readSecrets() {
  const out = Object.assign({}, readBuiltinSecrets());
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')) || {}; } catch (e) { disk = {}; }
  for (const k of Object.keys(disk)) {
    const v = disk[k];
    /* 空串不算「用户设过」，否则内置值会被空值盖掉 */
    if (v === '' || v === null || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function writeSecrets(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

function writeStore(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(obj), 'utf8');
}

/* ---------------- 静态资源 ----------------
 * 优先读 exe 同目录下的同名文件（方便改界面，不用重新打包），
 * 读不到再取内嵌资源。
 */
function readAsset(key) {
  /* __a 是「页面密钥的后半段」，必须和 exe 里那份密文成对 —— 每次打包都会
   * 随机换一把，所以两个 exe 的 __a 天然不同。而 dist/ 里经常同时躺着
   * 0-1.exe 和 0-1-A.exe，谁最后打包谁把 dist/__a 覆盖成自己的；
   * 要是让 __a 也走「先读同目录」，先打包的那个就会读到对方的密钥，
   * 页面解不开、脚本一行都不跑，界面停在静态占位（版本号还写着 v1.5.0），
   * 看着就像「校验失败」。所以这一项只认内嵌，不认同目录。 */
  if (key === '__a' && IS_SEA) {
    try { return Buffer.from(sea.getAsset('__a')); } catch (e) {}
  }
  /* 防目录穿越：先 resolve 成绝对路径，再要求它落在 ROOT 里面。
   * 只判 startsWith(ROOT) 是不够的 —— 同级目录 0-1bak/ 也会命中前缀。 */
  const file = path.resolve(ROOT, key);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return null;
  try {
    const buf = fs.readFileSync(file);
    if (buf && buf.length) return buf;
  } catch (e) { /* 落到内嵌资源 */ }
  if (IS_SEA) {
    if (BUILTIN.has(key)) {
      try { return Buffer.from(sea.getAsset(key)); } catch (e) {}
    }
    /* media/ 这类子目录资源：内嵌清单里按 media/xxx 的相对路径存 */
    const top = key.split('/')[0];
    if (BUILTIN_DIRS.includes(top)) {
      try { return Buffer.from(sea.getAsset(key)); } catch (e) {}
    }
  }
  return null;
}

/* 视频要支持 Range 请求：Chromium 的 <video> 会先发 Range 探测，
 * 不支持的话要么不播要么只能整段下载完才起播。 */
/* A 版把顶栏那两个入口直接从 HTML 里摘掉，而不是渲染完再 display:none。
 * 页面脚本是加密的，但顶栏这段标记是明文，服务端切一刀最省事 —— 也避免了
 * 「等 /api/ping 回来再藏」中间那一下闪现。普通版一个字节都不动。 */
let A_HTML_CACHE = null;
function stripTopEntries(buf) {
  const html = buf.toString('utf8');
  let out = html
    .replace(/[ \t]*<button[^>]*\bid="dsBtn"[^>]*>[\s\S]*?<\/button>\r?\n?/, '')
    .replace(/[ \t]*<button[^>]*\bid="btnGuide"[^>]*>[\s\S]*?<\/button>\r?\n?/, '');
  /* 在 <html> 上打一个 A 版标记。页面里的脚本要靠它决定「要不要放片头」，
   * 而不能只靠 /api/ping 那次同步请求 —— 请求失败时 EDITION 是空串，
   * 片头就又冒出来了。写进标签里则一解析就有，不赌网络。 */
  if (!/\bdata-ed=/i.test(out)) {
    out = out.replace(/<html(\s[^>]*)?>/i, (m, attrs) => '<html' + (attrs || '') + ' data-ed="A">');
  }
  return Buffer.from(out, 'utf8');
}

/* ---------------- 涨停池本地落盘 ----------------
 * 东财涨停池一天只会变一次，但页面会反复拉：切涨停/炸板/跌停、切板块、切日期、
 * 点刷新、重开窗口…… 一次「近 4 日」就是 4 个请求，很容易被限流，也拖慢首屏。
 *
 * 这里按「池类型 + 日期」落盘到 data/zt/，只滚动保留最近 3 个交易日：
 *   历史日期  → 收盘后就不会再变，存下来永久命中，非交易日也能看
 *   当天盘前  → 还没开盘，接口给的是上一个交易日，半小时才真正打一次
 *   当天盘中  → 09:15-14:05，15 秒才打一次，其余走缓存
 *   当天收盘后 → 14:05 后抓一次定格，之后半小时兜一次
 * 新交易日的数据一进来，就把最老的那天删掉（见 ZT_KEEP_DAYS）。
 * 接口报错时吐上一次的缓存 —— 有旧数据看，总比空列表强。
 */
const ZT_DIR = path.join(ROOT, 'data', 'zt');
const ZT_MEM = new Map();                 /* 'kind|date' -> { at, body } */
/* 盘中 15 秒。东财自己把「封板 → 进涨停池」聚合出来就要 5~30 秒，
 * 我们这层再压到 15 秒以下没意义，只会白白多打接口。 */
const ZT_TTL_LIVE = 15 * 1000;            /* 盘中：15 秒 */
const ZT_TTL_IDLE = 30 * 60 * 1000;       /* 盘前/收盘后：半小时 */
const ZT_OPEN_HHMM = 915;                 /* 开盘前 5 分钟才开始盯盘 */
const ZT_CLOSE_HHMM = 1405;               /* 过了这个点抓一次定格，之后半小时兜一次 */

function ztYmd(d) {
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0')
    + String(d.getDate()).padStart(2, '0');
}
function ztFile(kind, date) {
  return path.join(ZT_DIR, kind + '-' + date + '.json');
}
function ztFileLatest(kind) {
  return path.join(ZT_DIR, kind + '-latest.json');
}
/* 只留最近 3 个交易日的存档：新的交易日数据来了，就顶掉最老的那份。
 * 三天的量足够「今天 / 昨天 / 前天」回看，也不会越攒越大。 */
const ZT_KEEP_DAYS = 3;

function ztReadLatest(kind) {
  try {
    const o = JSON.parse(fs.readFileSync(ztFileLatest(kind), 'utf8'));
    if (o && typeof o.body === 'string') return o;
  } catch (e) { /* 还没有 */ }
  return null;
}
function ztPrune(kind) {
  try {
    const files = fs.readdirSync(ZT_DIR)
      .filter(f => f.startsWith(kind + '-') && /^\d{8}\.json$/.test(f.slice(kind.length + 1)))
      .sort();                                   /* 文件名里就是 YYYYMMDD，字典序=时间序 */
    const drop = files.slice(0, Math.max(0, files.length - ZT_KEEP_DAYS));
    for (const f of drop) {
      try { fs.unlinkSync(path.join(ZT_DIR, f)); } catch (e) {}
    }
  } catch (e) { /* 目录还不存在 */ }
}
function ztRead(kind, date) {
  const k = kind + '|' + date;
  if (ZT_MEM.has(k)) return ZT_MEM.get(k);
  try {
    const o = JSON.parse(fs.readFileSync(ztFile(kind, date), 'utf8'));
    if (o && typeof o.body === 'string') { ZT_MEM.set(k, o); return o; }
  } catch (e) { /* 没存过 */ }
  return null;
}
function ztWrite(kind, date, buf) {
  const body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const o = { at: Date.now(), date: String(date), body: body };
  ZT_MEM.set(kind + '|' + date, o);
  try {
    fs.mkdirSync(ZT_DIR, { recursive: true });
    fs.writeFileSync(ztFile(kind, date), JSON.stringify(o), 'utf8');
    /* 「最新快照」只留一份：新的交易日的有效数据一到就直接覆盖，
     * 不是往后追加。这样收盘后 / 非交易日打开软件，看到的一定是最近那天的，
     * 不会翻出一份几天前的旧榜单。 */
    const cur = ztReadLatest(kind);
    if (!cur || String(date) >= String(cur.date || '')) {
      fs.writeFileSync(ztFileLatest(kind), JSON.stringify(o), 'utf8');
    }
    ztPrune(kind);
  } catch (e) { /* 磁盘满了也不该让行情挂掉 */ }
  return o;
}
/* 这个池子多久可以再打一次接口。Infinity = 存下来就不用再问了 */
function ztTtl(date) {
  const now = new Date();
  const today = ztYmd(now);
  if (date && date < today) return Infinity;         /* 历史日期：定格 */
  const w = now.getDay();
  if (w === 0 || w === 6) return Infinity;           /* 周末：定格 */
  const hhmm = now.getHours() * 100 + now.getMinutes();
  if (hhmm < ZT_OPEN_HHMM) return ZT_TTL_IDLE;       /* 盘前 */
  if (hhmm <= ZT_CLOSE_HHMM) return ZT_TTL_LIVE;     /* 盯盘：15 秒一次 */
  return ZT_TTL_IDLE;                                /* 过了 14:05：抓一次定格后半小时兜一次 */
}
/* 是不是「正在盯盘」的时段。盘中一旦拿不到真数据，宁可报错，
 * 也不能把上一轮缓存当成实时行情发出去 —— 那是最容易误导人的一种错。 */
function ztIsLive() {
  const now = new Date();
  const w = now.getDay();
  if (w === 0 || w === 6) return false;
  const hhmm = now.getHours() * 100 + now.getMinutes();
  return hhmm >= ZT_OPEN_HHMM && hhmm <= ZT_CLOSE_HHMM;
}
function ztServeCache(res, o, tag) {
  const buf = Buffer.from(o.body, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'X-Zt-Cache': tag,
    'X-Zt-At': String(o.at || ''),      /* 这份快照是什么时候抓的，前端可据此显示数据时间 */
    'Content-Length': buf.length
  });
  res.end(buf);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const key = rel.replace(/^\/+/, '');

  let data = readAsset(key);
  if (!data) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found: ' + rel);
    return;
  }
  if (key === 'index.html' && edition() === 'A') {
    if (!A_HTML_CACHE) A_HTML_CACHE = stripTopEntries(data);
    data = A_HTML_CACHE;
  }
  const type = MIME[path.extname(key).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
    'Accept-Ranges': 'bytes'
  };

  const range = req.headers.range;
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  if (m && (m[1] !== '' || m[2] !== '')) {
    let start = m[1] === '' ? data.length - Number(m[2]) : Number(m[1]);
    let end   = m[1] !== '' && m[2] !== '' ? Number(m[2]) : data.length - 1;
    if (!isFinite(start) || !isFinite(end)) start = 0;
    if (start < 0) start = 0;
    if (end >= data.length) end = data.length - 1;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + data.length });
      res.end();
      return;
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + data.length;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    res.end(req.method === 'HEAD' ? undefined : data.slice(start, end + 1));
    return;
  }

  headers['Content-Length'] = data.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : data);
}

/* ---------------- 同花顺板块榜解析 ----------------
 * q.10jqka.com.cn 的板块列表页是免登录的 ajax 片段，GBK 编码、纯 HTML 表格。
 * 这里把 <tr> 拆成单元格数组，再按列位取数——比引 DOM 解析器轻，也不怕标签属性变化。
 * 行业列表每行 12 列：
 *   序号 / 板块 / 涨跌幅 / 总成交量(万手) / 总成交额(亿) / 净流入(亿)
 *   / 上涨家数 / 下跌家数 / 均价 / 领涨股 / 领涨股现价 / 领涨股涨跌幅
 */
const THS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
/* 腾讯行情（qt.gtimg.cn）对 Referer 敏感：不带 gu.qq.com 会被 WAF 拦成空。 */
const TX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/* 解析腾讯行情文本：v_sh600519="1~贵州茅台~600519~1450.99~...";
 * 字段顺序固定 88 项（北交所 90 项，前 88 位一致），按下标取 ——
 * 上游不给字段名，只能信这个顺序。完整下标见 TX_F。 */
const TX_F = {
  name: 1, code: 2, price: 3, preClose: 4, open: 5,
  vol: 6, outer: 7, inner: 8,          /* 6=成交量(手) 7=外盘 8=内盘 */
  bid1P: 9, bid1V: 10, bid2P: 11, bid2V: 12, bid3P: 13, bid3V: 14,
  bid4P: 15, bid4V: 16, bid5P: 17, bid5V: 18,
  ask1P: 19, ask1V: 20, ask2P: 21, ask2V: 22, ask3P: 23, ask3V: 24,
  ask4P: 25, ask4V: 26, ask5P: 27, ask5V: 28,
  time: 30, chg: 31, chgPct: 32, high: 33, low: 34,
  amountWan: 37, turnover: 38, pe: 39, amp: 43,
  floatCap: 44, totalCap: 45, pb: 46,
  limitUp: 47, limitDown: 48, volRatio: 49, bidAskDiff: 50, avgPrice: 51
};

function txNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function parseTxQuotes(txt) {
  const out = [];
  if (!txt) return out;
  const re = /v_([a-z]{2}\d{6})="([^"]*)"/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const sym = m[1];
    const f = m[2].split('~');
    if (f.length < 52) continue;              /* 停牌 / 退市常常只回前几位 */
    const code = sym.slice(2);
    const price = txNum(f[TX_F.price]);
    const bid1V = txNum(f[TX_F.bid1V]);
    /* 五档只在有挂单时才有意义；全 0 说明没盘中数据（盘前 / 停牌），
     * 一并给 null，免得把「没挂单」当成「买一价 0 元」。 */
    const five = [];
    for (let i = 0; i < 5; i++) {
      const bp = txNum(f[TX_F.bid1P + i * 2]), bv = txNum(f[TX_F.bid1V + i * 2]);
      const ap = txNum(f[TX_F.ask1P + i * 2]), av = txNum(f[TX_F.ask1V + i * 2]);
      five.push({
        bp: bp > 0 ? bp : null, bv: bv > 0 ? Math.round(bv) : null,
        ap: ap > 0 ? ap : null, av: av > 0 ? Math.round(av) : null
      });
    }
    const bid1P = txNum(f[TX_F.bid1P]);
    out.push({
      code, symbol: sym,
      name: String(f[TX_F.name] || '').trim(),
      price: price,
      preClose: txNum(f[TX_F.preClose]),
      open: txNum(f[TX_F.open]),
      high: txNum(f[TX_F.high]),
      low: txNum(f[TX_F.low]),
      chg: txNum(f[TX_F.chg]),
      chgPct: txNum(f[TX_F.chgPct]),
      vol: txNum(f[TX_F.vol]),                       /* 手 */
      amount: (function () {                          /* 上游是万元 → 元 */
        const w = txNum(f[TX_F.amountWan]);
        return w === null ? null : Math.round(w * 1e4);
      })(),
      turnover: txNum(f[TX_F.turnover]),
      pe: txNum(f[TX_F.pe]),
      pb: txNum(f[TX_F.pb]),
      amp: txNum(f[TX_F.amp]),
      floatCap: txNum(f[TX_F.floatCap]),              /* 亿，直接可用 */
      totalCap: txNum(f[TX_F.totalCap]),              /* 亿 */
      /* ---- 这几项是腾讯独有的价值所在 ---- */
      limitUp: txNum(f[TX_F.limitUp]),
      limitDown: txNum(f[TX_F.limitDown]),
      volRatio: txNum(f[TX_F.volRatio]),
      outer: txNum(f[TX_F.outer]),                    /* 外盘（主动买）手 */
      inner: txNum(f[TX_F.inner]),                    /* 内盘（主动卖）手 */
      avgPrice: txNum(f[TX_F.avgPrice]),
      /* 封单：买一价 × 买一量。涨停时它就是「封单金额」，比任何
       * 「主力净流入」都直接 —— 那是估算，这是挂在那儿的真单。 */
      sealAmt: (bid1V > 0 && bid1P > 0) ? Math.round(bid1P * bid1V * 100) : null,
      sealVol: bid1V > 0 ? Math.round(bid1V) : null,
      /* 内外盘比：>1 主动买占优。内盘为 0 时给 null（除零）*/
      ioRatio: (function () {
        const o = txNum(f[TX_F.outer]), i2 = txNum(f[TX_F.inner]);
        if (o === null || i2 === null || i2 <= 0) return null;
        return +(o / i2).toFixed(2);
      })(),
      five: five,
      tick: String(f[TX_F.time] || '')
    });
  }
  return out;
}

let THS_BOARD_CACHE = null;      /* { at, body } 板块榜 20 秒缓存，别把同花顺当自家数据库刷 */
let THS_COOL = 0;                /* 被同花顺限流的时间点：90 秒内不再打它，先拿旧数据顶着 */
const THS_STK_CACHE = {};        /* 板块成分股 60 秒缓存，按板块代码存 */

function thsCells(tr) {
  const out = [];
  const re = /<td[^>]*>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(tr))) {
    out.push(m[1].replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}

function thsPages(txt) {
  const m = /class="page_info">\s*\d+\s*\/\s*(\d+)/.exec(txt);
  return m ? Math.max(1, Number(m[1])) : 1;
}

/* 「2.49亿 / 8600万 / 1234567」统一成「亿」 */
function thsYi(s) {
  const m = /(-?\d+(?:\.\d+)?)\s*(亿|万)?/.exec(String(s || ''));
  if (!m) return null;
  const v = Number(m[1]);
  if (!isFinite(v)) return null;
  if (m[2] === '亿') return v;
  if (m[2] === '万') return +(v / 1e4).toFixed(2);
  return +(v / 1e8).toFixed(2);
}

function parseThsBoards(txt) {
  const body = txt.replace(/[\r\n]+/g, ' ');
  const rows = [];
  const trRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(body))) {
    const tr = m[1];
    const td = thsCells(tr);
    if (td.length < 12) continue;                     /* 表头是 <th>，这里自然被滤掉 */
    const node = (/code\/(\d{6})\//.exec(tr) || [])[1];
    const name = td[1];
    const chg = Number(td[2]);
    if (!node || !name || !isFinite(chg)) continue;
    const up = Number(td[6]) || 0;
    const down = Number(td[7]) || 0;
    rows.push({
      node: node,
      name: name,
      n: up + down,
      chg: +chg.toFixed(2),
      amount: (Number(td[4]) || 0) * 1e8,             /* 亿元 → 元，和板块行的 rvYi 对齐 */
      up: up,
      down: down,
      lead: {
        code: (/stockpage\.10jqka\.com\.cn\/(\d{6})/.exec(tr) || [])[1] || '',
        name: td[9] || '',
        price: Number(td[10]) || null,
        chg: Number(td[11]) || 0
      }
    });
  }
  return { pages: thsPages(body), rows: rows };
}

/* 板块成分股详情页每行 14 列：
 * 序号 / 代码 / 名称 / 现价 / 涨跌幅 / 涨跌 / 涨速 / 换手 / 量比 / 振幅
 * / 成交额 / 流通股 / 流通市值 / 市盈率
 */
function parseThsStocks(txt) {
  const body = txt.replace(/[\r\n]+/g, ' ');
  const rows = [];
  const trRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(body))) {
    const td = thsCells(m[1]);
    if (td.length < 13) continue;
    const code = (/^(\d{6})$/.exec(td[1]) || [])[1];
    const name = td[2];
    const price = Number(td[3]);
    const chg = Number(td[4]);
    if (!code || !name || !isFinite(price) || !isFinite(chg)) continue;
    rows.push({
      code: code,
      name: name,
      price: price,
      chg: chg,
      turnover: Number(td[7]) || null,
      amount: thsYi(td[10]),
      floatCap: thsYi(td[12])
    });
  }
  return { pages: thsPages(body), rows: rows };
}

/* ---------------- 路由 ---------------- */
/* ================= 模拟盘自动交易引擎 =================
 * 为什么放在服务端、不放在页面里：
 *   用户要「把界面关了也在跑」。页面的定时器一关就没了，只有这个进程是常驻的
 *   （exe 的浏览器窗口关掉，进程还在；手机端页面切后台也一样）。
 *
 * 它和页面共用同一份行情（snapLoad 的全市场快照，8 秒缓存），下单口径照抄
 * ppBuy / ppSell：市价成交、整百股、佣金万 2.5（最低 5 元）、过户费 0.001%、
 * 卖出加印花税 0.05%、T+1。这样「自动赚的」和「手动赚的」是同一把尺子。
 *
 * 账户独立于页面的本机账户（那份在 localStorage），存在 data/auto.json：
 * 页面只读不写，避免两边同时改同一份数据。页面上把它当成一个只读账户显示，
 * 名字叫「自动·AB/AC/AD」。
 *
 * 选股（每个交易日，最多三只）：
 *   A+B / A+C / A+D 三个六爻榜单各出一只，榜单是「上一个交易日」那一期，
 *   按名次 1→5 找第一个「今天 9:30 以来从没摸过 +5%」的票；
 *   前三都不行就往第四第五找，前五都不行这个策略当天不买。
 *
 * 钱：100 万建仓（三只均分），剩 100 万留着加仓。
 * 加仓：相对成本跌 5% 加 20 万，单只最多 5 次、每天最多 1 次。
 * 卖：涨停且盈利 ≥7% 卖；不涨停但盈利 ≥9% 卖；涨停了但只赚不到 7%，留到次日
 *     10:30，还没涨停就卖；持满 3 个交易日仍没触发，第 4 个交易日 9:40 清仓。
 * 卖掉的当天就从同一份榜单里补一只，保证账户里一直有三只。
 */

const AUTO_FILE = path.join(DATA_DIR, 'auto.json');

/* 默认参数。界面上每一项都能改，改完立刻生效，不用重启。 */
const AUTO_DEF = {
  on: false,             /* 总开关 */
  init: 2000000,         /* 本金 */
  budget: 1000000,       /* 建仓用多少（剩下的留作加仓） */
  buyFrom: '09:35',      /* 建仓窗口开始 */
  buyTo: '10:00',        /* 建仓窗口结束 */
  slowBuyAt: '09:40',    /* 绿盘又没拉升时，压到这个点再买 */
  liftMin: 0.8,          /* 离当日最低点拉起这么多算「有拉升」（%） */
  skipGem: true,         /* 创业板（300/301）不买 */
  jumpMax: 5,            /* 当天摸过这个涨幅就不买（%） */
  addDrop: 5,            /* 相对成本跌这么多加仓（%） */
  addAmount: 200000,     /* 每次加仓金额 */
  addMax: 5,             /* 单只最多加仓几次 */
  sellGain: 9,           /* 不涨停时，盈利到多少卖（%） */
  ztGain: 7,             /* 涨停时，盈利到多少才卖（%） */
  holdDays: 3,           /* 最多持有几个交易日 */
  exitAt: '09:40',       /* 到期清仓的时间 */
  noZtAt: '10:30',       /* 涨停次日：这个点还没涨停就卖 */
  topN: 5,               /* 每个策略看前几名 */
  pools: ['ab', 'ac', 'ad']
};
const AUTO_POOL_NAME = { ab: 'A+B', ac: 'A+C', ad: 'A+D' };
/* 参数的中文名，只用来写日志 */
const AUTO_CFG_NAME = {
  on: '开关', init: '本金', budget: '建仓金额', buyFrom: '开始买入', buyTo: '停止买入',
  slowBuyAt: '绿盘延时买入', liftMin: '拉升判定', skipGem: '跳过创业板',
  jumpMax: '涨幅上限', addDrop: '加仓跌幅', addAmount: '加仓金额', addMax: '加仓次数',
  sellGain: '止盈线', ztGain: '涨停止盈线', holdDays: '持有天数', exitAt: '清仓时间',
  noZtAt: '涨停次日观察', topN: '候选名次', pools: '策略'
};

/* A 股节假日，跟 index.html 的 XY_HOLIDAY 同一份（补一次管一年）。
 * 周末另外判，这里只放调休和法定假。 */
const AUTO_HOLIDAY = {
  '2026-01-01': 1, '2026-01-02': 1,
  '2026-02-16': 1, '2026-02-17': 1, '2026-02-18': 1, '2026-02-19': 1, '2026-02-20': 1, '2026-02-23': 1,
  '2026-04-06': 1,
  '2026-05-01': 1, '2026-05-04': 1, '2026-05-05': 1,
  '2026-06-19': 1,
  '2026-09-25': 1,
  '2026-10-01': 1, '2026-10-02': 1, '2026-10-05': 1, '2026-10-06': 1, '2026-10-07': 1, '2026-10-08': 1,
  '2027-01-01': 1
};

let AUTO = null;
/* 引擎里的「现在」。
 * 实盘恒为 null，各函数自己取 new Date()；
 * AUTO_TEST 注入 tick 时间时把它填上，买入/卖出的成交日期、时间戳才不会
 * 全部记成真实今天 —— 否则测试里注入 11-10 的行情，成交却记在 11-11，
 * 断言的日期一比对全落空，看起来像逻辑坏了。 */
let AUTO_NOW = null;
let AUTO_TIMER = null;
let AUTO_BUSY = false;

function autoD2(n) { return String(n).padStart(2, '0'); }
function autoDateKey(d) {
  return d.getFullYear() + '-' + autoD2(d.getMonth() + 1) + '-' + autoD2(d.getDate());
}
function autoHM(d) { return autoD2(d.getHours()) + ':' + autoD2(d.getMinutes()); }
function autoRound2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
/* 涨跌幅统一带符号：日志里 "+2.10%" 和 "-0.43%" 一眼能分清涨跌，
 * 光写 "2.10%" 得先看有没有负号才知道是红的还是绿的。 */
function autoPct(v) { const n = Number(v) || 0; return (n > 0 ? '+' : '') + n.toFixed(2) + '%'; }

function autoIsTradeDay(d) {
  const w = d.getDay();
  if (w === 0 || w === 6) return false;
  return !AUTO_HOLIDAY[autoDateKey(d)];
}
/* 往前 / 往后挪 n 个交易日（n 为 1 就是上一个 / 下一个交易日） */
function autoShiftDay(from, n) {
  const d = new Date(from.getTime());
  d.setHours(0, 0, 0, 0);
  let left = Math.abs(n) || 1, guard = 0;
  const step = n < 0 ? -1 : 1;
  while (left > 0 && guard++ < 400) {
    d.setDate(d.getDate() + step);
    if (autoIsTradeDay(d)) left--;
  }
  return d;
}
/* 从 from 到 to 之间隔了几个交易日（含 to，不含 from 之前）。
 * 买入当天算第 1 天，所以 buyDay === today 时返回 1。 */
function autoHoldDays(fromKey, toDate) {
  let d = new Date(fromKey + 'T00:00:00');
  if (isNaN(d.getTime())) return 1;
  const end = new Date(toDate.getTime());
  end.setHours(0, 0, 0, 0);
  let n = 0, guard = 0;
  while (d.getTime() <= end.getTime() && guard++ < 400) {
    if (autoIsTradeDay(d)) n++;
    d.setDate(d.getDate() + 1);
  }
  return Math.max(1, n);
}
/* 连续竞价时段（含集合竞价尾声，9:25 之后就算） */
function autoInSession(hm) {
  return (hm >= '09:25' && hm <= '11:30') || (hm >= '13:00' && hm <= '15:00');
}

/* 涨停价：主板 10%，创业板 / 科创板 20%，北交所 30%，ST 5%。
 * 行情里没有现成的涨停价，只能按昨收推 —— A 股就是这个算法，四舍五入到分。 */
function autoLimitUp(code, prev, name) {
  if (!(prev > 0)) return 0;
  let rate = 0.10;
  if (/^(300|301|688|689)/.test(code)) rate = 0.20;
  else if (/^(4|8|92)/.test(code)) rate = 0.30;
  if (/ST/i.test(String(name || ''))) rate = 0.05;
  return Math.round(prev * (1 + rate) * 100) / 100;
}

function autoFee(side, amount) {
  const comm = Math.max(5, amount * 0.00025);
  const transfer = amount * 0.00001;
  const tax = side === 'S' ? amount * 0.0005 : 0;
  return { total: autoRound2(comm + transfer + tax) };
}

/* ---------- 状态读写 ---------- */
function autoBlank() {
  return {
    v: 1,
    cfg: Object.assign({}, AUTO_DEF),
    acc: null,
    plans: {},          /* { '2026-11-06': { ab:[], ac:[], ad:[], days, at } } */
    day: { date: '', maxChg: {}, tried: {}, logged: {}, built: false },
    log: [],
    last: 0,
    lastMsg: ''
  };
}

function autoNewAcc() {
  const cfg = (AUTO && AUTO.cfg) || AUTO_DEF;
  const init = Number(cfg.init) || AUTO_DEF.init;
  return {
    v: 1, id: 'auto', name: '自动·AB/AC/AD',
    cash: init, init: init,
    pos: {}, trades: [], days: [], seq: 1,
    created: Date.now()
  };
}

function autoSanitize(o) {
  const base = autoBlank();
  if (!o || typeof o !== 'object') o = base;
  o.v = 1;
  o.cfg = Object.assign({}, AUTO_DEF, o.cfg || {});
  if (!Array.isArray(o.cfg.pools) || !o.cfg.pools.length) o.cfg.pools = AUTO_DEF.pools.slice();
  o.plans = (o.plans && typeof o.plans === 'object') ? o.plans : {};
  o.log = Array.isArray(o.log) ? o.log.slice(-400) : [];
  /* 「今日破例买入」的有效日期。对不上今天就是没开，不用额外清理 */
  o.force = typeof o.force === 'string' ? o.force : '';
  o.day = Object.assign({ date: '', maxChg: {}, tried: {}, logged: {}, sold: {}, built: false }, o.day || {});
  if (!o.acc || typeof o.acc !== 'object') o.acc = autoNewAcc();
  const a = o.acc;
  a.v = 1;
  a.id = 'auto';
  a.name = a.name || '自动·AB/AC/AD';
  a.cash = Number(a.cash) || 0;
  a.init = Number(a.init) > 0 ? Number(a.init) : o.cfg.init;
  a.pos = (a.pos && typeof a.pos === 'object') ? a.pos : {};
  a.trades = Array.isArray(a.trades) ? a.trades : [];
  a.days = Array.isArray(a.days) ? a.days : [];
  a.seq = Number(a.seq) || 1;
  a.created = Number(a.created) || Date.now();
  return o;
}

function autoLoad() {
  if (AUTO) return AUTO;
  let o = null;
  try { o = JSON.parse(fs.readFileSync(AUTO_FILE, 'utf8')); } catch (e) { o = null; }
  AUTO = autoSanitize(o);
  return AUTO;
}

function autoSave() {
  if (!AUTO) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    /* 先写临时文件再改名：中途断电也不会留下半个 JSON，把账户读废 */
    const tmp = AUTO_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(AUTO), 'utf8');
    fs.renameSync(tmp, AUTO_FILE);
  } catch (e) { /* 写不进去就算了，内存里还在跑，下一次再试 */ }
}

function autoLog(kind, msg) {
  autoLoad();
  const d = new Date();
  AUTO.log.push({ t: autoDateKey(d) + ' ' + autoD2(d.getHours()) + ':' + autoD2(d.getMinutes()) + ':' + autoD2(d.getSeconds()), k: kind, m: msg });
  if (AUTO.log.length > 400) AUTO.log = AUTO.log.slice(-400);
  AUTO.lastMsg = msg;
}

/* ---------- 逻辑日志 ----------
 * AUTO.log 记的是「做了什么」，是给用户看的操作记录；
 * 这份记的是「为什么」—— 每个候选股怎么被判掉的、卖出命中了哪一条规则。
 * 用户要拿它复盘调参数，所以：
 *   · 一行一件事，纯文本，不写花活
 *   · 按天落盘到 data/trace/YYYY-MM-DD.log，用记事本直接看
 *   · 内存里留最近 TRACE_MAX 行，面板上直接显示，不用读文件
 * 不放进 AUTO 里是有意的：auto.json 每轮都整份重写，塞几百行日志进去
 * 会让写盘变慢，而且这些行没有任何恢复价值。
 */
const TRACE_DIR = path.join(DATA_DIR, 'trace');
const TRACE_MAX = 800;
const TRACE = [];
let TRACE_DAY = '';
/* 决策类事件白名单。面板上「只看决策」就按它过滤 ——
 * 复盘时人想看的是「这一轮为什么买 / 为什么不买」，轮询心跳和持仓快照是背景音。 */
const TRACE_DEC = ['选股', '买入', '卖出', '加仓', '建仓', '风控', '破例', '异常'];
/* 同一句话连着说是没信息量的：三个策略都满仓的时候，「本轮不建仓」一天要说几十遍，
 * 全写进去就把真正的决策挤没了。所以连续重复（间隔 10 分钟内）只留第一条。
 * 注意只压「连着重复」—— 中间插了别的事件就重新算，这样能看出「同一句话在什么时候又成立」。 */
const TRACE_LAST = { ev: '', m: '', at: 0 };
function autoTrace(ev, msg) {
  const now = Date.now();
  if (ev === TRACE_LAST.ev && msg === TRACE_LAST.m && now - TRACE_LAST.at < 10 * 60 * 1000) {
    TRACE_LAST.at = now;      /* 记住它还在重复，但不再写一行 */
    return '';
  }
  TRACE_LAST.ev = ev;
  TRACE_LAST.m = msg;
  TRACE_LAST.at = now;
  const d = new Date(now);
  const hm = autoD2(d.getHours()) + ':' + autoD2(d.getMinutes()) + ':' + autoD2(d.getSeconds());
  const day = autoDateKey(d);
  TRACE.push({ t: hm, d: day, ev: ev, m: msg });
  if (TRACE.length > TRACE_MAX) TRACE.splice(0, TRACE.length - TRACE_MAX);
  try {
    fs.mkdirSync(TRACE_DIR, { recursive: true });
    fs.appendFileSync(path.join(TRACE_DIR, day + '.log'), hm + ' [' + ev + '] ' + msg + '\n', 'utf8');
  } catch (e) { /* 写不进去不影响交易 */ }
  TRACE_DAY = day;
  return hm;
}
/* 读某一天的逻辑日志（面板「逻辑日志」区用；也给外部脚本看） */
function autoTraceRead(day, n) {
  const lim = Math.max(1, Math.min(3000, Number(n) || 300));
  if (day && day !== TRACE_DAY) {
    try {
      const txt = fs.readFileSync(path.join(TRACE_DIR, day + '.log'), 'utf8');
      const lines = txt.split('\n').filter(Boolean);
      return lines.slice(-lim);
    } catch (e) { return []; }
  }
  return TRACE.slice(-lim).map(x => x.t + ' [' + x.ev + '] ' + x.m);
}

/* 一行是不是决策 —— 文件里的行是 "11:13:11 [买入] …"，取方括号里那个词。 */
function autoTraceIsDec(line) {
  const m = /\[([^\]]+)\]/.exec(String(line || ''));
  return !!(m && TRACE_DEC.indexOf(m[1]) >= 0);
}

/* 持仓快照的降噪。
 * 每轮给每只持仓写一行，3 只 × 每分钟 1 轮 = 一天上千行 —— 内存窗口只有 800 行，
 * 早上「为什么买这只」那几行会被自己挤掉，正好把用户最想看的部分冲走。
 * 所以只在状态真的变了的时候写：
 *   · 浮盈相对「上次写下来的那个数」动了 1.5 个百分点以上（用差值不用档位：
 *     按整数档分，价格在 0% 附近来回抖时会 -0.03/+0.06 反复跨档，一天能刷上百行）
 *   · 涨停 / 可卖数量 / 加仓次数 / 持有天数变了
 *   · 或者这只股已经安静了 POS_QUIET 没露面（补一条，免得看着像卡住）
 * 签名只放内存不落盘：进程重启后第一条必然写出，正好当「重启后的现状快照」。 */
const TRACE_POS = {};
const POS_QUIET = 10 * 60 * 1000;
const POS_STEP = 1.5;
function autoTracePos(code, it, x, gain, zt, holdN) {
  const sig = (zt ? 1 : 0) + '|' + it.avail + '|' + (it.adds || 0) + '|' + holdN;
  const old = TRACE_POS[code];
  const now = Date.now();
  if (old && old.sig === sig
    && Math.abs(gain - old.gain) < POS_STEP
    && now - old.at < POS_QUIET) return false;
  TRACE_POS[code] = { sig: sig, gain: gain, at: now };
  autoTrace('持仓', (it.name || code) + ' 成本 ' + it.cost.toFixed(2) + ' 现价 ' + x.p.toFixed(2)
    + ' 浮盈 ' + (gain >= 0 ? '+' : '') + gain.toFixed(2) + '%' + (zt ? ' 已涨停' : '')
    + ' 持有第 ' + holdN + '/' + AUTO.cfg.holdDays + ' 天 可卖 ' + it.avail + '/' + it.qty
    + ' 加仓 ' + (it.adds || 0) + '/' + AUTO.cfg.addMax);
  return true;
}

/* 轮询心跳：5 分钟一条（持仓数一变立刻写）。45 秒一条的话一天 400 行，
 * 内容几乎完全一样，翻日志的人得先跳过 400 行才看得到决策。 */
const TRACE_HB = { at: 0, n: -1 };
function autoTraceHeartbeat(hm, now) {
  const n = Object.keys(AUTO.acc.pos).length;
  if (n === TRACE_HB.n && Date.now() - TRACE_HB.at < 5 * 60 * 1000) return false;
  TRACE_HB.at = Date.now();
  TRACE_HB.n = n;
  autoTrace('轮询', 'hm=' + hm + ' 持仓 ' + n + '/' + (AUTO.cfg.pools || []).length
    + ' 现金 ' + autoRound2(AUTO.acc.cash) + (AUTO.force === autoDateKey(now) ? '（今日破例中）' : ''));
  return true;
}

/* ---------- 行情 ---------- */
/* 从全市场快照里挑出需要的几行，顺手把涨停价算好 */
function autoQuoteMap(rows) {
  const out = {};
  for (const r of (rows || [])) {
    const code = String(r.code || '');
    if (!code) continue;
    const p = Number(r.trade);
    if (!(p > 0)) continue;
    const prev = Number(r.settlement) || 0;
    out[code] = {
      code: code,
      name: r.name || '',
      p: p,
      prev: prev,
      chg: Number(r.changepercent) || 0,
      /* 开盘 / 最高 / 最低要留着：建仓要看「现在是绿盘还是红盘、离今天低点
       * 起来多少」，光有现价和涨幅判断不了「有没有拉升」。新浪这三列是现成的，
       * 早先图省事没往下传，结果买入只能在 9:35 一把梭。 */
      open: Number(r.open) || 0,
      high: Number(r.high) || 0,
      low: Number(r.low) || 0,
      up: autoLimitUp(code, prev, r.name)
    };
  }
  return out;
}

function autoIsZt(x) {
  return !!(x && x.up > 0 && x.p >= x.up - 0.005);
}

/* ---------- 账户动作（口径同 ppBuy / ppSell） ---------- */
function autoPosValue(q) {
  const a = AUTO.acc;
  let mv = 0;
  for (const code of Object.keys(a.pos)) {
    const it = a.pos[code];
    const x = q[code];
    mv += (x && x.p > 0 ? x.p : it.cost) * it.qty;
  }
  return mv;
}

function autoBuy(code, qty, x, pool, why) {
  const a = AUTO.acc;
  if (!(qty > 0) || qty % 100 !== 0) return false;
  const amt = x.p * qty;
  const fee = autoFee('B', amt).total;
  const need = amt + fee;
  if (need > a.cash + 0.005) return false;
  const today = autoDateKey(AUTO_NOW || new Date());
  a.cash = autoRound2(a.cash - need);
  const cur = a.pos[code] || { code: code, name: x.name, qty: 0, avail: 0, cost: 0, buyDay: today, openDay: today, adds: 0, addDay: '', ztDay: '' };
  const costSum = cur.cost * cur.qty + amt + fee;
  cur.qty += qty;
  cur.cost = costSum / cur.qty;
  /* 今天买的今天不能卖：avail 不动，qty 变大了，差额自然就是「今日买入」 */
  cur.avail = Math.max(0, Math.min(cur.avail || 0, cur.qty));
  cur.buyDay = today;
  cur.name = x.name;
  cur.pool = cur.pool || pool || '';
  if (!cur.openDay) cur.openDay = today;
  a.pos[code] = cur;
  a.trades.push({
    id: a.seq++, date: today, ts: autoHMS(),
    code: code, name: x.name, side: 'B', price: x.p, qty: qty,
    amount: autoRound2(amt), fee: fee, pnl: null, why: why || ''
  });
  autoLog('buy', '买入 ' + x.name + ' ' + qty + ' 股 @' + x.p.toFixed(2) + '（' + (AUTO_POOL_NAME[pool] || pool) + '，' + (why || '建仓') + '）');
  autoTrace('买入', x.name + '(' + code + ') ' + qty + ' 股 @' + x.p.toFixed(2) + '，金额 ' + autoRound2(x.p * qty) + '（' + (AUTO_POOL_NAME[pool] || pool) + '，' + (why || '建仓') + '）');
  return true;
}

function autoHMS() {
  const d = AUTO_NOW || new Date();
  return autoD2(d.getHours()) + ':' + autoD2(d.getMinutes()) + ':' + autoD2(d.getSeconds());
}

function autoSell(code, qty, x, why) {
  const a = AUTO.acc;
  const it = a.pos[code];
  if (!it) return false;
  const av = Math.min(it.avail || 0, it.qty);
  qty = Math.min(qty, av);
  if (!(qty > 0)) return false;
  const amt = x.p * qty;
  const fee = autoFee('S', amt).total;
  const realized = (x.p - it.cost) * qty - fee;
  a.cash = autoRound2(a.cash + amt - fee);
  it.qty -= qty;
  it.avail = Math.max(0, av - qty);
  const name = it.name;
  const pool = it.pool || '';
  if (it.qty <= 0) delete a.pos[code];
  a.trades.push({
    id: a.seq++, date: autoDateKey(AUTO_NOW || new Date()), ts: autoHMS(),
    code: code, name: name, side: 'S', price: x.p, qty: qty,
    amount: autoRound2(amt), fee: fee, pnl: autoRound2(realized), why: why || ''
  });
  autoLog('sell', '卖出 ' + name + ' ' + qty + ' 股 @' + x.p.toFixed(2) + '，实现 ' + (realized >= 0 ? '+' : '') + autoRound2(realized) + ' 元（' + why + '）');
  autoTrace('卖出', name + ' ' + qty + ' 股 @' + x.p.toFixed(2) + '，实现 ' + (realized >= 0 ? '+' : '') + autoRound2(realized) + ' 元（' + why + '）');
  /* 当天卖掉的票当天不再买回来。到期清仓正好落在 9:40，不清这一笔的话
   * 前脚刚卖、后脚同一只票又被当成「空位补充」买回去，等于没清。 */
  if (AUTO.day) AUTO.day.sold[code] = 1;
  return true;
}

/* ---------- 选股 ---------- */
/* 这一期该用哪份榜单：交易日 D 用「上一个交易日」起卦的那份 */
function autoPlanFor(now) {
  const prev = autoShiftDay(now, -1);
  const key = autoDateKey(prev);
  const p = AUTO.plans[key];
  return p ? { date: key, data: p } : null;
}

/* 某个策略下第一个「能买」的票。
 * 判断只有一条：今天 9:30 以来从没摸到过 jumpMax（默认 5%）。
 * 摸过又回落也不行 —— 这正是用户说的「涨高于 5% 后面回落了也不能买」。 */
function autoPick(pool, q) {
  const cfg = AUTO.cfg;
  const pn = AUTO_POOL_NAME[pool] || pool;
  const plan = autoPlanFor(AUTO_NOW || new Date());
  const planDay = autoDateKey(autoShiftDay(AUTO_NOW || new Date(), -1));
  if (!plan) return { err: '缺 ' + planDay + ' 的六爻榜单' };
  const list = (plan.data && plan.data[pool]) || [];
  if (!list.length) return { err: pn + ' 这份榜单是空的' };
  const why = [];
  for (const it of list.slice(0, cfg.topN)) {
    const rank = list.indexOf(it) + 1;
    const nm = it.name || '';
    /* 创业板不碰。涨跌幅 20%，一把阴线能吃掉主板两天的利润，而榜单和仓位
     * 都是照主板的节奏排的，混着买等于把回撤放大一倍。想放开就把 cfg.skipGem
     * 改成 false（auto.json 里直接改，界面上不摆这个开关）。 */
    if (cfg.skipGem !== false && /^(300|301)/.test(it.code)) {
      why.push(rank + '.' + nm + ' 创业板不碰');
      continue;
    }
    if (AUTO.acc.pos[it.code]) { why.push(rank + '.' + nm + ' 已持有'); continue; }
    if (AUTO.day.sold[it.code]) { why.push(rank + '.' + nm + ' 今天刚卖过'); continue; }
    if (AUTO.day.tried[it.code]) { why.push(rank + '.' + nm + ' 本轮已试过'); continue; }
    const x = q[it.code];
    if (!x || !(x.p > 0)) { why.push(rank + '.' + nm + ' 没行情'); continue; }
    const mx = AUTO.day.maxChg[it.code] == null ? x.chg : AUTO.day.maxChg[it.code];
    if (x.chg >= cfg.jumpMax || mx >= cfg.jumpMax) {
      AUTO.day.tried[it.code] = 'jump';
      why.push(rank + '.' + nm + ' 摸过 ' + autoPct(mx) + ' ≥ ' + cfg.jumpMax + '%');
      continue;
    }
    autoTrace('选股', pn + ' → 取第 ' + rank + ' 名 ' + nm + '(' + it.code + ')，现价 ' + x.p.toFixed(2)
      + ' 当前 ' + autoPct(x.chg) + ' / 今日最高 ' + autoPct(mx)
      + (why.length ? '；跳过：' + why.join('，') : ''));
    return { code: it.code, name: it.name || x.name, x: x, rank: rank };
  }
  autoTrace('选股', pn + ' → 前 ' + cfg.topN + ' 全不符合：' + (why.join('，') || '榜单为空'));
  return { err: pn + ' 前 ' + cfg.topN + ' 今天都不符合条件' };
}

function autoSlotAmount() {
  const cfg = AUTO.cfg;
  const slots = Math.max(1, (cfg.pools || AUTO_DEF.pools).length);
  return Math.min(Number(cfg.budget) / slots, AUTO.acc.cash);
}

function autoQtyOf(price, amount) {
  if (!(price > 0) || !(amount > 0)) return 0;
  /* 留 0.3% 给手续费，别算到「差几毛钱买不起」 */
  return Math.floor((amount * 0.997) / price / 100) * 100;
}

/* ---------- 每日滚动 ---------- */
function autoRollDay(now, q) {
  const today = autoDateKey(now);
  if (AUTO.day.date === today) return;
  /* built 的含义是「今天这三个坑已经有着落了」：
   * 昨天留下的仓位也算 —— 否则今天卖掉一只、想补回来的时候会被
   * 「过了 10:00 不建仓」这条拦住，账户就一直空一个坑。 */
  AUTO.day = {
    date: today, maxChg: {}, tried: {}, logged: {}, sold: {},
    built: Object.keys(AUTO.acc.pos).length >= (AUTO.cfg.pools || AUTO_DEF.pools).length
  };
  /* 新的一天：昨天买的全部解冻 */
  for (const code of Object.keys(AUTO.acc.pos)) {
    const it = AUTO.acc.pos[code];
    it.avail = it.qty;
  }
  autoLog('day', '新交易日 ' + today + '，持仓 ' + Object.keys(AUTO.acc.pos).length + ' 只');
}

/* 记录候选股当天摸到过的最高涨幅。
 * 必须在买入判断之前跑 —— 9:30 那一下冲高 6% 再砸下来，这一分钟才轮询到的话，
 * 靠「当前涨幅」是看不出来的。 */
function autoTrackJump(q) {
  const plan = autoPlanFor(AUTO_NOW || new Date());
  if (!plan) return;
  for (const pool of AUTO.cfg.pools) {
    for (const it of ((plan.data && plan.data[pool]) || []).slice(0, AUTO.cfg.topN)) {
      const x = q[it.code];
      if (!x) continue;
      const prev = AUTO.day.maxChg[it.code];
      AUTO.day.maxChg[it.code] = prev == null ? x.chg : Math.max(prev, x.chg);
    }
  }
}

/* ---------- 卖出 / 加仓 ---------- */
function autoSellPhase(now, hm, q) {
  const cfg = AUTO.cfg;
  const today = autoDateKey(now);
  for (const code of Object.keys(AUTO.acc.pos)) {
    const it = AUTO.acc.pos[code];
    if (!it || !(it.qty > 0)) { delete AUTO.acc.pos[code]; continue; }
    const x = q[code];
    if (!x || !(x.p > 0)) continue;
    const gain = it.cost > 0 ? (x.p / it.cost - 1) * 100 : 0;
    const zt = autoIsZt(x);
    const prevZt = it.ztDay || '';
    const holdN = autoHoldDays(it.openDay || it.buyDay || today, now);

    /* 状态没变就不写（见 autoTracePos 的注释）；下面是判断，不是记录 */
    autoTracePos(code, it, x, gain, zt, holdN);

    /* 1. 涨停 + 赚够了 → 卖 */
    if (zt && gain >= cfg.ztGain) {
      if (autoSell(code, it.avail, x, '涨停且盈利 ' + gain.toFixed(1) + '%')) continue;
    }
    /* 2. 没涨停但赚够了 → 卖 */
    if (!zt && gain >= cfg.sellGain) {
      if (autoSell(code, it.avail, x, '盈利 ' + gain.toFixed(1) + '%')) continue;
    }
    /* 3. 昨天封过板、但当时盈利不到 ztGain：今天这个点还没涨停就走 */
    if (prevZt && prevZt < today && hm >= cfg.noZtAt && !zt) {
      if (autoSell(code, it.avail, x, '昨日涨停未续板（' + cfg.noZtAt + '）')) continue;
    }
    /* 今天摸到涨停就记下来，明天用得上 */
    if (zt && it.ztDay !== today) it.ztDay = today;

    /* 4. 到期强制清仓：持有超过 holdDays 个交易日 */
    if (holdN > cfg.holdDays && hm >= cfg.exitAt) {
      if (autoSell(code, it.avail, x, '持有满 ' + cfg.holdDays + ' 个交易日，到期清仓')) continue;
    }
    /* 5. 跌够就加仓 */
    if (gain <= -cfg.addDrop && (it.adds || 0) < cfg.addMax && it.addDay !== today) {
      const amt = Math.min(Number(cfg.addAmount) || 0, AUTO.acc.cash);
      const qty = autoQtyOf(x.p, amt);
      if (qty > 0 && autoBuy(code, qty, x, it.pool || '', '跌 ' + gain.toFixed(1) + '% 加仓')) {
        it.adds = (it.adds || 0) + 1;
        it.addDay = today;
      }
    }
  }
}

/* ---------- 建仓 / 补仓 ---------- */
/* 绿盘的票不在 9:35 一把梭。
 * 开盘头五分钟的绿，很多是隔夜筹码在跑，价格还没走稳；这时候追进去，成交价
 * 往往就是当天的相对高点 —— 盘后一看「怎么买在开盘价」，就是这么来的。
 *
 * 判断只看两条，都中了才往后压：
 *   ① 现价相对昨收是绿的。红盘说明资金在进，不拦；
 *   ② 现价离今天最低点不到 liftMin（默认 0.8%），也就是没有像样的拉升。
 * 压到 slowBuyAt（默认 09:40）再买。中间要是拉起来了，立刻买，别把车错过。
 *
 * 返回空串 = 可以买；返回一句话 = 还在等，这句话直接进决策轨迹。
 */
function autoBuyMoment(x, hm) {
  const cfg = AUTO.cfg || AUTO_DEF;
  if (!(x.chg < 0)) return '';
  /* 没有最低价就当「判断不了」，放行。缺一列数据把建仓卡死，
   * 比买贵几分钱糟糕得多。 */
  if (!(x.low > 0)) return '';
  const low = x.low;
  const lift = (x.p / low - 1) * 100;
  if (lift >= (Number(cfg.liftMin) || AUTO_DEF.liftMin)) return '';
  const at = cfg.slowBuyAt || AUTO_DEF.slowBuyAt;
  if (hm < at) return '绿盘没拉升，压到 ' + at + ' 再买';
  return '';
}

function autoBuyPhase(now, hm, q) {
  const cfg = AUTO.cfg;
  const pools = cfg.pools || AUTO_DEF.pools;
  const held = AUTO.acc.pos;
  const target = pools.length;
  const nHeld = () => Object.keys(AUTO.acc.pos).length;
  /* 满仓就不再动手。这里按「总持仓数」算，不按「每个池都有仓」——
   * 跨池借位之后，某个池可能一只都没有，但总数已经够了，
   * 再按池算会一直以为缺货，反复去试。 */
  if (nHeld() >= target) { autoTrace('建仓', '已满 ' + target + ' 只，本轮不建仓'); return; }
  /* 哪些策略现在没有仓位 —— 卖掉的空位当天就要补回来 */
  const missing = pools.filter(p => !Object.keys(held).some(c => held[c].pool === p));
  if (hm < cfg.buyFrom) { autoTrace('建仓', hm + ' 还没到 ' + cfg.buyFrom + '，等开盘'); return; }

  /* 两个阶段，规矩不一样：
   *   · 还没着落（built=false）：只能在 buyTo 之前建仓。9:30 就开着的引擎
   *     不会拖到 11 点才追进去；中途启动的也一样，错过就等明天。
   *   · 已经有着落（built=true）：说明今天本来有三只，是卖掉空出来的，
   *     当天必须补回来，一直补到 14:50（再晚就是收盘价成交，不真实）。
   *
   * AUTO.force 是「今天破例买一次」的开关，存的是日期字符串（不是布尔）：
   * 用户 11 点才打开软件、想当天就有仓位，手动点一下「今日破例买入」，
   * 这一条窗口限制就不算数了。只影响「还没着落」那一段，别的规矩
   * （涨幅上限、仓位、补仓）一律照旧；日期一对不上就自动失效 ——
   * 放在顶层而不是 day 里，是因为 day 每天会被 autoRollDay 整个换掉。 */
  const late = hm > cfg.buyTo;
  const forced = AUTO.force === autoDateKey(now);
  if (late && !AUTO.day.built && !forced) {
    autoTrace('建仓', hm + ' 已过买入窗口 ' + cfg.buyTo + '，还没建仓，也没点「今日破例」 → 今天不买');
    if (!AUTO.day.logged.__late) {
      AUTO.day.logged.__late = 1;
      autoLog('skip', '已经过了 ' + cfg.buyTo + ' 的买入窗口，今天不建仓（想买就点「今日破例买入」）');
    }
    return;
  }
  if (late && forced) autoTrace('建仓', '今日破例生效（' + AUTO.force + '），忽略 ' + cfg.buyTo + ' 窗口');
  /* 破例也留个尾巴：14:57 之后买就是收盘价成交，没意义 */
  if (late && hm > (forced ? '14:57' : '14:50')) { autoTrace('建仓', hm + ' 太晚，不再补仓'); return; }

  /* 买一只。返回 true 表示真的成交了 —— 调用方靠它决定要不要继续借位 */
  const buyOne = (pool, tag) => {
    if (nHeld() >= target) return false;
    const pick = autoPick(pool, q);
    if (pick.err) {
      if (!AUTO.day.logged[pool]) {
        AUTO.day.logged[pool] = 1;
        autoLog('miss', pick.err + (tag === '借位' ? '' : '，先空着'));
      }
      return false;
    }
    /* 绿盘又没拉起来的，先压着（见 autoBuyMoment）。
     * 只写一次日志：15 秒一轮，每轮都写能把当天的日志刷没。 */
    const wait = autoBuyMoment(pick.x, hm);
    if (wait) {
      const wk = 'wait_' + pool;
      if (!AUTO.day.logged[wk]) {
        AUTO.day.logged[wk] = 1;
        autoLog('skip', pick.name + ' ' + wait + '（' + (AUTO_POOL_NAME[pool] || pool) + '）');
        autoTrace('建仓', pick.name + '(' + pick.code + ') ' + wait);
      }
      return false;
    }
    const amt = autoSlotAmount();
    const qty = autoQtyOf(pick.x.p, amt);
    if (qty <= 0) {
      if (!AUTO.day.logged[pool]) {
        AUTO.day.logged[pool] = 1;
        autoLog('miss', '可用资金 ' + autoRound2(AUTO.acc.cash) + ' 元买不了 100 股 ' + pick.name);
      }
      return false;
    }
    const okBuy = autoBuy(pick.code, qty, pick.x, pool,
      (tag === '借位' ? '跨池补位' : '建仓') + '·' + (AUTO_POOL_NAME[pool] || pool) + ' 第 ' + pick.rank);
    if (okBuy) AUTO.day.built = true;
    return okBuy;
  };

  /* 第一轮：每个空出来的池各补各的 */
  for (const pool of missing) {
    if (nHeld() >= target) break;
    buyOne(pool, '建仓');
  }

  /* 第二轮：还有空位但本池没票 → 按 A+B → A+C → A+D 的顺序去别的池借一只。
   * 目的是「账户始终三只」，不是「每个策略各留一只」；借来的票池名记成来源池，
   * 下一轮按总数判断已经满了，不会重复借。 */
  if (nHeld() < target) {
    for (const pool of pools) {
      if (nHeld() >= target) break;
      const before = nHeld();
      if (buyOne(pool, '借位') && nHeld() > before) {
        autoLog('fill', '有空位但本池没票，从 ' + (AUTO_POOL_NAME[pool] || pool) + ' 借一只补上（现 ' + nHeld() + '/' + target + '）');
      }
    }
  }
}

/* 每天一个净值点，收盘后再看就是当天的曲线 */
function autoSnapDay(now, q) {
  const a = AUTO.acc;
  const today = autoDateKey(now);
  const eq = autoRound2(a.cash + autoPosValue(q));
  const last = a.days[a.days.length - 1];
  if (last && last.d === today) last.eq = eq;
  else a.days.push({ d: today, eq: eq });
  if (a.days.length > 400) a.days = a.days.slice(-400);
}

/* ---------- 主循环 ---------- */
async function autoTick(nowArg, quotesArg) {
  autoLoad();
  AUTO_NOW = nowArg || null;
  const cfg = AUTO.cfg;
  if (!cfg.on) return { skip: 'off' };
  const now = nowArg || new Date();
  if (!autoIsTradeDay(now)) return { skip: '休市' };
  const hm = autoHM(now);
  if (!autoInSession(hm)) return { skip: '非交易时段 ' + hm };
  /* 一轮要打 56 个上游分页，别太密：买入窗口内 15 秒一轮（那段时间要盯「涨过 5% 没有」），
   * 其余时段 45 秒一轮 —— 卖点看的是「跌 5% 加仓」「涨 9% 卖」，45 秒够用。
   * 页面开着的时候它自己也在拉，两边共用同一个 8 秒缓存，不会翻倍。
   * 测试模式（注入 now）不受这个间隔限制。 */
  if (!nowArg) {
    const gap = (hm >= cfg.buyFrom && hm <= cfg.buyTo) ? 15000 : 45000;
    if (AUTO.last && Date.now() - AUTO.last < gap) return { skip: '间隔未到' };
  }
  if (AUTO_BUSY) return { skip: 'busy' };
  AUTO_BUSY = true;
  try {
    let rows = quotesArg;
    if (!rows) {
      const snap = await snapLoad();
      rows = snap && snap.rows;
    }
    if (!rows || !rows.length) return { skip: '没有行情' };
    const q = autoQuoteMap(rows);
    autoTraceHeartbeat(hm, now);
    autoRollDay(now, q);
    autoTrackJump(q);
    autoSellPhase(now, hm, q);
    autoBuyPhase(now, hm, q);
    autoSnapDay(now, q);
    AUTO.last = Date.now();
    autoSave();
    return { ok: true, hm: hm, pos: Object.keys(AUTO.acc.pos).length };
  } catch (e) {
    autoLog('err', '这一轮出错：' + String((e && e.message) || e).slice(0, 120));
    return { err: String((e && e.message) || e) };
  } finally {
    AUTO_BUSY = false;
  }
}

function autoStart() {
  if (AUTO_TIMER) return;
  /* 测试模式（AUTO_TEST=1）不挂定时器：tools/auto-test.js 是一轮一轮手动喂
   * 假时间和假行情的，后台再插一个用真实时间跑的循环，两边会互相打架。 */
  if (process.env.AUTO_TEST === '1') return;
  autoLoad();
  /* 20 秒一轮：比快照缓存（8 秒）长一点，不会每轮都打上游；
   * 对「9:30-10:00 盯 5%」这个精度够用。 */
  AUTO_TIMER = setInterval(() => { autoTick().catch(() => {}); }, 20000);
  if (AUTO_TIMER.unref) AUTO_TIMER.unref();
  setTimeout(() => { autoTick().catch(() => {}); }, 3000);
}

/* 页面推上来的榜单：{ date:'2026-11-06', days:1, ab:[{code,name,up,zt}], ac:[...], ad:[...] }
 * 只留前 20 名，多了没用；同一日期重复推就覆盖（页面重算过）。 */
function autoPutPlans(body) {
  autoLoad();
  const list = (body && Array.isArray(body.plans)) ? body.plans : [];
  let n = 0;
  for (const p of list) {
    const date = String((p && p.date) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const one = { at: Date.now(), days: Number(p.days) || 1 };
    for (const k of ['ab', 'ac', 'ad']) {
      one[k] = (Array.isArray(p[k]) ? p[k] : []).slice(0, 20).map(x => ({
        code: String(x.code || '').slice(-6),
        name: String(x.name || ''),
        up: Number(x.up) || 0,
        zt: Number(x.zt) || 0
      })).filter(x => x.code);
    }
    /* 内容一样就别动：页面每次打开、每 10 分钟都会推一遍，
     * 不判重的话日志里全是「收到 N 天的榜单」，真正有用的买入卖出被刷没了。 */
    const old = AUTO.plans[date];
    if (old && JSON.stringify({ ab: old.ab, ac: old.ac, ad: old.ad }) === JSON.stringify({ ab: one.ab, ac: one.ac, ad: one.ad })) continue;
    AUTO.plans[date] = one;
    n++;
  }
  /* 只留最近 15 天，别把文件撑大 */
  const keys = Object.keys(AUTO.plans).sort();
  while (keys.length > 15) delete AUTO.plans[keys.shift()];
  autoSave();
  if (n) autoLog('plan', '收到 ' + n + ' 天的六爻榜单（' + Object.keys(AUTO.plans).sort().slice(-3).join(' / ') + '）');
  return n;
}


/* ================= 分时走势（同花顺优先） =================
 * 主源：http://d.10jqka.com.cn/v6/time/hs_{code}/last.js
 *   JSONP 回一个 hs_{code} 对象：pre=昨收、date=交易日、data=逐分钟串。
 *   data 用「;」分点，每点「时间,现价,这一分钟成交额,累计均价,这一分钟成交量」。
 *   —— 均价是同花顺自己算好的，不用拿成交额除成交量去凑；pre 就是昨收，
 *   正好能画出参考图那种 ±x% 对称坐标。
 * 兜底：腾讯 minute/query（给的是累计量额，均价自己除）。
 * 缓存 30 秒：盘中够新；两个源都抓不到就吐上一份，不让图突然空掉。
 */
const TREND_TTL = 30 * 1000;
const TREND_CACHE = new Map();

function trendGet(url, ref) {
  return new Promise((resolve, reject) => {
    const mod = url.indexOf('https:') === 0 ? https : http;
    const req = mod.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Referer': ref || 'http://stockpage.10jqka.com.cn/'
      },
      timeout: 10000
    }, r => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
  });
}

function trendNum(v) {
  const n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : null;
}

async function trendThs(code) {
  const txt = await trendGet('http://d.10jqka.com.cn/v6/time/hs_' + code + '/last.js',
    'http://stockpage.10jqka.com.cn/');
  const m = /\(([\s\S]*)\)\s*;?\s*$/.exec(txt.trim());
  if (!m) throw new Error('同花顺分时格式变了');
  const o = JSON.parse(m[1])['hs_' + code];
  if (!o || !o.data) throw new Error('同花顺没给 ' + code + ' 的分时');
  const rows = [];
  String(o.data).split(';').forEach(seg => {
    const f = seg.split(',');
    if (f.length < 4) return;
    const t = String(f[0]).replace(/\D/g, '');
    const price = trendNum(f[1]), avg = trendNum(f[3]);
    if (!/^\d{4}$/.test(t) || !(price > 0)) return;
    rows.push({ t: t, price: price, avg: avg, amount: trendNum(f[2]), vol: trendNum(f[4]) });
  });
  if (rows.length < 2) throw new Error('同花顺分时只有 ' + rows.length + ' 个点');
  return { ok: true, code: code, name: o.name || '', pre: trendNum(o.pre),
           date: String(o.date || ''), n: rows.length, src: '同花顺', rows: rows };
}

async function trendTencent(code) {
  const mk = /^[69]/.test(code) ? 'sh' : (/^[84]/.test(code) ? 'bj' : 'sz');
  const sym = mk + code;
  const txt = await trendGet('https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=' + sym,
    'https://gu.qq.com/');
  const j = JSON.parse(txt);
  const o = (j.data || {})[sym] || {};
  const arr = (o.data || {}).data || [];
  const qt = (o.qt || {})[sym] || [];
  const rows = [];
  arr.forEach(line => {
    const f = String(line).trim().split(/\s+/);
    if (f.length < 4) return;
    const t = String(f[0]).replace(/\D/g, '');
    const price = trendNum(f[1]), vol = trendNum(f[2]), amount = trendNum(f[3]);
    if (!/^\d{4}$/.test(t) || !(price > 0)) return;
    const avg = (amount > 0 && vol > 0) ? amount / (vol * 100) : price;
    rows.push({ t: t, price: price, avg: avg, amount: amount, vol: vol * 100 });
  });
  if (rows.length < 2) throw new Error('腾讯分时只有 ' + rows.length + ' 个点');
  return { ok: true, code: code, name: qt[1] || '',
           pre: trendNum(qt[4]), date: String((o.data || {}).date || ''),
           n: rows.length, src: '腾讯', rows: rows };
}

/* 五日分时（同花顺那排里的「五日」）：连续 5 个交易日的分钟线。
 *
 * 走东财 trends2，ndays=5，一次就把 5 天全给了（每天 241 个点：09:30–11:30 + 13:00–15:00）。
 * 字段顺序：时间,开,收,高,低,成交量(手),成交额,均价 —— 分钟级只有「收」有意义，
 * 「开」除每天第一根外都是 0。
 *
 * 每天各自的昨收拿不到（接口只给最后一天的 preClose），所以第 2 天起用
 * 「前一天最后一点的价格」当基准线，第 1 天不画 —— 编一个基准比不画更误导。
 */
async function trendFive(code) {
  const url = 'https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=' + secidOf(code)
    + '&ndays=5&iscr=0&fields1=f1,f2,f3,f4,f5,f6,f7,f8'
    + '&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ut=fa5fd1943c7b386f172d6893dbfba10b';
  const r = await upstream(url, 'GET', { 'Referer': 'https://quote.eastmoney.com/' }, null, 15000);
  const j = JSON.parse(r.body.toString('utf8'));
  const d = (j && j.data) || {};
  const raw = d.trends || [];
  if (!raw.length) throw new Error('东财没给 ' + code + ' 的五日分时');

  const days = [];
  let cur = null, prevClose = 0;
  raw.forEach(line => {
    const f = String(line).split(',');
    if (f.length < 8) return;
    const stamp = f[0];                          /* 2026-11-11 09:30 */
    const date = stamp.slice(0, 10);
    const t = stamp.slice(11, 16).replace(':', '');   /* 0930 */
    const price = trendNum(f[2]);
    if (!/^\d{4}$/.test(t) || !(price > 0)) return;
    if (!cur || cur.date !== date) {
      /* 换日：上一天的收盘价就是这一天的基准 */
      prevClose = cur && cur.rows.length ? cur.rows[cur.rows.length - 1].price : 0;
      cur = { date: date, pre: prevClose, rows: [] };
      days.push(cur);
    }
    cur.rows.push({
      t: t, price: price, avg: trendNum(f[7]),
      vol: trendNum(f[5]), amount: trendNum(f[6])
    });
  });
  if (!days.length) throw new Error('五日分时解析后是空的');

  const today = days[days.length - 1];
  return {
    ok: true, code: code, name: d.name || '', src: '东财',
    days: days.length, date: today.date,
    pre: trendNum(d.preClose) || (days.length > 1 ? today.pre : 0),
    n: raw.length,
    /* rows 只放今天 —— 大字区和 facts 要的是「今天」的开高低，不是五天的 */
    rows: today.rows,
    all: days
  };
}

async function trendOne(code, force, wantDays) {
  const days = Number(wantDays) >= 2 ? 5 : 1;
  const key = days > 1 ? code + ':5' : code;
  const c = TREND_CACHE.get(key);
  if (!force && c && Date.now() - c.at < TREND_TTL) {
    return Object.assign({}, c.data, { at: c.at, cached: true });
  }
  let data = null;
  if (days > 1) {
    data = await trendFive(code);                /* 五日只有东财给，没有备胎 */
  } else {
    let err1 = '';
    try { data = await trendThs(code); }
    catch (e) { err1 = e.message; }
    if (!data) {
      try { data = await trendTencent(code); }
      catch (e2) { throw new Error('同花顺：' + err1 + '；腾讯：' + e2.message); }
    }
  }
  data.at = Date.now();
  TREND_CACHE.set(key, { at: data.at, data: data });
  return data;
}

async function handler(req, res) {
  /* 每个响应都带一枚签名头：谁把界面拆走重新套壳，抓一下请求就能看出来源。
   * 标记 SXD-1974147300（神仙道 / QQ 微信同号）。 */
  try{ res.setHeader('X-Author', 'SXD-1974147300'); }catch(e){}
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = u.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end();
    return;
  }

  try {
    /* 东方财富实时行情 */
    /* 东财：组合模式的第一顺位主源。它带行业分类（f100），但对接层对 TLS
     * 指纹敏感 —— 被拦时连接会被直接掐断，或者干脆不回。
     * 失败一次就压 90 秒：前端一次要翻几十页，不压的话每页都白等一遍。
     */
    if (p === '/api/em') {
      const target = u.searchParams.get('p');
      if (!target) return sendJson(res, 400, { error: '缺少参数 p' });
      if (Date.now() < EM_DOWN.until) {
        return sendJson(res, 502, { error: '东财暂时连不上（' + (EM_DOWN.why || '网络拦截') + '），稍后自动重试' });
      }
      const wait = Math.max(3000, Math.min(30000, Number(u.searchParams.get('t')) || 10000));
      try {
        const r = await upstream('https://push2.eastmoney.com' + target, 'GET',
          { 'Referer': 'https://quote.eastmoney.com/' }, null, wait);
        if (r.status !== 200) throw new Error('HTTP ' + r.status);
        sendUpstream(req, res, r.body, u);
      } catch (e) {
        EM_DOWN.until = Date.now() + 90000;
        EM_DOWN.why = String((e && e.message) || e).slice(0, 60);
        sendJson(res, 502, { error: '东财请求失败：' + EM_DOWN.why });
      }
      return;
    }

    /* ---------- 分时走势（同花顺优先，腾讯兜底） ---------- */
    if (p === '/api/trend') {
      const code = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      if (code.length !== 6) return sendJson(res, 400, { ok: false, error: '代码要是 6 位' });
      const force = u.searchParams.get('force') === '1';
      const days = Number(u.searchParams.get('days')) || 1;
      try {
        return sendJson(res, 200, await trendOne(code, force, days));
      } catch (e) {
        const c = TREND_CACHE.get(days >= 2 ? code + ':5' : code);
        if (c) return sendJson(res, 200,
          Object.assign({}, c.data, { at: c.at, stale: true, error: e.message }));
        return sendJson(res, 502, { ok: false, error: e.message });
      }
    }

    /* ---------- 历史日 K：回测 / 因子分析的数据底座 ----------
     * 东财 push2his，前复权，按代码缓存到 data/kline/{code}.json，当天有效。
     * 每根 K 线统一成数组：
     *   [日期, 开, 收, 高, 低, 成交量(手), 成交额(元), 振幅%, 涨跌幅%, 涨跌额, 换手%]
     */
    if (p === '/api/kline') {
      const codes = String(u.searchParams.get('codes') || '')
        .split(',').map(s => s.replace(/\D/g, '').slice(-6)).filter(Boolean);
      const uniq = Array.from(new Set(codes)).slice(0, 80);
      if (!uniq.length) return sendJson(res, 400, { error: '缺少 codes' });
      const per = klPeriod(u.searchParams.get('period'));
      /* 月线/周线一根顶几十根日线，天数上限单独放宽 */
      const cap = per === 'day' ? 1000 : 640;
      const days = Math.max(per === 'day' ? 30 : 12,
        Math.min(cap, Number(u.searchParams.get('days')) || (per === 'day' ? 260 : 120)));

      const out = {};
      let hit = 0;
      const CONC = 4;                /* 并发再高会被腾讯 WAF 拦，反而不如慢一点 */
      for (let i = 0; i < uniq.length; i += CONC) {
        const batch = uniq.slice(i, i + CONC);
        const rs = await Promise.all(batch.map(c =>
          fetchKlineOne(c, days, per).catch(e => ({ code: c, bars: [], err: String(e.message || e) }))
        ));
        rs.forEach(r => { out[r.code] = r.bars; if (r.hit) hit++; });
      }
      return sendJson(res, 200, { ok: true, data: out, cached: hit, total: uniq.length, period: per });
    }

    /* 全市场 K 线同步：GET 看进度，POST {action:start|stop} 开关。
     * 软件启动后自动跑一轮，断点续跑，当天已经下过的直接跳过。 */
    if (p === '/api/klsync') {
      if (req.method === 'POST') {
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { body = {}; }
        const act = String(body.action || 'start');
        if (act === 'stop') { klSyncStop(); return sendJson(res, 200, { ok: true, ...klsStatus() }); }
        klSyncRun();                 /* 不等它跑完，立刻把进度回给页面 */
        return sendJson(res, 200, { ok: true, ...klsStatus() });
      }
      return sendJson(res, 200, { ok: true, ...klsStatus() });
    }

    if (p === '/api/kstat') {
      const v = await klStatAsync();
      return sendJson(res, 200, { ok: true, ...v, sync: klsStatus() });
    }

    /* 5 日均量：量比的底座，纯读本地日K缓存，不走网络 */
    /* 指数日K：异动偏离值的基准（见 IDX_LIST 的注释） */
    if (p === '/api/idx') {
      const days = Math.max(40, Math.min(400, Number(u.searchParams.get('days')) || 90));
      const data = {};
      const names = {};
      for (const it of IDX_LIST) {
        data[it.k] = await idxBars(it, days);
        names[it.k] = it.name;
      }
      return sendJson(res, 200, { ok: true, data, names });
    }

    /* 个股日线明细：每一天真实的开高低收 / 涨跌幅 / 振幅 / 换手 / 成交额。
     * 个股查询那一屏直接用这个，不用再自己拿收盘价去推。 */
    if (p === '/api/dk') {
      const code = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      const n = Math.max(15, Math.min(90, Number(u.searchParams.get('n')) || 45));
      if (code.length !== 6) return sendJson(res, 400, { ok: false, error: 'code 不对' });
      let out = null;
      const hit = DK_MEM[code];
      if (hit && Date.now() - hit.at < 10 * 60 * 1000 && hit.rows.length >= Math.min(n, 15)) {
        out = hit;
      } else {
        /* 东财 push2his 连问两次就会被限流（返回空 body），失败后 5 分钟内别再问，
         * 直接走同花顺，省得每查一只票都白等一次超时 */
        let em = null, ths = null;
        if (Date.now() - DK_EM_FAIL > 5 * 60 * 1000) {
          try { em = await dkEastmoney(code, n); } catch (e) { em = null; }
          if (!em) DK_EM_FAIL = Date.now();
        }
        try { ths = await dkThs(code, n); } catch (e) { ths = null; }

        /* 两个源都拿到就逐字段互补；只拿到一个就用那一个 */
        if (em || ths) {
          const rows = mergeDays([em && em.rows, ths && ths.rows]);
          const src = (em && ths) ? '东方财富 + 同花顺'
            : em ? '东方财富' : '同花顺';
          out = { src, name: (em && em.name) || (ths && ths.name) || '', rows };
        }
        /* 两个都没给（限流 + 同花顺改版）才退回本机日K，字段是推出来的，标注清楚 */
        if (!out) { try { out = await dkLocal(code, n); } catch (e) { out = null; } }
        if (out) DK_MEM[code] = { at: Date.now(), src: out.src, name: out.name, rows: out.rows };
      }
      if (!out || !out.rows || !out.rows.length) {
        return sendJson(res, 200, { ok: false, error: '东财 / 同花顺 / 日K缓存 三个源都没给数据' });
      }
      return sendJson(res, 200, {
        ok: true, code, name: out.name || '', src: out.src,
        rows: out.rows.slice(-n)
      });
    }

    /* 严重异动：本地日K逐只算 10日/30日偏离，挑离红线近的（结果缓存 5 分钟） */
    if (p === '/api/heavy') {
      const d = await heavyScan();
      return sendJson(res, 200, {
        ok: true, at: d.at, day: d.day, scanned: d.n,
        data: d.list, name: IDX_LIST.reduce((a, x) => (a[x.k] = x.name, a), {})
      });
    }

    if (p === '/api/vol5') {
      const v = await vol5Load();
      return sendJson(res, 200, {
        ok: true,
        n: Object.keys(v.map).length,
        at: v.day,
        data: v.map
      });
    }

    /* 新浪财经全市场行情（默认数据源，免 Key）
     * 走新浪行情中心自己用的 Market_Center.getHQNodeData，node=hs_a 即沪深 A 股全市场。
     * 只放行 quotes_service 这一个前缀，避免变成任意网站代理。
     */
    /* 全市场快照「整包」接口：服务端并发拉齐新浪那 56 页，一次回给浏览器。
     * 为什么要有它：新浪单页上限 100 条，5500 只票就是 56 个请求，而页面必须等
     * 最后一个回来才能排序出结果 —— 实测 3.4 秒。整包之后浏览器只发 1 个请求，
     * 顺带在服务端留 8 秒的共享缓存：切页面、重绘都不会再打一遍上游。 */
    if (p === '/api/snap') {
      const v = await snapLoad();
      /* 行业表按需在后台起一次，第一次请求不等它（行业是补充信息，不能拖慢快照） */
      if (!SECTOR.map && !SECTOR.busy) sectorLoad().catch(() => {});
      const rows = snapWithSector(v, SECTOR.map);
      return sendJson(res, 200, {
        ok: true, at: v.at, n: rows.length, rows: rows,
        sectorSrc: SECTOR.map ? 'em-datacenter' : ''
      });
    }

    /* 全市场行业表（代码 → 行业）。东财 f100 挂了之后由这里顶上。 */
    if (p === '/api/sector') {
      const c = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      let map = SECTOR.map;
      if (!map) {
        try { map = await sectorLoad(); }
        catch (e) {
          return sendJson(res, 502, { ok: false, error: '行业表取不到：' + String(e.message || e) });
        }
      }
      if (c.length === 6) return sendJson(res, 200, { ok: true, code: c, sector: map[c] || '' });
      return sendJson(res, 200, { ok: true, n: Object.keys(map).length, at: SECTOR.at, map: map });
    }

    /* 远端版本策略：A 版启动时问一次。?force=1 跳过 30 分钟缓存。
     * 页面拿到 ok:false 必须放行 —— 断网时把人锁在门外比漏锁更糟。 */
    if (p === '/api/version') {
      const v = await verLoad(u.searchParams.get('force') === '1');
      return sendJson(res, 200, v);
    }

    if (p === '/api/sina') {
      const target = u.searchParams.get('p') || '';
      if (!/^\/quotes_service\/api\/json_v2\.php\/Market_Center\.getHQNodeData\?/.test(target)) {
        return sendJson(res, 400, { error: '只支持新浪全市场行情接口' });
      }
      const r = await upstream('https://vip.stock.finance.sina.com.cn' + target, 'GET', {
        'Referer': 'https://finance.sina.com.cn/',
        'Accept': '*/*'
      }, null, 15000);
      sendUpstream(req, res, r.body, u);
      return;
    }

    /* ---------- 腾讯行情快照（qt.gtimg.cn，免 Key） ----------
     * 新浪 / 扶摇 / 东财 三家都不给这几项，而它们恰好是涨停判定和风控要用的：
     *   涨停价 / 跌停价  —— 判断「是不是一字板」「封没封住」「距离跌停多远」
     *   量比             —— 唯一给出真实量比的免 Key 源（别家都要自己拿 5 日均量算）
     *   外盘 / 内盘      —— 主动买卖力量，比「主力净流入」更原始也更可信
     *   五档买卖         —— 封单厚度（买一量 × 买一价 = 真实封单金额）
     * 一次可带 180+ 个代码（实测 180 只全回），所以按代码批量补最划算。
     *
     * 上游是 GBK 的 JS 变量（v_sh600519="1~贵州茅台~600519~..."），
     * 服务端就地转成 JSON 再回浏览器，省得前端再处理 charset。 */
    if (p === '/api/tx') {
      const rawCodes = String(u.searchParams.get('codes') || '')
        .split(/[,\s，、;]+/).filter(Boolean)
        .map(s => String(s).toLowerCase().replace(/[^a-z0-9]/g, ''))
        .filter(s => /^(sh|sz|bj)\d{6}$/.test(s));
      if (!rawCodes.length) return sendJson(res, 400, { ok: false, error: 'codes 为空或格式不对（要 sh600519 这种）' });
      /* 单次最多 300 个：再多 URL 会长到上游直接回空。
       * 调用方负责分批，这里只做硬上限保护。 */
      const codes = rawCodes.slice(0, 300);
      const url = 'https://qt.gtimg.cn/q=' + codes.join(',');
      const r = await upstream(url, 'GET', {
        'Referer': 'https://gu.qq.com/',
        'User-Agent': TX_UA,
        'Accept': '*/*'
      }, null, 15000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '腾讯行情 HTTP ' + r.status });
      let txt;
      try { txt = new TextDecoder('gbk').decode(r.body); }
      catch (e) { return sendJson(res, 500, { ok: false, error: 'GBK 解码失败（当前 Node 可能缺 full-icu）' }); }
      const rows = parseTxQuotes(txt);
      return sendJson(res, 200, {
        ok: true, at: Date.now(), n: rows.length, want: codes.length, rows
      });
    }

    /* ---------- 个股资金流（新浪 MoneyFlow，免 Key） ----------
     * 这是「资金流向」这个因子唯一拿得到的真值。挨家试过的结论：
     *   东财 push2    —— 整台机器连不上（TLS 握手能成，对端一个字节不回）；
     *   同花顺 data   —— 401，反爬（chameleon 跳转脚本）；
     *   腾讯 ff_ 前缀 —— 只回 v_pv_none_match，个股资金流端点全是
     *                    "Can't load controller:FundflowController"；
     *   扶摇 / Tdx    —— 不给这一项（Tdx 那个 mainInflow 是拿内外盘估的，不是真值）。
     * 新浪这个接口是行情中心自己在用的，一次能带 800 个代码（实测 800 只 377KB
     * 一次全回，170ms；1200 只才撞 414 URL 过长）。所以整市场 5579 只 10 批就够。
     *
     * 字段（全部是「元」，除以 1e8 即亿）：
     *   r0_in / r0_out  超大单买入 / 卖出     r0 = r0_in + r0_out（这一档的成交总额）
     *   r1_* / r2_* / r3_*  大单 / 中单 / 小单，同样是 in、out、总额
     *   netamount       = Σ(r0..r3 全部四档的净额)
     *   curr_capital    流通股本（万股）
     *
     * ⚠️ 两个坑，都踩过，记在这里：
     *
     * 【坑一】netamount **不是**「主力净流入」。
     *   行业通用口径（东财文档 + 各家软件一致）：主力 = 超大单 + 大单，
     *   散户 = 中单 + 小单。而 netamount 是**四档全加**，把散户也算进去了。
     *   实测 5579 只验算：mainNet + retailNet ≡ netamount（maxDiff 0.00），
     *   证明拆解正确，也证明 netamount 确实是全口径。
     *   差别有多大？bj920002 N万达：主力 +0.0109 亿在进，全口径 -0.0158 亿在出，
     *   **方向完全相反**。拿 netamount 当主力资金，等于把「主力吃货散户跑」
     *   的票判成资金流出。所以这里输出 mainNet，netamount 只留作参考。
     *
     * 【坑二】r0x_ratio 上游这个字段是**坏的**，不能直接用。
     *   实测 5579 只里 |r0x_ratio| 的中位数 102.8%，1821 只超过 100% ——
     *   净占比不可能超过 100%（分母含全部买卖额，净额必然小于总额）。
     *   所以这里**丢掉上游字段，自己算**：
     *        mainPct = mainNet / Σ(r0..r3 总额) * 100
     *   实测 5572/5579 可算（7 只当天无成交），0 只越界 ±100%，
     *   分布 p1 -31.9 / p50 -3.3 / p99 +25.9，北交所 356 只也能算。
     * 上游返回数组顺序跟传入顺序**不一致**，必须按 symbol 关联回去。 */
    if (p === '/api/ff') {
      const rawCodes = String(u.searchParams.get('codes') || '')
        .split(/[,\s，、;]+/).filter(Boolean)
        .map(s => String(s).toLowerCase().replace(/[^a-z0-9]/g, ''))
        .filter(s => /^(sh|sz|bj)\d{6}$/.test(s));
      if (!rawCodes.length) return sendJson(res, 400, { ok: false, error: 'codes 为空或格式不对（要 sh600519 这种）' });

      /* 分批：每批 400 个 —— 800 也能过，留一半余量给不同网络环境的 URL 长度限制。
       * 批内并发不限，批与批串行（上游对突发并发敏感，串行才稳）。 */
      const FF_BATCH = 400;
      const out = [];
      const seen = Object.create(null);
      for (let i = 0; i < rawCodes.length; i += FF_BATCH) {
        const chunk = rawCodes.slice(i, i + FF_BATCH);
        const url = 'https://vip.stock.finance.sina.com.cn'
          + '/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj'
          + '?daima=' + chunk.join(',');
        let r;
        try {
          r = await upstream(url, 'GET', {
            'Referer': 'https://finance.sina.com.cn/',
            'User-Agent': TX_UA,
            'Accept': '*/*'
          }, null, 20000);
        } catch (e) { continue; }         /* 这一批挂了不影响别的批 */
        if (r.status !== 200) continue;
        let txt = r.body.toString('utf8');
        /* 【坑】上游对**单只**查询返回的是对象，不是数组：
         *   daima=sh600519          →  {"r0_in":"...","name":"贵州茅台",...}
         *   daima=sh600519,sz000001 →  [{"symbol":"sh600519",...},{...}]
         * 而且单只那个对象**连 symbol 字段都没有**，靠 symbol 关联根本关不上。
         * 以前这里只找 '['，单只请求 indexOf('[') < 0 直接 continue，
         * 整批数据静默丢光 —— 机器人探能力打 ?codes=sh600519 永远拿到 n:0，
         * 看着像「资金流接口坏了」，其实只是两种返回结构没兼容。
         * 所以：先按数组解，解不出再按单个对象解，用请求里的代码补 symbol。 */
        let arr = null;
        const a = txt.indexOf('['), b = txt.lastIndexOf(']');
        if (a >= 0 && b > a) {
          try {
            const v = JSON.parse(txt.slice(a, b + 1));
            if (Array.isArray(v)) arr = v;
          } catch (e) { /* 落到下面的对象分支 */ }
        }
        if (!arr) {
          const oa = txt.indexOf('{'), ob = txt.lastIndexOf('}');
          if (oa >= 0 && ob > oa) {
            try {
              const v = JSON.parse(txt.slice(oa, ob + 1));
              if (v && typeof v === 'object' && !Array.isArray(v)) {
                /* 补 symbol：单只查询时 chunk 只有一个代码，直接认它 */
                if (!v.symbol && chunk.length === 1) v.symbol = chunk[0];
                arr = [v];
              }
            } catch (e) { /* 真解析不了，这批跳过 */ }
          }
        }
        if (!arr || !arr.length) continue;
        arr.forEach(x => {
          if (!x || !x.symbol) return;
          const code = String(x.symbol).replace(/\D/g, '').slice(-6);
          if (!code || seen[code]) return;
          seen[code] = 1;
          const g = k => txNum(x[k]);
          const yi = v => (v === null ? null : +(v / 1e8).toFixed(4));
          /* 四档成交总额（in+out）。上游 r0..r3 就是这一个含义，
           * 拿它当分母算净占比 —— 见上面注释，别信上游的 r0x_ratio。 */
          const tiers = ['r0', 'r1', 'r2', 'r3'].map(k => g(k));
          const amtAll = tiers.every(v => v === null)
            ? null
            : tiers.reduce((s, v) => s + (v || 0), 0);
          /* 四档净额（in - out）。上游字段 r0/r1/r2/r3 是**总额**，别用错。 */
          const tierNet = k => {
            const i = g(k + '_in'), o = g(k + '_out');
            return (i === null || o === null) ? null : i - o;
          };
          const n0 = tierNet('r0'), n1 = tierNet('r1'), n2 = tierNet('r2'), n3 = tierNet('r3');
          /* 主力净额 = 超大单 + 大单（行业口径：主力=超大+大，散户=中+小）。
           * netamount 是四档全加，含散户，**不能**当主力用。 */
          const mainYuan = (n0 === null || n1 === null) ? null : n0 + n1;
          const retailYuan = (n2 === null || n3 === null) ? null : n2 + n3;
          const netAllYuan = g('netamount');   /* 全口径，留作参考与自洽校验 */
          /* 主力净占比：主力净额 / 全部成交额。分母 <=0（当天完全没成交）才算缺。
           * 夹到 ±100 是兜底 —— 实测 5572 只无一越界。 */
          let netPct = null;
          if (mainYuan !== null && amtAll !== null && amtAll > 0) {
            netPct = +(mainYuan / amtAll * 100).toFixed(2);
            if (netPct > 100) netPct = 100;
            if (netPct < -100) netPct = -100;
          }
          out.push({
            code: code,
            symbol: String(x.symbol),
            name: String(x.name || '').replace(/[\u0000-\u001f]/g, ''),
            price: g('trade'),
            chgPct: g('changeratio') === null ? null : +(g('changeratio') * 100).toFixed(2),
            /* 主力净流入（亿）= 超大单净额 + 大单净额。0 是有效值，只有 null 才缺。 */
            net: yi(mainYuan),
            /* 主力净占比（%），主力净额 / 四档成交总额，跟 net 同号。
             * 分母没有（当天无成交）才 null，因子层见到 null 就只用金额项。 */
            netPct: netPct,
            /* 全口径净额（亿，含散户）= 上游 netamount，仅作参考与校验 */
            netAll: yi(netAllYuan),
            /* 散户净额（亿）= 中单 + 小单。主力进、散户出 = 好票的典型形态，
             * 光看主力净额看不出来，两者一起看才够用。 */
            retail: yi(retailYuan),
            /* 当日成交额（亿）= 四档总额，用来判断净占比可不可信 */
            amt: yi(amtAll),
            /* 四档资金净额：超大 / 大 / 中 / 小（亿，净额 = in - out）
             * 注意跟上面的 amt 不同 —— amt 是总额（in+out），这几个是净额。 */
            r0: yi(n0),
            r1: yi(n1),
            r2: yi(n2),
            r3: yi(n3),
            /* 流通股本（万股）—— TickFlow 缺这一项时的替补 */
            floatSharesWan: g('curr_capital')
          });
        });
      }
      return sendJson(res, 200, {
        ok: true, at: Date.now(), n: out.length, want: rawCodes.length, rows: out
      });
    }

    /* 新浪行业 / 概念板块列表（涨跌复盘页的板块榜）
     * newSinaHy.php 是行业，newFLJK.php?param=class 是概念。
     * 上游是 GBK 的 JS 变量，这里就地转成 UTF-8 的 JSON 再回浏览器——
     * 交给浏览器解 GBK 要额外处理 charset，服务端转一次省事也稳。
     */
    if (p === '/api/sinaboard') {
      const kind = u.searchParams.get('kind') === 'concept' ? 'concept' : 'industry';
      const target = kind === 'concept'
        ? 'https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class'
        : 'https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php';
      const r = await upstream(target, 'GET', {
        'Referer': 'https://finance.sina.com.cn/',
        'Accept': '*/*'
      }, null, 15000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '新浪板块接口 HTTP ' + r.status });
      let txt;
      try {
        txt = new TextDecoder('gbk').decode(r.body);
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: 'GBK 解码失败（当前 Node 可能缺 full-icu）' });
      }
      const i = txt.indexOf('{'), j = txt.lastIndexOf('}');
      if (i < 0 || j <= i) return sendJson(res, 502, { ok: false, error: '新浪板块接口返回的不是预期格式' });
      let raw;
      try {
        raw = JSON.parse(txt.slice(i, j + 1));
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: '新浪板块接口解析失败' });
      }
      /* 每行是逗号串：node,名称,家数,均价,均涨跌,涨跌幅,成交量,成交额,领涨股代码,领涨股涨幅,领涨股现价,领涨股涨跌,领涨股名称 */
      const boards = [];
      Object.keys(raw).forEach(k => {
        const a = String(raw[k] || '').split(',');
        if (a.length < 13) return;
        const n = Number(a[2]);
        const chg = Number(a[5]);
        if (!a[0] || !a[1] || !isFinite(chg)) return;
        boards.push({
          node: a[0],
          name: a[1],
          n: isFinite(n) ? n : 0,
          avgPrice: Number(a[3]) || null,
          chg: +chg.toFixed(2),
          amount: Number(a[7]) || 0,          // 元
          volume: Number(a[6]) || 0,          // 股
          lead: {
            code: String(a[8] || '').replace(/\D/g, '').slice(-6),
            name: a[12] || '',
            chg: Number(a[9]) || 0,
            price: Number(a[10]) || null
          }
        });
      });
      boards.sort((x, y) => y.chg - x.chg);
      return sendJson(res, 200, { ok: true, kind, n: boards.length, at: Date.now(), boards });
    }

    /* ---------- 同花顺行业板块榜（「涨幅板块」的实时数据源） ----------
     * 新浪那套 newSinaHy / newFLJK 是几分钟才刷一次的静态页，盘中经常落后大盘一截，
     * 而且行业只分 49 个一级，看不出「种植业与林业 +2.87%」这种真正的主线。
     * 同花顺 q.10jqka.com.cn 的板块列表页免登录、免 Key，字段和 App「板块统计」
     * 是同一套（板块 / 涨跌幅 / 成交额 / 上涨下跌家数 / 领涨股），50 行一页，
     * 行业共 90 个左右，两页并发拉完。
     * 只有行业有公开榜单页；概念板块同花顺没开放，前端走东财。
     */
    if (p === '/api/thsboard') {
      if (THS_BOARD_CACHE && Date.now() - THS_BOARD_CACHE.at < 20000) {
        return sendJson(res, 200, THS_BOARD_CACHE.body);
      }
      /* 同花顺对同一 IP 的短时高频很敏感（几秒内打十几次就回 401 挑战页），
       * 被限流后 90 秒内不再碰它：有旧数据就先顶上，并标记 stale 让前端提示。 */
      if (Date.now() < THS_COOL) {
        if (THS_BOARD_CACHE) {
          return sendJson(res, 200, Object.assign({}, THS_BOARD_CACHE.body, { stale: true }));
        }
        return sendJson(res, 429, { ok: false, error: '同花顺限流冷却中，稍后自动重试' });
      }
      /* 注意走整页而不是 /ajax/1/ 片段：ajax 那条路挂了 chameleon 反爬（401 挑战页），
       * 整页 HTML 是放行的，表格结构完全一样，解析器不用改。 */
      const pageUrl = pn => 'https://q.10jqka.com.cn/thshy/index/field/199112/order/desc/page/'
        + pn + '/';
      const pull = async pn => {
        const r = await upstream(pageUrl(pn), 'GET', {
          'User-Agent': THS_UA,
          'Referer': 'https://q.10jqka.com.cn/thshy/'
        }, null, 12000);
        if (r.status !== 200) throw new Error('同花顺板块页 HTTP ' + r.status);
        let txt;
        try { txt = new TextDecoder('gbk').decode(r.body); }
        catch (e) { throw new Error('GBK 解码失败（当前 Node 可能缺 full-icu）'); }
        return parseThsBoards(txt);
      };
      try {
        const first = await pull(1);
        if (!first.rows.length) throw new Error('同花顺板块页解析为空');
        const pages = Math.min(4, first.pages);
        let rows = first.rows.slice();
        if (pages > 1) {
          const rest = await Promise.all(
            Array.from({ length: pages - 1 }, (_, i) => pull(i + 2).catch(() => ({ rows: [] })))
          );
          rest.forEach(o => { rows = rows.concat(o.rows); });
        }
        rows.sort((a, b) => b.chg - a.chg);
        const body = { ok: true, kind: 'industry', src: '同花顺', n: rows.length, at: Date.now(), boards: rows };
        THS_BOARD_CACHE = { at: Date.now(), body: body };
        return sendJson(res, 200, body);
      } catch (e) {
        THS_COOL = Date.now() + 90000;
        if (THS_BOARD_CACHE) {
          return sendJson(res, 200, Object.assign({}, THS_BOARD_CACHE.body,
            { stale: true, err: String(e.message || e) }));
        }
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }

    /* ---------- 同花顺板块成分股（点开板块看个股排行） ----------
     * 详情页 HTML 直接给成分股表，按涨跌幅倒序，20 行一页；
     * 100 只以内最多翻 5 页，够看「这个板块里谁在涨」。
     */
    if (p === '/api/thsstocks') {
      const code = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      if (code.length !== 6) return sendJson(res, 400, { ok: false, error: 'code 需要 6 位数字' });
      const hit = THS_STK_CACHE[code];
      if (hit && Date.now() - hit.at < 60000) return sendJson(res, 200, hit.body);
      const pageUrl = pn => 'https://q.10jqka.com.cn/thshy/detail/code/' + code
        + '/order/desc/page/' + pn + '/';
      const pull = async pn => {
        const r = await upstream(pageUrl(pn), 'GET', {
          'User-Agent': THS_UA,
          'Referer': 'https://q.10jqka.com.cn/thshy/detail/code/' + code + '/'
        }, null, 12000);
        if (r.status !== 200) throw new Error('同花顺板块详情 HTTP ' + r.status);
        let txt;
        try { txt = new TextDecoder('gbk').decode(r.body); }
        catch (e) { throw new Error('GBK 解码失败（当前 Node 可能缺 full-icu）'); }
        return parseThsStocks(txt);
      };
      try {
        const first = await pull(1);
        const pages = Math.min(5, first.pages);
        let rows = first.rows.slice();
        if (pages > 1) {
          const rest = await Promise.all(
            Array.from({ length: pages - 1 }, (_, i) => pull(i + 2).catch(() => ({ rows: [] })))
          );
          rest.forEach(o => { rows = rows.concat(o.rows); });
        }
        rows.sort((a, b) => b.chg - a.chg);
        const body = { ok: true, code, src: '同花顺', n: rows.length, at: Date.now(), rows: rows };
        THS_STK_CACHE[code] = { at: Date.now(), body: body };
        return sendJson(res, 200, body);
      } catch (e) {
        THS_COOL = Date.now() + 90000;
        return sendJson(res, 502, { ok: false, error: String(e.message || e) });
      }
    }

    /* 东财涨停 / 炸板 / 跌停池（连板梯队的数据来源）
     * push2ex 和 push2 是两个域名，这里单独开一条，只放行三个池接口。
     */
    /* ---------- 消息面（「为什么涨」用） ----------
     * 两个都能免 Key 抓，服务端统一转成干净的 JSON：
     *   /api/news?kw=传媒  → 东方财富站内新闻搜索，按时间倒序，带媒体名与原文链接
     *   /api/flash         → 新浪财经 7x24 快讯流，盘中一条条滚的那种
     * 同花顺的「投资日历」没有公开接口（要登录客户端），所以这里不做，界面上给外链。
     */
    if (p === '/api/news') {
      const kw = String(u.searchParams.get('kw') || '').trim().slice(0, 24);
      if (!kw) return sendJson(res, 400, { ok: false, error: '缺少 kw' });
      const n = Math.max(1, Math.min(60, Number(u.searchParams.get('n')) || 8));
      /* sort=default 是相关度排序，标题基本都带关键词；sort=time 只按时间倒序，
       * 晚上搜板块会全是当天的个股公告，反而看不到「板块为什么涨」。
       * scope=title 只在标题里搜：召回的都是「标题里真提了这条线」的稿子，
       * 比默认的全文检索干净得多（实测命中率 100% vs 10%）。 */
      const sort = u.searchParams.get('sort') === 'time' ? 'time' : 'default';
      const scope = u.searchParams.get('scope') === 'default' ? 'default' : 'title';
      const page = Math.max(1, Math.min(5, Number(u.searchParams.get('page')) || 1));
      const param = {
        uid: '', keyword: kw, type: ['cmsArticleWebOld'],
        client: 'web', clientType: 'web', clientVersion: 'curr',
        param: {
          cmsArticleWebOld: {
            searchScope: scope, sort: sort, pageIndex: page, pageSize: n,
            preTag: '', postTag: ''
          }
        }
      };
      const url = 'https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param='
        + encodeURIComponent(JSON.stringify(param));
      const r = await upstream(url, 'GET', { 'Referer': 'https://so.eastmoney.com/' }, null, 12000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '东财搜索 HTTP ' + r.status });
      const txt = r.body.toString('utf8');
      const i = txt.indexOf('{'), j = txt.lastIndexOf('}');
      if (i < 0 || j <= i) return sendJson(res, 502, { ok: false, error: '东财搜索返回格式异常' });
      let j2;
      try { j2 = JSON.parse(txt.slice(i, j + 1)); }
      catch (e) { return sendJson(res, 502, { ok: false, error: '东财搜索解析失败' }); }
      const strip = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
      const arr = ((j2.result || {}).cmsArticleWebOld) || [];
      const items = arr.map(o => ({
        title: strip(o.title),
        src: strip(o.mediaName),
        date: String(o.date || ''),
        url: String(o.url || ''),
        digest: strip(o.content).slice(0, 90)
      })).filter(x => x.title);
      return sendJson(res, 200, { ok: true, kw, n: items.length, items });
    }

    /* ---------- 个股所属板块（详情页消息面用） ----------
     * 东财 F10「核心题材」接口，一只票一次请求，返回全部所属板块，按 BOARD_RANK
     * 从行业一路排到概念。数据源里只有 TdxQuant 会给行业，而且只补 80 只；
     * 这里免 Key 单查，任何源都能用。
     *
     * 必须过滤：原始列表里混着「沪股通 / 融资融券 / 基金减仓 / 2026中报预增 / 昨日涨停」
     * 这类交易属性和财报事件标签，拿它们去搜新闻只会搜到一屏无关公告。
     */
    if (p === '/api/embk') {
      const code = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      if (code.length !== 6) return sendJson(res, 400, { ok: false, error: 'code 需要 6 位数字' });
      /* 沪 6 / 900，北交所 4、8、92，其余深市 */
      const pre = /^(6|900)/.test(code) ? 'SH' : /^(4|8|92)/.test(code) ? 'BJ' : 'SZ';
      const url = 'https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code='
        + pre + code;
      const r = await upstream(url, 'GET', {
        'Referer': 'https://emweb.securities.eastmoney.com/'
      }, null, 12000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '东财 F10 HTTP ' + r.status });
      let j2;
      try { j2 = JSON.parse(r.body.toString('utf8')); }
      catch (e) { return sendJson(res, 502, { ok: false, error: '东财 F10 解析失败' }); }
      const raw = ((j2 || {}).ssbk) || [];
      /* 地域 / 指数成分 / 风格 / 财报事件 / 交易属性 —— 一律不是「题材」。
       * 少滤一条，「融资融券」就会带着一屏无关公告混进搜索结果。 */
      const BAD = /(板块|特区|风格|组合|指数|重仓|新进|减仓|增仓|持有|预增|预减|预亏|涨停|首板|多板|热股|融资融券|沪股通|深股通|MSCI|富时|标普|标准普尔|HS300|深证|创业板|创业成份|深成|上证|中证|破净|百元|次新|转债|举牌|养老金|QFII|社保|机构|龙头|权重|大盘|中盘|小盘|周期|价值|成长|市盈率|市净率|市销率|股$|股通|AH)/;
      const boards = [];
      raw.slice()
        .sort((a, b) => (a.BOARD_RANK || 99) - (b.BOARD_RANK || 99))
        .forEach(x => {
          const nm = String(x.BOARD_NAME || '').trim();
          if (!nm || BAD.test(nm)) return;
          /* 「银行」「银行Ⅱ」「股份制银行Ⅲ」是同一件事的三层叫法，只留最外层 */
          if (boards.some(o => o.indexOf(nm) >= 0 || nm.indexOf(o) >= 0)) return;
          /* 只搜前三个：再多就是地域概念和边角题材，召回全是噪音 */
          if (boards.length < 3) boards.push(nm);
        });
      return sendJson(res, 200, {
        ok: true, code,
        name: raw.length ? String(raw[0].SECURITY_NAME_ABBR || '') : '',
        boards
      });
    }

    if (p === '/api/flash') {
      const url = 'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=100'
        + '&zhibo_id=152&tag_id=0&dire=f&dpc=1&type=0';
      const r = await upstream(url, 'GET', { 'Referer': 'https://finance.sina.com.cn/7x24/' }, null, 12000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '新浪快讯 HTTP ' + r.status });
      let j2;
      try { j2 = JSON.parse(r.body.toString('utf8')); }
      catch (e) { return sendJson(res, 502, { ok: false, error: '新浪快讯解析失败' }); }
      const list = ((((j2.result || {}).data) || {}).feed || {}).list || [];
      const strip = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
      const items = list.map(o => ({
        time: String(o.create_time || '').slice(5, 16),   /* MM-DD HH:mm */
        day: String(o.create_time || '').slice(0, 10),
        text: strip(o.rich_text).slice(0, 160),
        tags: (o.tag || []).map(t => strip(t.name)).filter(Boolean).slice(0, 3)
      })).filter(x => x.text);
      return sendJson(res, 200, { ok: true, n: items.length, items });
    }

    /* 金十数据 · 快讯（顶栏那条滚动消息用）。
     * 走 jin10 自己站点上的 flash_newest.js —— 免 Key、免登录，返回最新 50 条。
     * 它同时推中文原文和英文翻译（英文那条是机器翻的），这里只留中文：
     * 顶栏只有一行宽，中英混排看起来像乱码。 */
    if (p === '/api/jin10') {
      const n = Math.min(60, Math.max(1, Number(u.searchParams.get('n')) || 24));
      const r = await upstream('https://www.jin10.com/flash_newest.js?t=' + Date.now(), 'GET', {
        'Referer': 'https://www.jin10.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'
      }, null, 12000);
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '金十 HTTP ' + r.status });
      const raw = r.body.toString('utf8');
      let arr = null;
      try {
        /* 前面是 "var newest = "，取第一个 [ 到最后一个 ] 之间那段 */
        arr = JSON.parse(raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1));
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: '金十返回解析失败' });
      }
      if (!Array.isArray(arr)) return sendJson(res, 502, { ok: false, error: '金十返回不是数组' });
      const strip = s => String(s || '')
        .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ').trim();
      const items = arr.map(o => {
        const d = o.data || {};
        const text = strip(d.content || d.title || '');
        const t = String(o.time || '');
        return {
          id: String(o.id || ''),
          time: t.slice(11, 16),        /* HH:mm */
          at: t.slice(0, 16),           /* YYYY-MM-DD HH:mm */
          text,
          important: o.important ? 1 : 0
        };
      }).filter(x => x.text && /[\u4e00-\u9fa5]/.test(x.text)).slice(0, n);
      return sendJson(res, 200, { ok: true, n: items.length, items });
    }

    /* 财联社 · 电报（顶栏快讯的右半边，与金十并列）。
     * 接口本身要签名：sign = md5(sha1(按 key 排序的 query))，这是财联社前端自己在用的那套；
     * 不带 sign 会回 {"errno":10012,"msg":"签名错误"}。
     * 注意签名用的是**未编码**的原始值，URL 上的参数再 encodeURIComponent。 */
    if (p === '/api/cls') {
      const crypto = require('crypto');
      const n = Math.min(40, Math.max(1, Number(u.searchParams.get('n')) || 20));
      const qs = { app: 'CailianpressWeb', category: '', last_time: '', os: 'web', rn: String(n), sv: '8.4.6' };
      const keys = Object.keys(qs).sort();
      const sign = crypto.createHash('md5').update(
        crypto.createHash('sha1').update(keys.map(k => k + '=' + qs[k]).join('&')).digest('hex')
      ).digest('hex');
      const url = 'https://www.cls.cn/v1/roll/get_roll_list?'
        + keys.map(k => k + '=' + encodeURIComponent(qs[k])).join('&') + '&sign=' + sign;

      let r;
      try {
        r = await upstream(url, 'GET', {
          'Referer': 'https://www.cls.cn/telegraph',
          'Accept': 'application/json, text/plain, */*',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'
        }, null, 12000);
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: '财联社连接失败：' + e.message });
      }
      if (r.status !== 200) return sendJson(res, 502, { ok: false, error: '财联社 HTTP ' + r.status });

      let j = null;
      try { j = JSON.parse(r.body.toString('utf8')); }
      catch (e) { return sendJson(res, 502, { ok: false, error: '财联社返回解析失败' }); }
      if (!j || j.errno !== 0) {
        return sendJson(res, 502, { ok: false, error: '财联社 ' + ((j && j.msg) || 'errno=' + (j && j.errno)) });
      }
      const arr = (j.data && j.data.roll_data) || [];
      if (!Array.isArray(arr)) return sendJson(res, 502, { ok: false, error: '财联社返回结构异常' });

      const strip = s2 => String(s2 || '')
        .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ').trim();

      const items = arr.map(o => {
        /* brief 形如「【标题】财联社11月7日电，……」，把【】那段拆出来当标题，
         * 剩下的当正文 —— 一行里先看到标题比先看到"财联社11月7日电"有用。 */
        let text = strip(o.brief || o.content || '');
        const m = /^【([^】]{2,80})】/.exec(text);
        const title = m ? m[1] : strip(o.title || '');
        if (m) text = text.slice(m[0].length).trim();
        if (!text) text = title;
        /* ctime 是秒级时间戳，换算成北京时间（面板里的时间一律按东八区显示） */
        const ts = Number(o.ctime || 0);
        const bj = new Date(ts * 1000 + 8 * 3600 * 1000).toISOString();
        const level = String(o.level || '').toUpperCase();
        return {
          id: String(o.id || ''),
          title: title,
          text: text,
          time: ts ? bj.slice(11, 16) : '',          /* HH:mm */
          at: ts ? bj.slice(0, 10) + ' ' + bj.slice(11, 16) : '',   /* YYYY-MM-DD HH:mm */
          url: o.shareurl || ('https://www.cls.cn/detail/' + (o.id || '')),
          level: level || 'C',
          hot: (level === 'A' || o.is_top || o.bold) ? 1 : 0
        };
      }).filter(x => x.text && /[\u4e00-\u9fa5]/.test(x.text)).slice(0, n);

      return sendJson(res, 200, { ok: true, n: items.length, items });
    }

    /* ---- 龙虎榜：东财主榜 + 同花顺补名单 + 淘股吧补讨论热度 ---- */
    if (p === '/api/lhb') {
      const raw = String(u.searchParams.get('date') || '').slice(0, 10);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : lhbLatestDay();
      const force = u.searchParams.get('refresh') === '1';
      try {
        return sendJson(res, 200, await lhbOne(date, force));
      } catch (e) {
        const c = LHB_CACHE.get(date);
        if (c && c.data) {
          return sendJson(res, 200, Object.assign({}, c.data, {
            at: c.at, stale: true, error: e.message
          }));
        }
        return sendJson(res, 502, { ok: false, date: date, error: e.message });
      }
    }

    /* ---- 龙虎榜席位：某只票当天的买入/卖出前五营业部 ---- */
    if (p === '/api/lhb/seats') {
      const code = String(u.searchParams.get('code') || '').replace(/\D/g, '').slice(-6);
      if (code.length !== 6) return sendJson(res, 400, { ok: false, error: '代码要是 6 位' });
      const raw = String(u.searchParams.get('date') || '').slice(0, 10);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : lhbLatestDay();
      const force = u.searchParams.get('refresh') === '1';
      try {
        return sendJson(res, 200, await lhbSeats(code, date, force));
      } catch (e) {
        return sendJson(res, 502, { ok: false, code: code, date: date, error: e.message });
      }
    }

    /* ---- 同花顺板块（kind=hy 行业 / gn 概念 / dy 地域） ---- */
    if (p === '/api/board') {
      const kind = u.searchParams.get('kind') || 'hy';
      const force = u.searchParams.get('refresh') === '1';
      const slot = BOARD_CACHE[kind] || BOARD_CACHE.hy;
      try {
        const rows = await boardRows(kind, force);
        return sendJson(res, 200, {
          ok: true, kind: kind, n: rows.length, src: '同花顺', at: slot.at, rows: rows
        });
      } catch (e) {
        /* 抓不到就把上一次的给出去（盘前/被限流时至少界面不空），没有才报错 */
        if (slot.data) {
          return sendJson(res, 200, {
            ok: true, kind: kind, n: slot.data.length, src: '同花顺', at: slot.at,
            stale: true, error: e.message, rows: slot.data
          });
        }
        return sendJson(res, 502, { ok: false, kind: kind, error: '同花顺板块取不到：' + e.message });
      }
    }

    /* ---- A 版授权 ---- */
    if (p === '/api/lic/state') {
      return sendJson(res, 200, Object.assign({ ok: true }, licState()));
    }

    if (p === '/api/lic/active') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}') || {}; } catch (e) {}
      const code = licNorm(body.code || '');
      const payload = licParse(code);
      /* 签名不对就是抄错或者编的 —— 不给「接近正确」这种提示，省得被拿来试位 */
      if (!payload) {
        return sendJson(res, 200, { ok: false, error: '兑换码不正确，检查一下有没有抄错（0 和 O、1 和 I 不用分）' });
      }
      const mid = licMid();
      const now = Date.now();
      const old = licRead();

      /* 这台机器已经有授权，而且还没到期：不许换码续期 ——
       * 否则一个码到期前再找一个码就能无限续下去，「只能用一次」就没意义了。 */
      if (old && old.mid === mid && Number(old.exp) > now) {
        if (old.payload === payload) {
          return sendJson(res, 200, Object.assign({ ok: true, again: true }, licState()));
        }
        const left = Math.ceil((Number(old.exp) - now) / 86400000);
        return sendJson(res, 200, {
          ok: false,
          error: '这台机器已经激活过了，还有 ' + left + ' 天到期。到期后再换新码。'
        });
      }

      /* 这个码如果绑的是别的机器，明说，别让人以为是码坏了 */
      if (old && old.payload === payload && old.mid && old.mid !== mid) {
        return sendJson(res, 200, { ok: false, error: '这个兑换码已经绑在另一台机器上了' });
      }

      const rec = {
        code: licFmt(code),
        payload: payload,
        mid: mid,
        at: now,
        exp: now + LIC_DAYS * 86400000,
        ver: licEditionTtl()
      };
      licWrite(rec);
      return sendJson(res, 200, Object.assign({ ok: true, fresh: true }, licState()));
    }

    if (p === '/api/emzt') {
      const target = u.searchParams.get('p') || '';
      const km = /^\/getTopic(ZT|ZB|DT|YesterdayZT)Pool\?/.exec(target);
      if (!km) {
        return sendJson(res, 400, { error: '只支持东财涨停池接口' });
      }
      const kind = km[1];
      const dm = /[?&]date=(\d{8})/.exec(target);
      const date = dm ? dm[1] : ztYmd(new Date());

      /* 命中本地：历史日期/周末永远命中，盘中 15 秒内也直接给 */
      const hit = ztRead(kind, date);
      const ttl = ztTtl(date);
      if (hit && (ttl === Infinity || Date.now() - hit.at < ttl)) {
        return ztServeCache(res, hit, 'hit');
      }

      let r;
      try {
        r = await upstream('https://push2ex.eastmoney.com' + target, 'GET', {
          'Referer': 'https://quote.eastmoney.com/'
        }, null, 15000);
      } catch (e) {
        /* 盘中拿不到真数据就直说，别拿旧快照冒充实时；
         * 盘前 / 收盘后 / 非交易日才允许退回存档。 */
        if (ztIsLive()) throw e;
        if (hit) return ztServeCache(res, hit, 'stale');
        const last = ztReadLatest(kind);
        if (last) return ztServeCache(res, last, 'last');
        throw e;
      }

      /* 只把「真的有票」的响应当成有效数据存下来，
       * 否则一次异常空响应会被当成历史定格，第二天打开还是空的。 */
      let okData = false;
      try {
        const j = JSON.parse(r.body.toString('utf8'));
        okData = !!(j && j.data && Array.isArray(j.data.pool) && j.data.pool.length);
      } catch (e) { /* 不是 JSON 就别存 */ }

      if (okData) ztWrite(kind, date, r.body);
      else if (!ztIsLive()) {
        if (hit) return ztServeCache(res, hit, 'stale');
        const last = ztReadLatest(kind);
        if (last) return ztServeCache(res, last, 'last');
      }

      sendUpstream(req, res, r.body, u);
      return;
    }

    /* 同花顺 iFinD HTTP API */
    if (p === '/api/ths') {
      const raw = await readBody(req);
      let cfg;
      try { cfg = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }

      const host = cfg.host || 'ft.10jqka.com.cn';
      if (!/(^|\.)(10jqka\.com\.cn|51ifind\.com)$/.test(host)) {
        return sendJson(res, 400, { error: '不允许的目标域名: ' + host });
      }
      const url = 'https://' + host + (cfg.path || '/');
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.accessToken) headers['access_token'] = cfg.accessToken;
      if (cfg.refreshToken) headers['refresh_token'] = cfg.refreshToken;

      const body = cfg.payload ? JSON.stringify(cfg.payload) : null;
      if (body) headers['Content-Length'] = Buffer.byteLength(body);

      const r = await upstream(url, cfg.method || 'POST', headers, body);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(r.body);
      return;
    }

    /* Tushare Pro */
    if (p === '/api/tushare') {
      const raw = await readBody(req);
      let payload;
      try { payload = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      if (!payload.token) return sendJson(res, 400, { error: '缺少 token' });

      const body = JSON.stringify({
        api_name: payload.api_name,
        token: payload.token,
        params: payload.params || {},
        fields: payload.fields || ''
      });
      const r = await upstream('https://api.tushare.pro', 'POST', {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }, body);

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(r.body);
      return;
    }

    /* 同花顺扶摇 fuyao（官方 REST，鉴权头 X-api-key）
     * 前端只传 path + query + key，base 固定，Key 不出现在浏览器可见的 URL 里。
     */
    if (p === '/api/fuyao') {
      const raw = await readBody(req);
      let cfg;
      try { cfg = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }

      const base = String(cfg.base || 'https://fuyao.aicubes.cn').replace(/\/+$/, '');
      let host;
      try { host = new URL(base).hostname; } catch (e) { return sendJson(res, 400, { error: '接口地址无效' }); }
      if (!/(^|\.)aicubes\.cn$/.test(host)) {
        return sendJson(res, 400, { error: 'fuyao 只允许访问 *.aicubes.cn，收到：' + host });
      }
      if (!cfg.key) return sendJson(res, 400, { error: '缺少 API Key' });

      const q = cfg.query ? ('?' + String(cfg.query)) : '';
      const url = base + String(cfg.path || '') + q;
      const r = await upstream(url, 'GET', {
        'X-api-key': cfg.key,
        'Accept': 'application/json'
      }, null, 25000);

      const text = r.body.toString('utf8');
      let code = 0;
      try { code = Number(JSON.parse(text).code); } catch (e) { code = -1; }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        'X-Upstream-Status': String(r.status),
        'X-Fuyao-Code': String(isNaN(code) ? -1 : code)
      });
      res.end(r.body);
      return;
    }

    /* 通达信 TdxQuant：原生 TCP，无 HTTP 地址，走本机 Python 桥 */
    if (p === '/api/tdx') {
      const raw = await readBody(req);
      let cfg;
      try { cfg = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      if (!cfg.key) return sendJson(res, 400, { error: '缺少 API Key' });

      const py = await findPython();
      if (!py) {
        return sendJson(res, 200, {
          ok: false, stage: 'python',
          error: '本机没有 Python 3。TdxQuant 是原生 TCP，必须由 Python 调 DLL：装个 3.9+ 再试'
        });
      }

      const codes = (Array.isArray(cfg.codes) && cfg.codes.length) ? cfg.codes.slice(0, 80) : ['600519.SH'];
      const out = await runPy(py, TDX_PY, { TDX_KEY: cfg.key, TDX_CODES: codes.join(',') }, 40000);
      return sendJson(res, 200, out);
    }

    /* 自定义接口转发 */
    if (p === '/api/custom') {
      const raw = await readBody(req);
      let cfg;
      try { cfg = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      if (!cfg.url) return sendJson(res, 400, { error: '缺少接口地址' });

      const headers = Object.assign({}, cfg.headers || {});
      const body = cfg.body ? (typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body)) : null;
      if (body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';

      const r = await upstream(cfg.url, cfg.method || 'GET', headers, body);
      res.writeHead(200, {
        'Content-Type': r.headers['content-type'] || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(r.body);
      return;
    }

    /* 本机配置：读取 / 保存 secrets.json */
    /* ---------- 赚钱信息集合 ----------
     * open    打开某个平台的独立窗口（登录就登在那个窗口里）
     * status  读这个窗口的 Cookie，判断登没登录
     * collect 把窗口导航到搜索页，抓一批「像内容」的链接回来
     */
    if (p === '/api/mi/open' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const id = String((body && body.id) || '');
      const url = String((body && body.url) || '');
      if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '地址不合法' });
      const w = await miOpenTab(url);
      if (w.error) return sendJson(res, 200, { error: w.error });
      return sendJson(res, 200, { ok: true, port: w.port, created: !!w.created, reused: !!w.reused });
    }

    if (p === '/api/mi/status' && req.method === 'GET') {
      const want = String(u.searchParams.get('ck') || '').split(',').map(s => s.trim()).filter(Boolean);
      const host = miHost(u.searchParams.get('u') || '');
      const c = await miConnectHost(host);
      if (c.error) return sendJson(res, 200, { ok: true, open: false, logged: false, error: c.error });
      try {
        const ck = await miCookies(c.cdp);
        return sendJson(res, 200, { ok: true, open: true, logged: miLogged(ck, host, want), cookies: ck.length, url: c.url });
      } catch (e) {
        return sendJson(res, 200, { ok: true, open: true, logged: false, error: String(e.message || e) });
      } finally {
        c.cdp.close();
      }
    }

    /* 一次连接把全部平台的登录态算完。
     * 23 个平台各开一次 CDP 连接要十几秒，这里一次 getAllCookies 就够 ——
     * 反正 Cookie 是整个浏览器上下文的，按域名分组比逐个连快得多。 */
    if (p === '/api/mi/status-all' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const list = Array.isArray(body && body.list) ? body.list.slice(0, 200) : [];
      const c = await miConnectHost('');
      if (c.error) return sendJson(res, 200, { ok: true, open: false, error: c.error, st: {} });
      try {
        const ck = await miCookies(c.cdp);
        const st = {};
        list.forEach(it => {
          const id = String(it && it.id || '');
          if (!id) return;
          const want = String(it.ck || '').split(',').map(s => s.trim()).filter(Boolean);
          st[id] = miLogged(ck, miHost(it.u || ''), want);
        });
        return sendJson(res, 200, { ok: true, open: true, cookies: ck.length, st: st });
      } catch (e) {
        return sendJson(res, 200, { ok: true, open: false, error: String(e.message || e), st: {} });
      } finally {
        c.cdp.close();
      }
    }

    if (p === '/api/mi/collect' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const id = String((body && body.id) || '');
      const url = String((body && body.url) || '');
      const limit = Math.max(5, Math.min(60, Number(body && body.limit) || 30));
      if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '地址不合法' });
      const w = await miOpenTab(url);
      if (w.error) return sendJson(res, 200, { error: w.error });
      const c = await miConnectHost(miHost(url));
      if (c.error) return sendJson(res, 200, { error: c.error });
      try {
        await c.cdp.call('Page.enable', {});
        await c.cdp.call('Page.navigate', { url: url });
        /* 等首屏渲染。固定 3.2 秒是权衡：等 Page.loadEventFired 在单页应用上
         * 经常「load 了但列表还没来」，反而不如等一个固定时长准。 */
        await dsSleep(3200);
        const items = await c.cdp.eval(MI_EXTRACT.replace('LIMIT', String(limit)), false);
        return sendJson(res, 200, {
          ok: true, url: url,
          items: Array.isArray(items) ? items.slice(0, limit) : []
        });
      } catch (e) {
        return sendJson(res, 200, { error: '抓取失败：' + (e.message || e) });
      } finally {
        c.cdp.close();
      }
    }

    /* 发帖 / 删帖 的两个动作。
     *   goto —— 只在共用窗口里把某个网址开出来（发布页、管理页、帖子详情页）
     *   fill —— 打开 + 把标题/正文塞进页面的编辑器，但**不点发布**
     *
     * 为什么不自动点「发布」：二十几个平台的发布按钮长得都不一样，
     * 更别说验证码、话题选择、图片审核这些前置。点错一次就是一条内容发歪了，
     * 而且没法撤回。所以这里只做到「替你把字填进去」，最后一下留给本人按。
     * 这样即使选择器猜偏了，代价也只是「没填上，手动贴一下」，不会发错东西。 */
    if (p === '/api/mi/goto' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const url = String((body && body.url) || '');
      if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '地址不合法' });
      const w = await miOpenTab(url);
      if (w.error) return sendJson(res, 200, { error: w.error });
      return sendJson(res, 200, { ok: true, port: w.port, url: url });
    }

    if (p === '/api/mi/fill' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const url = String((body && body.url) || '');
      const title = String((body && body.title) || '');
      const text = String((body && body.body) || '');
      if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '地址不合法' });
      const w = await miOpenTab(url);
      if (w.error) return sendJson(res, 200, { error: w.error });
      const c = await miConnectHost(miHost(url));
      if (c.error) return sendJson(res, 200, { error: c.error });
      try {
        await c.cdp.call('Page.enable', {});
        await c.cdp.call('Page.navigate', { url: url });
        /* 编辑器多半是异步挂载的，2.4 秒是实测能覆盖大多数情况的值；
         * 页面要是慢，注入脚本自己还会再重试一轮（见 MI_FILL 里的 retry）。 */
        await dsSleep(2400);
        const js = MI_FILL
          .replace('__TITLE__', JSON.stringify(title))
          .replace('__BODY__', JSON.stringify(text));
        const r = await c.cdp.eval(js, true);
        return sendJson(res, 200, { ok: true, url: url, result: r || null });
      } catch (e) {
        return sendJson(res, 200, { error: '填充失败：' + (e.message || e) });
      } finally {
        c.cdp.close();
      }
    }

    if (p === '/api/secrets') {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, path: SECRETS_FILE, data: readSecrets() });
      }
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const merged = Object.assign(readSecrets(), body || {});
      try {
        writeSecrets(merged);
        return sendJson(res, 200, { ok: true, path: SECRETS_FILE });
      } catch (e) {
        return sendJson(res, 500, { error: '写入失败：' + e.message, path: SECRETS_FILE });
      }
    }

    /* 界面状态镜像：设置 / 自选 / 策略 / 策略池 的本机副本 */
    if (p === '/api/store') {
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, path: STORE_FILE, data: readStore() });
      }
      const raw = await readBody(req);
      if (raw && raw.length > STORE_MAX) {
        return sendJson(res, 413, { error: '配置太大（超过 2 MB），已拒绝写入' });
      }
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { error: '请求体必须是对象' });
      }
      /* 合并写，不是覆盖写。
       * 原因：新窗口第一次打开时，localStorage 是空的，它推上来的快照里只有
       * 零星几个键；如果直接覆盖，会把老窗口刚存进去的自选/策略一起抹掉。
       * 合并写最差也只是留下几个用不到的旧键，不会丢数据。 */
      const merged = Object.assign(readStore(), body);
      merged.at = new Date().toISOString();
      try {
        writeStore(merged);
        return sendJson(res, 200, { ok: true, path: STORE_FILE });
      } catch (e) {
        return sendJson(res, 500, { error: '写入失败：' + e.message, path: STORE_FILE });
      }
    }

    /* ---------- 模拟盘自动交易 ----------
     * 引擎在服务端跑（见上面的「模拟盘自动交易引擎」），页面只做三件事：
     * 开关、看日志、把六爻榜单推上来。
     */
    if (p === '/api/auto' && req.method === 'GET') {
      autoLoad();
      const now = new Date();
      const prevKey = autoDateKey(autoShiftDay(now, -1));
      const plan = AUTO.plans[prevKey] || null;
      return sendJson(res, 200, {
        ok: true,
        on: !!AUTO.cfg.on,
        cfg: AUTO.cfg,
        acc: AUTO.acc,
        day: AUTO.day,
        log: AUTO.log.slice(-120),
        last: AUTO.last,
        lastMsg: AUTO.lastMsg,
        running: !!AUTO_TIMER,
        serverTime: autoDateKey(now) + ' ' + autoHM(now),
        tradeDay: autoIsTradeDay(now),
        planDate: prevKey,
        plan: plan,
        planDates: Object.keys(AUTO.plans).sort(),
        planCount: Object.keys(AUTO.plans).length
      });
    }

    /* 逻辑日志：给「为什么没买 / 为什么卖」看的。
     * 不带 date 就是今天（内存里那份，最新），带 date 就从 data/trace/ 读盘。
     * only=dec 只回决策行 —— 面板默认按这个取，轮询心跳和持仓快照不占地方。 */
    if (p === '/api/auto/trace' && req.method === 'GET') {
      autoLoad();
      const day = u.searchParams.get('date') || autoDateKey(new Date());
      const only = u.searchParams.get('only') === 'dec';
      const n = Number(u.searchParams.get('n')) || 300;
      /* 先多读几倍再筛：只要决策行的时候，尾部 300 行可能一条决策都没有 */
      const raw = autoTraceRead(day, only ? Math.min(3000, n * 6) : n);
      const lines = only ? raw.filter(autoTraceIsDec) : raw;
      const cut = only ? lines.slice(-n) : lines;
      return sendJson(res, 200, {
        ok: true,
        date: day,
        only: only,
        days: (function () {
          try {
            return fs.readdirSync(TRACE_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.log$/.test(f))
              .map(f => f.slice(0, 10)).sort().slice(-15);
          } catch (e) { return []; }
        })(),
        count: cut.length,
        total: raw.length,
        lines: cut
      });
    }

    if (p === '/api/auto/cfg' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      autoLoad();
      const c = AUTO.cfg;
      const before = JSON.parse(JSON.stringify(c));
      const num = (k, min, max) => {
        if (!(k in body)) return;
        const v = Number(body[k]);
        if (!isFinite(v)) return;
        c[k] = Math.max(min, Math.min(max, v));
      };
      if ('on' in body) c.on = !!body.on;
      if ('skipGem' in body) c.skipGem = !!body.skipGem;
      num('init', 1000, 1000000000);
      num('budget', 10000, 1000000000);
      num('jumpMax', 0, 30);
      num('liftMin', 0.1, 5);      /* 下限 0.1：填 0 等于这条判断不存在；上限 5：再大就永远等不到 */
      num('addDrop', 0.5, 30);
      num('addAmount', 1000, 10000000);
      num('addMax', 0, 20);
      num('sellGain', 0.5, 100);
      num('ztGain', 0.5, 100);
      num('holdDays', 1, 60);
      num('topN', 1, 20);
      for (const k of ['buyFrom', 'buyTo', 'slowBuyAt', 'exitAt', 'noZtAt']) {
        if (typeof body[k] === 'string' && /^\d{2}:\d{2}$/.test(body[k])) c[k] = body[k];
      }
      if (Array.isArray(body.pools)) {
        const ok = body.pools.filter(x => x === 'ab' || x === 'ac' || x === 'ad');
        if (ok.length) c.pools = ok;
      }
      /* 本金改了但账户还没建过仓，就把新本金写进去；已经建过仓的不动 —— 
       * 中途改本金会把收益率算错，想换本金请用「重置」。 */
      if (AUTO.acc && !AUTO.acc.trades.length && 'init' in body) {
        AUTO.acc.init = c.init;
        AUTO.acc.cash = c.init;
      }
      autoSave();
      /* 日志写清「改了哪一项」：只写「参数已更新」的话，翻记录时完全看不出
       * 是本金变了还是止盈线变了。 */
      const chg = [];
      for (const k of Object.keys(c)) {
        if (JSON.stringify(before[k]) !== JSON.stringify(c[k])) {
          const nm = AUTO_CFG_NAME[k] || k;
          chg.push(k === 'on' ? (c.on ? '已开启' : '已暂停') : (nm + ' ' + c[k]));
        }
      }
      if (chg.length) autoLog('cfg', '参数已更新：' + chg.join('、'));
      return sendJson(res, 200, { ok: true, cfg: c });
    }

    if (p === '/api/auto/plan' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      const n = autoPutPlans(body);
      return sendJson(res, 200, { ok: true, n: n, dates: Object.keys(autoLoad().plans).sort() });
    }

    if (p === '/api/auto/reset' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw) || {}; } catch (e) { body = {}; }
      autoLoad();
      if (body && body.keepLog !== true) AUTO.log = [];
      AUTO.acc = autoNewAcc();
      AUTO.day = { date: '', maxChg: {}, tried: {}, logged: {}, sold: {}, built: false };
      autoLog('reset', '账户已重置，本金 ' + AUTO.acc.init + ' 元');
      autoSave();
      return sendJson(res, 200, { ok: true, acc: AUTO.acc });
    }

    /* 今日破例买入：过了买入窗口还想当天建仓时点一下。
     * 只挂一个 day.force 标记，跨日自动消失；点完立刻跑一轮，不用等下一个 45 秒。 */
    if (p === '/api/auto/force' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw) || {}; } catch (e) { body = {}; }
      autoLoad();
      const on = body.on !== false;
      if (on) {
        AUTO.force = autoDateKey(new Date());
        /* 把「已经过了窗口」的记账清掉，不然这一轮还会被那条提示挡住 */
        if (AUTO.day.logged) delete AUTO.day.logged.__late;
        autoLog('force', '今日破例：放开 ' + AUTO.cfg.buyTo + ' 的买入窗口，本轮就建仓');
      } else {
        AUTO.force = '';
        autoLog('force', '取消今日破例');
      }
      autoSave();
      let tick = null;
      if (on) {
        /* autoTick 有节流（45 秒一轮），点「破例」就是要马上买，把节流清掉 */
        AUTO.last = 0;
        try { tick = await autoTick(); } catch (e) { tick = { err: String(e.message || e) }; }
      }
      return sendJson(res, 200, { ok: true, force: AUTO.force === autoDateKey(new Date()), tick, acc: AUTO.acc, day: AUTO.day, log: AUTO.log.slice(-40) });
    }

    /* 测试口：给一个假的「现在」和一组假行情，跑一轮。
     * 只在 AUTO_TEST=1 时存在 —— 生产包里这个路由根本不会命中，免得被误调。 */
    if (p === '/api/auto/tick' && req.method === 'POST') {
      if (process.env.AUTO_TEST !== '1') return sendJson(res, 404, { error: '没有这个接口' });
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw) || {}; } catch (e) { body = {}; }
      const now = body.now ? new Date(body.now) : new Date();
      const rows = (body.quotes || []).map(x => ({
        code: x.code, name: x.name, trade: x.p, settlement: x.prev,
        changepercent: x.chg,
        /* 开盘 / 最高 / 最低也得转：建仓要看「绿盘还是红盘、离今天低点起来多少」。
         * 这里少一列，autoQuoteMap 那边就少一列，判断会静默失效。 */
        open: x.open, high: x.high, low: x.low
      }));
      const r = await autoTick(now, rows.length ? rows : null);
      return sendJson(res, 200, Object.assign({ ok: true }, r, {
        acc: AUTO.acc, day: AUTO.day, log: AUTO.log.slice(-40)
      }));
    }

    /* AI 接口转发（OpenAI 兼容协议） */
    if (p === '/api/ai') {
      const raw = await readBody(req);
      let cfg;
      try { cfg = JSON.parse(raw); } catch (e) { return sendJson(res, 400, { error: '请求体不是合法 JSON' }); }
      if (!cfg.url) return sendJson(res, 400, { error: '缺少接口地址' });
      let target;
      try { target = new URL(cfg.url); } catch (e) { return sendJson(res, 400, { error: '地址无效' }); }
      const localHost = /^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/.test(target.hostname);
      if (target.protocol !== 'https:' && !(target.protocol === 'http:' && localHost)) {
        return sendJson(res, 400, { error: '仅支持 https 接口（本机地址可用 http）' });
      }

      const headers = Object.assign({ 'Content-Type': 'application/json' }, cfg.headers || {});
      const body = cfg.body ? (typeof cfg.body === 'string' ? cfg.body : JSON.stringify(cfg.body)) : null;
      if (body) headers['Content-Length'] = Buffer.byteLength(body);

      /* 流式：AI 助手要「一个字一个字往外冒」，必须边收边吐 */
      if (cfg.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        try {
          await upstreamStream(cfg.url, 'POST', headers, body, chunk => res.write(chunk), 180000);
        } catch (e) {
          try {
            res.write('data: ' + JSON.stringify({ error: String(e.message || e) }) + '\n\n');
          } catch (e2) { /* 连接已断 */ }
        }
        try { res.end(); } catch (e) { /* 忽略 */ }
        return;
      }

      const r = await upstream(cfg.url, 'POST', headers, body, 30000);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(r.body);
      return;
    }

    /* ---------------- DeepSeek 网页版内置 ----------------
     * 为什么不是 iframe：chat.deepseek.com 的响应头里写着
     *   content-security-policy: frame-ancestors 'none'
     * 浏览器层面禁止任何页面内嵌它，前端怎么改都绕不过去（这不是 CORS，能靠代理绕过的那种）。
     *
     * 所以用「独立 app 窗口 + 独立配置目录」：
     *   · --app= 出来的窗口没有地址栏、没有标签页，任务栏独立一项，就是个应用窗口
     *   · 默认按屏幕宽度停靠在右侧，看起来就是软件的右栏
     *   · 走的是网页版自己的免费额度，不经过 API，不消耗 token
     *
     * 为什么必须是「独立」的 --user-data-dir（这是之前「点了没反应」的根因）：
     *   Chromium 对同一个 user-data-dir 有单实例锁。主界面窗口已经占着 app-profile，
     *   再起一个进程时，新进程发现锁被占，会把 URL 转交给已在运行的实例然后自己退出 ——
     *   于是「窗口不出来」，或者主界面被导航走。看起来就像卡死。
     *   换成 ds-profile 后两个进程互不干扰；代价是 DeepSeek 要登录一次，
     *   但登录态存在这个目录里，之后长期有效。
     */
    if (p === '/api/deepseek') {
      /* 调试用：ALPHA_NOOPEN=1 时只回报「会怎么开」，不真的弹窗 */
      if (process.env.ALPHA_NOOPEN === '1') {
        return sendJson(res, 200, {
          ok: true, dryRun: true, bin: findChromium(), screen: screenSize(), profile: dsProfileDir()
        });
      }
      const win = await dsEnsureWindow();
      if (win.err) return sendJson(res, 200, { ok: false, error: win.err });
      return sendJson(res, 200, {
        ok: true, reused: !!win.reused, pid: DS.pid || 0, size: DS.size || null,
        port: win.port, profile: !!win.prof
      });
    }

    /* 全自动通道：状态（窗口开着没 / 登录了没 / 能不能发） */
    if (p === '/api/ds/status') {
      if (process.env.ALPHA_NOOPEN === '1') {
        return sendJson(res, 200, { ok: true, dryRun: true, open: false, login: false });
      }
      const prof = dsProfileDir();
      const port = prof ? dsReadPort(prof) : 0;
      if (!port) return sendJson(res, 200, { ok: true, open: false, login: false });
      /* 端口文件是上一次留下的，窗口可能早关了 —— 必须真连一下才算「开着」 */
      const ver = await dsHttpGetJson('http://127.0.0.1:' + port + '/json/version', 1500);
      if (!ver) return sendJson(res, 200, { ok: true, open: false, login: false, stale: true });
      const conn = await dsConnect();
      if (conn.err) return sendJson(res, 200, { ok: true, open: true, login: false, note: conn.err });
      try {
        const probe = await conn.cdp.eval(DS_PROBE);
        return sendJson(res, 200, {
          ok: true, open: true, login: !!(probe && !probe.login),
          url: (probe && probe.url) || conn.url,
          textarea: (probe && probe.textarea) || 0,
          editable: (probe && probe.editable) || 0,
          markdown: (probe && probe.markdown) || 0
        });
      } catch (e) {
        return sendJson(res, 200, { ok: true, open: true, login: false, note: String(e.message || e) });
      } finally {
        conn.cdp.close();
      }
    }

    /* 全自动通道：把一段话术发进去，等回复，原样带回来 */
    if (p === '/api/ds/ask') {
      if (process.env.ALPHA_NOOPEN === '1') {
        return sendJson(res, 200, { ok: false, error: '当前是调试模式（ALPHA_NOOPEN=1），不会真的发' });
      }
      let payload = {};
      try { payload = JSON.parse(await readBody(req) || '{}'); } catch (e) { payload = {}; }
      const prompt = String(payload.prompt || '');
      if (!prompt.trim()) return sendJson(res, 400, { ok: false, error: '话术是空的' });
      const r = await dsAsk(prompt, { timeout: payload.timeout });
      return sendJson(res, 200, r);
    }

    /* 连通性探测：设置页的「连接诊断」用，服务端发起，不受浏览器跨域限制
     *
     * 为什么要点重试：东财 push2 是「时好时坏」的 —— 同一秒里发五次，可能两次成、
     * 三次被 reset。只打一发就下结论，用户会看到「不可达」，过两分钟再点又绿了，
     * 白折腾。这里连打三发（间隔 400ms），只要有一发通就算可达。
     */
    if (p === '/api/probe') {
      const target = u.searchParams.get('u');
      if (!target) return sendJson(res, 400, { error: '缺少参数 u' });
      let host;
      try { host = new URL(target).hostname; } catch (e) { return sendJson(res, 400, { error: '地址无效' }); }
      if (!PROBE_OK.test(host)) return sendJson(res, 400, { error: '不在探测白名单: ' + host });

      /* 东财系带上 Referer / 浏览器 UA，跟真实页面发出去的请求更像一点 */
      const emHost = /(^|\.)eastmoney\.com$/.test(host);
      const hdr = emHost
        ? {
            'Accept': '*/*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Referer': 'https://quote.eastmoney.com/'
          }
        : { 'Accept': '*/*' };

      const t0 = Date.now();
      let last = null, tries = 0;
      for (let i = 0; i < 3; i++) {
        tries++;
        try {
          const r = await upstream(target, 'GET', hdr, null, 4500);
          return sendJson(res, 200, {
            ok: r.status > 0 && r.status < 500,
            status: r.status,
            ms: Date.now() - t0,
            bytes: r.body.length,
            tries
          });
        } catch (e) {
          last = e;
          /* 只有网络层错误值得重试；地址写错、证书不对这种重试也没用 */
          if (!/ECONNRESET|socket hang up|ETIMEDOUT|EAI_AGAIN|EPIPE|上游响应中断/.test(String(e.message || e))) break;
          if (i < 2) await new Promise(r => setTimeout(r, 700));
        }
      }
      const msg = String((last && last.message) || last || '未知错误');
      /* 把人话放在 hint 里，页面直接显示这个，不用它自己猜 */
      let hint = msg;
      if (/ECONNRESET|socket hang up/.test(msg)) hint = '对方直接断开连接（风控/限流），重试 ' + tries + ' 次都没通';
      else if (/ETIMEDOUT|超时/.test(msg)) hint = '超时（重试 ' + tries + ' 次）';
      else if (/ENOTFOUND|EAI_AGAIN/.test(msg)) hint = '域名解析不了，检查 DNS';
      return sendJson(res, 200, { ok: false, status: 0, ms: Date.now() - t0, error: msg, hint, tries });
    }

    /* 健康检查 / 心跳
     * 页面每 20 秒打一次 hb=1；窗口关掉后 3 分钟没有心跳就退出进程，
     * 免得桌面模式下留一个看不见的后台服务。
     */
    if (p === '/api/ping') {
      if (u.searchParams.get('hb') === '1') { HB.seen = true; HB.at = Date.now(); HB.autoNotice = 0; }
      const w = u.searchParams.get('w');
      if (w) { LAUNCH.token = w; LAUNCH.at = Date.now(); }
      return sendJson(res, 200, { ok: true, service: 'alpha-desk', edition: edition(), ver: myVer(), time: Date.now() });
    }

    /* 退出程序：界面上的「退出 0-1」按钮调这个 */
    if (p === '/api/quit') {
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 250);
      return;
    }

    /* 第二个实例双击时请求这里：由常驻实例开窗。
     * 窗口是子进程，第二个实例一退窗口就没了 —— 只能让一直活着的这个来开。 */
    if (p === '/api/open') {
      sendJson(res, 200, { ok: true, ver: myVer(), edition: edition() });
      setTimeout(() => { openWindowNow().catch(() => {}); }, 150);
      return;
    }

    /* 状态：给「第二次双击」判断要不要开浏览器用 */
    if (p === '/api/state') {
      return sendJson(res, 200, {
        ok: true,
        service: 'alpha-desk',
        edition: edition(),
        ver: myVer(),
        windowOpen: HB.seen && (Date.now() - HB.at) < 45000,
        hbAgo: HB.seen ? Date.now() - HB.at : -1,
        winToken: LAUNCH.token,
        winAgo: LAUNCH.at ? Date.now() - LAUNCH.at : -1
      });
    }

    /* 浏览器兜底请求的站点图标：页面里已用内联 SVG，这里只回 204 避免 404 噪音 */
    if (p === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'max-age=86400' });
      res.end();
      return;
    }

    serveStatic(req, res, p);
  } catch (err) {
    sendJson(res, 502, { error: String(err && err.message || err) });
  }
}

/* ---------------- 启动 ---------------- */
function tryListen(port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(handler);
    const onErr = e => { s.close(); reject(e); };
    s.once('error', onErr);
    s.listen(port, BIND_HOST, () => {
      s.removeListener('error', onErr);
      resolve(s);
    });
  });
}

/* 问「端口上是不是本程序的实例」。
 * 这里必须给足耐心：服务实例在灌快照 / 拉全市场日线时事件循环会忙上好几秒，
 * 800ms 的探针会超时 → 第二个实例误判「这不是自己」→ 另起一个 5174 服务。
 * 两个服务共用同一个浏览器配置目录，新起来那个一开窗就把旧窗口连人带马清掉，
 * 用户看到的就是「双击一下，原来的窗口反而没了」。所以超时放到 3 秒并重试 3 次。 */
function pingPort(port, tries) {
  const n = tries || 3;
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    const attempt = k => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 3000 }, res => {
        let b = '';
        res.on('data', c => b += c);
        res.on('end', () => {
          if (b.indexOf('alpha-desk') < 0) return finish(false);
          /* 光看服务名不够 —— 普通版和 A 版用的是同一个服务名、同一个端口段。
           * 以前只要 5173 上有「0-1」就当成「自己已经在跑」，于是 A 版双击后
           * 只是开了个窗口连到**旧的普通版后端**：界面是新的，服务是老代码，
           * 表现就是「拉行情特别慢」，而且怎么重开都一样。
           * 现在必须版次也对上，对不上就当作不是自己，换下一个端口另起一个。 */
          let ed = '';
          try { ed = (JSON.parse(b).edition || ''); } catch (e) { ed = ''; }
          finish(ed === edition());
        });
      });
      const retry = () => {
        if (done) return;
        if (k > 1) setTimeout(() => attempt(k - 1), 400);
        else finish(false);
      };
      req.on('error', retry);
      req.on('timeout', () => { req.destroy(); retry(); });
    };
    attempt(n);
  });
}

/* 启动方式留痕：出问题时能看出是走了 app 模式还是兜底浏览器 */
function launchLog(kind, url) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'launch.log'),
      new Date().toISOString() + '  ' + kind + '  ' + url + '\n', 'utf8');
  } catch (e) { /* 忽略 */ }
}

/* 兜底：用系统默认浏览器打开
 * 注意：不能用 exec('start ...')，那会拉起 cmd.exe，在 GUI 子系统的 exe 里
 * 必然闪一个黑色控制台窗口。改用 execFile + windowsHide，进程不会建窗。
 */
function openBrowser(url) {
  if (process.env.ALPHA_NOOPEN === '1') return;   // 调试/脚本调用时别抢焦点
  launchLog('openBrowser', url);
  if (process.platform === 'win32') {
    try {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true });
    } catch (e) {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true });
    }
  } else if (process.platform === 'darwin') {
    execFile('open', [url]);
  } else {
    execFile('xdg-open', [url]);
  }
}

/* 找本机的 Chromium 内核浏览器（优先 Edge，Windows 自带） */
function findChromium() {
  const env = process.env;
  const cands = [
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['LOCALAPPDATA'] || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe')
  ];
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch (e) { /* 忽略 */ }
  }
  return null;
}

/* 0-1 自己的浏览器配置目录：优先程序目录下的 data/app-profile，
 * 程序装在只读位置时退到 %LOCALAPPDATA%\0-1\app-profile */
function appProfileDir() {
  /* A 版和普通版**必须各用各的配置目录**。
   * 两个 exe 常常并排放在同一个文件夹里（0-1.exe 和 0-1-A.exe），
   * 共用一个 profile 时 Chromium 的单实例锁会让后来那个「把 URL 转交给已在跑的实例、
   * 然后自己退出」—— 表现就是双击之后窗口闪一下没了，接着程序判定「开不出窗口」，
   * 去重建配置目录，重建完还是一样，反复几次才退回默认浏览器。
   * 分开之后两边互不干扰，也各自保留自己的自选和策略。 */
  const isA = edition() === 'A';
  const name = isA ? 'app-profile-a' : 'app-profile';
  const primary = path.join(DATA_DIR, name);

  /* A 版第一次用独立目录时，把普通版那份 Local Storage 抄过来：
   * 自选、策略、数据源这些都在里面，不该因为换个壳就重配一遍。
   * 只抄 Local Storage —— 其余几万个缓存文件没必要搬。 */
  if (isA) {
    try {
      const srcLs = path.join(DATA_DIR, 'app-profile', 'Default', 'Local Storage');
      const dstLs = path.join(primary, 'Default', 'Local Storage');
      if (fs.existsSync(srcLs) && !fs.existsSync(dstLs)) {
        fs.mkdirSync(path.dirname(dstLs), { recursive: true });
        fs.cpSync(srcLs, dstLs, { recursive: true });
        launchLog('openApp', 'A 版首次启用独立配置目录，已继承普通版的本机设置');
      }
    } catch (e) { /* 抄不过去就算了，不挡启动 */ }
  }

  const cands = [primary];
  if (process.env.LOCALAPPDATA) {
    cands.push(path.join(process.env.LOCALAPPDATA, '0-1', name));
  }
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch (e) { /* 不可写就换下一个 */ }
  }
  return null;
}

/* 内置 DeepSeek 窗口的浏览器配置目录 —— 必须和主界面的 app-profile 分开。
 * Chromium 对同一个 user-data-dir 有单实例锁：主界面已经占着时，
 * 新进程会把 URL 转交给已在运行的实例再自己退出，窗口就不出来了。
 * 分开之后两边互不干扰；DeepSeek 的登录态存在这里，登录一次长期有效。 */
function dsProfileDir() {
  const cands = [path.join(DATA_DIR, 'ds-profile')];
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, '0-1', 'ds-profile'));
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch (e) { /* 不可写就换下一个 */ }
  }
  return null;
}

/* ================= 赚钱信息集合：登录窗口 =================
 * 一个配置目录、一个窗口、每个平台一个标签页。
 *
 * 最早写的是「一个平台一个配置目录」，逻辑上干净，用起来很糟：
 * 登录 23 个平台要开 23 个窗口，磁盘还得多占一个多 G。而且 Chromium 对
 * user-data-dir 有单实例锁 —— 同一个目录第二次启动，新进程会把 URL 转交给
 * 已经在跑的那个实例、然后自己退出，表现就是「点了登录没反应」。
 *
 * 现在改成一个共享目录 data/mi-center：
 *   · Cookie 本来就按域名隔离，共用一个 profile 不会串味；
 *   · 再开一个平台 = 在同一个窗口里加一个标签页，不弹新窗口、不触发单实例锁；
 *   · 判断登录态时按「域名 + Cookie 名」匹配，比只按名字准得多
 *     （只按名字的话，别的站点一个同名 sessionid 就能让它误判成已登录）。
 *
 * 登录本身不经过 0-1：窗口是真浏览器，账号密码直接输在平台自己的页面上，
 * 这里只做两件事 —— 把标签页开到那个网址、之后读一下 Cookie 判断登没登录。
 */
function miProfileDir() {
  const cands = [path.join(DATA_DIR, 'mi-center')];
  if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, '0-1', 'mi-center'));
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch (e) { /* 不可写就换下一个 */ }
  }
  return null;
}

/* 端口文件：把这次用的调试端口记在 data/mi-center.port。
 * 为什么不再只靠 Chromium 自己写的 DevToolsActivePort：
 * 那个文件在窗口异常退出后会**留在原地**，里面是上一轮的死端口。
 * 于是「读文件 → 连不上 → 以为没开 → 再启动」这条路每次都要白等 15 秒，
 * 用户看到的就是「点了登录，半天没反应」。
 * 现在端口由我们自己挑、自己记，连不上就是真没开，判断只要几百毫秒。 */
const MI_PORT_MIN = 9333;
const MI_PORT_MAX = 9349;

function miPortFile() { return path.join(DATA_DIR, 'mi-center.port'); }
function miSavedPort() {
  try {
    const p = Number(String(fs.readFileSync(miPortFile(), 'utf8')).trim());
    return (p > 0 && p < 65536) ? p : 0;
  } catch (e) { return 0; }
}
async function miAlive(port) {
  if (!port) return false;
  return !!(await dsHttpGetJson('http://127.0.0.1:' + port + '/json/version', 900));
}
function miPortFree(port) {
  return new Promise(resolve => {
    let done = false;
    const fin = v => { if (!done) { done = true; resolve(v); } };
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(400);
    s.on('connect', () => { s.destroy(); fin(false); });
    s.on('timeout', () => { s.destroy(); fin(true); });
    s.on('error', () => fin(true));
  });
}

/* 起窗口（带调试端口）。已经在跑就直接复用。 */
async function miEnsureWindow(url) {
  const prof = miProfileDir();
  if (!prof) return { error: '找不到可写的配置目录' };

  /* 1) 上一轮记下的端口还活着 → 直接复用，不重启浏览器 */
  const saved = miSavedPort();
  if (saved && await miAlive(saved)) return { port: saved, prof: prof, reused: true };

  /* 2) Chromium 自己写的 DevToolsActivePort（兼容老版本留下的窗口） */
  const p0 = dsReadPort(prof);
  if (p0 && p0 !== saved && await miAlive(p0)) {
    try { fs.writeFileSync(miPortFile(), String(p0)); } catch (e) { /* 记不下也无所谓 */ }
    return { port: p0, prof: prof, reused: true };
  }

  /* 3) 要新起了。先确认没有一个「没带调试端口的」实例占着这个配置目录 ——
   *    那种实例会把新进程的启动参数全部吞掉，然后自己退出，看起来就是点了没反应。 */
  const lock = path.join(prof, 'SingletonLock');
  if (fs.existsSync(lock)) {
    await dsSleep(1200);
    if (saved && await miAlive(saved)) return { port: saved, prof: prof, reused: true };
    /* 端口没人应答、锁还在：多半是上次崩溃留下的死锁。这个目录是 0-1 专用的，
     * 清掉死锁比让用户去手动删文件强。 */
    try { fs.unlinkSync(lock); } catch (e) { /* 删不掉就继续试 */ }
  }

  const bin = findChromium();
  if (!bin) return { error: '没找到 Edge / Chrome，登录窗口开不起来' };

  let port = 0;
  for (let p = MI_PORT_MIN; p <= MI_PORT_MAX; p++) {
    if (await miPortFree(p)) { port = p; break; }
  }
  if (!port) return { error: '调试端口 9333-9349 全被占了，关掉一些程序再试' };

  await probeScreen();
  const scr = screenSize();
  const w = Math.max(760, Math.min(1120, Math.round(scr.w * 0.52)));
  const h = Math.max(640, Math.min(1000, scr.h - 110));
  const x = Math.max(0, scr.w - w - 24);

  const args = [
    /* 这里刻意**不用** --app=：app 模式的窗口没有标签栏，
     * 而这一版是「一个窗口里排一排标签页、一个平台一个」——
     * 没有标签栏，用户就切不到第二个平台，等于只能登一个。 */
    '--new-window',
    url,
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=*',
    '--window-size=' + w + ',' + h,
    '--window-position=' + x + ',40',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,msEdgeSplitScreen,msEdgeFirstRunExperience',
    '--disable-background-mode',
    /* 平台窗口不留扩展：IDM / 迅雷的浮条会压在搜索结果上，点偏一个就跑到别处去了 */
    '--disable-extensions',
    '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    '--user-data-dir=' + prof
  ];

  let child;
  try {
    /* 和 DeepSeek 窗口同一个坑：不要传 windowsHide，Edge 会把这个标志带到主窗口上 */
    child = execFile(bin, args, { detached: true, stdio: 'ignore' });
  } catch (e) {
    return { error: '启动浏览器失败：' + String(e.message || e) };
  }
  child.on('error', () => { /* 起不来靠下面等端口兜底 */ });
  child.unref();

  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    await dsSleep(220);
    if (await miAlive(port)) {
      try { fs.writeFileSync(miPortFile(), String(port)); } catch (e) { /* 忽略 */ }
      launchLog('money', url + '  ' + bin + '  :' + port);
      return { port: port, prof: prof };
    }
  }
  return {
    error: '浏览器起来了但调试端口 ' + port + ' 没应答。' +
      '多半是杀软拦了调试端口，或者这台机器上已经有一个登录窗口在用同一个配置目录。' +
      '把登录窗口全部关掉再试一次。'
  };
}

/* 把窗口提到最前面。
 * 光 Page.bringToFront 只切标签页，不保证把操作系统窗口从最小化/背后拽出来 ——
 * 用户看到的就是「提示说打开了，但屏幕上什么都没有」。 */
async function miRaise(cdp) {
  try {
    const w = await cdp.call('Browser.getWindowForTarget', {});
    if (w && w.windowId) {
      await cdp.call('Browser.setWindowBounds', {
        windowId: w.windowId,
        bounds: { windowState: 'normal' }
      });
    }
  } catch (e) { /* 老版本没有这个命令，忽略 */ }
  try { await cdp.call('Page.bringToFront', {}); } catch (e) { /* 忽略 */ }
}

/* 取 URL 的主机名，去掉 www.（判断「这个标签页是不是这个平台的」用） */
function miHost(u) {
  try { return String(new URL(u).host || '').replace(/^www\./i, '').toLowerCase(); } catch (e) { return ''; }
}

/* PUT 一下 Chromium 的 /json/new，让它在现有窗口里开一个标签页。
 * 不用连 browser 级 WebSocket 发 Target.createTarget —— 那条路要多维护一个连接，
 * 而 HTTP 接口就是为这件事准备的。Chrome 111 起要求 PUT，GET 会被拒。 */
function miHttpPut(url, ms) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = http.request(url, { method: 'PUT', timeout: ms || 4000 }, res => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', d => { s += d; });
        res.on('end', () => { try { finish(JSON.parse(s)); } catch (e) { finish(null); } });
      });
    } catch (e) { return finish(null); }
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end();
  });
}

/* 连上窗口里的某个标签页；给了 host 就优先找这个平台的标签页 */
async function miConnectHost(host) {
  const prof = miProfileDir();
  if (!prof) return { error: '找不到配置目录' };
  let port = miSavedPort();
  if (!(port && await miAlive(port))) {
    const p0 = dsReadPort(prof);
    port = (p0 && await miAlive(p0)) ? p0 : 0;
  }
  if (!port) return { error: '登录窗口没开' };
  const list = await dsHttpGetJson('http://127.0.0.1:' + port + '/json/list', 2500);
  if (!Array.isArray(list)) return { error: '读不到标签页列表' };
  const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) return { error: '窗口里没有标签页' };
  let page = pages[0];
  if (host) {
    const hit = pages.filter(t => miHost(t.url).indexOf(host) >= 0)[0];
    if (hit) page = hit;
  }
  try {
    const cdp = await DsCdp.open(page.webSocketDebuggerUrl);
    return { cdp: cdp, port: port, url: page.url };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

/* 把某个平台开到登录窗口里：同域名已经开着就复用那个标签页，否则新开一个。
 * 这是「所有平台都能登录」的关键 —— 不再是「一个平台一个窗口」，
 * 而是一个窗口里排一排标签页，登完一个切下一个。 */
async function miOpenTab(url) {
  const w = await miEnsureWindow(url);
  if (w.error) return w;
  const port = w.port;
  const host = miHost(url);

  const list = await dsHttpGetJson('http://127.0.0.1:' + port + '/json/list', 2500);
  const pages = (Array.isArray(list) ? list : []).filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
  const same = host ? pages.filter(t => miHost(t.url).indexOf(host) >= 0)[0] : null;
  if (same) {
    /* 已经开着：连上去导航一次（顺带把搜索页换掉），并把窗口顶到最前面。
     * 窗口顶到前面这一步很关键 —— 不然用户以为「点了没反应」，
     * 其实页面早就在后面那个窗口里换好了。 */
    const c = await miConnectHost(host);
    if (!c.error) {
      try {
        await c.cdp.call('Page.enable', {});
        await c.cdp.call('Page.navigate', { url: url });
        await miRaise(c.cdp);
      } catch (e) { /* 导航失败也把窗口给用户，他自己点一下地址栏也能到 */ }
      c.cdp.close();
    }
    return { port: port, url: url, reused: true };
  }

  const made = await miHttpPut('http://127.0.0.1:' + port + '/json/new?' + encodeURIComponent(url), 4500);
  if (made && made.webSocketDebuggerUrl) {
    /* 新标签页开出来了，同样要把它和窗口一起提到前面 */
    try {
      const cdp = await DsCdp.open(made.webSocketDebuggerUrl);
      await miRaise(cdp);
      cdp.close();
    } catch (e) { /* 提不上来也照样返回成功，页面已经在了 */ }
    return { port: port, url: url, created: true };
  }

  /* /json/new 被拒（老版本或策略拦了）：退回「把当前标签页导航过去」，
     至少页面能出来，只是会顶掉上一个平台 —— 比什么都不发生强。 */
  const c = await miConnectHost('');
  if (c.error) return c;
  try {
    await c.cdp.call('Page.enable', {});
    await c.cdp.call('Page.navigate', { url: url });
    await miRaise(c.cdp);
  } catch (e) { /* 忽略 */ }
  c.cdp.close();
  return { port: port, url: url, reused: true, fallback: true };
}

/* 登录态判定：先按「域名 + Cookie 名」找，找不到再退一步只按名字找。
 * 域名优先，是因为同名 Cookie 太常见（sessionid / token 到处都是），
 * 只按名字匹配会把「登录了别的站」算成本站已登录。 */
function miLogged(cookies, host, want) {
  const hs = String(host || '').replace(/^www\./i, '').toLowerCase();
  const byHost = hs
    ? cookies.filter(c => String(c.domain || '').replace(/^\./, '').toLowerCase().endsWith(hs))
    : [];
  const pool = byHost.length ? byHost : cookies;
  if (want && want.length) return want.some(n => pool.some(c => c.name === n));
  return pool.length >= 3;
}

/* 读这个平台窗口的全部 Cookie（Network.getAllCookies 能拿到 HttpOnly 的，
 * document.cookie 拿不到 —— 而登录态恰好几乎都是 HttpOnly） */
async function miCookies(cdp) {
  try { await cdp.call('Network.enable', {}); } catch (e) { /* 老版本不用 enable 也能读 */ }
  const r = await cdp.call('Network.getAllCookies', {});
  return (r && r.cookies) || [];
}

/* 在页面里抓「像内容的链接」。
 * 不去逆向每个平台的 DOM：二十几个平台，选择器写一个坏一个。
 * 这里用一条通用规则 —— 文字长度在 6~140 之间、链接不是登录/帮助页、
 * 同一链接只留一次，再把最近的容器文字当摘要。粗糙，但换平台不用改代码。 */
const MI_EXTRACT = `(function(limit){
  var out = [], seen = {};
  var abs = function(h){ try { return new URL(h, location.href).href; } catch(e){ return ''; } };
  var junk = /(^|\\/)(login|signin|signup|register|passport|help|about|privacy|terms|download|app|logout)(\\/|$|\\?)/i;
  var nodes = document.querySelectorAll('a[href]');
  for (var i = 0; i < nodes.length && out.length < limit * 3; i++) {
    var a = nodes[i];
    var t = (a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t.length < 6 || t.length > 140) continue;
    var u = abs(a.getAttribute('href') || '');
    if (!u || /^(javascript|mailto|tel):/i.test(u)) continue;
    if (seen[u]) continue;
    if (junk.test(u)) continue;
    var box = a.closest('article, li, .item, .card, .feed-item, .result, .search-result, .note-item') || a.parentElement;
    var b = '';
    if (box && box !== a) b = (box.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 220);
    if (b === t) b = '';
    seen[u] = 1;
    out.push({ title: t, url: u, text: b });
  }
  return out;
})(LIMIT)`;

/* 把标题/正文填进页面里的编辑器 —— 只填，不提交。
 *
 * 同样不去逆向每个平台的编辑器：二十几个平台，选择器写一个坏一个。
 * 这里的通用规则是「按几何形状猜」：
 *   · 正文 = 面积最大的那个 contenteditable 或 textarea（编辑器一定比搜索框大）
 *   · 标题 = 短而宽的输入框，优先 placeholder/name/class 里带「标题/title」的
 * 猜偏了也不会发错东西 —— 顶多没填上，用户自己贴一下。
 *
 * 赋值必须同时派发 input + change：Vue/React 那套受控组件只听事件，
 * 直接改 .value 界面上不动、提交时还是空的。 */
const MI_FILL = `(function(){
  var T = __TITLE__, B = __BODY__;
  var ok = { title: false, body: false, bodyTag: '', titleTag: '', cands: 0, note: '' };

  function fire(el){
    ['input','change','keyup','blur'].forEach(function(t){
      try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch(e){}
    });
  }
  function setVal(el, v){
    if (!el) return false;
    try { el.focus(); } catch(e){}
    if (el.isContentEditable) {
      el.innerHTML = '';
      String(v).split('\\n').forEach(function(ln, i){
        if (i) el.appendChild(document.createElement('br'));
        el.appendChild(document.createTextNode(ln));
      });
    } else {
      /* 走原生 setter，React 才认得出这次变化 */
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var d = Object.getOwnPropertyDescriptor(proto, 'value');
      if (d && d.set) d.set.call(el, v); else el.value = v;
    }
    fire(el);
    try { el.scrollIntoView({ block: 'center' }); } catch(e){}
    return true;
  }

  var vis = function(e){
    var r = e.getBoundingClientRect();
    var cs = getComputedStyle(e);
    if (cs.display === 'none' || cs.visibility === 'hidden') return null;
    if (r.width < 90 || r.height < 24) return null;
    return r;
  };

  /* 正文：面积最大的可编辑区 */
  var boxes = [];
  var all = document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]');
  for (var i = 0; i < all.length; i++) {
    var r = vis(all[i]);
    if (r && r.height > 56) boxes.push({ el: all[i], a: r.width * r.height });
  }
  boxes.sort(function(x, y){ return y.a - x.a; });
  ok.cands = boxes.length;
  var bodyEl = boxes.length ? boxes[0].el : null;

  /* 标题：短输入框。优先带「标题/title」字样，其次第一个够宽的 */
  var titleEl = null;
  if (T) {
    var ins = [], plain = [];
    var cands2 = document.querySelectorAll('input[type="text"], input:not([type]), textarea');
    for (var j = 0; j < cands2.length; j++) {
      var e2 = cands2[j], r2 = vis(e2);
      if (!r2 || r2.height > 72) continue;
      var sig = (e2.placeholder || '') + ' ' + (e2.name || '') + ' ' + (e2.id || '') + ' ' +
                (typeof e2.className === 'string' ? e2.className : '') + ' ' +
                (e2.getAttribute('aria-label') || '');
      if (/标题|title|主题|subject|题名/i.test(sig)) ins.push(e2);
      else plain.push(e2);
    }
    titleEl = ins[0] || plain[0] || null;
    /* 标题框和正文框是同一个元素时，只填一次（不然正文会把标题盖掉） */
    if (titleEl && titleEl === bodyEl) titleEl = null;
  }

  if (titleEl && T) ok.title = setVal(titleEl, T);
  if (bodyEl && B) ok.body = setVal(bodyEl, B);
  ok.bodyTag = bodyEl ? bodyEl.tagName + (bodyEl.isContentEditable ? '[ce]' : '') : '';
  ok.titleTag = titleEl ? titleEl.tagName : '';

  /* 回读一遍：setVal 没抛错不代表字真进去了（受控组件可能立刻把值清回去）。
   * 只有读回来的长度 > 0 才算填上，前端也只认这个。 */
  var len = function(el){
    if (!el) return 0;
    var v = el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value || '');
    return String(v).trim().length;
  };
  ok.titleLen = len(titleEl);
  ok.bodyLen = len(bodyEl);
  ok.filled = (ok.titleLen > 0 || ok.bodyLen > 0);

  if (!bodyEl && !titleEl) ok.note = '页面里没找到编辑器（可能要等加载、或需要先点「写文章」）';
  else if (!ok.filled) ok.note = '找到了候选框但没写进去，手动贴一下';
  else ok.note = '已填好，检查一下再点发布';

  return ok;
})()`;

/* ---------- 以「桌面应用」方式打开：Edge/Chrome 的 app 模式 ----------
 * --app= 出来的窗口没有地址栏、没有标签页，任务栏独立一项，标题与图标取自页面本身。
 *
 * 为什么要给 0-1 一个独立的 --user-data-dir：
 * 一开始沿用浏览器默认配置目录（%LOCALAPPDATA%\Microsoft\Edge\User Data），
 * 结果在用户机器上弹了「无法打开你的配置文件…ERROR_CODE: -2147024891」。
 * 排查过：目录 ACL 正常、可写，不是权限设置的问题。
 * 真正的原因是 Chromium 对配置目录的独占锁——机器上只要已经有一个 Edge 在跑，
 * 而且它和 0-1 不是同一个权限级别（一个是管理员、一个是普通用户），新进程就
 * 拿不到锁、也接管不了老实例，直接 E_ACCESSDENIED。这是 Chromium 的硬限制，
 * 改参数绕不过去，只能各用各的目录。
 * 附带好处：不碰用户日常浏览器的收藏、密码、登录态，互不干扰。
 */
function openApp(url) {
  if (process.env.ALPHA_NOOPEN === '1') return null;
  if (process.platform !== 'win32') { openBrowser(url); return null; }

  const bin = findChromium();
  if (!bin) { openBrowser(url); return null; }   // 没有 Edge/Chrome 就退回默认浏览器

  /* ALPHA_SHARED_PROFILE=1 可以强行用浏览器默认配置（调试用） */
  const shared = process.env.ALPHA_SHARED_PROFILE === '1';
  const profDir = shared ? null : appProfileDir();
  launchLog('openApp', url + '  ' + bin + (profDir ? '  profile=' + profDir : '  profile=default'));

  /* 窗口尺寸按屏幕算，固定 16:9；居中摆 */
  const win = appWindowSize();
  const scr = screenSize() || { w: 1920, h: 1080 };
  const posX = Math.max(0, Math.round((scr.w - win.w) / 2));
  const posY = Math.max(0, Math.round((scr.h - win.h) / 2));

  /* 每次开窗一个新标记，页面心跳带回来（见 LAUNCH 的注释） */
  const token = require('crypto').randomBytes(6).toString('hex');
  const openUrl = url + (url.indexOf('?') >= 0 ? '&' : '?') + 'w=' + token;

  const args = [
    '--app=' + openUrl,
    '--window-size=' + win.w + ',' + win.h,
    '--window-position=' + posX + ',' + posY,
    '--no-first-run',
    '--no-default-browser-check',
    /* 启动视频带声音，不给这个策略的话 Chromium 会拦下有声自动播放，
     * 结果就是「点了图标没反应」或者视频卡在第一帧。 */
    '--autoplay-policy=no-user-gesture-required',
    '--disable-features=Translate,msEdgeSplitScreen,msEdgeFirstRunExperience',
    '--disable-background-mode',
    /* 关掉所有扩展。IDM（ngpappapp…IDMGCExt）和迅雷的下载支持是靠注册表
     * 写进「所有 Chromium 浏览器」的，隔离配置目录也躲不开；它们会在页面右下角
     * 蹲一个「从该页面下载视频 ? ×」的浮条，正好压在软件界面上。
     * 这个窗口里没有任何功能依赖扩展，直接全关，最省事也最干净。 */
    '--disable-extensions',
    /* 独立配置目录会攒缓存，限个大小，别让 data/ 涨到几百兆 */
    '--disk-cache-size=52428800',
    /* 机器上开着 Clash / V2Ray 这类代理时，Chromium 会把 127.0.0.1 也丢给代理，
     * 结果本地页面打不开（白屏 / 错误页）。强制让本地地址直连。 */
    '--proxy-bypass-list=127.0.0.1;localhost;[::1]'
  ];
  if (profDir) args.splice(1, 0, '--user-data-dir=' + profDir);
  /* 调试用：ALPHA_CDP=9334 打开远程调试端口，方便脚本截图 / 读 localStorage */
  if (process.env.ALPHA_CDP) args.push('--remote-debugging-port=' + process.env.ALPHA_CDP);

  try {
    /* 这里绝对不能带 windowsHide。
     * 它给子进程套的是 STARTF_USESHOWWINDOW + SW_HIDE，Chromium 会把这个
     * 「一开始就隐藏」的标志一路带到自己的顶层窗口上：进程、渲染进程、
     * 心跳全都正常，就是窗口不显示（MainWindowHandle = 0）。
     * 表现就是「双击图标什么都没发生」，而日志里每一行都是 openApp-ok。
     * msedge.exe 是 GUI 程序，不加这个也不会闪黑窗。 */
    const child = execFile(bin, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => { if (!NO_BROWSER_FALLBACK) openBrowser(url); });
    /* 成败一律交给 watchOpen 判：它去看有没有真的画出窗口。
     * 这里再挂一套「退出码 + 心跳」的兜底只会互相打架 ——
     * 早先就是它抢先把默认浏览器叫起来，用户同时看到两个窗口。 */
    child.unref();
    return { bin: bin, profDir: profDir, win: win, token: token };
  } catch (e) {
    if (!NO_BROWSER_FALLBACK) openBrowser(url);
    return null;
  }
}

/* 僵尸窗口清理
 * Chromium 有个很难查的失败态：进程还活着、窗口却没了、渲染进程也没起来
 * （日志里能看到 Network service crashed 反复重启）。它还死死占着 user-data-dir，
 * 于是后面每次 --app 启动都会「把 URL 交给已在运行的实例」然后立刻 0 退出 ——
 * 用户看到的就是「双击闪一下、没反应」。
 * 这种进程靠心跳发现不了（它根本不加载页面），只能按命令行里有没有这个
 * 配置目录来认，认出来直接杀掉；目录解锁之后才改得动名、建得出新的一份。 */
function killEdgeOnProfile(profDir) {
  return new Promise(resolve => {
    if (!profDir || process.platform !== 'win32') return resolve(0);
    /* 只认「--user-data-dir 正好等于这个目录」的进程。
     * 原来用 -like '*app-profile*' 模糊匹配，普通版的 app-profile 会把
     * A 版的 app-profile-a 一起命中 —— 两个版本同时装着的时候，
     * 启动一个就把另一个的窗口杀掉，用户看到的是「另一个版本自己没了」。 */
    const esc = String(profDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = '--user-data-dir="?' + esc + '"?([\\s"]|$)';
    const cmd = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" "
      + "| Where-Object { $_.CommandLine -match '" + rx.replace(/'/g, "''") + "' } "
      + "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }";
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 20000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
          if (err) return resolve(0);
          const n = String(out || '').split(/\r?\n/).filter(s => /^\d+$/.test(s.trim())).length;
          resolve(n);
        });
    } catch (e) { resolve(0); }
  });
}

/* 数「真的有可见窗口」的 Edge 进程。
 *
 * 为什么不看页面心跳：机器人（古神）会用自己的无头浏览器打开本机页面，
 * 那也会打 /api/ping?hb=1 —— 于是 hbAgo 永远是新鲜的。窗口早被关掉了，
 * 服务端还认为「窗口开着」，第二个实例就不清僵尸，Edge 把 URL 交给那个
 * 只剩进程、没有窗口的僵尸实例后自己 0 退出，用户看到的就是「双击没反应」。
 * 进程有没有窗口只能问系统要 MainWindowHandle，页面那层看不到。
 */
function visibleAppWindow(profDir) {
  return new Promise(resolve => {
    if (!profDir || process.platform !== 'win32') return resolve(0);
    const esc = String(profDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = '--user-data-dir="?' + esc + '"?([\\s"]|$)';
    const cmd = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" "
      + "| Where-Object { $_.CommandLine -match '" + rx.replace(/'/g, "''") + "' } "
      + "| ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; "
      + "if ($p -and $p.MainWindowHandle -ne 0) { $_.ProcessId } }";
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 20000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
          if (err && !out) return resolve(0);
          const n = String(out || '').split(/\r?\n/).filter(s => /^\d+$/.test(s.trim())).length;
          resolve(n);
        });
    } catch (e) { resolve(0); }
  });
}

/* 把已经在跑的窗口提到最前。连点图标时用它代替「再开一个窗口」 */
function focusAppWindow(profDir) {
  return new Promise(resolve => {
    if (!profDir || process.platform !== 'win32') return resolve(false);
    const esc = String(profDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = '--user-data-dir="?' + esc + '"?([\\s"]|$)';
    const cmd = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" "
      + "| Where-Object { $_.CommandLine -match '" + rx.replace(/'/g, "''") + "' } "
      + "| ForEach-Object { $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; "
      + "if ($p -and $p.MainWindowHandle -ne 0) { "
      + "$w = New-Object -ComObject WScript.Shell; "
      + "if ($w.AppActivate($p.Id)) { $_.ProcessId } } }";
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 20000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
          if (err && !out) return resolve(false);
          resolve(String(out || '').split(/\r?\n/).some(s => /^\d+$/.test(s.trim())));
        });
    } catch (e) { resolve(false); }
  });
}

/* 由常驻服务实例开窗（第二个实例通过 /api/open 请求它）。
 * 为什么必须由它来开：Edge 是开窗进程的子进程，那个进程一退窗口就跟着没
 * （实测 t+9s 出现 / t+14s 进程退 / 窗口同刻消失）。第二个实例注定要退，
 * 所以它不能自己开窗，只能请服务实例开 —— 服务实例一直活着，窗口就一直在。 */
async function openWindowNow() {
  if (!MY_PORT) return false;
  const url = 'http://127.0.0.1:' + MY_PORT;
  const profDir = appProfileDir();
  /* 已经有可见窗口就不再开第二个，提到最前就行 —— 连点几下图标不该堆一排窗口。 */
  const vis = await visibleAppWindow(profDir);
  if (vis > 0) {
    const ok = await focusAppWindow(profDir);
    launchLog('openApp-focus', (ok ? '窗口提到最前' : '判有窗口但没能置前') + '  ' + url);
    return ok;
  }
  /* 没有可见窗口 → 目录里若还挂着 Edge，一定是僵尸（进程活着、窗口没了、
   * 死死占着 user-data-dir），先清掉再开。 */
  const opened = await launchWindow(url, true);
  watchOpen(url, opened, 1);
  return true;
}

/* 第二个实例请求常驻实例开窗 */
function askOpen(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/open', timeout: 4000 }, res => {
      res.resume();
      res.on('end', () => resolve(true));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/* 等配置目录彻底空出来。Chromium 被杀之后还要一两秒才放句柄，
 * 这段时间里新进程会把 URL 交给那个正在死的实例，然后自己 0 退出。 */
async function waitProfileFree(profDir, ms) {
  const end = Date.now() + (ms || 6000);
  for (;;) {
    const n = await killEdgeOnProfile(profDir);
    if (!n) return true;
    if (Date.now() > end) return false;
    await new Promise(r => setTimeout(r, 600));
  }
}

/* ---------- 版本号 / 升级接管 ----------
 * 双击新包时，如果旧实例还占着端口，第二个实例只会「在旧服务上再开一个窗口」——
 * 界面还是旧版（页面是老包内嵌的那份），用户看到的就是「新包打开没变化」。
 * 所以这里记下自己的版本，跟端口上那个实例比一比：旧的就接管。 */
let MY_VER = '';
function myVer() {
  if (MY_VER) return MY_VER;
  /* 打包版：build-exe.js 把版本号单独写成 ver.json 塞进资源。
   * 不能从内嵌 HTML 里正则 —— 页面脚本加密之后，APP_VER 是密文的一部分。 */
  try {
    const raw = readAsset('ver.json');
    if (raw) {
      const j = JSON.parse(String(raw));
      if (j && j.ver) { MY_VER = String(j.ver); return MY_VER; }
    }
  } catch (e) { /* 开发态没有这份资源，往下走 */ }
  try {
    const buf = readAsset('index.html');
    const m = buf && String(buf).match(/const\s+APP_VER\s*=\s*'([0-9]+\.[0-9]+\.[0-9]+)'/);
    if (m) MY_VER = m[1];
  } catch (e) { /* 读不到就当作没有版本号，一切照旧 */ }
  return MY_VER;
}
function cmpVer(a, b) {
  const pa = String(a || '').split('.'), pb = String(b || '').split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = parseInt(pa[i], 10) || 0, y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/* 自动交易开着的时候绝不能动那个进程 —— 那等于替用户停掉正在跑的委托。 */
function autoTradingOn() {
  try {
    const o = JSON.parse(fs.readFileSync(AUTO_FILE, 'utf8'));
    return !!(o && o.cfg && o.cfg.on);
  } catch (e) { return false; }
}

/* 按端口找监听进程并结束它（只用于「确认是旧版 0-1、且自动交易关着」的接管） */
function killPidOnPort(port) {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve(0);
    try {
      execFile('netstat.exe', ['-ano'], { timeout: 15000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
        if (err || !out) return resolve(0);
        const pids = [];
        String(out).split(/\r?\n/).forEach(line => {
          if (line.indexOf('LISTENING') < 0) return;
          if (line.indexOf(':' + port + ' ') < 0 && line.indexOf(':' + port + '\t') < 0) return;
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (/^\d+$/.test(pid) && Number(pid) !== process.pid && pids.indexOf(pid) < 0) pids.push(pid);
        });
        if (!pids.length) return resolve(0);
        const args = ['/F'];
        pids.forEach(p => { args.push('/PID', p); });
        execFile('taskkill.exe', args, { timeout: 15000, windowsHide: true }, () => resolve(pids.length));
      });
    } catch (e) { resolve(0); }
  });
}

async function waitPortFree(port, ms) {
  const end = Date.now() + (ms || 8000);
  for (;;) {
    if (!(await pingPort(port))) return true;
    if (Date.now() > end) return false;
    await new Promise(r => setTimeout(r, 500));
  }
}

/* 开窗前先扫一遍僵尸（clean=true 时），再交给 openApp */
async function launchWindow(url, clean) {
  if (clean) {
    const pd = appProfileDir();
    const n = await killEdgeOnProfile(pd);
    if (n) {
      launchLog('openApp-clean', '清掉占着配置目录的 Edge ' + n + ' 个  ' + url);
      await waitProfileFree(pd, 6000);
    }
  }
  return openApp(url);
}

/* 自愈会留下一份改名后的旧目录（.bad-时间戳）。留一个是给「刚出的问题还能回看」，
 * 多留纯占地方 —— 之前在真机上堆到 40 多个、2 GB。这里只保留最新的一个，其余删掉。
 * 删是异步的，不挡启动；删不掉（被占用）就算了，下次再说。 */
function sweepBadProfiles(profDir) {
  try {
    const parent = path.dirname(profDir);
    const prefix = path.basename(profDir) + '.bad-';
    const list = fs.readdirSync(parent)
      .filter(n => n.indexOf(prefix) === 0)
      .map(n => {
        let t = 0;
        try { t = fs.statSync(path.join(parent, n)).mtimeMs; } catch (e) {}
        return { n: n, t: t };
      })
      .sort((a, b) => b.t - a.t);
    let freed = 0;
    list.slice(1).forEach(x => {
      const full = path.join(parent, x.n);
      try {
        fs.rmSync(full, { recursive: true, force: true });
        freed++;
      } catch (e) { /* 占用中，下次再清 */ }
    });
    if (freed) launchLog('openApp-sweep', '清掉旧的配置目录备份 ' + freed + ' 份');
  } catch (e) {}
}

/* 自愈必须互斥。
 * 打不开的时候人会连着双击好几下，每一下都起一个实例、各自开一次窗、各自拿自己的
 * token 判成败。判失败的那个会去改名配置目录并杀 Edge —— 杀掉的往往是另一个实例
 * 刚开好的窗口，那个实例再来一轮自愈，两边就这么互杀下去，谁也别想留下窗口。
 * 现在只让抢到锁的实例动手，其余一律不自愈（窗口多半已经被别人开出来了）。 */
function healLock() {
  const f = path.join(DATA_DIR, 'open.lock');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    let st = null;
    try { st = fs.statSync(f); } catch (e) { st = null; }
    if (st) {
      let pid = 0;
      try { pid = parseInt(fs.readFileSync(f, 'utf8'), 10) || 0; } catch (e) { pid = 0; }
      const alive = pid > 0 && (() => { try { process.kill(pid, 0); return true; } catch (e) { return false; } })();
      /* 15 秒内、持有者还活着 → 人家正在自愈，别插一脚 */
      if (alive && Date.now() - st.mtimeMs < 15000) return false;
      try { fs.unlinkSync(f); } catch (e) { /* 删不掉就当作放弃 */ }
    }
    fs.writeFileSync(f, String(process.pid), 'utf8');
    return true;
  } catch (e) { return false; }
}

function healUnlock() {
  try { fs.unlinkSync(path.join(DATA_DIR, 'open.lock')); } catch (e) { /* 忽略 */ }
}

/* 重置界面配置目录。
 * 顺序很关键：先杀僵尸 → 等目录真的解锁 → 再改名。少一步就白跑，
 * 因为目录被占着时 rename 一定失败，重开还是交给那个僵尸。
 * 改名时把 Default/Local Storage 搬到新目录，用户的自选/设置不会丢
 * （那里面只有 leveldb 的几个文件，跟「窗口画不出来」无关）。 */
function healProfile(opened, url, keepData) {
  return new Promise(resolve => {
    const profDir = opened && opened.profDir;
    if (!profDir) return resolve(false);
    /* 抢不到锁就什么都不做：另一个实例正在处理同一件事，
     * 这时候改名 / 杀进程只会把它刚开好的窗口带走。 */
    if (!healLock()) { launchLog('openApp-busy', '另一个实例正在自愈，跳过  ' + url); return resolve(false); }
    const now = new Date();
    const stamp = ymdLocal(now) + '-' + String(now.getHours()).padStart(2, '0')
      + String(now.getMinutes()).padStart(2, '0') + String(now.getSeconds()).padStart(2, '0');
    const bad = profDir + '.bad-' + stamp;
    waitProfileFree(profDir, 8000).then(async free => {
      /* 改名要重试：进程虽然都杀掉了，Windows 上目录句柄还要几秒才真正释放，
       * 一次 rename 失败就放弃的话，自愈等于白跑（日志里「目录仍被占用」）。 */
      let moved = false;
      for (let k = 0; k < 8 && !moved; k++) {
        if (!free && k === 0) break;
        try { fs.renameSync(profDir, bad); moved = true; break; } catch (e) { moved = false; }
        await new Promise(r => setTimeout(r, 800));
        await killEdgeOnProfile(profDir);
      }
      let kept = false;
      if (moved && keepData !== false) {
        try {
          const src = path.join(bad, 'Default', 'Local Storage');
          if (fs.existsSync(src)) {
            const dst = path.join(profDir, 'Default', 'Local Storage');
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.cpSync(src, dst, { recursive: true });
            kept = true;
          }
        } catch (e) { kept = false; }
      }
      launchLog('openApp-heal', (moved ? '配置目录改名 ' + bad : '目录仍被占用')
        + '  保留设置=' + (kept ? '是' : '否') + '  ' + url);
      /* 每次自愈都会留一份旧目录，顺手把更早的清掉，别让它们堆到几个 G */
      setTimeout(() => sweepBadProfiles(profDir), 4000);
      say('  窗口没起来，已重置界面配置，再开一次…');
      healUnlock();
      resolve(moved);
    });
  });
}

/* 开窗守卫：只认「这次开的窗口有没有报到」。
 * 以前看裸心跳，结果被别处残留的标签页骗过去了 —— 明明一个窗口都没有，
 * 守卫却判成功，于是既不重置也不兜底，用户看到的就是「双击闪一下没了」。
 * 兜底阶梯：正常开 → 重置配置（保留自选/设置）→ 重置配置（不留数据）→ 默认浏览器。
 */
async function watchOpen(url, opened, attempt) {
  if (process.env.ALPHA_NOOPEN === '1') return 'skip';
  const token = opened && opened.token;
  /* 首屏要解密整页、跑完两道路由、再灌名称表，缓存空的时候十几秒很正常。
   * 等太短就会把「慢」当成「没开出来」，然后去重置配置目录 —— 越修越糟。 */
  /* 45 秒：Edge 冷启动就要十几秒（配置目录大、还要做一次崩溃恢复），
   * 页面首屏解密 + 两道路由 + 灌名称表再十几秒。20 秒经常不够，
   * 结果窗口明明已经画出来了，守卫判失败 → 重置配置把窗口杀掉重开，
   * 用户看到的是窗口闪一下又没了、Edge 进程反复增减。 */
  const ok = await pollWindow(token, 45000);
  if (ok) {
    launchLog('openApp-ok', 'attempt=' + attempt + '  ' + url);
    return 'ok';
  }
  if (attempt <= 2 && opened && opened.profDir) {
    const healed = await healProfile(opened, url, attempt === 1);
    /* 没抢到锁 / 目录还被占着：这时候再开一次只会多出一个窗口，
     * 真正的处理在别的实例手上，等它就好。 */
    if (!healed) return 'busy';
    return watchOpen(url, openApp(url), attempt + 1);
  }
  launchLog('openApp-fallback', '开不出窗口，退回默认浏览器  ' + url);
  say('  窗口起不来，改用默认浏览器打开：' + url);
  openBrowser(url);
  return 'fallback';
}

/* 轮询等「这次开的那个窗口」报到。
 * 判据是它带着自己的 token 打过心跳 —— 页面能跑、能连上本机服务，
 * 才可能打出这一下。拿不到 token 的（共用浏览器配置）退回看裸心跳。 */
function pollWindow(token, ms) {
  const end = Date.now() + ms;
  return new Promise(resolve => {
    const tick = () => {
      if (token ? (LAUNCH.token === token && Date.now() - LAUNCH.at < 20000)
                : (HB.seen && Date.now() - HB.at < 20000)) return resolve(true);
      if (Date.now() > end) return resolve(false);
      setTimeout(tick, 800);
    };
    tick();
  });
}

/* 第二个实例的开窗守卫：这个进程不提供服务，心跳全打在第一个实例上，
 * 所以要问对面「我刚发的那个标记，页面报到了没有」。
 * 顺序：等标记报到 → 没有就重置配置重开 → 再没有才兜底。 */
async function watchOpenRemote(port, url, opened, attempt) {
  if (process.env.ALPHA_NOOPEN === '1') return 'skip';
  const token = opened && opened.token;
  const profDir = opened && opened.profDir;
  const ok = await pollRemoteWindow(port, token, 15000, profDir);
  if (ok) {
    launchLog('openApp-ok', 'remote attempt=' + attempt + '  ' + url);
    return 'ok';
  }
  if (attempt <= 2 && opened && opened.profDir) {
    const healed = await healProfile(opened, url, attempt === 1);
    if (!healed) return 'busy';
    return watchOpenRemote(port, url, openApp(url), attempt + 1);
  }
  launchLog('openApp-fallback', '开不出窗口，退回默认浏览器  ' + url);
  say('  窗口起不来，改用默认浏览器打开：' + url);
  openBrowser(url);
  return 'fallback';
}

function pollRemoteWindow(port, token, ms, profDir) {
  const end = Date.now() + ms;
  return new Promise(resolve => {
    const tick = () => {
      askWinToken(port).then(async st => {
        /* 有配置目录时**只认可见窗口**。token 是页面报到时写下的，
         * 页面加载完但窗口没画出来也会报到 —— 以前拿它判成功，进程 600ms 后
         * 退出，窗口跟着一起没了，用户看到的就是「双击没反应」。
         * 没有配置目录（共用浏览器配置）才退回看心跳。 */
        if (profDir) {
          const v = await visibleAppWindow(profDir);
          if (v > 0) return resolve(true);
        } else if (token ? (st.token === token && st.ago >= 0 && st.ago < 20000) : st.open) {
          return resolve(true);
        }
        if (Date.now() > end) return resolve(false);
        setTimeout(tick, 800);
      });
    };
    tick();
  });
}

function askWinToken(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/state', timeout: 900 }, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(b);
          resolve({
            token: j.winToken || '',
            ago: j.winAgo === undefined ? -1 : j.winAgo,
            /* 页面心跳（/api/ping?hb=1）距今多久：判「窗口还活着没有」用它，
             * winAgo 只是「这次开窗多久了」，窗口被关掉它照样一直涨。 */
            hbAgo: j.hbAgo === undefined ? -1 : j.hbAgo,
            ver: j.ver || '',
            open: !!j.windowOpen
          });
        } catch (e) { resolve({ token: '', ago: -1, hbAgo: -1, open: false }); }
      });
    });
    req.on('error', () => resolve({ token: '', ago: -1, hbAgo: -1, open: false }));
    req.on('timeout', () => { req.destroy(); resolve({ token: '', ago: -1, hbAgo: -1, open: false }); });
  });
}

function lanAddrs() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const k of Object.keys(nets)) {
    for (const a of nets[k] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

function banner(port) {
  const line = '  ──────────────────────────────────────────';
  say('');
  say('  0-1 · 本地服务已启动');
  say(line);
  if (LAN) {
    /* 开了 --lan 就是冲着手机来的，局域网地址放第一行 */
    const ips = lanAddrs();
    if (ips.length) {
      for (const ip of ips) say('  手机：  http://' + ip + ':' + port + '   ← Safari 打开后添加到主屏幕');
    } else {
      say('  手机：  没找到局域网地址，确认这台机器连上了 WiFi');
    }
  }
  say('  界面：  http://127.0.0.1:' + port);
  if (!LAN) say('  手机：  没开 —— 要手机访问就带 --lan 启动（只绑本机时手机连不上）');
  say('  代理：  /api/sina（免 Key 全市场）  /api/sinaboard（板块榜）  /api/emzt（涨停池）');
  say('          /api/fuyao   /api/tdx   /api/em   /api/ths   /api/tushare   /api/custom');
  say(line);
  say('  数据源配置存在浏览器里，关掉窗口不会丢');
  say('');
}

/* 启动失败时的可见提示（GUI 子系统没有控制台，只能弹窗） */
function fatal(msg) {
  sayErr(msg);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, 'last-error.log'),
      new Date().toISOString() + '  ' + msg + '\n', 'utf8');
  } catch (e) { /* 忽略 */ }
  if (process.platform === 'win32' && process.env.ALPHA_NOOPEN !== '1') {
    const safe = String(msg).replace(/'/g, '').replace(/"/g, '');
    try {
      /* 同样不能用 exec（会带出 cmd 黑窗），mshta 本身是 GUI 程序 */
      execFile('mshta.exe', ["javascript:var s='" + safe + "';alert(s);close();"], { windowsHide: true });
    } catch (e) { /* 忽略 */ }
  }
}

/* 窗口关闭后自动退出：3 分钟收不到心跳就结束进程。
 * 但自动交易开着的时候**不能退** —— 用户要的就是「界面关掉也在炒」。
 * 这时候进程留在后台，继续按 20 秒一轮盯盘；等他从新窗口把自动交易关掉，
 * 下一次判到没心跳才正常退出。 */
function startWatchdog() {
  if (process.env.ALPHA_NOOPEN === '1') return;   // 调试模式不自动退出
  const t = setInterval(() => {
    if (!HB.seen) return;
    if (Date.now() - HB.at > 180000) {
      if (autoLoad().cfg.on) {
        if (!HB.autoNotice) {
          HB.autoNotice = 1;
          say('  界面已关闭，自动交易继续在后台跑（再双击 0-1 可以打开看）');
          launchLog('auto-keep', '窗口关闭，自动交易留在后台');
        }
        return;
      }
      say('  界面已关闭，退出程序');
      process.exit(0);
    }
  }, 30000);
  if (t.unref) t.unref();
}

async function main() {
  process.title = '0-1';

  for (let i = 0; i < PORT_TRIES; i++) {
    const port = START_PORT + i;
    /* LAN 模式先探一下这个端口上是不是已经有实例在应答。
     * Windows 允许 0.0.0.0:5173 和 127.0.0.1:5173 同时绑上（不报 EADDRINUSE），
     * 于是 127.0.0.1 被老实例接走、局域网地址落到新实例 —— 两个界面两个版本，
     * 同一台机器上「电脑看的是旧版、手机看的是新版」，排查起来是灾难。
     * 直接跳过，另找一个干净端口。 */
    if (LAN && await pingPort(port)) continue;
    try {
      await tryListen(port);
      MY_PORT = port;
      const url = 'http://127.0.0.1:' + port;
      banner(port);
      /* 行业表预热：东财 push2 的 f100 挂了之后，行业靠 datacenter-web 那份报表。
       * 启动就拉一次（盘上没过期就直接读盘，几乎不耗时），省得首屏行业一片空。 */
      sectorLoad().catch(e => launchLog('sector-warm', String((e && e.message) || e)));
      startWatchdog();
      /* 自动交易引擎：只有抢到端口的这个实例跑（第二个实例开完窗就退，
       * 不会出现两个进程同时下单）。窗口关掉它照样在跑，这就是「关软件也自动炒」。 */
      autoStart();
      /* 后台预热 5 日均量：几千个日K文件读起来要好几秒，先算好放着，
       * 页面来要 /api/vol5 时基本直接命中，不用让首屏等它。 */
      setTimeout(() => { vol5Load().catch(() => {}); }, 300);
      /* 顺带把全市场快照也预热一遍：页面加载本身要一两秒，
       * 等它来要 /api/snap 时这边多半已经整包好了，首屏几乎不用等。
       * 越早开始越好 —— 上游 56 页要 3 秒，早 0.6 秒开始页面就少等 0.6 秒。 */
      setTimeout(() => { snapLoad().catch(() => {}); }, 200);
      /* 全市场日线 / 月线同步：等快照回来之后再开跑（代码表要用它），
       * 后台限速慢慢补，不占首屏带宽。当天已经下过的会跳过，重开软件只补缺口。 */
      setTimeout(() => {
        if (process.env.ALPHA_NOKLS !== '1') klSyncRun().catch(() => {});
      }, 12000);
      /* 先拿到真实分辨率再开窗：窗口尺寸和启动视频的比例都按它算。
       * probeScreen 自带 10 秒超时，最坏情况退回 1920×1080，不会卡住启动。 */
      await probeScreen();
      if (IS_SEA || process.env.ALPHA_OPEN === '1') {
        /* 服务刚抢到端口，不可能已经有窗口在跑 —— 这时目录里若还挂着 Edge，
         * 一定是上次留下的僵尸，先清掉再开窗。
         * 但只有在**主端口**才清：抢到 5174 说明 5173 上有别的东西在跑，
         * 那个窗口可能正被人用着，别一把清掉（真要是僵尸，开窗守卫的
         * heal 会自己处理）。 */
        const opened = await launchWindow(url, port === START_PORT);
        watchOpen(url, opened, 1);
      }
      return;
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      /* 端口被占：若是本程序已在跑，分两种情况
       *   窗口还开着 → 再开一个桌面窗口（app 模式，两个窗口共用同一个服务）
       *   窗口已关掉 → 重新开一个桌面窗口（服务还没退出，3 分钟内）
       * 两种都走 openApp：openBrowser 会拉起 cmd 闪黑窗，而且开出来是带地址栏的
       * 浏览器页面，不是「软件界面」。
       */
      if (await pingPort(port)) {
        /* 开了 --lan 要的是「手机能连的入口」。5173 上那个实例多半是双击开的 exe，
         * 只绑了 127.0.0.1 —— 把 URL 交给它，手机照样连不上。
         * 所以这种情况不接管，直接换下一个端口另起一个真正绑 0.0.0.0 的。 */
        if (LAN) continue;
        const url = 'http://127.0.0.1:' + port;
        /* 拿不准就别杀：把用户正开着的窗口杀掉，比多开一个窗口糟得多。
         * 判据是系统里「真的有可见窗口」，不是页面心跳 ——
         * 机器人会用无头浏览器打开本机页面，那也打 hb=1，hbAgo 永远新鲜，
         * 窗口早没了服务端还说「开着」，于是不清僵尸：Edge 把 URL 交给那个
         * 只剩进程的实例后自己 0 退出，用户看到的就是「双击没反应」。 */
        const ws = await askWinToken(port);
        /* 端口上那个实例比本包旧 → 说明用户是「双击新包但旧窗口没关」。
         * 不接管的话，第二个实例只会在旧服务上再开一个窗口，界面还是旧版，
         * 看起来就是「新包没生效」。
         * 自动交易开着也照样接管：那是模拟盘，账户和开关都在 data/auto.json 里，
         * 新实例起来会自己读同一份配置把循环接上（autoStart 一绑定端口就挂定时器），
         * 用户特意开着它，不该逼他先去关一次。 */
        const remoteVer = ws.ver || '0.0.0';
        if (myVer() && cmpVer(remoteVer, myVer()) < 0) {
          const autoOn = autoTradingOn();
          say('  端口上跑的是旧版本 ' + remoteVer + ' → 关掉旧实例，用 ' + myVer() + ' 接管'
            + (autoOn ? '（模拟自动交易开着，接管后接着跑）' : ''));
          launchLog('upgrade-takeover', '旧版 ' + remoteVer + ' → ' + myVer()
            + (autoOn ? '  自动交易开着，接管后接着跑' : '') + '  ' + url);
          await killEdgeOnProfile(appProfileDir());
          await killPidOnPort(port);
          if (await waitPortFree(port, 10000)) {
            i--;                       /* 重新抢同一个端口：这次由新版本提供服务 */
            continue;
          }
          say('  旧实例没能关掉（可能还在退出中），这次先连它：' + url);
        }
        /* 开窗一律交给常驻实例。
         * 本进程注定要退出（它不提供服务），而 Edge 是开窗进程的子进程 ——
         * 本进程一退，窗口立刻跟着消失（实测：t+9s 窗口出现、t+14s 进程退出、
         * 同一刻窗口没了）。以前就是在这里踩坑：日志写满 openApp-ok，
         * 用户却什么都看不到。现在只发一个 /api/open，由一直活着的服务实例去开。 */
        if (IS_SEA || process.env.ALPHA_OPEN === '1') {
          say('  0-1 已在运行 → 交给常驻实例开窗：' + url);
          launchLog('openApp-delegate', '交给常驻实例开窗  ' + url);
          const ok = await askOpen(port);
          if (!ok) say('  常驻实例没响应，请手动打开：' + url);
        }
        setTimeout(() => process.exit(0), 900);
        return;
      }
      /* 被别的程序占用，换下一个端口 */
    }
  }
  fatal('端口 ' + START_PORT + '~' + (START_PORT + PORT_TRIES - 1) + ' 都被占用了，请关掉一些程序再试。');
  process.exit(1);
}

main().catch(err => {
  fatal('启动失败：' + (err && err.message || err));
  process.exit(1);
});
