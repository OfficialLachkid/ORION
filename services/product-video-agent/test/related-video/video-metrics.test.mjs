import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildVideoMetricsMap } from '../../src/related-video/video-metrics.mjs';

function makePublication(overrides = {}) {
  return {
    id: 'pub-1',
    status: 'published',
    metadata: { workflow_state: 'published' },
    ...overrides,
  };
}

test('buildVideoMetricsMap returns empty object when there are no published publications', async () => {
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async () => { throw new Error('must not call'); },
  };
  const map = await buildVideoMetricsMap(store, [
    makePublication({ id: 'pub-a', status: 'preview_uploaded', metadata: { workflow_state: 'preview_uploaded' } }),
    makePublication({ id: 'pub-b', status: 'scheduled', metadata: { workflow_state: 'scheduled' } }),
  ]);
  assert.deepEqual(map, {});
});

test('buildVideoMetricsMap returns empty object when the store lacks fetchAnalyticsSnapshotsByPublicationIds', async () => {
  const map = await buildVideoMetricsMap({}, [makePublication()]);
  assert.deepEqual(map, {});
});

test('buildVideoMetricsMap selects the metrics jsonb column (not the non-existent views column) and picks the latest snapshot', async () => {
  // Regression: selecting "views" directly hit Supabase 42703
  // undefined_column on every poke-quizz publication review because
  // views lives inside the metrics jsonb. The select now asks for
  // metrics and the loop reads row.metrics.views.
  const calls = [];
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async (ids, options) => {
      calls.push({ ids, options });
      return [
        { publication_id: 'pub-a', captured_at: '2026-01-01T00:00:00Z', metrics: { views: 100 } },
        { publication_id: 'pub-a', captured_at: '2026-02-01T00:00:00Z', metrics: { views: 500 } }, // latest
        { publication_id: 'pub-b', captured_at: '2026-02-01T00:00:00Z', metrics: { views: 200 } }, // latest
        { publication_id: 'pub-b', captured_at: '2026-01-15T00:00:00Z', metrics: { views: 150 } },
      ];
    },
  };
  const map = await buildVideoMetricsMap(store, [
    makePublication({ id: 'pub-a' }),
    makePublication({ id: 'pub-b' }),
  ]);
  assert.deepEqual(map, {
    'pub-a': { views: 500 },
    'pub-b': { views: 200 },
  });
  assert.equal(calls.length, 1, 'single batched fetch, not one per publication');
  assert.deepEqual(calls[0].ids.sort(), ['pub-a', 'pub-b']);
  assert.equal(calls[0].options.select, 'publication_id,captured_at,metrics');
});

test('buildVideoMetricsMap filters out malformed rows (missing publication_id, negative or non-numeric views)', async () => {
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async () => [
      { publication_id: 'pub-a', captured_at: '2026-02-01T00:00:00Z', metrics: { views: 500 } },
      { publication_id: '', captured_at: '2026-02-01T00:00:00Z', metrics: { views: 999 } },      // dropped: no id
      { publication_id: 'pub-b', captured_at: '2026-02-01T00:00:00Z', metrics: { views: -1 } },  // dropped: negative views
      { publication_id: 'pub-c', captured_at: '2026-02-01T00:00:00Z', metrics: { views: 'NaN' } }, // dropped: non-numeric
    ],
  };
  const map = await buildVideoMetricsMap(store, [
    makePublication({ id: 'pub-a' }),
    makePublication({ id: 'pub-b' }),
    makePublication({ id: 'pub-c' }),
  ]);
  assert.deepEqual(map, { 'pub-a': { views: 500 } });
});

test('buildVideoMetricsMap still accepts the legacy flat row.views shape for callers that have not migrated yet', async () => {
  // A defensive back-compat path: if any test fixture or legacy path
  // still emits row.views directly, it must still work.
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async () => [
      { publication_id: 'pub-legacy', captured_at: '2026-02-01T00:00:00Z', views: 77 },
    ],
  };
  const map = await buildVideoMetricsMap(store, [makePublication({ id: 'pub-legacy' })]);
  assert.deepEqual(map, { 'pub-legacy': { views: 77 } });
});

test('buildVideoMetricsMap swallows a fetch error and returns {} (graceful degradation)', async () => {
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async () => { throw new Error('supabase 503'); },
  };
  const map = await buildVideoMetricsMap(store, [makePublication({ id: 'pub-a' })]);
  // An analytics outage must not block the related-video planning path.
  assert.deepEqual(map, {});
});

test('buildVideoMetricsMap considers a row published when metadata.workflow_state=published even if status differs', async () => {
  // Older rows carry the workflow state only in metadata; the top-level
  // status column may lag or be blank.
  let fetchedIds = null;
  const store = {
    fetchAnalyticsSnapshotsByPublicationIds: async (ids) => {
      fetchedIds = ids;
      return [{ publication_id: 'pub-legacy', captured_at: '2026-02-01Z', views: 42 }];
    },
  };
  const map = await buildVideoMetricsMap(store, [
    { id: 'pub-legacy', status: '', metadata: { workflow_state: 'published' } },
  ]);
  assert.deepEqual(fetchedIds, ['pub-legacy']);
  assert.deepEqual(map, { 'pub-legacy': { views: 42 } });
});

test('buildVideoMetricsMap reuses its durable cache and fetches only incremental analytics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-related-video-metrics-'));
  const cachePath = join(directory, 'metrics.json');
  const calls = [];
  const store = {
    async fetchAnalyticsSnapshotsByPublicationIds(ids, options) {
      calls.push({ ids, options });
      if (options.capturedAfter) return [];
      return [{
        publication_id: 'pub-cache',
        captured_at: '2026-12-20T08:00:00.000Z',
        metrics: { views: 321 },
      }];
    },
  };

  try {
    const first = await buildVideoMetricsMap(store, [makePublication({ id: 'pub-cache' })], {
      cachePath,
      scope: 'youtube_shorts:poke-quizz-youtube',
      asOf: '2026-12-20T09:00:00.000Z',
    });
    const second = await buildVideoMetricsMap(store, [makePublication({ id: 'pub-cache' })], {
      cachePath,
      scope: 'youtube_shorts:poke-quizz-youtube',
      asOf: '2026-12-20T10:00:00.000Z',
    });

    assert.deepEqual(first, { 'pub-cache': { views: 321 } });
    assert.deepEqual(second, first);
    assert.equal(calls.length, 2);
    assert.equal(Boolean(calls[1].options.capturedAfter), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
