import { CodexApi } from './api.js';

const config = globalThis.__CODEX_PROXY_CONFIG__;
const elements = Object.fromEntries(
  [
    'status', 'threadList', 'searchThreads', 'newThread', 'threadTitle', 'threadMeta',
    'modelSelect', 'effortSelect', 'permissionSelect', 'messages', 'emptyState', 'composer', 'prompt',
    'sendButton', 'sidebar', 'openSidebar', 'closeSidebar', 'overlay', 'approvalDialog',
    'approvalForm', 'approvalTitle', 'approvalBody', 'approvalActions', 'toast', 'refresh',
  ].map((id) => [id, document.getElementById(id)]),
);

const state = {
  api: null,
  connected: false,
  models: [],
  threads: [],
  activeThread: null,
  resumedThreadId: null,
  itemElements: new Map(),
  busy: false,
  activeTurnId: null,
  pendingApproval: null,
  turnsFingerprint: '',
  threadLoadId: 0,
  refreshing: false,
  refreshPending: false,
  watchId: null,
  watchedPath: null,
  fileRefreshTimer: null,
};
const VISIBLE_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'plan']);
const REFRESH_INTERVAL_MS = 30000;

function setStatus(label, kind = '') {
  elements.status.className = `status ${kind}`;
  elements.status.querySelector('span').textContent = label;
}

function setBusy(busy) {
  state.busy = busy;
  elements.sendButton.disabled = busy || !state.connected;
  elements.refresh.disabled = state.refreshing || !state.connected;
}

function toast(message) {
  elements.toast.textContent = message;
  elements.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { elements.toast.hidden = true; }, 4000);
}

function threadTitle(thread) {
  return thread.name || thread.preview || '未命名会话';
}

function formatTime(timestamp) {
  if (!timestamp) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date(timestamp * 1000));
}

function renderThreads() {
  const query = elements.searchThreads.value.trim().toLowerCase();
  const threads = state.threads.filter((thread) =>
    `${threadTitle(thread)} ${thread.cwd || ''}`.toLowerCase().includes(query));
  elements.threadList.replaceChildren(...threads.map((thread) => {
    const button = document.createElement('button');
    button.className = `thread-row${state.activeThread?.id === thread.id ? ' active' : ''}`;
    button.type = 'button';
    button.innerHTML = '<span></span><small></small>';
    button.firstElementChild.textContent = threadTitle(thread);
    button.lastElementChild.textContent = formatTime(thread.recencyAt || thread.updatedAt);
    button.addEventListener('click', () => selectThread(thread.id));
    return button;
  }));
}

function textFromInput(content = []) {
  return content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function itemText(item) {
  if (item.type === 'userMessage') return textFromInput(item.content);
  if (item.type === 'agentMessage' || item.type === 'plan') return item.text || '';
  if (item.type === 'reasoning') return item.summary?.join('\n') || '思考中…';
  if (item.type === 'commandExecution') {
    return `${item.command || '执行命令'}${item.aggregatedOutput ? `\n${item.aggregatedOutput}` : ''}`;
  }
  if (item.type === 'fileChange') return `修改文件：${item.changes?.length || 0} 项`;
  if (item.type === 'mcpToolCall') return `调用工具：${item.server}/${item.tool}`;
  if (item.type === 'dynamicToolCall') return `调用工具：${item.tool}`;
  return item.type || '事件';
}

function upsertItem(item, append = true) {
  if (!item?.id) return null;
  let article = state.itemElements.get(item.id);
  if (!article) {
    article = document.createElement('article');
    article.dataset.itemId = item.id;
    article.className = `message ${item.type === 'userMessage' ? 'user' : item.type === 'agentMessage' ? 'assistant' : 'activity'}`;
    article.innerHTML = '<small></small><div></div>';
    if (append) elements.messages.append(article);
    state.itemElements.set(item.id, article);
  }
  article.firstElementChild.textContent =
    item.type === 'userMessage' ? '你' : item.type === 'agentMessage' ? 'Codex' : '活动';
  article.lastElementChild.textContent = itemText(item);
  return article;
}

function turnsFingerprint(turns) {
  return JSON.stringify(turns.flatMap((turn) => (turn.items || [])
    .filter((item) => VISIBLE_ITEM_TYPES.has(item.type))
    .map((item) => [item.id, item.type, itemText(item)])));
}

function renderTurns(turns, scroll = true) {
  const previousScrollTop = elements.messages.scrollTop;
  state.itemElements.clear();
  elements.messages.replaceChildren();
  const ordered = [...turns].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  for (const turn of ordered) {
    for (const item of turn.items || []) {
      if (VISIBLE_ITEM_TYPES.has(item.type)) upsertItem(item);
    }
  }
  if (state.itemElements.size === 0) elements.messages.append(elements.emptyState);
  if (scroll) scrollToBottom();
  else elements.messages.scrollTop = previousScrollTop;
}

function scrollToBottom() {
  requestAnimationFrame(() => { elements.messages.scrollTop = elements.messages.scrollHeight; });
}

async function loadThreads() {
  const result = await state.api.request('thread/list', {
    limit: 100,
    sortKey: 'recency_at',
    sortDirection: 'desc',
    archived: false,
  });
  state.threads = result.data || [];
  renderThreads();
}

async function loadChoices() {
  const [models, permissions] = await Promise.all([
    state.api.request('model/list', { limit: 100 }),
    state.api.request('permissionProfile/list', { limit: 100 }),
  ]);
  state.models = (models.data || []).filter((model) => !model.hidden);
  for (const model of state.models) {
    const option = new Option(model.displayName || model.model, model.model);
    option.selected = model.isDefault;
    elements.modelSelect.add(option);
  }
  for (const permission of permissions.data || []) {
    if (!permission.allowed) continue;
    elements.permissionSelect.add(new Option(permission.description || permission.id, permission.id));
  }
  renderEfforts();
}

function renderEfforts() {
  const previous = elements.effortSelect.value;
  const model = state.models.find((entry) => entry.model === elements.modelSelect.value)
    || state.models.find((entry) => entry.isDefault);
  const efforts = model?.supportedReasoningEfforts || [];
  elements.effortSelect.replaceChildren(new Option('默认推理', ''));
  for (const effort of efforts) {
    elements.effortSelect.add(new Option(effort.reasoningEffort, effort.reasoningEffort));
  }
  if (efforts.some((effort) => effort.reasoningEffort === previous)) {
    elements.effortSelect.value = previous;
  }
}

async function stopThreadWatch() {
  const watchId = state.watchId;
  state.watchId = null;
  state.watchedPath = null;
  if (watchId && state.connected) {
    await state.api.request('fs/unwatch', { watchId });
  }
}

async function watchThread(thread, loadId = state.threadLoadId) {
  if (!thread?.path || !state.connected || state.watchedPath === thread.path) return;
  await stopThreadWatch().catch(() => {});
  if (loadId !== state.threadLoadId || state.activeThread?.id !== thread.id) return;
  const watchId = `thread:${thread.id}`;
  await state.api.request('fs/unwatch', { watchId }).catch(() => {});
  await state.api.request('fs/watch', { watchId, path: thread.path });
  if (loadId !== state.threadLoadId || state.activeThread?.id !== thread.id) {
    await state.api.request('fs/unwatch', { watchId }).catch(() => {});
    return;
  }
  state.watchId = watchId;
  state.watchedPath = thread.path;
}

async function selectThread(threadId) {
  if (!state.connected) return;
  const loadId = ++state.threadLoadId;
  state.activeThread = state.threads.find((thread) => thread.id === threadId) || { id: threadId };
  state.turnsFingerprint = '';
  closeSidebar();
  elements.threadTitle.textContent = '读取会话…';
  elements.threadMeta.textContent = '';
  elements.messages.replaceChildren();
  try {
    const [read, turns] = await Promise.all([
      state.api.request('thread/read', { threadId, includeTurns: false }),
      state.api.request('thread/turns/list', {
        threadId, limit: 30, sortDirection: 'desc', itemsView: 'full',
      }),
    ]);
    if (loadId !== state.threadLoadId) return;
    state.activeThread = read.thread;
    state.resumedThreadId = null;
    elements.threadTitle.textContent = threadTitle(read.thread);
    elements.threadMeta.textContent = read.thread.cwd || '';
    state.turnsFingerprint = turnsFingerprint(turns.data || []);
    renderTurns(turns.data || []);
    renderThreads();
    await watchThread(read.thread, loadId);
  } catch (error) {
    toast(error.message);
  }
}

function startNewThread() {
  state.threadLoadId += 1;
  void stopThreadWatch().catch(() => {});
  state.activeThread = null;
  state.resumedThreadId = null;
  state.itemElements.clear();
  state.turnsFingerprint = '';
  elements.threadTitle.textContent = '新会话';
  elements.threadMeta.textContent = '发送消息后创建';
  elements.messages.replaceChildren(elements.emptyState);
  renderThreads();
  closeSidebar();
  elements.prompt.focus();
}

async function refresh({ manual = false } = {}) {
  if (!state.connected) return;
  if (state.refreshing) {
    state.refreshPending = true;
    return;
  }
  state.refreshing = true;
  elements.refresh.disabled = true;
  elements.refresh.classList.add('refreshing');
  const threadId = state.activeThread?.id;
  try {
    const tasks = [loadThreads()];
    if (threadId) {
      tasks.push((async () => {
        const [read, turns] = await Promise.all([
          state.api.request('thread/read', { threadId, includeTurns: false }),
          state.api.request('thread/turns/list', {
            threadId, limit: 30, sortDirection: 'desc', itemsView: 'full',
          }),
        ]);
        if (state.activeThread?.id !== threadId) return;
        state.activeThread = read.thread;
        void watchThread(read.thread).catch(() => {});
        elements.threadTitle.textContent = threadTitle(read.thread);
        elements.threadMeta.textContent = read.thread.cwd || '';
        const fingerprint = turnsFingerprint(turns.data || []);
        if (fingerprint !== state.turnsFingerprint) {
          const nearBottom = elements.messages.scrollHeight
            - elements.messages.scrollTop - elements.messages.clientHeight < 80;
          state.turnsFingerprint = fingerprint;
          renderTurns(turns.data || [], nearBottom);
        }
      })());
    }
    await Promise.all(tasks);
  } catch (error) {
    if (manual) toast(error.message);
  } finally {
    state.refreshing = false;
    elements.refresh.disabled = !state.connected;
    elements.refresh.classList.remove('refreshing');
    if (state.refreshPending) {
      state.refreshPending = false;
      void refresh();
    }
  }
}

async function ensureThread() {
  const model = elements.modelSelect.value || null;
  const permissions = elements.permissionSelect.value || null;
  if (!state.activeThread) {
    const result = await state.api.request('thread/start', { model, permissions });
    state.activeThread = result.thread;
    state.resumedThreadId = result.thread.id;
    elements.threadTitle.textContent = threadTitle(result.thread);
    elements.threadMeta.textContent = result.cwd || result.thread.cwd || '';
    return result.thread.id;
  }
  if (state.resumedThreadId !== state.activeThread.id) {
    const result = await state.api.request('thread/resume', {
      threadId: state.activeThread.id,
      excludeTurns: true,
      model,
      permissions,
    });
    state.resumedThreadId = result.thread.id;
  }
  return state.activeThread.id;
}

async function sendPrompt(text) {
  elements.emptyState.remove();
  setBusy(true);
  try {
    const threadId = await ensureThread();
    const result = await state.api.request('turn/start', {
      threadId,
      input: [{ type: 'text', text, text_elements: [] }],
      model: elements.modelSelect.value || null,
      permissions: elements.permissionSelect.value || null,
      effort: elements.effortSelect.value || null,
    });
    state.activeTurnId = result.turn.id;
  } catch (error) {
    state.activeTurnId = null;
    setBusy(false);
    toast(error.message);
  }
}

function handleNotification({ method, params }) {
  if (method === 'fs/changed' && params?.watchId === state.watchId) {
    if (!state.fileRefreshTimer) {
      state.fileRefreshTimer = setTimeout(() => {
        state.fileRefreshTimer = null;
        void refresh();
      }, 1000);
    }
    return;
  }
  if (method === 'turn/completed' && params.turn?.id === state.activeTurnId) {
    state.activeTurnId = null;
    setBusy(false);
    void loadThreads().catch(() => {});
  }
  if (params?.threadId && state.activeThread && params.threadId !== state.activeThread.id) return;
  if (method === 'turn/started') {
    state.activeTurnId = params.turn?.id || state.activeTurnId;
    setBusy(true);
  } else if (
    (method === 'item/started' || method === 'item/completed')
    && VISIBLE_ITEM_TYPES.has(params.item?.type)
  ) {
    state.turnsFingerprint = '';
    upsertItem(params.item);
    scrollToBottom();
  } else if (method === 'item/agentMessage/delta') {
    state.turnsFingerprint = '';
    let article = state.itemElements.get(params.itemId);
    if (!article) article = upsertItem({ id: params.itemId, type: 'agentMessage', text: '' });
    article.lastElementChild.textContent += params.delta || '';
    scrollToBottom();
  } else if (method === 'error' || method === 'warning') {
    toast(params?.message || params?.error?.message || 'Codex 返回错误');
  } else if (method === 'thread/name/updated') {
    void loadThreads().catch(() => {});
  }
}

function approvalDescription(request) {
  const { method, params } = request;
  if (method === 'item/commandExecution/requestApproval') {
    return { title: '允许运行命令？', detail: params.command || params.reason || 'Codex 请求执行命令' };
  }
  if (method === 'item/fileChange/requestApproval') {
    return { title: '允许修改文件？', detail: params.reason || params.grantRoot || 'Codex 请求写入文件' };
  }
  if (method === 'item/permissions/requestApproval') {
    return { title: '授予额外权限？', detail: params.reason || params.cwd || 'Codex 请求额外权限' };
  }
  return { title: 'Codex 需要输入', detail: '' };
}

function showApproval(request) {
  state.pendingApproval = request;
  elements.approvalBody.replaceChildren();
  elements.approvalActions.replaceChildren();
  const description = approvalDescription(request);
  elements.approvalTitle.textContent = description.title;
  if (description.detail) {
    const pre = document.createElement('pre');
    pre.textContent = description.detail;
    elements.approvalBody.append(pre);
  }

  if (request.method === 'item/tool/requestUserInput') {
    for (const question of request.params.questions || []) {
      const label = document.createElement('label');
      label.className = 'question';
      label.textContent = question.question;
      const input = document.createElement(question.options ? 'select' : 'input');
      input.name = question.id;
      input.required = true;
      for (const option of question.options || []) input.add(new Option(option.label, option.label));
      label.append(input);
      elements.approvalBody.append(label);
    }
    elements.approvalActions.append(actionButton('取消', 'decline'), actionButton('提交', 'submit', true));
  } else {
    elements.approvalActions.append(
      actionButton('拒绝', 'decline'),
      actionButton('允许本次', 'accept', true),
      actionButton('本会话允许', 'acceptForSession'),
    );
  }
  elements.approvalDialog.showModal();
}

function actionButton(label, value, primary = false) {
  const button = document.createElement('button');
  button.type = 'submit';
  button.value = value;
  button.textContent = label;
  if (primary) button.className = 'primary';
  return button;
}

function answerApproval(action) {
  const request = state.pendingApproval;
  if (!request) return;
  const { method, id, params } = request;
  if (method === 'item/tool/requestUserInput' && action === 'submit') {
    const form = new FormData(elements.approvalForm);
    const answers = Object.fromEntries(
      (params.questions || []).map((question) => [
        question.id,
        { answers: [String(form.get(question.id) || '')] },
      ]),
    );
    state.api.respond(id, { answers });
  } else if (method === 'item/permissions/requestApproval' && action !== 'decline') {
    const permissions = Object.fromEntries(
      Object.entries(params.permissions || {}).filter(([, value]) => value != null),
    );
    state.api.respond(id, { permissions, scope: action === 'acceptForSession' ? 'session' : 'turn' });
  } else if (action === 'decline') {
    state.api.respond(id, null, { code: -32000, message: 'User declined' });
  } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    state.api.respond(id, { decision: action === 'acceptForSession' ? 'approved_for_session' : 'approved' });
  } else {
    state.api.respond(id, { decision: action });
  }
  state.pendingApproval = null;
}

function handleServerRequest(request) {
  const supported = new Set([
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'item/tool/requestUserInput',
    'execCommandApproval',
    'applyPatchApproval',
  ]);
  if (supported.has(request.method)) showApproval(request);
  else state.api.respond(request.id, null, { code: -32601, message: `Unsupported client request: ${request.method}` });
}

function openSidebar() {
  elements.sidebar.classList.add('open');
  elements.overlay.hidden = false;
}

function closeSidebar() {
  elements.sidebar.classList.remove('open');
  elements.overlay.hidden = true;
}

let reconnectTimer = null;

function reconnect() {
  if (reconnectTimer) return;
  setStatus('正在重连');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, 2000);
}

async function connect() {
  setStatus('连接中');
  try {
    state.api = new CodexApi(config);
    state.api.addEventListener('notification', (event) => handleNotification(event.detail));
    state.api.addEventListener('request', (event) => handleServerRequest(event.detail));
    state.api.addEventListener('close', () => {
      state.connected = false;
      state.activeTurnId = null;
      state.watchId = null;
      state.watchedPath = null;
      setBusy(false);
      reconnect();
    });
    await state.api.connect();
    state.connected = true;
    state.activeTurnId = null;
    setBusy(false);
    setStatus('已连接', 'ready');
  } catch (error) {
    state.connected = false;
    state.activeTurnId = null;
    setBusy(false);
    toast(error.message);
    reconnect();
    return;
  }
  try {
    await Promise.all([loadChoices(), loadThreads()]);
    if (state.activeThread) await watchThread(state.activeThread);
  } catch (error) {
    toast(error.message);
  }
}

elements.searchThreads.addEventListener('input', renderThreads);
elements.modelSelect.addEventListener('change', renderEfforts);
elements.newThread.addEventListener('click', startNewThread);
elements.refresh.addEventListener('click', () => void refresh({ manual: true }));
elements.openSidebar.addEventListener('click', openSidebar);
elements.closeSidebar.addEventListener('click', closeSidebar);
elements.overlay.addEventListener('click', closeSidebar);
elements.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = elements.prompt.value.trim();
  if (!text || !state.connected || state.busy) return;
  elements.prompt.value = '';
  elements.prompt.style.height = '';
  void sendPrompt(text);
});
elements.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    elements.composer.requestSubmit();
  }
});
elements.prompt.addEventListener('input', () => {
  elements.prompt.style.height = '';
  elements.prompt.style.height = `${Math.min(elements.prompt.scrollHeight, 180)}px`;
});
elements.approvalForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const action = event.submitter?.value || 'decline';
  answerApproval(action);
  elements.approvalDialog.close();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refresh();
});
setInterval(() => {
  if (document.visibilityState === 'visible') void refresh();
}, REFRESH_INTERVAL_MS);

void connect();
