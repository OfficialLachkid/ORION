import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CloudflareR2AnalyticsClient,
  R2PublicationUsageGuard,
  R2UsageCircuitOpenError,
} from '../src/r2-publication-usage.mjs';

function analyticsResponse({ classA = 10, classB = 20, storageBytes = 1_000 } = {}) {
  return new Response(JSON.stringify({
    data: {
      viewer: {
        accounts: [{
          r2OperationsAdaptiveGroups: [
            { sum: { requests: classA }, dimensions: { actionType: 'PutObject' } },
            { sum: { requests: classB }, dimensions: { actionType: 'GetObject' } },
          ],
          r2StorageAdaptiveGroups: [{
            max: { objectCount: 1, payloadSize: storageBytes, metadataSize: 10, uploadCount: 0 },
            dimensions: { datetime: '2026-12-01T10:00:00Z' },
          }],
        }],
      },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('Cloudflare analytics separates Class A and Class B R2 operations', async () => {
  let requestBody;
  const client = new CloudflareR2AnalyticsClient({
    accountId: 'account-id',
    analyticsToken: 'analytics-token',
    bucketName: 'orion-publication-media',
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return analyticsResponse({ classA: 123, classB: 456, storageBytes: 789 });
    },
  });

  const result = await client.fetchMonthUsage(new Date('2026-12-01T12:00:00.000Z'));

  assert.equal(result.classAOperations, 123);
  assert.equal(result.classBOperations, 456);
  assert.equal(result.storageBytes, 789);
  assert.equal(requestBody.variables.bucketName, 'orion-publication-media');
  assert.equal(requestBody.variables.startDate, '2026-12-01T00:00:00.000Z');
});
test('usage guard warns at 70 percent and opens at 80 percent', async (t) => {
  const usageDir = await mkdtemp(join(tmpdir(), 'orion-r2-usage-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  let classA = 700_000;
  let now = new Date('2026-12-01T12:00:00.000Z');
  const guard = new R2PublicationUsageGuard({
    usageDir,
    accountId: 'account-id',
    analyticsToken: 'analytics-token',
    bucketName: 'orion-publication-media',
    fetchImpl: async () => analyticsResponse({ classA, classB: 100, storageBytes: 100 }),
    now: () => now,
    analyticsMaxAgeHours: 0.000001,
  });

  const warning = await guard.assertUploadAllowed({ sizeBytes: 100 });
  assert.equal(warning.warning, true);
  assert.equal(warning.allowed, true);

  classA = 800_000;
  now = new Date('2026-12-01T12:00:01.000Z');
  await assert.rejects(
    () => guard.assertUploadAllowed({ sizeBytes: 100 }),
    (error) => error instanceof R2UsageCircuitOpenError && error.code === 'r2_usage_circuit_open',
  );
});

test('usage guard fails closed without a current analytics snapshot', async (t) => {
  const usageDir = await mkdtemp(join(tmpdir(), 'orion-r2-usage-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const guard = new R2PublicationUsageGuard({
    usageDir,
    accountId: 'account-id',
    analyticsToken: '',
    bucketName: 'orion-publication-media',
    now: () => new Date('2026-12-01T12:00:00.000Z'),
  });

  await assert.rejects(
    () => guard.assertUploadAllowed({ sizeBytes: 100 }),
    (error) => error instanceof R2UsageCircuitOpenError
      && error.code === 'r2_usage_metrics_unavailable',
  );
});

test('Supabase fallback permits 50 MB per day and rejects the first byte over budget', async (t) => {
  const usageDir = await mkdtemp(join(tmpdir(), 'orion-r2-usage-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const guard = new R2PublicationUsageGuard({
    usageDir,
    now: () => new Date('2026-12-01T12:00:00.000Z'),
  });
  await guard.recordOperation({
    operation: 'supabase_fallback',
    classType: 'fallback',
    objectPath: 'buffer/existing-fallback.mp4',
    bytes: 40_000_000,
  });

  const allowed = await guard.assertFallbackAllowed({
    sizeBytes: 10_000_000,
    dailyLimitBytes: 50_000_000,
  });

  assert.deepEqual(allowed, {
    projectedBytes: 50_000_000,
    dailyLimitBytes: 50_000_000,
  });
  await assert.rejects(
    () => guard.assertFallbackAllowed({
      sizeBytes: 10_000_001,
      dailyLimitBytes: 50_000_000,
    }),
    (error) => error instanceof R2UsageCircuitOpenError
      && error.code === 'supabase_fallback_budget_exhausted',
  );
});
