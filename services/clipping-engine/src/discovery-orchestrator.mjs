import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';
import { runContentRewardsInspection } from './content-rewards-browser.mjs';

function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function externalCampaignId(campaignUrl) {
  const segments = new URL(campaignUrl).pathname.split('/').filter(Boolean);
  return segments.at(-1) || 'unknown-campaign';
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
  const candidates = (discovery.candidates || [])
    .filter((candidate) => Array.isArray(candidate.routes) && candidate.routes.length > 0)
    .slice(0, detailLimit);
  const results = [];
  let queuedCount = 0;

  for (const candidate of candidates) {
    const approval = buildStandingDiscoveryApproval({
      marketplace,
      campaignUrl: candidate.source_url,
    });
    const inspection = await inspectCampaign({
      marketplace,
      campaignUrl: candidate.source_url,
      approval,
      expectedRevision: discoveryRevision,
      env: runtimeConfig?.env,
      asOf: now,
      cwd: projectRoot,
    });
    const searchProfileKeys = unique(
      candidate.routes.map((route) => route.search_profile_key),
    ).sort();
    const priority = Math.max(0, Math.min(100, Number(candidate.priority?.priority_score || 0)));
    const id = externalCampaignId(candidate.source_url);
    const result = {
      rank: candidate.rank,
      source_url: candidate.source_url,
      title: candidate.title,
      inspection_status: String(inspection?.status || 'unknown'),
      access_mode: String(inspection?.access_mode || candidate.access_mode || 'unknown'),
      search_profile_keys: searchProfileKeys,
      queued_jobs: [],
    };

    if (inspection?.status === 'join_required' && inspection?.access_mode === 'open') {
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
    } else if (inspection?.status === 'inspected') {
      for (const searchProfileKey of searchProfileKeys) {
        const job = await campaignStore.enqueueCampaignIntake({
          marketplaceKey: marketplace.key,
          externalCampaignId: id,
          campaignUrl: candidate.source_url,
          searchProfileKey,
          discoveryPolicyRevision: discoveryRevision,
          priority,
        });
        if (!job?.id) throw new Error(`Could not persist campaign intake for ${candidate.source_url}.`);
        result.queued_jobs.push({ job_id: job.id, job_type: 'inspect_campaign_revision' });
        queuedCount += 1;
      }
    }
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
    candidates: results,
  };
}
