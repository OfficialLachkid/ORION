import { ClippingCampaignStore } from './campaign-store.mjs';

export function isClippingCampaignDecisionTask(task) {
  return task?.runtime_action === 'clipping_campaign_decision'
    && task?.automation_type === 'clipping_campaign_acceptance'
    && Boolean(task?.clipping_campaign_decision);
}

export function publicClippingDecisionError(error) {
  const message = String(error?.message || '');
  if (/stale or unexpected Discord message|newer revision exists|already (?:accepted|rejected)/u.test(message)) {
    return message;
  }
  return 'Durable campaign state is unavailable, so no decision was recorded. Try again later.';
}

function required(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`Clipping campaign decision requires ${label}.`);
  return normalized;
}

export async function persistClippingCampaignDecision({
  task,
  decision,
  config,
  store = null,
} = {}) {
  if (!isClippingCampaignDecisionTask(task)) return null;
  if (!['approve', 'reject'].includes(decision?.decision)) {
    throw new Error('Clipping campaign decisions support only approve or reject.');
  }

  const binding = task.clipping_campaign_decision;
  const campaignId = required(binding.campaign_id, 'campaign_id');
  const revisionHash = required(binding.revision_hash, 'revision_hash');
  const jobId = required(binding.job_id, 'job_id');
  const operatorId = required(decision.actorId, 'an approved Discord operator ID');
  const expectedChannelId = required(binding.discord_channel_id, 'the review channel reference');
  const expectedMessageId = required(binding.discord_message_id, 'the review message reference');
  const actualChannelId = required(decision.channelId, 'the interaction channel ID');
  const actualMessageId = required(decision.messageId, 'the interaction message ID');
  if (actualChannelId !== expectedChannelId || actualMessageId !== expectedMessageId) {
    throw new Error('Clipping campaign decision came from a stale or unexpected Discord message.');
  }

  const decisionStore = store || ClippingCampaignStore.fromEnv(config?.env);
  const result = await decisionStore.recordDecision({
    campaignId,
    revisionHash,
    jobId,
    decision: decision.decision === 'approve' ? 'accepted' : 'rejected',
    operatorId,
    discordChannelId: actualChannelId,
    discordMessageId: actualMessageId,
    discordInteractionId: required(decision.interactionId || decision.messageId, 'an interaction receipt ID'),
    reason: decision.reason || '',
  });
  if (result?.duplicate) {
    throw new Error(`Clipping campaign revision was already ${result.decision}.`);
  }
  if (result?.decision !== 'accepted' || !decisionStore.getSourceJobForDecision) return result;
  try {
    const mediaJob = await decisionStore.getSourceJobForDecision({
      campaignId, decisionId: result.id,
    });
    return { ...result, source_job_id: mediaJob?.id || null,
      source_job_status: mediaJob?.status || 'missing' };
  } catch {
    // The acceptance has already committed. Do not misreport it as rejected.
    return { ...result, source_job_id: null, source_job_status: 'unverified' };
  }
}
