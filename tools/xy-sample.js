/* 生成固定抽样：把当前全市场按代码排序后等距取 240 只，写进 tools/xy-sample.json。
 * 为什么要固定：UNIVERSE 长度每次拉数会变（新股/停牌/过滤），step 一变，
 * 等距抽样抽到的就是另一批票 —— 两次跑的相关系数根本不可比。
 * 固定下来之后，调权重、改断法，看到的差异才是真差异。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const P = process.env.P || '9337';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + P + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('5190') > 0) || list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description || r.result.exceptionDetails.text);
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Page.reload', { ignoreCache: true });
  await sleep(2600);
  await ev('(function(){try{var i=document.getElementById("intro");if(i)i.remove();var d=document.getElementById("disc");if(d)d.remove();document.documentElement.classList.remove("locked");return 1}catch(e){return e.message}})()');
  await ev('applySource({type:"sina",limit:6000}, true).catch(e=>"ERR "+e.message)');
  await sleep(1800);

  const out = await ev(`(function(){
    var N = 240;
    var all = UNIVERSE.slice().sort(function(a,b){ return a.code < b.code ? -1 : 1; });
    var step = Math.floor(all.length / N) || 1;
    var pick = []; for(var i = 0; i < all.length && pick.length < N; i += step) pick.push(all[i].code);
    return JSON.stringify({ at: xyDateKey(xyNow()), universe: all.length, step: step, codes: pick });
  })()`);
  const o = JSON.parse(out);
  fs.writeFileSync(path.join(__dirname, 'xy-sample.json'), JSON.stringify(o, null, 1));
  console.log('写入 tools/xy-sample.json：全市场 ' + o.universe + ' 只，step ' + o.step + '，抽 ' + o.codes.length + ' 只');
  console.log('前 8 只：' + o.codes.slice(0, 8).join(' '));
  console.log('后 4 只：' + o.codes.slice(-4).join(' '));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
