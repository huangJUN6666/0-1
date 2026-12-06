/* 打包版冒烟：只读 DOM（terser 会改顶层名字，取不到全局变量） */
const http = require('http');
const fs = require('fs');
const PORT = process.env.P || 9337;
const HOST = process.env.H || '127.0.0.1:5199';
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return m.result && m.result.result ? m.result.result.value : undefined;
  };
  await send('Page.enable');
  await send('Page.navigate', { url: 'http://' + HOST + '/' });
  const ok = (n, c, extra) => console.log((c ? '  ok  ' : '  FAIL') + '  ' + n + (extra ? '   ' + extra : ''));
  let heads = [];
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1000));
    await ev("(function(){['知道了','开始用','我已阅读并同意','知道了，开始用'].forEach(function(t){[].slice.call(document.querySelectorAll('button')).forEach(function(b){if(b.textContent.trim()===t)b.click()})});return 1})()");
    heads = await ev("(function(){return [].slice.call(document.querySelectorAll('#pools .pool-h')).map(function(h){return h.textContent.replace(/\\s+/g,' ').trim()})})()");
    if (heads && heads.length >= 4 && !/③ A\+D0/.test(heads.join('|'))) break;
  }
  const num = s => { const m = String(s).match(/A\+[A-E](\d+)/); return m ? +m[1] : -1; };
  console.log('  四列: ' + heads.join('  |  '));
  ok('四列都在', heads.length >= 4, 'n=' + heads.length);
  ok('A+B 有票', num(heads[0]) > 0, heads[0]);
  ok('A+C 有票', num(heads[1]) > 0, heads[1]);
  ok('A+D 有票（本次要修的就是它）', num(heads[2]) > 0, heads[2]);
  ok('A+E 有票', num(heads[3]) > 0, heads[3]);
  const rows = await ev("(function(){var p=document.querySelectorAll('#pools .pool')[2];return p?p.querySelectorAll('.prow').length:-1})()");
  ok('A+D 列里有行', rows > 0, 'rows=' + rows);
  const txt = await ev("(function(){var p=document.querySelectorAll('#pools .pool')[2];return p?p.textContent.replace(/\\s+/g,' ').slice(0,80):''})()");
  console.log('  A+D 首屏: ' + txt);
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('tools/_ad_exe.png', Buffer.from(s.result.data, 'base64'));
  console.log('  截图: tools/_ad_exe.png');
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
