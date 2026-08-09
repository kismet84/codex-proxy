import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { CodexBridge } from '../server/codex-bridge.js';

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start');
}

function openSocket(url, cookie = '', options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      ...options,
      ...(cookie ? { headers: { ...options.headers, Cookie: cookie } } : {}),
    });
    ws.received = [];
    ws.on('message', (raw) => ws.received.push(JSON.parse(raw)));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function openBrowserSocket(url, cookie = '', options = {}) {
  const parsed = new URL(url);
  const origin = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`;
  return openSocket(url, cookie, {
    ...options,
    headers: { ...options.headers, Origin: origin },
  });
}

async function login(origin, accessKey, headers = {}) {
  const response = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ accessKey }),
  });
  return { response, cookie: response.headers.get('set-cookie')?.split(';')[0] || '' };
}

function nextMessage(ws, predicate) {
  const queued = ws.received.findIndex(predicate);
  if (queued >= 0) return Promise.resolve(ws.received.splice(queued, 1)[0]);
  return new Promise((resolve, reject) => {
    const onMessage = (raw) => {
      const message = JSON.parse(raw);
      if (!predicate(message)) return;
      ws.off('message', onMessage);
      resolve(message);
    };
    ws.on('message', onMessage);
    setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('message timed out'));
    }, 5000).unref();
  });
}

function rpc(ws, id, method, params = {}) {
  const response = nextMessage(ws, (message) => message.id === id);
  ws.send(JSON.stringify({ id, method, params }));
  return response.then((message) => {
    if (message.error) throw new Error(message.error.message || String(message.error));
    return message.result;
  });
}

async function fakeAppServer() {
  const upstream = new WebSocketServer({ port: 0 });
  upstream.received = [];
  upstream.initializeSuccesses = 0;
  let initialized = false;
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      upstream.received.push(message);
      if (message.id == null) return;
      if (message.method === 'initialize' && initialized) {
        socket.send(JSON.stringify({
          id: message.id,
          error: { code: -32600, message: 'Already initialized' },
        }));
        return;
      }
      if (message.method === 'initialize') {
        initialized = true;
        upstream.initializeSuccesses += 1;
      }
      const result = message.method === 'initialize'
        ? { method: 'initialize', userAgent: 'fake' }
        : message.method === 'thread/list'
        ? {
            data: [{
              id: 'thread-1',
              name: 'Test thread',
              preview: 'Test thread',
              cwd: 'D:\\test',
              turns: [],
            }],
            nextCursor: null,
            backwardsCursor: null,
          }
            : { ok: true, method: message.method };
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  return upstream;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition timed out');
}

class FakeClient extends EventEmitter {
  readyState = WebSocket.OPEN;
  messages = [];

  send(raw) {
    this.messages.push(JSON.parse(raw));
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

test('independent web UI serves and forwards App Server RPC', async () => {
  const port = await freePort();
  const token = 'smoke-token';
  const upstream = await fakeAppServer();
  let logs = '';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      DESKTOP_PORT: '0',
      TOKEN: token,
      DEBUG_BRIDGE: '1',
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${upstream.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (data) => { logs += data; });
  child.stderr.on('data', (data) => { logs += data; });

  try {
    const origin = `http://127.0.0.1:${port}`;
    await waitForServer(origin);
    const html = await (await fetch(origin)).text();
    assert.doesNotMatch(html, /smoke-token|__CODEX_PROXY_CONFIG__|\?token=/);
    assert.match(html, /id="loginForm"/);
    assert.match(html, /id="appShell" hidden/);
    assert.match(html, /id="hostTitle"[^>]*>共享宿主<\/strong>/);
    assert.match(html, /id="desktopStatus"[^>]*>等待 Desktop<\/span>/);
    assert.match(html, /id="desktopHint"/);
    assert.match(html, /id="writerBanner" hidden/);
    assert.match(html, /href="\/styles\.css\?v=[^"]+"/);
    assert.match(html, /type="module" src="\/app\.js\?v=[^"]+"/);
    assert.match(html, /class="quota-tag" id="refresh"[^>]+aria-label="刷新会话和额度"/);
    assert.match(html, /id="weeklyQuota"[^>]*>--<\/strong>/);
    assert.match(html, /class="goal-status" id="goalStatus" hidden/);
    assert.match(html, /id="effortSelect"[^>]+aria-label="推理强度"/);
    assert.doesNotMatch(html, /polyfill|chrome-extension/);
    const stylesSource = await (await fetch(`${origin}/styles.css`)).text();
    assert.match(stylesSource, /\.shell \{[^}]*grid-template-rows: minmax\(0, 1fr\)/);
    assert.match(stylesSource, /\.messages \{[^}]*grid-row: 3/);
    assert.match(stylesSource, /\.composer \{[^}]*grid-row: 4/);
    const apiResponse = await fetch(`${origin}/api.js`);
    assert.equal(apiResponse.headers.get('cache-control'), 'no-store');
    const apiSource = await apiResponse.text();
    assert.match(apiSource, /class CodexApi/);
    assert.match(apiSource, /request\('initialize'/);
    assert.doesNotMatch(apiSource, /\?token=|this\.token/);
    const appSource = await (await fetch(`${origin}/app.js`)).text();
    assert.match(appSource, /REFRESH_INTERVAL_MS = 30000/);
    assert.match(appSource, /visibilitychange/);
    assert.match(appSource, /request\('fs\/watch'/);
    assert.match(appSource, /method === 'fs\/changed'/);
    assert.match(appSource, /request\('account\/rateLimits\/read'/);
    assert.match(appSource, /method === 'account\/rateLimits\/updated'/);
    assert.match(appSource, /request\('thread\/goal\/get'/);
    assert.match(appSource, /method === 'thread\/goal\/updated'/);
    assert.match(appSource, /already has an active writer/i);
    assert.match(appSource, /request\('thread\/unsubscribe'/);
    assert.match(appSource, /method === 'proxy\/desktop-status'/);
    assert.doesNotMatch(appSource, /request\('thread\/fork'/);
    assert.doesNotMatch(appSource, /request\('thread\/inject_items'/);
    assert.match(appSource, /另一 App Server 正在持有此会话/);
    assert.match(appSource, /effort: elements\.effortSelect\.value \|\| null/);
    const health = await (await fetch(`${origin}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.nativeHostConnected, true);
    assert.equal(health.appServerReady, true);
    assert.equal(health.desktopRelayReady, true);
    assert.equal(health.desktopConnected, false);
    assert.ok(Number.isInteger(health.desktopPort) && health.desktopPort > 0);
    assert.equal((await fetch(`${origin}/favicon.ico`)).status, 204);
    const replaced = await fetch(`${origin}/connection-replaced`);
    assert.equal(replaced.status, 200);
    assert.match(await replaced.text(), /连接已被替换/);

    assert.deepEqual(await (await fetch(`${origin}/api/auth/session`)).json(), { authenticated: false });
    assert.equal((await login(origin, 'wrong-key')).response.status, 401);

    const unauthorized = await openBrowserSocket(`ws://127.0.0.1:${port}/api?client=wrong`);
    const unauthorizedClose = new Promise((resolve) => unauthorized.once('close', (code) => resolve(code)));
    assert.equal(await unauthorizedClose, 4001);

    const authenticated = await login(origin, token);
    assert.equal(authenticated.response.status, 200);
    const setCookie = authenticated.response.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.doesNotMatch(setCookie, /Secure/i);
    assert.deepEqual(await (await fetch(`${origin}/api/auth/session`, {
      headers: { Cookie: authenticated.cookie },
    })).json(), { authenticated: true });
    const secureLogin = await login(origin, token, { 'X-Forwarded-Proto': 'https' });
    assert.match(secureLogin.response.headers.get('set-cookie'), /Secure/i);

    await assert.rejects(openSocket(
      `ws://127.0.0.1:${port}/api?client=evil`,
      authenticated.cookie,
      { headers: { Origin: 'http://evil.example' } },
    ));
    const ws = await openBrowserSocket(
      `ws://127.0.0.1:${port}/api?client=smoke`,
      authenticated.cookie,
    );
    assert.equal((await nextMessage(ws, (message) => message.method === 'proxy/ready')).method, 'proxy/ready');
    assert.equal((await rpc(ws, 1, 'initialize')).method, 'initialize');
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    const threads = await rpc(ws, 2, 'thread/list', { limit: 10 });
    assert.equal(threads.data[0].name, 'Test thread');

    const desktopUrl = `ws://127.0.0.1:${health.desktopPort}/api`;
    await assert.rejects(openSocket(desktopUrl, '', {
      headers: { Origin: 'https://example.invalid' },
    }));
    const desktop = await openSocket(desktopUrl);
    assert.equal((await nextMessage(ws, (message) => (
      message.method === 'proxy/desktop-status' && message.params?.connected === true
    ))).params.connected, true);
    assert.equal((await rpc(desktop, 3, 'initialize')).method, 'initialize');
    assert.equal((await rpc(desktop, 4, 'thread/list', { limit: 10 })).data[0].id, 'thread-1');
    assert.equal(upstream.received.filter((message) => message.method === 'initialize').length, 1);
    assert.equal(upstream.initializeSuccesses, 1);
    assert.equal(upstream.clients.size, 1);
    const desktopClosed = new Promise((resolve) => desktop.once('close', resolve));
    desktop.close();
    await desktopClosed;
    assert.equal((await nextMessage(ws, (message) => (
      message.method === 'proxy/desktop-status' && message.params?.connected === false
    ))).params.connected, false);
    assert.doesNotMatch(logs, /smoke-token/);
    const logoutClose = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    const logout = await fetch(`${origin}/api/auth/logout`, {
      method: 'POST', headers: { Cookie: authenticated.cookie },
    });
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/i);
    assert.equal(await logoutClose, 4001);
    await waitFor(() => upstream.clients.size === 1);
  } finally {
    child.kill();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('newest client supersedes the previous client and rejects its bridge', async () => {
  const port = await freePort();
  const token = 'single-client-token';
  const upstream = await fakeAppServer();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      DESKTOP_PORT: '0',
      TOKEN: token,
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${upstream.address().port}`,
    },
    stdio: 'ignore',
  });

  try {
    const origin = `http://127.0.0.1:${port}`;
    await waitForServer(origin);
    const { cookie } = await login(origin, token);
    const first = await openBrowserSocket(`ws://127.0.0.1:${port}/api?client=first`, cookie);
    await nextMessage(first, (message) => message.method === 'proxy/ready');
    const firstClose = new Promise((resolve) => first.once('close', (code) => resolve(code)));

    const second = await openBrowserSocket(`ws://127.0.0.1:${port}/api?client=second`, cookie);
    assert.equal(await firstClose, 4002);
    await nextMessage(second, (message) => message.method === 'proxy/ready');
    assert.equal((await rpc(second, 1, 'initialize')).method, 'initialize');

    const staleMain = await openBrowserSocket(`ws://127.0.0.1:${port}/api?client=first`, cookie);
    const staleMainClose = new Promise((resolve) => staleMain.once('close', (code) => resolve(code)));
    assert.equal(await staleMainClose, 4002);
    assert.equal((await rpc(second, 2, 'thread/list')).data[0].id, 'thread-1');
    second.close();
  } finally {
    child.kill();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('stale browser heartbeat releases its resumed thread', async () => {
  const port = await freePort();
  const token = 'heartbeat-test-key';
  const upstream = await fakeAppServer();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      DESKTOP_PORT: '0',
      TOKEN: token,
      CLIENT_HEARTBEAT_MS: '25',
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${upstream.address().port}`,
    },
    stdio: 'ignore',
  });

  try {
    const origin = `http://127.0.0.1:${port}`;
    await waitForServer(origin);
    const { cookie } = await login(origin, token);
    const ws = await openBrowserSocket(
      `ws://127.0.0.1:${port}/api?client=stale`,
      cookie,
      { autoPong: false },
    );
    await nextMessage(ws, (message) => message.method === 'proxy/ready');
    await rpc(ws, 1, 'thread/resume', { threadId: 'thread-1' });
    await waitFor(() => upstream.received.some((message) => (
      message.method === 'thread/unsubscribe' && message.params?.threadId === 'thread-1'
    )));
  } finally {
    child.kill();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('auth rejects tampered and expired cookies and rate limits failures', async () => {
  const port = await freePort();
  const token = 'auth-test-key';
  const upstream = await fakeAppServer();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      DESKTOP_PORT: '0',
      TOKEN: token,
      SESSION_TTL_MS: '250',
      CODEX_APP_SERVER_URL: `ws://127.0.0.1:${upstream.address().port}`,
    },
    stdio: 'ignore',
  });

  try {
    const origin = `http://127.0.0.1:${port}`;
    await waitForServer(origin);
    const authenticated = await login(origin, token);
    assert.equal(authenticated.response.status, 200);
    const session = () => fetch(`${origin}/api/auth/session`, {
      headers: { Cookie: authenticated.cookie },
    }).then((response) => response.json());
    assert.deepEqual(await session(), { authenticated: true });

    const last = authenticated.cookie.at(-1);
    const tampered = `${authenticated.cookie.slice(0, -1)}${last === 'a' ? 'b' : 'a'}`;
    assert.deepEqual(await (await fetch(`${origin}/api/auth/session`, {
      headers: { Cookie: tampered },
    })).json(), { authenticated: false });

    await new Promise((resolve) => setTimeout(resolve, 275));
    assert.deepEqual(await session(), { authenticated: false });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await login(origin, 'wrong')).response.status, 401);
    }
    assert.equal((await login(origin, token)).response.status, 429);
    assert.equal((await login(origin, token, { 'CF-Connecting-IP': '203.0.113.8' })).response.status, 200);
  } finally {
    child.kill();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge shares one upstream socket and routes colliding client ids', async () => {
  let connections = 0;
  let initializations = 0;
  let upstreamSocket;
  let serverResponse;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    upstreamSocket = socket;
    connections += 1;
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (!message.method) {
        serverResponse = message;
        return;
      }
      if (message.method === 'initialize') initializations += 1;
      socket.send(JSON.stringify({ id: message.id, result: { method: message.method } }));
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const first = new FakeClient();
  const second = new FakeClient();

  try {
    bridge.attachClient(first);
    bridge.attachClient(second);
    first.emit('message', JSON.stringify({ id: 1, method: 'initialize' }));
    second.emit('message', JSON.stringify({ id: 1, method: 'initialize' }));
    await waitFor(() => first.messages.length === 1 && second.messages.length === 1);
    assert.equal(connections, 1);
    assert.equal(initializations, 1);
    assert.equal(first.messages[0].id, 1);
    assert.equal(second.messages[0].id, 1);

    first.emit('message', JSON.stringify({ id: 7, method: 'first' }));
    second.emit('message', JSON.stringify({ id: 7, method: 'second' }));
    await waitFor(() => first.messages.length === 2 && second.messages.length === 2);
    assert.equal(first.messages[1].result.method, 'first');
    assert.equal(second.messages[1].result.method, 'second');

    upstreamSocket.send(JSON.stringify({ method: 'status/changed', params: {} }));
    await waitFor(() => first.messages.length === 3 && second.messages.length === 3);
    assert.equal(first.messages[2].method, 'status/changed');
    assert.equal(second.messages[2].method, 'status/changed');

    upstreamSocket.send(JSON.stringify({ id: 'app-request', method: 'browser/action', params: {} }));
    await waitFor(() => first.messages.length === 4);
    assert.equal(second.messages.length, 3);
    first.emit('message', JSON.stringify({ id: 'app-request', result: { ok: true } }));
    await waitFor(() => serverResponse != null);
    assert.deepEqual(serverResponse, { id: 'app-request', result: { ok: true } });
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge isolates internal RPC ids from browser ids', async () => {
  const received = [];
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      received.push(message);
      if (message.id == null) return;
      socket.send(JSON.stringify({
        id: message.id,
        result: { source: message.method === 'account/rateLimits/read' ? 'internal' : 'browser' },
      }));
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const client = new FakeClient();

  try {
    bridge.attachClient(client);
    await waitFor(() => upstream.clients.size === 1);
    const internal = bridge.requestInternal('account/rateLimits/read', null);
    client.emit('message', JSON.stringify({ id: 'host:1', method: 'thread/list', params: {} }));
    assert.deepEqual(await internal, { source: 'internal' });
    await waitFor(() => client.messages.length === 1);
    assert.deepEqual(client.messages[0], { id: 'host:1', result: { source: 'browser' } });
    const ids = received.filter((message) => message.id != null).map((message) => message.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.some((id) => String(id).startsWith('host:')));
    assert.ok(ids.some((id) => typeof id === 'number'));
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('server requests are not swallowed by colliding internal ids', () => {
  const bridge = new CodexBridge();
  const client = new FakeClient();
  const timeout = setTimeout(() => {}, 10000);
  timeout.unref();
  bridge.appClients.add(client);
  bridge.internalRequests.set('host:1', {
    method: 'account/rateLimits/read', resolve() {}, reject() {}, timeout,
  });

  try {
    bridge.forwardAppMessage(JSON.stringify({
      id: 'host:1', method: 'item/tool/requestUserInput', params: { questions: [] },
    }));
    assert.equal(bridge.internalRequests.has('host:1'), true);
    assert.equal(bridge.pendingServerRequests.has('host:1'), true);
    assert.deepEqual(client.messages, [{
      id: 'host:1', method: 'item/tool/requestUserInput', params: { questions: [] },
    }]);
  } finally {
    bridge.destroy();
  }
});

test('writer conflict is returned without fork, injection, or file bypass', async () => {
  const methods = [];
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (!message.method) return;
      methods.push(message.method);
      socket.send(JSON.stringify({
        id: message.id,
        error: { code: -32600, message: 'thread thread-1 already has an active writer' },
      }));
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const client = new FakeClient();

  try {
    bridge.attachClient(client);
    client.emit('message', JSON.stringify({
      id: 1, method: 'thread/resume', params: { threadId: 'thread-1' },
    }));
    await waitFor(() => client.messages.length === 1);
    assert.match(client.messages[0].error.message, /active writer/);
    assert.deepEqual(methods, ['thread/resume']);
    assert.ok(!methods.some((method) => ['thread/fork', 'thread/inject_items', 'fs/writeFile'].includes(method)));
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge keeps initialize alive when a newer client replaces its owner', async () => {
  let initializeRequest;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.method === 'initialize') initializeRequest = { socket, message };
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const first = new FakeClient();
  const second = new FakeClient();

  try {
    bridge.attachClient(first);
    first.emit('message', JSON.stringify({ id: 1, method: 'initialize' }));
    await waitFor(() => initializeRequest != null);
    first.close();

    bridge.attachClient(second);
    second.emit('message', JSON.stringify({ id: 2, method: 'initialize' }));
    initializeRequest.socket.send(JSON.stringify({
      id: initializeRequest.message.id,
      result: { ready: true },
    }));

    await waitFor(() => second.messages.length === 1);
    assert.deepEqual(second.messages[0], { id: 2, result: { ready: true } });
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge coalesces and replays thread resume state', async () => {
  let resumeRequest;
  let resumeCount = 0;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.method === 'thread/resume') {
        resumeCount += 1;
        resumeRequest = { socket, message };
      } else if (message.method === 'thread/unsubscribe') {
        socket.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
      }
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const first = new FakeClient();
  const second = new FakeClient();

  try {
    bridge.attachClient(first);
    bridge.attachClient(second);
    first.emit('message', JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    second.emit('message', JSON.stringify({ id: 2, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    await waitFor(() => resumeRequest != null);
    assert.equal(resumeCount, 1);

    resumeRequest.socket.send(JSON.stringify({
      id: resumeRequest.message.id,
      result: {
        thread: { id: 'thread-1' },
        initialTurnsPage: {
          data: [{
            items: [
              {
                result: {
                  _meta: {
                    'codex/toolSurface': {
                      screenshot: { url: 'data:image/jpeg;base64,duplicate' },
                    },
                  },
                  content: [
                    { type: 'text', text: 'keep me' },
                    { type: 'image', data: 'duplicate', mimeType: 'image/jpeg' },
                  ],
                },
              },
              {
                content: [{ type: 'input_image', url: 'data:image/png;base64,user-image' }],
              },
              {
                type: 'mcpToolCall',
                arguments: { large: 'request' },
                result: { content: [{ type: 'text', text: 'large tool output' }] },
              },
              {
                type: 'fileChange',
                changes: [{ path: 'file.js', diff: 'large diff' }],
              },
            ],
          }],
        },
      },
    }));
    await waitFor(() => first.messages.length === 1 && second.messages.length === 1);
    const resumedItems = first.messages[0].result.initialTurnsPage.data[0].items;
    assert.equal(resumedItems[0].result._meta['codex/toolSurface'].screenshot, undefined);
    assert.deepEqual(resumedItems[0].result.content, [{ type: 'text', text: 'keep me' }]);
    assert.equal(resumedItems[1].content[0].url, 'data:image/png;base64,user-image');
    assert.deepEqual(resumedItems[2].arguments, {});
    assert.deepEqual(resumedItems[2].result, { content: [] });
    assert.equal(resumedItems[3].changes[0].diff, '');
    resumeRequest.socket.send(JSON.stringify({
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
    }));
    await waitFor(() => first.messages.length === 2 && second.messages.length === 2);

    first.emit('message', JSON.stringify({ id: 3, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    await waitFor(() => first.messages.length === 4);
    assert.equal(resumeCount, 1);
    assert.equal(first.messages[2].id, 3);
    assert.equal(first.messages[3].method, 'turn/started');

    first.emit('message', JSON.stringify({ id: 4, method: 'thread/unsubscribe', params: { threadId: 'thread-1' } }));
    await waitFor(() => first.messages.length === 5);
    first.emit('message', JSON.stringify({ id: 5, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    await waitFor(() => first.messages.length === 7);
    assert.equal(resumeCount, 1);
    assert.equal(first.messages[5].id, 5);
    assert.equal(first.messages[6].method, 'turn/started');
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('pending resume unsubscribe keeps the remaining client subscribed', async () => {
  const methods = [];
  let resumeRequest;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      methods.push(message.method);
      if (message.method === 'thread/resume') resumeRequest = { socket, message };
      if (message.method === 'thread/unsubscribe') {
        socket.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
      }
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const first = new FakeClient();
  const second = new FakeClient();

  try {
    bridge.attachClient(first);
    bridge.attachClient(second);
    first.emit('message', JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    second.emit('message', JSON.stringify({ id: 2, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    await waitFor(() => resumeRequest != null);

    first.emit('message', JSON.stringify({ id: 3, method: 'thread/unsubscribe', params: { threadId: 'thread-1' } }));
    await waitFor(() => first.messages.length === 1);
    assert.equal(first.messages[0].id, 3);
    assert.deepEqual(methods, ['thread/resume']);

    resumeRequest.socket.send(JSON.stringify({
      id: resumeRequest.message.id,
      result: { thread: { id: 'thread-1' }, initialTurnsPage: { data: [] } },
    }));
    await waitFor(() => second.messages.length === 1);
    assert.equal(first.messages.length, 1);
    assert.equal(bridge.clientThreads.get(first).has('thread-1'), false);
    assert.equal(bridge.clientThreads.get(second).has('thread-1'), true);
    assert.deepEqual(methods, ['thread/resume']);
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('cancelled sole pending resume releases its upstream thread', async () => {
  const methods = [];
  let resumeRequest;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      methods.push(message.method);
      if (message.method === 'thread/resume') resumeRequest = { socket, message };
      if (message.method === 'thread/unsubscribe') {
        socket.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
      }
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const client = new FakeClient();

  try {
    bridge.attachClient(client);
    client.emit('message', JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } }));
    await waitFor(() => resumeRequest != null);
    client.emit('message', JSON.stringify({ id: 2, method: 'thread/unsubscribe', params: { threadId: 'thread-1' } }));
    await waitFor(() => client.messages.length === 1);
    assert.deepEqual(methods, ['thread/resume']);

    resumeRequest.socket.send(JSON.stringify({
      id: resumeRequest.message.id,
      result: { thread: { id: 'thread-1' }, initialTurnsPage: { data: [] } },
    }));
    await waitFor(() => methods.includes('thread/unsubscribe'));
    assert.equal(client.messages.length, 1);
    assert.equal(bridge.trackedThreadIds.has('thread-1'), false);
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge releases a resumed thread when its owner is replaced', async () => {
  const methods = [];
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      methods.push(message.method);
      if (message.method === 'thread/resume') {
        socket.send(JSON.stringify({ id: message.id, result: { thread: { id: 'thread-1' } } }));
      } else if (message.method === 'thread/unsubscribe') {
        socket.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
      }
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const client = new FakeClient();
  const replacement = new FakeClient();

  try {
    bridge.attachClient(client);
    client.emit('message', JSON.stringify({
      id: 1, method: 'thread/resume', params: { threadId: 'thread-1' },
    }));
    await waitFor(() => client.messages.length === 1);
    bridge.attachClient(replacement);
    client.close();
    await waitFor(() => methods.includes('thread/unsubscribe'));
    assert.equal(bridge.resumeCache.has('thread-1'), false);
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge releases a pending started thread after its owner is replaced', async () => {
  const methods = [];
  let startRequest;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      methods.push(message.method);
      if (message.method === 'thread/start') {
        startRequest = { socket, message };
      } else if (message.method === 'thread/unsubscribe') {
        socket.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
      }
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const client = new FakeClient();
  const replacement = new FakeClient();

  try {
    bridge.attachClient(client);
    client.emit('message', JSON.stringify({ id: 1, method: 'thread/start', params: {} }));
    await waitFor(() => startRequest != null);
    client.close();
    bridge.attachClient(replacement);
    startRequest.socket.send(JSON.stringify({
      id: startRequest.message.id,
      result: { thread: { id: 'thread-new' } },
    }));
    await waitFor(() => methods.includes('thread/unsubscribe'));
    assert.equal(bridge.trackedThreadIds.has('thread-new'), false);
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge prefers browser approvals and hands them to Desktop on disconnect', async () => {
  let upstreamSocket;
  let serverResponse;
  const upstream = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => upstream.once('listening', resolve));
  upstream.on('connection', (socket) => {
    upstreamSocket = socket;
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (!message.method) serverResponse = message;
    });
  });

  const bridge = new CodexBridge();
  bridge.appServerUrl = `ws://127.0.0.1:${upstream.address().port}`;
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: bridge.appServerUrl };
  const desktop = new FakeClient();
  const browser = new FakeClient();

  try {
    bridge.attachClient(desktop, false, 'desktop');
    await waitFor(() => upstreamSocket != null);
    bridge.attachClient(browser);
    upstreamSocket.send(JSON.stringify({ id: 'approval-1', method: 'item/tool/requestUserInput', params: {} }));
    await waitFor(() => browser.messages.length === 1);
    assert.equal(desktop.messages.length, 0);
    browser.close();
    await waitFor(() => desktop.messages.length === 1);
    desktop.emit('message', JSON.stringify({ id: 'approval-1', result: { answers: {} } }));
    await waitFor(() => serverResponse != null);
    assert.deepEqual(serverResponse, { id: 'approval-1', result: { answers: {} } });
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge batches consecutive delta notifications before completion', () => {
  const bridge = new CodexBridge();
  const client = new FakeClient();
  bridge.appClients.add(client);

  bridge.forwardAppMessage(JSON.stringify({
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'a' },
  }));
  bridge.forwardAppMessage(JSON.stringify({
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'b' },
  }));
  bridge.forwardAppMessage(JSON.stringify({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1' } },
  }));

  assert.equal(client.messages.length, 2);
  assert.equal(client.messages[0].params.delta, 'ab');
  assert.equal(client.messages[1].method, 'item/completed');
  bridge.destroy();
});

test('bridge caches stable read requests but not thread lists', () => {
  const bridge = new CodexBridge();
  const first = new FakeClient();
  const second = new FakeClient();
  const upstreamMessages = [];
  bridge.appSocket = {
    readyState: WebSocket.OPEN,
    send(raw) { upstreamMessages.push(JSON.parse(raw)); },
  };

  bridge.forwardClientMessage(first, JSON.stringify({
    id: 1,
    method: 'config/read',
    params: { cwd: 'D:\\work' },
  }));
  bridge.forwardAppMessage(JSON.stringify({
    id: upstreamMessages[0].id,
    result: { config: { model: 'test' } },
  }));
  bridge.forwardClientMessage(second, JSON.stringify({
    id: 2,
    method: 'config/read',
    params: { cwd: 'D:\\work' },
  }));
  bridge.forwardClientMessage(second, JSON.stringify({
    id: 3,
    method: 'thread/list',
    params: { limit: 10 },
  }));

  assert.equal(upstreamMessages.length, 2);
  assert.deepEqual(second.messages[0], {
    id: 2,
    result: { config: { model: 'test' } },
  });
  assert.equal(upstreamMessages[1].method, 'thread/list');
});

test('bridge recovers an already initialized upstream after reconnect', () => {
  const bridge = new CodexBridge();
  const client = new FakeClient();
  bridge.appClients.add(client);
  bridge.appRequests.set(1, { method: 'initialize' });
  bridge.initializeRequestId = 1;
  bridge.initializeWaiters.push({ client, id: 'first' });
  bridge.forwardAppMessage(JSON.stringify({ id: 1, result: { ready: true } }));

  bridge.initializeResponse = null;
  bridge.appRequests.set(2, { method: 'initialize' });
  bridge.initializeRequestId = 2;
  bridge.initializeWaiters.push({ client, id: 'second' });
  bridge.forwardAppMessage(JSON.stringify({
    id: 2,
    error: { code: -32600, message: 'Already initialized' },
  }));

  assert.deepEqual(client.messages, [
    { id: 'first', result: { ready: true } },
    { id: 'second', result: { ready: true } },
  ]);
});

test('failed restart does not reuse a stale runtime', async () => {
  const bridge = new CodexBridge();
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: 'ws://stale' };
  bridge.appServerUrl = 'ws://stale';
  bridge.ensureRuntime = async () => { throw new Error('restart failed'); };

  await assert.rejects(bridge.connect('test-client', true), /restart failed/);
  assert.equal(bridge.connected, false);
  assert.equal(bridge.runtime, null);
  assert.equal(bridge.appServerUrl, null);
});

test('native host failure closes stale upstream and clients', () => {
  const bridge = new CodexBridge();
  const client = new FakeClient();
  let socketClosed = false;
  bridge.appClients.add(client);
  bridge.appSocket = { close() { socketClosed = true; } };
  bridge.connected = true;
  bridge.runtime = { localAppServerUrl: 'ws://stale' };
  bridge.appServerUrl = 'ws://stale';

  bridge.failNative(new Error('native host failed'));
  assert.equal(socketClosed, true);
  assert.equal(client.readyState, WebSocket.CLOSED);
  assert.equal(bridge.appSocket, null);
  assert.equal(bridge.connected, false);
  assert.equal(bridge.runtime, null);
  assert.equal(bridge.appServerUrl, null);
});
