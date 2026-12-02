import { createHash } from 'node:crypto';

const AUTOMATED_MODES = new Set([
  'authorized_api',
  'authorized_browser',
  'operator_authorized_browser',
  'operator_supervised_browser',
  'public_feed',
]);
const AUTOMATION_AUTHORIZATIONS = new Set([
  'written_permission',
  'published_api',
  'published_feed',
  'operator_authorized',
]);

function normalizeApproval(approval) {
  return {
    approved: approval?.approved === true,
    revision: String(approval?.revision || '').trim(),
    approvedAt: String(approval?.approved_at || approval?.approvedAt || '').trim(),
  };
}

function permissionIsCurrent(evidence, asOf) {
  if (!evidence) return false;
  const verifiedAt = Date.parse(evidence.verified_at || '');
  if (!Number.isFinite(verifiedAt) || verifiedAt > asOf.getTime()) return false;
  if (!evidence.expires_at) return true;
  const expiresAt = Date.parse(evidence.expires_at);
  return Number.isFinite(expiresAt) && expiresAt > asOf.getTime();
}

export function createMarketplacePermissionRevision(marketplace, action = 'discovery') {
  const capability = marketplace?.[action];
  if (!marketplace?.key || !capability?.permission_evidence) return '';
  const canonical = JSON.stringify({
    marketplace_key: marketplace.key,
    action,
    mode: capability.mode,
    authorization: capability.authorization,
    permission_evidence: capability.permission_evidence,
    standing_authorization: capability.standing_authorization || null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function evaluateInspectionJoinAuthorization({
  marketplace,
  expectedRevision,
  asOf = new Date(),
} = {}) {
  const capability = marketplace?.inspection_join;
  if (!capability) return { allowed: false, reason: 'capability_missing' };
  if (capability.mode !== 'operator_authorized_browser'
      || capability.authorization !== 'operator_authorized') {
    return { allowed: false, reason: 'standing_authorization_invalid' };
  }
  if (!permissionIsCurrent(capability.permission_evidence, asOf)) {
    return { allowed: false, reason: 'permission_evidence_missing_or_expired' };
  }
  const standing = capability.standing_authorization;
  const approvedAt = Date.parse(standing?.approved_at || '');
  if (standing?.approved !== true || !standing?.approved_by || !Number.isFinite(approvedAt)) {
    return { allowed: false, reason: 'standing_authorization_invalid' };
  }
  if (approvedAt > asOf.getTime()) {
    return { allowed: false, reason: 'standing_authorization_timestamp_invalid' };
  }
  const revision = createMarketplacePermissionRevision(marketplace, 'inspection_join');
  if (!revision || expectedRevision !== revision) {
    return { allowed: false, reason: 'standing_authorization_revision_mismatch' };
  }
  return {
    allowed: true,
    reason: 'standing_operator_authorization',
    mode: capability.mode,
    revision,
    authorizationRevision: standing.revision,
    approvedBy: standing.approved_by,
    permissionSource: capability.permission_evidence.source_url,
  };
}

export function evaluateMarketplaceAutomation({
  marketplace,
  action,
  approval,
  expectedRevision,
  asOf = new Date(),
} = {}) {
  if (!['discovery', 'submission'].includes(action)) {
    throw new Error(`Unsupported marketplace action: ${action}`);
  }
  const capability = marketplace?.[action];
  if (!capability) {
    return { allowed: false, reason: 'capability_missing' };
  }
  if (capability.mode === 'prohibited' || capability.authorization === 'prohibited_by_terms') {
    return { allowed: false, reason: 'prohibited_by_terms' };
  }
  if (!AUTOMATED_MODES.has(capability.mode)) {
    return { allowed: false, reason: 'manual_only' };
  }
  if (!AUTOMATION_AUTHORIZATIONS.has(capability.authorization)) {
    return { allowed: false, reason: 'automation_authorization_unproven' };
  }
  if (!permissionIsCurrent(capability.permission_evidence, asOf)) {
    return { allowed: false, reason: 'permission_evidence_missing_or_expired' };
  }

  if (capability.mode === 'operator_authorized_browser') {
    const standing = capability.standing_authorization;
    const approvedAt = Date.parse(standing?.approved_at || '');
    if (capability.authorization !== 'operator_authorized'
        || standing?.approved !== true
        || !standing?.approved_by
        || !Number.isFinite(approvedAt)) {
      return { allowed: false, reason: 'standing_authorization_invalid' };
    }
    if (approvedAt > asOf.getTime()) {
      return { allowed: false, reason: 'standing_authorization_timestamp_invalid' };
    }
    const revision = createMarketplacePermissionRevision(marketplace, action);
    if (!expectedRevision || expectedRevision !== revision) {
      return { allowed: false, reason: 'standing_authorization_revision_mismatch' };
    }
    return {
      allowed: true,
      reason: 'standing_operator_authorization',
      mode: capability.mode,
      revision,
      authorizationRevision: standing.revision,
      approvedBy: standing.approved_by,
      permissionSource: capability.permission_evidence.source_url,
    };
  }

  const normalizedApproval = normalizeApproval(approval);
  if (!normalizedApproval.approved || !normalizedApproval.approvedAt) {
    return { allowed: false, reason: 'discord_approval_required' };
  }
  const approvalAt = Date.parse(normalizedApproval.approvedAt);
  if (!Number.isFinite(approvalAt) || approvalAt > asOf.getTime()) {
    return { allowed: false, reason: 'approval_timestamp_invalid' };
  }
  if (!expectedRevision || normalizedApproval.revision !== expectedRevision) {
    return { allowed: false, reason: 'approval_revision_mismatch' };
  }

  if (capability.mode === 'operator_supervised_browser' && action !== 'discovery') {
    return { allowed: false, reason: 'operator_supervised_browser_is_read_only' };
  }

  return {
    allowed: true,
    reason: capability.mode === 'operator_supervised_browser'
      ? 'operator_supervised_read_only'
      : 'authorized',
    mode: capability.mode,
    permissionSource: capability.permission_evidence.source_url,
  };
}

export function buildManualMarketplaceTask({ marketplace, action, campaignId, canonicalUrl }) {
  if (!marketplace?.key || !['discovery', 'submission'].includes(action)) {
    throw new Error('Marketplace key and supported action are required.');
  }
  return {
    schema_version: '1.0',
    marketplace_key: marketplace.key,
    action,
    campaign_id: String(campaignId || '').trim(),
    canonical_url: String(canonicalUrl || '').trim(),
    status: 'manual_action_required',
  };
}
