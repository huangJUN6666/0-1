/* 玄学详情的三个新交互回归：
 *   ① 三法合参那三颗能点 → 换体系但留在同一只票
 *   ② D1/D2/D3 能点 → 滚到那一屏
 *   ③ 吸顶表头不再透出行（穿模）
 * 用法：PORT=5399 node server.js ；node tools/xy-hc.js */
const puppeteer = require('puppeteer-core');
const path = require('path');
const gate = require('./pp-gate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.PP_BASE || 'http://127.0.0.1:5399';
const W = Number(process.env.W || 390), H = Number(process.env.H || 844);

(async () => {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--no-sandbox'],
    protocolTimeout: 900000, defaultViewport: { width: W, height: H, isMobile: true, hasTouch: true } });
  const p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.evaluateOnNewDocument(base => {
    localStorage.setItem('alpha.datasource', JSON.stringify({ type: 'sina', limit: 6000 }));
    localStorage.setItem('alpha.proxy', base);
    localStorage.setItem('alpha.guided', '1');
  }, BASE);
  await p.goto(BASE + '/?t=' + Date.now(), { waitUntil: 'domcontentloaded' });
  await sleep(1600); await gate(p);
  await p.waitForFunction('typeof UNIVERSE!=="undefined"&&UNIVERSE.length>1000', { timeout: 120000 }).catch(() => {});
  await p.evaluate(() => { document.querySelector('#topXy').click(); });
  /* 等榜单出来（面板刚开是先渲染「正在起卦…」的） */
  for (let i = 0; i < 30; i++) {
    await sleep(800);
    const n = await p.evaluate(() => document.querySelectorAll('#xyBody .xy-row').length);
    if (n) break;
  }
  console.log('面板 =', JSON.stringify(await p.evaluate(() => ({ open: XY.open, view: XY.view, rows: XY.rows.length,
    shown: document.querySelectorAll('#xyBody .xy-row').length }))));

  /* ① 双击首行进详情 */
  const row = await p.evaluate(() => {
    const r = document.querySelector('#xyBody .xy-row');
    const b = r.getBoundingClientRect();
    return { cx: Math.round(b.left + 40), cy: Math.round(b.top + b.height / 2) };
  });
  /* v1.5.55 起手机上单击就进详情（桌面上仍是单击联动、双击进详情） */
  await p.touchscreen.tap(row.cx, row.cy); await sleep(1400);
  const d0 = await p.evaluate(() => ({ view: XY.view, sys: XY.sys, code: XY.sel && XY.sel.s.code, rowsN: XY.rows.length }));
  console.log('进详情 =', JSON.stringify(d0));

  /* ② 三法合参三颗：位置 / 宽度 / 字号 / 命中 */
  const hc = await p.evaluate(() => {
    const box = document.querySelector('#xyBody .hc-r');
    const br = box.getBoundingClientRect();
    return { boxW: Math.round(br.width), boxLeft: Math.round(br.left), ml: getComputedStyle(box).marginLeft, jc: getComputedStyle(box).justifyContent,
      kids: [...box.children].map(k => {
        const r = k.getBoundingClientRect(), cs = getComputedStyle(k);
        const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
        const top = document.elementFromPoint(cx, cy);
        return { sys: k.dataset.hcsys, on: k.classList.contains('on'), w: Math.round(r.width), h: Math.round(r.height),
          fs: cs.fontSize, cx, cy, hit: !!(top && top.closest('[data-hcsys]')) };
      }) };
  });
  console.log('合参三颗 =', JSON.stringify(hc, null, 1));
  await p.screenshot({ path: path.join(__dirname, '_xy-hc-open.png') });

  for (const sys of ['zhou', 'mei', 'liu']) {
    const k = hc.kids.find(x => x.sys === sys);
    if (!k) continue;
    await p.touchscreen.tap(k.cx, k.cy);
    await sleep(900);
    console.log('点合参', sys, '→', JSON.stringify(await p.evaluate(() => ({
      view: XY.view, sys: XY.sys, code: XY.sel && XY.sel.s.code, dirty: XY.sysDirty,
      onChip: [...document.querySelectorAll('#xyBody .hc-r [data-hcsys]')].filter(x => x.classList.contains('on')).map(x => x.dataset.hcsys),
      secH: (document.querySelector('#xyBody .xy-sec-h') || {}).textContent }))));
  }

  /* ③ D1/D2/D3 */
  await p.evaluate(() => { const b = document.querySelector('#xyBody'); if (b) b.scrollTop = 0; });
  const dc = await p.evaluate(() => [...document.querySelectorAll('#xyBody .xy-day')].map(d => {
    const r = d.getBoundingClientRect();
    return { k: d.dataset.xydc, t: d.textContent.replace(/\s+/g, ' ').trim().slice(0, 12),
      cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
  }));
  console.log('日卡片 =', JSON.stringify(dc));
  for (const d of dc.filter(x => x.k !== 'sum')) {
    /* 每点一次页面就滚了，坐标必须重新取 */
    await p.evaluate(() => { const b = document.querySelector('#xyBody'); if (b) b.scrollTop = 0; });
    await sleep(120);
    const pos = await p.evaluate(k => {
      const el = document.querySelector('#xyBody .xy-day[data-xydc="' + k + '"]');
      const r = el.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    }, d.k);
    await p.touchscreen.tap(pos.cx, pos.cy);
    await sleep(700);
    const st = await p.evaluate(k => {
      const body = document.querySelector('#xyBody');
      const sec = body.querySelector('.xy-sec[data-xydi="' + k + '"]');
      const sr = sec ? sec.getBoundingClientRect() : null;
      return { scrollTop: Math.round(body.scrollTop),
        on: [...document.querySelectorAll('#xyBody .xy-day.on')].map(x => x.dataset.xydc),
        secTop: sr ? Math.round(sr.top) : null, bodyTop: Math.round(body.getBoundingClientRect().top) };
    }, d.k);
    console.log('点 ' + d.k + ' →', JSON.stringify(st));
  }

  /* ④ 表头穿模：滚到中间，量表头底色（应无 alpha） */
  const hd = await p.evaluate(() => {
    /* 详情页没有表头，先回榜单再量 */
    XY.view = 'list'; XY.sel = null; XY.sysDirty = false; xyRender();
    const body = document.querySelector('#xyBody');
    body.scrollTop = 220;
    const head = body.querySelector('.xy-head');
    if (!head) return 'no-head';
    const cs = getComputedStyle(head);
    return { bg: cs.backgroundImage, h: Math.round(head.getBoundingClientRect().height), z: cs.zIndex };
  });
  console.log('表头底色 =', JSON.stringify(hd));
  await sleep(300);
  await p.screenshot({ path: path.join(__dirname, '_xy-hc-scrolled.png') });

  /* ⑤ 返回榜单：应重算成当前体系。先重新进一次详情并换体系 */
  await p.evaluate(() => { const b = document.querySelector('#xyBody'); if (b) b.scrollTop = 0; });
  const row2 = await p.evaluate(() => {
    const r = document.querySelector('#xyBody .xy-row');
    const b = r.getBoundingClientRect();
    return { cx: Math.round(b.left + 40), cy: Math.round(b.top + b.height / 2) };
  });
  await p.touchscreen.tap(row2.cx, row2.cy); await sleep(1200);
  const pick = await p.evaluate(() => {
    const el = document.querySelector('#xyBody [data-hcsys="mei"]');
    const r = el.getBoundingClientRect();
    return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
      view: XY.view, sys: XY.sys };
  });
  await p.touchscreen.tap(pick.cx, pick.cy); await sleep(1000);
  console.log('进详情后点梅花 =', JSON.stringify(await p.evaluate(() => ({ view: XY.view, sys: XY.sys, dirty: XY.sysDirty }))));
  const bk = await p.evaluate(() => {
    const el = document.querySelector('#xyBack');
    const r = el.getBoundingClientRect();
    return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
  });
  await p.touchscreen.tap(bk.cx, bk.cy);
  await sleep(3000);
  console.log('返回榜单 =', JSON.stringify(await p.evaluate(() => ({
    view: XY.view, sys: XY.sys, rowsN: XY.rows.length, dirty: XY.sysDirty,
    head: (document.querySelector('#xyBody .xy-head') || {}).textContent.replace(/\s+/g, ' ').trim().slice(0, 40) }))));

  console.log('ERRORS:', errs.length ? errs.slice(0, 5).join(' | ') : 'none');
  await b.close();
})().catch(e => { console.error(e.stack); process.exit(1); });
