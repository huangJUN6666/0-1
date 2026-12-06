/**
 * 打包版 exe 的端到端确认：页面版本号 + 模拟账户本金
 * ---------------------------------------------------------------
 * exe 里的脚本经过混淆，ppLoad / ppBuy 这些名字都取不到了，
 * 所以这里只查「用户真能看见的东西」：侧栏版本号、顶栏「初始」、＋ 按钮。
 *
 * 用法：node tools/exe-ver.js            （默认 http://127.0.0.1:5400）
 *       EXE_BASE=http://127.0.0.1:5173 node tools/exe-ver.js
 */
const puppeteer = require('puppeteer-core');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.EXE_BASE || 'http://127.0.0.1:5400';
const WANT = process.env.WANT_VER || '1.5.58';

let bad = 0;
const ok = m => console.log('  \u2713 ' + m);
const err = m => { console.log('  \u2717 ' + m); bad++; };

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--no-sandbox', '--disable-gpu'], protocolTimeout: 300000,
    defaultViewport: { width: 1440, height: 900 }
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));

  await p.goto(BASE + '/index.html?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await gate(p);

  console.log('\n  打包版 exe 确认  ' + BASE);
  console.log('  ' + '\u2550'.repeat(46));

  const ver = await p.evaluate(() => {
    const e = document.querySelector('#railVer');
    return e ? e.textContent.trim() : '';
  });
  (ver.indexOf(WANT) >= 0 ? ok : err)('侧栏版本号 ' + (ver || '(空)') + '，期望含 ' + WANT);

  /* 进模拟炒股页 */
  const got = await p.evaluate(() => {
    const el = document.querySelector('[data-view="paper"]');
    if (!el) return false;
    el.click();
    return true;
  });
  if (!got) err('找不到「模拟炒股」入口');
  await sleep(900);

  const info = await p.evaluate(() => {
    const t = s => { const e = document.querySelector(s); return e ? e.textContent.replace(/\s+/g, ' ').trim() : ''; };
    return {
      meta: t('#ppMeta'),
      cards: [...document.querySelectorAll('#ppCards .pp-card')].map(e => e.textContent.replace(/\s+/g, ' ').trim()),
      hasNew: !!document.querySelector('#ppAccNew'),
      hasMask: !!document.querySelector('#ppNewMask'),
      hasInit: !!document.querySelector('#ppNewInit'),
      chips: document.querySelectorAll('#ppNewChips button').length
    };
  });

  (/初始 2,000,000/.test(info.meta) ? ok : err)('顶栏：' + (info.meta || '(空)'));
  const total = info.cards.find(x => x.indexOf('总资产') === 0) || '';
  (/初始 2,000,000/.test(total) ? ok : err)('总资产卡片：' + total);
  (info.hasNew ? ok : err)('「＋」新建账户按钮存在');
  (info.hasMask && info.hasInit ? ok : err)('建账户弹层和本金输入框都在页面里');
  (info.chips === 6 ? ok : err)('快捷档位 6 个（实际 ' + info.chips + '）');

  if (errs.length) { console.log('  JS 异常：'); errs.forEach(e => console.log('    ' + e)); }
  console.log('  ' + '\u2550'.repeat(46));
  console.log('  结论：' + (bad || errs.length ? (bad + errs.length) + ' 处错误' : '0 处错误') + '\n');

  await b.close();
  process.exit(bad || errs.length ? 1 : 0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
