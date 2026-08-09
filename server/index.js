import express from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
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
const PORT = Number(process.env.PORT) || 5689;
const DESKTOP_PORT = process.env.DESKTOP_PORT == null ? PORT + 1 : Number(process.env.DESKTOP_PORT);
const SECRET = process.env.TOKEN || 'codex-proxy-dev';
const DEBUG_BRIDGE = process.env.DEBUG_BRIDGE === '1';
const SESSION_COOKIE = 'codex_proxy_session';
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) || 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const CLIENT_HEARTBEAT_MS = Number(process.env.CLIENT_HEARTBEAT_MS) || 15000;

const codexBridge = new CodexBridge();
const app = express();
const server = createServer(app);
const apiWss = new WebSocketServer({ noServer: true });
const desktopServer = createServer((_req, res) => res.writeHead(404).end());
const desktopWss = new WebSocketServer({ noServer: true });
const readyDesktopSockets = new Set();
let activeClientId = null;
let activeSocket = null;
const supersededClientIds = new Set();
const loginFailures = new Map();
const clientHeartbeat = setInterval(() => {
  for (const wss of [apiWss, desktopWss]) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, CLIENT_HEARTBEAT_MS);
clientHeartbeat.unref?.();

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

function constantEqual(left, right) {
  const leftHash = createHash('sha256').update(String(left)).digest();
  const rightHash = createHash('sha256').update(String(right)).digest();
  return timingSafeEqual(leftHash, rightHash);
}

function sign(value) {
  return createHmac('sha256', SECRET).update(value).digest('base64url');
}

function createSession(now = Date.now()) {
  const expiresAt = String(now + SESSION_TTL_MS);
  return `${expiresAt}.${sign(expiresAt)}`;
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}

function isAuthenticated(req, now = Date.now()) {
  const [expiresAt, signature, extra] = cookieValue(req, SESSION_COOKIE).split('.');
  return !extra
    && /^\d+$/.test(expiresAt || '')
    && Number(expiresAt) > now
    && constantEqual(signature || '', sign(expiresAt));
}

function secureRequest(req) {
  return Boolean(req.socket.encrypted) || (
    localPeer(req)
    && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
  );
}

function sessionCookie(req, value, maxAgeSeconds) {
  return [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`,
    ...(secureRequest(req) ? ['Secure'] : []),
  ].join('; ');
}

function loginSource(req) {
  const forwarded = String(req.headers['cf-connecting-ip'] || '').trim();
  return localPeer(req) && forwarded ? forwarded : req.socket.remoteAddress || 'unknown';
}

function localPeer(req) {
  return /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(req.socket.remoteAddress || '');
}

function browserWebSocketOrigin(req) {
  try {
    const origin = new URL(req.headers.origin);
    const protocol = secureRequest(req) ? 'https:' : 'http:';
    return origin.protocol === protocol
      && origin.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

function loginBlocked(source, now = Date.now()) {
  const failure = loginFailures.get(source);
  if (!failure) return false;
  if (now - failure.startedAt >= LOGIN_WINDOW_MS) {
    loginFailures.delete(source);
    return false;
  }
  return failure.count >= LOGIN_FAILURE_LIMIT;
}

function recordLoginFailure(source, now = Date.now()) {
  const current = loginFailures.get(source);
  if (!current || now - current.startedAt >= LOGIN_WINDOW_MS) {
    loginFailures.set(source, { count: 1, startedAt: now });
  } else {
    current.count += 1;
  }
}

function requestClientId(req) {
  return new URL(req.url, 'http://proxy').searchParams.get('client') || 'legacy';
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function desktopConnected() {
  return readyDesktopSockets.size > 0;
}

function broadcastDesktopStatus() {
  const message = { method: 'proxy/desktop-status', params: { connected: desktopConnected() } };
  for (const ws of apiWss.clients) send(ws, message);
}

const indexHtml = readFileSync(INDEX_PATH, 'utf8')
  .replaceAll('__CODEX_PROXY_ASSET_VERSION__', Date.now().toString(36));

app.use(express.json({ limit: '2kb' }));

app.post('/api/auth/login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const source = loginSource(req);
  if (loginBlocked(source)) {
    res.set('Retry-After', String(Math.ceil(LOGIN_WINDOW_MS / 1000)));
    res.status(429).json({ error: 'Too many login attempts' });
    return;
  }
  if (!constantEqual(req.body?.accessKey || '', SECRET)) {
    recordLoginFailure(source);
    res.status(401).json({ error: 'Invalid access key' });
    return;
  }
  loginFailures.delete(source);
  res.set('Set-Cookie', sessionCookie(req, createSession(), Math.floor(SESSION_TTL_MS / 1000)));
  res.json({ authenticated: true });
});

app.get('/api/auth/session', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ authenticated: isAuthenticated(req) });
});

app.post('/api/auth/logout', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Set-Cookie', sessionCookie(req, '', 0));
  if (isAuthenticated(req)) activeSocket?.close(4001, 'logged out');
  res.json({ authenticated: false });
});

app.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store').type('html').send(indexHtml);
});
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    nativeHostConnected: codexBridge.connected,
    appServerReady: Boolean(codexBridge.initializeResponse),
    desktopRelayReady: desktopServer.listening,
    desktopConnected: desktopConnected(),
    desktopPort: desktopServer.address()?.port ?? DESKTOP_PORT,
  });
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
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  if (!isAuthenticated(req)) {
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
      const runtime = await codexBridge.start(`codex-proxy-${PORT}`, false, DEBUG_BRIDGE);
      if (activeSocket !== ws || ws.readyState !== WebSocket.OPEN) return;
      codexBridge.attachClient(ws, DEBUG_BRIDGE);
      send(ws, {
        method: 'proxy/ready',
        params: {
          clientId,
          appServerProtocolVersion: runtime.appServerProtocolVersion ?? null,
          desktopConnected: desktopConnected(),
        },
      });
    } catch (error) {
      send(ws, { method: 'proxy/error', params: { message: error.message } });
      ws.close(1011, 'Codex Native Host unavailable');
    }
  })();
});

desktopWss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.once('close', () => {
    if (readyDesktopSockets.delete(ws)) broadcastDesktopStatus();
  });
  void codexBridge.attachDesktopClient(ws, DEBUG_BRIDGE).then(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    readyDesktopSockets.add(ws);
    broadcastDesktopStatus();
  }).catch(() => {});
});

server.on('upgrade', (req, socket, head) => {
  if (
    new URL(req.url, 'http://proxy').pathname !== '/api'
    || !browserWebSocketOrigin(req)
  ) {
    socket.destroy();
    return;
  }
  apiWss.handleUpgrade(req, socket, head, (ws) => apiWss.emit('connection', ws, req));
});

desktopServer.on('upgrade', (req, socket, head) => {
  if (
    !localPeer(req)
    || req.headers.origin
    || new URL(req.url, 'http://desktop').pathname !== '/api'
  ) {
    socket.destroy();
    return;
  }
  desktopWss.handleUpgrade(req, socket, head, (ws) => desktopWss.emit('connection', ws, req));
});

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log(`\n  Codex Proxy`);
  console.log(`  Local:   http://127.0.0.1:${PORT}`);
  console.log(`  Network: http://${lanIp}:${PORT}`);
  console.log(`  API:     ws://${lanIp}:${PORT}/api\n`);
});

desktopServer.listen(DESKTOP_PORT, '127.0.0.1', () => {
  console.log(`  Desktop: ws://127.0.0.1:${desktopServer.address().port}/api`);
});

void codexBridge.start(`codex-proxy-${PORT}`, false, DEBUG_BRIDGE).catch((error) => {
  console.warn(`[bridge] startup failed: ${error.message}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(clientHeartbeat);
    codexBridge.destroy();
    desktopServer.close();
    server.close(() => process.exit(0));
  });
}
