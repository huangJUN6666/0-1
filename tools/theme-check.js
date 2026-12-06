/* 主题校验：三套主题各扫一遍，找「看不清的字」
 *
 * 判断依据是 WCAG 对比度（(L1+.05)/(L2+.05)）。难点是背景不一定是纯色：
 * 面板大量用 rgba 半透明叠在上一层上，所以这里把「从元素往上直到 html」的
 * 背景色一层层按 alpha 合成，合成出真实底色再算。
 * 遇到渐变（background-image）就退回它自己的 background-color —— 渐变多半
 * 是同一色系的浅淡变化，用基色算已经够判断「这行字会不会糊」。
 *
 * 用法：node tools/theme-check.js
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = process.env.P || 9334;
const OUT = path.join(__dirname, '..', 'preview');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});

let bad = 0;
const ok = m => console.log('  ✓ ' + m);
const err = m => { console.log('  ✗ ' + m); bad++; };

/* 在页面里跑的扫描器。返回 {total, low:[{sel,txt,ratio,color,bg}]} */
const SCANNER = `(function(){
  function parse(c){
    if(!c) return null;
    var m = /rgba?\\(([^)]+)\\)/.exec(c);
    if(m){
      var p = m[1].split(',').map(function(x){ return parseFloat(x); });
      return { r:p[0], g:p[1], b:p[2], a: p.length > 3 ? p[3] : 1 };
    }
    m = /#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\\b/.exec(c);
    if(m){
      var h = m[1];
      if(h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
      return { r: parseInt(h.slice(0,2),16), g: parseInt(h.slice(2,4),16), b: parseInt(h.slice(4,6),16), a: 1 };
    }
    return null;
  }
  function over(top, bot){
    var a = top.a;
    return { r: top.r*a + bot.r*(1-a), g: top.g*a + bot.g*(1-a), b: top.b*a + bot.b*(1-a), a: 1 };
  }
  function lum(c){
    function f(v){ v /= 255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }
    return 0.2126*f(c.r) + 0.7152*f(c.g) + 0.0722*f(c.b);
  }
  function ratio(a, b){
    var l1 = lum(a), l2 = lum(b);
    return (Math.max(l1,l2) + 0.05) / (Math.min(l1,l2) + 0.05);
  }
  /* 渐变取第一个色标当底色：按钮那种 180deg 渐变上下差不了多少，
   * 拿它算足够判断「白字压在蓝按钮上」是不是真的看不清。 */
  function firstStop(bgImage){
    var i = bgImage.indexOf('gradient');
    if(i < 0) return null;
    var m = /(rgba?\\([^)]*\\)|#[0-9a-fA-F]{3,6})/.exec(bgImage.slice(i));
    return m ? parse(m[1]) : null;
  }
  function baseBg(el){
    var stack = [];
    var n = el;
    while(n && n.nodeType === 1){
      var s = getComputedStyle(n);
      var isRoot = n === document.body || n === document.documentElement;
      /* body 上的径向渐变是两层很淡的光晕，色标 alpha 只有 .1，
       * 拿它当底色会把暗色主题算成白色，所以根节点只看 background-color。 */
      if(!isRoot && s.backgroundImage && s.backgroundImage !== 'none'){
        var g = firstStop(s.backgroundImage);
        /* 半透明的色标（卡片上那层 .04~.12 的提亮）本身不是底色，
         * 叠上去只会把真实底色算脏，直接跳过、继续往上收。 */
        if(g && g.a >= 0.6){
          stack.push(g);
          if(g.a >= 0.999) break;
          n = n.parentElement;
          continue;
        }
      }
      var c = parse(s.backgroundColor);
      if(c && c.a > 0) stack.push(c);
      if(c && c.a >= 0.999) break;
      n = n.parentElement;
    }
    var acc = { r:255, g:255, b:255, a:1 };
    for(var i = stack.length - 1; i >= 0; i--) acc = over(stack[i], acc);
    return acc;
  }
  function sel(el){
    var s = el.tagName.toLowerCase();
    if(el.id) s += '#' + el.id;
    if(el.className && typeof el.className === 'string'){
      s += '.' + el.className.trim().split(/\\s+/).slice(0,2).join('.');
    }
    return s;
  }
  var low = [], total = 0;
  var all = document.querySelectorAll('body *');
  for(var i = 0; i < all.length; i++){
    var el = all[i];
    /* 只看直接带文字的元素，避免父节点重复计数 */
    var own = '';
    for(var k = 0; k < el.childNodes.length; k++){
      var c = el.childNodes[k];
      if(c.nodeType === 3) own += c.nodeValue;
    }
    own = own.replace(/\\s+/g, ' ').trim();
    if(own.length < 2) continue;
    var st = getComputedStyle(el);
    if(st.visibility === 'hidden' || st.display === 'none') continue;
    if(parseFloat(st.opacity) < 0.15) continue;
    var r = el.getBoundingClientRect();
    if(r.width < 2 || r.height < 2) continue;
    if(el.closest('#intro')) continue;      /* 启动页永远在深色视频上，不参与 */
    var fg = parse(st.color);
    if(!fg || fg.a < 0.15) continue;
    var bg = baseBg(el);
    if(!bg) continue;                        /* 渐变底，算不准，不判 */
    var fg2 = fg.a < 0.999 ? over(fg, bg) : fg;
    var cr = ratio(fg2, bg);
    total++;
    if(cr < 2.4){
      low.push({ sel: sel(el), txt: own.slice(0, 26), ratio: Math.round(cr*100)/100,
                 color: st.color, bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')' });
    }
  }
  low.sort(function(a,b){ return a.ratio - b.ratio; });
  return JSON.stringify({ total: total, low: low.slice(0, 12), lowCount: low.length });
})()`;

(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list');
  const page = list.find(t => t.type === 'page' && t.url.indexOf('127.0.0.1:5173') > 0);
  if (!page) throw new Error('找不到窗口');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const errs = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') errs.push(JSON.stringify(m.params).slice(0, 200));
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const send = (method, params, ms) => new Promise((res, rej) => {
    const i = ++id;
    const t = setTimeout(() => { pend.delete(i); rej(new Error(method + ' 超时')); }, ms || 40000);
    pend.set(i, m => { clearTimeout(t); res(m); });
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async expr => {
    const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (m.result && m.result.exceptionDetails) throw new Error('页面异常 ' + JSON.stringify(m.result.exceptionDetails).slice(0, 300));
    return m.result && m.result.result ? m.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.bringToFront', {}, 3000);

  /* 等行情到位再扫：空列表只有 60 来个文字节点，扫了等于没扫 */
  await ev('(function(){var d=document.getElementById("discOk");if(d)d.click();return 1})()');
  for (let i = 0; i < 14; i++) {
    await sleep(2000);
    const n = await ev('(function(){try{return String(UNIVERSE.length)}catch(e){return "0"}})()');
    if (n !== '0') { console.log('  行情已就绪：' + n + ' 只'); break; }
  }
  await ev('(function(){try{setView("screen")}catch(e){}return 1})()');
  await sleep(1200);

  console.log('[1] 结构');
  ok('侧栏设置按钮：齿轮 ' + await ev(`!!document.querySelector('#railSettings .rf-gear')`)
    + ' / 文字 ' + await ev(`(document.querySelector('#railSettings .rf-t')||{}).textContent`)
    + ' / 版本 ' + await ev(`(document.querySelector('#railVer')||{}).textContent`)
    + ' / 主题图标 ' + await ev(`(document.querySelector('#railSettings .rf-theme')||{}).textContent`));
  ok('版权行：' + await ev(`(document.querySelector('.rf-cr')||{}).textContent`));
  ok('主题三选一按钮数：' + await ev(`document.querySelectorAll('#segTheme button').length`));

  const themes = [
    { k: 'dark',  n: '夜间' },
    { k: 'light', n: '日间' },
    { k: 'eye',   n: '护眼' }
  ];

  /* 视图要挨个扫：只扫「选股」等于只验了 1/10 个界面。
   * 每个视图都是独立的一套卡片和表格，配色漏一处就只在那页看得见。 */
  const VIEWS = [
    { v: 'screen',   n: '选股' },
    { v: 'market',   n: '看盘' },
    { v: 'watch',    n: '自选' },
    { v: 'review',   n: '涨跌复盘' },
    { v: 'ladder',   n: '连板梯队' },
    { v: 'pool',     n: '策略池' },
    { v: 'backtest', n: '回测' },
    { v: 'factor',   n: '因子拆解' },
    { v: 'history',  n: '策略历史' },
    { v: 'industry', n: '行业板块' },
    { v: 'concept',  n: '概念板块' }
  ];

  for (const t of themes) {
    console.log('\n[2] ' + t.n + '模式');
    await ev(`applyTheme(${JSON.stringify(t.k)})`);
    await sleep(700);
    const attr = await ev(`String(document.documentElement.getAttribute('data-theme'))`);
    if (t.k === 'dark' ? attr === 'null' : attr === t.k) ok('data-theme = ' + attr);
    else err('data-theme 不对：' + attr);

    const tok = JSON.parse(await ev(`JSON.stringify((function(){
      var s = getComputedStyle(document.documentElement);
      var g = function(n){ return s.getPropertyValue(n).trim() };
      return { txt:g('--txt'), bg:g('--bg'), panel:g('--panel'), ink:g('--ink'), hi:g('--hi'), up:g('--up'), down:g('--down'), grid:g('--grid') };
    })())`));
    const darkTxt = /^#(0|1|2|3)/.test(tok.txt);
    if (t.k === 'dark' ? !darkTxt : darkTxt) ok('正文色 ' + tok.txt + ' 与主题匹配');
    else err('正文色 ' + tok.txt + ' 与主题不匹配');

    let totalNodes = 0, totalLow = 0;
    const worst = [];
    for (const vw of VIEWS) {
      await ev(`(function(){try{setView(${JSON.stringify(vw.v)})}catch(e){}return 1})()`);
      await sleep(1400);
      const scan = JSON.parse(await ev(SCANNER));
      totalNodes += scan.total;
      totalLow += scan.lowCount;
      scan.low.forEach(x => worst.push(Object.assign({ view: vw.n }, x)));
      console.log('    ' + (vw.n + '　').slice(0, 5) + ' ' + String(scan.total).padStart(4) + ' 个文字节点，'
        + (scan.lowCount ? scan.lowCount + ' 处 < 2.4' : '全部可读'));
    }
    if (totalLow === 0) ok(VIEWS.length + ' 个视图共 ' + totalNodes + ' 个文字节点，没有读不清的字');
    else {
      worst.sort((a, b) => a.ratio - b.ratio);
      err(totalLow + ' 处对比度不足（共 ' + totalNodes + ' 个节点），最差几条：');
      worst.slice(0, 8).forEach(x => console.log('      ' + x.ratio + '  [' + x.view + '] ' + x.sel + '  「' + x.txt + '」 ' + x.color + ' on ' + x.bg));
    }

    await ev('(function(){try{setView("screen")}catch(e){}return 1})()');
    await sleep(900);
    const shot = await send('Page.captureScreenshot', { format: 'png' }, 20000);
    fs.writeFileSync(path.join(OUT, 'theme-' + t.k + '.png'), Buffer.from(shot.result.data, 'base64'));
  }

  console.log('\n[3] JS 报错');
  if (!errs.length) ok('全程 0 处页面异常'); else err(errs.length + ' 处：' + errs[0]);

  await ev(`applyTheme('dark')`);
  console.log('\n' + '='.repeat(52));
  console.log(bad === 0 ? '结论：全部通过' : '结论：' + bad + ' 处问题');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('崩溃：', e); process.exit(1); });
