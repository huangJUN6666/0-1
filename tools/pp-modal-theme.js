/**
 * 新建账户弹层的三套主题对比度校验
 * ---------------------------------------------------------------
 * 弹层里新加了一批 `.ppn-*` 样式，颜色大多取的是次级灰（--txt-3）。
 * 主页面那些元素早就被 theme-check 扫过了，这个弹层是新的，得单独盯一遍 ——
 * 尤其护眼模式（豆沙绿底）上，次级灰最容易糊成一片。
 *
 * 判断口径跟 theme-check 一致：WCAG 对比度 (L1+.05)/(L2+.05)，低于 2.4 判不合格。
 * 背景不一定是纯色（面板是 rgba 半透明叠出来的），所以从元素往上逐层按 alpha
 * 合成出真实底色再算；遇到渐变底就退回 background-color。
 *
 * 用法：PP_BASE=http://127.0.0.1:5401 node tools/pp-modal-theme.js
 */

const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const THRESH = 2.4;

/* 要查的元素：选择器 + 说明 + 取样方式
 *   txt  —— 取元素自己的文字色
 *   on   —— 取 .on 态（选中的那个档位，字是强调蓝） */
const TARGETS = [
  { sel: '#ppNewTitle',   label: '标题「新建模拟账户」',  kind: 'txt' },
  { sel: '#ppNewTag',     label: '右上角标签「本机保存」', kind: 'txt' },
  { sel: '.ppn-k',        label: '字段名「账户名 / 本金」', kind: 'txt' },
  { sel: '#ppNewName',    label: '账户名输入框',          kind: 'field' },
  { sel: '#ppNewInit',    label: '本金输入框',            kind: 'field' },
  { sel: '.ppn-money em', label: '本金框里的 ¥ 号',       kind: 'txt' },
  { sel: '.ppn-chips button',        label: '快捷档位（未选中）', kind: 'txt' },
  { sel: '.ppn-chips button.on',     label: '快捷档位（选中）',   kind: 'txt' },
  { sel: '.ppn-note',     label: '底部说明文字',          kind: 'txt' },
  { sel: '.ppn-note b',   label: '说明里的加粗词',        kind: 'txt' },
  { sel: '#ppNewCancel',  label: '「取消」按钮',          kind: 'txt' },
  { sel: '#ppNewOk',      label: '「创建」按钮',          kind: 'txt' }
];

/* 页面里跑的一段：把对比度算出来 */
const MEASURE = `(targets, thresh) => {
  const px = s => { const m = String(s).match(/[\\d.]+/g); return m ? m.map(Number) : null; };
  const over = (f, b) => {            /* f 叠在 b 上 */
    const a = f[3] == null ? 1 : f[3];
    return [f[0]*a + b[0]*(1-a), f[1]*a + b[1]*(1-a), f[2]*a + b[2]*(1-a), 1];
  };
  const lum = c => {
    const f = v => { v /= 255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
    return 0.2126*f(c[0]) + 0.7152*f(c[1]) + 0.0722*f(c[2]);
  };
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1,l2) + 0.05) / (Math.min(l1,l2) + 0.05);
  };
  /* 从元素往上逐层合成底色，一直合到 html */
  const bgOf = el => {
    let acc = null, node = el;
    const stack = [];
    while (node && node.nodeType === 1) {
      const st = getComputedStyle(node);
      const c = px(st.backgroundColor);
      const a = c && c.length === 4 ? c[3] : (c && c.length >= 3 ? 1 : 0);
      if (c && c.length >= 3 && a > 0.001) stack.push([c[0], c[1], c[2], a]);
      if (a >= 0.999) break;
      node = node.parentElement;
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      acc = acc ? over(acc, stack[i]) : stack[i].slice();
    }
    return acc || [0, 0, 0, 1];
  };

  const out = [];
  for (const t of targets) {
    const el = document.querySelector(t.sel);
    if (!el) { out.push({ label: t.label, sel: t.sel, miss: true }); continue; }
    const st = getComputedStyle(el);
    const fg = px(st.color);
    if (!fg) { out.push({ label: t.label, sel: t.sel, miss: true }); continue; }
    const bg = bgOf(el);
    const f = fg.length === 4 ? fg : [fg[0], fg[1], fg[2], 1];
    const fg2 = f[3] < 0.999 ? over(f, bg) : f;
    const r = ratio(fg2, bg);
    out.push({
      label: t.label, sel: t.sel,
      ratio: Math.round(r * 100) / 100,
      ok: r >= thresh,
      color: st.color,
      bg: 'rgb(' + Math.round(bg[0]) + ',' + Math.round(bg[1]) + ',' + Math.round(bg[2]) + ')'
    });
  }
  return out;
}`;

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 600000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));

  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await gate(p);
  await p.waitForFunction('typeof ppDlgOpen === "function"', { timeout: 60000 });

  let bad = 0, total = 0;
  console.log('\n  新建账户弹层 · 三套主题对比度');
  console.log('  ' + '\u2550'.repeat(52));
  console.log('  口径 WCAG，低于 ' + THRESH + ' 判不合格\n');

  for (const th of ['dark', 'light', 'eye']) {
    await p.evaluate(k => {
      applyTheme(k);
      ppDlgOpen('create');
      /* 让选中档位停在 200 万上，保证 .on 那个也能查到 */
      const chips = document.querySelectorAll('#ppNewChips button');
      chips.forEach(c => c.classList.toggle('on', c.dataset.ppamt === '2000000'));
    }, th);
    await sleep(320);

    const rows = await p.evaluate(new Function('return ' + MEASURE)(), TARGETS, THRESH);
    const name = { dark: '夜间模式', light: '日间模式', eye: '护眼模式' }[th];
    console.log('  【' + name + '】');
    for (const r of rows) {
      if (r.miss) { console.log('    \u00b7 ' + r.label + '  (没找到元素 ' + r.sel + ')'); continue; }
      total++;
      if (!r.ok) bad++;
      console.log('    ' + (r.ok ? '\u2713' : '\u2717') + ' ' + r.label.padEnd(18, ' ')
        + ' ' + String(r.ratio).padStart(5, ' ') + ' : 1   ' + r.color + ' / ' + r.bg);
    }
    console.log('');
    await p.evaluate(() => ppDlgClose());
    await sleep(120);
  }

  if (errs.length) { console.log('  JS 异常：'); errs.forEach(e => console.log('    ' + e)); }
  console.log('  ' + '\u2550'.repeat(52));
  console.log('  结论：' + (bad ? bad + ' 处对比度不足' : '0 处错误')
    + '（共查 ' + total + ' 个元素）\n');

  await b.close();
  process.exit(bad || errs.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
