import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildYoutubePreviewDeleteRepairPatch,
  repairYoutubePreviewDeleteFailures,
} from '../scripts/publication/repair-youtube-preview-delete-failures.mjs';

function publication(overrides = {}) {
  return {
    id: 'publication-abc123',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    preview_url: 'https://youtube.com/shorts/already-gone',
    public_url: null,
    external_id: 'already-gone',
    metadata: {
      workflow_state: 'delete_failed',
      delete_attempted_at: '2026-09-06T14:51:58.785Z',
      deleted_preview_delete_error: 'YouTube delete failed (404): {"error":{"errors":[{"reason":"videoNotFound"}]}}',
      review_thread_id: 'thread-1',
      review_message_id: 'message-1',
    },
    ...overrides,
  };
}

test('repair patch treats stored YouTube videoNotFound evidence as deleted', () => {
  const patch = buildYoutubePreviewDeleteRepairPatch(publication(), {
    asOf: '2026-12-22T12:00:00.000Z',
  });

  assert.equal(patch.status, 'deleted');
  assert.equal(patch.external_id, null);
  assert.equal(patch.metadata.workflow_state, 'deleted');
  assert.equal(patch.metadata.deleted_preview_delete_error, '');
  assert.equal(patch.metadata.deleted_preview_already_absent, true);
  assert.equal(patch.metadata.deleted_at, '2026-09-06T14:51:58.785Z');
  assert.equal(patch.metadata.delete_reconciled_reason, 'youtube_video_not_found');
});

test('repair patch rejects unrelated deletion errors', () => {
  const row = publication({
    metadata: {
      ...publication().metadata,
      deleted_preview_delete_error: 'YouTube delete failed (403): forbidden',
    },
  });
  assert.equal(buildYoutubePreviewDeleteRepairPatch(row), null);
});

test('repair is dry-run by default and cleans Discord only when explicitly applied', async () => {
  const row = publication();
  const updateCalls = [];
  const cleanupCalls = [];
  const dependencies = {
    runtimeConfig: { env: {}, runtimePaths: {} },
    profiles: [{ platform: row.platform, account_key: row.account_key }],
    store: {
      async fetchPublicationsByIds(ids) {
        return ids.includes(row.id) ? [structuredClone(row)] : [];
      },
      async updatePublication(id, patch) {
        updateCalls.push({ id, patch });
      },
    },
    deleteDiscordMessage: async (...args) => {
      cleanupCalls.push(args);
      return { posted: true, deleted: true };
    },
  };

  const dryRun = await repairYoutubePreviewDeleteFailures({
    publicationIds: row.id,
    cleanupDiscord: true,
    asOf: '2026-12-22T12:00:00.000Z',
  }, dependencies);
  assert.equal(dryRun.repairs[0].action, 'repair_due');
  assert.equal(dryRun.repairs[0].discord_cleanup.reason, 'cleanup_due');
  assert.equal(updateCalls.length, 0);
  assert.equal(cleanupCalls.length, 0);

  const applied = await repairYoutubePreviewDeleteFailures({
    publicationIds: row.id,
    cleanupDiscord: true,
    apply: true,
    asOf: '2026-12-22T12:00:00.000Z',
  }, dependencies);
  assert.equal(applied.repairs[0].action, 'repaired');
  assert.equal(applied.repairs[0].discord_cleanup.cleaned, true);
  assert.equal(updateCalls.length, 1);
  assert.equal(cleanupCalls.length, 1);
});

test('repair normalizes an already-deleted row without a remote id', () => {
  const row = publication({
    status: 'deleted',
    external_id: null,
    metadata: {
      ...publication().metadata,
      deleted_preview_delete_error: 'Preview has no YouTube video id to delete.',
    },
  });
  const patch = buildYoutubePreviewDeleteRepairPatch(row, {
    asOf: '2026-12-22T12:00:00.000Z',
  });

  assert.equal(patch.status, 'deleted');
  assert.equal(patch.metadata.workflow_state, 'deleted');
  assert.equal(patch.metadata.delete_reconciled_reason, 'already_deleted_without_remote_id');
});
