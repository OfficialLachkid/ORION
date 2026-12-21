import { readFileSync } from 'node:fs';

export const ACTIVE_RUNTIME_EXCLUDED_STATUSES = 'published,withdrawn,deleted,failed,blocked';
export const RECONCILIATION_RUNTIME_STATUSES = 'published,withdrawn';

export const ACTIVE_RUNTIME_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'visibility',
  'title',
  'description',
  'hashtags',
  'disclosure',
  'preview_url',
  'public_url',
  'external_id',
  'scheduled_for',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'youtube_missing_external_id:metadata->>youtube_missing_external_id',
  'youtube_missing_public_url:metadata->>youtube_missing_public_url',
  'youtube_missing_first_observed_at:metadata->>youtube_missing_first_observed_at',
  'youtube_missing_last_observed_at:metadata->>youtube_missing_last_observed_at',
  'youtube_missing_observation_count:metadata->youtube_missing_observation_count',
  'youtube_missing_observation_state:metadata->>youtube_missing_observation_state',
  'youtube_missing_confirmed_at:metadata->>youtube_missing_confirmed_at',
  'review_home_thread_id:metadata->>review_home_thread_id',
  'review_thread_id:metadata->>review_thread_id',
  'review_message_id:metadata->>review_message_id',
  'publish_queue_thread_id:metadata->>publish_queue_thread_id',
  'publish_queue_message_id:metadata->>publish_queue_message_id',
  'publish_queue_moved_at:metadata->>publish_queue_moved_at',
].join(',');

export const RECONCILIATION_RUNTIME_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'visibility',
  'preview_url',
  'public_url',
  'external_id',
  'scheduled_for',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'youtube_auto_comment_status:metadata->youtube_auto_comment->>status',
  'youtube_auto_comment_reason:metadata->youtube_auto_comment->>reason',
  'youtube_auto_comment_attempt_count:metadata->youtube_auto_comment->attempt_count',
  'youtube_auto_comment_max_attempts:metadata->youtube_auto_comment->max_attempts',
  'youtube_auto_comment_variant_id:metadata->youtube_auto_comment->>variant_id',
  'youtube_auto_comment_text:metadata->youtube_auto_comment->>text',
  'youtube_auto_comment_comment_id:metadata->youtube_auto_comment->>comment_id',
  'youtube_auto_comment_comment_url:metadata->youtube_auto_comment->>comment_url',
  'youtube_auto_comment_posted_at:metadata->youtube_auto_comment->>posted_at',
  'youtube_auto_comment_last_attempted_at:metadata->youtube_auto_comment->>last_attempted_at',
  'youtube_auto_comment_last_error:metadata->youtube_auto_comment->>last_error',
  'youtube_auto_comment_pending_since:metadata->youtube_auto_comment->>pending_since',
  'youtube_auto_comment_updated_at:metadata->youtube_auto_comment->>updated_at',
  'youtube_auto_comment_template_id:metadata->youtube_auto_comment->>template_id',
  'youtube_auto_comment_channel_account_key:metadata->youtube_auto_comment->>channel_account_key',
  'youtube_auto_comment_video_id:metadata->youtube_auto_comment->>video_id',
  'youtube_auto_comment_enabled:metadata->youtube_auto_comment->enabled',
  'content_surface:metadata->>content_surface',
  'template_id:metadata->>template_id',
  'auto_comment_enabled:metadata->publication_policy->>auto_comment_enabled',
  'playlist_enabled:metadata->publication_policy->>playlist_enabled',
  'playlist_template_key:metadata->playlist_classification->>template_key',
  'playlist_template_title:metadata->playlist_classification->>template_title',
  'playlist_difficulty_key:metadata->playlist_classification->>difficulty_key',
  'playlist_signal_difficulty:metadata->video_signals->variant->>difficulty',
  'youtube_playlist_status:metadata->youtube_playlists->>status',
  'youtube_playlist_configuration_version:metadata->youtube_playlists->>configuration_version',
  'youtube_playlist_target_signature:metadata->youtube_playlists->>target_signature',
  'youtube_playlist_backfill_template_key:metadata->youtube_playlists->backfill_classification->>template_key',
  'youtube_playlist_backfill_template_title:metadata->youtube_playlists->backfill_classification->>template_title',
  'youtube_playlist_backfill_difficulty_key:metadata->youtube_playlists->backfill_classification->>difficulty_key',
  'youtube_missing_external_id:metadata->>youtube_missing_external_id',
  'youtube_missing_public_url:metadata->>youtube_missing_public_url',
  'youtube_missing_first_observed_at:metadata->>youtube_missing_first_observed_at',
  'youtube_missing_last_observed_at:metadata->>youtube_missing_last_observed_at',
  'youtube_missing_observation_count:metadata->youtube_missing_observation_count',
  'youtube_missing_observation_state:metadata->>youtube_missing_observation_state',
  'youtube_missing_confirmed_at:metadata->>youtube_missing_confirmed_at',
  'published_state_reconciled_at:metadata->>published_state_reconciled_at',
  'discord_review_payload_sha256:metadata->discord_review_sync->>payload_sha256',
  'discord_review_thread_id:metadata->discord_review_sync->>thread_id',
  'discord_review_message_id:metadata->discord_review_sync->>message_id',
  'discord_review_synced_at:metadata->discord_review_sync->>synced_at',
  'discord_review_verified_at:metadata->discord_review_sync->>verified_at',
].join(',');

export const POKE_QUIZZ_RUNTIME_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'preview_url',
  'public_url',
  'external_id',
  'scheduled_for',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'template_id:metadata->>template_id',
  'review_task_id:metadata->>review_task_id',
  'review_message_id:metadata->>review_message_id',
  'review_thread_id:metadata->>review_thread_id',
  'preview_render_path:metadata->>preview_render_path',
  'review_requested_at:metadata->>review_requested_at',
].join(',');

export const SOCIAL_RUNTIME_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'visibility',
  'title',
  'public_url',
  'external_id',
  'scheduled_for',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'next_status_poll_at:metadata->>next_status_poll_at',
  'source_publication_id:metadata->>source_publication_id',
  'source_instagram_publication_id:metadata->>source_instagram_publication_id',
  'source_lifecycle_action_required:metadata->source_lifecycle_action_required',
  'source_lifecycle_alert_status:metadata->>source_lifecycle_alert_status',
  'publication_failure_alert_required:metadata->publication_failure_alert_required',
  'publication_failure_alert_status:metadata->>publication_failure_alert_status',
  'publication_failure_alert_fingerprint:metadata->>publication_failure_alert_fingerprint',
  'instagram_auto_comment:metadata->instagram_auto_comment',
  'instagram_story:metadata->instagram_story',
  'buffer_create_uncertain:metadata->buffer_create_uncertain',
  'buffer_staging_public_url:metadata->>buffer_staging_public_url',
  'buffer_status:metadata->>buffer_status',
  'publisher_target:metadata->publisher_target',
  'tiktok_direct_post_approval:metadata->tiktok_direct_post_approval',
].join(',');

// Small enough to scan frequently. Complete metadata is fetched only after a
// row is selected for delivery, recovery, or alert handling.
export const SOCIAL_RUNTIME_CANDIDATE_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'external_id',
  'scheduled_for',
  'created_at',
  'workflow_state:metadata->>workflow_state',
  'next_status_poll_at:metadata->>next_status_poll_at',
  'source_publication_id:metadata->>source_publication_id',
  'source_lifecycle_action_required:metadata->source_lifecycle_action_required',
  'source_lifecycle_alert_status:metadata->>source_lifecycle_alert_status',
  'source_lifecycle_reason:metadata->>source_lifecycle_reason',
  'source_lifecycle_resolved_at:metadata->>source_lifecycle_resolved_at',
  'publication_failure_alert_required:metadata->publication_failure_alert_required',
  'publication_failure_alert_status:metadata->>publication_failure_alert_status',
  'publication_failure_alert_fingerprint:metadata->>publication_failure_alert_fingerprint',
  'instagram_auto_comment_status:metadata->instagram_auto_comment->>status',
  'buffer_create_uncertain:metadata->buffer_create_uncertain',
  'buffer_staging_public_url:metadata->>buffer_staging_public_url',
  'buffer_delivery_provider:metadata->publisher_target->>delivery_provider',
  'tiktok_delivery_provider:metadata->tiktok_direct_post_approval->>delivery_provider',
].join(',');

export const SOCIAL_LIFECYCLE_CANDIDATE_SELECT = [
  'id',
  'platform',
  'account_key',
  'status',
  'external_id',
  'scheduled_for',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'source_publication_id:metadata->>source_publication_id',
  'source_lifecycle_action_required:metadata->source_lifecycle_action_required',
  'source_lifecycle_alert_status:metadata->>source_lifecycle_alert_status',
  'source_lifecycle_reason:metadata->>source_lifecycle_reason',
  'source_lifecycle_resolved_at:metadata->>source_lifecycle_resolved_at',
].join(',');

export const SOCIAL_ALERT_CANDIDATE_SELECT = [
  'id',
  'platform',
  'account_key',
  'status',
  'created_at',
  'workflow_state:metadata->>workflow_state',
  'publication_failure_alert_required:metadata->publication_failure_alert_required',
  'publication_failure_alert_status:metadata->>publication_failure_alert_status',
  'publication_failure_alert_fingerprint:metadata->>publication_failure_alert_fingerprint',
].join(',');

export const SOCIAL_COMMENT_CANDIDATE_SELECT = [
  SOCIAL_LIFECYCLE_CANDIDATE_SELECT,
  'instagram_auto_comment_status:metadata->instagram_auto_comment->>status',
].join(',');

export const RELATED_VIDEO_RUNTIME_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'title',
  'hashtags',
  'public_url',
  'external_id',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'youtube_live_published_at:metadata->>youtube_live_published_at',
  'template_id:metadata->>template_id',
  'type_pair:metadata->type_pair',
  'selected_subjects:metadata->selected_subjects',
  'related_video:metadata->related_video',
].join(',');

export const SOCIAL_STAGING_PUBLICATION_SELECT = [
  'id',
  'buffer_staging_object_path:metadata->>buffer_staging_object_path',
  'buffer_staging_removed_at:metadata->>buffer_staging_removed_at',
  'instagram_staging_object_path:metadata->>instagram_staging_object_path',
  'instagram_staging_removed_at:metadata->>instagram_staging_removed_at',
  'instagram_story_staging_object_path:metadata->>instagram_story_staging_object_path',
  'instagram_story_staging_removed_at:metadata->>instagram_story_staging_removed_at',
].join(',');

export const SOCIAL_SOURCE_PUBLICATION_SELECT = [
  'id',
  'status',
  'scheduled_for',
  'workflow_state:metadata->>workflow_state',
].join(',');

const PROJECTED_METADATA_FIELDS = Object.freeze([
  'workflow_state',
  'template_id',
  'review_task_id',
  'review_message_id',
  'review_thread_id',
  'review_home_thread_id',
  'publish_queue_thread_id',
  'publish_queue_message_id',
  'publish_queue_moved_at',
  'preview_render_path',
  'review_requested_at',
  'next_status_poll_at',
  'source_publication_id',
  'source_instagram_publication_id',
  'source_instagram_media_id',
  'instagram_media_id',
  'source_lifecycle_action_required',
  'source_lifecycle_alert_status',
  'source_lifecycle_reason',
  'source_lifecycle_resolved_at',
  'publication_failure_alert_required',
  'publication_failure_alert_status',
  'publication_failure_alert_fingerprint',
  'instagram_auto_comment',
  'instagram_story',
  'buffer_create_uncertain',
  'buffer_staging_public_url',
  'buffer_staging_object_path',
  'buffer_staging_removed_at',
  'buffer_status',
  'publisher_target',
  'tiktok_direct_post_approval',
  'youtube_live_published_at',
  'type_pair',
  'selected_subjects',
  'related_video',
  'youtube_missing_external_id',
  'youtube_missing_public_url',
  'youtube_missing_first_observed_at',
  'youtube_missing_last_observed_at',
  'youtube_missing_observation_count',
  'youtube_missing_observation_state',
  'youtube_missing_confirmed_at',
  'published_state_reconciled_at',
  'instagram_staging_object_path',
  'instagram_staging_removed_at',
  'instagram_story_staging_object_path',
  'instagram_story_staging_removed_at',
]);

export function isReconciliationStatus(status = '') {
  return ['published', 'withdrawn'].includes(String(status || '').trim().toLowerCase());
}

export function normalizeRuntimePublication(publication = {}) {
  if (publication?._metadata_complete === false) return publication;
  if (publication?.metadata && !publication.workflow_state) return publication;

  const metadata = { ...(publication.metadata || {}) };
  for (const field of PROJECTED_METADATA_FIELDS) {
    if (publication[field] !== undefined && publication[field] !== null) {
      metadata[field] = publication[field];
    }
  }
  if (
    publication.youtube_auto_comment_status
    || publication.youtube_auto_comment_comment_id
    || publication.youtube_auto_comment_reason
    || publication.youtube_auto_comment_pending_since
  ) {
    metadata.youtube_auto_comment = {
      status: publication.youtube_auto_comment_status || '',
      reason: publication.youtube_auto_comment_reason || '',
      attempt_count: Number(publication.youtube_auto_comment_attempt_count || 0),
      max_attempts: Number(publication.youtube_auto_comment_max_attempts || 0),
      variant_id: publication.youtube_auto_comment_variant_id || '',
      text: publication.youtube_auto_comment_text || '',
      comment_id: publication.youtube_auto_comment_comment_id || '',
      comment_url: publication.youtube_auto_comment_comment_url || '',
      posted_at: publication.youtube_auto_comment_posted_at || '',
      last_attempted_at: publication.youtube_auto_comment_last_attempted_at || '',
      last_error: publication.youtube_auto_comment_last_error || '',
      pending_since: publication.youtube_auto_comment_pending_since || '',
      updated_at: publication.youtube_auto_comment_updated_at || '',
      template_id: publication.youtube_auto_comment_template_id || '',
      channel_account_key: publication.youtube_auto_comment_channel_account_key || '',
      video_id: publication.youtube_auto_comment_video_id || '',
      enabled: publication.youtube_auto_comment_enabled === true
        || String(publication.youtube_auto_comment_enabled || '').toLowerCase() === 'true',
    };
  }
  if (publication.auto_comment_enabled !== undefined && publication.auto_comment_enabled !== null) {
    metadata.publication_policy = {
      ...(metadata.publication_policy || {}),
      auto_comment_enabled: String(publication.auto_comment_enabled).toLowerCase() !== 'false',
    };
  }
  if (
    publication.discord_review_payload_sha256
    || publication.discord_review_thread_id
    || publication.discord_review_message_id
  ) {
    metadata.discord_review_sync = {
      payload_sha256: publication.discord_review_payload_sha256 || '',
      thread_id: publication.discord_review_thread_id || '',
      message_id: publication.discord_review_message_id || '',
      synced_at: publication.discord_review_synced_at || '',
      verified_at: publication.discord_review_verified_at || '',
    };
  }
  if (publication.instagram_auto_comment_status) {
    metadata.instagram_auto_comment = {
      ...(metadata.instagram_auto_comment || {}),
      status: publication.instagram_auto_comment_status,
    };
  }
  const deliveryProvider = publication.buffer_delivery_provider
    || publication.tiktok_delivery_provider;
  if (deliveryProvider) {
    metadata.publisher_target = {
      ...(metadata.publisher_target || {}),
      delivery_provider: deliveryProvider,
    };
  }
  if (publication.content_surface) metadata.content_surface = publication.content_surface;
  if (publication.template_id) metadata.template_id = publication.template_id;
  if (publication.playlist_enabled) {
    metadata.publication_policy = {
      ...(metadata.publication_policy || {}),
      playlist_enabled: String(publication.playlist_enabled).toLowerCase() !== 'false',
    };
  }
  if (publication.playlist_template_key) {
    metadata.playlist_classification = {
      template_key: publication.playlist_template_key,
      template_title: publication.playlist_template_title || '',
      difficulty_key: publication.playlist_difficulty_key || '',
    };
  }
  if (publication.playlist_signal_difficulty) {
    metadata.video_signals = {
      variant: { difficulty: publication.playlist_signal_difficulty },
    };
  }
  if (publication.youtube_playlist_status || publication.youtube_playlist_backfill_template_key) {
    metadata.youtube_playlists = {
      status: publication.youtube_playlist_status || '',
      configuration_version: publication.youtube_playlist_configuration_version || '',
      target_signature: publication.youtube_playlist_target_signature || '',
      ...(publication.youtube_playlist_backfill_template_key ? {
        backfill_classification: {
          template_key: publication.youtube_playlist_backfill_template_key,
          template_title: publication.youtube_playlist_backfill_template_title || '',
          difficulty_key: publication.youtube_playlist_backfill_difficulty_key || '',
        },
      } : {}),
    };
  }
  return {
    ...publication,
    metadata,
    _metadata_complete: Boolean(publication.metadata),
  };
}

export function loadPublicationSnapshot(snapshotPath = '') {
  const normalizedPath = String(snapshotPath || '').trim();
  if (!normalizedPath) return null;
  const parsed = JSON.parse(readFileSync(normalizedPath, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('Publication snapshot must contain a JSON array.');
  }
  return parsed.map(normalizeRuntimePublication);
}

export async function hydratePublication(store, publication) {
  if (!publication || publication._metadata_complete !== false) return publication;
  if (typeof store?.fetchPublicationById !== 'function') return publication;
  return await store.fetchPublicationById(publication.id) || publication;
}

export async function hydratePublications(store, publications = [], predicate = () => true) {
  const rows = Array.isArray(publications) ? publications : [];
  const ids = [...new Set(rows
    .filter((publication) => predicate(publication) && publication?._metadata_complete === false)
    .map((publication) => String(publication?.id || '').trim())
    .filter(Boolean))];
  if (ids.length === 0) return rows;

  if (typeof store?.fetchPublicationsByIds === 'function') {
    const hydratedRows = await store.fetchPublicationsByIds(ids, {
      queryClass: 'video_publications_hydrate_selected',
    });
    const hydratedById = new Map(
      (Array.isArray(hydratedRows) ? hydratedRows : [])
        .filter((publication) => publication?.id)
        .map((publication) => [String(publication.id), publication]),
    );
    return rows.map((publication) => hydratedById.get(String(publication?.id || '')) || publication);
  }

  return Promise.all(rows.map(async (publication) => (
    predicate(publication) ? hydratePublication(store, publication) : publication
  )));
}

export function needsFailureAlertHydration(publication = {}) {
  const metadata = publication.metadata || {};
  return publication._metadata_complete === false
    && metadata.publication_failure_alert_required === true
    && metadata.publication_failure_alert_status !== 'sent';
}

export function needsLifecycleAlertHydration(publication = {}) {
  const metadata = publication.metadata || {};
  return publication._metadata_complete === false
    && metadata.source_lifecycle_action_required === true
    && !['sent', 'resolved'].includes(String(metadata.source_lifecycle_alert_status || ''));
}
