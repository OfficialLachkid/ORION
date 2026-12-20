import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';
import { buildStandingDiscoveryApproval } from './discovery-orchestrator.mjs';
import { runSupervisedCampaignIntake } from './supervised-intake.mjs';

const JOB_TYPE = 'inspect_campaign_revision';
const RETRYABLE_STATUSES = new Set([
  'deferred_resource_busy',
  'model_processing_failed',
  'persistence_failed',
]);

function safeError(error) {
  return String(error?.message || error || 'Unknown campaign intake failure.').slice(0, 1200);
}

export async function runCampaignIntakeWorkerOnce({
  config,
  runtimeConfig,
  projectRoot = process.cwd(),
  store = null,
  workerId = `clipping-campaign-intake-${process.pid}`,
  intake = runSupervisedCampaignIntake,
  now = new Date(),
} = {}) {
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig?.env);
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
      throw new Error('Campaign intake job references an unsupported marketplace adapter.');
    }
    const policyRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
    if (!policyRevision || input.discovery_policy_revision !== policyRevision) {
      throw new Error('Campaign intake discovery authorization revision is stale.');
    }
    const result = await intake({
      request: {
        marketplace_key: marketplace.key,
        campaign_url: input.campaign_url,
        search_profile_key: input.search_profile_key,
        discovery_approval: buildStandingDiscoveryApproval({
          marketplace,
          campaignUrl: input.campaign_url,
        }),
      },
      config,
      projectRoot,
      env: runtimeConfig?.env,
      asOf: now,
      store: campaignStore,
    });

    if (result.status === 'qualification_queued' || result.status === 'not_shortlisted') {
      await campaignStore.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: {
          intake_status: result.status,
          campaign_url: input.campaign_url,
          search_profile_key: input.search_profile_key,
          persistence: result.persistence || null,
        },
        receipt: {
          intake_status: result.status,
          inspected_at: now.toISOString(),
          deterministic_status: result.deterministic_assessment?.eligibility?.status
            || result.campaign?.eligibility?.status
            || '',
        },
      });
      return { status: 'completed', job_id: job.id, intake_status: result.status };
    }

    if (RETRYABLE_STATUSES.has(result.status) && result.retryable !== false) {
      const retryAt = new Date(now.getTime() + 2 * 60_000).toISOString();
      await campaignStore.deferClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        nextRetryAt: retryAt,
        receipt: { intake_status: result.status, deferred_at: now.toISOString() },
        error: `Campaign intake deferred after ${result.status}.`,
      });
      return { status: 'deferred', job_id: job.id, intake_status: result.status, retry_at: retryAt };
    }

    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { intake_status: result.status, reviewed_at: now.toISOString() },
      error: `Campaign intake ended in ${result.status}; operator review is required.`,
    });
    return { status: 'review', job_id: job.id, intake_status: result.status };
  } catch (error) {
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { failed_at: now.toISOString() },
      error: safeError(error),
    });
    return { status: 'review', job_id: job.id, error: safeError(error) };
  }
}
