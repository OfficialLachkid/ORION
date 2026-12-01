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

export async function buildVideoMetricsMap(store, publications = []) {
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

  const rows = await store.fetchAnalyticsSnapshotsByPublicationIds(publishedIds, {
    select: 'publication_id,captured_at,views',
  }).catch(() => []);

  const latestByPublicationId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const publicationId = String(row?.publication_id || '').trim();
    if (!publicationId) continue;
    const views = Number(row?.views);
    if (!Number.isFinite(views) || views < 0) continue;
    const capturedAt = latestCapturedAtMs(row);
    const prior = latestByPublicationId.get(publicationId);
    if (!prior || prior.capturedAtMs < capturedAt) {
      latestByPublicationId.set(publicationId, { views, capturedAtMs: capturedAt });
    }
  }

  const map = {};
  for (const [publicationId, metrics] of latestByPublicationId) {
    map[publicationId] = { views: metrics.views };
  }
  return map;
}
