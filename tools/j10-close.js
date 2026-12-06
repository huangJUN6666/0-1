/* 快讯面板「关不掉」真机行为核查
 * 只查一件事：手指真点右上角那个叉，面板到底关不关。
 * 走真实命中测试（elementFromPoint + touchscreen.tap），不走 JS .click() ——
 * JS 点一下必然触发 handler，测不出「有没有别的东西盖在上面」「:hover 是不是粘住了」。
 *
 * 用法：PORT=5399 node server.js  →  node tools/j10-close.js
 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const W = +(process.env.W || 390), H = +(process.env.H || 844);

const state = p => p.evaluate(() => {
  const bar = document.querySelector('#j10Bar');
  const pop = document.querySelector('#j10Pop');
  const cs = getComputedStyle(pop);
  return {
    open: bar.classList.contains('open'),
    hover: bar.matches(':hover'),
    vis: cs.visibility, op: +cs.opacity, tr: cs.transform,
    J10open: (typeof J10 !== 'undefined') ? J10.open : null,
    TOUCH: window.matchMedia('(hover:none)').matches,
  };
});

(async () => {
  const b = await puppeteer.launch({
    executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 600000,
    defaultViewport: { width: W, height: H, isMobile: W < 700, hasTouch: true },
  });
  const p = await b.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));

  await p.evaluateOnNewDocument(base => {
    if (!localStorage.getItem('alpha.datasource')) {
      localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
      localStorage.setItem('alpha.proxy', base);
    }
    localStorage.setItem('alpha.guided', '1');
  }, BASE);

  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});
  await p.waitForFunction('document.querySelector("#j10Bar") && !document.querySelector("#j10Bar").hidden', { timeout: 30000 }).catch(() => {});
  await sleep(600);

  const barBox = await p.evaluate(() => {
    const r = document.querySelector('#j10Bar').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  // 手指点条子 → 展开
  await p.touchscreen.tap(barBox.x, barBox.y);
  await sleep(500);
  console.log('点条子后 =', JSON.stringify(await state(p)));

  // 叉的位置 + 命中测试
  const hit = await p.evaluate(() => {
    const x = document.querySelector('#j10Close');
    const r = x.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const el = document.elementFromPoint(cx, cy);
    return {
      box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      cx, cy,
      hitTag: el ? el.tagName + '.' + el.className : null,
      isX: !!el && el.closest && el.closest('#j10Close') === x,
    };
  });
  console.log('叉 =', JSON.stringify(hit));

  await p.screenshot({ path: path.join(__dirname, '_j10-close-before.png') });

  // 手指真点叉
  await p.touchscreen.tap(hit.cx, hit.cy);
  await sleep(600);
  const s1 = await state(p);
  console.log('点叉后 =', JSON.stringify(s1));
  await p.screenshot({ path: path.join(__dirname, '_j10-close-after.png') });

  // 如果没关掉，再点屏幕空白（下面股票区）看是否靠「点外面」关掉
  if (s1.vis === 'visible') {
    await p.touchscreen.tap(W / 2, H - 130);
    await sleep(500);
    console.log('点空白后 =', JSON.stringify(await state(p)));
  }

  // 换个姿势：再点一次条子，应该能收起来（原来 hover 粘着，等于点不掉）
  await p.touchscreen.tap(barBox.x, barBox.y);
  await sleep(400);
  console.log('再点条子(开) =', JSON.stringify(await state(p)));
  await p.touchscreen.tap(barBox.x, barBox.y);
  await sleep(500);
  console.log('再点条子(收) =', JSON.stringify(await state(p)));

  // 左滑 / 返回键那条链路：appBack 只摘 .open，也得真的收起来
  await p.touchscreen.tap(barBox.x, barBox.y);
  await sleep(400);
  const back = await p.evaluate(() => {
    const handled = (typeof appBack === 'function') ? appBack() : 'no-appBack';
    return handled;
  });
  await sleep(400);
  console.log('appBack =', back, JSON.stringify(await state(p)));

  console.log('ERRORS:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})();
