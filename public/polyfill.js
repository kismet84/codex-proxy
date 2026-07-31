(function () {
  'use strict';

  const loc = window.location;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams(loc.search);
  const DEBUG = params.has('debug');
  const originalWarn = console.warn.bind(console);
  console.warn = (...args) => {
    const warning = args.map(String).join(' ');
    if (warning.includes('[Statsig]') && warning.includes('required id_type "userID"')) return;
    originalWarn(...args);
  };
  if (DEBUG) {
    const originalError = console.error.bind(console);
    console.error = (...args) => {
      for (const arg of args) {
        if (arg instanceof AggregateError) {
          for (const error of arg.errors) {
            originalError('[polyfill] aggregate cause', error?.stack || String(error));
          }
        }
      }
      originalError(...args);
    };
  }
  const TOKEN = params.get('token') || globalThis.__CODEX_PROXY_TOKEN__ || 'codex-proxy-dev';
  const CLIENT_ID_KEY = 'codexProxyClientId';
  const CLIENT_ID = sessionStorage.getItem(CLIENT_ID_KEY)
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  sessionStorage.setItem(CLIENT_ID_KEY, CLIENT_ID);
  const WS_URL = `${proto}//${loc.host}?token=${encodeURIComponent(TOKEN)}&client=${encodeURIComponent(CLIENT_ID)}`;
  const MANIFEST = {
    name: 'ChatGPT',
    version: '1.2.27236.6274',
    description: 'Control your browser with ChatGPT.',
    manifest_version: 3,
  };
  const VIRTUAL_TAB = {
    id: 1,
    windowId: 1,
    index: 0,
    active: true,
    highlighted: true,
    pinned: false,
    incognito: false,
    status: 'complete',
    title: 'Codex',
    url: `${loc.origin}/`,
  };
  const nativeFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = (input, init) => {
    let url;
    try {
      url = new URL(typeof input === 'string' ? input : input.url || String(input), loc.href);
    } catch {
      return nativeFetch(input, init);
    }

    if (url.hostname === 'ab.chatgpt.com' && url.pathname === '/v1/initialize') {
      return Promise.resolve(new Response(JSON.stringify({
        has_updates: true,
        time: Date.now(),
        feature_gates: {
          3446105535: {
            name: '3446105535',
            value: true,
            rule_id: 'codex-proxy',
            secondary_exposures: [],
          },
        },
        dynamic_configs: {},
        layer_configs: {},
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    if (url.hostname === 'chatgpt.com' && url.pathname === '/ces/v1/rgstr') {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return nativeFetch(input, init);
  };

  let ws = null;
  let connected = false;
  let msgId = 1;
  const resolvers = new Map();
  const pendingMessages = [];

  const eventListeners = {};

  function onServerEvent(eventName, args) {
    const list = eventListeners[eventName];
    if (list) {
      for (const fn of list) {
        try { fn(...(args || [])); } catch (e) { console.error('[polyfill] event error', e); }
      }
    }
  }

  function handleMessage(event) {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }

    if (data.id === undefined && data.event) {
      onServerEvent(data.event, data.args);
      return;
    }

    const resolver = resolvers.get(data.id);
    if (!resolver) return;
    resolvers.delete(data.id);
    if (DEBUG) console.debug('[polyfill] response', resolver.method, data.error ? 'error' : 'ok');
    if (data.error) resolver.reject(new Error(data.error));
    else resolver.resolve(data.data);
  }

  function connect() {
    ws = new WebSocket(WS_URL);

    ws.onopen = () => {
      connected = true;
      for (const message of pendingMessages.splice(0)) ws.send(message);
    };

    ws.onmessage = handleMessage;

    ws.onclose = (event) => {
      connected = false;
      for (const [, r] of resolvers) r.reject(new Error('disconnected'));
      resolvers.clear();
      pendingMessages.length = 0;
      if (event.code === 4002) {
        window.location.replace('/connection-replaced');
        return;
      }
      setTimeout(connect, 1000);
    };

    ws.onerror = () => ws.close();
  }

  function send(method, data) {
    return new Promise((resolve, reject) => {
      const id = msgId++;
      resolvers.set(id, { resolve, reject, method });
      if (DEBUG) console.debug('[polyfill] request', method);
      const message = JSON.stringify({ id, method, data });
      if (connected) {
        ws.send(message);
      } else {
        pendingMessages.push(message);
      }
    });
  }

  connect();

  function makeEvent(name) {
    if (!eventListeners[name]) eventListeners[name] = [];
    return {
      addListener(fn) { eventListeners[name].push(fn); },
      removeListener(fn) {
        eventListeners[name] = eventListeners[name].filter(f => f !== fn);
      },
      hasListener(fn) { return eventListeners[name]?.includes(fn) || false; },
    };
  }

  function pSend(method, data) { return send(method, data); }

  function callbackWrap(promise, cb) {
    if (typeof cb !== 'function') {
      if (DEBUG) console.debug('[polyfill] promise result');
      return promise;
    }
    promise.then(v => {
      if (DEBUG) console.debug('[polyfill] callback result');
      chrome.runtime.lastError = null;
      cb(v);
    }).catch(err => {
      chrome.runtime.lastError = { message: err.message };
      cb();
    });
    return undefined;
  }

  const runtime = {
    id: 'hehggadaopoacecdllhhajmbjkdcmajg',
    lastError: null,

    getManifest() {
      return MANIFEST;
    },

    getURL(path) {
      return new URL(String(path || '').replace(/^\//, ''), `${loc.origin}/`).href;
    },

    getPlatformInfo(cb) {
      return callbackWrap(Promise.resolve({ os: 'win', arch: 'x86-64' }), cb);
    },

    sendMessage(message, optsOrCb, maybeCb) {
      let cb;
      if (typeof optsOrCb === 'function') cb = optsOrCb;
      else if (typeof maybeCb === 'function') cb = maybeCb;
      return callbackWrap(pSend('runtime.sendMessage', { message }), cb);
    },

    connect(connectInfo) {
      const portId = Math.random().toString(36).slice(2);
      return {
        name: connectInfo?.name || '',
        sender: { id: runtime.id },
        postMessage(msg) { pSend('runtime.sendMessage', { message: msg, portId }).catch(() => {}); },
        disconnect() { pSend('runtime.disconnect', { portId }).catch(() => {}); },
        onMessage: makeEvent('runtime.onMessage'),
        onDisconnect: makeEvent('runtime.onDisconnect'),
      };
    },

    onMessage: makeEvent('runtime.onMessage'),
    onConnect: makeEvent('runtime.onConnect'),
    onInstalled: makeEvent('runtime.onInstalled'),
  };

  function makeStorage(area) {
    return {
      get(keys, cb) {
        return callbackWrap(pSend(`storage.${area}.get`, { keys }).then((r) => {
          const value = r.data || {};
          if (DEBUG) console.debug('[polyfill] storage result', area, Object.keys(value).join(','));
          return value;
        }), cb);
      },
      set(items, cb) { return callbackWrap(pSend(`storage.${area}.set`, { items }), cb); },
      remove(keys, cb) { return callbackWrap(pSend(`storage.${area}.remove`, { keys }), cb); },
      clear(cb) { return callbackWrap(pSend(`storage.${area}.clear`), cb); },
      getBytesInUse(keys, cb) { return callbackWrap(Promise.resolve(0), cb); },
      onChanged: makeEvent('storage.onChanged'),
    };
  }

  const storage = {
    local: makeStorage('local'),
    session: makeStorage('session'),
    sync: makeStorage('sync'),
    managed: makeStorage('managed'),
    onChanged: makeEvent('storage.onChanged'),
  };

  const tabs = {
    query(info, cb) {
      return callbackWrap(Promise.resolve(info?.active === true ? [VIRTUAL_TAB] : []), cb);
    },
    get(tabId, cb) {
      return callbackWrap(Promise.resolve(Number(tabId) === VIRTUAL_TAB.id ? VIRTUAL_TAB : null), cb);
    },
    create(props, cb) { return callbackWrap(pSend('tabs.create', { props }), cb); },
    update(tabId, props, cb) { return callbackWrap(pSend('tabs.update', { tabId, props }), cb); },
    remove(ids, cb) { return callbackWrap(pSend('tabs.remove', { ids }), cb); },
    onCreated: makeEvent('tabs.onCreated'),
    onUpdated: makeEvent('tabs.onUpdated'),
    onActivated: makeEvent('tabs.onActivated'),
    onRemoved: makeEvent('tabs.onRemoved'),
    onReplaced: makeEvent('tabs.onReplaced'),
  };

  const windows = {
    getCurrent(info, cb) {
      if (typeof info === 'function') { cb = info; info = undefined; }
      return callbackWrap(Promise.resolve({ id: 1, state: 'normal', focused: true }), cb);
    },
    get(id, info, cb) { return callbackWrap(pSend('windows.get', { id, info }), cb); },
    getAll(info, cb) {
      return callbackWrap(Promise.resolve([{ id: 1, state: 'normal', focused: true }]), cb);
    },
    create(data, cb) { return callbackWrap(pSend('windows.create', { data }), cb); },
    update(id, info, cb) { return callbackWrap(pSend('windows.update', { id, info }), cb); },
    remove(id, cb) { return callbackWrap(pSend('windows.remove', { id }), cb); },
    onCreated: makeEvent('windows.onCreated'),
    onRemoved: makeEvent('windows.onRemoved'),
    onFocusChanged: makeEvent('windows.onFocusChanged'),
  };

  const sidePanel = {
    getOptions(cb) { return callbackWrap(pSend('sidePanel.getOptions').then(r => r.options || { enabled: true }), cb); },
    setOptions(opts, cb) { return callbackWrap(pSend('sidePanel.setOptions', { opts }), cb); },
    open(opts, cb) { return callbackWrap(pSend('sidePanel.open', { opts }), cb); },
  };

  const action = {
    setTitle(d, cb) { return callbackWrap(pSend('action.setTitle', { d }), cb); },
    setBadgeText(d, cb) { return callbackWrap(pSend('action.setBadgeText', { d }), cb); },
    setBadgeBackgroundColor(d, cb) { return callbackWrap(pSend('action.setBadgeBackgroundColor', { d }), cb); },
    setIcon(d, cb) { return callbackWrap(pSend('action.setIcon', { d }), cb); },
    getUserSettings(cb) { return callbackWrap(pSend('action.getUserSettings').then(r => r.settings || {}), cb); },
    onClicked: makeEvent('action.onClicked'),
    onUserSettingsChanged: makeEvent('action.onUserSettingsChanged'),
  };

  const commands = {
    getAll(cb) { return callbackWrap(Promise.resolve([]), cb); },
    onCommand: makeEvent('commands.onCommand'),
  };

  const permissions = {
    request(p, cb) { return callbackWrap(pSend('permissions.request', { p }).then(r => r.granted !== false), cb); },
    contains(p, cb) { return callbackWrap(pSend('permissions.contains', { p }).then(r => r.granted !== false), cb); },
    remove(p, cb) { return callbackWrap(Promise.resolve(true), cb); },
    getAll(cb) { return callbackWrap(Promise.resolve({ permissions: [], origins: [] }), cb); },
    onAdded: makeEvent('permissions.onAdded'),
    onRemoved: makeEvent('permissions.onRemoved'),
  };

  const downloads = {
    download(opts, cb) { return callbackWrap(pSend('downloads.download', { opts }).then(r => r.downloadId ?? 0), cb); },
    search(q, cb) { return callbackWrap(pSend('downloads.search', { q }).then(r => r.downloads || []), cb); },
    open(id, cb) { return callbackWrap(pSend('downloads.open', { id }), cb); },
    show(id, cb) { return callbackWrap(pSend('downloads.show', { id }), cb); },
    erase(q, cb) { return callbackWrap(pSend('downloads.erase', { q }), cb); },
    onCreated: makeEvent('downloads.onCreated'),
    onChanged: makeEvent('downloads.onChanged'),
    onErased: makeEvent('downloads.onErased'),
  };

  const i18n = {
    getMessage(name) { return ({ appName: 'ChatGPT', appDesc: '' })[name] || ''; },
    getUILanguage() { return navigator.language || 'en'; },
    getAcceptLanguages(cb) {
      const langs = navigator.languages || ['en'];
      if (cb) cb(langs);
      return Promise.resolve(langs);
    },
  };

  const chrome = {
    runtime, storage, tabs, windows, sidePanel, action, commands, permissions, downloads, i18n,
    extension: {
      getURL: (p) => p,
      inIncognitoContext: false,
      getBackgroundPage: () => null,
      getViews: () => [],
      isAllowedIncognitoAccess: () => Promise.resolve(false),
    },
    browserAction: {
      setTitle: action.setTitle,
      setBadgeText: action.setBadgeText,
      setBadgeBackgroundColor: action.setBadgeBackgroundColor,
      setIcon: action.setIcon,
      onClicked: action.onClicked,
    },
  };

  if (window.chrome && typeof window.chrome === 'object') Object.assign(window.chrome, chrome);
  else window.chrome = chrome;
  window.browser = window.chrome;

  console.log('[polyfill] Chrome extension API polyfill active via', `${proto}//${loc.host}`);
})();
