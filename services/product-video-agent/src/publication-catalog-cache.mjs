import { dirname, join, resolve } from 'node:path';
import { readJsonFile, writeJsonFileAtomic } from '../../lib/atomic-json-file.mjs';
import { loadIncrementalRowCache } from './incremental-row-cache.mjs';

const CACHE_VERSION = 1;
const FULL_REFRESH_MS = 24 * 60 * 60 * 1000;

function safeName(value) {
  return String(value || '').replace(/[^a-z0-9._-]+/giu, '_');
}

function toTimestamp(value) {
  const timestamp = new Date(String(value || '')).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function resolveProductVideoCacheRoot(runtimeConfig, projectRoot, fallback = 'data/runtime/product-video-agent/cache') {
  const ledgerDir = String(runtimeConfig?.runtimePaths?.supabaseEgressLedgerDir || '').trim();
  if (ledgerDir) return join(dirname(ledgerDir), 'product-video-cache');
  return resolve(projectRoot, fallback);
}

export function publicationCatalogCachePath(cacheRoot, purpose, platform, accountKey) {
  return join(cacheRoot, safeName(purpose), `${safeName(platform)}--${safeName(accountKey)}.json`);
}

export async function loadCachedChannelPublications(options = {}) {
  const includeRow = options.includeRow || (() => true);
  const common = {
    platform: options.platform,
    accountKey: options.accountKey,
    select: options.select,
    order: options.order || 'created_at.asc',
    backgroundRead: true,
  };
  return loadIncrementalRowCache({
    cachePath: options.cachePath,
    scope: JSON.stringify({
      platform: options.platform,
      accountKey: options.accountKey,
      select: options.select,
      purpose: options.purpose || '',
    }),
    asOf: options.asOf,
    fullRefreshMs: options.fullRefreshMs,
    allowStaleOnError: true,
    includeRow,
    onStale: options.onStale,
    onCacheWriteError: options.onCacheWriteError,
    fetchFull: () => options.store.fetchPublicationsByChannel({
      ...common,
      status: options.fullStatus || '',
      queryClass: `${options.queryClass || 'publication_catalog'}_full`,
    }),
    fetchIncremental: (updatedAfter) => options.store.fetchPublicationsByChannel({
      ...common,
      status: '',
      updatedAfter,
      queryClass: `${options.queryClass || 'publication_catalog'}_incremental`,
    }),
  });
}

export async function loadCachedRowsByIds(options = {}) {
  const ids = [...new Set((options.ids || []).map((value) => String(value || '').trim()).filter(Boolean))];
  if (ids.length === 0) return { rows: [], mode: 'empty', fetchedCount: 0 };
  const asOf = String(options.asOf || new Date().toISOString());
  const cached = await readJsonFile(options.cachePath, null);
  const cacheRows = Array.isArray(cached?.rows) ? cached.rows.filter((row) => row?.id) : [];
  const cachedById = new Map(cacheRows.map((row) => [String(row.id), row]));
  const lastRefresh = toTimestamp(cached?.refreshed_at);
  const needsFullRefresh = cached?.version !== CACHE_VERSION
    || cached?.scope !== String(options.scope || '')
    || lastRefresh === null
    || (toTimestamp(asOf) ?? Date.now()) - lastRefresh >= FULL_REFRESH_MS;
  const requestedIds = needsFullRefresh ? ids : ids.filter((id) => !cachedById.has(id));
  let fetchedRows = [];
  try {
    fetchedRows = requestedIds.length > 0 ? await options.fetchRows(requestedIds) : [];
  } catch (error) {
    const hasAllRequestedRows = ids.every((id) => cachedById.has(id));
    if (!hasAllRequestedRows) throw error;
    options.onStale?.(error);
    return { rows: ids.map((id) => cachedById.get(id)), mode: 'stale', fetchedCount: 0 };
  }
  const nextById = new Map(needsFullRefresh ? [] : cachedById);
  for (const row of Array.isArray(fetchedRows) ? fetchedRows : []) {
    if (row?.id) nextById.set(String(row.id), row);
  }
  const rows = ids.map((id) => nextById.get(id)).filter(Boolean);
  try {
    await writeJsonFileAtomic(options.cachePath, {
      version: CACHE_VERSION,
      scope: String(options.scope || ''),
      refreshed_at: needsFullRefresh ? asOf : cached.refreshed_at,
      synced_through: asOf,
      rows: [...nextById.values()].filter((row) => ids.includes(String(row.id))),
    }, { pretty: false });
  } catch (error) {
    options.onCacheWriteError?.(error);
  }
  return {
    rows,
    mode: needsFullRefresh ? 'full' : requestedIds.length > 0 ? 'incremental' : 'cache',
    fetchedCount: Array.isArray(fetchedRows) ? fetchedRows.length : 0,
  };
}
