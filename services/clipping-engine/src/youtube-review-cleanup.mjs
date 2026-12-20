import {
  deleteYoutubeVideo,
  fetchYoutubeVideoStatus,
  loadYoutubeClientCredentials,
} from '../../product-video-agent/src/youtube-publication-executor.mjs';
import { findPublicationChannelProfile } from '../../product-video-agent/src/publication-channels.mjs';

const CLEANUP_SCHEMA = 'orion-clipping-review-transport-cleanup.v1';

function normalize(value) {
  return String(value || '').trim();
}

function mergeMetadata(publication, patch) {
  return { ...(publication?.metadata || {}), ...patch };
}

function matchingCleanupState(publication, cleanup) {
  const state = publication?.metadata?.clipping_review_transport_cleanup || {};
  return state.schema === CLEANUP_SCHEMA
    && state.youtube_video_id === cleanup.youtube_video_id
    && state.publication_id === cleanup.publication_id
    ? state
    : null;
}

export class YoutubeReviewCleanupError extends Error {
  constructor(message, receipt = {}) {
    super(message);
    this.name = 'YoutubeReviewCleanupError';
    this.receipt = receipt;
  }
}

export async function cleanupYoutubeReviewTransportAfterSubmission({
  cleanup,
  runtimeConfig,
  publicationProfiles,
  projectRoot = process.cwd(),
  publicationStore,
  now = new Date(),
  dependencies = {},
} = {}) {
  if (!cleanup?.enabled) return { status: 'not_requested' };
  if (cleanup.trigger !== 'after_destination_publication_and_submission_verified') {
    throw new YoutubeReviewCleanupError('YouTube review cleanup has an unsupported trigger.');
  }
  const deps = {
    loadCredentials: loadYoutubeClientCredentials,
    fetchYoutube: fetchYoutubeVideoStatus,
    deleteYoutube: deleteYoutubeVideo,
    ...dependencies,
  };
  let preview = await publicationStore.fetchPublicationById(cleanup.publication_id);
  if (!preview) throw new YoutubeReviewCleanupError('The exact YouTube review publication no longer exists.');

  const previous = matchingCleanupState(preview, cleanup);
  if (previous?.state === 'deleted_and_verified') {
    return { status: 'deleted_and_verified', receipt: previous, reconciled: true };
  }
  if (normalize(preview.account_key) !== cleanup.account_key) {
    throw new YoutubeReviewCleanupError('YouTube review cleanup account binding changed.');
  }
  if (preview.external_id && normalize(preview.external_id) !== cleanup.youtube_video_id) {
    throw new YoutubeReviewCleanupError('YouTube review cleanup video binding changed.');
  }
  if (!preview.external_id && !previous) {
    throw new YoutubeReviewCleanupError('YouTube review video is missing without a recorded cleanup intent.');
  }

  const profile = findPublicationChannelProfile(publicationProfiles || [], cleanup.account_key);
  const credentialEnv = normalize(profile?.youtube?.oauth_refresh_token_env);
  const refreshToken = credentialEnv ? runtimeConfig?.env?.[credentialEnv] : '';
  if (!refreshToken) {
    throw new YoutubeReviewCleanupError(`Missing refresh token env value: ${credentialEnv || 'unknown'}`);
  }
  const clientConfig = await deps.loadCredentials(
    profile.youtube.oauth_client_secret_path,
    projectRoot,
  );
  const intentAt = previous?.intent_at || now.toISOString();
  const intent = {
    schema: CLEANUP_SCHEMA,
    state: 'intent_recorded',
    trigger: cleanup.trigger,
    publication_id: cleanup.publication_id,
    account_key: cleanup.account_key,
    youtube_video_id: cleanup.youtube_video_id,
    preview_url: cleanup.preview_url,
    intent_at: intentAt,
    retry_without_reconciliation: false,
  };
  if (!previous) {
    preview = await publicationStore.updatePublication(preview.id, {
      metadata: mergeMetadata(preview, { clipping_review_transport_cleanup: intent }),
    }) || { ...preview, metadata: mergeMetadata(preview, { clipping_review_transport_cleanup: intent }) };
  }

  let readback = await deps.fetchYoutube({
    externalId: cleanup.youtube_video_id,
    clientConfig,
    refreshToken,
  });
  let reconciledAfterDeleteError = false;
  if (readback?.found) {
    if (readback.privacyStatus !== 'unlisted') {
      throw new YoutubeReviewCleanupError(
        `YouTube review cleanup refused ${readback.privacyStatus || 'unknown'} visibility.`,
        intent,
      );
    }
    try {
      await deps.deleteYoutube({
        externalId: cleanup.youtube_video_id,
        clientConfig,
        refreshToken,
        channelKey: cleanup.account_key,
      });
    } catch (error) {
      readback = await deps.fetchYoutube({
        externalId: cleanup.youtube_video_id,
        clientConfig,
        refreshToken,
      });
      if (readback?.found) {
        throw new YoutubeReviewCleanupError(
          `YouTube review cleanup failed and the video still exists: ${error?.message || error}`,
          intent,
        );
      }
      reconciledAfterDeleteError = true;
    }
    if (!reconciledAfterDeleteError) {
      readback = await deps.fetchYoutube({
        externalId: cleanup.youtube_video_id,
        clientConfig,
        refreshToken,
      });
      if (readback?.found) {
        throw new YoutubeReviewCleanupError('YouTube delete returned success but readback still finds the video.', intent);
      }
    }
  } else if (!previous) {
    throw new YoutubeReviewCleanupError('YouTube review video disappeared before cleanup intent could be reconciled.', intent);
  }

  const receipt = {
    ...intent,
    state: 'deleted_and_verified',
    deleted_at: now.toISOString(),
    verified_absent_at: now.toISOString(),
    reconciled_after_delete_error: reconciledAfterDeleteError,
  };
  const metadata = mergeMetadata(preview, {
    workflow_state: 'review_transport_deleted',
    clipping_review_transport_cleanup: receipt,
    deleted_preview_url: cleanup.preview_url,
    deleted_preview_external_id: cleanup.youtube_video_id,
    deleted_preview_deleted_at: receipt.deleted_at,
  });
  await publicationStore.updatePublication(preview.id, {
    status: 'deleted',
    visibility: 'private',
    scheduled_for: null,
    public_url: null,
    external_id: null,
    metadata,
  });
  return { status: 'deleted_and_verified', receipt, reconciled: Boolean(previous) };
}
