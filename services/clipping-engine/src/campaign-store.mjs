import { createCampaignRevisionHash, normalizeCampaignImport } from './campaign-contract.mjs';
import { accountRequirementsWereAssessed } from './campaign-account-requirements.mjs';
import { createJobIdempotencyKey, createJobInputRevision } from './job-lifecycle.mjs';
import { createSupabaseApiHeaders } from '../../lib/supabase-api-headers.mjs';

const CAMPAIGN_PROJECTION = [
  'id',
  'marketplace_key',
  'external_campaign_id',
  'search_profile_key',
  'source_url',
  'revision_hash',
  'status',
  'rights_status',
  'terms_summary',
  'evidence_manifest_path',
  'source_updated_at',
  'deadline_at',
  'created_at',
  'updated_at',
].join(',');

const JOB_PROJECTION = [
  'id',
  'namespace',
  'job_type',
  'subject_id',
  'idempotency_key',
  'input_revision',
  'status',
  'priority',
  'attempt_count',
  'max_attempts',
  'next_retry_at',
  'discord_channel_id',
  'discord_message_id',
  'created_at',
].join(',');

const DECISION_PROJECTION = [
  'id',
  'campaign_id',
  'revision_hash',
  'decision',
  'operator_id',
  'discord_channel_id',
  'discord_message_id',
  'discord_interaction_id',
  'reason',
  'decided_at',
].join(',');

const DECISION_RESULT_PROJECTION = [
  DECISION_PROJECTION,
  'duplicate',
  'campaign_status',
  'job_status',
].join(',');

const CLAIMED_JOB_PROJECTION = [
  ...JOB_PROJECTION.split(','),
  'input_ref',
  'worker_id',
  'claim_token',
  'lease_expires_at',
].join(',');

export const QUALIFICATION_CONTRACT_REVISION = 'clipping-qualification-v4';
export const INTAKE_CONTRACT_REVISION = 'clipping-intake-v2';
export const PRODUCTION_CONTRACT_REVISION = 'clipping-production-v1';
export const PUBLISH_SUBMIT_CONTRACT_REVISION = 'clipping-publish-submit-v1';

export class SupabaseQuotaError extends Error {
  constructor(message = 'Supabase quota or billing limit reached.') {
    super(message);
    this.name = 'SupabaseQuotaError';
    this.code = 'supabase_quota_exhausted';
    this.retryable = false;
  }
}

function compactTermsSummary(campaign) {
  return {
    title: campaign.title,
    campaign_owner: campaign.campaign_owner,
    source_creator: campaign.source_creator,
    brief: campaign.brief.slice(0, 8000),
    source: campaign.source,
    rights: campaign.rights,
    distribution: campaign.distribution,
    timing: campaign.timing,
    payout: campaign.payout,
    review: campaign.review,
    performance_snapshot: campaign.performance_snapshot,
    operator_assumptions: campaign.operator_assumptions,
    account_requirements: campaign.account_requirements,
    constraints: campaign.constraints,
    evidence: {
      captured_at: campaign.evidence.captured_at,
      urls: campaign.evidence.urls,
      topic_matches: campaign.evidence.topic_matches,
      manifest_sha256: campaign.evidence.manifest_sha256,
      missing_fields: campaign.evidence.missing_fields,
    },
  };
}

function readErrorText(payload, fallback) {
  if (typeof payload === 'string') return payload.slice(0, 1200);
  return String(payload?.message || payload?.error || payload?.hint || fallback || '').slice(0, 1200);
}

export class ClippingCampaignStore {
  constructor({ supabaseUrl, serviceRoleKey, fetchImpl = fetch } = {}) {
    this.supabaseUrl = String(supabaseUrl || '').replace(/\/+$/u, '');
    this.serviceRoleKey = String(serviceRoleKey || '');
    this.fetchImpl = fetchImpl;
    if (!this.supabaseUrl || !this.serviceRoleKey) {
      throw new Error('Supabase URL and backend secret key are required for ClippingCampaignStore.');
    }
  }

  static fromEnv(env = process.env, options = {}) {
    return new ClippingCampaignStore({
      supabaseUrl: env.SUPABASE_URL,
      serviceRoleKey: env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY,
      ...options,
    });
  }

  async request(path, { method = 'GET', body, prefer = '', expect = 'json' } = {}) {
    const response = await this.fetchImpl(`${this.supabaseUrl}${path}`, {
      method,
      headers: createSupabaseApiHeaders(this.serviceRoleKey, {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(prefer ? { Prefer: prefer } : {}),
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 402) throw new SupabaseQuotaError();
    if (!response.ok) {
      const payload = await response.text();
      throw new Error(`Supabase request failed with HTTP ${response.status}: ${readErrorText(payload)}`);
    }
    if (expect === 'minimal' || response.status === 204) return null;
    return response.json();
  }

  async upsertCampaignRevision(input) {
    const campaign = normalizeCampaignImport(input);
    const revisionHash = createCampaignRevisionHash(campaign);
    const rows = await this.request(
      `/rest/v1/clipping_campaigns?on_conflict=marketplace_key,external_campaign_id,revision_hash&select=${CAMPAIGN_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          marketplace_key: campaign.marketplace_key,
          external_campaign_id: campaign.external_campaign_id,
          search_profile_key: campaign.search_profile_key,
          source_url: campaign.source_url,
          revision_hash: revisionHash,
          status: 'imported',
          rights_status: 'review_required',
          terms_summary: compactTermsSummary(campaign),
          evidence_manifest_path: campaign.evidence.manifest_path,
          source_updated_at: campaign.timing.source_updated_at,
          deadline_at: campaign.timing.submission_deadline_at || campaign.timing.expires_at,
        }],
      },
    );
    return rows?.[0] || this.getCampaignRevisionByIdentity({
      marketplaceKey: campaign.marketplace_key,
      externalCampaignId: campaign.external_campaign_id,
      revisionHash,
    });
  }

  async listShortlistCandidates({ searchProfileKey, statuses = ['imported', 'qualified'], limit = 25 }) {
    const boundedLimit = Math.max(1, Math.min(25, Number(limit || 25)));
    const statusFilter = statuses.map((status) => encodeURIComponent(status)).join(',');
    const query = [
      `select=${CAMPAIGN_PROJECTION}`,
      `search_profile_key=eq.${encodeURIComponent(searchProfileKey)}`,
      `status=in.(${statusFilter})`,
      'order=updated_at.desc',
      `limit=${boundedLimit}`,
    ].join('&');
    return this.request(`/rest/v1/clipping_campaigns?${query}`);
  }

  async getCampaignRevision({ campaignId, revisionHash }) {
    const query = [
      `select=${CAMPAIGN_PROJECTION}`,
      `id=eq.${encodeURIComponent(campaignId)}`,
      `revision_hash=eq.${encodeURIComponent(revisionHash)}`,
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/clipping_campaigns?${query}`);
    return rows?.[0] || null;
  }

  async getCampaignRevisionByIdentity({ marketplaceKey, externalCampaignId, revisionHash }) {
    const query = [
      `select=${CAMPAIGN_PROJECTION}`,
      `marketplace_key=eq.${encodeURIComponent(marketplaceKey)}`,
      `external_campaign_id=eq.${encodeURIComponent(externalCampaignId)}`,
      `revision_hash=eq.${encodeURIComponent(revisionHash)}`,
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/clipping_campaigns?${query}`);
    return rows?.[0] || null;
  }

  async getLatestCampaignRevision({ marketplaceKey, externalCampaignId }) {
    const query = [
      `select=${CAMPAIGN_PROJECTION}`,
      `marketplace_key=eq.${encodeURIComponent(marketplaceKey)}`,
      `external_campaign_id=eq.${encodeURIComponent(externalCampaignId)}`,
      'order=created_at.desc,id.desc',
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/clipping_campaigns?${query}`);
    return rows?.[0] || null;
  }

  async getJobByIdempotencyKey(idempotencyKey) {
    const query = [
      `select=${JOB_PROJECTION}`,
      'namespace=eq.clipping',
      `idempotency_key=eq.${encodeURIComponent(idempotencyKey)}`,
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/orion_jobs?${query}`);
    return rows?.[0] || null;
  }

  async getCampaignDecision({ campaignId, revisionHash, decisionId }) {
    const query = [
      `select=${DECISION_PROJECTION}`,
      `id=eq.${encodeURIComponent(decisionId)}`,
      `campaign_id=eq.${encodeURIComponent(campaignId)}`,
      `revision_hash=eq.${encodeURIComponent(revisionHash)}`,
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/clipping_campaign_decisions?${query}`);
    return rows?.[0] || null;
  }

  async getSourceJobForDecision({ campaignId, decisionId }) {
    const query = [
      'select=id,status',
      'namespace=eq.clipping',
      'job_type=eq.acquire_campaign_source',
      `subject_id=eq.${encodeURIComponent(campaignId)}`,
      `input_ref->>decision_id=eq.${encodeURIComponent(decisionId)}`,
      'limit=1',
    ].join('&');
    const rows = await this.request(`/rest/v1/orion_jobs?${query}`);
    return rows?.[0] || null;
  }

  async enqueueQualification({
    campaignId,
    revisionHash,
    priority = 0,
    qualificationContractRevision = QUALIFICATION_CONTRACT_REVISION,
  }) {
    const inputRef = {
      campaign_id: campaignId,
      revision_hash: revisionHash,
      qualification_contract_revision: qualificationContractRevision,
    };
    const inputRevision = createJobInputRevision(inputRef);
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'qualify_campaign',
      subjectId: campaignId,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'qualify_campaign',
          subject_id: campaignId,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          input_ref: inputRef,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async enqueueInspectionJoin({
    marketplaceKey,
    externalCampaignId,
    campaignUrl,
    accessMode,
    policyRevision,
    searchProfileKeys = [],
    discoveryInspectionId = null,
    priority = 0,
    recoveryOfJobId = null,
    recoveryGeneration = 0,
  }) {
    if (accessMode !== 'open') {
      throw new Error('Inspection join jobs may only be enqueued for open campaigns.');
    }
    if (discoveryInspectionId != null && !/^[a-f0-9]{64}$/u.test(discoveryInspectionId)) {
      throw new Error('Discovery inspection ID must be a SHA-256 digest.');
    }
    const inputRef = {
      marketplace_key: marketplaceKey,
      external_campaign_id: externalCampaignId,
      campaign_url: campaignUrl,
      access_mode: accessMode,
      policy_revision: policyRevision,
      search_profile_keys: [...new Set(searchProfileKeys)].sort(),
      ...(discoveryInspectionId == null ? {} : {
        discovery_inspection_id: discoveryInspectionId,
      }),
      ...(recoveryOfJobId ? {
        recovery_of_job_id: recoveryOfJobId,
        recovery_generation: recoveryGeneration,
      } : {}),
    };
    const inputRevision = createJobInputRevision(inputRef);
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'join_campaign_for_inspection',
      subjectId: `${marketplaceKey}:${externalCampaignId}`,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'join_campaign_for_inspection',
          subject_id: `${marketplaceKey}:${externalCampaignId}`,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          max_attempts: 1,
          input_ref: inputRef,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async enqueueCampaignIntake({
    marketplaceKey,
    externalCampaignId,
    campaignUrl,
    searchProfileKey,
    discoveryPolicyRevision,
    intakeContractRevision = INTAKE_CONTRACT_REVISION,
    discoveryInspectionId = null,
    priority = 0,
  }) {
    if (discoveryInspectionId != null && !/^[a-f0-9]{64}$/u.test(discoveryInspectionId)) {
      throw new Error('Discovery inspection ID must be a SHA-256 digest.');
    }
    const inputRef = {
      marketplace_key: marketplaceKey,
      external_campaign_id: externalCampaignId,
      campaign_url: campaignUrl,
      search_profile_key: searchProfileKey,
      discovery_policy_revision: discoveryPolicyRevision,
      intake_contract_revision: intakeContractRevision,
      ...(discoveryInspectionId == null ? {} : {
        discovery_inspection_id: discoveryInspectionId,
      }),
    };
    const inputRevision = createJobInputRevision(inputRef);
    const subjectId = `${marketplaceKey}:${externalCampaignId}:${searchProfileKey}`;
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'inspect_campaign_revision',
      subjectId,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'inspect_campaign_revision',
          subject_id: subjectId,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          max_attempts: 3,
          input_ref: inputRef,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async enqueueClipProduction({
    campaignId,
    revisionHash,
    sourceManifestPath,
    sourceManifestSha256,
    sourceSha256,
    compositionStrategy,
    discordChannelId = null,
    discordMessageId = null,
    productionContractRevision = PRODUCTION_CONTRACT_REVISION,
    priority = 0,
  }) {
    const campaign = await this.getCampaignRevision({ campaignId, revisionHash });
    if (!campaign || campaign.status !== 'accepted') {
      throw new Error('Clip production requires the exact accepted campaign revision.');
    }
    if (!accountRequirementsWereAssessed(campaign.terms_summary?.account_requirements)) {
      throw new Error('Clip production requires account obligations to be assessed on the accepted revision.');
    }
    const latest = await this.getLatestCampaignRevision({
      marketplaceKey: campaign.marketplace_key,
      externalCampaignId: campaign.external_campaign_id,
    });
    if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
      throw new Error('Clip production refuses a stale accepted campaign revision.');
    }
    const inputRef = {
      campaign_id: campaignId,
      revision_hash: revisionHash,
      source_manifest_path: sourceManifestPath,
      source_manifest_sha256: sourceManifestSha256,
      source_sha256: sourceSha256,
      composition_strategy: compositionStrategy,
      production_contract_revision: productionContractRevision,
    };
    const inputRevision = createJobInputRevision(inputRef);
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'produce_clip',
      subjectId: `${campaignId}:${sourceSha256}`,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'produce_clip',
          subject_id: `${campaignId}:${sourceSha256}`,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          max_attempts: 3,
          input_ref: inputRef,
          discord_channel_id: discordChannelId,
          discord_message_id: discordMessageId,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async enqueuePublishAndSubmit({
    campaignId,
    campaignRevisionHash,
    publicationId,
    publicationExternalId,
    submissionRequestSha256,
    formFingerprint,
    approvalManifestPath,
    approvalManifestSha256,
    discordThreadId,
    discordMessageId,
    destinationPlatform = 'youtube_shorts',
    maxAttempts = 1,
    contractRevision = PUBLISH_SUBMIT_CONTRACT_REVISION,
    priority = 100,
  }) {
    const inputRef = {
      campaign_id: campaignId,
      campaign_revision_hash: campaignRevisionHash,
      publication_id: publicationId,
      publication_external_id: publicationExternalId,
      submission_request_sha256: submissionRequestSha256,
      form_fingerprint: formFingerprint,
      approval_manifest_path: approvalManifestPath,
      approval_manifest_sha256: approvalManifestSha256,
      discord_thread_id: discordThreadId,
      discord_message_id: discordMessageId,
      destination_platform: destinationPlatform,
      contract_revision: contractRevision,
    };
    const inputRevision = createJobInputRevision(inputRef);
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'publish_and_submit_clip',
      subjectId: publicationId,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'publish_and_submit_clip',
          subject_id: publicationId,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          max_attempts: Math.max(1, Math.min(20, Number(maxAttempts || 1))),
          input_ref: inputRef,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async enqueueMarketplaceSubmission({
    campaignId,
    campaignRevisionHash,
    publicationId,
    publicationExternalId,
    submissionRequestSha256,
    formFingerprint,
    approvalManifestPath,
    approvalManifestSha256,
    discordThreadId,
    discordMessageId,
    parentJobId,
    priority = 100,
  }) {
    const inputRef = {
      campaign_id: campaignId,
      campaign_revision_hash: campaignRevisionHash,
      publication_id: publicationId,
      publication_external_id: publicationExternalId,
      submission_request_sha256: submissionRequestSha256,
      form_fingerprint: formFingerprint,
      approval_manifest_path: approvalManifestPath,
      approval_manifest_sha256: approvalManifestSha256,
      discord_thread_id: discordThreadId,
      discord_message_id: discordMessageId,
      parent_job_id: parentJobId,
      destination_platform: 'instagram_reels',
      contract_revision: PUBLISH_SUBMIT_CONTRACT_REVISION,
    };
    const inputRevision = createJobInputRevision(inputRef);
    const idempotencyKey = createJobIdempotencyKey({
      namespace: 'clipping',
      jobType: 'submit_published_clip',
      subjectId: publicationId,
      inputRevision,
    });
    const rows = await this.request(
      `/rest/v1/orion_jobs?on_conflict=namespace,idempotency_key&select=${JOB_PROJECTION}`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: [{
          namespace: 'clipping',
          job_type: 'submit_published_clip',
          subject_id: publicationId,
          idempotency_key: idempotencyKey,
          input_revision: inputRevision,
          priority,
          max_attempts: 1,
          input_ref: inputRef,
        }],
      },
    );
    return rows?.[0] || this.getJobByIdempotencyKey(idempotencyKey);
  }

  async claimClippingJobs({ workerId, limit = 1, leaseSeconds = 900 }) {
    const boundedLimit = Math.max(1, Math.min(25, Number(limit || 1)));
    const rows = await this.request(
      `/rest/v1/rpc/claim_orion_jobs?select=${CLAIMED_JOB_PROJECTION}`,
      {
        method: 'POST',
        body: {
          p_namespace: 'clipping',
          p_worker_id: workerId,
          p_limit: boundedLimit,
          p_lease_seconds: leaseSeconds,
        },
      },
    );
    return rows || [];
  }

  async recoverStaleClippingJobs({ limit = 25, retryDelaySeconds = 0 } = {}) {
    return this.request('/rest/v1/rpc/recover_stale_orion_jobs?select=id,job_type,status', {
      method: 'POST',
      body: {
        p_namespace: 'clipping',
        p_limit: Math.max(1, Math.min(25, Number(limit || 25))),
        p_retry_delay_seconds: Math.max(0, Math.min(3600, Number(retryDelaySeconds || 0))),
      },
    });
  }

  async claimClippingJobsByType({ workerId, jobTypes, limit = 1, leaseSeconds = 900 }) {
    const normalizedTypes = [...new Set((jobTypes || []).map((value) => String(value || '').trim()))]
      .filter(Boolean);
    if (normalizedTypes.length === 0) {
      throw new Error('Typed clipping claims require at least one job type.');
    }
    const boundedLimit = Math.max(1, Math.min(25, Number(limit || 1)));
    const rows = await this.request(
      `/rest/v1/rpc/claim_orion_jobs_by_type?select=${CLAIMED_JOB_PROJECTION}`,
      {
        method: 'POST',
        body: {
          p_namespace: 'clipping',
          p_worker_id: workerId,
          p_job_types: normalizedTypes,
          p_limit: boundedLimit,
          p_lease_seconds: leaseSeconds,
        },
      },
    );
    return rows || [];
  }

  async completeClaimedJob({ jobId, claimToken, outputRef = {}, receipt = {} }) {
    return this.request('/rest/v1/rpc/complete_orion_job', {
      method: 'POST',
      body: {
        p_job_id: jobId,
        p_claim_token: claimToken,
        p_output_ref: outputRef,
        p_receipt: receipt,
      },
    });
  }

  async heartbeatClaimedJob({ jobId, claimToken, leaseSeconds = 900 }) {
    return this.request('/rest/v1/rpc/heartbeat_orion_job', {
      method: 'POST',
      body: {
        p_job_id: jobId,
        p_claim_token: claimToken,
        p_lease_seconds: leaseSeconds,
      },
    });
  }

  async markClaimedJobAwaitingReview({
    jobId,
    claimToken,
    outputRef = {},
    receipt = {},
    discordChannelId,
    discordMessageId,
  }) {
    const filters = [
      `id=eq.${encodeURIComponent(jobId)}`,
      `claim_token=eq.${encodeURIComponent(claimToken)}`,
      'status=eq.running',
    ].join('&');
    const rows = await this.request(`/rest/v1/orion_jobs?${filters}&select=${JOB_PROJECTION}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: {
        status: 'awaiting_review',
        output_ref: outputRef,
        receipt,
        discord_channel_id: discordChannelId,
        discord_message_id: discordMessageId,
        worker_id: null,
        claim_token: null,
        claimed_at: null,
        heartbeat_at: null,
        lease_expires_at: null,
        next_retry_at: null,
        last_error: '',
      },
    });
    if (!Array.isArray(rows) || rows.length !== 1) {
      throw new Error('Claimed qualification job could not enter awaiting_review.');
    }
    return rows[0];
  }

  async deferClaimedJob({ jobId, claimToken, nextRetryAt, receipt = {}, error }) {
    const filters = [
      `id=eq.${encodeURIComponent(jobId)}`,
      `claim_token=eq.${encodeURIComponent(claimToken)}`,
      'status=eq.running',
    ].join('&');
    const rows = await this.request(`/rest/v1/orion_jobs?${filters}&select=${JOB_PROJECTION}`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: {
        status: 'waiting_for_resources',
        next_retry_at: nextRetryAt,
        worker_id: null,
        claim_token: null,
        claimed_at: null,
        heartbeat_at: null,
        lease_expires_at: null,
        receipt,
        last_error: String(error || 'Job deferred for a compatible clipping worker.').slice(0, 1200),
      },
    });
    if (!Array.isArray(rows) || rows.length !== 1) {
      throw new Error('Claimed clipping job could not be deferred safely.');
    }
    return rows[0];
  }

  async markClaimedJobForReview({ jobId, claimToken, outputRef, receipt = {}, error }) {
    const filters = [
      `id=eq.${encodeURIComponent(jobId)}`,
      `claim_token=eq.${encodeURIComponent(claimToken)}`,
      'status=eq.running',
    ].join('&');
    const rows = await this.request(`/rest/v1/orion_jobs?${filters}&select=id`, {
      method: 'PATCH',
      prefer: 'return=representation',
      body: {
        status: 'review',
        ...(outputRef === undefined ? {} : { output_ref: outputRef }),
        worker_id: null,
        claim_token: null,
        claimed_at: null,
        heartbeat_at: null,
        lease_expires_at: null,
        next_retry_at: null,
        receipt,
        last_error: String(error || 'Inspection join requires review.').slice(0, 1200),
      },
    });
    if (!Array.isArray(rows) || rows.length !== 1) {
      throw new Error('Claimed inspection-join job could not be moved to review.');
    }
    return true;
  }

  async recordDecision({
    campaignId,
    revisionHash,
    jobId,
    decision,
    operatorId,
    discordChannelId,
    discordMessageId,
    discordInteractionId,
    reason = '',
  }) {
    const campaign = await this.getCampaignRevision({ campaignId, revisionHash });
    if (!campaign) throw new Error('Clipping campaign revision no longer exists.');
    const latest = await this.getLatestCampaignRevision({
      marketplaceKey: campaign.marketplace_key,
      externalCampaignId: campaign.external_campaign_id,
    });
    if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
      throw new Error('Clipping campaign approval is stale because a newer revision exists.');
    }
    const rows = await this.request(
      `/rest/v1/rpc/record_clipping_campaign_decision?select=${DECISION_RESULT_PROJECTION}`,
      {
        method: 'POST',
        body: {
          p_campaign_id: campaignId,
          p_revision_hash: revisionHash,
          p_job_id: jobId,
          p_decision: decision,
          p_operator_id: operatorId,
          p_discord_channel_id: discordChannelId,
          p_discord_message_id: discordMessageId,
          p_discord_interaction_id: discordInteractionId,
          p_reason: String(reason || '').slice(0, 2000),
        },
      },
    );
    const recorded = rows?.[0] || null;
    if (!recorded) throw new Error('Clipping campaign decision was not persisted.');
    if (recorded.campaign_status !== decision || recorded.job_status !== 'completed') {
      throw new Error('Clipping campaign decision did not reconcile its campaign and job state.');
    }
    return recorded;
  }
}

export { CAMPAIGN_PROJECTION, CLAIMED_JOB_PROJECTION, DECISION_PROJECTION, JOB_PROJECTION };
