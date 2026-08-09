export class CodexApi extends EventTarget {
  constructor() {
    super();
    this.requestId = 0;
    this.pending = new Map();
    this.socket = null;
    this.desktopConnected = false;
  }

  async connect() {
    const clientKey = 'codex-proxy.client-id';
    const clientId = sessionStorage.getItem(clientKey) || crypto.randomUUID();
    sessionStorage.setItem(clientKey, clientId);
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${location.host}/api?client=${encodeURIComponent(clientId)}`;

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;
      let settled = false;

      socket.addEventListener('message', async (event) => {
        const message = JSON.parse(event.data);
        if (message.method === 'proxy/ready') {
          try {
            this.desktopConnected = Boolean(message.params?.desktopConnected);
            await this.initialize();
            settled = true;
            resolve();
          } catch (error) {
            socket.close();
            reject(error);
          }
          return;
        }
        if (message.method === 'proxy/error') {
          reject(new Error(message.params?.message || 'Codex Native Host unavailable'));
          return;
        }
        this.handleMessage(message);
      });
      socket.addEventListener('close', (event) => {
        for (const { reject: rejectRequest } of this.pending.values()) {
          rejectRequest(new Error(`Connection closed (${event.code})`));
        }
        this.pending.clear();
        if (event.code === 4002) {
          location.replace('/connection-replaced');
          return;
        }
        if (event.code === 4001) {
          this.dispatchEvent(new CustomEvent('unauthorized'));
          if (!settled) reject(new Error('登录已过期'));
          return;
        }
        this.dispatchEvent(new CustomEvent('close', { detail: event }));
        if (!settled) reject(new Error(`Connection closed (${event.code})`));
      });
      socket.addEventListener('error', () => {
        if (!settled) reject(new Error('WebSocket connection failed'));
      });
    });
  }

  disconnect() {
    this.socket?.close(1000, 'logout');
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'codex-proxy-web', title: 'Codex Proxy Web', version: '0.2.0' },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        mcpServerOpenaiFormElicitation: false,
        optOutNotificationMethods: [],
      },
    });
    this.notify('initialized', {});
  }

  request(method, params = {}) {
    const id = `web:${++this.requestId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method, params = {}) {
    this.send({ method, params });
  }

  respond(id, result, error) {
    this.send(error ? { id, error } : { id, result });
  }

  send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('Codex is not connected');
    this.socket.send(JSON.stringify(message));
  }

  handleMessage(message) {
    if (message.id != null && typeof message.method === 'string') {
      this.dispatchEvent(new CustomEvent('request', { detail: message }));
      return;
    }
    if (message.id != null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'Codex request failed'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) {
      this.dispatchEvent(new CustomEvent('notification', { detail: message }));
    }
  }
}
