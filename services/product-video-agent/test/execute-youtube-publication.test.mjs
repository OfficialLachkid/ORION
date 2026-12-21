import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { normalizePublicationChannelProfile } from '../src/publication-channels.mjs';
import { buildStoredSocialPublicationApproval } from '../src/social-publication-targets.mjs';

const originalArgv1 = process.argv[1];
process.argv[1] = '';
const {
  blockMissingPreviewPublication,
  isMissingPreviewRenderError,
  reconcilePreviewPublications,
  reconcilePublishedPublications,
  reconcileScheduledAdditionalPlatformTargets,
  reconcileScheduledPublications,
  selectFastScheduledReconciliationCandidates,
  selectPublishedReconciliationCandidates,
  timestampsRepresentSameInstant,
  refreshPlannedRelatedVideo,
  refreshRelatedVideoAssignments,
} = await import('../scripts/execute-youtube-publication.mjs');
process.argv[1] = originalArgv1;

const channelProfile = normalizePublicationChannelProfile({
  id: 'video-channel-poke-quizz-youtube',
  name: 'Poke Quizz',
  niche: 'pokemon_quiz',
  content_lane: 'poke-quizz',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  timezone: 'Europe/Amsterdam',
  schedule_slots: [
    { hour: 8, minute: 0 },
    { hour: 12, minute: 0 },
    { hour: 14, minute: 0 },
  ],
  workflow: {
    preview_visibility: 'unlisted',
    publish_visibility: 'public',
    require_preview_approval: true,
    require_publish_approval: true,
    delete_preview_on_reject: true,
  },
  youtube: {
    channel_id: 'UC-POKE-QUIZZ',
    default_category_id: '24',
    oauth_client_secret_path: 'config/youtube/client-secret.json',
    oauth_refresh_token_env: 'YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN',
  },
  metadata: {
    related_video: {
      enabled: true,
      provider: 'youtube_studio',
      browser: 'chrome',
      profile_dir: '/tmp/test-playwright-profile',
      session_name: 'yt-related-poke-quizz-test',
    },
  },
});

function createStore(initialPublication, videoRow = null) {
  let currentPublication = structuredClone(initialPublication);
  const updateCalls = [];
  return {
    updateCalls,
    async updatePublication(id, patch) {
      assert.equal(id, currentPublication.id);
      currentPublication = {
        ...currentPublication,
        ...patch,
        metadata: {
          ...(currentPublication.metadata || {}),
          ...(patch.metadata || {}),
        },
      };
      updateCalls.push({ id, patch: structuredClone(patch) });
      return structuredClone(currentPublication);
    },
    async fetchVideoById() {
      return videoRow ? structuredClone(videoRow) : null;
    },
    current() {
      return structuredClone(currentPublication);
    },
  };
}

test('future scheduling idempotently reconciles targets from the stored shared approval', async () => {
  const approval = {
    approvedAt: '2026-10-12T10:00:00.000Z',
    approvedBy: 'operator',
    approvedById: 'operator-1',
    reviewTaskId: 'review-1',
    tiktokDirectPost: { accountKey: 'poke-quizz-tiktok' },
    instagramReels: [],
  };
  const publication = {
    id: 'publication-delayed-targets',
    video_id: 'video-delayed-targets',
    status: 'scheduled',
    scheduled_for: '2026-10-13T09:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      social_publication_approval: buildStoredSocialPublicationApproval(approval),
    },
  };
  const store = createStore(publication);
  const calls = [];

  const result = await reconcileScheduledAdditionalPlatformTargets({
    store,
    publication,
    videoRow: { id: publication.video_id },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-10-12T12:00:00.000Z',
  }, {
    upsertAdditionalPlatformPublicationTargets: async (options) => {
      calls.push(options);
      return [{ publication_id: 'publication-target-tiktok', preserved: true }];
    },
  });

  assert.equal(result.action, 'social_targets_reconciled');
  assert.equal(result.migrated_legacy_approval, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].scheduledFor, '2026-10-13T09:00:00.000Z');
  assert.equal(calls[0].approval.reviewTaskId, 'review-1');
  assert.equal(store.updateCalls.length, 0);
});

test('future scheduling migrates a legacy failed-slot approval without backfilling past posts', async () => {
  const publication = {
    id: 'publication-legacy-delayed-targets',
    video_id: 'video-legacy-delayed-targets',
    status: 'approved',
    scheduled_for: '2026-10-13T09:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      publish_attempted_at: '2026-10-11T02:00:00.000Z',
      review_task_id: 'legacy-review-1',
    },
  };
  const store = createStore(publication);
  const calls = [];
  const buildCalls = [];

  const result = await reconcileScheduledAdditionalPlatformTargets({
    store,
    publication,
    videoRow: { id: publication.video_id },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-10-12T12:00:00.000Z',
  }, {
    buildPublicationReviewTaskAndPayload: async (options) => {
      buildCalls.push(options);
      return {
        reviewTask: {
          task_id: 'rebuilt-review-1',
          poke_quizz_publication_review: {
            tiktokDirectPost: { accountKey: 'poke-quizz-tiktok' },
            instagramReels: [{ accountKey: 'poke-quizzz-instagram' }],
          },
        },
      };
    },
    upsertAdditionalPlatformPublicationTargets: async (options) => {
      calls.push(options);
      return [{ publication_id: 'publication-target-tiktok', preserved: false }];
    },
  });

  assert.equal(result.action, 'social_targets_reconciled');
  assert.equal(result.migrated_legacy_approval, true);
  assert.equal(buildCalls.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].approval.reviewTaskId, 'legacy-review-1');
  assert.equal(store.updateCalls.length, 1);
  assert.equal(
    store.current().metadata.social_publication_approval.version,
    'social-publication-approval.v1',
  );

  const pastResult = await reconcileScheduledAdditionalPlatformTargets({
    store,
    publication: {
      ...publication,
      scheduled_for: '2026-10-12T10:00:00.000Z',
    },
    videoRow: { id: publication.video_id },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-10-12T12:00:00.000Z',
  }, {
    upsertAdditionalPlatformPublicationTargets: async () => {
      throw new Error('past publications must not be backfilled');
    },
  });
  assert.equal(pastResult.reason, 'not_future_scheduled');
});

test('missing preview renders are marked blocked so they are not retried', async () => {
  const publication = {
    id: 'pub-missing-render',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    metadata: {
      workflow_state: 'preview_upload_pending',
      render_path: '/Volumes/T7/missing-preview.mp4',
    },
  };
  const store = createStore(publication);
  const error = Object.assign(new Error('render file missing'), {
    code: 'ENOENT',
    path: '/Volumes/T7/missing-preview.mp4',
  });

  assert.equal(isMissingPreviewRenderError(error), true);
  assert.equal(isMissingPreviewRenderError(new Error('network failed')), false);

  const blocked = await blockMissingPreviewPublication({
    store,
    runtimeConfig: { env: {} },
    publication,
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    renderPath: publication.metadata.render_path,
    error,
    blockedAt: '2026-09-28T12:05:00.000Z',
  });

  assert.equal(store.current().status, 'blocked');
  assert.equal(store.current().metadata.workflow_state, 'blocked');
  assert.equal(store.current().metadata.preview_upload_blocked_reason, 'render_file_missing');
  assert.equal(store.current().metadata.preview_upload_blocked_at, '2026-09-28T12:05:00.000Z');
  assert.equal(store.current().metadata.preview_upload_missing_render_path, '/Volumes/T7/missing-preview.mp4');
  assert.deepEqual(blocked.result, {
    publication_id: 'pub-missing-render',
    action: 'preview_upload_blocked',
    workflow_state: 'blocked',
    reason: 'render_file_missing',
    render_path: '/Volumes/T7/missing-preview.mp4',
  });
});

test('state persistence hydrates compact rows before merging metadata', async () => {
  const compactPublication = {
    id: 'pub-compact-metadata',
    video_id: 'video-compact-metadata',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    metadata: { workflow_state: 'preview_upload_pending' },
    _metadata_complete: false,
  };
  const fullPublication = {
    ...compactPublication,
    metadata: {
      workflow_state: 'preview_upload_pending',
      render_path: '/Volumes/T7/render.mp4',
      durable_review_receipt: { id: 'receipt-1' },
    },
  };
  delete fullPublication._metadata_complete;
  let persistedPatch = null;
  const store = {
    async fetchPublicationById(id) {
      assert.equal(id, compactPublication.id);
      return structuredClone(fullPublication);
    },
    async updatePublication(id, patch) {
      assert.equal(id, compactPublication.id);
      persistedPatch = structuredClone(patch);
      return { ...fullPublication, ...patch };
    },
    async fetchVideoById() {
      return null;
    },
  };

  await blockMissingPreviewPublication({
    store,
    runtimeConfig: { env: {} },
    publication: compactPublication,
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    renderPath: '/Volumes/T7/render.mp4',
    error: Object.assign(new Error('render missing'), { code: 'ENOENT' }),
    blockedAt: '2026-10-29T12:00:00.000Z',
  });

  assert.deepEqual(persistedPatch.metadata.durable_review_receipt, { id: 'receipt-1' });
  assert.equal(persistedPatch.metadata.workflow_state, 'blocked');
});

test('scheduled queue reconciliation confirms a missing YouTube video before deletion', async () => {
  const publication = {
    id: 'pub-missing',
    video_id: 'video-1',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-missing',
    preview_url: 'https://youtube.com/shorts/yt-missing',
    scheduled_for: '2026-08-03T06:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['water', 'fire'],
    },
  };
  const store = createStore(publication);

  const first = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-02T12:00:00.000Z',
    fetchYoutubeStatus: async () => ({ found: false }),
  });

  assert.equal(store.current().status, 'scheduled');
  assert.equal(store.current().external_id, 'yt-missing');
  assert.equal(store.current().metadata.youtube_missing_observation_count, 1);
  assert.equal(first.results[0].reason, 'youtube_video_missing_confirmation_pending');

  const reconciled = await reconcileScheduledPublications({
    publications: [store.current()],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-02T12:15:00.000Z',
    fetchYoutubeStatus: async () => ({ found: false }),
  });

  assert.equal(store.updateCalls.length, 2);
  assert.equal(store.current().status, 'deleted');
  assert.equal(store.current().external_id, null);
  assert.equal(store.current().scheduled_for, null);
  assert.equal(store.current().metadata.workflow_state, 'deleted');
  assert.equal(store.current().metadata.schedule_reconciled_reason, 'youtube_video_missing');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-missing',
      action: 'queue_reconcile',
      workflow_state: 'deleted',
      reason: 'youtube_video_missing',
    },
  ]);
});

test('scheduled queue reconciliation returns hidden previews to preview_approved so slots can refill', async () => {
  const publication = {
    id: 'pub-unscheduled',
    video_id: 'video-2',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-unscheduled',
    preview_url: 'https://youtube.com/shorts/yt-unscheduled',
    scheduled_for: '2026-08-03T10:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['electric', 'ghost'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-02T12:00:00.000Z',
    fetchYoutubeStatus: async () => ({
      found: true,
      privacyStatus: 'private',
      publishAt: '',
    }),
  });

  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.current().status, 'approved');
  assert.equal(store.current().scheduled_for, null);
  assert.equal(store.current().metadata.workflow_state, 'preview_approved');
  assert.equal(store.current().metadata.schedule_reconciled_reason, 'youtube_publish_time_missing');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-unscheduled',
      action: 'queue_reconcile',
      workflow_state: 'preview_approved',
      reason: 'youtube_publish_time_missing',
    },
  ]);
});

test('scheduled queue reconciliation keeps just-due private videos scheduled during publish grace', async () => {
  const publication = {
    id: 'pub-grace',
    video_id: 'video-3',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-grace',
    preview_url: 'https://youtube.com/shorts/yt-grace',
    scheduled_for: '2026-08-03T06:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['bug', 'poison'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T06:10:00.000Z',
    fetchYoutubeStatus: async () => ({
      found: true,
      privacyStatus: 'private',
      publishAt: '',
    }),
  });

  assert.equal(store.updateCalls.length, 0);
  assert.equal(store.current().status, 'scheduled');
  assert.equal(store.current().scheduled_for, '2026-08-03T06:00:00.000Z');
  assert.equal(store.current().metadata.workflow_state, 'scheduled');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-grace',
      action: 'queue_reconcile',
      workflow_state: 'scheduled',
      scheduled_for: '2026-08-03T06:00:00.000Z',
      reason: 'awaiting_youtube_publish_grace',
    },
  ]);
});

test('scheduled queue reconciliation marks overdue public videos as published', async () => {
  const publication = {
    id: 'pub-live',
    video_id: 'video-4',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-live',
    preview_url: 'https://youtube.com/shorts/yt-live',
    scheduled_for: '2026-08-03T06:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['bug', 'poison'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T06:05:00.000Z',
    fetchYoutubeStatus: async () => ({
      found: true,
      privacyStatus: 'public',
      publicUrl: 'https://youtube.com/shorts/yt-live',
      publishedAt: '2026-08-03T06:00:20.000Z',
      title: 'Bug/Poison Type Quiz - Can You Guess?',
    }),
  });

  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.current().status, 'published');
  assert.equal(store.current().visibility, 'public');
  assert.equal(store.current().metadata.workflow_state, 'published');
  assert.equal(store.current().published_at, '2026-08-03T06:00:20.000Z');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-live',
      action: 'queue_reconcile',
      workflow_state: 'published',
      reason: 'already_public',
    },
  ]);
});

test('preview reconciliation marks manually published previews as published', async () => {
  const publication = {
    id: 'pub-preview-live',
    video_id: 'video-4a',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    visibility: 'unlisted',
    external_id: 'yt-preview-live',
    preview_url: 'https://youtube.com/shorts/yt-preview-live',
    scheduled_for: null,
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['fairy', 'steel'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcilePreviewPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-04T10:00:00.000Z',
    fetchYoutubeStatuses: async () => ([
      {
        externalId: 'yt-preview-live',
        found: true,
        privacyStatus: 'public',
        publicUrl: 'https://youtube.com/shorts/yt-preview-live',
        publishedAt: '2026-08-04T09:58:00.000Z',
        title: 'Fairy/Steel Pokemon Quiz - Beat the Timer',
      },
    ]),
  });

  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.current().status, 'published');
  assert.equal(store.current().visibility, 'public');
  assert.equal(store.current().metadata.workflow_state, 'published');
  assert.equal(store.current().metadata.preview_state_reconciled_reason, 'preview_made_public');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-preview-live',
      action: 'preview_reconcile',
      workflow_state: 'published',
      reason: 'preview_made_public',
    },
  ]);
});

test('preview reconciliation marks manually scheduled previews as scheduled', async () => {
  const publication = {
    id: 'pub-preview-scheduled',
    video_id: 'video-4b',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    visibility: 'unlisted',
    external_id: 'yt-preview-scheduled',
    preview_url: 'https://youtube.com/shorts/yt-preview-scheduled',
    scheduled_for: null,
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['rock', 'ground'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcilePreviewPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-04T10:05:00.000Z',
    fetchYoutubeStatuses: async () => ([
      {
        externalId: 'yt-preview-scheduled',
        found: true,
        privacyStatus: 'private',
        publishAt: '2026-08-05T10:00:00.000Z',
        publicUrl: 'https://youtube.com/shorts/yt-preview-scheduled',
      },
    ]),
  });

  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.current().status, 'scheduled');
  assert.equal(store.current().scheduled_for, '2026-08-05T10:00:00.000Z');
  assert.equal(store.current().metadata.workflow_state, 'scheduled');
  assert.equal(store.current().metadata.preview_state_reconciled_reason, 'preview_scheduled_on_youtube');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-preview-scheduled',
      action: 'preview_reconcile',
      workflow_state: 'scheduled',
      scheduled_for: '2026-08-05T10:00:00.000Z',
      reason: 'preview_scheduled_on_youtube',
    },
  ]);
});

test('published queue reconciliation marks manually hidden videos as withdrawn', async () => {
  const publication = {
    id: 'pub-withdrawn',
    video_id: 'video-5',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    visibility: 'public',
    external_id: 'yt-withdrawn',
    preview_url: 'https://youtube.com/shorts/yt-withdrawn',
    public_url: 'https://youtube.com/shorts/yt-withdrawn',
    published_at: '2026-08-02T12:00:00.000Z',
    metadata: {
      workflow_state: 'published',
      type_pair: ['ground', 'bug'],
    },
  };
  const store = createStore(publication);

  const reconciled = await reconcilePublishedPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T10:00:00.000Z',
    fetchYoutubeStatuses: async () => ([
      {
        externalId: 'yt-withdrawn',
        found: true,
        privacyStatus: 'private',
        publishAt: null,
        publishedAt: '2026-08-02T12:00:00.000Z',
        title: 'Ground/Bug Type Quiz - Can You Guess?',
        publicUrl: 'https://youtube.com/shorts/yt-withdrawn',
      },
    ]),
  });

  assert.equal(store.updateCalls.length, 1);
  assert.equal(store.current().status, 'withdrawn');
  assert.equal(store.current().visibility, 'private');
  assert.equal(store.current().metadata.workflow_state, 'withdrawn');
  assert.equal(store.current().metadata.withdrawn_preview_visibility, 'private');
  assert.equal(store.current().metadata.published_state_reconciled_reason, 'youtube_visibility_private');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-withdrawn',
      action: 'published_reconcile',
      workflow_state: 'withdrawn',
      reason: 'youtube_visibility_private',
    },
  ]);
});

test('published queue reconciliation confirms a missing video before deletion', async () => {
  const publication = {
    id: 'pub-deleted',
    video_id: 'video-6',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    visibility: 'public',
    external_id: 'yt-deleted',
    preview_url: 'https://youtube.com/shorts/yt-deleted',
    public_url: 'https://youtube.com/shorts/yt-deleted',
    published_at: '2026-08-02T12:00:00.000Z',
    metadata: {
      workflow_state: 'published',
      type_pair: ['ground', 'bug'],
    },
  };
  const store = createStore(publication);

  const missingStatus = {
    externalId: 'yt-deleted',
    found: false,
    privacyStatus: '',
    publishAt: null,
    publishedAt: null,
    title: '',
    publicUrl: 'https://youtube.com/shorts/yt-deleted',
  };
  const first = await reconcilePublishedPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T10:05:00.000Z',
    fetchYoutubeStatuses: async () => ([missingStatus]),
  });

  assert.equal(store.current().status, 'published');
  assert.equal(store.current().external_id, 'yt-deleted');
  assert.equal(store.current().metadata.youtube_missing_observation_count, 1);
  assert.equal(first.results[0].reason, 'youtube_video_missing_confirmation_pending');

  const reconciled = await reconcilePublishedPublications({
    publications: [store.current()],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T10:20:00.000Z',
    fetchYoutubeStatuses: async () => ([missingStatus]),
  });

  assert.equal(store.updateCalls.length, 2);
  assert.equal(store.current().status, 'deleted');
  assert.equal(store.current().external_id, null);
  assert.equal(store.current().metadata.workflow_state, 'deleted');
  assert.equal(store.current().metadata.deleted_preview_url, 'https://youtube.com/shorts/yt-deleted');
  assert.equal(store.current().metadata.published_state_reconciled_reason, 'youtube_video_missing');
  assert.deepEqual(reconciled.results, [
    {
      publication_id: 'pub-deleted',
      action: 'published_reconcile',
      workflow_state: 'deleted',
      reason: 'youtube_video_missing',
    },
  ]);
});

test('published queue reconciliation clears a transient missing observation after readback', async () => {
  const publication = {
    id: 'pub-transient-missing',
    video_id: 'video-transient',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    visibility: 'public',
    external_id: 'yt-transient',
    public_url: 'https://youtube.com/shorts/yt-transient',
    published_at: '2026-08-02T12:00:00.000Z',
    metadata: { workflow_state: 'published' },
  };
  const store = createStore(publication);
  await reconcilePublishedPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T10:00:00.000Z',
    fetchYoutubeStatuses: async () => ([{ externalId: 'yt-transient', found: false }]),
  });
  await reconcilePublishedPublications({
    publications: [store.current()],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: {},
    refreshToken: 'refresh-token',
    asOf: '2026-08-03T10:10:00.000Z',
    fetchYoutubeStatuses: async () => ([{
      externalId: 'yt-transient',
      found: true,
      privacyStatus: 'public',
      publishedAt: publication.published_at,
      title: 'Still public',
      publicUrl: publication.public_url,
    }]),
  });

  assert.equal(store.current().status, 'published');
  assert.equal(store.current().external_id, 'yt-transient');
  assert.equal(store.current().metadata.youtube_missing_observation_count, 0);
  assert.equal(store.current().metadata.youtube_missing_observation_state, 'cleared');
});

test('schedule-time related-video planning reuses one context and skips an unchanged write', async () => {
  let publication = {
    id: 'pub-review',
    video_id: 'video-review',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    external_id: 'yt-review',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['fire', 'water'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const publishedCandidate = {
    id: 'pub-bug-ground',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-bug-ground',
    public_url: 'https://youtube.com/shorts/yt-bug-ground',
    published_at: '2026-08-04T08:00:00.000Z',
    title: 'Guess the Pokemon: Bug / Ground',
    metadata: {
      workflow_state: 'published',
      type_pair: ['bug', 'ground'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const planningContext = {
    publications: [publication, publishedCandidate],
    videoMetrics: {},
  };
  let writeCalls = 0;
  const store = {
    async fetchPublicationsByChannel() {
      throw new Error('shared planning context should prevent a channel reload');
    },
    async fetchAnalyticsSnapshotsByPublicationIds() {
      throw new Error('shared planning context should prevent an analytics reload');
    },
    async updatePublication(id, patch, options) {
      assert.equal(id, publication.id);
      assert.equal(options.returnRepresentation, false);
      assert.equal(options.queryClass, 'youtube_related_video_plan_update');
      if (JSON.stringify(publication.metadata) === JSON.stringify(patch.metadata)) return publication;
      writeCalls += 1;
      publication = { ...publication, ...patch };
      return publication;
    },
  };

  publication = await refreshPlannedRelatedVideo({
    store,
    publication,
    videoRow: { id: 'video-review' },
    channelProfile,
    asOf: '2026-08-05T10:00:00.000Z',
    planningContext,
  });
  publication = await refreshPlannedRelatedVideo({
    store,
    publication,
    videoRow: { id: 'video-review' },
    channelProfile,
    asOf: '2026-08-05T10:00:00.000Z',
    planningContext,
  });

  assert.equal(writeCalls, 1);
  assert.equal(publication.metadata.related_video.target_publication_id, publishedCandidate.id);
  assert.equal(planningContext.publications.find((row) => row.id === publication.id).metadata.related_video.selection_status, 'planned');
});

test('related-video refresh backfills planned metadata for existing preview rows', async () => {
  const publication = {
    id: 'pub-review',
    video_id: 'video-review',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    visibility: 'unlisted',
    preview_url: 'https://youtube.com/shorts/yt-review',
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['fire', 'water'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const publishedCandidate = {
    id: 'pub-bug-ground',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-bug-ground',
    public_url: 'https://youtube.com/shorts/yt-bug-ground',
    published_at: '2026-08-04T08:00:00.000Z',
    title: 'Guess the Pokemon: Bug / Ground',
    metadata: {
      workflow_state: 'published',
      type_pair: ['bug', 'ground'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const store = createStore(publication);

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication, publishedCandidate],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-05T10:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
  });

  assert.equal(store.current().metadata.related_video.selection_status, 'planned');
  assert.equal(store.current().metadata.related_video.target_publication_id, 'pub-bug-ground');
  assert.deepEqual(refreshed.results, [
    {
      publication_id: 'pub-review',
      action: 'related_video_refresh',
      workflow_state: 'preview_uploaded',
      related_video_selection_status: 'planned',
      related_video_target_publication_id: 'pub-bug-ground',
      related_video_capability_status: 'pending',
      related_video_apply_status: 'pending',
    },
  ]);
});

test('related-video refresh applies preview_uploaded rows that already carry an external_id', async () => {
  // Preview rows with an external_id have already been uploaded to YouTube as
  // private — the video exists in Studio, so the related-video setting can be
  // pushed there without waiting for the publication to hit `scheduled` state.
  // Safe because the schedule-time flow re-plans and re-applies anyway, so a
  // preview-time apply can only ever be overwritten by a later, better pick.
  const publication = {
    id: 'pub-preview-with-external',
    video_id: 'video-preview-with-external',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'approved',
    visibility: 'unlisted',
    external_id: 'yt-preview-live',
    preview_url: 'https://youtube.com/shorts/yt-preview-live',
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['electric', 'ghost'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const publishedCandidate = {
    id: 'pub-fighting-water',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-related',
    public_url: 'https://youtube.com/shorts/yt-related',
    published_at: '2026-08-04T08:00:00.000Z',
    title: 'Guess the Pokemon: Fighting / Water',
    metadata: {
      workflow_state: 'published',
      type_pair: ['fighting', 'water'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const store = createStore(publication);

  const applyCalls = [];
  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication, publishedCandidate],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-05T10:10:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async (args) => {
      applyCalls.push(args);
      return {
        capability: { status: 'configured' },
        applyStatus: 'applied',
        appliedAt: '2026-08-05T10:10:00.000Z',
        lastAttemptedAt: '2026-08-05T10:10:00.000Z',
        lastError: '',
        studioEditUrl: 'https://studio.youtube.com/video/yt-preview-live/edit?hl=en',
      };
    },
  });

  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].publication.id, 'pub-preview-with-external');
  assert.equal(store.current().metadata.related_video.apply_status, 'applied');
  assert.equal(store.current().metadata.related_video.capability_status, 'configured');
  assert.deepEqual(refreshed.results, [
    {
      publication_id: 'pub-preview-with-external',
      action: 'related_video_refresh',
      workflow_state: 'preview_uploaded',
      related_video_selection_status: 'planned',
      related_video_target_publication_id: 'pub-fighting-water',
      related_video_capability_status: 'configured',
      related_video_apply_status: 'applied',
    },
  ]);
});

test('related-video refresh reapplies scheduled rows through the automation hook', async () => {
  const publication = {
    id: 'pub-scheduled-related',
    video_id: 'video-scheduled-related',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-current',
    scheduled_for: '2026-08-06T06:00:00.000Z',
    preview_url: 'https://youtube.com/shorts/yt-current',
    metadata: {
      workflow_state: 'scheduled',
      type_pair: ['electric', 'ghost'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const publishedCandidate = {
    id: 'pub-fighting-water',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-related',
    public_url: 'https://youtube.com/shorts/yt-related',
    published_at: '2026-08-04T08:00:00.000Z',
    title: 'Guess the Pokemon: Fighting / Water',
    metadata: {
      workflow_state: 'published',
      type_pair: ['fighting', 'water'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const store = createStore(publication);

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication, publishedCandidate],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-05T10:05:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async () => ({
      capability: { status: 'configured' },
      applyStatus: 'applied',
      appliedAt: '2026-08-05T10:05:00.000Z',
      lastAttemptedAt: '2026-08-05T10:05:00.000Z',
      lastError: '',
      studioEditUrl: 'https://studio.youtube.com/video/yt-current/edit',
    }),
  });

  assert.equal(store.current().metadata.related_video.target_publication_id, 'pub-fighting-water');
  assert.equal(store.current().metadata.related_video.apply_status, 'applied');
  assert.equal(store.current().metadata.related_video.capability_status, 'configured');
  assert.deepEqual(refreshed.results, [
    {
      publication_id: 'pub-scheduled-related',
      action: 'related_video_refresh',
      workflow_state: 'scheduled',
      related_video_selection_status: 'planned',
      related_video_target_publication_id: 'pub-fighting-water',
      related_video_capability_status: 'configured',
      related_video_apply_status: 'applied',
    },
  ]);
});

test('related-video refresh is a no-op when the channel does not have related_video enabled', async () => {
  const disabledChannelProfile = {
    ...channelProfile,
    metadata: {
      ...(channelProfile.metadata || {}),
      related_video: { ...(channelProfile.metadata?.related_video || {}), enabled: false },
    },
  };
  const publication = {
    id: 'pub-disabled',
    video_id: 'video-disabled',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'preview_uploaded',
    external_id: 'yt-disabled',
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['ice', 'flying'],
    },
  };
  const store = createStore(publication);
  let applyImplCalled = false;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile: disabledChannelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-24T10:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async () => {
      applyImplCalled = true;
      return { capability: { status: 'disabled' }, applyStatus: 'skipped', appliedAt: '', lastAttemptedAt: '', lastError: 'disabled', studioEditUrl: '' };
    },
  });

  assert.deepEqual(refreshed.results, []);
  assert.equal(applyImplCalled, false, 'apply should not be called for disabled channels');
  assert.equal(store.updateCalls.length, 0, 'no metadata should be written for disabled channels');
});

test('related-video refresh excludes long-form publications even when stale policy enables them', async () => {
  const longFormPublication = {
    id: 'pub-long-form',
    video_id: 'video-long-form',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-long-form',
    metadata: {
      workflow_state: 'published',
      content_surface: 'youtube_watch',
      publication_policy: { related_video_enabled: true },
      related_video: {
        selection_status: 'planned',
        target_external_id: 'yt-short-target',
        apply_status: 'login_required',
      },
    },
  };
  const store = createStore(longFormPublication);
  let applyImplCalled = false;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [longFormPublication],
    includePublished: true,
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-10-05T12:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async () => {
      applyImplCalled = true;
      return { capability: { status: 'configured' }, applyStatus: 'applied' };
    },
  });

  assert.deepEqual(refreshed.results, []);
  assert.equal(applyImplCalled, false, 'Studio automation must never run for long-form publications');
  assert.equal(store.updateCalls.length, 0, 'long-form related-video metadata must remain untouched');
});

test('related-video --include-published preserves the existing target on backfill', async () => {
  // Regression guard for the operator's explicit ask: once we backfill a
  // published video, we must NOT re-pick the target and change what viewers
  // eventually see once we save. Use the existing plan; only apply.
  const publication = {
    id: 'pub-published-backfill',
    video_id: 'video-published-backfill',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-published',
    published_at: '2026-08-01T08:00:00.000Z',
    public_url: 'https://youtube.com/shorts/yt-published',
    title: 'Guess the typing!',
    metadata: {
      workflow_state: 'published',
      type_pair: ['grass', 'poison'],
      related_video: {
        selector_version: 'related-video-v1',
        selection_status: 'planned',
        target_publication_id: 'pub-original-pick',
        target_external_id: 'yt-original-pick',
        target_url: 'https://youtube.com/shorts/yt-original-pick',
        target_title: 'Original Pick From Long Ago',
        apply_status: 'manual_action_required',
        capability_status: 'configured',
      },
    },
  };
  // A much fresher published candidate exists — planner WOULD pick this if
  // we let it re-plan. But we must NOT re-plan for published backfill.
  // Give it apply_status: 'applied' so the backfill filter skips it (we
  // never re-touch published rows that already made it into Studio).
  const fresherCandidate = {
    id: 'pub-fresher',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-fresher',
    public_url: 'https://youtube.com/shorts/yt-fresher',
    published_at: '2026-08-20T08:00:00.000Z',
    title: 'Much fresher video',
    metadata: {
      workflow_state: 'published',
      type_pair: ['fire', 'rock'],
      template_id: 'pokemon-type-challenge-v1',
      related_video: {
        selection_status: 'planned',
        target_external_id: 'yt-something-else',
        apply_status: 'applied',
        capability_status: 'configured',
      },
    },
  };
  const store = createStore(publication);
  let appliedRelatedVideo = null;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication, fresherCandidate],
    includePublished: true,
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-24T10:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async ({ relatedVideo }) => {
      appliedRelatedVideo = relatedVideo;
      return {
        capability: { status: 'configured' },
        applyStatus: 'applied',
        appliedAt: '2026-08-24T10:00:00.000Z',
        lastAttemptedAt: '2026-08-24T10:00:00.000Z',
        lastError: '',
        studioEditUrl: 'https://studio.youtube.com/video/yt-published/edit',
      };
    },
  });

  assert.equal(appliedRelatedVideo?.target_external_id, 'yt-original-pick', 'must apply original planned target, not re-pick');
  assert.equal(store.current().metadata.related_video.target_external_id, 'yt-original-pick');
  assert.equal(store.current().metadata.related_video.apply_status, 'applied');
  assert.equal(refreshed.results.length, 1);
});

test('related-video --include-published skips published rows whose target was already applied', async () => {
  // Belt and braces: even if the caller passes includePublished, we must
  // never re-touch a video whose related-video already made it into Studio.
  const publication = {
    id: 'pub-already-applied',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-already-applied',
    published_at: '2026-08-01T08:00:00.000Z',
    metadata: {
      workflow_state: 'published',
      type_pair: ['water', 'bug'],
      related_video: {
        selection_status: 'planned',
        target_external_id: 'yt-already-applied-target',
        apply_status: 'applied',
        capability_status: 'configured',
      },
    },
  };
  const store = createStore(publication);
  let applyImplCalled = false;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication],
    includePublished: true,
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-24T10:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async () => {
      applyImplCalled = true;
      return { capability: { status: 'configured' }, applyStatus: 'applied', appliedAt: '', lastAttemptedAt: '', lastError: '', studioEditUrl: '' };
    },
  });

  assert.deepEqual(refreshed.results, [], 'no work should be produced for already-applied published rows');
  assert.equal(applyImplCalled, false);
  assert.equal(store.updateCalls.length, 0);
});

test('related-video --force bypasses the already-applied guard on published rows', async () => {
  // Regression guard for 2026-08-25: after the false-positive apply_status
  // bug (verification matched substring against any dropdown-trigger), we
  // need a way to retry published rows whose metadata says "applied" but
  // Studio doesn't actually have the related video set. --force skips the
  // isPublishedBackfillNeeded guard so the retry can run.
  const publication = {
    id: 'pub-force-retry',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-force-retry',
    published_at: '2026-08-01T08:00:00.000Z',
    metadata: {
      workflow_state: 'published',
      type_pair: ['electric', 'flying'],
      related_video: {
        selection_status: 'planned',
        target_external_id: 'yt-force-target',
        target_publication_id: 'pub-force-target',
        apply_status: 'applied',
        capability_status: 'configured',
      },
    },
  };
  const store = createStore(publication);
  let applyImplCalled = false;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publication],
    includePublished: true,
    force: true,
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-08-25T14:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async ({ relatedVideo }) => {
      applyImplCalled = true;
      // Verify the existing target is preserved on force retry — force
      // bypasses the skip guard, but must NOT re-pick the target.
      assert.equal(relatedVideo?.target_external_id, 'yt-force-target');
      return { capability: { status: 'configured' }, applyStatus: 'applied', appliedAt: '2026-08-25T14:00:00.000Z', lastAttemptedAt: '2026-08-25T14:00:00.000Z', lastError: '', studioEditUrl: '' };
    },
  });

  assert.equal(refreshed.results.length, 1);
  assert.equal(applyImplCalled, true);
});

test('refreshRelatedVideoAssignments bails out on YouTube quotaExceeded and skips remaining rows', async () => {
  // Regression guard for 2026-08-25: quota exhaustion during the audience
  // API call is a run-terminator — all subsequent audience calls will fail
  // the same way until midnight Pacific, driving every remaining
  // publication into save_never_enabled. Bail after the first quota error
  // rather than churn through the queue.
  const { YoutubeApiQuotaExceededError } = await import('../src/youtube-publication-executor.mjs');

  const publishedCandidate = {
    id: 'pub-published-target',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-target',
    public_url: 'https://youtube.com/shorts/yt-target',
    published_at: '2026-08-01T08:00:00.000Z',
    title: 'Existing published pick',
    metadata: {
      workflow_state: 'published',
      type_pair: ['fire', 'rock'],
      template_id: 'pokemon-type-challenge-v1',
    },
  };
  const publications = [1, 2, 3].map((n) => ({
    id: `pub-quota-${n}`,
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'preview_uploaded',
    external_id: `yt-quota-${n}`,
    metadata: {
      workflow_state: 'preview_uploaded',
      type_pair: ['electric', 'ghost'],
      template_id: 'pokemon-type-challenge-v1',
    },
  }));
  const store = createStore(publications[0]);
  let applyImplCalls = 0;
  let audienceCalls = 0;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [...publications, publishedCandidate],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    clientConfig: { clientId: 'c', clientSecret: 's' },
    refreshToken: 'r',
    asOf: '2026-08-25T18:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    ensureYoutubeAudienceDeclaredImpl: async () => {
      audienceCalls += 1;
      throw new YoutubeApiQuotaExceededError('Quota exceeded', { status: 403, bodyText: 'quotaExceeded' });
    },
    applyYoutubeRelatedVideoSelectionImpl: async () => {
      applyImplCalls += 1;
      return { capability: { status: 'configured' }, applyStatus: 'applied', appliedAt: '', lastAttemptedAt: '', lastError: '', studioEditUrl: '' };
    },
  });

  // Only ONE audience call (the first row), then bail — remaining rows
  // don't even attempt the audience API.
  assert.equal(audienceCalls, 1);
  // Studio automation must NEVER run for a row whose audience API hit quota.
  assert.equal(applyImplCalls, 0);
  // Exactly one row's result surfaced (the one that hit quota), rest were bailed.
  assert.equal(refreshed.results.length, 1);
  assert.equal(refreshed.results[0].related_video_capability_status, 'youtube_api_quota_exhausted');
  assert.equal(refreshed.results[0].related_video_apply_status, 'skipped_quota');
});

test('refreshRelatedVideoAssignments stops after the first logged-out Studio result', async () => {
  const publishedCandidate = {
    id: 'pub-login-target',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-login-target',
    public_url: 'https://youtube.com/shorts/yt-login-target',
    published_at: '2026-08-01T08:00:00.000Z',
    title: 'Existing published pick',
    metadata: { workflow_state: 'published', template_id: 'pokemon-type-challenge-v1' },
  };
  const publications = [1, 2, 3].map((number) => ({
    id: `pub-login-${number}`,
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    external_id: `yt-login-${number}`,
    metadata: {
      workflow_state: 'scheduled',
      template_id: 'pokemon-type-challenge-v1',
    },
  }));
  const store = createStore(publications[0]);
  let applyCalls = 0;

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [...publications, publishedCandidate],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-11-24T09:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async () => {
      applyCalls += 1;
      return {
        capability: { status: 'login_required' },
        applyStatus: 'login_required',
        appliedAt: '',
        lastAttemptedAt: '2026-11-24T09:00:00.000Z',
        lastError: 'The configured YouTube Studio profile is not logged in.',
        studioEditUrl: 'https://studio.youtube.com/video/yt-login-1/edit',
      };
    },
  });

  assert.equal(applyCalls, 1);
  assert.equal(refreshed.results.length, 1);
  assert.equal(refreshed.results[0].related_video_capability_status, 'login_required');
  assert.equal(refreshed.results[0].related_video_apply_status, 'login_required');
});

test('related-video sweep limit prioritizes current scheduled work over published recovery', async () => {
  const publishedTarget = {
    id: 'pub-priority-target',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-priority-target',
    public_url: 'https://youtube.com/shorts/yt-priority-target',
    published_at: '2026-08-01T08:00:00.000Z',
    title: 'Existing target',
    metadata: { workflow_state: 'published', related_video: { apply_status: 'applied' } },
  };
  const publishedRecovery = {
    id: 'pub-priority-recovery',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-priority-recovery',
    public_url: 'https://youtube.com/shorts/yt-priority-recovery',
    published_at: '2026-08-02T08:00:00.000Z',
    metadata: { workflow_state: 'published', related_video: { apply_status: 'login_required' } },
  };
  const scheduled = {
    id: 'pub-priority-scheduled',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    external_id: 'yt-priority-scheduled',
    metadata: { workflow_state: 'scheduled' },
  };
  const store = createStore(scheduled);
  const processedIds = [];

  const refreshed = await refreshRelatedVideoAssignments({
    publications: [publishedRecovery, publishedTarget, scheduled],
    includePublished: true,
    limit: 1,
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-11-24T09:00:00.000Z',
    dryRun: false,
    applyScheduled: true,
    applyYoutubeRelatedVideoSelectionImpl: async ({ publication }) => {
      processedIds.push(publication.id);
      return {
        capability: { status: 'configured' },
        applyStatus: 'applied',
        appliedAt: '2026-11-24T09:00:00.000Z',
        lastAttemptedAt: '2026-11-24T09:00:00.000Z',
        lastError: '',
        studioEditUrl: '',
      };
    },
  });

  assert.deepEqual(processedIds, [scheduled.id]);
  assert.equal(refreshed.results.length, 1);
});

test('scheduled reconciliation compares canonical instants instead of timestamp text', async () => {
  assert.equal(
    timestampsRepresentSameInstant('2026-12-21T07:00:00+00:00', '2026-12-21T07:00:00.000Z'),
    true,
  );
  const publication = {
    id: 'pub-equivalent-schedule',
    video_id: 'video-1',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-equivalent-schedule',
    scheduled_for: '2026-12-21T07:00:00+00:00',
    metadata: { workflow_state: 'scheduled' },
  };
  const store = createStore(publication);
  const reconciled = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: { env: {} },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-12-21T06:55:00.000Z',
    fetchYoutubeStatus: async () => ({
      found: true,
      privacyStatus: 'private',
      publishAt: '2026-12-21T07:00:00.000Z',
    }),
  });

  assert.deepEqual(reconciled.results, []);
  assert.equal(store.updateCalls.length, 0);
});

test('scheduled reconciliation repairs a missing Discord route even when YouTube lookup fails', async () => {
  const publication = {
    id: 'pub-route-convergence',
    video_id: 'video-route-convergence',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'scheduled',
    visibility: 'private',
    external_id: 'yt-route-convergence',
    scheduled_for: '2026-12-28T07:00:00.000Z',
    metadata: {
      workflow_state: 'scheduled',
      review_thread_id: 'review-thread-1',
      review_message_id: 'review-message-1',
    },
  };
  const store = createStore(publication, { id: publication.video_id });
  const syncCalls = [];
  const reconciled = await reconcileScheduledPublications({
    publications: [publication],
    store,
    runtimeConfig: {
      channelIds: { publishQueueAllChannels: 'publish-queue-thread' },
    },
    channelProfile,
    channelSelector: 'poke-quizz-youtube',
    asOf: '2026-12-21T06:55:00.000Z',
    fetchYoutubeStatus: async () => {
      throw new Error('youtube unavailable');
    },
    syncPublicationReviewImpl: async ({ publication: current }) => {
      syncCalls.push(current.id);
      return {
        publication: {
          ...current,
          metadata: {
            ...current.metadata,
            review_thread_id: 'publish-queue-thread',
            review_message_id: 'queue-message-1',
            publish_queue_thread_id: 'publish-queue-thread',
            publish_queue_message_id: 'queue-message-1',
          },
        },
        moved: true,
        routeAction: 'to_publish_queue',
      };
    },
  });

  assert.deepEqual(syncCalls, [publication.id]);
  assert.deepEqual(reconciled.results.map((result) => result.action), [
    'discord_route_reconcile',
    'queue_reconcile',
  ]);
  assert.equal(reconciled.results[1].reason, 'status_lookup_failed');
});

test('fast and historical reconciliation candidate sets stay bounded', () => {
  const asOf = '2026-12-21T08:00:00.000Z';
  const scheduled = [
    { id: 'near', external_id: 'yt-near', scheduled_for: '2026-12-21T12:00:00.000Z', metadata: {} },
    { id: 'far', external_id: 'yt-far', scheduled_for: '2026-12-24T12:00:00.000Z', metadata: {} },
    {
      id: 'missing-confirmation',
      external_id: 'yt-missing-confirmation',
      scheduled_for: '2026-12-24T12:00:00.000Z',
      metadata: { youtube_missing_observation_state: 'pending' },
    },
    {
      id: 'far-missing-discord-route',
      external_id: 'yt-far-missing-discord-route',
      scheduled_for: '2026-12-24T12:00:00.000Z',
      metadata: {
        review_thread_id: 'review-thread-1',
        review_message_id: 'review-message-1',
      },
    },
  ];
  assert.deepEqual(
    selectFastScheduledReconciliationCandidates(
      scheduled,
      asOf,
      'publish-queue-thread',
    ).map((row) => row.id),
    ['near', 'missing-confirmation', 'far-missing-discord-route'],
  );

  const published = Array.from({ length: 60 }, (_unused, index) => ({
    id: `published-${String(index).padStart(2, '0')}`,
    status: 'published',
    published_at: '2026-01-01T08:00:00.000Z',
    metadata: { workflow_state: 'published' },
  }));
  assert.equal(selectPublishedReconciliationCandidates(published, { asOf }).length, 0);
  assert.equal(selectPublishedReconciliationCandidates(published, {
    asOf,
    historicalAudit: true,
    limit: 25,
  }).length, 25);
});
