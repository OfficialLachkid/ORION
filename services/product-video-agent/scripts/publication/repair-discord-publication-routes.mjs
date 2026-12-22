#!/usr/bin/env node

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import { loadPublicationChannelProfiles } from '../../src/publication-channels.mjs';
import {
  publicationNeedsPublishQueueRoute,
  resolvePublishQueueThreadId,
  syncPublicationReviewMessage,
} from '../../src/publication-review-message-sync.mjs';
import { SupabasePublicationStore } from '../../src/publication-store.mjs';
import {
  hydratePublications,
  normalizeRuntimePublication,
} from '../../src/publication-runtime-snapshot.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  projectRoot,
} from '../../../../scripts/lib/ruflo-wrapper-utils.mjs';

const DEFAULT_LIMIT = 25;
const DEFAULT_PUBLISHED_LOOKBACK_HOURS = 48;
const ROUTE_CANDIDATE_SELECT = [
  'id',
  'video_id',
  'platform',
  'account_key',
  'status',
  'scheduled_for',
  'published_at',
  'created_at',
  'updated_at',
  'workflow_state:metadata->>workflow_state',
  'review_home_thread_id:metadata->>review_home_thread_id',
  'review_thread_id:metadata->>review_thread_id',
  'review_message_id:metadata->>review_message_id',
  'publish_queue_thread_id:metadata->>publish_queue_thread_id',
  'publish_queue_message_id:metadata->>publish_queue_message_id',
  'publish_queue_moved_at:metadata->>publish_queue_moved_at',
].join(',');

function normalizedPositiveInteger(value, fallback, maximum = 100) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(maximum, parsed);
}

function workflowState(publication = {}) {
  return String(
    publication?.metadata?.workflow_state
      || publication?.workflow_state
      || publication?.status
      || '',
  ).trim().toLowerCase();
}

export function selectDiscordRouteRepairCandidates(
  publications = [],
  {
    queueThreadId,
    limit = DEFAULT_LIMIT,
  } = {},
) {
  const normalizedQueueThreadId = String(queueThreadId || '').trim();
  if (!normalizedQueueThreadId) {
    throw new Error('Discord publication route repair requires a configured shared publish queue thread.');
  }
  const normalizedLimit = normalizedPositiveInteger(limit, DEFAULT_LIMIT);
  const candidates = [];
  const seen = new Set();

  for (const publication of Array.isArray(publications) ? publications : []) {
    if (!publication?.id || seen.has(publication.id)) continue;
    const state = workflowState(publication);
    if (!['scheduled', 'published'].includes(state)) continue;
    if (!publicationNeedsPublishQueueRoute(publication, normalizedQueueThreadId)) continue;
    seen.add(publication.id);
    candidates.push({
      ...publication,
      route_repair_state: state,
    });
  }

  return candidates
    .sort((left, right) => {
      if (left.route_repair_state !== right.route_repair_state) {
        return left.route_repair_state === 'scheduled' ? -1 : 1;
      }
      const leftTime = new Date(left.scheduled_for || left.published_at || left.created_at || 0).getTime();
      const rightTime = new Date(right.scheduled_for || right.published_at || right.created_at || 0).getTime();
      return left.route_repair_state === 'scheduled'
        ? leftTime - rightTime
        : rightTime - leftTime;
    })
    .slice(0, normalizedLimit);
}

export async function loadDiscordRouteRepairCandidates({
  store,
  profiles,
  asOf,
  lookbackHours,
  limit,
}) {
  const publishedAfter = new Date(
    new Date(asOf).getTime() - (lookbackHours * 60 * 60 * 1000),
  ).toISOString();
  const rows = [];

  for (const profile of profiles) {
    const [scheduled, published] = await Promise.all([
      store.fetchPublicationsByChannel({
        platform: profile.platform,
        accountKey: profile.account_key,
        status: 'eq.scheduled',
        order: 'scheduled_for.asc.nullslast',
        limit,
        select: ROUTE_CANDIDATE_SELECT,
        queryClass: 'discord_route_repair_scheduled_candidates',
        backgroundRead: true,
      }),
      store.fetchPublicationsByChannel({
        platform: profile.platform,
        accountKey: profile.account_key,
        status: 'eq.published',
        order: 'published_at.desc',
        limit,
        publishedAfter,
        select: ROUTE_CANDIDATE_SELECT,
        queryClass: 'discord_route_repair_recent_published_candidates',
        backgroundRead: true,
      }),
    ]);
    rows.push(...scheduled, ...published);
  }

  return rows.map(normalizeRuntimePublication);
}

export async function repairDiscordPublicationRoutes(options = {}, dependencies = {}) {
  const apply = options.apply === true;
  const asOf = String(options.asOf || new Date().toISOString());
  const limit = normalizedPositiveInteger(options.limit, DEFAULT_LIMIT);
  const lookbackHours = normalizedPositiveInteger(
    options.publishedLookbackHours,
    DEFAULT_PUBLISHED_LOOKBACK_HOURS,
    168,
  );
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const queueThreadId = resolvePublishQueueThreadId(runtimeConfig);
  const profiles = (dependencies.profiles || await loadPublicationChannelProfiles(
    options.channelsPath || 'services/product-video-agent/publication-channels.example.json',
    { projectRoot: dependencies.projectRootPath || projectRoot },
  )).filter((profile) => profile.status === 'active');
  const store = dependencies.store || new SupabasePublicationStore({
    supabaseUrl: runtimeConfig.env.SUPABASE_URL,
    apiKey: runtimeConfig.env.SUPABASE_SECRET_KEY || runtimeConfig.env.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: runtimeConfig.runtimePaths?.supabaseEgressLedgerDir,
    telemetryService: 'discord-publication-route-repair',
    resourceStateDir: runtimeConfig.runtimePaths?.supabaseResourceStateDir,
    ...(runtimeConfig.supabaseRequestPolicy || {}),
  });
  const compactRows = dependencies.publications || await loadDiscordRouteRepairCandidates({
    store,
    profiles,
    asOf,
    lookbackHours,
    limit,
  });
  const candidates = selectDiscordRouteRepairCandidates(compactRows, {
    queueThreadId,
    limit,
  });
  const plan = candidates.map((publication) => ({
    publication_id: publication.id,
    account_key: publication.account_key,
    workflow_state: publication.route_repair_state,
    current_thread_id: String(publication.metadata?.review_thread_id || ''),
    target_thread_id: queueThreadId,
    action: apply ? 'route_repair_pending' : 'route_repair_due',
  }));
  if (!apply || candidates.length === 0) {
    return {
      apply,
      queue_thread_id: queueThreadId,
      candidate_count: candidates.length,
      limit,
      published_lookback_hours: lookbackHours,
      results: plan,
    };
  }

  const hydrated = await hydratePublications(store, candidates);
  const videoIds = [...new Set(hydrated.map((row) => String(row.video_id || '')).filter(Boolean))];
  const videos = await store.fetchVideosByIds(videoIds);
  const videosById = new Map(videos.map((row) => [String(row.id), row]));
  const profilesByAccountKey = new Map(profiles.map((profile) => [profile.account_key, profile]));
  const results = [];

  for (const publication of hydrated) {
    const state = workflowState(publication);
    const videoRow = videosById.get(String(publication.video_id || '')) || null;
    const channelProfile = profilesByAccountKey.get(publication.account_key) || null;
    if (!videoRow || !channelProfile) {
      results.push({
        publication_id: publication.id,
        account_key: publication.account_key,
        workflow_state: state,
        action: 'skipped',
        reason: !videoRow ? 'video_row_missing' : 'channel_profile_missing',
      });
      continue;
    }
    const routeResult = await (dependencies.syncPublicationReviewMessageImpl || syncPublicationReviewMessage)({
      runtimeConfig,
      store,
      publication,
      videoRow,
      channelProfile,
      channelSelector: channelProfile.id,
      asOf,
      forcePublishQueueRouteForRepair: state === 'published',
    });
    results.push({
      publication_id: publication.id,
      account_key: publication.account_key,
      workflow_state: state,
      action: routeResult?.moved ? 'repaired' : 'skipped',
      reason: routeResult?.reason || '',
      route_action: routeResult?.routeAction || 'skipped',
      target_thread_id: routeResult?.threadId || queueThreadId,
      target_message_id: routeResult?.messageId || '',
    });
  }

  return {
    apply,
    queue_thread_id: queueThreadId,
    candidate_count: candidates.length,
    limit,
    published_lookback_hours: lookbackHours,
    results,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = await repairDiscordPublicationRoutes({
    channelsPath: getStringOption(
      options,
      'channels',
      'services/product-video-agent/publication-channels.example.json',
    ),
    asOf: getStringOption(options, 'as-of', new Date().toISOString()),
    limit: getStringOption(options, 'limit', String(DEFAULT_LIMIT)),
    publishedLookbackHours: getStringOption(
      options,
      'published-lookback-hours',
      String(DEFAULT_PUBLISHED_LOOKBACK_HOURS),
    ),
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
