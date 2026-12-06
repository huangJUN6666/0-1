/* 细看 gn / zs 两个页面的表格结构 */
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'http://q.10jqka.com.cn/', 'Accept': 'text/html,*/*' },
      timeout: 15000
    }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(r.headers['content-encoding'] || '');
        try { if (enc.indexOf('gzip') >= 0) buf = zlib.gunzipSync(buf); } catch (e) {}
        resolve({ status: r.statusCode, buf });
      });
    });
    req.on('error', e => resolve({ status: 0, err: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, err: 'timeout' }); });
  });
}

(async () => {
  for (const [name, url] of [['gn', 'http://q.10jqka.com.cn/gn/'], ['zs', 'http://q.10jqka.com.cn/zs/']]) {
    const r = await get(url);
    let text = '';
    try { text = new TextDecoder('gbk').decode(r.buf); } catch (e) { text = r.buf.toString('utf8'); }
    fs.writeFileSync('_ths_' + name + '.html', text, 'utf8');

    const trs = text.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || [];
    console.log('=== ' + name, 'status', r.status, 'trs', trs.length);
    // 打印前 3 个 tr 的 td 数量和首格内容
    trs.slice(0, 4).forEach((tr, i) => {
      const tds = (tr.match(/<td[^>]*>([\s\S]*?)<\/td>/g) || []).map(x => x.replace(/<[^>]+>/g, '').trim());
      console.log('  tr' + i, 'tds=' + tds.length, tds.slice(0, 4).join(' | ').slice(0, 100));
    });
    // 找分页信息
    const pg = /page_info[^>]*>([\s\S]{0,200})/.exec(text);
    console.log('  分页:', pg ? pg[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '没找到');
    await new Promise(s => setTimeout(s, 1500));
  }
})();
