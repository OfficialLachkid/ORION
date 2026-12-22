import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyInspectionAccessPreflights,
  buildLocalQualificationBatches,
  classifyInspectionJoinCandidates,
  routeDiscoveredCampaigns,
  scoreDiscoveredCampaignForInspection,
  selectInspectionJoinCandidates,
} from '../src/campaign-discovery.mjs';
import { deriveInspectionMembershipDisposition } from '../src/campaign-membership.mjs';
import { ClippingCampaignStore } from '../src/campaign-store.mjs';
import {
  createMarketplacePermissionRevision,
  evaluateInspectionJoinAuthorization,
} from '../src/automation-policy.mjs';
import {
  buildContentRewardsDiscoveryRunCode,
  buildContentRewardsInspectionRunCode,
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
  assert.match(code, /if \(!linkLabel/u);
  assert.match(code, /view campaign\|show campaign\|preview campaign/u);
  assert.match(code, /collection_label/u);
  assert.match(code, /collection_url/u);
  assert.match(code, /access_mode: 'unknown'/u);
  assert.doesNotMatch(code, /\.click\(|submit\(/u);
});

test('detail preflight supplies authoritative access before autonomous selection', async () => {
  const { config } = await setup();
  const routed = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-preflight',
      title: 'GTA VI creator campaign',
      observed_text: 'TikTok. $2 per 1,000 views. Source footage included.',
      access_mode: 'unknown',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(selectInspectionJoinCandidates(routed, []).length, 0);

  const preflighted = applyInspectionAccessPreflights(routed, [{
    source_url: routed[0].source_url,
    access_mode: 'open',
  }]);
  assert.equal(preflighted[0].access_evidence_source, 'campaign_detail_preflight');
  assert.equal(selectInspectionJoinCandidates(preflighted, []).length, 1);

  const code = buildContentRewardsInspectionRunCode({
    allowedOrigins: ['https://contentrewards.com'],
  });
  assert.match(code, /access_mode: accessMode/u);
  assert.match(code, /application_only/u);
  assert.match(code, /bodyLines/u);
  assert.match(code, /Similar live campaigns/u);
  assert.match(code, /Content Rewards Support/u);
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
        access_mode: 'open',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/podcast',
        title: 'Interview podcast clips',
        observed_text: 'Find highlights from this podcast',
        access_mode: 'application_only',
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
  assert.equal(selected[0].deterministic_assessment.score, 75);
  assert.equal(selected[0].deterministic_assessment.signals.includes('matched_preferred_topic'), true);
});

test('marketplace collection context routes semantically titled campaigns without model inference', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/opaque-title',
      title: 'Turning Characters Into Cash',
      observed_text: 'Bounty. $1.50 per 1K views.',
      collection_label: 'GTA 6 campaigns',
      collection_url: 'https://contentrewards.com/c/discover/gtavi',
      access_mode: 'unknown',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.deepEqual(candidate.routes.map((route) => route.search_profile_key), [
    'gaming-gta-vi-pilot',
  ]);
  assert.deepEqual(candidate.routes[0].matched_include_terms, ['gta 6']);
  assert.deepEqual(candidate.routes[0].matched_preferred_terms, ['gta 6']);
});

test('broad gaming topics route without inheriting the configurable GTA preference', async () => {
  const { config } = await setup();
  const routed = routeDiscoveredCampaigns({
    candidates: [
      {
        source_url: 'https://contentrewards.com/c/campaigns/marvel',
        title: 'Marvel Contest of Champions [GAMING]',
        observed_text: '$2 per 1K views. 1K minimum views.',
        access_mode: 'open',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/roblox',
        title: 'Gameful Roblox clips',
        observed_text: 'Gameplay campaign.',
        access_mode: 'open',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/pokemon',
        title: 'Pokemon Clipping',
        observed_text: 'Short-form game clips.',
        access_mode: 'open',
      },
    ],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });

  assert.equal(routed.length, 3);
  assert.equal(routed.every((candidate) => candidate.routes[0].search_profile_key
    === 'gaming-gta-vi-pilot'), true);
  assert.equal(routed.every((candidate) => candidate.routes[0].matched_preferred_terms.length
    === 0), true);
  assert.equal(routed.every((candidate) => !scoreDiscoveredCampaignForInspection(candidate)
    .signals.includes('matched_preferred_topic')), true);
});

test('deterministic public evidence authorizes inspection while the local model remains advisory', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-evidence',
      title: 'GTA VI gameplay campaign',
      observed_text: 'Instagram Reels. $2 per 1,000 views. Minimum payout at 2,000 views. Source footage included.',
      access_mode: 'open',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(scoreDiscoveredCampaignForInspection(candidate).score, 80);

  const selectedDespiteWeakModel = selectInspectionJoinCandidates(candidate ? [candidate] : [], [{
    source_url: candidate.source_url,
    fit_score: 0,
    recommendation: 'skip',
    reasons: ['Model did not understand the minimum payout.'],
  }]);
  assert.equal(selectedDespiteWeakModel.length, 1);
  assert.equal(selectedDespiteWeakModel[0].selection_score, 80);

  const selectedWithoutModel = selectInspectionJoinCandidates([candidate], []);
  assert.equal(selectedWithoutModel.length, 1);
  assert.equal(selectedWithoutModel[0].assessment, undefined);
});

test('compact marketplace spent/total budget notation counts as visible evidence', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-compact-card',
      title: 'GTA VI clipping $1.8K /$10K $0.35/1K',
      observed_text: 'GTA VI clipping $1.8K /$10K $0.35/1K',
      access_mode: 'open',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  const assessment = scoreDiscoveredCampaignForInspection(candidate);
  assert.equal(assessment.score, 70);
  assert.equal(assessment.signals.includes('visible_budget_or_cap'), true);
  assert.equal(selectInspectionJoinCandidates([candidate], []).length, 1);
});

test('a topic match without enough visible campaign evidence is not joined for inspection', async () => {
  const { config } = await setup();
  const [candidate] = routeDiscoveredCampaigns({
    candidates: [{
      source_url: 'https://contentrewards.com/c/campaigns/gta-sparse',
      title: 'GTA VI',
      observed_text: 'Gaming clips',
      access_mode: 'open',
    }],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  assert.equal(scoreDiscoveredCampaignForInspection(candidate).score, 55);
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
  assert.match(code, /application_required/u);
  assert.match(code, /private_campaign/u);
  assert.match(code, /getBoundingClientRect/u);
  assert.match(code, /aria-disabled/u);
  assert.match(code, /buttonCount !== before\.join_button_count/u);
  assert.match(code, /confirmation_button_labels/u);
});

test('only open campaigns can enter the autonomous join queue', async () => {
  const { config } = await setup();
  const routed = routeDiscoveredCampaigns({
    candidates: [
      {
        source_url: 'https://contentrewards.com/c/campaigns/open',
        title: 'GTA VI open campaign',
        observed_text: 'TikTok. $2 per 1,000 views. Source footage included.',
        access_mode: 'open',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/apply',
        title: 'GTA VI application campaign',
        observed_text: 'TikTok. $2 per 1,000 views. Source footage included.',
        access_mode: 'application_only',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/unclear',
        title: 'GTA VI unclear campaign',
        observed_text: 'TikTok. $2 per 1,000 views. Source footage included.',
        access_mode: 'not-a-real-mode',
      },
      {
        source_url: 'https://contentrewards.com/c/campaigns/private',
        title: 'GTA VI private campaign',
        observed_text: 'TikTok. $2 per 1,000 views. Source footage included.',
        access_mode: 'private',
      },
    ],
    searchProfiles: config.search_profiles,
    includeDisabled: true,
  });
  const classified = classifyInspectionJoinCandidates(routed, [], {
    minimumScore: 60,
    safetyLimit: 20,
  });
  assert.deepEqual(classified.selected.map((item) => item.candidate.access_mode), ['open']);
  assert.deepEqual(classified.review.map((item) => item.review_reason).sort(), [
    'access_mode_unknown',
    'application_requires_operator',
    'private_campaign_not_joinable',
  ]);
  assert.equal(classified.deferred.length, 0);

  const capacityBound = classifyInspectionJoinCandidates(routed, [], {
    minimumScore: 60,
    availableMembershipSlots: 0,
  });
  assert.equal(capacityBound.selected.length, 0);
  assert.equal(capacityBound.deferred[0].review_reason, 'inspection_membership_capacity_reached');
});

test('rejected inspection memberships become inactive without automatic marketplace leave', () => {
  const inactive = deriveInspectionMembershipDisposition({
    joinedForInspection: true,
    finalDecision: 'rejected',
  });
  assert.equal(inactive.membership_state, 'inactive_after_inspection');
  assert.equal(inactive.automatic_unjoin_allowed, false);
  assert.equal(inactive.leave_action, 'none');
  assert.equal(inactive.leave_review_reason, 'marketplace_leave_contract_unproven');

  const protectedMembership = deriveInspectionMembershipDisposition({
    joinedForInspection: true,
    finalDecision: 'rejected',
    hasPendingSubmissions: true,
    hasUnsettledEarnings: true,
  });
  assert.equal(protectedMembership.leave_review_reason, 'financial_or_submission_state_protected');
  assert.deepEqual(protectedMembership.protected_reasons, ['pending_submissions', 'unsettled_earnings']);
});

test('inspection join requires a durable claimed intent and returns a compact readback receipt', async () => {
  const { marketplace, policyRevision } = await setup();
  const calls = [];
  const intent = {
    job_type: 'join_campaign_for_inspection',
    status: 'running',
    claim_token: 'claim-token',
    idempotency_key: 'idempotency-key',
    input_ref: { campaign_url: CAMPAIGN_URL, access_mode: 'open', policy_revision: policyRevision },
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
  assert.equal(result.receipt.access_mode, 'open');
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

  await assert.rejects(() => runContentRewardsInspectionJoin({
    marketplace,
    campaignUrl: CAMPAIGN_URL,
    expectedRevision: policyRevision,
    intent: {
      ...intent,
      input_ref: { ...intent.input_ref, access_mode: 'application_only' },
    },
    asOf: NOW,
  }), /open campaign access evidence/u);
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
    accessMode: 'open',
    policyRevision: 'policy-revision',
    searchProfileKeys: ['podcast-proof-profile', 'gaming-gta-vi-pilot'],
  });
  assert.equal(requests[0].body[0].job_type, 'join_campaign_for_inspection');
  assert.equal(requests[0].body[0].max_attempts, 1);
  assert.equal(requests[0].body[0].input_ref.access_mode, 'open');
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
  assert.equal(Object.hasOwn(requests[1].body, 'output_ref'), false);

  await assert.rejects(() => store.enqueueInspectionJoin({
    marketplaceKey: 'content-rewards',
    externalCampaignId: 'application-campaign',
    campaignUrl: CAMPAIGN_URL,
    accessMode: 'application_only',
    policyRevision: 'policy-revision',
  }), /only be enqueued for open campaigns/u);
});

test('inspection workers claim only their exact durable job type', async () => {
  const requests = [];
  const store = new ClippingCampaignStore({
    supabaseUrl: 'https://example.supabase.co',
    serviceRoleKey: 'test-key',
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return { status: 200, ok: true, json: async () => [], text: async () => '' };
    },
  });
  await store.claimClippingJobsByType({
    workerId: 'inspection-worker',
    jobTypes: ['join_campaign_for_inspection', 'join_campaign_for_inspection'],
    limit: 1,
  });
  assert.match(requests[0].url, /claim_orion_jobs_by_type/u);
  assert.deepEqual(requests[0].body.p_job_types, ['join_campaign_for_inspection']);
  await assert.rejects(() => store.claimClippingJobsByType({
    workerId: 'inspection-worker', jobTypes: [],
  }), /at least one job type/u);
});
