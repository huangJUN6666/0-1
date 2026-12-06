/* 启动视频探测：看 video 元素有没有真的播起来 */
const http = require('http');
const fs = require('fs');
const PORT = process.env.P || 9334;
const H = process.env.H || '127.0.0.1:5181';
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(H) > 0);
  if (!page) throw new Error('找不到页面: ' + list.map(t => t.url).join(' | '));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 12000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const evalJs = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) return 'EXC: ' + JSON.stringify(m.result.exceptionDetails.text);
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  const probe = `JSON.stringify({
    introExists: !!document.getElementById('intro'),
    introHidden: document.getElementById('intro') ? document.getElementById('intro').hidden : null,
    introDisplay: document.getElementById('intro') ? getComputedStyle(document.getElementById('intro')).display : null,
    vw: (document.getElementById('introVideo')||{}).videoWidth||0,
    vh: (document.getElementById('introVideo')||{}).videoHeight||0,
    curTime: (document.getElementById('introVideo')||{}).currentTime||0,
    duration: (document.getElementById('introVideo')||{}).duration||0,
    paused: (document.getElementById('introVideo')||{}).paused,
    muted: (document.getElementById('introVideo')||{}).muted,
    readyState: (document.getElementById('introVideo')||{}).readyState,
    error: (document.getElementById('introVideo')||{}).error ? (document.getElementById('introVideo').error.code+' '+document.getElementById('introVideo').error.message) : null,
    src: (document.getElementById('introVideo')||{}).currentSrc||'',
    barW: document.getElementById('introBar') ? document.getElementById('introBar').style.width : '',
    discExists: !!document.getElementById('disc'),
    skipBtn: !!document.getElementById('introSkip')
  })`;

  for (let i = 0; i < 8; i++) {
    await sleep(1000);
    console.log('T+' + (i + 1) + 's', await evalJs(probe));
  }

  /* 截图当前画面 */
  try {
    await send('Page.bringToFront', {}, 3000);
    const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
    fs.writeFileSync(process.env.OUT || 'intro.png', Buffer.from(shot.result.data, 'base64'));
    console.log('截图:', process.env.OUT || 'intro.png');
  } catch (e) { console.log('截图失败:', e.message); }

  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
