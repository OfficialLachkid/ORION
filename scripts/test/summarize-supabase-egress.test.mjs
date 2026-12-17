import assert from 'node:assert/strict';
import test from 'node:test';

import { summarizeSupabaseEgressRows } from '../summarize-supabase-egress.mjs';

test('Supabase egress summary groups request volume, bytes, retries, errors, and latency', () => {
  const summary = summarizeSupabaseEgressRows([
    { job: 'analytics', query_class: 'catalog', rows_returned: 10, wire_bytes: 100, duration_ms: 10, attempt: 1, status: 200 },
    { job: 'analytics', query_class: 'catalog', rows_returned: 0, wire_bytes: 20, duration_ms: 30, attempt: 2, outcome: 'network_error', status: 0 },
  ]);
  assert.equal(summary.length, 1);
  assert.deepEqual(summary[0], {
    job: 'analytics',
    query_class: 'catalog',
    requests: 2,
    rows_returned: 10,
    wire_bytes: 120,
    errors: 1,
    retries: 1,
    p50_duration_ms: 30,
    p95_duration_ms: 30,
  });
});
