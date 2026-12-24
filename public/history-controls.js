// The disclosure is deliberately local: opening, closing and scrolling it
// must never start a history request or interrupt the running turn.
let nextPanel = 0;

export function createHistoryControls({ tr, notLoaded, load, pause }) {
  function node(tag, cls, text = '') {
    const element = document.createElement(tag);
    element.className = cls;
    element.textContent = text;
    if (tag === 'button') element.type = 'button';
    return element;
  }
  const holder = node('div', 'history-items-placeholder');
  const toggle = node('button', 'history-items-toggle');
  const title = node('span', 'history-items-title');
  toggle.append(title);
  const panel = node('div', 'history-items-panel');
  panel.id = 'turn-details-' + (++nextPanel);
  panel.hidden = true;
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');
  const copy = node('div', 'history-items-copy');
  const heading = node('strong', 'history-items-heading');
  const label = node('span', 'history-items-label');
  label.setAttribute('role', 'status');
  label.setAttribute('aria-atomic', 'true');
  copy.append(heading, label);
  const button = node('button', 'history-items-load');
  const stop = node('button', 'history-items-pause', tr('historyPause'));
  stop.hidden = true;
  panel.append(copy, button, stop);
  holder.append(toggle, panel);

  function disclose(open) {
    toggle.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (open) panel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  toggle.addEventListener('click', () => disclose(panel.hidden));
  holder.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    disclose(false);
    toggle.focus({ preventScroll: true });
  });
  button.addEventListener('click', () => { if (!panel.hidden && !button.hidden) load(); });
  stop.addEventListener('click', pause);
  holder.updateHistory = (read = {}) => {
    const count = read.items?.length || 0;
    const busy = Boolean(read.controller && !read.controller.signal.aborted);
    const paused = read.error || read.paused;
    const oversized = read.error === 'CWEB_HISTORY_TOO_LARGE';
    const progress = read.total ? count.toLocaleString() + ' / ' + read.total.toLocaleString() : String(count);
    const filling = busy && read.explicit;
    const name = tr(notLoaded ? 'historyConversation' : 'historyRecords');
    holder.dataset.state = filling ? 'loading' : paused ? 'paused' : 'ready';
    title.textContent = filling ? tr('historyReading') : paused ? name + ' · ' + tr(oversized ? 'historyLarge' : 'historyPaused') : name;
    heading.textContent = tr(filling ? 'historyItemsLoading' : oversized ? 'historyDetailsTooLarge' :
      paused ? read.paused ? 'historyPauseTitle' : 'historyItemsFailed' : notLoaded ? 'historyConversation' : 'historySteps');
    const message = filling ? read.retrying ? 'historyItemsRetrying' : 'historyItemsProgress'
      : oversized ? 'historySummaryKept' : paused ? count ? 'historyItemsPaused' : 'historySummaryKept'
      : notLoaded ? 'historyConversationLazy' : 'historyItemsLazy';
    label.textContent = tr(message).replace('{count}', progress);
    button.textContent = tr(paused ? 'historyItemsResume' : notLoaded ? 'historyLoadConversation' : 'historyLoadItems');
    button.disabled = busy;
    button.hidden = filling || oversized;
    stop.hidden = !filling;
    if (read.explicit && (busy || paused) && !holder.dataset.started) {
      holder.dataset.started = '1';
      disclose(true);
    }
  };
  holder.updateHistory();
  return holder;
}
