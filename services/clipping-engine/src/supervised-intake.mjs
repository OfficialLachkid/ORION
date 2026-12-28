import { resolve } from 'node:path';
import { inspectOllamaRuntime } from '../../../scripts/lib/ollama-runtime.mjs';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';
import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import {
  assessCampaignCandidate,
  buildCampaignShortlist,
  normalizeCampaignImport,
} from './campaign-contract.mjs';
import { extractCampaignWithOllama, qualifyCampaignsWithOllama } from './campaign-qualifier.mjs';
import { runContentRewardsInspection } from './content-rewards-browser.mjs';
import { buildCampaignShortlistDiscordPayload } from './discord-shortlist.mjs';

const INTAKE_SCHEMA = 'orion-clipping-supervised-intake.v1';

function requiredText(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`Supervised intake requires ${label}.`);
  return normalized;
}

function canonicalUrl(value, label) {
  const parsed = new URL(requiredText(value, label));
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`${label} must be an HTTPS URL without embedded credentials.`);
  }
  parsed.hash = '';
  return parsed.toString();
}

function validateRequest(request = {}) {
  const campaignUrl = canonicalUrl(request.campaign_url, 'campaign_url');
  const marketplaceKey = requiredText(request.marketplace_key, 'marketplace_key');
  const searchProfileKey = requiredText(request.search_profile_key, 'search_profile_key');
  const approval = request.discovery_approval || {};
  if (approval.approved !== true) throw new Error('Supervised intake requires an approved discovery_approval.');
  if (requiredText(approval.action, 'discovery_approval.action') !== 'discovery') {
    throw new Error('Supervised intake approval must be scoped to discovery.');
  }
  if (requiredText(approval.marketplace_key, 'discovery_approval.marketplace_key') !== marketplaceKey) {
    throw new Error('Supervised intake approval marketplace does not match the request.');
  }
  if (canonicalUrl(approval.campaign_url, 'discovery_approval.campaign_url') !== campaignUrl) {
    throw new Error('Supervised intake approval campaign URL does not match the request.');
  }
  const approvalRecord = {
    ...approval,
    revision: requiredText(approval.revision, 'discovery_approval.revision'),
    approved_at: requiredText(approval.approved_at, 'discovery_approval.approved_at'),
  };
  return {
    campaignUrl,
    marketplaceKey,
    searchProfileKey,
    approval: approvalRecord,
    operatorAssumptions: request.operator_assumptions,
  };
}

function externalCampaignId(campaignUrl) {
  const segments = new URL(campaignUrl).pathname.split('/').filter(Boolean);
  return segments.at(-1) || 'unknown-campaign';
}

function applyOperatorAssumptions(campaign, assumptions) {
  if (!assumptions) return campaign;
  return normalizeCampaignImport({
    ...campaign,
    operator_assumptions: assumptions,
  });
}

function configuredPolicyApplies(campaign, inspection, policy) {
  const haystack = normalizedTopicText([
    campaign.title,
    campaign.brief,
    ...inspectionTopicEvidenceFragments(inspection).flatMap((fragment) => [
      fragment.title,
      fragment.body,
      fragment.source_url,
    ]),
  ].join('\n'));
  return policy.applies_to_terms.some((term) => haystack.includes(normalizedTopicText(term)));
}

function applyConfiguredUnderlyingIpPolicy(campaign, searchProfile, inspection) {
  const policy = searchProfile.rights.configured_underlying_ip_policy;
  if (!policy || !configuredPolicyApplies(campaign, inspection, policy)) {
    if (campaign.rights.underlying_ip_basis !== 'operator_risk_acceptance') return campaign;
    return normalizeCampaignImport({
      ...campaign,
      rights: {
        ...campaign.rights,
        underlying_ip_basis: 'unknown',
        underlying_ip_evidence_url: undefined,
        policy_revision: '',
      },
    });
  }
  return normalizeCampaignImport({
    ...campaign,
    rights: {
      ...campaign.rights,
      underlying_ip_basis: policy.basis,
      underlying_ip_evidence_url: policy.evidence_url,
      policy_revision: policy.revision,
    },
  });
}

function bindCampaignIdentity(campaign, identity) {
  return normalizeCampaignImport({
    ...campaign,
    marketplace_key: identity.marketplaceKey,
    external_campaign_id: identity.externalCampaignId,
    search_profile_key: identity.searchProfileKey,
    source_url: identity.campaignUrl,
  });
}

function publicInspectionSummary(inspection) {
  const linkedErrors = Array.isArray(inspection?.linkedEvidence?.errors)
    ? inspection.linkedEvidence.errors.slice(0, 5).map((error) => ({
      url: String(error?.url || '').slice(0, 2000),
      reason: String(error?.reason || 'unknown').slice(0, 200),
    }))
    : [];
  return {
    status: String(inspection?.status || 'unknown'),
    source_url: String(inspection?.url || ''),
    title: String(inspection?.title || '').slice(0, 500),
    link_count: Array.isArray(inspection?.links) ? inspection.links.length : 0,
    evidence_section_count: Array.isArray(inspection?.evidenceSections)
      ? inspection.evidenceSections.length
      : 0,
    linked_evidence_status: String(inspection?.linkedEvidence?.status || 'not_configured'),
    linked_evidence_truncated: inspection?.linkedEvidence?.truncated === true,
    linked_evidence_errors: linkedErrors,
    hidden_evidence: inspection?.hiddenEvidence === true,
  };
}

function blockedResult(status, inspection, extra = {}) {
  return {
    schema: INTAKE_SCHEMA,
    status,
    inspection: publicInspectionSummary(inspection),
    persisted: false,
    discord_posted: false,
    external_writes: [],
    ...extra,
  };
}

function linkedEvidenceFailureIsRetryable(inspection) {
  if (inspection?.status !== 'linked_evidence_incomplete') return false;
  const errors = Array.isArray(inspection?.linkedEvidence?.errors)
    ? inspection.linkedEvidence.errors
    : [];
  if (errors.length === 0) return false;
  const retryableReasons = new Set([
    'browser_run_failed',
    'http_error',
    'read_failed',
    'timeout',
  ]);
  return errors.every((error) => retryableReasons.has(String(error?.reason || '')));
}

function normalizedTopicText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function inspectionTopicEvidenceFragments(inspection) {
  return [
    {
      source_url: String(inspection?.url || ''),
      title: String(inspection?.title || ''),
      body: String(inspection?.body || ''),
    },
    ...(Array.isArray(inspection?.evidenceSections) ? inspection.evidenceSections : []).map(
      (section) => ({
        source_url: String(section?.source_url || ''),
        title: String(section?.title || ''),
        body: String(section?.body || ''),
      }),
    ),
  ].filter((fragment) => fragment.source_url.startsWith('https://'));
}

function collectInspectionTopicMatches(inspection, searchProfile) {
  const fragments = inspectionTopicEvidenceFragments(inspection);
  const configuredTerms = [
    ...searchProfile.topic.include_terms.map((term) => ({ kind: 'include', term })),
    ...searchProfile.topic.preferred_terms.map((term) => ({ kind: 'include', term })),
    ...searchProfile.topic.exclude_terms.map((term) => ({ kind: 'exclude', term })),
  ];
  const matches = [];
  for (const configured of configuredTerms) {
    const needle = normalizedTopicText(configured.term);
    if (!needle) continue;
    for (const fragment of fragments) {
      const evidenceText = [
        fragment.title,
        ...fragment.body.split(/\r?\n/gu),
        fragment.source_url,
      ].find((candidate) => normalizedTopicText(candidate).includes(needle));
      if (!evidenceText) continue;
      matches.push({
        kind: configured.kind,
        term: configured.term,
        evidence_url: fragment.source_url,
        evidence_text: String(evidenceText).trim().slice(0, 1000),
      });
      break;
    }
  }
  return matches;
}

function bindInspectionTopicEvidence(campaign, inspection, searchProfile) {
  return normalizeCampaignImport({
    ...campaign,
    evidence: {
      ...campaign.evidence,
      topic_matches: collectInspectionTopicMatches(inspection, searchProfile),
    },
  });
}

export async function runSupervisedCampaignIntake({
  request,
  config,
  projectRoot = process.cwd(),
  env = process.env,
  asOf = new Date(),
  inspectCampaign = runContentRewardsInspection,
  extractCampaign = extractCampaignWithOllama,
  qualifyCampaigns = qualifyCampaignsWithOllama,
  acquireLock = acquireRuntimeResourceLock,
  inspectModel = inspectOllamaRuntime,
  store = null,
} = {}) {
  const normalized = validateRequest(request);
  const marketplace = config.marketplaces.find((item) => item.key === normalized.marketplaceKey);
  if (!marketplace) throw new Error(`Unknown clipping marketplace: ${normalized.marketplaceKey}`);
  if (marketplace.key !== 'content-rewards') {
    throw new Error(`No supervised browser adapter exists for marketplace: ${marketplace.key}`);
  }
  const searchProfile = config.search_profiles.find((item) => item.key === normalized.searchProfileKey);
  if (!searchProfile) throw new Error(`Unknown clipping search profile: ${normalized.searchProfileKey}`);
  const channelProfile = config.channel_profiles.find((item) => item.key === searchProfile.channel_profile_key);
  if (!channelProfile) throw new Error(`Missing channel profile: ${searchProfile.channel_profile_key}`);

  const permissionRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
  if (normalized.approval.revision !== permissionRevision) {
    throw new Error('Supervised intake approval permission revision does not match current configuration.');
  }
  const inspection = await inspectCampaign({
    marketplace,
    campaignUrl: normalized.campaignUrl,
    approval: normalized.approval,
    expectedRevision: permissionRevision,
    env,
    asOf,
    cwd: projectRoot,
  });
  if (inspection.status === 'join_required') {
    return blockedResult('manual_join_required', inspection, {
      next_action: 'Join or otherwise obtain authorized access, then approve and rerun this exact campaign revision.',
    });
  }
  if (inspection.status === 'login_required') {
    return blockedResult('manual_login_required', inspection, {
      next_action: 'Restore the dedicated Content Rewards browser session, then rerun.',
    });
  }
  if (inspection.status !== 'inspected') {
    return blockedResult('inspection_blocked', inspection, {
      reason: String(inspection?.capability?.reason || inspection.status || 'unknown'),
      retryable: linkedEvidenceFailureIsRetryable(inspection),
    });
  }

  const lockPath = resolve(projectRoot, 'data/runtime/resource-locks/ollama.lock');
  let releaseLock;
  let modelStage = 'extraction';
  try {
    releaseLock = acquireLock(lockPath);
  } catch (error) {
    if (/Resource lock is already held/u.test(String(error?.message || ''))) {
      return blockedResult('deferred_resource_busy', inspection, {
        resource: 'ollama',
        retryable: true,
      });
    }
    throw error;
  }

  try {
    modelStage = 'preflight';
    await inspectModel({
      baseUrl: config.models.qualification.endpoint,
      model: config.models.qualification.model,
      requireIdle: false,
    });
    modelStage = 'extraction';
    const capturedAt = asOf.toISOString();
    const identity = {
      marketplaceKey: marketplace.key,
      externalCampaignId: externalCampaignId(normalized.campaignUrl),
      searchProfileKey: searchProfile.key,
      campaignUrl: normalized.campaignUrl,
    };
    const extracted = await extractCampaign({
      snapshot: inspection,
      defaults: {
        marketplace_key: identity.marketplaceKey,
        external_campaign_id: identity.externalCampaignId,
        search_profile_key: identity.searchProfileKey,
        source_url: identity.campaignUrl,
      },
      modelConfig: config.models.qualification,
      capturedAt,
    });
    modelStage = 'normalization';
    const boundCampaign = bindCampaignIdentity(extracted, identity);
    const topicBoundCampaign = bindInspectionTopicEvidence(boundCampaign, inspection, searchProfile);
    const policyBoundCampaign = applyConfiguredUnderlyingIpPolicy(
      topicBoundCampaign,
      searchProfile,
      inspection,
    );
    const campaign = applyOperatorAssumptions(policyBoundCampaign, normalized.operatorAssumptions);
    const assessmentContext = {
      searchProfile,
      channelProfile,
      limit: 1,
      now: asOf,
    };
    const deterministicAssessment = assessCampaignCandidate(campaign, assessmentContext);
    const shortlist = buildCampaignShortlist([campaign], assessmentContext);
    if (shortlist.length === 0) {
      return blockedResult('not_shortlisted', inspection, {
        campaign,
        deterministic_assessment: deterministicAssessment,
      });
    }
    if (store) {
      releaseLock?.();
      releaseLock = null;
      modelStage = 'persistence';
      const campaignRow = await store.upsertCampaignRevision(shortlist[0].campaign);
      if (!campaignRow?.id || campaignRow.revision_hash !== shortlist[0].revision_hash) {
        throw new Error('Persisted campaign revision did not match the normalized intake revision.');
      }
      const job = await store.enqueueQualification({
        campaignId: campaignRow.id,
        revisionHash: campaignRow.revision_hash,
      });
      if (!job?.id) throw new Error('Campaign qualification job was not durably enqueued.');
      return {
        schema: INTAKE_SCHEMA,
        status: 'qualification_queued',
        permission_revision: permissionRevision,
        inspection: publicInspectionSummary(inspection),
        campaign: shortlist[0].campaign,
        deterministic_assessment: {
          revision_hash: shortlist[0].revision_hash,
          score: shortlist[0].score,
          eligibility: shortlist[0].eligibility,
        },
        persistence: {
          campaign_id: campaignRow.id,
          revision_hash: campaignRow.revision_hash,
          qualification_job_id: job.id,
          qualification_job_status: job.status,
        },
        persisted: true,
        discord_posted: false,
        external_writes: ['supabase:clipping_campaigns', 'supabase:orion_jobs'],
      };
    }
    modelStage = 'qualification';
    const modelResult = await qualifyCampaigns({
      shortlist,
      modelConfig: config.models.qualification,
    });
    const shortlistItem = shortlist[0];
    const modelAssessment = modelResult.assessments.find(
      (assessment) => assessment.revision_hash === shortlistItem.revision_hash,
    ) || null;
    return {
      schema: INTAKE_SCHEMA,
      status: 'shortlisted',
      permission_revision: permissionRevision,
      inspection: publicInspectionSummary(inspection),
      campaign: shortlistItem.campaign,
      deterministic_assessment: {
        revision_hash: shortlistItem.revision_hash,
        score: shortlistItem.score,
        eligibility: shortlistItem.eligibility,
      },
      model_assessment: modelAssessment,
      discord: buildCampaignShortlistDiscordPayload(shortlistItem, {
        submittedAt: capturedAt,
        modelAssessment,
      }),
      persisted: false,
      discord_posted: false,
      external_writes: [],
    };
  } catch (error) {
    return blockedResult(modelStage === 'persistence' ? 'persistence_failed' : 'model_processing_failed', inspection, {
      stage: modelStage,
      error_type: String(error?.name || 'Error'),
      ...(error?.section ? { failure_section: String(error.section) } : {}),
      ...(Number.isInteger(error?.attempt) ? { failure_attempt: error.attempt } : {}),
      ...(error?.code ? { failure_code: String(error.code) } : {}),
      ...(error?.detail ? { failure_detail: String(error.detail).slice(0, 1000) } : {}),
      retryable: modelStage === 'persistence'
        ? error?.retryable !== false
        : error?.retryable !== false && modelStage !== 'normalization',
    });
  } finally {
    releaseLock?.();
  }
}
