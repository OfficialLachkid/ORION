function normalizeText(value) {
  return String(value || '').replace(/\s+/gu, ' ').trim().toLowerCase();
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
    const haystack = normalizeText(`${candidate.title}\n${candidate.observed_text}`);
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

export function buildLocalQualificationBatches(routedCandidates, batchSize = 25) {
  const boundedSize = Math.max(1, Math.min(100, Number(batchSize || 25)));
  const routed = (routedCandidates || []).filter((candidate) => candidate.routes?.length > 0);
  const batches = [];
  for (let index = 0; index < routed.length; index += boundedSize) {
    batches.push(routed.slice(index, index + boundedSize));
  }
  return batches;
}

export function selectInspectionJoinCandidates(routedCandidates, assessments, options = {}) {
  const threshold = Math.max(0, Math.min(100, Number(options.minimumScore ?? 60)));
  const safetyLimit = Math.max(1, Math.min(100, Number(options.safetyLimit || 20)));
  const byUrl = new Map((assessments || []).map((assessment) => [assessment.source_url, assessment]));
  return (routedCandidates || [])
    .map((candidate) => ({ candidate, assessment: byUrl.get(candidate.source_url) }))
    .filter(({ candidate, assessment }) => candidate.routes?.length > 0
      && assessment
      && Number(assessment.fit_score) >= threshold
      && ['inspect', 'shortlist'].includes(assessment.recommendation))
    .sort((left, right) => Number(right.assessment.fit_score) - Number(left.assessment.fit_score))
    .slice(0, safetyLimit);
}
