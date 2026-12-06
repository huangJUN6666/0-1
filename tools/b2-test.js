/* 验证策略⑤ B+2：成交额从高往低补位，凑满 30 只（条件二、三锁死） */
const http = require('http');
const fs = require('fs');

const P = process.env.P || '9337';
const OUT = process.env.OUT || 'C:/Users/Administrator/AppData/Local/Temp/b2.png';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5190') > 0) || list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR: ' + r.result.exceptionDetails.text;
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Page.reload', { ignoreCache: true });
  await sleep(2500);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');

  console.log('加载行情…');
  console.log('applySource =', await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)'));
  await sleep(2000);

  const t0 = Date.now();
  for (let i = 0; i < 40; i++) {
    const st = await ev('JSON.stringify({ready:B2.ready,busy:B2.busy,bars:Object.keys(B2.bars).length,fail:B2.fail.size})');
    if (JSON.parse(st).ready && !JSON.parse(st).busy) { console.log('B2 就绪', st, '耗时', ((Date.now()-t0)/1000).toFixed(1)+'s'); break; }
    await sleep(1000);
  }

  console.log('--- 补位校验 ---');
  console.log(await ev(`(function(){
    var ranked = b2Ranked();
    var rankOf = {}; ranked.forEach(function(s,i){ rankOf[s.code] = i + 1; });
    var res = b2Members('');
    var codes = res.map(function(s){return s.code;});

    /* 期望：按成交额顺序，取前 30 个满足条件二三的 */
    var expect = [];
    for(var i=0;i<ranked.length && expect.length<30;i++){
      var s = ranked[i];
      if(!b2Pre(s)) continue;
      var ma = b2Ma(s);
      if(!ma) continue;
      expect.push(s.code);
    }

    var cond2 = res.every(function(s){ return s.chg > 3 && s.volRatio > 1; });
    var cond3 = res.every(function(s){ return s.price > s.ma5 && s.price > s.ma10; });
    var ordered = res.every(function(s,i){ return i===0 || rankOf[codes[i-1]] < rankOf[s.code]; });
    var sameAsExpect = codes.join(',') === expect.join(',');
    var maxRank = res.length ? Math.max.apply(null, codes.map(function(c){return rankOf[c]})) : 0;
    var beyond30 = res.filter(function(s){ return rankOf[s.code] > 30; }).length;

    return JSON.stringify({
      命中数: res.length,
      条件二全部满足: cond2,
      条件三全部满足: cond3,
      按成交额降序: ordered,
      与顺序取前30个合格股一致: sameAsExpect,
      最后一只的成交额排名: maxRank,
      成交额排名30之后的补位股: beyond30,
      明细: res.map(function(s){
        return {排名:rankOf[s.code], code:s.code, name:s.name, 额:+Number(s.amount).toFixed(1),
                涨:s.chg, 量比:s.volRatio, 现价:s.price, ma5:s.ma5, ma10:s.ma10};
      })
    },null,1);
  })()`));

  console.log('--- 布局 ---');
  console.log(await ev(`(function(){
    var box=document.getElementById('pools');
    return JSON.stringify({列数:box.querySelectorAll('.pool').length, 能横滑:box.scrollWidth>box.clientWidth+2,
      页码:document.getElementById('poolPage').textContent});
  })()`));

  await ev('document.getElementById("pools").scrollLeft = 9999');
  await sleep(800);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) { fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64')); console.log('截图:', OUT); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
