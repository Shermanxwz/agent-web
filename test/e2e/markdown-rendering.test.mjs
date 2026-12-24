import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { deflateRawSync, crc32 } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { ConversationFiles } from '../../src/conversation-files.mjs';
import { UPLOAD_LABELS } from '../../public/conversation-file-refs.js';
import { attachmentFilePath } from '../../src/attachment-maintenance.mjs';

const publicRoot = fileURLToPath(new URL('../../public/', import.meta.url));
const CHROMIUM_EXECUTABLE = process.env.CWEB_CHROMIUM_PATH;

function mimeFor(filePath) {
  if (filePath.endsWith('.js')) return 'text/javascript';
  if (filePath.endsWith('.css')) return 'text/css';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.ico')) return 'image/x-icon';
  if (filePath.endsWith('.json')) return 'application/json';
  return 'text/html';
}

function parseRgb(cssColor) {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(String(cssColor || ''));
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

const BASE_MARKDOWN = [
  '### 1. 系统与服务状态',
  '',
  '- 外层项目：**`10/10 healthy`**',
  '  - 嵌套子项：预算 **`$11.40 / $15.00`**',
  '    - 三级详情：节点在线',
  '',
  '1. 有序检查一',
  '2. 有序检查二',
  '',
  '- [x] 已完成任务',
  '- [ ] 待处理任务',
  '',
  '---',
  '',
  '定界符字面量 `` ``` `` 与转义 \\*\\*escaped\\*\\*，查看 [`app.js`](file:///opt/agent-web/public/app.js#L248) 和 [规范文档](https://example.com/spec "Spec")。',
  '',
  '> [!NOTE]',
  '> 提示正文包含 `inline_symbol` 与强调内容。',
  '',
  '> 引用正文与 **强调**。',
  '',
  '| Service Component | Availability Status | Latency P95 | Monthly Budget Usage | Verification Notes |',
  '| :--- | :---: | ---: | ---: | :--- |',
  '| gateway-primary-service | **Healthy** | 12 ms | `$11.40 / $15.00` | passed |',
  '| markdown-renderer-module | `Ready` | 4 ms | `$0.00 / $15.00` | crisp |',
  '',
  '```js',
  'const sample = 42;',
  'console.log(sample);',
  '```',
  '',
  '```bash',
  'echo "second block"',
  '```',
].join('\n');

const STREAM_DELTA = '\n\n补充结论：**验证通过**';


// Minimal, in-memory ZIPs exercise the same range reader used for Office
// attachments, without external files or an installed office suite.
function zip(parts) {
  const records = [], index = [];
  let offset = 0;
  for (const [filename,text] of Object.entries(parts)) {
    const data = Buffer.from(text), name = Buffer.from(filename), packed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8);
    header.writeUInt32LE(crc32(data),14);
    header.writeUInt32LE(packed.length,18);
    header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(name.length,26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central,6,4,30);
    central.writeUInt32LE(offset,42);
    records.push(header,name,packed);
    index.push(central,name);
    offset += header.length + name.length + packed.length;
  }
  const end = Buffer.alloc(22), contents = Buffer.concat(index);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length / 2,8);
  end.writeUInt16LE(index.length / 2,10);
  end.writeUInt32LE(contents.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...records,contents,end]);
}

async function previewFixture(tempDir) {
  const store = new ConversationFiles(path.join(tempDir, 'state'), { outputDir: tempDir });
  const scope = { id: '', allows: ws => ws === tempDir };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const paths = ['样图.png','表格.csv'].map((name,i) => attachmentFilePath(tempDir,'upload-12345678','file-1234567' + i, name));
  await fs.mkdir(path.dirname(paths[0]), { recursive:true });
  await fs.writeFile(paths[0], png);
  await fs.writeFile(paths[1], 'a,b\n1,2');
  for (const file of paths) store.upload(file,scope);
  const text = '请查看附件\n\n' + UPLOAD_LABELS.zh[0] + '\n' + paths.map(p => '- ' + p).join('\n');
  const user = { id:'preview-user', type:'userMessage', content:[{ type:'text',text },{ type:'localImage',path:paths[0] }] };
  const unsafe = '<img src=x onerror=alert(1)>';
  const exports = [
    ['手机效果','phone.png',png], ['桌面效果','desktop.png',png], ['手机深色效果','phone-dark.png',png],
    ['日志','log.txt',unsafe + 'x'.repeat(140000)], ['原始文件','source.bin','archive'], ['失效文件','gone.txt',null],
    ['Word','note.docx',zip({
      'word/document.xml':'<w:document xmlns:w="urn:example"><w:p><w:r><w:t>项目</w:t><w:t>总结</w:t></w:r></w:p></w:document>',
    })],
    ['Excel','table.xlsx',zip({
      'xl/sharedStrings.xml':'<sst><si><t>销量</t></si></sst>',
      'xl/worksheets/sheet1.xml':'<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="C1"><v>42</v></c></row></worksheet>',
    })],
    ['演示','slides.pptx',zip({
      'ppt/slides/slide2.xml':'<sld><p><t>第二页</t></p></sld>',
      'ppt/slides/slide1.xml':'<sld><p><t>第一页</t></p></sld>',
    })],
    ['清单','bundle.zip',zip({'report.txt':'private','images/a.png':'asset'})],
    ['不可用','broken.docx',zip({'word/document.xml':'<!DOCTYPE d><d/>'})],
  ];
  for (const [,name,data] of exports) if (data) await fs.writeFile(path.join(tempDir,name), data);
  const answer = { id:'preview-agent', type:'agentMessage', phase:'final_answer',
    text: '以下是交付文件。\n\n' + exports.map(([title,name]) => '[' + title + '](sandbox:/mnt/data/' + name + ')').join(' · ') };
  store.history({ data: [user, answer] }, scope);
  return { store, scope, user, answer, png, unsafe };
}

async function checkConversationPreviews(page, fixture, vp) {
  const user = page.locator('[data-item-id="preview-user"]');
  const answer = page.locator('[data-item-id="preview-agent"]');
  const card = answer.locator('.conversation-file-card');
  await card.last().waitFor({ timeout: 7500 });
  assert.equal(await card.count(), 11);
  assert.equal(await user.locator('.conversation-file-card').count(), 2);
  assert.equal(await user.locator('img.message-image').count(), 1);
  assert.doesNotMatch(await user.innerText(), /cweb-uploads/);
  assert.doesNotMatch(await answer.innerText(), /sandbox:|\/mnt\/data/);
  assert.equal(await answer.locator('.conversation-file-link').count(), 0);
  await card.first().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('.conversation-file-thumb')];
    return imgs.length === 4 && imgs.every(img => img.complete && img.naturalWidth > 0);
  }, null, { timeout: 5000 });
  await card.first().click();
  const dialog = page.locator('dialog.conversation-viewer[open]');
  const picture = dialog.locator('.conversation-viewer-picture');
  await picture.waitFor({ timeout: 4000 });
  assert.equal(await dialog.locator('strong').textContent(), 'phone.png');
  await dialog.getByRole('button', { name:'放大' }).click();
  assert.equal(await dialog.locator('.conversation-viewer-body').getAttribute('data-zoom'), '2');
  await dialog.getByRole('button', { name:'下一个附件' }).click();
  await page.waitForFunction(() => document.querySelector('.conversation-viewer-title')?.textContent === 'desktop.png');
  const download = page.waitForEvent('download', { timeout:5000 });
  await dialog.locator('.conversation-viewer-download').click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'desktop.png');
  assert.deepEqual(await fs.readFile(await file.path()),fixture.png);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'detached'});
  for (const mode of ['light','dark']) {
    await page.evaluate(theme => window.cwebTheme.setPreference(theme),mode);
    await card.nth(3).click();
    const pre = dialog.locator('pre');
    await pre.waitFor({timeout:4000});
    assert.ok((await pre.textContent()).startsWith(fixture.unsafe));
    assert.equal((await pre.textContent()).length, 128 * 1024);
    assert.equal(await dialog.locator('img').count(), 0);
    assert.match(await dialog.locator('.conversation-viewer-meta').textContent(), /128 KB/);
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('.conversation-files, .conversation-viewer, .conversation-viewer-head, .conversation-viewer-tools')]
      .every(n => n.scrollWidth <= n.clientWidth + 1 && n.getBoundingClientRect().width <= innerWidth + 1)), vp.width + 'px ' + mode);
    await dialog.getByRole('button',{name:'关闭'}).click();
  }
  await card.nth(4).click();
  await dialog.getByText(/暂不支持在线预览/).waitFor({timeout:4000});
  await dialog.getByRole('button', {name:'下一个附件'}).click();
  await dialog.getByText(/附件已过期/).waitFor({timeout:4000});
  assert.equal(await dialog.locator('.conversation-viewer-download').isVisible(), false);
  await page.keyboard.press('Escape');
  for (const [index,expected] of [[6,'项目总结'],[7,'销量\t\t42'],[8,'第一页\n\n──────\n\n第二页'],[9,'report.txt\nimages/a.png']]) {
    await card.nth(index).click();
    await dialog.locator('pre').waitFor({timeout:4500});
    assert.equal(await dialog.locator('pre').textContent(),expected);
    await page.keyboard.press('Escape');
  }
  await card.nth(10).click();
  await dialog.getByText(/无法预览此文档/).waitFor({timeout:4000});
  assert.ok(await dialog.locator('.conversation-viewer-download').isVisible());
  await page.keyboard.press('Escape');
  await user.locator('.conversation-file-card').last().click();
  assert.equal(await dialog.locator('pre').innerText({timeout:4000}), 'a,b\n1,2');
  await dialog.getByRole('button',{name:'关闭'}).click();
}

test('E2E markdown rendering upgrades typography, preserves collapsed code blocks, and stays overflow-free in desktop/mobile light/dark', async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-md-e2e-'));
  const fixture = await previewFixture(tempDir);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://fixture');
      if (url.pathname.startsWith('/api/conversation-files/')) {
        return await fixture.store.serve(req,res,url.pathname.split('/').at(-1),fixture.scope,url.searchParams.has('download'));
      }
      const target = path.resolve(publicRoot, url.pathname === '/' ? 'index.html' : `.${decodeURIComponent(url.pathname)}`);
      if (!target.startsWith(publicRoot)) throw new Error('Forbidden path');
      const bytes = await fs.readFile(target);
      res.setHeader('content-type', mimeFor(target));
      res.end(bytes);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    executablePath: CHROMIUM_EXECUTABLE,
    args: ['--no-sandbox'],
  });

  t.after(async () => {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fixture.store.close();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const methods = {
    requests: Object.entries({
      'thread/list': ['limit', 'cursor'],
      'thread/read': ['threadId', 'includeTurns'],
      'thread/resume': ['threadId', 'excludeTurns'],
      'thread/turns/list': ['threadId', 'limit', 'cursor', 'itemsView', 'sortDirection'],
      'thread/items/list': ['threadId', 'turnId', 'limit', 'cursor', 'sortDirection'],
      'thread/loaded/list': [],
      'turn/start': ['threadId', 'input', 'model', 'effort', 'clientUserMessageId'],
      'model/list': [],
      'config/read': [],
      'account/read': [],
      'account/rateLimits/read': [],
    }).map(([method, parameterNames]) => ({ method, parameterNames })),
    notifications: [],
    serverRequests: [],
    serverNotifications: [],
  };

  const viewports = [
    { width: 1440, height: 900, mobile: false },
    { width: 390, height: 844, mobile: true },
    { width: 320, height: 740, mobile: true },
  ];

  for (const vp of viewports) {
    const pageErrors = [];
    const answerItem = {
      id: 'md-answer-1',
      type: 'agentMessage',
      phase: 'final_answer',
      text: BASE_MARKDOWN,
    };
    const userItem = {
      id: 'md-user-1',
      type: 'userMessage',
      content: [{ type: 'text', text: 'Render Markdown report' }],
    };
    const thread = {
      id: 'md-thread',
      name: 'Markdown 排版验收',
      cwd: '/fixture/markdown',
      model: 'fixture-model',
      historyMode: 'paginated',
      status: { type: 'idle' },
      createdAt: 1700000000,
      updatedAt: 1700000100,
      turns: [{
        id: 'md-turn-1',
        status: 'completed',
        startedAt: 1700000000,
        completedAt: 1700000010,
        itemsView: 'full',
        items: [userItem, answerItem],
      }],
    };

    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      locale: 'zh-CN',
      hasTouch: true,
      isMobile: vp.mobile,
      deviceScaleFactor: vp.mobile ? 2 : 1,
      colorScheme: 'dark',
    });

    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await context.addInitScript(() => {
      localStorage.setItem('cweb_lang', 'zh');
      localStorage.setItem('cweb_theme', 'dark');
      localStorage.setItem('cweb_last_thread', 'md-thread');
      window.__events = [];
      window.EventSource = class {
        static CLOSED = 2;

        constructor() {
          this.readyState = 0;
          this.closed = false;
          window.__events.push(this);
          setTimeout(() => {
            if (this.closed) return;
            this.readyState = 1;
            this.onmessage?.({
              data: JSON.stringify({
                type: 'connected',
                payload: {
                  codexReady: true,
                  runtimeBootId: 'fixture-boot',
                  runtimeStartedAt: 1700000000000,
                  pendingServerRequests: [],
                  activePlans: [],
                },
              }),
            });
          }, 25);
        }

        close() {
          this.closed = true;
          this.readyState = 2;
        }

        addEventListener() {}

        removeEventListener() {}
      };
    });

    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/conversation-files/')) return route.continue();
      let body = {};
      if (url.pathname === '/api/session') {
        body = { authenticated: true, authRequired: false };
      } else if (url.pathname === '/api/meta') {
        body = {
          app: 'codex-app-server-web',
          version: 'fixture',
          status: 'ready',
          workspace: '/fixture/markdown',
          runtime: { bootId: 'fixture-boot' },
          access: { profile: 'full' },
          control: { webWriteEnabled: true, autonomousMode: false },
          schema: { codexVersion: 'fixture', clientRequests: methods.requests.length, schemaDigest: 'fixture' },
          capabilities: {},
        };
      } else if (url.pathname === '/api/methods') {
        body = methods;
      } else if (url.pathname === '/api/control') {
        body = { control: { webWriteEnabled: true, autonomousMode: false } };
      } else if (url.pathname === '/api/model-settings') {
        body = { scopes: {}, threads: {} };
      } else if (url.pathname === '/api/context-settings') {
        body = { enabled: false };
      } else if (url.pathname === '/api/collections') {
        body = { collections: [], locations: [] };
      } else if (url.pathname === '/api/external-queue') {
        body = { threadId: thread.id, queue: [] };
      } else if (url.pathname === '/api/rpc') {
        const { method, params = {} } = route.request().postDataJSON();
        let result = {};
        if (method === 'thread/list') {
          result = { data: params.archived ? [] : [{ ...thread, turns: [] }], nextCursor: null };
        } else if (method === 'thread/read' || method === 'thread/resume') {
          result = { thread: { ...thread, turns: params.includeTurns ? thread.turns : [] } };
        } else if (method === 'thread/turns/list') {
          result = { data: thread.turns, nextCursor: null };
        } else if (method === 'thread/items/list') {
          result = { data: [...(thread.turns[0]?.items || [])].reverse(), nextCursor: null };
        } else if (method === 'thread/loaded/list') {
          result = { data: [thread.id] };
        } else if (method === 'model/list') {
          result = {
            data: [{
              id: 'fixture-model',
              model: 'fixture-model',
              displayName: 'Fixture model',
              isDefault: true,
              supportedReasoningEfforts: [],
              defaultReasoningEffort: null,
            }],
          };
        } else if (method === 'config/read') {
          result = { config: { model: 'fixture-model' } };
        } else if (method === 'account/read') {
          result = { account: null, requiresOpenaiAuth: false };
        }
        body = { result };
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const s = window.__cwebAppBridge?.getState();
        return s?.currentThread?.id === 'md-thread' && !s.composerSelectionPending && !s.historyItemsInFlight.size;
      }, { timeout: 15000 });

      const msgNode = page.locator('[data-item-id="md-answer-1"]');
      await msgNode.waitFor({ timeout: 15000 });
      const rich = msgNode.locator('.message-body .rich-text');
      await rich.waitFor({ timeout: 10000 });

      // 1. Strict CSP: zero inline styles anywhere inside rendered markdown
      assert.equal(await rich.locator('[style]').count(), 0, `${vp.width}px: zero inline style attributes allowed`);

      // 2. Semantic CommonMark + GFM DOM elements & zero raw delimiter leaks
      assert.equal(await rich.locator('h3.md-h3').textContent(), '1. 系统与服务状态');
      assert.equal(await rich.locator('hr.md-hr').count(), 1);
      assert.ok(await rich.locator('ul.md-list ul.md-list').count() >= 1, 'nested unordered list present');
      assert.equal(await rich.locator('ol.md-list li').count(), 2);
      assert.equal(await rich.locator('li.md-task-item input.md-task-checkbox').count(), 2);
      assert.equal(await rich.locator('aside.md-alert.md-alert-note .md-alert-title').textContent(), '说明');
      assert.equal(await rich.locator('blockquote.md-blockquote strong').textContent(), '强调');
      assert.equal(await rich.locator('.md-table-wrap > table.md-table').count(), 1);
      assert.equal(await rich.locator('.md-table thead th.align-left').count(), 2);
      assert.equal(await rich.locator('.md-table thead th.align-center').count(), 1);
      assert.equal(await rich.locator('.md-table thead th.align-right').count(), 2);

      const fileRef = rich.locator('code.inline-file-ref');
      assert.equal(await fileRef.textContent(), 'app.js');
      assert.equal(await fileRef.getAttribute('title'), 'file:///opt/agent-web/public/app.js#L248');

      const link = rich.locator('a.inline-link');
      assert.match(await link.getAttribute('href'), /^https:\/\/example\.com\/spec/);

      const visibleText = await rich.textContent();
      assert.equal(visibleText.includes('### '), false, 'heading hash markers must not leak');
      assert.equal(visibleText.includes('\n---'), false, 'hr hyphens must not leak');
      assert.equal(visibleText.includes('[!NOTE]'), false, 'GitHub Alert tag must not leak');
      assert.equal(visibleText.includes('file:///opt/'), false, 'raw file:// URL must be hidden in title');
      assert.equal(visibleText.includes('**escaped**'), true, 'escaped asterisks must stay literal');

      // 3. Collapsible fenced code blocks default to collapsed
      const codeBlocks = rich.locator('details.code-block');
      assert.equal(await codeBlocks.count(), 2);
      assert.equal(await codeBlocks.nth(0).evaluate((n) => n.open), false);
      assert.equal(await codeBlocks.nth(1).evaluate((n) => n.open), false);
      const summaryText = await codeBlocks.nth(0).locator('summary.code-summary').textContent();
      assert.match(summaryText, /查看代码/);
      assert.match(summaryText, /js/);

      // 4. Expand block 0 and verify dark + light theme <pre> text legibility & copy button
      await codeBlocks.nth(0).locator('summary.code-summary').click();
      assert.equal(await codeBlocks.nth(0).evaluate((n) => n.open), true);

      // Dark theme readability check
      await page.evaluate(() => window.cwebTheme.setPreference('dark'));
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      const darkPreColor = parseRgb(await codeBlocks.nth(0).locator('pre').evaluate((n) => getComputedStyle(n).color));
      assert.ok(darkPreColor && darkPreColor.r > 180 && darkPreColor.g > 180 && darkPreColor.b > 180,
        `${vp.width}px dark <pre> text should be light, got ${JSON.stringify(darkPreColor)}`);

      // Light theme readability check (explicit guard against light #f2f2ee on light surface regression)
      await page.evaluate(() => window.cwebTheme.setPreference('light'));
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      const lightPreRaw = await codeBlocks.nth(0).locator('pre').evaluate((n) => getComputedStyle(n).color);
      assert.notEqual(lightPreRaw, 'rgb(242, 242, 238)', `${vp.width}px light <pre> must not inherit dark --codeText`);
      const lightPreColor = parseRgb(lightPreRaw);
      assert.ok(lightPreColor && lightPreColor.r < 90 && lightPreColor.g < 90 && lightPreColor.b < 90,
        `${vp.width}px light <pre> text must be dark ink, got ${lightPreRaw}`);

      // Copy code button works on expanded block 0
      const copyCodeBtn = codeBlocks.nth(0).locator('.copy-code');
      await copyCodeBtn.click();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        'const sample = 42;\nconsole.log(sample);\n',
      );

      // 5. Streaming delta preserves user-expanded block 0 open & keeps block 1 closed
      await page.evaluate(({ delta }) => {
        for (const source of window.__events) {
          if (source.readyState !== 2) {
            source.onmessage?.({
              data: JSON.stringify({
                type: 'notification',
                payload: {
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'md-thread', turnId: 'md-turn-1', itemId: 'md-answer-1', delta },
                },
              }),
            });
          }
        }
      }, { delta: STREAM_DELTA });

      await page.waitForFunction(() => {
        const el = document.querySelector('[data-item-id="md-answer-1"] .rich-text');
        return el && el.textContent.includes('补充结论：验证通过');
      }, { timeout: 10000 });

      assert.equal(await codeBlocks.nth(0).evaluate((n) => n.open), true, 'stream delta must preserve expanded code block');
      assert.equal(await codeBlocks.nth(1).evaluate((n) => n.open), false, 'stream delta must keep unexpanded block closed');

      // Message copy preserves exact raw Markdown + streamed delta
      const msgCopy = msgNode.locator('.message-copy');
      await msgCopy.scrollIntoViewIfNeeded();
      await msgCopy.click();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        BASE_MARKDOWN + STREAM_DELTA,
      );

      // 6. Narrow/mobile layout containment & >=44px touch targets
      if (vp.mobile) {
        const layout = await page.evaluate(() => {
          const doc = document.documentElement;
          const body = document.querySelector('[data-item-id="md-answer-1"] .message-body');
          const tableWrap = document.querySelector('[data-item-id="md-answer-1"] .md-table-wrap');
          const tableStyle = tableWrap ? getComputedStyle(tableWrap) : null;
          return {
            docScrollW: doc.scrollWidth,
            docClientW: doc.clientWidth,
            bodyScrollW: body?.scrollWidth || 0,
            bodyClientW: body?.clientWidth || 0,
            tableOverflowX: tableStyle?.overflowX || '',
            tableScrollW: tableWrap?.scrollWidth || 0,
            tableClientW: tableWrap?.clientWidth || 0,
          };
        });
        assert.ok(layout.docScrollW <= layout.docClientW + 1, `${vp.width}px page overflow: ${JSON.stringify(layout)}`);
        assert.ok(layout.bodyScrollW <= layout.bodyClientW + 1, `${vp.width}px body overflow: ${JSON.stringify(layout)}`);
        assert.equal(layout.tableOverflowX, 'auto');
        assert.ok(layout.tableScrollW >= layout.tableClientW, 'wide table should stay contained inside .md-table-wrap');

        const copyCodeBox = await copyCodeBtn.boundingBox();
        const msgCopyBox = await msgCopy.boundingBox();
        assert.ok(copyCodeBox && copyCodeBox.height >= 44 && copyCodeBox.width >= 44,
          `${vp.width}px .copy-code touch target >= 44px, got ${JSON.stringify(copyCodeBox)}`);
        assert.ok(msgCopyBox && msgCopyBox.height >= 44 && msgCopyBox.width >= 44,
          `${vp.width}px .message-copy touch target >= 44px, got ${JSON.stringify(msgCopyBox)}`);
      }

      // A Markdown link can arrive many deltas before its final, registered
      // item. Previews must not churn or stay broken until a page reload.
      const previews = [];
      page.on('request', req => { if (req.url().includes('/api/conversation-files/')) previews.push(req.url()); });
      const emit = (method, fields) => page.evaluate(({ method, fields }) => {
        for (const source of window.__events) if (source.readyState !== 2) {
          const params = { threadId:'md-thread', turnId:'md-turn-1', ...fields };
          source.onmessage?.({ data:JSON.stringify({ type:'notification', payload:{method,params} }) });
        }
      }, {method, fields});
      const imageLink = '\n\n![截图](sandbox:/mnt/data/phone.png)';
      await emit('item/agentMessage/delta',{itemId:answerItem.id,delta:imageLink});
      await emit('item/agentMessage/delta',{itemId:answerItem.id,delta:'\n\n后续内容'});
      await rich.locator('.conversation-file-card:disabled').waitFor({timeout:4500});
      assert.equal(previews.length,0);
      await emit('item/completed',{item:{...answerItem,text:BASE_MARKDOWN + STREAM_DELTA + imageLink}});
      await rich.locator('.conversation-file-card:enabled').scrollIntoViewIfNeeded({timeout:4500});
      await page.waitForFunction(() => document.querySelector('.conversation-file-thumb')?.naturalWidth > 0,null,{timeout:4500});
      assert.equal(previews.length,1);
      thread.turns[0].items = [fixture.user, fixture.answer];
      await page.reload({ waitUntil: 'domcontentloaded' });
      await checkConversationPreviews(page,fixture,vp);
      assert.deepEqual(pageErrors, [], `${vp.width}px unexpected pageerror(s): ${pageErrors.join('; ')}`);
    } finally {
      await context.close();
    }
  }
});
