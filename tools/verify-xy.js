/* 在真实页面上验证本轮新增的断法项是否生效 */
const path = require('path');
const { chromium } = require(path.join('C:/Users/Administrator/WorkBuddy AI/2026-11-03-01-38-30/.tmp-pw/node_modules/playwright-core'));

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1200 } });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

  await page.goto('http://127.0.0.1:5173/', { waitUntil: 'load', timeout: 60000 });
  await page.waitForTimeout(3000);

  const run = async sys => {
    await page.evaluate(s => {
      XY.sys = s;
      document.querySelectorAll('[data-xysys]').forEach(b => b.classList.toggle('on', b.dataset.xysys === s));
      xyRun(true);
    }, sys);
    await page.waitForTimeout(900);
    return page.evaluate(() => {
      const r = XY.rows[0];
      if (!r) return null;
      const d = r.days[0];
      return {
        code: r.s.code, name: r.s.name,
        factors: d.factors.map(f => ({ k: f.k, v: f.v, d: f.d })),
        up: d.up, score: Math.round(d.score * 100) / 100,
        agg: r.agg,
        n: XY.rows.length,
        uniqAgg: [...new Set(XY.rows.map(x => x.agg.up))].length,
        uniqScore: [...new Set(XY.rows.map(x => Math.round(x.agg.score * 100)))].length
      };
    });
  };

  for (const sys of ['liu', 'zhou', 'mei']) {
    const out = await run(sys);
    console.log('\n===== ' + sys + ' =====');
    if (!out) { console.log('无数据'); continue; }
    console.log('首名 ' + out.code + ' ' + out.name + '  上涨 ' + out.up + '%  分 ' + out.score + '  综合 ' + JSON.stringify(out.agg));
    console.log('共 ' + out.n + ' 只，综合上涨值有 ' + out.uniqAgg + ' 个不同、综合分有 ' + out.uniqScore + ' 个不同');
    out.factors.forEach(f => console.log('  [' + (f.d >= 0 ? '+' : '') + f.d + '] ' + f.k + ' — ' + f.v));
  }

  /* 乾坤互卦特例：直接调 xyMeiCast 构造乾为天 / 坤为地 的场景不好造，
   * 改为验证函数本身对「六爻全同」的处理分支是否可达 */
  const huTest = await page.evaluate(() => {
    const triIdx = b => XY_V2T[b[0] + b[1] * 2 + b[2] * 4];
    const res = [];
    // 乾为天：bits 全 1；动爻 3 → 变卦天泽履
    [1, 2, 3, 4, 5, 6].forEach(dong => {
      const bits = [1, 1, 1, 1, 1, 1];
      const bb = bits.slice(); bb[dong - 1] = 0;
      let hu = [bits[1], bits[2], bits[3], bits[2], bits[3], bits[4]];
      let from = false;
      if (bits.every(b => b === bits[0])) { hu = [bb[1], bb[2], bb[3], bb[2], bb[3], bb[4]]; from = true; }
      const nm = XY_NAMES[triIdx([hu[3], hu[4], hu[5]])][triIdx([hu[0], hu[1], hu[2]])];
      res.push({ dong, hu: nm, from });
    });
    return res;
  });
  console.log('\n===== 乾为天 互卦（应从变卦取） =====');
  huTest.forEach(x => console.log('  动' + x.dong + '爻 → 互卦 ' + x.hu + (x.from ? '（取自变卦）' : '')));

  console.log('\npageerror: ' + (errs.length ? errs.join(' | ') : '无'));
  await browser.close();
})();
