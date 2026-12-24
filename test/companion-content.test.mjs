import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolveFlowOutputsDir } from '../src/flow-credits.mjs';
import { companionResultUrl as serverUrl, taskReply } from '../src/companions/result-media.mjs';
import {
  companionResultUrl, companionReplyMarkdown, selectCompanionFiles, companionAttachmentError,
  MAX_COMPANION_UPLOAD_BYTES, MAX_COMPANION_ATTACHMENTS,
} from '../public/companion-content.js';

test('platform switches validate both uploaded descriptors and unsent files against the same caps', () => {
  const tr = (_, en) => en;
  const small = { size: MAX_COMPANION_UPLOAD_BYTES };
  const large = { size: small.size + 1 };
  const existing = Array.from({ length: MAX_COMPANION_ATTACHMENTS - 1 }, () => small);
  const warnings = [];
  assert.deepEqual(selectCompanionFiles([large, small, small], existing, tr, e => warnings.push(e)), [small]);
  assert.deepEqual(warnings, [companionAttachmentError([{ file: large }], tr), companionAttachmentError([...existing, small, small], tr)]);
  assert.equal(companionAttachmentError([...existing, { file: small }], tr), '');
});

test('only the configured Flow output directory can supply local media and reply metadata is displayed once', () => {
  const file = pathToFileURL(resolveFlowOutputsDir() + '/a (1).png').href;
  const bare = resolveFlowOutputsDir() + '/a (1).png';
  const url = '/api/flow/outputs/a%20(1).png';
  assert.equal(serverUrl(file), url);
  assert.equal(serverUrl(bare), url);
  assert.equal(companionResultUrl(file), '');
  assert.equal(companionResultUrl(bare), '');
  for (const bad of [file.replace(/outputs\//, 'outputs2/').replace('a%20', 'folder/a%20'), file + '%2fsub.png',
    resolveFlowOutputsDir() + '/../AGENTS.md', resolveFlowOutputsDir() + '/sub/a.png',
    resolveFlowOutputsDir() + '2/a.png', resolveFlowOutputsDir() + '/notes.txt',
    resolveFlowOutputsDir() + '\\a.png', '/etc/x.png', '//evil.example/a.png',
    'file:///etc/x.png', 'javascript:alert(1)', Object.assign(new URL('https://example.com/a'), { username: 'user', password: 'secret' }).href]) assert.equal(serverUrl(bad), '');
  const result = taskReply({
    content: '图片', media: [{ kind: 'image', url: file }, { kind: 'image', url }],
    links: [{ url }, { url: 'https://example.com/document' }],
  });
  const markdown = companionReplyMarkdown({ content: result.text.slice(0, result.contentLength), media: result.media });
  assert.equal(result.media.length, 1);
  assert.equal(result.links.length, 1);
  assert.equal(markdown, '图片\n\n[生成图片](/api/flow/outputs/a%20%281%29.png)');
  assert.equal(companionReplyMarkdown({ content: markdown, media: result.media }), markdown);
  assert.ok(result.text.includes('https://example.com/document'));
});
