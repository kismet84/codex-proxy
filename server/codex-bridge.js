import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';

const EXTENSION_ID = 'hehggadaopoacecdllhhajmbjkdcmajg';
const CLIENT_VERSION = '0.2.0';
const DIRECT_APP_SERVER_URL = process.env.CODEX_APP_SERVER_URL || '';
const HOST_MANIFEST = join(
  process.env.LOCALAPPDATA || '',
  'OpenAI',
  'extension',
  'com.openai.codexextension.json',
);
const CONSTRAINTS = {
  extensionBuildChannel: 'prod',
  extensionId: EXTENSION_ID,
  extensionVersion: CLIENT_VERSION,
  nativeHostName: 'com.openai.codexextension',
  requiredAppServerProtocolVersion: 2,
  requiredNativeHostProtocolVersion: 2,
};
const RESUME_CACHE_LIMIT = 5;
const RESUME_EVENT_BYTES_LIMIT = 8 * 1024 * 1024;
const DELTA_BATCH_MS = 16;
const READ_CACHE_LIMIT = 100;
const READ_CACHE_METHODS = new Set([
  'account/read',
  'collaborationMode/list',
  'config/read',
  'configRequirements/read',
  'experimentalFeature/list',
  'getAuthStatus',
  'model/list',
  'permissionProfile/list',
  'plugin/installed',
]);
const HOST_INITIALIZE_PARAMS = {
  clientInfo: { name: 'codex-proxy-host', title: 'Codex Proxy Host', version: CLIENT_VERSION },
  capabilities: {
    experimentalApi: true,
    requestAttestation: false,
    mcpServerOpenaiFormElicitation: false,
    optOutNotificationMethods: [],
  },
};
const RECONNECT_DELAY_MS = 3000;

function trimHistoryPayload(result) {
  for (const page of [result?.initialTurnsPage, result]) {
    for (const turn of page?.data || []) {
      for (const item of turn.items || []) {
        if (item.type === 'mcpToolCall') {
          item.arguments = {};
          if (item.result) item.result = { content: [] };
        }
        if (item.type === 'fileChange') {
          item.changes = item.changes?.map((change) => ({ ...change, diff: '' }));
        }
        const toolResult = item.result;
        const toolSurface = toolResult?._meta?.['codex/toolSurface'];
        if (toolSurface?.screenshot) delete toolSurface.screenshot;
        if (Array.isArray(toolResult?.content)) {
          toolResult.content = toolResult.content.filter(
            (part) => part?.type !== 'image' || typeof part.data !== 'string',
          );
        }
      }
    }
  }
}

export class CodexBridge {
  constructor() {
    this.connected = false;
    this.ensurePromise = null;
    this.runtime = null;
    this.clientId = 'codex-proxy';
    this.appServerUrl = null;
    this.nativeHost = null;
    this.nativeBuffer = Buffer.alloc(0);
    this.nativeHello = false;
    this.nativeRequestId = 0;
    this.nativeRequests = new Map();
    this.appSocket = null;
    this.appSocketOpenPromise = null;
    this.appSocketReject = null;
    this.appClients = new Set();
    this.clientKinds = new Map();
    this.clientThreads = new Map();
    this.appQueue = [];
    this.appRequests = new Map();
    this.serverRequests = new Map();
    this.pendingServerRequests = new Map();
    this.resumeCache = new Map();
    this.resumeWaiters = new Map();
    this.trackedThreadIds = new Set();
    this.pendingDelta = null;
    this.deltaTimer = null;
    this.readCache = new Map();
    this.appRequestId = 0;
    this.internalRequestId = 0;
    this.internalRequests = new Map();
    this.initializeResponse = null;
    this.lastInitializeResponse = null;
    this.initializeRequestId = null;
    this.initializeWaiters = [];
    this.startPromise = null;
    this.reconnectTimer = null;
    this.destroyed = false;
    this.debug = false;
  }

  async start(clientId = 'codex-proxy', restart = false, debug = false) {
    this.clientId = clientId;
    this.debug = debug;
    this.destroyed = false;
    if (!restart && this.initializeResponse && this.appSocket?.readyState === WebSocket.OPEN) {
      return this.runtime;
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      const runtime = await this.connect(clientId, restart);
      await this.ensureAppSocket(debug);
      if (!this.initializeResponse) {
        const result = await this.requestInternal('initialize', HOST_INITIALIZE_PARAMS);
        this.initializeResponse = { result };
        this.lastInitializeResponse = this.initializeResponse;
        this.sendApp({ method: 'initialized', params: {} });
      }
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      return runtime;
    })();

    try {
      return await this.startPromise;
    } catch (error) {
      this.scheduleReconnect();
      throw error;
    } finally {
      this.startPromise = null;
    }
  }

  async request(method, params = null, timeoutMs = 30000) {
    await this.start(this.clientId, false, this.debug);
    return this.requestInternal(method, params, timeoutMs);
  }

  async connect(clientId = 'codex-proxy', restart = false) {
    this.clientId = clientId;
    if (!restart && this.connected && this.runtime) return this.runtime;
    if (restart) {
      this.closeAppSocket(true);
      this.connected = false;
      this.runtime = null;
      this.appServerUrl = null;
    }
    if (DIRECT_APP_SERVER_URL) {
      this.runtime = { localAppServerUrl: DIRECT_APP_SERVER_URL, appServerProtocolVersion: 2 };
      this.appServerUrl = DIRECT_APP_SERVER_URL;
      this.connected = true;
      return this.runtime;
    }
    const runtime = await this.ensureRuntime(clientId, restart);
    this.runtime = runtime;
    this.appServerUrl = runtime.localAppServerUrl;
    this.connected = true;
    return runtime;
  }

  attachClient(client, debug = false, kind = 'browser') {
    if (!this.appServerUrl) throw new Error('Codex App is not ready');
    this.appClients.add(client);
    this.clientKinds.set(client, kind);
    this.clientThreads.set(client, new Set());
    void this.ensureAppSocket(debug).catch(() => {});
    this.assignPendingServerRequests();

    client.on('message', (data) => this.forwardClientMessage(client, data, debug));
    client.on('close', () => {
      this.appClients.delete(client);
      this.clientKinds.delete(client);
      const ownedThreads = this.clientThreads.get(client) || new Set();
      this.clientThreads.delete(client);
      this.initializeWaiters = this.initializeWaiters.filter((waiter) => waiter.client !== client);
      for (const [threadId, waiters] of this.resumeWaiters) {
        const remaining = waiters.filter((waiter) => waiter.client !== client);
        if (remaining.length === 0) this.resumeWaiters.delete(threadId);
        else this.resumeWaiters.set(threadId, remaining);
      }
      for (const id of this.serverRequests.get(client) || []) {
        const pending = this.pendingServerRequests.get(id);
        if (pending?.client === client) pending.client = null;
      }
      this.serverRequests.delete(client);
      this.assignPendingServerRequests();
      for (const [id, request] of this.appRequests) {
        if (request.client !== client) continue;
        if (request.method === 'thread/start' || request.method === 'thread/fork') request.client = null;
        else this.appRequests.delete(id);
      }
      for (const threadId of ownedThreads) {
        if (!this.hasThreadOwner(threadId)) this.releaseThread(threadId);
      }
    });
  }

  attachDesktopClient(client, debug = false) {
    const queue = [];
    let closed = false;
    const buffer = (data) => queue.push(data);
    const markClosed = () => { closed = true; };
    client.on('message', buffer);
    client.once('close', markClosed);
    const ready = (async () => {
      await this.start(this.clientId, false, debug);
      client.off('message', buffer);
      client.off('close', markClosed);
      if (closed || client.readyState !== WebSocket.OPEN) throw new Error('Desktop client disconnected');
      this.attachClient(client, debug, 'desktop');
      for (const data of queue) this.forwardClientMessage(client, data, debug);
    })();

    ready.catch((error) => {
      client.off('message', buffer);
      client.off('close', markClosed);
      if (client.readyState === WebSocket.OPEN) client.close(1011, 'Codex App unavailable');
      if (debug) console.warn(`[bridge] Desktop relay failed: ${error.message}`);
    });
    return ready;
  }

  ensureAppSocket(debug) {
    if (this.appSocket?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.appSocketOpenPromise) return this.appSocketOpenPromise;
    const socket = new WebSocket(this.appServerUrl, { origin: `chrome-extension://${EXTENSION_ID}` });
    this.appSocket = socket;
    let opened = false;
    this.appSocketOpenPromise = new Promise((resolve, reject) => {
      this.appSocketReject = reject;
      socket.once('open', () => {
        opened = true;
        this.appSocketOpenPromise = null;
        this.appSocketReject = null;
        resolve();
      });
      socket.once('error', (error) => {
        if (!opened) {
          this.appSocketOpenPromise = null;
          this.appSocketReject = null;
          reject(error);
        }
      });
    });
    socket.on('open', () => {
      for (const message of this.appQueue.splice(0)) socket.send(message);
    });
    socket.on('message', (data) => this.forwardAppMessage(data, debug));
    socket.on('close', (code, reason) => {
      if (this.appSocket !== socket) return;
      console.warn(`[bridge] Codex App closed (${code}): ${reason.toString() || 'no reason'}`);
      if (!opened) this.appSocketReject?.(new Error('Codex App connection closed'));
      this.appSocketOpenPromise = null;
      this.appSocketReject = null;
      this.appSocket = null;
      this.initializeResponse = null;
      this.initializeRequestId = null;
      this.initializeWaiters.length = 0;
      this.appQueue.length = 0;
      this.appRequests.clear();
      this.serverRequests.clear();
      this.pendingServerRequests.clear();
      this.resumeCache.clear();
      this.resumeWaiters.clear();
      this.trackedThreadIds.clear();
      this.clientThreads.clear();
      this.clientKinds.clear();
      if (this.deltaTimer) clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
      this.pendingDelta = null;
      this.readCache.clear();
      for (const request of this.internalRequests.values()) {
        clearTimeout(request.timeout);
        request.reject(new Error('Codex App disconnected'));
      }
      this.internalRequests.clear();
      this.connected = false;
      this.runtime = null;
      this.appServerUrl = null;
      for (const client of this.appClients) {
        if (client.readyState === WebSocket.OPEN) client.close(1011, 'Codex App disconnected');
      }
      if (!socket.intentionalClose) this.scheduleReconnect();
    });
    socket.on('error', (error) => console.error(`[bridge] Codex App error: ${error.message}`));
    return this.appSocketOpenPromise;
  }

  sendApp(message) {
    const serialized = JSON.stringify(message);
    if (this.appSocket?.readyState === WebSocket.OPEN) this.appSocket.send(serialized);
    else this.appQueue.push(serialized);
  }

  requestInternal(method, params, timeoutMs = 30000) {
    const id = `host:${++this.internalRequestId}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.internalRequests.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      timeout.unref?.();
      this.internalRequests.set(id, { method, resolve, reject, timeout });
      this.sendApp({ id, method, params });
    });
  }

  releaseThread(threadId) {
    this.resumeCache.delete(threadId);
    this.trackedThreadIds.delete(threadId);
    if (!threadId || this.appSocket?.readyState !== WebSocket.OPEN) return;
    void this.requestInternal('thread/unsubscribe', { threadId }).catch((error) => {
      if (this.debug) console.warn(`[bridge] thread release failed: ${error.message}`);
    });
  }

  hasThreadOwner(threadId, except = null) {
    return [...this.clientThreads].some(
      ([client, threadIds]) => client !== except
        && client.readyState === WebSocket.OPEN
        && threadIds.has(threadId),
    );
  }

  requestClient() {
    const clients = [...this.appClients].filter(
      (client) => client.readyState === WebSocket.OPEN,
    );
    return clients.find((client) => this.clientKinds.get(client) === 'browser')
      || clients[0]
      || null;
  }

  assignPendingServerRequests() {
    const client = this.requestClient();
    if (!client) return;
    for (const [id, pending] of this.pendingServerRequests) {
      if (pending.client != null) continue;
      pending.client = client;
      const ids = this.serverRequests.get(client) || new Set();
      ids.add(id);
      this.serverRequests.set(client, ids);
      client.send(pending.serialized);
    }
  }

  trackClientThread(client, threadId) {
    if (!threadId || !client || client.readyState !== WebSocket.OPEN) return false;
    const threadIds = this.clientThreads.get(client);
    if (!threadIds) return false;
    threadIds.add(threadId);
    this.trackedThreadIds.add(threadId);
    return true;
  }

  untrackClientThread(client, threadId) {
    this.clientThreads.get(client)?.delete(threadId);
    if (!this.hasThreadOwner(threadId)) this.trackedThreadIds.delete(threadId);
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.start(this.clientId, false, this.debug).catch((error) => {
        console.warn(`[bridge] reconnect failed: ${error.message}`);
      });
    }, RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }

  forwardClientMessage(client, data, debug) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (debug) {
      const detail = message.method === 'fs/readFile'
        ? ` ${message.params?.path ?? ''}`
        : '';
      console.debug(
        `${new Date().toISOString()} [bridge] ${this.clientKinds.get(client) || 'client'} -> app: `
        + `${message.method || 'response'} (${message.id ?? 'notification'})${detail}`,
      );
    }

    const serverRequestIds = this.serverRequests.get(client);
    if (message.id != null && !message.method && serverRequestIds?.has(message.id)) {
      serverRequestIds.delete(message.id);
      this.pendingServerRequests.delete(message.id);
      if (serverRequestIds.size === 0) this.serverRequests.delete(client);
      if (this.appSocket?.readyState === WebSocket.OPEN) this.appSocket.send(JSON.stringify(message));
      return;
    }

    if (message.method === 'thread/resume') {
      const threadId = message.params?.threadId;
      const cached = this.resumeCache.get(threadId);
      if (cached) {
        this.trackClientThread(client, threadId);
        this.resumeCache.delete(threadId);
        this.resumeCache.set(threadId, cached);
        client.send(JSON.stringify({ ...cached.response, id: message.id }));
        for (const event of cached.events) client.send(event);
        return;
      }
      const waiters = this.resumeWaiters.get(threadId);
      if (waiters) {
        waiters.push({ client, id: message.id });
        return;
      }
      this.resumeWaiters.set(threadId, [{ client, id: message.id }]);
    }
    if (message.method === 'thread/unsubscribe') {
      const threadId = message.params?.threadId;
      const waiters = this.resumeWaiters.get(threadId) || [];
      const wasWaiting = waiters.some((waiter) => waiter.client === client);
      const remainingWaiters = waiters.filter(
        (waiter) => waiter.client !== client && waiter.client.readyState === WebSocket.OPEN,
      );
      if (remainingWaiters.length > 0) this.resumeWaiters.set(threadId, remainingWaiters);
      else if (waiters.length > 0) this.resumeWaiters.delete(threadId);
      if (
        message.id != null
        && (wasWaiting || remainingWaiters.length > 0 || this.hasThreadOwner(threadId, client))
      ) {
        this.untrackClientThread(client, threadId);
        client.send(JSON.stringify({ id: message.id, result: { status: 'unsubscribed' } }));
        return;
      }
      this.resumeCache.delete(message.params?.threadId);
    }
    const readCacheKey = READ_CACHE_METHODS.has(message.method)
      ? `${message.method}\n${JSON.stringify(message.params ?? null)}`
      : null;
    const cachedRead = this.readCache.get(readCacheKey);
    if (cachedRead) {
      this.readCache.delete(readCacheKey);
      this.readCache.set(readCacheKey, cachedRead);
      client.send(JSON.stringify({ ...cachedRead, id: message.id }));
      return;
    }
    if (message.method === 'initialize' && this.initializeResponse) {
      client.send(JSON.stringify({ ...this.initializeResponse, id: message.id }));
      return;
    }
    if (message.method === 'initialized' && this.initializeResponse) return;
    if (message.method === 'initialize') {
      this.initializeWaiters.push({ client, id: message.id });
      if (this.initializeRequestId != null) return;

      const upstreamId = ++this.appRequestId;
      this.appRequests.set(upstreamId, { method: message.method });
      this.initializeRequestId = upstreamId;
      message.id = upstreamId;
    } else if (message.id != null) {
      const upstreamId = ++this.appRequestId;
      this.appRequests.set(upstreamId, message.method === 'thread/resume'
        ? { method: message.method, threadId: message.params?.threadId }
        : {
            client,
            id: message.id,
            method: message.method,
            threadId: message.params?.threadId,
            readCacheKey,
          });
      message.id = upstreamId;
    }

    const serialized = JSON.stringify(message);
    if (this.appSocket?.readyState === WebSocket.OPEN) this.appSocket.send(serialized);
    else this.appQueue.push(serialized);
  }

  forwardAppMessage(data, debug) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (
      message.id == null
      && message.method?.endsWith('Delta')
      && typeof message.params?.delta === 'string'
    ) {
      this.queueDelta(message);
      return;
    }
    this.flushDelta();
    const internalRequest = message.id == null || typeof message.method === 'string'
      ? null
      : this.internalRequests.get(message.id);
    if (internalRequest) {
      this.internalRequests.delete(message.id);
      clearTimeout(internalRequest.timeout);
      if (message.error) {
        const error = new Error(message.error.message || `${internalRequest.method} failed`);
        error.code = message.error.code;
        internalRequest.reject(error);
      } else {
        internalRequest.resolve(message.result);
      }
      return;
    }
    const responseRequest = message.id == null ? null : this.appRequests.get(message.id);
    if (
      !message.error
      && (
        responseRequest?.method === 'thread/resume'
        || responseRequest?.method === 'thread/read'
        || responseRequest?.method === 'thread/turns/list'
      )
    ) {
      trimHistoryPayload(message.result);
    }
    if (debug) {
      const result = message.result ?? message.error;
      const shape = result && typeof result === 'object'
        ? Object.keys(result).join(',')
        : typeof result;
      console.debug(
        `${new Date().toISOString()} [bridge] app -> browser: `
        + `${message.method || responseRequest?.method || 'response'} `
        + `(${message.id ?? 'notification'}, ${Buffer.byteLength(JSON.stringify(message))} bytes, ${shape})`
        + (message.error?.message ? ` ${message.error.message}` : ''),
      );
    }

    if (message.id != null && typeof message.method === 'string') {
      const client = this.requestClient();
      if (!client) {
        if (this.appSocket?.readyState === WebSocket.OPEN) {
          this.appSocket.send(JSON.stringify({
            id: message.id,
            error: { code: -32000, message: 'No proxy client available' },
          }));
        }
        return;
      }
      const ids = this.serverRequests.get(client) || new Set();
      ids.add(message.id);
      this.serverRequests.set(client, ids);
      const serialized = JSON.stringify(message);
      this.pendingServerRequests.set(message.id, { client, serialized });
      client.send(serialized);
      return;
    }

    if (message.id != null) {
      const request = this.appRequests.get(message.id);
      if (!request) return;
      this.appRequests.delete(message.id);
      if (request.method === 'initialize') {
        this.initializeRequestId = null;
        const response = message.error?.message === 'Already initialized' && this.lastInitializeResponse
          ? { ...this.lastInitializeResponse, id: message.id }
          : message;
        if (!response.error) {
          this.initializeResponse = response;
          this.lastInitializeResponse = response;
        }
        for (const waiter of this.initializeWaiters.splice(0)) {
          if (waiter.client.readyState === WebSocket.OPEN) {
            waiter.client.send(JSON.stringify({ ...response, id: waiter.id }));
          }
        }
        return;
      }
      if (request.method === 'thread/resume' && request.threadId && !message.error) {
        const liveWaiters = (this.resumeWaiters.get(request.threadId) || []).filter(
          (waiter) => waiter.client.readyState === WebSocket.OPEN,
        );
        for (const waiter of liveWaiters) this.trackClientThread(waiter.client, request.threadId);
        if (liveWaiters.length === 0) {
          this.resumeWaiters.delete(request.threadId);
          if (!this.hasThreadOwner(request.threadId)) this.releaseThread(request.threadId);
          return;
        }
        this.resumeCache.delete(request.threadId);
        this.resumeCache.set(request.threadId, {
          response: message,
          events: [],
          eventBytes: 0,
        });
        while (this.resumeCache.size > RESUME_CACHE_LIMIT) {
          this.resumeCache.delete(this.resumeCache.keys().next().value);
        }
      }
      if (!message.error && (request.method === 'thread/start' || request.method === 'thread/fork')) {
        const threadId = message.result?.thread?.id || message.result?.threadId;
        if (threadId) {
          if (!this.trackClientThread(request.client, threadId)) {
            this.trackedThreadIds.add(threadId);
            this.releaseThread(threadId);
            return;
          }
        }
      }
      if (!message.error && request.method === 'thread/unsubscribe') {
        this.untrackClientThread(request.client, request.threadId);
      }
      if (request.method === 'thread/resume') {
        const cached = this.resumeCache.get(request.threadId);
        for (const waiter of this.resumeWaiters.get(request.threadId) || []) {
          if (waiter.client.readyState !== WebSocket.OPEN) continue;
          waiter.client.send(JSON.stringify({ ...(cached?.response ?? message), id: waiter.id }));
        }
        this.resumeWaiters.delete(request.threadId);
        return;
      }
      if (request.readCacheKey) {
        this.readCache.delete(request.readCacheKey);
        this.readCache.set(request.readCacheKey, message);
        while (this.readCache.size > READ_CACHE_LIMIT) {
          this.readCache.delete(this.readCache.keys().next().value);
        }
      }
      if (request.client?.readyState === WebSocket.OPEN) {
        request.client.send(JSON.stringify({ ...message, id: request.id }));
      }
      return;
    }

    this.forwardNotification(message);
  }

  queueDelta(message) {
    const key = [
      message.method,
      message.params.threadId,
      message.params.turnId,
      message.params.itemId,
    ].join('\n');
    if (this.pendingDelta?.key === key) {
      this.pendingDelta.message.params.delta += message.params.delta;
      return;
    }
    this.flushDelta();
    this.pendingDelta = { key, message };
    this.deltaTimer = setTimeout(() => this.flushDelta(), DELTA_BATCH_MS);
    this.deltaTimer.unref?.();
  }

  flushDelta() {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = null;
    const pending = this.pendingDelta;
    this.pendingDelta = null;
    if (pending) this.forwardNotification(pending.message);
  }

  forwardNotification(message) {
    const serialized = JSON.stringify(message);
    const cached = this.resumeCache.get(message.params?.threadId);
    if (cached) {
      cached.eventBytes += Buffer.byteLength(serialized);
      if (cached.eventBytes > RESUME_EVENT_BYTES_LIMIT) this.resumeCache.delete(message.params.threadId);
      else cached.events.push(serialized);
    }
    for (const client of this.appClients) {
      if (client.readyState === WebSocket.OPEN) client.send(serialized);
    }
  }

  closeAppSocket(closeClients = false) {
    const socket = this.appSocket;
    if (socket) socket.intentionalClose = true;
    this.appSocket = null;
    this.appSocketReject?.(new Error('Codex App connection closed'));
    this.appSocketOpenPromise = null;
    this.appSocketReject = null;
    this.initializeResponse = null;
    this.initializeRequestId = null;
    this.initializeWaiters.length = 0;
    this.appQueue.length = 0;
    this.appRequests.clear();
    this.serverRequests.clear();
    this.pendingServerRequests.clear();
    this.resumeCache.clear();
    this.resumeWaiters.clear();
    this.trackedThreadIds.clear();
    this.clientThreads.clear();
    this.clientKinds.clear();
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = null;
    this.pendingDelta = null;
    this.readCache.clear();
    for (const request of this.internalRequests.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error('Codex App connection closed'));
    }
    this.internalRequests.clear();
    socket?.close();
    if (closeClients) {
      for (const client of this.appClients) {
        if (client.readyState === WebSocket.OPEN) client.close(1012, 'Codex App restarting');
      }
      this.appClients.clear();
    }
  }

  async ensureRuntime(clientId, restart = false) {
    if (this.ensurePromise) {
      const runtime = await this.ensurePromise;
      if (!restart) return runtime;
      return this.requestNative('codexRuntime/restart', {
        constraints: CONSTRAINTS,
        clientId,
        reason: 'client_retry',
      }, 30000);
    }
    this.startNativeHost();
    this.ensurePromise = (async () => {
      if (!this.nativeHello) {
        await this.requestNative('codexRuntime/hello', { constraints: CONSTRAINTS }, 5000);
        this.nativeHello = true;
      }
      return this.requestNative(restart ? 'codexRuntime/restart' : 'codexRuntime/ensure', {
        constraints: CONSTRAINTS,
        clientId,
        ...(restart ? { reason: 'client_retry' } : {}),
      }, 30000);
    })();

    try {
      return await this.ensurePromise;
    } finally {
      this.ensurePromise = null;
    }
  }

  startNativeHost() {
    if (this.nativeHost) return;
    const manifest = JSON.parse(readFileSync(HOST_MANIFEST, 'utf8'));
    const host = spawn(
      manifest.path,
      [`chrome-extension://${EXTENSION_ID}/`, '0'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    this.nativeHost = host;
    this.nativeBuffer = Buffer.alloc(0);
    host.stdout.on('data', (data) => this.handleNativeData(data));
    host.stderr.resume();
    host.on('error', (error) => this.failNative(error));
    host.on('exit', (code) => {
      if (this.nativeHost !== host) return;
      this.failNative(new Error(`native host exited (${code ?? 'unknown'})`));
    });
  }

  requestNative(method, params, timeoutMs) {
    const id = `codex-proxy:${++this.nativeRequestId}`;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const frame = Buffer.allocUnsafe(body.length + 4);
    frame.writeUInt32LE(body.length);
    body.copy(frame, 4);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.nativeRequests.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.nativeRequests.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      this.nativeHost.stdin.write(frame);
    });
  }

  handleNativeData(data) {
    this.nativeBuffer = Buffer.concat([this.nativeBuffer, data]);
    while (this.nativeBuffer.length >= 4) {
      const length = this.nativeBuffer.readUInt32LE(0);
      if (length > 16 * 1024 * 1024) {
        this.nativeHost.kill();
        this.failNative(new Error('native host message too large'));
        return;
      }
      if (this.nativeBuffer.length < length + 4) return;
      const message = JSON.parse(this.nativeBuffer.subarray(4, length + 4));
      this.nativeBuffer = this.nativeBuffer.subarray(length + 4);
      const pending = this.nativeRequests.get(String(message.id));
      if (!pending) continue;
      this.nativeRequests.delete(String(message.id));
      if (message.error) pending.reject(new Error(message.error.message || 'native host request failed'));
      else pending.resolve(message.result);
    }
  }

  failNative(error) {
    this.closeAppSocket(true);
    this.nativeHost = null;
    this.nativeHello = false;
    this.connected = false;
    this.runtime = null;
    this.appServerUrl = null;
    for (const request of this.nativeRequests.values()) request.reject(error);
    this.nativeRequests.clear();
    this.scheduleReconnect();
  }

  destroy() {
    this.destroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.closeAppSocket(true);
    this.connected = false;
    this.runtime = null;
    this.appServerUrl = null;
    this.nativeHost?.kill();
    this.nativeHost = null;
    this.nativeHello = false;
  }
}
