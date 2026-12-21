#!/usr/bin/env node

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import {
  assignScheduleSlots,
  DEFAULT_SCHEDULE_PUBLISH_GRACE_MINUTES,
  hasCommittedScheduledSlot,
  listCommittedScheduledPublications,
  listTrackedPublishedPublications,
  listTrackedScheduledPublications,
  selectPreviewUploadCandidates,
  selectScheduleCandidates,
} from '../../src/publication-queue.mjs';
import { findPublicationChannelProfile, loadPublicationChannelProfiles } from '../../src/publication-channels.mjs';
import { syncPokeQuizzQueueStatusMessage } from '../../src/poke-quizz-queue-status.mjs';
import {
  publicationPatchChanges,
  SupabasePublicationStore,
} from '../../src/publication-store.mjs';
import {
  loadCachedChannelPublications,
  publicationCatalogCachePath,
  resolveProductVideoCacheRoot,
} from '../../src/publication-catalog-cache.mjs';
import {
  ACTIVE_RUNTIME_EXCLUDED_STATUSES,
  ACTIVE_RUNTIME_PUBLICATION_SELECT,
  hydratePublication,
  hydratePublications,
  loadPublicationSnapshot,
  normalizeRuntimePublication,
  RELATED_VIDEO_RUNTIME_PUBLICATION_SELECT,
  RECONCILIATION_RUNTIME_PUBLICATION_SELECT,
  RECONCILIATION_RUNTIME_STATUSES,
} from '../../src/publication-runtime-snapshot.mjs';
import {
  buildPublicationReviewTaskAndPayload,
  publicationNeedsPublishQueueRoute,
  resolvePublishQueueThreadId,
  syncPublicationReviewMessage,
} from '../../src/publication-review-message-sync.mjs';
import {
  buildStoredSocialPublicationApproval,
  readStoredSocialPublicationApproval,
  upsertAdditionalPlatformPublicationTargets,
} from '../../src/social-publication-targets.mjs';
import { isRelatedVideoEligiblePublication } from '../../src/related-video/eligibility.mjs';
import { planRelatedVideoSelection } from '../../src/related-video/selector.mjs';
import { buildVideoMetricsMap } from '../../src/related-video/video-metrics.mjs';
import { applyYoutubeRelatedVideoSelection } from '../../src/related-video/youtube-studio-automation.mjs';
import { syncYoutubeAutoCommentState } from '../../src/youtube-auto-comments.mjs';
import { syncYoutubePlaylistState } from '../../src/youtube-playlists/sync.mjs';
import {
  YoutubeApiQuotaExceededError,
  ensureYoutubeAudienceDeclared,
  fetchYoutubeVideoStatus,
  fetchYoutubeVideoStatuses,
  loadYoutubeClientCredentials,
  resolvePublicationRenderPath,
  scheduleYoutubePublication,
  uploadYoutubePreviewVideo,
} from '../../src/youtube-publication-executor.mjs';
import {
  clearMissingYoutubeObservation,
  observeMissingYoutubePublication,
} from '../../src/youtube-missing-reconciliation.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  printInfo,
  printUsage,
  printWarn,
  projectRoot,
} from '../../../../scripts/lib/ruflo-wrapper-utils.mjs';

function withLimit(items, limit) {
  const normalizedLimit = Number(limit);
  if (!Number.isFinite(normalizedLimit) || normalizedLimit <= 0) {
    return items;
  }
  return items.slice(0, normalizedLimit);
}

function chunkItems(items, size = 25) {
  const normalizedSize = Number(size);
  const chunkSize = Number.isFinite(normalizedSize) && normalizedSize > 0
    ? Math.floor(normalizedSize)
    : 25;
  const chunks = [];
  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }
  return chunks;
}

const FAST_SCHEDULE_LOOKAHEAD_MS = 24 * 60 * 60 * 1000;
const FAST_PUBLISHED_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const DEFAULT_HISTORICAL_AUDIT_LIMIT = 25;
const RELATED_VIDEO_CATALOG_FULL_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

function timestampMs(value) {
  const parsed = new Date(String(value || '')).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

export function timestampsRepresentSameInstant(left, right) {
  const leftMs = timestampMs(left);
  const rightMs = timestampMs(right);
  return leftMs !== null && rightMs !== null && leftMs === rightMs;
}

function hasPendingMissingObservation(publication = {}) {
  const state = String(publication?.metadata?.youtube_missing_observation_state || '')
    .trim()
    .toLowerCase();
  return state === 'pending'
    || Number(publication?.metadata?.youtube_missing_observation_count || 0) > 0;
}

export function selectFastScheduledReconciliationCandidates(
  publications = [],
  asOf = new Date().toISOString(),
  queueThreadId = '',
) {
  const asOfMs = timestampMs(asOf) ?? Date.now();
  return publications.filter((publication) => {
    if (!String(publication?.external_id || '').trim()) return true;
    if (hasPendingMissingObservation(publication)) return true;
    if (publicationNeedsPublishQueueRoute(publication, queueThreadId)) return true;
    const scheduledForMs = timestampMs(publication?.scheduled_for);
    return scheduledForMs !== null
      && scheduledForMs <= asOfMs + FAST_SCHEDULE_LOOKAHEAD_MS;
  });
}

function isFastPublishedReconciliationCandidate(publication, asOfMs) {
  if (hasPendingMissingObservation(publication)) return true;
  const autoCommentStatus = String(
    publication?.metadata?.youtube_auto_comment?.status || '',
  ).trim().toLowerCase();
  if (['pending', 'posting'].includes(autoCommentStatus)) return true;
  const playlistStatus = String(
    publication?.metadata?.youtube_playlists?.status || '',
  ).trim().toLowerCase();
  if (['pending', 'retry', 'review', 'processing'].includes(playlistStatus)) return true;
  const latestActivityMs = Math.max(
    timestampMs(publication?.published_at) ?? -Infinity,
    timestampMs(publication?.updated_at) ?? -Infinity,
  );
  return latestActivityMs >= asOfMs - FAST_PUBLISHED_LOOKBACK_MS;
}

export function selectPublishedReconciliationCandidates(
  publications = [],
  {
    asOf = new Date().toISOString(),
    historicalAudit = false,
    limit = DEFAULT_HISTORICAL_AUDIT_LIMIT,
  } = {},
) {
  const rows = Array.isArray(publications) ? publications : [];
  const normalizedLimit = Math.max(1, Number(limit) || DEFAULT_HISTORICAL_AUDIT_LIMIT);
  const asOfMs = timestampMs(asOf) ?? Date.now();
  if (!historicalAudit) {
    return rows.filter((publication) => isFastPublishedReconciliationCandidate(
      publication,
      asOfMs,
    )).slice(0, normalizedLimit);
  }
  if (rows.length <= normalizedLimit) return rows;
  const ordered = [...rows].sort((left, right) => String(left.id || '').localeCompare(String(right.id || '')));
  const dayNumber = Math.floor(asOfMs / (24 * 60 * 60 * 1000));
  const start = (dayNumber * normalizedLimit) % ordered.length;
  return Array.from(
    { length: normalizedLimit },
    (_unused, offset) => ordered[(start + offset) % ordered.length],
  );
}

async function loadVideoRowsForPublications(store, publications = []) {
  const rows = (Array.isArray(publications) ? publications : [])
    .filter((publication) => (
      publication?.video_id
      && publication?.metadata?.review_thread_id
      && publication?.metadata?.review_message_id
    ));
  const videoIds = [...new Set(rows.map((publication) => String(publication.video_id)))];
  if (videoIds.length === 0) return new Map();
  if (typeof store?.fetchVideosByIds === 'function') {
    const videos = await store.fetchVideosByIds(videoIds);
    return new Map((videos || []).filter((video) => video?.id).map((video) => [String(video.id), video]));
  }
  const videos = await Promise.all(videoIds.map((id) => store.fetchVideoById(id)));
  return new Map(videos.filter((video) => video?.id).map((video) => [String(video.id), video]));
}

function normalizeWorkflowState(publication = {}) {
  if (publication.workflow_state) {
    return String(publication.workflow_state).trim().toLowerCase();
  }
  if (publication.metadata?.workflow_state) {
    return String(publication.metadata.workflow_state).trim().toLowerCase();
  }
  return String(publication.status || '').trim().toLowerCase();
}

function hasLegacyPublishApproval(publication = {}) {
  return Boolean(String(publication?.metadata?.publish_attempted_at || '').trim())
    && Boolean(String(publication?.metadata?.review_task_id || '').trim());
}

function approvalFromReviewTask(reviewTask = {}, publication = {}) {
  const review = reviewTask?.poke_quizz_publication_review || {};
  return {
    approvedAt: String(
      publication?.metadata?.preview_approved_at
      || publication?.metadata?.publish_attempted_at
      || '',
    ).trim(),
    approvedBy: String(publication?.metadata?.preview_approved_by || '').trim(),
    approvedById: String(publication?.metadata?.preview_approved_by_id || '').trim(),
    reviewTaskId: String(
      publication?.metadata?.review_task_id
      || reviewTask?.task_id
      || '',
    ).trim(),
    tiktokDirectPost: review.tiktokDirectPost || null,
    instagramReels: Array.isArray(review.instagramReels) ? review.instagramReels : [],
    facebookReels: Array.isArray(review.facebookReels) ? review.facebookReels : [],
  };
}

export async function reconcileScheduledAdditionalPlatformTargets({
  store,
  publication,
  videoRow,
  channelProfile,
  channelSelector,
  asOf = new Date().toISOString(),
  projectRootPath = projectRoot,
}, dependencies = {}) {
  const scheduledFor = String(publication?.scheduled_for || '').trim();
  const scheduledTime = new Date(scheduledFor).getTime();
  const asOfTime = new Date(asOf).getTime();
  if (!scheduledFor || !Number.isFinite(scheduledTime) || scheduledTime <= asOfTime) {
    return { action: 'social_target_reconciliation_skipped', reason: 'not_future_scheduled' };
  }

  let sourcePublication = publication;
  let approval = readStoredSocialPublicationApproval(sourcePublication);
  let migratedLegacyApproval = false;
  if (!approval && hasLegacyPublishApproval(sourcePublication)) {
    const buildReviewTask = dependencies.buildPublicationReviewTaskAndPayload
      || buildPublicationReviewTaskAndPayload;
    const rebuilt = await buildReviewTask({
      publication: sourcePublication,
      videoRow,
      channelProfile,
      channelSelector,
    });
    approval = approvalFromReviewTask(rebuilt.reviewTask, sourcePublication);
    const storedApproval = buildStoredSocialPublicationApproval(approval);
    sourcePublication = await store.updatePublication(sourcePublication.id, {
      metadata: {
        ...(sourcePublication.metadata || {}),
        social_publication_approval: storedApproval,
        social_publication_approval_migrated_at: asOf,
      },
    }) || {
      ...sourcePublication,
      metadata: {
        ...(sourcePublication.metadata || {}),
        social_publication_approval: storedApproval,
        social_publication_approval_migrated_at: asOf,
      },
    };
    migratedLegacyApproval = true;
  }

  if (!approval) {
    return { action: 'social_target_reconciliation_skipped', reason: 'approval_not_recorded' };
  }

  const upsertTargets = dependencies.upsertAdditionalPlatformPublicationTargets
    || upsertAdditionalPlatformPublicationTargets;
  const results = await upsertTargets({
    store,
    sourcePublication,
    videoRow,
    sourceChannelProfile: channelProfile,
    scheduledFor,
    asOf,
    projectRoot: projectRootPath,
    approval,
  });
  return {
    action: 'social_targets_reconciled',
    migrated_legacy_approval: migratedLegacyApproval,
    results,
  };
}

function isWithinScheduledPublishGrace(
  publication,
  asOf = new Date().toISOString(),
  graceMinutes = DEFAULT_SCHEDULE_PUBLISH_GRACE_MINUTES,
) {
  if (!hasCommittedScheduledSlot(publication, asOf, graceMinutes)) {
    return false;
  }
  const scheduledFor = String(publication?.scheduled_for || '').trim();
  if (!scheduledFor) {
    return false;
  }
  return new Date(scheduledFor).getTime() <= new Date(asOf).getTime();
}

async function updatePublicationReviewMessage({
  runtimeConfig,
  store,
  publication,
  videoRow,
  channelProfile,
  channelSelector,
  syncPublicationReviewImpl = syncPublicationReviewMessage,
}) {
  if (!videoRow) {
    return null;
  }
  return syncPublicationReviewImpl({
    runtimeConfig,
    store,
    publication,
    videoRow,
    channelProfile,
    channelSelector,
  });
}

function mergePublicationPatch(publication, patch) {
  return {
    ...publication,
    ...patch,
    metadata: {
      ...(publication?.metadata || {}),
      ...(patch?.metadata || {}),
    },
  };
}

function replacePublication(publications, updatedPublication) {
  return publications.map((publication) => (
    publication.id === updatedPublication.id ? updatedPublication : publication
  ));
}

function mergeAutoCommentResult(result = {}, autoCommentResult = {}) {
  const status = String(autoCommentResult?.status || '').trim();
  const reason = String(autoCommentResult?.reason || '').trim();
  const variantId = String(
    autoCommentResult?.variantId
      || autoCommentResult?.record?.variant_id
      || '',
  ).trim();
  const commentId = String(
    autoCommentResult?.commentId
      || autoCommentResult?.record?.comment_id
      || '',
  ).trim();
  if (!status && !variantId && !commentId) {
    return result;
  }

  return {
    ...result,
    youtube_auto_comment_status: status,
    youtube_auto_comment_reason: reason,
    youtube_auto_comment_variant_id: variantId,
    youtube_auto_comment_comment_id: commentId,
  };
}

function mergePlaylistResult(result = {}, playlistResult = {}) {
  const status = String(playlistResult?.status || '').trim();
  const reason = String(playlistResult?.reason || '').trim();
  if ((!status && !reason) || status === 'skipped') return result;
  return {
    ...result,
    youtube_playlist_status: status,
    youtube_playlist_reason: reason,
    youtube_playlist_expected_count: Number(playlistResult?.summary?.expected_count || 0),
    youtube_playlist_verified_count: Number(playlistResult?.summary?.verified_count || 0),
  };
}

async function persistPublicationState({
  store,
  runtimeConfig,
  publication,
  patch,
  channelProfile,
  channelSelector,
  videoRow = null,
  syncReview = true,
}) {
  const hydratedPublication = await hydratePublication(store, publication);
  const safePatch = patch?.metadata && hydratedPublication !== publication
    ? {
      ...patch,
      metadata: {
        ...(hydratedPublication.metadata || {}),
        ...patch.metadata,
      },
    }
    : patch;
  if (!publicationPatchChanges(hydratedPublication, safePatch)) {
    return hydratedPublication;
  }
  const updatedPublication = await store.updatePublication(hydratedPublication.id, safePatch, {
    currentPublication: hydratedPublication,
    returnRepresentation: false,
    queryClass: 'youtube_publication_state_update',
  })
    || mergePublicationPatch(hydratedPublication, safePatch);
  if (syncReview) {
    const resolvedVideoRow = videoRow || (hydratedPublication.video_id
      ? await store.fetchVideoById(hydratedPublication.video_id)
      : null);
    const reviewResult = await updatePublicationReviewMessage({
      runtimeConfig,
      store,
      publication: updatedPublication,
      videoRow: resolvedVideoRow,
      channelProfile,
      channelSelector,
    });
    return reviewResult?.publication || updatedPublication;
  }
  return updatedPublication;
}

async function clearPendingYoutubeMissingObservation({
  store,
  runtimeConfig,
  publication,
  channelProfile,
  channelSelector,
  asOf,
  videoRow = null,
}) {
  const cleared = clearMissingYoutubeObservation(publication, { asOf });
  if (!cleared.changed) {
    return { publication, changed: false };
  }
  const updatedPublication = await persistPublicationState({
    store,
    runtimeConfig,
    publication,
    patch: { metadata: cleared.metadata },
    channelProfile,
    channelSelector,
    videoRow,
  });
  return { publication: updatedPublication, changed: true };
}

async function recordYoutubeMissingObservation({
  store,
  runtimeConfig,
  publication,
  channelProfile,
  channelSelector,
  asOf,
  reconciledAtField,
  reconciledReasonField,
  videoRow = null,
}) {
  const observation = observeMissingYoutubePublication(publication, {
    asOf,
    externalId: publication.external_id,
    publicUrl: publication.public_url || publication.preview_url,
  });
  if (observation.confirmed || !observation.changed) {
    return { ...observation, publication };
  }
  const updatedPublication = await persistPublicationState({
    store,
    runtimeConfig,
    publication,
    patch: {
      metadata: {
        ...observation.metadata,
        [reconciledAtField]: asOf,
        [reconciledReasonField]: 'youtube_video_missing_confirmation_pending',
      },
    },
    channelProfile,
    channelSelector,
    videoRow,
  });
  return { ...observation, publication: updatedPublication };
}

export function isMissingPreviewRenderError(error) {
  return error?.code === 'ENOENT';
}

export async function blockMissingPreviewPublication({
  store,
  runtimeConfig,
  publication,
  channelProfile,
  channelSelector,
  renderPath,
  error,
  blockedAt = new Date().toISOString(),
}) {
  const normalizedRenderPath = String(renderPath || error?.path || '').trim();
  const updatedPublication = await persistPublicationState({
    store,
    runtimeConfig,
    publication,
    channelProfile,
    channelSelector,
    patch: {
      status: 'blocked',
      metadata: {
        ...(publication.metadata || {}),
        workflow_state: 'blocked',
        preview_upload_blocked_at: blockedAt,
        preview_upload_blocked_reason: 'render_file_missing',
        preview_upload_missing_render_path: normalizedRenderPath,
        preview_upload_error: String(error?.message || 'Preview render file is missing.'),
      },
    },
  });

  return {
    publication: updatedPublication,
    result: {
      publication_id: publication.id,
      action: 'preview_upload_blocked',
      workflow_state: 'blocked',
      reason: 'render_file_missing',
      render_path: normalizedRenderPath,
    },
  };
}

async function syncPublicationYoutubeAutoComment({
  store,
  runtimeConfig,
  publication,
  videoRow = null,
  channelProfile,
  channelSelector,
  clientConfig,
  refreshToken,
  asOf = new Date().toISOString(),
  liveStatus = null,
  syncYoutubeAutoCommentImpl = syncYoutubeAutoCommentState,
}) {
  if (typeof syncYoutubeAutoCommentImpl !== 'function') {
    return {
      publication,
      updated: false,
      action: 'skipped',
      status: '',
      reason: 'missing_sync_function',
    };
  }

  try {
    const autoComment = publication?.metadata?.youtube_auto_comment || {};
    const canUseCompactPublication = publication?._metadata_complete !== false
      || Boolean(String(autoComment.status || '').trim());
    const resolvedPublication = canUseCompactPublication
      ? publication
      : await hydratePublication(store, publication);
    const result = await syncYoutubeAutoCommentImpl({
      store,
      publication: resolvedPublication,
      channelProfile,
      clientConfig,
      refreshToken,
      asOf,
      liveStatus,
    });
    const updatedPublication = result?.publication || resolvedPublication;
    return {
      ...result,
      publication: updatedPublication,
    };
  } catch (error) {
    return {
      publication,
      updated: false,
      action: 'sync_failed',
      status: 'failed',
      reason: 'sync_exception',
      error: error.message || String(error),
    };
  }
}

async function syncPublicationYoutubePlaylists({
  store,
  publication,
  channelProfile,
  clientConfig,
  refreshToken,
  asOf = new Date().toISOString(),
  liveStatus = null,
  syncYoutubePlaylistImpl = syncYoutubePlaylistState,
}) {
  try {
    return await syncYoutubePlaylistImpl({
      store,
      publication,
      channelProfile,
      clientConfig,
      refreshToken,
      asOf,
      liveStatus,
    });
  } catch (error) {
    return {
      publication,
      updated: false,
      status: 'failed',
      reason: 'sync_exception',
      error: error.message || String(error),
    };
  }
}

export async function loadRelatedVideoPlanningContext({
  store,
  cacheRoot,
  channelProfile,
  asOf,
}) {
  if (channelProfile?.metadata?.related_video?.enabled !== true) {
    return { publications: [], videoMetrics: {} };
  }
  const cached = await loadCachedChannelPublications({
    store,
    cachePath: publicationCatalogCachePath(
      cacheRoot,
      'youtube-related-video-publications',
      channelProfile.platform,
      channelProfile.account_key,
    ),
    purpose: 'youtube_related_video',
    platform: channelProfile.platform,
    accountKey: channelProfile.account_key,
    select: RELATED_VIDEO_RUNTIME_PUBLICATION_SELECT,
    fullStatus: 'not.in.(withdrawn,deleted,failed,blocked)',
    queryClass: 'youtube_related_video_candidates',
    asOf,
    fullRefreshMs: RELATED_VIDEO_CATALOG_FULL_REFRESH_MS,
    includeRow: (row) => !['withdrawn', 'deleted', 'failed', 'blocked']
      .includes(String(row?.status || '').toLowerCase()),
    onStale: (error) => printWarn(`Using stale related-video catalog for ${channelProfile.account_key}: ${error.message}`),
    onCacheWriteError: (error) => printWarn(`Could not save related-video catalog for ${channelProfile.account_key}: ${error.message}`),
  });
  const publications = cached.rows.map(normalizeRuntimePublication);
  const videoMetrics = await buildVideoMetricsMap(store, publications, {
    cachePath: publicationCatalogCachePath(
      cacheRoot,
      'youtube-related-video-metrics',
      channelProfile.platform,
      channelProfile.account_key,
    ),
    scope: `${channelProfile.platform}:${channelProfile.account_key}`,
    asOf,
    onCacheWriteError: (error) => printWarn(
      `Could not save related-video metrics cache for ${channelProfile.account_key}: ${error.message}`,
    ),
  });
  return { publications, videoMetrics };
}

export async function refreshPlannedRelatedVideo({
  store,
  publication,
  videoRow,
  channelProfile,
  asOf,
  planningContext = null,
}) {
  // Skip channels that aren't wired up for related-video automation — no
  // point planning a target we'll never apply, and metadata written here
  // leaks into Discord approval cards. Ineligible channels get `enabled:
  // false` in their channel profile until Studio exposes the picker on that
  // account.
  if (channelProfile?.metadata?.related_video?.enabled !== true) {
    return publication;
  }
  const publications = planningContext?.publications || await store.fetchPublicationsByChannel({
    platform: channelProfile.platform,
    accountKey: channelProfile.account_key,
  });
  const videoMetrics = planningContext?.videoMetrics || await buildVideoMetricsMap(store, publications);
  const { relatedVideo } = planRelatedVideoSelection({
    publications,
    targetPublication: publication,
    targetVideo: videoRow,
    channelProfile,
    asOf,
    videoMetrics,
  });
  const patch = {
    metadata: {
      ...(publication.metadata || {}),
      related_video: relatedVideo,
    },
  };
  const updatedPublication = await store.updatePublication(publication.id, patch, {
    currentPublication: publication,
    returnRepresentation: false,
    queryClass: 'youtube_related_video_plan_update',
  }) || {
    ...publication,
    ...patch,
  };
  if (planningContext) {
    planningContext.publications = replacePublication(publications, updatedPublication);
  }
  return updatedPublication;
}

function buildRelatedVideoRuntimePatch(publication, applyResult, asOf) {
  const existingRelatedVideo = publication?.metadata?.related_video || {};
  return {
    ...existingRelatedVideo,
    capability_status: String(applyResult?.capability?.status || existingRelatedVideo.capability_status || 'pending').trim(),
    capability_checked_at: String(applyResult?.lastAttemptedAt || asOf || '').trim(),
    apply_status: String(applyResult?.applyStatus || existingRelatedVideo.apply_status || 'pending').trim(),
    applied_at: String(applyResult?.appliedAt || '').trim(),
    last_attempted_at: String(applyResult?.lastAttemptedAt || asOf || '').trim(),
    last_error: String(applyResult?.lastError || '').trim(),
    studio_edit_url: String(applyResult?.studioEditUrl || existingRelatedVideo.studio_edit_url || '').trim(),
  };
}

function isRelatedVideoRefreshCandidate(publication, { includePublished = false } = {}) {
  if (!isRelatedVideoEligiblePublication(publication)) return false;
  const state = normalizeWorkflowState(publication);
  if (['preview_uploaded', 'preview_approved', 'scheduled'].includes(state)) return true;
  if (includePublished && state === 'published') return true;
  return false;
}

// Guard: only backfill a published candidate if it never actually applied
// its related video to Studio. This keeps the "set-and-forget for published"
// invariant — we never overwrite a working pairing, only fill empty ones.
function isPublishedBackfillNeeded(publication) {
  const rv = publication?.metadata?.related_video || {};
  const applyStatus = String(rv.apply_status || '').trim().toLowerCase();
  return applyStatus !== 'applied';
}

export async function refreshRelatedVideoAssignments({
  publications,
  focusPublicationIds = null,
  includePublished = false,
  force = false,
  limit = null,
  store,
  runtimeConfig,
  channelProfile,
  channelSelector,
  clientConfig = null,
  refreshToken = '',
  asOf = new Date().toISOString(),
  dryRun = false,
  applyScheduled = true,
  applyYoutubeRelatedVideoSelectionImpl = applyYoutubeRelatedVideoSelection,
  ensureYoutubeAudienceDeclaredImpl = ensureYoutubeAudienceDeclared,
} = {}) {
  // Short-circuit for channels that aren't wired up for related-video
  // automation at all. Prevents planner from writing target metadata that
  // then leaks into Discord review cards and misleads reviewers.
  const channelHasRelatedVideoEnabled = channelProfile?.metadata?.related_video?.enabled === true;
  if (!channelHasRelatedVideoEnabled) {
    return {
      publications: [...publications],
      results: [],
    };
  }

  let refreshedPublications = [...publications];
  // Fetch latest analytics snapshots once up front so the per-candidate
  // planRelatedVideoSelection calls below can apply the performance-tier
  // boost without hitting the DB N times. Empty map on the first run of
  // a channel; selector degrades gracefully.
  const cacheRoot = resolveProductVideoCacheRoot(runtimeConfig, projectRoot);
  const videoMetrics = await buildVideoMetricsMap(store, refreshedPublications, {
    cachePath: publicationCatalogCachePath(
      cacheRoot,
      'youtube-related-video-metrics',
      channelProfile.platform,
      channelProfile.account_key,
    ),
    scope: `${channelProfile.platform}:${channelProfile.account_key}`,
    asOf,
    onCacheWriteError: (error) => printWarn(
      `Could not save related-video metrics cache for ${channelProfile.account_key}: ${error.message}`,
    ),
  });
  const results = [];
  const focusSet = Array.isArray(focusPublicationIds) && focusPublicationIds.length > 0
    ? new Set(focusPublicationIds.map((id) => String(id || '').trim()).filter(Boolean))
    : null;
  const candidates = withLimit(refreshedPublications.filter((publication) => {
    if (!isRelatedVideoRefreshCandidate(publication, { includePublished })) return false;
    if (focusSet && !focusSet.has(String(publication.id || '').trim())) return false;
    // For published, only backfill when the target was never actually applied
    // to Studio — never overwrite a working pairing that viewers might already
    // be seeing. See isPublishedBackfillNeeded().
    if (normalizeWorkflowState(publication) === 'published' && !force && !isPublishedBackfillNeeded(publication)) return false;
    return true;
  }).sort((left, right) => {
    const leftPublished = normalizeWorkflowState(left) === 'published' ? 1 : 0;
    const rightPublished = normalizeWorkflowState(right) === 'published' ? 1 : 0;
    return leftPublished - rightPublished;
  }), limit);

  // Quota-exhausted state carries across the whole run: once the YouTube API
  // has returned quotaExceeded, every subsequent call in this run will fail
  // the same way (quota resets at midnight Pacific), so bail early rather
  // than churn through ~180 pointless Studio automation attempts that all
  // hit save_never_enabled because the audience declaration API silently
  // fails. Observed 2026-08-25: trivamon returned 0/56 applied after the
  // poke-guess backfill exhausted the daily quota.
  let quotaExhausted = false;
  for (const candidatePublication of candidates) {
    if (quotaExhausted) break;
    const publication = await hydratePublication(store, candidatePublication);
    const videoRow = publication.video_id
      ? await store.fetchVideoById(publication.video_id)
      : null;
    const isPublished = normalizeWorkflowState(publication) === 'published';
    const existingRelatedVideo = publication?.metadata?.related_video || {};
    const hasExistingTarget = Boolean(
      String(existingRelatedVideo.target_external_id || '').trim()
      && String(existingRelatedVideo.selection_status || '').trim().toLowerCase() === 'planned',
    );

    // Preserve existing plan for published backfill — don't re-pick a target
    // that would change what viewers eventually see once we save. Only plan
    // fresh when there's no valid existing target (selection_status !==
    // 'planned' or missing target_external_id). Non-published rows always
    // re-plan (existing behaviour for preview/scheduled).
    const shouldReplan = !isPublished || !hasExistingTarget;
    const { relatedVideo } = shouldReplan
      ? planRelatedVideoSelection({
        publications: refreshedPublications,
        targetPublication: publication,
        targetVideo: videoRow,
        channelProfile,
        asOf,
        videoMetrics,
      })
      : { relatedVideo: existingRelatedVideo };

    let updatedPublication = {
      ...publication,
      metadata: {
        ...(publication.metadata || {}),
        related_video: relatedVideo,
      },
    };

    if (!dryRun && shouldReplan) {
      updatedPublication = await store.updatePublication(publication.id, {
        metadata: {
          ...(publication.metadata || {}),
          related_video: relatedVideo,
        },
      }) || updatedPublication;
    }

    let applyStatus = '';
    let capabilityStatus = '';
    let applyResult = null;
    // Apply during preview_uploaded / preview_approved too, not just scheduled
    // — the operator preferred private previews to already carry the related
    // video so it's set from the moment the video first appears in Studio,
    // rather than only at schedule time. Safe because the schedule-time flow
    // (execute-youtube-publication.mjs:1193) re-plans and re-applies from
    // fresh channel state anyway, so a preview-time apply can only ever be
    // overwritten by a later, more-informed pick — never locked in.
    const applyableStates = includePublished
      ? ['preview_uploaded', 'preview_approved', 'scheduled', 'published']
      : ['preview_uploaded', 'preview_approved', 'scheduled'];
    if (
      applyScheduled
      && applyableStates.includes(normalizeWorkflowState(updatedPublication))
      && String(updatedPublication?.external_id || '').trim()
    ) {
      // Answer Studio's "Made for kids" audience declaration via YouTube
      // API BEFORE we drive Studio's picker. If the flag is undeclared,
      // Studio blocks Save on ANY change until the operator picks a
      // radio button — so our related-video change would stage but never
      // persist (save_never_enabled). Only writes when currently
      // undeclared; never overrides an existing true/false.
      if (!dryRun && clientConfig && refreshToken) {
        try {
          await ensureYoutubeAudienceDeclaredImpl({
            externalId: updatedPublication.external_id,
            madeForKids: false,
            clientConfig,
            refreshToken,
          });
        } catch (error) {
          // Quota-exhausted is a run-terminator: subsequent audience calls
          // will all fail the same way, driving every remaining publication
          // into save_never_enabled. Skip Studio work for this row and
          // signal the outer loop to bail on the next iteration.
          if (error instanceof YoutubeApiQuotaExceededError || error?.code === 'quota_exceeded') {
            quotaExhausted = true;
            process.stderr.write(`YouTube API quota exhausted while processing ${updatedPublication.external_id}. Aborting remaining publications; quota resets at midnight Pacific.\n`);
            results.push({
              publication_id: publication.id,
              action: 'related_video_refresh',
              workflow_state: normalizeWorkflowState(updatedPublication),
              related_video_selection_status: updatedPublication?.metadata?.related_video?.selection_status || '',
              related_video_target_publication_id: updatedPublication?.metadata?.related_video?.target_publication_id || '',
              related_video_capability_status: 'youtube_api_quota_exhausted',
              related_video_apply_status: 'skipped_quota',
            });
            continue;
          }
          // Non-quota failure: best-effort — still attempt the Studio run.
          // save_never_enabled will surface if the audience question is
          // still unanswered when we get to Save.
          process.stderr.write(`ensureYoutubeAudienceDeclared failed for ${updatedPublication.external_id}: ${error.message}\n`);
        }
      }
      applyResult = dryRun
        ? {
          capability: { status: 'dry_run' },
          applyStatus: 'dry_run',
          appliedAt: '',
          lastAttemptedAt: asOf,
          lastError: '',
          studioEditUrl: '',
        }
        : await applyYoutubeRelatedVideoSelectionImpl({
          channelProfile,
          publication: updatedPublication,
          relatedVideo: updatedPublication?.metadata?.related_video || {},
          cwd: projectRoot,
          env: process.env,
          asOf,
        });
      applyStatus = String(applyResult?.applyStatus || '').trim();
      capabilityStatus = String(applyResult?.capability?.status || '').trim();

      updatedPublication = {
        ...updatedPublication,
        metadata: {
          ...(updatedPublication.metadata || {}),
          related_video: buildRelatedVideoRuntimePatch(updatedPublication, applyResult, asOf),
        },
      };
      if (!dryRun) {
        updatedPublication = await store.updatePublication(publication.id, {
          metadata: {
            ...(updatedPublication?.metadata || {}),
            related_video: buildRelatedVideoRuntimePatch(updatedPublication, applyResult, asOf),
          },
        }) || updatedPublication;
      }
    }

    if (!dryRun && videoRow) {
      await updatePublicationReviewMessage({
        runtimeConfig,
        store,
        publication: updatedPublication,
        videoRow,
        channelProfile,
        channelSelector,
      });
    }

    // Surface picker diagnostics to CLI output when the automation actually
    // ran. Full details (dom enumeration, keyboard attempts) get written to a
    // JSON file to keep stdout compact; screenshot paths and the raw script
    // status stay inline so operators can see at a glance which step failed.
    let diagnosticPayload = null;
    const applyDetails = (typeof applyResult === 'object' && applyResult && 'details' in applyResult) ? applyResult.details : null;
    if (applyDetails && (Array.isArray(applyDetails.diagnostics) || applyDetails.attempts || applyDetails.aria)) {
      const detailsPath = `/tmp/orion-related-video-${publication.id}-${Date.now()}.json`;
      try {
        writeFileSync(detailsPath, JSON.stringify(applyDetails, null, 2));
      } catch { /* ignore */ }
      diagnosticPayload = {
        script_status: applyDetails.status || '',
        screenshots: Array.isArray(applyDetails.diagnostics)
          ? applyDetails.diagnostics.map((d) => ({ label: d.label, path: d.screenshotPath })).filter((d) => d.path)
          : [],
        details_json_path: detailsPath,
      };
    }

    refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
    results.push({
      publication_id: publication.id,
      action: 'related_video_refresh',
      workflow_state: normalizeWorkflowState(updatedPublication),
      related_video_selection_status: updatedPublication?.metadata?.related_video?.selection_status || '',
      related_video_target_publication_id: updatedPublication?.metadata?.related_video?.target_publication_id || '',
      related_video_capability_status: capabilityStatus || updatedPublication?.metadata?.related_video?.capability_status || '',
      related_video_apply_status: applyStatus || updatedPublication?.metadata?.related_video?.apply_status || '',
      ...(diagnosticPayload ? { diagnostics: diagnosticPayload } : {}),
    });
    // One logged-out Studio profile invalidates every remaining attempt for
    // this channel. Persist the first receipt, then defer the untouched rows
    // to the next sweep after reauthentication instead of opening hundreds of
    // identical browser sessions.
    if (applyStatus === 'login_required' || capabilityStatus === 'login_required') {
      break;
    }
  }

  return {
    publications: refreshedPublications,
    results,
  };
}

export async function reconcilePreviewPublications({
  publications,
  store,
  runtimeConfig,
  channelProfile,
  channelSelector,
  clientConfig,
  refreshToken,
  fetchYoutubeStatuses = fetchYoutubeVideoStatuses,
  asOf = new Date().toISOString(),
  syncYoutubeAutoCommentImpl = syncYoutubeAutoCommentState,
  syncYoutubePlaylistImpl = syncYoutubePlaylistState,
}) {
  let refreshedPublications = [...publications];
  const results = [];
  const compactTrackedPreviewPublications = refreshedPublications.filter((publication) => (
    ['preview_uploaded', 'preview_approved'].includes(normalizeWorkflowState(publication))
    && Boolean(String(publication?.external_id || '').trim())
  ));
  const trackedPreviewPublications = await hydratePublications(
    store,
    compactTrackedPreviewPublications,
  );
  if (trackedPreviewPublications.length === 0) {
    return {
      publications: refreshedPublications,
      results,
    };
  }
  const videoRowsById = await loadVideoRowsForPublications(store, trackedPreviewPublications);

  for (const batch of chunkItems(trackedPreviewPublications, 25)) {
    const externalIds = batch
      .map((publication) => String(publication?.external_id || '').trim())
      .filter(Boolean);
    if (externalIds.length === 0) {
      continue;
    }

    let liveStatuses = [];
    try {
      liveStatuses = await fetchYoutubeStatuses({
        externalIds,
        clientConfig,
        refreshToken,
      });
    } catch (error) {
      for (const publication of batch) {
        results.push({
          publication_id: publication.id,
          action: 'preview_reconcile',
          workflow_state: normalizeWorkflowState(publication) || 'preview_uploaded',
          reason: 'status_lookup_failed',
          error: error.message || String(error),
        });
      }
      continue;
    }

    const liveStatusesById = new Map(
      liveStatuses.map((status) => [String(status?.externalId || '').trim(), status]),
    );

    for (const batchPublication of batch) {
      let publication = batchPublication;
      const videoRow = videoRowsById.get(String(publication.video_id || '')) || null;
      const liveStatus = liveStatusesById.get(String(publication?.external_id || '').trim()) || {
        externalId: publication.external_id,
        found: false,
        privacyStatus: '',
        publishAt: null,
        publishedAt: null,
        title: '',
        publicUrl: publication.public_url || publication.preview_url || '',
      };
      const liveUrl = publication.public_url || publication.preview_url || liveStatus.publicUrl || '';

      if (!liveStatus?.found) {
        const missingObservation = await recordYoutubeMissingObservation({
          store,
          runtimeConfig,
          publication,
          channelProfile,
          channelSelector,
          asOf,
          reconciledAtField: 'preview_state_reconciled_at',
          reconciledReasonField: 'preview_state_reconciled_reason',
          videoRow,
        });
        publication = missingObservation.publication;
        refreshedPublications = replacePublication(refreshedPublications, publication);
        if (!missingObservation.confirmed) {
          results.push({
            publication_id: publication.id,
            action: 'preview_reconcile',
            workflow_state: normalizeWorkflowState(publication) || 'preview_uploaded',
            reason: 'youtube_video_missing_confirmation_pending',
          });
          continue;
        }
        const updatedPublication = await persistPublicationState({
          store,
          runtimeConfig,
          publication,
          patch: {
            status: 'deleted',
            visibility: 'private',
            scheduled_for: null,
            public_url: null,
            external_id: null,
            metadata: {
              ...missingObservation.metadata,
              workflow_state: 'deleted',
              deleted_preview_url: liveUrl,
              deleted_preview_external_id: publication.external_id || '',
              deleted_preview_deleted_at: asOf,
              preview_state_reconciled_at: asOf,
              preview_state_reconciled_reason: 'youtube_video_missing',
            },
          },
          channelProfile,
          channelSelector,
          videoRow,
        });
        refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
        results.push({
          publication_id: publication.id,
          action: 'preview_reconcile',
          workflow_state: 'deleted',
          reason: 'youtube_video_missing',
        });
        continue;
      }

      const clearedObservation = await clearPendingYoutubeMissingObservation({
        store,
        runtimeConfig,
        publication,
        channelProfile,
        channelSelector,
        asOf,
        videoRow,
      });
      publication = clearedObservation.publication;
      if (clearedObservation.changed) {
        refreshedPublications = replacePublication(refreshedPublications, publication);
      }
      const workflowState = normalizeWorkflowState(publication) || 'preview_uploaded';

      if (liveStatus.privacyStatus === 'public') {
        let updatedPublication = await persistPublicationState({
          store,
          runtimeConfig,
          publication,
          patch: {
            status: 'published',
            visibility: 'public',
            scheduled_for: null,
            public_url: liveUrl,
            published_at: publication.published_at || liveStatus.publishedAt || asOf,
            metadata: {
              ...(publication.metadata || {}),
              workflow_state: 'published',
              youtube_live_title: liveStatus.title || '',
              youtube_live_published_at: liveStatus.publishedAt || '',
              preview_state_reconciled_at: asOf,
              preview_state_reconciled_reason: workflowState === 'preview_approved'
                ? 'approved_preview_made_public'
                : 'preview_made_public',
            },
          },
          channelProfile,
          channelSelector,
          videoRow,
          syncReview: false,
        });
        const autoCommentResult = await syncPublicationYoutubeAutoComment({
          store,
          runtimeConfig,
          publication: updatedPublication,
          channelProfile,
          channelSelector,
          clientConfig,
          refreshToken,
          asOf,
          liveStatus,
          syncYoutubeAutoCommentImpl,
        });
        updatedPublication = autoCommentResult.publication || updatedPublication;
        const playlistResult = await syncPublicationYoutubePlaylists({
          store,
          publication: updatedPublication,
          channelProfile,
          clientConfig,
          refreshToken,
          asOf,
          liveStatus,
          syncYoutubePlaylistImpl,
        });
        updatedPublication = playlistResult.publication || updatedPublication;
        const reviewResult = await updatePublicationReviewMessage({
          runtimeConfig,
          store,
          publication: updatedPublication,
          videoRow,
          channelProfile,
          channelSelector,
        });
        updatedPublication = reviewResult?.publication || updatedPublication;
        refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
        results.push(mergePlaylistResult(mergeAutoCommentResult({
          publication_id: publication.id,
          action: 'preview_reconcile',
          workflow_state: 'published',
          reason: workflowState === 'preview_approved'
            ? 'approved_preview_made_public'
            : 'preview_made_public',
        }, autoCommentResult), playlistResult));
        continue;
      }

      if (liveStatus.publishAt) {
        const liveScheduledFor = new Date(liveStatus.publishAt).toISOString();
        let updatedPublication = await persistPublicationState({
          store,
          runtimeConfig,
          publication,
          patch: {
            status: 'scheduled',
            visibility: String(liveStatus.privacyStatus || publication.visibility || 'private').trim().toLowerCase() || 'private',
            scheduled_for: liveScheduledFor,
            public_url: liveUrl,
            metadata: {
              ...(publication.metadata || {}),
              workflow_state: 'scheduled',
              preview_state_reconciled_at: asOf,
              preview_state_reconciled_reason: 'preview_scheduled_on_youtube',
              youtube_live_privacy_status: liveStatus.privacyStatus || '',
            },
          },
          channelProfile,
          channelSelector,
          videoRow,
          syncReview: false,
        });
        const autoCommentResult = await syncPublicationYoutubeAutoComment({
          store,
          runtimeConfig,
          publication: updatedPublication,
          channelProfile,
          channelSelector,
          clientConfig,
          refreshToken,
          asOf,
          liveStatus,
          syncYoutubeAutoCommentImpl,
        });
        updatedPublication = autoCommentResult.publication || updatedPublication;
        const reviewResult = await updatePublicationReviewMessage({
          runtimeConfig,
          store,
          publication: updatedPublication,
          videoRow,
          channelProfile,
          channelSelector,
        });
        updatedPublication = reviewResult?.publication || updatedPublication;
        refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
        results.push(mergeAutoCommentResult({
          publication_id: publication.id,
          action: 'preview_reconcile',
          workflow_state: 'scheduled',
          scheduled_for: liveScheduledFor,
          reason: 'preview_scheduled_on_youtube',
        }, autoCommentResult));
      }
    }
  }

  return {
    publications: refreshedPublications,
    results,
  };
}

export async function reconcilePublishedPublications({
  publications,
  store,
  runtimeConfig,
  channelProfile,
  channelSelector,
  clientConfig,
  refreshToken,
  fetchYoutubeStatuses = fetchYoutubeVideoStatuses,
  asOf = new Date().toISOString(),
  syncYoutubeAutoCommentImpl = syncYoutubeAutoCommentState,
  syncYoutubePlaylistImpl = syncYoutubePlaylistState,
  historicalAudit = false,
  auditLimit = DEFAULT_HISTORICAL_AUDIT_LIMIT,
}) {
  let refreshedPublications = [...publications];
  const results = [];
  const allTrackedPublications = listTrackedPublishedPublications(
    refreshedPublications,
    channelProfile,
  );
  const selectedPublications = selectPublishedReconciliationCandidates(
    allTrackedPublications,
    { asOf, historicalAudit, limit: auditLimit },
  );
  const trackedPublications = await hydratePublications(store, selectedPublications);
  if (trackedPublications.length === 0) {
    return {
      publications: refreshedPublications,
      results,
    };
  }
  const videoRowsById = await loadVideoRowsForPublications(store, trackedPublications);

  for (const batch of chunkItems(trackedPublications, 25)) {
    const externalIds = batch
      .map((publication) => String(publication?.external_id || '').trim())
      .filter(Boolean);
    if (externalIds.length === 0) {
      continue;
    }

    let liveStatuses = [];
    try {
      liveStatuses = await fetchYoutubeStatuses({
        externalIds,
        clientConfig,
        refreshToken,
      });
    } catch (error) {
      for (const publication of batch) {
        results.push({
          publication_id: publication.id,
          action: 'published_reconcile',
          workflow_state: normalizeWorkflowState(publication) || 'published',
          reason: 'status_lookup_failed',
          error: error.message || String(error),
        });
      }
      continue;
    }

    const liveStatusesById = new Map(
      liveStatuses.map((status) => [String(status?.externalId || '').trim(), status]),
    );

    for (const batchPublication of batch) {
      let publication = batchPublication;
      const videoRow = videoRowsById.get(String(publication.video_id || '')) || null;
      const liveStatus = liveStatusesById.get(String(publication?.external_id || '').trim()) || {
        externalId: publication.external_id,
        found: false,
        privacyStatus: '',
        publishAt: null,
        publishedAt: null,
        title: '',
        publicUrl: publication.public_url || publication.preview_url || '',
      };
      const liveUrl = publication.public_url || publication.preview_url || liveStatus.publicUrl || '';

      if (!liveStatus?.found) {
        const missingObservation = await recordYoutubeMissingObservation({
          store,
          runtimeConfig,
          publication,
          channelProfile,
          channelSelector,
          asOf,
          reconciledAtField: 'published_state_reconciled_at',
          reconciledReasonField: 'published_state_reconciled_reason',
          videoRow,
        });
        publication = missingObservation.publication;
        refreshedPublications = replacePublication(refreshedPublications, publication);
        if (!missingObservation.confirmed) {
          results.push({
            publication_id: publication.id,
            action: 'published_reconcile',
            workflow_state: normalizeWorkflowState(publication) || 'published',
            reason: 'youtube_video_missing_confirmation_pending',
          });
          continue;
        }
        const updatedPublication = await persistPublicationState({
          store,
          runtimeConfig,
          publication,
          patch: {
            status: 'deleted',
            visibility: 'private',
            scheduled_for: null,
            public_url: null,
            external_id: null,
            metadata: {
              ...missingObservation.metadata,
              workflow_state: 'deleted',
              deleted_preview_url: liveUrl,
              deleted_preview_external_id: publication.external_id || '',
              deleted_preview_deleted_at: asOf,
              published_state_reconciled_at: asOf,
              published_state_reconciled_reason: 'youtube_video_missing',
            },
          },
          channelProfile,
          channelSelector,
          videoRow,
        });
        refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
        results.push({
          publication_id: publication.id,
          action: 'published_reconcile',
          workflow_state: 'deleted',
          reason: 'youtube_video_missing',
        });
        continue;
      }

      const clearedObservation = await clearPendingYoutubeMissingObservation({
        store,
        runtimeConfig,
        publication,
        channelProfile,
        channelSelector,
        asOf,
        videoRow,
      });
      publication = clearedObservation.publication;
      if (clearedObservation.changed) {
        refreshedPublications = replacePublication(refreshedPublications, publication);
      }
      const workflowState = normalizeWorkflowState(publication) || 'published';

      if (liveStatus.privacyStatus === 'public') {
        const needsPublishedRefresh = workflowState !== 'published'
          || publication.status !== 'published'
          || publication.visibility !== 'public'
          || !String(publication.public_url || '').trim()
          || !String(publication.published_at || '').trim();
        let updatedPublication = publication;
        if (needsPublishedRefresh) {
          updatedPublication = await persistPublicationState({
            store,
            runtimeConfig,
            publication,
            patch: {
              status: 'published',
              visibility: 'public',
              public_url: liveUrl,
              published_at: publication.published_at || liveStatus.publishedAt || asOf,
              metadata: {
                ...(publication.metadata || {}),
                workflow_state: 'published',
                youtube_live_title: liveStatus.title || '',
                youtube_live_published_at: liveStatus.publishedAt || '',
                published_state_reconciled_at: asOf,
                published_state_reconciled_reason: workflowState === 'withdrawn'
                  ? 'youtube_public_restored'
                  : 'published_metadata_refreshed',
              },
            },
            channelProfile,
            channelSelector,
            videoRow,
            syncReview: false,
          });
        }
        const autoCommentResult = await syncPublicationYoutubeAutoComment({
          store,
          runtimeConfig,
          publication: updatedPublication,
          channelProfile,
          channelSelector,
          clientConfig,
          refreshToken,
          asOf,
          liveStatus,
          syncYoutubeAutoCommentImpl,
        });
        updatedPublication = autoCommentResult.publication || updatedPublication;
        const playlistResult = await syncPublicationYoutubePlaylists({
          store,
          publication: updatedPublication,
          channelProfile,
          clientConfig,
          refreshToken,
          asOf,
          liveStatus,
          syncYoutubePlaylistImpl,
        });
        updatedPublication = playlistResult.publication || updatedPublication;
        if (!needsPublishedRefresh && !autoCommentResult.updated && !playlistResult.updated) {
          refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
          continue;
        }
        const reviewResult = await updatePublicationReviewMessage({
          runtimeConfig,
          store,
          publication: updatedPublication,
          videoRow,
          channelProfile,
          channelSelector,
        });
        updatedPublication = reviewResult?.publication || updatedPublication;
        refreshedPublications = replacePublication(refreshedPublications, updatedPublication);

        results.push(mergePlaylistResult(mergeAutoCommentResult({
          publication_id: publication.id,
          action: 'published_reconcile',
          workflow_state: 'published',
          reason: workflowState === 'withdrawn'
            ? 'youtube_public_restored'
            : 'published_metadata_refreshed',
        }, autoCommentResult), playlistResult));
        continue;
      }

      const normalizedPrivacy = String(liveStatus.privacyStatus || 'private').trim().toLowerCase() || 'private';
      const isAlreadyWithdrawn = workflowState === 'withdrawn'
        && publication.status === 'withdrawn'
        && String(publication.visibility || '').trim().toLowerCase() === normalizedPrivacy;
      if (isAlreadyWithdrawn) {
        continue;
      }

      const updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'withdrawn',
          visibility: normalizedPrivacy,
          scheduled_for: null,
          public_url: liveUrl,
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'withdrawn',
            withdrawn_preview_url: liveUrl,
            withdrawn_preview_external_id: publication.external_id || '',
            withdrawn_preview_withdrawn_at: asOf,
            withdrawn_preview_visibility: normalizedPrivacy,
            youtube_live_title: liveStatus.title || '',
            youtube_live_published_at: liveStatus.publishedAt || '',
            published_state_reconciled_at: asOf,
            published_state_reconciled_reason: `youtube_visibility_${normalizedPrivacy}`,
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
      });
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push({
        publication_id: publication.id,
        action: 'published_reconcile',
        workflow_state: 'withdrawn',
        reason: `youtube_visibility_${normalizedPrivacy}`,
      });
    }
  }

  return {
    publications: refreshedPublications,
    results,
  };
}

export async function reconcileScheduledPublications({
  publications,
  store,
  runtimeConfig,
  channelProfile,
  channelSelector,
  clientConfig,
  refreshToken,
  asOf = new Date().toISOString(),
  fetchYoutubeStatus = fetchYoutubeVideoStatus,
  syncYoutubeAutoCommentImpl = syncYoutubeAutoCommentState,
  syncYoutubePlaylistImpl = syncYoutubePlaylistState,
  syncPublicationReviewImpl = syncPublicationReviewMessage,
}) {
  let refreshedPublications = [...publications];
  const results = [];
  const allScheduledPublications = listTrackedScheduledPublications(
    refreshedPublications,
    channelProfile,
  );
  const compactScheduledPublications = selectFastScheduledReconciliationCandidates(
    allScheduledPublications,
    asOf,
    resolvePublishQueueThreadId(runtimeConfig),
  );
  const scheduledPublications = await hydratePublications(store, compactScheduledPublications);
  const videoRowsById = await loadVideoRowsForPublications(store, scheduledPublications);

  for (const scheduledPublication of scheduledPublications) {
    let publication = scheduledPublication;
    const videoRow = videoRowsById.get(String(publication.video_id || '')) || null;
    if (!publication.external_id) {
      const updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'approved',
          scheduled_for: null,
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'preview_approved',
            schedule_reconciled_at: new Date().toISOString(),
            schedule_reconciled_reason: 'missing_external_id',
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
      });
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: 'preview_approved',
        reason: 'missing_external_id',
      });
      continue;
    }

    const routeResult = await updatePublicationReviewMessage({
      runtimeConfig,
      store,
      publication,
      videoRow,
      channelProfile,
      channelSelector,
      syncPublicationReviewImpl,
    });
    publication = routeResult?.publication || publication;
    if (routeResult?.moved) {
      refreshedPublications = replacePublication(refreshedPublications, publication);
      results.push({
        publication_id: publication.id,
        action: 'discord_route_reconcile',
        workflow_state: normalizeWorkflowState(publication) || 'scheduled',
        reason: 'publish_queue_binding_missing',
        route_action: routeResult.routeAction,
      });
    }

    let liveStatus;
    try {
      liveStatus = await fetchYoutubeStatus({
        externalId: publication.external_id,
        clientConfig,
        refreshToken,
      });
    } catch (error) {
      results.push({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: publication.metadata?.workflow_state || 'scheduled',
        reason: 'status_lookup_failed',
        error: error.message || String(error),
      });
      continue;
    }

    if (liveStatus?.found) {
      const clearedObservation = await clearPendingYoutubeMissingObservation({
        store,
        runtimeConfig,
        publication,
        channelProfile,
        channelSelector,
        asOf,
        videoRow,
      });
      publication = clearedObservation.publication;
      if (clearedObservation.changed) {
        refreshedPublications = replacePublication(refreshedPublications, publication);
      }
    }

    if (liveStatus?.privacyStatus === 'public') {
      let updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'published',
          visibility: 'public',
          public_url: publication.public_url || publication.preview_url || liveStatus.publicUrl || '',
          published_at: publication.published_at || liveStatus.publishedAt || new Date().toISOString(),
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'published',
            youtube_live_title: liveStatus.title || '',
            youtube_live_published_at: liveStatus.publishedAt || '',
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
        syncReview: false,
      });
      const autoCommentResult = await syncPublicationYoutubeAutoComment({
        store,
        runtimeConfig,
        publication: updatedPublication,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
        liveStatus,
        syncYoutubeAutoCommentImpl,
      });
      updatedPublication = autoCommentResult.publication || updatedPublication;
      const playlistResult = await syncPublicationYoutubePlaylists({
        store,
        publication: updatedPublication,
        channelProfile,
        clientConfig,
        refreshToken,
        asOf,
        liveStatus,
        syncYoutubePlaylistImpl,
      });
      updatedPublication = playlistResult.publication || updatedPublication;
      const reviewResult = await updatePublicationReviewMessage({
        runtimeConfig,
        store,
        publication: updatedPublication,
        videoRow,
        channelProfile,
        channelSelector,
      });
      updatedPublication = reviewResult?.publication || updatedPublication;
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push(mergePlaylistResult(mergeAutoCommentResult({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: 'published',
        reason: 'already_public',
      }, autoCommentResult), playlistResult));
      continue;
    }

    if (!liveStatus?.found) {
      const missingObservation = await recordYoutubeMissingObservation({
        store,
        runtimeConfig,
        publication,
        channelProfile,
        channelSelector,
        asOf,
        reconciledAtField: 'schedule_reconciled_at',
        reconciledReasonField: 'schedule_reconciled_reason',
        videoRow,
      });
      publication = missingObservation.publication;
      refreshedPublications = replacePublication(refreshedPublications, publication);
      if (!missingObservation.confirmed) {
        results.push({
          publication_id: publication.id,
          action: 'queue_reconcile',
          workflow_state: normalizeWorkflowState(publication) || 'scheduled',
          reason: 'youtube_video_missing_confirmation_pending',
        });
        continue;
      }
      const updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'deleted',
          visibility: 'private',
          scheduled_for: null,
          public_url: null,
          external_id: null,
          metadata: {
            ...missingObservation.metadata,
            workflow_state: 'deleted',
            deleted_preview_url: publication.preview_url || publication.public_url || '',
            deleted_preview_external_id: publication.external_id || '',
            deleted_preview_deleted_at: new Date().toISOString(),
            schedule_reconciled_at: new Date().toISOString(),
            schedule_reconciled_reason: 'youtube_video_missing',
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
      });
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: 'deleted',
        reason: 'youtube_video_missing',
      });
      continue;
    }

    if (
      !liveStatus.publishAt
      && String(liveStatus.privacyStatus || '').trim().toLowerCase() === 'private'
      && isWithinScheduledPublishGrace(publication, asOf)
    ) {
      results.push({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: publication.metadata?.workflow_state || 'scheduled',
        scheduled_for: publication.scheduled_for || '',
        reason: 'awaiting_youtube_publish_grace',
      });
      continue;
    }

    if (!liveStatus.publishAt) {
      const updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'approved',
          visibility: liveStatus.privacyStatus || publication.visibility || 'private',
          scheduled_for: null,
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'preview_approved',
            schedule_reconciled_at: new Date().toISOString(),
            schedule_reconciled_reason: 'youtube_publish_time_missing',
            youtube_live_privacy_status: liveStatus.privacyStatus || '',
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
      });
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: 'preview_approved',
        reason: 'youtube_publish_time_missing',
      });
      continue;
    }

    const liveScheduledFor = new Date(liveStatus.publishAt).toISOString();
    const storedScheduledFor = String(publication.scheduled_for || '').trim();
    if (!timestampsRepresentSameInstant(storedScheduledFor, liveScheduledFor)) {
      let updatedPublication = await persistPublicationState({
        store,
        runtimeConfig,
        publication,
        patch: {
          status: 'scheduled',
          visibility: 'private',
          scheduled_for: liveScheduledFor,
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'scheduled',
            schedule_reconciled_at: new Date().toISOString(),
            schedule_reconciled_reason: 'youtube_publish_time_changed',
          },
        },
        channelProfile,
        channelSelector,
        videoRow,
        syncReview: false,
      });
      const autoCommentResult = await syncPublicationYoutubeAutoComment({
        store,
        runtimeConfig,
        publication: updatedPublication,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
        liveStatus,
        syncYoutubeAutoCommentImpl,
      });
      updatedPublication = autoCommentResult.publication || updatedPublication;
      const reviewResult = await updatePublicationReviewMessage({
        runtimeConfig,
        store,
        publication: updatedPublication,
        videoRow,
        channelProfile,
        channelSelector,
      });
      updatedPublication = reviewResult?.publication || updatedPublication;
      refreshedPublications = replacePublication(refreshedPublications, updatedPublication);
      results.push(mergeAutoCommentResult({
        publication_id: publication.id,
        action: 'queue_reconcile',
        workflow_state: 'scheduled',
        scheduled_for: liveScheduledFor,
        reason: 'youtube_publish_time_changed',
      }, autoCommentResult));
    }
  }

  return {
    publications: refreshedPublications,
    results,
  };
}

async function main() {
  const options = parseArgs();
  if (options.help) {
    printUsage([
      'Usage: node services/product-video-agent/scripts/execute-youtube-publication.mjs [options]',
      '',
      'Options:',
      '  --channel <id>             Channel id or account_key. Default: poke-quizz-youtube',
      '  --channels <path>          Channel registry JSON. Default: services/product-video-agent/publication-channels.example.json',
      '  --publication-id <id>      Limit execution to one publication id.',
      '  --limit <n>                Maximum publications to process in this run.',
      '  --refresh-related-videos   Re-plan related-video metadata for existing preview/scheduled rows.',
      '  --include-published        Also process published rows whose related video was never applied to Studio.',
      '                             Only meaningful with --refresh-related-videos. Never re-picks existing targets.',
      '  --force                    Bypass the "already applied, skip" guard for published rows. Useful when',
      '                             a previous run recorded false-positive apply_status=applied that needs a retry.',
      '  --schedule-approved        Apply schedule updates instead of preview uploads.',
      '  --reconcile-only           Reconcile YouTube state/comments and refresh the queue card; upload nothing.',
      '  --historical-audit          Run only the bounded historical visibility/deletion audit.',
      '  --publications-snapshot <path>  Reuse a compact scheduler snapshot instead of refetching channel history.',
      '  --max-scheduled-days <n>   Limit schedule assignment to the next N days from --as-of.',
      '  --dry-run                  Print the planned work without calling YouTube.',
      '  --as-of <ISO>              Deterministic schedule planning timestamp. Default: now.',
    ]);
    return;
  }

  const scheduleApproved = getBooleanOption(options, 'schedule-approved', false);
  const reconcileOnly = getBooleanOption(options, 'reconcile-only', false);
  const historicalAudit = getBooleanOption(options, 'historical-audit', false);
  const previewUploadMode = !scheduleApproved && !reconcileOnly && !historicalAudit;
  const channelsPath = getStringOption(
    options,
    'channels',
    'services/product-video-agent/publication-channels.example.json',
  );
  const channelSelector = getStringOption(options, 'channel', 'poke-quizz-youtube');
  const publicationId = getStringOption(options, 'publication-id', '');
  const publicationSnapshotPath = getStringOption(options, 'publications-snapshot', '');
  const dryRun = getBooleanOption(options, 'dry-run', false);
  const refreshRelatedVideosOnly = getBooleanOption(options, 'refresh-related-videos', false);
  const includePublishedInRefresh = getBooleanOption(options, 'include-published', false);
  const forceRefresh = getBooleanOption(options, 'force', false);
  const asOf = getStringOption(options, 'as-of', new Date().toISOString());
  const maxScheduledDays = Number.parseFloat(
    getStringOption(options, 'max-scheduled-days', ''),
  );

  const runtimeConfig = loadRuntimeConfig();
  const publicationCacheRoot = resolveProductVideoCacheRoot(runtimeConfig, projectRoot);
  const profiles = await loadPublicationChannelProfiles(channelsPath, { projectRoot });
  const channelProfile = findPublicationChannelProfile(profiles, channelSelector);
  const refreshToken = runtimeConfig.env[channelProfile.youtube.oauth_refresh_token_env] || '';
  if (!refreshToken) {
    throw new Error(`Missing refresh token env value: ${channelProfile.youtube.oauth_refresh_token_env}`);
  }

  const store = new SupabasePublicationStore({
    supabaseUrl: runtimeConfig.env.SUPABASE_URL,
    apiKey: runtimeConfig.env.SUPABASE_SECRET_KEY || runtimeConfig.env.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: runtimeConfig.runtimePaths?.supabaseEgressLedgerDir,
    telemetryService: 'youtube_publication',
    resourceStateDir: runtimeConfig.runtimePaths?.supabaseResourceStateDir,
    ...(runtimeConfig.supabaseRequestPolicy || {}),
  });
  const snapshotPublications = refreshRelatedVideosOnly
    ? null
    : loadPublicationSnapshot(publicationSnapshotPath);
  const loadChannelPublications = async () => {
    if (snapshotPublications) {
      return snapshotPublications.filter((publication) => (
        publication.platform === channelProfile.platform
        && publication.account_key === channelProfile.account_key
      ));
    }
    if (refreshRelatedVideosOnly) {
      const cached = await loadCachedChannelPublications({
        store,
        cachePath: publicationCatalogCachePath(
          publicationCacheRoot,
          'youtube-related-video-publications',
          channelProfile.platform,
          channelProfile.account_key,
        ),
        purpose: 'youtube_related_video',
        platform: channelProfile.platform,
        accountKey: channelProfile.account_key,
        select: RELATED_VIDEO_RUNTIME_PUBLICATION_SELECT,
        fullStatus: 'not.in.(withdrawn,deleted,failed,blocked)',
        queryClass: 'youtube_related_video_candidates',
        asOf,
        fullRefreshMs: RELATED_VIDEO_CATALOG_FULL_REFRESH_MS,
        includeRow: (row) => !['withdrawn', 'deleted', 'failed', 'blocked']
          .includes(String(row?.status || '').toLowerCase()),
        onStale: (error) => printWarn(`Using stale related-video catalog for ${channelProfile.account_key}: ${error.message}`),
        onCacheWriteError: (error) => printWarn(`Could not save related-video catalog for ${channelProfile.account_key}: ${error.message}`),
      });
      return cached.rows.map(normalizeRuntimePublication);
    }
    const [activeRows, reconciliationRows] = await Promise.all([
      store.fetchPublicationsByChannel({
        platform: channelProfile.platform,
        accountKey: channelProfile.account_key,
        status: `not.in.(${ACTIVE_RUNTIME_EXCLUDED_STATUSES})`,
        select: ACTIVE_RUNTIME_PUBLICATION_SELECT,
      }),
      store.fetchPublicationsByChannel({
        platform: channelProfile.platform,
        accountKey: channelProfile.account_key,
        status: `in.(${RECONCILIATION_RUNTIME_STATUSES})`,
        select: RECONCILIATION_RUNTIME_PUBLICATION_SELECT,
      }),
    ]);
    return [...activeRows, ...reconciliationRows].map(normalizeRuntimePublication);
  };
  const [clientConfig, publications] = await Promise.all([
    loadYoutubeClientCredentials(channelProfile.youtube.oauth_client_secret_path, projectRoot),
    loadChannelPublications(),
  ]);

  const scopedPublications = publicationId
    ? publications.filter((publication) => publication.id === publicationId)
    : publications;

  if (refreshRelatedVideosOnly) {
    // Refresh needs the full publications set so the planner has candidates
    // to score against — filtering to just --publication-id before planning
    // strips the pool to a single row and the planner returns
    // selection_status: 'none' with nothing to apply (observed 2026-08-23).
    // Use focusPublicationIds to scope which rows get processed while
    // planRelatedVideoSelection still sees the whole universe.
    const refreshed = await refreshRelatedVideoAssignments({
      publications,
      focusPublicationIds: publicationId ? [publicationId] : null,
      includePublished: includePublishedInRefresh,
      force: forceRefresh,
      limit: getStringOption(options, 'limit', ''),
      store,
      runtimeConfig,
      channelProfile,
      channelSelector,
      clientConfig,
      refreshToken,
      asOf,
      dryRun,
      applyScheduled: true,
    });
    if (!dryRun) {
      await syncPokeQuizzQueueStatusMessage({
        runtimeConfig,
        store,
        channelProfile,
        channelSelector,
        asOf,
        publications: refreshed.publications,
      });
    }
    process.stdout.write(`${JSON.stringify(refreshed.results, null, 2)}\n`);
    return;
  }

  let effectivePublications = scopedPublications;
  let preflightResults = [];
  if (!previewUploadMode) {
    if (historicalAudit) {
      const historicalReconciled = await reconcilePublishedPublications({
        publications: scopedPublications,
        store,
        runtimeConfig,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
        historicalAudit: true,
      });
      effectivePublications = historicalReconciled.publications;
      preflightResults = historicalReconciled.results;
    } else {
      const previewReconciled = await reconcilePreviewPublications({
        publications: scopedPublications,
        store,
        runtimeConfig,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
      });
      const publishedReconciled = await reconcilePublishedPublications({
        publications: previewReconciled.publications,
        store,
        runtimeConfig,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
      });
      const scheduledReconciled = await reconcileScheduledPublications({
        publications: publishedReconciled.publications,
        store,
        runtimeConfig,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
      });
      effectivePublications = scheduledReconciled.publications;
      preflightResults = [
        ...previewReconciled.results,
        ...publishedReconciled.results,
        ...scheduledReconciled.results,
      ];
    }
  }
  const candidates = reconcileOnly || historicalAudit
    ? []
    : (
      previewUploadMode
        ? selectPreviewUploadCandidates(effectivePublications, channelProfile)
        : assignScheduleSlots(
          selectScheduleCandidates(effectivePublications, channelProfile, asOf),
          channelProfile,
          asOf,
          listCommittedScheduledPublications(effectivePublications, channelProfile, asOf),
          {
            maxScheduledDays,
          },
        )
    );
  const workItems = withLimit(candidates, getStringOption(options, 'limit', ''));
  let relatedVideoPlanningContextPromise = null;
  const getRelatedVideoPlanningContext = () => {
    if (!relatedVideoPlanningContextPromise) {
      relatedVideoPlanningContextPromise = loadRelatedVideoPlanningContext({
        store,
        cacheRoot: publicationCacheRoot,
        channelProfile,
        asOf,
      });
    }
    return relatedVideoPlanningContextPromise;
  };

  if (workItems.length === 0 && preflightResults.length === 0 && !reconcileOnly && !historicalAudit) {
    printWarn(`No ${previewUploadMode ? 'preview upload' : 'schedule'} candidates were found for ${channelProfile.account_key}.`);
    process.stdout.write('[]\n');
    return;
  }

  const results = [...preflightResults];
  for (const item of workItems) {
    const selectedPublication = previewUploadMode
      ? item
      : scopedPublications.find((row) => row.id === item.id) || item;
    const publication = await hydratePublication(store, selectedPublication);
    if (!publication) continue;
    const videoRow = publication.video_id
      ? await store.fetchVideoById(publication.video_id)
      : null;

    if (previewUploadMode) {
      if (!videoRow) {
        throw new Error(`Video row not found for publication ${publication.id}.`);
      }

      if (dryRun) {
        results.push({
          publication_id: publication.id,
          action: 'preview_upload',
          render_path: publication.metadata?.render_path || videoRow.render?.output_path || null,
          title: publication.title,
        });
        continue;
      }

      let uploaded;
      try {
        uploaded = await uploadYoutubePreviewVideo({
          publication,
          videoRow,
          channelProfile,
          clientConfig,
          refreshToken,
        });
      } catch (error) {
        if (!isMissingPreviewRenderError(error)) {
          throw error;
        }
        const blocked = await blockMissingPreviewPublication({
          store,
          runtimeConfig,
          publication,
          channelProfile,
          channelSelector,
          renderPath: resolvePublicationRenderPath(publication, videoRow),
          error,
          blockedAt: asOf,
        });
        results.push(blocked.result);
        printWarn(`Blocked preview ${publication.id}: render file is missing (${blocked.result.render_path}).`);
        continue;
      }
      const updatedPublication = await store.updatePublication(publication.id, {
        external_id: uploaded.externalId,
        preview_url: uploaded.previewUrl,
        visibility: channelProfile.workflow.preview_visibility,
        uploaded_at: uploaded.uploadedAt,
        metadata: {
          ...(publication.metadata || {}),
          workflow_state: 'preview_uploaded',
          render_path: uploaded.renderPath,
          youtube_preview_upload: {
            completed_at: uploaded.uploadedAt,
            response_id: uploaded.externalId,
          },
        },
      });
      results.push({
        publication_id: publication.id,
        action: 'preview_upload',
        external_id: uploaded.externalId,
        preview_url: uploaded.previewUrl,
        uploaded_at: uploaded.uploadedAt,
        workflow_state: updatedPublication?.metadata?.workflow_state || 'preview_uploaded',
      });
      printInfo(`Uploaded preview ${publication.id} to ${uploaded.previewUrl}`);
      continue;
    }

    if (dryRun) {
      results.push({
        publication_id: publication.id,
        action: 'schedule_update',
        scheduled_for: item.scheduled_for,
        external_id: publication.external_id,
      });
      continue;
    }

    const liveStatus = publication.external_id
      ? await fetchYoutubeVideoStatus({
        externalId: publication.external_id,
        clientConfig,
        refreshToken,
      })
      : null;
    if (liveStatus?.privacyStatus === 'public') {
      let updatedPublication = await store.updatePublication(publication.id, {
        status: 'published',
        visibility: 'public',
        public_url: publication.public_url || publication.preview_url || liveStatus.publicUrl || '',
        published_at: publication.published_at || liveStatus.publishedAt || new Date().toISOString(),
        metadata: {
          ...(publication.metadata || {}),
          workflow_state: 'published',
          youtube_live_title: liveStatus.title || '',
          youtube_live_published_at: liveStatus.publishedAt || '',
        },
      });
      const autoCommentResult = await syncPublicationYoutubeAutoComment({
        store,
        runtimeConfig,
        publication: updatedPublication || {
          ...publication,
          status: 'published',
          visibility: 'public',
          public_url: publication.public_url || publication.preview_url || liveStatus.publicUrl || '',
          published_at: publication.published_at || liveStatus.publishedAt || new Date().toISOString(),
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'published',
            youtube_live_title: liveStatus.title || '',
            youtube_live_published_at: liveStatus.publishedAt || '',
          },
        },
        videoRow,
        channelProfile,
        channelSelector,
        clientConfig,
        refreshToken,
        asOf,
        liveStatus,
      });
      updatedPublication = autoCommentResult.publication || updatedPublication;
      const playlistResult = await syncPublicationYoutubePlaylists({
        store,
        publication: updatedPublication || publication,
        channelProfile,
        clientConfig,
        refreshToken,
        asOf,
        liveStatus,
      });
      updatedPublication = playlistResult.publication || updatedPublication;
      await updatePublicationReviewMessage({
        runtimeConfig,
        store,
        publication: updatedPublication || {
          ...publication,
          status: 'published',
          visibility: 'public',
          public_url: publication.public_url || publication.preview_url || liveStatus.publicUrl || '',
          published_at: publication.published_at || liveStatus.publishedAt || new Date().toISOString(),
          metadata: {
            ...(publication.metadata || {}),
            workflow_state: 'published',
          },
        },
        videoRow,
        channelProfile,
        channelSelector,
      });
      results.push(mergePlaylistResult(mergeAutoCommentResult({
        publication_id: publication.id,
        action: 'reconcile_published',
        external_id: publication.external_id,
        public_url: updatedPublication?.public_url || publication.public_url || publication.preview_url || liveStatus.publicUrl || '',
        published_at: updatedPublication?.published_at || publication.published_at || liveStatus.publishedAt || '',
        workflow_state: updatedPublication?.metadata?.workflow_state || 'published',
      }, autoCommentResult), playlistResult));
      printInfo(`Marked publication ${publication.id} as published from live YouTube status.`);
      continue;
    }

    const scheduled = await scheduleYoutubePublication({
      publication,
      scheduledFor: item.scheduled_for,
      clientConfig,
      refreshToken,
    });
    let updatedPublication = await store.updatePublication(publication.id, {
      status: 'scheduled',
      visibility: 'private',
      scheduled_for: scheduled.scheduledFor,
      metadata: {
        ...(publication.metadata || {}),
        workflow_state: 'scheduled',
      },
    });
    updatedPublication = updatedPublication || {
      ...publication,
      status: 'scheduled',
      visibility: 'private',
      scheduled_for: scheduled.scheduledFor,
      metadata: {
        ...(publication.metadata || {}),
        workflow_state: 'scheduled',
      },
    };
    let additionalTargetReconciliation = null;
    let additionalTargetReconciliationError = '';
    try {
      additionalTargetReconciliation = await reconcileScheduledAdditionalPlatformTargets({
        store,
        publication: updatedPublication,
        videoRow,
        channelProfile,
        channelSelector,
        asOf,
      });
    } catch (error) {
      additionalTargetReconciliationError = error.message || String(error);
      process.stderr.write(
        `Additional platform target reconciliation failed for ${publication.id}: ${additionalTargetReconciliationError}\n`,
      );
    }
    const autoCommentResult = await syncPublicationYoutubeAutoComment({
      store,
      runtimeConfig,
      publication: updatedPublication,
      videoRow,
      channelProfile,
      channelSelector,
      clientConfig,
      refreshToken,
      asOf,
      liveStatus: {
        privacyStatus: 'private',
        publishAt: scheduled.scheduledFor,
      },
    });
    updatedPublication = autoCommentResult.publication || updatedPublication;
    updatedPublication = await refreshPlannedRelatedVideo({
      store,
      publication: updatedPublication,
      videoRow,
      channelProfile,
      asOf,
      planningContext: await getRelatedVideoPlanningContext(),
    });
    const scheduledRouteResult = await updatePublicationReviewMessage({
      runtimeConfig,
      store,
      publication: updatedPublication,
      videoRow,
      channelProfile,
      channelSelector,
    });
    updatedPublication = scheduledRouteResult?.publication || updatedPublication;
    // Answer Studio's "Made for kids" audience declaration BEFORE the
    // Studio automation runs — otherwise Save stays disabled for any
    // change we make (see refreshRelatedVideoAssignments for the same
    // guard on the manual-refresh path).
    let scheduleQuotaExhausted = false;
    if (String(updatedPublication?.external_id || '').trim()) {
      try {
        await ensureYoutubeAudienceDeclared({
          externalId: updatedPublication.external_id,
          madeForKids: false,
          clientConfig,
          refreshToken,
        });
      } catch (error) {
        if (error instanceof YoutubeApiQuotaExceededError || error?.code === 'quota_exceeded') {
          scheduleQuotaExhausted = true;
          process.stderr.write(`YouTube API quota exhausted for ${updatedPublication.external_id}; skipping Studio automation. Quota resets at midnight Pacific.\n`);
        } else {
          process.stderr.write(`ensureYoutubeAudienceDeclared failed for ${updatedPublication.external_id}: ${error.message}\n`);
        }
      }
    }
    if (scheduleQuotaExhausted) {
      // Skip Studio automation entirely — related_video plan stays as
      // written to metadata; a manual --refresh-related-videos after
      // quota resets will pick it up.
      results.push({
        publication_id: publication.id,
        action: 'schedule_update',
        external_id: publication.external_id,
        scheduled_for: scheduled.scheduledFor,
        workflow_state: updatedPublication?.metadata?.workflow_state || 'scheduled',
        social_target_reconciliation: additionalTargetReconciliation?.action || '',
        social_target_reconciliation_error: additionalTargetReconciliationError,
        related_video_capability_status: 'youtube_api_quota_exhausted',
        related_video_apply_status: 'skipped_quota',
      });
      continue;
    }
    const relatedVideoResult = await applyYoutubeRelatedVideoSelection({
      channelProfile,
      publication: updatedPublication,
      relatedVideo: updatedPublication?.metadata?.related_video || {},
      cwd: projectRoot,
      env: process.env,
      asOf,
    });
    updatedPublication = await store.updatePublication(publication.id, {
      metadata: {
        ...(updatedPublication?.metadata || publication.metadata || {}),
        related_video: buildRelatedVideoRuntimePatch(updatedPublication, relatedVideoResult, asOf),
      },
    }) || {
      ...updatedPublication,
      metadata: {
        ...(updatedPublication?.metadata || publication.metadata || {}),
        related_video: buildRelatedVideoRuntimePatch(updatedPublication, relatedVideoResult, asOf),
      },
    };
    await updatePublicationReviewMessage({
      runtimeConfig,
      store,
      publication: updatedPublication,
      videoRow,
      channelProfile,
      channelSelector,
    });
    results.push({
      publication_id: publication.id,
      action: 'schedule_update',
      external_id: publication.external_id,
      scheduled_for: scheduled.scheduledFor,
      workflow_state: updatedPublication?.metadata?.workflow_state || 'scheduled',
      social_target_reconciliation: additionalTargetReconciliation?.action || '',
      social_target_reconciliation_error: additionalTargetReconciliationError,
      related_video_selection_status: updatedPublication?.metadata?.related_video?.selection_status || '',
      related_video_target_publication_id: updatedPublication?.metadata?.related_video?.target_publication_id || '',
      related_video_capability_status: updatedPublication?.metadata?.related_video?.capability_status || '',
      related_video_apply_status: updatedPublication?.metadata?.related_video?.apply_status || '',
      ...mergeAutoCommentResult({}, autoCommentResult),
    });
    printInfo(`Scheduled publication ${publication.id} for ${scheduled.scheduledFor}`);
  }

  if (!dryRun) {
    await syncPokeQuizzQueueStatusMessage({
      runtimeConfig,
      store,
      channelProfile,
      channelSelector,
      asOf,
      publications: workItems.length === 0 ? effectivePublications : null,
    });
  }

  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

if (!process.argv.includes('--test') && process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
