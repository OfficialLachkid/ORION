import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_R2_STORAGE_LIMIT_BYTES = 10_000_000_000;
export const DEFAULT_R2_CLASS_A_LIMIT = 1_000_000;
export const DEFAULT_R2_CLASS_B_LIMIT = 10_000_000;
export const DEFAULT_R2_WARNING_RATIO = 0.7;
export const DEFAULT_R2_STOP_RATIO = 0.8;
export const DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS = 6;
export const DEFAULT_R2_USAGE_DIR = 'data/runtime/product-video-agent/r2-publication';

const GRAPHQL_ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';

function normalizeText(value) {
  return String(value || '').trim();
}
function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function ratio(value, limit) {
  return limit > 0 ? Number(value || 0) / limit : 1;
}

function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

function dayKey(date) {
  return date.toISOString().slice(0, 10);
}

function monthStart(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
}

function classifyOperation(actionType) {
  const normalized = normalizeText(actionType).toLowerCase();
  return normalized.startsWith('get') || normalized.startsWith('head') ? 'class_b' : 'class_a';
}

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, path);
}

function parseJsonLines(text) {
  return String(text || '')
    .split(/\r?\n/u)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export class R2UsageCircuitOpenError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'R2UsageCircuitOpenError';
    this.code = details.code || 'r2_usage_circuit_open';
    this.assessment = details.assessment || null;
  }
}

export class CloudflareR2AnalyticsClient {
  constructor(options = {}) {
    this.accountId = normalizeText(options.accountId);
    this.analyticsToken = normalizeText(options.analyticsToken);
    this.bucketName = normalizeText(options.bucketName);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.endpoint = normalizeText(options.endpoint) || GRAPHQL_ENDPOINT;
  }

  assertConfigured() {
    if (!this.accountId || !this.analyticsToken || !this.bucketName) {
      throw new Error(
        'R2 analytics requires R2_PUBLICATION_ACCOUNT_ID, R2_PUBLICATION_ANALYTICS_TOKEN, and R2_PUBLICATION_BUCKET.',
      );
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('R2 analytics requires fetch support.');
    }
  }

  async fetchMonthUsage(asOf = new Date()) {
    this.assertConfigured();
    const query = `
      query OrionR2Usage(
        $accountTag: string!
        $startDate: Time!
        $endDate: Time!
        $bucketName: string!
      ) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            r2OperationsAdaptiveGroups(
              limit: 10000
              filter: {
                datetime_geq: $startDate
                datetime_leq: $endDate
                bucketName: $bucketName
              }
            ) {
              sum { requests }
              dimensions { actionType }
            }
            r2StorageAdaptiveGroups(
              limit: 1
              filter: {
                datetime_geq: $startDate
                datetime_leq: $endDate
                bucketName: $bucketName
              }
              orderBy: [datetime_DESC]
            ) {
              max { objectCount payloadSize metadataSize uploadCount }
              dimensions { datetime }
            }
          }
        }
      }
    `;
    const response = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.analyticsToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        variables: {
          accountTag: this.accountId,
          startDate: monthStart(asOf),
          endDate: asOf.toISOString(),
          bucketName: this.bucketName,
        },
      }),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }
    if (!response.ok || payload.errors?.length) {
      const detail = payload.errors?.[0]?.message || payload.raw || response.statusText;
      throw new Error(`Cloudflare R2 analytics failed (${response.status}): ${String(detail).slice(0, 500)}`);
    }
    const account = payload.data?.viewer?.accounts?.[0];
    if (!account) throw new Error('Cloudflare R2 analytics returned no matching account.');

    let classAOperations = 0;
    let classBOperations = 0;
    for (const group of account.r2OperationsAdaptiveGroups || []) {
      const requests = Number(group?.sum?.requests || 0);
      if (classifyOperation(group?.dimensions?.actionType) === 'class_b') {
        classBOperations += requests;
      } else {
        classAOperations += requests;
      }
    }
    const storage = account.r2StorageAdaptiveGroups?.[0] || {};
    return {
      month: monthKey(asOf),
      fetchedAt: asOf.toISOString(),
      storageBytes: Number(storage?.max?.payloadSize || 0),
      objectCount: Number(storage?.max?.objectCount || 0),
      classAOperations,
      classBOperations,
    };
  }
}

export class R2PublicationUsageGuard {
  constructor(options = {}) {
    this.usageDir = resolve(options.projectRoot || process.cwd(), options.usageDir || DEFAULT_R2_USAGE_DIR);
    this.storageLimitBytes = positiveNumber(options.storageLimitBytes, DEFAULT_R2_STORAGE_LIMIT_BYTES);
    this.classALimit = positiveNumber(options.classALimit, DEFAULT_R2_CLASS_A_LIMIT);
    this.classBLimit = positiveNumber(options.classBLimit, DEFAULT_R2_CLASS_B_LIMIT);
    this.warningRatio = positiveNumber(options.warningRatio, DEFAULT_R2_WARNING_RATIO);
    this.stopRatio = positiveNumber(options.stopRatio, DEFAULT_R2_STOP_RATIO);
    this.analyticsMaxAgeHours = positiveNumber(
      options.analyticsMaxAgeHours,
      DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS,
    );
    if (this.warningRatio >= this.stopRatio || this.stopRatio > 1) {
      throw new Error('R2 usage thresholds must satisfy warning < stop <= 1.');
    }
    this.analyticsClient = options.analyticsClient || new CloudflareR2AnalyticsClient(options);
    this.now = options.now || (() => new Date());
  }

  ledgerPath(asOf = this.now()) {
    return join(this.usageDir, `${monthKey(asOf)}.jsonl`);
  }

  cachePath() {
    return join(this.usageDir, 'analytics-cache.json');
  }

  async recordOperation(event = {}) {
    const timestamp = event.timestamp ? new Date(event.timestamp) : this.now();
    const record = {
      timestamp: timestamp.toISOString(),
      operation: normalizeText(event.operation) || 'unknown',
      class: normalizeText(event.classType) || classifyOperation(event.operation),
      object_path: normalizeText(event.objectPath),
      bytes: Math.max(0, Number(event.bytes || 0)),
      status: normalizeText(event.status) || 'success',
    };
    await mkdir(this.usageDir, { recursive: true });
    await appendFile(this.ledgerPath(timestamp), `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  async readLocalUsage(asOf = this.now()) {
    let records = [];
    try {
      records = parseJsonLines(await readFile(this.ledgerPath(asOf), 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const liveObjects = new Map();
    let classAOperations = 0;
    let classBOperations = 0;
    let fallbackBytesToday = 0;
    for (const record of records) {
      if (record.class === 'class_b') classBOperations += 1;
      if (record.class === 'class_a') classAOperations += 1;
      if (record.status !== 'success') continue;
      if (record.operation === 'put_object' && record.object_path) {
        liveObjects.set(record.object_path, Number(record.bytes || 0));
      }
      if (record.operation === 'delete_object' && record.object_path) {
        liveObjects.delete(record.object_path);
      }
      if (record.operation === 'supabase_fallback' && record.timestamp?.slice(0, 10) === dayKey(asOf)) {
        fallbackBytesToday += Number(record.bytes || 0);
      }
    }
    return {
      storageBytes: [...liveObjects.values()].reduce((sum, value) => sum + value, 0),
      objectCount: liveObjects.size,
      classAOperations,
      classBOperations,
      fallbackBytesToday,
    };
  }

  async getRemoteUsage(asOf = this.now()) {
    const cached = await readJson(this.cachePath(), null);
    const cachedAt = cached?.fetchedAt ? new Date(cached.fetchedAt) : null;
    const ageMs = cachedAt && !Number.isNaN(cachedAt.getTime())
      ? asOf.getTime() - cachedAt.getTime()
      : Number.POSITIVE_INFINITY;
    const cacheFresh = cached?.month === monthKey(asOf)
      && ageMs >= 0
      && ageMs <= this.analyticsMaxAgeHours * 60 * 60 * 1000;
    if (cacheFresh) return { usage: cached, stale: false };

    try {
      const usage = await this.analyticsClient.fetchMonthUsage(asOf);
      await writeJsonAtomic(this.cachePath(), usage);
      return { usage, stale: false };
    } catch (error) {
      if (cached?.month === monthKey(asOf)) {
        return { usage: cached, stale: true, error: error.message || String(error) };
      }
      throw new R2UsageCircuitOpenError(
        `R2 uploads are paused because current Cloudflare analytics are unavailable: ${error.message || error}`,
        { code: 'r2_usage_metrics_unavailable' },
      );
    }
  }

  async assessUpload({ sizeBytes = 0 } = {}) {
    const asOf = this.now();
    const [local, remoteResult] = await Promise.all([
      this.readLocalUsage(asOf),
      this.getRemoteUsage(asOf),
    ]);
    const remote = remoteResult.usage;
    const projected = {
      storageBytes: Math.max(local.storageBytes, Number(remote.storageBytes || 0)) + Number(sizeBytes || 0),
      classAOperations: Math.max(local.classAOperations, Number(remote.classAOperations || 0)) + 1,
      classBOperations: Math.max(local.classBOperations, Number(remote.classBOperations || 0)) + 2,
    };
    const ratios = {
      storage: ratio(projected.storageBytes, this.storageLimitBytes),
      classA: ratio(projected.classAOperations, this.classALimit),
      classB: ratio(projected.classBOperations, this.classBLimit),
    };
    const highestRatio = Math.max(ratios.storage, ratios.classA, ratios.classB);
    return {
      allowed: highestRatio < this.stopRatio,
      warning: highestRatio >= this.warningRatio,
      analyticsStale: remoteResult.stale === true,
      analyticsError: remoteResult.error || '',
      highestRatio,
      ratios,
      projected,
      limits: {
        storageBytes: this.storageLimitBytes,
        classAOperations: this.classALimit,
        classBOperations: this.classBLimit,
      },
    };
  }

  async assertUploadAllowed({ sizeBytes = 0 } = {}) {
    const assessment = await this.assessUpload({ sizeBytes });
    if (!assessment.allowed) {
      throw new R2UsageCircuitOpenError(
        `R2 uploads are paused at ${(assessment.highestRatio * 100).toFixed(1)}% of a configured free-tier guard.`,
        { assessment },
      );
    }
    return assessment;
  }

  async assertFallbackAllowed({ sizeBytes, dailyLimitBytes }) {
    const local = await this.readLocalUsage(this.now());
    const projectedBytes = local.fallbackBytesToday + Number(sizeBytes || 0);
    if (!Number.isFinite(dailyLimitBytes) || dailyLimitBytes <= 0 || projectedBytes > dailyLimitBytes) {
      throw new R2UsageCircuitOpenError(
        'Supabase publication fallback is paused because its daily byte budget is exhausted or disabled.',
        { code: 'supabase_fallback_budget_exhausted' },
      );
    }
    return { projectedBytes, dailyLimitBytes };
  }
}
