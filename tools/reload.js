/* 触发桌面窗口硬刷新（发完就退，不等回包） */
const http = require('http');
const PORT = process.env.P || 9334;
const jget = u => new Promise((res, rej) => {
  http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
(async () => {
  const list = await jget('http://127.0.0.1:' + PORT + '/json/list').catch(() => []);
  const page = list.find(t => t.type === 'page' && t.url.indexOf(process.env.H || '127.0.0.1:5173') > 0);
  if (!page) { console.error('找不到窗口'); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.onopen = () => {
    ws.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
    ws.send(JSON.stringify({ id: 2, method: 'Page.reload', params: { ignoreCache: true } }));
    setTimeout(() => { console.log('已触发刷新'); process.exit(0); }, 300);
  };
  ws.onerror = () => { console.error('连接失败'); process.exit(1); };
})();
