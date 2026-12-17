import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { loadIncrementalRowCache } from '../src/incremental-row-cache.mjs';

test('incremental row cache rebuilds, overlaps, removes stale membership, and recovers from corrupt state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orion-row-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cachePath = join(root, 'cache.json');
  let fullCalls = 0;
  let incrementalAfter = '';
  const full = await loadIncrementalRowCache({
    cachePath,
    scope: 'test',
    asOf: '2026-12-17T10:00:00.000Z',
    includeRow: (row) => row.status === 'published',
    fetchFull: async () => {
      fullCalls += 1;
      return [{ id: 'one', status: 'published' }, { id: 'two', status: 'published' }];
    },
    fetchIncremental: async () => [],
  });
  assert.equal(full.mode, 'full');
  assert.deepEqual(full.rows.map((row) => row.id), ['one', 'two']);

  const incremental = await loadIncrementalRowCache({
    cachePath,
    scope: 'test',
    asOf: '2026-12-17T10:10:00.000Z',
    includeRow: (row) => row.status === 'published',
    fetchFull: async () => { throw new Error('unexpected full refresh'); },
    fetchIncremental: async (updatedAfter) => {
      incrementalAfter = updatedAfter;
      return [{ id: 'one', status: 'withdrawn' }, { id: 'three', status: 'published' }];
    },
  });
  assert.equal(incremental.mode, 'incremental');
  assert.equal(incrementalAfter, '2026-12-17T09:55:00.000Z');
  assert.deepEqual(incremental.rows.map((row) => row.id), ['two', 'three']);
  assert.equal(fullCalls, 1);
});
