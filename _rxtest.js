/* 验证 killEdgeOnProfile 的正则：app-profile 不能命中 app-profile-a */
const { execFileSync } = require('child_process');

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const prof = 'C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\data\\app-profile';
const rx = '--user-data-dir="?' + esc(prof) + '"?([\\s"]|$)';

const samples = [
  '"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" --user-data-dir="C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\data\\app-profile" --app=http://127.0.0.1:5173',
  '"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" --user-data-dir="C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\data\\app-profile-a" --app=http://127.0.0.1:5173',
  '"msedge.exe" --user-data-dir=C:\\Users\\Administrator\\WorkBuddy AI\\2026-10-29-23-52-47\\alpha-selector\\dist\\data\\app-profile --type=renderer'
];

const cmd = "$rx = '" + rx.replace(/'/g, "''") + "'; "
  + '$s = @(' + samples.map(s => "'" + s.replace(/'/g, "''") + "'").join(',') + '); '
  + 'for ($i=0; $i -lt $s.Count; $i++) { if ($s[$i] -match $rx) { "MATCH $i" } else { "skip  $i" } }';

console.log('RX =', rx);
const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
console.log(out.trim());
