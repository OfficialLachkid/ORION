import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { loadRuntimeConfig } from '../lib/runtime-config.mjs';
import { buildCampaignShortlist } from './src/campaign-contract.mjs';
import { buildCampaignShortlistDiscordPayload } from './src/discord-shortlist.mjs';
import { buildClippingConfigSummary, loadClippingEngineConfig } from './src/config.mjs';
import { ClippingCampaignStore } from './src/campaign-store.mjs';
import { runCampaignQualificationWorkerOnce } from './src/campaign-review-worker.mjs';
import { runSupervisedCampaignIntake } from './src/supervised-intake.mjs';
import { inspectClippingWorkspace, prepareLocalClippingSource } from './src/source-workspace.mjs';

export async function validateClippingEngine(options = {}) {
  const config = await loadClippingEngineConfig(options.configPath, options.projectRoot);
  return {
    schema: 'orion-clipping-engine-validation.v1',
    status: 'validated',
    ...buildClippingConfigSummary(config),
  };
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
} = {}) {
  if (!inputPath) throw new Error('Supervised campaign intake requires --input <json-file>.');
  const root = projectRoot || process.cwd();
  const config = await loadClippingEngineConfig(configPath, root);
  const request = JSON.parse(await readFile(resolve(root, inputPath), 'utf8'));
  const persistenceStore = persist ? (store || ClippingCampaignStore.fromEnv(env)) : null;
  return intakeRunner({ request, config, projectRoot: root, env, store: persistenceStore });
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] || 'validate';
  const configFlagIndex = process.argv.indexOf('--config');
  const configPath = configFlagIndex >= 0 ? process.argv[configFlagIndex + 1] : undefined;
  const inputFlagIndex = process.argv.indexOf('--input');
  const inputPath = inputFlagIndex >= 0 ? process.argv[inputFlagIndex + 1] : undefined;
  const persist = process.argv.includes('--persist');
  const postToDiscord = process.argv.includes('--post-to-discord');
  const enqueue = process.argv.includes('--enqueue');
  const result = command === 'validate'
    ? await validateClippingEngine({ configPath })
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
      : (() => { throw new Error(`Unsupported clipping command: ${command}`); })();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
