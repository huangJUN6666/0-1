/**
 * 给 ipa 换里面的网页文件（不改二进制、不重新编译）
 * ---------------------------------------------------------------
 * 背景：iOS 壳（ios/，Swift + WKWebView）把整个页面塞在 `Payload/Alpha.app/www/` 里。
 * 改完 index.html 之后，正常流程是重跑一次构建 —— 但那要 macOS / GitHub Actions。
 * 在 Windows 上想立刻拿到一个能装的包，能做的只有一件事：
 * 把 ipa 当 zip 拆开，替换掉 www 里的文件，再按原结构写回去。
 *
 * 这个包本来就没签名（Alpha-unsigned.ipa），装的时候靠 iloader / zsign 现签，
 * 所以替换资源不会让签名失效 —— 签的时候会重新算。
 *
 * 用法：
 *   node tools/ipa-patch.js <in.ipa> <out.ipa> <src>:<ipa 内路径> [...]
 * 例：
 *   node tools/ipa-patch.js dist/Alpha-unsigned.ipa dist/Alpha-unsigned-new.ipa \
 *     index.html:Payload/Alpha.app/www/index.html \
 *     data.js:Payload/Alpha.app/www/data.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------- CRC32 ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------- 读 zip ---------- */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip（找不到 EOCD）');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录损坏');
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const time = buf.readUInt16LE(off + 12);
    const date = buf.readUInt16LE(off + 14);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const intAttr = buf.readUInt16LE(off + 36);
    const extAttr = buf.readUInt32LE(off + 38);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);

    /* 本地头里的 extra 长度可能跟中央目录不一样，取本地头自己的 */
    const lNameLen = buf.readUInt16LE(lho + 26);
    const lExtraLen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lNameLen + lExtraLen;
    const packed = buf.subarray(start, start + csize);
    /* 这里必须解成明文再存：写回去的时候会重新压缩，
     * 拿压缩后的字节去 deflate 等于压两遍，回读校验立刻就能看出来。
     * 目录条目是 0 字节，别丢给 zlib —— 空 buffer 会直接抛 Z_DATA_ERROR。 */
    const raw = (!csize || method === 0) ? packed : zlib.inflateRawSync(packed);

    entries.push({
      name, flags, method, time, date, crc,
      csize, usize: raw.length,
      intAttr, extAttr, raw
    });
    off += 46 + nameLen + extraLen + cmtLen;
  }
  return entries;
}

/* ---------- 写 zip ---------- */
function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    /* 只留 UTF-8 标志位（bit 11）：其它标志（比如 data descriptor）在重写之后不再成立 */
    const flags = /[^\x00-\x7f]/.test(e.name) ? 0x0800 : 0;
    const method = e.usize ? 8 : 0;
    /* 必须是 deflateRawSync —— deflateSync 会带 78 9C 的 zlib 头和 adler32 尾巴，
     * 而 ZIP 的 method 8 只认裸 deflate。用错了每个条目读回来都是
     * 「invalid stored block lengths」，边界却全对，特别容易误判成偏移算错了。 */
    const data = e.usize ? zlib.deflateRawSync(e.raw, { level: 9 }) : Buffer.alloc(0);
    const crc = e.usize ? crc32(e.raw) : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(e.time, 10);
    lh.writeUInt16LE(e.date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(e.usize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    locals.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(e.time, 12);
    ch.writeUInt16LE(e.date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(e.usize, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(e.intAttr, 36);
    ch.writeUInt32LE(e.extAttr, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + data.length;
  }

  const cdStart = offset;
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cd, eocd]);
}

/* ---------- 主流程 ---------- */
const [inIpa, outIpa, ...pairs] = process.argv.slice(2);
if (!inIpa || !outIpa || !pairs.length) {
  console.error('用法：node tools/ipa-patch.js <in.ipa> <out.ipa> <src>:<ipa内路径> [...]');
  process.exit(1);
}

const buf = fs.readFileSync(inIpa);
const entries = readZip(buf);
console.log('\n  ipa 替换');
console.log('  ────────────────────────────────');
console.log('  源包 ' + path.basename(inIpa) + '  ' + (buf.length / 1048576).toFixed(2) + ' MB，' + entries.length + ' 个条目');

let changed = 0;
for (const pair of pairs) {
  const i = pair.indexOf(':');
  const srcPath = pair.slice(0, i);
  const target = pair.slice(i + 1);
  if (!fs.existsSync(srcPath)) {
    console.error('  ! 找不到 ' + srcPath);
    process.exit(1);
  }
  const content = fs.readFileSync(srcPath);
  const e = entries.find(x => x.name === target);
  if (!e) {
    console.error('  ! ipa 里没有 ' + target);
    process.exit(1);
  }
  const oldSize = e.usize;
  e.raw = content;
  e.usize = content.length;
  changed++;
  console.log('  ' + target);
  console.log('     ' + oldSize + ' → ' + content.length + ' 字节');
}

if (!changed) {
  console.error('  ! 没有替换任何东西');
  process.exit(1);
}

const out = writeZip(entries);
fs.writeFileSync(outIpa, out);
console.log('  ────────────────────────────────');
console.log('  写出 ' + path.basename(outIpa) + '  ' + (out.length / 1048576).toFixed(2) + ' MB');

/* 回读校验：确认替换进去的内容跟源文件逐字节一致 */
const check = readZip(fs.readFileSync(outIpa));
let okAll = true;
for (const pair of pairs) {
  const i = pair.indexOf(':');
  const srcPath = pair.slice(0, i);
  const target = pair.slice(i + 1);
  const e = check.find(x => x.name === target);
  const same = e && Buffer.compare(e.raw, fs.readFileSync(srcPath)) === 0;
  console.log('  ' + (same ? '\u2713' : '\u2717') + ' 回读 ' + target + (same ? ' 与源文件一致' : ' 不一致'));
  if (!same) okAll = false;
}
console.log('  结论：' + (okAll ? '0 处错误' : '有错误') + '\n');
process.exit(okAll ? 0 : 1);
