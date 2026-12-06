/* 播放中截图：重载页面，等到指定时刻抓图 */
const http = require('http');
const fs = require('fs');
const PORT = process.env.P || 9336;
const H = process.env.H || '127.0.0.1:5181';
const AT = Number(process.env.AT || 2500);   /* 起播后多少毫秒截图 */
const OUT = process.env.OUT || 'intro-shot.png';
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(H) > 0);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pend.delete(i); rej(new Error(m + ' 超时')); }, ms || 20000);
    pend.set(i, m2 => { clearTimeout(t); res(m2); });
    ws.send(JSON.stringify({ id: i, method: m, params: p || {} }));
  });

  await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 940, deviceScaleFactor: 1, mobile: false });
  await send('Page.reload', { ignoreCache: true });
  await sleep(AT);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
