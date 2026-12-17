import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { inspectSupabaseResourceHealth } from '../../services/lib/supabase-resource-health.mjs';

test('Supabase resource health reports an open circuit without querying Supabase', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orion-resource-health-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const ledgerDir = join(root, 'ledger');
  await mkdir(stateDir, { recursive: true });
  await mkdir(ledgerDir, { recursive: true });
  await writeFile(join(stateDir, 'request-policy-1.json'), JSON.stringify({
    updated_at: '2026-12-17T10:00:00.000Z',
    circuit_state: 'open',
    open_until: '2026-12-17T10:20:00.000Z',
    queued_requests: 2,
  }));
  await writeFile(join(ledgerDir, '2026-12-17.jsonl'), `${JSON.stringify({
    timestamp: '2026-12-17T10:05:00.000Z',
    outcome: 'network_error',
    status: 0,
    attempt: 2,
    duration_ms: 500,
    wire_bytes: 0,
  })}\n`);

  const result = await inspectSupabaseResourceHealth({
    stateDir,
    ledgerDir,
    now: new Date('2026-12-17T10:10:00.000Z'),
  });
  assert.equal(result.severity, 'critical');
  assert.equal(result.state, 'circuit_open');
  assert.equal(result.metrics.open_circuits, 1);
  assert.equal(result.metrics.retry_count, 1);
});
