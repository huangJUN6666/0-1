#!/usr/bin/env node
/**
 * 生成「可以进仓库」的脱敏首启配置。
 *
 *   node tools/make-ci-presets.js
 *
 * 输入：android/app/src/main/assets/preset-store.json（含真实 Key）
 * 输出：ci/preset-store.json、ci/preset-secrets.json（Key 全部清空）
 *
 * 为什么要这一步：GitHub Actions 要把源码推上云才能编译。preset-store.json 里
 * 有 tdx / fuyao 的真实 Key，推到 GitHub 就等于公开（尤其 public 仓库）。
 * 所以仓库里只放脱敏副本，sync-assets.js 在找不到原始文件时会自动回退到 ci/。
 *
 * 注意：配置里的 `alpha.datasource` 是一段「被转义的 JSON 字符串」，
 * 不是对象 —— 递归走到它必须再 parse 一次，否则里面的 key 会漏掉。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'android/app/src/main/assets/preset-store.json');
const OUT_DIR = path.join(ROOT, 'ci');

const SECRET_KEY = /(^|\.|\b)(key|apikey|token|secret|password|passwd|authorization)$/i;

let blanked = 0;

/** 递归清空敏感字段；遇到「字符串里装 JSON」的情况再剥一层 */
function scrub(node, keyName) {
  if (typeof node === 'string') {
    const t = node.trim();
    /* 被转义的 JSON 字符串：解开、清洗、再装回去 */
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        const inner = JSON.parse(t);
        const cleaned = scrub(inner, keyName);
        return JSON.stringify(cleaned);
      } catch (e) { /* 不是 JSON，当普通字符串处理 */ }
    }
    if (SECRET_KEY.test(keyName || '') && t.length > 0) {
      blanked++;
      return '';
    }
    return node;
  }
  if (Array.isArray(node)) return node.map((v) => scrub(v, keyName));
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) out[k] = scrub(node[k], k);
    return out;
  }
  return node;
}

if (!fs.existsSync(SRC)) {
  console.error('找不到 ' + SRC);
  process.exit(1);
}
const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const clean = scrub(raw, '');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'preset-store.json'),
  JSON.stringify(clean, null, 1), 'utf8');

/* secrets 文件本来就是一层平铺的 key，直接给空值 */
const secretsSrc = path.join(ROOT, 'android/app/src/main/assets/preset-secrets.json');
let secrets = {};
if (fs.existsSync(secretsSrc)) {
  const s = JSON.parse(fs.readFileSync(secretsSrc, 'utf8'));
  for (const k of Object.keys(s)) { s[k] = ''; blanked++; }
  secrets = s;
} else {
  secrets = { fuyaoKey: '', tdxKey: '' };
}
fs.writeFileSync(path.join(OUT_DIR, 'preset-secrets.json'),
  JSON.stringify(secrets, null, 1), 'utf8');

/* 自检：脱敏后不能还能找到原 Key 的痕迹 */
const all = fs.readFileSync(path.join(OUT_DIR, 'preset-store.json'), 'utf8')
  + fs.readFileSync(path.join(OUT_DIR, 'preset-secrets.json'), 'utf8');
const leaked = all.match(/sk-[A-Za-z0-9_-]{8,}|TDX-[0-9a-f]{8,}/g);
if (leaked) {
  console.error('脱敏失败，仍残留：' + [...new Set(leaked)].join(', '));
  process.exit(1);
}

const kb = (f) => (fs.statSync(path.join(OUT_DIR, f)).size / 1024).toFixed(0) + ' KB';
console.log('清空字段 ' + blanked + ' 个');
console.log('  ci/preset-store.json    ' + kb('preset-store.json'));
console.log('  ci/preset-secrets.json  ' + kb('preset-secrets.json'));
