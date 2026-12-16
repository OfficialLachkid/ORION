import { z } from 'zod';
import { buildApprovalButtons } from '../../discord-bot/src/approval-buttons.mjs';
import { hashJson } from './media-artifacts.mjs';
import {
  MarketplaceSubmissionPreflightSchema,
  MarketplaceSubmissionRequestSchema,
  createMarketplaceSubmissionRequestHash,
} from './marketplace-submission-contract.mjs';
import {
  ClippingPublicationReviewManifestSchema,
  createClippingPublicationReviewHash,
} from './publication-review.mjs';

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const ApprovalIdSchema = z.string().regex(/^clipping-publish-submit-[a-f0-9]{16}$/u);

export const ClippingPublishSubmitManifestSchema = z.object({
  schema: z.literal('orion-clipping-publish-submit-review.v1'),
  approval_id: ApprovalIdSchema,
  review_id: z.string().regex(/^clipping-review-[a-f0-9]{16}$/u),
  review_manifest_sha256: Sha256Schema,
  campaign_title: z.string().trim().min(1).max(500),
  discord_thread_id: z.string().regex(/^\d{17,20}$/u),
  submission_request: MarketplaceSubmissionRequestSchema,
  submission_preflight: MarketplaceSubmissionPreflightSchema,
  created_at: z.string().datetime({ offset: true }),
}).strict();

export function buildClippingMarketplaceSubmissionRequest({
  reviewManifest: reviewInput,
  publication,
  marketplacePermissionRevision,
} = {}) {
  const review = ClippingPublicationReviewManifestSchema.parse(reviewInput);
  const destination = review.destinations.find((item) => item.platform === 'youtube_shorts');
  if (!destination) throw new Error('Publish & Submit currently requires an exact YouTube Shorts destination.');
  if (!review.campaign.source_url) throw new Error('Publish & Submit requires the exact campaign URL.');
  if (!publication?.id || !publication?.external_id || !publication?.preview_url) {
    throw new Error('Publish & Submit requires the verified YouTube preview identity.');
  }
  return MarketplaceSubmissionRequestSchema.parse({
    schema: 'orion-marketplace-submission-request.v1',
    marketplace_key: review.campaign.marketplace_key,
    marketplace_permission_revision: marketplacePermissionRevision,
    campaign: {
      id: review.campaign.id,
      revision_hash: review.campaign.revision_hash,
      external_campaign_id: review.campaign.external_campaign_id,
      url: review.campaign.source_url,
    },
    destination: {
      platform: destination.platform,
      account_key: destination.account_key,
    },
    publication: {
      id: publication.id,
      external_id: publication.external_id,
      public_url: publication.preview_url,
      channel_id: review.preview.youtube_channel_id,
      render_sha256: review.media.render_sha256,
      review_manifest_sha256: createClippingPublicationReviewHash(review),
    },
  });
}

export function createClippingPublishSubmitManifest({
  reviewManifest: reviewInput,
  submissionRequest: requestInput,
  submissionPreflight: preflightInput,
  now = new Date(),
} = {}) {
  const review = ClippingPublicationReviewManifestSchema.parse(reviewInput);
  const request = MarketplaceSubmissionRequestSchema.parse(requestInput);
  const preflight = MarketplaceSubmissionPreflightSchema.parse(preflightInput);
  const reviewManifestSha256 = createClippingPublicationReviewHash(review);
  const requestSha256 = createMarketplaceSubmissionRequestHash(request);
  if (preflight.status !== 'ready' || !preflight.form_fingerprint || !preflight.form_contract) {
    throw new Error('Publish & Submit approval requires a ready marketplace preflight.');
  }
  if (preflight.request_sha256 !== requestSha256
      || request.publication.review_manifest_sha256 !== reviewManifestSha256
      || request.campaign.id !== review.campaign.id
      || request.campaign.revision_hash !== review.campaign.revision_hash) {
    throw new Error('Publish & Submit inputs do not bind the exact reviewed campaign and render.');
  }
  const identity = {
    review_id: review.review_id,
    review_manifest_sha256: reviewManifestSha256,
    request_sha256: requestSha256,
    form_fingerprint: preflight.form_fingerprint,
    discord_thread_id: review.route.discord_thread_id,
  };
  return ClippingPublishSubmitManifestSchema.parse({
    schema: 'orion-clipping-publish-submit-review.v1',
    approval_id: `clipping-publish-submit-${hashJson(identity).slice(0, 16)}`,
    review_id: review.review_id,
    review_manifest_sha256: reviewManifestSha256,
    campaign_title: review.campaign.title,
    discord_thread_id: review.route.discord_thread_id,
    submission_request: request,
    submission_preflight: preflight,
    created_at: now.toISOString(),
  });
}

export function createClippingPublishSubmitManifestHash(input) {
  const manifest = ClippingPublishSubmitManifestSchema.parse(input);
  const { created_at: _createdAt, ...binding } = manifest;
  return hashJson(binding);
}

export function buildClippingPublishSubmitTask(manifestInput, runtime = {}) {
  const manifest = ClippingPublishSubmitManifestSchema.parse(manifestInput);
  const manifestSha256 = createClippingPublishSubmitManifestHash(manifest);
  return {
    task_id: `TASK-ORION-CLIP-PUBLISH-${manifest.approval_id.slice(-16).toUpperCase()}`,
    status: 'awaiting_approval',
    approval_required: true,
    approval_reason: 'Approval makes the exact verified preview public and immediately submits its URL to the exact campaign.',
    automation_type: 'clipping_publish_submit_review',
    runtime_action: 'clipping_publish_submit_decision',
    requires_approval: true,
    domain: 'clipping',
    target_agent: 'clipping-engine',
    summary: `Publish and submit ${manifest.campaign_title}`,
    clipping_publish_submit: {
      approval_id: manifest.approval_id,
      manifest_sha256: manifestSha256,
      manifest_path: String(runtime.manifestPath || ''),
      campaign_id: manifest.submission_request.campaign.id,
      revision_hash: manifest.submission_request.campaign.revision_hash,
      publication_id: manifest.submission_request.publication.id,
      youtube_video_id: manifest.submission_request.publication.external_id,
      render_sha256: manifest.submission_request.publication.render_sha256,
      review_manifest_sha256: manifest.review_manifest_sha256,
      submission_request_sha256: manifest.submission_preflight.request_sha256,
      form_fingerprint: manifest.submission_preflight.form_fingerprint,
      marketplace_key: manifest.submission_request.marketplace_key,
      destination_platform: manifest.submission_request.destination.platform,
      destination_account_key: manifest.submission_request.destination.account_key,
      discord_thread_id: manifest.discord_thread_id,
      discord_message_id: String(runtime.discordMessageId || ''),
      config_path: String(runtime.configPath || ''),
      channels_path: String(runtime.channelsPath || ''),
    },
  };
}

function truncate(value, limit = 1024) {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

export function buildClippingPublishSubmitCard({ manifest: input, task, status = 'awaiting_publish_submit_approval', detail = '' } = {}) {
  const manifest = ClippingPublishSubmitManifestSchema.parse(input);
  const request = manifest.submission_request;
  const preflight = manifest.submission_preflight;
  const pending = status === 'awaiting_publish_submit_approval';
  return {
    content: '',
    embeds: [{
      title: truncate(`Clipping publication · ${manifest.campaign_title}`, 256),
      url: request.publication.public_url,
      description: pending
        ? 'This exact verified preview is ready. Approval will make the same YouTube video public and immediately submit its URL to the bound marketplace campaign.'
        : truncate(detail || 'ORION is processing the exact approved publication and submission.'),
      color: status === 'published_and_submitted' ? 0x2ecc71
        : status.includes('uncertain') || status.includes('failed') || status.includes('blocked') ? 0xe74c3c
          : pending ? 0xd4a017 : 0x3498db,
      fields: [
        { name: 'Status', value: `\`${status}\``, inline: true },
        { name: 'Destination', value: `${request.destination.platform} · \`${truncate(request.destination.account_key, 120)}\``, inline: true },
        { name: 'Marketplace state', value: truncate(preflight.observed.campaign_status || 'unknown'), inline: true },
        { name: 'Open preview/publication', value: `[Watch the exact video](${request.publication.public_url})`, inline: false },
        { name: 'Observed budget', value: truncate(preflight.observed.budget_text || 'Not shown'), inline: false },
        { name: 'Submission window', value: `Within ${preflight.observed.recent_post_max_age_minutes} minutes after publication`, inline: true },
        { name: 'Render', value: `\`${request.publication.render_sha256}\``, inline: false },
        { name: 'Campaign revision', value: `\`${request.campaign.revision_hash}\``, inline: false },
        { name: 'Approval binding', value: `\`${createClippingPublishSubmitManifestHash(manifest)}\``, inline: false },
      ],
      footer: { text: 'One exact approval · one publication · one submission · no blind retry' },
      timestamp: manifest.created_at,
    }],
    components: pending ? buildApprovalButtons(task?.task_id, {
      approveLabel: 'Publish & Submit',
      rejectLabel: 'Give Feedback',
    }) : [],
    allowed_mentions: { parse: [] },
  };
}
