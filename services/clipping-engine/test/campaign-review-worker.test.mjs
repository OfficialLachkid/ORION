import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCampaignRevisionHash, normalizeCampaignImport } from '../src/campaign-contract.mjs';
import {
  runCampaignQualificationWorkerOnce,
  startJobHeartbeat,
} from '../src/campaign-review-worker.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { TEST_NOW, testCampaign } from './fixtures.mjs';
import { emptyCampaignAccountRequirements } from '../src/campaign-account-requirements.mjs';

function campaignRow(overrides = {}) {
  const fixture = testCampaign();
  const campaign = normalizeCampaignImport({
    ...fixture,
    title: 'Turning Characters Into Cash',
    brief: 'Create short videos about Lucia and an AI character service.',
    evidence: {
      ...fixture.evidence,
      urls: ['https://app.notion.com/p/GTA-VI-Lucia-campaign-rules'],
      topic_matches: [{
        kind: 'include',
        term: 'GTA VI',
        evidence_url: 'https://app.notion.com/p/GTA-VI-Lucia-campaign-rules',
        evidence_text: 'GTA VI Lucia campaign rules',
      }],
    },
    ...overrides,
  });
  const revisionHash = createCampaignRevisionHash(campaign);
  return {
    id: 'campaign-id',
    marketplace_key: campaign.marketplace_key,
    external_campaign_id: campaign.external_campaign_id,
    search_profile_key: campaign.search_profile_key,
    source_url: campaign.source_url,
    revision_hash: revisionHash,
    evidence_manifest_path: null,
    terms_summary: campaign,
  };
}

async function enabledConfig() {
  const config = await loadClippingEngineConfig();
  config.enabled = true;
  config.search_profiles.find((profile) => profile.key === 'gaming-gta-vi-pilot').enabled = true;
  return config;
}

test('qualification worker posts one exact-revision card and leaves media disabled', async () => {
  const config = await enabledConfig();
  const row = campaignRow();
  const calls = [];
  const persisted = [];
  const store = {
    claimClippingJobs: async () => [{
      id: 'job-id',
      job_type: 'qualify_campaign',
      claim_token: 'claim-token',
      input_ref: { campaign_id: row.id, revision_hash: row.revision_hash },
    }],
    getCampaignRevision: async (binding) => {
      assert.deepEqual(binding, { campaignId: row.id, revisionHash: row.revision_hash });
      return row;
    },
    markClaimedJobAwaitingReview: async (input) => { calls.push(['awaiting', input]); },
    markClaimedJobForReview: async (input) => { calls.push(['review', input]); },
    completeClaimedJob: async (input) => { calls.push(['complete', input]); },
  };
  const result = await runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: { clipping: 'clipping-channel-id' }, env: {} },
    store,
    projectRoot: process.cwd(),
    asOf: TEST_NOW,
    acquireLock: () => () => { calls.push(['released']); },
    inspectModel: async () => ({ installed: true }),
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 82,
      recommendation: 'shortlist',
      reasons: ['Strong pilot fit.'],
      risks: [],
    }] }),
    persistPendingTask: (_runtime, task) => { persisted.push(task); },
    removePendingTask: () => { throw new Error('pending task should not be removed'); },
    sendDiscord: async (_runtime, channelId, payload) => {
      assert.equal(channelId, 'clipping-channel-id');
      assert.equal(payload.enforce_nonce, true);
      assert.equal(payload.nonce, `clip-${row.revision_hash.slice(0, 20)}`);
      assert.deepEqual(payload.allowed_mentions, { parse: [] });
      return { posted: true, messageId: 'discord-message-id' };
    },
  });
  assert.equal(result.status, 'awaiting_campaign_decision');
  assert.equal(result.revision_hash, row.revision_hash);
  assert.equal(calls.filter(([kind]) => kind === 'complete').length, 0);
  assert.equal(persisted.length, 2);
  assert.equal(persisted[0].clipping_campaign_decision.job_id, 'job-id');
  assert.equal(persisted[1].clipping_campaign_decision.discord_message_id, 'discord-message-id');
  assert.equal(calls.filter(([kind]) => kind === 'awaiting').length, 1);
  assert.equal(calls.filter(([kind]) => kind === 'review').length, 0);
  assert.equal(JSON.stringify(result).includes('render'), false);
  assert.equal(calls.at(-1)[0], 'released');
});

test('qualification worker never posts a campaign with required account warm-up', async () => {
  const config = await enabledConfig();
  const requirements = emptyCampaignAccountRequirements('not_stated');
  requirements.warmup = {
    status: 'required',
    minimum_duration_days: 7,
    evidence_url: 'https://app.notion.com/p/Account-Warmup',
    evidence_text: 'Complete the 7-day account warm-up before posting.',
  };
  const row = campaignRow({ account_requirements: requirements });
  const completed = [];
  let modelCalled = false;
  let discordCalled = false;
  const result = await runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: { clipping: 'clipping-channel-id' }, env: {} },
    asOf: TEST_NOW,
    store: {
      claimClippingJobs: async () => [{
        id: 'job-id', job_type: 'qualify_campaign', claim_token: 'claim-token',
        input_ref: { campaign_id: row.id, revision_hash: row.revision_hash },
      }],
      getCampaignRevision: async () => row,
      completeClaimedJob: async (input) => { completed.push(input); },
    },
    qualifyCampaigns: async () => { modelCalled = true; return { assessments: [] }; },
    sendDiscord: async () => { discordCalled = true; return { posted: true }; },
  });
  assert.equal(result.status, 'not_shortlisted');
  assert.equal(completed[0].receipt.outcome, 'not_shortlisted');
  assert.equal(modelCalled, false);
  assert.equal(discordCalled, false);
});

test('job heartbeat renews only the active database lease and surfaces a lost claim', async () => {
  let calls = 0;
  const heartbeat = startJobHeartbeat({
    store: {
      heartbeatClaimedJob: async (input) => {
        calls += 1;
        assert.equal(input.jobId, 'job-id');
        assert.equal(input.claimToken, 'claim-token');
        return false;
      },
    },
    job: { id: 'job-id', claim_token: 'claim-token' },
    intervalMs: 1,
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  await assert.rejects(() => heartbeat.assertHealthy(), /lost its active claim/u);
  await heartbeat.stop();
  assert.ok(calls > 0);
});

test('qualification worker fails before claiming when the clipping channel is not configured', async () => {
  const config = await enabledConfig();
  let claimed = false;
  await assert.rejects(() => runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: {}, env: {} },
    store: { claimClippingJobs: async () => { claimed = true; return []; } },
  }), /DISCORD_CLIPPING_CHANNEL_ID/u);
  assert.equal(claimed, false);
});

test('qualification worker respects the disabled engine kill switch before claiming', async () => {
  const config = await loadClippingEngineConfig();
  let claimed = false;
  await assert.rejects(() => runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: { clipping: 'channel-id' }, env: {} },
    store: { claimClippingJobs: async () => { claimed = true; return []; } },
  }), /must be enabled/u);
  assert.equal(claimed, false);
});

test('qualification worker defers a different clipping job type without consuming it', async () => {
  const config = await enabledConfig();
  let deferred;
  const result = await runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: { clipping: 'channel-id' }, env: {} },
    asOf: TEST_NOW,
    store: {
      claimClippingJobs: async () => [{
        id: 'join-job',
        job_type: 'join_campaign_for_inspection',
        claim_token: 'claim-token',
      }],
      deferClaimedJob: async (input) => { deferred = input; },
    },
  });
  assert.equal(result.status, 'incompatible_job_deferred');
  assert.equal(deferred.jobId, 'join-job');
  assert.equal(deferred.nextRetryAt, '2026-12-01T10:05:00.000Z');
});

test('Discord post failure moves the claimed job to durable review', async () => {
  const config = await enabledConfig();
  const row = campaignRow();
  const review = [];
  const removed = [];
  const result = await runCampaignQualificationWorkerOnce({
    config,
    runtimeConfig: { channelIds: { clipping: 'channel-id' }, env: {} },
    store: {
      claimClippingJobs: async () => [{
        id: 'job-id', job_type: 'qualify_campaign', claim_token: 'claim-token',
        input_ref: { campaign_id: row.id, revision_hash: row.revision_hash },
      }],
      getCampaignRevision: async () => row,
      markClaimedJobForReview: async (input) => { review.push(input); },
      completeClaimedJob: async () => {},
    },
    asOf: TEST_NOW,
    acquireLock: () => () => {},
    inspectModel: async () => ({}),
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 70,
      recommendation: 'review',
      reasons: ['Canary only.'],
      risks: [],
    }] }),
    persistPendingTask: () => {},
    removePendingTask: (_runtime, taskId) => { removed.push(taskId); },
    sendDiscord: async () => ({ posted: false, reason: 'discord_api_503' }),
  });
  assert.equal(result.status, 'discord_post_review');
  assert.deepEqual(removed, [`TASK-CLIP-CAMPAIGN-${row.revision_hash.slice(0, 16).toUpperCase()}`]);
  assert.equal(review.length, 1);
  assert.match(review[0].error, /discord_api_503/u);
});
