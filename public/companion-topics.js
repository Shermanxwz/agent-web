// The composer owns the topic picker. Transport, drafts and deletion policy
// remain with the workspace that owns the conversation.
export function bindCompanionTopics({ trigger, menu, tr, onOpen, onSelect, onDelete, onClose, getTopicMeta = null }) {
  const label = trigger.querySelector('span');
  const list = menu.querySelector('[role="list"]');
  const removeCurrent = menu.querySelector('.topic-action.danger');
  const viewport = window.visualViewport;
  const main = (thread) => thread.id === 'main' || thread.is_main;
  const pendingCount = thread => Number(thread.pendingInteractions ?? thread.pending_interactions ?? 0);
  const unreadCount = thread => Number(thread.unreadCount ?? thread.unread_count ?? 0);
  const title = (thread) => {
    if (main(thread) && (!thread.title || thread.title === '主对话')) return tr('主对话', 'Main');
    return thread.title || thread.id;
  };

  function place() {
    if (menu.hidden) return;
    const anchor = trigger.getBoundingClientRect();
    const x = viewport?.offsetLeft || 0;
    const y = viewport?.offsetTop || 0;
    const width = viewport?.width || document.documentElement.clientWidth;
    const height = viewport?.height || window.innerHeight;
    // On mobile the keyboard can cover the anchor without resizing the page.
    const edge = Math.min(anchor.top, y + height);
    menu.style.setProperty('--topic-x', `${anchor.left}px`);
    menu.style.setProperty('--topic-left', `${x}px`);
    menu.style.setProperty('--topic-width', `${width}px`);
    menu.style.setProperty('--topic-edge', `${edge}px`);
    menu.style.setProperty('--topic-space', `${edge - y}px`);
  }

  function close() {
    if (menu.hidden) return;
    const restoreFocus = menu.contains(document.activeElement);
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    onClose();
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!menu.hidden) return close();
    menu.hidden = false;
    onOpen();
    trigger.setAttribute('aria-expanded', 'true');
    place();
    menu.scrollTop = 0;
    const current = list.querySelector('[aria-current="true"]') || list.querySelector('button');
    current?.scrollIntoView({ block: 'nearest' });
    if (!event.detail) current?.focus({ preventScroll: true });
  });
  document.addEventListener('click', (event) => {
    if (!menu.hidden && !menu.contains(event.target) && !trigger.contains(event.target)) close();
  }, true);
  document.addEventListener('focusin', (event) => {
    if (!menu.hidden && !menu.contains(event.target) && !trigger.contains(event.target)) close();
  });
  window.addEventListener('resize', place);
  viewport?.addEventListener('resize', place);
  viewport?.addEventListener('scroll', place);
  new ResizeObserver(place).observe(trigger);

  function render({ threads, currentThreadId, armedDelete, deletingThreadId }) {
    const topics = threads.length ? threads : [{ id: 'main' }];
    const current = topics.find(thread => thread.id === currentThreadId) || { id: currentThreadId };
    const currentMeta = typeof getTopicMeta === 'function' ? getTopicMeta(current) : null;
    const activeTitle = currentMeta?.label || title(current);
    label.textContent = activeTitle;
    let triggerIcon = trigger.querySelector('.topic-trigger-avatar');
    if (currentMeta?.avatar) {
      if (!triggerIcon) {
        triggerIcon = document.createElement('img');
        triggerIcon.className = 'topic-trigger-avatar';
        triggerIcon.alt = '';
        trigger.insertBefore(triggerIcon, label);
      }
      if (triggerIcon.getAttribute('src') !== currentMeta.avatar) triggerIcon.src = currentMeta.avatar;
    } else if (triggerIcon) {
      triggerIcon.remove();
    }
    trigger.dataset.threadId = currentThreadId;
    const hasUnread = topics.some(thread =>
      thread.id !== currentThreadId && (pendingCount(thread) > 0 || unreadCount(thread) > 0));
    trigger.classList.toggle('has-other-unread', hasUnread);
    const hint = tr('切换或管理话题', 'Manage topics');
    const unreadHint = hasUnread ? tr('，其他话题有未读消息或待处理事项', ', other topics need attention') : '';
    trigger.title = `${activeTitle} · ${hint}${unreadHint}`;
    trigger.setAttribute('aria-label', trigger.title);
    if (menu.hidden) return;

    const confirmDelete = armedDelete?.key === 'menu' && armedDelete.tid === currentThreadId;
    removeCurrent.hidden = main(current);
    removeCurrent.disabled = Boolean(deletingThreadId);
    removeCurrent.classList.toggle('is-armed', confirmDelete);
    removeCurrent.querySelector('span').textContent = confirmDelete
      ? tr('再次点击确认删除此话题', 'Click again to confirm delete')
      : tr('删除当前话题', 'Delete current topic');
    const focusedRow = document.activeElement?.closest('[data-thread-id]');
    const focusId = list.contains(focusedRow) ? focusedRow.dataset.threadId : null;
    const focusDelete = document.activeElement?.classList.contains('topic-remove');
    const rows = document.createDocumentFragment();
    let focusTarget, lastGroup;
    for (const thread of topics) {
      const { id } = thread;
      const selected = id === currentThreadId;
      const pending = pendingCount(thread);
      const unread = unreadCount(thread);
      const count = Number(thread.messageCount ?? thread.message_count ?? 0);
      const threadMeta = typeof getTopicMeta === 'function' ? getTopicMeta(thread) : null;
      if (threadMeta?.group && threadMeta.group !== lastGroup) {
        const heading = document.createElement('div');
        heading.className = 'topic-group-heading';
        heading.setAttribute('role', 'presentation');
        heading.textContent = lastGroup = threadMeta.group;
        rows.append(heading);
      }
      const name = threadMeta?.label || title(thread);
      const row = document.createElement('div');
      row.setAttribute('role', 'listitem');
      row.dataset.threadId = id;
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-current', String(selected));
      button.title = name;
      const labelWrap = document.createElement('span');
      labelWrap.className = 'topic-row-label';
      if (threadMeta?.avatar) {
        const icon = document.createElement('img');
        icon.className = 'topic-row-avatar';
        icon.src = threadMeta.avatar;
        icon.alt = '';
        labelWrap.append(icon);
      }
      const text = document.createElement('span');
      text.className = 'topic-row-name';
      text.textContent = name;
      labelWrap.append(text);
      if (threadMeta?.badge) {
        const badge = document.createElement('span');
        badge.className = 'topic-row-badge';
        if (threadMeta.badgeTone) badge.dataset.tone = threadMeta.badgeTone;
        badge.textContent = threadMeta.badge;
        labelWrap.append(badge);
      }
      const meta = document.createElement('span');
      meta.className = 'topic-meta';
      if (pending > 0 || unread > 0) {
        meta.classList.add(pending ? 'is-pending' : 'is-unread');
        meta.textContent = pending ? `${pending}!` : String(unread);
      } else if (selected) {
        meta.textContent = '✓';
      } else if (main(thread)) {
        meta.textContent = count ? String(count) : '';
      } else {
        meta.textContent = count ? String(count) : tr('空', 'Empty');
      }
      button.append(labelWrap, meta);
      button.addEventListener('click', () => {
        close();
        if (!selected) onSelect(id);
      });
      row.append(button);
      // The active topic has its own named action in the footer.
      if (!selected && !main(thread)) {
        const remove = document.createElement('button');
        const key = `row:${id}`;
        const armed = armedDelete?.key === key && armedDelete.tid === id;
        remove.type = 'button';
        remove.className = 'topic-remove';
        remove.disabled = Boolean(deletingThreadId);
        remove.classList.toggle('is-armed', armed);
        remove.textContent = armed ? tr('确认?', 'Sure?') : '×';
        remove.title = `${armed ? tr('确认删除话题', 'Confirm deletion of') : tr('删除话题', 'Delete topic')} ${name}`;
        remove.setAttribute('aria-label', remove.title);
        remove.addEventListener('click', () => onDelete(id, key));
        row.append(remove);
      }
      if (id === focusId) focusTarget = focusDelete ? row.lastElementChild : button;
      rows.append(row);
    }
    list.replaceChildren(rows);
    focusTarget?.focus({ preventScroll: true });
  }

  return { render, close };
}
