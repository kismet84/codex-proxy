import { CodexApi } from './api.js';

const elements = Object.fromEntries(
  [
    'status', 'threadList', 'searchThreads', 'newThread', 'threadTitle', 'threadMeta',
    'modelSelect', 'effortSelect', 'permissionSelect', 'messages', 'emptyState', 'composer', 'prompt',
    'sendButton', 'sidebar', 'openSidebar', 'closeSidebar', 'overlay', 'approvalDialog',
    'approvalForm', 'approvalTitle', 'approvalBody', 'approvalActions', 'toast', 'refresh',
    'weeklyQuota', 'goalStatus', 'loginView', 'loginForm', 'accessKey', 'loginError', 'appShell',
    'desktopStatus', 'desktopHint', 'logout',
    'writerBanner', 'retryWriter',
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
  rateLimits: null,
  goal: null,
    authenticated: false,
    connecting: false,
    writerBlocked: false,
    desktopConnected: false,
};
const VISIBLE_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'plan']);
const REFRESH_INTERVAL_MS = 30000;

function setStatus(label, kind = '') {
  elements.status.className = `status ${kind}`;
  elements.status.querySelector('span').textContent = label;
}

function setBusy(busy) {
  state.busy = busy;
  elements.sendButton.disabled = busy || !state.connected || state.writerBlocked;
  elements.refresh.disabled = state.refreshing || !state.connected;
}

function setWriterBlocked(blocked) {
  state.writerBlocked = blocked;
  elements.writerBanner.hidden = !blocked;
  setBusy(state.busy);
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
  elements.modelSelect.replaceChildren(new Option('默认模型', ''));
  elements.permissionSelect.replaceChildren(new Option('默认权限', ''));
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

function mergeRateLimits(current, incoming) {
  if (!incoming) return current;
  const available = Object.fromEntries(Object.entries(incoming)
    .filter(([, value]) => value != null));
  return { ...current, ...available };
}

function renderWeeklyQuota(snapshot) {
  const weekly = [snapshot?.primary, snapshot?.secondary]
    .filter((window) => Number.isFinite(window?.usedPercent))
    .sort((left, right) => (right.windowDurationMins || 0) - (left.windowDurationMins || 0))[0];
  if (!weekly) {
    elements.weeklyQuota.textContent = '--';
    elements.refresh.title = '点击刷新';
    return;
  }
  const remaining = Math.round(Math.max(0, Math.min(100, 100 - weekly.usedPercent)));
  elements.weeklyQuota.textContent = `${remaining}%`;
  elements.refresh.title = weekly.resetsAt
    ? `点击刷新 · ${new Date(weekly.resetsAt * 1000).toLocaleString('zh-CN')} 重置`
    : '点击刷新';
}

async function loadRateLimits() {
  const result = await state.api.request('account/rateLimits/read');
  const buckets = result.rateLimitsByLimitId || {};
  state.rateLimits = buckets.codex || Object.values(buckets)[0] || result.rateLimits || null;
  renderWeeklyQuota(state.rateLimits);
}

function renderDesktopStatus(connected) {
  state.desktopConnected = Boolean(connected);
  elements.desktopStatus.textContent = state.desktopConnected ? 'Desktop 已连接' : '等待 Desktop';
  elements.desktopStatus.className = state.desktopConnected ? 'ready' : '';
  elements.desktopHint.textContent = state.desktopConnected
    ? 'Desktop 与手机共用同一 App Server'
    : '完全退出并重开 Codex Desktop 后接入共享宿主';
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

function compactNumber(value) {
  if (value >= 10000) return `${Number((value / 10000).toFixed(1))}万`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))}千`;
  return String(value || 0);
}

function renderGoal(goal) {
  state.goal = goal;
  elements.goalStatus.hidden = !goal;
  if (!goal) return;
  const labels = {
    active: '目标进行中', paused: '目标已暂停', blocked: '目标受阻',
    usageLimited: '目标额度受限', budgetLimited: '目标预算受限', complete: '目标完成',
  };
  const usage = goal.tokenBudget
    ? ` · ${compactNumber(goal.tokensUsed)}/${compactNumber(goal.tokenBudget)}`
    : '';
  elements.goalStatus.textContent = `${labels[goal.status] || '目标模式'}${usage}`;
  elements.goalStatus.dataset.status = goal.status;
  const minutes = Math.floor((goal.timeUsedSeconds || 0) / 60);
  elements.goalStatus.title = `${goal.objective}${minutes ? ` · 已运行 ${minutes} 分钟` : ''}`;
}

async function stopThreadWatch() {
  const watchId = state.watchId;
  state.watchId = null;
  state.watchedPath = null;
  if (watchId && state.connected) {
    await state.api.request('fs/unwatch', { watchId });
  }
}

function isWriterConflict(error) {
  return /already has an active writer/i.test(error?.message || '');
}

async function unsubscribeThread(threadId = state.resumedThreadId) {
  if (!threadId) return;
  if (state.resumedThreadId === threadId) state.resumedThreadId = null;
  if (state.connected) await state.api.request('thread/unsubscribe', { threadId });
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
  if (state.busy && state.activeThread?.id && state.activeThread.id !== threadId) {
    toast('当前回合完成后再切换会话');
    return;
  }
  const loadId = ++state.threadLoadId;
  const previousThreadId = state.resumedThreadId;
  if (previousThreadId && previousThreadId !== threadId) {
    await unsubscribeThread(previousThreadId).catch(() => {});
  }
  void stopThreadWatch().catch(() => {});
  setWriterBlocked(false);
  state.activeThread = state.threads.find((thread) => thread.id === threadId) || { id: threadId };
  state.turnsFingerprint = '';
  closeSidebar();
  elements.threadTitle.textContent = '读取会话…';
  elements.threadMeta.textContent = '';
  elements.messages.replaceChildren();
  const resumePromise = state.api.request('thread/resume', {
    threadId,
    excludeTurns: true,
    model: elements.modelSelect.value || null,
    permissions: elements.permissionSelect.value || null,
  }).then((result) => ({ result }), (error) => ({ error }));
  try {
    const [read, turns, goal] = await Promise.all([
      state.api.request('thread/read', { threadId, includeTurns: false }),
      state.api.request('thread/turns/list', {
        threadId, limit: 30, sortDirection: 'desc', itemsView: 'full',
      }),
      state.api.request('thread/goal/get', { threadId }).catch(() => ({ goal: null })),
    ]);
    const resumed = await resumePromise;
    if (loadId !== state.threadLoadId) {
      if (resumed.result) await state.api.request('thread/unsubscribe', { threadId }).catch(() => {});
      return;
    }
    state.activeThread = read.thread;
    if (resumed.result) {
      state.resumedThreadId = resumed.result.thread.id;
      if (resumed.result.thread.status?.type === 'active') {
        state.activeTurnId = null;
        setBusy(true);
      }
    } else if (isWriterConflict(resumed.error)) {
      setWriterBlocked(true);
    } else {
      toast(resumed.error.message);
    }
    elements.threadTitle.textContent = threadTitle(read.thread);
    elements.threadMeta.textContent = read.thread.cwd || '';
    renderGoal(goal.goal);
    state.turnsFingerprint = turnsFingerprint(turns.data || []);
    renderTurns(turns.data || []);
    renderThreads();
    await watchThread(read.thread, loadId);
  } catch (error) {
    const resumed = await resumePromise;
    if (resumed.result) await state.api.request('thread/unsubscribe', { threadId }).catch(() => {});
    toast(error.message);
  }
}

function startNewThread() {
  if (state.busy) {
    toast('当前回合完成后再新建会话');
    return;
  }
  state.threadLoadId += 1;
  void unsubscribeThread().catch(() => {});
  void stopThreadWatch().catch(() => {});
  state.activeThread = null;
  state.resumedThreadId = null;
  setWriterBlocked(false);
  state.itemElements.clear();
  state.turnsFingerprint = '';
  renderGoal(null);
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
    const tasks = [loadThreads(), loadRateLimits()];
    if (threadId) {
      tasks.push((async () => {
        const [read, turns, goal] = await Promise.all([
          state.api.request('thread/read', { threadId, includeTurns: false }),
          state.api.request('thread/turns/list', {
            threadId, limit: 30, sortDirection: 'desc', itemsView: 'full',
          }),
          state.api.request('thread/goal/get', { threadId }).catch(() => ({ goal: null })),
        ]);
        if (state.activeThread?.id !== threadId) return;
        state.activeThread = read.thread;
        void watchThread(read.thread).catch(() => {});
        elements.threadTitle.textContent = threadTitle(read.thread);
        elements.threadMeta.textContent = read.thread.cwd || '';
        renderGoal(goal.goal);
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
    if (!elements.prompt.value) {
      elements.prompt.value = text;
      elements.prompt.style.height = `${Math.min(elements.prompt.scrollHeight, 180)}px`;
    }
    if (isWriterConflict(error)) {
      setWriterBlocked(true);
      toast('另一 App Server 正在持有此会话。输入内容已保留。');
    } else {
      toast(error.message);
    }
  }
}

function handleNotification({ method, params }) {
  if (method === 'proxy/desktop-status') {
    renderDesktopStatus(params?.connected);
    return;
  }
  if (
    (method === 'thread/goal/updated' || method === 'thread/goal/cleared')
    && params?.threadId === state.activeThread?.id
  ) {
    renderGoal(method === 'thread/goal/updated' ? params.goal : null);
    return;
  }
  if (method === 'account/rateLimits/updated') {
    state.rateLimits = mergeRateLimits(state.rateLimits, params?.rateLimits);
    renderWeeklyQuota(state.rateLimits);
    return;
  }
  if (method === 'fs/changed' && params?.watchId === state.watchId) {
    if (!state.fileRefreshTimer) {
      state.fileRefreshTimer = setTimeout(() => {
        state.fileRefreshTimer = null;
        void refresh();
      }, 1000);
    }
    return;
  }
  if (
    method === 'turn/completed'
    && (
      params.turn?.id === state.activeTurnId
      || (!state.activeTurnId && params?.threadId === state.activeThread?.id)
    )
  ) {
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
  if (reconnectTimer || !state.authenticated) return;
  setStatus('正在重连');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, 2000);
}

async function connect() {
  if (!state.authenticated || state.connecting || state.connected) return;
  state.connecting = true;
  setStatus('连接中');
  try {
    state.api = new CodexApi();
    state.api.addEventListener('notification', (event) => handleNotification(event.detail));
    state.api.addEventListener('request', (event) => handleServerRequest(event.detail));
    state.api.addEventListener('unauthorized', () => {
      state.authenticated = false;
      showLogin('登录已过期，请重新输入访问密钥');
    });
    state.api.addEventListener('close', () => {
      state.connected = false;
      renderDesktopStatus(false);
      state.activeTurnId = null;
      state.resumedThreadId = null;
      state.watchId = null;
      state.watchedPath = null;
      setBusy(false);
      if (state.authenticated) reconnect();
    });
    await state.api.connect();
    state.connected = true;
    renderDesktopStatus(state.api.desktopConnected);
    state.connecting = false;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    state.activeTurnId = null;
    setBusy(false);
    setStatus('已连接', 'ready');
  } catch (error) {
    state.connected = false;
    state.connecting = false;
    state.activeTurnId = null;
    setBusy(false);
    toast(error.message);
    if (state.authenticated) reconnect();
    return;
  }
  try {
    const activeThreadId = state.activeThread?.id;
    await Promise.all([loadChoices(), loadThreads(), loadRateLimits()]);
    if (activeThreadId) await selectThread(activeThreadId);
  } catch (error) {
    toast(error.message);
  }
}

function showLogin(message = '') {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  state.connected = false;
  state.connecting = false;
  state.authenticated = false;
  renderDesktopStatus(false);
  elements.appShell.hidden = true;
  elements.loginView.hidden = false;
  elements.loginError.textContent = message;
  setBusy(false);
  elements.accessKey.focus();
}

function showApp() {
  elements.loginView.hidden = true;
  elements.appShell.hidden = false;
  elements.loginError.textContent = '';
}

async function bootstrap() {
  try {
    const response = await fetch('/api/auth/session', { cache: 'no-store' });
    const session = await response.json();
    if (!session.authenticated) {
      showLogin();
      return;
    }
    state.authenticated = true;
    showApp();
    await connect();
  } catch (error) {
    showLogin(error.message);
  }
}

elements.searchThreads.addEventListener('input', renderThreads);
elements.modelSelect.addEventListener('change', renderEfforts);
elements.newThread.addEventListener('click', startNewThread);
elements.refresh.addEventListener('click', () => void refresh({ manual: true }));
elements.openSidebar.addEventListener('click', openSidebar);
elements.closeSidebar.addEventListener('click', closeSidebar);
elements.overlay.addEventListener('click', closeSidebar);
elements.retryWriter.addEventListener('click', () => {
  if (state.activeThread?.id) void selectThread(state.activeThread.id);
});
elements.logout.addEventListener('click', async () => {
  state.authenticated = false;
  state.api?.disconnect();
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});
elements.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  elements.loginError.textContent = '';
  const accessKey = elements.accessKey.value;
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(response.status === 429 ? '尝试次数过多，请稍后再试' : result.error || '登录失败');
    }
    elements.accessKey.value = '';
    state.authenticated = true;
    showApp();
    await connect();
  } catch (error) {
    elements.loginError.textContent = error.message;
  }
});
elements.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = elements.prompt.value.trim();
  if (!text || !state.connected || state.busy || state.writerBlocked) return;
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

void bootstrap();
