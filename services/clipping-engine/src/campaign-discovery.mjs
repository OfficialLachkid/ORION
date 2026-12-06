function normalizeText(value) {
  return String(value || '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

export const CAMPAIGN_ACCESS_MODES = Object.freeze([
  'open',
  'application_only',
  'private',
  'unknown',
]);

export function normalizeCampaignAccessMode(value) {
  const normalized = normalizeText(value).replace(/[\s-]+/gu, '_');
  return CAMPAIGN_ACCESS_MODES.includes(normalized) ? normalized : 'unknown';
}

function uniqueCandidates(candidates, limit) {
  const seen = new Set();
  const output = [];
  for (const candidate of candidates || []) {
    let url;
    try {
      url = new URL(candidate.source_url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    url.hash = '';
    const key = url.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({
      source_url: key,
      title: String(candidate.title || '').trim().slice(0, 500),
      observed_text: String(candidate.observed_text || '').trim().slice(0, 12000),
      collection_label: String(candidate.collection_label || '').trim().slice(0, 500),
      collection_url: String(candidate.collection_url || '').trim().slice(0, 2000),
      access_mode: normalizeCampaignAccessMode(candidate.access_mode),
    });
    if (output.length >= limit) break;
  }
  return output;
}

export function routeDiscoveredCampaigns({
  candidates,
  searchProfiles,
  includeDisabled = false,
  limit = 500,
} = {}) {
  const boundedLimit = Math.max(1, Math.min(1000, Number(limit || 500)));
  const profiles = (searchProfiles || []).filter((profile) => includeDisabled || profile.enabled);
  return uniqueCandidates(candidates, boundedLimit).map((candidate) => {
    const haystack = normalizeText([
      candidate.title,
      candidate.observed_text,
      candidate.collection_label,
      candidate.collection_url,
    ].join('\n'));
    const routes = [];
    for (const profile of profiles) {
      const includeTerms = profile.topic.include_terms.map(normalizeText);
      const excludeTerms = profile.topic.exclude_terms.map(normalizeText);
      const matchedIncludes = includeTerms.filter((term) => haystack.includes(term));
      const matchedExcludes = excludeTerms.filter((term) => haystack.includes(term));
      if (matchedIncludes.length === 0 || matchedExcludes.length > 0) continue;
      routes.push({
        search_profile_key: profile.key,
        channel_profile_key: profile.channel_profile_key,
        matched_include_terms: matchedIncludes,
      });
    }
    return { ...candidate, routes };
  });
}

export function applyInspectionAccessPreflights(routedCandidates, preflights) {
  const byUrl = new Map((preflights || []).map((preflight) => [
    preflight.source_url,
    normalizeCampaignAccessMode(preflight.access_mode),
  ]));
  return (routedCandidates || []).map((candidate) => ({
    ...candidate,
    access_mode: byUrl.has(candidate.source_url)
      ? byUrl.get(candidate.source_url)
      : normalizeCampaignAccessMode(candidate.access_mode),
    access_evidence_source: byUrl.has(candidate.source_url)
      ? 'campaign_detail_preflight'
      : 'unverified',
  }));
}

export function buildLocalQualificationBatches(routedCandidates, batchSize = 25) {
  const boundedSize = Math.max(1, Math.min(100, Number(batchSize || 25)));
  const routed = (routedCandidates || []).filter((candidate) => candidate.routes?.length > 0);
  const batches = [];
  for (let index = 0; index < routed.length; index += boundedSize) {
    batches.push(routed.slice(index, index + boundedSize));
  }
  return batches;
}

const INSPECTION_EVIDENCE_SIGNALS = [
  {
    key: 'visible_payout_rate',
    points: 10,
    pattern: /(?:\$|€|£)\s*\d|\b(?:cpm|per\s+(?:1[,.]?000|1k)\s+views?)\b/iu,
  },
  {
    key: 'visible_minimum_threshold',
    points: 5,
    pattern: /\b(?:minimum|min\.?|threshold)\b.{0,80}\b(?:views?|payout|payment)\b|\b(?:views?|payout|payment)\b.{0,80}\b(?:minimum|min\.?|threshold)\b/iu,
  },
  {
    key: 'visible_budget_or_cap',
    points: 5,
    pattern: /\b(?:budget|remaining|left\s+to\s+pay|payout\s+cap|max(?:imum)?\s+payout|pool)\b|\$\s*\d[\d,.]*[km]?\s*\/\s*\$\s*\d[\d,.]*[km]?/iu,
  },
  {
    key: 'visible_destination',
    points: 5,
    pattern: /\b(?:tiktok|instagram|youtube|shorts|reels)\b/iu,
  },
  {
    key: 'visible_source_material',
    points: 5,
    pattern: /\b(?:source|footage|media\s+kit|assets?|download|creator-provided)\b/iu,
  },
  {
    key: 'visible_timing',
    points: 5,
    pattern: /\b(?:deadline|expires?|expiry|ends?\s+(?:on|in)|submission\s+window)\b/iu,
  },
  {
    key: 'visible_performance_history',
    points: 5,
    pattern: /\b(?:accepted|approved|submitted)\s+(?:clips?|posts?|videos?)\b|\b(?:total|approved|eligible|generated|campaign)\s+\d[\d,.]*[km]?\s+views?\b|\b\d[\d,.]*[km]?\s+views?\s+(?:total|approved|eligible|generated)\b/iu,
  },
];

export function scoreDiscoveredCampaignForInspection(candidate) {
  if (!candidate?.routes?.length) {
    return { score: 0, signals: [], eligible: false };
  }
  const signals = ['matched_enabled_search_profile'];
  let score = 40;
  if (String(candidate.title || '').trim()) {
    score += 5;
    signals.push('visible_title');
  }
  const evidence = `${candidate.title || ''}\n${candidate.observed_text || ''}`;
  for (const signal of INSPECTION_EVIDENCE_SIGNALS) {
    if (!signal.pattern.test(evidence)) continue;
    score += signal.points;
    signals.push(signal.key);
  }
  return { score: Math.min(100, score), signals, eligible: true };
}

function modelOrderingBoost(assessment) {
  const fitScore = Number(assessment?.fit_score);
  if (!Number.isFinite(fitScore)) return 0;
  if (fitScore >= 80) return 5;
  if (fitScore >= 60) return 3;
  if (fitScore >= 40) return 1;
  return 0;
}

export function selectInspectionJoinCandidates(routedCandidates, assessments, options = {}) {
  return classifyInspectionJoinCandidates(routedCandidates, assessments, options).selected;
}

function accessReviewReason(accessMode) {
  if (accessMode === 'application_only') return 'application_requires_operator';
  if (accessMode === 'private') return 'private_campaign_not_joinable';
  return 'access_mode_unknown';
}

export function classifyInspectionJoinCandidates(routedCandidates, assessments, options = {}) {
  const requestedThreshold = Number(options.minimumScore ?? 60);
  const requestedSafetyLimit = Number(options.safetyLimit ?? 20);
  const threshold = Number.isFinite(requestedThreshold)
    ? Math.max(0, Math.min(100, requestedThreshold))
    : 60;
  const safetyLimit = Number.isFinite(requestedSafetyLimit)
    ? Math.max(1, Math.min(100, Math.floor(requestedSafetyLimit)))
    : 20;
  const requestedMembershipSlots = Number(options.availableMembershipSlots ?? safetyLimit);
  const membershipSlots = Math.max(0, Math.min(
    safetyLimit,
    Number.isFinite(requestedMembershipSlots) ? Math.floor(requestedMembershipSlots) : safetyLimit,
  ));
  const byUrl = new Map((assessments || []).map((assessment) => [assessment.source_url, assessment]));
  const scored = (routedCandidates || [])
    .map((candidate) => {
      const assessment = byUrl.get(candidate.source_url);
      const deterministicAssessment = scoreDiscoveredCampaignForInspection(candidate);
      return {
        candidate,
        assessment,
        deterministic_assessment: deterministicAssessment,
        selection_score: deterministicAssessment.score + modelOrderingBoost(assessment),
      };
    })
    .filter(({ deterministic_assessment: assessment }) => assessment.eligible
      && assessment.score >= threshold)
    .sort((left, right) => right.selection_score - left.selection_score
      || right.deterministic_assessment.score - left.deterministic_assessment.score
      || left.candidate.source_url.localeCompare(right.candidate.source_url));

  const open = scored.filter(({ candidate }) => candidate.access_mode === 'open');
  const selected = open.slice(0, membershipSlots);
  const deferred = open.slice(membershipSlots).map((item) => ({
    ...item,
    review_reason: 'inspection_membership_capacity_reached',
  }));
  const review = scored
    .filter(({ candidate }) => candidate.access_mode !== 'open')
    .map((item) => ({
      ...item,
      review_reason: accessReviewReason(item.candidate.access_mode),
    }));

  return { selected, review, deferred };
}
