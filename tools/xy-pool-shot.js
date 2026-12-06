/* 验证「测算范围」新增 B+2 池 + 横向滑动
 * 用法：H=5173 node tools/xy-pool-shot.js out.png
 */
const fs = require('fs');
const http = require('http');
const PORT = process.env.P || 9334;
const OUT = process.argv[2] || 'xy-pool.png';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '5173') > 0);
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
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, 30000);
    if (m.error) throw new Error('CDP: ' + JSON.stringify(m.error));
    const ex = m.result && m.result.exceptionDetails;
    if (ex) throw new Error('页面异常: ' + (ex.exception && ex.exception.description || ex.text));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Page.enable', {}, 5000);
  await send('Runtime.enable', {}, 5000);

  /* 三层遮挡 */
  await ev(`(function(){var i=document.getElementById('intro');if(i)i.remove();
    var d=document.getElementById('discOk');if(d)d.click();return 1})()`);
  await sleep(900);
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0})[0];if(b)b.click();return !!b})()`);
  await sleep(600);
  await ev(`(function(){[].slice.call(document.querySelectorAll('.mask,#mask,.gd-mask')).forEach(function(x){x.style.display='none'});return 1})()`);

  await ev(`(function(){try{setView('screen')}catch(e){} return 1})()`);
  await sleep(1600);

  /* 等行情就位（B+2 要成交额 / 涨幅 / 量比） */
  for (let i = 0; i < 20; i++) {
    const n = await ev(`(typeof UNIVERSE!=='undefined')?UNIVERSE.length:0`);
    if (n > 1000) { console.log('UNIVERSE =', n); break; }
    await sleep(1500);
  }

  await ev(`(function(){var b=document.getElementById('xyBtn');if(b&&!b.classList.contains('on'))b.click();return 1})()`);
  await sleep(2500);

  console.log('--- 改前 #xyPick ---');
  console.log(await ev(`(document.querySelector('#xyPick')||{}).innerText||''`));

  /* 横向滑动：内容宽 vs 容器宽 */
  console.log('--- 滚动条 ---');
  console.log(await ev(`(function(){
    var p=document.querySelector('#xyPick'); if(!p) return 'no #xyPick';
    var cs=getComputedStyle(p);
    return JSON.stringify({
      wrap: cs.flexWrap, overflowX: cs.overflowX,
      clientW: Math.round(p.clientWidth), scrollW: Math.round(p.scrollWidth),
      canScroll: p.scrollWidth > p.clientWidth + 2,
      chips: p.querySelectorAll('.xy-chip').length
    });
  })()`));

  /* 点 B+2 */
  await ev(`(function(){var b=document.querySelector('[data-xyp="5"]');if(b)b.click();return !!b})()`);
  await sleep(1500);

  /* 等 ensureB2 拉完日K（最多 40 秒） */
  for (let i = 0; i < 20; i++) {
    const r = await ev(`(function(){try{return JSON.stringify({ready:B2.ready,busy:B2.busy,n:XY.rows.length,all:XY.all,msg:XY.msg})}catch(e){return 'err:'+e.message}})()`);
    console.log('  poll', r);
    const o = JSON.parse(r);
    if (o.ready && !o.busy && o.n > 0) break;
    await sleep(2000);
  }

  console.log('--- 点 B+2 之后 ---');
  console.log(await ev(`(function(){
    var p=document.querySelector('#xyPick');
    var rows=[].slice.call(document.querySelectorAll('.xy-row'));
    return JSON.stringify({
      pick: p ? p.innerText.replace(/\\n/g,' ') : '',
      onChip: (document.querySelector('.xy-chip.on')||{}).textContent||'',
      rows: rows.length,
      all: (typeof XY!=='undefined')?XY.all:null,
      pool: (typeof XY!=='undefined')?XY.pool:null,
      msg: (typeof XY!=='undefined')?XY.msg:'',
      first: rows[0] ? rows[0].innerText.replace(/\\n/g,' | ') : ''
    });
  })()`));

  /* 把面板滚到顶再截图 */
  await ev(`(function(){var p=document.querySelector('#xyPick');if(p)p.scrollLeft=0;return 1})()`);
  await sleep(300);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log('截图:', OUT);
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
