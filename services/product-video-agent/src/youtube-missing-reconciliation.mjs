export const DEFAULT_YOUTUBE_MISSING_CONFIRMATION_DELAY_MS = 15 * 60 * 1000;

function normalizeText(value) {
  return String(value || '').trim();
}

function timestamp(value) {
  const parsed = new Date(normalizeText(value)).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function observeMissingYoutubePublication(publication = {}, options = {}) {
  const asOf = normalizeText(options.asOf || new Date().toISOString());
  const externalId = normalizeText(options.externalId || publication.external_id);
  const publicUrl = normalizeText(
    options.publicUrl || publication.public_url || publication.preview_url,
  );
  const metadata = publication.metadata || {};
  const previousExternalId = normalizeText(metadata.youtube_missing_external_id);
  const firstObservedAt = normalizeText(metadata.youtube_missing_first_observed_at);
  const firstObservedAtMs = timestamp(firstObservedAt);
  const asOfMs = timestamp(asOf);
  const previousCount = Number(metadata.youtube_missing_observation_count || 0);
  const sameObservation = Boolean(externalId)
    && externalId === previousExternalId
    && firstObservedAtMs !== null
    && previousCount >= 1;
  const confirmationDelayMs = Math.max(
    0,
    Number(options.confirmationDelayMs ?? DEFAULT_YOUTUBE_MISSING_CONFIRMATION_DELAY_MS),
  );
  const confirmed = sameObservation
    && asOfMs !== null
    && asOfMs - firstObservedAtMs >= confirmationDelayMs;

  if (confirmed) {
    return {
      changed: true,
      confirmed: true,
      metadata: {
        ...metadata,
        youtube_missing_external_id: externalId,
        youtube_missing_public_url: publicUrl,
        youtube_missing_first_observed_at: firstObservedAt,
        youtube_missing_last_observed_at: asOf,
        youtube_missing_observation_count: previousCount + 1,
        youtube_missing_observation_state: 'confirmed',
        youtube_missing_confirmed_at: asOf,
      },
    };
  }

  if (sameObservation) {
    return {
      changed: false,
      confirmed: false,
      metadata,
    };
  }

  return {
    changed: true,
    confirmed: false,
    metadata: {
      ...metadata,
      youtube_missing_external_id: externalId,
      youtube_missing_public_url: publicUrl,
      youtube_missing_first_observed_at: asOf,
      youtube_missing_last_observed_at: asOf,
      youtube_missing_observation_count: 1,
      youtube_missing_observation_state: 'pending',
      youtube_missing_confirmed_at: null,
    },
  };
}

export function clearMissingYoutubeObservation(publication = {}, options = {}) {
  const metadata = publication.metadata || {};
  const hasPendingObservation = Boolean(
    normalizeText(metadata.youtube_missing_external_id)
    || normalizeText(metadata.youtube_missing_first_observed_at)
    || Number(metadata.youtube_missing_observation_count || 0) > 0,
  );
  if (!hasPendingObservation) {
    return { changed: false, metadata };
  }
  return {
    changed: true,
    metadata: {
      ...metadata,
      youtube_missing_external_id: null,
      youtube_missing_public_url: null,
      youtube_missing_first_observed_at: null,
      youtube_missing_last_observed_at: null,
      youtube_missing_observation_count: 0,
      youtube_missing_observation_state: 'cleared',
      youtube_missing_confirmed_at: null,
      youtube_missing_cleared_at: normalizeText(options.asOf || new Date().toISOString()),
    },
  };
}

export function buildFalseMissingYoutubeRepairPatch(publication = {}, liveStatus = {}, options = {}) {
  const metadata = publication.metadata || {};
  const externalId = normalizeText(
    liveStatus.externalId
      || metadata.deleted_preview_external_id
      || metadata.youtube_missing_external_id,
  );
  const publicUrl = normalizeText(
    liveStatus.publicUrl
      || metadata.deleted_preview_url
      || publication.public_url
      || publication.preview_url,
  );
  const privacyStatus = normalizeText(liveStatus.privacyStatus).toLowerCase();
  if (
    publication.status !== 'deleted'
    || metadata.published_state_reconciled_reason !== 'youtube_video_missing'
    || liveStatus.found !== true
    || privacyStatus !== 'public'
    || !externalId
  ) {
    return null;
  }
  const repairedAt = normalizeText(options.asOf || new Date().toISOString());
  const cleared = clearMissingYoutubeObservation(publication, { asOf: repairedAt });
  return {
    status: 'published',
    visibility: 'public',
    external_id: externalId,
    public_url: publicUrl,
    metadata: {
      ...cleared.metadata,
      workflow_state: 'published',
      youtube_live_title: normalizeText(liveStatus.title || metadata.youtube_live_title),
      youtube_live_published_at: normalizeText(
        liveStatus.publishedAt || metadata.youtube_live_published_at || publication.published_at,
      ),
      published_state_reconciled_at: repairedAt,
      published_state_reconciled_reason: 'youtube_false_missing_repaired',
      youtube_false_missing_repaired_at: repairedAt,
      youtube_false_missing_repaired_external_id: externalId,
    },
  };
}
