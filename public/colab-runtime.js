export function qwenColabMode(model) {
  const value = String(model || '').toLowerCase();
  if (value.includes('/') && !value.startsWith('custom/colab/')) return null;
  const id = value.split('/').pop();
  return id.match(/^colab-(daily|flash|max|muse)$/)?.[1] || null;
}

export function colabWindow(status, mode) {
  if (!mode || status?.state !== 'running' || status.mode !== mode || status.ready === false) return null;
  return Number.isSafeInteger(status.ctxSize) && status.ctxSize > 0 ? status.ctxSize : null;
}

export function colabWindowLabel(status, mode, language = 'zh') {
  const actual = colabWindow(status, mode);
  const live = status?.mode === mode && ['running', 'booting'].includes(status.state);
  const size = live ? actual : status?.contextTargets?.[mode];
  const en = language === 'en';
  if (!Number.isSafeInteger(size) || size <= 0) return live ? (en ? 'Checking context' : '窗口待确认') : '';
  const formatted = size % 1048576 === 0 ? (size / 1048576) + 'M'
    : size % 1024 === 0 ? (size / 1024) + 'K' : size.toLocaleString('en-US');
  return actual ? formatted : (en ? 'Target ' : '目标 ') + formatted;
}

export function colabGpuShortLabel(gpuName, activeMode = null, fallback = 'A100') {
  const raw = String(gpuName || '').toUpperCase();
  if (raw.includes('H100')) return 'H100';
  if (raw.includes('G4') || raw.includes('6000') || raw.includes('BLACKWELL')) return 'G4';
  if (raw.includes('A100')) return 'A100';
  if (raw.includes('L4')) return 'L4';
  if (activeMode === 'daily') return 'L4';
  if (activeMode === 'flash' || activeMode === 'muse') return 'G4';
  if (activeMode === 'max') return 'A100';
  return fallback;
}

export function colabStageLabel(stage, lang = 'zh') {
  const labels = {
    allocating: ['分配设备', 'Allocating GPU'],
    queuing: ['蹲卡排队', 'Queuing GPU'],
    downloading_from_drive: ['拉取权重', 'Downloading weights'],
    loading_vram: ['载入显存', 'Loading model'],
    recovering: ['模型恢复中', 'Recovering model'],
    error: ['恢复失败', 'Recovery failed'],
    stopping: ['正在关机', 'Stopping'],
  };
  return (labels[stage] || ['启动中', 'Starting'])[lang === 'en' ? 1 : 0];
}

export async function requireColabReady(model, { fetchImpl = globalThis.fetch, lang = 'zh' } = {}) {
  const mode = qwenColabMode(model);
  if (!mode) return;
  const zh = lang !== 'en';
  let status;
  try {
    const response = await fetchImpl('/api/colab-usage?readiness=1', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('unavailable');
    status = await response.json();
  } catch {
    throw new Error(zh ? '暂时无法确认显卡状态，草稿已保留。请稍后重试。' : 'GPU readiness could not be confirmed. Your draft is preserved; please retry.');
  }
  if (status.ready === true && status.state === 'running' && status.mode === mode) {
    if (colabWindow(status, mode)) return;
    throw new Error(zh ? '还在确认模型的实际上下文窗口。尚未发送，草稿已保留。' : 'Checking the model context window. Nothing was sent. Your draft is preserved.');
  }
  if (status.state === 'booting') {
    if (status.bootStage === 'queuing' && typeof status.bootMessage === 'string' && status.bootMessage.trim()) {
      throw new Error(zh
        ? `${status.bootMessage.trim()} 尚未发送，草稿已保留。`
        : 'Queuing for a Colab GPU instance. Nothing was sent; your draft is preserved.');
    }
    throw new Error(zh ? '显卡正在加载或恢复，尚未发送。草稿已保留，请等算力状态就绪后再发送。' : 'The GPU is loading or recovering. Nothing was sent; your draft is preserved. Send again when ready.');
  }
  if (typeof status.lastError === 'string' && status.lastError.trim()) {
    throw new Error(zh
      ? `${status.lastError.trim()} 尚未发送，草稿已保留。`
      : `${status.lastError.trim()} Nothing was sent; your draft is preserved.`);
  }
  throw new Error(zh ? '所选本地模型尚未就绪，尚未发送。请先在「使用情况和计费」Colab 算力面板启动对应模型；草稿已保留。' : 'The selected local model is not ready. Start it in the Colab section under Usage & Billing; nothing was sent and your draft is preserved.');
}
