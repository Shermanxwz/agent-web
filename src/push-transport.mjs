import https from 'node:https';
import dns from 'node:dns';
import { ECDH } from 'node:crypto';
import { generateRequestDetails } from 'web-push';

const PROVIDERS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
export function validateSubscription(raw) {
  const invalid = () => { throw Object.assign(new Error('Invalid browser push subscription'), { status: 400, code: 'INVALID_PUSH_SUBSCRIPTION' }); };
  let url;
  try { url = new URL(raw?.endpoint); } catch { return invalid(); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.href.length > 4096
      || !PROVIDERS.some(base => host === base || (base !== 'fcm.googleapis.com' && host.endsWith('.' + base)))) return invalid();
  const { p256dh, auth } = raw?.keys || {};
  if (typeof p256dh !== 'string' || !/^[\w-]{87}=?$/.test(p256dh) || typeof auth !== 'string' || !/^[\w-]{22}={0,2}$/.test(auth)) return invalid();
  try { ECDH.convertKey(Buffer.from(p256dh, 'base64url'), 'prime256v1'); } catch { return invalid(); }
  return { endpoint: url.href, keys: { p256dh, auth } };
}

export function publicPushAddress(address) {
  if (address.includes(':')) return /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:(?:0:|db8:|10:|20:)/i.test(address) && !/^2002:/i.test(address);
  const p = address.split('.').map(Number);
  if (p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a,b,c] = p;
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 169 && b === 254)
    && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && c <= 2)))
    && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113);
}

// Validate the actual DNS answers used for this TLS connection. No redirects,
// reusable proxy sockets or user-supplied headers are accepted.
function safeLookup(host, options, callback) {
  dns.lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(a => !publicPushAddress(a.address))) return callback(new Error('PUSH_ADDRESS_BLOCKED'));
    const family = Number(options?.family || 0);
    const matches = family ? addresses.filter(a => a.family === family) : addresses;
    if (!matches.length) return callback(new Error('PUSH_ADDRESS_UNAVAILABLE'));
    if (options?.all) callback(null, matches);
    else callback(null, matches[0].address, matches[0].family);
  });
}

export async function sendBrowserPush(subscription, payload, { vapidDetails, ttl = 86400, topic } = {}) {
  const clean = validateSubscription(subscription);
  // These are user-visible completion/failure alerts, including an explicit
  // test. High Web Push urgency allows delivery while Android is in Doze.
  const details = generateRequestDetails(clean, JSON.stringify(payload), { vapidDetails, TTL: Math.max(1, Math.min(86400, Math.floor(ttl))), urgency: 'high', topic });
  return new Promise((resolve, reject) => {
    const request = https.request(clean.endpoint, { method: details.method, headers: details.headers,
      agent: false, lookup: safeLookup, signal: AbortSignal.timeout(15_000) }, response => {
      response.resume();
      response.once('error', reject);
      response.once('end', () => {
        const statusCode = response.statusCode || 0;
        if (statusCode >= 200 && statusCode < 300) resolve({ statusCode });
        else reject(Object.assign(new Error('PUSH_SERVICE_REJECTED'), { statusCode }));
      });
    });
    request.once('error', reject);
    request.end(details.body);
  });
}
