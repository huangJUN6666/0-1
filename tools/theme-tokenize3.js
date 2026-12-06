/* 第三遍：把 `background:rgba(0,0,0,.xx)` 这种「压暗的小块」换成令牌
 *
 * 第一遍故意放过了纯黑：它绝大多数是 box-shadow，阴影在三套主题里都该是黑的。
 * 但有一小撮是**底色**——连板梯队数字上的小徽章、玄学面板的计数、加载页的分段条。
 * 这些在浅色主题下会变成一块灰，上面的琥珀色数字立刻糊掉（对比度 2.3:1）。
 *
 * 只改 background / background-color 里的，box-shadow 一律不动。
 */
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, '..', 'index.html');
let h = fs.readFileSync(FILE, 'utf8');

let n = 0;
const out = h.replace(/(background(?:-color)?\s*:\s*)rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*([\d.]+)\s*\)/g,
  (m0, pre, a) => {
    n++;
    /* .34 以上是「选中态」的加深块，单独一个令牌，否则选中和未选中分不出来 */
    return pre + (parseFloat(a) >= 0.33 ? 'var(--chip-on)' : 'var(--chip)');
  });

/* 令牌：暗色沿用原来的纯黑压暗，浅色/护眼换成极淡的一层，让字重新浮起来 */
let h2 = out
  .replace('  --seg-sh:rgba(0,0,0,.3);',
           '  --seg-sh:rgba(0,0,0,.3);\n  --chip:rgba(0,0,0,.28);\n  --chip-on:rgba(0,0,0,.34);')
  .replace('  --seg-sh:rgba(15,23,38,.16);',
           '  --seg-sh:rgba(15,23,38,.16);\n  --chip:rgba(15,23,38,.06);\n  --chip-on:rgba(15,23,38,.12);')
  .replace('  --seg-sh:rgba(38,52,28,.2);',
           '  --seg-sh:rgba(38,52,28,.2);\n  --chip:rgba(38,52,28,.07);\n  --chip-on:rgba(38,52,28,.13);');

fs.writeFileSync(FILE, h2);
console.log('压暗块令牌化', n, '处');
