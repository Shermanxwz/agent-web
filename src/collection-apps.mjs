// The account inventory is returned by the owner's official App Server. Only
// display metadata is exposed; connector credentials never enter this module.
export function normalizeAccountAppIds(value) {
  if (!Array.isArray(value)) throw Object.assign(new Error('账号连接器选择无效。'), { code: 'INVALID_ACCOUNT_APPS', status: 400 });
  const result = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || id === '_default' || id.length > 256 || !/^[A-Za-z0-9_-]+$/.test(id)) throw Object.assign(new Error('账号连接器标识无效。'), { code: 'INVALID_ACCOUNT_APPS', status: 400 });
    result.add(id);
  }
  return [...result];
}

export async function readAccountApps(client, { refresh = false } = {}) {
  const [inventory, settings] = await Promise.all([
    client.request('app/installed', refresh ? { forceRefresh: true } : {}, refresh ? 65_000 : 20_000),
    client.request('config/read', {}, 20_000),
  ]);
  if (!Array.isArray(inventory?.apps)) throw new Error('无法读取账号连接器列表。');
  if (!settings?.config || typeof settings.config !== 'object' || Array.isArray(settings.config)) throw new Error('无法读取账号连接器配置。');
  const apps = inventory.apps.map(app => ({
    id: app?.id, name: app?.runtimeName || app?.name || app?.id,
    enabled: app?.enabled === true, callable: app?.callable === true,
  }));
  if (apps.some(app => typeof app.id !== 'string' || app.id.length > 256 || !/^[A-Za-z0-9_-]+$/.test(app.id))) {
    throw new Error('账号连接器列表包含无效标识。');
  }
  const configured = settings?.config?.apps;
  if (configured != null && (typeof configured !== 'object' || Array.isArray(configured))) throw new Error('账号连接器配置格式无效。');
  return { apps, configuredIds: Object.keys(configured || {}).filter(id => id !== '_default') };
}

// Classify only the identifier namespace supplied by app/installed. Never
// infer an app's permissions, owner or hosting location from its display name.
export function accountChannel(id) {
  if (id.startsWith('asdk_app_')) return 'sdk';
  if (id.startsWith('connector_')) return 'connector';
  return 'other';
}

// Counts and overlap badges are advisory. An unavailable tool inventory must
// neither revoke a choice nor make another channel implicitly selected.
export async function readToolOverlap(client) {
  const direct = new Map(), account = new Map(), seen = new Set();
  let cursor;
  do {
    const response = await client.request('mcpServerStatus/list',
      { detail: 'full', limit: 100, ...(cursor ? { cursor } : {}) }, 5000);
    if (!Array.isArray(response?.data)) throw new Error('Missing tool inventory');
    for (const server of response.data) {
      if (!server?.name) continue;
      for (const [key, tool] of Object.entries(server.tools || {})) {
        const hosted = server.name === 'codex_apps';
        const id = hosted ? tool?._meta?.connector_id : server.name;
        if (typeof id !== 'string' || !id) continue;
        const group = hosted ? account : direct;
        if (!group.has(id)) group.set(id, new Set());
        group.get(id).add(hosted ? key.split('.').at(-1) : key);
      }
    }
    cursor = response.nextCursor || response.next_cursor;
    if (cursor && (seen.has(cursor) || seen.size >= 20)) throw new Error('Invalid tool inventory cursor');
    seen.add(cursor);
  } while (cursor);
  const overlaps = [];
  for (const [server, tools] of direct) for (const [app, other] of account) {
    const common = [...tools].filter(tool => other.has(tool)).length;
    // Do not pair providers merely because both offer "search" or "list".
    if (common >= 2 && common >= 0.8 * Math.max(tools.size, other.size)) overlaps.push({ server, app, common });
  }
  const counts = group => Object.fromEntries([...group].map(([id, names]) => [id, names.size]));
  return { direct: counts(direct), account: counts(account), overlaps };
}

export function accountAppConfigArgs(choice, inventory) {
  if (!Array.isArray(choice)) return [];
  const eligible = new Set(inventory.apps.filter(app => app.enabled && app.callable).map(app => app.id));
  const chosen = new Set(choice.filter(id => eligible.has(id)));
  const all = new Set([...inventory.apps.map(app => app.id), ...inventory.configuredIds, ...choice]);
  const args = ['-c', 'apps._default.enabled=false'];
  for (const id of all) {
    if (id === '_default' || typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('账号连接器标识无效。');
    // Codex's CLI override parser treats quotes inside dotted keys literally.
    // Restrict IDs to safe bare keys instead of silently targeting a fake ID.
    args.push('-c', `apps.${id}.enabled=${chosen.has(id)}`);
  }
  return args;
}

// App Server's raw MCP tool endpoint can call codex_apps even when an app is
// disabled. Gate direct Web RPC by the official tool's connector ID as well.
export function accountToolAllowed(choice, installed, tool) {
  if (!Array.isArray(choice)) return true;
  const id = tool?._meta?.connector_id;
  return typeof id === 'string' && choice.includes(id)
    && installed.some(app => app.id === id && app.enabled === true && app.callable === true);
}

export function accountResourceAllowed(choice, installed, server, uri) {
  if (!Array.isArray(choice)) return true;
  const tools = Object.values(server?.tools || {});
  const matchingTools = tools.filter(tool => tool?._meta?.ui?.resourceUri === uri || tool?._meta?.['ui/resourceUri'] === uri);
  if (matchingTools.length) return matchingTools.every(tool => accountToolAllowed(choice, installed, tool));
  const resources = Array.isArray(server?.resources) ? server.resources : [];
  return resources.some(resource => {
    const apps = resource?._meta?.apps;
    if (!Array.isArray(apps) || typeof resource.uri !== 'string') return false;
    const pluginId = resource?._meta?.plugin_id;
    const matches = uri === resource.uri || uri.startsWith(`${resource.uri}/`)
      || (typeof pluginId === 'string' && uri.startsWith(`skill://${pluginId}/`));
    return matches && apps.length > 0 && apps.every(appUri => typeof appUri === 'string' && appUri.startsWith('app://')
      && accountToolAllowed(choice, installed, { _meta: { connector_id: appUri.slice(6) } }));
  });
}
