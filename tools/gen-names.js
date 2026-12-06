/* 生成「代码 → 名称」全市场对照表（media/names.json）。
 *
 * 为什么需要它：扶摇快照不带名称；新浪那份名称缓存只要超过 1000 条就当有效，
 * 拉到一半也照样存下来，之后一直用这份残缺的表 —— 北交所（920/8 开头）
 * 整片没有名字，界面上就是「920085 920085」。
 *
 * 用法：node tools/gen-names.js
 * 季节：新股上市后重跑一次即可（也可以隔几个月跑一次）。
 */
const https = require('https');
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

function page(n) {
  const url = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/'
    + 'Market_Center.getHQNodeData?page=' + n + '&num=100&sort=symbol&asc=1&node=hs_a';
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': UA, 'Referer': 'https://finance.sina.com.cn/' } }, r => {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', c => b += c);
      r.on('end', () => {
        try { resolve(JSON.parse(b || '[]')); } catch (e) { reject(new Error('第 ' + n + ' 页解析失败')); }
      });
    }).on('error', reject);
  });
}

(async () => {
  const all = {};
  for (let p = 1; p <= 70; p++) {
    const rows = await page(p);
    if (!rows.length) { console.log('第 ' + p + ' 页为空，结束'); break; }
    rows.forEach(r => {
      const c = String(r.code || '').trim();
      const n = String(r.name || '').trim();
      if (c && n) all[c] = n;
    });
    if (p % 10 === 0) console.log('  第 ' + p + ' 页，累计 ' + Object.keys(all).length + ' 只');
    await new Promise(r => setTimeout(r, 120));
  }
  const bj = Object.keys(all).filter(k => k.startsWith('92') || k.startsWith('8')).length;
  const out = path.join(__dirname, '..', 'media', 'names.json');
  fs.writeFileSync(out, JSON.stringify(all), 'utf8');
  console.log('共 ' + Object.keys(all).length + ' 只（北交所 ' + bj + '），已写入 ' + out);
})();
