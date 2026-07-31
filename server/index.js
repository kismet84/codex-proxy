import express from 'express';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { CodexBridge } from './codex-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const INDEX_PATH = join(PUBLIC_DIR, 'index.html');
const PORT = process.env.PORT || 5689;
const SECRET = process.env.TOKEN || 'codex-proxy-dev';
const DEBUG_BRIDGE = process.env.DEBUG_BRIDGE === '1';

const codexBridge = new CodexBridge();
const app = express();
const server = createServer(app);
const apiWss = new WebSocketServer({ noServer: true });
let activeClientId = null;
let activeSocket = null;
const supersededClientIds = new Set();

function getLanIp() {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((network) => network.family === 'IPv4' && !network.internal)
    .map((network) => network.address);
  return addresses.find((ip) => ip.startsWith('192.168.'))
    || addresses.find((ip) => ip.startsWith('10.'))
    || addresses.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip))
    || addresses[0]
    || '127.0.0.1';
}

function requestToken(req) {
  return new URL(req.url, 'http://proxy').searchParams.get('token') || '';
}

function requestClientId(req) {
  return new URL(req.url, 'http://proxy').searchParams.get('client') || 'legacy';
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

const configLiteral = JSON.stringify({ token: SECRET }).replace(/</g, '\\u003c');
const indexHtml = readFileSync(INDEX_PATH, 'utf8')
  .replace('__CODEX_PROXY_CONFIG_JSON__', configLiteral)
  .replaceAll('__CODEX_PROXY_ASSET_VERSION__', Date.now().toString(36));

app.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(indexHtml);
});
app.get('/health', (_req, res) => {
  res.json({ ok: true, nativeHostConnected: codexBridge.connected });
});
app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/connection-replaced', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接已替换</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#eee;font:16px/1.6 system-ui}
main{max-width:32rem;padding:2rem;text-align:center}p{color:#999}
</style></head><body><main><h1>连接已被替换</h1><p>另一个页面建立了新连接，请使用最后打开的页面。</p></main></body></html>`);
});
app.use(express.static(PUBLIC_DIR, {
  index: false,
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.set('Cache-Control', 'no-store'),
}));

apiWss.on('connection', (ws, req) => {
  if (requestToken(req) !== SECRET) {
    ws.close(4001, 'unauthorized');
    return;
  }

  const clientId = requestClientId(req);
  if (supersededClientIds.has(clientId)) {
    ws.close(4002, 'superseded');
    return;
  }
  if (activeClientId && activeClientId !== clientId) {
    supersededClientIds.add(activeClientId);
    activeSocket?.close(4002, 'superseded');
  } else if (activeSocket && activeSocket !== ws) {
    activeSocket.close(4002, 'reconnected');
  }
  activeClientId = clientId;
  activeSocket = ws;

  ws.on('close', () => {
    if (activeSocket === ws) activeSocket = null;
  });

  void (async () => {
    try {
      const runtime = await codexBridge.connect(`codex-proxy-${PORT}`);
      if (activeSocket !== ws || ws.readyState !== WebSocket.OPEN) return;
      codexBridge.attachClient(ws, DEBUG_BRIDGE);
      send(ws, {
        method: 'proxy/ready',
        params: {
          clientId,
          appServerProtocolVersion: runtime.appServerProtocolVersion ?? null,
        },
      });
    } catch (error) {
      send(ws, { method: 'proxy/error', params: { message: error.message } });
      ws.close(1011, 'Codex Native Host unavailable');
    }
  })();
});

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://proxy').pathname !== '/api') {
    socket.destroy();
    return;
  }
  apiWss.handleUpgrade(req, socket, head, (ws) => apiWss.emit('connection', ws, req));
});

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log(`\n  Codex Proxy`);
  console.log(`  Local:   http://127.0.0.1:${PORT}`);
  console.log(`  Network: http://${lanIp}:${PORT}`);
  console.log(`  API:     ws://${lanIp}:${PORT}/api\n`);
});
