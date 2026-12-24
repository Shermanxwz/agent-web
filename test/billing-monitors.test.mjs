import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeepSeekMonitor, parseDeepSeekBalance } from '../src/deepseek-monitor.mjs';
import { createGcloudMonitor, summarizeGcloudCredits } from '../src/gcloud-monitor.mjs';

test('DeepSeek monitor parses valid balance, persists key-scoped cache, and marks stale on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-ds-'));
  try {
    let clock = Date.parse('2026-12-03T00:00:00Z');
    let fail = false;
    const fetchImpl = async () => {
      if (fail) throw new Error('network down');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          is_available: true,
          balance_infos: [
            { currency: 'CNY', total_balance: '19.13', granted_balance: '0.00', topped_up_balance: '19.13' },
          ],
        }),
      };
    };
    const m = createDeepSeekMonitor({ apiKey: 'sk-test-key-1', stateDir: dir, fetchImpl, now: () => clock });
    assert.equal(m.configured, true);
    const first = await m.refresh({ force: true });
    assert.equal(first.success, true);
    assert.equal(first.stale, false);
    assert.equal(first.balance_infos[0].total_balance, '19.13');

    // Different key must NOT inherit cached balance
    const other = createDeepSeekMonitor({ apiKey: 'sk-other-key', stateDir: dir, fetchImpl, now: () => clock });
    assert.equal(other.read().success, false);

    // Same key reloads cache, and marks stale when upstream fails
    fail = true;
    clock += 120_000;
    const reloaded = createDeepSeekMonitor({ apiKey: 'sk-test-key-1', stateDir: dir, fetchImpl, now: () => clock });
    const afterFail = await reloaded.refresh({ force: true });
    assert.equal(afterFail.success, true);
    assert.equal(afterFail.stale, true);
    assert.match(afterFail.staleReason, /DeepSeek/);
    assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'EUR', total_balance: '1', granted_balance: '0', topped_up_balance: '1' }] }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GCloud monitor handles official GCP Billing + BigQuery payload and preserves cache on outage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-gc-'));
  try {
    let clock = Date.parse('2026-12-03T00:00:00Z');
    const summary = summarizeGcloudCredits([
      { name: 'Welcome credit', status: '可用', remaining_amount: 236.71, original_amount: 300, end_date: '2027年2月5日' },
      { name: 'Developer benefit', status: '可用', remaining_amount: 40, original_amount: 40, end_date: '2027年11月4日' },
      { name: 'Old promo', status: '已过期', remaining_amount: 0, original_amount: 50, end_date: '2025年1月1日' },
    ], clock);
    assert.equal(summary.completeness, 'complete');
    assert.equal(summary.total_credit, 340);
    assert.equal(summary.remaining_credit, 276.71);
    assert.equal(summary.used_credit, 63.29);
    assert.equal(summary.active_credit_count, 2);

    let fail = false;
    let emptyBq = false;
    const googleMonitor = {
      status: () => ({ configured: true, powerAvailable: true, error: null }),
      request: async (route) => {
        assert.equal(route, '/gcloud-monitor/status');
        if (fail) throw new Error('gateway down');
        return {
          ok: true,
          status: 200,
          json: async () => (emptyBq ? {
            success: true,
            source: 'official_gcp_api_bigquery',
            billingAccountId: '01AA21-AB5F61-8EA881',
            billingDisplayName: '我的帳單帳戶',
            billingOpen: true,
            activeVms: 2,
            bqDataset: 'billing_export',
            bqTable: 'proj.billing_export.gcp_billing_export_v1_01AA21',
            bqReady: true,
            bqHasData: false,
            bqRowCount: 0,
            invoiceMonth: '2026-12',
            grossCost: null,
            creditsApplied: null,
            netCost: null,
            bqServices: [],
            bqCredits: [],
            credits: [],
            _lastUpdated: new Date(clock).toISOString(),
          } : {
            success: true,
            source: 'official_gcp_api_bigquery',
            billingAccountId: '01AA21-AB5F61-8EA881',
            billingDisplayName: '我的帳單帳戶',
            billingOpen: true,
            activeVms: 2,
            bqDataset: 'billing_export',
            bqTable: 'proj.billing_export.gcp_billing_export_v1_01AA21',
            bqReady: true,
            bqHasData: true,
            bqRowCount: 42,
            bqMonthRowCount: 18,
            invoiceMonth: '2026-12',
            grossCost: 63.29,
            creditsApplied: 63.29,
            netCost: 0,
            todayGrossCost: 2.15,
            todayCreditsApplied: 2.15,
            todayNetCost: 0,
            totalGrossCost: 98.4,
            totalCreditsApplied: 95.2,
            totalNetCost: 3.2,
            bqServices: [
              { service: 'Vertex AI', gross: 50.0, credits: 50.0, net: 0 },
              { service: 'Compute Engine', gross: 13.29, credits: 13.29, net: 0 },
            ],
            bqCredits: [{ name: 'Welcome credit', amount: 63.29 }],
            credits: [],
            _lastUpdated: new Date(clock).toISOString(),
          }),
        };
      },
    };
    const gm = createGcloudMonitor({ googleMonitor, stateDir: dir, now: () => clock });
    const ok = await gm.refresh({ force: true });
    assert.equal(ok.success, true);
    assert.equal(ok.stale, false);
    assert.equal(ok.bqReady, true);
    assert.equal(ok.bqHasData, true);
    assert.equal(ok.bqRowCount, 42);
    assert.equal(ok.grossCost, 63.29);
    assert.equal(ok.creditsApplied, 63.29);
    assert.equal(ok.netCost, 0);
    assert.equal(ok.todayGrossCost, 2.15);
    assert.equal(ok.totalCreditsApplied, 95.2);
    assert.equal(ok.bqServices.length, 2);
    assert.equal(ok.bqServices[0].service, 'Vertex AI');

    emptyBq = true;
    clock += 65_000;
    const awaiting = await gm.refresh({ force: true });
    assert.equal(awaiting.success, true);
    assert.equal(awaiting.bqReady, true);
    assert.equal(awaiting.bqHasData, false);
    assert.equal(awaiting.bqRowCount, 0);
    assert.equal(awaiting.grossCost, null);
    assert.equal(awaiting.netCost, null);
    assert.deepEqual(awaiting.bqServices, []);

    emptyBq = false;
    clock += 65_000;
    await gm.refresh({ force: true });
    fail = true;
    clock += 120_000;
    const stale = await gm.refresh({ force: true });
    assert.equal(stale.success, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.netCost, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
