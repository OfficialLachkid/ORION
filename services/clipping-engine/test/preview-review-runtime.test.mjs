import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLIPPING_WORKSPACE_DIRECTORIES } from '../src/source-workspace.mjs';
import { hashMediaFile } from '../src/media-artifacts.mjs';
import { publishClippingPreviewReview } from '../src/preview-review-runtime.mjs';
import { buildClippingPreviewReview } from '../src/preview-review-card.mjs';
import { persistClippingPreviewDecision } from '../src/preview-decision.mjs';
import { createMarketplaceSubmissionRequestHash } from '../src/marketplace-submission-contract.mjs';

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const NOW = new Date('2026-12-15T12:00:00.000Z');

function manifest(renderPath, renderSha256) {
  return {
    schema: 'orion-clipping-publication-review.v1',
    review_id: 'clipping-review-1234567890abcdef',
    status: 'review_ready',
    campaign: {
      id: CAMPAIGN_ID,
      revision_hash: REVISION,
      marketplace_key: 'content-rewards',
      external_campaign_id: 'campaign-1',
      title: 'Inside Deal Podcast',
    },
    media: {
      benchmark_id: 'benchmark-1234567890abcdef',
      benchmark_manifest_sha256: 'b'.repeat(64),
      source_sha256: 'c'.repeat(64),
      source_manifest_sha256: 'd'.repeat(64),
      render_plan_sha256: 'e'.repeat(64),
      render_sha256: renderSha256,
      render_receipt_sha256: 'f'.repeat(64),
      render_path: renderPath,
      caption_correction: {
        status: 'no_changes',
        selected_word_count: 106,
        proposed_word_count: 0,
        proposed_word_ratio: 0,
        proposals: [],
        detail: 'Seven ungrounded proposals were discarded; raw captions remain.',
      },
    },
    route: {
      channel_profile_key: 'podcast-fixture',
      category: 'podcasts',
      discord_thread_id: '1581993003495587911',
    },
    preview: {
      transport: 'youtube_unlisted',
      account_key: 'rovlix-youtube',
      youtube_channel_id: 'UCFE_33B2Ea4mnl-_aPfSdIQ',
      credential_env: 'YOUTUBE_ROVLIX_REFRESH_TOKEN',
      credentials_available: true,
      campaign_destination_authorized: true,
      reuse_as_publication_if_approved: true,
      delete_on_reject: true,
    },
    destinations: [{
      platform: 'youtube_shorts',
      account_key: 'rovlix-youtube',
      publication_adapter: 'youtube_api',
      configured_enabled: true,
      copy: {
        title: 'A pricing insight founders miss',
        caption: 'A short business lesson from the accepted campaign source.',
        tags: ['business', 'podcast'],
        disclosure: 'Campaign clip',
      },
    }],
    approval: {
      action: 'publish_exact_youtube_preview',
      exact_manifest_required: true,
      separate_marketplace_submission_required: true,
      operator_review_notes: ['caption_requirement_unknown'],
      publication_blockers: [],
    },
    preview_blockers: [],
    created_at: NOW.toISOString(),
  };
}

function profile() {
  return {
    id: 'video-channel-rovlix-youtube',
    name: 'Rovlix',
    niche: 'business-podcast-clips',
    content_lane: 'business-podcast-clips',
    platform: 'youtube_shorts',
    account_key: 'rovlix-youtube',
    language: 'en-US',
    timezone: 'Europe/Amsterdam',
    status: 'active',
    schedule_slots: [{ hour: 8, minute: 0 }],
    workflow: {
      preview_visibility: 'unlisted',
      publish_visibility: 'public',
      require_preview_approval: true,
      require_publish_approval: true,
      delete_preview_on_reject: true,
    },
    youtube: {
      channel_id: 'UCFE_33B2Ea4mnl-_aPfSdIQ',
      default_category_id: '22',
      oauth_client_secret_path: 'config/youtube/client-secret.json',
      oauth_refresh_token_env: 'YOUTUBE_ROVLIX_REFRESH_TOKEN',
    },
    metadata: { review_thread_id: '1581993003495587911' },
  };
}

function createStore() {
  const state = { channels: new Map(), videos: new Map(), publications: new Map() };
  return {
    state,
    async upsertChannelProfile(row) { state.channels.set(row.id, structuredClone(row)); return row; },
    async upsertVideo(row) { state.videos.set(row.id, structuredClone(row)); return structuredClone(row); },
    async upsertPublication(row) { state.publications.set(row.id, structuredClone(row)); return structuredClone(row); },
    async fetchPublicationById(id) { return structuredClone(state.publications.get(id) || null); },
    async updatePublication(id, patch) {
      const current = state.publications.get(id);
      const next = { ...current, ...structuredClone(patch) };
      state.publications.set(id, next);
      return structuredClone(next);
    },
    async decideClippingPreview({ id, externalId, reviewManifestSha256, patch }) {
      const current = state.publications.get(id);
      if (!current
          || current.external_id !== externalId
          || current.metadata?.workflow_state !== 'preview_ready'
          || current.metadata?.clipping_review?.manifest_sha256 !== reviewManifestSha256) return null;
      const next = { ...current, ...structuredClone(patch) };
      state.publications.set(id, next);
      return structuredClone(next);
    },
  };
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'orion-clip-preview-'));
  for (const directory of CLIPPING_WORKSPACE_DIRECTORIES) await mkdir(join(root, directory));
  const renderPath = join(root, 'renders', 'clip.mp4');
  await writeFile(renderPath, Buffer.from('exact-render-bytes'));
  return { root, renderPath };
}

test('exact clipping render uploads once, verifies readback, and posts a durable review card', async () => {
  const work = await workspace();
  const store = createStore();
  const pending = new Map();
  let uploadCount = 0;
  let discordPostCount = 0;
  let discordEditCount = 0;
  let postedPayload = null;
  const renderSha256 = await hashMediaFile(work.renderPath);
  const exactManifest = manifest(work.renderPath, renderSha256);
  const runtimeConfig = {
    env: { DISCORD_BOT_TOKEN: 'token', YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
    runtimePaths: { logsDir: work.root },
  };
  const dependencies = {
    loadCredentials: async () => ({ clientId: 'id', clientSecret: 'secret' }),
    uploadYoutube: async () => {
      uploadCount += 1;
      return {
        externalId: 'youtube-1',
        previewUrl: 'https://youtube.com/shorts/youtube-1',
        uploadedAt: NOW.toISOString(),
        payload: { id: 'youtube-1' },
        renderPath: work.renderPath,
      };
    },
    fetchYoutube: async () => ({
      externalId: 'youtube-1',
      found: true,
      privacyStatus: 'unlisted',
      title: exactManifest.destinations[0].copy.title,
      channelId: exactManifest.preview.youtube_channel_id,
      publicUrl: 'https://youtube.com/shorts/youtube-1',
    }),
    sendDiscord: async (_config, _threadId, payload) => {
      discordPostCount += 1;
      postedPayload = structuredClone(payload);
      return { posted: true, messageId: 'message-1' };
    },
    editDiscord: async () => { discordEditCount += 1; return { posted: true, messageId: 'message-1' }; },
    persistPendingTask: (_config, task) => pending.set(task.task_id, structuredClone(task)),
    removePendingTask: (_config, taskId) => pending.delete(taskId),
  };
  const options = {
    manifest: exactManifest,
    reviewManifestPath: join(work.root, 'manifests', 'review.json'),
    config: { archive_root: work.root, media: { minimum_free_bytes: 0 } },
    publicationProfile: profile(),
    runtimeConfig,
    publicationStore: store,
    now: NOW,
    workspaceOptions: { allowNonT7Root: true },
    dependencies,
  };

  try {
    const first = await publishClippingPreviewReview(options);
    assert.equal(first.status, 'preview_ready');
    assert.equal(first.preview_url, 'https://youtube.com/shorts/youtube-1');
    assert.equal(first.discord_message_id, 'message-1');
    assert.equal(uploadCount, 1);
    assert.equal(discordPostCount, 1);
    assert.equal(postedPayload.nonce, 'clip-1234567890abcdef');
    assert.ok(postedPayload.nonce.length <= 25, 'Discord nonce must remain within its API limit');
    assert.equal(postedPayload.enforce_nonce, true);
    assert.ok(
      postedPayload.components.flatMap((row) => row.components)
        .every((component) => component.custom_id.length <= 100),
      'Discord button custom ids must remain within their API limit',
    );
    const task = pending.get(first.task_id);
    assert.equal(task.runtime_action, 'clipping_preview_decision');
    assert.equal(task.clipping_publication_review.discord_message_id, 'message-1');
    assert.equal(task.clipping_publication_review.caption_correction.status, 'no_changes');
    const receipt = JSON.parse(await readFile(first.upload_receipt_path, 'utf8'));
    assert.equal(receipt.youtube_video_id, 'youtube-1');

    const second = await publishClippingPreviewReview(options);
    assert.equal(second.publication_id, first.publication_id);
    assert.equal(uploadCount, 1, 'idempotent rerun must not upload another YouTube video');
    assert.equal(discordEditCount, 1, 'idempotent rerun updates the same Discord review card');
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});

test('upload ambiguity is persisted and cannot be retried into a duplicate', async () => {
  const work = await workspace();
  const store = createStore();
  const renderSha256 = await hashMediaFile(work.renderPath);
  const options = {
    manifest: manifest(work.renderPath, renderSha256),
    reviewManifestPath: join(work.root, 'manifests', 'review.json'),
    config: { archive_root: work.root, media: { minimum_free_bytes: 0 } },
    publicationProfile: profile(),
    runtimeConfig: {
      env: { DISCORD_BOT_TOKEN: 'token', YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
      runtimePaths: { logsDir: work.root },
    },
    publicationStore: store,
    now: NOW,
    workspaceOptions: { allowNonT7Root: true },
    dependencies: {
      loadCredentials: async () => ({}),
      uploadYoutube: async () => { throw new Error('connection reset after request body'); },
      persistPendingTask() {},
      removePendingTask() {},
    },
  };
  try {
    await assert.rejects(() => publishClippingPreviewReview(options), /connection reset/u);
    const publication = [...store.state.publications.values()][0];
    assert.equal(publication.metadata.workflow_state, 'preview_upload_uncertain');
    await assert.rejects(
      () => publishClippingPreviewReview(options),
      /no success receipt.*Reconcile it manually/u,
    );
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});

test('ready marketplace preflight upgrades the same preview card to one exact Publish & Submit gate', async () => {
  const work = await workspace();
  const store = createStore();
  const pending = new Map();
  const renderSha256 = await hashMediaFile(work.renderPath);
  const exactManifest = manifest(work.renderPath, renderSha256);
  exactManifest.campaign.source_url = 'https://contentrewards.com/c/campaigns/campaign-1';
  let postedPayload = null;
  const marketplace = {
    key: 'content-rewards',
    submission: {
      mode: 'operator_authorized_browser',
      authorization: 'operator_authorized',
      permission_evidence: {
        source_url: 'https://contentrewards.com',
        verified_at: '2026-12-01T00:00:00.000Z',
      },
    },
  };
  try {
    const result = await publishClippingPreviewReview({
      manifest: exactManifest,
      reviewManifestPath: join(work.root, 'manifests', 'review.json'),
      config: {
        archive_root: work.root,
        media: { minimum_free_bytes: 0 },
        marketplaces: [marketplace],
      },
      configPath: 'config/clipping-engine.example.json',
      channelsPath: 'services/product-video-agent/publication-channels.example.json',
      publicationProfile: profile(),
      runtimeConfig: {
        env: { DISCORD_BOT_TOKEN: 'token', YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
        runtimePaths: { logsDir: work.root },
      },
      publicationStore: store,
      now: NOW,
      workspaceOptions: { allowNonT7Root: true },
      dependencies: {
        loadCredentials: async () => ({}),
        uploadYoutube: async () => ({
          externalId: 'youtube-1',
          previewUrl: 'https://youtube.com/shorts/youtube-1',
          uploadedAt: NOW.toISOString(),
          payload: { id: 'youtube-1' },
        }),
        fetchYoutube: async () => ({
          externalId: 'youtube-1',
          found: true,
          privacyStatus: 'unlisted',
          title: exactManifest.destinations[0].copy.title,
          channelId: exactManifest.preview.youtube_channel_id,
          publicUrl: 'https://youtube.com/shorts/youtube-1',
        }),
        resolveSubmissionAdapter: () => ({
          preflight: async ({ request }) => ({
            schema: 'orion-marketplace-submission-preflight.v1',
            status: 'ready',
            reason: 'ready',
            request_sha256: createMarketplaceSubmissionRequestHash(request),
            form_fingerprint: '1'.repeat(64),
            form_contract: {
              dialog_heading: 'Submit clip',
              link_field_label: 'Link to your post',
              compliance_label: 'I followed the requirements',
              submit_label: 'Submit',
            },
            observed: {
              campaign_status: 'Open',
              budget_text: '$10,000 remaining',
              submit_control_count: 1,
              link_field_count: 1,
              compliance_checkbox_count: 1,
              final_submit_count: 1,
              recent_post_max_age_minutes: 30,
              linked_account_validation: 'url_ownership_checked_by_marketplace',
            },
            checked_at: NOW.toISOString(),
          }),
        }),
        sendDiscord: async (_runtime, _thread, payload) => {
          postedPayload = structuredClone(payload);
          return { posted: true, messageId: 'message-1' };
        },
        editDiscord: async () => ({ posted: true, messageId: 'message-1' }),
        persistPendingTask: (_runtime, task) => pending.set(task.task_id, structuredClone(task)),
        removePendingTask: (_runtime, taskId) => pending.delete(taskId),
      },
    });
    const task = pending.get(result.task_id);
    assert.equal(
      result.status,
      'awaiting_publish_submit_approval',
      JSON.stringify(store.state.publications.get(result.publication_id)?.metadata || {}),
    );
    assert.equal(task.runtime_action, 'clipping_publish_submit_decision');
    assert.equal(task.submitted_at, NOW.toISOString());
    assert.equal(task.source_type, 'clipping_exact_publish_submit');
    assert.equal(task.clipping_publish_submit.discord_message_id, 'message-1');
    assert.match(task.clipping_publish_submit.manifest_path, /publish-submit-approval\.json$/u);
    assert.equal(postedPayload.embeds[0].fields[0].value, '`awaiting_publish_submit_approval`');
    assert.equal(postedPayload.components[0].components[0].label, 'Publish & Submit');
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});

test('Instagram-only campaign uses YouTube only for review and binds Instagram Publish & Submit', async () => {
  const work = await workspace();
  const store = createStore();
  const pending = new Map();
  const renderSha256 = await hashMediaFile(work.renderPath);
  const exactManifest = manifest(work.renderPath, renderSha256);
  exactManifest.campaign.source_url = 'https://contentrewards.com/c/campaigns/campaign-1';
  exactManifest.preview.campaign_destination_authorized = false;
  exactManifest.preview.operator_risk_accepted = true;
  exactManifest.preview.operator_risk_revision = 'youtube-review-transport-v1';
  exactManifest.preview.reuse_as_publication_if_approved = false;
  exactManifest.destinations = [{
    platform: 'instagram_reels',
    account_key: 'rovlix-instagram',
    publication_adapter: 'instagram_graph_api',
    configured_enabled: true,
    copy: {
      title: 'Instagram campaign clip',
      caption: 'Exact Instagram caption',
      tags: ['campaign'],
      disclosure: 'Campaign clip',
    },
  }];
  exactManifest.approval.action = 'approve_exact_destinations';
  const publicationProfile = profile();
  publicationProfile.metadata.publisher = {
    targets: [{
      platform: 'instagram_reels',
      account_key: 'rovlix-instagram',
      enabled: true,
      schedule_mode: 'immediate',
      delivery_provider: 'instagram_graph',
      visibility: 'public',
      instagram: {
        user_id: 'ig-user-1',
        expected_username: 'rovlix',
        access_token_env: 'INSTAGRAM_ROVLIX_ACCESS_TOKEN',
        share_to_feed: true,
      },
    }],
  };
  const marketplace = {
    key: 'content-rewards',
    submission: {
      mode: 'operator_authorized_browser',
      authorization: 'operator_authorized',
      permission_evidence: {
        source_url: 'https://contentrewards.com',
        verified_at: '2026-12-01T00:00:00.000Z',
      },
    },
  };
  let postedPayload = null;
  try {
    const result = await publishClippingPreviewReview({
      manifest: exactManifest,
      reviewManifestPath: join(work.root, 'manifests', 'review.json'),
      config: {
        archive_root: work.root,
        media: { minimum_free_bytes: 0 },
        marketplaces: [marketplace],
      },
      configPath: 'config/clipping/engine.example.json',
      channelsPath: 'services/product-video-agent/publication-channels.example.json',
      publicationProfile,
      runtimeConfig: {
        env: { DISCORD_BOT_TOKEN: 'token', YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
        runtimePaths: { logsDir: work.root },
      },
      publicationStore: store,
      now: NOW,
      workspaceOptions: { allowNonT7Root: true },
      dependencies: {
        loadCredentials: async () => ({}),
        uploadYoutube: async () => ({
          externalId: 'youtube-review-1',
          previewUrl: 'https://youtube.com/shorts/youtube-review-1',
          uploadedAt: NOW.toISOString(),
          payload: { id: 'youtube-review-1' },
        }),
        fetchYoutube: async () => ({
          externalId: 'youtube-review-1',
          found: true,
          privacyStatus: 'unlisted',
          title: exactManifest.destinations[0].copy.title,
          channelId: exactManifest.preview.youtube_channel_id,
          publicUrl: 'https://youtube.com/shorts/youtube-review-1',
        }),
        sendDiscord: async (_runtime, _thread, payload) => {
          postedPayload = structuredClone(payload);
          return { posted: true, messageId: 'message-instagram' };
        },
        editDiscord: async () => ({ posted: true, messageId: 'message-instagram' }),
        persistPendingTask: (_runtime, task) => pending.set(task.task_id, structuredClone(task)),
        removePendingTask: (_runtime, taskId) => pending.delete(taskId),
      },
    });
    const task = pending.get(result.task_id);
    assert.equal(
      result.status,
      'awaiting_publish_submit_approval',
      JSON.stringify(store.state.publications.get(result.publication_id)?.metadata || {}),
    );
    assert.equal(task.clipping_publish_submit.destination_platform, 'instagram_reels');
    assert.equal(task.clipping_publish_submit.form_fingerprint, 'pending_after_destination_publication');
    assert.match(postedPayload.embeds[0].description, /YouTube preview stays unlisted/u);
    assert.equal(store.state.publications.get(result.publication_id).visibility, 'unlisted');
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});

test('exact Discord decision is atomic and never publishes the approved preview', async () => {
  const work = await workspace();
  const renderSha256 = await hashMediaFile(work.renderPath);
  const exactManifest = manifest(work.renderPath, renderSha256);
  const publicationStore = createStore();
  const publication = {
    id: 'clip-preview-1234567890abcdef',
    video_id: 'clip-video-id',
    external_id: 'youtube-1',
    preview_url: 'https://youtube.com/shorts/youtube-1',
    status: 'review',
    visibility: 'unlisted',
    metadata: {
      workflow_state: 'preview_ready',
      clipping_review: {
        manifest_sha256: '1'.repeat(64),
        render_sha256: renderSha256,
      },
    },
  };
  publicationStore.state.publications.set(publication.id, publication);
  const { task } = buildClippingPreviewReview({
    manifest: exactManifest,
    publication,
    video: { id: 'clip-video-id' },
    uploadReceiptPath: '/receipt.json',
    uploadReceiptSha256: '2'.repeat(64),
    discordMessageId: 'message-1',
    submittedAt: NOW.toISOString(),
  });
  task.clipping_publication_review.manifest_sha256 = '1'.repeat(64);
  const campaign = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-1',
  };
  const campaignStore = {
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
  };
  const decision = {
    decision: 'approve',
    actor: 'Operator',
    actorId: 'operator-1',
    channelId: '1581993003495587911',
    messageId: 'message-1',
    interactionId: 'interaction-1',
  };
  try {
    const result = await persistClippingPreviewDecision({
      task,
      decision,
      publicationStore,
      campaignStore,
      now: NOW,
    });
    assert.equal(result.publication.metadata.workflow_state, 'preview_approved');
    assert.equal(result.publication.status, 'preview_approved');
    assert.equal(result.publication.visibility, 'unlisted');
    assert.equal(result.publication.published_at, undefined);
    await assert.rejects(
      () => persistClippingPreviewDecision({ task, decision, publicationStore, campaignStore, now: NOW }),
      /already approved/u,
    );
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});
