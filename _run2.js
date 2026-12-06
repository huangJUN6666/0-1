/* 模拟双击：stdio 直接写文件（不是管道），盯 200 秒，死了就把输出打出来 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const EXE = process.argv[2] || path.join(__dirname, 'dist', '0-1-A.exe');
const SEC = Number(process.argv[3] || 200);
const DIR = path.dirname(EXE);
const LOG = path.join(__dirname, '_run2.log');

try { fs.rmSync(LOG, { force: true }); } catch (e) {}
const fd = fs.openSync(LOG, 'a');

const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(0) + 's';
const env = Object.assign({}, process.env);
delete env.PORT;

const p = spawn(EXE, [], { cwd: DIR, detached: true, stdio: ['ignore', fd, fd], env });
p.unref();
console.log('spawned pid=' + p.pid + '  ' + path.basename(EXE));

function ping() {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port: 5173, path: '/api/state', timeout: 2000 }, r => {
      const b = [];
      r.on('data', d => b.push(d));
      r.on('end', () => {
        try { const j = JSON.parse(Buffer.concat(b).toString('utf8')); res('open=' + j.windowOpen + ' hbAgo=' + j.hbAgo); }
        catch (e) { res('parse-err'); }
      });
    });
    rq.on('error', e => res('DOWN ' + e.code));
    rq.on('timeout', () => { rq.destroy(); res('timeout'); });
  });
}

let gone = null;
const iv = setInterval(async () => {
  const s = await ping();
  console.log(el() + '  ' + s);
  if (s.indexOf('DOWN') === 0 && !gone) {
    gone = el();
    clearInterval(iv);
    setTimeout(() => {
      console.log('\n=== 进程在 ' + gone + ' 挂掉，输出如下 ===');
      console.log(fs.readFileSync(LOG, 'utf8').slice(-3000));
      process.exit(0);
    }, 300);
  }
}, 5000);

setTimeout(() => {
  clearInterval(iv);
  console.log('\n=== ' + SEC + 's 仍存活 ===');
  console.log(fs.readFileSync(LOG, 'utf8').slice(-1500));
  process.exit(0);
}, SEC * 1000);
