/**
 * 自动交易面板 UI 校验
 * ---------------------------------------------------------------
 * 引擎在服务端，这个脚本只盯「用户能看见、能点」的那部分：
 *   1. 模拟盘顶栏有「自动」按钮，点开是面板
 *   2. 面板里有状态卡、持仓区、日志、参数表单
 *   3. 打开时会把六爻榜单推到服务端（GET /api/auto 能看到 planDate / planCount）
 *   4. 「开启」真的把服务端 cfg.on 打开，按钮变蓝
 *   5. 参数改了能存回服务端
 *   6. 三套主题、手机视口都排得下
 *
 * 用法：PP_BASE=http://127.0.0.1:5403 node tools/auto-ui.js
 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5403';
const SHOT = path.join(__dirname, '..', 'preview');

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };
const note = m => console.log('  \u00b7 ' + m);

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 600000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
  p.on('console', m => {
    const t = m.text();
    if (m.type() !== 'error') return;
    if (/net::ERR|favicon|Failed to load resource|HTTP 404 File not found/.test(t)) return;
    errs.push('CONSOLE: ' + t.slice(0, 160));
  });

  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await gate(p);
  await p.waitForFunction('typeof auOpen === "function"', { timeout: 60000 });

  console.log('\n  自动交易面板');
  console.log('  ' + '\u2550'.repeat(48));

  /* ---------- 1. 顶栏按钮 ---------- */
  await p.evaluate(() => document.querySelector('[data-view="paper"]').click());
  await sleep(600);
  const btn = await p.evaluate(() => {
    const e = document.querySelector('#ppAuto');
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y), txt: e.textContent.trim() };
  });
  (btn && btn.w > 40 ? ok : err)('顶栏「自动」按钮在：' + (btn ? btn.w + '×' + btn.h + ' @' + btn.x : '没找到'));

  /* ---------- 2. 打开面板 ---------- */
  await p.evaluate(() => document.querySelector('#ppAuto').click());
  await sleep(1200);
  const panel = await p.evaluate(() => {
    const m = document.querySelector('#autoMask');
    const c = m.querySelector('.au-card');
    const r = c.getBoundingClientRect();
    return {
      open: !m.hidden,
      w: Math.round(r.width), h: Math.round(r.height),
      hasStat: !!document.querySelector('#auStat').children.length,
      hasPos: !!document.querySelector('#auPos').innerHTML,
      hasLog: !!document.querySelector('#auLog').innerHTML,
      fields: document.querySelectorAll('#auGrid [data-auk]').length,
      badge: (document.querySelector('#auBadge') || {}).textContent
    };
  });
  (panel.open ? ok : err)('面板打开了');
  (panel.w > 400 && panel.h > 300 ? ok : err)('面板尺寸 ' + panel.w + '×' + panel.h);
  (panel.hasStat ? ok : err)('状态卡有内容');
  (panel.hasPos ? ok : err)('持仓区有内容');
  (panel.hasLog ? ok : err)('日志区有内容');
  (panel.fields >= 10 ? ok : err)('参数表单 ' + panel.fields + ' 项');
  note('状态：' + panel.badge);

  /* ---------- 3. 榜单推送 ---------- */
  const st1 = await p.evaluate(async () => {
    const r = await fetch('/api/auto', { cache: 'no-store' });
    return r.json();
  });
  (st1.planCount > 0 ? ok : err)('服务端收到榜单 ' + st1.planCount + ' 天：' + (st1.planDates || []).join(' / '));
  (st1.planDate ? ok : err)('今天该用的榜单日期 = ' + st1.planDate);
  const one = st1.plan || {};
  const lens = [one.ab, one.ac, one.ad].map(x => (x || []).length);
  (lens.every(n => n > 0) ? ok : err)('AB / AC / AD 各 ' + lens.join(' / ') + ' 只');
  if (one.ab && one.ab.length) {
    note('AB 前三：' + one.ab.slice(0, 3).map(x => x.name + '(' + x.code + ' ' + x.up + '%)').join('、'));
  }

  /* ---------- 4. 开启 ---------- */
  /* 先按成「关」再点开启 —— 上一轮测试可能把它留在开着的状态，
   * 直接点会变成「关」，断言就反了。 */
  await p.evaluate(async () => {
    await fetch('/api/auto/cfg', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: false })
    });
    await auRefresh();
  });
  await sleep(600);
  await p.evaluate(() => document.querySelector('#auToggle').click());
  await sleep(1200);
  const st2 = await p.evaluate(async () => {
    const r = await fetch('/api/auto', { cache: 'no-store' });
    const j = await r.json();
    const e = document.querySelector('#ppAuto');
    return { on: j.on, cls: e.className, badge: document.querySelector('#auBadge').textContent, n: (document.querySelector('#ppAutoN') || {}).textContent };
  });
  (st2.on ? ok : err)('服务端已开启（on=true）');
  (/on/.test(st2.cls) ? ok : err)('顶栏按钮变成运行态');
  note('按钮显示：' + st2.badge + ' · ' + st2.n);

  /* ---------- 5. 改参数 ---------- */
  const saved = await p.evaluate(async () => {
    const el = document.querySelector('[data-auk="addAmount"]');
    el.value = '250000';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 800));
    const r = await fetch('/api/auto', { cache: 'no-store' });
    const j = await r.json();
    return j.cfg.addAmount;
  });
  (saved === 250000 ? ok : err)('参数改完存回服务端：加仓金额 = ' + saved);
  /* 改回去，别把测试值留在正式配置里 */
  await p.evaluate(async () => {
    const el = document.querySelector('[data-auk="addAmount"]');
    el.value = '200000';
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 600));
  });

  /* ---------- 6. 截图 ---------- */
  await p.screenshot({ path: path.join(SHOT, 'auto-panel-dark.png') });
  ok('preview/auto-panel-dark.png');
  await p.evaluate(() => applyTheme('light'));
  await sleep(400);
  await p.screenshot({ path: path.join(SHOT, 'auto-panel-light.png') });
  ok('preview/auto-panel-light.png');
  await p.evaluate(() => applyTheme('eye'));
  await sleep(300);
  await p.screenshot({ path: path.join(SHOT, 'auto-panel-eye.png') });
  ok('preview/auto-panel-eye.png');
  await p.evaluate(() => { applyTheme('dark'); auClose(); });

  /* ---------- 7. 手机视口 ---------- */
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await sleep(1400);
  await gate(p);
  await p.evaluate(() => { document.querySelector('[data-view="paper"]').click(); });
  await sleep(500);
  await p.evaluate(() => { auOpen(); });
  await sleep(1000);
  const mob = await p.evaluate(() => {
    const c = document.querySelector('.au-card');
    const r = c.getBoundingClientRect();
    const f = document.querySelector('.au-f').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(f.bottom), vh: innerHeight, btn: Math.round(document.querySelector('#auToggle').getBoundingClientRect().height) };
  });
  (mob.w > 300 ? ok : err)('手机上面板宽度 ' + mob.w);
  (mob.bottom <= mob.vh + 1 ? ok : err)('底部按钮在屏内（' + mob.bottom + ' / ' + mob.vh + '）');
  (mob.btn >= 38 ? ok : err)('按钮高度 ' + mob.btn + 'px，手指够得着');
  await p.screenshot({ path: path.join(SHOT, 'auto-panel-mobile.png') });
  ok('preview/auto-panel-mobile.png');

  if (errs.length) {
    console.log('\n  JS 异常：');
    [...new Set(errs)].slice(0, 8).forEach(e => console.log('    ' + e));
  }
  console.log('\n  ' + '\u2550'.repeat(48));
  console.log('  结论：' + (bad || errs.length ? (bad + errs.length) + ' 处错误' : '0 处错误') + '\n');

  await b.close();
  process.exit(bad || errs.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
