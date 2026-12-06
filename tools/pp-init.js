/**
 * 模拟账户「本金」功能校验：新建账户能自定义金额、重置能改本金
 * ---------------------------------------------------------------
 * 用户原来提的问题：「模拟账户不能自定义金额，我想改为两百万」。
 * 改完之后要盯住的是这四件事：
 *   1. 新建账户的弹层里有本金输入框，默认 200 万，能改成任意合法值
 *   2. 非法值（太小 / 太大 / 空）要拦住，不能悄悄塞个默认值进去
 *   3. 建出来的账户 cash 和 init 都等于填的那个数，顶栏和卡片上的「初始」跟着变
 *   4. 重置能把本金改成别的数，而且不会把「其他账户」一起动
 *
 * 用法：PP_BASE=http://127.0.0.1:5399 node tools/pp-init.js
 */

const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const SHOT = path.join(__dirname, '..', 'preview');

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };
const note = m => console.log('  · ' + m);

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 600000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
  /* 「Failed to load resource」是浏览器的网络日志，不是 JS 异常。
   * 静态服务器（python -m http.server）没有 /api/*，POST 还会回 501，
   * 这些噪声跟页面代码无关；真正的脚本错误走上面的 pageerror。 */
  p.on('console', m => {
    const t = m.text();
    if (m.type() !== 'error') return;
    if (/net::ERR|favicon|Failed to load resource/.test(t)) return;
    /* python -m http.server 的 404 响应体就是这句，页面把 /api/* 的失败打了出来。
     * 换成 exe 跑就没有；这里只放过 python 这一种写法，别的 404 照样报。 */
    if (/HTTP 404 File not found/.test(t)) return;
    errs.push('CONSOLE: ' + t.slice(0, 160));
  });

  await p.evaluateOnNewDocument(base => {
    localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
    localStorage.setItem('alpha.proxy', base);
    /* 干净起点：不留上一轮的账户 */
    localStorage.removeItem('alpha.paper');
    localStorage.removeItem('alpha.paper.accounts');
  }, BASE);

  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1800);

  /* 片头 / 许可 / 新手引导三道闸门必须先过掉 —— 它们盖在页面上，
   * 真实的鼠标点击会打在遮罩上，按钮根本收不到事件（用 DOM click 反而看不出来）。 */
  const g = await gate(p);
  if (g.blocked) console.log('  ! 闸门没清干净，后面真实点击可能被遮罩吃掉');

  await p.evaluate(() => setView('paper'));
  await sleep(900);

  console.log('\n  模拟账户本金校验');
  console.log('  ════════════════════════════════════');

  /* ---------- [1] 默认账户 ---------- */
  console.log('\n【1】没有历史数据时，第一个账户的本金');
  {
    const st = await p.evaluate(() => {
      const a = ppLoad();
      return { name: a.name, init: a.init, cash: a.cash, meta: $('#ppMeta').textContent };
    });
    if (st.init === 2000000 && st.cash === 2000000) ok('默认账户本金 200 万（init / cash 都是 2000000）');
    else err('默认账户本金不对：init=' + st.init + ' cash=' + st.cash);
    if (st.meta.indexOf('2,000,000') >= 0) ok('顶栏写的是「初始 2,000,000」');
    else err('顶栏文案没跟上：' + st.meta);
  }

  /* ---------- [2] 打开新建弹层 ---------- */
  console.log('\n【2】＋ 号打开新建弹层');
  await p.click('#ppAccNew');
  await sleep(350);
  {
    const d = await p.evaluate(() => ({
      open: !$('#ppNewMask').hidden,
      title: $('#ppNewTitle').textContent,
      nameVisible: !$('#ppNewNameRow').hidden,
      init: $('#ppNewInit').value,
      okText: $('#ppNewOk').textContent,
      nameBad: $('#ppNewName').className.indexOf('bad') >= 0,
      chipOn: ($('#ppNewChips .on') || {}).textContent || '',
      locked: document.documentElement.classList.contains('locked')
    }));
    if (d.open) ok('弹层已打开'); else err('弹层没打开');
    if (d.title === '新建模拟账户') ok('标题「新建模拟账户」'); else err('标题不对：' + d.title);
    if (d.nameVisible) ok('有账户名输入框'); else err('账户名输入框被藏了');
    if (d.init === '2,000,000') ok('本金默认 2,000,000（带千分位）'); else err('本金默认值不对：' + d.init);
    if (d.chipOn.indexOf('200 万') >= 0) ok('「200 万」档位是选中态'); else err('档位没高亮：' + d.chipOn);
    if (d.okText === '创建') ok('按钮文案「创建」'); else err('按钮文案不对：' + d.okText);
    if (!d.nameBad) ok('账户名输入框是正常态（上一轮的重名红框没残留）'); else err('重名红框残留到新弹层了');
    if (d.locked) ok('弹层期间页面锁滚动'); else err('没锁滚动，手机上会跟着弹层一起滚');
  }

  /* ---------- [3] 输入格式化 ---------- */
  console.log('\n【3】金额输入框');
  {
    await p.evaluate(() => { const el = $('#ppNewInit'); el.value = ''; el.focus(); });
    await p.type('#ppNewInit', '3500000');
    const v1 = await p.evaluate(() => $('#ppNewInit').value);
    if (v1 === '3,500,000') ok('打 3500000 → 显示 3,500,000'); else err('千分位没生效：' + v1);

    /* 光标还原：在中间插一位不该跳到行尾 */
    const caret = await p.evaluate(() => {
      const el = $('#ppNewInit');
      el.value = '3,500,000';
      el.setSelectionRange(1, 1);            /* 光标在第一个数字后面 */
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { val: el.value, pos: el.selectionStart };
    });
    if (caret.pos <= 3) ok('在中间编辑时光标不跳到行尾（停在 ' + caret.pos + '）');
    else err('光标被甩到 ' + caret.pos);

    await p.evaluate(() => { const el = $('#ppNewInit'); el.value = ''; el.focus(); });
    await p.type('#ppNewInit', '500');
    const bad1 = await p.evaluate(() => ({
      cls: $('#ppNewInit').className,
      err: $('#ppNewErr').textContent
    }));
    if (bad1.cls.indexOf('bad') >= 0 && bad1.err) ok('填 500 元 → 红框 + 提示「' + bad1.err.slice(0, 24) + '…」');
    else err('太小的金额没拦住：' + JSON.stringify(bad1));

    const before = await p.evaluate(() => PP_ACC_LIST().length);
    await p.click('#ppNewOk');
    await sleep(250);
    const after = await p.evaluate(() => ({ n: PP_ACC_LIST().length, open: !$('#ppNewMask').hidden }));
    if (after.n === before && after.open) ok('非法金额点「创建」不建账户、弹层不关');
    else err('非法金额竟然建出了账户（' + before + ' → ' + after.n + '）');
  }

  /* ---------- [4] 档位按钮 ---------- */
  console.log('\n【4】快捷档位');
  {
    const r = await p.evaluate(() => {
      const bs = [].slice.call(document.querySelectorAll('#ppNewChips button'));
      const b = bs.filter(x => x.getAttribute('data-ppamt') === '5000000')[0];
      b.click();
      return { val: $('#ppNewInit').value, on: (document.querySelector('#ppNewChips .on') || {}).textContent };
    });
    if (r.val === '5,000,000' && r.on.indexOf('500 万') >= 0) ok('点「500 万」→ 输入框 5,000,000、档位跟着高亮');
    else err('档位没生效：' + JSON.stringify(r));
  }

  /* ---------- [5] 建一个自定义本金的账户 ---------- */
  console.log('\n【5】建账户');
  {
    await p.evaluate(() => { $('#ppNewName').value = '两百万测试'; });
    await p.evaluate(() => { const el = $('#ppNewInit'); el.value = ''; el.focus(); });
    await p.type('#ppNewInit', '2000000');
    await p.click('#ppNewOk');
    await sleep(600);
    const st = await p.evaluate(() => {
      const a = ppLoad();
      return {
        open: !$('#ppNewMask').hidden,
        n: PP_ACC_LIST().length,
        name: a.name, init: a.init, cash: a.cash,
        meta: $('#ppMeta').textContent,
        card: ($('#ppCards .pp-card .s') || {}).textContent || '',
        sel: $('#ppAccSel').value === a.id
      };
    });
    if (!st.open) ok('建完自动关弹层'); else err('弹层没关');
    if (st.name === '两百万测试' && st.init === 2000000 && st.cash === 2000000) ok('账户「' + st.name + '」本金 / 现金都是 2,000,000');
    else err('账户数据不对：' + JSON.stringify(st));
    if (st.meta.indexOf('2,000,000') >= 0) ok('顶栏「初始」跟着变成 2,000,000');
    else err('顶栏没跟上：' + st.meta);
    if (st.card.indexOf('2,000,000') >= 0) ok('总资产卡片的副标题也是 2,000,000');
    else err('卡片副标题不对：' + st.card);
    if (st.sel) ok('下拉框自动切到新账户'); else err('下拉框没切过去');
  }

  /* ---------- [6] 重名 ---------- */
  console.log('\n【6】重名拦截');
  {
    await p.click('#ppAccNew');
    await sleep(300);
    await p.evaluate(() => { $('#ppNewName').value = '两百万测试'; });
    await p.click('#ppNewOk');
    await sleep(300);
    const r = await p.evaluate(() => ({ err: $('#ppNewErr').textContent, open: !$('#ppNewMask').hidden }));
    if (r.err.indexOf('同名') >= 0 && r.open) ok('同名账户被拦下：' + r.err);
    else err('重名没拦住：' + JSON.stringify(r));
    await p.click('#ppNewCancel');
    await sleep(250);
    const closed = await p.evaluate(() => $('#ppNewMask').hidden);
    if (closed) ok('「取消」能关掉弹层'); else err('取消关不掉');
  }

  /* ---------- [7] 重置改本金 ---------- */
  console.log('\n【7】重置并改本金');
  {
    /* 先造点持仓，验证重置真的会清掉 */
    await p.evaluate(() => {
      const a = ppLoad();
      a.pos = { '600519': { code: '600519', name: '贵州茅台', qty: 100, cost: 1500, open: '2026-11-06' } };
      a.trades = [{ d: '2026-11-06', code: '600519', side: 'B', qty: 100, p: 1500, fee: 5 }];
      a.cash = a.init - 150005;
      ppSave(); ppRender();
    });
    await p.click('#ppReset');
    await sleep(350);
    const d = await p.evaluate(() => ({
      open: !$('#ppNewMask').hidden,
      title: $('#ppNewTitle').textContent,
      nameHidden: $('#ppNewNameRow').hidden,
      init: $('#ppNewInit').value,
      ok: $('#ppNewOk').textContent,
      note: $('#ppNewNote').textContent,
      warn: $('#ppNewNote').className.indexOf('warn') >= 0
    }));
    if (d.open && d.title === '重置并设定本金') ok('重置打开的是「重置并设定本金」弹层'); else err('重置弹层不对：' + JSON.stringify(d));
    if (d.nameHidden) ok('重置模式不显示账户名'); else err('重置还显示着账户名');
    if (d.init === '2,000,000') ok('本金预填当前账户的 2,000,000'); else err('预填值不对：' + d.init);
    if (d.ok === '重置') ok('按钮文案「重置」'); else err('按钮文案不对：' + d.ok);
    if (d.warn && d.note.indexOf('1 只持仓') >= 0) ok('提示里写清了要清掉 1 只持仓 / 1 笔成交'); else err('提示不对：' + d.note.slice(0, 40));

    await p.evaluate(() => { const el = $('#ppNewInit'); el.value = ''; el.focus(); });
    await p.type('#ppNewInit', '1000000');
    await p.click('#ppNewOk');
    await sleep(600);
    const st = await p.evaluate(() => {
      const a = ppLoad();
      return { init: a.init, cash: a.cash, pos: Object.keys(a.pos || {}).length, trades: (a.trades || []).length, meta: $('#ppMeta').textContent };
    });
    if (st.init === 1000000 && st.cash === 1000000) ok('重置后本金 = 1,000,000，现金同步');
    else err('重置后本金不对：' + JSON.stringify(st));
    if (!st.pos && !st.trades) ok('持仓和成交都清空了'); else err('没清干净：' + JSON.stringify(st));
    if (st.meta.indexOf('1,000,000') >= 0) ok('顶栏跟着变成 1,000,000');
    else err('顶栏没跟着变：' + st.meta);
  }

  /* ---------- [8] 不传本金的重置回到本账户原值 ---------- */
  console.log('\n【8】重置不传本金 → 回到本账户自己的本金');
  {
    const r = await p.evaluate(() => {
      const before = ppLoad().init;
      ppReset();
      return { before: before, after: ppLoad().init };
    });
    if (r.before === r.after) ok('原本金 ' + r.before + ' 保持不变（不会被写回 10 万）');
    else err('本金被改了：' + r.before + ' → ' + r.after);
  }

  /* ---------- [9] 另一个账户不受影响 ---------- */
  console.log('\n【9】多账户互不影响');
  {
    const r = await p.evaluate(() => {
      const list = PP_ACC_LIST();
      const other = list.filter(a => a.id !== PP_ACC.activeId)[0];
      return list.map(a => a.name + ':' + a.init);
    });
    note('账户表 ' + r.join(' | '));
    if (r.length >= 2 && r[0].indexOf('2000000') >= 0) ok('另一个账户本金仍是 2,000,000，没被重置带走');
    else err('其他账户被影响了：' + r.join(' | '));
  }

  /* ---------- [10] 截图 ---------- */
  console.log('\n【10】截图');
  {
    await p.evaluate(() => ppDlgOpen('create'));
    await sleep(500);
    fs.mkdirSync(SHOT, { recursive: true });
    await p.screenshot({ path: path.join(SHOT, 'pp-init-desktop.png') });
    ok('preview/pp-init-desktop.png');

    /* 日间模式也得看一眼：弹层的输入框、档位按钮都是主题变量，白天容易糊 */
    await p.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); });
    await sleep(500);
    await p.screenshot({ path: path.join(SHOT, 'pp-init-light.png') });
    ok('preview/pp-init-light.png（日间模式）');
    await p.evaluate(() => { document.documentElement.removeAttribute('data-theme'); });
    await sleep(300);
  }

  /* ---------- [11] 手机视口 ---------- */
  {
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await sleep(900);
    /* 切视口会把片头重新播一遍（整页重来），弹层自然也没了 —— 重新走一遍 */
    await gate(p);
    await p.evaluate(() => setView('paper'));
    await sleep(700);
    await p.evaluate(() => ppDlgOpen('create'));
    await sleep(600);
    await p.screenshot({ path: path.join(SHOT, 'pp-init-mobile.png') });
    ok('preview/pp-init-mobile.png');
    const fit = await p.evaluate(() => {
      const c = document.querySelector('#ppNewMask .disc-card');
      const r = c.getBoundingClientRect();
      const btn = document.querySelector('#ppNewOk').getBoundingClientRect();
      const name = document.querySelector('#ppNewName').getBoundingClientRect();
      return {
        w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom),
        vh: innerHeight, vw: innerWidth,
        btnBottom: Math.round(btn.bottom), btnH: Math.round(btn.height),
        nameH: Math.round(name.height)
      };
    });
    if (fit.w > 300) {
      if (fit.w <= fit.vw + 1 && fit.btnBottom <= fit.vh + 1) {
        ok('手机上卡片 ' + fit.w + '×' + fit.h + '，按钮完整在屏内（底 ' + fit.btnBottom + ' / 视口 ' + fit.vh + '）');
      } else {
        err('手机排版溢出：' + JSON.stringify(fit));
      }
      if (fit.btnH >= 40 && fit.nameH >= 40) ok('输入框和按钮都放大到手指能点的尺寸（' + fit.nameH + 'px / ' + fit.btnH + 'px）');
      else err('手机上控件偏小：' + JSON.stringify(fit));
    } else {
      err('手机视口下弹层没有布局尺寸（w=' + fit.w + '），可能根本没打开');
    }
  }

  console.log('\n【12】JS 异常');
  if (!errs.length) ok('全程 0 处页面异常');
  else errs.slice(0, 6).forEach(e => err(e));

  console.log('\n  ════════════════════════════════════');
  console.log('  结论：' + (bad ? bad + ' 处错误' : '0 处错误') + '\n');

  await b.close();
  process.exit(bad ? 1 : 0);
})();
