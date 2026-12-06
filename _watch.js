/* 启动 A 版并持续 ping，记录它能活多久、什么时候死 */
const { spawn } = require('child_process');
const http = require('http');

const EXE = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\0-1-A.exe';
const DIR = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist';

function ping() {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port: 5173, path: '/api/ping', timeout: 2000 }, r => {
      let b = [];
      r.on('data', d => b.push(d));
      r.on('end', () => res({ code: r.statusCode, body: Buffer.concat(b).toString('utf8').slice(0, 120) }));
    });
    rq.on('error', e => res({ code: 0, err: e.code }));
    rq.on('timeout', () => { rq.destroy(); res({ code: 0, err: 'timeout' }); });
  });
}

(async () => {
  const p = spawn(EXE, [], { cwd: DIR, detached: true, stdio: 'ignore' });
  console.log('spawned pid', p.pid, 'at', new Date().toISOString());
  p.unref();

  const t0 = Date.now();
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const r = await ping();
    const alive = p.exitCode === null;
    console.log(((Date.now() - t0) / 1000).toFixed(0) + 's', 'ping=', JSON.stringify(r), 'exitCode=', p.exitCode);
    if (!alive) { console.log('进程已退出'); break; }
  }
})();
