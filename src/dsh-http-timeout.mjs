import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

// Runs inside the Harness turn plugin, never in the Web server. The native SDK
// still owns cancellation, streaming-idle limits and retries. Node's fetch can
// otherwise impose its own 300s header deadline before those limits are reached.
export function installDshHttpTimeout({ binary, baseURL, timeoutMs }, loadUndici = () =>
  createRequire(realpathSync(binary))('undici')) {
  const base = new URL(baseURL);
  if (!['http:', 'https:'].includes(base.protocol) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Invalid Harness HTTP timeout configuration');
  }
  const prefix = base.pathname.replace(/\/+$/, '');
  const { getGlobalDispatcher, setGlobalDispatcher } = loadUndici();
  const previous = getGlobalDispatcher();
  // Compose around the existing dispatcher so its connection/proxy/TLS policy
  // survives. Set per-dispatch timeouts: Agent defaults alone can be overridden
  // by Node's built-in fetch. Other provider URLs keep their original deadlines.
  const scoped = previous.compose(dispatch => (options, handler) => {
    let matches = false;
    try {
      const url = new URL(options.path, options.origin);
      matches = url.origin === base.origin && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`));
    } catch {}
    return dispatch(matches ? { ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs } : options, handler);
  });
  setGlobalDispatcher(scoped);
  return () => {
    if (getGlobalDispatcher() === scoped) setGlobalDispatcher(previous);
    // No owned sockets: closing scoped would close the borrowed dispatcher.
  };
}
