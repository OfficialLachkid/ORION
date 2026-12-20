import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  YoutubeReviewCleanupError,
  cleanupYoutubeReviewTransportAfterSubmission,
} from '../src/youtube-review-cleanup.mjs';

const NOW = new Date('2026-12-20T10:00:00.000Z');
const CLEANUP = {
  enabled: true,
  trigger: 'after_destination_publication_and_submission_verified',
  platform: 'youtube_unlisted',
  publication_id: 'preview-1',
  account_key: 'rovlix-youtube',
  youtube_video_id: 'youtube-1',
  preview_url: 'https://youtube.com/shorts/youtube-1',
};
const PROFILE = {
  id: 'profile-1',
  account_key: 'rovlix-youtube',
  youtube: {
    oauth_client_secret_path: 'config/youtube/client-secret.json',
    oauth_refresh_token_env: 'YOUTUBE_ROVLIX_REFRESH_TOKEN',
  },
};

function storeWith(publication) {
  return {
    current: structuredClone(publication),
    updates: [],
    async fetchPublicationById() { return structuredClone(this.current); },
    async updatePublication(_id, patch) {
      this.updates.push(structuredClone(patch));
      this.current = { ...this.current, ...structuredClone(patch) };
      return structuredClone(this.current);
    },
  };
}

function preview(metadata = {}) {
  return {
    id: 'preview-1',
    account_key: 'rovlix-youtube',
    external_id: 'youtube-1',
    preview_url: CLEANUP.preview_url,
    visibility: 'unlisted',
    status: 'preview',
    metadata,
  };
}

function runtime() {
  return {
    runtimeConfig: { env: { YOUTUBE_ROVLIX_REFRESH_TOKEN: 'secret' } },
    publicationProfiles: [PROFILE],
    projectRoot: '/project',
    now: NOW,
  };
}

test('deletes only the exact unlisted review upload and verifies absence', async () => {
  const publicationStore = storeWith(preview());
  let fetchCount = 0;
  let deleteCount = 0;
  const result = await cleanupYoutubeReviewTransportAfterSubmission({
    cleanup: CLEANUP,
    publicationStore,
    ...runtime(),
    dependencies: {
      loadCredentials: async () => ({ clientId: 'id' }),
      fetchYoutube: async () => {
        fetchCount += 1;
        return fetchCount === 1
          ? { found: true, externalId: 'youtube-1', privacyStatus: 'unlisted' }
          : { found: false, externalId: 'youtube-1' };
      },
      deleteYoutube: async ({ externalId }) => {
        deleteCount += 1;
        assert.equal(externalId, 'youtube-1');
        return { externalId, deletedAt: NOW.toISOString() };
      },
    },
  });

  assert.equal(result.status, 'deleted_and_verified');
  assert.equal(deleteCount, 1);
  assert.equal(fetchCount, 2);
  assert.equal(publicationStore.updates.length, 2);
  assert.equal(publicationStore.current.status, 'deleted');
  assert.equal(publicationStore.current.external_id, null);
  assert.equal(publicationStore.current.metadata.deleted_preview_external_id, 'youtube-1');
  assert.equal(
    publicationStore.current.metadata.clipping_review_transport_cleanup.state,
    'deleted_and_verified',
  );
});

test('reconciles an absent upload after a durable cleanup intent without deleting again', async () => {
  const intent = {
    schema: 'orion-clipping-review-transport-cleanup.v1',
    state: 'intent_recorded',
    trigger: CLEANUP.trigger,
    publication_id: CLEANUP.publication_id,
    account_key: CLEANUP.account_key,
    youtube_video_id: CLEANUP.youtube_video_id,
    preview_url: CLEANUP.preview_url,
    intent_at: '2026-12-20T09:59:00.000Z',
    retry_without_reconciliation: false,
  };
  const publicationStore = storeWith(preview({ clipping_review_transport_cleanup: intent }));
  let deleteCount = 0;
  const result = await cleanupYoutubeReviewTransportAfterSubmission({
    cleanup: CLEANUP,
    publicationStore,
    ...runtime(),
    dependencies: {
      loadCredentials: async () => ({ clientId: 'id' }),
      fetchYoutube: async () => ({ found: false, externalId: 'youtube-1' }),
      deleteYoutube: async () => { deleteCount += 1; },
    },
  });

  assert.equal(result.status, 'deleted_and_verified');
  assert.equal(result.reconciled, true);
  assert.equal(deleteCount, 0);
  assert.equal(publicationStore.current.status, 'deleted');
});

test('refuses to delete a review upload whose visibility drifted from unlisted', async () => {
  const publicationStore = storeWith(preview());
  let deleteCount = 0;
  await assert.rejects(
    cleanupYoutubeReviewTransportAfterSubmission({
      cleanup: CLEANUP,
      publicationStore,
      ...runtime(),
      dependencies: {
        loadCredentials: async () => ({ clientId: 'id' }),
        fetchYoutube: async () => ({
          found: true,
          externalId: 'youtube-1',
          privacyStatus: 'public',
        }),
        deleteYoutube: async () => { deleteCount += 1; },
      },
    }),
    (error) => error instanceof YoutubeReviewCleanupError && /refused public visibility/u.test(error.message),
  );
  assert.equal(deleteCount, 0);
  assert.equal(publicationStore.current.external_id, 'youtube-1');
  assert.equal(
    publicationStore.current.metadata.clipping_review_transport_cleanup.state,
    'intent_recorded',
  );
});
