/* 玄学面板截图 + 结构断言：清掉三层遮挡 → 进选股页 → 开玄学 → 抓 DOM + 拍照
 * 用法：node tools/xy-shot.js out.png [liu|zhou|mei]
 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const OUT = process.argv[2] || 'xy.png';
const SYS = process.argv[3] || 'liu';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5174') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 20000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method: method, params: params || {} }));
  });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.error) throw new Error('CDP: ' + JSON.stringify(m.error));
    const ex = m.result && m.result.exceptionDetails;
    if (ex) throw new Error('页面异常: ' + (ex.exception && ex.exception.description || ex.text));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.enable', {}, 5000);
  await send('Runtime.enable', {}, 5000);
  await send('Page.bringToFront', {}, 3000).catch(() => {});

  /* 三层遮挡：启动视频 / 免责声明 / 新手引导 */
  await ev(`(function(){var i=document.getElementById('intro');if(i)i.remove();
    var d=document.getElementById('discOk');if(d)d.click();return 1})()`);
  await sleep(900);
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0})[0];if(b)b.click();return !!b})()`);
  await sleep(600);
  await ev(`(function(){[].slice.call(document.querySelectorAll('.mask,#mask,.gd-mask')).forEach(function(x){x.style.display='none'});return 1})()`);

  /* 进选股页 */
  await ev(`(function(){try{setView('screen')}catch(e){} return 1})()`);
  await sleep(1500);

  /* 开玄学 */
  await ev(`(function(){var b=document.getElementById('xyBtn');if(b&&!b.classList.contains('on'))b.click();return 1})()`);
  await sleep(2200);

  /* 切体系 */
  await ev(`(function(){var b=document.querySelector('[data-xysys="` + SYS + `"]');if(b)b.click();return 1})()`);
  await sleep(1600);

  /* DETAIL=1 时点第一行进详情 */
  if (process.env.DETAIL === '1') {
    await ev(`(function(){var r=document.querySelector('.xy-row');if(r)r.click();return 1})()`);
    await sleep(1400);
    console.log('详情取数行:', await ev(`(function(){
      var fs=[].slice.call(document.querySelectorAll('#xyBody .xy-fac .f'));
      var t=fs.filter(function(x){return x.textContent.indexOf('取数')>=0})[0];
      return t ? t.textContent : '(未找到)';
    })()`));
  }

  const dump = await ev(`(function(){
    var q=function(s){return document.querySelector(s)};
    var x=q('#xy');
    var sz=q('#xySz'), pick=q('#xyPick'), body=q('#xyBody');
    var rows=[].slice.call(document.querySelectorAll('.xy-row'));
    var g=function(e){if(!e)return null;var r=e.getBoundingClientRect();return {w:Math.round(r.width),h:Math.round(r.height)}};
    return JSON.stringify({
      visible: !!x && !x.hidden,
      box: g(x),
      title: (q('#xyTitle')||{}).textContent||'',
      sub: (q('#xySub')||{}).textContent||'',
      sz: (sz||{}).innerText||'',
      szText: (sz||{}).textContent||'',
      pick: (pick||{}).innerText||'',
      again: !!q('#xyAgain'),
      footer: !!q('.xy-ft'),
      rows: rows.length,
      firstRow: rows[0] ? rows[0].innerText.replace(/\\n/g,' | ') : '',
      bodyH: body ? body.scrollHeight : 0,
      hasHour: /时辰|巳时|午时/.test(x ? x.innerText : ''),
      err: window.__err||''
    });
  })()`);
  console.log(dump);

  await sleep(300);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
