#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import { deleteDiscordChannelMessage } from '../../../../scripts/lib/discord-post.mjs';
import { findPublicationChannelProfile, loadPublicationChannelProfiles } from '../../src/publication-channels.mjs';
import { SupabasePublicationStore } from '../../src/publication-store.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  projectRoot,
} from '../../../../scripts/lib/ruflo-wrapper-utils.mjs';

const REPAIR_SELECT = [
  'id',
  'platform',
  'account_key',
  'status',
  'preview_url',
  'public_url',
  'external_id',
  'created_at',
  'updated_at',
  'metadata',
].join(',');

function parsePublicationIds(value = '') {
  const ids = [...new Set(String(value || '').split(',').map((item) => item.trim()).filter(Boolean))];
  if (ids.length === 0) {
    throw new Error('Repair requires --publication-ids <id,id,...>.');
  }
  if (ids.length > 20) {
    throw new Error('Repair is bounded to at most 20 explicit publication ids per run.');
  }
  if (ids.some((id) => !/^publication-[a-z0-9]+$/iu.test(id))) {
    throw new Error('Repair publication ids must use the generated publication-<hex> format.');
  }
  return ids;
}

function hasStoredVideoNotFoundEvidence(publication) {
  const error = String(publication?.metadata?.deleted_preview_delete_error || '');
  return /YouTube delete failed \(404\)/u.test(error) && /"reason"\s*:\s*"videoNotFound"/u.test(error);
}

export function buildYoutubePreviewDeleteRepairPatch(publication, options = {}) {
  const workflowState = String(publication?.metadata?.workflow_state || '').trim().toLowerCase();
  if (workflowState !== 'delete_failed') return null;

  const alreadyDeletedWithoutRemoteId = publication?.status === 'deleted'
    && !String(publication?.external_id || '').trim();
  const videoNotFound = hasStoredVideoNotFoundEvidence(publication);
  if (!alreadyDeletedWithoutRemoteId && !videoNotFound) return null;

  const asOf = String(options.asOf || new Date().toISOString());
  const provenAbsentAt = String(
    publication?.metadata?.deleted_preview_deleted_at
    || publication?.metadata?.delete_attempted_at
    || publication?.metadata?.deleted_at
    || asOf,
  );
  const reason = videoNotFound
    ? 'youtube_video_not_found'
    : 'already_deleted_without_remote_id';

  return {
    status: 'deleted',
    public_url: null,
    external_id: null,
    metadata: {
      ...(publication?.metadata || {}),
      workflow_state: 'deleted',
      deleted_at: String(publication?.metadata?.deleted_at || provenAbsentAt),
      deleted_preview_deleted_at: provenAbsentAt,
      deleted_preview_delete_error: '',
      deleted_preview_already_absent: true,
      delete_reconciled_at: asOf,
      delete_reconciled_reason: reason,
    },
  };
}

export async function repairYoutubePreviewDeleteFailures(options = {}, dependencies = {}) {
  const publicationIds = parsePublicationIds(options.publicationIds);
  const apply = options.apply === true;
  const cleanupDiscord = options.cleanupDiscord === true;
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
    telemetryService: 'youtube-preview-delete-repair',
    resourceStateDir: runtimeConfig.runtimePaths?.supabaseResourceStateDir,
    ...(runtimeConfig.supabaseRequestPolicy || {}),
  });
  const rows = await store.fetchPublicationsByIds(publicationIds, {
    select: REPAIR_SELECT,
    queryClass: 'youtube_preview_delete_repair_sources',
  });
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const deleteDiscordMessage = dependencies.deleteDiscordMessage || deleteDiscordChannelMessage;
  const repairs = [];

  for (const publicationId of publicationIds) {
    const publication = rowsById.get(publicationId);
    if (!publication) {
      repairs.push({ publication_id: publicationId, action: 'skipped', reason: 'not_found' });
      continue;
    }
    if (publication.account_key !== channelProfile.account_key
      || publication.platform !== channelProfile.platform) {
      repairs.push({ publication_id: publicationId, action: 'skipped', reason: 'channel_mismatch' });
      continue;
    }

    const patch = buildYoutubePreviewDeleteRepairPatch(publication, { asOf });
    if (!patch) {
      repairs.push({ publication_id: publicationId, action: 'skipped', reason: 'not_eligible' });
      continue;
    }
    if (apply) {
      await store.updatePublication(publication.id, patch, {
        currentPublication: publication,
        returnRepresentation: false,
        queryClass: 'youtube_preview_delete_repair_update',
      });
    }

    let discordCleanup = { attempted: false, cleaned: false, reason: 'not_requested' };
    const reviewThreadId = String(publication.metadata?.review_thread_id || '').trim();
    const reviewMessageId = String(publication.metadata?.review_message_id || '').trim();
    if (cleanupDiscord && reviewThreadId && reviewMessageId) {
      if (!apply) {
        discordCleanup = { attempted: false, cleaned: false, reason: 'cleanup_due' };
      } else {
        const result = await deleteDiscordMessage(
          runtimeConfig,
          reviewThreadId,
          reviewMessageId,
        );
        discordCleanup = {
          attempted: true,
          cleaned: result?.posted === true || result?.reason === 'discord_api_404',
          reason: result?.posted === true ? 'deleted' : result?.reason || 'delete_failed',
        };
      }
    }

    repairs.push({
      publication_id: publication.id,
      action: apply ? 'repaired' : 'repair_due',
      reason: patch.metadata.delete_reconciled_reason,
      discord_cleanup: discordCleanup,
    });
  }

  return {
    apply,
    cleanup_discord: cleanupDiscord,
    requested_count: publicationIds.length,
    repair_due_count: repairs.filter((repair) => ['repair_due', 'repaired'].includes(repair.action)).length,
    repairs,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await repairYoutubePreviewDeleteFailures({
    publicationIds: getStringOption(options, 'publication-ids', ''),
    channelSelector: getStringOption(options, 'channel', 'poke-quizz-youtube'),
    channelsPath: getStringOption(
      options,
      'channels',
      'services/product-video-agent/publication-channels.example.json',
    ),
    asOf: getStringOption(options, 'as-of', new Date().toISOString()),
    apply: getBooleanOption(options, 'apply', false),
    cleanupDiscord: getBooleanOption(options, 'cleanup-discord', false),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
