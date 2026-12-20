import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMarketplaceSubmissionRequestHash } from '../src/marketplace-submission-contract.mjs';
import { createClippingPublishSubmitManifestHash } from '../src/publish-submit-review.mjs';
import { runClippingPublishSubmitWorkerOnce } from '../src/publish-submit-worker.mjs';
import { CLIPPING_WORKSPACE_DIRECTORIES } from '../src/source-workspace.mjs';

const CAMPAIGN_ID = '11111111-1111-4111-8111-111111111111';
const REVISION = 'a'.repeat(64);
const NOW = new Date('2026-12-18T12:05:00.000Z');

function manifest() {
  const request = {
    schema: 'orion-marketplace-submission-request.v1',
    marketplace_key: 'content-rewards',
    marketplace_permission_revision: 'c'.repeat(64),
    campaign: {
      id: CAMPAIGN_ID,
      revision_hash: REVISION,
      external_campaign_id: 'campaign-1',
      url: 'https://contentrewards.com/c/campaigns/campaign-1',
    },
    destination: { platform: 'instagram_reels', account_key: 'rovlix-instagram' },
    publication: {
      id: 'instagram-publication-1',
      external_id: '17890000000001',
      url_identity: 'shortcode123',
      public_url: 'https://www.instagram.com/reel/shortcode123/',
      channel_id: 'ig-user-1',
      render_sha256: 'd'.repeat(64),
      review_manifest_sha256: 'b'.repeat(64),
    },
  };
  return {
    schema: 'orion-clipping-publish-submit-review.v1',
    approval_id: 'clipping-publish-submit-1234567890abcdef',
    review_id: 'clipping-review-1234567890abcdef',
    review_manifest_sha256: 'b'.repeat(64),
    campaign_title: 'Instagram campaign',
    discord_thread_id: '1581993003495587911',
    submission_request: request,
    submission_preflight: {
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
    },
    review_transport_cleanup: {
      enabled: true,
      trigger: 'after_destination_publication_and_submission_verified',
      platform: 'youtube_unlisted',
      publication_id: 'preview-1',
      account_key: 'rovlix-youtube',
      youtube_video_id: 'youtube-1',
      preview_url: 'https://youtube.com/shorts/youtube-1',
    },
    created_at: NOW.toISOString(),
  };
}

test('exact Instagram submission job submits the verified permalink without publishing YouTube', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orion-instagram-submission-'));
  for (const directory of CLIPPING_WORKSPACE_DIRECTORIES) await mkdir(join(root, directory));
  const artifactDirectory = join(root, 'manifests', CAMPAIGN_ID, 'review-1');
  await mkdir(artifactDirectory, { recursive: true });
  const exactManifest = manifest();
  const manifestPath = join(artifactDirectory, 'instagram-submission-execution.json');
  await writeFile(manifestPath, `${JSON.stringify(exactManifest, null, 2)}\n`, 'utf8');
  const manifestSha256 = createClippingPublishSubmitManifestHash(exactManifest);
  const parentManifestSha256 = 'e'.repeat(64);
  const request = exactManifest.submission_request;
  const job = {
    id: 'submission-job-1',
    job_type: 'submit_published_clip',
    status: 'running',
    claim_token: 'claim-1',
    idempotency_key: 'idem-1',
    input_ref: {
      campaign_id: CAMPAIGN_ID,
      campaign_revision_hash: REVISION,
      publication_id: request.publication.id,
      publication_external_id: request.publication.external_id,
      submission_request_sha256: exactManifest.submission_preflight.request_sha256,
      form_fingerprint: exactManifest.submission_preflight.form_fingerprint,
      approval_manifest_path: manifestPath,
      approval_manifest_sha256: manifestSha256,
      discord_thread_id: exactManifest.discord_thread_id,
      discord_message_id: 'message-1',
      destination_platform: 'instagram_reels',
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
    async claimClippingJobsByType({ jobTypes }) {
      assert.deepEqual(jobTypes, ['publish_and_submit_clip', 'submit_published_clip']);
      return [job];
    },
    async getCampaignRevision() { return campaign; },
    async getLatestCampaignRevision() { return campaign; },
    async completeClaimedJob(input) { this.completed.push(structuredClone(input)); },
    async markClaimedJobForReview() { throw new Error('not expected'); },
  };
  const publicationStore = {
    current: {
      id: request.publication.id,
      external_id: request.publication.external_id,
      status: 'published',
      public_url: request.publication.public_url,
      metadata: {
        workflow_state: 'published_submission_queued',
        clipping_publish_submit: {
          manifest_sha256: manifestSha256,
          parent_approval_manifest_sha256: parentManifestSha256,
        },
        clipping_publish_submit_decision: {
          decision: 'approved',
          approval_manifest_sha256: parentManifestSha256,
        },
      },
    },
    async fetchPublicationById() { return structuredClone(this.current); },
    async updatePublication(_id, patch) {
      this.current = { ...this.current, ...structuredClone(patch) };
      return structuredClone(this.current);
    },
  };
  let submissionCount = 0;
  let youtubePublishCount = 0;
  let cleanupCount = 0;
  const workerOptions = {
    config: {
      archive_root: root,
      media: { minimum_free_bytes: 0 },
      marketplaces: [{ key: 'content-rewards', submission: {} }],
    },
    runtimeConfig: { env: {}, runtimePaths: { logsDir: root } },
    publicationProfiles: [],
    projectRoot: root,
    workspaceOptions: { allowNonT7Root: true },
    store: campaignStore,
    publicationStore,
    now: NOW,
    dependencies: {
      publishYoutube: async () => { youtubePublishCount += 1; },
      cleanupReviewTransport: async ({ cleanup }) => {
        cleanupCount += 1;
        assert.equal(cleanup.youtube_video_id, 'youtube-1');
        return {
          status: 'deleted_and_verified',
          receipt: {
            schema: 'orion-clipping-review-transport-cleanup.v1',
            state: 'deleted_and_verified',
            youtube_video_id: cleanup.youtube_video_id,
          },
        };
      },
      resolveSubmissionAdapter: () => ({
        execute: async ({ intent, request: submitted }) => {
          submissionCount += 1;
          assert.equal(intent.job_type, 'submit_published_clip');
          assert.equal(submitted.publication.public_url, request.publication.public_url);
          return {
            status: 'submitted_and_verified',
            submit_attempted: true,
            retry_without_reconciliation: false,
            request_sha256: exactManifest.submission_preflight.request_sha256,
            form_fingerprint: exactManifest.submission_preflight.form_fingerprint,
            publication_id: request.publication.id,
            public_url: request.publication.public_url,
            verified_at: NOW.toISOString(),
            readback: { matching_link_count: 1 },
          };
        },
      }),
      editDiscord: async () => ({ posted: true }),
    },
  };
  try {
    const result = await runClippingPublishSubmitWorkerOnce(workerOptions);
    assert.equal(result.status, 'completed');
    assert.equal(submissionCount, 1);
    assert.equal(youtubePublishCount, 0);
    assert.equal(cleanupCount, 1);
    assert.equal(publicationStore.current.metadata.workflow_state, 'published_and_submitted');
    assert.equal(campaignStore.completed.length, 1);
    assert.equal(
      campaignStore.completed[0].outputRef.review_transport_cleanup_status,
      'deleted_and_verified',
    );
    const restarted = await runClippingPublishSubmitWorkerOnce(workerOptions);
    assert.equal(restarted.status, 'completed');
    assert.equal(submissionCount, 1, 'a persisted verified submission must not be submitted twice');
    assert.equal(cleanupCount, 2, 'restart resumes the idempotent cleanup stage');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
