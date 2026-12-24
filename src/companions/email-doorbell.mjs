import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

/**
 * Pure-HTTPS / STARTTLS Zero-PII Email Doorbell for Google Gemini Web App Schedules.
 *
 * Supports dual transport with automatic failover:
 * 1. Primary (optional): STARTTLS SMTP (e.g. iCloud Mail smtp.mail.me.com:587, 1,000/day free)
 *    configured via hot-reloaded JSON file (/etc/codex-web/gemini-smtp.json).
 * 2. Fallback: Resend HTTPS API (POST https://api.resend.com/emails).
 */

function sendStartTlsSmtp({ host, port = 587, user, pass, from, to, subject, text, timeoutMs = 12_000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let buffer = '';
    let waitResolver = null;
    const timer = setTimeout(() => {
      finish(new Error(`SMTP timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(result);
    }

    function attachListeners(sock) {
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        drainResponse();
      });
      sock.on('error', (err) => finish(err));
      sock.on('close', () => {
        if (!settled) finish(new Error('SMTP connection closed unexpectedly'));
      });
    }

    function drainResponse() {
      if (!waitResolver) return;
      const lines = buffer.split(/\r?\n/);
      // Keep incomplete trailing fragment in buffer
      const incomplete = lines.pop() ?? '';
      const complete = [];
      for (const line of lines) {
        if (!line) continue;
        complete.push(line);
        if (/^\d{3} /.test(line)) {
          buffer = incomplete;
          const res = waitResolver;
          waitResolver = null;
          res({ code: Number(line.slice(0, 3)), lines: complete });
          return;
        }
      }
    }

    function readResp() {
      return new Promise((res) => {
        waitResolver = res;
        drainResponse();
      });
    }

    async function cmd(line, expectedCodes) {
      socket.write(`${line}\r\n`);
      const resp = await readResp();
      if (!expectedCodes.includes(resp.code)) {
        throw new Error(`SMTP ${resp.code}: ${resp.lines.join(' | ').slice(0, 200)}`);
      }
      return resp;
    }

    (async () => {
      socket = net.connect({ host, port });
      attachListeners(socket);

      const greeting = await readResp();
      if (greeting.code !== 220) throw new Error(`SMTP greeting ${greeting.code}`);

      const envelopeFrom = (from.match(/<([^>]+)>/)?.[1] || from).trim();
      const senderDomain = (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.exec(envelopeFrom.split('@')[1] || '')?.[0] || 'example.com').toLowerCase();
      const ehloHost = senderDomain;

      await cmd(`EHLO ${ehloHost}`, [250]);
      await cmd('STARTTLS', [220]);

      const plainSocket = socket;
      plainSocket.removeAllListeners('data');
      plainSocket.removeAllListeners('error');
      plainSocket.removeAllListeners('close');

      const tlsSocket = tls.connect({
        socket: plainSocket,
        servername: host,
        minVersion: 'TLSv1.2',
      });
      await new Promise((res, rej) => {
        tlsSocket.once('secureConnect', res);
        tlsSocket.once('error', rej);
      });
      socket = tlsSocket;
      buffer = '';
      attachListeners(socket);

      await cmd(`EHLO ${ehloHost}`, [250]);
      await cmd('AUTH LOGIN', [334]);
      await cmd(Buffer.from(user, 'utf8').toString('base64'), [334]);
      await cmd(Buffer.from(pass, 'utf8').toString('base64'), [235]);

      await cmd(`MAIL FROM:<${envelopeFrom}>`, [250]);
      await cmd(`RCPT TO:<${to}>`, [250, 251]);
      await cmd('DATA', [354]);

      const msgId = `<cweb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}@${senderDomain}>`;
      const safeBody = String(text || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      const rawMsg = [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: ${msgId}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        safeBody,
        '.',
      ].join('\r\n');
      const dataResp = await cmd(rawMsg, [250]);
      try { socket.write('QUIT\r\n'); } catch {}
      finish(null, { id: msgId, detail: dataResp.lines.join(' ') });
    })().catch((err) => finish(err));
  });
}

function isNodeTestRuntime() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT
    || process.execArgv.includes('--test')
    || /\.test\.m?js$/.test(process.argv[1] || ''),
  );
}

function formatSmtpProviderLabel(smtp) {
  const host = String(smtp?.host || '').trim().toLowerCase();
  if (!host) return 'SMTP';
  if (host === 'smtp.mail.me.com' || host.endsWith('.mail.me.com') || host.endsWith('.icloud.com')) {
    return 'iCloud SMTP';
  }
  if (host === 'smtp.gmail.com' || host.endsWith('.gmail.com')) {
    return 'Gmail SMTP';
  }
  if (host.includes('office365.com') || host.includes('outlook.com')) {
    return 'Outlook SMTP';
  }
  return `SMTP (${host})`;
}

export class EmailDoorbell {
  constructor({
    apiKey = '',
    apiKeyFile = '',
    smtpConfigFile = undefined,
    from = '',
    to = '',
    getSeq = () => 0,
    fetchImpl = globalThis.fetch,
    smtpTransport = sendStartTlsSmtp,
    onStatusChange = null,
  } = {}) {
    this._explicitApiKey = String(apiKey || '').trim();
    this._apiKeyFile = String(apiKeyFile || '').trim();
    const defaultSmtpFile = process.env.CWEB_GEMINI_SMTP_CONFIG_FILE
      || (isNodeTestRuntime() ? '' : '/etc/codex-web/gemini-smtp.json');
    this._smtpConfigFile = smtpConfigFile === undefined
      ? String(defaultSmtpFile).trim()
      : String(smtpConfigFile || '').trim();
    this._cachedFileKey = '';
    this._cachedSmtp = null;
    this._cachedSmtpMtime = 0;
    this.from = String(from || '').trim();
    this.to = String(to || '').trim();
    this._getSeq = typeof getSeq === 'function' ? getSeq : () => 0;
    this._fetch = fetchImpl;
    this._sendSmtp = typeof smtpTransport === 'function' ? smtpTransport : sendStartTlsSmtp;
    this._onStatusChange = onStatusChange;

    this._lastSentAt = null;
    this._lastMessageId = null;
    this._lastError = null;
    this._lastPullAt = null;
    this._lastProvider = null;
    this._sentCount = 0;
    this._failCount = 0;
    this._pullCount = 0;
  }

  _resolveApiKey() {
    if (this._explicitApiKey) return this._explicitApiKey;
    if (this._cachedFileKey) return this._cachedFileKey;
    if (this._apiKeyFile) {
      try {
        if (fs.existsSync(this._apiKeyFile)) {
          this._cachedFileKey = fs.readFileSync(this._apiKeyFile, 'utf8').trim();
          return this._cachedFileKey;
        }
      } catch {
        // ignore read error; surfaced via isConfigured() === false
      }
    }
    return '';
  }

  _resolveSmtpConfig() {
    if (!this._smtpConfigFile) return null;
    try {
      const st = fs.statSync(this._smtpConfigFile);
      if (this._cachedSmtp && st.mtimeMs === this._cachedSmtpMtime) {
        return this._cachedSmtp;
      }
      const raw = JSON.parse(fs.readFileSync(this._smtpConfigFile, 'utf8'));
      const host = String(raw?.host || 'smtp.mail.me.com').trim();
      const port = Number(raw?.port) || 587;
      const user = String(raw?.user || '').trim();
      const pass = String(raw?.pass || '').trim();
      const from = String(raw?.from || (user ? `Codex Web Doorbell <${user}>` : '')).trim();
      this._cachedSmtpMtime = st.mtimeMs;
      this._cachedSmtp = (host && user && pass && from) ? { host, port, user, pass, from } : null;
      return this._cachedSmtp;
    } catch {
      this._cachedSmtp = null;
      return null;
    }
  }

  isConfigured() {
    const hasSmtp = Boolean(this._resolveSmtpConfig());
    const hasResend = Boolean(this._resolveApiKey() && this.from && typeof this._fetch === 'function');
    return Boolean(this.to && (hasSmtp || hasResend));
  }

  getConfiguredProviderLabel() {
    const smtp = this._resolveSmtpConfig();
    if (smtp) return formatSmtpProviderLabel(smtp);
    const hasResend = Boolean(this._resolveApiKey() && this.from && typeof this._fetch === 'function');
    if (hasResend) return 'Resend';
    return '';
  }

  recordPull() {
    this._pullCount += 1;
    this._lastPullAt = new Date().toISOString();
    this._notify();
  }

  _notify() {
    if (typeof this._onStatusChange === 'function') {
      try { this._onStatusChange(this.getStatus()); } catch {}
    }
  }

  getStatus() {
    const smtp = this._resolveSmtpConfig();
    const hasSmtp = Boolean(smtp);
    const hasResend = Boolean(this._resolveApiKey() && this.from && typeof this._fetch === 'function');
    const configured = Boolean(this.to && (hasSmtp || hasResend));
    const provider = this._lastProvider || (hasSmtp ? 'smtp' : (hasResend ? 'resend' : null));
    const providerLabel = provider === 'smtp'
      ? formatSmtpProviderLabel(smtp)
      : (provider === 'resend' ? 'Resend' : '');
    return {
      configured,
      online: configured && !this._lastError,
      provider,
      providerLabel,
      hasSmtp,
      hasResend,
      smtpHost: smtp?.host || null,
      from: smtp?.from || this.from || null,
      to: this.to || null,
      seq: this._getSeq(),
      lastSentAt: this._lastSentAt,
      lastMessageId: this._lastMessageId,
      lastError: this._lastError,
      lastPullAt: this._lastPullAt,
      sentCount: this._sentCount,
      failCount: this._failCount,
      pullCount: this._pullCount,
    };
  }

  async ring({ threadId = 'main', kind = 'message', seq = null, attempt = 0, subjectTag = '', channelId = '' } = {}) {
    const currentSeq = Number.isSafeInteger(seq) ? seq : this._getSeq();
    const smtp = this._resolveSmtpConfig();
    const key = this._resolveApiKey();
    if (!this.to || (!smtp && (!key || !this.from || typeof this._fetch !== 'function'))) {
      const err = 'Doorbell transport or recipient is not configured';
      this._lastError = err;
      this._notify();
      return { ok: false, status: 'unconfigured', provider: null, providerLabel: '', seq: currentSeq, id: null, error: err };
    }

    const safeTid = String(threadId || 'main').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'main';
    const safeKind = String(kind || 'message').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'message';
    const cleanTag = String(subjectTag || '').replace(/[\r\n]/g, '').trim() || '[CWEB-GEMINI-DOORBELL]';
    const isAgentMainTag = cleanTag !== '[CWEB-GEMINI-DOORBELL]' && safeTid === 'main';
    const now = new Date().toISOString();

    const attemptNum = Number.isSafeInteger(Number(attempt)) && Number(attempt) > 0 ? Number(attempt) : 0;
    const attemptSuffix = attemptNum > 0 ? ` attempt=${attemptNum}` : '';
    const subject = `${cleanTag} seq=${currentSeq} thread=${safeTid} kind=${safeKind}${attemptSuffix}`;
    const text = [
      isAgentMainTag ? 'Codex Web Gemini Agent Wake Beacon' : 'Codex Web Gemini Companion Wake Beacon',
      `seq=${currentSeq}`,
      `thread_id=${safeTid}`,
      `kind=${safeKind}`,
      `at=${now}`,
      /^ch_[a-z0-9_-]+$/.test(channelId)
        ? 'Zero-PII wake signal. Call companion_check_pending(companion="gemini", channel_id="' + channelId + '") via Codex Web Companions MCP.'
        : isAgentMainTag
        ? 'Zero-PII wake signal. Call companion_check_pending(companion="gemini", thread_id="main") via Codex Web Companions MCP.'
        : 'Zero-PII wake signal. Call companion_check_pending(companion="gemini") via Codex Web Companions MCP.',
    ].join('\n');

    let smtpErr = null;
    if (smtp) {
      try {
        const res = await this._sendSmtp({
          host: smtp.host,
          port: smtp.port,
          user: smtp.user,
          pass: smtp.pass,
          from: smtp.from,
          to: this.to,
          subject,
          text,
        });
        const providerLabel = formatSmtpProviderLabel(smtp);
        this._sentCount += 1;
        this._lastSentAt = now;
        this._lastMessageId = res?.id ? String(res.id) : null;
        this._lastProvider = 'smtp';
        this._lastError = null;
        this._notify();
        return {
          ok: true,
          status: 'delivered',
          provider: 'smtp',
          providerLabel,
          seq: currentSeq,
          id: this._lastMessageId,
          sentAt: now,
          error: null,
        };
      } catch (err) {
        smtpErr = String(err?.message || err || 'SMTP error').slice(0, 200);
      }
    }

    if (key && this.from && typeof this._fetch === 'function') {
      try {
        const resp = await this._fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: this.from,
            to: [this.to],
            subject,
            text,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          const msg = String(data?.message || data?.error || `HTTP ${resp.status}`).slice(0, 240);
          const combined = smtpErr ? `SMTP: ${smtpErr} | Resend: ${msg}` : msg;
          this._failCount += 1;
          this._lastError = combined;
          this._notify();
          return { ok: false, status: 'failed', seq: currentSeq, id: null, error: combined };
        }
        this._sentCount += 1;
        this._lastSentAt = now;
        this._lastMessageId = data?.id ? String(data.id) : null;
        this._lastProvider = 'resend';
        this._lastError = null;
        this._notify();
        return {
          ok: true,
          status: 'delivered',
          provider: 'resend',
          providerLabel: 'Resend',
          seq: currentSeq,
          id: this._lastMessageId,
          sentAt: now,
          error: null,
        };
      } catch (err) {
        const msg = String(err?.message || err || 'Network error').slice(0, 240);
        const combined = smtpErr ? `SMTP: ${smtpErr} | Resend: ${msg}` : msg;
        this._failCount += 1;
        this._lastError = combined;
        this._notify();
        return { ok: false, status: 'failed', seq: currentSeq, id: null, error: combined };
      }
    }

    this._failCount += 1;
    this._lastError = smtpErr || 'SMTP failed';
    this._notify();
    return { ok: false, status: 'failed', seq: currentSeq, id: null, error: this._lastError };
  }
}
