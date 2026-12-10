import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PublicationStagingRouter,
  createPublicationStagingClient,
} from '../src/publication-staging.mjs';
import { SupabasePublicationStaging } from '../src/supabase-publication-staging.mjs';
import { R2PublicationUncertainError } from '../src/r2-publication-staging.mjs';
import {
  R2PublicationUsageGuard,
  R2UsageCircuitOpenError,
} from '../src/r2-publication-usage.mjs';

test('publication staging preserves Supabase behavior while R2 is disabled', () => {
  const staging = createPublicationStagingClient({
    R2_PUBLICATION_ENABLED: 'false',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SECRET_KEY: 'secret',
  });

  assert.equal(staging instanceof SupabasePublicationStaging, true);
});
test('publication staging creates a guarded router only when explicitly enabled', () => {
  const staging = createPublicationStagingClient({
    R2_PUBLICATION_ENABLED: 'true',
    R2_PUBLICATION_ACCOUNT_ID: 'account-id',
    R2_PUBLICATION_ACCESS_KEY_ID: 'access-key',
    R2_PUBLICATION_SECRET_ACCESS_KEY: 'secret-key',
    R2_PUBLICATION_ANALYTICS_TOKEN: 'analytics-token',
    R2_PUBLICATION_BUCKET: 'orion-publication-media',
    R2_PUBLICATION_BASE_URL: 'https://media.vbservices.org',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SECRET_KEY: 'secret',
  });

  assert.equal(staging instanceof PublicationStagingRouter, true);
  assert.equal(staging.fallbackEnabled, false);
  assert.equal(staging.primary.bucketName, 'orion-publication-media');
});

test('publication staging enables R2 only for an exact canary account key', () => {
  const runtimeEnv = {
    R2_PUBLICATION_ENABLED: 'false',
    R2_PUBLICATION_CANARY_ACCOUNT_KEYS: 'poke-quizzz-instagram, poke-quizz-tiktok',
    R2_PUBLICATION_ACCOUNT_ID: 'account-id',
    R2_PUBLICATION_ACCESS_KEY_ID: 'access-key',
    R2_PUBLICATION_SECRET_ACCESS_KEY: 'secret-key',
    R2_PUBLICATION_ANALYTICS_TOKEN: 'analytics-token',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SECRET_KEY: 'secret',
  };

  const canary = createPublicationStagingClient(runtimeEnv, {
    accountKey: 'poke-quizzz-instagram',
  });
  const nonCanary = createPublicationStagingClient(runtimeEnv, {
    accountKey: 'trivamon-instagram',
  });

  assert.equal(canary instanceof PublicationStagingRouter, true);
  assert.equal(canary.primaryEnabled, true);
  assert.equal(nonCanary instanceof PublicationStagingRouter, true);
  assert.equal(nonCanary.primaryEnabled, false);
});

test('disabled R2 resumes existing R2 intents but sends new uploads to Supabase', async () => {
  const calls = [];
  const router = new PublicationStagingRouter({
    primary: {
      stageFile: async () => {
        calls.push('r2');
        return { provider: 'cloudflare_r2' };
      },
    },
    fallback: {
      stageFile: async () => {
        calls.push('supabase');
        return { provider: 'supabase' };
      },
    },
    usageGuard: {},
    primaryEnabled: false,
  });

  await router.stageFile({ filePath: '/tmp/new.mp4' });
  await router.stageFile({
    filePath: '/tmp/resume.mp4',
    objectPath: `orion-r2-publication-media-v1/${'c'.repeat(64)}.mp4`,
  });

  assert.deepEqual(calls, ['supabase', 'r2']);
});

test('publication staging never falls back after an ambiguous R2 write', async () => {
  let fallbackCalls = 0;
  const router = new PublicationStagingRouter({
    primary: {
      stageFile: async () => {
        throw new R2PublicationUncertainError('uncertain');
      },
    },
    fallback: {
      stageFile: async () => {
        fallbackCalls += 1;
        return {};
      },
    },
    usageGuard: {},
    fallbackEnabled: true,
    fallbackDailyMaxBytes: 1_000,
  });

  await assert.rejects(() => router.stageFile({ filePath: '/tmp/video.mp4' }), /uncertain/u);
  assert.equal(fallbackCalls, 0);
});

test('circuit-open R2 upload falls back to Supabase within the daily byte budget', async (t) => {
  const fileSizeBytes = 12_000_000;
  const dailyLimitBytes = 50_000_000;
  const usageDir = await mkdtemp(join(tmpdir(), 'orion-r2-usage-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const usageGuard = new R2PublicationUsageGuard({
    usageDir,
    now: () => new Date('2026-12-01T12:00:00.000Z'),
  });
  await usageGuard.recordOperation({
    operation: 'supabase_fallback',
    classType: 'fallback',
    objectPath: 'buffer/earlier-fallback.mp4',
    bytes: 38_000_000,
  });
  let fallbackCalls = 0;
  const router = new PublicationStagingRouter({
    primary: {
      stageFile: async () => {
        throw new R2UsageCircuitOpenError('R2 circuit is open.');
      },
    },
    fallback: {
      stageFile: async () => {
        fallbackCalls += 1;
        return {
          provider: 'supabase',
          objectPath: 'buffer/fallback-video.mp4',
          publicUrl: 'https://project.supabase.co/storage/v1/object/public/buffer/fallback-video.mp4',
        };
      },
    },
    usageGuard,
    fallbackEnabled: true,
    fallbackDailyMaxBytes: dailyLimitBytes,
    statImpl: async () => ({ size: fileSizeBytes }),
  });

  const staged = await router.stageFile({ filePath: '/tmp/video.mp4' });
  const usage = await usageGuard.readLocalUsage();

  assert.equal(fallbackCalls, 1);
  assert.equal(usage.fallbackBytesToday, dailyLimitBytes);
  assert.equal(staged.provider, 'supabase_fallback');
  assert.equal(staged.r2FailureCode, 'r2_usage_circuit_open');
  assert.equal(staged.objectPath, 'buffer/fallback-video.mp4');
});
