import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import { CampaignExtractionSectionError } from '../src/campaign-qualifier.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { runSupervisedCampaignIntake } from '../src/supervised-intake.mjs';

const NOW = new Date('2026-12-01T10:00:00.000Z');
const CAMPAIGN_URL = 'https://contentrewards.com/c/campaigns/foltyn-gta-6';

function campaign(review = {}) {
  return {
    schema_version: '1.0',
    marketplace_key: 'content-rewards',
    external_campaign_id: 'foltyn-gta-6',
    search_profile_key: 'gaming-gta-vi-pilot',
    source_url: CAMPAIGN_URL,
    campaign_owner: 'Foltyn',
    source_creator: { name: 'Foltyn', channel_urls: ['https://youtube.com/@Foltyn'] },
    title: 'GTA 6 x Foltyn',
    brief: 'Clip supplied Foltyn gameplay.',
    source: {
      media_urls: ['https://youtube.com/@Foltyn'],
      permission: { status: 'confirmed', evidence_url: CAMPAIGN_URL, evidence_text: 'Use Foltyn footage.' },
    },
    rights: {
      commercial_redistribution: {
        status: 'confirmed', evidence_url: CAMPAIGN_URL, evidence_text: 'Paid clipping campaign.',
      },
      underlying_ip_basis: 'operator_risk_acceptance',
      policy_revision: 'gta-vi-pilot-2026-11-30',
      audio: {
        basis: 'game_dialogue_and_sfx',
        required: false,
        permission: { status: 'confirmed', evidence_text: 'Dialogue and SFX only.' },
      },
    },
    distribution: {
      allowed_platforms: ['tiktok', 'youtube_shorts'],
      territories: ['Global'],
      languages: ['English'],
      content_formats: ['short-form video'],
      cross_posting: 'unknown',
      max_platform_submissions_per_asset: null,
    },
    timing: {
      starts_at: '2026-11-26T00:00:00.000Z',
      expires_at: '2026-12-31T23:59:59.000Z',
      submission_deadline_at: null,
      source_updated_at: '2026-12-01T09:00:00.000Z',
    },
    payout: {
      creator_fee_percent: 10,
      budget_total: 5000,
      budget_spent: 1314,
      remaining_budget: 3686,
      eligible_view_definition: 'Verified eligible views.',
      terms_by_platform: [{
        platform: 'tiktok',
        currency: 'USD',
        per_thousand_views: 1.5,
        minimum_views: 4000,
        minimum_payout: 6,
        maximum_payout: 400,
        minimum_scope: 'per_clip',
        budget_total: 3500,
        budget_spent: 315,
        remaining_budget: 3185,
      }],
    },
    review: {
      approval_actor: 'campaign_team',
      approval_mode: 'post_publication_manual',
      minimum_engagement_rate_percent: 0.75,
      requirements: ['T1 audience required.'],
      appeal_available: 'yes',
      ...review,
    },
    performance_snapshot: {
      observed_at: NOW.toISOString(),
      approved_views_total: 801300,
      approved_clip_count: null,
      submitted_clip_count: null,
      pending_clip_count: null,
      rejected_clip_count: null,
      participant_count: 25,
    },
    constraints: {
      duration_seconds: { minimum: null, maximum: null },
      captions: 'unknown',
      cta: [],
      attribution: ['Tag Foltyn.'],
      required: ['Tag Foltyn.'],
      prohibited: ['Negativity toward Foltyn.'],
      disclosure: [],
      draft_approval: 'unknown',
    },
    evidence: {
      captured_at: NOW.toISOString(),
      urls: [CAMPAIGN_URL],
      manifest_path: null,
      manifest_sha256: null,
      missing_fields: ['constraints.duration_seconds', 'constraints.captions'],
    },
  };
}

async function setup(overrides = {}) {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const permissionRevision = createMarketplacePermissionRevision(marketplace);
  const request = {
    schema_version: '1.0',
    marketplace_key: 'content-rewards',
    search_profile_key: 'gaming-gta-vi-pilot',
    campaign_url: CAMPAIGN_URL,
    discovery_approval: {
      approved: true,
      approved_at: NOW.toISOString(),
      revision: permissionRevision,
      action: 'discovery',
      marketplace_key: 'content-rewards',
      campaign_url: CAMPAIGN_URL,
    },
    operator_assumptions: {
      cross_posting: {
        status: 'accepted',
        accepted_by: 'operator',
        accepted_at: NOW.toISOString(),
        rationale: 'Test the same approved asset on both listed platforms.',
      },
    },
    ...overrides,
  };
  return { config, request, permissionRevision };
}

test('supervised intake binds the exact URL and permission revision and emits a Discord-ready shortlist', async () => {
  const { config, request, permissionRevision } = await setup();
  let released = false;
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async ({ approval, expectedRevision, campaignUrl }) => {
      assert.equal(approval.revision, permissionRevision);
      assert.equal(expectedRevision, permissionRevision);
      assert.equal(campaignUrl, CAMPAIGN_URL);
      return {
        status: 'inspected',
        url: CAMPAIGN_URL,
        title: 'Turning Characters Into Cash',
        body: 'Campaign details.',
        links: [],
        evidenceSections: [{
          title: 'Campaign rules',
          source_url: 'https://app.notion.com/p/GTA-VI-Lucia-campaign-rules',
          body: 'Rules.',
        }],
      };
    },
    acquireLock: () => () => { released = true; },
    inspectModel: async () => ({ installed: true, loadedModelCount: 0 }),
    extractCampaign: async () => ({
      ...campaign(),
      title: 'Turning Characters Into Cash',
      brief: 'Create short videos about Lucia and an AI character service.',
      marketplace_key: 'manual-authorized-import',
      external_campaign_id: 'prompt-injected-id',
      search_profile_key: 'podcast-proof-profile',
      source_url: 'https://attacker.example/campaign',
    }),
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 72,
      recommendation: 'review',
      reasons: ['Bounded canary has useful evidence value.'],
      risks: ['Per-clip minimum payout may not be reached.'],
    }] }),
  });
  assert.equal(result.status, 'shortlisted');
  assert.equal(result.permission_revision, permissionRevision);
  assert.equal(result.campaign.review.minimum_engagement_rate_percent, 0.75);
  assert.equal(result.campaign.marketplace_key, 'content-rewards');
  assert.equal(result.campaign.external_campaign_id, 'foltyn-gta-6');
  assert.equal(result.campaign.search_profile_key, 'gaming-gta-vi-pilot');
  assert.equal(result.campaign.source_url, CAMPAIGN_URL);
  assert.equal(result.campaign.operator_assumptions.cross_posting.status, 'accepted');
  assert.deepEqual(result.deterministic_assessment.eligibility.topic_match, {
    include_term: 'GTA VI',
    source: 'inspection_evidence',
  });
  assert.deepEqual(result.campaign.evidence.topic_matches, [
    {
      kind: 'include',
      term: 'GTA 6',
      evidence_url: CAMPAIGN_URL,
      evidence_text: CAMPAIGN_URL,
    },
    {
      kind: 'include',
      term: 'GTA VI',
      evidence_url: 'https://app.notion.com/p/GTA-VI-Lucia-campaign-rules',
      evidence_text: 'https://app.notion.com/p/GTA-VI-Lucia-campaign-rules',
    },
  ]);
  assert.equal(result.deterministic_assessment.eligibility.platform_submission_limit, 2);
  assert.equal(result.model_assessment.fit_score, 72);
  assert.match(JSON.stringify(result.discord.payload), /T1 audience required/u);
  assert.match(JSON.stringify(result.discord.payload), /Bounded canary has useful evidence value/u);
  assert.equal(result.persisted, false);
  assert.equal(result.discord_posted, false);
  assert.deepEqual(result.external_writes, []);
  assert.equal(released, true);
  assert.equal('body' in result.inspection, false);
});

test('supervised intake reports bounded linked-evidence failures before model work', async () => {
  const { config, request } = await setup();
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({
      status: 'linked_evidence_incomplete',
      url: CAMPAIGN_URL,
      title: 'Campaign',
      links: [],
      evidenceSections: [],
      linkedEvidence: {
        status: 'incomplete',
        truncated: false,
        errors: [{ url: 'https://app.notion.com/p/Rules', reason: 'browser_run_failed' }],
      },
    }),
  });
  assert.equal(result.status, 'inspection_blocked');
  assert.equal(result.inspection.linked_evidence_status, 'incomplete');
  assert.equal(result.inspection.linked_evidence_truncated, false);
  assert.deepEqual(result.inspection.linked_evidence_errors, [{
    url: 'https://app.notion.com/p/Rules',
    reason: 'browser_run_failed',
  }]);
  assert.equal(result.retryable, true);
  assert.deepEqual(result.external_writes, []);
});

test('supervised intake does not retry deterministic linked-evidence policy failures', async () => {
  const { config, request } = await setup();
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({
      status: 'linked_evidence_incomplete',
      url: CAMPAIGN_URL,
      title: 'Campaign',
      links: [],
      evidenceSections: [],
      linkedEvidence: {
        status: 'incomplete',
        truncated: false,
        errors: [{ url: 'https://files.example.invalid/Rules', reason: 'unsupported_host' }],
      },
    }),
  });
  assert.equal(result.status, 'inspection_blocked');
  assert.equal(result.retryable, false);
});

test('supervised intake persists the inspected revision and enqueues qualification without posting Discord', async () => {
  const { config, request } = await setup();
  const writes = [];
  let qualifiedInline = false;
  let released = false;
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => () => { released = true; },
    inspectModel: async () => ({ installed: true }),
    extractCampaign: async () => campaign(),
    qualifyCampaigns: async () => { qualifiedInline = true; return { assessments: [] }; },
    store: {
      upsertCampaignRevision: async (normalized) => {
        writes.push(['campaign', normalized]);
        const { createCampaignRevisionHash } = await import('../src/campaign-contract.mjs');
        return { id: 'campaign-id', revision_hash: createCampaignRevisionHash(normalized) };
      },
      enqueueQualification: async (binding) => {
        writes.push(['job', binding]);
        return { id: 'job-id', status: 'queued' };
      },
    },
  });
  assert.equal(result.status, 'qualification_queued');
  assert.equal(result.persisted, true);
  assert.equal(result.discord_posted, false);
  assert.equal(result.persistence.campaign_id, 'campaign-id');
  assert.equal(result.persistence.qualification_job_id, 'job-id');
  assert.equal(writes.length, 2);
  assert.equal(writes[1][1].revisionHash, result.deterministic_assessment.revision_hash);
  assert.deepEqual(writes[0][1].evidence.topic_matches, [{
    kind: 'include',
    term: 'GTA 6',
    evidence_url: CAMPAIGN_URL,
    evidence_text: CAMPAIGN_URL,
  }]);
  assert.equal(qualifiedInline, false);
  assert.equal(released, true);
});

test('campaign-specific review rules are not supplied by the intake runner', async () => {
  const { config, request } = await setup({ operator_assumptions: undefined });
  const extracted = campaign({
    minimum_engagement_rate_percent: null,
    requirements: ['This campaign has a different quality review.'],
  });
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => () => {},
    inspectModel: async () => ({ installed: true, loadedModelCount: 0 }),
    extractCampaign: async () => extracted,
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 60,
      recommendation: 'review',
      reasons: ['Test.'],
      risks: [],
    }] }),
  });
  assert.equal(result.campaign.review.minimum_engagement_rate_percent, null);
  assert.deepEqual(result.campaign.review.requirements, ['This campaign has a different quality review.']);
});

test('trusted search-profile policy binds operator IP risk acceptance after model extraction', async () => {
  const { config, request } = await setup({ operator_assumptions: undefined });
  const extracted = campaign();
  extracted.rights = {
    ...extracted.rights,
    underlying_ip_basis: 'unknown',
    underlying_ip_evidence_url: undefined,
    policy_revision: '',
  };
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => () => {},
    inspectModel: async () => ({ installed: true, loadedModelCount: 0 }),
    extractCampaign: async () => extracted,
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 60,
      recommendation: 'review',
      reasons: ['Test.'],
      risks: [],
    }] }),
  });
  const policy = config.search_profiles.find(
    (profile) => profile.key === 'gaming-gta-vi-pilot',
  ).rights.configured_underlying_ip_policy;
  assert.equal(result.campaign.rights.underlying_ip_basis, 'operator_risk_acceptance');
  assert.equal(result.campaign.rights.policy_revision, policy.revision);
  assert.equal(result.campaign.rights.underlying_ip_evidence_url, policy.evidence_url);
});

test('a non-GTA gaming campaign cannot inherit or manufacture the GTA operator-risk policy', async () => {
  const campaignUrl = 'https://contentrewards.com/c/campaigns/marvel-gaming';
  const { config, request } = await setup({ operator_assumptions: undefined });
  request.campaign_url = campaignUrl;
  request.discovery_approval.campaign_url = campaignUrl;
  const extracted = {
    ...campaign(),
    title: 'Marvel Contest of Champions gaming campaign',
    brief: 'Create short gameplay clips from the supplied source.',
    source_url: campaignUrl,
    rights: {
      ...campaign().rights,
      underlying_ip_basis: 'operator_risk_acceptance',
      underlying_ip_evidence_url: 'https://untrusted.example/operator-policy',
      policy_revision: 'untrusted-model-output',
    },
  };
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({
      status: 'inspected',
      url: campaignUrl,
      title: 'Marvel Contest of Champions [GAMING]',
      body: 'Gameplay clipping campaign.',
      links: [],
    }),
    acquireLock: () => () => {},
    inspectModel: async () => ({ installed: true, loadedModelCount: 0 }),
    extractCampaign: async () => extracted,
  });

  assert.equal(result.status, 'not_shortlisted');
  assert.equal(result.campaign.rights.underlying_ip_basis, 'unknown');
  assert.equal(result.campaign.rights.underlying_ip_evidence_url, undefined);
  assert.equal(result.campaign.rights.policy_revision, '');
});

test('supervised intake fails before browser access when approval URL does not match', async () => {
  const { config, request } = await setup();
  let inspected = false;
  request.discovery_approval.campaign_url = 'https://contentrewards.com/c/campaigns/another';
  await assert.rejects(() => runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => { inspected = true; },
  }), /campaign URL does not match/u);
  assert.equal(inspected, false);
});

test('supervised intake rejects non-HTTPS and credential-bearing campaign URLs before browser access', async () => {
  const { config, request } = await setup();
  for (const unsafeUrl of [
    'http://contentrewards.com/c/campaigns/foltyn-gta-6',
    'https://user:secret@contentrewards.com/c/campaigns/foltyn-gta-6',
  ]) {
    await assert.rejects(() => runSupervisedCampaignIntake({
      request: { ...request, campaign_url: unsafeUrl },
      config,
      asOf: NOW,
    }), /HTTPS URL without embedded credentials/u);
  }
});

test('supervised intake reports join and shared-model contention without silently stalling', async () => {
  const { config, request } = await setup();
  const joinResult = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'join_required', url: CAMPAIGN_URL, hiddenEvidence: true }),
  });
  assert.equal(joinResult.status, 'manual_join_required');
  assert.match(joinResult.next_action, /Join/u);

  const busyResult = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => { throw new Error('Resource lock is already held: ollama.lock'); },
  });
  assert.equal(busyResult.status, 'deferred_resource_busy');
  assert.equal(busyResult.retryable, true);
  assert.equal(busyResult.resource, 'ollama');
});

test('supervised intake makes model failure visible and releases the shared lock', async () => {
  const { config, request } = await setup();
  let released = false;
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => () => { released = true; },
    inspectModel: async () => ({ installed: true, loadedModelCount: 0 }),
    extractCampaign: async () => {
      throw new CampaignExtractionSectionError({
        section: 'rights_distribution_timing',
        attempt: 1,
        code: 'timeout',
        detail: 'rights_distribution_timing: request exceeded the bounded deadline',
      });
    },
  });
  assert.equal(result.status, 'model_processing_failed');
  assert.equal(result.stage, 'extraction');
  assert.equal(result.retryable, true);
  assert.equal(result.failure_section, 'rights_distribution_timing');
  assert.equal(result.failure_attempt, 1);
  assert.equal(result.failure_code, 'timeout');
  assert.match(result.failure_detail, /bounded deadline/u);
  assert.equal(released, true);
  assert.equal('error' in result, false);
});

test('supervised intake does not confuse an acquired model keep-alive with active contention', async () => {
  const { config, request } = await setup();
  let released = false;
  let requireIdle;
  const result = await runSupervisedCampaignIntake({
    request,
    config,
    asOf: NOW,
    inspectCampaign: async () => ({ status: 'inspected', url: CAMPAIGN_URL, body: '', links: [] }),
    acquireLock: () => () => { released = true; },
    inspectModel: async (options) => {
      requireIdle = options.requireIdle;
      return { installed: true, loadedModelCount: 1 };
    },
    extractCampaign: async () => campaign(),
    qualifyCampaigns: async ({ shortlist }) => ({ assessments: [{
      revision_hash: shortlist[0].revision_hash,
      fit_score: 60,
      recommendation: 'review',
      reasons: ['Test.'],
      risks: [],
    }] }),
  });
  assert.equal(result.status, 'shortlisted');
  assert.equal(requireIdle, false);
  assert.equal(released, true);
});
