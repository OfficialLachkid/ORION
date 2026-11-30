import { createHash } from 'node:crypto';
import { z } from 'zod';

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
}).strict();

export const CampaignImportSchema = z.object({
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
    remaining_budget: z.number().nonnegative().nullable().default(null),
    eligible_view_definition: z.string().max(4000).default(''),
    terms_by_platform: z.array(PlatformPayoutSchema).min(1).max(3),
  }).strict(),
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
    manifest_path: z.string().max(1000).nullable().default(null),
    manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable().default(null),
    missing_fields: z.array(z.string().min(1).max(200)).max(100).default([]),
  }).strict(),
}).strict();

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
    constraints: campaign.constraints,
    evidence_urls: campaign.evidence.urls,
    evidence_manifest_sha256: campaign.evidence.manifest_sha256,
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(revisionInput))).digest('hex');
}

function includesTopic(campaign, profile) {
  const haystack = `${campaign.title} ${campaign.brief}`.toLowerCase();
  const includes = profile.topic.include_terms.some((term) => haystack.includes(term.toLowerCase()));
  const excluded = profile.topic.exclude_terms.find((term) => haystack.includes(term.toLowerCase()));
  return { includes, excluded: excluded || '' };
}

function dateIsPast(value, now) {
  if (!value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now.getTime();
}

export function evaluateCampaignEligibility({ campaign: input, searchProfile, channelProfile, now = new Date() }) {
  const campaign = normalizeCampaignImport(input);
  const blockers = [];
  const review = [];
  const warnings = [];
  const topic = includesTopic(campaign, searchProfile);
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
  if (!searchProfile.rights.allowed_underlying_ip_bases.includes(campaign.rights.underlying_ip_basis)) {
    blockers.push('underlying_ip_basis_not_allowed');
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
    warnings.push('cross_posting_unconfirmed_single_platform_only');
  }

  return {
    status: blockers.length > 0 ? 'rejected' : review.length > 0 ? 'review_required' : 'qualified',
    blockers,
    review,
    warnings,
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
  score += Math.min(15, Math.log10((campaign.payout.remaining_budget || 0) + 1) * 5);
  score += confirmedRights * 10;
  score += Math.min(10, eligibility.supported_destinations.length * 5);
  if (campaign.distribution.cross_posting === 'allowed') score += 5;
  if (eligibility.status === 'review_required') score -= Math.min(20, eligibility.review.length * 5);
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function buildCampaignShortlist(candidates, context) {
  const maximum = Math.max(1, Math.min(10, Number(context?.limit || 5)));
  return candidates
    .map((candidate) => {
      const campaign = normalizeCampaignImport(candidate);
      const eligibility = evaluateCampaignEligibility({ campaign, ...context });
      return {
        campaign,
        revision_hash: createCampaignRevisionHash(campaign),
        eligibility,
        score: scoreCampaignCandidate({ campaign, eligibility }),
      };
    })
    .filter((item) => item.eligibility.status !== 'rejected')
    .sort((left, right) => right.score - left.score || left.campaign.title.localeCompare(right.campaign.title))
    .slice(0, maximum);
}
