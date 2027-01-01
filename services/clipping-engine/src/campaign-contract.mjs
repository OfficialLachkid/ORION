import { createHash } from 'node:crypto';
import { z } from 'zod';
import { evaluateRemainingBudgetReachability } from './campaign-economics-policy.mjs';
import { isCampaignMediaCandidateUrl } from './campaign-supplied-source.mjs';
import {
  CampaignAccountRequirementsSchema,
  accountRequirementsAreLegacyUnknown,
  evaluateAccountRequirementsPolicy,
  normalizeCampaignAccountRequirements,
} from './campaign-account-requirements.mjs';

const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);
const PlatformSchema = z.enum(['youtube_shorts', 'instagram_reels', 'tiktok']);
const RightsEvidenceSchema = z.object({
  status: z.enum(['confirmed', 'claimed', 'missing', 'conflicting']).default('missing'),
  evidence_url: z.string().url().optional(),
  evidence_text: z.string().max(4000).default(''),
}).strict();

const PlatformPayoutSchema = z.object({
  platform: PlatformSchema,
  currency: z.string().min(3).max(3).default('USD'),
  per_thousand_views: z.number().nonnegative().nullable().default(null),
  minimum_views: z.number().int().nonnegative().nullable().default(null),
  minimum_payout: z.number().nonnegative().nullable().default(null),
  maximum_payout: z.number().nonnegative().nullable().default(null),
  minimum_scope: z.enum([
    'per_clip',
    'per_platform_total',
    'campaign_total',
    'account_total',
    'unknown',
  ]).default('unknown'),
  budget_total: z.number().nonnegative().nullable().default(null),
  budget_spent: z.number().nonnegative().nullable().default(null),
  remaining_budget: z.number().nonnegative().nullable().default(null),
}).strict();

const CampaignReviewSchema = z.object({
  approval_actor: z.enum([
    'campaign_team',
    'marketplace',
    'mixed',
    'automated',
    'unknown',
  ]).default('unknown'),
  approval_mode: z.enum([
    'post_publication_manual',
    'pre_publication_manual',
    'pre_and_post_publication_manual',
    'automated',
    'unknown',
  ]).default('unknown'),
  minimum_engagement_rate_percent: z.number().min(0).max(100).nullable().default(null),
  requirements: z.array(z.string().min(1).max(1000)).max(100).default([]),
  appeal_available: z.enum(['yes', 'no', 'unknown']).default('unknown'),
}).strict();

const CampaignPerformanceSnapshotSchema = z.object({
  observed_at: z.string().datetime({ offset: true }),
  approved_views_total: z.number().int().nonnegative().nullable().default(null),
  approved_clip_count: z.number().int().nonnegative().nullable().default(null),
  submitted_clip_count: z.number().int().nonnegative().nullable().default(null),
  pending_clip_count: z.number().int().nonnegative().nullable().default(null),
  rejected_clip_count: z.number().int().nonnegative().nullable().default(null),
  participant_count: z.number().int().nonnegative().nullable().default(null),
}).strict();

const TopicEvidenceMatchSchema = z.object({
  kind: z.enum(['include', 'exclude']),
  term: z.string().min(1).max(200),
  evidence_url: z.string().url(),
  evidence_text: z.string().min(1).max(1000),
}).strict();

const OperatorAssumptionsSchema = z.object({
  cross_posting: z.object({
    status: z.enum(['accepted', 'not_accepted']).default('not_accepted'),
    accepted_by: z.string().max(300).default(''),
    accepted_at: z.string().datetime({ offset: true }).nullable().default(null),
    rationale: z.string().max(2000).default(''),
  }).strict().default({
    status: 'not_accepted',
    accepted_by: '',
    accepted_at: null,
    rationale: '',
  }),
}).strict();

export const CampaignImportObjectSchema = z.object({
  schema_version: z.literal('1.0').default('1.0'),
  marketplace_key: KeySchema,
  external_campaign_id: z.string().min(1).max(300),
  search_profile_key: KeySchema,
  source_url: z.string().url(),
  campaign_owner: z.string().min(1).max(300),
  source_creator: z.object({
    name: z.string().min(1).max(300),
    channel_urls: z.array(z.string().url()).max(20).default([]),
  }).strict(),
  title: z.string().min(1).max(500),
  brief: z.string().max(20_000).default(''),
  source: z.object({
    media_urls: z.array(z.string().url()).max(50).default([]),
    permission: RightsEvidenceSchema,
  }).strict(),
  rights: z.object({
    commercial_redistribution: RightsEvidenceSchema,
    underlying_ip_basis: z.enum([
      'explicit_license',
      'campaign_claimed_scope',
      'published_policy',
      'operator_risk_acceptance',
      'unknown',
    ]).default('unknown'),
    underlying_ip_evidence_url: z.string().url().optional(),
    policy_revision: z.string().max(200).default(''),
    audio: z.object({
      basis: z.enum([
        'original',
        'creator_owned',
        'campaign_provided_license',
        'platform_music_library',
        'game_dialogue_and_sfx',
        'incidental_game_music',
        'unknown',
      ]).default('unknown'),
      required: z.boolean().default(false),
      permission: RightsEvidenceSchema,
    }).strict(),
  }).strict(),
  distribution: z.object({
    allowed_platforms: z.array(PlatformSchema).min(1).max(3),
    territories: z.array(z.string().min(2).max(100)).max(100).default([]),
    languages: z.array(z.string().min(2).max(100)).max(50).default([]),
    content_formats: z.array(z.string().min(2).max(100)).max(20).default([]),
    cross_posting: z.enum(['allowed', 'required', 'prohibited', 'unknown']).default('unknown'),
    max_platform_submissions_per_asset: z.number().int().min(1).max(3).nullable().default(null),
  }).strict(),
  timing: z.object({
    starts_at: z.string().datetime({ offset: true }).nullable().default(null),
    expires_at: z.string().datetime({ offset: true }).nullable().default(null),
    submission_deadline_at: z.string().datetime({ offset: true }).nullable().default(null),
    source_updated_at: z.string().datetime({ offset: true }).nullable().default(null),
  }).strict(),
  payout: z.object({
    creator_fee_percent: z.number().min(0).max(100).nullable().default(null),
    budget_total: z.number().nonnegative().nullable().default(null),
    budget_spent: z.number().nonnegative().nullable().default(null),
    remaining_budget: z.number().nonnegative().nullable().default(null),
    eligible_view_definition: z.string().max(4000).default(''),
    terms_by_platform: z.array(PlatformPayoutSchema).min(1).max(3),
  }).strict(),
  review: CampaignReviewSchema.default({
    approval_actor: 'unknown',
    approval_mode: 'unknown',
    minimum_engagement_rate_percent: null,
    requirements: [],
    appeal_available: 'unknown',
  }),
  performance_snapshot: CampaignPerformanceSnapshotSchema.nullable().default(null),
  operator_assumptions: OperatorAssumptionsSchema.default({
    cross_posting: {
      status: 'not_accepted',
      accepted_by: '',
      accepted_at: null,
      rationale: '',
    },
  }),
  account_requirements: CampaignAccountRequirementsSchema,
  constraints: z.object({
    duration_seconds: z.object({
      minimum: z.number().nonnegative().nullable().default(null),
      maximum: z.number().positive().nullable().default(null),
    }).strict().default({ minimum: null, maximum: null }),
    captions: z.enum(['required', 'optional', 'prohibited', 'unknown']).default('unknown'),
    cta: z.array(z.string().min(1).max(1000)).max(30).default([]),
    attribution: z.array(z.string().min(1).max(1000)).max(30).default([]),
    required: z.array(z.string().min(1).max(1000)).max(100).default([]),
    prohibited: z.array(z.string().min(1).max(1000)).max(100).default([]),
    disclosure: z.array(z.string().min(1).max(1000)).max(30).default([]),
    draft_approval: z.enum(['available', 'required', 'unavailable', 'unknown']).default('unknown'),
  }).strict(),
  evidence: z.object({
    captured_at: z.string().datetime({ offset: true }),
    urls: z.array(z.string().url()).min(1).max(100),
    topic_matches: z.array(TopicEvidenceMatchSchema).max(50).default([]),
    manifest_path: z.string().max(1000).nullable().default(null),
    manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable().default(null),
    missing_fields: z.array(z.string().min(1).max(200)).max(100).default([]),
  }).strict(),
}).strict();

export const CampaignImportSchema = CampaignImportObjectSchema.superRefine((campaign, context) => {
  const assumption = campaign.operator_assumptions.cross_posting;
  if (assumption.status === 'accepted') {
    if (!assumption.accepted_by) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Accepted cross-posting assumptions require accepted_by.',
        path: ['operator_assumptions', 'cross_posting', 'accepted_by'],
      });
    }
    if (!assumption.accepted_at) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Accepted cross-posting assumptions require accepted_at.',
        path: ['operator_assumptions', 'cross_posting', 'accepted_at'],
      });
    }
    if (!assumption.rationale) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Accepted cross-posting assumptions require a rationale.',
        path: ['operator_assumptions', 'cross_posting', 'rationale'],
      });
    }
  }
});

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function normalizedText(value) {
  return String(value || '').replace(/\s+/gu, ' ').trim();
}

function normalizedStringList(values = []) {
  return [...new Set(values.map(normalizedText).filter(Boolean))].sort((left, right) => left.localeCompare(right));
}

function normalizedTopicMatches(values = []) {
  const normalized = values.map((value) => ({
    kind: normalizedText(value?.kind).toLowerCase(),
    term: normalizedText(value?.term),
    evidence_url: normalizedText(value?.evidence_url),
    evidence_text: normalizedText(value?.evidence_text),
  }));
  return normalized.filter((value, index, all) => all.findIndex((candidate) => (
    candidate.kind === value.kind
      && candidate.term.toLowerCase() === value.term.toLowerCase()
      && candidate.evidence_url === value.evidence_url
      && candidate.evidence_text === value.evidence_text
  )) === index).sort((left, right) => (
    left.kind.localeCompare(right.kind)
      || left.term.localeCompare(right.term)
      || left.evidence_url.localeCompare(right.evidence_url)
      || left.evidence_text.localeCompare(right.evidence_text)
  ));
}

function normalizeRightsEvidence(value = {}) {
  const evidenceUrl = normalizedText(value.evidence_url || value.evidenceUrl);
  return {
    status: normalizedText(value.status || 'missing').toLowerCase(),
    ...(evidenceUrl ? { evidence_url: evidenceUrl } : {}),
    evidence_text: normalizedText(value.evidence_text || value.evidenceText),
  };
}

export function normalizeCampaignImport(input = {}) {
  const record = CampaignImportSchema.parse({
    ...input,
    marketplace_key: normalizedText(input.marketplace_key).toLowerCase(),
    external_campaign_id: normalizedText(input.external_campaign_id),
    search_profile_key: normalizedText(input.search_profile_key).toLowerCase(),
    campaign_owner: normalizedText(input.campaign_owner),
    source_creator: {
      ...input.source_creator,
      name: normalizedText(input.source_creator?.name),
      channel_urls: normalizedStringList(input.source_creator?.channel_urls),
    },
    title: normalizedText(input.title),
    brief: normalizedText(input.brief),
    source: {
      media_urls: normalizedStringList(input.source?.media_urls),
      permission: normalizeRightsEvidence(input.source?.permission),
    },
    rights: {
      ...input.rights,
      policy_revision: normalizedText(input.rights?.policy_revision),
      audio: {
        ...input.rights?.audio,
        permission: normalizeRightsEvidence(input.rights?.audio?.permission),
      },
      commercial_redistribution: normalizeRightsEvidence(input.rights?.commercial_redistribution),
    },
    distribution: {
      ...input.distribution,
      allowed_platforms: normalizedStringList(input.distribution?.allowed_platforms),
      territories: normalizedStringList(input.distribution?.territories),
      languages: normalizedStringList(input.distribution?.languages),
      content_formats: normalizedStringList(input.distribution?.content_formats),
    },
    payout: {
      ...input.payout,
      terms_by_platform: [...(input.payout?.terms_by_platform || [])]
        .sort((left, right) => String(left.platform).localeCompare(String(right.platform))),
    },
    review: {
      ...input.review,
      requirements: normalizedStringList(input.review?.requirements),
    },
    performance_snapshot: input.performance_snapshot ?? null,
    operator_assumptions: {
      ...input.operator_assumptions,
      cross_posting: {
        ...input.operator_assumptions?.cross_posting,
        accepted_by: normalizedText(input.operator_assumptions?.cross_posting?.accepted_by),
        rationale: normalizedText(input.operator_assumptions?.cross_posting?.rationale),
      },
    },
    account_requirements: normalizeCampaignAccountRequirements(input.account_requirements),
    constraints: {
      ...input.constraints,
      duration_seconds: input.constraints?.duration_seconds,
      captions: input.constraints?.captions,
      cta: normalizedStringList(input.constraints?.cta),
      attribution: normalizedStringList(input.constraints?.attribution),
      required: normalizedStringList(input.constraints?.required),
      prohibited: normalizedStringList(input.constraints?.prohibited),
      disclosure: normalizedStringList(input.constraints?.disclosure),
    },
    evidence: {
      ...input.evidence,
      urls: normalizedStringList(input.evidence?.urls),
      topic_matches: normalizedTopicMatches(input.evidence?.topic_matches),
      missing_fields: normalizedStringList(input.evidence?.missing_fields),
    },
  });
  return record;
}

export function createCampaignRevisionHash(input) {
  const campaign = normalizeCampaignImport(input);
  const revisionInput = {
    marketplace_key: campaign.marketplace_key,
    external_campaign_id: campaign.external_campaign_id,
    search_profile_key: campaign.search_profile_key,
    source_url: campaign.source_url,
    campaign_owner: campaign.campaign_owner,
    source_creator: campaign.source_creator,
    title: campaign.title,
    brief: campaign.brief,
    source: campaign.source,
    rights: campaign.rights,
    distribution: campaign.distribution,
    timing: campaign.timing,
    payout: campaign.payout,
    review: campaign.review,
    operator_assumptions: campaign.operator_assumptions,
    ...(!accountRequirementsAreLegacyUnknown(campaign.account_requirements)
      ? { account_requirements: campaign.account_requirements }
      : {}),
    constraints: campaign.constraints,
    evidence_urls: campaign.evidence.urls,
    ...(campaign.evidence.topic_matches.length > 0
      ? { evidence_topic_matches: campaign.evidence.topic_matches }
      : {}),
    evidence_manifest_sha256: campaign.evidence.manifest_sha256,
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(revisionInput))).digest('hex');
}

function normalizeTopicText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function topicTermPattern(term) {
  const normalized = normalizeTopicText(term);
  if (!normalized) return null;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
  return new RegExp(`(?:^|\\s)${escaped}(?:s|ed|ing)?(?:$|\\s)`, 'u');
}

const EXCLUSION_PROHIBITION_BEFORE = /\b(?:avoid|avoiding|ban|banned|cannot|can t|do not|don t|exclude|excluding|forbid|forbidden|must not|never|no|not allowed|prohibit|prohibited|refrain from|should not|without)\b/u;
const EXCLUSION_PROHIBITION_AFTER = /^(?:\s*(?:are|is|must be|should be))?\s*(?:banned|excluded|forbidden|not allowed|prohibited)\b/u;
const EXCLUSION_PROHIBITION_HEADING = /\b(?:avoid|do not|don t|excluded|forbidden|not allowed|prohibited|restricted)\s+(?:content|material|topics?)\b/u;

export function textAffirmativelyIncludesExcludedTopic(value, term) {
  const pattern = topicTermPattern(term);
  if (!pattern) return false;
  const segments = String(value || '')
    .split(/[\r\n]+|(?<=[.!?;])\s+/gu)
    .map(normalizeTopicText)
    .filter(Boolean);
  for (const [index, segment] of segments.entries()) {
    const match = pattern.exec(segment);
    if (!match) continue;
    const termStart = match.index + (match[0].startsWith(' ') ? 1 : 0);
    const before = segment.slice(Math.max(0, termStart - 120), termStart);
    const after = segment.slice(termStart + match[0].trim().length, termStart + match[0].trim().length + 100);
    const previous = index > 0 ? segments[index - 1] : '';
    const prohibitedByHeading = previous.length <= 100 && EXCLUSION_PROHIBITION_HEADING.test(previous);
    if (EXCLUSION_PROHIBITION_BEFORE.test(before)
        || EXCLUSION_PROHIBITION_AFTER.test(after)
        || prohibitedByHeading) continue;
    return true;
  }
  return false;
}

function includesTopic(campaign, profile, evidenceText = '') {
  const campaignText = normalizeTopicText(`${campaign.title} ${campaign.brief}`);
  const evidence = normalizeTopicText(evidenceText);
  const durableMatches = campaign.evidence.topic_matches.filter((match) => (
    normalizeTopicText(match.evidence_text).includes(normalizeTopicText(match.term))
  ));
  const campaignMatch = profile.topic.include_terms.find((term) => (
    campaignText.includes(normalizeTopicText(term))
  ));
  const durableIncludeMatch = campaignMatch ? '' : profile.topic.include_terms.find((term) => (
    durableMatches.some((match) => (
      match.kind === 'include' && normalizeTopicText(match.term) === normalizeTopicText(term)
    ))
  ));
  const transientEvidenceMatch = campaignMatch || durableIncludeMatch
    ? ''
    : profile.topic.include_terms.find((term) => evidence.includes(normalizeTopicText(term)));
  const evidenceMatch = durableIncludeMatch || transientEvidenceMatch;
  const excluded = profile.topic.exclude_terms.find((term) => (
    textAffirmativelyIncludesExcludedTopic(campaign.title, term)
      || textAffirmativelyIncludesExcludedTopic(campaign.brief, term)
      || textAffirmativelyIncludesExcludedTopic(evidenceText, term)
      || durableMatches.some((match) => (
        match.kind === 'exclude'
          && normalizeTopicText(match.term) === normalizeTopicText(term)
          && textAffirmativelyIncludesExcludedTopic(match.evidence_text, term)
      ))
  ));
  return {
    includes: Boolean(campaignMatch || evidenceMatch),
    matchedInclude: campaignMatch || evidenceMatch || '',
    source: campaignMatch ? 'campaign_summary' : evidenceMatch ? 'inspection_evidence' : 'none',
    excluded: excluded || '',
  };
}

function dateIsPast(value, now) {
  if (!value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now.getTime();
}

function classifyPayoutTerm(term, policy) {
  if (term.minimum_views === null) {
    return {
      platform: term.platform,
      minimum_views: null,
      minimum_scope: term.minimum_scope,
      band: 'unknown',
      score_adjustment: -5,
      review_reason: `payout_minimum_views_unknown:${term.platform}`,
    };
  }
  if (term.minimum_scope === 'unknown') {
    return {
      platform: term.platform,
      minimum_views: term.minimum_views,
      minimum_scope: term.minimum_scope,
      band: 'unknown_scope',
      score_adjustment: -6,
      review_reason: `payout_minimum_scope_unknown:${term.platform}`,
    };
  }
  const preferred = policy.preferred_per_clip_maximum_views;
  const experimental = policy.experimental_per_clip_maximum_views;
  if (term.minimum_scope !== 'per_clip') {
    return {
      platform: term.platform,
      minimum_views: term.minimum_views,
      minimum_scope: term.minimum_scope,
      band: term.minimum_views <= experimental ? 'aggregate_experimental' : 'aggregate_difficult',
      score_adjustment: term.minimum_views <= preferred ? 6 : term.minimum_views <= experimental ? 2 : -4,
      review_reason: '',
    };
  }
  if (term.minimum_views <= preferred) {
    return {
      platform: term.platform,
      minimum_views: term.minimum_views,
      minimum_scope: term.minimum_scope,
      band: 'preferred',
      score_adjustment: 10,
      review_reason: '',
    };
  }
  if (term.minimum_views <= experimental) {
    return {
      platform: term.platform,
      minimum_views: term.minimum_views,
      minimum_scope: term.minimum_scope,
      band: 'experimental',
      score_adjustment: 2,
      review_reason: '',
    };
  }
  return {
    platform: term.platform,
    minimum_views: term.minimum_views,
    minimum_scope: term.minimum_scope,
    band: 'difficult',
    score_adjustment: -10,
    review_reason: `payout_minimum_above_experimental_range:${term.platform}`,
  };
}

export function evaluatePayoutReachability({ campaign: input, searchProfile, supportedPlatforms = [] }) {
  const campaign = normalizeCampaignImport(input);
  const supported = new Set(supportedPlatforms);
  const relevantTerms = campaign.payout.terms_by_platform.filter((term) => (
    supported.size === 0 || supported.has(term.platform)
  ));
  const terms = relevantTerms.map((term) => classifyPayoutTerm(
    term,
    searchProfile.payout_reachability,
  ));
  const rankedTerms = [...terms].sort((left, right) => (
    right.score_adjustment - left.score_adjustment
      || (left.minimum_views ?? Number.MAX_SAFE_INTEGER) - (right.minimum_views ?? Number.MAX_SAFE_INTEGER)
      || left.platform.localeCompare(right.platform)
  ));
  return {
    score_adjustment: rankedTerms[0]?.score_adjustment ?? -5,
    preferred_platform: rankedTerms[0]?.platform ?? null,
    terms,
    review: terms.map((term) => term.review_reason).filter(Boolean),
  };
}

export function evaluateCampaignEligibility({
  campaign: input,
  searchProfile,
  channelProfile,
  topicEvidenceText = '',
  now = new Date(),
}) {
  const campaign = normalizeCampaignImport(input);
  const blockers = [];
  const review = [];
  const warnings = [];
  const topic = includesTopic(campaign, searchProfile, topicEvidenceText);
  if (!topic.includes) blockers.push('topic_mismatch');
  if (topic.excluded) blockers.push(`excluded_topic:${topic.excluded}`);
  if (dateIsPast(campaign.timing.expires_at, now)) blockers.push('campaign_expired');
  if (dateIsPast(campaign.timing.submission_deadline_at, now)) blockers.push('submission_deadline_passed');

  if (campaign.source.permission.status !== 'confirmed') review.push('source_permission_not_confirmed');
  if (campaign.rights.commercial_redistribution.status !== 'confirmed') {
    review.push('commercial_redistribution_not_confirmed');
  }
  if (campaign.evidence.missing_fields.length > 0) review.push('campaign_fields_incomplete');
  if (!campaign.payout.eligible_view_definition) review.push('eligible_view_definition_missing');
  const mediaCandidateCount = campaign.source.media_urls.filter(isCampaignMediaCandidateUrl).length;
  if (mediaCandidateCount === 0) review.push('campaign_media_candidate_not_identified');
  if (!searchProfile.rights.allowed_underlying_ip_bases.includes(campaign.rights.underlying_ip_basis)) {
    blockers.push('underlying_ip_basis_not_allowed');
  }
  if (campaign.rights.underlying_ip_basis === 'campaign_claimed_scope') {
    const sourceClaim = campaign.source.permission;
    const publicationClaim = campaign.rights.commercial_redistribution;
    if (mediaCandidateCount === 0
        || !['claimed', 'confirmed'].includes(sourceClaim.status)
        || !['claimed', 'confirmed'].includes(publicationClaim.status)
        || !sourceClaim.evidence_url || !sourceClaim.evidence_text
        || !publicationClaim.evidence_url || !publicationClaim.evidence_text) {
      blockers.push('campaign_claimed_scope_unsubstantiated');
    } else {
      review.push('campaign_claimed_scope_requires_operator_review');
    }
  }

  const audio = campaign.rights.audio;
  if (audio.basis === 'incidental_game_music') {
    blockers.push('incidental_game_music_must_be_muted_or_removed');
  } else if (!searchProfile.rights.allowed_audio_rights_bases.includes(audio.basis)) {
    review.push('audio_rights_basis_not_allowed_or_unknown');
  } else if (
    ['creator_owned', 'campaign_provided_license', 'platform_music_library'].includes(audio.basis)
    && audio.permission.status !== 'confirmed'
  ) {
    review.push('audio_permission_not_confirmed');
  }

  const destinations = channelProfile.destinations || [];
  const supportedDestinations = destinations.filter((destination) => (
    campaign.distribution.allowed_platforms.includes(destination.platform)
  ));
  if (supportedDestinations.length === 0) blockers.push('no_supported_destination_platform');
  if (supportedDestinations.every((destination) => destination.enabled !== true)) {
    review.push('destination_accounts_not_provisioned');
  }
  if (campaign.distribution.cross_posting === 'unknown' && supportedDestinations.length > 1) {
    if (campaign.operator_assumptions.cross_posting.status === 'accepted') {
      warnings.push('cross_posting_allowed_by_operator_assumption_not_campaign_evidence');
    } else {
      warnings.push('cross_posting_unconfirmed_single_platform_only');
    }
  }

  const payoutReachability = evaluatePayoutReachability({
    campaign,
    searchProfile,
    supportedPlatforms: supportedDestinations.map((destination) => destination.platform),
  });
  review.push(...payoutReachability.review);
  const budgetReachability = evaluateRemainingBudgetReachability({
    remainingBudget: campaign.payout.remaining_budget,
    budgetTotal: campaign.payout.budget_total,
    policy: searchProfile.payout_reachability.remaining_budget,
  });
  if (budgetReachability.blocker) blockers.push(budgetReachability.blocker);
  if (budgetReachability.review_reason) review.push(budgetReachability.review_reason);

  const accountRequirements = evaluateAccountRequirementsPolicy(
    campaign.account_requirements,
    searchProfile.account_requirements_policy,
  );
  blockers.push(...accountRequirements.blockers);
  review.push(...accountRequirements.review);
  warnings.push(...accountRequirements.warnings);

  const crossPostingAccepted = ['allowed', 'required'].includes(campaign.distribution.cross_posting)
    || campaign.operator_assumptions.cross_posting.status === 'accepted';
  const configuredSubmissionLimit = campaign.distribution.max_platform_submissions_per_asset;
  const platformSubmissionLimit = crossPostingAccepted
    ? Math.max(1, Math.min(
      supportedDestinations.length,
      configuredSubmissionLimit ?? supportedDestinations.length,
    ))
    : Math.min(1, supportedDestinations.length);

  return {
    status: blockers.length > 0 ? 'rejected' : review.length > 0 ? 'review_required' : 'qualified',
    topic_match: {
      include_term: topic.matchedInclude,
      source: topic.source,
    },
    blockers,
    review,
    warnings,
    account_requirements: accountRequirements,
    payout_reachability: payoutReachability,
    budget_reachability: budgetReachability,
    platform_submission_limit: platformSubmissionLimit,
    supported_destinations: supportedDestinations.map((destination) => ({
      platform: destination.platform,
      account_key: destination.account_key,
      enabled: destination.enabled,
    })),
  };
}

export function scoreCampaignCandidate({ campaign: input, eligibility }) {
  const campaign = normalizeCampaignImport(input);
  if (eligibility.status === 'rejected') return 0;
  const bestRate = Math.max(0, ...campaign.payout.terms_by_platform.map((term) => (
    term.per_thousand_views || 0
  )));
  const confirmedRights = [
    campaign.source.permission.status,
    campaign.rights.commercial_redistribution.status,
  ].filter((status) => status === 'confirmed').length;
  let score = 25;
  score += Math.min(20, bestRate * 10);
  score += confirmedRights * 10;
  score += Math.min(10, eligibility.supported_destinations.length * 5);
  if (campaign.source.media_urls.some(isCampaignMediaCandidateUrl)) score += 8;
  if (campaign.distribution.cross_posting === 'allowed') score += 5;
  score += eligibility.payout_reachability?.score_adjustment || 0;
  score += eligibility.budget_reachability?.score_adjustment || 0;
  score += eligibility.account_requirements?.score_adjustment || 0;
  if (eligibility.status === 'review_required') score -= Math.min(20, eligibility.review.length * 5);
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function assessCampaignCandidate(candidate, context) {
  const campaign = normalizeCampaignImport(candidate);
  const eligibility = evaluateCampaignEligibility({ campaign, ...context });
  return {
    campaign,
    revision_hash: createCampaignRevisionHash(campaign),
    eligibility,
    score: scoreCampaignCandidate({ campaign, eligibility }),
  };
}

export function buildCampaignShortlist(candidates, context) {
  const maximum = Math.max(1, Math.min(10, Number(context?.limit || 5)));
  return candidates
    .map((candidate) => assessCampaignCandidate(candidate, context))
    .filter((item) => item.eligibility.status !== 'rejected')
    .sort((left, right) => right.score - left.score || left.campaign.title.localeCompare(right.campaign.title))
    .slice(0, maximum);
}
