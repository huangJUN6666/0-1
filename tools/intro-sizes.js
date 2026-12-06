/* 启动页在几种窗口尺寸下的样子：node tools/intro-sizes.js
 * 目的：小窗口（1366×640 / 1024×640）下品牌区不溢出、进度条不压边 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9401;
const HOST = process.env.H || '127.0.0.1:5199';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

const SIZES = [
  [1920, 1080], [1600, 900], [1440, 900], [1366, 768], [1366, 640], [1024, 640]
];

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
  const OUT = path.join(__dirname, '..', 'preview');
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const bad = [];

  for (const [w, h] of SIZES) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: w, height: h, deviceScaleFactor: 1, mobile: false
    });
    await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
    await sleep(1500);

    const st = JSON.parse(await ev(`JSON.stringify((()=>{
      const st = document.getElementById('introStage');
      const f  = document.querySelector('.intro-foot');
      const tr = document.querySelector('.intro-track');
      if(!st) return {gone:true};
      const r = st.getBoundingClientRect(), fr = f.getBoundingClientRect(), trr = tr.getBoundingClientRect();
      return {
        stage:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)],
        track:Math.round(trr.width),
        footH:Math.round(fr.height),
        /* 品牌区必须完整落在视口里，且不能压到底部工具条 */
        outTop: r.top < 0, outBottom: r.bottom > innerHeight,
        clash: r.bottom > fr.top,
        vw: innerWidth, vh: innerHeight
      };
    })())`));

    const tag = w + 'x' + h;
    if (st.gone) { console.log(tag, '片头已结束（跳过）'); continue; }
    console.log(tag, JSON.stringify(st));
    if (st.outTop || st.outBottom || st.clash) bad.push(tag);

    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'intro-' + tag + '.png'), Buffer.from(r.result.data, 'base64'));
  }

  await send('Emulation.clearDeviceMetricsOverride');
  console.log(bad.length ? '\n溢出/压边的尺寸：' + bad.join(', ') : '\n各尺寸均未溢出、未压到底部工具条');
  ws.close();
})().catch(e => { console.error(e); process.exit(1); });
