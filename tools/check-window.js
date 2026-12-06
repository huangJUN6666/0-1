/* 临时验证脚本：连上 0-1 桌面窗口的调试端口，读 localStorage 状态并截图 */
const fs = require('fs');
const http = require('http');

const PORT = process.env.P || 9334;
const OUT = process.argv[2] || '';
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let page = null;
  for (let i = 0; i < 40; i++) {
    const list = await jget('http://127.0.0.1:' + PORT + '/json/list').catch(() => []);
    page = list.find(t => t.type === 'page' && t.url.indexOf('127.0.0.1:5173') > 0);
    if (page) break;
    await sleep(300);
  }
  if (!page) { console.error('找不到窗口'); process.exit(1); }
  console.log('窗口:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  await new Promise(r => { ws.onopen = r; });
  const send = (method, params) => new Promise(r => {
    const i = ++id; pending.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });

  /* 改了 index.html 之后必须硬刷新，否则截图还是旧 DOM */
  if (process.env.RELOAD === '1') {
    await send('Page.enable', {});
    await send('Page.reload', { ignoreCache: true });
    await sleep(2600);
    await send('Runtime.evaluate', { expression: "localStorage.removeItem('alpha.guided')", returnByValue: true });
  }

  if (process.env.CLICK === '1') {
    await send('Runtime.evaluate', { expression: "(function(){var b=document.getElementById('discOk'); if(b) b.click(); return !!b;})()", returnByValue: true });
    await sleep(1200);
  }
  if (process.env.GUIDE === '1') {
    await send('Runtime.evaluate', {
      expression: "(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0;})[0]; if(b) b.click(); return !!b;})()",
      returnByValue: true
    });
    await sleep(900);
  }

  if (process.env.VIEW) {
    await send('Runtime.evaluate', {
      expression: "(function(){try{setView(" + JSON.stringify(process.env.VIEW) + ");return 'ok';}catch(e){return String(e);}})()",
      returnByValue: true
    });
    await sleep(2500);
  }

  const ev = await send('Runtime.evaluate', {
    expression: `JSON.stringify({
      keys: Object.keys(localStorage),
      watch: JSON.parse(localStorage.getItem('alpha.watch')||'[]').length,
      pool: JSON.parse(localStorage.getItem('alpha.pool')||'[]').length,
      conds: (JSON.parse(localStorage.getItem('alpha.strategy')||'{}').conds||[]).length,
      dsType: (JSON.parse(localStorage.getItem('alpha.datasource')||'{}').type||''),
      results: (document.querySelectorAll('#tbody tr').length),
      disc: !!document.getElementById('disc'),
      err: (window.__err||'')
    })`,
    returnByValue: true
  });
  console.log('状态:', ev.result && ev.result.result && ev.result.result.value);

  if (OUT) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
    console.log('截图:', OUT);
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
