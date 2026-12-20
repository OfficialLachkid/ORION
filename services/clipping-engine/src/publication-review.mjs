import { z } from 'zod';
import { hashJson } from './media-artifacts.mjs';
import {
  CaptionCorrectionSummarySchema,
  MediaBenchmarkManifestSchema,
  Sha256Schema,
} from './media-contract.mjs';
import { normalizePublicationChannelProfile } from '../../product-video-agent/src/publication-channels.mjs';

const PlatformSchema = z.enum(['youtube_shorts', 'instagram_reels', 'tiktok']);
const ReviewIdSchema = z.string().regex(/^clipping-review-[a-f0-9]{16}$/u);

const PublicationCopySchema = z.object({
  title: z.string().trim().min(1).max(500),
  caption: z.string().trim().min(1).max(5000),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  disclosure: z.string().trim().max(1000).default(''),
}).strict();

export const ClippingPublicationReviewRequestSchema = z.object({
  schema: z.literal('orion-clipping-publication-review-request.v1'),
  benchmark_manifest_sha256: Sha256Schema,
  channel_profile_key: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
  destinations: z.array(z.object({
    platform: PlatformSchema,
    copy: PublicationCopySchema,
  }).strict()).min(1).max(3),
  known_quality_blockers: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
}).strict().superRefine((request, context) => {
  const platforms = request.destinations.map((destination) => destination.platform);
  if (new Set(platforms).size !== platforms.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['destinations'],
      message: 'A publication review may bind each destination platform only once.',
    });
  }
  for (const [index, destination] of request.destinations.entries()) {
    if (destination.platform === 'youtube_shorts' && destination.copy.title.length > 100) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destinations', index, 'copy', 'title'],
        message: 'YouTube titles may not exceed 100 characters.',
      });
    }
    if (destination.platform === 'youtube_shorts'
        && destination.copy.tags.join(',').length > 500) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destinations', index, 'copy', 'tags'],
        message: 'YouTube tags may not exceed 500 combined characters.',
      });
    }
  }
});

const ManifestDestinationSchema = z.object({
  platform: PlatformSchema,
  account_key: z.string().min(1),
  publication_adapter: z.enum(['youtube_api', 'instagram_graph_api', 'buffer', 'manual']),
  configured_enabled: z.boolean(),
  copy: PublicationCopySchema,
}).strict();

export const ClippingPublicationReviewManifestSchema = z.object({
  schema: z.literal('orion-clipping-publication-review.v1'),
  review_id: ReviewIdSchema,
  status: z.enum(['preview_blocked', 'review_ready']),
  campaign: z.object({
    id: z.string().uuid(),
    revision_hash: Sha256Schema,
    marketplace_key: z.string().min(1),
    external_campaign_id: z.string().min(1),
    source_url: z.string().url().optional(),
    title: z.string().min(1),
  }).strict(),
  media: z.object({
    benchmark_id: z.string().regex(/^benchmark-[a-f0-9]{16}$/u),
    benchmark_manifest_sha256: Sha256Schema,
    source_sha256: Sha256Schema,
    source_manifest_sha256: Sha256Schema,
    render_plan_sha256: Sha256Schema,
    render_sha256: Sha256Schema,
    render_receipt_sha256: Sha256Schema,
    render_path: z.string().min(1),
    caption_correction: CaptionCorrectionSummarySchema.default({
      status: 'not_run',
      selected_word_count: 0,
      proposed_word_count: 0,
      proposed_word_ratio: 0,
      proposals: [],
      detail: 'Caption correction was not part of this review revision.',
    }),
  }).strict(),
  route: z.object({
    channel_profile_key: z.string().min(1),
    category: z.string().min(1),
    discord_thread_id: z.string().regex(/^\d{17,20}$/u),
  }).strict(),
  preview: z.object({
    transport: z.literal('youtube_unlisted'),
    account_key: z.string().min(1),
    youtube_channel_id: z.string().min(1),
    credential_env: z.string().min(1),
    credentials_available: z.boolean(),
    campaign_destination_authorized: z.boolean(),
    operator_risk_accepted: z.boolean().default(false),
    operator_risk_revision: z.string().max(200).default(''),
    reuse_as_publication_if_approved: z.boolean(),
    delete_on_reject: z.literal(true),
    delete_after_verified_external_submission: z.boolean().default(false),
  }).strict(),
  destinations: z.array(ManifestDestinationSchema).min(1).max(3),
  approval: z.object({
    action: z.enum(['publish_exact_youtube_preview', 'approve_exact_destinations', 'review_only']),
    exact_manifest_required: z.literal(true),
    separate_marketplace_submission_required: z.literal(true),
    operator_review_notes: z.array(z.string().min(1).max(500)).max(50).default([]),
    publication_blockers: z.array(z.string().min(1).max(500)).max(50),
  }).strict(),
  preview_blockers: z.array(z.string().min(1).max(500)).max(50),
  created_at: z.string().datetime({ offset: true }),
}).strict();

const OPERATOR_REVIEW_BLOCKERS = new Set([
  'benchmark_output_never_publication_eligible',
  'operator_render_approval_required',
  'composition_tracking_not_yet_proven',
  'gameplay_subject_tracking_not_yet_proven',
  'caption_correction_unavailable',
  'qa_caption_correction',
  'caption_corrections_included_in_operator_review',
  'caption_requirement_unknown',
]);

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function requireMatchingRoute(channelProfile, publicationProfile) {
  const route = channelProfile?.review;
  if (!route) throw new Error(`Channel profile ${channelProfile?.key || '(unknown)'} has no review route.`);
  const accountKey = String(route.preview?.account_key || '').trim();
  if (!accountKey) throw new Error(`Channel profile ${channelProfile.key} has no preview account mapping.`);
  if (accountKey !== publicationProfile.account_key) {
    throw new Error(`Preview account ${accountKey} does not match publication profile ${publicationProfile.account_key}.`);
  }
  const registryThread = String(publicationProfile.metadata?.review_thread_id || '').trim();
  if (registryThread !== route.discord_thread_id) {
    throw new Error(`Review thread mismatch for ${accountKey}.`);
  }
  return route;
}

function resolveDestinations(request, channelProfile, previewBlockers) {
  const configuredByPlatform = new Map(
    channelProfile.destinations.map((destination) => [destination.platform, destination]),
  );
  return request.destinations.map((requested) => {
    const configured = configuredByPlatform.get(requested.platform);
    if (!configured) {
      previewBlockers.push(`destination_not_configured:${requested.platform}`);
      return null;
    }
    if (!configured.enabled) previewBlockers.push(`destination_disabled:${requested.platform}`);
    return {
      platform: requested.platform,
      account_key: configured.account_key,
      publication_adapter: configured.publication_adapter,
      configured_enabled: configured.enabled,
      copy: requested.copy,
    };
  }).filter(Boolean);
}

export function buildClippingPublicationReviewManifest({
  request: requestInput,
  benchmarkManifest: benchmarkInput,
  campaignRow,
  campaignIsLatest,
  channelProfile,
  publicationProfile: publicationProfileInput,
  previewCredentialsAvailable = false,
  engineEnabled = false,
  mediaProductionEnabled = false,
  now = new Date(),
} = {}) {
  const request = ClippingPublicationReviewRequestSchema.parse(requestInput);
  const benchmark = MediaBenchmarkManifestSchema.parse(benchmarkInput);
  const publicationProfile = normalizePublicationChannelProfile(publicationProfileInput);
  const route = requireMatchingRoute(channelProfile, publicationProfile);

  if (request.channel_profile_key !== channelProfile.key) {
    throw new Error('Review request channel profile does not match the resolved channel profile.');
  }
  if (campaignRow?.id !== benchmark.campaign_id
      || campaignRow?.revision_hash !== benchmark.revision_hash) {
    throw new Error('Campaign revision does not match the benchmark manifest.');
  }

  const terms = campaignRow.terms_summary || {};
  if (benchmark.campaign_terms_sha256 !== hashJson(terms)) {
    throw new Error('Campaign terms do not match the benchmark manifest.');
  }
  const allowedPlatforms = new Set(terms.distribution?.allowed_platforms || []);
  const requestedPlatforms = request.destinations.map((destination) => destination.platform);
  const previewBlockers = [];
  const publicationBlockers = [...request.known_quality_blockers];
  const destinations = resolveDestinations(request, channelProfile, previewBlockers);

  if (!engineEnabled) previewBlockers.push('clipping_engine_disabled');
  if (!mediaProductionEnabled) previewBlockers.push('media_production_disabled');
  if (!channelProfile.enabled) previewBlockers.push('channel_profile_disabled');
  if (campaignRow.status !== 'accepted') previewBlockers.push('campaign_revision_not_accepted');
  if (campaignIsLatest !== true) previewBlockers.push('campaign_revision_not_latest');
  if (benchmark.status !== 'rendered_review_required') previewBlockers.push('benchmark_not_rendered');
  if (!benchmark.quality.hard_checks_passed) previewBlockers.push('deterministic_render_qa_failed');
  if (!benchmark.artifacts.render_path || !benchmark.artifacts.render_sha256
      || !benchmark.artifacts.render_plan_sha256 || !benchmark.artifacts.render_receipt_sha256) {
    previewBlockers.push('render_artifacts_incomplete');
  }
  for (const platform of requestedPlatforms) {
    if (!allowedPlatforms.has(platform)) previewBlockers.push(`campaign_destination_not_allowed:${platform}`);
  }
  const maximumSubmissions = terms.distribution?.max_platform_submissions_per_asset;
  if (Number.isInteger(maximumSubmissions) && requestedPlatforms.length > maximumSubmissions) {
    previewBlockers.push('campaign_destination_count_exceeded');
  }
  if (requestedPlatforms.length > 1) {
    const campaignCrossPosting = terms.distribution?.cross_posting;
    const operatorCrossPosting = terms.operator_assumptions?.cross_posting?.status === 'accepted';
    if (!['allowed', 'required'].includes(campaignCrossPosting) && !operatorCrossPosting) {
      previewBlockers.push('cross_posting_not_authorized');
    }
  }

  const youtubeRequested = requestedPlatforms.includes('youtube_shorts');
  const youtubeCampaignAllowed = allowedPlatforms.has('youtube_shorts');
  const previewRiskAcceptance = route.preview.operator_risk_acceptance;
  const reviewOnlyPreviewAccepted = !route.preview.require_campaign_destination
    && previewRiskAcceptance?.approved === true;
  const youtubeDestination = destinations.find((destination) => destination.platform === 'youtube_shorts');
  if (youtubeDestination && youtubeDestination.account_key !== publicationProfile.account_key) {
    previewBlockers.push('youtube_preview_destination_account_mismatch');
  }
  const deadlineAt = campaignRow.deadline_at
    || terms.timing?.submission_deadline_at
    || terms.timing?.expires_at;
  if (deadlineAt) {
    const deadline = new Date(deadlineAt);
    if (Number.isNaN(deadline.getTime()) || deadline.getTime() <= now.getTime()) {
      previewBlockers.push('campaign_deadline_expired_or_invalid');
    }
  }
  if (!route.preview.enabled) previewBlockers.push('preview_route_disabled');
  if (!youtubeRequested && !reviewOnlyPreviewAccepted) {
    previewBlockers.push('youtube_preview_not_in_exact_destination_set');
  }
  if (route.preview.require_campaign_destination && !youtubeCampaignAllowed) {
    previewBlockers.push('youtube_preview_not_authorized_by_campaign_destination');
  }
  if (!previewCredentialsAvailable) previewBlockers.push('preview_credentials_unavailable');
  if (publicationProfile.status !== 'active') previewBlockers.push('preview_account_paused');
  if (!publicationProfile.youtube.channel_id) previewBlockers.push('preview_youtube_channel_id_missing');
  if (!publicationProfile.youtube.oauth_refresh_token_env) previewBlockers.push('preview_oauth_env_missing');
  if (publicationProfile.workflow.preview_visibility !== 'unlisted') {
    previewBlockers.push('preview_visibility_not_unlisted');
  }
  if (!publicationProfile.workflow.require_preview_approval
      || !publicationProfile.workflow.require_publish_approval) {
    previewBlockers.push('publication_approval_gate_incomplete');
  }
  if (!publicationProfile.workflow.delete_preview_on_reject || !route.preview.delete_on_reject) {
    previewBlockers.push('preview_rejection_cleanup_disabled');
  }

  publicationBlockers.push(...benchmark.blockers.filter(
    (blocker) => !OPERATOR_REVIEW_BLOCKERS.has(blocker),
  ));
  const operatorReviewNotes = unique(benchmark.blockers.filter(
    (blocker) => OPERATOR_REVIEW_BLOCKERS.has(blocker),
  ));
  const normalizedPreviewBlockers = unique(previewBlockers);
  const normalizedPublicationBlockers = unique(publicationBlockers);
  const identity = {
    request,
    campaign_id: campaignRow.id,
    campaign_revision_hash: campaignRow.revision_hash,
    benchmark_id: benchmark.benchmark_id,
    render_sha256: benchmark.artifacts.render_sha256,
    discord_thread_id: route.discord_thread_id,
    preview_account_key: publicationProfile.account_key,
    youtube_channel_id: publicationProfile.youtube.channel_id,
  };
  const reviewId = `clipping-review-${hashJson(identity).slice(0, 16)}`;
  const canApproveDestinations = normalizedPreviewBlockers.length === 0
    && normalizedPublicationBlockers.length === 0
    && destinations.length === request.destinations.length;

  return ClippingPublicationReviewManifestSchema.parse({
    schema: 'orion-clipping-publication-review.v1',
    review_id: reviewId,
    status: normalizedPreviewBlockers.length === 0 ? 'review_ready' : 'preview_blocked',
    campaign: {
      id: campaignRow.id,
      revision_hash: campaignRow.revision_hash,
      marketplace_key: campaignRow.marketplace_key,
      external_campaign_id: campaignRow.external_campaign_id,
      source_url: campaignRow.source_url,
      title: terms.title,
    },
    media: {
      benchmark_id: benchmark.benchmark_id,
      benchmark_manifest_sha256: request.benchmark_manifest_sha256,
      source_sha256: benchmark.source_sha256,
      source_manifest_sha256: benchmark.source_manifest_sha256,
      render_plan_sha256: benchmark.artifacts.render_plan_sha256,
      render_sha256: benchmark.artifacts.render_sha256,
      render_receipt_sha256: benchmark.artifacts.render_receipt_sha256,
      render_path: benchmark.artifacts.render_path,
      caption_correction: benchmark.caption_correction,
    },
    route: {
      channel_profile_key: channelProfile.key,
      category: channelProfile.category,
      discord_thread_id: route.discord_thread_id,
    },
    preview: {
      transport: route.preview.transport,
      account_key: publicationProfile.account_key,
      youtube_channel_id: publicationProfile.youtube.channel_id,
      credential_env: publicationProfile.youtube.oauth_refresh_token_env,
      credentials_available: Boolean(previewCredentialsAvailable),
      campaign_destination_authorized: youtubeCampaignAllowed,
      operator_risk_accepted: reviewOnlyPreviewAccepted,
      operator_risk_revision: previewRiskAcceptance?.revision || '',
      reuse_as_publication_if_approved: youtubeRequested
        && route.preview.reuse_as_publication_if_approved,
      delete_on_reject: route.preview.delete_on_reject,
      delete_after_verified_external_submission:
        route.preview.delete_after_verified_external_submission,
    },
    destinations,
    approval: {
      action: canApproveDestinations
        ? youtubeRequested ? 'publish_exact_youtube_preview' : 'approve_exact_destinations'
        : 'review_only',
      exact_manifest_required: true,
      separate_marketplace_submission_required: true,
      operator_review_notes: operatorReviewNotes,
      publication_blockers: normalizedPublicationBlockers,
    },
    preview_blockers: normalizedPreviewBlockers,
    created_at: now.toISOString(),
  });
}

export function buildClippingPublicationReviewTask(manifestInput, runtime = {}) {
  const manifest = ClippingPublicationReviewManifestSchema.parse(manifestInput);
  const manifestSha256 = createClippingPublicationReviewHash(manifest);
  const taskId = `TASK-ORION-CLIP-PREVIEW-${manifest.review_id.slice(-16).toUpperCase()}`;
  return {
    task_id: taskId,
    status: 'awaiting_approval',
    approval_required: true,
    approval_reason: 'The exact unlisted preview is ready. Approval records publication intent but does not publish or submit it.',
    automation_type: 'clipping_publication_review',
    runtime_action: ['publish_exact_youtube_preview', 'approve_exact_destinations']
      .includes(manifest.approval.action)
      ? 'clipping_preview_decision'
      : 'clipping_review_only',
    requires_approval: true,
    domain: 'clipping',
    target_agent: 'clipping-engine',
    summary: `Review ${manifest.campaign.title} for ${manifest.destinations.map((item) => item.platform).join(', ')}`,
    clipping_publication_review: {
      review_id: manifest.review_id,
      manifest_sha256: manifestSha256,
      campaign_id: manifest.campaign.id,
      revision_hash: manifest.campaign.revision_hash,
      render_sha256: manifest.media.render_sha256,
      discord_thread_id: manifest.route.discord_thread_id,
      preview_account_key: manifest.preview.account_key,
      youtube_channel_id: manifest.preview.youtube_channel_id,
      destination_platforms: manifest.destinations.map((item) => item.platform),
      approval_action: manifest.approval.action,
      operator_review_notes: manifest.approval.operator_review_notes,
      publication_id: String(runtime.publicationId || ''),
      video_id: String(runtime.videoId || ''),
      preview_url: String(runtime.previewUrl || ''),
      youtube_video_id: String(runtime.youtubeVideoId || ''),
      youtube_visibility: String(runtime.youtubeVisibility || ''),
      upload_receipt_path: String(runtime.uploadReceiptPath || ''),
      upload_receipt_sha256: String(runtime.uploadReceiptSha256 || ''),
      discord_message_id: String(runtime.discordMessageId || ''),
      caption_correction: {
        status: manifest.media.caption_correction.status,
        proposed_word_count: manifest.media.caption_correction.proposed_word_count,
        proposed_word_ratio: manifest.media.caption_correction.proposed_word_ratio,
        substitutions: manifest.media.caption_correction.proposals.map((proposal) => ({
          original_text: proposal.original_text,
          replacement_text: proposal.replacement_text,
          confidence: proposal.confidence,
        })),
        detail: manifest.media.caption_correction.detail,
      },
    },
  };
}

export function createClippingPublicationReviewHash(manifestInput) {
  const manifest = ClippingPublicationReviewManifestSchema.parse(manifestInput);
  const { created_at: _createdAt, ...decisionBinding } = manifest;
  return hashJson(decisionBinding);
}
