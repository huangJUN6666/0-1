/* 消息面区块特写：把 #dNews 滚到可视区再截 detail 列
 * 用法：node tools/news-shot.js [out.png]
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9402;
const HOST = process.env.H || '127.0.0.1:5199';
const CODE = process.env.CODE || '600259';
const out = process.argv[2] || 'preview/news-block.png';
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
  const send = (method, params) => new Promise(res => {
    const i = ++id; pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async x => {
    const m = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) return 'EXC ' + m.result.exceptionDetails.text;
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.enable');
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(1400);
  await ev("document.getElementById('introSkip') && document.getElementById('introSkip').click()");
  await sleep(900);
  await ev("document.getElementById('discOk') && document.getElementById('discOk').click()");
  await sleep(700);
  await ev("(()=>{const b=document.getElementById('gdClose'); if(b) b.click(); return 1})()");
  for (let i = 0; i < 30; i++) { if ((await ev('UNIVERSE.length')) > 100) break; await sleep(1000); }
  for (let i = 0; i < 20; i++) {
    const got = await ev(`(()=>{const r=document.querySelector('#pools [data-code="${CODE}"]'); if(!r) return false; r.click(); return true})()`);
    if (got) break;
    await sleep(500);
  }
  for (let i = 0; i < 40; i++) {
    if (!(await ev(`!!document.querySelector('#dNews .nw-load')`))) break;
    await sleep(700);
  }
  /* 展开全部，把整块看全 */
  await ev(`(()=>{const b=document.querySelector('#dNews [data-nw="more"]'); if(b) b.click(); return 1})()`);
  await sleep(300);
  /* 把消息面滚到顶部 */
  await ev(`(()=>{const d=document.getElementById('dNews'); const p=document.getElementById('detail');
    p.scrollTop = d.offsetTop - 8; return p.scrollTop})()`);
  await sleep(400);

  const rect = JSON.parse(await ev(`JSON.stringify((()=>{
    const d = document.getElementById('detail').getBoundingClientRect();
    return { x:d.left, y:d.top, width:d.width, height:Math.min(d.height, innerHeight-d.top-6) };
  })())`));

  const r = await send('Page.captureScreenshot', { format: 'png', clip: {
    x: Math.max(0, rect.x), y: Math.max(0, rect.y),
    width: rect.width, height: rect.height, scale: 2
  } });
  const p = path.isAbsolute(out) ? out : path.join(__dirname, '..', out);
  fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
  console.log('已保存 ' + p);
  ws.close();
})().catch(e => { console.error(e); process.exit(1); });
