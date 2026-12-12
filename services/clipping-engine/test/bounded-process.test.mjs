import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBoundedLocalProcess } from '../src/bounded-process.mjs';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';

test('bounded process captures ordinary local output', async () => {
  const result = await runBoundedLocalProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("bounded-ok")'],
    timeoutMs: 5_000,
    maximumOutputBytes: 100,
  });
  assert.equal(result.stdout, 'bounded-ok');
});

test('bounded process rejects output floods instead of retaining unbounded logs', async () => {
  await assert.rejects(() => runBoundedLocalProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(10000))'],
    timeoutMs: 5_000,
    maximumOutputBytes: 100,
  }), /output limit/u);
});

test('media lock acquisition treats a stale owner as an incident', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-stale-lock-'));
  const lockPath = join(directory, 'media.lock');
  try {
    await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, token: 'stale' }));
    assert.throws(() => acquireRuntimeResourceLock(lockPath, { rejectStale: true }), /stale owner/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
