import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  usageMeterRows,
  usageMeterSummary,
  usageMeterTitle,
  usageToneOf,
  usageValueText,
  usageWindowLabel,
} from '../public/usage-meter-core.js';

const NOW = 1_800_000_000_000;
const snapshot = (windows, extra = {}) => ({ windows, at: NOW - 60_000, stale: false, ...extra });
const window = (key, usedPercent, windowDurationMins, resetsAt = NOW + 3_600_000) => ({ key, usedPercent, windowDurationMins, resetsAt });

test('window labels come from the window length, in Chinese and English', () => {
  assert.equal(usageWindowLabel(300, 'zh'), '5 小时');
  assert.equal(usageWindowLabel(300, 'en'), '5 h');
  assert.equal(usageWindowLabel(10080, 'zh'), '每周');
  assert.equal(usageWindowLabel(10080, 'en'), 'Weekly');
  assert.equal(usageWindowLabel(2880, 'en'), '2 d');
  assert.equal(usageWindowLabel(90, 'zh'), '90 分钟');
  assert.equal(usageWindowLabel(null, 'zh'), '额度');
  assert.equal(usageWindowLabel(null, 'en'), 'Limit');
});

test('each window is one row showing what is left, with the bar tone by share used', () => {
  const rows = usageMeterRows(snapshot([window('primary', 75, 300), window('secondary', 27, 10080)]), { now: NOW, lang: 'zh' });
  assert.deepEqual(rows.map(({ label, used, left, tone }) => ({ label, used, left, tone })), [
    { label: '5 小时', used: 75, left: 25, tone: 'warning' },
    { label: '每周', used: 27, left: 73, tone: 'normal' },
  ]);
  assert.equal(usageValueText(rows[0], 'zh'), '剩余 25%');
  assert.equal(usageValueText(rows[0], 'en'), '25% left');
});

test('tones start at 70 % used for warning and 90 % used for danger', () => {
  assert.equal(usageToneOf(69), 'normal');
  assert.equal(usageToneOf(70), 'warning');
  assert.equal(usageToneOf(89), 'warning');
  assert.equal(usageToneOf(90), 'danger');
  assert.equal(usageToneOf(100), 'danger');
});

test('a window whose reset time has passed reads unused, and an empty or malformed snapshot gives no rows', () => {
  const rows = usageMeterRows(snapshot([window('primary', 95, 300, NOW - 1)]), { now: NOW });
  assert.equal(rows[0].used, 0);
  assert.equal(rows[0].left, 100);
  assert.deepEqual(usageMeterRows(snapshot([]), { now: NOW }), []);
  assert.deepEqual(usageMeterRows(null, { now: NOW }), []);
  assert.deepEqual(usageMeterRows(snapshot([{ key: 'primary', usedPercent: 'x' }]), { now: NOW }), []);
});

test('the tooltip gives the window, the share used and left, the reset, and the update time when stale', () => {
  const [row] = usageMeterRows(snapshot([window('primary', 25, 300)]), { now: NOW, lang: 'zh' });
  const fresh = usageMeterTitle(row, snapshot([]), { now: NOW, lang: 'zh' });
  assert.match(fresh, /^5 小时：已用 25%，剩余 75%；.+ 重置$/);
  assert.doesNotMatch(fresh, /上次更新/);
  const stale = usageMeterTitle(row, { at: NOW - 60_000, stale: true }, { now: NOW, lang: 'zh' });
  assert.match(stale, /上次更新 /);
  const [englishRow] = usageMeterRows(snapshot([window('primary', 25, 300)]), { now: NOW, lang: 'en' });
  assert.match(usageMeterTitle(englishRow, { at: NOW, stale: true }, { now: NOW, lang: 'en' }), /^5 h: 25% used, 75% left\. Resets .+\. Last updated /);
});

test('the meter has one accessible name listing every row', () => {
  const windows = snapshot([window('primary', 25, 300), window('secondary', 27, 10080)]);
  assert.equal(usageMeterSummary(usageMeterRows(windows, { now: NOW, lang: 'en' }), 'en'), 'Usage: 5 h 75% left, Weekly 73% left');
  assert.equal(usageMeterSummary(usageMeterRows(windows, { now: NOW, lang: 'zh' }), 'zh'), '用量：5 小时剩余 75%，每周剩余 73%');
});

test('the sidebar carries the meter and the app wires its events and the usage dialog', () => {
  const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const footer = index.slice(index.indexOf('<div class="sidebar-footer">'), index.indexOf('id="openProtocol"'));
  assert.match(footer, /id="sidebarUsage"/);
  assert.match(index, /<script type="module" src="\/usage-meter\.js"><\/script>/);
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /e\.type==='rateLimitsChanged'\)window\.dispatchEvent\(new CustomEvent\('cweb:rate-limits'/);
  assert.match(app, /window\.addEventListener\('cweb:open-usage',\(\)=>openAccountUsage\(\)\)/);
  const css = readFileSync(new URL('../public/product.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(max-width: 760px\) \{ \.usage-meter \{ min-height: 44px; \} \}/);
});
