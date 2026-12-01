#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import {
  DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS,
  DEFAULT_R2_CLASS_A_LIMIT,
  DEFAULT_R2_CLASS_B_LIMIT,
  DEFAULT_R2_STOP_RATIO,
  DEFAULT_R2_STORAGE_LIMIT_BYTES,
  DEFAULT_R2_USAGE_DIR,
  DEFAULT_R2_WARNING_RATIO,
  R2PublicationUsageGuard,
} from '../../src/r2-publication-usage.mjs';
import {
  DEFAULT_R2_PUBLICATION_BASE_URL,
  DEFAULT_R2_PUBLICATION_BUCKET,
  DEFAULT_R2_PUBLICATION_MAX_BYTES,
  DEFAULT_R2_PUBLICATION_PREFIX,
  R2PublicationStaging,
} from '../../src/r2-publication-staging.mjs';

function optionValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || '').trim() : '';
}
export async function runR2PublicationMediaCanary({
  filePath,
  runtimeConfig = loadRuntimeConfig(),
  projectRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url))),
} = {}) {
  const resolvedFilePath = resolve(String(filePath || '').trim());
  if (!filePath || !resolvedFilePath.toLowerCase().endsWith('.mp4')) {
    throw new Error('R2 publication-media canary requires --file /absolute/path/to/disposable.mp4.');
  }
  const env = runtimeConfig.env || {};
  const usageGuard = new R2PublicationUsageGuard({
    projectRoot,
    usageDir: env.R2_PUBLICATION_USAGE_DIR || DEFAULT_R2_USAGE_DIR,
    accountId: env.R2_PUBLICATION_ACCOUNT_ID || '',
    analyticsToken: env.R2_PUBLICATION_ANALYTICS_TOKEN || '',
    bucketName: env.R2_PUBLICATION_BUCKET || DEFAULT_R2_PUBLICATION_BUCKET,
    storageLimitBytes: env.R2_PUBLICATION_FREE_STORAGE_BYTES || DEFAULT_R2_STORAGE_LIMIT_BYTES,
    classALimit: env.R2_PUBLICATION_FREE_CLASS_A_OPERATIONS || DEFAULT_R2_CLASS_A_LIMIT,
    classBLimit: env.R2_PUBLICATION_FREE_CLASS_B_OPERATIONS || DEFAULT_R2_CLASS_B_LIMIT,
    warningRatio: env.R2_PUBLICATION_WARNING_RATIO || DEFAULT_R2_WARNING_RATIO,
    stopRatio: env.R2_PUBLICATION_STOP_RATIO || DEFAULT_R2_STOP_RATIO,
    analyticsMaxAgeHours: env.R2_PUBLICATION_ANALYTICS_MAX_AGE_HOURS
      || DEFAULT_R2_ANALYTICS_MAX_AGE_HOURS,
  });
  const staging = new R2PublicationStaging({
    projectRoot,
    accountId: env.R2_PUBLICATION_ACCOUNT_ID || '',
    accessKeyId: env.R2_PUBLICATION_ACCESS_KEY_ID || '',
    secretAccessKey: env.R2_PUBLICATION_SECRET_ACCESS_KEY || '',
    bucketName: env.R2_PUBLICATION_BUCKET || DEFAULT_R2_PUBLICATION_BUCKET,
    endpoint: env.R2_PUBLICATION_ENDPOINT || '',
    baseUrl: env.R2_PUBLICATION_BASE_URL || DEFAULT_R2_PUBLICATION_BASE_URL,
    objectPrefix: env.R2_PUBLICATION_PREFIX || DEFAULT_R2_PUBLICATION_PREFIX,
    maxFileBytes: Number(env.R2_PUBLICATION_MAX_FILE_BYTES || DEFAULT_R2_PUBLICATION_MAX_BYTES),
    usageGuard,
  });

  let objectPath = '';
  let staged = null;
  let publicCheck = null;
  let removed = null;
  try {
    staged = await staging.stageFile({
      publicationId: `r2-disposable-canary-${Date.now()}`,
      filePath: resolvedFilePath,
      onIntent: async (intent) => {
        objectPath = intent.objectPath;
      },
    });
    objectPath = staged.objectPath;
    publicCheck = await staging.verifyPublicObject(staged.publicUrl);
  } finally {
    if (objectPath) {
      await staging.removeObject(objectPath);
      removed = await staging.verifyObjectRemoved(objectPath);
    }
  }
  return {
    ok: true,
    provider: staged.provider,
    bucket: staged.bucketName,
    object_path: staged.objectPath,
    public_url: staged.publicUrl,
    size_bytes: staged.sizeBytes,
    public_status: publicCheck.status,
    cache_status: publicCheck.cacheStatus,
    private_delete_verified: removed?.removed === true,
    usage_warning: staged.usageWarning === true,
  };
}

async function main() {
  const result = await runR2PublicationMediaCanary({ filePath: optionValue('--file') });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
