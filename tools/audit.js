/* 运行期体检：跑遍所有视图，收集 console 报错、未捕获异常、DOM 异常
 * 用法：node tools/audit.js
 */
const http = require('http');
const PORT = process.env.P || 9334;
const HOST = process.env.H || '127.0.0.1:5173';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  const errors = [], warns = [], logs = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push('EXC  ' + (d.exception && (d.exception.description || d.exception.value) || d.text));
    } else if (m.method === 'Runtime.consoleAPICalled') {
      const t = m.params.type;
      const txt = (m.params.args || []).map(a => a.value !== undefined ? a.value : (a.description || a.type)).join(' ');
      if (t === 'error') errors.push('ERR  ' + txt);
      else if (t === 'warning') warns.push('WARN ' + txt);
      else logs.push(t + ' ' + txt);
    } else if (m.method === 'Log.entryAdded') {
      const en = m.params.entry;
      if (en.level === 'error') errors.push('LOG  ' + en.text + ' ' + (en.url || ''));
      else if (en.level === 'warning') warns.push('LOG  ' + en.text);
    }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params) => new Promise(res => {
    const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async x => {
    const m = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) return 'EXC:' + m.result.exceptionDetails.text;
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  await send('Page.navigate', { url: 'http://' + HOST + '/?audit=' + Date.now() });
  await sleep(6500);
  await ev("document.getElementById('discOk') && document.getElementById('discOk').click()");
  await ev("(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('知道了')>=0})[0];if(b)b.click();})()");
  await sleep(1500);

  const views = ['screen', 'market', 'watch', 'ladder', 'concept', 'industry',
                 'monitor', 'sprite', 'review', 'factor', 'history', 'pool', 'backtest'];
  for (const v of views) {
    const before = errors.length;
    await ev("try{setView('" + v + "')}catch(e){window.__auditErr='" + v + ":'+e.message}");
    await sleep(1800);
    const e2 = errors.length - before;
    console.log((e2 ? '✗ ' : '· ') + v.padEnd(9) + (e2 ? ' 新增 ' + e2 + ' 条报错' : ' ok'));
  }

  /* 设置页各分区 */
  for (const s of ['data', 'ai', 'net', 'filter', 'display', 'profile', 'about']) {
    const before = errors.length;
    await ev("try{openSettings('" + s + "')}catch(e){window.__auditErr='set-" + s + ":'+e.message}");
    await sleep(900);
    console.log((errors.length > before ? '✗ ' : '· ') + ('set:' + s).padEnd(13) + (errors.length > before ? ' 报错' : ' ok'));
  }
  await ev("try{closeSettings()}catch(e){}");

  /* DOM 体检 */
  const dom = await ev(`JSON.stringify((function(){
    var ids = {}, dup = [];
    [].forEach.call(document.querySelectorAll('[id]'), function(e){
      if(ids[e.id]) { if(dup.indexOf(e.id)<0) dup.push(e.id); } else ids[e.id]=1;
    });
    var emptyBtns = [].filter.call(document.querySelectorAll('button'), function(b){
      return !b.textContent.trim() && !b.getAttribute('title') && !b.getAttribute('aria-label');
    }).length;
    var noAlt = [].filter.call(document.querySelectorAll('img'), function(i){ return !i.alt; }).length;
    var imgs = document.querySelectorAll('img').length;
    return { dupIds: dup, emptyBtns: emptyBtns, imgs: imgs, noAlt: noAlt,
             auditErr: window.__auditErr || '', views: document.querySelectorAll('.main-col > [data-view]').length };
  })())`);

  console.log('\n--- DOM ---\n' + dom);
  console.log('\n--- 错误 ' + errors.length + ' 条 ---');
  const uniq = [...new Set(errors)];
  uniq.slice(0, 40).forEach(e => console.log('  ' + e.slice(0, 220)));
  if (warns.length) {
    console.log('\n--- 警告 ' + warns.length + ' 条（去重前 12）---');
    [...new Set(warns)].slice(0, 12).forEach(e => console.log('  ' + e.slice(0, 180)));
  }
  process.exit(0);
})().catch(e => { console.error('audit 失败:', e.message); process.exit(1); });
