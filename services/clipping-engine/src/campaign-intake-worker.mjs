import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore, INTAKE_CONTRACT_REVISION } from './campaign-store.mjs';
import { buildStandingDiscoveryApproval } from './discovery-orchestrator.mjs';
import {
  createDiscoveryCandidateCacheRepository,
  recordDiscoveryOutcome,
} from './discovery-candidate-cache.mjs';
import { runSupervisedCampaignIntake } from './supervised-intake.mjs';
import { tryAcquireContentRewardsBrowserLock } from './content-rewards-browser-lock.mjs';

const JOB_TYPE = 'inspect_campaign_revision';
const RETRYABLE_STATUSES = new Set([
  'deferred_resource_busy',
  'model_processing_failed',
  'persistence_failed',
  'inspection_blocked',
]);

function safeError(error) {
  return String(error?.message || error || 'Unknown campaign intake failure.').slice(0, 1200);
}

function safeInspectionIssue(result) {
  const inspection = result?.inspection || {};
  const linked = Array.isArray(inspection.linked_evidence_errors)
    ? inspection.linked_evidence_errors[0]
    : null;
  const linkedUrl = linked?.url ? ` at ${linked.url}` : '';
  const linkedReason = linked?.reason ? ` (${linked.reason})` : '';
  return `${inspection.status || result?.status || 'unknown'}${linkedReason}${linkedUrl}`.slice(0, 1000);
}

function retryDelayMinutes(job) {
  const attempt = Math.max(1, Number(job?.attempt_count || 1));
  return Math.min(60, 2 * (2 ** (attempt - 1)));
}

async function persistDiscoveryOutcome({
  repository,
  sourceUrl,
  status,
  reason,
  allocator,
  now,
}) {
  if (!repository) return { updated: false, warning: '' };
  try {
    const cache = await repository.load(now);
    const updated = recordDiscoveryOutcome(
      cache,
      sourceUrl,
      { status, reason, contractRevision: INTAKE_CONTRACT_REVISION },
      allocator,
      now,
    );
    await repository.save(updated);
    return {
      updated: updated.entries.some((entry) => (
        entry.source_url === sourceUrl && entry.last_outcome_status === status
      )),
      warning: '',
    };
  } catch (error) {
    return { updated: false, warning: safeError(error) };
  }
}

export async function runCampaignIntakeWorkerOnce({
  config,
  runtimeConfig,
  projectRoot = process.cwd(),
  store = null,
  candidateCacheRepository = null,
  workerId = `clipping-campaign-intake-${process.pid}`,
  intake = runSupervisedCampaignIntake,
  acquireBrowserLock,
  now = new Date(),
} = {}) {
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig?.env);
  const cacheRepository = candidateCacheRepository || (!store
    ? createDiscoveryCandidateCacheRepository({
      cacheDirectory: config.discovery_allocator.cache_directory,
      marketplaceKey: 'content-rewards',
      projectRoot,
    })
    : null);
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
      throw new Error('Campaign intake job references an unsupported marketplace adapter.');
    }
    const policyRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
    if (!policyRevision || input.discovery_policy_revision !== policyRevision) {
      throw new Error('Campaign intake discovery authorization revision is stale.');
    }
    if (input.intake_contract_revision !== INTAKE_CONTRACT_REVISION) {
      throw new Error('Campaign intake deterministic contract revision is stale.');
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
      const eligibility = result.deterministic_assessment?.eligibility || null;
      const rejection = result.status === 'not_shortlisted' ? {
        deterministic_status: String(eligibility?.status || 'rejected'),
        blockers: (eligibility?.blockers || []).slice(0, 20),
        review: (eligibility?.review || []).slice(0, 20),
        score: Number(result.deterministic_assessment?.score || 0),
      } : null;
      await campaignStore.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: {
          intake_status: result.status,
          campaign_url: input.campaign_url,
          search_profile_key: input.search_profile_key,
          persistence: result.persistence || null,
          inspection: result.inspection || null,
          ...(rejection ? { rejection } : {}),
        },
        receipt: {
          intake_status: result.status,
          inspected_at: now.toISOString(),
          deterministic_status: result.deterministic_assessment?.eligibility?.status
            || result.campaign?.eligibility?.status
            || '',
          ...(rejection ? { rejection } : {}),
        },
      });
      const cache = await persistDiscoveryOutcome({
        repository: cacheRepository,
        sourceUrl: input.campaign_url,
        status: result.status,
        reason: rejection?.blockers?.join(',') || result.status,
        allocator: config.discovery_allocator,
        now,
      });
      return {
        status: 'completed',
        job_id: job.id,
        intake_status: result.status,
        ...(rejection ? { rejection } : {}),
        discovery_cache_updated: cache.updated,
        ...(cache.warning ? { cache_warning: cache.warning } : {}),
      };
    }

    if (RETRYABLE_STATUSES.has(result.status) && result.retryable === true) {
      const issue = safeInspectionIssue(result);
      const retryAt = new Date(now.getTime() + retryDelayMinutes(job) * 60_000).toISOString();
      await campaignStore.deferClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        nextRetryAt: retryAt,
        receipt: {
          intake_status: result.status,
          deferred_at: now.toISOString(),
          inspection: result.inspection || null,
          reason: result.reason || issue,
        },
        error: `Campaign intake deferred after ${result.status}: ${issue}`,
      });
      const cache = await persistDiscoveryOutcome({
        repository: cacheRepository,
        sourceUrl: input.campaign_url,
        status: 'inspection_blocked',
        reason: issue,
        allocator: config.discovery_allocator,
        now,
      });
      return {
        status: 'deferred',
        job_id: job.id,
        intake_status: result.status,
        retry_at: retryAt,
        discovery_cache_updated: cache.updated,
        ...(cache.warning ? { cache_warning: cache.warning } : {}),
      };
    }

    const issue = safeInspectionIssue(result);
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      outputRef: {
        intake_status: result.status,
        campaign_url: input.campaign_url,
        search_profile_key: input.search_profile_key,
        inspection: result.inspection || null,
      },
      receipt: {
        intake_status: result.status,
        reviewed_at: now.toISOString(),
        inspection: result.inspection || null,
        reason: result.reason || issue,
      },
      error: `Campaign intake ended in ${result.status}: ${issue}`,
    });
    const cache = await persistDiscoveryOutcome({
      repository: cacheRepository,
      sourceUrl: input.campaign_url,
      status: result.status,
      reason: issue,
      allocator: config.discovery_allocator,
      now,
    });
    return {
      status: 'review',
      job_id: job.id,
      intake_status: result.status,
      inspection_issue: issue,
      discovery_cache_updated: cache.updated,
      ...(cache.warning ? { cache_warning: cache.warning } : {}),
    };
  } catch (error) {
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: { failed_at: now.toISOString() },
      error: safeError(error),
    });
    return { status: 'review', job_id: job.id, error: safeError(error) };
  }
  } finally {
    browserLock.release?.();
  }
}
