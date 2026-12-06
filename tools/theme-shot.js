/* 切主题 + 截图：node tools/theme-shot.js <theme> <out.png> [view] */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const [theme, out, view] = process.argv.slice(2);
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('127.0.0.1:5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 20000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async e => { const m = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); return m.result && m.result.result ? m.result.result.value : undefined; };

  await send('Page.bringToFront', {}, 3000);
  await ev(`(function(){var b=document.getElementById('discOk');if(b)b.click();})()`);
  await sleep(300);
  await ev(`applyTheme(${JSON.stringify(theme)})`);
  if (view) { await ev(`setView(${JSON.stringify(view)})`); await sleep(2600); }
  await sleep(900);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', out, '主题:', theme);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
