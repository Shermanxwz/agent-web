import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export function decodeWhsecSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) {
    return null;
  }
  const b64 = secret.slice(6);
  if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  // Re-encode check guarantees strict base64
  if (buf.toString('base64') !== b64) return null;
  // OpenAI MCP Events spec requires 24-64 decoded bytes
  if (buf.length < 24 || buf.length > 64) return null;
  return buf;
}

export function signWebhookPayload(webhookId, timestampSec, bodyBytes, secrets) {
  const secretList = Array.isArray(secrets) ? secrets : [secrets];
  const prefix = Buffer.from(`${webhookId}.${timestampSec}.`, 'utf8');
  const signedInput = Buffer.concat([prefix, Buffer.isBuffer(bodyBytes) ? bodyBytes : Buffer.from(String(bodyBytes), 'utf8')]);
  const sigs = [];
  for (const sec of secretList) {
    if (!sec) continue;
    const key = Buffer.isBuffer(sec) ? sec : decodeWhsecSecret(sec);
    if (!key) continue;
    const digest = crypto.createHmac('sha256', key).update(signedInput).digest('base64');
    sigs.push(`v1,${digest}`);
  }
  if (!sigs.length) throw new Error('Invalid webhook signing secret');
  return sigs.join(' ');
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt, octets, prefixLen) {
  const base = ipv4ToInt(octets.join('.'));
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~((1 << (32 - prefixLen)) - 1)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

const BLOCKED_IPV4_CIDRS = [
  [[0, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[100, 64, 0, 0], 10],
  [[127, 0, 0, 0], 8],
  [[169, 254, 0, 0], 16],
  [[172, 16, 0, 0], 12],
  [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24],
  [[192, 88, 99, 0], 24],
  [[192, 168, 0, 0], 16],
  [[198, 18, 0, 0], 15],
  [[198, 51, 100, 0], 24],
  [[203, 0, 113, 0], 24],
  [[224, 0, 0, 0], 4],
  [[240, 0, 0, 0], 4],
];

function expandIpv6(ip) {
  let addr = ip.toLowerCase().split('%')[0];
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => Number.parseInt(g, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

export function isPublicIpAddress(rawIp) {
  const ip = String(rawIp || '').trim();
  const ver = net.isIP(ip);
  if (ver === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return false;
    return !BLOCKED_IPV4_CIDRS.some(([base, bits]) => inCidr4(n, base, bits));
  }
  if (ver === 6) {
    const g = expandIpv6(ip);
    if (!g) return false;
    // IPv4-mapped address
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      const v4 = `${(g[6] >> 8) & 255}.${g[6] & 255}.${(g[7] >> 8) & 255}.${g[7] & 255}`;
      return isPublicIpAddress(v4);
    }
    // Only allow global unicast addresses, excluding reserved ranges
    if ((g[0] & 0xe000) !== 0x2000) return false;
    if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) return false; // IETF protocol assignments
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32
    if (g[0] === 0x2002) return false; // 6to4
    if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return false; // documentation
    return true;
  }
  return false;
}

export function validateCallbackUrlSyntax(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL is not a valid URL' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL must use HTTPS' };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, reason: 'invalid_url', error: 'Callback URL must not contain credentials or fragments' };
  }
  if (net.isIP(parsed.hostname) && !isPublicIpAddress(parsed.hostname)) {
    return { ok: false, reason: 'private_address', error: 'Callback URL resolves to a non-public address' };
  }
  return { ok: true, url: parsed };
}

export async function defaultValidatedHttpsPost(rawUrl, bodyBytes, headers, { timeoutMs = 10_000, lookupFn = dns.promises.lookup } = {}) {
  const check = validateCallbackUrlSyntax(rawUrl);
  if (!check.ok) {
    const err = new Error(check.error);
    err.reason = check.reason;
    throw err;
  }
  const parsed = check.url;
  let records;
  if (net.isIP(parsed.hostname)) {
    records = [{ address: parsed.hostname, family: net.isIP(parsed.hostname) }];
  } else {
    try {
      records = await lookupFn(parsed.hostname, { all: true, verbatim: true });
    } catch (cause) {
      const err = new Error(`DNS resolution failed for callback host: ${cause.message}`);
      err.reason = 'dns_error';
      throw err;
    }
  }
  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error('Callback hostname has no IP addresses');
    err.reason = 'dns_error';
    throw err;
  }
  for (const rec of records) {
    if (!isPublicIpAddress(rec.address)) {
      const err = new Error(`Callback destination ${rec.address} is not a public IP`);
      err.reason = 'private_address';
      throw err;
    }
  }

  let lastErr = null;
  for (const rec of records) {
    try {
      const result = await new Promise((resolve, reject) => {
        const req = https.request({
          protocol: 'https:',
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          servername: parsed.hostname,
          headers: {
            ...headers,
            Host: parsed.host,
            'Content-Length': String(bodyBytes.length),
          },
          // Pin connection to the exact validated IP to prevent DNS rebinding
          lookup: (_h, opts, cb) => {
            if (typeof opts === 'function') return opts(null, rec.address, rec.family);
            if (opts && opts.all) return cb(null, [{ address: rec.address, family: rec.family }]);
            return cb(null, rec.address, rec.family);
          },
          timeout: timeoutMs,
        }, (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total <= 64 * 1024) chunks.push(c);
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        });
        req.on('timeout', () => {
          const e = new Error('Callback request timed out');
          e.reason = 'timeout';
          req.destroy(e);
        });
        req.on('error', (err) => {
          if (!err.reason) err.reason = 'network_error';
          reject(err);
        });
        req.end(bodyBytes);
      });
      if (result.status >= 300 && result.status < 400) {
        const err = new Error('Webhook redirects are not allowed');
        err.reason = 'redirect_blocked';
        err.status = result.status;
        throw err;
      }
      return result;
    } catch (err) {
      lastErr = err;
      if (err.reason === 'redirect_blocked') throw err;
    }
  }
  throw lastErr || Object.assign(new Error('Callback connection failed'), { reason: 'network_error' });
}

export async function verifyWebhookCallback({ subscriptionId, callbackUrl, secret, transport = defaultValidatedHttpsPost }) {
  const challenge = crypto.randomBytes(24).toString('base64url');
  const webhookId = `msg_verify_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const body = Buffer.from(JSON.stringify({ type: 'verification', challenge }), 'utf8');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(webhookId, timestamp, body, [secret]);
  const headers = {
    'Content-Type': 'application/json',
    'webhook-id': webhookId,
    'webhook-timestamp': timestamp,
    'webhook-signature': signature,
    'X-MCP-Subscription-Id': subscriptionId,
  };
  const res = await transport(callbackUrl, body, headers);
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(`Callback verification rejected with HTTP ${res.status}`);
    err.reason = 'http_error';
    err.status = res.status;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(res.body || '{}');
  } catch {
    const err = new Error('Callback verification response is not valid JSON');
    err.reason = 'challenge_failed';
    throw err;
  }
  const echoed = typeof parsed?.challenge === 'string' ? parsed.challenge : '';
  const a = Buffer.from(challenge, 'utf8');
  const b = Buffer.from(echoed, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const err = new Error('Callback verification challenge mismatch');
    err.reason = 'challenge_failed';
    throw err;
  }
  return { ok: true, status: res.status };
}

export async function deliverWebhookEvent({
  subscription,
  event,
  transport = defaultValidatedHttpsPost,
  retryDelaysMs = [1000, 3000, 8000],
  shouldStop = null,
}) {
  const body = Buffer.from(JSON.stringify(event), 'utf8');
  if (body.length > MAX_WEBHOOK_BODY_BYTES) {
    throw Object.assign(new Error('Event payload exceeds 256 KiB'), { status: 413, permanent: true });
  }
  const eventId = String(event?.eventId || '');
  if (!eventId) throw new Error('Missing eventId');

  const secrets = [subscription.secret];
  if (subscription.prev_secret && Number(subscription.prev_secret_until || 0) > Date.now()) {
    secrets.push(subscription.prev_secret);
  }

  let lastResult = { accepted: false, status: 0, error: 'delivery_failed', permanent: false };
  const attempts = 1 + retryDelaysMs.length;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, retryDelaysMs[attempt - 1]));
    }
    if (shouldStop?.()) return { cancelled: true, attempts: attempt };
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signWebhookPayload(eventId, timestamp, body, secrets);
    const headers = {
      'Content-Type': 'application/json',
      'webhook-id': eventId,
      'webhook-timestamp': timestamp,
      'webhook-signature': signature,
      'X-MCP-Subscription-Id': subscription.id,
    };
    try {
      const res = await transport(subscription.callback_url, body, headers);
      if (res.status >= 200 && res.status < 300) {
        return { accepted: true, status: res.status, attempts: attempt + 1, permanent: false };
      }
      if (res.status === 410 || res.status === 413) {
        return { accepted: false, status: res.status, attempts: attempt + 1, permanent: true, gone: res.status === 410, error: `HTTP ${res.status}` };
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) {
        return { accepted: false, status: res.status, attempts: attempt + 1, permanent: false, error: `HTTP ${res.status}` };
      }
      lastResult = { accepted: false, status: res.status, attempts: attempt + 1, permanent: false, error: `HTTP ${res.status}` };
    } catch (err) {
      lastResult = { accepted: false, status: err.status || 0, attempts: attempt + 1, permanent: err.reason === 'private_address' || err.reason === 'redirect_blocked', error: err.message || 'network_error' };
      if (lastResult.permanent) return lastResult;
    }
  }
  return lastResult;
}
