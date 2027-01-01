import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore, INTAKE_CONTRACT_REVISION } from './campaign-store.mjs';
import { runContentRewardsInspectionJoin } from './content-rewards-browser.mjs';
import { tryAcquireContentRewardsBrowserLock } from './content-rewards-browser-lock.mjs';
import {
  enqueueInspectionJoinRecovery,
  listRecoverableInspectionJoinJobs,
} from './inspection-join-recovery.mjs';

const JOB_TYPE = 'join_campaign_for_inspection';

function safeError(error) {
  return String(error?.message || error || 'Unknown inspection join failure.').slice(0, 1200);
}

export async function runInspectionJoinWorkerOnce({
  config,
  runtimeConfig,
  projectRoot = process.cwd(),
  store = null,
  workerId = `clipping-inspection-join-${process.pid}`,
  joinCampaign = runContentRewardsInspectionJoin,
  acquireBrowserLock,
  now = new Date(),
} = {}) {
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig?.env);
  const browserLock = tryAcquireContentRewardsBrowserLock({
    projectRoot,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (!browserLock.acquired) {
    return {
      status: 'deferred_resource_busy',
      job_type: JOB_TYPE,
      resource: 'content_rewards_browser',
      reason: browserLock.reason,
    };
  }
  try {
  const [job] = await campaignStore.claimClippingJobsByType({
    workerId,
    jobTypes: [JOB_TYPE],
    limit: 1,
    leaseSeconds: 900,
  });
  if (!job) return { status: 'idle', job_type: JOB_TYPE };

  const input = job.input_ref || {};
  const marketplace = config.marketplaces.find((item) => item.key === input.marketplace_key);
  try {
    if (!marketplace || marketplace.key !== 'content-rewards') {
      throw new Error('Inspection join job references an unsupported marketplace adapter.');
    }
    if (input.access_mode !== 'open') {
      throw new Error('Inspection join job is not bound to verified open access.');
    }
    const policyRevision = createMarketplacePermissionRevision(marketplace, 'inspection_join');
    if (!policyRevision || input.policy_revision !== policyRevision) {
      throw new Error('Inspection join authorization revision is stale.');
    }
    const result = await joinCampaign({
      marketplace,
      campaignUrl: input.campaign_url,
      expectedRevision: policyRevision,
      intent: job,
      env: runtimeConfig?.env,
      asOf: now,
      cwd: projectRoot,
    });
    if (['joined_and_verified', 'already_joined'].includes(result.status)) {
      const discoveryPolicyRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
      const intakeJobs = [];
      for (const searchProfileKey of [...new Set(input.search_profile_keys || [])].sort()) {
        const intakeJob = await campaignStore.enqueueCampaignIntake({
          marketplaceKey: marketplace.key,
          externalCampaignId: input.external_campaign_id,
          campaignUrl: input.campaign_url,
          searchProfileKey,
          discoveryPolicyRevision,
          intakeContractRevision: INTAKE_CONTRACT_REVISION,
          discoveryInspectionId: input.discovery_inspection_id ?? null,
          priority: job.priority || 0,
        });
        if (!intakeJob?.id) {
          throw new Error(`Inspection join succeeded but intake enqueue failed for ${searchProfileKey}.`);
        }
        intakeJobs.push({ id: intakeJob.id, search_profile_key: searchProfileKey });
      }
      await campaignStore.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: {
          campaign_url: input.campaign_url,
          marketplace_key: marketplace.key,
          join_status: result.status,
          search_profile_keys: input.search_profile_keys || [],
          intake_jobs: intakeJobs,
        },
        receipt: result.receipt || { readback_status: result.status },
      });
      return {
        status: 'completed',
        job_id: job.id,
        join_status: result.status,
        intake_jobs: intakeJobs,
      };
    }
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: result.receipt || { readback_status: result.status },
      error: `Inspection join ended in ${result.status}; no automatic retry is allowed.`,
    });
    return { status: 'review', job_id: job.id, join_status: result.status };
  } catch (error) {
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { failed_at: now.toISOString(), mutation_retry_allowed: false },
      error: safeError(error),
    });
    return { status: 'review', job_id: job.id, error: safeError(error) };
  }
  } finally {
    browserLock.release?.();
  }
}

export async function recoverPreMutationInspectionJoins({ store, limit = 10 } = {}) {
  if (!store) throw new Error('Inspection join recovery requires a campaign store.');
  const reviewed = await listRecoverableInspectionJoinJobs({ store, limit });
  const recovered = [];
  for (const reviewJob of reviewed) {
    const recoveryJob = await enqueueInspectionJoinRecovery({ store, reviewJob });
    recovered.push({
      review_job_id: reviewJob.id,
      recovery_job_id: recoveryJob.id,
      campaign_url: reviewJob.input_ref.campaign_url,
    });
  }
  return {
    status: recovered.length > 0 ? 'recovery_jobs_queued' : 'no_recoverable_joins',
    recovered_count: recovered.length,
    recovered,
  };
}
