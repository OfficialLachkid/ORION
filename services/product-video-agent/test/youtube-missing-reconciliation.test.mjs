import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildFalseMissingYoutubeRepairPatch,
  clearMissingYoutubeObservation,
  observeMissingYoutubePublication,
} from '../src/youtube-missing-reconciliation.mjs';

test('missing YouTube observations require a separated confirmation', () => {
  const publication = {
    external_id: 'youtube-1',
    public_url: 'https://youtube.com/shorts/youtube-1',
    metadata: {},
  };
  const first = observeMissingYoutubePublication(publication, {
    asOf: '2026-12-18T10:00:00.000Z',
  });
  assert.equal(first.confirmed, false);
  assert.equal(first.changed, true);
  assert.equal(first.metadata.youtube_missing_observation_count, 1);

  const early = observeMissingYoutubePublication({ ...publication, metadata: first.metadata }, {
    asOf: '2026-12-18T10:10:00.000Z',
  });
  assert.equal(early.confirmed, false);
  assert.equal(early.changed, false);

  const confirmed = observeMissingYoutubePublication({ ...publication, metadata: first.metadata }, {
    asOf: '2026-12-18T10:15:00.000Z',
  });
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.metadata.youtube_missing_observation_count, 2);
  assert.equal(confirmed.metadata.youtube_missing_observation_state, 'confirmed');
});

test('a successful readback clears a pending missing observation', () => {
  const cleared = clearMissingYoutubeObservation({
    metadata: {
      workflow_state: 'published',
      youtube_missing_external_id: 'youtube-1',
      youtube_missing_first_observed_at: '2026-12-18T10:00:00.000Z',
      youtube_missing_observation_count: 1,
    },
  }, { asOf: '2026-12-18T10:05:00.000Z' });

  assert.equal(cleared.changed, true);
  assert.equal(cleared.metadata.workflow_state, 'published');
  assert.equal(cleared.metadata.youtube_missing_external_id, null);
  assert.equal(cleared.metadata.youtube_missing_observation_count, 0);
  assert.equal(cleared.metadata.youtube_missing_observation_state, 'cleared');
});

test('repair patch restores only a verified public false deletion', () => {
  const publication = {
    status: 'deleted',
    published_at: '2026-10-18T10:00:24.000Z',
    metadata: {
      workflow_state: 'deleted',
      published_state_reconciled_reason: 'youtube_video_missing',
      deleted_preview_external_id: 'youtube-1',
      deleted_preview_url: 'https://youtube.com/shorts/youtube-1',
    },
  };
  const patch = buildFalseMissingYoutubeRepairPatch(publication, {
    externalId: 'youtube-1',
    found: true,
    privacyStatus: 'public',
    title: 'Still public',
    publishedAt: '2026-10-18T10:00:24.000Z',
    publicUrl: 'https://youtube.com/shorts/youtube-1',
  }, { asOf: '2026-12-18T12:00:00.000Z' });

  assert.equal(patch.status, 'published');
  assert.equal(patch.external_id, 'youtube-1');
  assert.equal(patch.metadata.workflow_state, 'published');
  assert.equal(patch.metadata.published_state_reconciled_reason, 'youtube_false_missing_repaired');
});
