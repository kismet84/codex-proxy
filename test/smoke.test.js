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

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function rpc(ws, id, method, data) {
  return new Promise((resolve, reject) => {
    const onMessage = (raw) => {
      const message = JSON.parse(raw);
      if (message.id !== id) return;
      ws.off('message', onMessage);
      if (message.error) reject(new Error(message.error));
      else resolve(message.data);
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ id, method, data }));
  });
}

function nextEvent(ws, event) {
  return new Promise((resolve) => {
    const onMessage = (raw) => {
      const message = JSON.parse(raw);
      if (message.event !== event) return;
      ws.off('message', onMessage);
      resolve(message.args);
    };
    ws.on('message', onMessage);
  });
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

test('proxy HTTP, auth, RPC, storage, and bridge smoke', async () => {
  const port = await freePort();
  const token = 'smoke-token';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), TOKEN: token },
    stdio: 'ignore',
  });

  try {
    const origin = `http://127.0.0.1:${port}`;
    await waitForServer(origin);
    const html = await (await fetch(origin)).text();
    assert.match(html, /__CODEX_PROXY_TOKEN__="smoke-token"/);
    assert.match(html, /<script src="\/polyfill\.js\?v=\d+"><\/script>/);
    const polyfill = await fetch(`${origin}/polyfill.js`);
    assert.match(polyfill.headers.get('cache-control'), /immutable/);
    const polyfillSource = await polyfill.text();
    assert.match(polyfillSource, /sessionStorage\.getItem\(CLIENT_ID_KEY\)/);
    assert.match(polyfillSource, /window\.location\.replace\('\/connection-replaced'\)/);
    assert.match(polyfillSource, /url\.hostname === 'ab\.chatgpt\.com'/);
    assert.match(polyfillSource, /3446105535/);
    assert.match(polyfillSource, /url\.pathname === '\/ces\/v1\/rgstr'/);
    assert.match(polyfillSource, /warning\.includes\('required id_type "userID"'\)/);
    assert.equal((await fetch(`${origin}/favicon.ico`)).status, 204);
    const replaced = await fetch(`${origin}/connection-replaced`);
    assert.equal(replaced.status, 200);
    assert.match(await replaced.text(), /连接已被替换/);

    const unauthorized = await openSocket(`ws://127.0.0.1:${port}/?token=wrong`);
    const unauthorizedClose = new Promise((resolve) => unauthorized.once('close', (code) => resolve(code)));
    assert.equal(await unauthorizedClose, 4001);

    const ws = await openSocket(`ws://127.0.0.1:${port}/?token=${token}&client=smoke`);
    assert.equal((await rpc(ws, 1, 'runtime.getManifest')).name, 'ChatGPT');
    const [activeTab] = (await rpc(ws, 2, 'tabs.query', { info: { active: true, currentWindow: true } })).tabs;
    assert.equal(activeTab.url, `${origin}/`);
    assert.equal((await rpc(ws, 3, 'tabs.get', { tabId: 1 })).tab.id, 1);
    assert.equal(
      (await rpc(ws, 4, 'storage.session.get', {
        keys: ['codex.chromeExtensionSidepanel.routeSessionId'],
      })).data['codex.chromeExtensionSidepanel.routeSessionId'],
      'codex-proxy',
    );
    const storageChanged = nextEvent(ws, 'storage.onChanged');
    await rpc(ws, 5, 'storage.local.set', { items: { probe: 'saved' } });
    assert.deepEqual(await storageChanged, [{ probe: { newValue: 'saved' } }, 'local']);
    assert.deepEqual(await rpc(ws, 6, 'storage.local.get', { keys: ['probe'] }), { data: { probe: 'saved' } });
    ws.close();

    const bridge = await openSocket(`ws://127.0.0.1:${port}/codex-bridge?token=${token}&client=smoke`);
    bridge.close();
  } finally {
    child.kill();
  }
});

test('newest client supersedes the previous client and rejects its bridge', async () => {
  const port = await freePort();
  const token = 'single-client-token';
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), TOKEN: token },
    stdio: 'ignore',
  });

  try {
    await waitForServer(`http://127.0.0.1:${port}`);
    const first = await openSocket(`ws://127.0.0.1:${port}/?token=${token}&client=first`);
    const firstClose = new Promise((resolve) => first.once('close', (code) => resolve(code)));

    const second = await openSocket(`ws://127.0.0.1:${port}/?token=${token}&client=second`);
    assert.equal(await firstClose, 4002);
    assert.equal((await rpc(second, 1, 'runtime.getManifest')).name, 'ChatGPT');

    const staleBridge = await openSocket(`ws://127.0.0.1:${port}/codex-bridge?token=${token}&client=first`);
    const staleBridgeClose = new Promise((resolve) => staleBridge.once('close', (code) => resolve(code)));
    assert.equal(await staleBridgeClose, 4002);

    const staleMain = await openSocket(`ws://127.0.0.1:${port}/?token=${token}&client=first`);
    const staleMainClose = new Promise((resolve) => staleMain.once('close', (code) => resolve(code)));
    assert.equal(await staleMainClose, 4002);
    assert.equal((await rpc(second, 2, 'runtime.getManifest')).name, 'ChatGPT');
    second.close();
  } finally {
    child.kill();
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
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge hands pending server requests to the replacement client', async () => {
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
  const first = new FakeClient();
  const second = new FakeClient();

  try {
    bridge.attachClient(first);
    await waitFor(() => upstreamSocket != null);
    upstreamSocket.send(JSON.stringify({ id: 'approval-1', method: 'item/tool/requestUserInput', params: {} }));
    await waitFor(() => first.messages.length === 1);
    first.close();
    bridge.attachClient(second);
    await waitFor(() => second.messages.length === 1);
    second.emit('message', JSON.stringify({ id: 'approval-1', result: { answers: {} } }));
    await waitFor(() => serverResponse != null);
    assert.deepEqual(serverResponse, { id: 'approval-1', result: { answers: {} } });
  } finally {
    bridge.destroy();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('bridge skips non-core app payloads and plugin images', () => {
  const bridge = new CodexBridge();
  const client = new FakeClient();

  bridge.forwardClientMessage(client, JSON.stringify({ id: 1, method: 'app/list' }));
  bridge.forwardClientMessage(client, JSON.stringify({
    id: 2,
    method: 'fs/readFile',
    params: { path: 'C:\\cache\\plugins\\demo\\assets\\logo.png' },
  }));

  assert.deepEqual(client.messages[0], {
    id: 1,
    result: { data: [], nextCursor: null },
  });
  assert.equal(client.messages[1].id, 2);
  assert.ok(client.messages[1].result.dataBase64.length < 200);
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
