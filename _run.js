/* 模拟「双击」启动 exe：stdio 全忽略、脱离父进程，然后盯着它活多久。
 * 用法：node _run.js [exe路径] [秒数] */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const EXE = process.argv[2] || path.join(__dirname, 'dist', '0-1-A.exe');
const SEC = Number(process.argv[3] || 60);
const DIR = path.dirname(EXE);

const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';

const env = Object.assign({}, process.env, { ALPHA_CDP: '9333' });
delete env.PORT;

const p = spawn(EXE, [], { cwd: DIR, detached: true, stdio: 'ignore', env, windowsHide: false });
p.unref();
console.log('spawned pid=' + p.pid + '  ' + EXE);

function get(port, pth) {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port, path: pth, timeout: 2500 }, r => {
      const b = [];
      r.on('data', d => b.push(d));
      r.on('end', () => res({ code: r.statusCode, body: Buffer.concat(b).toString('utf8') }));
    });
    rq.on('error', e => res({ code: 0, body: e.code }));
    rq.on('timeout', () => { rq.destroy(); res({ code: 0, body: 'timeout' }); });
  });
}

let dead = false;
p.on('exit', (c, s) => { dead = true; console.log('EXIT ' + el() + ' code=' + c + ' sig=' + s); });

const iv = setInterval(async () => {
  const ping = await get(5173, '/api/ping');
  const st = await get(5173, '/api/state');
  let w = '';
  try { const j = JSON.parse(st.body); w = 'win=' + j.windowOpen + ' hbAgo=' + j.hbAgo + ' winAgo=' + j.winAgo; } catch (e) { w = st.body.slice(0, 60); }
  console.log(el() + '  ping=' + ping.code + '  ' + w);
  if (dead) clearInterval(iv);
}, 4000);

setTimeout(async () => {
  clearInterval(iv);
  const page = await get(5173, '/');
  console.log('--- ' + SEC + 's 到 ---');
  console.log('页面大小 ' + page.body.length + '  含 __a 装载器=' + /__a/.test(page.body.slice(0, 4000)));
  const dj = await get(5173, '/data.js');
  console.log('data.js ' + dj.body.length + '  含 thsRegionBoards=' + /thsRegionBoards/.test(dj.body));
  const bd = await get(5173, '/api/board?kind=dy');
  console.log('/api/board?kind=dy → ' + bd.code + ' ' + bd.body.slice(0, 160));
  process.exit(0);
}, SEC * 1000);
