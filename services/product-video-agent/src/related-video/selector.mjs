function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

function normalizeList(values = []) {
  return [...new Set(
    (Array.isArray(values) ? values : [])
      .map((value) => normalizeToken(value))
      .filter(Boolean),
  )];
}

function workflowState(publication = {}) {
  if (publication.metadata?.workflow_state) {
    return String(publication.metadata.workflow_state).trim().toLowerCase();
  }
  return String(publication.status || '').trim().toLowerCase();
}

function publishedAtMs(publication = {}) {
  const dateValue = publication.published_at
    || publication.metadata?.youtube_live_published_at
    || publication.uploaded_at
    || publication.created_at
    || '1970-01-01T00:00:00.000Z';
  const parsed = new Date(dateValue);
  return Number.isNaN(parsed.getTime()) ? 0 : parsed.getTime();
}

// Content surface for a publication row. Long-form uploads carry
// `metadata.content_surface = 'youtube_watch'`; shorts default to
// `youtube_shorts` even on older rows that predate the metadata.
// Treat the normalized tokens `youtube_watch`, `watch`, and
// `long_form` as long-form; anything else is a short.
export function resolveContentSurface(publication = {}) {
  const explicit = String(publication?.metadata?.content_surface || '').trim().toLowerCase();
  if (explicit === 'youtube_watch' || explicit === 'watch' || explicit === 'long_form') {
    return 'youtube_watch';
  }
  if (explicit) return 'youtube_shorts';
  const primary = String(
    publication?.metadata?.content_strategy?.primary || '',
  ).trim().toLowerCase();
  if (primary === 'long_form') return 'youtube_watch';
  return 'youtube_shorts';
}

function isLongFormSurface(publication = {}) {
  return resolveContentSurface(publication) === 'youtube_watch';
}

export function getPublicationCanonicalUrl(publication = {}) {
  const publicUrl = String(publication.public_url || '').trim();
  if (publicUrl) {
    return publicUrl;
  }
  const externalId = String(publication.external_id || '').trim();
  if (!externalId) return '';
  return isLongFormSurface(publication)
    ? `https://youtube.com/watch?v=${externalId}`
    : `https://youtube.com/shorts/${externalId}`;
}

function buildExactTypePairKey(typePair = []) {
  return normalizeList(typePair).sort().join('::');
}

function buildRecentRelatedTargetIdSet(publications, targetPublication, windowSize = 5) {
  const sameChannelRows = (Array.isArray(publications) ? publications : [])
    .filter((publication) => (
      publication
      && publication.id !== targetPublication?.id
      && publication.platform === targetPublication?.platform
      && publication.account_key === targetPublication?.account_key
      && workflowState(publication) === 'published'
    ))
    .sort((left, right) => publishedAtMs(right) - publishedAtMs(left))
    .slice(0, Math.max(0, Number(windowSize) || 0));

  return new Set(
    sameChannelRows
      .map((publication) => String(publication?.metadata?.related_video?.target_publication_id || '').trim())
      .filter(Boolean),
  );
}

// ─── Scoring ─────────────────────────────────────────────────────────
//
// Topic similarity (same lane / template / series) is the primary
// signal. On top of that we layer three softer signals so the pick
// isn't just "topically closest regardless of strength":
//
//   • performance tier — boost candidates whose views/day puts them
//     in the top 25% of the pool (youtube_analytics_summary signal is
//     authoritative; we normalize by age so a fresh hit isn't penalized
//     against a weeks-old viral)
//   • age decay — soft penalty on candidates > 90 days old so we don't
//     permanently tether to one old evergreen
//   • cross-surface — a short-target gets a small boost toward a
//     long-form candidate in the same lane (long-form watch time is
//     worth more than another short hop)
//
// Weights are tuned so topic match still wins ties overwhelmingly; the
// softer signals only shuffle order between topically-similar peers.

const PERFORMANCE_TIER_BOOST = 15;
const AGE_DECAY_PENALTY = 10;
const SHORT_TO_LONG_BOOST = 10;
const AGE_DECAY_THRESHOLD_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function viewsPerDay(views, publishedMs, asOfMs) {
  const v = Number(views);
  if (!Number.isFinite(v) || v <= 0) return 0;
  const ageDays = Math.max(1, (asOfMs - publishedMs) / MS_PER_DAY);
  return v / ageDays;
}

// Returns the 75th percentile of viewsPerDay across candidates with a
// known view count. Used as the "top quartile" threshold for the
// performance-tier boost. Empty inputs return null so callers can
// treat the boost as "not available".
function computePerformanceTopQuartileThreshold(candidates, videoMetrics, asOfMs) {
  const rates = [];
  for (const candidate of candidates) {
    const metrics = videoMetrics?.[candidate.publication.id];
    if (!metrics) continue;
    const rate = viewsPerDay(metrics.views, candidate.publishedAtMs, asOfMs);
    if (rate > 0) rates.push(rate);
  }
  if (rates.length < 4) return null; // not enough signal to compute a tier
  rates.sort((a, b) => a - b);
  const idx = Math.floor(rates.length * 0.75);
  return rates[Math.min(idx, rates.length - 1)];
}

function buildGenericScore(candidateProfile, targetProfile) {
  let score = 0;
  const reasons = [];

  if (candidateProfile.content_lane && candidateProfile.content_lane === targetProfile.content_lane) {
    score += 40;
    reasons.push('same content lane');
  }
  if (candidateProfile.template_key && candidateProfile.template_key === targetProfile.template_key) {
    score += 35;
    reasons.push('same template');
  }
  if (candidateProfile.series_key && candidateProfile.series_key === targetProfile.series_key) {
    score += 20;
    reasons.push('same series');
  }

  return { score, reasons };
}

function applyRefinementSignals({
  candidate,
  targetProfile,
  videoMetrics,
  performanceThreshold,
  asOfMs,
}) {
  const reasons = [...candidate.scoreReasons];
  let bonus = 0;

  // Performance tier: top-quartile views/day gets a boost.
  if (performanceThreshold !== null && videoMetrics?.[candidate.publication.id]) {
    const metrics = videoMetrics[candidate.publication.id];
    const rate = viewsPerDay(metrics.views, candidate.publishedAtMs, asOfMs);
    if (rate > 0 && rate >= performanceThreshold) {
      bonus += PERFORMANCE_TIER_BOOST;
      reasons.push('top-quartile performer');
    }
  }

  // Age decay: candidates older than the threshold get a soft penalty.
  const ageDays = (asOfMs - candidate.publishedAtMs) / MS_PER_DAY;
  if (ageDays > AGE_DECAY_THRESHOLD_DAYS) {
    bonus -= AGE_DECAY_PENALTY;
    // Not added to reasons: a penalty isn't why we picked something.
  }

  // Short → Long cross-surface boost: when the target is a short and
  // the candidate is long-form in the same lane, prefer it. Long-form
  // watch time is worth more than another short.
  if (
    targetProfile.content_surface === 'youtube_shorts'
    && candidate.profile.content_surface === 'youtube_watch'
    && candidate.profile.content_lane
    && candidate.profile.content_lane === targetProfile.content_lane
  ) {
    bonus += SHORT_TO_LONG_BOOST;
    reasons.push('long-form in the same lane');
  }

  return {
    ...candidate,
    refinedScore: candidate.score + bonus,
    scoreReasons: reasons,
  };
}

export function buildPublicationContentProfile({
  publication,
  video = null,
  channelProfile = null,
} = {}) {
  const normalizedTypePair = normalizeList(
    publication?.metadata?.type_pair
      || video?.render?.type_pair
      || publication?.render?.type_pair
      || [],
  );
  const selectedSubjects = Array.isArray(publication?.metadata?.selected_subjects)
    ? publication.metadata.selected_subjects
    : Array.isArray(video?.render?.selected_subjects)
      ? video.render.selected_subjects
      : [];
  const subjectKeys = normalizeList(
    selectedSubjects.map((subject) => (
      typeof subject === 'string' ? subject : subject?.name || ''
    )),
  );
  const hashtagKeys = normalizeList(
    (publication?.hashtags || []).map((hashtag) => String(hashtag || '').replace(/^#/u, '')),
  ).filter((value) => value !== 'pokemon' && value !== 'shorts');
  const templateKey = normalizeToken(
    publication?.metadata?.template_id
      || video?.template_key
      || publication?.template_key
      || channelProfile?.content_lane
      || '',
  );
  const contentLane = normalizeToken(
    publication?.content_lane
      || video?.content_lane
      || channelProfile?.content_lane
      || '',
  );

  return {
    platform: normalizeToken(publication?.platform || channelProfile?.platform || ''),
    account_key: normalizeToken(publication?.account_key || channelProfile?.account_key || ''),
    content_lane: contentLane,
    content_surface: resolveContentSurface(publication),
    template_key: templateKey,
    series_key: [contentLane, templateKey].filter(Boolean).join(':'),
    type_pair: normalizedTypePair,
    exact_type_pair_key: buildExactTypePairKey(normalizedTypePair),
    subject_keys: subjectKeys,
    topic_keys: hashtagKeys,
  };
}

function isEligiblePublishedCandidate(candidate, targetPublication) {
  return Boolean(
    candidate
      && candidate.id !== targetPublication?.id
      && candidate.platform === targetPublication?.platform
      && candidate.account_key === targetPublication?.account_key
      && workflowState(candidate) === 'published'
      && getPublicationCanonicalUrl(candidate),
  );
}

function selectCandidatePool(candidates, recentTargetIds) {
  const freshCandidates = candidates.filter((candidate) => !recentTargetIds.has(candidate.publication.id));
  return {
    pool: freshCandidates.length > 0 ? freshCandidates : candidates,
    reusedRecentTarget: freshCandidates.length === 0 && candidates.length > 0,
  };
}

function buildSelectionReason({
  scoreReasons,
  reusedRecentTarget,
  exactPairExcluded,
}) {
  const reasons = [];
  if (scoreReasons.length > 0) {
    reasons.push(`Selected for ${scoreReasons.join(', ')}`);
  } else {
    reasons.push('Selected as the best recent published video on this channel');
  }
  if (exactPairExcluded) {
    reasons.push('exact same type-pair targets stay excluded for Poke Quizz');
  }
  if (reusedRecentTarget) {
    reasons.push('all fresher related targets were recently used, so the reuse guard fell back');
  } else {
    reasons.push('the recent related-target reuse guard was respected');
  }
  return reasons.join('; ');
}

export function mergeRelatedVideoRuntimeState(existingRelatedVideo = {}, plannedRelatedVideo = {}) {
  const sameTarget = String(existingRelatedVideo?.target_publication_id || '').trim()
    && String(existingRelatedVideo?.target_publication_id || '').trim() === String(plannedRelatedVideo?.target_publication_id || '').trim();

  return {
    ...plannedRelatedVideo,
    capability_status: sameTarget
      ? String(existingRelatedVideo?.capability_status || plannedRelatedVideo?.capability_status || 'pending').trim()
      : String(plannedRelatedVideo?.capability_status || 'pending').trim(),
    capability_checked_at: sameTarget
      ? String(existingRelatedVideo?.capability_checked_at || '').trim()
      : '',
    apply_status: sameTarget
      ? String(existingRelatedVideo?.apply_status || plannedRelatedVideo?.apply_status || 'pending').trim()
      : String(plannedRelatedVideo?.apply_status || 'pending').trim(),
    applied_at: sameTarget
      ? String(existingRelatedVideo?.applied_at || '').trim()
      : '',
    last_attempted_at: sameTarget
      ? String(existingRelatedVideo?.last_attempted_at || '').trim()
      : '',
    last_error: sameTarget
      ? String(existingRelatedVideo?.last_error || '').trim()
      : '',
    studio_edit_url: sameTarget
      ? String(existingRelatedVideo?.studio_edit_url || '').trim()
      : '',
  };
}

export function planRelatedVideoSelection({
  publications,
  targetPublication,
  targetVideo = null,
  channelProfile = null,
  asOf = new Date().toISOString(),
  recentReuseWindow = 5,
  videoMetrics = null,
} = {}) {
  const targetProfile = buildPublicationContentProfile({
    publication: targetPublication,
    video: targetVideo,
    channelProfile,
  });

  // Long-form targets don't get the related-video feature (YouTube
  // Studio doesn't expose the picker the same way on watch-page
  // uploads). Skip early so the planning cost isn't paid and the
  // caller gets a clear not_applicable signal.
  if (targetProfile.content_surface === 'youtube_watch') {
    const relatedVideo = mergeRelatedVideoRuntimeState(
      targetPublication?.metadata?.related_video || {},
      {
        selector_version: 'related-video-v2',
        content_profile: targetProfile,
        selection_status: 'not_applicable',
        selected_at: new Date(asOf).toISOString(),
        recent_reuse_window: Math.max(0, Number(recentReuseWindow) || 0),
        target_publication_id: '',
        target_video_id: '',
        target_external_id: '',
        target_url: '',
        target_title: '',
        target_type_pair: [],
        match_reason: 'Long-form uploads do not use the related-video feature.',
        capability_status: 'not_applicable',
        apply_status: 'not_applicable',
      },
    );
    return { candidate: null, relatedVideo };
  }

  const asOfMs = new Date(asOf).getTime() || Date.now();
  const exactPairExcluded = targetProfile.content_lane === 'poke-quizz';
  const recentTargetIds = buildRecentRelatedTargetIdSet(publications, targetPublication, recentReuseWindow);
  const baseCandidates = (Array.isArray(publications) ? publications : [])
    .filter((publication) => isEligiblePublishedCandidate(publication, targetPublication))
    .map((publication) => {
      const candidateProfile = buildPublicationContentProfile({ publication, channelProfile });
      const exactPairMatch = exactPairExcluded
        && candidateProfile.exact_type_pair_key
        && candidateProfile.exact_type_pair_key === targetProfile.exact_type_pair_key;
      const { score, reasons } = buildGenericScore(candidateProfile, targetProfile);
      return {
        publication,
        profile: candidateProfile,
        url: getPublicationCanonicalUrl(publication),
        publishedAtMs: publishedAtMs(publication),
        exactPairMatch,
        score,
        scoreReasons: reasons,
      };
    })
    .filter((entry) => !entry.exactPairMatch);

  const performanceThreshold = computePerformanceTopQuartileThreshold(baseCandidates, videoMetrics, asOfMs);
  const candidateEntries = baseCandidates
    .map((candidate) => applyRefinementSignals({
      candidate,
      targetProfile,
      videoMetrics,
      performanceThreshold,
      asOfMs,
    }))
    .sort((left, right) => {
      if (right.refinedScore !== left.refinedScore) {
        return right.refinedScore - left.refinedScore;
      }
      return right.publishedAtMs - left.publishedAtMs;
    });

  const { pool, reusedRecentTarget } = selectCandidatePool(candidateEntries, recentTargetIds);
  const selected = pool[0] || null;
  if (!selected) {
    const relatedVideo = mergeRelatedVideoRuntimeState(
      targetPublication?.metadata?.related_video || {},
      {
        selector_version: 'related-video-v2',
        content_profile: targetProfile,
        selection_status: 'none',
        selected_at: new Date(asOf).toISOString(),
        recent_reuse_window: Math.max(0, Number(recentReuseWindow) || 0),
        target_publication_id: '',
        target_video_id: '',
        target_external_id: '',
        target_url: '',
        target_title: '',
        target_type_pair: [],
        match_reason: exactPairExcluded
          ? 'No eligible published video was available after excluding exact same Poke Quizz type pairs.'
          : 'No eligible published video was available for this channel.',
        capability_status: 'pending',
        apply_status: 'pending',
      },
    );
    return {
      candidate: null,
      relatedVideo,
    };
  }

  const relatedVideo = mergeRelatedVideoRuntimeState(
    targetPublication?.metadata?.related_video || {},
    {
      selector_version: 'related-video-v2',
      content_profile: targetProfile,
      selection_status: 'planned',
      selected_at: new Date(asOf).toISOString(),
      recent_reuse_window: Math.max(0, Number(recentReuseWindow) || 0),
      target_publication_id: selected.publication.id,
      target_video_id: selected.publication.video_id || '',
      target_external_id: selected.publication.external_id || '',
      target_url: selected.url,
      target_title: String(selected.publication.title || '').trim(),
      target_type_pair: normalizeList(selected.publication?.metadata?.type_pair || []),
      target_content_surface: selected.profile.content_surface,
      match_reason: buildSelectionReason({
        scoreReasons: selected.scoreReasons,
        reusedRecentTarget,
        exactPairExcluded,
      }),
      capability_status: 'pending',
      apply_status: 'pending',
    },
  );

  return {
    candidate: selected.publication,
    relatedVideo,
  };
}

export function selectRelatedPublicationCandidate(publications, targetPublication, options = {}) {
  return planRelatedVideoSelection({
    publications,
    targetPublication,
    targetVideo: options.targetVideo || null,
    channelProfile: options.channelProfile || null,
    asOf: options.asOf || new Date().toISOString(),
    recentReuseWindow: options.recentReuseWindow ?? 5,
    videoMetrics: options.videoMetrics || null,
  }).candidate;
}
