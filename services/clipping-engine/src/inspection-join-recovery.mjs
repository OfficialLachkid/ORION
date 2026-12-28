const RECOVERY_PROJECTION = [
  'id',
  'job_type',
  'status',
  'priority',
  'input_ref',
  'receipt',
].join(',');

export async function listRecoverableInspectionJoinJobs({ store, limit = 10 } = {}) {
  if (!store?.request) throw new Error('Inspection join recovery requires a campaign store.');
  const boundedLimit = Math.max(1, Math.min(25, Number(limit || 10)));
  const query = [
    `select=${RECOVERY_PROJECTION}`,
    'namespace=eq.clipping',
    'job_type=eq.join_campaign_for_inspection',
    'status=eq.review',
    'order=created_at.asc',
    `limit=${boundedLimit}`,
  ].join('&');
  const rows = await store.request(`/rest/v1/orion_jobs?${query}`);
  return (rows || []).filter((job) => {
    const input = job.input_ref || {};
    const receipt = job.receipt || {};
    return input.access_mode === 'open'
      && Number(input.recovery_generation || 0) === 0
      && receipt.readback_status === 'browser_open_failed'
      && receipt.join_attempted !== true;
  });
}

export async function enqueueInspectionJoinRecovery({ store, reviewJob } = {}) {
  if (!store?.enqueueInspectionJoin) {
    throw new Error('Inspection join recovery requires a campaign store.');
  }
  const input = reviewJob?.input_ref || {};
  const receipt = reviewJob?.receipt || {};
  if (reviewJob?.status !== 'review'
      || reviewJob?.job_type !== 'join_campaign_for_inspection'
      || input.access_mode !== 'open'
      || Number(input.recovery_generation || 0) !== 0
      || receipt.readback_status !== 'browser_open_failed'
      || receipt.join_attempted === true) {
    throw new Error('Inspection join recovery requires exact pre-mutation browser-open evidence.');
  }
  return store.enqueueInspectionJoin({
    marketplaceKey: input.marketplace_key,
    externalCampaignId: input.external_campaign_id,
    campaignUrl: input.campaign_url,
    accessMode: input.access_mode,
    policyRevision: input.policy_revision,
    searchProfileKeys: input.search_profile_keys || [],
    priority: reviewJob.priority || 0,
    recoveryOfJobId: reviewJob.id,
    recoveryGeneration: 1,
  });
}
