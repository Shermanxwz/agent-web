// Offline product fixture for the real Delegation Worker MCP App.
// It deliberately uses the production MCP Apps host and the production
// double-iframe sandbox. Only the App Server RPC boundary is replaced here.
const panelRoute = '/fixture/worker-panel.html';
const nativeFetch = window.fetch.bind(window);
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 400,
  status,
  async json() { return clone(body); },
  async text() { return JSON.stringify(body); },
  clone() { return response(body, status); },
});

let saveFailure = false;
const officialModels = [
  { id: 'gpt-6-sol', displayName: 'GPT-6 Sol', description: 'Fixture official worker', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
  { id: 'gpt-6-luna', displayName: 'GPT-6 Luna', description: 'Fixture fast worker', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium' },
];
const serverName = 'delegation_worker';
const resourceUri = 'ui://delegation-worker/control';
const appTool = name => ({ name, description: `Offline ${name} fixture tool`, inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['app'] } } });
const serverInfo = {
  name: serverName,
  tools: {
    worker_panel: { ...appTool('worker_panel'), title: 'Delegation Worker', description: 'Offline Worker panel fixture', _meta: { ui: { resourceUri, visibility: ['app'] } } },
    worker_catalog: appTool('worker_catalog'),
    official_worker_catalog: appTool('official_worker_catalog'),
    codex_status: appTool('codex_status'),
    codex_install: appTool('codex_install'),
    worker_config_set: appTool('worker_config_set'),
    worker_profile_set: appTool('worker_profile_set'),
    provider_save: appTool('provider_save'),
    provider_delete: appTool('provider_delete'),
    provider_refresh: appTool('provider_refresh'),
    provider_probe: appTool('provider_probe'),
  },
  resources: [{ uri: resourceUri, name: 'Delegation Worker control panel', mimeType: 'text/html;profile=mcp-app', _meta: { ui: { title: 'Delegation Worker' } } }],
  resourceTemplates: [],
};
const state = {
  catalog: {
    mode: 'NATIVE', workerModePreference: 'OFFICIAL_WORKER',
    officialWorkerModelId: officialModels[0].id, officialWorkerReasoningEffort: 'medium',
    profile: { providerId: 'fixture-provider', modelId: 'fixture-chat', reasoning: 'auto', access: 'read-only', autoVerify: true },
    session: { mode: 'NATIVE', workerModePreference: 'OFFICIAL_WORKER' },
    providers: [{
      id: 'fixture-provider', name: 'Fixture Provider', baseUrl: 'https://fixture.invalid/v1', apiKeyConfigured: false,
      headers: {}, models: [{ id: 'fixture-chat', name: 'Fixture Chat', reasoning: { kind: 'effort', options: [{ value: 'auto', label: 'Auto' }, { value: 'high', label: 'High' }], source: 'operator_override', advertised: true } }],
    }],
    maintenance: { tasks: { maxCount: 500, maxAgeMs: 30 * 86400000, maxBytes: 64 * 1048576, retainedBytes: 4096, overBudget: false }, checkedAt: Date.now() },
  },
};

function catalog() { return clone(state.catalog); }
function success(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: clone(value) };
}
function failureResult() {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: '夹具模拟：保存失败（没有写入任何真实配置）' }) }] };
}
function toolResult(params = {}) {
  // The official App Server names this field `tool`; accepting `name` keeps
  // the fixture convenient for direct unit probes without changing the wire
  // shape used by the real MCP Apps host.
  const name = String(params.tool || params.name || '');
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  if (saveFailure && ['worker_config_set', 'worker_profile_set', 'provider_save', 'provider_delete', 'provider_refresh'].includes(name)) return failureResult();
  if (name === 'worker_panel') return success({ officialWorkerCatalog: { source: 'fixture', models: officialModels } });
  if (name === 'worker_catalog') return success(catalog());
  if (name === 'official_worker_catalog') return success({ source: 'fixture', models: officialModels, selectedModelId: state.catalog.officialWorkerModelId });
  if (name === 'codex_status') return success({ installed: true, version: 'fixture' });
  if (name === 'codex_install') return success({ installed: true, version: 'fixture' });
  if (name === 'worker_config_set') {
    state.catalog.workerModePreference = args.mode || state.catalog.workerModePreference;
    state.catalog.session.workerModePreference = state.catalog.workerModePreference;
    if (args.officialWorkerModelId) state.catalog.officialWorkerModelId = args.officialWorkerModelId;
    if (args.officialWorkerReasoningEffort !== undefined) state.catalog.officialWorkerReasoningEffort = args.officialWorkerReasoningEffort;
    // Saving the panel preference does not activate or exit Worker mode.
    return success({ ok: true, mode: state.catalog.workerModePreference, activeMode: state.catalog.mode, workerModePreference: state.catalog.workerModePreference });
  }
  if (name === 'worker_profile_set') {
    state.catalog.profile = { ...state.catalog.profile, ...args };
    return success({ ok: true, profile: state.catalog.profile });
  }
  if (name === 'provider_save') {
    const provider = { id: 'fixture-provider-new', name: String(args.name || 'Fixture source'), baseUrl: String(args.baseUrl || ''), apiKeyConfigured: Boolean(args.apiKey), headers: args.headers || {}, models: [{ id: 'fixture-model', name: 'Fixture Model', reasoning: { kind: 'effort', options: [{ value: 'auto', label: 'Auto' }], source: 'active_probe', advertised: true } }] };
    state.catalog.providers = [...state.catalog.providers.filter(item => item.id !== provider.id), provider];
    return success({ tested: true, provider });
  }
  if (name === 'provider_delete') {
    state.catalog.providers = state.catalog.providers.filter(item => item.id !== args.id);
    return success({ ok: true });
  }
  if (name === 'provider_refresh' || name === 'provider_probe') return success({ ok: true });
  return failureResult();
}

window.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input?.url || '', location.href);
  if (url.pathname === panelRoute) return nativeFetch(input, options);
  if (url.pathname === '/api/collections' && (options.method || 'GET') === 'GET') {
    return response({ root: '/fixture/projects', capabilities: { supported: true }, collections: [] });
  }
  if (url.pathname === '/api/meta' && (options.method || 'GET') === 'GET') {
    return response({ capabilities: { mcpAppPermissions: {} }, schema: { codexVersion: 'fixture' }, project: { path: '/fixture/projects' } });
  }
  if (url.pathname === '/api/rpc' && options.body) {
    let request;
    try { request = JSON.parse(options.body); } catch { return response({ error: 'INVALID_JSON' }, 400); }
    const method = String(request.method || '');
    if (method === 'mcpServerStatus/list') return response({ result: { data: [serverInfo] } });
    if (method === 'mcpServer/resource/read') {
      const resource = await nativeFetch(panelRoute);
      return response({ result: { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: await resource.text(), _meta: { ui: { title: 'Delegation Worker' } } }] } });
    }
    if (method === 'mcpServer/tool/call') return response({ result: toolResult(request.params) });
    return response({ error: `Fixture: unsupported official method ${method}` }, 409);
  }
  return response({ error: 'Fixture: unknown API route' }, 409);
};

window.__workerPanelFixture = {
  state,
  get saveFailure() { return saveFailure; },
  setSaveFailure(value) { saveFailure = Boolean(value); },
};

const $ = id => document.getElementById(id);
document.title = 'Delegation Worker · UI fixture';
$('threadTitle').textContent = 'Delegation Worker 面板';
$('statusLine').textContent = '离线界面验收';
$('connectionDot').classList.add('ready');
$('workspaceHeader').textContent = 'fixture / no provider';
$('emptyState').querySelector('h2').textContent = '验证 Worker 控制面板';
$('emptyState').querySelector('p').textContent = '此页面只加载真实面板和真实 MCP Apps 沙箱，不连接模型、凭据或生产服务。';
const actions = $('emptyState').querySelector('.home-actions');
const openButton = document.createElement('button');
openButton.type = 'button'; openButton.className = 'primary-button'; openButton.textContent = '打开 Worker 面板'; openButton.id = 'openWorkerPanelFixture';
const failureButton = document.createElement('button');
failureButton.type = 'button'; failureButton.className = 'nav-button fixture-only-button'; failureButton.textContent = '模拟保存失败：关'; failureButton.id = 'toggleWorkerSaveFailure'; failureButton.title = '仅离线夹具：切换下一次保存是否失败'; failureButton.style.cssText = 'width:auto;min-height:34px;padding:0 8px;font-size:11px;white-space:nowrap;color:var(--muted);'; failureButton.setAttribute('aria-pressed', 'false');
const status = document.createElement('small'); status.id = 'workerPanelFixtureStatus'; status.className = 'home-footnote'; status.textContent = '全部数据仅存在浏览器内存。';
actions?.append(openButton);
$('emptyState').querySelector('.home-footnote')?.remove();
actions?.after(status);
document.querySelector('.top-actions')?.prepend(failureButton);

const timeline = $('timeline');
const empty = $('emptyState');
const setStatus = text => { status.textContent = text; };
failureButton.onclick = () => {
  saveFailure = !saveFailure;
  failureButton.textContent = `模拟保存失败：${saveFailure ? '开' : '关'}`;
  failureButton.setAttribute('aria-pressed', String(saveFailure));
  setStatus(saveFailure ? '下一次保存会失败；不会写入真实配置。' : '保存失败模拟已关闭；数据仍只在浏览器内存。');
};

const { openStandaloneMcpApp, setMcpAppContextReader } = await import('/mcp-app-host.js');
setMcpAppContextReader(() => ({ homeView: false, threadId: 'fixture-thread' }));
openButton.onclick = async () => {
  openButton.disabled = true;
  empty.classList.add('hidden'); timeline.classList.remove('hidden');
  setStatus('正在加载真实 Delegation Worker MCP 面板…');
  try { await openStandaloneMcpApp({ threadId: 'fixture-thread', server: serverName, tool: 'worker_panel', arguments: { officialWorkerModels: officialModels } }); setStatus('面板已打开；可用“设置 → 外观”切换主题。'); }
  catch (error) { setStatus(`面板加载失败：${error.message}`); openButton.disabled = false; }
};

window.__cwebAppBridge = { setCollectionContext() {}, getState() { return {}; } };
await import('/collections.js');
window.dispatchEvent(new CustomEvent('cweb:app-ready', { detail: { meta: { schema: { codexVersion: 'Fixture · no runtime' }, workspace: '/fixture/projects' } } }));
