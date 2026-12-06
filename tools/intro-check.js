/* 启动页校验：新 DOM + 新逻辑是否真的跑起来了
 * 用法：  P=9401 H=127.0.0.1:5199 node tools/intro-check.js
 * 截图：  SHOT=1 时把关键时刻的帧存到 preview/intro-*.png
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.P || 9401;
const HOST = process.env.H || '127.0.0.1:5199';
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
  if (!page) throw new Error('没有可用的页面: ' + list.map(t => t.url).join(' | '));

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  const errs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errs.push('EXC ' + (d.exception && d.exception.description || d.text));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errs.push('ERR ' + m.params.args.map(a => a.value || a.description || '').join(' '));
    }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pending.delete(i); rej(new Error(method + ' 超时')); }, ms || 15000);
    pending.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const evalJs = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) return 'EXC: ' + m.result.exceptionDetails.text;
    return m.result && m.result.result ? m.result.result.value : undefined;
  };
  const shot = async name => {
    if (!SHOT) return;
    const r = await send('Page.captureScreenshot', { format: 'png' }, 20000);
    if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.result.data, 'base64'));
  };

  await send('Page.enable');
  await send('Runtime.enable');

  const STATE = `JSON.stringify((()=>{
    const el = document.getElementById('intro');
    const v  = document.getElementById('introVideo');
    const b  = document.getElementById('introBar');
    const ph = document.getElementById('introPhase');
    const s  = document.getElementById('introSnd');
    const ver= document.getElementById('introVer');
    return {
      intro: !!el,
      out: el ? el.classList.contains('out') : null,
      cls: v ? v.className : '',
      w: v ? v.videoWidth : 0,
      t: v ? +v.currentTime.toFixed(2) : 0,
      d: v ? +(v.duration || 0).toFixed(2) : 0,
      muted: v ? v.muted : null,
      rs: v ? v.readyState : 0,
      err: v && v.error ? v.error.code : null,
      bar: b ? b.style.width : '',
      phase: ph ? ph.textContent : '',
      sndOff: s ? s.classList.contains('off') : null,
      sndTitle: s ? s.title : '',
      ver: ver ? ver.textContent : '',
      disc: !!document.getElementById('disc'),
      /* 免责声明本来就静态挂在 DOM 里（被片头盖住），所以要判断「此刻最上层是不是它」 */
      topDisc: (()=>{ const e = document.elementFromPoint(innerWidth/2, innerHeight/2);
        return !!(e && e.closest && e.closest('#disc')); })(),
      locked: document.documentElement.classList.contains('locked')
    };
  })())`;

  /* 干净重载，从头看一遍 */
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(600);

  const log = [];
  const fails = [];
  const ok = (cond, msg) => { log.push((cond ? '  OK   ' : '  FAIL ') + msg); if (!cond) fails.push(msg); };

  /* ---- 1) 第一眼：片子还没起播时该是什么样 ---- */
  const s0 = JSON.parse(await evalJs(STATE));
  console.log('T+0.6s', JSON.stringify(s0));
  ok(s0.intro, '启动层还在（第一帧就盖住界面，不闪主界面）');
  /* v1.5.1 起默认带声音起播：开窗参数里有 --autoplay-policy=no-user-gesture-required，
   * 有声自动播放不会被拦；被拦时会自己退回静音，这时这几条会失败，属于环境问题 */
  ok(s0.muted === false, '默认带声音起播（不被自动播放策略拦时）');
  ok(s0.sndOff === false, '声音按钮初始是「可静音」态（没有斜杠）');
  ok(s0.ver === 'v1.2.0', '版本号填上了：' + s0.ver);
  ok(s0.phase.length > 0, '阶段文字有内容：' + s0.phase);
  ok(s0.bar !== '' && parseFloat(s0.bar) > 0, '进度条已起步：' + s0.bar);
  ok(s0.locked, 'html.locked 已加（背后不滚）');
  await shot('intro-01-start.png');

  /* ---- 2) 采样 8 秒，看画面 / 进度 / 阶段文字有没有推进 ---- */
  const seen = [];
  for (let i = 0; i < 9; i++) {
    await sleep(900);
    const s = JSON.parse(await evalJs(STATE));
    seen.push(s);
    console.log('T+' + (0.6 + (i + 1) * 0.9).toFixed(1) + 's', JSON.stringify(s));
    if (i === 1) await shot('intro-02-playing.png');
  }

  const played = seen.filter(s => s.t > 0.1);
  ok(played.length >= 3, '视频真的在播（有 ' + played.length + ' 帧 currentTime > 0.1）');
  ok(seen.some(s => s.w > 0), '解出了画面尺寸：' + (seen.find(s => s.w > 0) || {}).w);
  ok(seen.some(s => s.cls.indexOf('on') >= 0), '视频拿到画面后加了 .on（淡入，不见黑场）');
  const bars = seen.map(s => parseFloat(s.bar) || 0);
  ok(Math.max(...bars) > 10, '进度条跟着视频推进，最高 ' + Math.max(...bars).toFixed(1) + '%');
  /* 只统计「还在播、片头还没撤」的那些帧：播完那一刻进度补到 100% 是对的 */
  const playingBars = seen.filter(s => s.intro && s.d && s.t < s.d - 0.1)
                          .map(s => parseFloat(s.bar) || 0);
  ok(Math.max(...playingBars) <= 72.5,
     '播放中进度条不超过 72%（尾巴留给进入界面），最高 ' + Math.max(...playingBars).toFixed(1) + '%');
  const phases = [...new Set(seen.map(s => s.phase))];
  ok(phases.length >= 2, '阶段文字有切换：' + phases.join(' → '));

  /* ---- 3) 播完之后：启动层消失、免责声明接上 ---- */
  await sleep(3200);
  const sEnd = JSON.parse(await evalJs(STATE));
  console.log('T+end ', JSON.stringify(sEnd));
  ok(!sEnd.intro, '片头播完启动层已移除');
  ok(sEnd.topDisc, '免责声明接上了（此刻屏幕中央最上层是它）');
  ok(sEnd.locked, '免责声明期间仍然锁定滚动');
  await shot('intro-03-done.png');

  /* ---- 4) 声音开关：点一下要能真的出声 ---- */
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(1200);
  const box = await evalJs(`(()=>{const b=document.getElementById('introSnd');
    if(!b) return null; const r=b.getBoundingClientRect();
    return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2});})()`);
  if (box) {
    const { x, y } = JSON.parse(box);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    await sleep(400);
    const sSnd = JSON.parse(await evalJs(STATE));
    console.log('after ♪ ', JSON.stringify(sSnd));
    /* 默认就是有声的，所以点 ♪ 是「静音」这一下，方向跟以前相反 */
    ok(sSnd.muted === true, '点 ♪ 之后静音了');
    ok(sSnd.sndOff === true, '按钮加上了斜杠');
    ok(sSnd.sndTitle === '开启声音', '按钮提示变成「开启声音」：' + sSnd.sndTitle);
    await shot('intro-04-sound.png');
  } else {
    ok(false, '找不到声音按钮');
  }

  /* ---- 5) Esc 跳过 ---- */
  await send('Page.navigate', { url: 'http://' + HOST + '/?t=' + Date.now() });
  await sleep(1200);
  for (const type of ['keyDown', 'keyUp']) {
    await send('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27
    });
  }
  await sleep(1200);
  const sEsc = JSON.parse(await evalJs(STATE));
  console.log('after Esc', JSON.stringify(sEsc));
  ok(!sEsc.intro, 'Esc 能跳过片头');
  ok(sEsc.topDisc, '跳过后照样弹免责声明');
  ok(await evalJs("localStorage.getItem('alpha.introSeen') === '1'"), '跳过会记 alpha.introSeen');

  /* ---- 6) 页面没有抛错 ---- */
  ok(errs.length === 0, '页面无 JS 异常' + (errs.length ? '：\n      ' + errs.join('\n      ') : ''));

  console.log('\n' + log.join('\n'));
  console.log('\n' + (fails.length ? 'FAILED ' + fails.length : 'ALL PASS'));
  ws.close();
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error('崩溃：', e); process.exit(2); });
