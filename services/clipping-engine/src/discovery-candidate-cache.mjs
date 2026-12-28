import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteMediaJson, hashJson } from './media-artifacts.mjs';

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const NullableIsoDateTimeSchema = IsoDateTimeSchema.nullable();

const CandidateCacheEntrySchema = z.object({
  source_url: z.string().url(),
  external_campaign_id: z.string().min(1).max(500),
  title: z.string().max(500),
  card_fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  first_seen_at: IsoDateTimeSchema,
  last_seen_at: IsoDateTimeSchema,
  last_seen_rank: z.number().int().positive(),
  last_priority_score: z.number().min(0).max(100),
  search_profile_keys: z.array(z.string().min(1).max(200)).max(50),
  last_detail_inspected_at: NullableIsoDateTimeSchema,
  last_detail_status: z.string().max(100),
  last_access_mode: z.string().max(100),
  next_detail_eligible_at: NullableIsoDateTimeSchema,
  detail_attempt_count: z.number().int().nonnegative(),
  last_error: z.string().max(500),
  last_outcome_status: z.string().max(100).default(''),
  last_outcome_recorded_at: NullableIsoDateTimeSchema.default(null),
  outcome_card_fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).nullable().default(null),
  outcome_contract_revision: z.string().max(200).default(''),
  outcome_reason: z.string().max(500).default(''),
}).strict();

export const DiscoveryCandidateCacheSchema = z.object({
  schema: z.literal('orion-clipping-discovery-candidate-cache.v1'),
  marketplace_key: z.string().min(1).max(200),
  updated_at: IsoDateTimeSchema,
  entries: z.array(CandidateCacheEntrySchema).max(50_000),
}).strict();

function unique(values) {
  return [...new Set((values || []).map((value) => String(value || '').trim()).filter(Boolean))]
    .sort();
}

function externalCampaignId(sourceUrl) {
  const segments = new URL(sourceUrl).pathname.split('/').filter(Boolean);
  return segments.at(-1) || hashJson(sourceUrl).slice(0, 24);
}

function candidateProfileKeys(candidate) {
  return unique(candidate?.routes?.map((route) => route.search_profile_key));
}

function candidatePreferredTerms(candidate) {
  return unique(candidate?.routes?.flatMap((route) => route.matched_preferred_terms || []));
}

function materialBudgetBucket(economics = {}) {
  const remaining = Number(economics?.budget_remaining);
  const total = Number(economics?.budget_total);
  if (!Number.isFinite(remaining)) return null;
  const bucketSize = Number.isFinite(total) && total > 0
    ? Math.max(100, Math.round(total * 0.05))
    : 100;
  return Math.floor(remaining / bucketSize);
}

export function createDiscoveryCardFingerprint(candidate) {
  const economics = candidate?.priority?.visible_economics || {};
  return hashJson({
    source_url: candidate?.source_url,
    access_mode: candidate?.access_mode,
    search_profile_keys: candidateProfileKeys(candidate),
    preferred_terms: candidatePreferredTerms(candidate),
    payout_rate: economics.rate_maximum_per_thousand ?? null,
    minimum_views: economics.minimum_views ?? null,
    budget_remaining_bucket: materialBudgetBucket(economics),
  });
}

export function createEmptyDiscoveryCandidateCache(marketplaceKey, now = new Date()) {
  return {
    schema: 'orion-clipping-discovery-candidate-cache.v1',
    marketplace_key: marketplaceKey,
    updated_at: now.toISOString(),
    entries: [],
  };
}

export function createDiscoveryCandidateCacheRepository({
  cacheDirectory,
  marketplaceKey,
  projectRoot = process.cwd(),
} = {}) {
  const directory = isAbsolute(cacheDirectory)
    ? cacheDirectory
    : resolve(projectRoot, cacheDirectory);
  const path = resolve(directory, `${marketplaceKey}.json`);
  return {
    path,
    async load(now = new Date()) {
      try {
        const parsed = DiscoveryCandidateCacheSchema.parse(JSON.parse(await readFile(path, 'utf8')));
        if (parsed.marketplace_key !== marketplaceKey) {
          throw new Error('Discovery candidate cache marketplace binding changed.');
        }
        return parsed;
      } catch (error) {
        if (error?.code === 'ENOENT') return createEmptyDiscoveryCandidateCache(marketplaceKey, now);
        throw error;
      }
    },
    async save(cache) {
      const parsed = DiscoveryCandidateCacheSchema.parse(cache);
      await atomicWriteMediaJson(path, parsed);
      return parsed;
    },
  };
}

function pruneEntries(entries, allocator, nowMs) {
  const retentionMs = allocator.retention_days * 86_400_000;
  return [...entries]
    .filter((entry) => nowMs - Date.parse(entry.last_seen_at) <= retentionMs)
    .sort((left, right) => Date.parse(right.last_seen_at) - Date.parse(left.last_seen_at)
      || left.source_url.localeCompare(right.source_url))
    .slice(0, allocator.maximum_cache_entries);
}

export function observeDiscoveryCandidates(cacheInput, candidates, allocator, now = new Date()) {
  const cache = DiscoveryCandidateCacheSchema.parse(cacheInput);
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const existing = new Map(cache.entries.map((entry) => [entry.source_url, entry]));
  for (const candidate of candidates || []) {
    const sourceUrl = String(candidate?.source_url || '').trim();
    if (!sourceUrl) continue;
    const prior = existing.get(sourceUrl);
    const fingerprint = candidate.card_fingerprint || createDiscoveryCardFingerprint(candidate);
    const materialChanged = Boolean(prior && prior.card_fingerprint !== fingerprint);
    existing.set(sourceUrl, {
      source_url: sourceUrl,
      external_campaign_id: externalCampaignId(sourceUrl),
      title: String(candidate.title || '').trim().slice(0, 500),
      card_fingerprint: fingerprint,
      first_seen_at: prior?.first_seen_at || nowIso,
      last_seen_at: nowIso,
      last_seen_rank: Number(candidate.rank || 1),
      last_priority_score: Math.max(0, Math.min(100, Number(candidate.priority?.priority_score || 0))),
      search_profile_keys: candidateProfileKeys(candidate),
      last_detail_inspected_at: prior?.last_detail_inspected_at || null,
      last_detail_status: prior?.last_detail_status || '',
      last_access_mode: prior?.last_access_mode || '',
      next_detail_eligible_at: prior?.next_detail_eligible_at || null,
      detail_attempt_count: prior?.detail_attempt_count || 0,
      last_error: prior?.last_error || '',
      last_outcome_status: materialChanged ? '' : (prior?.last_outcome_status || ''),
      last_outcome_recorded_at: materialChanged ? null : (prior?.last_outcome_recorded_at || null),
      outcome_card_fingerprint: materialChanged ? null : (prior?.outcome_card_fingerprint || null),
      outcome_contract_revision: materialChanged ? '' : (prior?.outcome_contract_revision || ''),
      outcome_reason: materialChanged ? '' : (prior?.outcome_reason || ''),
    });
  }
  return DiscoveryCandidateCacheSchema.parse({
    ...cache,
    updated_at: nowIso,
    entries: pruneEntries(existing.values(), allocator, nowMs),
  });
}

function allocationState(candidate, prior, nowMs, nowIso, outcomeContractRevision) {
  if (!prior) return { reason: 'new_candidate', stateBoost: 400 };
  const fingerprint = candidate.card_fingerprint || createDiscoveryCardFingerprint(candidate);
  if (prior.card_fingerprint !== fingerprint) {
    return { reason: 'material_card_change', stateBoost: 500 };
  }
  if (prior.outcome_card_fingerprint === fingerprint && prior.last_outcome_status) {
    if (prior.outcome_contract_revision !== outcomeContractRevision) {
      return { reason: 'intake_contract_changed', stateBoost: 475 };
    }
    if (prior.next_detail_eligible_at && prior.next_detail_eligible_at <= nowIso) {
      return { reason: 'outcome_recheck_due', stateBoost: 250 };
    }
    return { reason: 'suppressed_unchanged_outcome', stateBoost: -1 };
  }
  if (!prior.last_detail_inspected_at) {
    const ageHours = Math.max(0, (nowMs - Date.parse(prior.first_seen_at)) / 3_600_000);
    return { reason: 'uninspected_backlog', stateBoost: 300, ageHours };
  }
  if (prior.next_detail_eligible_at && prior.next_detail_eligible_at <= nowIso) {
    const isRetry = prior.last_detail_status === 'inspection_error'
      || prior.last_detail_status === 'login_required';
    return { reason: isRetry ? 'retry_due' : 'recheck_due', stateBoost: isRetry ? 450 : 200 };
  }
  return { reason: 'recently_evaluated', stateBoost: -1 };
}

export function allocateDiscoveryCandidates({
  candidates,
  cache: cacheInput,
  allocator,
  limit,
  outcomeContractRevision = '',
  now = new Date(),
} = {}) {
  const cache = DiscoveryCandidateCacheSchema.parse(cacheInput);
  const byUrl = new Map(cache.entries.map((entry) => [entry.source_url, entry]));
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const ageBoostPerHour = allocator.backlog_age_boost_per_hour;
  const maximumAgeBoost = allocator.maximum_backlog_age_boost;
  const eligible = [];
  let skippedRecent = 0;
  for (const candidate of candidates || []) {
    const prior = byUrl.get(candidate.source_url);
    const state = allocationState(candidate, prior, nowMs, nowIso, outcomeContractRevision);
    if (state.reason === 'recently_evaluated'
        || state.reason === 'suppressed_unchanged_outcome') {
      skippedRecent += 1;
      continue;
    }
    const ageBoost = state.reason === 'uninspected_backlog'
      ? Math.min(maximumAgeBoost, Math.floor((state.ageHours || 0) * ageBoostPerHour))
      : 0;
    eligible.push({
      candidate,
      allocation_reason: state.reason,
      allocation_score: state.stateBoost
        + ageBoost
        + Math.max(0, Math.min(100, Number(candidate.priority?.priority_score || 0))),
    });
  }

  const selected = [];
  const remaining = [...eligible];
  const profileCounts = new Map();
  const boundedLimit = Math.max(1, Math.min(100, Number(limit || 20)));
  while (selected.length < boundedLimit && remaining.length > 0) {
    remaining.sort((left, right) => {
      const leftProfiles = candidateProfileKeys(left.candidate);
      const rightProfiles = candidateProfileKeys(right.candidate);
      const leftCount = Math.min(...leftProfiles.map((key) => profileCounts.get(key) || 0));
      const rightCount = Math.min(...rightProfiles.map((key) => profileCounts.get(key) || 0));
      return leftCount - rightCount
        || right.allocation_score - left.allocation_score
        || left.candidate.rank - right.candidate.rank
        || left.candidate.source_url.localeCompare(right.candidate.source_url);
    });
    const next = remaining.shift();
    selected.push(next);
    for (const profileKey of candidateProfileKeys(next.candidate)) {
      profileCounts.set(profileKey, (profileCounts.get(profileKey) || 0) + 1);
    }
  }
  return {
    selected,
    eligible_count: eligible.length,
    skipped_recent_count: skippedRecent,
    deferred_eligible_count: remaining.length,
    selected_by_profile: Object.fromEntries([...profileCounts.entries()].sort()),
  };
}

function outcomeCooldownKey(status) {
  if (status === 'qualification_queued') return 'qualification_queued';
  if (status === 'not_shortlisted') return 'not_shortlisted';
  if (status === 'inspection_blocked') return 'inspection_blocked';
  return 'review_required';
}

export function recordDiscoveryOutcome(
  cacheInput,
  sourceUrl,
  { status, reason = '', contractRevision = '' },
  allocator,
  now = new Date(),
) {
  const cache = DiscoveryCandidateCacheSchema.parse(cacheInput);
  const nowIso = now.toISOString();
  const cooldownHours = allocator.outcome_cooldown_hours[outcomeCooldownKey(status)];
  const nextEligibleAt = new Date(now.getTime() + cooldownHours * 3_600_000).toISOString();
  return DiscoveryCandidateCacheSchema.parse({
    ...cache,
    updated_at: nowIso,
    entries: cache.entries.map((entry) => entry.source_url === sourceUrl
      ? {
        ...entry,
        last_outcome_status: String(status || 'review_required').slice(0, 100),
        last_outcome_recorded_at: nowIso,
        outcome_card_fingerprint: entry.card_fingerprint,
        outcome_contract_revision: String(contractRevision || '').slice(0, 200),
        outcome_reason: String(reason || '').slice(0, 500),
        next_detail_eligible_at: nextEligibleAt,
      }
      : entry),
  });
}

function cooldownKey(status, accessMode) {
  if (status === 'inspection_error') return 'inspection_error';
  if (status === 'inspected') return 'inspected';
  if (status === 'join_required') return 'join_required';
  if (status === 'login_required') return 'login_required';
  if (accessMode === 'application_only') return 'application_only';
  if (accessMode === 'private') return 'private';
  return 'unknown';
}

export function recordDiscoveryInspection(
  cacheInput,
  candidate,
  { status, accessMode, error = '' },
  allocator,
  now = new Date(),
) {
  const cache = DiscoveryCandidateCacheSchema.parse(cacheInput);
  const nowIso = now.toISOString();
  const key = cooldownKey(status, accessMode);
  const cooldownHours = allocator.cooldown_hours[key];
  const nextEligibleAt = new Date(now.getTime() + cooldownHours * 3_600_000).toISOString();
  return DiscoveryCandidateCacheSchema.parse({
    ...cache,
    updated_at: nowIso,
    entries: cache.entries.map((entry) => entry.source_url === candidate.source_url
      ? {
        ...entry,
        card_fingerprint: candidate.card_fingerprint || createDiscoveryCardFingerprint(candidate),
        last_detail_inspected_at: nowIso,
        last_detail_status: status,
        last_access_mode: accessMode,
        next_detail_eligible_at: nextEligibleAt,
        detail_attempt_count: entry.detail_attempt_count + 1,
        last_error: String(error || '').slice(0, 500),
      }
      : entry),
  });
}
