import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore, INTAKE_CONTRACT_REVISION } from './campaign-store.mjs';
import { runContentRewardsInspection } from './content-rewards-browser.mjs';
import {
  allocateDiscoveryCandidates,
  createDiscoveryCandidateCacheRepository,
  observeDiscoveryCandidates,
  recordDiscoveryInspection,
} from './discovery-candidate-cache.mjs';

function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function externalCampaignId(campaignUrl) {
  const segments = new URL(campaignUrl).pathname.split('/').filter(Boolean);
  return segments.at(-1) || 'unknown-campaign';
}

function safeError(error) {
  return String(error?.message || error || 'Unknown campaign detail inspection failure.')
    .replace(/\s+/gu, ' ')
    .slice(0, 500);
}

export function buildStandingDiscoveryApproval({ marketplace, campaignUrl }) {
  const standing = marketplace?.discovery?.standing_authorization || {};
  return {
    approved: standing.approved === true,
    action: 'discovery',
    marketplace_key: marketplace.key,
    campaign_url: campaignUrl,
    revision: createMarketplacePermissionRevision(marketplace, 'discovery'),
    approved_at: standing.approved_at,
    approved_by: standing.approved_by,
  };
}

export async function queueRankedCampaignInspections({
  discovery,
  config,
  runtimeConfig,
  marketplace,
  store = null,
  candidateCacheRepository = null,
  inspectCampaign = runContentRewardsInspection,
  projectRoot = process.cwd(),
  now = new Date(),
} = {}) {
  if (discovery?.status !== 'ranked_for_read_only_inspection') {
    return {
      schema: 'orion-clipping-discovery-orchestration.v1',
      status: 'discovery_not_ready',
      discovery_status: String(discovery?.status || 'unknown'),
      inspected_count: 0,
      queued_count: 0,
      candidates: [],
    };
  }
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig?.env);
  const discoveryRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
  const joinRevision = createMarketplacePermissionRevision(marketplace, 'inspection_join');
  if (!discoveryRevision || !joinRevision) {
    throw new Error('Discovery orchestration requires current discovery and inspection-join policies.');
  }
  const detailLimit = Math.max(1, Math.min(
    100,
    Number(config.budgets?.max_inspection_joins_per_run || 20),
  ));
  const routedCandidates = (discovery.candidates || [])
    .filter((candidate) => Array.isArray(candidate.routes) && candidate.routes.length > 0);
  const cacheRepository = candidateCacheRepository || createDiscoveryCandidateCacheRepository({
    cacheDirectory: config.discovery_allocator.cache_directory,
    marketplaceKey: marketplace.key,
    projectRoot,
  });
  const priorCache = await cacheRepository.load(now);
  const allocation = allocateDiscoveryCandidates({
    candidates: routedCandidates,
    cache: priorCache,
    allocator: config.discovery_allocator,
    limit: detailLimit,
    outcomeContractRevision: INTAKE_CONTRACT_REVISION,
    now,
  });
  let candidateCache = observeDiscoveryCandidates(
    priorCache,
    routedCandidates,
    config.discovery_allocator,
    now,
  );
  await cacheRepository.save(candidateCache);
  const results = [];
  let queuedCount = 0;

  for (const allocated of allocation.selected) {
    const candidate = allocated.candidate;
    const approval = buildStandingDiscoveryApproval({
      marketplace,
      campaignUrl: candidate.source_url,
    });
    const searchProfileKeys = unique(
      candidate.routes.map((route) => route.search_profile_key),
    ).sort();
    const priority = Math.max(0, Math.min(100, Number(candidate.priority?.priority_score || 0)));
    const id = externalCampaignId(candidate.source_url);
    let inspection;
    let inspectionError = '';
    try {
      inspection = await inspectCampaign({
        marketplace,
        campaignUrl: candidate.source_url,
        approval,
        expectedRevision: discoveryRevision,
        env: runtimeConfig?.env,
        asOf: now,
        cwd: projectRoot,
      });
    } catch (error) {
      inspectionError = safeError(error);
      inspection = { status: 'inspection_error', access_mode: 'unknown' };
    }
    const inspectionStatus = String(inspection?.status || 'unknown');
    const accessMode = String(inspection?.access_mode || candidate.access_mode || 'unknown');
    const result = {
      rank: candidate.rank,
      source_url: candidate.source_url,
      title: candidate.title,
      allocation_reason: allocated.allocation_reason,
      allocation_score: allocated.allocation_score,
      inspection_status: inspectionStatus,
      access_mode: accessMode,
      search_profile_keys: searchProfileKeys,
      queued_jobs: [],
      ...(inspectionError ? { error: inspectionError } : {}),
    };

    if (inspectionStatus === 'join_required' && accessMode === 'open') {
      const job = await campaignStore.enqueueInspectionJoin({
        marketplaceKey: marketplace.key,
        externalCampaignId: id,
        campaignUrl: candidate.source_url,
        accessMode: 'open',
        policyRevision: joinRevision,
        searchProfileKeys,
        priority,
      });
      if (!job?.id) throw new Error(`Could not persist inspection join for ${candidate.source_url}.`);
      result.queued_jobs.push({ job_id: job.id, job_type: 'join_campaign_for_inspection' });
      queuedCount += 1;
    } else if (inspectionStatus === 'inspected') {
      for (const searchProfileKey of searchProfileKeys) {
        const job = await campaignStore.enqueueCampaignIntake({
          marketplaceKey: marketplace.key,
          externalCampaignId: id,
          campaignUrl: candidate.source_url,
          searchProfileKey,
          discoveryPolicyRevision: discoveryRevision,
          intakeContractRevision: INTAKE_CONTRACT_REVISION,
          priority,
        });
        if (!job?.id) throw new Error(`Could not persist campaign intake for ${candidate.source_url}.`);
        result.queued_jobs.push({ job_id: job.id, job_type: 'inspect_campaign_revision' });
        queuedCount += 1;
      }
    }
    candidateCache = recordDiscoveryInspection(
      candidateCache,
      candidate,
      { status: inspectionStatus, accessMode, error: inspectionError },
      config.discovery_allocator,
      now,
    );
    await cacheRepository.save(candidateCache);
    results.push(result);
  }

  return {
    schema: 'orion-clipping-discovery-orchestration.v1',
    status: 'inspection_work_queued',
    marketplace_key: marketplace.key,
    discovered_count: discovery.discovered_count,
    ranked_count: discovery.ranked_count,
    routed_candidate_count: (discovery.candidates || []).filter(
      (candidate) => candidate.routes?.length > 0,
    ).length,
    inspected_count: results.length,
    queued_count: queuedCount,
    detail_limit: detailLimit,
    allocator: {
      eligible_count: allocation.eligible_count,
      selected_count: allocation.selected.length,
      skipped_recent_count: allocation.skipped_recent_count,
      deferred_eligible_count: allocation.deferred_eligible_count,
      selected_by_profile: allocation.selected_by_profile,
      cache_entry_count: candidateCache.entries.length,
      cache_path: cacheRepository.path || 'injected',
    },
    candidates: results,
  };
}
