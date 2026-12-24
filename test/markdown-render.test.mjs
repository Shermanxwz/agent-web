import test from 'node:test';
import assert from 'node:assert/strict';
import {
  renderMarkdown,
  captureOpenCodeBlockIndices,
  applyOpenCodeBlockIndices,
} from '../public/markdown-render.js';

function createMockDom() {
  class MockText {
    constructor(text) {
      this.nodeType = 3;
      this.data = String(text ?? '');
      this.parentNode = null;
    }

    get textContent() {
      return this.data;
    }

    set textContent(v) {
      this.data = String(v ?? '');
    }
  }

  class MockClassList {
    constructor(el) {
      this.el = el;
    }

    _tokens() {
      return String(this.el._className || '').split(/\s+/).filter(Boolean);
    }

    add(...names) {
      const set = new Set(this._tokens());
      for (const n of names) {
        if (n) set.add(n);
      }
      this.el._className = [...set].join(' ');
    }

    contains(name) {
      return this._tokens().includes(name);
    }
  }

  class MockElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this._className = '';
      this.classList = new MockClassList(this);
      this.childNodes = [];
      this.parentNode = null;
      this.dataset = {};
      if (this.tagName === 'DETAILS') this.open = false;
    }

    _attachChild(raw) {
      const node = typeof raw === 'string' ? new MockText(raw) : raw;
      if (!node) return null;
      if (node.parentNode) {
        const siblings = node.parentNode.childNodes;
        const idx = siblings.indexOf(node);
        if (idx >= 0) siblings.splice(idx, 1);
      }
      node.parentNode = this;
      return node;
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = String(val ?? '');
    }

    get firstChild() {
      return this.childNodes[0] || null;
    }

    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }

    get firstElementChild() {
      return this.childNodes.find((n) => n.nodeType === 1) || null;
    }

    get textContent() {
      return this.childNodes.map((n) => n.textContent).join('');
    }

    set textContent(val) {
      for (const child of this.childNodes) child.parentNode = null;
      const str = String(val ?? '');
      if (str === '') {
        this.childNodes = [];
      } else {
        const txt = new MockText(str);
        txt.parentNode = this;
        this.childNodes = [txt];
      }
    }

    append(...nodes) {
      for (const raw of nodes) {
        const node = this._attachChild(raw);
        if (node) this.childNodes.push(node);
      }
    }

    insertBefore(rawNewNode, refNode) {
      const node = this._attachChild(rawNewNode);
      if (!node) return null;
      if (!refNode) {
        this.childNodes.push(node);
        return node;
      }
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
      return node;
    }

    matchesSimple(sel) {
      const m = /^([a-z0-9*]+)?((?:\.[a-z0-9_-]+)*)$/i.exec(sel.trim());
      if (!m) return false;
      const [, tag, classes] = m;
      if (tag && tag !== '*' && this.tagName !== tag.toUpperCase()) return false;
      if (classes) {
        for (const cls of classes.slice(1).split('.')) {
          if (!this.classList.contains(cls)) return false;
        }
      }
      return true;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType !== 1) continue;
          if (child.matchesSimple(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  return {
    createElement: (tag) => new MockElement(tag),
    createTextNode: (text) => new MockText(text),
  };
}

test('Project report snippet renders headings, hr, nested lists, and bold inline code cleanly', () => {
  const doc = createMockDom();
  const md = [
    '### Project 巡检简报',
    '- 运行状态：**`10/10 healthy`**',
    '  - 预算：**`$11.40 / $15.00`**',
    '    - 二级明细：正常',
    '---',
    '结论：**全部通过**',
  ].join('\n');

  const root = renderMarkdown(md, { doc });
  assert.equal(root.className, 'rich-text');

  const h3 = root.querySelector('h3.md-heading.md-h3');
  assert.ok(h3);
  assert.equal(h3.textContent, 'Project 巡检简报');

  const hrs = root.querySelectorAll('hr.md-hr');
  assert.equal(hrs.length, 1);

  const outerUl = root.children.find((n) => n.tagName === 'UL');
  assert.ok(outerUl);
  assert.equal(outerUl.classList.contains('md-list'), true);

  const boldCodes = root.querySelectorAll('strong')
    .map((s) => s.querySelector('code')?.textContent)
    .filter(Boolean);
  assert.deepEqual(boldCodes, ['10/10 healthy', '$11.40 / $15.00']);

  const nestedLists = outerUl.querySelectorAll('ul.md-list');
  assert.equal(nestedLists.length, 2, '2-space nested list items should nest cleanly');
  assert.match(nestedLists[0].textContent, /预算/);
  assert.match(nestedLists[1].textContent, /二级明细/);

  assert.equal(root.textContent.includes('###'), false);
  assert.equal(root.textContent.includes('---'), false);
});

test('Agent-Web reply snippet handles double-backtick fenced markers, escaped asterisks, and file:// pills', () => {
  const doc = createMockDom();
  const md = [
    '这里解释代码块定界符 `` ``` `` 与转义星号 \\*\\*10/10 healthy\\*\\*。',
    '',
    '查看 [`app.js`](file:///opt/agent-web/public/app.js#L248) 和 [文档](https://example.com/spec "Spec")。',
  ].join('\n');

  const root = renderMarkdown(md, { doc });
  const codes = root.querySelectorAll('code');
  assert.equal(codes[0].textContent, '```');

  const fileRef = root.querySelector('code.inline-file-ref');
  assert.ok(fileRef);
  assert.equal(fileRef.textContent, 'app.js');
  assert.equal(fileRef.title, 'file:///opt/agent-web/public/app.js#L248');

  const extLink = root.querySelector('a.inline-link');
  assert.ok(extLink);
  assert.equal(extLink.href, 'https://example.com/spec');
  assert.equal(extLink.target, '_blank');
  assert.equal(extLink.rel, 'noopener noreferrer');
  assert.equal(extLink.title, 'Spec');
  assert.equal(root.textContent.includes('**10/10 healthy**'), true);
  assert.equal(root.querySelectorAll('strong').length, 0);
});

test('GFM tables support column alignments, escaped pipes, and backticks containing pipes', () => {
  const doc = createMockDom();
  const md = [
    '| 模块 | 状态 | 用法 | 耗时 |',
    '| :--- | :---: | --- | ---: |',
    '| parser \\| core | **OK** | `a | b` | 12ms |',
    '| renderer | `done` | `x || y` | 4ms |',
  ].join('\n');

  const root = renderMarkdown(md, { doc });
  const wrap = root.querySelector('div.md-table-wrap');
  assert.ok(wrap);
  const table = wrap.querySelector('table.md-table');
  assert.ok(table);

  const ths = table.querySelectorAll('th');
  assert.equal(ths.length, 4);
  assert.equal(ths[0].className, 'align-left');
  assert.equal(ths[1].className, 'align-center');
  assert.equal(ths[2].className, '');
  assert.equal(ths[3].className, 'align-right');

  const tds = table.querySelectorAll('td');
  assert.equal(tds[0].textContent, 'parser | core');
  assert.equal(tds[1].querySelector('strong')?.textContent, 'OK');
  assert.equal(tds[2].querySelector('code')?.textContent, 'a | b');
  assert.equal(tds[3].className, 'align-right');
  assert.equal(tds[6].querySelector('code')?.textContent, 'x || y');
});

test('blockquotes, GitHub Alerts, and task lists render cleanly in zh and en', () => {
  const doc = createMockDom();
  const md = [
    '> [!NOTE]',
    '> First alert paragraph.',
    '',
    '> [!TIP] Custom lead',
    '> Helpful advice.',
    '',
    '> [!IMPORTANT]\n> Crucial step.',
    '',
    '> [!WARNING]\n> Watch out.',
    '',
    '> [!CAUTION]\n> Destructive action.',
    '',
    '> Standard quote with **bold**.',
    '',
    '- [x] Finished item',
    '- [ ] Pending item',
  ].join('\n');

  const rootZh = renderMarkdown(md, { doc, tr: (k) => (k === 'codeBlock' ? '查看代码' : k) });
  const alertsZh = rootZh.querySelectorAll('aside.md-alert');
  assert.equal(alertsZh.length, 5);
  assert.deepEqual(
    alertsZh.map((a) => a.querySelector('.md-alert-title')?.textContent),
    ['说明', '提示', '重要', '警告', '注意'],
  );

  const rootEn = renderMarkdown('> [!NOTE]\n> Body', { doc, lang: 'en', tr: () => 'Code' });
  assert.equal(rootEn.querySelector('.md-alert-title')?.textContent, 'Note');

  const quote = rootZh.querySelector('blockquote.md-blockquote');
  assert.ok(quote);
  assert.equal(quote.querySelector('strong')?.textContent, 'bold');

  const taskItems = rootZh.querySelectorAll('li.md-task-item');
  assert.equal(taskItems.length, 2);
  const checkboxes = rootZh.querySelectorAll('input.md-task-checkbox');
  assert.equal(checkboxes[0].checked, true);
  assert.equal(checkboxes[0].disabled, true);
  assert.equal(checkboxes[1].checked, false);
});

test('inline emphasis rules respect snake_case, math asterisks, nesting, and safe URL filtering', () => {
  const doc = createMockDom();
  const md = [
    'ID: `fast` snake_case_id calc 2 * 3 * 4',
    '',
    '*a **b** c* and *a **both*** and ~~struck~~ and [bad](javascript:alert(1)) and [mailto](mailto:test@example.com)',
  ].join('\n');

  const root = renderMarkdown(md, { doc });
  assert.equal(root.querySelectorAll('em').length, 2);
  assert.equal(root.querySelector('del')?.textContent, 'struck');
  assert.equal(root.textContent.includes('snake_case_id'), true);
  assert.equal(root.textContent.includes('2 * 3 * 4'), true);

  const ems = root.querySelectorAll('em');
  assert.equal(ems[0].textContent, 'a b c');
  assert.equal(ems[0].querySelector('strong')?.textContent, 'b');
  assert.equal(ems[1].textContent, 'a both');
  assert.equal(ems[1].querySelector('strong')?.textContent, 'both');

  const links = root.querySelectorAll('a');
  assert.equal(links.length, 1);
  assert.equal(links[0].href, 'mailto:test@example.com');
  assert.equal(root.textContent.includes('[bad](javascript:alert(1))'), true);
});

test('collapsible code blocks stay closed by default, preserve trailing newline, and restore open state across re-renders', () => {
  const doc = createMockDom();
  const md = [
    '```js',
    'const x = 1;',
    'console.log(x);',
    '```',
    '',
    '```bash',
    'echo second',
    '```',
  ].join('\n');

  const root1 = renderMarkdown(md, { doc });
  const blocks1 = root1.querySelectorAll('details.code-block');
  assert.equal(blocks1.length, 2);
  assert.equal(blocks1[0].open, false, 'code block 0 must default to collapsed');
  assert.equal(blocks1[1].open, false, 'code block 1 must default to collapsed');
  assert.equal(blocks1[0].querySelector('summary.code-summary')?.textContent, '查看代码 · js');
  assert.equal(blocks1[0].querySelector('code')?.textContent, 'const x = 1;\nconsole.log(x);\n');
  assert.equal(blocks1[0].querySelector('button.copy-code')?.dataset.copyCode, '1');

  // Simulate user expanding block 1 and receiving streaming delta update
  blocks1[1].open = true;
  const openSet = captureOpenCodeBlockIndices(root1);
  assert.deepEqual([...openSet], [1]);

  const root2 = renderMarkdown(`${md}\nMore text`, { doc, openCodeBlocks: openSet });
  const blocks2 = root2.querySelectorAll('details.code-block');
  assert.equal(blocks2[0].open, false);
  assert.equal(blocks2[1].open, true);

  // Also verify applyOpenCodeBlockIndices on fresh DOM
  const root3 = renderMarkdown(md, { doc });
  applyOpenCodeBlockIndices(root3, openSet);
  const blocks3 = root3.querySelectorAll('details.code-block');
  assert.equal(blocks3[0].open, false);
  assert.equal(blocks3[1].open, true);
});

test('Flow Studio output links upgrade to temporary download links and inline preview gallery while keeping other file:// links inert', () => {
  const doc = createMockDom();
  const md = [
    '- 示例项目：[sample-600x450.jpg](file:///home/tester/.local/share/google-flow-mcp/outputs/sample-600x450.jpg)',
    '- 原始高清母版：[hero.png](/api/flow/outputs/hero.png?download=1)',
    '- 越权路径保持纯文本：[AGENTS.md](file:///home/tester/.local/share/google-flow-mcp/outputs/../AGENTS.md)',
    '- 普通文件链接保持纯文本：[hosts](file:///etc/hosts)',
  ].join('\n');

  const root = renderMarkdown(md, { doc });
  const inlineDownloads = root.querySelectorAll('a.inline-flow-download');
  assert.equal(inlineDownloads.length, 2);
  assert.equal(inlineDownloads[0].href, '/api/flow/outputs/sample-600x450.jpg?download=1');
  assert.equal(inlineDownloads[0].dataset.flowDownload, 'sample-600x450.jpg');
  assert.equal(inlineDownloads[1].href, '/api/flow/outputs/hero.png?download=1');

  const galleryCards = root.querySelectorAll('.flow-delivery-card');
  assert.equal(galleryCards.length, 2);
  const imgs = root.querySelectorAll('img.flow-delivery-thumb');
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].src, '/api/flow/outputs/sample-600x450.jpg');

  const plainFileRefs = root.querySelectorAll('code.inline-file-ref');
  assert.equal(plainFileRefs.length, 2);
});
