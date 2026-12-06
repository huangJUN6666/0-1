/* 生成安卓 APP 的「一码一机」使用码。
 *
 * 用法：
 *   node tools/gen-license-android.js --init
 *       重建 preset-licenses.json：把旧批次 A1 的 10 个通用码写进 revoked 停用名单。
 *       改完必须重打 APK，停用名单才生效。
 *
 *   node tools/gen-license-android.js --mid=<16位设备码>
 *       给一台设备开一个专属码（对方在 1.5.66 激活页底部点一下就能复制设备码）。
 *       注意：1.5.65 及更早版本界面显示的旧设备码已失效，不能拿来开码。
 *   node tools/gen-license-android.js --mids=<码1>,<码2>,<码3>
 *       批量开码，一次几个就给几个设备码，互不通用。
 *   node tools/gen-license-android.js --lock --mids=...
 *       严格模式：把本次生成的码哈希写进白名单，只有这些码能用；必须重打 APK。
 *
 * 2026-11-09 修的 bug：旧版 sig 只算 payload，台账又只存本机，
 * 同一个码在 A、B 两台手机各能激活一次。现在：
 *   sig = HMAC-SHA256(密钥, payload + "|" + 设备码 mid) 取前 8 位
 * 换手机 mid 不同 → 签名对不上 → 验不过。同时换了密钥，旧批次码一律作废。
 *
 * 密钥必须和 android/.../License.java 的 _K1 + _K2 完全一致，改一处要同时改另一处。
 *
 * lock=false（默认）时 APK 里不限制码的名单，只验绑设备签名，
 * 所以可以先发 APK，等对方报设备码再开码，不用为了发一个码重打一次包。
 * 代价是密钥在 APK 里，被逆向抠出来后能自行造码；要防这个就用 --lock。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const _K1 = 'Bd_4Kt8Wn2S';
const _K2 = 'qR7Yv5Mc1Zx';
const KEY = _K1 + _K2;

const AB = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   /* 去掉 I L O U，免得抄错 */
const ROOT = path.resolve(__dirname, '..');
const WHITELIST = path.join(ROOT, 'android/app/src/main/assets/preset-licenses.json');
const OLD_TXT = path.join(ROOT, 'licenses-android-2026-11-09.txt');   /* 批次 A1，已停用 */

function ab(buf, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += AB[buf[i] % 32];   /* buf 是 Node Buffer，无符号 */
  return out;
}
function signFor(payload, mid) {
  return ab(crypto.createHmac('sha256', KEY).update(payload + '|' + mid).digest(), 8);
}
function randOf(n) {
  let out = '';
  for (let i = 0; i < n; i++) out += AB[crypto.randomInt(0, 32)];
  return out;
}
function norm(s) {
  return String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0').replace(/[IL]/g, '1').replace(/U/g, 'V');
}
function fmt(raw) {
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12) + '-' + raw.slice(12);
}
function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex').toUpperCase();
}

const opt = {};
for (const a of process.argv.slice(2)) {
  const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
  if (m) opt[m[1]] = m[2] === undefined ? '1' : m[2];
}
const batch = String(opt.batch || 'A2').toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 2) || 'A2';
const wantLock = !!opt.lock;
const doInit = !!opt.init;

let mids = [];
if (opt.mid) mids = [String(opt.mid).trim().toUpperCase()];
if (opt.mids) mids = mids.concat(String(opt.mids).split(',').map(s => s.trim().toUpperCase()).filter(Boolean));
const badMid = mids.filter(m => !/^[0-9A-F]{16}$/.test(m));
if (badMid.length) {
  console.error('设备码格式不对（要 16 位十六进制，激活页点一下能复制）：' + badMid.join(' '));
  process.exit(1);
}
if (!doInit && !mids.length) {
  console.error('用法：\n'
    + '  node tools/gen-license-android.js --init                 建停用名单（第一次，之后要重打 APK）\n'
    + '  node tools/gen-license-android.js --mid=<16位设备码>     给一台设备开专属码\n'
    + '  node tools/gen-license-android.js --mids=<码1>,<码2>     批量\n');
  process.exit(1);
}

/* 旧批次 A1 的 10 个通用码 → 停用名单（写进 APK，输旧码给明确提示） */
function revokedHashes() {
  if (!fs.existsSync(OLD_TXT)) return [];
  return fs.readFileSync(OLD_TXT, 'utf8').split('\n')
    .map(l => /^\d{2}\s+([0-9A-Z-]{19})$/.exec(l.trim()))
    .filter(Boolean)
    .map(m => sha256(norm(m[1])));
}
const revoked = revokedHashes();

const stamp = new Date().toISOString().slice(0, 10);
const list = mids.map(mid => {
  const payload = batch + randOf(6);
  const raw = payload + signFor(payload, mid);
  return { mid, raw, code: fmt(raw), hash: sha256(raw) };
});

/* 码表按批次累积：同一批多次开码都往后追加，方便查「哪个设备领了哪个码」 */
if (list.length) {
  const txt = path.join(ROOT, 'licenses-android-' + batch + '.txt');
  let old = fs.existsSync(txt) ? fs.readFileSync(txt, 'utf8') : '';
  if (!old.trim()) {
    old = '# 0-1 安卓 APP 使用码 · 批次 ' + batch + ' · ' + stamp + '\n'
      + '# 一码一机：每个码只对左边那台设备码有效，换手机输同一个码验不过\n'
      + '# 用完即报废；激活后 7 天有效；到期要换一个没用过的码\n'
      + '# 旧批次 A1（通用码）已全部停用\n\n'
      + '# 序号  设备码            使用码\n';
  }
  let maxNo = 0;
  for (const l of old.split('\n')) {
    const m = /^(\d{2})\s+/.exec(l);
    if (m) maxNo = Math.max(maxNo, Number(m[1]));
  }
  let out = old.replace(/\s*$/, '') + '\n';
  list.forEach((x, i) => {
    out += String(maxNo + i + 1).padStart(2, '0') + '  ' + x.mid + '  ' + x.code + '\n';
  });
  fs.writeFileSync(txt, out, 'utf8');
  console.log(out);
  console.log('已追加到 ' + path.relative(ROOT, txt));
}

/* 名单文件：--init / --lock / 文件不存在时才写。
 * 普通 --mid 开码不碰它，所以不用重打 APK。 */
if (doInit || wantLock || !fs.existsSync(WHITELIST)) {
  const hashes = wantLock ? list.map(x => x.hash) : [];
  fs.mkdirSync(path.dirname(WHITELIST), { recursive: true });
  fs.writeFileSync(WHITELIST, JSON.stringify({
    batch: batch,
    days: 7,
    lock: wantLock,
    generated: stamp,
    note: '一码一机；revoked 是旧批次停用名单；lock=false 时只验绑设备签名，可先发 APK 后开码',
    revoked: revoked,
    hashes: hashes
  }, null, 2) + '\n', 'utf8');
  console.log('已写入 ' + path.relative(ROOT, WHITELIST)
    + '（停用 ' + revoked.length + ' 条，白名单 ' + hashes.length + ' 条，lock=' + wantLock + '）');
  console.log('→ 名单在 APK 里，改完要重打：cd android && ./gradlew assembleRelease');
}

/* 旧码表加个停用标记，免得以后手滑又发出去 */
if (doInit && fs.existsSync(OLD_TXT)) {
  let s = fs.readFileSync(OLD_TXT, 'utf8');
  if (!s.includes('【已停用】')) {
    fs.writeFileSync(OLD_TXT,
      '# 【已停用】本批是旧版通用码，2026-11-09 起全部作废，新包一律不认\n' + s, 'utf8');
    console.log('已给 ' + path.relative(ROOT, OLD_TXT) + ' 加停用标记');
  }
}

if (list.length) {
  console.log('\n把「使用码」发给对应设备码的人；对方在激活页点底部那句话可复制设备码。');
  console.log('锁白名单模式（--lock）才需要重打 APK；默认模式不用。');
}
