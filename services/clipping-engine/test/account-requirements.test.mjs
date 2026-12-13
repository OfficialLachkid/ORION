import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accountRequirementsWereAssessed,
  detectCampaignAccountRequirements,
  emptyCampaignAccountRequirements,
  formatAccountRequirements,
} from '../src/campaign-account-requirements.mjs';
import {
  createCampaignRevisionHash,
  evaluateCampaignEligibility,
  normalizeCampaignImport,
} from '../src/campaign-contract.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { buildCampaignShortlistDiscordPayload } from '../src/discord-shortlist.mjs';
import { buildCampaignQualificationPrompt } from '../src/campaign-qualifier.mjs';
import { testCampaign, TEST_NOW } from './fixtures.mjs';

const CAMPAIGN_URL = 'https://contentrewards.com/c/campaigns/lucia';
const ACCOUNT_SETUP_URL = 'https://app.notion.com/p/Account-setup';
const WARMUP_URL = 'https://app.notion.com/p/Account-Warmup';

async function profileContext() {
  const config = await loadClippingEngineConfig();
  return {
    searchProfile: config.search_profiles.find((item) => item.key === 'gaming-gta-vi-pilot'),
    channelProfile: config.channel_profiles.find((item) => item.key === 'gaming-pilot'),
  };
}

test('deterministic evidence extraction captures Lucia-like account obligations across linked pages', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    body: 'Create short clips from the supplied campaign footage.',
    linkedEvidence: { status: 'complete' },
    evidenceSections: [
      {
        source_url: ACCOUNT_SETUP_URL,
        body: [
          'Create a new Instagram or TikTok account for this campaign.',
          'Pick a gaming-related username.',
          'Set a profile picture.',
          'Add this link in your bio: https://creatorinseconds.com and keep it there for 30 days.',
        ].join('\n'),
      },
      {
        source_url: WARMUP_URL,
        body: [
          'Fanvue AI Lucia: 7-Day Account Warmup.',
          '2 comments. Follow 3 GTA gaming pages. Like about 1 video.',
          'At least 40% of your views must come from Tier 1 countries.',
        ].join('\n'),
      },
    ],
  });

  assert.equal(requirements.bio_link.status, 'required');
  assert.equal(requirements.bio_link.minimum_duration_days, 30);
  assert.equal(requirements.bio_link.target_url, 'https://creatorinseconds.com/');
  assert.equal(requirements.dedicated_account.status, 'required');
  assert.equal(requirements.username_change.status, 'required');
  assert.equal(requirements.profile_photo_change.status, 'required');
  assert.equal(requirements.warmup.status, 'required');
  assert.equal(requirements.warmup.minimum_duration_days, 7);
  assert.deepEqual(requirements.engagement_actions.actions, ['comment', 'follow', 'like']);
  assert.equal(requirements.audience_geo_targeting.minimum_share_percent, 40);
  assert.equal(requirements.warmup.evidence_url, WARMUP_URL);
});

test('compact Tier-1 audience thresholds remain visible account obligations', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    body: '',
    linkedEvidence: { status: 'complete' },
    evidenceSections: [{
      source_url: 'https://docs.google.com/document/d/campaign-guidelines/edit',
      body: 'Posting accounts need a 40%+ Tier 1 audience (US, UK, Canada, Australia).',
    }],
  });

  assert.equal(requirements.audience_geo_targeting.status, 'required');
  assert.equal(requirements.audience_geo_targeting.minimum_share_percent, 40);
  assert.equal(
    requirements.audience_geo_targeting.evidence_url,
    'https://docs.google.com/document/d/campaign-guidelines/edit',
  );
});

test('required niche or dedicated posting pages remain visible account obligations', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    body: '',
    linkedEvidence: { status: 'complete' },
    evidenceSections: [{
      source_url: 'https://docs.google.com/document/d/campaign-guidelines/edit',
      body: 'Use a podcast/entrepreneur niche page OR a page dedicated to the campaign.',
    }],
  });

  assert.equal(requirements.dedicated_account.status, 'required');
  assert.match(requirements.dedicated_account.evidence_text, /niche page/u);
});

test('deterministic extraction distinguishes a spoken CTA and prohibitions from profile mutation', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: [
      'Start the caption with: This was made with Pixmo (link in bio).',
      'Do not comment on or follow unrelated accounts.',
      'Do not add a link to the posting account bio.',
    ].join('\n'),
    evidenceSections: [],
  });
  assert.equal(requirements.bio_link.status, 'prohibited');
  assert.equal(requirements.engagement_actions.status, 'not_stated');
  assert.equal(requirements.warmup.status, 'not_stated');
});

test('deterministic extraction binds adjacent duration evidence and exposes contradictory rules', () => {
  const adjacent = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: [
      'Add https://example.com/offer as the link in your bio.',
      'Keep it there for a minimum of 21 days after publishing.',
    ].join('\n'),
    evidenceSections: [],
  });
  assert.equal(adjacent.bio_link.status, 'required');
  assert.equal(adjacent.bio_link.minimum_duration_days, 21);
  assert.equal(adjacent.bio_link.target_url, 'https://example.com/offer');

  const conflicting = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: [
      'Add https://example.com/offer as the link in your bio.',
      'Do not add a link to the posting account bio.',
    ].join('\n'),
    evidenceSections: [],
  });
  assert.equal(conflicting.bio_link.status, 'conflicting');
  assert.match(conflicting.bio_link.evidence_text, /Add https:\/\/example\.com\/offer/u);
  assert.match(conflicting.bio_link.evidence_text, /Do not add/u);
});

test('deterministic extraction excludes attribution, performance thresholds and textual CTAs', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: [
      'Use the creator handle in every caption.',
      'Each post needs 10 likes to be approved.',
      'Use the words link in bio as the on-screen CTA.',
    ].join('\n'),
    evidenceSections: [],
  });
  assert.equal(requirements.username_change.status, 'not_stated');
  assert.equal(requirements.engagement_actions.status, 'not_stated');
  assert.equal(requirements.bio_link.status, 'not_stated');
});

test('deterministic extraction handles reverse bio wording and Unicode policy punctuation', () => {
  const required = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: 'Your bio must include https://example.com/offer.',
    evidenceSections: [],
  });
  assert.equal(required.bio_link.status, 'required');

  const prohibited = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: 'Don’t add a link in your bio.',
    evidenceSections: [],
  });
  assert.equal(prohibited.bio_link.status, 'prohibited');

  const optionalWarmup = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    linkedEvidence: { status: 'complete' },
    body: 'Account Warm‑up\nThis step is optional.',
    evidenceSections: [],
  });
  assert.equal(optionalWarmup.warmup.status, 'optional');
});

test('account obligations remain unknown unless linked evidence completeness is certified', () => {
  const requirements = detectCampaignAccountRequirements({
    url: CAMPAIGN_URL,
    body: 'No profile changes are stated on this page.',
    evidenceSections: [],
    linkedEvidence: { status: 'disabled' },
  });
  assert.equal(requirements.bio_link.status, 'unknown');
  assert.equal(accountRequirementsWereAssessed(requirements), false);
});

test('legacy unknown account requirements preserve historical hashes while assessed evidence is revision-bound', () => {
  const legacy = testCampaign();
  const explicitLegacy = {
    ...legacy,
    account_requirements: emptyCampaignAccountRequirements('unknown'),
  };
  const assessed = {
    ...legacy,
    account_requirements: emptyCampaignAccountRequirements('not_stated'),
  };
  assert.equal(createCampaignRevisionHash(legacy), createCampaignRevisionHash(explicitLegacy));
  assert.notEqual(createCampaignRevisionHash(legacy), createCampaignRevisionHash(assessed));
  assert.equal(normalizeCampaignImport(legacy).account_requirements.bio_link.status, 'unknown');
  assert.equal(accountRequirementsWereAssessed(undefined), false);
  assert.equal(accountRequirementsWereAssessed(explicitLegacy.account_requirements), false);
  assert.equal(accountRequirementsWereAssessed(assessed.account_requirements), true);
});

test('account policy rejects warm-up and engagement but routes profile rental to review', async () => {
  const { searchProfile, channelProfile } = await profileContext();
  const assessed = emptyCampaignAccountRequirements('not_stated');
  assessed.warmup = {
    status: 'required',
    minimum_duration_days: 7,
    evidence_url: WARMUP_URL,
    evidence_text: 'Complete the 7-day account warmup before posting.',
  };
  const blocked = evaluateCampaignEligibility({
    campaign: testCampaign({ account_requirements: assessed }),
    searchProfile,
    channelProfile,
    now: TEST_NOW,
  });
  assert.equal(blocked.status, 'rejected');
  assert.equal(blocked.blockers.includes('account_requirement_rejected:warmup'), true);

  const conflicting = emptyCampaignAccountRequirements('not_stated');
  conflicting.engagement_actions = {
    status: 'conflicting',
    minimum_duration_days: null,
    evidence_url: WARMUP_URL,
    evidence_text: 'Like three posts. Do not like unrelated posts.',
    actions: ['like'],
  };
  const conflictResult = evaluateCampaignEligibility({
    campaign: testCampaign({ account_requirements: conflicting }),
    searchProfile,
    channelProfile,
    now: TEST_NOW,
  });
  assert.equal(conflictResult.status, 'rejected');
  assert.equal(
    conflictResult.blockers.includes('account_requirement_conflicting_rejected:engagement_actions'),
    true,
  );

  const bioOnly = emptyCampaignAccountRequirements('not_stated');
  bioOnly.bio_link = {
    status: 'required',
    minimum_duration_days: 30,
    evidence_url: ACCOUNT_SETUP_URL,
    evidence_text: 'Keep the campaign link in your bio for 30 days.',
    target_url: 'https://example.com/campaign',
  };
  const review = evaluateCampaignEligibility({
    campaign: testCampaign({ account_requirements: bioOnly }),
    searchProfile,
    channelProfile,
    now: TEST_NOW,
  });
  assert.equal(review.status, 'review_required');
  assert.equal(review.blockers.length, 0);
  assert.equal(review.review.includes('account_requirement_review:bio_link'), true);
});

test('Discord campaign review exposes account obligations separately from editing requirements', async () => {
  const { searchProfile, channelProfile } = await profileContext();
  const requirements = emptyCampaignAccountRequirements('not_stated');
  requirements.bio_link = {
    status: 'required',
    minimum_duration_days: 30,
    evidence_url: ACCOUNT_SETUP_URL,
    evidence_text: 'Keep the campaign link in your bio for 30 days.',
    target_url: 'https://example.com/campaign',
  };
  const campaign = normalizeCampaignImport(testCampaign({ account_requirements: requirements }));
  const eligibility = evaluateCampaignEligibility({
    campaign, searchProfile, channelProfile, now: TEST_NOW,
  });
  const revisionHash = createCampaignRevisionHash(campaign);
  const { task, payload } = buildCampaignShortlistDiscordPayload({
    campaign,
    eligibility,
    revision_hash: revisionHash,
    score: 50,
  });
  const serialized = JSON.stringify(payload);
  assert.match(serialized, /Account \/ profile obligations/u);
  assert.match(serialized, /Bio link: required; minimum 30 days/u);
  assert.equal(task.clipping_campaign_decision.account_requirements.bio_link.status, 'required');
  assert.deepEqual(formatAccountRequirements(requirements), [
    `Bio link: required; minimum 30 days; evidence ${ACCOUNT_SETUP_URL}`,
  ]);
});

test('malformed durable account terms are not treated as assessed', () => {
  const malformed = emptyCampaignAccountRequirements('not_stated');
  malformed.bio_link = { ...malformed.bio_link, status: 'banana' };
  assert.equal(accountRequirementsWereAssessed(malformed), false);

  const missingEvidence = emptyCampaignAccountRequirements('not_stated');
  missingEvidence.bio_link = {
    ...missingEvidence.bio_link,
    status: 'required',
    evidence_text: '',
  };
  assert.equal(accountRequirementsWereAssessed(missingEvidence), false);
});

test('qualification prompt keeps account evidence compact', async () => {
  const { searchProfile, channelProfile } = await profileContext();
  const requirements = emptyCampaignAccountRequirements('not_stated');
  requirements.bio_link = {
    status: 'required',
    minimum_duration_days: 30,
    evidence_url: ACCOUNT_SETUP_URL,
    evidence_text: `${'x'.repeat(900)}DO_NOT_INCLUDE_SENTINEL`,
    target_url: 'https://example.com/campaign',
  };
  const campaign = normalizeCampaignImport(testCampaign({ account_requirements: requirements }));
  const eligibility = evaluateCampaignEligibility({
    campaign, searchProfile, channelProfile, now: TEST_NOW,
  });
  const prompt = buildCampaignQualificationPrompt([{
    campaign,
    eligibility,
    revision_hash: createCampaignRevisionHash(campaign),
    score: 40,
  }]);
  assert.equal(prompt.includes('DO_NOT_INCLUDE_SENTINEL'), false);
  assert.match(prompt, /account_requirements/u);
});
