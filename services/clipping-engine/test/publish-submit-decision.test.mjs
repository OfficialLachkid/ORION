import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildClippingPublishSubmitTask,
  createClippingPublishSubmitManifestHash,
} from '../src/publish-submit-review.mjs';
import { persistClippingPublishSubmitDecision } from '../src/publish-submit-decision.mjs';

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const NOW = new Date('2026-12-16T12:00:00.000Z');

function manifest() {
  return {
    schema: 'orion-clipping-publish-submit-review.v1',
    approval_id: 'clipping-publish-submit-1234567890abcdef',
    review_id: 'clipping-review-1234567890abcdef',
    review_manifest_sha256: 'b'.repeat(64),
    campaign_title: 'Podcast campaign',
    discord_thread_id: '1581993003495587911',
    submission_request: {
      schema: 'orion-marketplace-submission-request.v1',
      marketplace_key: 'content-rewards',
      marketplace_permission_revision: 'c'.repeat(64),
      campaign: {
        id: CAMPAIGN_ID,
        revision_hash: REVISION,
        external_campaign_id: 'campaign-1',
        url: 'https://contentrewards.com/c/campaigns/campaign-1',
      },
      destination: { platform: 'youtube_shorts', account_key: 'rovlix-youtube' },
      publication: {
        id: 'clip-preview-1234567890abcdef',
        external_id: 'youtube-1',
        public_url: 'https://youtube.com/shorts/youtube-1',
        channel_id: 'channel-1',
        render_sha256: 'd'.repeat(64),
        review_manifest_sha256: 'b'.repeat(64),
      },
    },
    submission_preflight: {
      schema: 'orion-marketplace-submission-preflight.v1',
      status: 'ready',
      reason: 'ready',
      request_sha256: 'e'.repeat(64),
      form_fingerprint: 'f'.repeat(64),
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
    },
    created_at: NOW.toISOString(),
  };
}

function instagramManifest() {
  return {
    schema: 'orion-clipping-destination-publish-submit-review.v1',
    approval_id: 'clipping-publish-submit-fedcba0987654321',
    review_id: 'clipping-review-fedcba0987654321',
    review_manifest_sha256: '1'.repeat(64),
    destination_binding_sha256: '2'.repeat(64),
    campaign_title: 'Instagram campaign',
    discord_thread_id: '1581993003495587911',
    marketplace_key: 'content-rewards',
    marketplace_permission_revision: '3'.repeat(64),
    campaign: {
      id: CAMPAIGN_ID,
      revision_hash: REVISION,
      external_campaign_id: 'campaign-1',
      url: 'https://contentrewards.com/c/campaigns/campaign-1',
    },
    preview: {
      publication_id: 'clip-preview-instagram',
      account_key: 'rovlix-youtube',
      youtube_video_id: 'youtube-review-1',
      preview_url: 'https://youtube.com/shorts/youtube-review-1',
      render_sha256: '4'.repeat(64),
    },
    destination: {
      platform: 'instagram_reels',
      account_key: 'rovlix-instagram',
      publication_adapter: 'instagram_graph_api',
      copy: {
        title: 'Instagram title',
        caption: 'Instagram caption',
        tags: [],
        disclosure: 'Campaign clip',
      },
    },
    created_at: NOW.toISOString(),
  };
}

function campaignStore() {
  const jobs = [];
  const campaign = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-1',
  };
  return {
    jobs,
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
    async enqueuePublishAndSubmit(input) {
      jobs.push(structuredClone(input));
      return { id: 'publish-job-1', status: 'queued' };
    },
  };
}

function publicationStore(exactManifest) {
  const manifestSha256 = createClippingPublishSubmitManifestHash(exactManifest);
  const deferred = exactManifest.schema === 'orion-clipping-destination-publish-submit-review.v1';
  const state = {
    id: deferred ? exactManifest.preview.publication_id : exactManifest.submission_request.publication.id,
    external_id: deferred ? exactManifest.preview.youtube_video_id : exactManifest.submission_request.publication.external_id,
    status: 'review',
    metadata: {
      workflow_state: 'preview_ready',
      clipping_publish_submit: {
        manifest_sha256: manifestSha256,
        request_sha256: deferred
          ? exactManifest.destination_binding_sha256
          : exactManifest.submission_preflight.request_sha256,
        form_fingerprint: deferred
          ? 'pending_after_destination_publication'
          : exactManifest.submission_preflight.form_fingerprint,
      },
    },
  };
  return {
    state,
    async fetchPublicationById() { return structuredClone(state); },
    async decideClippingPublishSubmit({ patch }) {
      Object.assign(state, structuredClone(patch));
      return structuredClone(state);
    },
  };
}

function approvalDecision(overrides = {}) {
  return {
    decision: 'approve',
    actor: 'Operator',
    actorId: 'operator-1',
    channelId: '1581993003495587911',
    messageId: 'message-1',
    interactionId: 'interaction-1',
    reason: '',
    ...overrides,
  };
}

test('Publish & Submit approval records the exact decision before idempotent enqueue', async () => {
  const exactManifest = manifest();
  const campaigns = campaignStore();
  const publications = publicationStore(exactManifest);
  const task = buildClippingPublishSubmitTask(exactManifest, {
    manifestPath: '/Volumes/T7/ORION/clipping/manifests/approval.json',
    discordMessageId: 'message-1',
  });
  const result = await persistClippingPublishSubmitDecision({
    task,
    decision: approvalDecision(),
    config: {},
    publicationStore: publications,
    campaignStore: campaigns,
    manifestLoader: async () => exactManifest,
    now: NOW,
  });
  assert.equal(result.job.id, 'publish-job-1');
  assert.equal(publications.state.metadata.workflow_state, 'publish_submit_queued');
  assert.equal(publications.state.metadata.clipping_publish_submit_decision.decision, 'approved');
  assert.equal(campaigns.jobs.length, 1);
  assert.equal(campaigns.jobs[0].approvalManifestPath, task.clipping_publish_submit.manifest_path);
  assert.equal(campaigns.jobs[0].discordMessageId, 'message-1');
});

test('Publish & Submit rejects stale Discord message references before durable mutation', async () => {
  const exactManifest = manifest();
  const campaigns = campaignStore();
  const publications = publicationStore(exactManifest);
  const task = buildClippingPublishSubmitTask(exactManifest, {
    manifestPath: '/Volumes/T7/ORION/clipping/manifests/approval.json',
    discordMessageId: 'message-1',
  });
  await assert.rejects(() => persistClippingPublishSubmitDecision({
    task,
    decision: approvalDecision({ messageId: 'stale-message' }),
    config: {},
    publicationStore: publications,
    campaignStore: campaigns,
    manifestLoader: async () => exactManifest,
    now: NOW,
  }), /stale or unexpected Discord message/u);
  assert.equal(campaigns.jobs.length, 0);
  assert.equal(publications.state.metadata.workflow_state, 'preview_ready');
});

test('Publish & Submit feedback keeps publication disabled and does not enqueue', async () => {
  const exactManifest = manifest();
  const campaigns = campaignStore();
  const publications = publicationStore(exactManifest);
  const task = buildClippingPublishSubmitTask(exactManifest, {
    manifestPath: '/Volumes/T7/ORION/clipping/manifests/approval.json',
    discordMessageId: 'message-1',
  });
  const result = await persistClippingPublishSubmitDecision({
    task,
    decision: approvalDecision({ decision: 'reject', reason: 'Move the hook caption higher.' }),
    config: {},
    publicationStore: publications,
    campaignStore: campaigns,
    manifestLoader: async () => exactManifest,
    now: NOW,
  });
  assert.equal(result.job, null);
  assert.equal(result.cleanupRequired, true);
  assert.equal(publications.state.metadata.workflow_state, 'revision_requested');
  assert.equal(campaigns.jobs.length, 0);
});

test('one Discord approval queues Instagram publication and later exact submission while preview stays unlisted', async () => {
  const exactManifest = instagramManifest();
  const campaigns = campaignStore();
  const publications = publicationStore(exactManifest);
  publications.state.account_key = 'rovlix-youtube';
  publications.state.visibility = 'unlisted';
  const task = buildClippingPublishSubmitTask(exactManifest, {
    manifestPath: '/Volumes/T7/ORION/clipping/manifests/instagram-approval.json',
    discordMessageId: 'message-1',
  });
  const result = await persistClippingPublishSubmitDecision({
    task,
    decision: approvalDecision(),
    config: {},
    publicationStore: publications,
    campaignStore: campaigns,
    manifestLoader: async () => exactManifest,
    now: NOW,
  });
  assert.equal(result.job.id, 'publish-job-1');
  assert.equal(publications.state.visibility, 'unlisted');
  assert.equal(campaigns.jobs[0].destinationPlatform, 'instagram_reels');
  assert.equal(campaigns.jobs[0].maxAttempts, 12);
  assert.equal(campaigns.jobs[0].submissionRequestSha256, exactManifest.destination_binding_sha256);
});
