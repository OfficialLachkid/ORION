import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildLocalQualificationBatches,
  routeDiscoveredCampaigns,
  scoreDiscoveredCampaignForInspection,
  selectInspectionJoinCandidates,
} from '../src/campaign-discovery.mjs';
import { ClippingCampaignStore } from '../src/campaign-store.mjs';
import {
  createMarketplacePermissionRevision,
  evaluateInspectionJoinAuthorization,
} from '../src/automation-policy.mjs';
import {
  buildContentRewardsDiscoveryRunCode,
  buildContentRewardsInspectionJoinRunCode,
  runContentRewardsInspectionJoin,
} from '../src/content-rewards-browser.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';

const NOW = new Date('2026-12-02T12:00:00.000Z');
const CAMPAIGN_URL = 'https://contentrewards.com/c/campaigns/example-campaign';

async function setup() {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const policyRevision = createMarketplacePermissionRevision(marketplace, 'inspection_join');
  return { config, marketplace, policyRevision };
}

test('broad discovery is read-only and can scan hundreds under time and scroll ceilings', () => {
  const code = buildContentRewardsDiscoveryRunCode({
    allowedOrigins: ['https://contentrewards.com'],
    limit: 500,
    maxScrollPasses: 40,
    maxRuntimeMs: 120000,
  });
  assert.match(code, /limit = 500/u);
  assert.match(code, /maxScrollPasses = 40/u);
  assert.match(code, /maxRuntimeMs = 120000/u);
  assert.match(code, /window\.scrollTo/u);
  assert.doesNotMatch(code, /\.click\(|submit\(/u);
});

test('one broad campaign set routes into matching niche profiles before bounded local-model batches', async () => {
  const { config } = await setup();
  const routed = routeDiscoveredCampaigns({
    candidates: [
      {
        source_url: 'https://contentrewards.com/c/campaigns/gta',
        title: 'GTA 6 creator campaign',
        observed_text: 'Grand Theft Auto VI clips for TikTok. $1 CPM. Creator-provided footage.',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/podcast',
        title: 'Interview podcast clips',
        observed_text: 'Find highlights from this podcast',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/gta',
        title: 'duplicate',
        observed_text: '',
      },
    ],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(routed.length, 2);
  assert.deepEqual(routed[0].routes.map((route) => route.channel_profile_key), ['gaming-pilot']);
  assert.deepEqual(routed[1].routes.map((route) => route.channel_profile_key), ['podcast-fixture']);
  assert.equal(buildLocalQualificationBatches(routed, 1).length, 2);

  const selected = selectInspectionJoinCandidates(routed, [
    { source_url: routed[0].source_url, fit_score: 78, recommendation: 'inspect' },
    { source_url: routed[1].source_url, fit_score: 30, recommendation: 'skip' },
  ], { minimumScore: 60, safetyLimit: 20 });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].candidate.source_url, routed[0].source_url);
  assert.equal(selected[0].deterministic_assessment.score, 65);
});

test('deterministic public evidence authorizes inspection while the local model remains advisory', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-evidence',
      title: 'GTA VI gameplay campaign',
      observed_text: 'Instagram Reels. $2 per 1,000 views. Minimum payout at 2,000 views. Source footage included.',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(scoreDiscoveredCampaignForInspection(candidate).score, 70);

  const selectedDespiteWeakModel = selectInspectionJoinCandidates(candidate ? [candidate] : [], [{
    source_url: candidate.source_url,
    fit_score: 0,
    recommendation: 'skip',
    reasons: ['Model did not understand the minimum payout.'],
  }]);
  assert.equal(selectedDespiteWeakModel.length, 1);
  assert.equal(selectedDespiteWeakModel[0].selection_score, 70);

  const selectedWithoutModel = selectInspectionJoinCandidates([candidate], []);
  assert.equal(selectedWithoutModel.length, 1);
  assert.equal(selectedWithoutModel[0].assessment, undefined);
});

test('a topic match without enough visible campaign evidence is not joined for inspection', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-sparse',
      title: 'GTA VI',
      observed_text: 'Gaming clips',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(scoreDiscoveredCampaignForInspection(candidate).score, 45);
  assert.equal(selectInspectionJoinCandidates([candidate], [{
    source_url: candidate.source_url,
    fit_score: 100,
    recommendation: 'shortlist',
  }]).length, 0);
});

test('standing operator authorization permits inspection join without a per-campaign model approval', async () => {
  const { marketplace, policyRevision } = await setup();
  const allowed = evaluateInspectionJoinAuthorization({
    marketplace,
    expectedRevision: policyRevision,
    asOf: NOW,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, 'standing_operator_authorization');
  assert.equal(allowed.authorizationRevision, 'content-rewards-inspection-join-v1');

  const stale = evaluateInspectionJoinAuthorization({
    marketplace,
    expectedRevision: 'stale-revision',
    asOf: NOW,
  });
  assert.equal(stale.allowed, false);
  assert.equal(stale.reason, 'standing_authorization_revision_mismatch');
});

test('inspection join code makes at most one mutation and fails closed on an unverified confirmation', () => {
  const code = buildContentRewardsInspectionJoinRunCode({
    allowedOrigins: ['https://contentrewards.com'],
    campaignUrl: CAMPAIGN_URL,
  });
  assert.equal((code.match(/\.click\(/gu) || []).length, 1);
  assert.match(code, /confirmation_contract_unverified/u);
  assert.match(code, /joined_and_verified/u);
  assert.match(code, /ambiguous_after_attempt/u);
});

test('inspection join requires a durable claimed intent and returns a compact readback receipt', async () => {
  const { marketplace, policyRevision } = await setup();
  const calls = [];
  const intent = {
    job_type: 'join_campaign_for_inspection',
    status: 'running',
    claim_token: 'claim-token',
    idempotency_key: 'idempotency-key',
    input_ref: { campaign_url: CAMPAIGN_URL, policy_revision: policyRevision },
  };
  const result = await runContentRewardsInspectionJoin({
    marketplace,
    campaignUrl: CAMPAIGN_URL,
    expectedRevision: policyRevision,
    intent,
    asOf: NOW,
    env: { CLIPPING_CONTENT_REWARDS_PROFILE_DIR: '/tmp/content-rewards-profile' },
    fsExists: () => true,
    cliRunner: (_executable, args) => {
      calls.push(args);
      if (args.includes('run-code')) {
        return {
          ok: true,
          stdout: JSON.stringify({ result: JSON.stringify({
            status: 'joined_and_verified',
            join_attempted: true,
            before: { hidden_evidence: true, join_button_count: 2 },
            after: { hidden_evidence: false, join_button_count: 0 },
          }) }),
          stderr: '',
        };
      }
      return { ok: true, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(result.status, 'joined_and_verified');
  assert.equal(result.receipt.idempotency_key, 'idempotency-key');
  assert.equal(result.receipt.join_attempted, true);
  assert.equal(result.receipt.readback_status, 'joined_and_verified');
  assert.equal(calls.filter((args) => args.includes('run-code')).length, 1);
  assert.equal(JSON.stringify(result).includes('claim-token'), false);

  await assert.rejects(() => runContentRewardsInspectionJoin({
    marketplace,
    campaignUrl: CAMPAIGN_URL,
    expectedRevision: policyRevision,
    intent: { ...intent, status: 'queued' },
    asOf: NOW,
  }), /claimed running/u);
});

test('store enqueues one-attempt inspection joins and moves ambiguous writes to durable review', async () => {
  const requests = [];
  const store = new ClippingCampaignStore({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: 'test-key',
    fetchImpl: async (url, options) => {
      requests.push({ url, options, body: options.body ? JSON.parse(options.body) : null });
      if (options.method === 'PATCH') {
        return { status: 200, ok: true, json: async () => [{ id: 'job-id' }], text: async () => '' };
      }
      return {
        status: 200,
        ok: true,
        json: async () => [{ id: 'job-id', status: 'queued' }],
        text: async () => '',
      };
    },
  });
  await store.enqueueInspectionJoin({
    marketplaceKey: 'content-rewards',
    externalCampaignId: 'example-campaign',
    campaignUrl: CAMPAIGN_URL,
    policyRevision: 'policy-revision',
    searchProfileKeys: ['podcast-proof-profile', 'gaming-gta-vi-pilot'],
  });
  assert.equal(requests[0].body[0].job_type, 'join_campaign_for_inspection');
  assert.equal(requests[0].body[0].max_attempts, 1);
  assert.deepEqual(requests[0].body[0].input_ref.search_profile_keys, [
    'gaming-gta-vi-pilot',
    'podcast-proof-profile',
  ]);

  await store.markClaimedJobForReview({
    jobId: 'job-id',
    claimToken: 'claim-token',
    receipt: { readback_status: 'ambiguous_after_attempt' },
    error: 'Join result could not be verified.',
  });
  assert.match(requests[1].url, /claim_token=eq\.claim-token/u);
  assert.equal(requests[1].body.status, 'review');
  assert.equal(requests[1].body.claim_token, null);
});
