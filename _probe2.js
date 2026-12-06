/* 前台跑 A 版，输出直接写文件（避开管道缓冲），定位退出原因 */
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');

const EXE = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\0-1-A.exe';
const DIR = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist';
const LOG = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\_probe.log';

fs.writeFileSync(LOG, '');
const w = s => fs.appendFileSync(LOG, s + '\n');

const env = Object.assign({}, process.env);
if (process.env.NOOPEN === '1') env.ALPHA_NOOPEN = '1';
w('NOOPEN=' + (env.ALPHA_NOOPEN || '0') + '  start=' + new Date().toISOString());

const p = spawn(EXE, [], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'], env });
const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';

p.stdout.on('data', d => w('[out] ' + el() + ' ' + d.toString().trim().slice(0, 400)));
p.stderr.on('data', d => w('[err] ' + el() + ' ' + d.toString().trim().slice(0, 400)));
p.on('exit', (code, sig) => { w('EXIT ' + el() + ' code=' + code + ' signal=' + sig); process.exit(0); });
p.on('error', e => w('SPAWN-ERR ' + e.message));

function ping() {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port: 5173, path: '/api/ping', timeout: 1500 }, r => {
      let b = [];
      r.on('data', d => b.push(d));
      r.on('end', () => res(r.statusCode + ' ' + Buffer.concat(b).toString('utf8').slice(0, 80)));
    });
    rq.on('error', e => res('ERR ' + e.code));
    rq.on('timeout', () => { rq.destroy(); res('timeout'); });
  });
}

const iv = setInterval(async () => w('  ping ' + el() + ' ' + await ping()), 5000);

setTimeout(() => {
  w('90s 到，进程仍活着，主动结束');
  clearInterval(iv);
  try { p.kill(); } catch (e) {}
  process.exit(0);
}, 90000);
