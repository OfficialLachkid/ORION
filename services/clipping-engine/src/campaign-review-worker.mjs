import { resolve } from 'node:path';
import { inspectOllamaRuntime } from '../../../scripts/lib/ollama-runtime.mjs';
import { sendDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';
import {
  removePersistedPendingTask,
  upsertPersistedPendingTask,
} from '../../discord-bot/src/pending-task-store.mjs';
import {
  assessCampaignCandidate,
  buildCampaignShortlist,
  createCampaignRevisionHash,
  normalizeCampaignImport,
} from './campaign-contract.mjs';
import { qualifyCampaignsWithOllama } from './campaign-qualifier.mjs';
import { buildCampaignShortlistDiscordPayload } from './discord-shortlist.mjs';

const WORKER_SCHEMA = 'orion-clipping-qualification-worker.v1';

function campaignFromRow(row) {
  const terms = row?.terms_summary || {};
  return normalizeCampaignImport({
    schema_version: '1.0',
    ...terms,
    marketplace_key: row.marketplace_key,
    external_campaign_id: row.external_campaign_id,
    search_profile_key: row.search_profile_key,
    source_url: row.source_url,
    evidence: {
      ...(terms.evidence || {}),
      manifest_path: row.evidence_manifest_path || null,
      missing_fields: terms.evidence?.missing_fields || [],
    },
  });
}

function discordNonce(revisionHash) {
  return `clip-${String(revisionHash || '').slice(0, 20)}`;
}

function workerResult(status, extra = {}) {
  return { schema: WORKER_SCHEMA, status, ...extra };
}

function startJobHeartbeat({ store, job, intervalMs = 120_000, leaseSeconds = 900 }) {
  let failure = null;
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = store.heartbeatClaimedJob({
      jobId: job.id,
      claimToken: job.claim_token,
      leaseSeconds,
    }).then((healthy) => {
      if (healthy !== true) throw new Error('Qualification job heartbeat lost its active claim.');
    }).catch((error) => {
      failure = error;
    });
  }, intervalMs);
  timer.unref?.();
  return {
    async assertHealthy() {
      await pending;
      if (failure) throw failure;
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}

export async function runCampaignQualificationWorkerOnce({
  config,
  runtimeConfig,
  store,
  projectRoot = process.cwd(),
  workerId = `clipping-qualification-${process.pid}`,
  asOf = new Date(),
  acquireLock = acquireRuntimeResourceLock,
  inspectModel = inspectOllamaRuntime,
  qualifyCampaigns = qualifyCampaignsWithOllama,
  sendDiscord = sendDiscordChannelMessage,
  persistPendingTask = upsertPersistedPendingTask,
  removePendingTask = removePersistedPendingTask,
} = {}) {
  if (!store) throw new Error('Qualification worker requires a campaign store.');
  if (config?.enabled !== true || !config.search_profiles?.some((profile) => profile.enabled)) {
    throw new Error('Clipping engine and at least one search profile must be enabled before qualification.');
  }
  const channelId = String(runtimeConfig?.channelIds?.clipping || '').trim();
  if (!channelId) throw new Error('Qualification worker requires DISCORD_CLIPPING_CHANNEL_ID.');

  const [job] = await store.claimClippingJobsByType({
    workerId,
    jobTypes: ['qualify_campaign'],
    limit: 1,
    leaseSeconds: 900,
  });
  if (!job) return workerResult('idle');

  const campaignRow = await store.getCampaignRevision({
    campaignId: job.input_ref?.campaign_id,
    revisionHash: job.input_ref?.revision_hash,
  });
  if (!campaignRow) {
    await store.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { worker_schema: WORKER_SCHEMA },
      error: 'Persisted campaign revision is missing.',
    });
    return workerResult('missing_campaign_review', { job_id: job.id });
  }

  const searchProfile = config.search_profiles.find(
    (profile) => profile.key === campaignRow.search_profile_key,
  );
  const channelProfile = config.channel_profiles.find(
    (profile) => profile.key === searchProfile?.channel_profile_key,
  );
  if (!searchProfile || !channelProfile || searchProfile.enabled !== true) {
    await store.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { worker_schema: WORKER_SCHEMA },
      error: 'Configured search or channel profile is missing.',
    });
    return workerResult('profile_missing_review', { job_id: job.id });
  }

  const campaign = campaignFromRow(campaignRow);
  if (createCampaignRevisionHash(campaign) !== campaignRow.revision_hash) {
    await store.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { worker_schema: WORKER_SCHEMA },
      error: 'Persisted campaign terms no longer match their revision hash.',
    });
    return workerResult('revision_mismatch_review', { job_id: job.id, campaign_id: campaignRow.id });
  }
  const assessmentContext = {
    searchProfile,
    channelProfile,
    limit: 1,
    now: asOf,
  };
  const deterministicAssessment = assessCampaignCandidate(campaign, assessmentContext);
  const shortlist = buildCampaignShortlist([campaign], assessmentContext);
  if (shortlist.length === 0) {
    const rejection = {
      deterministic_status: deterministicAssessment.eligibility.status,
      blockers: deterministicAssessment.eligibility.blockers.slice(0, 20),
      review: deterministicAssessment.eligibility.review.slice(0, 20),
      score: deterministicAssessment.score,
    };
    await store.completeClaimedJob({
      jobId: job.id,
      claimToken: job.claim_token,
      outputRef: {
        campaign_id: campaignRow.id,
        revision_hash: campaignRow.revision_hash,
        rejection,
      },
      receipt: { worker_schema: WORKER_SCHEMA, outcome: 'not_shortlisted', rejection },
    });
    return workerResult('not_shortlisted', {
      job_id: job.id,
      campaign_id: campaignRow.id,
      rejection,
    });
  }

  const lockPath = resolve(projectRoot, 'data/runtime/resource-locks/ollama.lock');
  let releaseLock;
  const heartbeat = startJobHeartbeat({ store, job });
  try {
    releaseLock = acquireLock(lockPath);
    await inspectModel({
      baseUrl: config.models.qualification.endpoint,
      model: config.models.qualification.model,
      requireIdle: false,
    });
    const modelResult = await qualifyCampaigns({
      shortlist,
      modelConfig: config.models.qualification,
    });
    const shortlistItem = shortlist[0];
    const assessment = modelResult.assessments.find(
      (item) => item.revision_hash === shortlistItem.revision_hash,
    );
    await heartbeat.assertHealthy();
    if (!assessment) throw new Error('Local model omitted the claimed campaign revision.');
    if (assessment.recommendation === 'skip') {
      await store.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: { campaign_id: campaignRow.id, revision_hash: campaignRow.revision_hash },
        receipt: { worker_schema: WORKER_SCHEMA, outcome: 'model_skip', assessment },
      });
      return workerResult('model_skipped', { job_id: job.id, campaign_id: campaignRow.id });
    }

    const discord = buildCampaignShortlistDiscordPayload(shortlistItem, {
      campaignId: campaignRow.id,
      jobId: job.id,
      discordChannelId: channelId,
      submittedAt: asOf.toISOString(),
      modelAssessment: assessment,
    });
    const task = discord.task;
    persistPendingTask(runtimeConfig, task);

    const payload = {
      ...discord.payload,
      nonce: discordNonce(shortlistItem.revision_hash),
      enforce_nonce: true,
      allowed_mentions: { parse: [] },
    };
    const posted = await sendDiscord(runtimeConfig, channelId, payload);
    if (!posted?.posted || !posted.messageId) {
      removePendingTask(runtimeConfig, task.task_id);
      await store.markClaimedJobForReview({
        jobId: job.id,
        claimToken: job.claim_token,
        receipt: { worker_schema: WORKER_SCHEMA, discord_result: posted || null },
        error: `Discord campaign review post failed: ${posted?.reason || 'unknown error'}`,
      });
      return workerResult('discord_post_review', { job_id: job.id, reason: posted?.reason || 'unknown' });
    }

    const persistedTask = {
      ...task,
      clipping_campaign_decision: {
        ...task.clipping_campaign_decision,
        discord_message_id: posted.messageId,
      },
    };
    persistPendingTask(runtimeConfig, persistedTask);
    await store.markClaimedJobAwaitingReview({
      jobId: job.id,
      claimToken: job.claim_token,
      outputRef: {
        campaign_id: campaignRow.id,
        revision_hash: campaignRow.revision_hash,
        task_id: task.task_id,
      },
      receipt: {
        worker_schema: WORKER_SCHEMA,
        assessment,
        discord_nonce: payload.nonce,
      },
      discordChannelId: channelId,
      discordMessageId: posted.messageId,
    });
    return workerResult('awaiting_campaign_decision', {
      job_id: job.id,
      campaign_id: campaignRow.id,
      revision_hash: campaignRow.revision_hash,
      discord_channel_id: channelId,
      discord_message_id: posted.messageId,
      task_id: task.task_id,
    });
  } catch (error) {
    try {
      await store.markClaimedJobForReview({
        jobId: job.id,
        claimToken: job.claim_token,
        receipt: { worker_schema: WORKER_SCHEMA, stage: 'qualification_or_review_post' },
        error: error?.message || error,
      });
    } catch (persistenceError) {
      throw new AggregateError(
        [error, persistenceError],
        'Qualification failed and its durable review state could not be recorded.',
      );
    }
    return workerResult('qualification_review', {
      job_id: job.id,
      error_type: String(error?.name || 'Error'),
    });
  } finally {
    await heartbeat.stop();
    releaseLock?.();
  }
}

export { campaignFromRow, discordNonce, startJobHeartbeat };
