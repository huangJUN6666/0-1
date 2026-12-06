/* 把图表里写死的网格 / 刻度色换成 cssv() 读主题令牌
 * SVG 的 presentation attribute 不认 var()，只能在拼字符串时先解析出实际色值。
 */
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, '..', 'index.html');
let h = fs.readFileSync(FILE, 'utf8');

const G = `cssv('--grid','rgba(255,255,255,.06)')`;
const A = `cssv('--axis','#5b6880')`;

const pairs = [
  // 迷你走势的占位虚线
  [`' stroke="rgba(255,255,255,.13)" stroke-width="1" stroke-dasharray="3 3"/></svg>'`,
   `' stroke="'+cssv('--grid','rgba(255,255,255,.13)')+'" stroke-width="1" stroke-dasharray="3 3"/></svg>'`],

  // K 线网格线
  [`stroke="rgba(255,255,255,.055)" stroke-dasharray="2 4"/>`,
   `stroke="'+${G}+'" stroke-dasharray="2 4"/>`],

  // K 线右侧价格刻度
  [`fill="#5b6880" font-size="9.5"`,
   `fill="'+${A}+'" font-size="9.5"`],

  // 评分环底槽
  [`fill="none" stroke="rgba(255,255,255,.06)" stroke-width="8"/>`,
   `fill="none" stroke="'+cssv('--grid','rgba(255,255,255,.06)')+'" stroke-width="8"/>`],

  // 雷达图：中位那圈用坐标轴色，别用白色（浅色主题下白圈看不见）
  [`i === 5 ? 'rgba(255,255,255,.22)' : upColor()`,
   `i === 5 ? cssv('--axis','rgba(255,255,255,.22)') : upColor()`],

  // 雷达网格：多边形先换（带 fill="none"），再换剩下那条线
  [`fill="none" stroke="rgba(255,255,255,.09)" stroke-width="1"/>`,
   `fill="none" stroke="'+cssv('--grid','rgba(255,255,255,.09)')+'" stroke-width="1"/>`],
  [`stroke="rgba(255,255,255,.09)" stroke-width="1"/>`,
   `stroke="'+cssv('--grid','rgba(255,255,255,.09)')+'" stroke-width="1"/>`],

  // 雷达顶点标签
  [`font-size="10" fill="#8a99ad"`,
   `font-size="10" fill="'+cssv('--axis','#8a99ad')+'"`],

  // 板块走势里那条参考虚线
  [`stroke="#2a3444" stroke-dasharray="5 5"/>'`,
   `stroke="'+cssv('--grid','#2a3444')+'" stroke-dasharray="5 5"/>'`]
];

let ok = 0, miss = [];
pairs.forEach(([a, b]) => {
  if (h.indexOf(a) < 0) { miss.push(a.slice(0, 70)); return; }
  h = h.split(a).join(b);
  ok++;
});

fs.writeFileSync(FILE, h);
console.log('已替换', ok, '处');
if (miss.length) { console.log('未命中：'); miss.forEach(m => console.log('  ', m)); }
