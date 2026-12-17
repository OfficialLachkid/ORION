import { toVideoChannelRow } from './publication-channels.mjs';
import { createSupabaseApiHeaders } from '../../lib/supabase-api-headers.mjs';
import { recordSupabaseEgress } from '../../lib/supabase-egress-ledger.mjs';
import { getSharedSupabaseRequestPolicy } from '../../lib/supabase-request-policy.mjs';
import { basename, dirname, join } from 'node:path';
import { loadIncrementalRowCache } from './incremental-row-cache.mjs';

function valuesEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => valuesEqual(value, right[index]));
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key)
        && valuesEqual(left[key], right[key]));
  }
  return false;
}

export function publicationPatchChanges(currentPublication, patch) {
  if (!currentPublication || !patch || typeof patch !== 'object') return true;
  return Object.entries(patch).some(([key, value]) => !valuesEqual(currentPublication[key], value));
}

function retryAfterMs(response) {
  const rawValue = String(response?.headers?.get?.('retry-after') || '').trim();
  if (!rawValue) return 0;
  const seconds = Number(rawValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = new Date(rawValue).getTime();
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 0;
}

export class SupabasePublicationStore {
  constructor(options = {}) {
    this.supabaseUrl = options.supabaseUrl || '';
    this.apiKey = options.apiKey || '';
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.egressLedgerDir = options.egressLedgerDir || '';
    this.telemetryService = options.telemetryService || basename(process.argv[1] || 'product-video-runtime');
    this.requestTimeoutMs = Math.max(1_000, Number(options.requestTimeoutMs || 30_000));
    this.candidateCacheDir = String(options.candidateCacheDir || '').trim();
    this.requestPolicy = options.requestPolicy || getSharedSupabaseRequestPolicy(this.supabaseUrl || 'default', {
      maxConcurrency: options.maxConcurrency,
      maxReadAttempts: options.maxReadAttempts,
      waitTimeoutMs: options.waitTimeoutMs,
      failureThreshold: options.failureThreshold,
      cooldownMs: options.cooldownMs,
      stateDir: options.resourceStateDir || (this.egressLedgerDir
        ? join(dirname(this.egressLedgerDir), 'supabase-resource-guard')
        : ''),
    });
  }

  assertConfigured() {
    if (!this.supabaseUrl || !this.apiKey) {
      throw new Error('Supabase publication flow requires SUPABASE_URL and a backend API key.');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Supabase publication flow requires fetch support.');
    }
  }

  createHeaders(prefer = '') {
    return createSupabaseApiHeaders(this.apiKey, {
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    });
  }

  createUrl(table, params = {}) {
    const url = new URL(`/rest/v1/${table}`, this.supabaseUrl);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
    return url;
  }

  async request(table, options = {}) {
    this.assertConfigured();
    const method = String(options.method || 'GET').toUpperCase();
    const url = this.createUrl(table, options.params);
    return this.requestPolicy.run(async ({ attempt }) => {
      const startedAt = Date.now();
      let response;
      let text = '';
      let body = null;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: this.createHeaders(options.prefer),
          signal: options.signal || AbortSignal.timeout(this.requestTimeoutMs),
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
        text = response.status === 204 ? '' : await response.text();
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
        await recordSupabaseEgress({
          ledgerDir: this.egressLedgerDir,
          service: this.telemetryService,
          resource: table,
          queryClass: options.queryClass || `${table}_${method.toLowerCase()}`,
          method,
          response,
          responseText: text,
          body,
          durationMs: Date.now() - startedAt,
          attempt,
          outcome: response.ok ? 'success' : 'error',
          circuitState: this.requestPolicy.state().circuit_state,
        });
      } catch (error) {
        await recordSupabaseEgress({
          ledgerDir: this.egressLedgerDir,
          service: this.telemetryService,
          resource: table,
          queryClass: options.queryClass || `${table}_${method.toLowerCase()}`,
          method,
          response: null,
          responseText: '',
          body: null,
          durationMs: Date.now() - startedAt,
          attempt,
          outcome: 'network_error',
          errorCode: error?.code || error?.name || 'network_error',
          circuitState: this.requestPolicy.state().circuit_state,
        });
        throw error;
      }
      if (!response.ok) {
        const detail = text.slice(0, 600);
        const error = new Error(`Supabase ${table} request failed (${response.status}): ${detail}`);
        error.status = response.status;
        error.retryAfterMs = retryAfterMs(response);
        throw error;
      }
      return response.status === 204 ? null : body;
    }, {
      method,
      retrySafe: options.retrySafe === true,
      circuitEligible: options.backgroundRead === true,
      onRetry: options.onRetry,
    });
  }

  async upsert(table, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    return this.request(table, {
      method: 'POST',
      params: { on_conflict: 'id' },
      prefer: 'resolution=merge-duplicates,return=representation',
      body: rows,
    });
  }

  async upsertChannelProfile(channelProfile) {
    const [row] = await this.upsert('video_channels', [toVideoChannelRow(channelProfile)]);
    return row || null;
  }

  async upsertVideo(videoRow) {
    const [row] = await this.upsert('videos', [videoRow]);
    return row || null;
  }

  async upsertPublication(publicationRow) {
    const [row] = await this.upsert('video_publications', [publicationRow]);
    return row || null;
  }

  async fetchVideoById(id) {
    const rows = await this.request('videos', {
      params: {
        select: '*',
        id: `eq.${id}`,
      },
    });
    return rows?.[0] || null;
  }

  async fetchVideosByIds(ids = [], options = {}) {
    const normalizedIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((value) => String(value || '').trim())
        .filter(Boolean),
    )];
    if (normalizedIds.length === 0) {
      return [];
    }

    return this.request('videos', {
      params: {
        select: options.select || '*',
        id: `in.(${normalizedIds.map((value) => `"${value}"`).join(',')})`,
      },
    });
  }

  async fetchPublicationById(id) {
    const rows = await this.request('video_publications', {
      params: {
        select: '*',
        id: `eq.${id}`,
      },
    });
    return rows?.[0] || null;
  }

  async fetchPublicationsByIds(ids = [], options = {}) {
    const normalizedIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((value) => String(value || '').trim())
        .filter(Boolean),
    )];
    if (normalizedIds.length === 0) return [];
    const chunkSize = Math.max(1, Number(options.chunkSize) || 100);
    const rows = [];
    for (let offset = 0; offset < normalizedIds.length; offset += chunkSize) {
      const chunk = normalizedIds.slice(offset, offset + chunkSize);
      rows.push(...await this.request('video_publications', {
        params: {
          select: options.select || '*',
          id: `in.(${chunk.map((value) => `"${value}"`).join(',')})`,
        },
        queryClass: options.queryClass || 'video_publications_by_ids',
      }));
    }
    return rows;
  }

  async fetchPublicationsByChannel({
    platform,
    accountKey,
    order = 'created_at.asc',
    limit = null,
    select = '*',
    status = '',
    queryClass = '',
    publishedAfter = '',
    updatedAfter = '',
    backgroundRead = false,
  }) {
    return this.request('video_publications', {
      params: {
        select,
        platform: `eq.${platform}`,
        account_key: `eq.${accountKey}`,
        status,
        published_at: publishedAfter ? `gte.${publishedAfter}` : '',
        updated_at: updatedAfter ? `gte.${updatedAfter}` : '',
        order,
        limit,
      },
      queryClass: queryClass || 'video_publications_by_channel',
      backgroundRead,
    });
  }

  async fetchPublicationsByPlatform({
    platform,
    order = 'created_at.asc',
    limit = null,
    select = '*',
    status = '',
    queryClass = '',
  }) {
    return this.request('video_publications', {
      params: {
        select,
        platform: `eq.${platform}`,
        status,
        order,
        limit,
      },
      queryClass: queryClass || 'video_publications_by_platform',
    });
  }

  async fetchSocialPublicationCandidates({
    platform,
    accountKey = '',
    select = '*',
    lifecycleSelect = select,
    alertSelect = select,
    commentSelect = select,
    includePublishedComments = false,
  }) {
    const baseParams = {
      select,
      platform: `eq.${platform}`,
      account_key: accountKey ? `eq.${accountKey}` : '',
      order: 'scheduled_for.asc.nullsfirst,created_at.asc',
    };
    const query = (queryClass, params, requestOptions = {}) => this.request('video_publications', {
      params: { ...baseParams, ...params },
      queryClass,
      backgroundRead: requestOptions.backgroundRead === true,
    });
    const deliveredLifecycleParams = {
      select: lifecycleSelect,
      status: 'in.(published,withdrawn,deleted,failed,blocked)',
      external_id: 'not.is.null',
      'metadata->>source_publication_id': 'not.is.null',
    };
    let deliveredLifecycleRowsPromise;
    if (this.candidateCacheDir) {
      const cacheKey = `${platform}--${accountKey || 'all'}`.replace(/[^a-z0-9._-]+/giu, '_');
      deliveredLifecycleRowsPromise = loadIncrementalRowCache({
        cachePath: join(this.candidateCacheDir, `${cacheKey}.json`),
        scope: JSON.stringify({ platform, accountKey, select: lifecycleSelect }),
        allowStaleOnError: true,
        includeRow: (row) => (
          ['published', 'withdrawn', 'deleted', 'failed', 'blocked'].includes(String(row?.status || '').toLowerCase())
          && Boolean(row?.external_id)
          && Boolean(row?.source_publication_id)
        ),
        fetchFull: () => query(
          'social_publication_delivered_lifecycle_candidates_full',
          deliveredLifecycleParams,
          { backgroundRead: true },
        ),
        fetchIncremental: (updatedAfter) => query(
          'social_publication_delivered_lifecycle_candidates_incremental',
          { select: lifecycleSelect, updated_at: `gte.${updatedAfter}` },
          { backgroundRead: true },
        ),
      }).then((result) => result.rows);
    } else {
      deliveredLifecycleRowsPromise = query(
        'social_publication_delivered_lifecycle_candidates',
        deliveredLifecycleParams,
        { backgroundRead: true },
      );
    }
    const requests = [
      query('social_publication_active_candidates', {
        status: 'not.in.(published,withdrawn,deleted,failed,blocked)',
      }),
      // Delivered rows remain lifecycle candidates because cancelling their
      // source later can require a manual remote-removal alert. A rebuildable
      // incremental cache avoids reloading the same terminal history.
      deliveredLifecycleRowsPromise,
      query('social_publication_failure_alert_candidates', {
        select: alertSelect,
        'metadata->publication_failure_alert_required': 'eq.true',
      }),
      query('social_publication_lifecycle_alert_candidates', {
        select: lifecycleSelect,
        'metadata->source_lifecycle_action_required': 'eq.true',
      }),
    ];
    if (includePublishedComments) {
      requests.push(query('social_publication_comment_candidates', {
        select: commentSelect,
        status: 'eq.published',
        'metadata->instagram_auto_comment->>status': 'in.(pending,posting,uncertain)',
      }));
    }

    const rows = (await Promise.all(requests)).flat();
    const uniqueRows = new Map();
    for (const row of rows) {
      if (!row?.id) continue;
      uniqueRows.set(row.id, { ...(uniqueRows.get(row.id) || {}), ...row });
    }
    return [...uniqueRows.values()].sort((left, right) => {
      const leftScheduled = left?.scheduled_for ? new Date(left.scheduled_for).getTime() : -Infinity;
      const rightScheduled = right?.scheduled_for ? new Date(right.scheduled_for).getTime() : -Infinity;
      if (leftScheduled !== rightScheduled) return leftScheduled - rightScheduled;
      return new Date(left?.created_at || 0).getTime() - new Date(right?.created_at || 0).getTime();
    });
  }

  async updatePublication(id, patch, options = {}) {
    if (options.currentPublication && !publicationPatchChanges(options.currentPublication, patch)) {
      return options.currentPublication;
    }
    const returnRepresentation = options.returnRepresentation !== false;
    const rows = await this.request('video_publications', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        select: returnRepresentation ? (options.select || '*') : '',
      },
      prefer: `return=${returnRepresentation ? 'representation' : 'minimal'}`,
      body: patch,
      queryClass: options.queryClass || 'video_publication_update',
    });
    if (returnRepresentation) return rows?.[0] || null;
    return options.currentPublication ? { ...options.currentPublication, ...patch } : null;
  }

  async decideClippingPreview({
    id,
    externalId,
    reviewManifestSha256,
    patch,
  }) {
    const rows = await this.request('video_publications', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        external_id: `eq.${externalId}`,
        'metadata->>workflow_state': 'eq.preview_ready',
        'metadata->clipping_review->>manifest_sha256': `eq.${reviewManifestSha256}`,
        select: '*',
      },
      prefer: 'return=representation',
      body: patch,
      queryClass: 'clipping_preview_exact_decision',
    });
    return rows?.[0] || null;
  }

  async decideClippingPublishSubmit({
    id,
    externalId,
    approvalManifestSha256,
    patch,
  }) {
    const rows = await this.request('video_publications', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        external_id: `eq.${externalId}`,
        'metadata->>workflow_state': 'eq.preview_ready',
        'metadata->clipping_publish_submit->>manifest_sha256': `eq.${approvalManifestSha256}`,
        select: '*',
      },
      prefer: 'return=representation',
      body: patch,
      queryClass: 'clipping_publish_submit_exact_decision',
    });
    return rows?.[0] || null;
  }

  async claimPublicationForUpload(id, patch) {
    const rows = await this.request('video_publications', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        status: 'in.(queued,scheduled)',
        external_id: 'is.null',
        select: '*',
      },
      prefer: 'return=representation',
      body: patch,
    });
    return rows?.[0] || null;
  }

  async fetchPublishedPublicationsByChannel({
    platform,
    accountKey,
    order = 'published_at.desc',
    limit = null,
    select = '*',
    updatedAfter = '',
    queryClass = 'published_publications_by_channel',
    backgroundRead = false,
  }) {
    return this.request('video_publications', {
      params: {
        select,
        platform: `eq.${platform}`,
        account_key: `eq.${accountKey}`,
        status: 'eq.published',
        updated_at: updatedAfter ? `gte.${updatedAfter}` : '',
        order,
        limit,
      },
      queryClass,
      backgroundRead,
    });
  }

  async fetchYoutubePlaylistBackfillCandidates({ accountKey, limit = 10, cursor = null }) {
    const publishedAt = String(cursor?.published_at || '').trim();
    const publicationId = String(cursor?.publication_id || '').trim();
    const cursorFilter = publishedAt && publicationId
      ? `(published_at.lt.${publishedAt},and(published_at.eq.${publishedAt},id.lt.${publicationId}))`
      : '';
    return this.request('video_publications', {
      params: {
        select: [
          'id',
          'account_key',
          'platform',
          'status',
          'external_id',
          'visibility',
          'published_at',
          'content_surface:metadata->>content_surface',
          'playlist_enabled:metadata->publication_policy->>playlist_enabled',
          'template_id:metadata->>template_id',
          'playlist_template_key:metadata->playlist_classification->>template_key',
          'playlist_template_title:metadata->playlist_classification->>template_title',
          'playlist_difficulty_key:metadata->playlist_classification->>difficulty_key',
          'video_difficulty:metadata->video_signals->variant->>difficulty',
          'youtube_playlist_status:metadata->youtube_playlists->>status',
          'youtube_playlist_configuration_version:metadata->youtube_playlists->>configuration_version',
          'youtube_playlist_target_signature:metadata->youtube_playlists->>target_signature',
          'backfill_template_key:metadata->youtube_playlists->backfill_classification->>template_key',
          'backfill_template_title:metadata->youtube_playlists->backfill_classification->>template_title',
          'backfill_difficulty_key:metadata->youtube_playlists->backfill_classification->>difficulty_key',
        ].join(','),
        platform: 'eq.youtube_shorts',
        account_key: `eq.${accountKey}`,
        status: 'eq.published',
        visibility: 'eq.public',
        external_id: 'not.is.null',
        order: 'published_at.desc,id.desc',
        or: cursorFilter,
        limit,
      },
      queryClass: 'youtube_playlist_backfill_candidates',
    });
  }

  async verifyYoutubePlaylistAutomationSchema() {
    await Promise.all([
      this.request('youtube_playlist_registry', {
        params: { select: 'id', limit: 1 },
        queryClass: 'youtube_playlist_schema_preflight',
      }),
      this.request('youtube_playlist_assignments', {
        params: { select: 'id', limit: 1 },
        queryClass: 'youtube_playlist_schema_preflight',
      }),
    ]);
  }

  async setYoutubePlaylistBackfillClassification(publicationId, classification, receipt) {
    await this.setYoutubePlaylistSummary(publicationId, {
      status: 'pending',
      backfill_classification: classification,
      backfill_receipt: receipt,
    });
  }

  async ensureYoutubePlaylistAssignments(rows = []) {
    if (!Array.isArray(rows) || rows.length === 0) return;
    await this.request('youtube_playlist_assignments', {
      method: 'POST',
      params: { on_conflict: 'publication_id,playlist_key' },
      prefer: 'resolution=ignore-duplicates,return=minimal',
      body: rows,
    });
  }

  async fetchYoutubePlaylistAssignments(publicationId) {
    return this.request('youtube_playlist_assignments', {
      params: {
        select: 'id,publication_id,account_key,playlist_key,youtube_playlist_id,youtube_playlist_item_id,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error,verified_at',
        publication_id: `eq.${publicationId}`,
        order: 'created_at.asc',
        limit: 10,
      },
    });
  }

  async claimYoutubePlaylistAssignment(id, patch) {
    const rows = await this.request('youtube_playlist_assignments', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        status: 'in.(pending,retry)',
        select: 'id,publication_id,account_key,playlist_key,youtube_playlist_id,youtube_playlist_item_id,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error,verified_at',
      },
      prefer: 'return=representation',
      body: patch,
    });
    return rows?.[0] || null;
  }

  async updateYoutubePlaylistAssignment(id, patch) {
    const rows = await this.request('youtube_playlist_assignments', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        select: 'id,publication_id,account_key,playlist_key,youtube_playlist_id,youtube_playlist_item_id,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error,verified_at',
      },
      prefer: 'return=representation',
      body: patch,
    });
    return rows?.[0] || null;
  }

  async ensureYoutubePlaylistRegistryEntry(row) {
    await this.request('youtube_playlist_registry', {
      method: 'POST',
      params: { on_conflict: 'account_key,playlist_key' },
      prefer: 'resolution=ignore-duplicates,return=minimal',
      body: [row],
    });
  }

  async fetchYoutubePlaylistRegistryEntry(accountKey, playlistKey) {
    const rows = await this.request('youtube_playlist_registry', {
      params: {
        select: 'id,account_key,playlist_key,youtube_playlist_id,title,description,privacy,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error',
        account_key: `eq.${accountKey}`,
        playlist_key: `eq.${playlistKey}`,
        limit: 1,
      },
    });
    return rows?.[0] || null;
  }

  async fetchYoutubePlaylistRegistryEntries(accountKey, limit = 100) {
    return this.request('youtube_playlist_registry', {
      params: {
        select: 'id,account_key,playlist_key,youtube_playlist_id,title,description,privacy,configuration_version,status,last_error',
        account_key: `eq.${accountKey}`,
        order: 'created_at.asc',
        limit,
      },
      queryClass: 'youtube_playlist_registry_reconciliation',
    });
  }

  async claimYoutubePlaylistRegistryEntry(id, patch) {
    const rows = await this.request('youtube_playlist_registry', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        status: 'in.(pending,retry)',
        select: 'id,account_key,playlist_key,youtube_playlist_id,title,description,privacy,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error',
      },
      prefer: 'return=representation',
      body: patch,
    });
    return rows?.[0] || null;
  }

  async updateYoutubePlaylistRegistryEntry(id, patch) {
    const rows = await this.request('youtube_playlist_registry', {
      method: 'PATCH',
      params: {
        id: `eq.${id}`,
        select: 'id,account_key,playlist_key,youtube_playlist_id,title,description,privacy,configuration_version,status,claim_token,claimed_at,attempt_count,next_retry_at,last_error',
      },
      prefer: 'return=representation',
      body: patch,
    });
    return rows?.[0] || null;
  }

  async setYoutubePlaylistSummary(publicationId, summary) {
    await this.request('rpc/set_youtube_playlist_summary', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        p_publication_id: publicationId,
        p_summary: summary,
      },
    });
  }

  async upsertVideoAnalyticsSnapshots(snapshotRows, options = {}) {
    const normalizedRows = Array.isArray(snapshotRows) ? snapshotRows.filter(Boolean) : [];
    if (normalizedRows.length === 0) return [];
    const returnRepresentation = options.returnRepresentation !== false;
    const chunkSize = Math.max(1, Number(options.chunkSize || 50));
    const savedRows = [];
    for (let offset = 0; offset < normalizedRows.length; offset += chunkSize) {
      const rows = await this.request('video_analytics', {
        method: 'POST',
        params: {
          on_conflict: 'publication_id,captured_at',
        },
        prefer: `resolution=merge-duplicates,return=${returnRepresentation ? 'representation' : 'minimal'}`,
        body: normalizedRows.slice(offset, offset + chunkSize),
        queryClass: options.queryClass || 'video_analytics_snapshot_upsert',
        retrySafe: options.retrySafe === true,
      });
      if (Array.isArray(rows)) savedRows.push(...rows);
    }
    return savedRows;
  }

  async upsertVideoAnalyticsSnapshot(snapshotRow, options = {}) {
    const rows = await this.upsertVideoAnalyticsSnapshots([snapshotRow], options);
    return rows?.[0] || null;
  }

  async fetchLatestAnalyticsSnapshot(publicationId) {
    const rows = await this.request('video_analytics', {
      params: {
        select: '*',
        publication_id: `eq.${publicationId}`,
        order: 'captured_at.desc',
        limit: 1,
      },
    });
    return rows?.[0] || null;
  }

  async fetchAnalyticsSnapshotsByPublicationIds(publicationIds = [], options = {}) {
    const ids = [...new Set(
      (Array.isArray(publicationIds) ? publicationIds : [])
        .map((value) => String(value || '').trim())
        .filter(Boolean),
    )];
    if (ids.length === 0) {
      return [];
    }

    return this.request('video_analytics', {
      params: {
        select: options.select || '*',
        publication_id: `in.(${ids.map((value) => `"${value}"`).join(',')})`,
        captured_at: options.capturedAfter ? `gte.${options.capturedAfter}` : null,
        order: options.order || 'captured_at.desc',
        limit: options.limit || null,
      },
    });
  }
}
