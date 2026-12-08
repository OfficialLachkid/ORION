import { stat } from 'node:fs/promises';
import {
  DEFAULT_PUBLICATION_STAGING_BUCKET,
  DEFAULT_PUBLICATION_STAGING_MAX_BYTES,
  SupabasePublicationStaging,
} from './supabase-publication-staging.mjs';
import {
  DEFAULT_R2_PUBLICATION_BASE_URL,
  DEFAULT_R2_PUBLICATION_BUCKET,
  DEFAULT_R2_PUBLICATION_MAX_BYTES,
  DEFAULT_R2_PUBLICATION_PREFIX,
  R2PublicationStaging,
  R2PublicationUncertainError,
  isR2PublicationObjectPath,
} from './r2-publication-staging.mjs';
import {
  DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS,
  DEFAULT_R2_CLASS_A_LIMIT,
  DEFAULT_R2_CLASS_B_LIMIT,
  DEFAULT_R2_STOP_RATIO,
  DEFAULT_R2_STORAGE_LIMIT_BYTES,
  DEFAULT_R2_USAGE_DIR,
  DEFAULT_R2_WARNING_RATIO,
  R2PublicationUsageGuard,
  R2UsageCircuitOpenError,
} from './r2-publication-usage.mjs';

function normalizeText(value) {
  return String(value || '').trim();
}
function envBoolean(value, fallback = false) {
  const normalized = normalizeText(value).toLowerCase();
  if (!normalized) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(normalized);
}

function parseAccountKeySet(value) {
  return new Set(
    String(value || '')
      .split(',')
      .map((item) => normalizeText(item))
      .filter(Boolean),
  );
}

function isFallbackEligible(error) {
  if (error instanceof R2PublicationUncertainError) return false;
  if (error instanceof R2UsageCircuitOpenError) return true;
  const status = Number(error?.$metadata?.httpStatusCode || error?.status || 0);
  if (status === 408 || status === 429 || status >= 500) return true;
  const code = error?.code || error?.cause?.code;
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes(code)
    || error?.name === 'TimeoutError'
    || error?.name === 'AbortError';
}

export class PublicationStagingRouter {
  constructor(options = {}) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.usageGuard = options.usageGuard;
    this.primaryEnabled = options.primaryEnabled !== false;
    this.fallbackEnabled = options.fallbackEnabled === true;
    this.fallbackDailyMaxBytes = Number(options.fallbackDailyMaxBytes || 0);
    this.r2Prefix = normalizeText(options.r2Prefix) || DEFAULT_R2_PUBLICATION_PREFIX;
    this.r2BaseUrl = normalizeText(options.r2BaseUrl) || DEFAULT_R2_PUBLICATION_BASE_URL;
    this.statImpl = options.statImpl || stat;
  }

  isR2Path(path) {
    return isR2PublicationObjectPath(path, this.r2Prefix);
  }

  isR2Url(value) {
    try {
      return new URL(value).origin === new URL(this.r2BaseUrl).origin;
    } catch {
      return false;
    }
  }

  buildObjectPath(publicationId, pathPrefix) {
    return this.primary.buildObjectPath(publicationId, pathPrefix);
  }

  getPublicUrl(objectPath) {
    return this.isR2Path(objectPath)
      ? this.primary.getPublicUrl(objectPath)
      : this.fallback.getPublicUrl(objectPath);
  }

  async stageFile(input = {}) {
    if (normalizeText(input.objectPath)) {
      const selected = this.isR2Path(input.objectPath) ? this.primary : this.fallback;
      return selected.stageFile(input);
    }
    if (!this.primaryEnabled) return this.fallback.stageFile(input);
    try {
      return await this.primary.stageFile(input);
    } catch (error) {
      if (!this.fallbackEnabled || !isFallbackEligible(error)) throw error;
      const fileStats = await this.statImpl(input.filePath);
      const sizeBytes = Number(fileStats?.size || 0);
      await this.usageGuard.assertFallbackAllowed({
        sizeBytes,
        dailyLimitBytes: this.fallbackDailyMaxBytes,
      });
      const staged = await this.fallback.stageFile(input);
      await this.usageGuard.recordOperation({
        operation: 'supabase_fallback',
        classType: 'fallback',
        objectPath: staged.objectPath,
        bytes: sizeBytes,
      });
      return { ...staged, provider: 'supabase_fallback', r2FailureCode: error.code || error.name };
    }
  }

  async verifyPublicObject(publicUrl) {
    return this.isR2Url(publicUrl)
      ? this.primary.verifyPublicObject(publicUrl)
      : this.fallback.verifyPublicObject(publicUrl);
  }

  async removeObject(objectPath) {
    return this.isR2Path(objectPath)
      ? this.primary.removeObject(objectPath)
      : this.fallback.removeObject(objectPath);
  }

  async cleanupStaleObjects(options = {}) {
    const r2 = await this.primary.cleanupStaleObjects(options);
    const fallback = await this.fallback.cleanupStaleObjects(options);
    return {
      removedPaths: [...r2.removedPaths, ...fallback.removedPaths],
      scannedCount: r2.scannedCount + fallback.scannedCount,
    };
  }

  async provisionBucket() {
    if (!this.primaryEnabled) return this.fallback.provisionBucket();
    return {
      created: false,
      bucket: { name: this.primary.bucketName, provider: 'cloudflare_r2' },
    };
  }
}

export function createPublicationStagingClient(runtimeEnv = {}, options = {}) {
  const supabase = new SupabasePublicationStaging({
    supabaseUrl: runtimeEnv.SUPABASE_URL || '',
    apiKey: runtimeEnv.SUPABASE_SECRET_KEY || '',
    bucketName: options.supabaseBucketName
      || runtimeEnv.INSTAGRAM_STAGING_BUCKET
      || runtimeEnv.BUFFER_STAGING_BUCKET
      || DEFAULT_PUBLICATION_STAGING_BUCKET,
    maxFileBytes: Number(
      options.maxFileBytes
      || runtimeEnv.INSTAGRAM_STAGING_MAX_FILE_BYTES
      || runtimeEnv.BUFFER_STAGING_MAX_FILE_BYTES
      || DEFAULT_PUBLICATION_STAGING_MAX_BYTES,
    ),
    fetchImpl: options.fetchImpl,
    statImpl: options.statImpl,
    createReadStreamImpl: options.createReadStreamImpl,
    uuidImpl: options.uuidImpl,
  });
  const accountKey = normalizeText(options.accountKey);
  const canaryAccountKeys = parseAccountKeySet(
    runtimeEnv.R2_PUBLICATION_CANARY_ACCOUNT_KEYS,
  );
  const primaryEnabled = envBoolean(runtimeEnv.R2_PUBLICATION_ENABLED, false)
    || (Boolean(accountKey) && canaryAccountKeys.has(accountKey));
  const canResumeR2 = [
    runtimeEnv.R2_PUBLICATION_ACCOUNT_ID,
    runtimeEnv.R2_PUBLICATION_ACCESS_KEY_ID,
    runtimeEnv.R2_PUBLICATION_SECRET_ACCESS_KEY,
  ].every((value) => Boolean(normalizeText(value)));
  if (!primaryEnabled && !canResumeR2) return supabase;

  const usageGuard = options.usageGuard || new R2PublicationUsageGuard({
    projectRoot: options.projectRoot || process.cwd(),
    usageDir: runtimeEnv.R2_PUBLICATION_USAGE_DIR || DEFAULT_R2_USAGE_DIR,
    accountId: runtimeEnv.R2_PUBLICATION_ACCOUNT_ID || '',
    analyticsToken: runtimeEnv.R2_PUBLICATION_ANALYTICS_TOKEN || '',
    bucketName: runtimeEnv.R2_PUBLICATION_BUCKET || DEFAULT_R2_PUBLICATION_BUCKET,
    storageLimitBytes: runtimeEnv.R2_PUBLICATION_FREE_STORAGE_BYTES
      || DEFAULT_R2_STORAGE_LIMIT_BYTES,
    classALimit: runtimeEnv.R2_PUBLICATION_FREE_CLASS_A_OPERATIONS
      || DEFAULT_R2_CLASS_A_LIMIT,
    classBLimit: runtimeEnv.R2_PUBLICATION_FREE_CLASS_B_OPERATIONS
      || DEFAULT_R2_CLASS_B_LIMIT,
    warningRatio: runtimeEnv.R2_PUBLICATION_WARNING_RATIO || DEFAULT_R2_WARNING_RATIO,
    stopRatio: runtimeEnv.R2_PUBLICATION_STOP_RATIO || DEFAULT_R2_STOP_RATIO,
    analyticsMaxAgeHours: runtimeEnv.R2_PUBLICATION_ANALYTICS_MAX_AGE_HOURS
      || DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS,
    fetchImpl: options.fetchImpl,
    now: options.now,
  });
  const r2Prefix = runtimeEnv.R2_PUBLICATION_PREFIX || DEFAULT_R2_PUBLICATION_PREFIX;
  const r2BaseUrl = runtimeEnv.R2_PUBLICATION_BASE_URL || DEFAULT_R2_PUBLICATION_BASE_URL;
  const primary = new R2PublicationStaging({
    projectRoot: options.projectRoot || process.cwd(),
    accountId: runtimeEnv.R2_PUBLICATION_ACCOUNT_ID || '',
    accessKeyId: runtimeEnv.R2_PUBLICATION_ACCESS_KEY_ID || '',
    secretAccessKey: runtimeEnv.R2_PUBLICATION_SECRET_ACCESS_KEY || '',
    bucketName: runtimeEnv.R2_PUBLICATION_BUCKET || DEFAULT_R2_PUBLICATION_BUCKET,
    endpoint: runtimeEnv.R2_PUBLICATION_ENDPOINT || '',
    baseUrl: r2BaseUrl,
    objectPrefix: r2Prefix,
    maxFileBytes: Number(runtimeEnv.R2_PUBLICATION_MAX_FILE_BYTES || DEFAULT_R2_PUBLICATION_MAX_BYTES),
    fetchImpl: options.fetchImpl,
    statImpl: options.statImpl,
    createReadStreamImpl: options.createReadStreamImpl,
    randomBytesImpl: options.randomBytesImpl,
    hashFileImpl: options.hashFileImpl,
    usageGuard,
    s3Client: options.s3Client,
  });
  return new PublicationStagingRouter({
    primary,
    fallback: supabase,
    usageGuard,
    primaryEnabled,
    fallbackEnabled: envBoolean(runtimeEnv.R2_PUBLICATION_SUPABASE_FALLBACK_ENABLED, false),
    fallbackDailyMaxBytes: runtimeEnv.R2_PUBLICATION_SUPABASE_FALLBACK_DAILY_MAX_BYTES || 0,
    r2Prefix,
    r2BaseUrl,
    statImpl: options.statImpl,
  });
}
