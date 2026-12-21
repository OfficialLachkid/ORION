import { readJsonFile, writeJsonFileAtomic } from '../../../lib/atomic-json-file.mjs';

const CACHE_VERSION = 1;
const CACHE_FULL_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_OVERLAP_MS = 5 * 60 * 1000;

// Batch-fetch the latest analytics snapshot per publication and shape
// it into the compact `videoMetrics` map that planRelatedVideoSelection
// consumes for its performance-tier boost. Graceful on the first run
// of any channel: when no snapshots exist yet, the returned map is
// empty and the selector falls back to topic-similarity + age-decay
// scoring without raising. Takes publications (not just ids) so it
// can skip non-published rows that could never have views anyway.

function latestCapturedAtMs(row) {
  const parsed = new Date(row?.captured_at || 0).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

export async function buildVideoMetricsMap(store, publications = [], options = {}) {
  const publishedIds = [...new Set(
    (Array.isArray(publications) ? publications : [])
      .filter((publication) => {
        const status = String(publication?.status || '').trim().toLowerCase();
        const workflow = String(publication?.metadata?.workflow_state || '').trim().toLowerCase();
        return status === 'published' || workflow === 'published';
      })
      .map((publication) => String(publication?.id || '').trim())
      .filter(Boolean),
  )];
  if (publishedIds.length === 0 || typeof store?.fetchAnalyticsSnapshotsByPublicationIds !== 'function') {
    return {};
  }

  // `video_analytics` has columns publication_id, captured_at, metrics,
  // raw_payload — `views` is a jsonb key inside metrics, not a column.
  // The previous select ('publication_id,captured_at,views') logged a
  // Supabase 42703 undefined_column every call. The .catch() swallowed
  // it for the caller, but the server-side error ran 24h/day on every
  // poke-quizz publication review and may have contributed to the
  // 2026-12-16 Supabase disk I/O warnings.
  const asOf = String(options.asOf || new Date().toISOString());
  const asOfMs = new Date(asOf).getTime();
  const cachePath = String(options.cachePath || '').trim();
  const scope = String(options.scope || '');
  const cached = cachePath ? await readJsonFile(cachePath, null) : null;
  const cachedRows = Array.isArray(cached?.rows) ? cached.rows : [];
  const cachedByPublicationId = new Map(
    cachedRows
      .filter((row) => row?.publication_id)
      .map((row) => [String(row.publication_id), row]),
  );
  const refreshedAtMs = new Date(cached?.refreshed_at || 0).getTime();
  const cacheValid = cachePath
    && cached?.version === CACHE_VERSION
    && cached?.scope === scope
    && Number.isFinite(refreshedAtMs)
    && asOfMs - refreshedAtMs < CACHE_FULL_REFRESH_MS;
  const missingIds = cacheValid
    ? publishedIds.filter((id) => !cachedByPublicationId.has(id))
    : publishedIds;
  const cachedIds = cacheValid
    ? publishedIds.filter((id) => cachedByPublicationId.has(id))
    : [];
  const syncedThroughMs = new Date(cached?.synced_through || 0).getTime();
  const capturedAfter = cacheValid && Number.isFinite(syncedThroughMs)
    ? new Date(Math.max(0, syncedThroughMs - CACHE_OVERLAP_MS)).toISOString()
    : '';

  let rows = [];
  try {
    const [missingRows, incrementalRows] = await Promise.all([
      missingIds.length > 0
        ? store.fetchAnalyticsSnapshotsByPublicationIds(missingIds, {
          select: 'publication_id,captured_at,metrics',
        })
        : [],
      cachedIds.length > 0
        ? store.fetchAnalyticsSnapshotsByPublicationIds(cachedIds, {
          select: 'publication_id,captured_at,metrics',
          capturedAfter,
        })
        : [],
    ]);
    rows = [...missingRows, ...incrementalRows];
  } catch {
    rows = [];
  }

  const latestByPublicationId = new Map(
    (cacheValid ? cachedRows : [])
      .filter((row) => publishedIds.includes(String(row?.publication_id || '')))
      .map((row) => [String(row.publication_id), {
        views: Number(row?.metrics?.views),
        capturedAtMs: latestCapturedAtMs(row),
      }]),
  );
  for (const row of Array.isArray(rows) ? rows : []) {
    const publicationId = String(row?.publication_id || '').trim();
    if (!publicationId) continue;
    // Tolerate both the new metrics.views path and the legacy flat
    // row.views shape in case any caller or test still emits the old
    // shape. Reject only non-numeric / negative values.
    const rawViews = row?.metrics?.views ?? row?.views;
    const views = Number(rawViews);
    if (!Number.isFinite(views) || views < 0) continue;
    const capturedAt = latestCapturedAtMs(row);
    const prior = latestByPublicationId.get(publicationId);
    if (!prior || prior.capturedAtMs < capturedAt) {
      latestByPublicationId.set(publicationId, { views, capturedAtMs: capturedAt });
    }
  }

  const map = {};
  for (const [publicationId, metrics] of latestByPublicationId) {
    if (Number.isFinite(metrics.views) && metrics.views >= 0) {
      map[publicationId] = { views: metrics.views };
    }
  }
  if (cachePath) {
    try {
      await writeJsonFileAtomic(cachePath, {
        version: CACHE_VERSION,
        scope,
        refreshed_at: cacheValid ? cached.refreshed_at : asOf,
        synced_through: asOf,
        rows: [...latestByPublicationId.entries()].map(([publicationId, metrics]) => ({
          publication_id: publicationId,
          captured_at: metrics.capturedAtMs > 0
            ? new Date(metrics.capturedAtMs).toISOString()
            : '',
          metrics: { views: metrics.views },
        })),
      }, { pretty: false });
    } catch (error) {
      options.onCacheWriteError?.(error);
    }
  }
  return map;
}
