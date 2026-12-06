/* 前台跑 A 版，捕获退出码和信号，定位它为什么死 */
const { spawn } = require('child_process');
const http = require('http');

const EXE = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\0-1-A.exe';
const DIR = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist';

const p = spawn(EXE, [], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';

p.stdout.on('data', d => console.log('[out]', el(), d.toString().trim().slice(0, 300)));
p.stderr.on('data', d => console.log('[err]', el(), d.toString().trim().slice(0, 300)));
p.on('exit', (code, sig) => {
  console.log('EXIT', el(), 'code=', code, 'signal=', sig);
  process.exit(0);
});
p.on('error', e => console.log('SPAWN-ERR', e.message));

function ping() {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port: 5173, path: '/api/ping', timeout: 1500 }, r => {
      r.resume(); r.on('end', () => res(r.statusCode));
    });
    rq.on('error', () => res(0));
    rq.on('timeout', () => { rq.destroy(); res(0); });
  });
}

setInterval(async () => {
  const c = await ping();
  console.log('  ping', el(), c || 'dead');
}, 5000);

setTimeout(() => { console.log('120s 到，进程还活着，主动结束'); p.kill(); process.exit(0); }, 120000);
