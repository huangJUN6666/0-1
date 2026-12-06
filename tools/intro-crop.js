/* 启动页中央区域放大截图：node tools/intro-crop.js [out.png] [waitMs]
 * 用来看品牌区在真实像素下是否清晰（整屏图缩到 1080 宽后细节会糊掉，判断不了） */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9401;
const HOST = process.env.H || '127.0.0.1:5199';
const out = process.argv[2] || 'preview/intro-zoom.png';
const wait = +(process.argv[3] || 2200);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page');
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

  await send('Page.enable');
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(wait);

  const m = await send('Runtime.evaluate', {
    expression: `JSON.stringify({w:innerWidth,h:innerHeight})`, returnByValue: true
  });
  const { w, h } = JSON.parse(m.result.result.value);
  const cw = Math.min(w, 760), ch = Math.min(h, 320);
  const clip = { x: (w - cw) / 2, y: h * 0.5 - ch / 2 - h * 0.02, width: cw, height: ch, scale: 1.6 };

  const r = await send('Page.captureScreenshot', { format: 'png', clip });
  const p = path.isAbsolute(out) ? out : path.join(__dirname, '..', out);
  fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
  console.log('已保存 ' + p + '  clip ' + JSON.stringify(clip));
  ws.close();
})().catch(e => { console.error(e); process.exit(1); });
