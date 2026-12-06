/* 校验安卓一码一机使用码：算法、停用名单、跨设备必须失败。
 *
 * 用法：node tools/verify-license-android.js [licenses-android-A2.txt]
 * 不给参数就取 preset-licenses.json 里 batch 对应的那份码表。
 *
 * 注意：这里验的是「算法 + 名单」，不是把 License.java 跑起来（那要 Android framework）。
 * 密钥和 HMAC 算法跟 License.java / gen-license-android.js 保持三处一致。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const _K1 = 'Bd_4Kt8Wn2S';
const _K2 = 'qR7Yv5Mc1Zx';
const KEY = _K1 + _K2;
const AB = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ROOT = path.resolve(__dirname, '..');

function ab(buf, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += AB[buf[i] % 32];
  return out;
}
const signFor = (p, mid) => ab(crypto.createHmac('sha256', KEY).update(p + '|' + mid).digest(), 8);
const norm = s => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
  .replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
const sha = s => crypto.createHash('sha256').update(s).digest('hex').toUpperCase();
const validFor = (code, mid) => {
  const raw = norm(code);
  return raw.length === 16 && signFor(raw.slice(0, 8), mid) === raw.slice(8);
};

const white = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'android/app/src/main/assets/preset-licenses.json'), 'utf8'));
const arg = process.argv[2];
const txtPath = arg ? path.resolve(arg)
  : path.join(ROOT, 'licenses-android-' + (white.batch || 'A2') + '.txt');
const revoked = new Set(white.revoked || []);
const hashes = new Set(white.hashes || []);

let bad = 0;
const check = (ok, msg) => {
  if (!ok) bad++;
  console.log((ok ? '  OK  ' : ' FAIL ') + msg);
};

console.log('批次 ' + white.batch + ' · 生成日 ' + white.generated
  + ' · 有效期 ' + white.days + ' 天 · lock=' + !!white.lock);
console.log('停用名单 ' + revoked.size + ' 条 · 白名单 ' + hashes.size + ' 条');
console.log('码表：' + path.relative(ROOT, txtPath)
  + (fs.existsSync(txtPath) ? '' : '（还没发过码，跳过码表部分）'));

/* ① 本次 bug 的核心：同一个码换一台设备必须验不过 */
const demoPayload = 'A2K7Q9M2';
const demoMid = 'AB12CD34EF56ABCD';
const otherMid = 'BB12CD34EF56ABCD';
const demoCode = demoPayload + signFor(demoPayload, demoMid);
check(validFor(demoCode, demoMid), '本机能验过自己设备的码 ' + demoCode);
check(!validFor(demoCode, otherMid), '换一台手机（mid 变了）同一个码验不过  ← 本次修的 bug');
check(!validFor(demoCode.slice(0, -1) + (demoCode.slice(-1) === 'Z' ? 'Y' : 'Z'), demoMid),
  '码改一位验不过');

/* ② 旧批次 A1 的通用码：新密钥下验不过，且都在停用名单里 */
const oldPath = path.join(ROOT, 'licenses-android-2026-11-09.txt');
const oldCodes = fs.existsSync(oldPath)
  ? fs.readFileSync(oldPath, 'utf8').split('\n')
      .map(l => /^\d{2}\s+([0-9A-Z-]{19})$/.exec(l.trim()))
      .filter(Boolean).map(m => m[1])
  : [];
check(oldCodes.length === 10, '找到旧批次 A1 的 10 个通用码');
check(oldCodes.length > 0 && oldCodes.every(c => !validFor(c, demoMid)),
  '旧批次码在新密钥下一律验不过');
check(oldCodes.length > 0 && oldCodes.every(c => revoked.has(sha(norm(c)))),
  '旧批次码全部进了停用名单（新包会给「已停用」提示）');

/* ③ 桌面 A 版码、随机码 */
const deskPath = path.join(ROOT, 'licenses-2026-11-08.txt');
if (fs.existsSync(deskPath)) {
  const m = /^\d{2}\s+([0-9A-Z-]{19})$/m.exec(fs.readFileSync(deskPath, 'utf8'));
  if (m) check(!validFor(m[1], demoMid), '桌面 A 版的码在安卓验不过');
}
check(!validFor('ZZZZ-ZZZZ-ZZZZ-ZZZZ', demoMid), '随机码验不过');

/* ④ 真正发出去的码表 */
if (fs.existsSync(txtPath)) {
  const rows = fs.readFileSync(txtPath, 'utf8').split('\n')
    .map(l => /^(\d{2})\s+([0-9A-F]{16})\s+([0-9A-Z-]{19})$/.exec(l.trim()))
    .filter(Boolean)
    .map(m => ({ no: Number(m[1]), mid: m[2], code: m[3] }));
  console.log('\n码表 ' + rows.length + ' 条：');
  for (const x of rows) {
    const raw = norm(x.code);
    const okSig = validFor(x.code, x.mid);
    const okOther = !validFor(x.code, x.mid === otherMid ? demoMid : otherMid);
    const okHash = !white.lock || hashes.has(sha(raw));
    const okAlpha = /^[0-9A-HJKMNP-TV-Z]{16}$/.test(raw);
    const ok = okSig && okOther && okHash && okAlpha;
    check(ok, String(x.no).padStart(2, '0') + '  ' + x.mid + '  ' + x.code
      + '  sig=' + okSig + ' 换机拒=' + okOther + ' hash=' + okHash);
  }
  if (white.lock) check(rows.length === hashes.size, 'lock 模式：码数与白名单条数一致');
}

/* ⑤ 名单文件本身的格式 */
check(white.days === 7, '名单有效期是 7 天');
check((white.revoked || []).every(h => /^[0-9A-F]{64}$/.test(h)), '停用名单都是合法 SHA-256');
check((white.hashes || []).every(h => /^[0-9A-F]{64}$/.test(h)), '白名单都是合法 SHA-256');
check(!(white.hashes || []).some(h => /[0-9A-Z]{16}/.test(h.replace(/[0-9A-F]/g, ''))),
  '名单里没有混进明文码');

console.log(bad ? '\n结果：' + bad + ' 项不通过' : '\n结果：全部通过');
process.exit(bad ? 1 : 0);
