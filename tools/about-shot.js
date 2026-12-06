/* 「关于」面板截图：node tools/about-shot.js [out.png]
 * 顺带核对版本号是否由 APP_VER 注入、新写的导航说明有没有被截断 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9401;
const HOST = process.env.H || '127.0.0.1:5199';
const out = process.argv[2] || 'preview/about.png';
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
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() + '#settings=about' });
  await sleep(1300);
  await ev("document.getElementById('introSkip') && document.getElementById('introSkip').click()");
  await sleep(900);
  await ev("document.getElementById('discOk') && document.getElementById('discOk').click()");
  await sleep(800);
  await ev("(()=>{ const b=document.getElementById('gdClose'); if(b) b.click(); return 1 })()");
  await sleep(400);
  /* 打开设置 → 关于 */
  await ev("(()=>{ const b=document.getElementById('btnSettings'); if(b) b.click(); return 1 })()");
  await sleep(500);
  await ev("(()=>{ const b=document.querySelector('[data-sec=\"about\"]'); if(b) b.click(); return 1 })()");
  await sleep(500);

  /* 关于正文：看有没有溢出 / 被裁 */
  console.log(await ev(`JSON.stringify((()=>{
    const v1 = document.getElementById('aboutVer'), v2 = document.getElementById('aboutVer2');
    const pane = document.querySelector('.set-pane[data-sec="about"]') || document.querySelector('.set-body');
    const ps = pane ? [...pane.querySelectorAll('p.intro')] : [];
    const last = ps[ps.length - 1];
    return {
      v1: v1 && v1.textContent, v2: v2 && v2.textContent,
      paras: ps.length,
      navText: last ? last.textContent.replace(/\\s+/g,' ').trim().slice(0,120) : null,
      navLines: last ? Math.round(last.getBoundingClientRect().height / 21) : null,
      overflow: pane ? pane.scrollWidth - pane.clientWidth : null
    };
  })())`));

  const r = await send('Page.captureScreenshot', { format: 'png' });
  const p = path.isAbsolute(out) ? out : path.join(__dirname, '..', out);
  fs.writeFileSync(p, Buffer.from(r.result.data, 'base64'));
  console.log('已保存 ' + p);
  ws.close();
})().catch(e => { console.error(e); process.exit(1); });
