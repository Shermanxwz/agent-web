// Probed against the 1.6.0 ACP server. Older versions silently ignore unknown
// fork metadata, so a generic session/fork capability alone is insufficient.
export function supportsAgyTurnFork(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)\b/.exec(String(version || '').trim());
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)));
}

export function agyCompactionEnv(baseEnv, policy) {
  const env = { ...baseEnv };
  const limit = policy?.thresholdTokens;
  if (policy?.enabled && Number.isSafeInteger(limit) && limit > 0) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = String(limit);
  } else {
    delete env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  }
  return env;
}

// The CLI formats reset times in its local zone. Never reinterpret an unknown
// abbreviation as UTC. The JSON fallback already supplies ISO timestamps.
function resetTime(raw) {
  if (!raw) return null;
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d) (\S+)$/.exec(raw);
  if (!m) return null;
  const [, date, time, zone] = m;
  const offsets = { HKT: '+08:00', UTC: 'Z', GMT: 'Z' };
  const offset = Object.hasOwn(offsets, zone) ? offsets[zone] : '';
  const value = new Date(date + 'T' + time + ':00' + offset);
  if (!Number.isFinite(value.getTime())) return null;
  if (!offset && new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(value).find(p => p.type === 'timeZoneName')?.value !== zone) return null;
  return value.toISOString();
}

export function parseAgyAcpUsage(text) {
  const md = String(text || '').replace(/\r/g, '');
  const ctx = /^- Context:\s*(\d+) \/ (\d+) tokens\b/im.exec(md);
  const tokens = /^- Total tokens:\s*(\d+)(.*)$/im.exec(md);
  if (!ctx || !tokens) return null;
  const [used, size, totalTokens] = [ctx[1], ctx[2], tokens[1]].map(Number);
  if (!size || ![used, size, totalTokens].every(Number.isSafeInteger)) return null;
  const total = { totalTokens };
  for (const [key, re] of [
    ['inputTokens', /input: (\d+)/i], ['cachedInputTokens', /cached read: (\d+)/i],
    ['outputTokens', /output: (\d+)/i], ['reasoningOutputTokens', /incl\. (\d+) thinking/i],
  ]) {
    const m = re.exec(tokens[2]);
    if (m && Number.isSafeInteger(Number(m[1]))) total[key] = Number(m[1]);
  }
  const groups = [];
  for (const line of (md.split(/^### Quota\s*$/im)[1] || '').split('\n')) {
    const heading = /^- \*\*(.+?)\*\*\s*$/.exec(line);
    if (heading) groups.push({ name: heading[1], buckets: [] });
    const m = /^\s*- (Weekly|Five Hour) Limit Remaining: (\d+(?:\.\d+)?)%(?: \(resets ([^)]+)\))?/i.exec(line);
    if (!m || !groups.length || Number(m[2]) > 100) continue;
    groups.at(-1).buckets.push({
      window: m[1].toLowerCase() === 'weekly' ? 'weekly' : '5h',
      remaining_fraction: Number(m[2]) / 100,
      reset_time: resetTime(m[3]),
    });
  }
  return { used, size, total, groups };
}
