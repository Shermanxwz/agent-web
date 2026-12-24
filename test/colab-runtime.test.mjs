import test from 'node:test';
import assert from 'node:assert/strict';
import { colabWindowLabel, colabWindow, qwenColabMode, requireColabReady, colabStageLabel, colabGpuShortLabel } from '../public/colab-runtime.js';

const model = 'custom/colab/colab-flash';
test('Colab labels distinguish recovery from allocating a VM in both languages', () => {
  assert.equal(colabStageLabel('recovering'), '模型恢复中');
  assert.equal(colabStageLabel('recovering', 'en'), 'Recovering model');
  assert.equal(colabStageLabel('allocating'), '分配设备');
  assert.doesNotMatch(colabStageLabel('unknown'), /分配/);
});
const response = data => async (url, options) => {
  assert.equal(url, '/api/colab-usage?readiness=1');
  assert.equal(options.cache, 'no-store');
  return { ok: true, json: async () => data };
};
test('only the four Colab model choices require GPU readiness', async () => {
  assert.equal(qwenColabMode(model), 'flash');
  assert.equal(qwenColabMode('custom/colab/colab-muse'), 'muse');
  assert.equal(qwenColabMode('colab-max'), 'max');
  assert.equal(qwenColabMode('custom/colab/colab-daily'), 'daily');
  assert.equal(qwenColabMode('custom/colab/colab-max'), 'max');
  assert.equal(colabGpuShortLabel('', 'muse', 'A100'), 'G4');
  for (const name of ['gpt-6-astra', 'agy/gemini-4-argon', 'dsh/deepseek-flash', 'custom/gateway/qwen3.8-other']) {
    await requireColabReady(name, { fetchImpl: () => assert.fail('unrelated models must not query Colab') });
  }
});
test('cold, reloading, stale running flags and a different loaded model do not accept a send', async () => {
  for (const data of [{ state: 'booting', mode: 'flash', ready: false },
      { state: 'stopped', ready: false }, { state: 'running', mode: 'flash' },
      { state: 'running', mode: 'flash', ready: true, ctxSize: null },
      { state: 'running', mode: 'daily', ready: true }]) {
    await assert.rejects(requireColabReady(model, { fetchImpl: response(data) }), /草稿已保留/);
  }
});
test('an explicitly ready matching engine accepts a send despite stale billing telemetry', async () => {
  await requireColabReady(model, { fetchImpl: response({ state: 'running', mode: 'flash', ready: true, stale: true, ctxSize: 131072 }) });
});
test('readiness transport errors fail before sending and preserve the draft', async () => {
  await assert.rejects(requireColabReady(model, { fetchImpl: async () => { throw Error('timeout'); } }), /草稿已保留/);
});
test('GPU short labels recognize H100 fallback and readiness surfaces 503 capacity error', async () => {
  assert.equal(colabGpuShortLabel('H100 80GB', 'flash', 'G4'), 'H100');
  assert.equal(colabGpuShortLabel('A100 80GB', 'flash', 'G4'), 'A100');
  assert.equal(colabGpuShortLabel('G4 96GB', 'max', 'A100'), 'G4');
  assert.equal(colabGpuShortLabel('', 'daily', 'A100'), 'L4');
  await assert.rejects(
    requireColabReady(model, {
      fetchImpl: response({
        state: 'stopped',
        ready: false,
        lastErrorCode: 'COLAB_CAPACITY_503',
        lastError: 'Google Colab 当前缺卡 (503)，已依次尝试 G4 / A100 / H100 均满载。',
      }),
    }),
    /503.*草稿已保留/,
  );
  assert.equal(colabStageLabel('queuing'), '蹲卡排队');
  assert.equal(colabStageLabel('queuing', 'en'), 'Queuing GPU');
  await assert.rejects(
    requireColabReady(model, {
      fetchImpl: response({
        state: 'booting',
        ready: false,
        bootStage: 'queuing',
        bootMessage: '第 1 轮缺卡（G4:503 / A100:503 / H100:503），20s 后第 2/6 轮继续蹲卡…',
      }),
    }),
    /第 1 轮缺卡.*草稿已保留/,
  );
  await assert.rejects(
    requireColabReady(model, {
      fetchImpl: response({
        state: 'stopped',
        ready: false,
        lastErrorCode: 'COLAB_USAGE_LIMIT_412',
        lastError: 'Google Colab 触发动态限流冷却 (412)（G4:412 / A100:412 / H100:412），已自动停止重试。',
      }),
    }),
    /412.*草稿已保留/,
  );
});

test('allocated slot window wins over targets and is never reused across modes or reboots', () => {
  const s = {state: 'running', mode: 'muse', ctxSize: 524288, contextTargets: {muse: 1048576, daily: 65536}};
  assert.equal(colabWindowLabel(s, 'muse'), '512K');
  assert.equal(colabWindowLabel(s, 'daily'), '目标 64K');
  assert.equal(colabWindow(s, 'daily'), null);
  assert.equal(colabWindowLabel({...s, state:'booting'}, 'muse'), '窗口待确认');
  assert.equal(colabWindowLabel({...s, ctxSize:null}, 'muse'), '窗口待确认');
  assert.equal(colabWindowLabel({...s, state:'stopped'}, 'muse'), '目标 1M');
  assert.equal(colabWindowLabel({state:'running',mode:'daily',ctxSize:49152}, 'daily'), '48K');
});
