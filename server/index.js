import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { randomUUID } from 'crypto';
import { readFileSync, existsSync, statSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { networkInterfaces } from 'os';
import { CodexBridge } from './codex-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const POLYFILL_PATH = join(PUBLIC_DIR, 'polyfill.js');
const POLYFILL_VERSION = Math.trunc(statSync(POLYFILL_PATH).mtimeMs);
const SIDEPANEL_DIR = resolve(
  process.env.CODEX_SIDEPANEL_DIR || join(__dirname, '..', 'vendor', 'codex-sidepanel'),
);
const EXTENSION_VERSION = process.env.CODEX_EXTENSION_VERSION || '1.2.27236.6274';
const PORT = process.env.PORT || 5689;
const SECRET = process.env.TOKEN || 'codex-proxy-dev';
const DEBUG_BRIDGE = process.env.DEBUG_BRIDGE === '1';

const codexBridge = new CodexBridge();

function getLanIp() {
  const nets = networkInterfaces();
  const addresses = Object.values(nets)
    .flat()
    .filter((net) => net.family === 'IPv4' && !net.internal)
    .map((net) => net.address);
  return addresses.find((ip) => ip.startsWith('192.168.'))
    || addresses.find((ip) => ip.startsWith('10.'))
    || addresses.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip))
    || addresses[0]
    || '127.0.0.1';
}

const app = express();
const server = createServer(app);
const storageAreas = {
  local: new Map(),
  session: new Map([
    ['codexSidePanelOpenWindowIds', [1]],
    ['codexPendingUpdateVersion', null],
    ['codex.chromeExtensionSidepanel.routeSessionId', 'codex-proxy'],
  ]),
  sync: new Map(),
  managed: new Map(),
};

// ── Static files ──────────────────────────────────
app.get('/polyfill.js', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(POLYFILL_PATH);
});
app.use(express.static(PUBLIC_DIR));
app.use('/assets', express.static(join(SIDEPANEL_DIR, 'assets'), { maxAge: '1y', immutable: true }));
app.use('/apps', express.static(join(SIDEPANEL_DIR, 'apps')));
app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/connection-replaced', (_req, res) => {
  res.set('Cache-Control', 'no-store').send(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>连接已断开</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#eee;font:16px/1.6 system-ui,sans-serif}
    main{max-width:32rem;padding:2rem;text-align:center}
    h1{font-size:1.5rem;margin:0 0 .75rem}
    p{color:#aaa;margin:0}
  </style>
</head>
<body><main><h1>连接已被替换</h1><p>另一个页面建立了新连接。请使用最后打开的页面。</p></main></body>
</html>`);
});

// Inject polyfill into the sidepanel index.html
const origHtml = readFileSync(join(SIDEPANEL_DIR, 'index.html'), 'utf-8');
const tokenLiteral = JSON.stringify(SECRET).replace(/</g, '\\u003c');
const patchedHtml = origHtml
  .replace('</head>', `<script>globalThis.__CODEX_PROXY_TOKEN__=${tokenLiteral}</script>\n<script src="/polyfill.js?v=${POLYFILL_VERSION}"></script>\n</head>`);

app.get('/', (_req, res) => res.send(patchedHtml));

// ── Main WebSocket (polyfill RPC) ─────────────────
const wss = new WebSocketServer({ noServer: true });
let activeClientId = null;
let activeMainSocket = null;
let activeBridgeSocket = null;
const supersededClientIds = new Set();

function auth(ws, req) {
  const token = new URL(req.url, 'http://x').searchParams.get('token') || '';
  return token === SECRET;
}

function getClientId(req) {
  return new URL(req.url, 'http://x').searchParams.get('client') || 'legacy';
}

function replaceSocket(current, next) {
  if (current && current !== next) current.close(4002, 'superseded');
  return next;
}

function emitEvent(event, args) {
  if (event === 'storage.onChanged' && Object.keys(args[0]).length === 0) return;
  if (activeMainSocket?.readyState === 1) {
    activeMainSocket.send(JSON.stringify({ event, args }));
  }
}

wss.on('connection', (ws, req) => {
  if (!auth(ws, req)) {
    ws.close(4001, 'unauthorized');
    return;
  }

  const clientId = getClientId(req);
  if (supersededClientIds.has(clientId)) {
    ws.close(4002, 'superseded');
    return;
  }
  if (activeClientId && activeClientId !== clientId) {
    supersededClientIds.add(activeClientId);
    activeMainSocket?.close(4002, 'superseded');
    activeBridgeSocket?.close(4002, 'superseded');
    activeBridgeSocket = null;
  }
  activeClientId = clientId;
  activeMainSocket = replaceSocket(activeMainSocket, ws);
  ws.on('close', () => {
    if (activeMainSocket === ws) activeMainSocket = null;
  });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      ws.send(JSON.stringify({ id: null, error: 'invalid json' }));
      return;
    }

    const { id, method, data } = msg;
    try {
      const forwardedProto = req.headers['x-forwarded-proto']?.split(',')[0].trim();
      const result = await handleMethod(method, data, req.headers.host, forwardedProto, clientId);
      ws.send(JSON.stringify({ id, data: result }));
    } catch (err) {
      ws.send(JSON.stringify({ id, error: err.message }));
    }
  });
});

// ── Codex Bridge WebSocket ─────────────────────────
// Proxies WebSocket connections from sidepanel to local Codex native app
const bridgeWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  const target = pathname === '/' ? wss : pathname === '/codex-bridge' ? bridgeWss : null;
  if (!target) {
    socket.destroy();
    return;
  }
  target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
});

bridgeWss.on('connection', (ws, req) => {
  if (!auth(ws, req)) {
    ws.close(4001, 'unauthorized');
    return;
  }

  const clientId = getClientId(req);
  if (clientId !== activeClientId) {
    ws.close(4002, 'superseded');
    return;
  }
  activeBridgeSocket = replaceSocket(activeBridgeSocket, ws);
  ws.on('close', () => {
    if (activeBridgeSocket === ws) activeBridgeSocket = null;
  });

  try {
    codexBridge.attachClient(ws, DEBUG_BRIDGE);
  } catch (error) {
    ws.close(1011, error.message);
  }
});

// ── Method handlers ─────────────────────────────────
async function handleMethod(method, data, requestHost, requestProto, requestClientId) {
  if (method?.startsWith('storage.')) {
    return handleStorage(method, data);
  }

  switch (method) {
    case 'runtime.id':
      return { id: 'hehggadaopoacecdllhhajmbjkdcmajg' };

    case 'runtime.getManifest':
      return {
        name: 'ChatGPT', version: '1.2.27236.6274',
        description: 'Control your browser with ChatGPT.',
        manifest_version: 3,
      };

    case 'runtime.getURL': {
      const p = data?.path || '';
      return { url: `chrome-extension://hehggadaopoacecdllhhajmbjkdcmajg/${p.replace(/^\//, '')}` };
    }

    case 'runtime.getPlatformInfo':
      return { os: 'win', arch: 'x86-64' };

    case 'tabs.query':
      return {
        tabs: data?.info?.active === true
          ? [virtualTab(requestHost, requestProto)]
          : [],
      };

    case 'tabs.get':
      return { tab: Number(data?.tabId) === 1 ? virtualTab(requestHost, requestProto) : null };

    case 'windows.getCurrent':
      return { window: { id: 1, state: 'normal', focused: true } };

    case 'windows.getAll':
      return { windows: [{ id: 1, state: 'normal', focused: true }] };

    case 'sidePanel.getOptions':
      return { options: { enabled: true } };

    case 'action.getUserSettings':
      return { settings: { isOnToolbar: true } };

    case 'action.setTitle':
    case 'action.setBadgeBackgroundColor':
    case 'action.setBadgeText':
      return { ok: true };

    case 'permissions.request':
      return { granted: true };

    case 'permissions.contains':
      return { granted: true };

    case 'downloads.download':
      return { downloadId: randomUUID() };

    case 'downloads.search':
      return { downloads: [] };

    case 'downloads.open':
    case 'downloads.show':
    case 'downloads.erase':
      return { ok: true };

    case 'runtime.sendMessage': {
      const msg = data?.message || data;
      if (msg?.type === 'ensure_codex_app_server') {
        return await handleEnsureCodexApp(msg, requestHost, requestProto, requestClientId);
      }
      if (msg?.type === 'GET_CHATGPT_EXTENSION_STATUS') {
        return handleGetExtensionStatus();
      }
      if (msg?.type === 'GET_NATIVE_HOST_STATUS') {
        return { ok: true, status: { state: codexBridge.connected ? 'connected' : 'disconnected' } };
      }
      if (msg?.type === 'search_browser_tab_mentions') {
        return { ok: true, candidates: [] };
      }
      if (msg?.type === 'codex-page-event') {
        return { ok: true };
      }
      return { ok: true };
    }

    default:
      return { ok: true, stub: true };
  }
}

function handleStorage(method, data) {
  const [, area, action] = method.split('.');
  const store = storageAreas[area];
  if (!store) throw new Error(`unsupported storage area: ${area}`);

  if (action === 'get') {
    const keys = data?.keys;
    if (keys == null) return { data: Object.fromEntries(store) };
    if (typeof keys === 'string') {
      return { data: store.has(keys) ? { [keys]: store.get(keys) } : {} };
    }
    if (Array.isArray(keys)) {
      return { data: Object.fromEntries(keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)])) };
    }
    return {
      data: Object.fromEntries(
        Object.entries(keys).map(([key, fallback]) => [key, store.has(key) ? store.get(key) : fallback]),
      ),
    };
  }

  if (action === 'set') {
    const changes = {};
    for (const [key, value] of Object.entries(data?.items || {})) {
      changes[key] = { oldValue: store.get(key), newValue: value };
      store.set(key, value);
    }
    emitEvent('storage.onChanged', [changes, area]);
    return { ok: true };
  }

  if (action === 'remove') {
    const changes = {};
    const keys = Array.isArray(data?.keys) ? data.keys : [data?.keys];
    for (const key of keys) {
      if (key !== undefined && store.has(key)) {
        changes[key] = { oldValue: store.get(key) };
        store.delete(key);
      }
    }
    emitEvent('storage.onChanged', [changes, area]);
    return { ok: true };
  }

  if (action === 'clear') {
    const changes = Object.fromEntries(
      [...store].map(([key, oldValue]) => [key, { oldValue }]),
    );
    store.clear();
    emitEvent('storage.onChanged', [changes, area]);
    return { ok: true };
  }

  throw new Error(`unsupported storage action: ${action}`);
}

function virtualTab(requestHost, requestProto) {
  const protocol = requestProto === 'https' ? 'https' : 'http';
  const host = requestHost || `${getLanIp()}:${PORT}`;
  return {
    id: 1,
    windowId: 1,
    index: 0,
    active: true,
    highlighted: true,
    pinned: false,
    incognito: false,
    status: 'complete',
    title: 'Codex',
    url: `${protocol}://${host}/`,
  };
}

async function handleEnsureCodexApp(msg, requestHost, requestProto, requestClientId) {
  const publicHost = requestHost || `${getLanIp()}:${PORT}`;
  const publicWsProtocol = requestProto === 'https' ? 'wss' : 'ws';
  const clientId = Number.isSafeInteger(msg.windowId)
    ? `codex-proxy-${PORT}-window-${msg.windowId}`
    : `codex-proxy-${PORT}`;

  try {
    const result = await codexBridge.connect(clientId, msg.restart === true);
    const { localAppServerUrl: _privateUrl, ...safeResult } = result;
    return {
      ok: true,
      ...safeResult,
      localAppServerUrl: `${publicWsProtocol}://${publicHost}/codex-bridge?token=${SECRET}&client=${encodeURIComponent(requestClientId)}`,
      nativeHostStatus: { state: 'connected' },
      sidePanelOpen: true,
    };
  } catch (err) {
    return {
      ok: false,
      localAppServerUrl: null,
      nativeHostStatus: { state: 'disconnected', error: err.message },
      sidePanelOpen: true,
      runtimeConfig: null,
    };
  }
}

function handleGetExtensionStatus() {
  return {
    ok: true,
    state: {
      browserControl: { phase: 'idle' },
      capabilities: {
        browserControlStateRead: true,
        extensionUpdateRead: true,
        nativeHostStatus: true,
        sidePanelOpen: true,
        sidePanelPromptPrefill: true,
        sidePanelStateRead: true,
        toolbarPinRead: true,
      },
      extension: {
        channel: 'prod',
        updateAvailable: false,
        version: EXTENSION_VERSION,
      },
      installer: { status: 'idle' },
      nativeHost: { transport: codexBridge.connected ? 'connected' : 'disconnected', lastCheckedAt: Date.now() },
      sidePanel: { currentWindow: 'open' },
      toolbar: { pin: 'pinned' },
    },
  };
}

// ── Start ───────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp();
  console.log(`\n  Codex Proxy Server`);
  console.log(`  ─────────────────`);
  console.log(`  Local:    http://localhost:${PORT}`);
  console.log(`  Network:  http://${lanIp}:${PORT}`);
  console.log(`  WS Proxy: ws://${lanIp}:${PORT}/codex-bridge`);
  console.log(`\n  Open http://localhost:${PORT} from desktop`);
  console.log(`  or http://${lanIp}:${PORT} from phone\n`);
});
