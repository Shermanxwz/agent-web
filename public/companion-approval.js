const status = document.getElementById('status');
const choices = document.getElementById('choices');
const fallback = document.getElementById('fallback');
const [provider, target = ''] = location.hash.slice(1).split(':');
const sites = {
  dots: ['ChatGPT · Dots', 'https://chatgpt.com/dots'],
  muse: ['Meta Muse', 'https://muse.ai/'],
  gemini: ['Gemini', 'https://gemini.google.com/app'],
};
function link(label, href) {
  const a = document.createElement('a');
  a.textContent = label;
  a.href = href;
  fallback.prepend(a);
}

async function focusTab(choice = '') {
  choices.replaceChildren();
  status.textContent = '正在定位任务标签页…';
  try {
    const query = new URLSearchParams({ provider, target, choice });
    const response = await fetch('/api/cloud-browser/approval?' + query, {
      method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(55000),
    });
    if (response.status === 401) {
      status.textContent = '请先登录 OWeb，再重新打开这条提醒。';
      return;
    }
    const data = await response.json();
    if (data.url && !fallback.querySelector('[data-cloud]')) {
      link('云端浏览器', data.url);
      fallback.firstElementChild.dataset.cloud = '1';
    }
    if (!response.ok || !data.ok) throw new Error('unavailable');
    if (data.mode === 'choose') {
      status.textContent = '请选择正在等待确认的任务。请在原网页核对具体操作。';
      for (const tab of data.tabs) {
        const button = document.createElement('button');
        const kind = { dots: 'Dots', chatgpt: 'ChatGPT', muse: 'Muse', gemini: 'Gemini', scheduled: '已安排' }[tab.kind] || '标签页';
        button.textContent = tab.ordinal ? kind + ' ' + tab.ordinal + ' · ' + tab.title : tab.title;
        button.onclick = () => focusTab(tab.id);
        choices.appendChild(button);
      }
      return;
    }
    location.replace(data.url);
  } catch {
    status.textContent = '暂时无法定位标签页。可重试或直接打开原网页确认。';
    const retry = document.createElement('button');
    retry.textContent = '重新定位';
    retry.onclick = () => focusTab();
    choices.appendChild(retry);
  }
}
if (/^#(dots|gemini|muse)(:[a-f0-9]{24})?$/.test(location.hash)) {
  const [label, homepage] = sites[provider];
  document.getElementById('provider').textContent = label + ' 网页确认';
  link('直接打开 ' + label, homepage);
  void focusTab();
} else {
  status.textContent = '提醒地址无效，请返回会话查看。';
}
