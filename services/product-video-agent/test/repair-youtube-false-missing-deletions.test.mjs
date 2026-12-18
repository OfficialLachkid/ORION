import assert from 'node:assert/strict';
import test from 'node:test';

import { repairFalseMissingYoutubeDeletions } from '../scripts/publication/repair-youtube-false-missing-deletions.mjs';

test('repair verifies a public video before restoring its source and lifecycle children', async () => {
  const source = {
    id: 'publication-abc123',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'deleted',
    visibility: 'private',
    external_id: null,
    public_url: null,
    published_at: '2026-10-18T10:00:24.000Z',
    metadata: {
      workflow_state: 'deleted',
      published_state_reconciled_reason: 'youtube_video_missing',
      deleted_preview_external_id: 'youtube-1',
      deleted_preview_url: 'https://youtube.com/shorts/youtube-1',
    },
  };
  const child = {
    id: 'publication-target-abc123',
    platform: 'tiktok_video',
    account_key: 'poke-quizz-tiktok',
    status: 'published',
    external_id: 'tiktok-1',
    metadata: {
      workflow_state: 'published',
      source_publication_id: source.id,
      source_lifecycle_action_required: true,
      source_lifecycle_reason: 'source_deleted_after_delivery_started',
      source_lifecycle_alert_status: 'sent',
    },
  };
  const rows = new Map([[source.id, structuredClone(source)], [child.id, structuredClone(child)]]);
  const store = {
    async fetchPublicationsByIds(ids) {
      return ids.map((id) => structuredClone(rows.get(id))).filter(Boolean);
    },
    async updatePublication(id, patch) {
      const current = rows.get(id);
      const updated = {
        ...current,
        ...patch,
        metadata: { ...(current.metadata || {}), ...(patch.metadata || {}) },
      };
      rows.set(id, updated);
      return structuredClone(updated);
    },
    async fetchPublicationById(id) {
      return structuredClone(rows.get(id));
    },
    async request() {
      return [structuredClone(rows.get(child.id))];
    },
  };
  const profile = {
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    youtube: {
      oauth_client_secret_path: 'unused.json',
      oauth_refresh_token_env: 'YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN',
    },
  };

  const result = await repairFalseMissingYoutubeDeletions({
    publicationIds: source.id,
    channelSelector: profile.account_key,
    apply: true,
    asOf: '2026-12-18T12:00:00.000Z',
  }, {
    runtimeConfig: { env: {}, runtimePaths: {} },
    profiles: [profile],
    clientConfig: {},
    refreshToken: 'refresh-token',
    store,
    fetchYoutubeStatuses: async () => ([{
      externalId: 'youtube-1',
      found: true,
      privacyStatus: 'public',
      title: 'Still public',
      publishedAt: source.published_at,
      publicUrl: 'https://youtube.com/shorts/youtube-1',
    }]),
  });

  assert.equal(result.repairs[0].action, 'repaired');
  assert.equal(rows.get(source.id).status, 'published');
  assert.equal(rows.get(source.id).external_id, 'youtube-1');
  assert.equal(rows.get(child.id).metadata.source_lifecycle_action_required, false);
  assert.equal(rows.get(child.id).metadata.source_lifecycle_alert_status, 'resolved');
  assert.equal(result.lifecycle_results[0].action, 'source_lifecycle_restored');
});
