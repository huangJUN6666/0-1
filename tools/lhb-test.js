/* 龙虎榜端到端验证：真页面 + 真接口（/api/* 转到正在跑的服务），
 * 点左侧「龙虎榜」，检查：
 *   ① 导航里有这一项、视图真的切过去；
 *   ② 三源数据落成表格（行数、首行、顶栏统计）；
 *   ③ 没有 JS 异常。
 * 用法：node tools/lhb-test.js   （先 PORT=5299 node server.js 起服务）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const DBG = 9423;
const API_PORT = Number(process.env.API_PORT || 5299);

const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8'
  : p.endsWith('.js') ? 'application/javascript; charset=utf-8'
  : p.endsWith('.json') ? 'application/json; charset=utf-8'
  : p.endsWith('.png') ? 'image/png'
  : p.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname.startsWith('/api/')) {
    const p = http.request({
      host: '127.0.0.1', port: API_PORT, path: u.pathname + u.search, method: 'GET'
    }, r => {
      res.writeHead(r.statusCode, { 'Content-Type': r.headers['content-type'] || 'application/json' });
      r.pipe(res);
    });
    p.on('error', e => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return p.end();
  }
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
  let buf = null;
  try { buf = fs.readFileSync(path.join(ROOT, rel)); } catch (e) {}
  if (!buf) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': mime(rel), 'Cache-Control': 'no-cache' }).end(buf);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cdpConnect() {
  let list = null;
  for (let i = 0; i < 40; i++) {
    try {
      list = await fetch(`http://127.0.0.1:${DBG}/json/list`).then(r => r.json());
      if (list.length) break;
    } catch (e) {}
    await sleep(250);
  }
  if (!list) throw new Error('浏览器调试端口没起来');
  const page = list.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { ok, bad } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? bad(new Error(JSON.stringify(m.error))) : ok(m.result);
    }
  };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  return {
    send: (method, params) => new Promise((ok, bad) => {
      const n = ++id;
      pending.set(n, { ok, bad });
      ws.send(JSON.stringify({ id: n, method, params: params || {} }));
    }),
    close: () => ws.close()
  };
}

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const profile = path.join(os.tmpdir(), 'alpha-lhb-test-' + Date.now());
  spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=' + DBG,
    '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: 'ignore' });

  const c = await cdpConnect();
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "window.__jsErr='';addEventListener('error',e=>{window.__jsErr=e.message});"
  });
  await c.send('Emulation.setDeviceMetricsOverride',
    { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const evalJs = async expr => {
    const r = await c.send('Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true });
    if (r && r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r && r.result ? r.result.value : null;
  };

  const probe = `JSON.stringify((()=>{
    const q=s=>document.querySelector(s);
    const rows=[...document.querySelectorAll('#lhbBody .lhb-row')];
    const v=q('[data-view="lhb"]');
    return {
      nav: !!(q('#viewNav [data-view="lhb"]')),
      navCls: (q('#viewNav [data-view="lhb"]')||{}).className||'',
      scrCls: (q('#viewNav [data-view="screen"]')||{}).className||'',
      navN: document.querySelectorAll('#viewNav button').length,
      view: (typeof VIEW!=='undefined')?VIEW:'',
      viewShown: v? !v.hidden : false,
      date: (q('#lhbDate')||{}).value,
      cards: [...document.querySelectorAll('#lhbCards .mk-card')]
        .map(x=>x.innerText.replace(/\\n/g,' ')),
      n: rows.length,
      first: rows[0]? rows[0].innerText.replace(/\\n/g,' | ') : '',
      cols: rows[0]? getComputedStyle(rows[0]).gridTemplateColumns : '',
      foot: (q('#lhbFoot')||{}).textContent,
      warn: (q('#lhbCards')||{}).innerText ? '' : '',
      jsErr: window.__jsErr||''
    };})())`;

  const seatProbe = `JSON.stringify((()=>{
    const q=s=>document.querySelector(s);
    const d=q('#lhbDrawer');
    return {
      open: d? !d.hidden : false,
      name: (q('#lhbDName')||{}).textContent,
      seats: document.querySelectorAll('#lhbDBody .lhb-seat').length,
      inst: document.querySelectorAll('#lhbDBody .lhb-seat s.inst').length,
      north: document.querySelectorAll('#lhbDBody .lhb-seat s.north').length,
      stats: [...document.querySelectorAll('#lhbDStat .rv-dstat')]
        .map(x=>x.innerText.replace(/\\n/g,' ')),
      foot: (q('#lhbDFoot')||{}).textContent,
      jsErr: window.__jsErr||''
    };})())`;

  await c.send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });
  await sleep(5200);
  const boot = JSON.parse(await evalJs(probe));
  console.log('— 首屏 —');
  console.log(JSON.stringify({ nav: boot.nav, view: boot.view, jsErr: boot.jsErr }, null, 2));

  /* 首次启动会盖一层「许可与来源」，先收掉再截图，否则拍到的是它 */
  await evalJs(`(()=>{document.querySelectorAll('.disc-mask,[role="dialog"]')
    .forEach(x=>{ if(x.id!=='lic') x.hidden=true; }); return 1;})()`);
  await evalJs(`document.querySelector('#viewNav [data-view="lhb"]').click(); 1`);
  await sleep(4200);
  const a = JSON.parse(await evalJs(probe));
  console.log('— 点开龙虎榜 —');
  console.log(JSON.stringify(a, null, 2));

  const OUT = path.join(ROOT, '_lhb');
  fs.mkdirSync(OUT, { recursive: true });
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'shot.png'), Buffer.from(shot.data, 'base64'));

  /* 席位：优先点一只带机构的票（超声电子当天有 1 家机构买入） */
  const hasUltra = await evalJs(`!!document.querySelector('#lhbBody [data-name="超声电子"]')`);
  await evalJs(hasUltra
    ? `document.querySelector('#lhbBody [data-name="超声电子"]').click();1`
    : `document.querySelector('#lhbBody .lhb-row').click();1`);
  await sleep(3000);
  const seat = JSON.parse(await evalJs(seatProbe));
  console.log('— 席位抽屉 —');
  console.log(JSON.stringify(seat, null, 2));
  const shotSeat = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'shot-seat.png'), Buffer.from(shotSeat.data, 'base64'));
  await evalJs(`document.querySelector('#lhbDClose').click();1`);
  await sleep(400);

  /* 往前翻一个交易日：日期要变小，数据要换一批 */
  const beforeDate = a.date;
  await evalJs(`document.querySelector('#lhbPrev').click();1`);
  await sleep(3400);
  const prev = JSON.parse(await evalJs(probe));
  console.log('— 往前翻 —');
  console.log(JSON.stringify({ from: beforeDate, to: prev.date, n: prev.n, jsErr: prev.jsErr }, null, 2));

  /* 手机宽度再来一张：窄屏会砍掉「买入/卖出、成交占比、淘股吧、源」四列 */
  await c.send('Emulation.setDeviceMetricsOverride',
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(900);
  const shot2 = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, 'shot-m.png'), Buffer.from(shot2.data, 'base64'));
  const m = JSON.parse(await evalJs(probe));
  console.log('— 窄屏 —');
  console.log(JSON.stringify({ n: m.n, cols: m.cols, jsErr: m.jsErr }, null, 2));

  /* 手机「全部功能」抽屉：这一格有没有龙虎榜，决定用户找不找得到 */
  const mob = JSON.parse(await evalJs(`JSON.stringify({
    n: document.querySelectorAll('#mobMore .mm-grid button').length,
    items: [...document.querySelectorAll('#mobMore .mm-grid button')]
      .map(b=>b.textContent.trim()).filter(Boolean),
    hasLhb: !!document.querySelector('#mobMore [data-mob="lhb"]')
  })`));
  console.log('— 手机「全部功能」 —');
  console.log(JSON.stringify(mob, null, 2));

  const checks = [
    ['左侧导航有龙虎榜', a.nav === true],
    ['视图切到 lhb', a.view === 'lhb' && a.viewShown === true],
    ['表格有数据', a.n >= 20],
    ['首行含代码和净买额', /\d{6}/.test(a.first) && /亿|万/.test(a.first)],
    ['统计卡 5 张', a.cards.length === 5],
    ['页脚写着上榜家数', /上榜 \d+ 只/.test(a.foot || '')],
    ['席位抽屉打开', seat.open === true],
    ['买卖各五席共 10 行', seat.seats === 10],
    ['认出了机构席位', seat.inst >= 1],
    ['认出了北向席位', seat.north >= 1],
    ['席位统计 4 张卡', seat.stats.length === 4],
    ['往前翻换了日期', prev.date < beforeDate],
    ['往前翻也有数据', prev.n > 0],
    ['手机「全部功能」里有龙虎榜', mob.hasLhb === true],
    ['无 JS 异常', !a.jsErr && !seat.jsErr && !prev.jsErr && !boot.jsErr]
  ];
  console.log('— 断言 —');
  let bad = 0;
  for (const [name, ok] of checks) {
    if (!ok) bad++;
    console.log((ok ? '  OK   ' : '  FAIL ') + name);
  }
  console.log(bad ? `\n${bad} 项没通过` : '\n全部通过');
  srv.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
