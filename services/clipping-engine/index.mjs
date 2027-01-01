import { isAbsolute, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { sendDiscordChannelMessage } from '../../scripts/lib/discord-post.mjs';
import { loadRuntimeConfig } from '../lib/runtime-config.mjs';
import { buildCampaignShortlist } from './src/campaign-contract.mjs';
import { buildCampaignShortlistDiscordPayload } from './src/discord-shortlist.mjs';
import { buildClippingConfigSummary, loadClippingEngineConfig } from './src/config.mjs';
import { ClippingCampaignStore } from './src/campaign-store.mjs';
import { runCampaignQualificationWorkerOnce } from './src/campaign-review-worker.mjs';
import { runSupervisedCampaignIntake } from './src/supervised-intake.mjs';
import { inspectClippingWorkspace, prepareLocalClippingSource } from './src/source-workspace.mjs';
import {
  buildClippingMediaRecipeSummary,
  loadClippingMediaRecipe,
} from './src/media-recipe.mjs';
import { MediaBenchmarkRequestSchema } from './src/media-contract.mjs';
import { runClippingMediaBenchmark } from './src/media-benchmark.mjs';
import { atomicWriteMediaJson, hashJson, hashMediaFile } from './src/media-artifacts.mjs';
import {
  buildClippingPublicationReviewManifest,
  ClippingPublicationReviewRequestSchema,
} from './src/publication-review.mjs';
import { publishClippingPreviewReview as runClippingPreviewReview } from './src/preview-review-runtime.mjs';
import { createMarketplacePermissionRevision } from './src/automation-policy.mjs';
import { runContentRewardsDiscovery } from './src/content-rewards-browser.mjs';
import {
  routeDiscoveredCampaigns,
  scoreDiscoveredCampaignCardPriority,
} from './src/campaign-discovery.mjs';
import { runInspectionJoinWorkerOnce } from './src/inspection-join-worker.mjs';
import { queueRankedCampaignInspections } from './src/discovery-orchestrator.mjs';
import { createDiscoveryCardFingerprint } from './src/discovery-candidate-cache.mjs';
import { runCampaignIntakeWorkerOnce } from './src/campaign-intake-worker.mjs';
import { tryAcquireContentRewardsBrowserLock } from './src/content-rewards-browser-lock.mjs';
import { executeSupervisedCampaignCycleRuntime } from './src/campaign-cycle-runtime.mjs';
import { normalizeMarketplaceSubmissionRequest } from './src/marketplace-submission-contract.mjs';
import { resolveMarketplaceSubmissionAdapter } from './src/marketplace-submission-registry.mjs';
import { ensureRealDirectoryInside } from './src/media-path-safety.mjs';
import { runClippingPublishSubmitWorkerOnce } from './src/publish-submit-worker.mjs';
import { runClippingSourceAcquisitionWorkerOnce } from './src/source-acquisition-worker.mjs';
import { runClippingProductionWorkerOnce } from './src/clip-production-worker.mjs';
import {
  findPublicationChannelProfile,
  loadPublicationChannelProfiles,
} from '../product-video-agent/src/publication-channels.mjs';

export async function discoverClippingCampaigns({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  marketplaceKey = 'content-rewards',
  execute = false,
  includeDisabledProfiles = false,
  discoveryRunner = runContentRewardsDiscovery,
  browserLockHeld = false,
  acquireBrowserLock,
} = {}) {
  if (!execute) {
    throw new Error('Campaign discovery requires --execute-supervised-discovery.');
  }
  const root = projectRoot || process.cwd();
  const browserLock = browserLockHeld ? null : tryAcquireContentRewardsBrowserLock({
    projectRoot: root,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (browserLock && !browserLock.acquired) {
    return {
      schema: 'orion-clipping-campaign-discovery.v1',
      status: 'deferred_resource_busy',
      resource: 'content_rewards_browser',
      candidates: [],
    };
  }
  try {
  const config = await loadClippingEngineConfig(configPath, root);
  const marketplace = config.marketplaces.find((item) => item.key === marketplaceKey);
  if (!marketplace) throw new Error(`Unknown clipping marketplace: ${marketplaceKey}`);
  const searchProfiles = config.search_profiles.filter(
    (profile) => includeDisabledProfiles || profile.enabled,
  );
  if (searchProfiles.length === 0) {
    throw new Error('No clipping search profiles are enabled for discovery.');
  }
  const expectedRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
  const discovery = await discoveryRunner({
    marketplace,
    searchProfile: null,
    expectedRevision,
    env: runtimeConfig.env,
    cwd: root,
    limit: config.budgets.max_candidates_per_run,
  });
  if (discovery.status !== 'discovered') {
    return {
      schema: 'orion-clipping-campaign-discovery.v1',
      status: discovery.status,
      discovered_count: discovery.candidates?.length || 0,
      candidates: [],
      scan: discovery.scan || null,
    };
  }
  const deterministic = routeDiscoveredCampaigns({
    candidates: discovery.candidates,
    searchProfiles,
    includeDisabled: true,
    limit: config.budgets.max_candidates_per_run,
  });
  const ranked = deterministic
    .map((candidate) => ({
      candidate,
      priority: scoreDiscoveredCampaignCardPriority(candidate, { searchProfiles }),
    }))
    .filter((item) => item.priority.eligible)
    .sort((left, right) => right.priority.priority_score - left.priority.priority_score
      || left.candidate.source_url.localeCompare(right.candidate.source_url));
  return {
    schema: 'orion-clipping-campaign-discovery.v1',
    status: 'ranked_for_read_only_inspection',
    marketplace_key: marketplace.key,
    discovered_count: discovery.candidates.length,
    exact_topic_routed_count: deterministic.filter((candidate) => candidate.routes.length > 0).length,
    ranked_count: ranked.length,
    model_used: false,
    model_stage: 'after_read_only_detail_or_joined_evidence',
    scan: discovery.scan || null,
    candidates: ranked.map(({ candidate, priority }, index) => {
      const rankedCandidate = {
        rank: index + 1,
        source_url: candidate.source_url,
        title: candidate.title,
        access_mode: candidate.access_mode,
        routes: candidate.routes,
        priority,
      };
      return {
        ...rankedCandidate,
        card_fingerprint: createDiscoveryCardFingerprint(rankedCandidate),
      };
    }),
  };
  } finally {
    browserLock?.release?.();
  }
}

export async function executeClippingInspectionJoin({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  execute = false,
  store,
  workerRunner = runInspectionJoinWorkerOnce,
} = {}) {
  if (!execute) throw new Error('Inspection join worker requires --execute-inspection-join.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  return workerRunner({ config, runtimeConfig, store, projectRoot: root });
}

export async function discoverAndQueueClippingCampaigns({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  marketplaceKey = 'content-rewards',
  execute = false,
  includeDisabledProfiles = false,
  store,
  candidateCacheRepository,
  discoveryRunner = runContentRewardsDiscovery,
  inspectCampaign,
  acquireBrowserLock,
} = {}) {
  if (!execute) throw new Error('Discovery orchestration requires --execute-supervised-discovery.');
  const root = projectRoot || process.cwd();
  const browserLock = tryAcquireContentRewardsBrowserLock({
    projectRoot: root,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (!browserLock.acquired) {
    return {
      schema: 'orion-clipping-discovery-orchestration.v1',
      status: 'deferred_resource_busy',
      resource: 'content_rewards_browser',
      inspected_count: 0,
      queued_count: 0,
      candidates: [],
    };
  }
  try {
  const config = await loadClippingEngineConfig(configPath, root);
  const marketplace = config.marketplaces.find((item) => item.key === marketplaceKey);
  if (!marketplace) throw new Error(`Unknown clipping marketplace: ${marketplaceKey}`);
  const discovery = await discoverClippingCampaigns({
    configPath,
    projectRoot: root,
    runtimeConfig,
    marketplaceKey,
    execute: true,
    includeDisabledProfiles,
    discoveryRunner,
    browserLockHeld: true,
  });
  return queueRankedCampaignInspections({
    discovery,
    config,
    runtimeConfig,
    marketplace,
    store,
    ...(candidateCacheRepository ? { candidateCacheRepository } : {}),
    ...(inspectCampaign ? { inspectCampaign } : {}),
    projectRoot: root,
  });
  } finally {
    browserLock.release?.();
  }
}

export async function executeClippingCampaignIntake({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  execute = false,
  store,
  workerRunner = runCampaignIntakeWorkerOnce,
} = {}) {
  if (!execute) throw new Error('Campaign intake worker requires --execute-campaign-intake.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  return workerRunner({ config, runtimeConfig, store, projectRoot: root });
}

export async function executeSupervisedClippingCampaignCycle({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  marketplaceKey = 'content-rewards',
  execute = false,
  includeDisabledProfiles = false,
  postToDiscord = false,
  store,
  maxSteps,
  dependencies = {},
} = {}) {
  if (!execute) throw new Error('Campaign cycle requires --execute-supervised-cycle.');
  if (!postToDiscord) throw new Error('Campaign cycle requires --post-to-discord.');
  const root = projectRoot || process.cwd();
  return executeSupervisedCampaignCycleRuntime({
    configPath,
    projectRoot: root,
    runtimeConfig,
    marketplaceKey,
    includeDisabledProfiles,
    store,
    maxSteps,
    dependencies,
    discoverAndQueue: discoverAndQueueClippingCampaigns,
  });
}

export async function validateClippingEngine(options = {}) {
  const config = await loadClippingEngineConfig(options.configPath, options.projectRoot);
  return {
    schema: 'orion-clipping-engine-validation.v1',
    status: 'validated',
    ...buildClippingConfigSummary(config),
  };
}

export async function validateClippingMediaRecipe({ recipePath, projectRoot } = {}) {
  const recipe = await loadClippingMediaRecipe(recipePath, projectRoot || process.cwd());
  return {
    ...buildClippingMediaRecipeSummary(recipe),
    schema: 'orion-clipping-media-recipe-validation.v1',
    recipe_schema: recipe.schema,
    status: 'validated',
  };
}

export async function benchmarkClippingMedia({
  inputPath,
  configPath,
  recipePath,
  projectRoot,
  execute = false,
  benchmarkRunner = runClippingMediaBenchmark,
  runtimeConfig = loadRuntimeConfig(),
  store,
  ...options
} = {}) {
  if (!inputPath) throw new Error('Clipping media benchmark requires --input <json-file>.');
  if (!execute) throw new Error('Clipping media benchmark requires --execute-local-benchmark.');
  const root = projectRoot || process.cwd();
  const [config, recipe, rawRequest] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    loadClippingMediaRecipe(recipePath, root),
    readFile(resolve(root, inputPath), 'utf8'),
  ]);
  const request = MediaBenchmarkRequestSchema.parse(JSON.parse(rawRequest));
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  return benchmarkRunner({
    request, config, recipe, store: campaignStore, projectRoot: root, execute: true, ...options,
  });
}

export async function buildClippingCampaignShortlist({ inputPath, configPath, projectRoot } = {}) {
  if (!inputPath) throw new Error('Campaign shortlist requires --input <json-file>.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  const parsed = JSON.parse(await readFile(resolve(root, inputPath), 'utf8'));
  const searchProfileKey = String(parsed.search_profile_key || 'gaming-gta-vi-pilot');
  const searchProfile = config.search_profiles.find((profile) => profile.key === searchProfileKey);
  if (!searchProfile) throw new Error(`Unknown clipping search profile: ${searchProfileKey}`);
  const channelProfile = config.channel_profiles.find(
    (profile) => profile.key === searchProfile.channel_profile_key,
  );
  if (!channelProfile) throw new Error(`Missing channel profile: ${searchProfile.channel_profile_key}`);
  const shortlist = buildCampaignShortlist(parsed.campaigns || [], {
    searchProfile,
    channelProfile,
    limit: parsed.limit || 5,
    now: parsed.as_of ? new Date(parsed.as_of) : new Date(),
  });
  return {
    schema: 'orion-clipping-campaign-shortlist.v1',
    search_profile_key: searchProfileKey,
    candidate_count: (parsed.campaigns || []).length,
    shortlist: shortlist.map((item) => ({
      ...item,
      discord: buildCampaignShortlistDiscordPayload(item),
    })),
  };
}

export async function inspectClippingCampaign({
  inputPath,
  configPath,
  projectRoot,
  env = loadRuntimeConfig().env,
  intakeRunner = runSupervisedCampaignIntake,
  persist = false,
  store,
  acquireBrowserLock,
} = {}) {
  if (!inputPath) throw new Error('Supervised campaign intake requires --input <json-file>.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  const request = JSON.parse(await readFile(resolve(root, inputPath), 'utf8'));
  const persistenceStore = persist ? (store || ClippingCampaignStore.fromEnv(env)) : null;
  const browserLock = tryAcquireContentRewardsBrowserLock({
    projectRoot: root,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (!browserLock.acquired) {
    return {
      schema: 'orion-clipping-supervised-intake.v1',
      status: 'deferred_resource_busy',
      resource: 'content_rewards_browser',
      retryable: true,
    };
  }
  try {
    return await intakeRunner({ request, config, projectRoot: root, env, store: persistenceStore });
  } finally {
    browserLock.release?.();
  }
}

export async function qualifyOneClippingCampaign({
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  postToDiscord = false,
  workerRunner = runCampaignQualificationWorkerOnce,
} = {}) {
  if (!postToDiscord) {
    throw new Error('Qualification posting is disabled unless --post-to-discord is supplied.');
  }
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  if (config.enabled !== true || !config.search_profiles.some((profile) => profile.enabled)) {
    throw new Error('Clipping engine and at least one search profile must be enabled before qualification.');
  }
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  return workerRunner({ config, runtimeConfig, store: campaignStore, projectRoot: root });
}

export async function provisionClippingWorkspace({ configPath, projectRoot, workspaceOptions = {} } = {}) {
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  const result = inspectClippingWorkspace(config, { ...workspaceOptions, provision: true });
  if (!result.ready) throw new Error(`Clipping workspace provisioning failed: ${result.reason}.`);
  return { schema: 'orion-clipping-workspace.v1', status: 'ready', ...result };
}

export async function prepareClippingSource({
  inputPath,
  configPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  enqueue = false,
  workspaceOptions = {},
} = {}) {
  if (!inputPath) throw new Error('Clipping source preparation requires --input <json-file>.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  if (enqueue && (config.enabled !== true || config.media.production_enabled !== true)) {
    throw new Error('Clip production enqueue requires both engine and media production to be enabled.');
  }
  const request = JSON.parse(await readFile(resolve(root, inputPath), 'utf8'));
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  return prepareLocalClippingSource({
    input: request,
    config,
    store: campaignStore,
    enqueue,
    ...workspaceOptions,
  });
}

export async function executeAcceptedClippingMediaOnce({
  configPath,
  recipePath,
  channelsPath,
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  execute = false,
  postToDiscord = false,
  sourceWorker = runClippingSourceAcquisitionWorkerOnce,
  productionWorker = runClippingProductionWorkerOnce,
  benchmarkRunner = runClippingMediaBenchmark,
  previewRunner = publishClippingPreviewReview,
} = {}) {
  if (!execute || !postToDiscord) {
    throw new Error('Accepted clipping media requires explicit execution and Discord review authorization.');
  }
  const root = projectRoot || process.cwd();
  const selectedChannelsPath = channelsPath || (
    existsSync(resolve(root, 'services/product-video-agent/publication-channels.json'))
      ? 'services/product-video-agent/publication-channels.json'
      : 'services/product-video-agent/publication-channels.example.json'
  );
  const [config, recipe] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    loadClippingMediaRecipe(recipePath, root),
  ]);
  if (!config.enabled || !config.media.production_enabled || !recipe.enabled) {
    throw new Error('Clipping engine, media-production switch and recipe must all be enabled.');
  }
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  try {
    await campaignStore.recoverStaleClippingJobs?.({ limit: 25, retryDelaySeconds: 0 });
    const source = await sourceWorker({ config, runtimeConfig, store: campaignStore, projectRoot: root });
    const production = await productionWorker({
      config, recipe, runtimeConfig, store: campaignStore, projectRoot: root,
      benchmark: benchmarkRunner,
      publishPreview: async ({ reviewRequest, rendered }) => {
        const workspace = inspectClippingWorkspace(config);
        if (!workspace.ready) throw new Error(`Clipping workspace unavailable: ${workspace.reason}.`);
        const requestPath = resolve(
          workspace.paths.manifests,
          rendered.campaign_id,
          rendered.revision_hash,
          rendered.benchmark_id,
          'publication-review-request.json',
        );
        if (existsSync(requestPath)) {
          if (await hashMediaFile(requestPath) !== hashJson(reviewRequest)) {
            throw new Error('Existing publication-review request differs from the accepted media revision.');
          }
        } else {
          await atomicWriteMediaJson(requestPath, reviewRequest);
        }
        return previewRunner({
          inputPath: requestPath,
          benchmarkManifestPath: rendered.manifest_path,
          configPath,
          channelsPath: selectedChannelsPath,
          projectRoot: root,
          runtimeConfig,
          store: campaignStore,
          execute: true,
          postToDiscord: true,
        });
      },
    });
    const attention = [source, production].filter((item) =>
      ['review', 'deferred_resource_busy'].includes(item?.status));
    if (attention.length && runtimeConfig?.channelIds?.clipping) {
      await sendDiscordChannelMessage(runtimeConfig, runtimeConfig.channelIds.clipping, {
        content: `Clipping media needs attention: ${attention.map((item) =>
          `${item.job_type}: ${item.status}`).join('; ')}. See the durable jobs and campaign thread; no publication was approved.`,
      }).catch(() => {});
    }
    return { schema: 'orion-clipping-accepted-media-cycle.v1', source, production };
  } catch (error) {
    if (runtimeConfig?.channelIds?.clipping) {
      await sendDiscordChannelMessage(runtimeConfig, runtimeConfig.channelIds.clipping, {
        content: 'Clipping media worker stopped before completing its cycle. Inspect durable job state; no publication was approved.',
      }).catch(() => {});
    }
    throw error;
  }
}

export async function prepareClippingPublicationReview({
  inputPath,
  benchmarkManifestPath,
  configPath,
  channelsPath = 'services/product-video-agent/publication-channels.example.json',
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  now = new Date(),
} = {}) {
  if (!inputPath) throw new Error('Clipping publication review requires --input <json-file>.');
  if (!benchmarkManifestPath) {
    throw new Error('Clipping publication review requires --benchmark-manifest <json-file>.');
  }
  const root = projectRoot || process.cwd();
  const absoluteInputPath = isAbsolute(inputPath) ? inputPath : resolve(root, inputPath);
  const absoluteBenchmarkPath = isAbsolute(benchmarkManifestPath)
    ? benchmarkManifestPath
    : resolve(root, benchmarkManifestPath);
  const [config, profiles, rawRequest, rawBenchmark, benchmarkManifestSha256] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    loadPublicationChannelProfiles(channelsPath, { projectRoot: root }),
    readFile(absoluteInputPath, 'utf8'),
    readFile(absoluteBenchmarkPath, 'utf8'),
    hashMediaFile(absoluteBenchmarkPath),
  ]);
  const request = ClippingPublicationReviewRequestSchema.parse(JSON.parse(rawRequest));
  if (request.benchmark_manifest_sha256 !== benchmarkManifestSha256) {
    throw new Error('Publication review request does not match the benchmark manifest hash.');
  }
  const benchmarkManifest = JSON.parse(rawBenchmark);
  const channelProfile = config.channel_profiles.find(
    (profile) => profile.key === request.channel_profile_key,
  );
  if (!channelProfile) throw new Error(`Unknown clipping channel profile: ${request.channel_profile_key}`);
  const previewAccountKey = String(channelProfile.review.preview.account_key || '').trim();
  if (!previewAccountKey) {
    throw new Error(`Channel profile ${channelProfile.key} has no preview account mapping.`);
  }
  const publicationProfile = findPublicationChannelProfile(profiles, previewAccountKey);
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  const campaignRow = await campaignStore.getCampaignRevision({
    campaignId: benchmarkManifest.campaign_id,
    revisionHash: benchmarkManifest.revision_hash,
  });
  if (!campaignRow) throw new Error('Benchmark campaign revision was not found.');
  const searchProfile = config.search_profiles.find(
    (profile) => profile.key === campaignRow.search_profile_key,
  );
  if (!searchProfile || searchProfile.channel_profile_key !== channelProfile.key) {
    throw new Error('Campaign search profile does not match the requested channel profile.');
  }
  const latestCampaign = await campaignStore.getLatestCampaignRevision({
    marketplaceKey: campaignRow.marketplace_key,
    externalCampaignId: campaignRow.external_campaign_id,
  });
  const credentialEnv = publicationProfile.youtube.oauth_refresh_token_env;
  const previewCredentialsAvailable = Boolean(
    credentialEnv && String(runtimeConfig.env?.[credentialEnv] || '').trim(),
  );
  return buildClippingPublicationReviewManifest({
    request,
    benchmarkManifest,
    campaignRow,
    campaignIsLatest: Boolean(
      latestCampaign
      && latestCampaign.id === campaignRow.id
      && latestCampaign.revision_hash === campaignRow.revision_hash
    ),
    channelProfile,
    publicationProfile,
    previewCredentialsAvailable,
    engineEnabled: config.enabled,
    mediaProductionEnabled: config.media.production_enabled,
    now,
  });
}

export async function publishClippingPreviewReview({
  inputPath,
  benchmarkManifestPath,
  configPath,
  channelsPath = 'services/product-video-agent/publication-channels.example.json',
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  publicationStore,
  execute = false,
  postToDiscord = false,
  now = new Date(),
  previewRunner = runClippingPreviewReview,
  dependencies = {},
} = {}) {
  if (!execute) throw new Error('Clipping preview upload requires --execute-supervised-preview.');
  if (!postToDiscord) throw new Error('Clipping preview review requires --post-to-discord.');
  const root = projectRoot || process.cwd();
  const [config, profiles] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    loadPublicationChannelProfiles(channelsPath, { projectRoot: root }),
  ]);
  const manifest = await prepareClippingPublicationReview({
    inputPath,
    benchmarkManifestPath,
    configPath,
    channelsPath,
    projectRoot: root,
    runtimeConfig,
    store,
    now,
  });
  const publicationProfile = findPublicationChannelProfile(profiles, manifest.preview.account_key);
  const workspace = inspectClippingWorkspace(config);
  if (!workspace.ready) throw new Error(`Clipping workspace is unavailable: ${workspace.reason}.`);
  const reviewManifestPath = resolve(
    workspace.paths.manifests,
    manifest.campaign.id,
    manifest.review_id,
    'publication-review-manifest.json',
  );
  await ensureRealDirectoryInside(
    workspace.paths.manifests,
    resolve(workspace.paths.manifests, manifest.campaign.id, manifest.review_id),
    'Publication review manifest directory',
  );
  await atomicWriteMediaJson(reviewManifestPath, manifest);
  return previewRunner({
    manifest,
    reviewManifestPath,
    config,
    publicationProfile,
    runtimeConfig,
    projectRoot: root,
    publicationStore,
    configPath,
    channelsPath,
    now,
    dependencies,
  });
}

export async function executeClippingPublishSubmitWorker({
  configPath,
  channelsPath = 'services/product-video-agent/publication-channels.example.json',
  projectRoot,
  runtimeConfig = loadRuntimeConfig(),
  store,
  publicationStore,
  execute = false,
  workerRunner = runClippingPublishSubmitWorkerOnce,
  dependencies = {},
  acquireBrowserLock,
  now = new Date(),
} = {}) {
  if (!execute) throw new Error('Publish & Submit worker requires --execute-publish-submit.');
  const root = projectRoot || process.cwd();
  const [config, publicationProfiles] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    loadPublicationChannelProfiles(channelsPath, { projectRoot: root }),
  ]);
  const browserLock = tryAcquireContentRewardsBrowserLock({
    projectRoot: root,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (!browserLock.acquired) {
    return {
      status: 'deferred_resource_busy',
      resource: 'content_rewards_browser',
      reason: browserLock.reason,
    };
  }
  try {
    return await workerRunner({
    config,
    runtimeConfig,
    publicationProfiles,
    projectRoot: root,
    store,
    publicationStore,
    dependencies,
    now,
    });
  } finally {
    browserLock.release?.();
  }
}

export async function preflightClippingMarketplaceSubmission({
  inputPath,
  configPath,
  projectRoot,
  env = loadRuntimeConfig().env,
  now = new Date(),
  fsExists,
  cliRunner,
  acquireBrowserLock,
} = {}) {
  if (!inputPath) throw new Error('Marketplace submission preflight requires --input <json-file>.');
  const root = projectRoot || process.cwd();
  const absoluteInputPath = isAbsolute(inputPath) ? inputPath : resolve(root, inputPath);
  const [config, rawRequest] = await Promise.all([
    loadClippingEngineConfig(configPath, root),
    readFile(absoluteInputPath, 'utf8'),
  ]);
  const request = normalizeMarketplaceSubmissionRequest(JSON.parse(rawRequest));
  const marketplace = config.marketplaces.find((item) => item.key === request.marketplace_key);
  if (!marketplace) throw new Error(`Unknown clipping marketplace: ${request.marketplace_key}`);
  const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
  if (!permissionRevision || request.marketplace_permission_revision !== permissionRevision) {
    throw new Error('Marketplace submission request does not match the current permission revision.');
  }
  const adapter = resolveMarketplaceSubmissionAdapter(request.marketplace_key);
  const browserLock = tryAcquireContentRewardsBrowserLock({
    projectRoot: root,
    ...(acquireBrowserLock ? { acquireLock: acquireBrowserLock } : {}),
  });
  if (!browserLock.acquired) {
    return {
      schema: 'orion-marketplace-submission-preflight.v1',
      status: 'deferred_resource_busy',
      reason: browserLock.reason,
    };
  }
  try {
    return await adapter.preflight({
      marketplace,
      request,
      expectedRevision: permissionRevision,
      env,
      asOf: now,
      ...(fsExists ? { fsExists } : {}),
      ...(cliRunner ? { cliRunner } : {}),
      cwd: root,
    });
  } finally {
    browserLock.release?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] || 'validate';
  const configFlagIndex = process.argv.indexOf('--config');
  const configPath = configFlagIndex >= 0 ? process.argv[configFlagIndex + 1] : undefined;
  const inputFlagIndex = process.argv.indexOf('--input');
  const inputPath = inputFlagIndex >= 0 ? process.argv[inputFlagIndex + 1] : undefined;
  const persist = process.argv.includes('--persist');
  const postToDiscord = process.argv.includes('--post-to-discord');
  const enqueue = process.argv.includes('--enqueue');
  const recipeFlagIndex = process.argv.indexOf('--recipe');
  const recipePath = recipeFlagIndex >= 0 ? process.argv[recipeFlagIndex + 1] : undefined;
  const executeLocalBenchmark = process.argv.includes('--execute-local-benchmark');
  const executeSupervisedPreview = process.argv.includes('--execute-supervised-preview');
  const executeSupervisedDiscovery = process.argv.includes('--execute-supervised-discovery');
  const executeInspectionJoin = process.argv.includes('--execute-inspection-join');
  const executeCampaignIntake = process.argv.includes('--execute-campaign-intake');
  const executeSupervisedCycle = process.argv.includes('--execute-supervised-cycle');
  const executePublishSubmit = process.argv.includes('--execute-publish-submit');
  const executeAcceptedMedia = process.argv.includes('--execute-accepted-media');
  const includeDisabledProfiles = process.argv.includes('--include-disabled-profiles');
  const benchmarkManifestFlagIndex = process.argv.indexOf('--benchmark-manifest');
  const benchmarkManifestPath = benchmarkManifestFlagIndex >= 0
    ? process.argv[benchmarkManifestFlagIndex + 1]
    : undefined;
  const channelsFlagIndex = process.argv.indexOf('--channels');
  const channelsPath = channelsFlagIndex >= 0 ? process.argv[channelsFlagIndex + 1] : undefined;
  const result = command === 'validate'
    ? await validateClippingEngine({ configPath })
    : command === 'discover-campaigns'
      ? await discoverClippingCampaigns({
        configPath,
        execute: executeSupervisedDiscovery,
        includeDisabledProfiles,
      })
    : command === 'inspection-join-once'
      ? await executeClippingInspectionJoin({
        configPath,
        execute: executeInspectionJoin,
      })
    : command === 'discover-and-queue'
      ? await discoverAndQueueClippingCampaigns({
        configPath,
        execute: executeSupervisedDiscovery,
        includeDisabledProfiles,
      })
    : command === 'campaign-intake-once'
      ? await executeClippingCampaignIntake({
        configPath,
        execute: executeCampaignIntake,
      })
    : command === 'campaign-cycle'
      ? await executeSupervisedClippingCampaignCycle({
        configPath,
        execute: executeSupervisedCycle,
        includeDisabledProfiles,
        postToDiscord,
      })
    : command === 'shortlist'
      ? await buildClippingCampaignShortlist({ inputPath, configPath })
      : command === 'inspect-campaign'
        ? await inspectClippingCampaign({ inputPath, configPath, persist })
        : command === 'qualify-once'
          ? await qualifyOneClippingCampaign({ configPath, postToDiscord })
          : command === 'provision-workspace'
            ? await provisionClippingWorkspace({ configPath })
            : command === 'prepare-source'
              ? await prepareClippingSource({ inputPath, configPath, enqueue })
              : command === 'accepted-media-once'
                ? await executeAcceptedClippingMediaOnce({
                  configPath, recipePath, channelsPath,
                  execute: executeAcceptedMedia, postToDiscord,
                })
              : command === 'validate-media-recipe'
                ? await validateClippingMediaRecipe({ recipePath })
                : command === 'benchmark-media'
                  ? await benchmarkClippingMedia({
                    inputPath, configPath, recipePath, execute: executeLocalBenchmark,
                  })
                : command === 'prepare-publication-review'
                  ? await prepareClippingPublicationReview({
                    inputPath, benchmarkManifestPath, configPath, channelsPath,
                  })
                  : command === 'publish-preview-review'
                    ? await publishClippingPreviewReview({
                      inputPath,
                      benchmarkManifestPath,
                      configPath,
                      channelsPath,
                      execute: executeSupervisedPreview,
                      postToDiscord,
                    })
                    : command === 'preflight-submission'
                      ? await preflightClippingMarketplaceSubmission({ inputPath, configPath })
                    : command === 'publish-submit-once'
                      ? await executeClippingPublishSubmitWorker({
                        configPath,
                        channelsPath,
                        execute: executePublishSubmit,
                      })
      : (() => { throw new Error(`Unsupported clipping command: ${command}`); })();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
