import { readJsonFile, writeJsonFileAtomic } from '../../lib/atomic-json-file.mjs';

const DEFAULT_FULL_REFRESH_MS = 24 * 60 * 60 * 1000;
const DEFAULT_OVERLAP_MS = 5 * 60 * 1000;

function toTimestamp(value) {
  const timestamp = new Date(String(value || '')).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function normalizeRows(rows) {
  return Array.isArray(rows) ? rows.filter((row) => row?.id) : [];
}

export async function loadIncrementalRowCache(options = {}) {
  const asOf = String(options.asOf || new Date().toISOString());
  const asOfTimestamp = toTimestamp(asOf) ?? Date.now();
  const version = Number(options.version || 1);
  const scope = String(options.scope || '');
  const cached = await readJsonFile(options.cachePath, null);
  const refreshedAt = toTimestamp(cached?.refreshed_at);
  const syncedThrough = toTimestamp(cached?.synced_through);
  const needsFullRefresh = !cached
    || cached.version !== version
    || cached.scope !== scope
    || !Array.isArray(cached.rows)
    || refreshedAt === null
    || asOfTimestamp - refreshedAt >= Number(options.fullRefreshMs || DEFAULT_FULL_REFRESH_MS);
  const updatedAfter = !needsFullRefresh && syncedThrough !== null
    ? new Date(Math.max(0, syncedThrough - Number(options.overlapMs || DEFAULT_OVERLAP_MS))).toISOString()
    : '';

  const includeRow = typeof options.includeRow === 'function' ? options.includeRow : () => true;
  let fetchedRows;
  try {
    fetchedRows = normalizeRows(needsFullRefresh
      ? await options.fetchFull()
      : await options.fetchIncremental(updatedAfter));
  } catch (error) {
    if (options.allowStaleOnError === true && cached && Array.isArray(cached.rows)) {
      options.onStale?.(error);
      return {
        rows: normalizeRows(cached.rows).filter(includeRow),
        mode: 'stale',
        updatedAfter,
        fetchedCount: 0,
      };
    }
    throw error;
  }
  const rowsById = new Map(
    (needsFullRefresh ? [] : normalizeRows(cached.rows))
      .filter(includeRow)
      .map((row) => [row.id, row]),
  );
  for (const row of fetchedRows) {
    if (includeRow(row)) rowsById.set(row.id, row);
    else rowsById.delete(row.id);
  }
  const rows = [...rowsById.values()];
  try {
    await writeJsonFileAtomic(options.cachePath, {
      version,
      scope,
      refreshed_at: needsFullRefresh ? asOf : cached.refreshed_at,
      synced_through: asOf,
      rows,
    }, { pretty: false });
  } catch (error) {
    options.onCacheWriteError?.(error);
  }
  return {
    rows,
    mode: needsFullRefresh ? 'full' : 'incremental',
    updatedAfter,
    fetchedCount: fetchedRows.length,
  };
}

export const INCREMENTAL_ROW_CACHE_DEFAULTS = Object.freeze({
  fullRefreshMs: DEFAULT_FULL_REFRESH_MS,
  overlapMs: DEFAULT_OVERLAP_MS,
});
