/* 按区域截图（带放大）：node tools/crop.js out.png x y w h scale */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const [out, x, y, w, h, scale] = process.argv.slice(2);
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '127.0.0.1:5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, 20000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  await send('Page.bringToFront', {});
  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: +x, y: +y, width: +w, height: +h, scale: +(scale || 2) }
  });
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('已保存 ' + out);
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
