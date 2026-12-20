import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMarketplaceSubmissionRequestHash } from '../src/marketplace-submission-contract.mjs';
import { createClippingPublishSubmitManifestHash } from '../src/publish-submit-review.mjs';
import { runInstagramPublishSubmitJob } from '../src/instagram-publish-submit-worker.mjs';

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const NOW = new Date('2026-12-18T12:00:00.000Z');

function manifest() {
  return {
    schema: 'orion-clipping-destination-publish-submit-review.v1',
    approval_id: 'clipping-publish-submit-1234567890abcdef',
    review_id: 'clipping-review-1234567890abcdef',
    review_manifest_sha256: 'b'.repeat(64),
    destination_binding_sha256: 'c'.repeat(64),
    campaign_title: 'Instagram campaign',
    discord_thread_id: '1581993003495587911',
    marketplace_key: 'content-rewards',
    marketplace_permission_revision: 'd'.repeat(64),
    campaign: {
      id: CAMPAIGN_ID,
      revision_hash: REVISION,
      external_campaign_id: 'campaign-1',
      url: 'https://contentrewards.com/c/campaigns/campaign-1',
    },
    preview: {
      publication_id: 'preview-1',
      account_key: 'rovlix-youtube',
      youtube_video_id: 'youtube-1',
      preview_url: 'https://youtube.com/shorts/youtube-1',
      render_sha256: 'e'.repeat(64),
      delete_after_verified_external_submission: true,
    },
    destination: {
      platform: 'instagram_reels',
      account_key: 'rovlixo-instagram',
      publication_adapter: 'instagram_graph_api',
      copy: {
        title: 'Campaign insight',
        caption: 'Exact approved Instagram caption',
        tags: ['campaign'],
        disclosure: 'Campaign clip',
      },
    },
    created_at: NOW.toISOString(),
  };
}

function sourceProfile() {
  return {
    account_key: 'rovlix-youtube',
    metadata: {
      publisher: {
        targets: [{
          platform: 'instagram_reels',
          account_key: 'rovlixo-instagram',
          enabled: true,
          schedule_mode: 'immediate',
          delivery_provider: 'instagram_graph',
          visibility: 'public',
          instagram: {
            user_id: 'ig-user-1',
            expected_username: 'rovlixo',
            access_token_env: 'INSTAGRAM_ROVLIXO_ACCESS_TOKEN',
            share_to_feed: true,
          },
        }],
      },
    },
  };
}

async function setup({ processing = false } = {}) {
  const exactManifest = manifest();
  const manifestSha256 = createClippingPublishSubmitManifestHash(exactManifest);
  const root = await mkdtemp(join(tmpdir(), 'orion-instagram-publish-submit-'));
  await mkdir(join(root, 'artifacts'));
  const preview = {
    id: 'preview-1',
    video_id: 'video-1',
    platform: 'youtube_shorts',
    account_key: 'rovlix-youtube',
    external_id: 'youtube-1',
    preview_url: 'https://youtube.com/shorts/youtube-1',
    visibility: 'unlisted',
    metadata: {
      render_path: join(root, 'clip.mp4'),
      clipping_publish_submit: { manifest_sha256: manifestSha256 },
      clipping_publish_submit_decision: {
        decision: 'approved',
        approval_manifest_sha256: manifestSha256,
        operator_id: 'operator-1',
        operator_name: 'Operator',
        decided_at: NOW.toISOString(),
      },
    },
  };
  const child = {
    id: 'instagram-child-1',
    video_id: 'video-1',
    platform: 'instagram_reels',
    account_key: 'rovlixo-instagram',
    status: processing ? 'publishing' : 'queued',
    external_id: processing ? 'container-1' : '',
    public_url: '',
    metadata: { workflow_state: processing ? 'publishing' : 'queued' },
  };
  const publications = new Map([[preview.id, preview], [child.id, child]]);
  const publicationStore = {
    async fetchPublicationById(id) { return structuredClone(publications.get(id) || null); },
    async fetchVideoById() { return { id: 'video-1', render: { output_path: preview.metadata.render_path } }; },
    async updatePublication(id, patch) {
      const next = { ...publications.get(id), ...structuredClone(patch) };
      publications.set(id, next);
      return structuredClone(next);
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
    deferred: [],
    completed: [],
    submissions: [],
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
    async deferClaimedJob(input) { this.deferred.push(structuredClone(input)); },
    async completeClaimedJob(input) { this.completed.push(structuredClone(input)); },
    async enqueueMarketplaceSubmission(input) {
      this.submissions.push(structuredClone(input));
      return { id: 'submission-job-1' };
    },
  };
  const job = {
    id: 'publish-job-1',
    job_type: 'publish_and_submit_clip',
    status: 'running',
    claim_token: 'claim-1',
    input_ref: {
      campaign_id: CAMPAIGN_ID,
      campaign_revision_hash: REVISION,
      publication_id: preview.id,
      publication_external_id: preview.external_id,
      submission_request_sha256: exactManifest.destination_binding_sha256,
      form_fingerprint: 'pending_after_destination_publication',
      approval_manifest_sha256: manifestSha256,
      destination_platform: 'instagram_reels',
      discord_thread_id: exactManifest.discord_thread_id,
      discord_message_id: 'message-1',
    },
  };
  return {
    root,
    exactManifest,
    preview,
    child,
    publications,
    publicationStore,
    campaignStore,
    job,
  };
}

test('Instagram destination publishes from the exact review and queues an exact URL submission', async () => {
  const state = await setup();
  let approvedSettings = null;
  try {
    const result = await runInstagramPublishSubmitJob({
      job: state.job,
      manifest: state.exactManifest,
      config: { marketplaces: [{ key: 'content-rewards' }] },
      runtimeConfig: { env: {} },
      publicationProfiles: [sourceProfile()],
      projectRoot: state.root,
      campaignStore: state.campaignStore,
      publicationStore: state.publicationStore,
      artifactDirectory: join(state.root, 'artifacts'),
      now: NOW,
      editDiscord: async () => ({ posted: true }),
      resolveSubmissionAdapter: () => ({
        preflight: async ({ request }) => ({
          schema: 'orion-marketplace-submission-preflight.v1',
          status: 'ready',
          reason: 'ready',
          request_sha256: createMarketplaceSubmissionRequestHash(request),
          form_fingerprint: 'f'.repeat(64),
          form_contract: {
            dialog_heading: 'Submit clip',
            link_field_label: 'Link to your post',
            compliance_label: 'I followed the requirements',
            submit_label: 'Submit',
          },
          observed: {
            campaign_status: 'Open',
            budget_text: '$1,000 remaining',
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
      dependencies: {
        upsertTargets: async ({ approval }) => {
          approvedSettings = structuredClone(approval.instagramReels[0]);
          return [{ publication_id: state.child.id }];
        },
        executeInstagram: async () => {
          const current = state.publications.get(state.child.id);
          state.publications.set(state.child.id, {
            ...current,
            status: 'published',
            external_id: '17890000000001',
            public_url: 'https://www.instagram.com/reel/shortcode123/',
            metadata: { ...current.metadata, workflow_state: 'published' },
          });
          return [];
        },
      },
    });
    assert.equal(result.workflow_state, 'instagram_published_submission_queued');
    assert.equal(state.preview.visibility, 'unlisted');
    assert.equal(approvedSettings.caption, 'Exact approved Instagram caption');
    assert.equal(state.campaignStore.submissions.length, 1);
    assert.equal(state.campaignStore.submissions[0].publicationId, state.child.id);
    const execution = JSON.parse(await readFile(
      state.campaignStore.submissions[0].approvalManifestPath,
      'utf8',
    ));
    assert.deepEqual(execution.review_transport_cleanup, {
      enabled: true,
      trigger: 'after_destination_publication_and_submission_verified',
      platform: 'youtube_unlisted',
      publication_id: state.preview.id,
      account_key: state.preview.account_key,
      youtube_video_id: state.preview.external_id,
      preview_url: state.preview.preview_url,
    });
    assert.equal(state.campaignStore.completed.length, 1);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('Instagram processing defers the durable job instead of failing or republishing', async () => {
  const state = await setup({ processing: true });
  try {
    const result = await runInstagramPublishSubmitJob({
      job: state.job,
      manifest: state.exactManifest,
      config: { marketplaces: [{ key: 'content-rewards' }] },
      runtimeConfig: { env: {} },
      publicationProfiles: [sourceProfile()],
      projectRoot: state.root,
      campaignStore: state.campaignStore,
      publicationStore: state.publicationStore,
      artifactDirectory: join(state.root, 'artifacts'),
      now: NOW,
      editDiscord: async () => ({ posted: true }),
      resolveSubmissionAdapter: () => { throw new Error('not reached'); },
      dependencies: {
        upsertTargets: async () => [{ publication_id: state.child.id }],
        executeInstagram: async () => [],
      },
    });
    assert.equal(result.status, 'deferred');
    assert.equal(state.campaignStore.deferred.length, 1);
    assert.equal(state.campaignStore.deferred[0].nextRetryAt, '2026-12-18T12:00:30.000Z');
    assert.equal(state.campaignStore.submissions.length, 0);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});
