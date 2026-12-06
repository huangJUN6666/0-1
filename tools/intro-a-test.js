/* A 版「取消开机视频」验收：
 *   1. 页面里 #intro 一开机就不在（不是播完才没）
 *   2. <html> 上没有 locked（那是片头挡住滚动的标记）
 *   3. 免责声明照常弹（片头跳过不能把 discInit 一起跳掉）
 *   4. 设置 → 显示设置里「启动视频」整行藏掉
 *   5. 普通版（PORT 由 P 指定）行为不变：片头还在
 *
 * 用法：P=9334 H=127.0.0.1:5199 node tools/intro-a-test.js
 */
const http = require('http');

const DP = Number(process.env.P || 9334);
const HOST = process.env.H || '127.0.0.1:5199';

const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const list = await jget('http://127.0.0.1:' + DP + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf(HOST.split(':')[1]) > 0);
  if (!page) throw new Error('没找到目标页面');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (m, p) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p || {} })); });
  const ev = async x => {
    const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    const s = r.result;
    if (s && s.exceptionDetails) return 'THROW: ' + ((s.exceptionDetails.exception && s.exceptionDetails.exception.description) || s.exceptionDetails.text);
    return s && s.result ? s.result.value : undefined;
  };

  /* 干净重载，再从导航完成那一刻就开始查 */
  await send('Page.navigate', { url: 'http://' + HOST + '/' });
  /* 等 load，但不要等太久 —— 片头如果存在，几秒内就该出现 */
  for (let i = 0; i < 40; i++) {
    const rs = await ev('String(document.readyState)');
    if (rs === 'complete') break;
    await sleep(200);
  }

  const out = {};
  out.readyState = await ev('String(document.readyState)');
  out.edition = await ev('String(EDITION)');
  out.dataEd = await ev('String(document.documentElement.getAttribute("data-ed"))');
  out.isA = await ev('String(typeof isA === "function" ? isA() : "no-fn")');
  out.introEl = await ev('String(document.getElementById("intro"))');
  out.locked = await ev('String(document.documentElement.classList.contains("locked"))');
  out.videoEl = await ev('String(document.getElementById("introVideo"))');
  /* 免责声明：片头被跳过时 discInit 必须照常跑 */
  out.discOpen = await ev('String(!!(document.getElementById("disc") && !document.getElementById("disc").hidden))');
  out.discAny = await ev('String(!!document.querySelector(".disc-mask,.disc"))');

  console.log('--- 启动状态 ---');
  Object.keys(out).forEach(k => console.log(('  ' + k).padEnd(14), '=', out[k]));

  /* 关掉可能存在的免责声明，进设置看「启动视频」那一行 */
  for (let i = 0; i < 8; i++) {
    const n = await ev(`(function(){
      var k=0;
      [].slice.call(document.querySelectorAll('button')).forEach(function(b){
        var t=b.textContent||'';
        if(t.indexOf('我已阅读')>=0||t.indexOf('知道了')>=0||t.indexOf('开始用')>=0){b.click();k++}
      });
      var d=document.getElementById('discOk'); if(d){d.click();k++}
      return k;
    })()`);
    if (!n) break;
    await sleep(800);
  }

  const opened = await ev('(function(){var b=document.getElementById("btnSettings");if(!b)return "no-btn";b.click();return "ok"})()');
  await sleep(700);
  await ev('(function(){var b=document.querySelector(\'#setNav [data-sec="ui"]\');if(b)b.click();return 1})()');
  await sleep(600);

  console.log('--- 设置 → 显示设置 ---');
  console.log('  打开设置      =', opened);
  console.log('  #rowIntro     =', await ev('String(!!document.getElementById("rowIntro"))'));
  console.log('  rowIntro 可见 =', await ev('(function(){var e=document.getElementById("rowIntro");if(!e)return "none-el";var s=getComputedStyle(e);return s.display+" / offsetParent="+(e.offsetParent?"yes":"null")})()'));
  console.log('  #segIntro     =', await ev('String(!!document.getElementById("segIntro"))'));

  const s = await send('Page.captureScreenshot', { format: 'png' }, 20000);
  require('fs').writeFileSync('tools/_intro-a.png', Buffer.from(s.result.data, 'base64'));
  console.log('截图 tools/_intro-a.png');
  process.exit(0);
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
