import { sendDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';
import { runCampaignIntakeWorkerOnce } from './campaign-intake-worker.mjs';
import { runCampaignQualificationWorkerOnce } from './campaign-review-worker.mjs';
import { runSupervisedCampaignCycle } from './campaign-cycle.mjs';
import { loadClippingEngineConfig } from './config.mjs';
import {
  recoverPreMutationInspectionJoins,
  runInspectionJoinWorkerOnce,
} from './inspection-join-worker.mjs';

export async function executeSupervisedCampaignCycleRuntime({
  configPath,
  projectRoot,
  runtimeConfig,
  marketplaceKey = 'content-rewards',
  includeDisabledProfiles = false,
  store,
  maxSteps,
  discoverAndQueue,
  dependencies = {},
} = {}) {
  if (typeof discoverAndQueue !== 'function') {
    throw new Error('Campaign cycle runtime requires discovery orchestration.');
  }
  const config = await loadClippingEngineConfig(configPath, projectRoot);
  const channelId = String(runtimeConfig?.channelIds?.clipping || '').trim();
  if (!channelId) throw new Error('Campaign cycle requires DISCORD_CLIPPING_CHANNEL_ID.');
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig.env);
  const supervisedConfig = {
    ...config,
    enabled: true,
    search_profiles: config.search_profiles.map((profile) => ({
      ...profile,
      enabled: includeDisabledProfiles ? true : profile.enabled,
    })),
  };
  if (!supervisedConfig.search_profiles.some((profile) => profile.enabled)) {
    throw new Error('Campaign cycle has no enabled search profiles.');
  }
  const stepLimit = maxSteps || Math.min(
    100,
    Math.max(12, Number(config.budgets.max_inspection_joins_per_run || 20) * 4),
  );
  return runSupervisedCampaignCycle({
    discover: dependencies.discover || (() => discoverAndQueue({
      configPath,
      projectRoot,
      runtimeConfig,
      marketplaceKey,
      execute: true,
      includeDisabledProfiles,
      store: campaignStore,
    })),
    recover: dependencies.recover || (() => recoverPreMutationInspectionJoins({
      store: campaignStore,
      limit: config.budgets.max_inspection_joins_per_run,
    })),
    join: dependencies.join || (() => runInspectionJoinWorkerOnce({
      config: supervisedConfig,
      runtimeConfig,
      store: campaignStore,
      projectRoot,
    })),
    intake: dependencies.intake || (() => runCampaignIntakeWorkerOnce({
      config: supervisedConfig,
      runtimeConfig,
      store: campaignStore,
      projectRoot,
    })),
    qualify: dependencies.qualify || (() => runCampaignQualificationWorkerOnce({
      config: supervisedConfig,
      runtimeConfig,
      store: campaignStore,
      projectRoot,
    })),
    runtimeConfig,
    channelId,
    sendDiscord: dependencies.sendDiscord || sendDiscordChannelMessage,
    maxSteps: stepLimit,
  });
}
