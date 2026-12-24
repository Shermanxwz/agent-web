// Harness replays tool calls from earlier providers even when their names
// cannot be represented on the Responses wire. Keep the call and result IDs
// together (and any adjacent reasoning items) without declaring a new tool.
function validName(name) {
  return typeof name === 'string' && name.length > 0 && !/[^A-Za-z0-9_.-]/.test(name);
}

function historicalCall(item) {
  return item?.type === 'function_call' || item?.type === 'custom_tool_call';
}

function reserveToolNames(tools, names) {
  for (const tool of tools ?? []) {
    names.add(tool?.name);
    if (Array.isArray(tool?.tools)) reserveToolNames(tool.tools, names);
  }
}

function repairBody(body) {
  let payload;
  try { payload = JSON.parse(body); } catch { return body; }
  if (!Array.isArray(payload?.input)) return body;
  const malformed = payload.input.filter(item => historicalCall(item) && !validName(item.name));
  if (!malformed.length) return body;

  const names = new Set(payload.input.filter(historicalCall).map(item => item.name));
  if (Array.isArray(payload.tools)) reserveToolNames(payload.tools, names);
  const prefix = 'cweb_invalid_history_call';
  let name = prefix;
  for (let n = 1; names.has(name); n++) name = `${prefix}_${n}`;
  for (const item of malformed) item.name = name;
  return JSON.stringify(payload);
}

// Installed only inside the turn process. The native OpenAI SDK passes its
// serialized JSON body to fetch. Match the configured Responses endpoint
// exactly, including its gateway prefix, before looking at any request body.
export function installDshResponsesHistory(baseURL, runtime = globalThis) {
  const endpoint = new URL(baseURL);
  const pathname = endpoint.pathname.replace(/\/+$/, '') + '/responses';
  const previous = runtime.fetch;
  const wrapped = (input, init) => {
    if (init?.method === 'POST' && typeof init.body === 'string') {
      const url = URL.parse(input instanceof Request ? input.url : input);
      if (url?.origin === endpoint.origin && url.pathname === pathname) {
        const body = repairBody(init.body);
        if (body !== init.body) {
          const headers = new Headers(init.headers);
          headers.delete('content-length');
          return previous.call(runtime, input, { ...init, headers, body });
        }
      }
    }
    return previous.call(runtime, input, init);
  };
  runtime.fetch = wrapped;
  return () => { if (runtime.fetch === wrapped) runtime.fetch = previous; };
}
