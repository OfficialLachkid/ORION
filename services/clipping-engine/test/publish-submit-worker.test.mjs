import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createClippingPublishSubmitManifestHash,
} from '../src/publish-submit-review.mjs';
import { runClippingPublishSubmitWorkerOnce } from '../src/publish-submit-worker.mjs';
import { CLIPPING_WORKSPACE_DIRECTORIES } from '../src/source-workspace.mjs';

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

function publicationProfile() {
  return {
    id: 'channel-rovlix',
    account_key: 'rovlix-youtube',
    youtube: {
      channel_id: 'channel-1',
      oauth_client_secret_path: 'config/youtube/client-secret.json',
      oauth_refresh_token_env: 'YOUTUBE_ROVLIX_REFRESH_TOKEN',
    },
  };
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'orion-publish-submit-'));
  for (const directory of CLIPPING_WORKSPACE_DIRECTORIES) await mkdir(join(root, directory));
  const artifactDirectory = join(root, 'manifests', CAMPAIGN_ID, 'review-1');
  await mkdir(artifactDirectory, { recursive: true });
  const exactManifest = manifest();
  const manifestPath = join(artifactDirectory, 'publish-submit-approval.json');
  await writeFile(manifestPath, `${JSON.stringify(exactManifest, null, 2)}\n`, 'utf8');
  return { root, artifactDirectory, exactManifest, manifestPath };
}

function stores(work, submissionStatus = 'submitted_and_verified') {
  const manifestSha256 = createClippingPublishSubmitManifestHash(work.exactManifest);
  const request = work.exactManifest.submission_request;
  const job = {
    id: 'job-1',
    job_type: 'publish_and_submit_clip',
    status: 'running',
    claim_token: 'claim-1',
    idempotency_key: 'idem-1',
    input_ref: {
      campaign_id: CAMPAIGN_ID,
      campaign_revision_hash: REVISION,
      publication_id: request.publication.id,
      publication_external_id: request.publication.external_id,
      submission_request_sha256: work.exactManifest.submission_preflight.request_sha256,
      form_fingerprint: work.exactManifest.submission_preflight.form_fingerprint,
      approval_manifest_path: work.manifestPath,
      approval_manifest_sha256: manifestSha256,
      discord_thread_id: work.exactManifest.discord_thread_id,
      discord_message_id: 'message-1',
    },
  };
  const campaign = {
    id: CAMPAIGN_ID,
    revision_hash: REVISION,
    status: 'accepted',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'campaign-1',
  };
  const campaignStore = {
    completed: [],
    reviewed: [],
    async claimClippingJobsByType() { return [structuredClone(job)]; },
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
    async completeClaimedJob(input) { this.completed.push(structuredClone(input)); return true; },
    async markClaimedJobForReview(input) { this.reviewed.push(structuredClone(input)); return true; },
  };
  const publication = {
    id: request.publication.id,
    external_id: request.publication.external_id,
    status: 'review',
    visibility: 'unlisted',
    metadata: {
      workflow_state: 'publish_submit_queued',
      clipping_publish_submit: { manifest_sha256: manifestSha256 },
      clipping_publish_submit_decision: {
        decision: 'approved',
        approval_manifest_sha256: manifestSha256,
      },
    },
  };
  const publicationStore = {
    current: publication,
    async fetchPublicationById() { return structuredClone(this.current); },
    async updatePublication(_id, patch) {
      this.current = { ...this.current, ...structuredClone(patch) };
      return structuredClone(this.current);
    },
  };
  const adapter = {
    async execute({ intent }) {
      assert.equal(intent.id, job.id);
      return {
        status: submissionStatus,
        submit_attempted: true,
        retry_without_reconciliation: false,
        request_sha256: work.exactManifest.submission_preflight.request_sha256,
        form_fingerprint: work.exactManifest.submission_preflight.form_fingerprint,
        publication_id: request.publication.id,
        public_url: request.publication.public_url,
        verified_at: submissionStatus === 'submitted_and_verified' ? NOW.toISOString() : null,
        readback: { matching_link_count: submissionStatus === 'submitted_and_verified' ? 1 : 0 },
      };
    },
  };
  return { campaignStore, publicationStore, adapter };
}

function config(root) {
  return {
    archive_root: root,
    media: { minimum_free_bytes: 0 },
    marketplaces: [{
      key: 'content-rewards',
      submission: {
        mode: 'operator_authorized_browser',
        authorization: 'operator_authorized',
        permission_evidence: {
          source_url: 'https://contentrewards.com',
          verified_at: '2026-12-01T00:00:00.000Z',
        },
      },
    }],
  };
}

test('durable worker publishes once, submits once, reads back, and completes the exact job', async () => {
  const work = await workspace();
  const state = stores(work);
  let visibility = 'unlisted';
  let publishCount = 0;
  const discordStates = [];
  try {
    const result = await runClippingPublishSubmitWorkerOnce({
      config: config(work.root),
      runtimeConfig: {
        env: { YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
        runtimePaths: { logsDir: work.root },
      },
      publicationProfiles: [publicationProfile()],
      store: state.campaignStore,
      publicationStore: state.publicationStore,
      projectRoot: work.root,
      workspaceOptions: { allowNonT7Root: true },
      now: NOW,
      dependencies: {
        loadCredentials: async () => ({ clientId: 'id', clientSecret: 'secret' }),
        fetchYoutube: async () => ({
          found: true,
          externalId: 'youtube-1',
          privacyStatus: visibility,
          channelId: 'channel-1',
          publicUrl: 'https://youtube.com/shorts/youtube-1',
        }),
        publishYoutube: async () => { publishCount += 1; visibility = 'public'; },
        resolveSubmissionAdapter: () => state.adapter,
        editDiscord: async (_runtime, _thread, _message, payload) => {
          discordStates.push(payload.embeds[0].fields[0].value);
          return { posted: true };
        },
      },
    });
    assert.equal(result.status, 'completed');
    assert.equal(publishCount, 1);
    assert.equal(state.campaignStore.completed.length, 1);
    assert.equal(state.campaignStore.reviewed.length, 0);
    assert.equal(state.publicationStore.current.metadata.workflow_state, 'published_and_submitted');
    assert.deepEqual(discordStates, ['`published_and_submitted`']);
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});

test('ambiguous marketplace submission leaves the public video in durable manual review without retry', async () => {
  const work = await workspace();
  const state = stores(work, 'submission_outcome_uncertain');
  let visibility = 'unlisted';
  try {
    const result = await runClippingPublishSubmitWorkerOnce({
      config: config(work.root),
      runtimeConfig: {
        env: { YOUTUBE_ROVLIX_REFRESH_TOKEN: 'refresh' },
        runtimePaths: { logsDir: work.root },
      },
      publicationProfiles: [publicationProfile()],
      store: state.campaignStore,
      publicationStore: state.publicationStore,
      projectRoot: work.root,
      workspaceOptions: { allowNonT7Root: true },
      now: NOW,
      dependencies: {
        loadCredentials: async () => ({}),
        fetchYoutube: async () => ({
          found: true,
          externalId: 'youtube-1',
          privacyStatus: visibility,
          channelId: 'channel-1',
          publicUrl: 'https://youtube.com/shorts/youtube-1',
        }),
        publishYoutube: async () => { visibility = 'public'; },
        resolveSubmissionAdapter: () => state.adapter,
        editDiscord: async () => ({ posted: true }),
      },
    });
    assert.equal(result.status, 'review');
    assert.equal(result.workflow_state, 'marketplace_submission_uncertain');
    assert.equal(state.campaignStore.completed.length, 0);
    assert.equal(state.campaignStore.reviewed.length, 1);
    assert.equal(state.campaignStore.reviewed[0].receipt.retry_without_reconciliation, false);
    assert.equal(state.publicationStore.current.status, 'published');
  } finally {
    await rm(work.root, { recursive: true, force: true });
  }
});
