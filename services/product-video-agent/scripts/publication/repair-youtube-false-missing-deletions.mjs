#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import { findPublicationChannelProfile, loadPublicationChannelProfiles } from '../../src/publication-channels.mjs';
import { SupabasePublicationStore } from '../../src/publication-store.mjs';
import { reconcileAdditionalPlatformPublicationLifecycles } from '../../src/social-publication-targets.mjs';
import { fetchYoutubeVideoStatuses, loadYoutubeClientCredentials } from '../../src/youtube-publication-executor.mjs';
import { buildFalseMissingYoutubeRepairPatch } from '../../src/youtube-missing-reconciliation.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  projectRoot,
} from '../../../../scripts/lib/ruflo-wrapper-utils.mjs';

const SOURCE_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'visibility',
  'preview_url',
  'public_url',
  'external_id',
  'scheduled_for',
  'uploaded_at',
  'published_at',
  'created_at',
  'updated_at',
  'metadata',
].join(',');

const CHILD_SELECT = [
  'id',
  'platform',
  'account_key',
  'status',
  'external_id',
  'scheduled_for',
  'created_at',
  'metadata',
].join(',');

function parsePublicationIds(value = '') {
  const ids = [...new Set(String(value || '').split(',').map((item) => item.trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new Error('Repair requires --publication-ids <id,id,...>.');
  }
  if (ids.length > 100) {
    throw new Error('Repair is bounded to at most 100 explicit publication ids per run.');
  }
  if (ids.some((id) => !/^publication-[a-z0-9]+$/iu.test(id))) {
    throw new Error('Repair publication ids must use the generated publication-<hex> format.');
  }
  return ids;
}

export async function repairFalseMissingYoutubeDeletions(options = {}, dependencies = {}) {
  const publicationIds = parsePublicationIds(options.publicationIds);
  const apply = options.apply === true;
  const asOf = String(options.asOf || new Date().toISOString());
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const profiles = dependencies.profiles || await loadPublicationChannelProfiles(
    options.channelsPath || 'services/product-video-agent/publication-channels.example.json',
    { projectRoot: dependencies.projectRootPath || projectRoot },
  );
  const channelProfile = findPublicationChannelProfile(
    profiles,
    options.channelSelector || 'poke-quizz-youtube',
  );
  const store = dependencies.store || new SupabasePublicationStore({
    supabaseUrl: runtimeConfig.env.SUPABASE_URL,
    apiKey: runtimeConfig.env.SUPABASE_SECRET_KEY || runtimeConfig.env.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: runtimeConfig.runtimePaths?.supabaseEgressLedgerDir,
    telemetryService: 'youtube-reconciliation-repair',
    resourceStateDir: runtimeConfig.runtimePaths?.supabaseResourceStateDir,
    ...(runtimeConfig.supabaseRequestPolicy || {}),
  });
  const sourceRows = await store.fetchPublicationsByIds(publicationIds, {
    select: SOURCE_SELECT,
    queryClass: 'youtube_false_missing_repair_sources',
  });
  const eligibleRows = sourceRows.filter((row) => (
    row.account_key === channelProfile.account_key
    && row.platform === channelProfile.platform
    && row.status === 'deleted'
    && row.metadata?.published_state_reconciled_reason === 'youtube_video_missing'
    && String(row.metadata?.deleted_preview_external_id || '').trim()
  ));
  const clientConfig = dependencies.clientConfig || await loadYoutubeClientCredentials(
    channelProfile.youtube.oauth_client_secret_path,
    dependencies.projectRootPath || projectRoot,
  );
  const refreshToken = dependencies.refreshToken
    || runtimeConfig.env[channelProfile.youtube.oauth_refresh_token_env]
    || '';
  const fetchStatuses = dependencies.fetchYoutubeStatuses || fetchYoutubeVideoStatuses;
  const statuses = await fetchStatuses({
    externalIds: eligibleRows.map((row) => row.metadata.deleted_preview_external_id),
    clientConfig,
    refreshToken,
  });
  const statusById = new Map(statuses.map((status) => [String(status.externalId || ''), status]));
  const repairs = [];

  for (const publication of eligibleRows) {
    const externalId = String(publication.metadata.deleted_preview_external_id || '').trim();
    const liveStatus = statusById.get(externalId) || { externalId, found: false };
    const patch = buildFalseMissingYoutubeRepairPatch(publication, liveStatus, { asOf });
    if (!patch) {
      repairs.push({
        publication_id: publication.id,
        external_id: externalId,
        action: 'skipped',
        reason: liveStatus.found ? `youtube_visibility_${liveStatus.privacyStatus || 'unknown'}` : 'youtube_video_missing',
      });
      continue;
    }
    if (apply) {
      await store.updatePublication(publication.id, patch, {
        currentPublication: publication,
        returnRepresentation: false,
        queryClass: 'youtube_false_missing_repair_update',
      });
    }
    repairs.push({
      publication_id: publication.id,
      external_id: externalId,
      action: apply ? 'repaired' : 'repair_due',
      reason: 'verified_public',
    });
  }

  const repairedIds = repairs
    .filter((repair) => ['repaired', 'repair_due'].includes(repair.action))
    .map((repair) => repair.publication_id);
  let lifecycleResults = [];
  if (apply && repairedIds.length > 0) {
    const childRows = await store.request('video_publications', {
      params: {
        select: CHILD_SELECT,
        'metadata->>source_publication_id': `in.(${repairedIds.map((value) => `"${value}"`).join(',')})`,
        'metadata->source_lifecycle_action_required': 'eq.true',
        limit: '500',
      },
      queryClass: 'youtube_false_missing_repair_children',
    });
    const lifecycle = await reconcileAdditionalPlatformPublicationLifecycles({
      store,
      publications: childRows,
      asOf,
    });
    lifecycleResults = lifecycle.results;
  }

  return {
    apply,
    requested_count: publicationIds.length,
    eligible_count: eligibleRows.length,
    repairs,
    lifecycle_results: lifecycleResults,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await repairFalseMissingYoutubeDeletions({
    publicationIds: getStringOption(options, 'publication-ids', ''),
    channelSelector: getStringOption(options, 'channel', 'poke-quizz-youtube'),
    channelsPath: getStringOption(
      options,
      'channels',
      'services/product-video-agent/publication-channels.example.json',
    ),
    asOf: getStringOption(options, 'as-of', new Date().toISOString()),
    apply: getBooleanOption(options, 'apply', false),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
