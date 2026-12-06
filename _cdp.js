/* 极简 CDP 客户端：连 Edge 的调试端口，导航 / 执行 JS / 截图。
 * 只为验证界面用，不进产品代码。 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');

function httpGet(port, path) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port, path }, r => {
      let b = [];
      r.on('data', d => b.push(d));
      r.on('end', () => { try { res(JSON.parse(Buffer.concat(b).toString('utf8'))); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

/* --- 最小 WebSocket 客户端 --- */
function wsConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: {
        'Connection': 'Upgrade', 'Upgrade': 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13'
      }
    });
    req.on('upgrade', (res, socket, head) => {
      const handlers = new Map();
      let id = 0, buf = head && head.length ? head : Buffer.alloc(0);
      const send = (method, params) => new Promise((res2, rej2) => {
        const mid = ++id;
        handlers.set(mid, { res2, rej2 });
        const payload = Buffer.from(JSON.stringify({ id: mid, method, params: params || {} }));
        const mask = crypto.randomBytes(4);
        const len = payload.length;
        let hdr;
        if (len < 126) hdr = Buffer.from([0x81, 0x80 | len]);
        else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(len, 2); }
        else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
        socket.write(Buffer.concat([hdr, mask, masked]));
      });

      const parse = () => {
        while (buf.length >= 2) {
          const b0 = buf[0], b1 = buf[1];
          const op = b0 & 0x0f;
          let len = b1 & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) return;
          const data = buf.slice(off, off + len);
          buf = buf.slice(off + len);
          if (op === 1) {
            let msg;
            try { msg = JSON.parse(data.toString('utf8')); } catch (e) { continue; }
            if (msg.id && handlers.has(msg.id)) {
              const h = handlers.get(msg.id);
              handlers.delete(msg.id);
              if (msg.error) h.rej2(new Error(JSON.stringify(msg.error)));
              else h.res2(msg.result);
            }
          } else if (op === 8) { socket.end(); return; }
        }
      };
      socket.on('data', d => { buf = Buffer.concat([buf, d]); parse(); });
      socket.on('error', e => { for (const h of handlers.values()) h.rej2(e); });
      resolve({ send, close: () => socket.end() });
    });
    req.on('error', reject);
    req.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const port = Number(process.argv[2] || 9333);
  const url = process.argv[3] || 'http://127.0.0.1:5199/';
  const out = process.argv[4] || '_bd_cdp.png';
  const js = process.argv[5] || '';

  let list = await httpGet(port, '/json/list');
  const pages = list.filter(t => t.type === 'page');
  const want = String(url).replace(/\/+$/, '');
  let page = pages.find(t => String(t.url || '').indexOf(want) === 0)
          || pages.find(t => t.type === 'page');
  if (process.env.VERBOSE) console.log('targets:', pages.map(t => t.url).join(' | '));
  if (!page) { console.log('没有可用标签页'); return; }
  const ws = await wsConnect(page.webSocketDebuggerUrl);

  await ws.send('Page.enable');
  await ws.send('Runtime.enable');
  if (process.env.DESK) {
    const [w, h] = String(process.env.DESK).split('x').map(Number);
    await ws.send('Emulation.setDeviceMetricsOverride', {
      width: w || 1600, height: h || 900, deviceScaleFactor: 1, mobile: false
    });
  } else if (process.env.MOB) {
    const [w, h] = String(process.env.MOB).split('x').map(Number);
    await ws.send('Emulation.setDeviceMetricsOverride', {
      width: w || 390, height: h || 844, deviceScaleFactor: 2, mobile: true
    });
  } else {
    await ws.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
  if (process.env.RELOAD) { await ws.send('Page.reload', { ignoreCache: true }); await sleep(7000); }
  else if (!process.env.NO_NAV) { await ws.send('Page.navigate', { url }); await sleep(7000); }
  else { await sleep(1000); }

  if (js) {
    try {
      const r = await ws.send('Runtime.evaluate', { expression: js, returnByValue: true, awaitPromise: true });
      console.log('eval:', JSON.stringify(r && r.result && r.result.value).slice(0, 400));
    } catch (e) { console.log('eval err', e.message); }
    await sleep(2500);
  }

  const shot = await ws.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  console.log('saved', out);
  ws.close();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
