// Only text actually returned by the official runtime is displayable. In
// particular, encrypted reasoning and empty lifecycle items are not summaries.
export function reasoningSections(value) {
  const parts = Array.isArray(value) ? value : value == null ? [] : [value];
  return parts.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '');
}

export function reasoningText(item) {
  return [...reasoningSections(item?.summary), ...reasoningSections(item?.content)]
    .filter(part => part.trim()).join('\n\n');
}

export function mergeReasoningItem(previous, incoming) {
  const result = { ...previous, ...incoming };
  for (const key of ['summary', 'content']) {
    const next = reasoningSections(incoming?.[key]);
    result[key] = next.some(part => part.trim()) ? next : reasoningSections(previous?.[key]);
  }
  return result;
}

export function appendReasoningDelta(item, delta, params = {}) {
  const key = params.contentIndex != null ? 'content' : 'summary';
  const rawIndex = key === 'content' ? params.contentIndex : params.summaryIndex;
  const index = Number.isSafeInteger(rawIndex) && rawIndex >= 0 && rawIndex < 1024 ? rawIndex : 0;
  const parts = reasoningSections(item?.[key]);
  while (parts.length <= index) parts.push('');
  parts[index] += String(delta ?? '');
  return { ...item, [key]: parts };
}
