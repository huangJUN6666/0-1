/* 探同花顺各板块分类页能不能抓：状态码 + 解析出的行数 */
const http = require('http');
const zlib = require('zlib');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'http://q.10jqka.com.cn/', 'Accept': 'text/html,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      timeout: 15000
    }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(r.headers['content-encoding'] || '');
        try {
          if (enc.indexOf('gzip') >= 0) buf = zlib.gunzipSync(buf);
          else if (enc.indexOf('deflate') >= 0) buf = zlib.inflateSync(buf);
        } catch (e) {}
        resolve({ status: r.statusCode, len: buf.length, buf });
      });
    });
    req.on('error', e => resolve({ status: 0, err: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, err: 'timeout' }); });
  });
}

function countRows(buf) {
  let text = '';
  try { text = new TextDecoder('gbk').decode(buf); } catch (e) { text = buf.toString('utf8'); }
  const rows = text.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || [];
  let hit = 0;
  for (const tr of rows) {
    const tds = tr.match(/<td[^>]*>([\s\S]*?)<\/td>/g) || [];
    if (tds.length >= 8) hit++;
  }
  return { tr: rows.length, dataRows: hit };
}

const URLS = [
  ['行业 thshy', 'http://q.10jqka.com.cn/thshy/'],
  ['地域 dy', 'http://q.10jqka.com.cn/dy/'],
  ['概念 gn', 'http://q.10jqka.com.cn/gn/'],
  ['概念 gn p1', 'http://q.10jqka.com.cn/gn/index/field/199112/order/desc/page/1/'],
  ['指数 zs', 'http://q.10jqka.com.cn/zs/'],
  ['风格 fg', 'http://q.10jqka.com.cn/fg/'],
  ['概念资金流 gnzjl', 'http://data.10jqka.com.cn/funds/gnzjl/'],
  ['概念资金流 p2', 'http://data.10jqka.com.cn/funds/gnzjl/field/tradezdf/order/desc/page/2/'],
  ['行业资金流 hyzjL', 'http://data.10jqka.com.cn/funds/hyzjl/']
];

(async () => {
  for (const [name, url] of URLS) {
    const r = await get(url);
    if (r.status !== 200) {
      console.log(name.padEnd(22), 'HTTP', r.status, r.err || '');
    } else {
      const c = countRows(r.buf);
      const has401 = /chameleon|安全验证|请输入验证码/.test(r.buf.toString('utf8'));
      console.log(name.padEnd(22), 'HTTP 200', 'len=' + r.len, 'dataRows=' + c.dataRows, has401 ? '⚠挑战页' : '');
    }
    await new Promise(s => setTimeout(s, 1200));   // 同花顺限流，串行慢慢来
  }
})();
