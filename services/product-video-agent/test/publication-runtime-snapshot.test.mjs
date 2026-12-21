import assert from 'node:assert/strict';
import test from 'node:test';

import {
  hydratePublication,
  hydratePublications,
  needsFailureAlertHydration,
  needsLifecycleAlertHydration,
  normalizeRuntimePublication,
} from '../src/publication-runtime-snapshot.mjs';

test('normalizeRuntimePublication reconstructs compact operational metadata', () => {
  const publication = normalizeRuntimePublication({
    id: 'publication-1',
    status: 'publishing',
    workflow_state: 'publishing',
    next_status_poll_at: '2026-11-13T12:15:00.000Z',
    source_lifecycle_action_required: true,
    source_instagram_publication_id: 'publication-reel-1',
    instagram_media_id: 'instagram-media-1',
    source_lifecycle_alert_status: 'pending',
    publication_failure_alert_required: false,
    instagram_auto_comment: { status: 'pending' },
  });

  assert.equal(publication._metadata_complete, false);
  assert.equal(publication.metadata.workflow_state, 'publishing');
  assert.equal(publication.metadata.next_status_poll_at, '2026-11-13T12:15:00.000Z');
  assert.equal(publication.metadata.source_lifecycle_action_required, true);
  assert.equal(publication.metadata.source_instagram_publication_id, 'publication-reel-1');
  assert.equal(publication.metadata.instagram_media_id, 'instagram-media-1');
  assert.deepEqual(publication.metadata.instagram_auto_comment, { status: 'pending' });
  assert.equal(needsLifecycleAlertHydration(publication), true);
  assert.equal(needsFailureAlertHydration(publication), false);
});

test('hydratePublication fetches only compact candidates and preserves complete rows', async () => {
  const fetchedIds = [];
  const store = {
    async fetchPublicationById(id) {
      fetchedIds.push(id);
      return { id, metadata: { workflow_state: 'scheduled', complete: true } };
    },
  };
  const compact = normalizeRuntimePublication({
    id: 'publication-compact',
    workflow_state: 'scheduled',
  });
  const complete = { id: 'publication-complete', metadata: { workflow_state: 'scheduled' } };

  assert.equal((await hydratePublication(store, compact)).metadata.complete, true);
  assert.equal(await hydratePublication(store, complete), complete);
  assert.deepEqual(fetchedIds, ['publication-compact']);
});

test('normalizeRuntimePublication reconstructs an Instagram comment candidate status', () => {
  const publication = normalizeRuntimePublication({
    id: 'publication-instagram-comment',
    status: 'published',
    workflow_state: 'published',
    instagram_auto_comment_status: 'uncertain',
  });

  assert.deepEqual(publication.metadata.instagram_auto_comment, { status: 'uncertain' });
});

test('normalizeRuntimePublication preserves retry-safe YouTube comment and Discord receipt state', () => {
  const publication = normalizeRuntimePublication({
    id: 'publication-comment-state',
    youtube_auto_comment_status: 'pending',
    youtube_auto_comment_reason: 'transient_api_error',
    youtube_auto_comment_attempt_count: 2,
    youtube_auto_comment_max_attempts: 3,
    youtube_auto_comment_pending_since: '2026-12-20T08:00:00.000Z',
    youtube_auto_comment_last_attempted_at: '2026-12-21T08:00:00.000Z',
    youtube_auto_comment_last_error: 'backend unavailable',
    youtube_auto_comment_variant_id: 'default-score',
    youtube_auto_comment_text: 'How many did you get right?',
    youtube_auto_comment_video_id: 'yt-1',
    discord_review_payload_sha256: 'abc123',
    discord_review_thread_id: 'thread-1',
    discord_review_message_id: 'message-1',
    discord_review_synced_at: '2026-12-21T08:00:00.000Z',
    discord_review_verified_at: '2026-12-21T08:05:00.000Z',
  });

  assert.equal(publication.metadata.youtube_auto_comment.attempt_count, 2);
  assert.equal(publication.metadata.youtube_auto_comment.pending_since, '2026-12-20T08:00:00.000Z');
  assert.equal(publication.metadata.youtube_auto_comment.last_error, 'backend unavailable');
  assert.equal(publication.metadata.discord_review_sync.payload_sha256, 'abc123');
  assert.equal(publication.metadata.discord_review_sync.message_id, 'message-1');
});

test('hydratePublications batch-fetches only selected compact rows once', async () => {
  const calls = [];
  const store = {
    async fetchPublicationsByIds(ids, options) {
      calls.push({ ids, options });
      return ids.map((id) => ({ id, metadata: { complete: true } }));
    },
  };
  const rows = [
    normalizeRuntimePublication({ id: 'compact-1', workflow_state: 'scheduled' }),
    { id: 'complete-1', metadata: { complete: true } },
    normalizeRuntimePublication({ id: 'compact-2', workflow_state: 'scheduled' }),
  ];

  const hydrated = await hydratePublications(store, rows);
  assert.deepEqual(calls[0].ids, ['compact-1', 'compact-2']);
  assert.equal(calls.length, 1);
  assert.equal(hydrated[0].metadata.complete, true);
  assert.equal(hydrated[1], rows[1]);
  assert.equal(hydrated[2].metadata.complete, true);
});
