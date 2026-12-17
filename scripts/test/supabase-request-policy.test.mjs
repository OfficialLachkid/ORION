import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SupabaseCircuitOpenError,
  SupabaseRequestPolicy,
} from '../../services/lib/supabase-request-policy.mjs';

test('Supabase request policy bounds concurrent operations', async () => {
  const policy = new SupabaseRequestPolicy({ maxConcurrency: 2 });
  let active = 0;
  let maximum = 0;
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  const operations = Array.from({ length: 5 }, () => policy.run(async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await gate;
    active -= 1;
    return true;
  }));
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(maximum, 2);
  release();
  await Promise.all(operations);
});

test('Supabase request policy retries safe reads with bounded Retry-After', async () => {
  const delays = [];
  let attempts = 0;
  const policy = new SupabaseRequestPolicy({
    maxReadAttempts: 3,
    maxDelayMs: 1_000,
    sleep: async (delayMs) => delays.push(delayMs),
  });
  const result = await policy.run(async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('Supabase request failed (429): busy');
      error.status = 429;
      error.retryAfterMs = 5_000;
      throw error;
    }
    return 'ok';
  }, { method: 'GET' });
  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [1_000]);
});

test('Supabase request policy never retries ambiguous writes by default', async () => {
  let attempts = 0;
  const policy = new SupabaseRequestPolicy({ sleep: async () => {} });
  await assert.rejects(
    policy.run(async () => {
      attempts += 1;
      const error = new Error('fetch failed');
      throw error;
    }, { method: 'PATCH' }),
    /fetch failed/u,
  );
  assert.equal(attempts, 1);
});

test('Supabase background circuit opens and later admits one half-open probe', async () => {
  let nowMs = Date.parse('2026-12-17T10:00:00.000Z');
  const policy = new SupabaseRequestPolicy({
    failureThreshold: 2,
    cooldownMs: 1_000,
    maxReadAttempts: 1,
    now: () => new Date(nowMs),
  });
  const fail = () => policy.run(async () => {
    const error = new Error('Supabase request failed (503): unavailable');
    error.status = 503;
    throw error;
  }, { method: 'GET', circuitEligible: true });
  await assert.rejects(fail(), /503/u);
  await assert.rejects(fail(), /503/u);
  await assert.rejects(fail(), SupabaseCircuitOpenError);
  nowMs += 1_001;
  assert.equal(await policy.run(async () => 'recovered', {
    method: 'GET',
    circuitEligible: true,
  }), 'recovered');
  assert.equal(policy.state().circuit_state, 'closed');
});
