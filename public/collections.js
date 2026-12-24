import { createOverlayFocus } from './overlay-focus.js';

/* Pure-local unified Project Collections sidebar controller.
 * Every collection runs in the unified local OWeb runtime and expands inline
 * inside the sidebar — clicking a collection or session never triggers a full
 * page reload or `?collection=` navigation. */

export function readCollectionScope(input = '') {
  const search = typeof input === 'string' ? input : (input?.search || '');
  const params = new URLSearchParams(String(search || ''));
  const collection = String(params.get('collection') || '').trim();
  return collection ? { collection } : {};
}

export function formatCollectionBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1024;
  let index = 0;
  while (n >= 1024 && index < units.length - 1) { n /= 1024; index += 1; }
  return `${n >= 100 ? Math.round(n) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[index]}`;
}

export function normalizeCollectionName(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 160);
}

export function normalizeCollectionTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (Number.isFinite(num)) return num > 0 ? Math.round(num > 1e11 ? num : num * 1000) : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

export function formatCollectionElapsed(startedAtMs, nowMs = Date.now()) {
  const since = normalizeCollectionTimestampMs(startedAtMs);
  if (!since) return '';
  const totalSec = Math.max(0, Math.floor((nowMs - since) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m ${sec}s`;
  const hours = Math.floor(totalMin / 60);
  return `${hours}h ${totalMin % 60}m`;
}

export class CollectionApiError extends Error {
  constructor(message, status = 0, body = {}) {
    super(message);
    this.name = 'CollectionApiError';
    this.status = status;
    this.body = body;
  }
}

const EXPANDED_STORAGE_KEY = 'cweb_collections_expanded_v2';

function make(tag, className = '', label) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label !== undefined) node.textContent = label;
  return node;
}

// Keep icons consistent with the sidebar, including across OS fonts.
const iconPaths = {
  folder: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
  add: 'M5 12h14 M12 5v14',
  write: 'M13 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7 M18 3l3 3-10 10-4 1 1-4z',
  chevron: 'm9 6 6 6-6 6',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  close: 'M6 6l12 12 M18 6 6 18',
  up: 'M12 20V4 M5 11l7-7 7 7',
  arrow: 'M4 12h16 M13 5l7 7-7 7',
};
function icon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', 16);
  svg.setAttribute('height', 16);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', kind === 'more' ? 3.4 : 1.8);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', iconPaths[kind]);
  svg.append(path);
  return svg;
}

function button(cls, label, onClick, { glyph, text, disabled = false } = {}) {
  const node = make('button', cls);
  node.type = 'button';
  node.disabled = disabled;
  node.title = label;
  node.setAttribute('aria-label', label);
  if (glyph) node.append(icon(glyph));
  if (text) node.append(make('span', '', text));
  node.onclick = onClick;
  return node;
}

function shortTime(ts, lang) {
  const ms = normalizeCollectionTimestampMs(ts);
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat(lang === 'en' ? 'en' : 'zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

function isRunningStatus(status) {
  const raw = String(status?.type || status || '').toLowerCase();
  return ['active', 'running', 'inprogress', 'working', 'progress'].includes(raw);
}

export class CollectionsController {
  constructor({
    root = document.getElementById('collectionsSection'),
    fetchImpl = globalThis.fetch?.bind(globalThis),
    bridge = globalThis.__cwebAppBridge,
  } = {}) {
    this.root = root;
    this.fetchImpl = fetchImpl;
    this.bridge = bridge;
    this.data = { root: '', collections: [], capabilities: { supported: true } };
    this.loading = false;
    this.error = null;
    this.expanded = this.#loadExpanded();
    this.usageCache = new Map();
    this.busy = new Set();
    this.actionErrors = new Map();
    this.menu = null;
    this.archiveTicket = 0;
    this.firstSnapshot = true;
    try { this.firstSnapshot = localStorage.getItem(EXPANDED_STORAGE_KEY) === null; } catch { /* optional */ }
    this.dialog = null;
    this.dialogSequence = 0;
    this.loadInFlight = null;
    this.lastLoadedAt = 0;
    this.refreshTimer = null;
  }

  #loadExpanded() {
    try {
      const raw = JSON.parse(localStorage.getItem(EXPANDED_STORAGE_KEY) || '[]');
      if (Array.isArray(raw)) return new Set(raw.filter((id) => typeof id === 'string' && id));
    } catch { /* optional persistence */ }
    return new Set();
  }

  #saveExpanded() {
    try {
      localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify([...this.expanded]));
    } catch { /* optional persistence */ }
  }

  get language() {
    return document.documentElement.lang?.startsWith('en') ? 'en' : 'zh';
  }

  t(zh, en) {
    return this.language === 'en' ? en : zh;
  }

  bridgeApi() {
    const live = globalThis.__cwebAppBridge;
    return live || this.bridge || null;
  }

  canWrite() {
    const b = this.bridgeApi();
    return typeof b?.canWebWrite === 'function' ? b.canWebWrite() !== false : true;
  }

  allThreads() {
    const b = this.bridgeApi();
    if (b?.getState?.()?.archivedView) return this.archiveSnapshot || [];
    const list = typeof b?.getThreads === 'function' ? b.getThreads() : b?.getState?.()?.threads;
    return Array.isArray(list) ? list : [];
  }

  currentThreadId() {
    const b = this.bridgeApi();
    if (typeof b?.getCurrentThreadId === 'function') return String(b.getCurrentThreadId() || '');
    const st = b?.getState?.();
    return !st?.homeView && st?.currentThread?.id ? String(st.currentThread.id) : '';
  }

  threadsForCollection(col) {
    const idSet = new Set(Array.isArray(col?.threadIds) ? col.threadIds.map(String) : []);
    const matched = this.allThreads().filter((t) => {
      if (!t?.id || t.archived) return false;
      return t.collectionId ? String(t.collectionId) === String(col.id) : idSet.has(String(t.id));
    });
    matched.sort((a, b) => {
      const aRun = isRunningStatus(a?.status) ? 1 : 0;
      const bRun = isRunningStatus(b?.status) ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      const ta = normalizeCollectionTimestampMs(a?.updatedAt || a?.createdAt) || 0;
      const tb = normalizeCollectionTimestampMs(b?.updatedAt || b?.createdAt) || 0;
      return tb - ta;
    });
    return matched;
  }

  async request(path, options = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new CollectionApiError(this.t('浏览器请求不可用', 'Browser requests are unavailable'));
    }
    if (path !== '/api/collections' || options.method) {
      if (this.data.capabilities?.mode !== 'unified-local') throw new CollectionApiError(this.t('本地项目集合尚未就绪', 'Local collections are not ready'));
    }
    const controller = new AbortController();
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(path, {
        credentials: 'same-origin',
        headers: {
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.headers || {}),
        },
        ...options,
        signal: controller.signal,
      });
      const raw = await response.text();
      let parsed = {};
      if (raw) {
        try { parsed = JSON.parse(raw); } catch { parsed = { message: raw }; }
      }
      if (!response.ok) {
        throw new CollectionApiError(
          parsed?.message || parsed?.error || `HTTP ${response.status}`,
          response.status,
          parsed,
        );
      }
      return parsed;
    } catch (error) {
      if (error instanceof CollectionApiError) throw error;
      if (error?.name === 'AbortError') {
        throw new CollectionApiError(this.t('请求超时，请稍后重试。', 'Request timed out. Please retry.'), 504);
      }
      throw new CollectionApiError(error?.message || this.t('网络请求失败', 'Network error'));
    } finally {
      clearTimeout(timer);
    }
  }

  #syncNameMap() {
    const names = {};
    for (const col of this.data.collections || []) {
      if (col?.id && col?.name) names[col.id] = col.name;
    }
    window.__cwebCollectionNames = names;
  }

  #dispatchActivity() {
    const cols = Array.isArray(this.data.collections) ? this.data.collections : [];
    let runningCount = 0;
    let waitingCount = 0;
    let runningCollections = 0;
    for (const col of cols) {
      const act = col?.activity;
      const a = Number(act?.activeCount) || 0;
      const w = Number(act?.waitingCount) || 0;
      runningCount += a;
      waitingCount += w;
      if (a > 0 || w > 0 || act?.kind === 'running' || act?.kind === 'waiting') {
        runningCollections += 1;
      }
    }
    const kind = waitingCount > 0 ? 'waiting' : (runningCount > 0 ? 'running' : 'idle');
    window.dispatchEvent(new CustomEvent('cweb:collections-activity', {
      detail: { kind, runningCount, waitingCount, runningCollections, collectionsCount: cols.length },
    }));
    this.#syncTimers(kind !== 'idle');
  }

  #syncTimers(hasLive) {
    if (hasLive) {
      if (!this.refreshTimer) {
        this.refreshTimer = setInterval(() => {
          if (document.visibilityState === 'visible') void this.load({ silent: true });
        }, 8_000);
      }
    } else {
      if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    }
  }

  hasActiveCollections() {
    return (this.data.collections || []).some((c) => c?.activity?.kind === 'running' || c?.activity?.kind === 'waiting');
  }

  async load({ silent = false, invalidate = false } = {}) {
    if (invalidate) this.usageCache.clear();
    if (this.loadInFlight) {
      // A write/SSE event can arrive while an older snapshot is in flight.
      if (invalidate) this.reloadQueued = true;
      return this.loadInFlight;
    }
    if (!silent) {
      this.loading = true;
      this.error = null;
      this.render();
    }
    this.loadInFlight = (async () => {
      do {
        this.reloadQueued = false;
        try {
          const res = await this.request('/api/collections');
          if (this.reloadQueued) continue;
          // Static assets may update before a busy gateway can restart.
          // Never offer remote data or send local writes to that gateway.
          if (res?.location !== 'local' || res?.capabilities?.mode !== 'unified-local'
              || !Array.isArray(res.collections)
              || res.collections.some((c) => c?.location !== 'local' || !Array.isArray(c.threadIds))) {
            this.awaitingLocal = true;
            this.data = { root: '', collections: [] };
            this.#syncNameMap();
            this.#dispatchActivity();
            this.closeMenu();
            throw new CollectionApiError(this.t('本地项目集合尚未就绪，服务切换后会自动更新。', 'Waiting for local collections. This panel will update automatically.'));
          }
          const recovered = this.awaitingLocal;
          this.awaitingLocal = false;
          this.data = res;
          if (recovered || !this.lastLoadedAt) this.lastActiveTid = undefined;
          this.error = null;
          this.lastLoadedAt = Date.now();
          this.#syncNameMap();
          if (recovered) await this.bridgeApi()?.refreshThreads?.();
          const initial = String(window.__cwebInitialCollectionExpand || '');
          if (initial) {
            delete window.__cwebInitialCollectionExpand;
            if (res.collections.some((c) => c.id === initial)) {
              this.expanded.add(initial);
              this.#saveExpanded();
              window.dispatchEvent(new CustomEvent('cweb:open-collections-panel'));
            }
          }
          if (this.firstSnapshot && res.collections.length === 1) {
            this.expanded.add(res.collections[0].id);
            this.#saveExpanded();
          }
          this.firstSnapshot = false;
          this.#dispatchActivity();
        } catch (error) {
          if (error?.status !== 401) this.error = error?.message || this.t('无法读取项目集合', 'Failed to load collections');
        }
      } while (this.reloadQueued);
    })().finally(() => {
      this.loading = false;
      this.loadInFlight = null;
      this.render();
      this.scheduleRecovery();
    });
    return this.loadInFlight;
  }

  scheduleRecovery() {
    clearTimeout(this.recoveryTimer);
    if (this.awaitingLocal && this.panelOpen && document.visibilityState === 'visible') {
      this.recoveryTimer = setTimeout(() => void this.load({ silent: true }), 8000);
    }
  }

  async refreshPanel() {
    this.panelOpen = true;
    const b = this.bridgeApi();
    const state = b?.getState?.();
    if (state?.archivedView && b?.listActiveThreads) {
      this.archiveSnapshot = null;
      this.archiveError = false;
      const ticket = ++this.archiveTicket;
      void b.listActiveThreads().then((list) => {
        if (ticket === this.archiveTicket) this.archiveSnapshot = list;
      }).catch(() => {
        if (ticket === this.archiveTicket) this.archiveError = true;
      }).finally(() => this.render());
    } else if ((state?.threadsLoaded === false || state?.threadListError) && !state.threadListInFlight) {
      void b.refreshThreads();
    }
    this.render();
    if (this.error || Date.now() - this.lastLoadedAt > 1500) await this.load({ silent: true });
  }

  toggleExpand(id) {
    const key = String(id || '');
    if (!key) return;
    if (this.expanded.has(key)) this.expanded.delete(key);
    else this.expanded.add(key);
    this.#saveExpanded();
    this.render();
  }

  async createThreadInCollection(col) {
    if (!col?.id || this.busy.has(col.id)) return;
    const b = this.bridgeApi();
    if (typeof b?.createCollectionThread !== 'function') return;
    this.busy.add(col.id);
    this.actionErrors.delete(col.id);
    this.expanded.add(col.id);
    this.#saveExpanded();
    this.render();
    try {
      const created = await b.createCollectionThread(col.id, col.path);
      if (created?.id) {
        window.dispatchEvent(new CustomEvent('cweb:close-toolkit-popover'));
        b.closeMobileSidebar?.();
      }
      await this.load({ silent: true, invalidate: true });
    } catch (error) {
      this.actionErrors.set(col.id, error?.message || this.t('新建会话失败', 'Failed to create conversation'));
    } finally {
      this.busy.delete(col.id);
      this.render();
    }
  }

  async openThread(threadId) {
    const b = this.bridgeApi();
    if (!threadId || typeof b?.selectThread !== 'function') return;
    this.closeMenu();
    window.dispatchEvent(new CustomEvent('cweb:close-toolkit-popover'));
    if (b.selectCollectionThread) await b.selectCollectionThread(threadId);
    else await b.selectThread(threadId);
    this.render();
  }

  async detachThreadFromCollection(col, thread) {
    if (!col?.id || !thread?.id) return;
    try {
      this.actionErrors.delete(col.id);
      await this.request(`/api/collections/${encodeURIComponent(col.id)}/threads/${encodeURIComponent(thread.id)}`, {
        method: 'DELETE',
      });
      this.bridgeApi()?.toast?.(this.t('会话已移到「最近」，工作目录保持不变', 'Moved to Recents. Workspace unchanged.'));
      await this.bridgeApi()?.refreshThreads?.();
      await this.load({ silent: true, invalidate: true });
    } catch (error) {
      this.actionErrors.set(col.id, error?.message || this.t('移出失败', 'Failed to detach thread'));
      this.render();
    }
  }

  async openMoveDialog(thread, title) {
    if (!thread?.id || !this.canWrite()) return;
    this.openModal({
      title: this.t('移入集合', 'Move to collection'), className: 'collection-move-modal',
      initialFocus: card => card.querySelector('select'),
      buildBody: async (card, { isCurrent }) => {
        const source = make('p', 'collection-move-source', title);
        const status = make('p', 'collection-note', this.t('正在读取集合…', 'Loading collections…'));
        card.append(source, status);
        await this.load({ silent: true, invalidate: true });
        if (!isCurrent()) return;
        if (this.error) { status.className = 'error'; status.textContent = this.error; return; }
        const options = this.data.collections;
        const actions = make('div', 'modal-actions');
        if (!options.length) {
          status.textContent = this.t('请先创建项目集合，创建后可选择移入。', 'Create a collection first, then move this chat.');
          actions.append(button('primary-button', this.t('新建集合', 'New collection'), () => this.openNameDialog(),
            { text: this.t('新建集合', 'New collection') }));
          card.append(actions);
          return;
        }
        const label = make('label', 'collection-form-label', this.t('目标集合', 'Destination'));
        const select = make('select');
        for (const col of options) select.add(new Option(col.name, col.id));
        label.append(select);
        status.replaceWith(label);
        const note = make('p', 'collection-note', this.t(
          '从下一轮起使用集合的指令、记忆和工具。永久删除集合时，这条会话和关联记录也会删除。原工作目录及项目文件保持不变。',
          'The next turn uses the collection’s instructions, memory and tools. Deleting the collection also deletes this chat and its history. The original project folder and files stay in place.'));
        const err = make('p', 'error');
        err.setAttribute('role','alert');
        const submit = make('button', 'primary-button', this.t('确认移入', 'Move chat'));
        submit.type = 'button';
        actions.append(submit);
        card.append(note, err, actions);
        select.focus();
        submit.onclick = async () => {
          if (submit.disabled || !isCurrent() || !select.value) return;
          const id = select.value;
          select.disabled = submit.disabled = true;
          err.textContent = '';
          try {
            const result = await this.request('/api/collections/' + encodeURIComponent(id) + '/threads', {
              method: 'POST', body: JSON.stringify({ threadId: thread.id }),
            });
            const name = result.collection.name;
            this.expanded.add(id);
            this.#saveExpanded();
            if (isCurrent()) this.closeDialog();
            this.bridgeApi()?.toast?.(this.t('已移入「' + name + '」', 'Moved to “' + name + '”'));
            await Promise.all([this.load({ silent: true, invalidate: true }), this.bridgeApi()?.refreshThreads?.()]);
          } catch (error) {
            err.textContent = error?.message || this.t('移入失败', 'Could not move this chat');
            select.disabled = submit.disabled = false;
          }
        };
      },
    });
  }

  renderUsage(usage) {
    const box = make('div', 'collection-usage');
    box.setAttribute('role', 'status');
    if (usage.loading || usage.error || !usage.revision) {
      box.textContent = usage.loading ? this.t('正在核对会话和文件…', 'Checking chats and files…')
        : usage.error || this.t('服务更新中，稍后重新查看用量', 'Service updating. Check again shortly.');
      return box;
    }
    const row = (label, amount, cls = '') => {
      const line = make('div', 'collection-size-row ' + cls);
      line.append(make('span', '', label), make('span', '', amount));
      box.append(line);
    };
    const threads = this.t(usage.threadCount + ' 条会话', usage.threadCount + ' chats');
    const children = usage.childCount ? this.t(' · ' + usage.childCount + ' 个子代理', ' · ' + usage.childCount + ' subagents') : '';
    row(threads + children, (usage.truncated ? '≥ ' : '') + formatCollectionBytes(usage.bytes), 'total');
    const detail = (label, n, show = false) => { if (n || show) row(label, formatCollectionBytes(n)); };
    detail(this.t('原生会话与工具调用', 'Native chats & tool calls'), usage.nativeBytes);
    detail(this.t('会话索引', 'History indexes'), usage.indexBytes);
    detail(this.t('会话诊断日志', 'Thread logs'), usage.logBytes);
    detail(this.t('引擎记录与调用', 'Engine history & calls'), usage.ledgerBytes + usage.engineBytes);
    detail(this.t('冷归档 · ' + usage.coldTurns + ' 轮', 'Cold archive · ' + usage.coldTurns + ' turns'), usage.coldBytes);
    detail(this.t('续聊历史', 'Rollover history'), usage.rolloverBytes);
    detail(this.t('任务与通知', 'Schedules & notifications'), usage.activityBytes);
    detail(this.t('附件与输入记录', 'Attachments & input'), usage.attachmentBytes + usage.receiptBytes);
    detail(this.t('指令、记忆与设置', 'Memory & settings'), usage.metadataBytes);
    detail(this.t('项目文件 · ' + usage.workspaceFiles + ' 个', 'Project files · ' + usage.workspaceFiles), usage.workspaceBytes, true);
    box.append(make('div', 'collection-size-foot', usage.truncated
      ? this.t('部分记录尚未核对，暂不可删除。', 'Inventory incomplete. Deletion is unavailable.')
      : this.t('按关联数据统计，删除时保留共享资料。', 'Shared data is included and kept on deletion.')));
    return box;
  }

  async toggleUsage(col) {
    if (!col?.id) return;
    if (this.usageCache.has(col.id)) {
      this.usageCache.delete(col.id);
      this.render();
      return;
    }
    const ticket = { loading: true };
    this.usageCache.set(col.id, ticket);
    this.render();
    try {
      const usage = await this.request(`/api/collections/${encodeURIComponent(col.id)}/usage`);
      if (this.usageCache.get(col.id) !== ticket) return;
      this.usageCache.set(col.id, usage);
    } catch (error) {
      if (this.usageCache.get(col.id) !== ticket) return;
      this.usageCache.set(col.id, { error: error?.message || this.t('无法读取用量', 'Failed to read usage') });
    }
    this.render();
  }

  /* ───────────────────────────── Modal helpers ───────────────────────────── */

  closeDialog() {
    if (!this.dialog) return;
    const { overlay, focus } = this.dialog;
    this.dialog = null;
    try { focus?.close?.(); } catch { /* ignore */ }
    overlay?.remove();
  }

  openModal({ title, className = '', buildBody, initialFocus = null }) {
    this.closeDialog();
    const seq = ++this.dialogSequence;
    const overlay = make('div', `modal collection-modal ${className}`.trim());
    const card = make('div', 'modal-card collection-modal-card');
    card.tabIndex = -1;
    card.setAttribute('aria-label', title);
    const head = make('div', 'modal-head');
    const heading = make('h2', '', title);
    const closeBtn = button('icon-button', this.t('关闭', 'Close'), () => this.closeDialog(), { glyph: 'close' });
    head.append(heading);
    if (className !== 'collection-delete-modal') head.append(closeBtn);
    card.append(head);
    overlay.append(card);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) this.closeDialog();
    });
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeDialog();
      }
    };
    overlay.addEventListener('keydown', onKey);
    document.body.append(overlay);
    const focus = typeof createOverlayFocus === 'function'
      ? createOverlayFocus({ document, panel: card, initialFocus: card, media: { matches: true } })
      : null;
    this.dialog = { seq, overlay, card, focus };
    buildBody(card, { isCurrent: () => this.dialog?.seq === seq });
    try { focus?.open?.(); } catch { /* ignore */ }
    requestAnimationFrame(() => {
      const target = typeof initialFocus === 'function' ? initialFocus(card) : card.querySelector('input, textarea, button.primary-button');
      target?.focus?.();
    });
  }

  // Creation and editing share the same unified MCP gateway inventory and selection semantics.
  mountAllocations(host, col, isCurrent, writable) {
    const selected = { mcp: new Set(col?.mcpServers || []), apps: new Set(col?.accountApps || []) };
    const hasApps = Array.isArray(col?.accountApps);
    const loading = make('p', 'collection-note', this.t('正在同步统一 MCP 网关与连接器…', 'Loading unified MCP gateway & connectors…'));
    host.append(loading);
    const ready = this.request('/api/collections/allocations').then((data) => {
      if (!isCurrent()) return;
      if (!Array.isArray(data?.items)) throw new Error(this.t('列表格式错误', 'Invalid inventory'));
      const routes = {
        direct: this.t('本机直连', 'Direct'),
        loopback: this.t('本机 HTTP', 'Local HTTP'),
        network: this.t('网络 HTTP', 'Network HTTP'),
        process: this.t('本机进程', 'Local process'),
        chatgpt: this.t('ChatGPT 兜底', 'ChatGPT fallback'),
        codex: this.t('Codex MCP', 'Codex MCP'),
      };
      const seenItemKeys = new Set();
      const items = [];
      for (const item of data.items) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || '');
        const dedupeKey = item.primaryBind?.id ? `${item.primaryBind.group}:${item.primaryBind.id}` : id;
        if (!dedupeKey || seenItemKeys.has(dedupeKey)) continue;
        seenItemKeys.add(dedupeKey);
        const codexMcpNames = Array.isArray(item.codexMcpNames) ? item.codexMcpNames : [];
        const directServerName = typeof item.directServerName === 'string' ? item.directServerName : '';
        const mcpAliases = [...new Set([...codexMcpNames, ...(directServerName ? [directServerName] : [])])];
        items.push({
          id,
          name: String(item.name || id || ''),
          description: String(item.description || ''),
          channel: String(item.channel || 'system_connector'),
          route: routes[item.route] || '',
          routeKind: String(item.route || ''),
          toolCount: Number(item.toolCount) || 0,
          primaryBind: item.primaryBind || null,
          codexMcpNames,
          mcpAliases,
          appIds: Array.isArray(item.appIds) ? item.appIds : [],
          legacyAppIds: Array.isArray(item.legacyAppIds) ? item.legacyAppIds : [],
          unavailable: false,
        });
      }
      const coveredMcp = new Set(items.flatMap((item) => item.mcpAliases));
      const coveredApps = new Set(items.flatMap((item) => [...item.appIds, ...item.legacyAppIds]));
      for (const name of selected.mcp) {
        if (!coveredMcp.has(name)) {
          items.push({
            id: `missing:mcp:${name}`,
            name,
            description: '',
            channel: 'missing',
            route: '',
            routeKind: '',
            toolCount: 0,
            primaryBind: { group: 'mcp', id: name },
            codexMcpNames: [name],
            mcpAliases: [name],
            appIds: [],
            legacyAppIds: [],
            unavailable: true,
          });
        }
      }
      for (const id of selected.apps) {
        if (!coveredApps.has(id)) {
          items.push({
            id: `missing:app:${id}`,
            name: `${this.t('历史应用', 'Previous app')} · …${id.slice(-8)}`,
            description: '',
            channel: 'missing',
            route: '',
            routeKind: '',
            toolCount: 0,
            primaryBind: { group: 'apps', id },
            codexMcpNames: [],
            mcpAliases: [],
            appIds: [id],
            legacyAppIds: [id],
            unavailable: true,
          });
        }
      }

      const isItemSelected = (item) => (
        item.mcpAliases.some((n) => selected.mcp.has(n))
        || item.appIds.some((id) => selected.apps.has(id))
        || item.legacyAppIds.some((id) => selected.apps.has(id))
      );
      const toggleItem = (item, checked) => {
        for (const n of item.mcpAliases) selected.mcp.delete(n);
        for (const id of item.appIds) selected.apps.delete(id);
        for (const id of item.legacyAppIds) selected.apps.delete(id);
        if (checked && item.primaryBind?.id) {
          selected[item.primaryBind.group].add(item.primaryBind.id);
        }
      };

      loading.remove();
      const bar = make('div', 'collection-allocation-bar');
      const search = make('input', 'collection-allocation-search');
      search.type = 'search';
      search.placeholder = this.t('搜索 MCP、应用或渠道', 'Search MCPs, apps, or channels');
      search.setAttribute('aria-label', search.placeholder);
      search.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault(); });
      const status = make('span', 'collection-note');
      status.setAttribute('aria-live', 'polite');
      const body = make('div', 'collection-allocation-body');
      const empty = make('p', 'collection-note', items.length ? this.t('没有匹配项', 'No matches') : this.t('暂无可分配的工具或应用', 'No tools or apps available'));
      if (items.length >= 6) bar.append(search);
      bar.append(status);
      host.append(bar, body, empty);

      const renderOption = (item) => {
        const row = make('label', 'collection-mcp-option');
        row.dataset.itemId = item.id;
        const cb = make('input');
        cb.type = 'checkbox';
        cb.value = item.primaryBind?.id || item.id;
        cb.checked = isItemSelected(item);
        cb.disabled = !writable;
        cb.onchange = () => {
          toggleItem(item, cb.checked);
          refresh();
        };
        const copy = make('span', 'collection-mcp-copy');
        copy.append(make('span', 'collection-mcp-name', item.name));
        if (item.unavailable) {
          row.title = item.primaryBind?.id || item.id;
          copy.append(make('span', 'collection-mcp-badge unavailable', this.t('当前不可用', 'Unavailable')));
        } else {
          if (item.route) {
            const cls = item.routeKind === 'direct' ? 'collection-mcp-badge direct' : 'collection-mcp-badge';
            copy.append(make('span', cls, item.route));
          }
          if (item.toolCount > 0) {
            copy.append(make('span', 'collection-tool-count', this.t(`${item.toolCount} 个工具`, `${item.toolCount} tools`)));
          }
        }
        row.dataset.search = [item.name, item.route, item.description, ...item.codexMcpNames, ...item.appIds].join(' ').toLowerCase();
        row.append(cb, copy);
        return row;
      };

      const primaryChannels = [
        ['missing', this.t('暂不可用的分配', 'Unavailable selections')],
        ['direct', this.t('统一网关 · 本机直连', 'Unified Gateway · Direct')],
        ['codex_mcp', this.t('Codex 本地 MCP', 'Codex local MCP')],
        ['personal_connector', this.t('ChatGPT 个人连接器', 'ChatGPT personal connectors')],
      ];
      for (const [channel, title] of primaryChannels) {
        const entries = items.filter((item) => item.channel === channel);
        if (!entries.length) continue;
        entries.sort((a, b) => Number(isItemSelected(b)) - Number(isItemSelected(a)));
        const section = make('fieldset', 'collection-mcp-field');
        section.dataset.channel = channel;
        section.append(make('legend', 'collection-mcp-legend', `${title} · ${entries.length}`));
        const list = make('div', 'collection-mcp-list');
        for (const item of entries) list.append(renderOption(item));
        section.append(list);
        if (channel === 'missing') {
          section.append(make('p', 'collection-note',
            this.t('取消勾选并保存可移除旧分配。', 'Uncheck and save to remove previous selections.')));
        }
        body.append(section);
      }

      const systemEntries = items.filter((item) => item.channel === 'system_connector');
      let systemDisclosure = null;
      if (systemEntries.length) {
        systemEntries.sort((a, b) => Number(isItemSelected(b)) - Number(isItemSelected(a)));
        systemDisclosure = make('details', 'collection-more-connectors');
        systemDisclosure.dataset.channel = 'system_connector';
        const hasCheckedSystem = systemEntries.some((item) => isItemSelected(item));
        if (hasCheckedSystem) systemDisclosure.open = true;
        const summary = make('summary', 'collection-more-summary', this.t(
          `更多 ChatGPT 系统连接器 · ${systemEntries.length}`,
          `More ChatGPT system connectors · ${systemEntries.length}`,
        ));
        const list = make('div', 'collection-mcp-list');
        for (const item of systemEntries) list.append(renderOption(item));
        systemDisclosure.append(summary, list);
        body.append(systemDisclosure);
      }

      const hasAnyAppItem = items.some((item) => item.primaryBind?.group === 'apps' || item.appIds.length > 0);
      const refresh = () => {
        const query = search.value.trim().toLowerCase();
        const checked = items.filter((item) => isItemSelected(item));
        const missing = checked.filter((item) => item.unavailable).length;
        const checkedTools = checked.reduce((sum, item) => sum + (item.toolCount || 0), 0);
        const parts = [this.t(`已选 ${checked.length}`, `${checked.length} selected`)];
        if (checkedTools > 0) parts.push(this.t(`${checkedTools} 个工具`, `${checkedTools} tools`));
        if (missing) parts.push(this.t(`${missing} 不可用`, `${missing} unavailable`));
        status.textContent = parts.join(' · ');
        let matches = 0;
        for (const section of body.children) {
          const titleEl = section.querySelector('legend, summary');
          const title = (titleEl?.textContent || '').toLowerCase();
          let visible = 0;
          for (const row of section.querySelectorAll('label')) {
            row.hidden = !!query && !title.includes(query) && !row.dataset.search.includes(query);
            if (!row.hidden) visible++;
          }
          section.hidden = !visible;
          if (section === systemDisclosure && query && visible > 0) systemDisclosure.open = true;
          matches += visible;
        }
        empty.hidden = !!matches;
      };
      search.oninput = () => { refresh(); body.scrollTop = 0; };
      refresh();
      return () => ({
        mcpServers: [...selected.mcp],
        ...(!col || hasApps || hasAnyAppItem ? { accountApps: [...selected.apps] } : {}),
      });
    }).catch((error) => {
      if (!isCurrent()) return;
      loading.className = 'error';
      loading.textContent = error?.message || this.t('无法读取 MCP 与应用', 'Could not load MCP and apps');
    });
    return ready;
  }

  async openNameDialog({ mode = 'create', collection = null } = {}) {
    if (this.error || this.data.capabilities?.mode !== 'unified-local') {
      await this.load({ silent: true, invalidate: true });
      if (this.error || this.data.capabilities?.mode !== 'unified-local') {
        this.bridgeApi()?.toast?.(this.error || this.t('项目集合正在加载', 'Loading collections'), 'warning');
        window.dispatchEvent(new CustomEvent('cweb:open-collections-panel'));
        return;
      }
    }
    const isEdit = mode === 'rename' && Boolean(collection);
    const title = isEdit ? this.t('重命名项目集合', 'Rename collection') : this.t('新建项目集合', 'New project collection');
    this.openModal({
      title,
      buildBody: (card, { isCurrent }) => {
        const form = make('form', '');
        const label = make('label', 'collection-form-label', this.t('集合名称', 'Collection name'));
        const input = make('input', '');
        input.type = 'text';
        input.maxLength = 160;
        input.required = true;
        input.value = isEdit ? String(collection.name || '') : '';
        input.placeholder = this.t('例如：余、某独立项目', 'e.g. Side Project');
        label.append(input);
        form.append(label);

        const err = make('p', 'error');
        err.setAttribute('role', 'alert');
        const actions = make('div', 'modal-actions');
        const submit = make('button', 'primary-button', isEdit ? this.t('保存名称', 'Save') : this.t('创建集合', 'Create'));
        submit.type = 'submit';
        const emptySelection = () => ({ mcpServers: [], accountApps: [] });
        let selection = emptySelection;
        let saving = false;
        const updateSubmit = () => {
          const name = normalizeCollectionName(input.value);
          submit.disabled = saving || !name || (isEdit ? name === collection.name : !selection);
        };
        input.addEventListener('input', updateSubmit);
        updateSubmit();
        if (!isEdit) {
          const options = make('details', 'collection-create-options');
          const body = make('div', 'collection-allocation');
          options.append(make('summary', '', this.t('分配 MCP 与应用', 'Choose MCP and apps')), body);
          form.append(options);
          // A plain local collection needs no inventory request or implicit app grants.
          let inventoryState = 'idle';
          options.addEventListener('toggle', async () => {
            if (saving || inventoryState === 'ready') return;
            if (!options.open) {
              selection = emptySelection;
              updateSubmit();
              return;
            }
            selection = null;
            updateSubmit();
            if (inventoryState === 'loading') return;
            inventoryState = 'loading';
            body.replaceChildren();
            const read = await this.mountAllocations(body, null, isCurrent, true);
            if (!isCurrent()) return;
            inventoryState = read ? 'ready' : 'idle';
            selection = read || (options.open ? null : emptySelection);
            updateSubmit();
          });
        }
        actions.append(submit);
        form.append(err, actions);

        form.onsubmit = async (e) => {
          e.preventDefault();
          if (submit.disabled || !isCurrent()) return;
          const name = normalizeCollectionName(input.value);
          if (!name) { err.textContent = this.t('请输入集合名称', 'Please enter a name'); return; }
          saving = true;
          updateSubmit();
          form.inert = true;
          err.textContent = '';
          try {
            if (isEdit) {
              await this.request(`/api/collections/${encodeURIComponent(collection.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ name }),
              });
            } else {
              const payload = { name, ...selection() };
              const res = await this.request('/api/collections', {
                method: 'POST',
                body: JSON.stringify(payload),
              });
              if (res?.collection?.id) {
                this.expanded.add(res.collection.id);
                this.#saveExpanded();
              }
            }
            if (isCurrent()) this.closeDialog();
            await this.load({ silent: true, invalidate: true });
            await this.bridgeApi()?.refreshThreads?.();
            if (!isEdit) window.dispatchEvent(new CustomEvent('cweb:open-collections-panel'));
          } catch (error) {
            err.textContent = error?.message || this.t('操作失败', 'Operation failed');
            saving = false;
            form.inert = false;
            updateSubmit();
          }
        };
        card.append(form);
      },
    });
  }

  async openMemoryDialog(colOrId) {
    if (typeof colOrId === 'string' && !this.data.collections.some((c) => c.id === colOrId)) await this.load({ silent: true });
    const col = typeof colOrId === 'string'
      ? this.data.collections.find((c) => c.id === colOrId)
      : colOrId;
    if (!col?.id) return;
    const writable = this.canWrite();
    this.openModal({
      title: this.t(`指令与记忆 · ${col.name}`, `Instructions & Memory · ${col.name}`),
      buildBody: (card, { isCurrent }) => {
        const facts = make('p', 'collection-memory-facts', this.t(
          '集合内的会话共用这份指令与记忆，保存后从下一轮生效。',
          'Instructions and memory here are automatically injected into every turn in this collection (Codex, Antigravity & DeepSeek).',
        ));
        const statusRow = make('div', 'collection-memory-status-row');
        const status = make('p', 'collection-memory-status', this.t('正在读取…', 'Loading…'));
        statusRow.append(status);

        const textarea = make('textarea', 'collection-memory-textarea');
        textarea.setAttribute('aria-label', this.t('指令与记忆', 'Instructions & memory'));
        textarea.maxLength = 64_000;
        textarea.readOnly = !writable;
        textarea.disabled = true;
        textarea.placeholder = this.t(
          '记录该项目的背景信息、设备标识、约定规范、常用路径或偏好…',
          'Project context, device IDs, conventions, paths, or preferences…',
        );
        const counter = make('span', 'collection-memory-counter', '0 / 64,000');
        const updateCounter = () => {
          counter.textContent = `${textarea.value.length.toLocaleString()} / 64,000`;
        };
        textarea.addEventListener('input', updateCounter);

        const actions = make('div', 'modal-actions');
        const save = make('button', 'primary-button', this.t('保存记忆', 'Save'));
        save.type = 'button';
        save.disabled = true;
        actions.append(counter, ...(writable ? [save] : []));
        status.setAttribute('role', 'status');
        card.append(facts, textarea, statusRow, actions);

        let currentRevision = '0', lastSaved = '';
        textarea.addEventListener('input', () => { save.disabled = !writable || textarea.value === lastSaved; status.textContent = ''; });
        this.request(`/api/collections/${encodeURIComponent(col.id)}/memory`)
          .then((mem) => {
            if (!isCurrent()) return;
            currentRevision = String(mem?.revision || '0');
            textarea.value = lastSaved = String(mem?.instructions || '');
            textarea.disabled = false;
            updateCounter();
            status.textContent = mem?.updatedAt
              ? this.t(`上次更新：${shortTime(mem.updatedAt, 'zh')}（v${currentRevision}）`, `Updated ${shortTime(mem.updatedAt, 'en')} (v${currentRevision})`)
              : this.t('尚未填写指令与记忆', 'No instructions saved yet');
          })
          .catch((error) => {
            if (!isCurrent()) return;
            status.className = 'collection-memory-status error';
            status.textContent = error?.message || this.t('读取失败', 'Failed to load');
          });

        save.onclick = async () => {
          save.disabled = true;
          status.className = 'collection-memory-status';
          status.textContent = this.t('正在保存…', 'Saving…');
          textarea.readOnly = true;
          try {
            const saved = await this.request(`/api/collections/${encodeURIComponent(col.id)}/memory`, {
              method: 'PATCH',
              body: JSON.stringify({ instructions: textarea.value, revision: currentRevision }),
            });
            lastSaved = textarea.value;
            currentRevision = String(saved?.revision || currentRevision);
            status.className = 'collection-memory-status success';
            status.textContent = this.t(`已保存（v${currentRevision}），下轮对话立即生效`, `Saved (v${currentRevision}); active on next turn`);
            await this.load({ silent: true, invalidate: true });
          } catch (error) {
            status.className = 'collection-memory-status error';
            status.textContent = error?.message || this.t('保存失败', 'Failed to save');
          } finally {
            if (isCurrent()) { textarea.readOnly = !writable; save.disabled = !writable || textarea.value === lastSaved; }
          }
        };
      },
      initialFocus: (card) => card.querySelector('textarea'),
    });
  }

  openMcpDialog(col) {
    if (!col?.id) return;
    const writable = this.canWrite();
    this.openModal({
      title: this.t(`MCP 与应用 · ${col.name}`, `MCP & apps · ${col.name}`),
      buildBody: (card, { isCurrent }) => {
        const note = make('p', 'collection-memory-facts', this.t(
          '与「工具与扩展 · 统一 MCP 网关」同步并自动去重；勾选后同时对 Codex 与 AGY/DeepSeek 本机直连生效，下一轮对话起应用。',
          'Synced & deduplicated with Tools & Extensions (Unified MCP Gateway). Applies to Codex and direct AGY/DeepSeek routes on the next turn.',
        ));
        const body = make('div', 'collection-allocation');
        const err = make('p', 'error');
        err.setAttribute('role', 'alert');
        const actions = make('div', 'modal-actions');
        const save = make('button', 'primary-button', this.t('保存分配', 'Save'));
        save.type = 'button';
        save.disabled = true;
        card.append(note, body, err);
        if (writable) { actions.append(save); card.append(actions); }
        let selection;
        const key = (values) => JSON.stringify([...(values || [])].sort());
        const updateSave = () => {
          if (!selection) return;
          const { mcpServers, accountApps } = selection();
          save.disabled = !writable || (key(mcpServers) === key(col.mcpServers) && key(accountApps) === key(col.accountApps));
        };
        body.addEventListener('change', updateSave);
        this.mountAllocations(body, col, isCurrent, writable).then((read) => {
          if (isCurrent()) selection = read;
        });
        save.onclick = async () => {
          if (save.disabled || !selection) return;
          body.inert = true;
          save.disabled = true;
          err.textContent = '';
          try {
            await this.request(`/api/collections/${encodeURIComponent(col.id)}/mcp-servers`, {
              method: 'PATCH', body: JSON.stringify(selection()),
            });
            this.bridgeApi()?.toast?.(this.t('已保存 MCP 与应用', 'MCP and apps saved'));
            if (isCurrent()) this.closeDialog();
            await this.load({ silent: true, invalidate: true });
          } catch (error) {
            err.textContent = error?.message || this.t('保存失败', 'Failed to save');
            if (isCurrent()) { body.inert = false; updateSave(); }
          }
        };
      },
    });
  }

  openDeleteDialog(col) {
    if (!col?.id) return;
    this.openModal({
      title: this.t(`永久删除「${col.name}」`, `Permanently delete “${col.name}”`),
      className: 'collection-delete-modal',
      buildBody: (card, { isCurrent }) => {
        const preview = this.renderUsage({ loading: true });
        const warn = make('div', 'collection-delete-warning', this.t(
          '将永久删除集合内的会话（含移入和已归档）、子代理、调用记录、专属附件、集合指令与记忆、集合定时任务，以及下方目录中的源码和未推送改动。保留已移出的会话、外部项目目录、GitHub 远端和已写入 MemoryBridge 的记忆。此操作不可撤销。',
          'Permanently delete member chats (including moved-in and archived chats), subagents, calls, exclusive attachments, collection instructions, memory, schedules and the folder below, including unpushed work. Detached chats, external project folders, GitHub remotes and saved MemoryBridge memories are kept.'));
        warn.append(make('code', 'collection-delete-path', col.path));
        const form = make('form', '');
        const label = make('label', 'collection-form-label', this.t(
          `请输入集合名称「${col.name}」以确认删除`,
          `Type “${col.name}” to confirm deletion`,
        ));
        const input = make('input', '');
        input.type = 'text';
        input.autocomplete = 'off';
        input.placeholder = col.name;
        label.append(input);
        const err = make('p', 'error', '');
        const actions = make('div', 'modal-actions');
        const cancel = make('button', 'secondary-button', this.t('取消', 'Cancel'));
        cancel.type = 'button';
        cancel.onclick = () => this.closeDialog();
        const delBtn = make('button', 'primary-button danger', this.t('确认永久删除', 'Delete permanently'));
        delBtn.type = 'submit';
        let revision;
        const validate = () => { delBtn.disabled = !revision || input.readOnly || input.value.trim() !== col.name; };
        validate();
        input.addEventListener('input', validate);
        this.request('/api/collections/' + encodeURIComponent(col.id) + '/usage?intent=delete').then(usage => {
          if (!isCurrent()) return;
          preview.replaceWith(this.renderUsage(usage));
          if (!usage.truncated) revision = usage.revision;
          validate();
        }).catch(error => {
          if (!isCurrent()) return;
          preview.remove();
          input.readOnly = true;
          err.textContent = error?.message || this.t('无法核对删除范围，请稍后重试。', 'Unable to verify deletion scope. Try again later.');
        });
        actions.append(cancel, delBtn);
        form.append(label, err, actions);
        form.onsubmit = async (e) => {
          e.preventDefault();
          if (delBtn.disabled || input.value.trim() !== col.name) return;
          input.readOnly = true;
          delBtn.disabled = true;
          err.textContent = '';
          try {
            const res = await this.request(`/api/collections/${encodeURIComponent(col.id)}`, {
              method: 'DELETE',
              timeoutMs: 120_000,
              body: JSON.stringify({ confirmName: input.value.trim(), revision }),
            });
            this.expanded.delete(col.id);
            this.usageCache.delete(col.id);
            this.#saveExpanded();
            if (isCurrent()) this.closeDialog();
            this.bridgeApi()?.forgetDeletedCollection?.(res);
            this.bridgeApi()?.toast?.(this.t(`已删除项目集合「${col.name}」`, `Deleted collection “${col.name}”`));
            await this.bridgeApi()?.refreshThreads?.();
            await this.load({ silent: true, invalidate: true });
          } catch (error) {
            err.textContent = error?.message || this.t('删除失败', 'Failed to delete');
            input.readOnly = false;
            revision = null;
            validate();
          }
        };
        card.append(preview, warn, form);
      },
    });
  }

  openRootDialog() {
    const writable = this.canWrite();
    this.openModal({
      title: this.t('项目集合默认目录', 'Default folder'),
      className: 'collection-root-modal',
      initialFocus: (card) => card,
      buildBody: (card, { isCurrent }) => {
        card.classList.add('collection-root-dialog');
        const note = make('p', 'collection-location-note', this.t(
          '仅用于新建的项目集合，已有集合不会移动。', 'Applies to new collections. Existing collections stay in place.',
        ));
        const toolbar = make('form', 'collection-directory-toolbar');
        const pathInput = make('input', '');
        pathInput.type = 'text';
        pathInput.spellcheck = false;
        pathInput.autocomplete = 'off';
        pathInput.setAttribute('aria-label', this.t('本机目录', 'Local folder'));
        pathInput.value = this.data.root;
        const up = button('secondary-button', this.t('上级目录', 'Parent folder'), () => void browse(parent), { glyph: 'up', disabled: true });
        const go = button('secondary-button', this.t('打开目录', 'Browse folder'), null, { glyph: 'arrow' });
        go.type = 'submit';
        toolbar.append(up, pathInput, go);
        const status = make('p', 'collection-directory-status');
        status.setAttribute('role', 'status');
        const list = make('div', 'collection-directory-list');
        const err = make('p', 'error');
        err.setAttribute('role', 'alert');
        const save = make('button', 'primary-button', this.t('保存目录', 'Save folder'));
        save.type = 'button';
        const actions = make('div', 'modal-actions');
        actions.append(save);
        card.append(note, toolbar, status, list, err);
        if (writable) card.append(actions);

        const existing = new Map(this.data.collections.map((col) => [col.path, col.name]));
        let serial = 0, parent = '', saving = false;
        const update = ({ loading = false, selectable = true } = {}) => {
          const path = pathInput.value.trim();
          up.disabled = !parent || loading || saving;
          go.disabled = !path || loading || saving;
          save.disabled = !writable || loading || saving || !selectable || !path || path === this.data.root || existing.has(path);
          list.hidden = !list.childElementCount;
        };
        const browse = async (path) => {
          if (!path || saving) return;
          const ticket = ++serial;
          pathInput.value = path;
          status.textContent = this.t('正在读取目录…', 'Reading folder…');
          err.textContent = '';
          list.replaceChildren();
          update({ loading: true });
          try {
            const res = await this.request(`/api/collections/directories?path=${encodeURIComponent(path)}`);
            if (!isCurrent() || serial !== ticket) return;
            pathInput.value = res.path;
            parent = res.parent;
            for (const sub of res.directories || []) {
              const name = existing.get(sub.path);
              const item = button('collection-directory-item', sub.path, () => void browse(sub.path),
                { glyph: 'folder', text: name || sub.name, disabled: Boolean(name) });
              if (name) item.append(make('span', 'collection-directory-kind', this.t('已有集合', 'In use')));
              else item.append(icon('chevron'));
              list.append(item);
            }
            const count = list.childElementCount;
            status.textContent = !res.selectable || existing.has(res.path)
              ? this.t('此目录不能设为默认目录。', 'This folder cannot be selected.')
              : count ? this.t(`${count}${res.truncated ? '+' : ''} 个子目录`, `${count}${res.truncated ? '+' : ''} subfolders`)
              : this.t('当前目录没有子目录。', 'This folder has no subfolders.');
            update({ selectable: res.selectable });
          } catch (error) {
            if (!isCurrent() || serial !== ticket) return;
            status.textContent = '';
            parent = '';
            err.textContent = error?.message || this.t('无法读取目录', 'Cannot read directory');
            update({ selectable: false });
          }
        };
        toolbar.onsubmit = (event) => {
          event.preventDefault();
          void browse(pathInput.value.trim());
        };
        pathInput.oninput = () => {
          ++serial;
          parent = '';
          list.replaceChildren();
          err.textContent = '';
          status.textContent = this.t('按回车浏览，保存时会创建不存在的目录。', 'Press Enter to browse. Saving creates missing folders.');
          update();
        };
        void browse(this.data.root);
        save.onclick = async () => {
          if (save.disabled) return;
          saving = true;
          pathInput.readOnly = true;
          update();
          err.textContent = '';
          try {
            await this.request('/api/collections/settings', {
              method: 'PATCH', body: JSON.stringify({ root: pathInput.value.trim() }),
            });
            this.bridgeApi()?.toast?.(this.t('集合默认目录已更新', 'Default folder updated'));
            if (isCurrent()) this.closeDialog();
            await this.load({ silent: true, invalidate: true });
          } catch (error) {
            if (!isCurrent()) return;
            err.textContent = error?.message || this.t('保存失败', 'Failed to save');
            saving = false;
            pathInput.readOnly = false;
            update();
          }
        };
      },
    });
  }

  /* ───────────────────────────── Rendering ───────────────────────────── */

  // A single disclosure is active at a time. The native popover top layer
  // avoids clipping menus at the edges of short cards and scrolling panes.
  closeMenu({ restore = false } = {}) {
    if (!this.menu) return;
    const { trigger, panel } = this.menu;
    this.menu = null;
    trigger.setAttribute('aria-expanded', 'false');
    if (panel.hasAttribute('popover')) panel.hidePopover();
    panel.remove();
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
    if (this.deferredRender) {
      this.deferredRender = false;
      requestAnimationFrame(() => this.render());
    }
  }

  menuButton(cls, label, menuClass, actions) {
    const trigger = button(cls, label, (event) => {
      event.stopPropagation();
      const wasOpen = this.menu?.trigger === trigger;
      this.closeMenu();
      if (wasOpen) return;
      const panel = make('div', menuClass);
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', label);
      for (const [name, action, opts = {}] of actions) {
        const item = button('collection-action' + (opts.danger ? ' danger' : ''), name, (e) => {
          e.stopPropagation();
          this.closeMenu({ restore: true });
          void action();
        }, { text: name, disabled: opts.disabled });
        if (opts.note) item.append(make('span', 'collection-action-note', opts.note));
        panel.append(item);
      }
      this.menu = { trigger, panel };
      trigger.setAttribute('aria-expanded', 'true');
      if (typeof panel.showPopover === 'function') panel.setAttribute('popover', 'manual');
      trigger.after(panel);
      if (panel.hasAttribute('popover')) {
        panel.showPopover();
        const rect = trigger.getBoundingClientRect();
        const width = document.documentElement.clientWidth;
        const height = window.visualViewport?.height || window.innerHeight;
        const offset = window.visualViewport?.offsetTop || 0;
        const above = rect.top - offset - 12;
        const below = height + offset - rect.bottom - 12;
        const up = panel.offsetHeight > below && above > below;
        panel.style.maxHeight = Math.max(48, up ? above : below) + 'px';
        panel.style.left = Math.max(8, Math.min(width - 8, rect.right) - panel.offsetWidth) + 'px';
        panel.style.top = (up ? rect.top - 4 - panel.offsetHeight : rect.bottom + 4) + 'px';
      }
      panel.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
    }, { glyph: 'more' });
    trigger.setAttribute('aria-expanded', 'false');
    return trigger;
  }

  renderToolbar(ready, writable) {
    const tools = document.getElementById('collectionTools');
    if (!tools) return;
    const create = button('collection-create', this.t('新建项目集合', 'New collection'),
      () => void this.openNameDialog(), { glyph: 'add', text: this.t('新集合', 'New'), disabled: !ready || !writable });
    create.dataset.collectionAction = 'create';
    const folder = button('collections-icon-button', this.t('默认存储目录', 'Default folder'),
      () => this.openRootDialog(), { glyph: 'folder', disabled: !ready });
    tools.replaceChildren(create, folder);
  }

  renderThread(col, thread, active, writable) {
    const tid = String(thread.id);
    const row = make('div', 'collection-thread-row' + (active ? ' active' : ''));
    row.dataset.threadId = tid;
    row.setAttribute('role', 'listitem');
    const title = thread.name || thread.title || thread.preview || this.t('新会话', 'New chat');
    const open = button('collection-thread-open', title, () => void this.openThread(tid));
    if (active) open.setAttribute('aria-current', 'page');
    const titleLine = make('span', 'collection-thread-title');
    const activity = col.activity?.threads?.find((t) => String(t.id) === tid);
    const waiting = activity?.kind === 'waiting' || activity?.pendingCount > 0;
    const running = isRunningStatus(thread.status) || activity?.kind === 'running';
    if (waiting || running) titleLine.append(make('span', 'thread-status-dot ' + (waiting ? 'waiting' : 'running')));
    titleLine.append(make('span', 'collection-thread-title-text', title));
    const meta = waiting ? this.t('待确认', 'Waiting') : running ? this.t('运行中', 'Running')
      : shortTime(thread.updatedAt || thread.createdAt, this.language);
    open.append(titleLine, make('span', 'collection-thread-meta', meta));
    const disabled = !writable;
    const menu = this.menuButton('collection-thread-menu-btn', this.t(`会话操作 · ${title}`, `Chat actions · ${title}`), 'collection-thread-menu', [
      [this.t('重命名', 'Rename'), () => this.bridgeApi()?.renameThread?.(thread), { disabled }],
      [this.t('移出集合', 'Move out'), () => this.detachThreadFromCollection(col, thread), { disabled: disabled || waiting || running }],
      [this.t('删除会话', 'Delete chat'), () => this.bridgeApi()?.deleteThread?.(thread), { disabled, danger: true }],
    ]);
    row.append(open, menu);
    return row;
  }

  renderCard(col, activeTid, writable, pending, unavailable) {
    const expanded = this.expanded.has(col.id);
    const busy = this.busy.has(col.id);
    const disabled = !writable || busy;
    const threads = this.threadsForCollection(col);
    const act = col.activity || {};
    const card = make('article', 'collection-card' + (expanded ? ' is-expanded' : ''));
    card.dataset.collectionId = col.id;
    if (threads.some((t) => String(t.id) === activeTid)) card.dataset.current = 'true';
    const head = make('div', 'collection-card-head');
    const toggle = button('collection-toggle', col.name, () => this.toggleExpand(col.id), { glyph: 'chevron' });
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.append(make('span', 'collection-name-text', col.name));
    if (!pending && !unavailable && (threads.length || !expanded)) {
      const count = make('span', 'collection-count', String(threads.length));
      const desc = this.t(`${threads.length} 个会话`, `${threads.length} chats`);
      toggle.setAttribute('aria-label', col.name + ' · ' + desc);
      count.title = desc;
      toggle.append(count);
    }
    if (act.kind === 'running' || act.kind === 'waiting') {
      card.dataset.activity = act.kind;
      const glyph = make('span', 'thread-status-dot ' + act.kind);
      glyph.title = act.kind === 'waiting' ? this.t('待确认', 'Waiting') : this.t('运行中', 'Running');
      toggle.append(glyph);
    }
    const create = button('collection-new-thread', this.t(`在「${col.name}」中新建会话`, `New chat in ${col.name}`),
      () => void this.createThreadInCollection(col), {
        glyph: 'write', text: busy ? this.t('新建中…', 'Creating…') : this.t('新会话', 'New chat'), disabled,
      });
    const usage = this.usageCache.get(col.id);
    const servers = col.mcpServers?.length || 0;
    const apps = col.accountApps?.length;
    const allocation = [
      servers ? this.t(servers + ' 直连', servers + ' direct') : '',
      apps ? this.t(apps + ' 应用', apps + ' apps') : '',
    ].filter(Boolean).join(' · ');
    const menu = this.menuButton('collection-actions-summary', this.t(`集合操作 · ${col.name}`, `Collection actions · ${col.name}`), 'collection-action-menu', [
      [this.t('指令与记忆', 'Instructions & memory'), () => this.openMemoryDialog(col),
        { note: col.memory?.hasInstructions ? this.t('已设置', 'Set') : '' }],
      [this.t('MCP 与应用', 'MCP & apps'), () => this.openMcpDialog(col), { note: allocation }],
      [usage ? this.t('隐藏空间用量', 'Hide usage') : this.t('空间用量', 'Disk usage'), () => this.toggleUsage(col)],
      [this.t('重命名', 'Rename'), () => this.openNameDialog({ mode: 'rename', collection: col }), { disabled }],
      [this.t('永久删除', 'Delete permanently'), () => this.openDeleteDialog(col), { danger: true, disabled }],
    ]);
    head.append(toggle, create, menu);
    card.append(head);
    if (usage) card.append(this.renderUsage(usage));
    const error = this.actionErrors.get(col.id);
    if (error) card.append(make('div', 'collection-inline-error', error));
    if (expanded) {
      const body = make('div', 'collection-card-body');
      if (pending || unavailable || !threads.length) {
        const message = unavailable ? this.t('无法读取会话', 'Chats unavailable')
          : pending ? this.t('正在读取会话…', 'Loading chats…') : this.t('暂无会话', 'No chats yet');
        const empty = make('div', 'collection-empty-threads', message);
        if (unavailable) empty.append(button('collections-retry', this.t('重试', 'Retry'), () => void this.refreshPanel(),
          { text: this.t('重试', 'Retry') }));
        body.append(empty);
      } else {
        const list = make('div', 'collection-inline-threads');
        list.setAttribute('role', 'list');
        for (const thread of threads) list.append(this.renderThread(col, thread, String(thread.id) === activeTid, writable));
        body.append(list);
      }
      card.append(body);
    }
    return card;
  }

  render() {
    if (!this.root) return;
    if (this.menu) { this.deferredRender = true; return; }
    if (!this.panelOpen) return;
    const state = this.bridgeApi()?.getState?.();
    const writable = this.canWrite();
    const ready = Boolean(this.data.capabilities?.mode === 'unified-local' && !this.error);
    const unavailable = state?.archivedView ? this.archiveError : state?.threadListError;
    const pending = state?.archivedView ? !this.archiveSnapshot : state?.threadsLoaded === false;
    const activeTid = this.currentThreadId();
    if (activeTid !== this.lastActiveTid) {
      this.lastActiveTid = activeTid;
      const active = this.data.collections.find((c) => c.threadIds.includes(activeTid) || state?.currentThread?.collectionId === c.id);
      if (active) this.expanded.add(active.id);
    }
    const frag = document.createDocumentFragment();
    const focused = document.activeElement;
    const prev = focused?.closest('.collection-card');
    const prevRow = focused?.closest('.collection-thread-row');
    const inToolbar = focused?.closest('#collectionTools');
    this.renderToolbar(ready, writable);
    this.root.setAttribute('aria-busy', String(this.loading));
    if (this.error) {
      const box = make('div', 'collections-state error');
      box.setAttribute('role', 'alert');
      const retry = this.t('重试', 'Retry');
      box.append(make('span', '', this.error), button('collections-retry', retry, () => void this.load(), { text: retry }));
      frag.append(box);
    } else if (!ready) {
      frag.append(make('div', 'collections-state', this.t('正在读取项目集合…', 'Loading collections…')));
    } else if (!this.data.collections.length) {
      frag.append(make('div', 'collections-state', this.t('暂无项目集合', 'No collections yet')));
    } else {
      for (const col of this.data.collections) frag.append(this.renderCard(col, activeTid, writable, pending, unavailable));
    }
    this.root.replaceChildren(frag);
    if (prev || inToolbar) {
      const card = inToolbar || [...this.root.children].find((el) => el.dataset.collectionId === prev.dataset.collectionId);
      const area = prevRow ? [...(card?.querySelectorAll('.collection-thread-row') || [])].find((el) => el.dataset.threadId === prevRow.dataset.threadId) : card;
      area?.getElementsByClassName(focused.className)?.[0]?.focus({ preventScroll: true });
    }
  }
}

export function initCollections(options = {}) {
  const controller = new CollectionsController(options);
  controller.render();
  void controller.load();

  document.addEventListener('pointerdown', (e) => {
    const menu = controller.menu;
    if (menu && !menu.panel.contains(e.target) && !menu.trigger.contains(e.target)) controller.closeMenu();
  }, true);
  document.addEventListener('focusin', (e) => {
    const menu = controller.menu;
    if (menu && !menu.panel.contains(e.target) && e.target !== menu.trigger) controller.closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (!controller.menu || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    controller.closeMenu({ restore: true });
  }, true);
  document.addEventListener('scroll', (e) => {
    if (controller.menu && e.target !== controller.menu.panel
        && e.target.contains?.(controller.menu.trigger)) controller.closeMenu();
  }, true);
  window.addEventListener('resize', () => controller.closeMenu());
  window.addEventListener('cweb:app-ready', () => void controller.load({ silent: true, invalidate: true }));
  window.addEventListener('cweb:threads-updated', () => controller.render());
  window.addEventListener('cweb:thread-changed', () => controller.render());
  window.addEventListener('cweb:collections-changed', (e) => {
    controller.actionErrors.delete(e.detail?.id);
    if (e.detail?.action === 'deleted') controller.closeMenu();
    void controller.load({ silent: true, invalidate: true });
  });
  window.addEventListener('cweb:create-collection', () => void controller.openNameDialog());
  window.addEventListener('cweb:open-collection-memory', (event) => {
    const id = String(event?.detail?.id || '').trim();
    if (id) void controller.openMemoryDialog(id);
  });
  window.addEventListener('cweb:toolkit-collections-open', () => void controller.refreshPanel());
  window.addEventListener('cweb:toolkit-collections-close', () => {
    controller.panelOpen = false;
    controller.usageCache.clear();
    controller.closeMenu();
    controller.scheduleRecovery();
  });
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      controller.scheduleRecovery();
      if (controller.error || controller.hasActiveCollections() || Date.now() - controller.lastLoadedAt > 20_000) {
        void controller.load({ silent: true });
      }
    }
  });
  window.addEventListener('storage', (event) => {
    if (event.key === 'cweb_lang') controller.render();
  });
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => controller.render()).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang'],
    });
  }
  window.__cwebCollectionsController = controller;
  return controller;
}

if (typeof document !== 'undefined' && document.getElementById('collectionsSection')) {
  initCollections();
}
