const COLAB_PUSH_THREAD = 'colab:usage';

function modeLabel(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (m === 'muse') return 'Qwen3 32B Q6_K';
  if (m === 'flash') return 'Qwen3 4B Q5_K_M';
  if (m === 'max') return 'Qwen3 14B Q8_0';
  if (m === 'daily') return 'Qwen3 8B L4';
  return 'Colab GPU';
}

function buildReadyTitle(data) {
  const gpu = String(data?.gpuName || '').trim();
  const mode = modeLabel(data?.mode);
  if (gpu) return `Google Colab · ${gpu} 已就绪`;
  return `Google Colab · ${mode} 已就绪`;
}

export function createColabPushWatcher({
  googleMonitor,
  pushService = null,
  onStatusChanged = null,
  onObservation = null,
  pollIntervalMs = 8_000,
  requestTimeoutMs = 8_000,
} = {}) {
  let timer = null;
  let polling = false;
  let closed = false;
  let activeBoot = null; // { key, mode, gpuName }
  const notifiedKeys = new Set();

  function rememberNotified(key) {
    notifiedKeys.add(key);
    while (notifiedKeys.size > 64) {
      const oldest = notifiedKeys.values().next().value;
      notifiedKeys.delete(oldest);
    }
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function ensureTimer() {
    if (closed || timer || !activeBoot) return;
    if (!googleMonitor || typeof googleMonitor.request !== 'function') return;
    timer = setInterval(() => { void pollOnce(); }, pollIntervalMs);
    timer.unref?.();
  }

  function emitPush({ turnRef, title, status }) {
    if (!pushService) return false;
    if (notifiedKeys.has(turnRef)) return false;
    rememberNotified(turnRef);
    try {
      pushService.watch('', COLAB_PUSH_THREAD, title, 'colab');
      pushService.observe({
        method: 'turn/started',
        params: { threadId: COLAB_PUSH_THREAD, turn: { id: turnRef } },
      }, '', title);
      pushService.observe({
        method: status === 'failed' ? 'turn/failed' : 'turn/completed',
        params: { threadId: COLAB_PUSH_THREAD, turn: { id: turnRef, status } },
      }, '', title);
      return true;
    } catch {
      return false;
    }
  }

  function resolveBootKey(data) {
    const started = Number(data?.bootStartedAt);
    if (Number.isFinite(started) && started > 0) return String(Math.round(started));
    return activeBoot?.key || String(Math.floor(Date.now() / 1000));
  }

  function observeStatus(data, { fromPoll = false } = {}) {
    if (closed || !data || typeof data !== 'object') return;
    onObservation?.(data);
    const state = String(data.state || '').trim().toLowerCase();
    const isReady = data.ready === true || state === 'running';

    if (state === 'booting') {
      const key = resolveBootKey(data);
      const nextGpu = String(data.gpuName || '').trim() || activeBoot?.gpuName || '';
      const nextMode = String(data.mode || '').trim() || activeBoot?.mode || '';
      activeBoot = { key, mode: nextMode, gpuName: nextGpu };
      ensureTimer();
      return;
    }

    if (!activeBoot) {
      stopTimer();
      return;
    }

    const boot = activeBoot;
    activeBoot = null;
    stopTimer();

    if (isReady) {
      const merged = {
        ...data,
        mode: data.mode || boot.mode,
        gpuName: data.gpuName || boot.gpuName,
      };
      emitPush({
        turnRef: `colab:ready:${boot.key}`,
        title: buildReadyTitle(merged),
        status: 'completed',
      });
      if (fromPoll) {
        try { onStatusChanged?.(merged); } catch {}
      }
      return;
    }

    if (state === 'stopped' && data.lastError) {
      const modeText = modeLabel(data.lastErrorMode || data.mode || boot.mode);
      emitPush({
        turnRef: `colab:failed:${boot.key}`,
        title: `Google Colab · ${modeText} 蹲卡结束`,
        status: 'failed',
      });
      if (fromPoll) {
        try { onStatusChanged?.(data); } catch {}
      }
    }
  }

  function notePowerAction(action, data = null) {
    if (closed) return;
    const act = String(action || '').trim().toLowerCase();
    if (act === 'stop') {
      activeBoot = null;
      stopTimer();
      return;
    }
    if (['daily', 'max', 'flash', 'muse'].includes(act)) {
      const st = String(data?.state || '').trim().toLowerCase();
      if (st === 'running') {
        activeBoot = null;
        stopTimer();
        return;
      }
      const key = resolveBootKey(data);
      activeBoot = { key, mode: act, gpuName: String(data?.gpuName || '').trim() };
      ensureTimer();
    }
  }

  async function pollOnce() {
    if (closed || polling || !googleMonitor || typeof googleMonitor.request !== 'function') return;
    if (typeof googleMonitor.status === 'function' && !googleMonitor.status()?.configured) return;
    polling = true;
    try {
      const res = await googleMonitor.request('/colab-monitor/status', {
        timeoutMs: requestTimeoutMs,
        readinessOnly: true,
      });
      if (!res?.ok) return;
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        observeStatus(data, { fromPoll: true });
      }
    } catch {
      // Transient loopback/monitor hiccup; keep watching until terminal state.
    } finally {
      polling = false;
    }
  }

  function close() {
    closed = true;
    activeBoot = null;
    stopTimer();
  }

  return {
    observeStatus,
    notePowerAction,
    pollOnce,
    isWatching: () => Boolean(activeBoot && timer),
    close,
  };
}
