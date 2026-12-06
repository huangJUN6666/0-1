/* 侧边栏在不同窗口高度下会不会溢出（分段标题占了额外高度）
 * 用法：node tools/rail-fit.js
 */
const http = require('http');
const PORT = process.env.P || 9334;
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  const sizes = [[1920, 1080], [1600, 1000], [1440, 900], [1366, 768], [1280, 720], [1366, 640]];
  for (const [w, h] of sizes) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const r = await ev(`(function(){
      var nav=document.getElementById('viewNav');
      var last=nav.lastElementChild.getBoundingClientRect();
      var foot=document.querySelector('.rail-foot').getBoundingClientRect();
      return JSON.stringify({
        navScroll: nav.scrollHeight, navClient: nav.clientHeight,
        overflow: nav.scrollHeight > nav.clientHeight + 1,
        lastBottom: Math.round(last.bottom), footTop: Math.round(foot.top),
        overlap: last.bottom > foot.top
      });
    })()`);
    const o = JSON.parse(r);
    console.log((w + '×' + h).padEnd(11)
      + ' nav ' + String(o.navScroll).padStart(4) + '/' + String(o.navClient).padStart(4)
      + '  溢出:' + (o.overflow ? '是' : '否')
      + '  末项底 ' + o.lastBottom + '  齿轮顶 ' + o.footTop
      + (o.overlap ? '  ⚠ 压到齿轮' : ''));
  }
  await send('Emulation.clearDeviceMetricsOverride');
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
