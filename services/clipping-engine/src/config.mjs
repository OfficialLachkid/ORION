import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ClippingEngineConfigSchema } from './schemas.mjs';
import { createMarketplacePermissionRevision } from './automation-policy.mjs';

export const DEFAULT_CLIPPING_CONFIG_PATH = 'config/clipping/engine.example.json';
export const LOCAL_CLIPPING_CONFIG_PATH = 'config/clipping/engine.json';

export async function loadClippingEngineConfig(
  configPath = DEFAULT_CLIPPING_CONFIG_PATH,
  projectRoot = process.cwd(),
) {
  const selectedPath = configPath === DEFAULT_CLIPPING_CONFIG_PATH
    && existsSync(resolve(projectRoot, LOCAL_CLIPPING_CONFIG_PATH))
    ? LOCAL_CLIPPING_CONFIG_PATH : configPath;
  const absolutePath = isAbsolute(selectedPath) ? selectedPath : resolve(projectRoot, selectedPath);
  const parsed = JSON.parse(await readFile(absolutePath, 'utf8'));
  return ClippingEngineConfigSchema.parse(parsed);
}

export function buildClippingConfigSummary(config) {
  return {
    schema_version: config.schema_version,
    enabled: config.enabled,
    media_production_enabled: config.media.production_enabled,
    marketplace_count: config.marketplaces.length,
    channel_profile_count: config.channel_profiles.length,
    review_routes: config.channel_profiles.map((profile) => ({
      channel_profile_key: profile.key,
      discord_thread_id: profile.review.discord_thread_id,
      preview_transport: profile.review.preview.transport,
      preview_account_key: profile.review.preview.account_key,
      preview_enabled: profile.review.preview.enabled,
    })),
    search_profiles: config.search_profiles.map((profile) => ({
      key: profile.key,
      channel_profile_key: profile.channel_profile_key,
      enabled: profile.enabled,
      composition_strategy: profile.composition_strategy,
    })),
    marketplace_permissions: config.marketplaces.map((marketplace) => ({
      key: marketplace.key,
      discovery_mode: marketplace.discovery.mode,
      discovery_approval_revision: createMarketplacePermissionRevision(marketplace, 'discovery') || null,
      inspection_join_mode: marketplace.inspection_join?.mode || null,
      inspection_join_policy_revision:
        createMarketplacePermissionRevision(marketplace, 'inspection_join') || null,
      submission_mode: marketplace.submission.mode,
      submission_policy_revision:
        createMarketplacePermissionRevision(marketplace, 'submission') || null,
    })),
    budgets: config.budgets,
    discovery_allocator: config.discovery_allocator,
  };
}
