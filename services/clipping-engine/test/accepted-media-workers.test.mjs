import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { emptyCampaignAccountRequirements } from '../src/campaign-account-requirements.mjs';
import { runClippingSourceAcquisitionWorkerOnce } from '../src/source-acquisition-worker.mjs';
import {
  buildAcceptedClipReviewRequest,
  runClippingProductionWorkerOnce,
} from '../src/clip-production-worker.mjs';

const campaignId = 'c65ae041-64c9-4cec-a3c1-bc9731836aab';
const revisionHash = 'a'.repeat(64);
const decisionId = '9f93d752-e560-4c0c-9e29-c502249403de';
const sourceUrl = 'https://crusercontent.com/assets/campaign-video.mp4';
const now = new Date('2027-01-01T10:00:00.000Z');

function campaign() {
  return {
    id: campaignId, revision_hash: revisionHash, status: 'accepted',
    marketplace_key: 'content-rewards', external_campaign_id: 'external-1',
    search_profile_key: 'gaming', deadline_at: '2027-01-31T00:00:00Z',
    terms_summary: {
      title: 'Gameplay clipping campaign',
      account_requirements: emptyCampaignAccountRequirements('not_stated'),
      source: {
        media_urls: [sourceUrl],
        permission: { status: 'claimed', evidence_url: 'https://contentrewards.com/brief',
          evidence_text: 'Use our supplied video to make and post clips.' },
      },
      rights: {
        underlying_ip_basis: 'campaign_claimed_scope',
        commercial_redistribution: { status: 'claimed',
          evidence_url: 'https://contentrewards.com/brief',
          evidence_text: 'Use our supplied video to make and post clips.' },
      },
      distribution: { allowed_platforms: ['youtube_shorts'] },
      constraints: { cta: [], attribution: [], disclosure: [] },
    },
  };
}

function config() {
  return {
    enabled: true, media: { production_enabled: true, maximum_source_bytes: 1000,
      minimum_free_bytes: 1000 },
    search_profiles: [{ key: 'gaming', enabled: true, channel_profile_key: 'gaming-channel',
      composition_strategy: 'gameplay' }],
    channel_profiles: [{ key: 'gaming-channel', enabled: true,
      review: { preview: { enabled: true } },
      destinations: [{ platform: 'youtube_shorts', enabled: true,
        publication_adapter: 'youtube_api' }] }],
  };
}

function sourceJob() {
  return {
    id: 'source-job', claim_token: 'source-token', subject_id: campaignId,
    discord_channel_id: '1581992877427269815', discord_message_id: '123456789012345678',
    input_ref: { campaign_id: campaignId, revision_hash: revisionHash, decision_id: decisionId,
      source_contract_revision: 'clipping-source-acquisition-v1' },
  };
}

function sourceStore(job = sourceJob(), row = campaign()) {
  const calls = { completed: [], review: [], deferred: [] };
  return {
    calls,
    claimClippingJobsByType: async () => job ? [job] : [],
    getCampaignRevision: async () => row,
    getLatestCampaignRevision: async () => row,
    getCampaignDecision: async () => ({ decision: 'accepted', operator_id: 'operator-1',
      decided_at: now.toISOString() }),
    heartbeatClaimedJob: async () => true,
    completeClaimedJob: async (value) => { calls.completed.push(value); return true; },
    markClaimedJobForReview: async (value) => { calls.review.push(value); return true; },
    deferClaimedJob: async (value) => { calls.deferred.push(value); return true; },
  };
}

test('accepted exact campaign downloads one supplied file and queues one clip', async () => {
  const store = sourceStore();
  const prepared = [];
  let releaseCount = 0;
  const result = await runClippingSourceAcquisitionWorkerOnce({
    config: config(), store, now, acquireLock: () => () => { releaseCount += 1; },
    inspectWorkspace: () => ({ ready: true, free_bytes: 10000,
      paths: { quarantine: '/Volumes/T7/quarantine' } }),
    downloadSource: async () => ({ path: '/Volumes/T7/quarantine/source.mp4', size_bytes: 100 }),
    prepareSource: async (request) => {
      prepared.push(request);
      return { job: { id: 'clip-job' }, manifest_path: '/Volumes/T7/source.json',
        manifest_sha256: 'b'.repeat(64), source_sha256: 'c'.repeat(64) };
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.produce_clip_job_id, 'clip-job');
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].input.permission.basis, 'campaign_claimed_scope_operator_accepted');
  assert.equal(prepared[0].input.permission.accepted_by, 'operator-1');
  assert.equal(prepared[0].enqueue, true);
  assert.equal(store.calls.completed.length, 1);
  assert.equal(store.calls.review.length, 0);
  assert.equal(releaseCount, 1);
});

test('source worker refuses changed campaign revision before downloading', async () => {
  const store = sourceStore();
  store.getLatestCampaignRevision = async () => ({ ...campaign(), id: 'newer-id' });
  let downloadCount = 0;
  const result = await runClippingSourceAcquisitionWorkerOnce({
    config: config(), store, now, acquireLock: () => () => {},
    downloadSource: async () => { downloadCount += 1; },
  });
  assert.equal(result.status, 'review');
  assert.match(result.reason, /terms changed/u);
  assert.equal(downloadCount, 0);
  assert.equal(store.calls.review.length, 1);
});

test('source worker refuses a missing commercial claim without acquiring media', async () => {
  const row = campaign();
  row.terms_summary.rights.commercial_redistribution.status = 'missing';
  const store = sourceStore(sourceJob(), row);
  let downloadCount = 0;
  const result = await runClippingSourceAcquisitionWorkerOnce({
    config: config(), store, now, acquireLock: () => () => {},
    downloadSource: async () => { downloadCount += 1; },
  });
  assert.equal(result.status, 'review');
  assert.match(result.reason, /evidence-bound/u);
  assert.equal(downloadCount, 0);
  assert.equal(store.calls.review.length, 1);
});

test('source worker defers on shared T7 lock without claiming a job', async () => {
  let claims = 0;
  const result = await runClippingSourceAcquisitionWorkerOnce({
    config: config(), store: { claimClippingJobsByType: async () => { claims += 1; } },
    acquireLock: () => { throw new Error('Resource lock is already held'); },
  });
  assert.equal(result.status, 'deferred_resource_busy');
  assert.equal(claims, 0);
});

test('production request binds one allowed destination and keeps publication approval separate', () => {
  const request = buildAcceptedClipReviewRequest({
    campaign: campaign(), benchmark: { manifest_sha256: 'd'.repeat(64) }, config: config(),
  });
  assert.deepEqual(request.destinations.map((item) => item.platform), ['youtube_shorts']);
  assert.equal(request.known_quality_blockers.length, 0);
  const mismatch = campaign();
  mismatch.terms_summary.distribution.allowed_platforms = ['instagram_reels'];
  assert.throws(() => buildAcceptedClipReviewRequest({
    campaign: mismatch, benchmark: { manifest_sha256: 'd'.repeat(64) }, config: config(),
  }), /No enabled campaign destination/u);
});

test('production worker renders one clip and stops at Discord preview approval', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-accepted-media-'));
  try {
    const manifestPath = join(directory, 'benchmark.json');
    await writeFile(manifestPath, '{}');
    const row = campaign();
    const job = {
      id: 'clip-job', claim_token: 'clip-token', subject_id: `${campaignId}:${'e'.repeat(64)}`,
      input_ref: { campaign_id: campaignId, revision_hash: revisionHash,
        source_manifest_path: '/Volumes/T7/source.json', source_manifest_sha256: 'b'.repeat(64),
        composition_strategy: 'gameplay', production_contract_revision: 'clipping-production-v1' },
    };
    const store = sourceStore(job, row);
    let previewCount = 0;
    const result = await runClippingProductionWorkerOnce({
      config: config(), recipe: { enabled: true }, store, now,
      benchmark: async ({ request }) => {
        assert.equal(request.audio_handling.mode, 'preserve_for_review');
        return { status: 'rendered_review_required', quality: { hard_checks_passed: true },
          artifacts: { render_path: '/Volumes/T7/clip.mp4', render_sha256: 'f'.repeat(64) },
          manifest_path: manifestPath };
      },
      publishPreview: async () => {
        previewCount += 1;
        return { status: 'awaiting_publish_submit_approval', preview_url: 'https://youtu.be/preview',
          discord_message_id: '123456789012345678', discord_thread_id: '1581992877427269815',
          review_id: 'clipping-review-0000000000000001' };
      },
    });
    assert.equal(result.status, 'preview_ready');
    assert.equal(previewCount, 1);
    assert.equal(store.calls.completed.length, 1);
    assert.equal(store.calls.review.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('production worker defers a busy media lock with a durable retry instead of failing silently', async () => {
  const row = campaign();
  const job = {
    id: 'clip-job', claim_token: 'clip-token', subject_id: `${campaignId}:${'e'.repeat(64)}`,
    input_ref: { campaign_id: campaignId, revision_hash: revisionHash,
      source_manifest_path: '/Volumes/T7/source.json', source_manifest_sha256: 'b'.repeat(64),
      composition_strategy: 'gameplay', production_contract_revision: 'clipping-production-v1' },
  };
  const store = sourceStore(job, row);
  const result = await runClippingProductionWorkerOnce({
    config: config(), recipe: { enabled: true }, store, now,
    benchmark: async () => { throw new Error('Resource lock is already held: t7-heavy.lock'); },
    publishPreview: async () => { throw new Error('Preview must not be uploaded.'); },
  });
  assert.equal(result.status, 'deferred_resource_busy');
  assert.equal(store.calls.deferred.length, 1);
  assert.equal(store.calls.review.length, 0);
  assert.equal(store.calls.deferred[0].nextRetryAt, '2027-01-01T10:02:00.000Z');
});

test('production worker exposes editorial rejection and never uploads a preview', async () => {
  const row = campaign();
  const job = {
    id: 'clip-job', claim_token: 'clip-token', subject_id: `${campaignId}:${'e'.repeat(64)}`,
    input_ref: { campaign_id: campaignId, revision_hash: revisionHash,
      source_manifest_path: '/Volumes/T7/source.json', source_manifest_sha256: 'b'.repeat(64),
      composition_strategy: 'gameplay', production_contract_revision: 'clipping-production-v1' },
  };
  const store = sourceStore(job, row);
  const result = await runClippingProductionWorkerOnce({
    config: config(), recipe: { enabled: true }, store, now,
    benchmark: async () => ({ status: 'review_required', quality: { hard_checks_passed: false } }),
    publishPreview: async () => { throw new Error('Preview must not be uploaded.'); },
  });
  assert.equal(result.status, 'review');
  assert.equal(store.calls.review.length, 1);
  assert.equal(store.calls.completed.length, 0);
});
