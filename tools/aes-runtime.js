/**
 * 纯 JS AES-256-CTR 解密（CTR 模式加密与解密是同一个运算，所以只实现一次）
 * ---------------------------------------------------------------
 * 只给「A 版界面加密」用：
 *   - 打包时（tools/protect.js）在 Node 侧用 crypto 加密整段界面脚本；
 *   - 运行期（浏览器里）用这里的实现还原，全程同步，不依赖 crypto.subtle 的 Promise。
 *
 * 为什么自己写而不是用 WebCrypto：WebCrypto 只有异步接口，
 * 解密一旦变成 Promise，页面脚本的执行时机会晚于 HTML 解析，启动顺序全乱。
 *
 * 文件末尾那段 module.exports 是给自测用的，注入页面前会被 protect.js 摘掉。
 */

function aesDecryptCtr(data, key, iv) {
  const S = aesSBox();
  const rk = aesExpandKey(key, S);
  const out = new Uint8Array(data.length);
  const ctr = new Uint8Array(iv);
  const ks = new Uint8Array(16);

  for (let off = 0; off < data.length; off += 16) {
    aesEncryptBlock(ctr, ks, rk, S);
    const n = Math.min(16, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
    /* 128 位大端计数器 +1，和 Node crypto 的 aes-256-ctr 对齐 */
    for (let i = 15; i >= 0; i--) {
      ctr[i] = (ctr[i] + 1) & 0xff;
      if (ctr[i]) break;
    }
  }
  return out;
}

/* ---------- S 盒 ---------- */
let _sbox = null;
function aesSBox() {
  if (_sbox) return _sbox;
  const hex = '637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0'
    + 'b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a071280e2eb27b275'
    + '09832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cf'
    + 'd0efaafb434d338545f9027f503c9fa851a3408f929d38f5bcb6da2110fff3d2'
    + 'cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdb'
    + 'e0323a0a4906245cc2d3ac629195e479e7c8376d8dd54ea96c56f4ea657aae08'
    + 'ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9e'
    + 'e1f8981169d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16';
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) box[i] = parseInt(hex.substr(i * 2, 2), 16);
  _sbox = box;
  return box;
}

/* ---------- 轮密钥：AES-256 = 8 字密钥、14 轮、60 个字 ---------- */
function aesExpandKey(key, S) {
  const Nk = 8, Nr = 14, total = 4 * (Nr + 1);
  const w = new Uint8Array(total * 4);
  w.set(key.subarray ? key.subarray(0, 32) : key.slice(0, 32));

  let rcon = 1;
  for (let i = Nk; i < total; i++) {
    let t0 = w[i * 4 - 4], t1 = w[i * 4 - 3], t2 = w[i * 4 - 2], t3 = w[i * 4 - 1];
    if (i % Nk === 0) {
      /* RotWord + SubWord + Rcon */
      const tmp = t0;
      t0 = S[t1] ^ rcon; t1 = S[t2]; t2 = S[t3]; t3 = S[tmp];
      rcon = (rcon << 1) ^ (rcon & 0x80 ? 0x1b : 0);
      rcon &= 0xff;
    } else if (i % Nk === 4) {
      t0 = S[t0]; t1 = S[t1]; t2 = S[t2]; t3 = S[t3];
    }
    const p = (i - Nk) * 4;
    w[i * 4] = w[p] ^ t0;
    w[i * 4 + 1] = w[p + 1] ^ t1;
    w[i * 4 + 2] = w[p + 2] ^ t2;
    w[i * 4 + 3] = w[p + 3] ^ t3;
  }
  return w;
}

function xtime(a) {
  a <<= 1;
  return (a & 0xff) ^ (a & 0x100 ? 0x1b : 0);
}

/* ---------- 单块加密（state 按列主序：s[r + 4c]） ---------- */
function aesEncryptBlock(inp, out, w, S) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = inp[i] ^ w[i];

  for (let round = 1; round <= 14; round++) {
    /* SubBytes */
    for (let i = 0; i < 16; i++) s[i] = S[s[i]];

    /* ShiftRows：第 r 行循环左移 r 个字节 */
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;

    if (round !== 14) {
      /* MixColumns */
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const all = a0 ^ a1 ^ a2 ^ a3;
        s[c] = a0 ^ all ^ xtime(a0 ^ a1);
        s[c + 1] = a1 ^ all ^ xtime(a1 ^ a2);
        s[c + 2] = a2 ^ all ^ xtime(a2 ^ a3);
        s[c + 3] = a3 ^ all ^ xtime(a3 ^ a0);
      }
    }

    /* AddRoundKey */
    const o = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[o + i];
  }
  out.set(s);
}

/* 下面这段是自测用的导出，protect.js 注入页面前会整段删掉 */
if (typeof module === 'object' && module.exports) module.exports = { aesDecryptCtr, aesEncryptBlock, aesExpandKey, aesSBox };
