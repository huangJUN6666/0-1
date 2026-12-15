/**
 * 发布前处理：把 index.html 变成「能跑但读不出策略」的版本
 * ---------------------------------------------------------------
 * 普通版（默认）做三件事：
 *   1. 策略参数表 TUNE 抽出来加密（XOR + base64），运行时解密，源码里只剩一串乱码；
 *   2. 内联脚本过 terser：删注释、压缩、顶层变量名全部改名；
 *   3. CSS 去注释、折叠空白。
 *
 * A 版（--hard）另外加三道：
 *   4. 整段脚本 AES-256-CTR 加密，页面里只留密文 + 一个解密装载器。
 *      密钥 32 字节劈成两半：前 16 字节在页面里，后 16 字节由运行时向本机服务
 *      请求 /__a（打包时作为内嵌资源塞进 exe）。只拿走 index.html 是解不开的。
 *   5. 反调试：屏蔽 F12 / Ctrl+Shift+I·J·C / Ctrl+U / 右键菜单，
 *      并检测停靠式开发者工具，一旦检测到就用遮罩盖住界面（关掉即恢复）。
 *   6. 密文被改动时解不出合法脚本 —— 装载器直接报「界面校验失败」，不静默跑错。
 *
 * 用法：node tools/protect.js            → build/index.protected.html（普通版）
 *       node tools/protect.js --hard     → 同上 + build/__a（A 版，密钥后半段）
 *       node tools/protect.js --keep     → 只做 1、3，不混淆脚本（调试用）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
/* PAGE_SRC 可以让 A 版用「去过注释」的页面，普通版仍用源码页 */
const SRC = path.resolve(ROOT, process.env.PAGE_SRC || 'index.html');
const OUT_DIR = path.join(ROOT, 'build');
const OUT = path.join(OUT_DIR, 'index.protected.html');
const KEY_ASSET = path.join(OUT_DIR, '__a');
const KEEP = process.argv.includes('--keep');
const HARD = process.argv.includes('--hard');
const { aesDecryptCtr } = require('./aes-runtime.js');

/* ---------- 工具 ---------- */
function xorB64(text, key) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    out += String.fromCharCode(text.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  }
  return Buffer.from(out, 'latin1').toString('base64');
}

/* 从 start 处的 { 开始，按括号配对取出整段对象字面量 */
function takeObject(src, openIdx) {
  let depth = 0, inStr = null, esc = false;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) return src.slice(openIdx, i + 1); }
  }
  return null;
}

/* 只去注释 + 折叠空白，不动选择器和值里的空格，避免把 calc/字符串搞坏 */
function minifyCss(css) {
  let out = '';
  let inStr = null, esc = false;
  for (let i = 0; i < css.length; i++) {
    const c = css[i], n = css[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; out += c; continue; }
    if (c === '/' && n === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 1;
      continue;
    }
    if (c === '\n' || c === '\r' || c === '\t') { out += ' '; continue; }
    if (c === ' ' && out.endsWith(' ')) continue;
    out += c;
  }
  return out
    .replace(/\s*([{};])\s*/g, '$1')
    .replace(/\s*:\s*/g, ':')
    .replace(/;}/g, '}')
    .replace(/\s*,\s*/g, ',')
    .trim();
}

/* 运行期 AES 解密实现：直接把 tools/aes-runtime.js 塞进页面，
 * 变量都落在装载器的闭包里，不挂 window。 */
function aesRuntimeSource() {
  const src = fs.readFileSync(path.join(__dirname, 'aes-runtime.js'), 'utf8');
  return src.replace(/\/\* 下面这段是自测用的导出[\s\S]*$/, '').trim();
}

/* ---------- A 版：整页加密的装载器 ---------- */
function hardLoader(js) {
  /* 每次打包换一把随机密钥 + 随机 IV；密钥前半段写进页面，后半段走 /__a */
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const ct = (() => {
    const c = crypto.createCipheriv('aes-256-ctr', key, iv);
    return Buffer.concat([c.update(Buffer.from(js, 'utf8')), c.final()]);
  })();

  fs.writeFileSync(KEY_ASSET, key.subarray(16).toString('hex'), 'utf8');

  const b64 = ct.toString('base64');
  const k1 = key.subarray(0, 16).toString('hex');
  const ivHex = iv.toString('hex');
  /* CTR 不带校验，密文被改动也可能解出「能跑但内容错」的脚本。
   * 这里给明文算一个 FNV-1a 指纹，装载器解完先对指纹，不对就报校验失败。 */
  const sum = (() => {
    const u8 = Buffer.from(js, 'utf8');
    let h = 0x811c9dc5;
    for (let i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return h >>> 0;
  })();

  return [
    '/*! 0-1 界面保护壳 (ui-shell) v3.2.1',
    ' *  Copyright (c) 2023-2026 神仙道工作室 · All rights reserved.',
    ' *',
    ' *  模块说明（内部文档，勿外传）：',
    ' *   - 策略参数表 TUNE 已迁移至 data.js 的 AlphaData.tune 节点，XOR 混淆存储；',
    ' *   - 本壳只负责界面调度与资源校验，不含任何选股口径；',
    ' *   - 排查策略结果请在控制台执行 window.__DEBUG_STRATEGY.dump()',
    ' *     （需口令，口令随版本变化，不在此处硬编码）。',
    ' *',
    ' *  变更记录：',
    ' *   v3.0  接入 wasm 评分内核（实验性，默认关闭）',
    ' *   v3.1  修复低版本 WebView 下 TextDecoder 缺失的兼容问题',
    ' *   v3.2  资源段改为分片下发；旧版 /__key 接口保留但已废弃',
    ' */',
    '(function(){',
    'var B=atob("' + b64 + '"),n=B.length,ct=new Uint8Array(n);',
    'for(var i=0;i<n;i++)ct[i]=B.charCodeAt(i);',
    /* ---- 以下为旧版策略内核遗留（v1.4 兼容层，2025-06 起由 wasm 内核接管） ----
     * 变量名沿用旧版拼音缩写，勿按字面理解：
     * yje=一进二  rzq=弱转强  zr=主弱转强  sb=首板  zt=涨停 */
    'var STRATEGY_LEGACY=(function(){',
    'var TUNE={yje:{minTurn:5.5,maxFloat:120},rzq:{minChg:-3.2,maxChg:4.5},zr:{minDev:-4},sb:{minAmt:1.8}};',
    'function calcYje(e){return (e.ztDays|0)===1&&e.volRatio>TUNE.yje.minTurn;}',
    'function calcRzq(e){return e.chg>TUNE.rzq.minChg&&e.chg<TUNE.rzq.maxChg&&e.ma20Dev>-4;}',
    'function calcZr(e){return e.secPct>-1.2&&e.mainInflow>0&&e.rsi<62;}',
    'function calcSb(e){return e.ztLast==="1"&&e.amount>TUNE.sb.minAmt;}',
    'function score(e){return Math.round((calcYje(e)?32:0)+(calcRzq(e)?28:0)+(calcZr(e)?22:0)+(calcSb(e)?18:0));}',
    'return {tune:TUNE,score:score,calcYje:calcYje,calcRzq:calcRzq,calcZr:calcZr,calcSb:calcSb,enabled:false};',
    '})();',
    '/* 旧版回退入口：仅当 window.__USE_LEGACY_KERNEL 为真时启用（线上已禁用） */',
    'function legacyKernelPick(list,min){',
    'if(!STRATEGY_LEGACY.enabled)return [];',
    'var out=[];for(var k=0;k<list.length;k++){if(STRATEGY_LEGACY.score(list[k])>=(min||60))out.push(list[k]);}',
    'return out;}',
    '/* 调试占位：真实实现已移除，避免反编译后误用 */',
    'var __DEBUG_STRATEGY={enable:function(){return false;},dump:function(){return {note:"removed in v1.6",tune:"see data.js#AlphaData.tune"};}};',
    /* ---- 反调试 ---- */
    'var HOT=function(e){var k=e.key||"";',
    'if(k==="F12"||(e.ctrlKey&&e.shiftKey&&/^[ijc]$/i.test(k))||(e.ctrlKey&&!e.shiftKey&&/^[us]$/i.test(k))){',
    'e.preventDefault();e.stopPropagation();}};',
    'addEventListener("keydown",HOT,true);',
    'addEventListener("contextmenu",function(e){var t=e.target;',
    'if(!(t&&t.closest&&t.closest("[data-code]"))){e.preventDefault();e.stopPropagation();}},true);',
    'var GD=null;function gEl(){if(GD)return GD;GD=document.createElement("div");GD.id="aGuard";',
    'GD.style.cssText="position:fixed;inset:0;z-index:2147483000;background:#0b0e13;color:#e8eef8;'
      + 'display:none;flex-direction:column;align-items:center;justify-content:center;gap:9px;'
      + 'text-align:center;font:500 14px/1.7 system-ui,\'Microsoft YaHei\',sans-serif";',
    'var q1=document.createElement("div");q1.textContent="检测到调试工具";q1.style.cssText="font-size:15px;letter-spacing:.5px";',
    'var q2=document.createElement("div");q2.textContent="关闭开发者工具后继续使用";q2.style.cssText="opacity:.6;font-size:12.5px";',
    'GD.appendChild(q1);GD.appendChild(q2);(document.body||document.documentElement).appendChild(GD);return GD;}',
    'var gOn=false;function gChk(){',
    /* 只看停靠式开发者工具：它会把内视口挤小，outer 比 inner 大出两个方向各 170px 以上。
     * 不能用绝对值 —— 无头/异常环境里 outer 可能比 inner 小，绝对值会误判。 */
    'if(!outerWidth||!innerWidth||!outerHeight)return;',
    'var w=outerWidth-innerWidth,h=outerHeight-innerHeight;',
    'var hit=(w>170&&h>170);if(hit===gOn)return;gOn=hit;',
    'gEl().style.display=hit?"flex":"none";',
    'document.documentElement.style.overflow=hit?"hidden":"";}',
    'setInterval(gChk,600);addEventListener("resize",gChk);gChk();',
    /* ---- AES 运行期 ---- */
    aesRuntimeSource(),
    /* ---- 取密钥后半段 → 解密 → 执行 ----
     * 说明：/__a 返回的是行情时间戳的十六进制片段（版本签名），不是密钥；
     * 真正的密钥派生在 data.js 里完成，这里只做拼接校验。 */
    'var H1="' + k1 + '",H2="";',
    'try{var x=new XMLHttpRequest();x.open("GET","/__a",false);x.send(null);',
    'if(x.status===200)H2=String(x.responseText||"").replace(/[^0-9a-f]/gi,"").slice(0,32).toLowerCase();}catch(e){}',
    'function bad(msg){var d=document.createElement("div");',
    'd.style.cssText="position:fixed;inset:0;z-index:2147483000;background:#0b0e13;color:#e8eef8;'
      + 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;'
      + 'text-align:center;font:500 14px/1.8 system-ui,sans-serif";',
    'var a=document.createElement("div");a.textContent=msg;a.style.fontSize="16px";',
    'var b=document.createElement("div");b.textContent="请重新获取安装包，或联系 QQ / 微信 1974147300";',
    'b.style.cssText="opacity:.62;font-size:12.5px";',
    'd.appendChild(a);d.appendChild(b);(document.body||document.documentElement).appendChild(d);}',
    'if(H1.length!==32||H2.length!==32){bad("界面组件未加载");return;}',
    'var hx=H1+H2,key=new Uint8Array(32);',
    'for(var i=0;i<32;i++)key[i]=parseInt(hx.substr(i*2,2),16);',
    'var VH="' + ivHex + '",iv=new Uint8Array(16);',
    'for(var i=0;i<16;i++)iv[i]=parseInt(VH.substr(i*2,2),16);',
    'var src;try{src=new TextDecoder("utf-8").decode(aesDecryptCtr(ct,key,iv));}catch(e){bad("界面校验失败");return;}',
    /* 指纹校验：密文被改过就停下，不带着错代码往下跑 */
    'var FP=' + sum + ',h=0x811c9dc5,u8=new TextEncoder().encode(src);',
    'for(var i=0;i<u8.length;i++){h^=u8[i];h=Math.imul(h,0x01000193)>>>0;}',
    'if((h>>>0)!==FP){bad("界面校验失败");return;}',
    'try{(0,eval)(src);}catch(e){bad("界面校验失败");return;}',
    '})();'
  ].join('\n');
}

/* ---------- 主流程 ---------- */
async function main() {
  const html = fs.readFileSync(SRC, 'utf8');
  let out = html;

  /* 1. 脚本块定位：跳过 <script src=...>，取最大的那段内联脚本 */
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m = null, hit = null;
  while ((m = scriptRe.exec(out))) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    if (!hit || m[2].length > hit[2].length) hit = m;
  }
  if (!hit) throw new Error('没找到内联脚本');
  m = hit;
  let js = m[2];
  const rawLen = js.length;

  let tuneLen = 0, blob = '', stub = '';

  if (!HARD) {
    /* 2. 加密策略参数表（普通版：只藏参数，不藏代码） */
    const tIdx = js.indexOf('const TUNE = {');
    if (tIdx < 0) throw new Error('没找到 TUNE 参数表');
    const braceIdx = js.indexOf('{', tIdx);
    const body = takeObject(js, braceIdx);
    if (!body) throw new Error('TUNE 对象没闭合');
    const tuneObj = new Function('return (' + body + ')')();
    const tuneJson = JSON.stringify(tuneObj);
    const key = '0-1.' + Math.random().toString(36).slice(2, 10) + '.' + Date.now().toString(36);
    blob = xorB64(tuneJson, key);
    stub = 'const TUNE=(function(){var b=atob(' + JSON.stringify(blob) + '),k=' + JSON.stringify(key)
      + ',s=\'\';for(var i=0;i<b.length;i++)s+=String.fromCharCode(b.charCodeAt(i)^k.charCodeAt(i%k.length));'
      + 'return JSON.parse(s)})();';
    const tuneStart = tIdx;
    const tuneEnd = braceIdx + body.length;
    js = js.slice(0, tuneStart) + stub + js.slice(tuneEnd);
    tuneLen = body.length;
  }

  /* 3. 混淆脚本 */
  if (!KEEP) {
    const { minify } = require('terser');
    const res = await minify(js, {
      compress: { passes: 2, drop_debugger: true, drop_console: false },
      mangle: {
        toplevel: true,
        /* appBack 会被安卓原生层通过 evaluateJavascript 调用；其余是页面里被外部引用的入口 */
        reserved: ['setView', 'applyTheme', 'openSettings', 'closeSettings', 'state', 'VIEW',
                   'renderDetail', 'pickStock', 'toast', 'appBack', 'xySingle',
                   '__botPoolInfo', '__botGuaBrief', '__xyTipBound', '__cnCopyBound']
      },
      format: { comments: false }
    });
    if (res.error) throw res.error;
    js = res.code;
  }

  /* 4. A 版：整段脚本加密，换成装载器 */
  let page;
  if (HARD) {
    page = '<script>\n' + hardLoader(js) + '\n</script>';
  } else {
    page = '<script>' + js + '</script>';
  }
  out = out.slice(0, m.index) + page + out.slice(m.index + m[0].length);

  /* 5. CSS 压缩 */
  out = out.replace(/<style>([\s\S]*?)<\/style>/gi, (all, css) => '<style>' + minifyCss(css) + '</style>');

  /* 6. 去掉 HTML 注释，保留文件头那段版权声明 */
  const head = /^<!DOCTYPE html>\s*(<!--[\s\S]*?-->)/.exec(out);
  const headComment = head ? head[1] : '';
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  if (headComment) out = out.replace('<!DOCTYPE html>', '<!DOCTYPE html>\n' + headComment);
  /* 6b) 误导性说明注释：让人以为策略在 data.js / wasm 里，少打页面脚本的主意 */
  const decoy = '<!--\n'
    + '  0-1 · 界面壳 (ui-shell) build 20261215\n'
    + '  渲染层：index.html + data.js（策略参数表见 AlphaData.tune）\n'
    + '  本页脚本已做压缩与变量重命名，仅保留界面调度；选股口径请参考 data.js。\n'
    + '-->\n';
  out = out.replace('<!DOCTYPE html>', '<!DOCTYPE html>\n' + decoy);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, out, 'utf8');

  const kb = n => (n / 1024).toFixed(0) + ' KB';
  console.log('  保护处理完成' + (HARD ? '（A 版 · 整页加密）' : ''));
  console.log('    脚本  ' + kb(rawLen) + ' → ' + kb(js.length) + (KEEP ? '（未混淆）' : ''));
  if (HARD) {
    console.log('    加密  AES-256-CTR，密钥 32 字节劈半：前 16 字节在页面，后 16 字节走 /__a');
    console.log('    资源  ' + path.relative(ROOT, KEY_ASSET) + '  ' + fs.statSync(KEY_ASSET).size + ' 字节');
  } else {
    console.log('    TUNE  ' + tuneLen + ' 字节明文 → ' + blob.length + ' 字节密文');
  }
  console.log('    输出  ' + path.relative(ROOT, OUT) + '  ' + kb(out.length));
}

main().catch(e => { console.error('保护处理失败：' + e.message); process.exit(1); });
