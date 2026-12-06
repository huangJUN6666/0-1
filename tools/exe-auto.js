/**
 * 打包版 exe 的「自动交易」确认
 * ---------------------------------------------------------------
 * exe 里内联脚本被混淆，auOpen / auRefresh 这些名字全被改掉，
 * tools/auto-ui.js 那套按函数名断言的写法在 exe 上必然超时。
 * 这里只查用户真能看见、真能点的东西：
 *   1. 模拟盘顶栏有「自动」按钮，位置在「账户」下拉左边
 *   2. 点开面板：标题、状态卡、持仓区、操作记录、参数折叠都在
 *   3. 参数表单是 14 项，数值从服务端 cfg 读回来
 *   4. GET /api/auto 的 planCount > 0（页面已经把六爻榜单推上去了）
 *   5. 面板关得掉
 *
 * 用法：EXE_BASE=http://127.0.0.1:5400 node tools/exe-auto.js
 */
const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.EXE_BASE || 'http://127.0.0.1:5400';

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };
const note = m => console.log('  \u00b7 ' + m);

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 300000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));

  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  await gate(p);
  await sleep(600);

  console.log('\n  打包版 exe · 自动交易  ' + BASE);
  console.log('  ' + '\u2550'.repeat(46));

  /* 按钮长在模拟盘顶栏里，不切过去量出来就是 0×0 */
  const switched = await p.evaluate(() => {
    const t = document.querySelector('[data-view="paper"]');
    if (!t) return false;
    t.click();
    return true;
  });
  if (switched) ok('已切到模拟盘视图'); else err('侧栏没有模拟盘入口');
  await sleep(700);

  /* ① 顶栏按钮：必须在模拟盘里，且排在账户下拉左边 */
  const btn = await p.evaluate(() => {
    const el = document.querySelector('.pp-auto');
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    const acc = document.querySelector('.pp-acc');
    const ar = acc ? acc.getBoundingClientRect() : null;
    return {
      found: true, w: Math.round(r.width), h: Math.round(r.height),
      text: (el.textContent || '').replace(/\s+/g, ''),
      beforeAcc: ar ? r.left < ar.left : null,
      visible: r.width > 0 && r.height > 0
    };
  });
  if (!btn.found) err('顶栏没有「自动」按钮');
  else {
    if (btn.visible) ok('顶栏「自动」按钮可见 ' + btn.w + '\u00d7' + btn.h + '，文字「' + btn.text + '」');
    else err('「自动」按钮尺寸为 0');
    if (btn.beforeAcc === true) ok('位置在「账户」下拉左边');
    else if (btn.beforeAcc === false) err('位置不在账户下拉左边');
    else note('页面上没找到 .pp-acc，跳过左右位置断言');
  }

  /* ② 点开面板 */
  if (btn.found) {
    await p.click('.pp-auto');
    await sleep(900);
  }
  const panel = await p.evaluate(() => {
    const m = document.getElementById('autoMask');
    if (!m) return { found: false };
    const card = m.querySelector('.au-card');
    const r = card ? card.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      found: true,
      hidden: m.hidden,
      title: (document.getElementById('auTitle') || {}).textContent || '',
      badge: (document.getElementById('auBadge') || {}).textContent || '',
      w: Math.round(r.width), h: Math.round(r.height),
      stat: m.querySelectorAll('#auStat > *').length,
      pos: !!document.getElementById('auPos'),
      log: !!document.getElementById('auLog'),
      cfg: m.querySelectorAll('#auGrid > *').length,
      trace: !!document.getElementById('auTraceBox'),
      btnText: (document.getElementById('auToggle') || {}).textContent || ''
    };
  });
  if (!panel.found) err('页面里没有 #autoMask');
  else {
    if (!panel.hidden) ok('面板打开了，卡片 ' + panel.w + '\u00d7' + panel.h + '，标题「' + panel.title + '」');
    else err('点了「自动」但面板还是 hidden');
    if (panel.stat >= 3) ok('状态卡 ' + panel.stat + ' 格');
    else err('状态卡只有 ' + panel.stat + ' 格');
    if (panel.pos && panel.log) ok('持仓区、操作记录都在');
    else err('持仓区或操作记录缺失');
    if (panel.cfg === 14) ok('参数表单 14 项');
    else err('参数表单 ' + panel.cfg + ' 项（应为 14）');
    if (/开启|暂停|关闭/.test(panel.btnText)) ok('底部按钮文字「' + panel.btnText.trim() + '」，徽标「' + panel.badge.trim() + '」');
    else err('底部按钮文字异常：' + panel.btnText);
    if (panel.trace) ok('「逻辑日志」折叠区在');
    else err('没有「逻辑日志」折叠区');
  }

  /* ③ 服务端有没有收到榜单 */
  const st = await p.evaluate(async () => {
    const r = await fetch('/api/auto');
    return r.json();
  });
  if (st.planCount > 0) ok('服务端已收到榜单 ' + st.planCount + ' 天，今天用 ' + st.planDate + '，AB ' + (st.plan && st.plan.ab ? st.plan.ab.length : 0) + ' 只');
  else err('服务端 planCount = ' + st.planCount + '（页面没把榜单推上去）');
  if (st.cfg && st.cfg.init === 2000000) ok('服务端本金 ' + st.cfg.init.toLocaleString() + '，预算 ' + st.cfg.budget.toLocaleString());
  else err('服务端本金异常：' + (st.cfg && st.cfg.init));

  /* ④ 关得掉 */
  await p.evaluate(() => { const b = document.getElementById('auClose'); if (b) b.click(); });
  await sleep(500);
  const closed = await p.evaluate(() => (document.getElementById('autoMask') || {}).hidden);
  if (closed) ok('面板关得掉'); else err('点 \u2715 后面板没关');

  if (errs.length) { errs.slice(0, 5).forEach(e => err('控制台 ' + e)); }
  else ok('控制台无报错');

  console.log('  ' + '\u2550'.repeat(46));
  console.log('  结论：' + (bad ? bad + ' 处错误' : '0 处错误'));
  await b.close();
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
