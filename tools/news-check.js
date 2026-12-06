/* 详情页「消息面」校验：node tools/news-check.js
 * 断言：板块识别、三路聚合、7 天过滤、情绪打标、切组、展开、刷新、0 异常
 * 截图：SHOT=1 → preview/news-*.png
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9402;
const HOST = process.env.H || '127.0.0.1:5199';
const CODE = process.env.CODE || '600259';
const SHOT = !!process.env.SHOT;
const OUT = path.join(__dirname, '..', 'preview');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, { agent: false }, r => {
    let b = ''; r.on('data', c => b += c);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map(); const errs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errs.push('EXC ' + ((d.exception && d.exception.description) || d.text));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errs.push('ERR ' + m.params.args.map(a => a.value || a.description || '').join(' '));
    }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 20000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async x => {
    const m = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) return 'EXC ' + m.result.exceptionDetails.text;
    return m.result && m.result.result ? m.result.result.value : undefined;
  };
  const shot = async name => {
    if (!SHOT) return;
    const r = await send('Page.captureScreenshot', { format: 'png' }, 25000);
    if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64'));
  };

  const log = [], fails = [];
  const ok = (c, m) => { log.push((c ? '  OK   ' : '  FAIL ') + m); if (!c) fails.push(m); };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(1400);
  await ev("document.getElementById('introSkip') && document.getElementById('introSkip').click()");
  await sleep(900);
  await ev("document.getElementById('discOk') && document.getElementById('discOk').click()");
  await sleep(700);
  await ev("(()=>{const b=document.getElementById('gdClose'); if(b) b.click(); return 1})()");

  /* 等行情到位 */
  for (let i = 0; i < 30; i++) {
    if ((await ev('UNIVERSE.length')) > 100) break;
    await sleep(1000);
  }
  const n = await ev('UNIVERSE.length');
  ok(n > 100, '行情已到位（UNIVERSE ' + n + ' 只）');

  /* 走真实路径：点四列分池里的第一行（分池不受策略条件限制，一定有票） */
  let picked = '';
  for (let i = 0; i < 20; i++) {
    picked = await ev(`(()=>{
      const rows = [...document.querySelectorAll('#pools [data-code]')];
      const r = rows.find(x=>x.dataset.code === '${CODE}') || rows[0];
      if(!r) return '';
      const code = r.dataset.code;
      r.click();
      return code;
    })()`);
    if (picked) break;
    await sleep(500);
  }
  ok(!!picked, '点到一只票（' + picked + '）');

  /* 等消息面拉完（loading 消失） */
  let st = null;
  for (let i = 0; i < 40; i++) {
    st = JSON.parse(await ev(`JSON.stringify((()=>{
      const box = document.getElementById('dNews');
      if(!box) return {none:true};
      return {
        load: !!box.querySelector('.nw-load'),
        text: box.textContent.slice(0, 300),
        items: box.querySelectorAll('.nw-item').length,
        tabs: [...box.querySelectorAll('[data-nwt]')].map(b=>b.textContent.trim()),
        up: (box.querySelector('.nw-c.up')||{}).textContent||'',
        down: (box.querySelector('.nw-c.down')||{}).textContent||'',
        mid: (box.querySelector('.nw-c')||{}).textContent||'',
        range: (box.querySelector('.nw-empty')||{}).textContent||'',
        more: (box.querySelector('.nw-more')||{}).textContent||''
      };
    })())`));
    if (!st.none && !st.load) break;
    await sleep(700);
  }
  console.log('面板状态', JSON.stringify(st).slice(0, 400));

  ok(!st.none, '详情面板里有消息面区块');
  ok(!st.load, '搜索已完成（不再是 loading）');
  ok(/搜索范围/.test(st.range), '列出了搜索范围：' + st.range.slice(0, 60));
  ok(st.items >= 1, '至少渲染出 ' + st.items + ' 条');
  ok(/利好/.test(st.up) && /利空/.test(st.down), '情绪汇总有数：' + st.up + ' / ' + st.down);
  ok(st.tabs.length === 4, '四个分组页签：' + st.tabs.join(' | '));

  /* 条目结构：日期 / 标题 / 来源 / 情绪标签，且都在 7 天内 */
  const detail = JSON.parse(await ev(`JSON.stringify((()=>{
    const box = document.getElementById('dNews');
    const rows = [...box.querySelectorAll('.nw-item')];
    return rows.map(a=>({
      d: (a.querySelector('.nw-d')||{}).textContent||'',
      t: (a.querySelector('.nw-t')||{}).textContent||'',
      s: (a.querySelector('.nw-s')||{}).textContent||'',
      g: (a.querySelector('.nw-grp')||{}).textContent||'',
      tag: (a.querySelector('.nw-tag')||{}).textContent||'',
      href: a.getAttribute('href')||''
    }));
  })())`));
  ok(detail.every(x => /^\d\d-\d\d$/.test(x.d)), '每条都有 MM-DD 日期');
  ok(detail.every(x => x.t.length > 4), '每条都有标题');
  ok(detail.every(x => ['利好', '利空', '中性'].indexOf(x.tag) >= 0), '每条都打了情绪标签');
  ok(detail.every(x => x.g === '个股' || x.g === '板块' || x.g === '政策'), '每条都标了归属组');
  ok(detail.filter(x => /^https?:/.test(x.href)).length === detail.length, '每条都有原文链接');
  const today = new Date();
  const cutoff = new Date(today.getTime() - 8 * 86400000);
  const tooOld = detail.filter(x => {
    const [mm, dd] = x.d.split('-').map(Number);
    const d = new Date(today.getFullYear(), mm - 1, dd);
    return d < cutoff;
  });
  ok(tooOld.length === 0, '没有 7 天以外的旧闻' + (tooOld.length ? '：' + tooOld.map(x => x.d).join(',') : ''));
  await shot('news-01-detail.png');

  /* 切到「板块」组 */
  await ev(`(()=>{const b=[...document.querySelectorAll('#dNews [data-nwt]')].find(x=>x.dataset.nwt==='sector'); b.click(); return 1})()`);
  await sleep(300);
  const sec = JSON.parse(await ev(`JSON.stringify((()=>{
    const box=document.getElementById('dNews');
    return { on: [...box.querySelectorAll('[data-nwt]')].filter(b=>b.classList.contains('on')).map(b=>b.dataset.nwt),
             n: box.querySelectorAll('.nw-item').length,
             grp: [...box.querySelectorAll('.nw-grp')].map(e=>e.textContent) };
  })())`));
  ok(sec.on[0] === 'sector', '点「板块」页签后选中态正确');
  ok(sec.n > 0, '板块组有 ' + sec.n + ' 条');
  /* 切到某组后不再重复标组名，所以这一格里不该出现「个股」 */
  ok(sec.grp.indexOf('个股') < 0, '分组视图里不再重复标注组名');

  /* 展开全部 */
  await ev(`(()=>{const b=document.querySelector('#dNews [data-nw="more"]'); if(b) b.click(); return 1})()`);
  await sleep(300);
  const exp = JSON.parse(await ev(`JSON.stringify((()=>{
    const box=document.getElementById('dNews');
    return { n: box.querySelectorAll('.nw-item').length,
             label: (box.querySelector('.nw-more')||{}).textContent||'' };
  })())`));
  ok(exp.n >= sec.n, '展开后条目变多（' + sec.n + ' → ' + exp.n + '）');

  /* 刷新：必须真的重新打接口（缓存时间戳要往前走），而不是把上一批又画一遍 */
  const at1 = await ev(`(NWS.cache[state.selected]||{}).at || 0`);
  await ev(`(()=>{const b=document.querySelector('#dNews [data-nw="refresh"]'); b.click(); return 1})()`);
  /* 轮询抓加载态：接口快的时候固定 sleep 会直接错过 */
  let reloading = false;
  for (let i = 0; i < 30; i++) {
    if (await ev(`!!document.querySelector('#dNews .nw-load')`)) { reloading = true; break; }
    await sleep(50);
  }
  for (let i = 0; i < 30; i++) {
    if (!(await ev(`!!document.querySelector('#dNews .nw-load')`))) break;
    await sleep(700);
  }
  const at2 = await ev(`(NWS.cache[state.selected]||{}).at || 0`);
  ok(reloading === true, '点「刷新」先进入加载态');
  ok(at2 > at1, '刷新真的重新拉了接口（缓存时间戳 ' + at1 + ' → ' + at2 + '）');
  ok((await ev(`document.querySelectorAll('#dNews .nw-item').length`)) >= 1, '刷新后重新有数据');

  /* 切到另一只票，应该换一套数据 */
  const other = await ev('(()=>{'
    + 'const rows=[...document.querySelectorAll("#pools [data-code]")].filter(x=>x.dataset.code!=="' + picked + '");'
    + 'if(!rows.length) return "";'
    + 'const r=rows[Math.min(3,rows.length-1)]; const code=r.dataset.code; r.click(); return code;'
    + '})()');
  for (let i = 0; i < 30; i++) {
    if (!(await ev(`!!document.querySelector('#dNews .nw-load')`))) break;
    await sleep(700);
  }
  const otherTxt = await ev(`(document.getElementById('dNews')||{}).textContent.slice(0,160)`);
  const otherCode = await ev(`state.selected`);
  ok(other !== picked && otherCode === other, '换到另一只票（' + picked + ' → ' + other + '）');
  ok(/搜索范围/.test(String(otherTxt)), '换票后重新搜出了结果');
  await shot('news-02-other.png');

  const pageErrs = errs.filter(x => !/chrome-extension:|net::ERR|favicon/i.test(x));
  ok(pageErrs.length === 0, '页面无 JS 异常' + (pageErrs.length ? '：\n      ' + pageErrs.slice(0, 3).join('\n      ') : ''));

  console.log('\n' + log.join('\n'));
  console.log('\n' + (fails.length ? 'FAILED ' + fails.length : 'ALL PASS'));
  ws.close();
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error('崩溃：', e); process.exit(2); });
