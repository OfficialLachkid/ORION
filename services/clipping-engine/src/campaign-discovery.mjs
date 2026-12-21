import { evaluateRemainingBudgetReachability } from './campaign-economics-policy.mjs';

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
      const preferredTerms = profile.topic.preferred_terms.map(normalizeText);
      const excludeTerms = profile.topic.exclude_terms.map(normalizeText);
      const matchedIncludes = includeTerms.filter((term) => haystack.includes(term));
      const matchedPreferred = preferredTerms.filter((term) => haystack.includes(term));
      const matchedExcludes = excludeTerms.filter((term) => haystack.includes(term));
      if (matchedIncludes.length === 0 || matchedExcludes.length > 0) continue;
      routes.push({
        search_profile_key: profile.key,
        channel_profile_key: profile.channel_profile_key,
        matched_include_terms: matchedIncludes,
        matched_preferred_terms: matchedPreferred,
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
  if (candidate.routes.some((route) => route.matched_preferred_terms?.length > 0)) {
    score += 10;
    signals.push('matched_preferred_topic');
  }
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

function parseCompactNumber(value) {
  const match = String(value || '').replace(/,/gu, '').trim().match(/^(\d+(?:\.\d+)?)([km])?$/iu);
  if (!match) return null;
  const multiplier = match[2]?.toLowerCase() === 'm'
    ? 1_000_000
    : match[2]?.toLowerCase() === 'k' ? 1_000 : 1;
  return Number(match[1]) * multiplier;
}

export function extractVisibleCampaignEconomics(candidate) {
  const text = `${candidate?.title || ''} ${candidate?.observed_text || ''}`
    .replace(/[\u2066-\u2069]/gu, ' ');
  const budgetMatch = text.match(/\$\s*([\d,.]+\s*[km]?)\s*\/\s*\$\s*([\d,.]+\s*[km]?)/iu);
  const rateMatches = [...text.matchAll(/\$\s*([\d,.]+)\s*(?:[–-]\s*\$?\s*([\d,.]+))?\s*\/\s*1k/giu)];
  const minimumViewsMatch = text.match(/paid\s+from\s+([\d,.]+\s*[km]?)\s+views?/iu);
  const ageMatch = text.match(/(?:·|\s)(today|\d+\s*(?:d|w|mo))\b/iu);
  const lastRate = rateMatches.at(-1);
  const spent = parseCompactNumber(budgetMatch?.[1]);
  const total = parseCompactNumber(budgetMatch?.[2]);
  const rateMaximum = lastRate
    ? Number(String(lastRate[2] || lastRate[1]).replace(/,/gu, ''))
    : null;
  return {
    budget_spent: spent,
    budget_total: total,
    budget_remaining: Number.isFinite(spent) && Number.isFinite(total)
      ? Math.max(0, total - spent)
      : null,
    rate_maximum_per_thousand: Number.isFinite(rateMaximum) ? rateMaximum : null,
    minimum_views: parseCompactNumber(minimumViewsMatch?.[1]),
    age_label: ageMatch?.[1]?.replace(/\s+/gu, '').toLowerCase() || null,
  };
}

function freshnessBoost(ageLabel) {
  if (ageLabel === 'today') return 10;
  const match = String(ageLabel || '').match(/^(\d+)(d|w|mo)$/u);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (match[2] === 'd') return amount <= 7 ? 8 : amount <= 14 ? 5 : 2;
  if (match[2] === 'w') return amount <= 2 ? 5 : amount <= 4 ? 3 : 1;
  return amount <= 1 ? 2 : 0;
}

export function scoreDiscoveredCampaignPriority(candidate) {
  const inspection = scoreDiscoveredCampaignForInspection(candidate);
  if (!inspection.eligible) return { ...inspection, priority_score: 0, visible_economics: null };
  const cardPriority = scoreDiscoveredCampaignCardPriority(candidate);
  return {
    ...inspection,
    priority_score: Math.min(100, inspection.score + Math.floor(cardPriority.priority_score / 4)),
    visible_economics: cardPriority.visible_economics,
  };
}

function bestVisibleBudgetReachability(candidate, searchProfiles = []) {
  const profilesByKey = new Map((searchProfiles || []).map((profile) => [profile.key, profile]));
  const economics = extractVisibleCampaignEconomics(candidate);
  const assessments = (candidate?.routes || [])
    .map((route) => profilesByKey.get(route.search_profile_key))
    .filter(Boolean)
    .map((profile) => ({
      search_profile_key: profile.key,
      ...evaluateRemainingBudgetReachability({
        remainingBudget: economics.budget_remaining,
        budgetTotal: economics.budget_total,
        policy: profile.payout_reachability.remaining_budget,
      }),
    }))
    .sort((left, right) => right.score_adjustment - left.score_adjustment
      || left.search_profile_key.localeCompare(right.search_profile_key));
  return assessments[0] || null;
}

export function scoreDiscoveredCampaignCardPriority(candidate, { searchProfiles = [] } = {}) {
  const economics = extractVisibleCampaignEconomics(candidate);
  const budgetReachability = bestVisibleBudgetReachability(candidate, searchProfiles);
  const signals = [];
  let score = String(candidate?.title || '').trim() ? 30 : 0;
  if (score > 0) signals.push('visible_title');
  const freshness = freshnessBoost(economics.age_label) * 2;
  if (freshness > 0) {
    score += freshness;
    signals.push('recent_campaign');
  }
  if (economics.rate_maximum_per_thousand >= 2) {
    score += 20;
    signals.push('strong_visible_rate');
  } else if (economics.rate_maximum_per_thousand >= 1) {
    score += 10;
    signals.push('viable_visible_rate');
  }
  if (budgetReachability) {
    score += budgetReachability.score_adjustment;
    signals.push(`${budgetReachability.band}_visible_remaining_budget`);
  }
  if (economics.minimum_views !== null && economics.minimum_views <= 1_000) {
    score += 10;
    signals.push('reachable_visible_view_floor');
  } else if (economics.minimum_views !== null && economics.minimum_views <= 2_000) {
    score += 6;
    signals.push('experimental_visible_view_floor');
  }
  if (candidate?.routes?.length > 0) {
    score += 5;
    signals.push('exact_configured_topic_match');
  }
  if (candidate?.routes?.some((route) => route.matched_preferred_terms?.length > 0)) {
    score += 10;
    signals.push('preferred_configured_topic_match');
  }
  const hasEconomicEvidence = economics.rate_maximum_per_thousand !== null
    && economics.budget_remaining !== null;
  return {
    eligible: Boolean(String(candidate?.title || '').trim())
      && hasEconomicEvidence
      && budgetReachability?.band !== 'exhausted',
    signals,
    priority_score: Math.max(0, Math.min(100, score)),
    visible_economics: economics,
    budget_reachability: budgetReachability,
  };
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
