import { readFile } from 'node:fs/promises';
import { SupabasePublicationStore } from '../../product-video-agent/src/publication-store.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';
import {
  ClippingPublishSubmitApprovalManifestSchema,
  createClippingPublishSubmitManifestHash,
} from './publish-submit-review.mjs';

export function isClippingPublishSubmitDecisionTask(task) {
  return task?.runtime_action === 'clipping_publish_submit_decision'
    && task?.automation_type === 'clipping_publish_submit_review'
    && Boolean(task?.clipping_publish_submit);
}

export function publicClippingPublishSubmitDecisionError(error) {
  const message = String(error?.message || '');
  if (/stale|unexpected Discord message|already (?:approved|rejected)|newer campaign revision/u.test(message)) {
    return message;
  }
  return 'The exact Publish & Submit decision could not be persisted. The video remains unlisted; try again later.';
}

function required(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`Clipping Publish & Submit decision requires ${label}.`);
  return normalized;
}

function createPublicationStore(config) {
  return new SupabasePublicationStore({
    supabaseUrl: config?.env?.SUPABASE_URL,
    apiKey: config?.env?.SUPABASE_SECRET_KEY || config?.env?.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: config?.runtimePaths?.logsDir,
    telemetryService: 'discord-clipping-publish-submit-decision',
  });
}

async function loadManifest(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function assertTaskManifest(binding, manifest) {
  const manifestSha256 = createClippingPublishSubmitManifestHash(manifest);
  if (manifestSha256 !== binding.manifest_sha256
      || manifest.approval_id !== binding.approval_id
      || manifest.review_manifest_sha256 !== binding.review_manifest_sha256
      || manifest.discord_thread_id !== binding.discord_thread_id) {
    throw new Error('Clipping Publish & Submit decision is stale because its exact approval binding changed.');
  }
  if (manifest.schema === 'orion-clipping-destination-publish-submit-review.v1') {
    if (manifest.campaign.id !== binding.campaign_id
        || manifest.campaign.revision_hash !== binding.revision_hash
        || manifest.preview.publication_id !== binding.publication_id
        || manifest.preview.youtube_video_id !== binding.youtube_video_id
        || manifest.preview.render_sha256 !== binding.render_sha256
        || manifest.destination_binding_sha256 !== binding.submission_request_sha256
        || binding.form_fingerprint !== 'pending_after_destination_publication'
        || manifest.marketplace_key !== binding.marketplace_key
        || manifest.destination.platform !== binding.destination_platform
        || manifest.destination.account_key !== binding.destination_account_key) {
      throw new Error('Clipping Publish & Submit decision is stale because its destination binding changed.');
    }
    return manifestSha256;
  }
  const request = manifest.submission_request;
  if (request.campaign.id !== binding.campaign_id
      || request.campaign.revision_hash !== binding.revision_hash
      || request.publication.id !== binding.publication_id
      || request.publication.external_id !== binding.youtube_video_id
      || request.publication.render_sha256 !== binding.render_sha256
      || manifest.submission_preflight.request_sha256 !== binding.submission_request_sha256
      || manifest.submission_preflight.form_fingerprint !== binding.form_fingerprint
      || request.marketplace_key !== binding.marketplace_key
      || request.destination.platform !== binding.destination_platform
      || request.destination.account_key !== binding.destination_account_key) {
    throw new Error('Clipping Publish & Submit decision is stale because its exact request changed.');
  }
  return manifestSha256;
}

async function enqueueApprovedJob({ campaigns, binding, manifestSha256 }) {
  return campaigns.enqueuePublishAndSubmit({
    campaignId: binding.campaign_id,
    campaignRevisionHash: binding.revision_hash,
    publicationId: binding.publication_id,
    publicationExternalId: binding.youtube_video_id,
    submissionRequestSha256: binding.submission_request_sha256,
    formFingerprint: binding.form_fingerprint,
    approvalManifestPath: binding.manifest_path,
    approvalManifestSha256: manifestSha256,
    discordThreadId: binding.discord_thread_id,
    discordMessageId: binding.discord_message_id,
    destinationPlatform: binding.destination_platform,
    maxAttempts: binding.destination_platform === 'instagram_reels' ? 12 : 1,
  });
}

export async function persistClippingPublishSubmitDecision({
  task,
  decision,
  config,
  publicationStore = null,
  campaignStore = null,
  manifestLoader = loadManifest,
  now = new Date(),
} = {}) {
  if (!isClippingPublishSubmitDecisionTask(task)) return null;
  if (!['approve', 'reject'].includes(decision?.decision)) {
    throw new Error('Clipping Publish & Submit decisions support only approve or reject.');
  }
  const binding = task.clipping_publish_submit;
  const expectedChannelId = required(binding.discord_thread_id, 'the review thread reference');
  const expectedMessageId = required(binding.discord_message_id, 'the review message reference');
  const actualChannelId = required(decision.channelId, 'the interaction channel ID');
  const actualMessageId = required(decision.messageId, 'the interaction message ID');
  if (actualChannelId !== expectedChannelId || actualMessageId !== expectedMessageId) {
    throw new Error('Clipping Publish & Submit decision came from a stale or unexpected Discord message.');
  }
  const operatorId = required(decision.actorId, 'an approved Discord operator ID');
  if (decision.decision === 'reject' && !String(decision.reason || '').trim()) {
    throw new Error('Clipping Publish & Submit feedback requires a reason.');
  }

  const manifestPath = required(binding.manifest_path, 'the approval manifest path');
  const manifest = ClippingPublishSubmitApprovalManifestSchema.parse(await manifestLoader(manifestPath));
  const manifestSha256 = assertTaskManifest(binding, manifest);
  const campaigns = campaignStore || ClippingCampaignStore.fromEnv(config?.env);
  const campaign = await campaigns.getCampaignRevision({
    campaignId: required(binding.campaign_id, 'campaign_id'),
    revisionHash: required(binding.revision_hash, 'campaign revision_hash'),
  });
  if (!campaign || campaign.status !== 'accepted') {
    throw new Error('Clipping Publish & Submit decision is stale because its campaign revision is no longer accepted.');
  }
  const latest = await campaigns.getLatestCampaignRevision({
    marketplaceKey: campaign.marketplace_key,
    externalCampaignId: campaign.external_campaign_id,
  });
  if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
    throw new Error('Clipping Publish & Submit decision is stale because a newer campaign revision exists.');
  }

  const store = publicationStore || createPublicationStore(config);
  const publicationId = required(binding.publication_id, 'publication_id');
  const externalId = required(binding.youtube_video_id, 'youtube_video_id');
  const publication = await store.fetchPublicationById(publicationId);
  if (!publication) throw new Error('Clipping Publish & Submit publication no longer exists.');
  const exact = publication.metadata?.clipping_publish_submit || {};
  if (publication.external_id !== externalId
      || exact.manifest_sha256 !== manifestSha256
      || exact.request_sha256 !== binding.submission_request_sha256
      || exact.form_fingerprint !== binding.form_fingerprint) {
    throw new Error('Clipping Publish & Submit decision is stale because the publication binding changed.');
  }

  const accepted = decision.decision === 'approve';
  const decisionReceipt = {
    decision: accepted ? 'approved' : 'rejected',
    approval_id: binding.approval_id,
    approval_manifest_sha256: manifestSha256,
    operator_id: operatorId,
    operator_name: String(decision.actor || '').trim(),
    reason: String(decision.reason || '').trim(),
    discord_channel_id: actualChannelId,
    discord_message_id: actualMessageId,
    discord_interaction_id: required(decision.interactionId || actualMessageId, 'an interaction receipt ID'),
    decided_at: now.toISOString(),
  };
  const nextState = accepted ? 'publish_submit_queued' : 'revision_requested';
  let updated = await store.decideClippingPublishSubmit({
    id: publicationId,
    externalId,
    approvalManifestSha256: manifestSha256,
    patch: {
      status: accepted ? 'review' : 'revision_requested',
      metadata: {
        ...(publication.metadata || {}),
        workflow_state: nextState,
        clipping_publish_submit_decision: decisionReceipt,
        ...(accepted ? {} : {
          preview_cleanup_required: true,
          preview_cleanup_reason: 'Publish & Submit was rejected with operator feedback.',
        }),
      },
    },
  });

  let reconciled = false;
  if (!updated) {
    updated = await store.fetchPublicationById(publicationId);
    const existing = updated?.metadata?.clipping_publish_submit_decision;
    if (existing?.approval_id !== binding.approval_id
        || existing?.approval_manifest_sha256 !== manifestSha256) {
      throw new Error('Clipping Publish & Submit decision became stale before it could be recorded.');
    }
    if (existing.decision !== decisionReceipt.decision) {
      throw new Error(`Clipping Publish & Submit was already ${existing.decision}.`);
    }
    reconciled = true;
  }

  const job = accepted
    ? await enqueueApprovedJob({ campaigns, binding, manifestSha256 })
    : null;
  if (accepted && !job?.id) {
    throw new Error('Clipping Publish & Submit approval was recorded, but its durable job could not be reconciled.');
  }
  return {
    publication: updated,
    decision: decisionReceipt,
    manifest,
    job,
    reconciled,
    cleanupRequired: !accepted,
  };
}
