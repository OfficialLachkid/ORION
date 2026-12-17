import { z } from 'zod';
import { hashJson } from './media-artifacts.mjs';

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const PlatformSchema = z.enum(['youtube_shorts', 'instagram_reels', 'tiktok']);

export const MarketplaceSubmissionRequestSchema = z.object({
  schema: z.literal('orion-marketplace-submission-request.v1'),
  marketplace_key: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
  marketplace_permission_revision: Sha256Schema,
  campaign: z.object({
    id: z.string().uuid(),
    revision_hash: Sha256Schema,
    external_campaign_id: z.string().trim().min(1).max(500),
    url: z.string().url(),
  }).strict(),
  destination: z.object({
    platform: PlatformSchema,
    account_key: z.string().trim().min(1).max(200),
  }).strict(),
  publication: z.object({
    id: z.string().trim().min(1).max(500),
    external_id: z.string().trim().min(1).max(500),
    url_identity: z.string().trim().max(500).default(''),
    public_url: z.string().url(),
    channel_id: z.string().trim().max(500).default(''),
    render_sha256: Sha256Schema,
    review_manifest_sha256: Sha256Schema,
  }).strict(),
}).strict();

export const MarketplaceSubmissionPreflightSchema = z.object({
  schema: z.literal('orion-marketplace-submission-preflight.v1'),
  status: z.enum(['ready', 'blocked']),
  reason: z.string().trim().min(1).max(500),
  request_sha256: Sha256Schema,
  form_fingerprint: Sha256Schema.nullable(),
  form_contract: z.object({
    dialog_heading: z.string().trim().min(1).max(200),
    link_field_label: z.string().trim().min(1).max(200),
    compliance_label: z.string().trim().min(1).max(500),
    submit_label: z.string().trim().min(1).max(200),
  }).strict().nullable(),
  observed: z.object({
    campaign_status: z.string().trim().max(100),
    budget_text: z.string().trim().max(500),
    submit_control_count: z.number().int().nonnegative(),
    link_field_count: z.number().int().nonnegative(),
    compliance_checkbox_count: z.number().int().nonnegative(),
    final_submit_count: z.number().int().nonnegative(),
    recent_post_max_age_minutes: z.number().int().positive(),
    linked_account_validation: z.literal('url_ownership_checked_by_marketplace'),
  }).strict(),
  checked_at: z.string().datetime({ offset: true }),
}).strict();

export function normalizeMarketplaceSubmissionRequest(input) {
  const parsed = MarketplaceSubmissionRequestSchema.parse(input);
  return {
    ...parsed,
    campaign: { ...parsed.campaign, url: new URL(parsed.campaign.url).toString() },
    publication: {
      ...parsed.publication,
      public_url: new URL(parsed.publication.public_url).toString(),
    },
  };
}

export function createMarketplaceSubmissionRequestHash(input) {
  return hashJson(normalizeMarketplaceSubmissionRequest(input));
}

export function createMarketplaceSubmissionFormFingerprint(input = {}) {
  return hashJson({
    marketplace_key: String(input.marketplaceKey || '').trim(),
    campaign_url: String(input.campaignUrl || '').trim(),
    dialog_heading: String(input.dialogHeading || '').trim(),
    link_field_label: String(input.linkFieldLabel || '').trim(),
    compliance_label: String(input.complianceLabel || '').trim(),
    submit_label: String(input.submitLabel || '').trim(),
    recent_post_max_age_minutes: Number(input.recentPostMaxAgeMinutes || 0),
    linked_account_validation: 'url_ownership_checked_by_marketplace',
  });
}

function assertUrlIdentity(url, expectedId, matcher, label) {
  if (!matcher(url, expectedId)) {
    throw new Error(`${label} URL does not match the exact publication id.`);
  }
}

export function assertMarketplaceDestinationUrl({ platform, publicUrl, externalId, urlIdentity = '' }) {
  const url = new URL(publicUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Marketplace submission requires a clean HTTPS publication URL.');
  }
  const host = url.hostname.toLowerCase();
  const id = String(externalId || '').trim();
  if (!id) throw new Error('Marketplace submission requires an exact external publication id.');

  if (platform === 'youtube_shorts') {
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
      throw new Error('YouTube submission URL uses an unexpected host.');
    }
    assertUrlIdentity(url, id, (candidate, value) => (
      candidate.hostname.toLowerCase() === 'youtu.be'
        ? candidate.pathname === `/${value}`
        : candidate.pathname === `/shorts/${value}`
          || (candidate.pathname === '/watch' && candidate.searchParams.get('v') === value)
    ), 'YouTube');
    return url.toString();
  }

  if (platform === 'instagram_reels') {
    if (!['instagram.com', 'www.instagram.com'].includes(host)) {
      throw new Error('Instagram submission URL uses an unexpected host.');
    }
    const permalinkIdentity = String(urlIdentity || id).trim();
    assertUrlIdentity(url, permalinkIdentity, (candidate, value) => (
      candidate.pathname === `/reel/${value}/` || candidate.pathname === `/reel/${value}`
    ), 'Instagram');
    return url.toString();
  }

  if (platform === 'tiktok') {
    if (!['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'].includes(host)) {
      throw new Error('TikTok submission URL uses an unexpected host.');
    }
    assertUrlIdentity(url, id, (candidate, value) => (
      candidate.pathname.endsWith(`/video/${value}`)
    ), 'TikTok');
    return url.toString();
  }

  throw new Error(`Unsupported marketplace submission platform: ${platform}`);
}

export function validateMarketplaceSubmissionIntent({ intent, request, requestSha256 }) {
  const normalized = normalizeMarketplaceSubmissionRequest(request);
  if (!['publish_and_submit_clip', 'submit_published_clip'].includes(intent?.job_type)
      || intent?.status !== 'running') {
    throw new Error('Marketplace submission requires a claimed running publication/submission job.');
  }
  if (!intent.claim_token || !intent.idempotency_key) {
    throw new Error('Marketplace submission requires a claim token and idempotency key.');
  }
  const expected = createMarketplaceSubmissionRequestHash(normalized);
  if (expected !== requestSha256
      || intent?.input_ref?.submission_request_sha256 !== expected
      || intent?.input_ref?.publication_id !== normalized.publication.id
      || intent?.input_ref?.campaign_id !== normalized.campaign.id
      || intent?.input_ref?.campaign_revision_hash !== normalized.campaign.revision_hash) {
    throw new Error('Marketplace submission intent does not match the exact approved request.');
  }
  return normalized;
}
