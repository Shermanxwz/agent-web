import { withPage } from './cdp.mjs';
import { createHash } from 'node:crypto';
import { browserPrompts, childWindow } from './browser-prompts.mjs';
import { approvalSite, isReviewChoice } from './approval.mjs';
import { companionPageKind, reviewDestination } from './approval-tabs.mjs';

// Serialized into an isolated top-frame execution world. OWeb sends a
// decision key, never script, a URL, coordinates or a browser selector.
export function inspectReviewSurface(provider, mayExpand = false, unattended = false) {
  const nativeCard = '[data-testid="mcp-approval"],[data-testid="tool-call-approval"],[data-testid="permission-request"],[data-testid="tool-approval"],[data-testid="connector-action-confirmation"]';
  const common = nativeCard + ',[role="dialog"],[role="alertdialog"],dialog[open]';
  const composer = '[data-codex-approval-surface=true][data-composer-request-card]';
  const isGeminiCard = el => !!el && /^remy-confirmation-card(?:-v\d+)?$/i.test(el.localName || '');
  const profiles = {
    gemini: 'remy-confirmation-card-v2,' + common,
    dots: composer + ',' + common + ',[data-testid="approval-request"],[data-testid="mcp-approval-request"],[data-testid="tool-confirmation"]',
    muse: common + ',[data-testid="hatch-inline-approval-card"],[data-hatch-approval-request],[data-hatch-tool-approval],[data-testid="action-approval"]',
  };
  if (!Object.hasOwn(profiles, provider)) return null;
  const deny = /^(拒绝|拒絕|不允许|不允許|不同意|不批准|不允许此次操作|拒绝一次|拒絕一次|deny|decline|don['’]t allow|reject|disallow|deny once|do not allow)$/i;
  const once = /^(仅(?:本次|这次)允许|仅此次允许|仅允许一次|允许一次|允许本次|仅限本次|本次允许|允許一次|僅允許一次|僅限這次|allow (?:once|just once|this time|one time|only this time)|approve (?:once|just once|this time)|just once|yes,? just this once)$/i;
  const groupAllow = /^(全部允许一次|全部允許一次|全部允许|全部允許|允许全部|允許全部|allow all(?: once)?|approve all(?: once)?)$/i;
  const groupDeny = /^(全部拒绝|全部拒絕|拒绝全部|拒絕全部|deny all|reject all|decline all)$/i;
  const allow = /^(允许|允許|同意|批准|授权|授權|allow|approve|authorize|accept)$/i;
  const always = /^(始终允许|总是允许|始終允許|一律允許|总是允许此站点|總是允許此網站|always allow (?:this site|for this site|this website)|總是允許|一律允许|永久允许|always allow|allow always|always approve|yes,? always allow)$/i;
  const session = /^(仅本任务允许|针对此任务允许|允许此任务|本任务期间允许|此会话期间允许|本次会话允许|仅本次会话|允许此会话|在此会话中允许|在此对话中允许|本次对话允许|允许此对话|本对话允许|allow (?:(?:for|in) )?this (?:chat|conversation|session|task)|approve (?:(?:for|in) )?this (?:chat|conversation|session|task))$/i;
  const scopedAlways = /^(?:始终|总是|始終|總是|一律)(?:允许|允許)(?:此|本|这(?:个|项)?|這(?:個|項)?)(?:定时任务|定時任務|计划任务|計劃任務|预定任务|排程任務|站点|站點|网站|網站|工具|操作|应用|應用|连接器|連接器|命令|脚本|腳本|服务器|伺服器|工作区|工作區|项目|項目|会话|會話|对话|對話|任务|任務)$|^always (?:allow|approve) (?:(?:for|on) )?this (?:scheduled (?:task|action)|schedule|tool|app|action|connector|mcp(?: server)?|site|website|command|script|server|domain|workspace|project|chat|conversation|session|task)$/i;
  const typedConfirm = /^(?:确认|確認|继续|繼續|运行|運行|执行|執行|同意本次(?:请求|操作)?|同意這次(?:請求|操作)?|允许本次(?:请求|操作)|允許本次(?:請求|操作)|confirm|continue|run|execute|proceed)$/i;
  const typedCancel = /^(?:取消|暂不执行|暫不執行|停止|放弃|放棄|cancel|stop|abort|dismiss|skip|not now)$/i;
  const optionLabel = /^(?:更多(?:允许|允許|授权|授權|批准|审批|審批)选项|更多(?:允許|授權|批准|審批)選項|more (?:allow|approval|permission|authorization) options)$/i;
  // ChatGPT Work appends key hints to its decision buttons. They can
  // change with focus, and are not part of the platform decision.
  const content = b => {
    if (provider !== 'dots' || !b.closest(composer) || !b.querySelector('kbd')) return b.textContent;
    const copy = b.cloneNode(true);
    copy.querySelectorAll('kbd').forEach(n => { if (copy.tagName === 'BUTTON' || n.closest('button')) n.remove(); });
    return copy.textContent;
  };
  const label = b => (content(b).trim() || b.getAttribute('aria-label')?.trim() || '').replace(/\s+/g, ' ');
  const actionKey = name => deny.test(name) ? 'deny' : once.test(name) || allow.test(name) ? 'allow'
    : always.test(name) || scopedAlways.test(name) ? 'always' : session.test(name) ? 'session' : '';
  const eligible = b => b.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    && !b.closest('[inert],[hidden],[aria-hidden=true],[aria-disabled=true],[aria-busy=true]')
    && !b.matches(':disabled') && getComputedStyle(b).pointerEvents !== 'none';
  // Display filtering is independent of the owner's choice. Only masked
  // text leaves this execution world. Bind the ticket to the original below.
  const privateField = /(?:密码|密碼|密钥|密鑰|验证码|驗證碼|令牌|password|passphrase|passcode|passkey|credential|secret|private[_ -]?key|api[_ -]?key|authorization|cookie|token|session[_ -]?id|auth[_ -]?code|otp|signature)/i;
  function maskValues(value, safePath) {
    return value
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '…')
      .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#@]+@/gi, '$1…@')
      .replace(/(?:\bhttps?:\/\/[^\s/?#]+)?\/[^\s]+/gi, url => {
        // Only a path already reduced by maskedEndpoint may retain its
        // non-identifying route components. Mask free-text links separately.
        if (url === safePath || !/\/(?:unsub(?:scribe)?|opt[-_]?out|one[-_]?click)[\w.-]*[/?#]/i.test(url)) return url;
        return (url.match(/^https?:\/\/[^\s/?#]+/i)?.[0] || '') + '/…';
      })
      .replace(/([?&#](?:token|code|signature|sig|auth|session|key|pass|nonce|unsubscribe_token)=)[^\s&]*/gi, '$1…')
      .replace(/((?:["']?(?:密码|密碼|密钥|密鑰|验证码|驗證碼|令牌|password|passphrase|passcode|passkey|credentials?|secret|private[_ -]?key|api[_ -]?key|authorization|cookie|token|session[_ -]?id|auth[_ -]?code|otp|signature)["']?)[ \t]*[:：=][ \t]*)(?:\n[ \t]*)?[^\n]*/gi, '$1…')
      .replace(/(\b(?:bearer|basic|password|passcode|otp)\s+|(?:密码|密碼|验证码|驗證碼)(?:为|為|是)\s*)[^\s]+/gi,
        (match, prefix) => /^password\s+(?:manager|sync|synchronization|policy|protection|encryption)\b/i.test(match) ? match : prefix + '…')
      .replace(/[A-Za-z0-9_+/=-]{80,}/g, '…');
  }
  const detailsButton = b => provider === 'dots' && b.matches('button[type=button][aria-haspopup=dialog][aria-expanded=false]')
    && !b.closest('form') && /^(see details|view details|查看详情|查看詳情|查看详细信息)$/i.test(label(b));
  const inGeminiCard = el => {
    for (let cur = el; cur; cur = cur.parentElement) if (isGeminiCard(cur)) return true;
    return false;
  };
  // Gemini renders a non-approval icon button (e.g. "展开文字" / "Expand text")
  // inside collapsed confirmation details. It lacks aria-expanded and stays
  // enabled even after the card's allow/deny buttons are disabled.
  const geminiDetailToggle = b => provider === 'gemini'
    && !b.closest('.detail-body,.button-row,.button-group')
    && Boolean(b.closest('gem-icon-button.detail-chevron,.detail-chevron,.collapsed-details,.detail-container'))
    && inGeminiCard(b)
    && (b.matches('button[maticonbutton],.mdc-icon-button,.mat-mdc-icon-button')
      || Boolean(b.closest('gem-icon-button.detail-chevron,.detail-chevron'))
      || /^(?:展开文字|收起文字|展開文字|收合文字|展开|收起|展开详情|收起详情|expand text|collapse text|show more|show less)$/i.test(label(b)));
  const decisions = node => [...node.querySelectorAll('button,[role=button]')].filter(eligible)
    .filter(b => !(node.matches(composer) && detailsButton(b)))
    .filter(b => !b.matches('.body-row--disclosure[aria-expanded],[data-hatch-single-approval=true] div[role=button][aria-expanded]'))
    .filter(b => !geminiDetailToggle(b));
  const excluded = '[contenteditable=true],pre,code,[data-message-author-role=user],[data-hatch-user-message-body],user-query';
  const transcript = excluded + ',[data-message-author-role],[data-hatch-assistant-message-body],[role=log],.markdown';
  const toolIdentity = '[data-testid="connector-name"],[data-testid="tool-provider"],[data-testid="tool-name"]';
  const promptRegion = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[role=group],[role=region],fieldset';
  const explicitPair = buttons => buttons.some(b => once.test(label(b))) && buttons.some(b => deny.test(label(b)));
  const museCard = '[data-testid="hatch-inline-approval-card"]';
  const background = '[data-hatch-background-approval-surface]';
  const recovery = '[data-hatch-approval-recovery-reason]';
  const deck = '[data-hatch-approval-card-deck]';
  const stack = '[data-hatch-composer-approval-stack]';
  const panelCard = '[data-hatch-approval-surface=panel]';
  // A split button may own a menu portalled outside the card. An icon,
  // visual proximity or the last menu on the page cannot establish ownership.
  const menuTrigger = b => b.matches('button[type=button][aria-haspopup=menu]:is([aria-expanded=true],[aria-expanded=false])')
    && !b.form && !b.closest('a,form,[role=link]') && !b.hasAttribute('formaction')
    && !b.hasAttribute('data-hatch-approval-primary-action') && optionLabel.test(label(b))
    && ['title','aria-label'].every(k => !b.hasAttribute(k) || b.getAttribute(k).trim() === label(b));
  function menuOptions(trigger) {
    if (trigger.getAttribute('aria-expanded') === 'false') return [];
    const id = trigger.getAttribute('aria-controls');
    const menu = id && document.getElementById(id);
    if (!menu || !trigger.id || !menu.matches('[role=menu]') || !eligible(menu)
        || menu.getAttribute('aria-labelledby') !== trigger.id
        || document.querySelectorAll('#' + CSS.escape(trigger.id)).length !== 1
        || document.querySelectorAll('#' + CSS.escape(id)).length !== 1
        || menu.closest('form,a,[role=link]') || menu.querySelector('form,a,button:not([type=button][role=menuitem]),input,textarea,select,iframe,[role=button],'
          + '[role=menu],[role=link],[role=menuitemradio],[role=menuitemcheckbox],[aria-haspopup],[contenteditable=true]')) return null;
    const items = [...menu.querySelectorAll('[role=menuitem]')].filter(eligible);
    if (!items.length || items.some(n => !n.matches('div,li,span,button[type=button]') || n.form
        || n.matches('[formaction],[popovertarget],[commandfor]') || n.querySelector('[role=menuitem]'))) return null;
    return items;
  }
  // Native Muse network approvals use a definition list. Keep the host,
  // method and endpoint visible but never return a one-click URL or token.
  function maskedEndpoint(node) {
    const entries = [...node.querySelectorAll('dl dt')];
    const field = re => {
      const items = entries.filter(e => re.test(e.textContent.trim()));
      const dd = items.length === 1 && items[0].nextElementSibling;
      return dd && dd.matches('dd') && !dd.childElementCount ? dd : null;
    };
    const pathKey = /^(?:路径|路徑|path)$/i;
    if (!entries.some(e => pathKey.test(e.textContent.trim()))) return null;
    const path = field(pathKey);
    const blocked = { blocked: true };
    if (!path) return blocked;
    const raw = path.textContent.trim();
    if (!/^\/(?!\/)[a-z0-9._~%+/=&:@,;?!$()'*-]{1,4096}$/i.test(raw)) return blocked;
    const parts = raw.split('?', 1)[0].slice(1).split('/');
    const endpoint = /^(?:unsub(?:scribe)?|opt[-_]?out|one[-_]?click)\d{0,3}(?:\.(?:do|php|aspx?|html?))?$/i;
    if (!raw.includes('?') && !parts.some(p => p.length > 24 || endpoint.test(p))) return null;
    // Match the destination, not the operation, HTTP verb or policy name.
    const host = field(/^(?:主机|主機|host)$/i)?.textContent.trim();
    const method = field(/^(?:方法|method)$/i)?.textContent.trim();
    const summary = node.querySelector('div[role=button][aria-expanded=true] p')?.textContent || '';
    const header = node.querySelector('[data-testid=approval-panel-header]')?.textContent || '';
    if (!method || !host || host.length > 180
        || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host)
        || !summary.trim() || !header.trim()
        || ![summary, header].some(s => s.split(/[^a-z0-9.-]+/i).includes(host))) return blocked;
    // Signed links can identify the recipient in *any*
    // segment, even before the operation, and in multiple query fields.
    // Only retain a small vocabulary of non-identifying route components.
    const route = parts.map(p => endpoint.test(p) || /^(?:api|track|email|mail|v\d{1,3}|account|delete|remove|payment|checkout|purchase|login|authorize|reset|verify)$/i.test(p) ? p : '…');
    const display = '/' + route.join('/') + (raw.includes('?') ? '?…' : '');
    return display === raw ? null : { path, display };
  }
  // A platform may present one common decision for a list of requests.
  // Relay that decision only if the actual items and shared controls are
  // together. Never synthesize a batch action across separate cards.
  const groupCard = node => {
    if (!node.matches(museCard + ':is([data-hatch-approval-surface=chat],[data-hatch-approval-surface=panel])')
        || node.querySelector(museCard + ',[aria-expanded=false]:not([aria-haspopup=menu]),[aria-busy=true]')) return false;
    const lists = node.querySelectorAll('ul,ol,[role=list]');
    if (lists.length !== 1 || !eligible(lists[0]) || lists[0].querySelector('button,[role=button],a')) return false;
    const lines = [...lists[0].children];
    return lines.length > 1 && lines.every(line => line.matches('li,[role=listitem]') && eligible(line) && line.textContent.trim())
      && !!node.querySelector('button[data-hatch-approval-primary-action=true]');
  };
  const toolRoot = node => {
    if (!eligible(node) || node.closest(excluded)) return false;
    if (provider === 'muse') {
      if (node.closest(background + ',' + recovery)) return false;
      const container = node.closest(museCard);
      if (container && (container !== node || (!container.matches('[data-hatch-single-approval=true]') && !groupCard(container)))) return false;
      if (!container && node.closest('[data-hatch-single-approval=false]')) return false;
    }
    // An explicit provider widget can itself have the dialog role. Its
    // translated title describes the operation, not the type of control.
    if (node.matches(nativeCard)) return true;
    if (provider === 'gemini' && isGeminiCard(node)) {
      if (node.querySelector('.detail-body,.v2-body-content')) return true;
      return (!node.closest(transcript) || Boolean(node.closest('response-element.no-md,action-card')))
        && !node.closest('a,form,[role=link]')
        && !node.querySelector('form,input,textarea,select,iframe,[contenteditable=true],[role=menu]')
        && !!node.querySelector('h1,h2,h3,h4,[role=heading],.banner-title')
        && decisions(node).some(b => deny.test(label(b)));
    }
    if (!node.matches('[role=dialog],[role=alertdialog],dialog')) return true;
    return !!node.querySelector('[data-testid="connector-name"],[data-testid="tool-provider"],[data-testid="tool-name"]')
      || /(?:\bcweb[ _-]+chatgpt\b|tool (?:call|use|permission)|connector (?:request|action)|工具(?:请求|授权|调用)|应用授权)/i
        .test(node.querySelector('h1,h2,h3,h4,[role=heading]')?.textContent || '');
  };
  const customPrompt = el => !!el && typeof el.localName === 'string' && el.localName.includes('-')
    && /(?:^|-)(?:approval|confirmation|permission|authorization)-(?:card|dialog|request|prompt|sheet|modal|banner)(?:-|$)/.test(el.localName);
  const approvalIntent = /(?:权限|權限|授权|授權|批准|审批|審批|请求许可|請求許可|访问权限|存取權|工具(?:调用|请求|执行)|连接器|應用授權|应用授权|\b(?:permission|approval|authorize|authorization|approve|consent|tool\s+(?:call|use|execution|request)|connector|mcp|cweb[ _-]+chatgpt)\b)/i;
  // Discover a renamed or reparented native widget by its tool identity
  // and accessible controls. A prompt-like sentence or a pair of labels
  // alone can only raise a notice. This path never expands a disclosure.
  function requestRoots(prompts, nested) {
    const known = [...document.querySelectorAll(profiles[provider])].filter(toolRoot);
    const roots = new Set(known);
    if (provider === 'gemini') {
      for (const hit of prompts || []) {
        if (isGeminiCard(hit.node) && toolRoot(hit.node)) roots.add(hit.node);
      }
    }
    const markers = [...document.querySelectorAll(toolIdentity)];
    // A single, self-contained open component may expose the same typed
    // tool region as the main document. No slot, form, cross-frame content,
    // private component internals or listener supplied by the owner UI.
    const shadow = nested.length === 1 && nested[0].ownerDocument === document
      && nested[0].getRootNode() instanceof ShadowRoot ? nested[0] : null;
    if (shadow && safeComponent(shadow)) markers.push(...shadow.querySelectorAll(toolIdentity));
    for (const marker of markers) {
      const n = marker.closest(promptRegion + ',' + nativeCard);
      if (!n || roots.has(n) || n.closest(transcript)
          || (marker.getRootNode() === document ? n.closest(profiles[provider]) : n !== shadow)
          || marker.closest('a,form,button,[role=button],[role=link]')
          || n.closest(museCard + ',' + background + ',' + recovery + ',' + deck + ',' + stack + ',' + composer)
          || known.some(k => n.contains(k))
          || !eligible(n) || !eligible(marker) || !marker.textContent.trim()
          || n.querySelectorAll(toolIdentity).length !== 1
          || n.closest('a,form,[role=link]') || n.querySelector('a,form,details,[aria-expanded],[aria-haspopup],[aria-controls],'
            + 'input,textarea,select,iframe,[contenteditable=true],[role=link],[role=menu],[hidden],[inert],'
            + '[aria-hidden=true]:not(svg),[data-message-author-role],[data-hatch-user-message-body],[role=log]')) continue;
      const buttons = [...n.querySelectorAll('button,[role=button]')];
      if (buttons.length < 2 || buttons.some(b => !b.matches('button[type=button]')
          || b.form || b.matches('[formaction],[commandfor],[popovertarget]') || !eligible(b) || !label(b))
          || !buttons.some(b => deny.test(label(b)))) continue;
      roots.add(n);
    }
    // Universal pure-button approval direct relay: any clean non-transcript
    // prompt surface with paired standard allow/deny buttons and explicit
    // approval/connector/tool intent can be approved directly from OWeb.
    const genericCandidates = [];
    for (const hit of prompts || []) {
      if (hit?.node && hit.node.tagName !== 'IFRAME') genericCandidates.push(hit.node);
    }
    if (shadow && safeComponent(shadow)) genericCandidates.push(shadow);
    for (const n of genericCandidates) {
      if (roots.has(n) || n.closest(transcript)
          || n.closest(museCard + ',' + background + ',' + recovery + ',' + deck + ',' + stack + ',' + composer)
          || known.some(k => n.contains(k))
          || !eligible(n)
          || n.closest('a,form,[role=link]')
          || n.querySelector('a,form,details,[aria-expanded],[aria-haspopup],[aria-controls],'
            + 'input,textarea,select,iframe,[contenteditable=true],[role=link],[role=menu],[hidden],[inert],'
            + '[aria-hidden=true]:not(svg),[data-message-author-role],[data-hatch-user-message-body],[role=log]')) continue;
      if (n.getRootNode() instanceof ShadowRoot && n !== shadow) continue;
      const buttons = [...n.querySelectorAll('button,[role=button]')];
      if (buttons.length < 2 || buttons.some(b => !b.matches('button[type=button],button:not([type])')
          || b.form || b.matches('[formaction],[commandfor],[popovertarget]') || !eligible(b)
          || !label(b) || !actionKey(label(b)))) continue;
      if (!buttons.some(b => deny.test(label(b))) || !buttons.some(b => actionKey(label(b)) === 'allow')) continue;
      const headingText = (n.querySelector('h1,h2,h3,h4,[role=heading],.banner-title,legend,strong,b')?.textContent || '').trim();
      const ariaText = (n.getAttribute('aria-label') || n.getAttribute('title') || '').trim();
      const bodyText = (n.textContent || '').slice(0, 600);
      if (!customPrompt(n) && !approvalIntent.test(headingText + ' ' + ariaText + ' ' + bodyText)) continue;
      roots.add(n);
    }
    return [...roots];
  }
  function safeComponent(n) {
    if (n.querySelector('slot') || [...n.querySelectorAll('*')].some(el => el.shadowRoot || el.assignedSlot)) return false;
    for (let el = n; el; el = el.getRootNode().host) {
      if (!eligible(el) || el.assignedSlot || el.closest(transcript + ',a,form,slot,[role=button],[role=link],'
          + museCard + ',' + background + ',' + recovery + ',' + deck + ',' + stack + ',' + composer)) return false;
      if (el !== n && el.querySelector('button,[role=button],input,iframe,[role=dialog],dialog[open]')) return false;
    }
    return true;
  }
  // Only the official disclosure row expands. Do not click buttons, links
  // or anything in the model's text to reveal arguments.
  const hatch = n => provider === 'muse' && n.matches(museCard + ':is([data-hatch-approval-surface=chat],[data-hatch-approval-surface=panel])') && n.querySelector('button[data-hatch-approval-primary-action=true]');
  if (mayExpand && (provider === 'gemini' || provider === 'muse')) {
    const cards = [...document.querySelectorAll(profiles[provider])].filter(n => toolRoot(n)
      && decisions(n).some(b => b === hatch(n) || deny.test(label(b))
        || (provider === 'gemini' && isGeminiCard(n) && b.matches('button') && label(b))));
    const expandable = cards.length === 1 && !presence().some(hit => !cards[0].contains(hit.node) && !hit.node.contains(cards[0]))
      ? cards[0]
      : (unattended ? cards.find(c => {
          const r = hatch(c) ? c.querySelector('div[role=button][aria-expanded=false]')
            : provider === 'gemini' && c.querySelector('.v2-body-content div.body-row--disclosure[role=button][aria-expanded=false]');
          return r && eligible(r);
        }) : null);
    if (expandable) {
      const row = hatch(expandable) ? expandable.querySelector('div[role=button][aria-expanded=false]') :
        provider === 'gemini' && expandable.querySelector('.v2-body-content div.body-row--disclosure[role=button][aria-expanded=false]');
      if (row && eligible(row) && (provider !== 'muse' || /^(查看详情|查看詳情|show details|view details)$/i.test(row.querySelector('span')?.textContent.trim() || '')) && !row.querySelector('a,button,input,select,textarea,[role=button]')
          && !document.querySelector('dialog[open],[role=dialog][aria-modal=true]')) {
        // A manual collapse stays collapsed on subsequent polls. Keep the
        // identity only inside this document's isolated execution world.
        const expanded = globalThis.__owebDisclosures ??= new WeakSet();
        if (expanded.has(row)) return manualRequest();
        expanded.add(row);
        row.click();
        return { expanding: true };
      }
    }
  }
  // A single-task shortcut can stay mounted beside the active request.
  // Identify the actual decision controls, not the sheet, side panel or
  // other responsive wrapper that happens to contain them.
  function launcherForOpenPanel(n) {
    if (!n.matches(museCard + '[data-hatch-background-approval-surface=true]')
        || !n.closest('[data-hatch-composer-root=true]')
        || !museNavigation({ node: n, manual: 'background' })?.entries.openReview
        || n.querySelector('input,textarea,select,iframe,a,[role=menuitem],[data-hatch-approval-primary-action]')
        || !(unattended
          ? /^(?:(?:一|两|兩|三|四|五|六|七|八|九|十|\d+)\s*(?:项|項|个|個)任务需要审核|(?:\d+)\s+tasks?\s+needs?\s+review)/i.test(n.textContent.trim())
          : /^(?:一项任务需要审核|一項任務需要審核|1\s+task\s+needs\s+review)/i.test(n.textContent.trim()))) return false;
    const panels = [...document.querySelectorAll(museCard + panelCard + '[data-hatch-single-approval=true]')]
      .filter(p => toolRoot(p) && hatch(p));
    if (panels.length !== 1 || n.contains(panels[0])) return false;
    const primary = hatch(panels[0]);
    // The panel owns the native primary control. A translated label
    // does not turn the separate view-only launcher into a second request.
    return eligible(primary) && !!label(primary) && decisions(panels[0]).includes(primary);
  }
  // A visible prompt is a separate observation from a verified operation.
  // Look outside the chat column as well (feed, side panel, grouped cards,
  // portals, open shadow roots and embedded frames). Return only a kind and
  // an element handle. Never relay the contents or controls of a fallback.
  function presence(nested) {
    const modal = 'dialog[open],[role="alertdialog"],[aria-modal="true"]';
    const panel = '[data-testid*="approval" i],[data-testid*="permission-request" i],[data-testid*="confirmation" i],'
      + '[data-hatch-approval-surface],[data-hatch-single-approval],[data-hatch-approval-request],[data-hatch-tool-approval],'
      + '[data-hatch-approval-primary-action=true],[data-codex-approval-surface=true],remy-confirmation-card-v2,'
      + [background, recovery, deck, stack, '[data-hatch-inline-approval-shortcut-surface=true]'].join(',');
    const signal = /确认|審核|审核|授权|授權|批准|允许|允許|拒绝|请求许可|需要.*处理|存取權|权限|權限|退订|退訂|验证|confirm|approval|approve|allow|permission|verification|authoriz|unsubscribe|action required|needs review|access request/i;
    const roots = [{ root: document }];
    const hits = [];
    const inputs = 'button,[role=button],input:not([type=hidden]),textarea,select,iframe,[role=checkbox],[role=radio],[role=switch]';
    // Unrecognized custom elements can signal an approval, but their tag
    // names alone never grant them an actionable profile.
    let budget = 12000;
    for (let i = 0; i < roots.length; i++) {
      const { root, host } = roots[i];
      const query = panel + ',' + promptRegion + ',[role=alert],[role=toolbar],aside,iframe,[popover]:popover-open';
      const surfaces = new Set(root.querySelectorAll(query));
      // Reuse the bounded shadow-root walk to spot new widget versions.
      // The native role and provider selectors still cover the full document.
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el; budget > 0 && (el = walker.nextNode()); budget--) {
        if (customPrompt(el) && (!el.closest(transcript)
            || (provider === 'gemini' && isGeminiCard(el) && !el.closest(excluded)))) surfaces.add(el);
        if (roots.length < 18 && el.shadowRoot && !el.closest(excluded)
            && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
          roots.push({ root: el.shadowRoot, host: host || el });
        }
      }
      for (const n of surfaces) {
        if (n.closest(excluded) || n.closest('[inert],[hidden],[aria-hidden=true]') || !n.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const rect = n.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const named = (n.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean).slice(0, 4)
          .map(id => root.getElementById(id)?.textContent?.slice(0, 200) || '').join(' ');
        const caption = (n.getAttribute('aria-label') || n.getAttribute('title') || '') + ' ' + named;
        const attrs = caption + ' '
          + (n.querySelector('h1,h2,h3,h4,[role=heading],legend,.banner-title')?.textContent || '').slice(0, 200);
        const frame = n.tagName === 'IFRAME';
        const isModal = n.matches(modal);
        const isRequest = n.matches(panel) || customPrompt(n);
        const museBackground = provider === 'muse' && n.matches(background);
        if (museBackground && launcherForOpenPanel(n)) continue;
        const recovering = provider === 'muse' && n.matches(recovery);
        // Deck containers can have navigation arrows; count the visible
        // cards instead. Never turn the navigation row into an approval.
        if (n.matches(stack + ',' + deck) && n.querySelector(museCard + ',' + recovery)) continue;
        const open = n.matches('[role=dialog],[popover]:popover-open');
        const controls = frame ? [] : [...n.querySelectorAll(inputs)].filter(b => eligible(b)
          && !b.matches('[aria-expanded],.body-row--disclosure,[aria-haspopup=dialog]')
          && !geminiDetailToggle(b));
        const hasChoice = controls.some(b => ['deny','session','always'].includes(actionKey(label(b))) || once.test(label(b)));
        if (frame && roots.length < 18) {
          // Do not pierce a third-party or sandboxed document.
          try {
            if (n.contentDocument?.documentElement) roots.push({ root: n.contentDocument, host: host || n });
          } catch {}
        }
        if (n.matches(composer) && !n.closest('[data-talvt-turn-state=in_progress]')) continue;
        if (!isRequest && !isModal && !open && !frame && !hasChoice
            && !n.matches('[role=alert]') && !n.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > [role=heading],:scope > legend')
            && !signal.test(caption)) continue;
        if (isRequest && !isModal && !controls.length && !recovering && !museBackground
            && !(n.matches('button,[role=button]') && eligible(n))) continue;
        if (!isRequest && !isModal && !open
            && !(signal.test(attrs) && (frame || controls.length))
            && !(hasChoice && !n.closest(transcript) && explicitPair(controls))) continue;
        const manual = recovering ? 'recovery' : museBackground ? 'background'
          : provider === 'muse' && n.matches(museCard) && !n.matches('[data-hatch-single-approval=true]') ? 'group'
          : isRequest || signal.test(attrs) || hasChoice ? 'review' : 'dialog';
        if (host) nested?.push(n);
        const node = host || n;
        if (hits.some(h => h.node === node || node.contains(h.node))) continue;
        const parent = hits.findIndex(h => h.node.contains(node));
        if (parent >= 0) {
          if (hits[parent].node.matches('aside,[role=region],[role=group]') && !hits[parent].node.matches(panel)
              || hits[parent].manual === 'dialog') hits[parent] = { node, manual };
        } else hits.push({ node, manual });
      }
    }
    return hits;
  }
  function manualRequest(found = presence()) {
    if (found.length > 1) return { manual: 'multiple', node: found[0].node };
    if (found.length) return found[0];
    if (provider !== 'muse') return null;
    const recent = [...document.querySelectorAll('[data-hatch-assistant-message-body],[data-hatch-user-message-body]')].slice(-3);
    const last = recent.at(-1);
    if (!last?.hasAttribute('data-hatch-assistant-message-body') || !eligible(last)) return null;
    const text = last.textContent.slice(0, 1500);
    const sequence = /\bseq\s*[=:：#]?\s*(\d{1,12})\b/i;
    const safety = /安全检查|被拦|blocked|safety check/i;
    function sourceQuestion(value) {
      const seq = sequence.exec(value);
      if (!seq || !/\b(pending|oweb)\b/i.test(value) || !safety.test(value)
          || !/在这里确认|在这里说一声|在这里回一句|本人确认|你确认|确认一声|please confirm|confirm here/i.test(value)) return null;
      return Number(seq[1]);
    }
    // The owner may have confirmed provenance while the platform still
    // declines execution. Only correlate an adjacent, matching notice.
    // This is display-only evidence. Never submit or replay the message.
    if (safety.test(text) && /\boweb\b/i.test(text)
        && /确认是你|收到确认|来源已确认|thanks for confirming|source confirmed/i.test(text)
        && /没法|不能|无法|没有继续|未执行|未通过|cannot|can't|unable to|did not execute/i.test(text)) {
      const prev = recent.slice(0, -1).findLast(n => n.hasAttribute('data-hatch-assistant-message-body'));
      const previous = prev && sourceQuestion(prev.textContent.slice(0, 1500));
      const own = sequence.exec(text);
      return previous && (!own || Number(own[1]) === previous) ? { manual: 'blocked', seq: previous } : null;
    }
    const question = sourceQuestion(text);
    if (question) return { manual: 'owner', seq: question };
    const rejectedSeq = sequence.exec(text);
    if (rejectedSeq && /\boweb\b/i.test(text) && safety.test(text)
        && /未执行|没执行|没有执行|已拦截|did not execute|was not executed/i.test(text)) {
      return { manual: 'blocked', seq: Number(rejectedSeq[1]) };
    }
    return null;
  }
  // A platform card can have a one-shot grant, a session grant, or
  // a lasting grant. Never infer a missing option or map by position.
  function currentPrompt() {
    const nested = [];
    const prompts = presence(nested);
    return read(prompts, nested) || manualRequest(prompts);
  }
  // Gemini renders Markdown in Content. A paragraph or list in the answer
  // splits its argument list in two. Only read plain, unique argument rows
  // at the edges of the native details, never identifiers in the answer.
  function geminiArguments(node, title) {
    if (provider !== 'gemini' || !/^cweb\s+chatgpt\b/i.test(title)) return {};
    const blocks = node.querySelectorAll('.detail-body');
    if (blocks.length > 1) return null;
    if (!blocks.length) return {};
    const details = blocks[0];
    const head = details.firstElementChild;
    if (!head?.matches('ul')) return {};
    const tail = details.lastElementChild;
    const rows = [...details.querySelectorAll(':scope > ul > li')];
    const fields = new Map();
    for (const row of rows) {
      const match = /^(companion|thread[ _]id|turn[ _]id|final|content|tool|工具)\s*[:：]\s*/i.exec(row.textContent.trim());
      if (!match) continue;
      const name = match[1].toLowerCase().replace('_', ' ').replace('工具', 'tool');
      if (fields.has(name)) return null;
      fields.set(name, row);
    }
    const plain = name => {
      const row = fields.get(name);
      return row && !row.childElementCount ? row.textContent.replace(/^[^:：]+[:：]/, '').trim() : '';
    };
    const thread = plain('thread id');
    const turn = plain('turn id');
    const owner = plain('companion');
    const content = fields.get('content');
    const tool = fields.get('tool');
    const post = tool ? tool.parentElement === head && /^Post Reply or Proactive Alert$/i.test(plain('tool'))
      : /^[“"‘']?Post Reply or Proactive Alert[”"’']?$/i.test(node.querySelector('.v2-body-content > .body-row strong')?.textContent.trim() || '');
    const reply = post && isGeminiCard(node) && content?.parentElement === head
      && fields.get('companion')?.parentElement === head && owner === 'gemini';
    const ids = [fields.get('thread id'), fields.get('turn id')];
    if (post && ids.some(Boolean) && !ids.every(Boolean)) return null;
    if (ids.every(Boolean) && ids.some(row => row.parentElement !== head)) {
      // A continuation must end in the native trailer, not just a mention
      // of a turn in a Markdown list or a nested example.
      if (!reply || content !== head.lastElementChild || !ids.every(row => row.parentElement === tail)
          || fields.get('final')?.parentElement !== tail || !/^(true|false)$/i.test(plain('final'))) return null;
    }
    if (!/^[\w-]{1,80}$/.test(thread) || !/^turn_[\w-]{1,154}$/.test(turn)
        || !/^(gemini|muse|dots)$/.test(owner)) return ids.every(Boolean) ? null : {};
    return { binding: { provider: owner, thread, turn } };
  }
  function read(prompts, nested) {
    const candidates = [];
    const roots = requestRoots(prompts, nested);
    for (const node of roots) {
      if (roots.some(n => n !== node && node.contains(n))) continue;
      const buttons = decisions(node);
      const triggers = buttons.filter(menuTrigger);
      if (triggers.length > 1) return null;
      const more = triggers[0];
      const items = more ? menuOptions(more) : [];
      if (!items) return null;
      const controls = buttons.filter(b => b !== more && !items.includes(b));
      const hasHatch = hatch(node);
      const inComposer = provider === 'dots' && node.matches(composer);
      if (inComposer && (node.querySelectorAll('form').length !== 1
          || !node.closest('[data-talvt-turn-state=in_progress]')
          || controls.some(b => !b.matches('button') || b.form !== node.querySelector('form')))) continue;
      const heading = node.querySelector('h1,h2,h3,h4,[role=heading],.banner-title');
      const title = (inComposer && node.querySelector('bdi')?.textContent?.trim()) || heading?.textContent?.trim() || node.getAttribute('aria-label')?.trim()
        || node.querySelector('[data-testid="connector-name"],[data-testid="tool-provider"],[data-testid="tool-name"]')?.textContent?.trim()
        || node.querySelector('legend,strong,b')?.textContent?.trim();
      if (!controls.length || !title) continue;
      // Never infer what a new label means. On an identified tool card it
      // can still be offered verbatim under a key local to this exact DOM.
      // Generic dialogs without a typed source still need a known pair.
      const typed = inComposer || hasHatch || (provider === 'gemini' && isGeminiCard(node)) || node.matches(nativeCard + ','
        + '[data-hatch-approval-request],[data-hatch-tool-approval],[data-testid="action-approval"],'
        + '[data-testid="approval-request"],[data-testid="mcp-approval-request"],[data-testid="tool-confirmation"]')
        || node.querySelector(toolIdentity);
      const actions = {};
      for (const [index, button] of [...controls, ...items].entries()) {
        const name = label(button);
        const known = actionKey(name);
        const key = known && !Object.hasOwn(actions, known) ? known : 'option_' + index;
        if (!name || (!typed && !known && !items.includes(button))
            || button.closest(excluded + ',.detail-body,a,[role=link]') || button.matches('[aria-haspopup],[aria-expanded]')
            || /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)
            || ['title','aria-label'].some(k => button.getAttribute(k) && button.getAttribute(k).trim() !== name)) {
          return null;
        }
        actions[key] = button;
      }
      if (!typed && (!actions.deny || !actions.allow)) continue;
      if (hasHatch && !controls.includes(hasHatch)) return null;
      candidates.push({ node, actions, title, heading, controls, hasHatch, more, items, typed, inComposer });
    }
    if (!candidates.length || (!unattended && candidates.length !== 1)) return null;
    const evaluateCandidate = candidate => {
      const { node, actions, title, heading, controls, hasHatch, more, items, typed, inComposer } = candidate;
      let boundary = node;
      while (boundary.getRootNode().host) boundary = boundary.getRootNode().host;
      if (!unattended && prompts.some(h => !boundary.contains(h.node) && !h.node.contains(boundary))) return null;
      if (unattended) {
        const candidateBoundaries = candidates.map(c => {
          let b = c.node;
          while (b.getRootNode().host) b = b.getRootNode().host;
          return b;
        });
        if (prompts.some(h => !boundary.contains(h.node) && !h.node.contains(boundary)
            && !candidateBoundaries.some(cb => cb.contains(h.node) || h.node.contains(cb)))) return null;
      }
      for (const other of document.querySelectorAll('[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]')) {
        if (!other.contains(boundary) && !boundary.contains(other) && eligible(other)
            && (!unattended || !candidates.some(c => c.node === other || c.node.contains(other) || other.contains(c.node)))) return null;
      }
      if (controls.length + items.length !== Object.keys(actions).length || node.querySelector(
          'input,textarea,select,iframe,[contenteditable=true],[role=checkbox],[role=switch],[role=radio],.body-row--disclosure[aria-expanded=false]')
          || [...node.querySelectorAll('[data-hatch-single-approval] [aria-expanded=false]')].some(b => b !== more)
          || [...node.querySelectorAll('[role=menu]')].some(menu => menu !== items[0]?.closest('[role=menu]'))) return null;
      const text = content(node).trim();
      if (/[\u200e\u200f\u202a-\u202e]/.test(text)
          || /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(title)) return null;
      // Muse may truncate a native disclosure mid-isolate. Remove only its
      // presentation wrappers from display, never from the identity check.
      const summary = hasHatch && node.querySelector('div[role=button][aria-expanded=true] p')?.textContent;
      const header = hasHatch && node.querySelector('[data-testid=approval-panel-header]')?.textContent;
      const masked = hasHatch && maskedEndpoint(node);
      if (masked?.blocked) return null;
      const wrapped = summary && /^\u2068[^\u200e\u200f\u202a-\u202e\u2066-\u2069]{1,64}\u2069[^\u2066-\u2069]{1,20}\u2068[^\u2066-\u2069]+(?:\u2069|\.{3}|…)$/.test(summary);
      const clean = s => {
        if (!hasHatch) return s;
        if (wrapped) s = s.replace(summary, () => summary.replace(/[\u2068\u2069]/g, ''));
        // A scheduled request nests its job name inside a second FSI/PDI
        // pair. Accept balanced isolates in the native heading and summary
        // only. Direction overrides and malformed pairs still fail closed.
        for (const value of [header, summary]) {
          if (!value || !value.includes('\u2068') || /[\u200e\u200f\u2066\u2067]/.test(value)) continue;
          let plain = value;
          for (let i = 0; i < 3; i++) plain = plain.replace(/\u2068([^\u2068\u2069]+)\u2069/g, '$1');
          if (!/[\u2068\u2069]/.test(plain)) s = s.replace(value, () => plain);
        }
        return s.replace(/\u2068([a-z0-9.-]+)\u2069/gi, '$1');
      };
      if (/[\u2066-\u2069]/.test(clean(text))) return null;
      const info = provider === 'dots' && node.matches(composer)
        ? [...node.querySelectorAll('button')].filter(b => eligible(b) && detailsButton(b)) : [];
      if (info.length > 1) return null;
      // The provider's documentation link is optional. Never turn URLs
      // found in a tool argument into active links in the approval card.
      const args = geminiArguments(node, title);
      if (!args) return null;
      const { binding } = args;
      const help = provider === 'gemini' ? [...node.querySelectorAll('a[href]')].find(a =>
        !a.closest('.detail-body') && /^https:\/\/support\.google\.com\/gemini\?p=[a-z0-9_]{1,64}(?:&hl=[a-z-]{2,16})?$/i.test(a.href)
        && /^(查看权限|查看權限|view permissions|see permissions|了解相关风险|瞭解相關風險|learn about the risks)$/i.test(a.textContent.trim())) : null;
      const lines = [];
      let pathShown = false;
      function collect(n) {
        if (n === masked?.path) { lines.push(masked.display, '\n'); pathShown = true; return; }
        if (n === more || items.includes(n) || (provider === 'gemini' && n === heading && n.textContent.trim() === title)
            || (n.nodeType === 1 && n.matches(toolIdentity) && !n.childElementCount && n.textContent.trim() === title)) return;
        if (n.nodeType === 3) { lines.push(n.textContent); return; }
        if (n.nodeType !== 1 || n === help || controls.includes(n) || n.matches('script,style,svg,button,h1,h2,h3,h4,[role=heading]')) return;
        if (provider === 'dots' && n.tagName === 'BDI' && node.matches(composer) && n.textContent.trim() === title) return;
        if (hasHatch && n.tagName === 'SPAN' && /^(查看详情|隐藏详情|hide details|view details|show details)$/i.test(n.textContent.trim())) return;
        const block = n.matches('div,p,li,[role=listitem],pre,br,tr,dt,dd,section');
        const pair = hasHatch && n.tagName === 'DT' && n.nextElementSibling?.tagName === 'DD';
        if (block && !(hasHatch && n.tagName === 'DD' && n.previousElementSibling?.tagName === 'DT')) lines.push('\n');
        for (const child of n.childNodes) collect(child);
        if (block) lines.push(pair ? '\u2003' : '\n');
      }
      collect(node);
      const body = clean(lines.join('')).trim().replace(/\n[ \t\n]*/g, '\n');
      if (!body || (masked && !pathShown)) return null;
      const data = { title: maskValues(title), body: maskValues(body, masked?.display) };
      if (masked) data.maskedQuery = true;
      if (data.body !== body || data.title !== title) data.redacted = true;
      if (info.length) data.detailsLabel = label(info[0]);
      if (help) data.help = { label: help.textContent.trim(), href: help.href.split('&')[0] };
      for (const [key, button] of Object.entries(actions)) {
        data[key] = maskValues(label(button));
        if (data[key] !== label(button)) data.redacted = true;
      }
      if (new Set(Object.keys(actions).map(k => data[k])).size !== Object.keys(actions).length) return null;
      // Some frameworks recycle the same buttons for the next tool call.
      // Keep native request identifiers private and include them in both
      // the browser's final comparison and the server's card fingerprint.
      const ids = ['data-approval-id', 'data-approval-request-id', 'data-request-id', 'data-tool-call-id',
        'data-hatch-approval-id', 'data-composer-request-card', 'data-turn-id'];
      const identifiers = [node, ...Object.values(actions)].map(element =>
        ids.map(key => element.getAttribute(key))).filter(values => values.some(Boolean));
      const identity = JSON.stringify(data.redacted
        ? [identifiers, title, ...Object.values(actions).map(label)] : identifiers);
      const nativeRequest = identifiers.some(values => values.slice(0, 5).some(Boolean));
      // Unattended mode stops only for genuine platform auth/anti-bot gates
      // (sign-in, 2FA/passkey, CAPTCHA/Turnstile), never for tool arguments,
      // redaction, or owner project operations. Prefer lasting/session grants
      // before falling back to one-time allow so repeated prompts stop popping.
      const platformGate = [
        /(?:^|\s)(?:登录|登入|登錄)(?:\s|$|账号|帳號|账户|帳戶|以继续|以繼續|验证|驗證)/,
        /(?:身份|双重|两步|本人|人机|身分|雙重|兩步|人機|安全|二次|机器人|機器人|真人)(?:验证|驗證)|人机校验|人機校驗|安全密[钥鑰]|通行密[钥鑰]/,
        /(?:cloudflare\s*(?:challenge|verification|验证|驗證)|turnstile|security key|multi[ -]?factor|two[ -]?(?:factor|step)|verify (?:that )?you(?: are|['’]re) (?:a )?human|human verification|(?:re|h)?captcha|passkey)/i,
        /(?:^|[^a-z])(?:log[ -]?in|sign[ -]?in|2fa|mfa|verify (?:your |my )?identity)(?![a-z])/i,
      ];
      const headings = [...node.querySelectorAll('h1,h2,h3,h4,[role=heading],.banner-title')].map(h => h.textContent);
      const chromeText = [title, ...headings, node.getAttribute('aria-label') || '']
        .join('\n').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
      const gateSource = typed ? chromeText
        : [chromeText, body.slice(0, 400)].join('\n').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
      const isGroup = groupCard(node);
      const groupActionKey = isGroup && hasHatch
        ? Object.keys(actions).find(k => actions[k] === hasHatch && (once.test(label(hasHatch)) || allow.test(label(hasHatch)) || groupAllow.test(label(hasHatch)))) || ''
        : '';
      const groupDenyControl = isGroup
        ? Object.values(actions).find(b => deny.test(label(b)) || groupDeny.test(label(b))) || null
        : null;
      const typedConfirmKey = typed
        ? Object.keys(actions).find(k => typedConfirm.test(label(actions[k]))) || ''
        : '';
      const typedDenyControl = typed
        ? Object.values(actions).find(b => deny.test(label(b)) || typedCancel.test(label(b))) || null
        : null;
      const autoAction = actions.always ? 'always' : actions.session ? 'session'
        : actions.allow ? 'allow' : groupActionKey || (typedDenyControl ? typedConfirmKey : '');
      const autoControl = autoAction && actions[autoAction];
      const validControl = b => {
        if (!b) return false;
        const isMenu = items.includes(b);
        if (isMenu) return b.matches('div,li,span,button[type=button]') && !b.form && !b.matches('[formaction],[formtarget],[commandfor],[popovertarget]');
        return controls.includes(b) && b.matches('button')
          && !b.matches('[formaction],[formtarget],[commandfor],[popovertarget]') && (inComposer || !b.form);
      };
      // Native platform approval widgets legitimately mount inside assistant
      // turn wrappers (e.g. Gemini's div.markdown > response-element.no-md >
      // action-card > remy-confirmation-card-v2, ChatGPT's assistant turn, or
      // ARIA role="log" chat feeds). Keep user/code exclusions strict for all
      // cards, and keep full transcript exclusion for untyped/heuristic cards.
      const safePlacement = !node.closest(excluded) && (Boolean(typed) || !node.closest(transcript));
      const automatic = Boolean(safePlacement
        && autoAction && validControl(autoControl)
        && (actions.deny ? validControl(actions.deny)
          : groupDenyControl ? validControl(groupDenyControl)
          : typedDenyControl ? validControl(typedDenyControl)
          : hasHatch && hasHatch === actions.allow)
        && !node.querySelector('form[action],form[target],[role=menuitemcheckbox],[role=menuitemradio]')
        && !platformGate.some(pattern => pattern.test(gateSource)));
      return { node, actions, text, data, binding, identity, nativeRequest, automatic,
        // The live ticket also checks labels and masked text. Only stable
        // platform identifiers belong in a native request's replay key.
        requestIdentity: nativeRequest ? JSON.stringify(identifiers) : undefined,
        autoAction: automatic ? autoAction : '', info: info[0], more };
    };
    if (candidates.length === 1) return evaluateCandidate(candidates[0]);
    const evaluated = candidates.map(evaluateCandidate).filter(Boolean);
    return evaluated.find(item => item.automatic) || null;
  }
  // Muse renders an independent task badge, a deck in the composer, and
  // single cards inside chat or the task panel. Deck navigation and a
  // scope disclosure can coexist. Neither selects a permission.
  function museNavigation(result) {
    const node = result?.node;
    if (provider !== 'muse' || !node || node.ownerDocument !== document || result.manual === 'multiple') return;
    const entries = {};
    const controls = {};
    const available = el => !el.form && !el.closest('a,[role=link],form') && !el.querySelector('input,select,textarea')
      && !el.hasAttribute('formaction') && !el.matches('[data-hatch-approval-primary-action]');
    if (result.manual === 'background' && node.matches(background + '[data-testid="hatch-inline-approval-card"]')) {
      const buttons = [...node.querySelectorAll('button,[role=button]')].filter(eligible);
      const btn = buttons[0];
      if (buttons.length !== 1 || !btn.matches('button') || !available(btn)
          || !/^(?:Review|查看|查看请求|查看請求|审核|審核|查看审批|查看審批|查看审核|查看審核)$/i.test(label(btn))
          || ['aria-label','title'].some(k => btn.hasAttribute(k) && btn.getAttribute(k).trim() !== label(btn))) return;
      controls.openReview = btn;
      entries.openReview = { label: label(btn) };
    } else {
      const container = node.closest(deck);
      if (!container || !node.matches(museCard) || container.querySelectorAll('[data-hatch-approval-deck-nav]').length !== 1) return;
      const row = container.querySelector('[data-hatch-approval-deck-nav]');
      if (row.closest('[hidden],[aria-hidden=true],[inert]') || !row.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
      const btns = [...row.querySelectorAll('button')];
      if (btns.length !== 2) return;
      for (const b of btns) {
        if (!b.matches('button[type=button]') || !available(b) || b.closest('[inert],[hidden],[aria-hidden=true]')
            || !b.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
        const name = b.getAttribute('aria-label')?.trim() || '';
        const key = /^(previous approval request|上一(?:个|個|条|條|项|項|份)(?:审批|審批|审核|審核|批准|授权|授權)(?:请求|請求|要求)?)$/i.test(name) ? 'previous'
          : /^(next approval request|下一(?:个|個|条|條|项|項|份)(?:审批|審批|审核|審核|批准|授权|授權)(?:请求|請求|要求)?)$/i.test(name) ? 'next' : '';
        if (!key || controls[key]) return;
        controls[key] = b;
        entries[key] = { label: name, disabled: !eligible(b) };
      }
      const counter = row.querySelector(':scope > span')?.textContent.trim() || '';
      if (/^(?:第\s*)?\d{1,4}\s*(?:\/|of|共|，共)\s*\d{1,4}(?:\s*[项条个])?$/i.test(counter)) entries.counter = counter;
    }
    return { controls, entries };
  }
  function navigationFor(result) {
    const nav = museNavigation(result);
    const trigger = result?.more;
    if (!trigger) return nav;
    return {
      controls: { ...nav?.controls, more: trigger },
      entries: { ...nav?.entries, more: {
        label: label(trigger), expanded: trigger.getAttribute('aria-expanded') === 'true',
      } },
    };
  }
  const first = currentPrompt();
  if (!first) return null;
  const nav = navigationFor(first);
  const surface = provider !== 'muse' || !first.node ? undefined
    : first.node.closest(panelCard) ? 'panel' : first.node.closest(stack) ? 'composer' : undefined;
  const href = location.href;
  const same = () => {
    if (location.href !== href) return false;
    const live = currentPrompt();
    return live && !live.manual && live.node === first.node && live.info === first.info && live.more === first.more && live.text === first.text
      && live.automatic === first.automatic && live.autoAction === first.autoAction
      && live.identity === first.identity && JSON.stringify(live.data) === JSON.stringify(first.data)
      && JSON.stringify(live.binding) === JSON.stringify(first.binding)
      && Object.keys(first.actions).every(k => first.actions[k] === live.actions[k]);
  };
  return {
    ...first, surface, navigation: nav?.entries, navControls: nav?.controls,
    async navigate(action) {
      if (location.href !== href || !nav || !Object.hasOwn(nav.controls, action)) return false;
      const live = currentPrompt();
      if (!live || live.node !== first.node || live.manual !== first.manual
          || (!first.manual && !same())) return false;
      const other = navigationFor(live);
      const button = nav.controls[action];
      if (!other || other.controls[action] !== button || !eligible(button)
          || JSON.stringify(other.entries) !== JSON.stringify(nav.entries)) return false;
      if (action === 'more') {
        // Use a disclosure key on the verified trigger only. Enter and
        // Space can choose a focused menu item and must never be sent.
        if (!menuTrigger(button)) return false;
        const expanded = nav.entries.more.expanded;
        const target = expanded ? document.getElementById(button.getAttribute('aria-controls')) : button;
        if (!target || (expanded && !menuOptions(button)?.length)) return false;
        const key = expanded ? 'Escape' : 'ArrowDown';
        target.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
        for (let i = 0; i < 10; i++) {
          await new Promise(resolve => setTimeout(resolve, 50));
          if (location.href !== href || !button.isConnected) return false;
          if (button.getAttribute('aria-expanded') === String(!expanded)) return true;
        }
        return false;
      }
      button.click();
      return true;
    },
    // Details are opened only on a separate owner gesture. The portal
    // belongs to this specific non-form trigger via aria-controls.
    async inspectArguments() {
      const b = first.info;
      if (!b || !same() || !eligible(b) || !detailsButton(b)) return null;
      b.click();
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => setTimeout(resolve, 65));
        if (!b.isConnected || location.href !== href) return null;
        const popup = document.getElementById(b.getAttribute('aria-controls'));
        if (!popup || !popup.matches('[role=dialog]') || b.getAttribute('aria-expanded') !== 'true') continue;
        const dismiss = [...popup.querySelectorAll('button[type=button]')].filter(n =>
          !n.form && /^(close dialog|关闭对话框|關閉對話框)$/i.test(label(n)) && eligible(n));
        if (dismiss.length !== 1 || popup.querySelector('form,input,textarea,select,iframe,[contenteditable=true]')) continue;
        const blocks = popup.querySelectorAll('code');
        try {
          if (blocks.length !== 1) return null;
          const call = JSON.parse(blocks[0].textContent);
          if (!call?.args || typeof call.args !== 'object' || Array.isArray(call.args)) return null;
          const args = JSON.stringify(call.args, (key, value) => {
            if (privateField.test(key)) return '…';
            return typeof value === 'string' ? maskValues(value) : value;
          }, 2);
          if (/[\u202a-\u202e\u2066-\u2069]/.test(args)) return null;
          return args;
        } catch { return null; }
        finally { dismiss[0].click(); }
      }
      return null;
    },
    choose(action) {
      if (!Object.hasOwn(first.actions, action) || !same()) return false;
      const control = first.actions[action];
      if (!control.isConnected || !eligible(control)) return false;
      control.click();
      return true;
    },
    closed(automatic) {
      if (location.href !== href) return false;
      const oldGone = !first.node.isConnected
        || Object.values(first.actions).every(b => !b.isConnected || b.disabled
          || b.matches(':disabled')
          || b.getAttribute('aria-disabled') === 'true'
          || Boolean(b.closest('[inert],[hidden],[aria-hidden=true],[aria-disabled=true]'))
          || !b.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          || getComputedStyle(b).pointerEvents === 'none');
      if (!oldGone) return false;
      const live = currentPrompt();
      if (!live || live.manual || !live.data) {
        // A framework may disable controls (via disabled, aria-disabled,
        // inert, or CSS pointer-events:none) while awaiting a response, then
        // remount the prompt. Keep waiting until the card/controls actually
        // leave the visible DOM rather than treating inoperable controls as gone.
        const stillDisabled = first.node.isConnected
          && !first.node.closest('[hidden],[aria-hidden=true]')
          && first.node.checkVisibility({ visibilityProperty: true, opacityProperty: true })
          && Object.values(first.actions).some(b => b.isConnected
            && !b.closest('[hidden],[aria-hidden=true]')
            && b.checkVisibility({ visibilityProperty: true, opacityProperty: true })
            && (b.disabled || b.matches(':disabled') || b.getAttribute('aria-disabled') === 'true'
              || Boolean(b.closest('[inert],[aria-disabled=true]'))
              || getComputedStyle(b).pointerEvents === 'none'));
        if (automatic && stillDisabled) {
          return 'disabled';
        }
        return true;
      }
      if (first.nativeRequest && live.requestIdentity === first.requestIdentity) return false;
      // An in-place DOM replacement of the exact same unclosed request (without
      // clearing the prompt) must NOT be misread as verified closure.
      const samePrompt = live.data.title === first.data?.title
        && live.data.body === first.data?.body
        && JSON.stringify(live.binding) === JSON.stringify(first.binding)
        && live.identity === first.identity
        && (!first.data?.redacted || live.text === first.text);
      return !samePrompt;
    },
  };
}

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function createReviewSurface(config, { geminiPath = null, geminiPageClaimed, fetchImpl = fetch, Socket = globalThis.WebSocket, opening = new Map() } = {}) {
  const port = Number(config.cloudBrowserRawCdpPort ?? process.env.CWEB_CLOUD_BROWSER_RAW_CDP_PORT ?? 19223);
  if (!Socket || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const addr = '127.0.0.1:' + port;
  const observe = browserPrompts({ addr, Socket });
  // Private, per-watch recovery state. Losing a browser or its tab is
  // not the same thing as a platform decision. Never send input here.
  const connections = new WeakMap();
  // Track clicked cards whose controls stayed visibly disabled past the
  // initial close loop by document-scoped backendNodeId across CDP sessions.
  const pendingByPage = new Map();
  async function reconnect(provider, target, state, allowed, decision, signal, unattended = false) {
    const paths = provider === 'gemini' && geminiPath
      ? { gemini: geminiPath(target || '') } : config.cloudBrowserCompanionPaths;
    const url = reviewDestination(provider, paths, target, state.url);
    if (!url || !allowed()) return null;
    if (!state.missing && !decision && !(unattended && !state.seen)) {
      state.missing = true; // Wait one scan for navigation/session restoration.
      return null;
    }
    const response = await fetchImpl('http://' + addr + '/json/version', { redirect: 'error', signal });
    if (!response.ok || !allowed()) return null;
    const endpoint = new URL((await response.json()).webSocketDebuggerUrl);
    if (!/^\/devtools\/browser\/[\w-]{8,128}$/.test(endpoint.pathname)) return null;
    const epoch = digest(endpoint.pathname);
    const id = digest([provider, target, url, epoch, state.created]);
    const explicit = decision?.navigate && decision.action === 'reconnect' && decision.id === id;
    if (decision && !explicit) return null;
    // One automatic attempt per Chrome instance after a tab disappears.
    // A second deliberate close is respected until the owner reconnects.
    if (!explicit && state.epoch === epoch && (!state.bootstrap || !state.seen)) {
      return { id, target, connectionOnly: true, manual: 'disconnected',
        navigation: { reconnect: { label: '重新连接原会话' } } };
    }
    const lock = 'background:' + url;
    if (opening.has(url) || opening.has(lock)) return null;
    const start = withPage(new Socket('ws://' + addr + endpoint.pathname), signal, async call => {
      const { targetInfos } = await call('Target.getTargets', { filter: [{ type: 'page' }] });
      if (!Array.isArray(targetInfos) || !allowed() || opening.has(url)) return null;
      // Re-list immediately before opening. Never steal focus or replace
      // a user's unrelated tab, even when a manual open races a poll.
      if (targetInfos.some(t => t.type === 'page' && approvalSite(provider, t.url)?.target === approvalSite(provider, url).target)) return null;
      state.epoch = epoch;
      state.bootstrap = !state.seen;
      const { targetId } = await call('Target.createTarget', { url, background: true });
      if (!targetId) return null;
      state.created = targetId;
      state.restoredUrl = url;
      if (decision) return { navigated: true };
      return { id, target, connectionOnly: true, manual: 'restoring' };
    });
    opening.set(lock, start);
    try { return await start; } finally { opening.delete(lock); }
  }
  return async function visit(provider, target, decision = null, options = {}) {
    // Losing Chrome during discovery, before the click command is even
    // attempted, is a negative preflight. Once dispatch starts, only a
    // positive response can tell us what happened. Never retry it here.
    const choosing = !decision?.navigate && isReviewChoice(decision?.action);
    let dispatched = false;
    try {
      return await inspect(provider, target, decision, options, () => { dispatched = true; });
    } catch (error) {
      if (choosing && !dispatched) return null;
      throw error;
    }
  };
  async function inspect(provider, target, decision, { expand = true, inTurn = false, lifetime, allowRestore, unattended = false, peek = false, geminiOwner, excludeTargets }, beforeClick) {
    const signal = AbortSignal.timeout(decision ? 14000 : 3500);
    const res = await fetchImpl('http://' + addr + '/json/list', { redirect: 'error', signal });
    if (!res.ok) return null;
    const candidates = [];
    const secondary = [];
    for (const t of await res.json()) {
      if (t?.type !== 'page' || !/^[\w-]{8,128}$/.test(t.id)) continue;
      const site = approvalSite(provider, t.url);
      if (!site) continue;
      if (excludeTargets?.has(site.target)) continue;
      if (provider === 'gemini' && excludeTargets && geminiPageClaimed?.(new URL(t.url).pathname.replace(/\/+$/, ''))) continue;
      const kind = companionPageKind(provider, t.url);
      if (provider === 'gemini' && inTurn && (geminiOwner || target)
          && (kind !== 'gemini' || (target && site.target !== target))) continue;
      if (provider === 'dots' && inTurn && kind !== 'dots') {
        if (unattended && (kind === 'chatgpt' || kind === 'home')) secondary.push(t);
        continue;
      }
      if ((target && site.target !== target) || (!unattended && provider === 'gemini' && kind !== 'gemini')) {
        // A scheduled page or a different Muse view can carry a background
        // notice. In full unattended mode also inspect sibling tabs of the
        // same provider so a pinned target never hides another open card.
        if (unattended || provider === 'muse' || (provider === 'gemini' && kind !== 'gemini')) secondary.push(t);
      } else candidates.push(t);
    }
    // Bound parallel CDP connections, not the number of open conversations.
    // Rotate the first batch to keep passive dialog subscriptions bounded.
    const batchSize = 6;
    const rotated = list => {
      if (list.length <= batchSize) return list;
      const start = (Math.floor(Date.now() / 5000) * batchSize) % list.length;
      return [...list.slice(start), ...list.slice(0, start)];
    };
    const tabs = rotated(candidates);
    const extras = rotated(secondary).slice(0, batchSize);
    // Background tabs in Chromium never fire requestAnimationFrame and throttle
    // visibility-gated recovery (deadlocking React 19 streaming SSR $RC/$RB
    // hydration on Muse and stalling hidden-tab WebSocket reconnects). Emulate
    // focus per-tab without stealing real window focus from any active viewer.
    const keepAwake = Boolean(inTurn || (unattended && provider === 'muse'));
    const monitors = observe([...tabs.slice(0, batchSize), ...extras], lifetime, { keepAwake });
    const recovery = inTurn && lifetime && allowRestore && (config.cloudBrowserCompanionPaths || (provider === 'gemini' && geminiPath));
    let connection;
    if (recovery) {
      connection = connections.get(lifetime) || {};
      connections.set(lifetime, connection);
      if (tabs.length) connection.missing = false;
      if (tabs.length === 1 && !decision) {
        const tab = tabs[0];
        const companionPaths = provider === 'gemini' && geminiPath
          ? { gemini: geminiPath(target || '') } : (config.cloudBrowserCompanionPaths || {});
        const url = reviewDestination(provider, companionPaths, target, tab.url);
        if (url === tab.url && (target || url === reviewDestination(provider, companionPaths, target))) {
          if (connection.created !== tab.id || connection.url !== url) connection.original = tab.id;
          connection.url = url;
          connection.seen = true;
        }
      }
    }
    if (decision?.action === 'reconnect') {
      if (tabs.length || !recovery) return null;
      const reconnected = await reconnect(provider, target, connection, () => !lifetime.aborted && allowRestore() && decision.canApply(), decision, signal, unattended);
      if (reconnected?.navigated && keepAwake && connection.created && connection.restoredUrl) {
        observe([...extras, { id: connection.created, url: connection.restoredUrl }], lifetime, { keepAwake });
      }
      return reconnected;
    }
    if (!decision && !tabs.length && recovery) {
      const pending = await reconnect(provider, target, connection, () => !lifetime.aborted && allowRestore(), null, signal, unattended);
      if (pending) {
        if (pending.manual === 'restoring' && keepAwake && connection.created && connection.restoredUrl) {
          observe([...extras, { id: connection.created, url: connection.restoredUrl }], lifetime, { keepAwake });
        }
        return pending;
      }
    }
    if (decision && !tabs.length && !(unattended && extras.length)) return null;
    const result = await primary();
    if (decision) {
      if (result || !unattended || !extras.length) return result;
      for (const extraTab of extras) {
        const hit = await inspectTab(extraTab, decision, expand).catch(() => null);
        if (hit) return hit;
      }
      return null;
    }
    if (result?.id || !extras.length) return result;
    if (unattended) {
      for (const extraTab of extras) {
        const hit = await inspectTab(extraTab, null, expand).catch(() => null);
        if (hit?.id && (hit.autoKey || (hit.manual === 'background' && hit.navigation?.openReview))) return hit;
      }
    }
    const other = await Promise.all(extras.map(t => inspectTab(t, null, false, true).catch(() => null)));
    const prompts = other.filter(c => c?.id && !c.binding && !['owner','blocked'].includes(c.manual));
    return prompts.length ? unassigned(prompts, result) : result;

    function unassigned(active, base = {}) {
      const keys = active.map(c => c.id).sort();
      const idleNoise = !inTurn && unattended && active.every(c => ['dialog', 'recovery', 'owner', 'blocked'].includes(c.manual));
      return { ...base, target, id: digest([provider, 'unassigned', keys]), unassigned: true,
        manual: idleNoise ? 'dialog' : active.length > 1 ? 'multiple' : active[0].manual || 'review' };
    }
    async function primary() {
      if (!tabs.length) return null;
      if (tabs.length === 1 && !geminiOwner) return inspectTab(tabs[0], decision, expand);
      // Inspect every possible owner before expanding a card. Different
      // copies of a tab are separate documents, regardless of their titles.
      const results = [];
      for (let i = 0; i < tabs.length && !signal.aborted; i += batchSize) {
        const batch = tabs.slice(i, i + batchSize);
        results.push(...await Promise.all(batch.map(t => inspectTab(t, null, false).catch(() => null))));
      }
      const active = results.filter(r => r?.id);
      const incomplete = results.length !== tabs.length || results.some(r => !r);
      if (geminiOwner) {
        let matches = active.filter(r => r.binding?.provider === 'gemini' &&
          r.binding.thread === geminiOwner.thread && r.binding.turn === geminiOwner.turn);
        if (!incomplete && !matches.length && expand) {
          const expandedMatches = [];
          let expandIncomplete = false;
          for (const item of active) {
            if (item.manual !== 'review') continue;
            const tab = tabs[results.indexOf(item)];
            const expanded = await inspectTab(tab, null, true).catch(() => null);
            if (!expanded) { expandIncomplete = true; continue; }
            if (expanded.binding?.provider === 'gemini'
                && expanded.binding.thread === geminiOwner.thread
                && expanded.binding.turn === geminiOwner.turn) {
              expandedMatches.push(expanded);
            }
          }
          if (!expandIncomplete) matches = expandedMatches;
        }
        return !incomplete && matches.length === 1 ? matches[0] : null;
      }
      if (!unattended && incomplete) {
        return !decision && active.length ? unassigned(active) : null;
      }
      if (!active.length && !decision) {
        if (incomplete) return null;
        const pages = results.filter(r => r.page).map(r => r.page);
        const busyPages = results.filter(r => r.busyPage).map(r => r.busyPage);
        const confirmedClosed = [...new Set(results.flatMap(r => r.confirmedClosed || []))];
        return {
          ...(pages.length ? { pages } : {}),
          ...(busyPages.length ? { busyPages } : {}),
          ...(confirmedClosed.length ? { confirmedClosed } : {}),
          target,
        };
      }
      if (active.length !== 1) {
        if (active.length < 2) return null;
        if (decision) {
          if (!unattended) return null;
          const matched = active.find(r => r.id === decision.id);
          if (!matched) return null;
          return inspectTab(tabs[results.indexOf(matched)], decision, expand);
        }
        if (unattended) {
          const actionable = active.find(r => r.autoKey || (r.manual === 'background' && r.navigation?.openReview));
          if (actionable) {
            const tab = tabs[results.indexOf(actionable)];
            return (!expand || !actionable.manual) ? actionable : inspectTab(tab, null, expand);
          }
          if (expand) {
            for (const item of active) {
              if (item.manual !== 'review') continue;
              const expanded = await inspectTab(tabs[results.indexOf(item)], null, true).catch(() => null);
              if (expanded?.id && (expanded.autoKey || (expanded.manual === 'background' && expanded.navigation?.openReview))) {
                return expanded;
              }
            }
          }
        }
        return unassigned(active);
      }
      const candidate = active[0];
      if (decision && candidate.id !== decision.id) return null;
      if (!decision && (!expand || !candidate.manual)) return candidate;
      const tab = tabs[results.indexOf(candidate)];
      return inspectTab(tab, decision, expand);
    }

    async function inspectTab(tab, decision, expand, presenceOnly = false) {
      const source = companionPageKind(provider, tab.url);
      const site = approvalSite(provider, tab.url);
      const watcher = monitors?.get(tab.id);
      const notice = (manual, key) => decision ? null : {
        page: watcher?.page || digest([tab.id, tab.url]), source, target: site.target,
        id: digest([provider, tab.id, manual, key]), manual,
      };
      if (watcher?.modal) return notice('native', watcher.modal);
      return withPage(new Socket('ws://' + addr + '/devtools/page/' + tab.id), signal, async call => {
        const popup = await childWindow(call, tab.id);
        if (watcher?.modal) return notice('native', watcher.modal);
        if (popup) return notice('popup', popup);
        const { frameTree: { frame } } = await call('Page.getFrameTree');
        if (frame.url + (frame.urlFragment || '') !== tab.url || !frame.loaderId) return null;
        const page = digest([tab.id, frame.loaderId, tab.url]);
        if (watcher) watcher.page = page;
        const { executionContextId } = await call('Page.createIsolatedWorld', {
          frameId: frame.id, worldName: 'OWebReview',
        });
        const probe = async expand => (await call('Runtime.evaluate', {
          expression: 'location.href === ' + JSON.stringify(tab.url) + ' ? ('
            + inspectReviewSurface.toString() + ')(' + JSON.stringify(provider) + ',' + JSON.stringify(expand)
            + ',' + JSON.stringify(Boolean(unattended)) + ') : null',
          contextId: executionContextId, silent: true,
        })).result;
        const isStillDisabledNode = async entry => {
          try {
            const resolved = await call('DOM.resolveNode', { backendNodeId: entry.nodeId, executionContextId });
            const nodeObjectId = resolved?.object?.objectId;
            if (!nodeObjectId) return false;
            const nodeVis = await call('Runtime.callFunctionOn', {
              objectId: nodeObjectId,
              functionDeclaration: (function () {
                return Boolean(this.isConnected && !this.closest('[hidden],[aria-hidden=true]')
                  && this.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
              }).toString(),
              returnByValue: true, silent: true,
            });
            if (!nodeVis?.result?.value) return false;
            for (const actionId of entry.actionIds) {
              const r = await call('DOM.resolveNode', { backendNodeId: actionId, executionContextId }).catch(() => null);
              const btnObjId = r?.object?.objectId;
              if (!btnObjId) continue;
              const btnDis = await call('Runtime.callFunctionOn', {
                objectId: btnObjId,
                functionDeclaration: (function () {
                  return Boolean(this.isConnected && !this.closest('[hidden],[aria-hidden=true]')
                    && this.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                    && (this.disabled || this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true'
                      || Boolean(this.closest('[inert],[aria-disabled=true]'))
                      || getComputedStyle(this).pointerEvents === 'none'));
                }).toString(),
                returnByValue: true, silent: true,
              });
              if (btnDis?.result?.value) return true;
            }
            return false;
          } catch { return false; }
        };
        let result = await probe(!decision && expand);
        if (!result.objectId) {
          if (decision) return null;
          if (!presenceOnly && !peek && unattended && !keepAwake && watcher) {
            const stalledSsr = await call('Runtime.evaluate', {
              expression: '(document.visibilityState === "hidden" || document.readyState === "complete") && [...document.querySelectorAll("[id^=\\"S:\\"][hidden]")].some(s => /^S:\\d+$/.test(s.id) && Boolean(document.getElementById("B:" + s.id.slice(2))))',
              contextId: executionContextId, returnByValue: true, silent: true,
            }).then(r => r?.result?.value === true).catch(() => false);
            if (stalledSsr) watcher.wake?.();
          }
          if (!presenceOnly && pendingByPage.has(page)) {
            const tracked = pendingByPage.get(page);
            const stillMounted = [];
            const removedKeys = [];
            for (const entry of tracked) {
              if (await isStillDisabledNode(entry)) stillMounted.push(entry);
              else if (entry.key && !removedKeys.includes(entry.key)) removedKeys.push(entry.key);
            }
            if (stillMounted.length) {
              if (!peek) pendingByPage.set(page, stillMounted);
              return {
                busyPage: page, target: site.target,
                ...(removedKeys.length ? { confirmedClosed: removedKeys } : {}),
              };
            }
            if (removedKeys.length) {
              // Confirm the page stays clear across a short settle interval so a
              // brief blank unmount-remount blink never counts as verified closure.
              await new Promise(resolve => setTimeout(resolve, 150));
              const recheck = await probe(false);
              if (!peek) pendingByPage.delete(page);
              if (!recheck.objectId) {
                return { page, target: site.target, confirmedClosed: removedKeys };
              }
              result = recheck;
            } else {
              if (!peek) pendingByPage.delete(page);
              return { page, target: site.target };
            }
          } else {
            return { page, target: site.target };
          }
        } else if (!decision && !presenceOnly && !peek && pendingByPage.has(page)) {
          // A live prompt appeared before a clean empty scan could confirm removal;
          // drop disconnected entries so a later scan cannot retroactively confirm them.
          const kept = [];
          for (const entry of pendingByPage.get(page)) {
            if (await isStillDisabledNode(entry)) kept.push(entry);
          }
          if (kept.length) pendingByPage.set(page, kept);
          else pendingByPage.delete(page);
        }
        const invoke = async (fn, args = [], byValue = true) => {
          const { result: r } = await call('Runtime.callFunctionOn', {
            objectId: result.objectId, functionDeclaration: fn.toString(),
            arguments: args.map(value => ({ value })), returnByValue: byValue, awaitPromise: true, silent: true,
          });
          return byValue ? r.value : r.objectId;
        };
        if (!decision && await invoke(function () { return !!this.expanding; })) {
          for (let i = 0; i < 5; i++) {
            await new Promise(resolve => setTimeout(resolve, i === 0 ? 160 : 120));
            result = await probe(false);
            if (!result.objectId) return { page, target: site.target };
            if (await invoke(function () { return Boolean(this.data); })) break;
          }
        }
        if (presenceOnly) {
          const kind = await invoke(function () {
            if (this.binding || this.seq) return '';
            return this.manual || (this.data ? 'review' : '');
          });
          return kind ? notice(kind, page) : null;
        }
        const { data, binding, navigation, surface, maskedDigest, requestDigest, nativeRequest, automatic, autoAction } = await invoke(async function () {
          // Bind the original, unredacted request without sending the
          // private part over CDP or storing it in the relay.
          const masked = this.data?.maskedQuery || this.data?.redacted;
          const maskedDigest = this.data && (masked || this.identity !== '[]')
            ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
              new TextEncoder().encode(JSON.stringify([this.identity, masked ? this.text : ''])))))
            : undefined;
          const requestDigest = this.nativeRequest && masked
            ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
              new TextEncoder().encode(JSON.stringify([this.requestIdentity, ''])))))
            : maskedDigest;
          return { data: this.data || { manual: this.manual, seq: this.seq, element: !!this.node },
            binding: this.binding, navigation: this.navigation, surface: this.surface, maskedDigest, requestDigest,
            nativeRequest: this.nativeRequest, automatic: this.automatic, autoAction: this.autoAction || '' };
        });
        const navActions = ['openReview', 'previous', 'next', 'more'];
        const moving = decision?.navigate === true && navigation && Object.hasOwn(navigation, decision.action)
          && navActions.includes(decision.action) && !navigation[decision.action].disabled;
        const navIds = [];
        for (const k of navActions) {
          if (!navigation?.[k]) continue;
          const btn = await invoke(function (name) { return this.navControls[name]; }, [k], false);
          const { node } = await call('DOM.describeNode', { objectId: btn, depth: 0 });
          if (!node.backendNodeId) return null;
          navIds.push(node.backendNodeId);
        }
        const navigate = async id => {
          if (!moving || id !== decision.id || !decision.canApply()) return null;
          const navigated = await invoke(function (name) { return this.navigate(name); }, [decision.action]);
          return navigated ? { navigated: true } : null;
        };
        if (data.manual) {
          if (decision && !moving) return null;
          let nodeId;
          if (data.element) {
            const objectId = await invoke(function () { return this.node; }, [], false);
            nodeId = (await call('DOM.describeNode', { objectId, depth: 0 })).node.backendNodeId;
          }
          const id = digest([page, data.manual, data.seq, nodeId, navigation, navIds, surface, binding]);
          if (decision) return navigate(id);
          return { page, source, target: site.target, id, manual: data.manual, seq: data.seq, navigation, surface, binding };
        }
        const ids = [];
        const actionIds = [];
        for (const field of ['node', ...(data.detailsLabel ? ['info'] : []), ...Object.keys(data).filter(isReviewChoice)]) {
          const objectId = await invoke(function (k) { return k === 'node' || k === 'info' ? this[k] : this.actions[k]; }, [field], false);
          const { node } = await call('DOM.describeNode', { objectId, depth: 0 });
          if (!node.backendNodeId) return null;
          ids.push(node.backendNodeId);
          if (field !== 'node' && field !== 'info') actionIds.push(node.backendNodeId);
        }
        const id = digest([provider, page, ids, data, binding, navigation, navIds, surface, maskedDigest]);
        // Disclosing or dismissing a separate options menu changes the
        // actionable ticket, but must not re-arm a submitted request.
        const requestKey = digest([provider, page, ids[0], data.title, data.body, binding, maskedDigest]);
        // A document refresh invalidates every DOM handle. Only the same
        // tab, URL and verified request can restore visibility. A new
        // decision always requires the new document's id and controls.
        const original = connection?.created === tab.id && connection.url === tab.url ? connection.original : tab.id;
        const continuity = digest([provider, original, tab.url, data, binding, maskedDigest]);
        const nativeKey = nativeRequest && digest([provider, site.host, site.target, requestDigest]);
        const tabPathname = new URL(tab.url).pathname;
        const authPath = /^\/(?:auth|login|signin|sign-in|accounts?|oauth|sso)(?:\/|$)/i.test(tabPathname);
        const officialPage = unattended
          ? !authPath
          : source === provider || (provider === 'muse' && tab.url === 'https://muse.ai/');
        // A personal chat on the same host must not inherit a background
        // decision when a server-pinned companion conversation exists in
        // manual/strict mode; full unattended mode covers all verified tabs.
        const companionPaths = provider === 'gemini' && geminiPath
          ? { gemini: geminiPath(target || '') } : config.cloudBrowserCompanionPaths;
        const pinned = !unattended && provider !== 'muse' && reviewDestination(provider, companionPaths, '');
        const pinnedTarget = pinned && approvalSite(provider, pinned)?.target;
        const scoped = unattended || binding || (pinnedTarget ? site.target === pinnedTarget : tabs.length === 1);
        // The live id checks the complete text and exact controls. The
        // replay key must survive status text changing on the same request.
        const autoKey = automatic && autoAction && (inTurn || unattended) && officialPage && scoped
          ? (nativeKey || digest([provider, site.host, site.target, maskedDigest, data.title, data.body, binding])) : '';
        const legacyKey = nativeKey && (data.redacted || data.maskedQuery)
          ? digest([provider, site.host, site.target, maskedDigest]) : '';
        // Only the server-side discovery pass can carry a canonical
        // conversation path. It is consumed before ticket/notification creation.
        const verifiedPath = geminiOwner && binding?.provider === 'gemini' && source === 'gemini'
          && reviewDestination('gemini', {}, site.target, tab.url) === tab.url ? tabPathname : '';
        if (!decision) return { ...(verifiedPath ? { verifiedPath } : {}), page, target: site.target, source, id, requestKey, continuity, nativeKey, data, binding, navigation, surface,
          ...(autoKey ? { autoKey, autoAction, ...(legacyKey ? { legacyKey } : {}) } : {}) };
        if (decision.automatic && (!isReviewChoice(decision.action) || decision.action === 'deny' || !autoKey
            || decision.autoKey !== autoKey || decision.action !== autoAction)) return null;
        if (decision.navigate) return navigate(id);
        if (id !== decision.id || watcher?.modal || !decision.canApply()) return null;
        if (decision.action === 'details') {
          if (provider !== 'dots' || !data.detailsLabel) return null;
          const args = await invoke(function () { return this.inspectArguments(); });
          return { args };
        }
        beforeClick();
        const sent = await invoke(function (a) { return this.choose(a); }, [decision.action]);
        if (!sent) return null;
        // We have a positive click acknowledgement. Navigation or a
        // closed tab during the follow-up cannot undo that fact.
        let lastClosed = false;
        try {
          let consecutive = 0;
          const maxChecks = decision.automatic ? 32 : 4;
          const stepMs = decision.automatic ? 150 : 140;
          for (let i = 0; i < maxChecks; i++) {
            const closed = await invoke(function (automatic) { return this.closed(automatic); }, [!!decision.automatic]);
            lastClosed = closed;
            // Keep waiting while buttons are only disabled so a normal
            // disable-then-remove flow verifies closed, while a later redraw is caught.
            consecutive = closed === true ? consecutive + 1 : 0;
            if (consecutive >= (decision.automatic ? 2 : 1)) return { sent, closed: true };
            await new Promise(resolve => setTimeout(resolve, stepMs));
          }
        } catch { /* The platform outcome is not yet known. */ }
        if (decision.automatic && autoKey && lastClosed === 'disabled' && ids[0] && actionIds.length) {
          const list = pendingByPage.get(page) || [];
          list.push({ nodeId: ids[0], actionIds, key: autoKey });
          while (list.length > 16) list.shift();
          pendingByPage.set(page, list);
          while (pendingByPage.size > 64) pendingByPage.delete(pendingByPage.keys().next().value);
        }
        return { sent, closed: false };
      });
    }
  }
}
