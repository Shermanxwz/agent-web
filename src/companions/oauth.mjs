import crypto from 'node:crypto';

export function buildProtectedResourceMetadata(oauthCfg, { defaultScope = 'mcp', resourceName = 'Codex Web Companion MCP' } = {}) {
  return {
    resource: oauthCfg.public_url,
    authorization_servers: [oauthCfg.issuer],
    scopes_supported: [oauthCfg.required_scope || defaultScope],
    bearer_methods_supported: ['header'],
    resource_name: oauthCfg.resource_name || resourceName,
  };
}

export function buildWwwAuthenticate(oauthCfg, { defaultScope = 'mcp' } = {}) {
  const scope = oauthCfg.required_scope || defaultScope;
  return `Bearer resource_metadata="${oauthCfg.metadata_url}", scope="${scope}"`;
}

export function createOAuthVerifier(oauthCfg, { fetchImpl = globalThis.fetch, defaultScope = 'mcp' } = {}) {
  const tokenCache = new Map();

  function parseScopes(raw) {
    if (typeof raw !== 'string') return new Set();
    return new Set(raw.split(/\s+/).filter(Boolean));
  }

  function hasAudience(aud, expected) {
    if (typeof aud === 'string') return aud === expected;
    if (Array.isArray(aud)) return aud.includes(expected);
    return false;
  }

  return async function verifyBearer(authHeader) {
    const raw = String(authHeader || '').trim();
    if (!raw.toLowerCase().startsWith('bearer ')) {
      return { ok: false, reason: 'missing_bearer' };
    }
    const token = raw.slice(7).trim();
    if (!token || token.length > 16384) {
      return { ok: false, reason: 'invalid_token' };
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const cached = tokenCache.get(tokenHash);
    const nowSec = Math.floor(Date.now() / 1000);
    if (cached && cached.cacheUntil > nowSec && cached.exp > nowSec) {
      return { ok: true, principal: cached.sub, claims: cached.claims };
    }

    const basic = Buffer.from(`${oauthCfg.introspection_client_id}:${oauthCfg.introspection_client_secret}`).toString('base64');
    const body = new URLSearchParams({ token }).toString();
    let payload;
    try {
      const resp = await fetchImpl(oauthCfg.introspection_endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basic}`,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) return { ok: false, reason: `introspect_http_${resp.status}` };
      payload = await resp.json();
    } catch {
      return { ok: false, reason: 'introspect_failed' };
    }

    if (!payload || payload.active !== true) return { ok: false, reason: 'inactive' };
    if (payload.iss !== oauthCfg.issuer) return { ok: false, reason: 'issuer_mismatch' };
    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    const allowed = Array.isArray(oauthCfg.allowed_subjects) ? oauthCfg.allowed_subjects : [];
    if (!sub || (allowed.length > 0 && !allowed.includes(sub))) {
      return { ok: false, reason: 'subject_forbidden' };
    }
    const resourceMatched = hasAudience(payload.aud, oauthCfg.public_url) || payload.resource === oauthCfg.public_url;
    if (!resourceMatched) return { ok: false, reason: 'audience_mismatch' };

    const reqScope = oauthCfg.required_scope || defaultScope;
    if (!parseScopes(payload.scope).has(reqScope)) return { ok: false, reason: 'scope_missing' };

    const exp = payload.exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= nowSec) {
      return { ok: false, reason: 'expired' };
    }

    const cacheUntil = Math.min(exp, nowSec + 30);
    tokenCache.set(tokenHash, { sub, exp, cacheUntil, claims: payload });
    if (tokenCache.size > 64) {
      const oldest = tokenCache.keys().next().value;
      if (oldest) tokenCache.delete(oldest);
    }
    return { ok: true, principal: sub, claims: payload };
  };
}
