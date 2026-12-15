import { SupabasePublicationStore } from '../../product-video-agent/src/publication-store.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';

export function isClippingPreviewDecisionTask(task) {
  return task?.runtime_action === 'clipping_preview_decision'
    && task?.automation_type === 'clipping_publication_review'
    && Boolean(task?.clipping_publication_review);
}

export function publicClippingPreviewDecisionError(error) {
  const message = String(error?.message || '');
  if (/stale|unexpected Discord message|already (?:approved|rejected)|newer campaign revision/u.test(message)) {
    return message;
  }
  return 'The exact preview decision could not be persisted. The video was not published; try again later.';
}

function required(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`Clipping preview decision requires ${label}.`);
  return normalized;
}

function createPublicationStore(config) {
  return new SupabasePublicationStore({
    supabaseUrl: config?.env?.SUPABASE_URL,
    apiKey: config?.env?.SUPABASE_SECRET_KEY || config?.env?.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: config?.runtimePaths?.logsDir,
    telemetryService: 'discord-clipping-preview-decision',
  });
}

export async function persistClippingPreviewDecision({
  task,
  decision,
  config,
  publicationStore = null,
  campaignStore = null,
  now = new Date(),
} = {}) {
  if (!isClippingPreviewDecisionTask(task)) return null;
  if (!['approve', 'reject'].includes(decision?.decision)) {
    throw new Error('Clipping preview decisions support only approve or reject.');
  }
  const binding = task.clipping_publication_review;
  const publicationId = required(binding.publication_id, 'publication_id');
  const externalId = required(binding.youtube_video_id, 'youtube_video_id');
  const manifestSha256 = required(binding.manifest_sha256, 'manifest_sha256');
  const expectedChannelId = required(binding.discord_thread_id, 'the review thread reference');
  const expectedMessageId = required(binding.discord_message_id, 'the review message reference');
  const actualChannelId = required(decision.channelId, 'the interaction channel ID');
  const actualMessageId = required(decision.messageId, 'the interaction message ID');
  if (actualChannelId !== expectedChannelId || actualMessageId !== expectedMessageId) {
    throw new Error('Clipping preview decision came from a stale or unexpected Discord message.');
  }
  const operatorId = required(decision.actorId, 'an approved Discord operator ID');
  if (decision.decision === 'reject' && !String(decision.reason || '').trim()) {
    throw new Error('Clipping preview feedback requires a reason.');
  }

  const campaigns = campaignStore || ClippingCampaignStore.fromEnv(config?.env);
  const campaign = await campaigns.getCampaignRevision({
    campaignId: required(binding.campaign_id, 'campaign_id'),
    revisionHash: required(binding.revision_hash, 'campaign revision_hash'),
  });
  if (!campaign || campaign.status !== 'accepted') {
    throw new Error('Clipping preview decision is stale because its campaign revision is no longer accepted.');
  }
  const latest = await campaigns.getLatestCampaignRevision({
    marketplaceKey: campaign.marketplace_key,
    externalCampaignId: campaign.external_campaign_id,
  });
  if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
    throw new Error('Clipping preview decision is stale because a newer campaign revision exists.');
  }

  const store = publicationStore || createPublicationStore(config);
  const publication = await store.fetchPublicationById(publicationId);
  if (!publication) throw new Error('Clipping preview publication no longer exists.');
  const exact = publication.metadata?.clipping_review || {};
  if (publication.external_id !== externalId
      || exact.manifest_sha256 !== manifestSha256
      || exact.render_sha256 !== binding.render_sha256) {
    throw new Error('Clipping preview decision is stale because the exact media binding changed.');
  }
  const accepted = decision.decision === 'approve';
  const decidedAt = now.toISOString();
  const nextState = accepted ? 'preview_approved' : 'revision_requested';
  const decisionReceipt = {
    decision: accepted ? 'approved' : 'rejected',
    operator_id: operatorId,
    operator_name: String(decision.actor || '').trim(),
    reason: String(decision.reason || '').trim(),
    discord_channel_id: actualChannelId,
    discord_message_id: actualMessageId,
    discord_interaction_id: required(decision.interactionId || actualMessageId, 'an interaction receipt ID'),
    review_manifest_sha256: manifestSha256,
    render_sha256: binding.render_sha256,
    youtube_video_id: externalId,
    decided_at: decidedAt,
  };
  const updated = await store.decideClippingPreview({
    id: publicationId,
    externalId,
    reviewManifestSha256: manifestSha256,
    patch: {
      status: nextState,
      metadata: {
        ...(publication.metadata || {}),
        workflow_state: nextState,
        clipping_preview_decision: decisionReceipt,
        ...(accepted ? {} : {
          preview_cleanup_required: true,
          preview_cleanup_reason: 'Exact clipping preview was rejected with operator feedback.',
        }),
      },
    },
  });
  if (!updated) {
    const current = await store.fetchPublicationById(publicationId);
    const currentState = String(current?.metadata?.workflow_state || current?.status || '').trim();
    if (['preview_approved', 'revision_requested'].includes(currentState)) {
      throw new Error(`Clipping preview was already ${currentState === 'preview_approved' ? 'approved' : 'rejected'}.`);
    }
    throw new Error('Clipping preview decision became stale before it could be recorded.');
  }
  return {
    publication: updated,
    decision: decisionReceipt,
    cleanupRequired: !accepted,
  };
}
