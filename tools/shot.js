/* 截图：带超时、bringToFront、出错不挂死 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const OUT = process.argv[2] || 'shot.png';
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '127.0.0.1:5173') > 0);
  if (!page) throw new Error('找不到窗口');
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
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  try { await send('Page.bringToFront', {}, 3000); } catch (e) {}
  /* captureBeyondViewport 会留下视口覆盖，每次拍之前清掉 */
  try { await send('Emulation.clearDeviceMetricsOverride', {}, 3000); } catch (e) {}
  await sleep(400);
  if (process.env.CLICK === '1') { await evalJs("(function(){var b=document.getElementById('discOk');if(b)b.click();return !!b})()"); await sleep(1000); }
  if (process.env.GUIDE === '1') { await evalJs("(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0})[0];if(b)b.click();return !!b})()"); await sleep(700); }
  if (process.env.VIEW) { await evalJs("try{setView(" + JSON.stringify(process.env.VIEW) + ")}catch(e){}"); await sleep(2600); }

  if (process.env.DUMP === '1') {
    console.log('DOM:', await evalJs(`JSON.stringify({
      view: (document.querySelector('.view-market')||{}).className||'',
      kpi: document.querySelectorAll('#mkCards .kpi').length,
      boxes: document.querySelectorAll('.dash-grid .dash-box').length,
      bh: document.querySelectorAll('#mkBreadth .bh i').length,
      bhSum: [].slice.call(document.querySelectorAll('#mkBreadth .bh .b b')).reduce(function(a,x){return a+(+x.textContent||0)},0),
      bhH: [].slice.call(document.querySelectorAll('#mkBreadth .bh i')).map(function(x){return x.getBoundingClientRect().height}),
      radar: !!document.querySelector('#mkRadar svg'),
      lmini: document.querySelectorAll('#mkLadderMini .lmini .r').length,
      up: document.querySelectorAll('#mkUp .lrow').length,
      down: document.querySelectorAll('#mkDown .lrow').length,
      err: (window.__err||'')
    })`));
  }

  if (process.env.FULL === '1') {
    await evalJs("(function(){var s=document.createElement('style');s.id='__full';s.textContent='html,body{height:auto!important;overflow:visible!important}.app,.main,.mk-dash{height:auto!important;overflow:visible!important}';document.head.appendChild(s);return 1})()");
    await sleep(600);
  }

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: process.env.FULL === '1' }, 20000);
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
