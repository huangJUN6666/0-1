/* 生成 A 版兑换码。
 *
 * 用法：node tools/gen-license.js 10
 *
 * 码 = payload(8) + sig(8)，共 16 位 Crockford Base32，显示成 4-4-4-4。
 *   payload = 序号(2) + 随机(6)   —— 序号只为好认，不参与任何逻辑
 *   sig     = HMAC-SHA256(密钥, payload) 取前 8 位
 *
 * 密钥必须和 server.js 里的 _LK1 + _LK2 完全一致，改一处要同时改另一处。
 */
const crypto = require('crypto');

const _LK1 = 'sk_9f3Ka7Lm2';
const _LK2 = 'Qv8Rt5Xb1Nc6';
const KEY = _LK1 + _LK2;

const AB = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function ab(buf, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += AB[buf[i] % 32];
  return out;
}

function sig(payload) {
  return ab(crypto.createHmac('sha256', KEY).update(payload).digest(), 8);
}

function randOf(n) {
  let out = '';
  for (let i = 0; i < n; i++) out += AB[crypto.randomInt(0, 32)];
  return out;
}

function make(seq) {
  const payload = String(seq).padStart(2, '0') + randOf(6);
  const raw = payload + sig(payload);
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12) + '-' + raw.slice(12);
}

const n = Number(process.argv[2] || 10);
const seen = new Set();
const list = [];
for (let i = 1; i <= n; i++) {
  let code;
  do { code = make(i); } while (seen.has(code));
  seen.add(code);
  list.push({ no: i, code });
}

const stamp = new Date().toISOString().slice(0, 10);
let out = '# 0-1 A 版兑换码 · ' + stamp + '\n';
out += '# 每个码：一台机器、5 天、只能激活一次（到期后可在同一台机器换新码）\n';
out += '# 发出前在这份文件里划掉，别重复发同一个\n\n';
list.forEach(x => {
  out += String(x.no).padStart(2, '0') + '  ' + x.code + '\n';
});

require('fs').writeFileSync('licenses-' + stamp + '.txt', out, 'utf8');
console.log(out);
console.log('已写入 licenses-' + stamp + '.txt');
