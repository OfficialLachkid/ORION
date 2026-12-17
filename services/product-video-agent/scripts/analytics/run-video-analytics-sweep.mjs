#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { loadRuntimeConfig } from '../../../lib/runtime-config.mjs';
import { SupabasePublicationStore } from '../../src/publication-store.mjs';
import {
  loadPublicationChannelProfiles,
  resolvePublicationChannelUrl,
} from '../../src/publication-channels.mjs';
import { loadYoutubeClientCredentials } from '../../src/youtube-publication-executor.mjs';
import {
  buildChannelVideoAnalyticsDigest,
  buildVideoAnalyticsOverviewDigest,
  buildVideoAnalyticsThreadName,
  resolveVideoAnalyticsCapturePlan,
} from '../../src/video-analytics.mjs';
import {
  appendAnalyticsSnapshot,
  buildAnalyticsSnapshotHistory,
  fetchAnalyticsSnapshotHistory,
  mergeAnalyticsSnapshotRows,
  retryAnalyticsOperation,
} from '../../src/analytics/snapshot-reader.mjs';
import {
  createYoutubeAnalyticsAccessToken,
  fetchYoutubePublicationMetrics,
  fetchYoutubeVideoStatisticsMap,
} from '../../src/analytics/youtube-adapter.mjs';
import {
  FACEBOOK_REELS_PLATFORM,
  INSTAGRAM_REELS_PLATFORM,
  TIKTOK_VIDEO_PLATFORM,
  buildSocialAccountDigests,
  buildSocialOverviewEmbed,
  buildTikTokCadenceDigest,
  buildTikTokCadenceEmbed,
  fetchSocialPlatformData,
  listSocialDigestAccounts,
} from '../../src/analytics/social-digest.mjs';
import { sendDiscordChannelMessage } from '../../../../scripts/lib/discord-post.mjs';
import { writeJsonFileAtomic } from '../../../lib/atomic-json-file.mjs';
import {
  loadCachedChannelPublications,
  loadCachedRowsByIds,
  publicationCatalogCachePath,
  resolveProductVideoCacheRoot,
} from '../../src/publication-catalog-cache.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  printInfo,
  printUsage,
  printWarn,
  projectRoot,
} from '../../../../scripts/lib/ruflo-wrapper-utils.mjs';

const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
const DEFAULT_STATE_PATH = 'data/runtime/product-video-agent/video-analytics-discord-state.json';
const DEFAULT_SNAPSHOT_CACHE_PATH = 'data/runtime/product-video-agent/video-analytics-snapshot-cache.json';
const DEFAULT_CHANNELS_PATH = 'services/product-video-agent/publication-channels.example.json';
const DEFAULT_DIGEST_WINDOW_DAYS = 7;
const DEFAULT_DIGEST_WEEKDAY = 1;
const DEFAULT_DIGEST_HOUR = 9;
const DEFAULT_DIGEST_MODE = 'weekly';
const DEFAULT_POST_TARGET = 'shared';
const DEFAULT_REQUEST_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 1500;
const ANALYTICS_MAX_CAPTURE_CADENCE_DAYS = 7;
const ANALYTICS_HISTORY_BASELINE_BUFFER_DAYS = 1;
const ANALYTICS_CACHE_QUERY_OVERLAP_MINUTES = 10;
const THREAD_AUTO_ARCHIVE_DURATION_MINUTES = 10080;

const ANALYTICS_PUBLICATION_SELECT = [
  'id',
  'video_id',
  'status',
  'title',
  'external_id',
  'published_at',
  'uploaded_at',
  'created_at',
  'updated_at',
  'template_id:metadata->>template_id',
  'type_pair:metadata->type_pair',
  'background_path:metadata->>background_path',
  'render_path:metadata->>render_path',
  'hook:metadata->>hook',
  'selected_subject_count:metadata->>selected_subject_count',
].join(',');

const ANALYTICS_VIDEO_SELECT = [
  'id',
  'template_key',
  'template_id:render->>template_id',
  'type_pair:render->type_pair',
  'source_type_pair:source_data->type_pair',
  'background_path:source_data->>background_path',
  'hook:selected_script->>hook',
  'selected_subject_count:score->>selected_subject_count',
  'render_output_path:render->>output_path',
].join(',');

function getNumberOption(options, key, fallbackValue) {
  const rawValue = getStringOption(options, key, '');
  if (!rawValue) {
    return fallbackValue;
  }
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) ? parsed : fallbackValue;
}

function toDateOrNull(value) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return null;
  }
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}

function formatNumber(value, options = {}) {
  if (value === null || value === undefined || value === '') {
    return 'n/a';
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 'n/a';
  }
  return new Intl.NumberFormat('en-US', options).format(number);
}

function formatMetric(value, digits = 1) {
  if (value === null || value === undefined || value === '') {
    return 'n/a';
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return 'n/a';
  }
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(number);
}

function hasFiniteMetric(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

function formatMetricWithSuffix(value, suffix, digits = 1) {
  return hasFiniteMetric(value) ? `${formatMetric(value, digits)}${suffix}` : 'n/a';
}

function formatDigestDate(value) {
  const parsed = toDateOrNull(value);
  if (!parsed) {
    return 'unknown-date';
  }
  return parsed.toISOString().slice(0, 10);
}

function normalizeDigestMode(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'on_demand' ? 'on_demand' : DEFAULT_DIGEST_MODE;
}

function normalizePostTarget(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'corresponding' ? 'corresponding' : DEFAULT_POST_TARGET;
}

function buildYoutubeVideoUrl(externalId) {
  const normalized = String(externalId || '').trim();
  if (!normalized) {
    return '';
  }
  return `https://www.youtube.com/watch?v=${encodeURIComponent(normalized)}`;
}

function formatDigestDateTime(value) {
  const parsed = toDateOrNull(value);
  if (!parsed) {
    return 'unknown';
  }
  return parsed.toISOString().slice(0, 16).replace('T', ' ');
}

function formatVideoLink(video = {}) {
  const title = String(video?.title || '').trim() || video?.type_pair || 'Untitled video';
  const url = buildYoutubeVideoUrl(video?.external_id);
  return url ? `[${title}](${url})` : title;
}

function formatVideoMetricLine(video = {}, options = {}) {
  const segments = [
    formatVideoLink(video),
    `${formatNumber(video?.views)} views`,
  ];
  if (hasFiniteMetric(video?.avg_view_duration_sec)) {
    segments.push(`AVD ${formatMetric(video.avg_view_duration_sec)}s`);
  }
  if (hasFiniteMetric(video?.avg_view_percentage)) {
    segments.push(`AVP ${formatMetric(video.avg_view_percentage)}%`);
  }
  if (options.includeTemplate && video?.template_label && video.template_label !== 'Unknown') {
    segments.push(video.template_label);
  }
  if (options.includeTypePair && video?.type_pair && video.type_pair !== 'Unknown') {
    segments.push(video.type_pair);
  }
  if (options.includeBackground && video?.background_style && video.background_style !== 'Unknown') {
    segments.push(video.background_style);
  }
  if (options.includePublishedAt && video?.published_at) {
    segments.push(formatDigestDate(video.published_at));
  }
  return `- ${segments.join(' | ')}`;
}

function formatLeaderboardField(videos = [], options = {}) {
  if (!Array.isArray(videos) || videos.length === 0) {
    return 'n/a';
  }
  return videos.map((video) => formatVideoMetricLine(video, options)).join('\n');
}

function formatInsightGroupLine(group = {}) {
  const segments = [
    `${group.label} (n=${formatNumber(group.video_count)})`,
    `avg ${formatNumber(group.average_views)} views`,
  ];
  if (hasFiniteMetric(group.median_avg_view_percentage)) {
    segments.push(`AVP ${formatMetric(group.median_avg_view_percentage)}%`);
  }
  return `- ${segments.join(' | ')}`;
}

function formatInsightField(groupSummary = {}, options = {}) {
  const strongest = Array.isArray(groupSummary?.strongest) ? groupSummary.strongest : [];
  const weakest = Array.isArray(groupSummary?.weakest) ? groupSummary.weakest : [];
  if (strongest.length === 0) {
    return 'Need more data in this window.';
  }

  const lines = strongest.slice(0, options.limit || 2).map((group) => formatInsightGroupLine(group));
  const weakestCandidate = weakest.find((group) => !strongest.some((strong) => strong.key === group.key));
  if (weakestCandidate) {
    lines.push(`Watch: ${formatInsightGroupLine(weakestCandidate).replace(/^- /u, '')}`);
  }
  return lines.join('\n');
}

function formatBestPerformerLine(bestPerformer, windowDays = 7) {
  const normalizedWindowDays = Number.isFinite(Number(windowDays)) ? Number(windowDays) : 7;
  if (!bestPerformer) {
    return `- Best performer (${normalizedWindowDays}D): n/a`;
  }

  const performerTitle = String(bestPerformer.title || '').trim() || bestPerformer.type_pair || 'Untitled video';
  const performerUrl = buildYoutubeVideoUrl(bestPerformer.external_id);
  const performerLabel = performerUrl
    ? `[${performerTitle}](${performerUrl})`
    : performerTitle;

  return `- Best performer (${normalizedWindowDays}D): ${performerLabel} (${formatNumber(bestPerformer.views)} views)`;
}

function normalizeChannelProfiles(profiles, channelSelector = '') {
  const activeProfiles = profiles.filter((profile) => profile.status === 'active' && profile.platform === 'youtube_shorts');
  const normalizedSelector = String(channelSelector || '').trim();
  if (!normalizedSelector) {
    return activeProfiles;
  }
  return activeProfiles.filter((profile) => (
    profile.id === normalizedSelector || profile.account_key === normalizedSelector
  ));
}

function formatCollectionWarnings(warnings = []) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return '';
  }
  return warnings.slice(0, 10).map((warning) => {
    const label = warning.account_key || warning.channel_id || 'unknown channel';
    const detail = String(warning.error || warning.reason || 'collection incomplete').slice(0, 180);
    return `- ${label}: ${detail}`;
  }).join('\n').slice(0, 1000);
}

function formatThresholdCrossings(crossings = []) {
  if (!Array.isArray(crossings) || crossings.length === 0) {
    return 'No newly observed 10k milestones in this window.';
  }
  return crossings.slice(0, 10).map((crossing) => (
    `${formatVideoMetricLine(crossing)} | reached 10k ${formatDigestDate(crossing.crossed_at)}`
  )).join('\n').slice(0, 1000);
}

function buildSignalQualityText(digest) {
  const warnings = [];
  if (digest.videos_with_snapshots_count < digest.new_videos_count) {
    warnings.push(`${digest.new_videos_count - digest.videos_with_snapshots_count} video(s) missing snapshots`);
  }
  if (digest.retention_metrics_pending_count > 0) {
    warnings.push(`${digest.retention_metrics_pending_count} recent video(s) awaiting YouTube retention data`);
  }
  if (warnings.length > 0) {
    return `Partial signal: ${warnings.join('; ')}.`;
  }
  return digest.insufficient_data
    ? 'Insufficient data. Treat the thread insights as directional only.'
    : 'Usable signal. Keep this recommendation-only until more windows confirm the pattern.';
}

function buildOverviewEmbed(overview, channelDigests = [], options = {}) {
  const digestMode = normalizeDigestMode(options.digestMode);
  const windowLabel = `${overview.window_days}D`;
  const titlePrefix = digestMode === 'weekly'
    ? 'Weekly YouTube Analytics Digest'
    : 'YouTube Analytics Digest';
  const fields = channelDigests.slice(0, 25).map((digest) => ({
    name: `${digest.channel_name} (${digest.account_key})`,
    value: [
      digest.channel_url
        ? `- Channel: [${digest.channel_name}](${digest.channel_url})`
        : `- Channel: ${digest.channel_name}`,
      `- New videos (${windowLabel}): ${digest.new_videos_count}`,
      `- Views (${windowLabel}): ${formatNumber(digest.total_views)}`,
      `- Views (all time): ${formatNumber(digest.all_time_views)}`,
      formatBestPerformerLine(digest.best_performer, overview.window_days),
      `- Median views: ${formatNumber(digest.median_views)}`,
      `- Median AVD: ${formatMetricWithSuffix(digest.median_avg_view_duration_sec, 's')}`,
      `- Median AVP: ${formatMetricWithSuffix(digest.median_avg_view_percentage, '%')}`,
      `- Snapshot coverage: ${formatNumber(digest.videos_with_snapshots_count)}/${formatNumber(digest.new_videos_count)}`,
      `- Retention pending: ${formatNumber(digest.retention_metrics_pending_count)}`,
      `- Latest capture: ${formatDigestDateTime(digest.latest_snapshot_at)} UTC`,
      `- Signal: ${digest.retention_metrics_pending_count > 0 || digest.videos_with_snapshots_count < digest.new_videos_count ? 'partial' : (digest.insufficient_data ? 'insufficient data' : 'usable')}`,
    ].join('\n'),
    inline: false,
  }));
  const collectionWarnings = Array.isArray(options.collectionWarnings) ? options.collectionWarnings : [];
  if (collectionWarnings.length > 0) {
    fields.unshift({
      name: 'Collection warnings',
      value: formatCollectionWarnings(collectionWarnings),
      inline: false,
    });
  }

  return {
    embeds: [
      {
        title: `${titlePrefix} (${overview.window_days}d) | ${formatDigestDate(overview.as_of)}`,
        description: [
          `Channels: **${overview.channel_count}**`,
          `New videos (${windowLabel}): **${formatNumber(overview.total_new_videos_count)}**`,
          `Videos with snapshots (${windowLabel}): **${formatNumber(overview.total_videos_with_snapshots_count)}**`,
          `Reached 10k views (${windowLabel}): **${formatNumber(overview.total_crossed_10k_views_count)}**`,
          `Retention metrics pending: **${formatNumber(overview.total_retention_metrics_pending_count)}**`,
          `Combined views (${windowLabel}): **${formatNumber(overview.total_views)}**`,
          `Total views (all time): **${formatNumber(overview.total_all_time_views)}**`,
          `Collection status: **${collectionWarnings.length > 0 ? 'degraded - automatic retry pending' : 'complete'}**`,
        ].join('\n'),
        color: collectionWarnings.length > 0 ? 0xd4a017 : 0x1f7a3a,
        fields,
      },
    ],
  };
}

function buildChannelDigestEmbed(digest) {
  const windowLabel = `${digest.window_days}D`;
  const bestLabel = digest.best_performer
    ? formatVideoMetricLine(digest.best_performer, { includeTemplate: true, includeTypePair: true })
    : 'n/a';
  const worstLabel = digest.worst_performer
    ? formatVideoMetricLine(digest.worst_performer, { includeTemplate: true, includeTypePair: true })
    : 'n/a';

  return {
    embeds: [
      {
        title: `${digest.channel_name} Drilldown (${digest.window_days}d) | ${formatDigestDate(digest.window_end)}`,
        description: digest.new_videos_count > 0
          ? [
              `Recommendation-only readout for the last **${digest.window_days}** days.`,
              `Window: **${formatDigestDate(digest.window_start)}** to **${formatDigestDate(digest.window_end)}**`,
            ].join('\n')
          : `No published videos landed in the last ${digest.window_days} days.`,
        color: digest.insufficient_data ? 0xd4a017 : 0x1f7a3a,
        fields: [
          {
            name: 'Window Snapshot',
            value: [
              `- New videos (${windowLabel}): ${formatNumber(digest.new_videos_count)}`,
              `- Videos with snapshots: ${formatNumber(digest.videos_with_snapshots_count)}`,
              `- Reached 10k views: ${formatNumber(digest.crossed_10k_views_count)}`,
              `- Retention metrics pending: ${formatNumber(digest.retention_metrics_pending_count)}`,
              `- Latest capture: ${formatDigestDateTime(digest.latest_snapshot_at)} UTC`,
              `- Combined views (${windowLabel}): ${formatNumber(digest.total_views)}`,
              `- Total views (all time): ${formatNumber(digest.all_time_views)}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: '10k Milestones',
            value: formatThresholdCrossings(digest.crossed_10k_views),
            inline: false,
          },
          {
            name: 'Median Performance',
            value: [
              `- Median views: ${formatNumber(digest.median_views)}`,
              `- Median AVD: ${formatMetricWithSuffix(digest.median_avg_view_duration_sec, 's')}`,
              `- Median AVP: ${formatMetricWithSuffix(digest.median_avg_view_percentage, '%')}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: 'Engagement Totals',
            value: [
              `- Likes: ${formatNumber(digest.total_likes)}`,
              `- Comments: ${formatNumber(digest.total_comments)}`,
              `- Shares: ${formatNumber(digest.total_shares)}`,
              `- Subs gained/lost: ${formatNumber(digest.total_subscribers_gained)} / ${formatNumber(digest.total_subscribers_lost)}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: 'Best Performer',
            value: bestLabel,
            inline: false,
          },
          {
            name: 'Weakest Performer',
            value: worstLabel,
            inline: false,
          },
          {
            name: 'Signal Quality',
            value: buildSignalQualityText(digest),
            inline: false,
          },
        ],
        footer: { text: `${digest.account_key} | ${digest.platform}` },
        timestamp: digest.window_end,
      },
      {
        title: `${digest.channel_name} Winners, Losers, and Recent Uploads`,
        color: 0x3562c8,
        fields: [
          {
            name: 'Recent Winners',
            value: formatLeaderboardField(digest.recent_winners, {
              includeTemplate: true,
              includeTypePair: true,
            }),
            inline: false,
          },
          {
            name: 'Needs Attention',
            value: formatLeaderboardField(digest.recent_losers, {
              includeTemplate: true,
              includeTypePair: true,
            }),
            inline: false,
          },
          {
            name: 'Recent Upload Breakdown',
            value: formatLeaderboardField(digest.publications.slice().sort((left, right) => (
              (new Date(right.published_at || 0)).valueOf() - (new Date(left.published_at || 0)).valueOf()
            )).slice(0, 5), {
              includeTemplate: true,
              includeTypePair: true,
              includeBackground: true,
              includePublishedAt: true,
            }),
            inline: false,
          },
        ],
      },
      {
        title: `${digest.channel_name} Content Insights`,
        description: [
          'Grouped by production choices already tracked in the publication data.',
          'This is recommendation-only and does not change scheduling or selection weights automatically.',
        ].join('\n'),
        color: 0x7a4cc8,
        fields: [
          {
            name: 'Templates',
            value: formatInsightField(digest.content_insights?.templates, { limit: 2 }),
            inline: false,
          },
          {
            name: 'Type Pairs',
            value: formatInsightField(digest.content_insights?.type_pairs, { limit: 2 }),
            inline: false,
          },
          {
            name: 'Hooks',
            value: formatInsightField(digest.content_insights?.hooks, { limit: 2 }),
            inline: false,
          },
          {
            name: 'Background Styles',
            value: formatInsightField(digest.content_insights?.background_styles, { limit: 2 }),
            inline: false,
          },
        ],
        footer: { text: `Updated ${formatDigestDateTime(digest.window_end)} UTC` },
      },
    ],
  };
}

function buildThreadAnchorMessage(channelProfile) {
  return {
    content: `Analytics thread for **${channelProfile.name}** (${channelProfile.account_key}).`,
  };
}

function getIsoWeekKey(value) {
  const date = toDateOrNull(value) || new Date();
  const utcDate = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNumber);
  const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1));
  const weekNumber = Math.ceil((((utcDate - yearStart) / 86400000) + 1) / 7);
  return `${utcDate.getUTCFullYear()}-W${String(weekNumber).padStart(2, '0')}`;
}

function shouldPostWeeklyDigest({
  asOf,
  state,
  forceDigest = false,
  digestWeekday = DEFAULT_DIGEST_WEEKDAY,
  digestHour = DEFAULT_DIGEST_HOUR,
}) {
  if (forceDigest) {
    return true;
  }

  const now = toDateOrNull(asOf) || new Date();
  if (now.getDay() !== digestWeekday || now.getHours() < digestHour) {
    return false;
  }

  return getIsoWeekKey(now) !== getIsoWeekKey(state?.last_weekly_digest_at);
}

async function loadState(statePath) {
  try {
    return JSON.parse(await readFile(statePath, 'utf8'));
  } catch {
    return {
      last_weekly_digest_at: '',
      analytics_threads: {},
    };
  }
}

async function saveState(statePath, state) {
  await writeJsonFileAtomic(statePath, state);
}

async function loadAnalyticsSnapshotCache(cachePath) {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (parsed?.schema_version !== '1.0' || !parsed.channels || typeof parsed.channels !== 'object') {
      return { schema_version: '1.0', channels: {} };
    }
    return parsed;
  } catch {
    return { schema_version: '1.0', channels: {} };
  }
}

async function saveAnalyticsSnapshotCache(cachePath, cache) {
  await writeJsonFileAtomic(cachePath, cache, { pretty: false });
}

function toTimestamp(value) {
  const parsed = new Date(String(value || ''));
  return Number.isNaN(parsed.valueOf()) ? null : parsed.valueOf();
}

export function resolveAnalyticsSnapshotQueryPlan({
  publications = [],
  cachedChannel = null,
  retainedAfter,
} = {}) {
  const normalizedPublications = Array.isArray(publications) ? publications : [];
  const retainedAfterTimestamp = toTimestamp(retainedAfter);
  const cachedRetainedAfterTimestamp = toTimestamp(cachedChannel?.retained_after);
  const syncedThroughTimestamp = toTimestamp(cachedChannel?.synced_through);
  const cacheCoversWindow = retainedAfterTimestamp !== null
    && cachedRetainedAfterTimestamp !== null
    && cachedRetainedAfterTimestamp <= retainedAfterTimestamp
    && syncedThroughTimestamp !== null;

  if (!cacheCoversWindow) {
    return {
      cachedSnapshots: [],
      fullPublications: normalizedPublications,
      incrementalPublications: [],
      incrementalCapturedAfter: retainedAfter,
    };
  }

  const cachedPublicationIds = new Set(
    (Array.isArray(cachedChannel?.publication_ids) ? cachedChannel.publication_ids : [])
      .map((value) => String(value || '').trim())
      .filter(Boolean),
  );
  const fullPublications = normalizedPublications.filter((publication) => (
    !cachedPublicationIds.has(String(publication?.id || '').trim())
  ));
  const incrementalPublications = normalizedPublications.filter((publication) => (
    cachedPublicationIds.has(String(publication?.id || '').trim())
  ));
  const overlapTimestamp = syncedThroughTimestamp - (ANALYTICS_CACHE_QUERY_OVERLAP_MINUTES * 60 * 1000);
  const incrementalTimestamp = Math.max(retainedAfterTimestamp, overlapTimestamp);

  return {
    cachedSnapshots: Array.isArray(cachedChannel?.snapshots) ? cachedChannel.snapshots : [],
    fullPublications,
    incrementalPublications,
    incrementalCapturedAfter: new Date(incrementalTimestamp).toISOString(),
  };
}

async function createDiscordThreadFromMessage({
  runtimeConfig,
  analyticsChannelId,
  messageId,
  name,
  fetchImpl = globalThis.fetch,
}) {
  const token = runtimeConfig?.env?.DISCORD_BOT_TOKEN || '';
  if (!token) {
    throw new Error('Discord thread creation requires DISCORD_BOT_TOKEN.');
  }

  const response = await fetchImpl(`${DISCORD_API_BASE_URL}/channels/${analyticsChannelId}/messages/${messageId}/threads`, {
    method: 'POST',
    headers: {
      Authorization: `Bot ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name,
      auto_archive_duration: THREAD_AUTO_ARCHIVE_DURATION_MINUTES,
    }),
  });
  if (!response.ok) {
    throw new Error(`Discord thread creation failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

async function ensureAnalyticsThread({
  runtimeConfig,
  analyticsChannelId,
  channelProfile,
  state,
  sendDiscordMessage,
  fetchImpl = globalThis.fetch,
}) {
  state.analytics_threads = state.analytics_threads || {};
  const existing = state.analytics_threads?.[channelProfile.id];
  if (existing?.thread_id) {
    return existing.thread_id;
  }

  const anchor = await sendDiscordMessage(
    runtimeConfig,
    analyticsChannelId,
    buildThreadAnchorMessage(channelProfile),
    { fetch: fetchImpl },
  );
  if (!anchor.posted || !anchor.messageId) {
    throw new Error(`Could not create analytics anchor message for ${channelProfile.account_key}.`);
  }

  const thread = await createDiscordThreadFromMessage({
    runtimeConfig,
    analyticsChannelId,
    messageId: anchor.messageId,
    name: buildVideoAnalyticsThreadName(channelProfile),
    fetchImpl,
  });

  state.analytics_threads[channelProfile.id] = {
    thread_id: String(thread?.id || '').trim(),
    anchor_message_id: anchor.messageId,
    channel_name: channelProfile.name,
    account_key: channelProfile.account_key,
    created_at: new Date().toISOString(),
  };
  return state.analytics_threads[channelProfile.id].thread_id;
}

async function fetchVideoRowsById(store, publications = [], options = {}) {
  const videoIds = [...new Set(
    (Array.isArray(publications) ? publications : [])
      .map((publication) => String(publication?.video_id || '').trim())
      .filter(Boolean),
  )];
  if (videoIds.length === 0) {
    return new Map();
  }

  let videoRows = [];
  if (typeof store.fetchVideosByIds === 'function') {
    if (options.cachePath) {
      const cached = await loadCachedRowsByIds({
        cachePath: options.cachePath,
        scope: JSON.stringify({ select: ANALYTICS_VIDEO_SELECT, channelId: options.channelId || '' }),
        ids: videoIds,
        asOf: options.asOf,
        fetchRows: (ids) => store.fetchVideosByIds(ids, { select: ANALYTICS_VIDEO_SELECT }),
        onStale: options.onStale,
        onCacheWriteError: options.onCacheWriteError,
      });
      videoRows = cached.rows;
    } else {
      videoRows = await store.fetchVideosByIds(videoIds, {
        select: ANALYTICS_VIDEO_SELECT,
      });
    }
  } else if (typeof store.fetchVideoById === 'function') {
    videoRows = await Promise.all(videoIds.map(async (videoId) => {
      try {
        return await store.fetchVideoById(videoId);
      } catch {
        return null;
      }
    }));
  }

  return new Map(
    (Array.isArray(videoRows) ? videoRows : [])
      .filter(Boolean)
      .map((row) => [String(row?.id || '').trim(), row]),
  );
}

async function buildSocialDigestBundles({
  store,
  profiles,
  asOf,
  windowDays,
  digestMode,
}) {
  if (normalizeDigestMode(digestMode) !== 'weekly') {
    return [];
  }

  const bundles = [];
  const fullPlatforms = [INSTAGRAM_REELS_PLATFORM, FACEBOOK_REELS_PLATFORM];
  for (const platform of fullPlatforms) {
    const accounts = listSocialDigestAccounts(profiles, platform);
    if (accounts.length === 0) continue;
    try {
      const { publications, latestSnapshotsByPublicationId } = await fetchSocialPlatformData({
        store,
        platform,
        accounts,
        asOf,
        windowDays,
      });
      const accountDigests = buildSocialAccountDigests({
        accounts,
        publications,
        latestSnapshotsByPublicationId,
        platform,
        asOf,
        windowDays,
      });
      bundles.push({ kind: 'full', platform, accountDigests });
    } catch (error) {
      printWarn(`Failed to build ${platform} digest: ${error?.message || error}`);
    }
  }

  const tiktokAccounts = listSocialDigestAccounts(profiles, TIKTOK_VIDEO_PLATFORM);
  if (tiktokAccounts.length > 0) {
    try {
      const { publications } = await fetchSocialPlatformData({
        store,
        platform: TIKTOK_VIDEO_PLATFORM,
        accounts: tiktokAccounts,
        asOf,
        windowDays,
        withSnapshots: false,
      });
      const cadenceDigest = buildTikTokCadenceDigest({
        accounts: tiktokAccounts,
        publications,
        asOf,
        windowDays,
      });
      bundles.push({ kind: 'cadence', platform: TIKTOK_VIDEO_PLATFORM, cadenceDigest });
    } catch (error) {
      printWarn(`Failed to build tiktok cadence digest: ${error?.message || error}`);
    }
  }

  return bundles;
}

async function postSocialDigests({
  runtimeConfig,
  postedChannelId,
  socialDigestBundles,
  asOf,
  windowDays,
  sendDiscordMessage,
  fetchImpl,
}) {
  if (!Array.isArray(socialDigestBundles) || socialDigestBundles.length === 0) {
    return;
  }
  for (const bundle of socialDigestBundles) {
    if (!bundle || typeof bundle !== 'object') continue;
    if (bundle.kind === 'cadence') {
      if (!bundle.cadenceDigest || bundle.cadenceDigest.account_count === 0) continue;
      await sendDiscordMessage(
        runtimeConfig,
        postedChannelId,
        buildTikTokCadenceEmbed(bundle.cadenceDigest),
        { fetch: fetchImpl },
      );
      continue;
    }
    if (!Array.isArray(bundle.accountDigests) || bundle.accountDigests.length === 0) continue;
    await sendDiscordMessage(
      runtimeConfig,
      postedChannelId,
      buildSocialOverviewEmbed(bundle.accountDigests, {
        platform: bundle.platform,
        asOf,
        windowDays,
      }),
      { fetch: fetchImpl },
    );
  }
}

async function postWeeklyDigest({
  runtimeConfig,
  analyticsChannelId,
  channelDigests,
  asOf,
  windowDays,
  state,
  postChannelThreads = false,
  sendDiscordMessage,
  fetchImpl = globalThis.fetch,
  digestMode = DEFAULT_DIGEST_MODE,
  postTarget = DEFAULT_POST_TARGET,
  collectionWarnings = [],
  markWeeklyComplete = true,
  socialDigestBundles = [],
}) {
  const overview = buildVideoAnalyticsOverviewDigest({
    channelDigests,
    asOf,
    windowDays,
  });

  let postedChannelId = analyticsChannelId;
  if (normalizePostTarget(postTarget) === 'corresponding' && channelDigests.length === 1) {
    const digest = channelDigests[0];
    postedChannelId = await ensureAnalyticsThread({
      runtimeConfig,
      analyticsChannelId,
      channelProfile: {
        id: digest.channel_id,
        name: digest.channel_name,
        account_key: digest.account_key,
      },
      state,
      sendDiscordMessage,
      fetchImpl,
    });
  }

  await sendDiscordMessage(
    runtimeConfig,
    postedChannelId,
    buildOverviewEmbed(overview, channelDigests, { digestMode, collectionWarnings }),
    { fetch: fetchImpl },
  );

  await postSocialDigests({
    runtimeConfig,
    postedChannelId,
    socialDigestBundles,
    asOf,
    windowDays,
    sendDiscordMessage,
    fetchImpl,
  });

  if (!postChannelThreads) {
    if (normalizeDigestMode(digestMode) === 'weekly' && markWeeklyComplete) {
      state.last_weekly_digest_at = asOf;
    }
    return {
      postedChannelId,
    };
  }

  for (const digest of channelDigests) {
    const threadId = await ensureAnalyticsThread({
      runtimeConfig,
      analyticsChannelId,
      channelProfile: {
        id: digest.channel_id,
        name: digest.channel_name,
        account_key: digest.account_key,
      },
      state,
      sendDiscordMessage,
      fetchImpl,
    });
    await sendDiscordMessage(
      runtimeConfig,
      threadId,
      buildChannelDigestEmbed(digest),
      { fetch: fetchImpl },
    );
  }

  if (normalizeDigestMode(digestMode) === 'weekly' && markWeeklyComplete) {
    state.last_weekly_digest_at = asOf;
  }
  return {
    postedChannelId,
  };
}

export async function runVideoAnalyticsSweep(options = {}, dependencies = {}) {
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const loadProfiles = dependencies.loadPublicationChannelProfiles || loadPublicationChannelProfiles;
  const loadClientCredentials = dependencies.loadYoutubeClientCredentials || loadYoutubeClientCredentials;
  const createAccessToken = dependencies.createYoutubeAnalyticsAccessToken || createYoutubeAnalyticsAccessToken;
  const fetchStatisticsMap = dependencies.fetchYoutubeVideoStatisticsMap || fetchYoutubeVideoStatisticsMap;
  const fetchPublicationMetrics = dependencies.fetchYoutubePublicationMetrics || fetchYoutubePublicationMetrics;
  const sendDiscordMessage = dependencies.sendDiscordChannelMessage || sendDiscordChannelMessage;
  const channelsPath = getStringOption(options, 'channels', DEFAULT_CHANNELS_PATH);
  const channelSelector = getStringOption(options, 'channel', '');
  const asOf = getStringOption(options, 'as-of', new Date().toISOString());
  const statePath = resolve(projectRoot, getStringOption(options, 'state-path', DEFAULT_STATE_PATH));
  const snapshotCachePath = resolve(
    projectRoot,
    getStringOption(options, 'snapshot-cache-path', DEFAULT_SNAPSHOT_CACHE_PATH),
  );
  const publicationCacheRoot = dependencies.publicationCacheRoot || resolveProductVideoCacheRoot(
    runtimeConfig,
    projectRoot,
  );
  const analyticsChannelId = getStringOption(options, 'analytics-channel-id', '')
    || String(runtimeConfig?.channelIds?.orionAnalytics || '').trim();
  const windowDays = getNumberOption(options, 'digest-window-days', DEFAULT_DIGEST_WINDOW_DAYS);
  const postDiscord = getBooleanOption(options, 'post-discord', false);
  const forceDigest = getBooleanOption(options, 'force-digest', false);
  const digestWeekday = getNumberOption(options, 'digest-weekday', DEFAULT_DIGEST_WEEKDAY);
  const digestHour = getNumberOption(options, 'digest-hour', DEFAULT_DIGEST_HOUR);
  const requestMaxAttempts = getNumberOption(options, 'request-attempts', DEFAULT_REQUEST_MAX_ATTEMPTS);
  const retryBaseDelayMs = getNumberOption(options, 'retry-base-delay-ms', DEFAULT_RETRY_BASE_DELAY_MS);
  const digestMode = normalizeDigestMode(getStringOption(options, 'digest-mode', DEFAULT_DIGEST_MODE));
  const postTarget = normalizePostTarget(getStringOption(options, 'post-target', DEFAULT_POST_TARGET));
  const postChannelThreads = getBooleanOption(
    options,
    'post-channel-threads',
    digestMode === 'weekly' || postTarget === 'corresponding',
  );
  const fetchImpl = dependencies.fetchImpl || globalThis.fetch;
  const analyticsHistoryLookbackDays = Math.max(
    ANALYTICS_MAX_CAPTURE_CADENCE_DAYS + ANALYTICS_HISTORY_BASELINE_BUFFER_DAYS,
    Math.ceil(Math.max(0, windowDays))
      + ANALYTICS_MAX_CAPTURE_CADENCE_DAYS
      + ANALYTICS_HISTORY_BASELINE_BUFFER_DAYS,
  );
  const analyticsHistoryCapturedAfter = new Date(
    (toDateOrNull(asOf) || new Date()).valueOf()
      - (analyticsHistoryLookbackDays * 24 * 60 * 60 * 1000),
  ).toISOString();
  const profiles = normalizeChannelProfiles(
    await loadProfiles(channelsPath, { projectRoot }),
    channelSelector,
  );

  const store = dependencies.store || new SupabasePublicationStore({
    supabaseUrl: runtimeConfig.env.SUPABASE_URL,
    apiKey: runtimeConfig.env.SUPABASE_SECRET_KEY || runtimeConfig.env.SUPABASE_PUBLISHABLE_KEY,
    fetchImpl,
    egressLedgerDir: runtimeConfig.runtimePaths?.supabaseEgressLedgerDir,
    telemetryService: 'video_analytics',
    resourceStateDir: runtimeConfig.runtimePaths?.supabaseResourceStateDir,
    ...(runtimeConfig.supabaseRequestPolicy || {}),
  });

  const state = await loadState(statePath);
  const loadSnapshotCache = dependencies.loadAnalyticsSnapshotCache || loadAnalyticsSnapshotCache;
  const saveSnapshotCache = dependencies.saveAnalyticsSnapshotCache || saveAnalyticsSnapshotCache;
  const snapshotCache = await loadSnapshotCache(snapshotCachePath);
  snapshotCache.channels = snapshotCache.channels && typeof snapshotCache.channels === 'object'
    ? snapshotCache.channels
    : {};
  let snapshotCacheDirty = false;
  state.analytics_threads = state.analytics_threads || {};
  const sweepResults = [];
  const publicationsByChannelId = new Map();
  const videoRowsByChannelId = new Map();
  const latestSnapshotsByPublicationId = new Map();
  const analyticsSnapshotsByPublicationId = new Map();
  const completedChannelIds = new Set();
  const collectionWarnings = [];
  const sleepImpl = dependencies.sleep;

  const runWithRetry = (operation, label, channelProfile) => retryAnalyticsOperation(operation, {
    maxAttempts: requestMaxAttempts,
    baseDelayMs: retryBaseDelayMs,
    sleep: sleepImpl,
    onRetry: ({ attempt, delayMs, error }) => {
      printWarn(
        `Retrying ${label} for ${channelProfile.account_key} after attempt ${attempt} in ${delayMs}ms: ${error.message}`,
      );
    },
  });

  for (const channelProfile of profiles) {
    const refreshToken = runtimeConfig.env[channelProfile.youtube.oauth_refresh_token_env] || '';
    if (!refreshToken || !channelProfile.youtube.oauth_client_secret_path) {
      printWarn(`Skipping analytics for ${channelProfile.account_key}: YouTube OAuth is not configured.`);
      sweepResults.push({
        channel_id: channelProfile.id,
        account_key: channelProfile.account_key,
        action: 'skipped',
        reason: 'youtube_oauth_not_configured',
      });
      collectionWarnings.push({
        channel_id: channelProfile.id,
        account_key: channelProfile.account_key,
        reason: 'YouTube OAuth is not configured.',
      });
      continue;
    }

    try {
      const publications = await runWithRetry(async () => {
        if (typeof store.fetchPublicationsByChannel !== 'function') {
          return store.fetchPublishedPublicationsByChannel({
            platform: channelProfile.platform,
            accountKey: channelProfile.account_key,
            select: ANALYTICS_PUBLICATION_SELECT,
          });
        }
        const cached = await loadCachedChannelPublications({
          store,
          cachePath: publicationCatalogCachePath(
            publicationCacheRoot,
            'youtube-analytics-publications',
            channelProfile.platform,
            channelProfile.account_key,
          ),
          purpose: 'youtube_analytics',
          platform: channelProfile.platform,
          accountKey: channelProfile.account_key,
          select: ANALYTICS_PUBLICATION_SELECT,
          fullStatus: 'eq.published',
          queryClass: 'youtube_analytics_publication_catalog',
          asOf,
          includeRow: (row) => String(row?.status || '').toLowerCase() === 'published',
          onStale: (error) => printWarn(`Using stale publication catalog for ${channelProfile.account_key}: ${error.message}`),
          onCacheWriteError: (error) => printWarn(`Could not save publication catalog for ${channelProfile.account_key}: ${error.message}`),
        });
        return cached.rows;
      }, 'published-publication lookup', channelProfile);
      publicationsByChannelId.set(channelProfile.id, publications || []);
      videoRowsByChannelId.set(
        channelProfile.id,
        await runWithRetry(
          () => fetchVideoRowsById(store, publications || [], {
            cachePath: publicationCatalogCachePath(
              publicationCacheRoot,
              'youtube-analytics-videos',
              channelProfile.platform,
              channelProfile.account_key,
            ),
            channelId: channelProfile.id,
            asOf,
            onStale: (error) => printWarn(`Using stale video catalog for ${channelProfile.account_key}: ${error.message}`),
            onCacheWriteError: (error) => printWarn(`Could not save video catalog for ${channelProfile.account_key}: ${error.message}`),
          }),
          'video metadata lookup',
          channelProfile,
        ),
      );

      const normalizedPublications = publications || [];
      const publicationIds = normalizedPublications
        .map((publication) => String(publication?.id || '').trim())
        .filter(Boolean);
      const queryPlan = resolveAnalyticsSnapshotQueryPlan({
        publications: normalizedPublications,
        cachedChannel: snapshotCache.channels[channelProfile.id] || null,
        retainedAfter: analyticsHistoryCapturedAfter,
      });
      const fetchedSnapshots = [];
      const fetchSnapshotRows = async (queryPublications, capturedAfter) => {
        if (queryPublications.length === 0) return;
        const history = await fetchAnalyticsSnapshotHistory({
          store,
          publications: queryPublications,
          maxAttempts: requestMaxAttempts,
          baseDelayMs: retryBaseDelayMs,
          sleep: sleepImpl,
          capturedAfter,
          onRetry: ({ attempt, delayMs, error }) => {
            printWarn(
              `Retrying analytics snapshot batch for ${channelProfile.account_key} after attempt ${attempt} in ${delayMs}ms: ${error.message}`,
            );
          },
        });
        fetchedSnapshots.push(...history.snapshots);
      };
      await fetchSnapshotRows(queryPlan.incrementalPublications, queryPlan.incrementalCapturedAfter);
      await fetchSnapshotRows(queryPlan.fullPublications, analyticsHistoryCapturedAfter);

      const snapshotHistory = buildAnalyticsSnapshotHistory(mergeAnalyticsSnapshotRows({
        cachedSnapshots: queryPlan.cachedSnapshots,
        fetchedSnapshots,
        publicationIds,
        retainedAfter: analyticsHistoryCapturedAfter,
      }));
      for (const [publicationId, snapshot] of snapshotHistory.latestByPublicationId.entries()) {
        latestSnapshotsByPublicationId.set(publicationId, snapshot);
      }
      for (const [publicationId, snapshots] of snapshotHistory.snapshotsByPublicationId.entries()) {
        analyticsSnapshotsByPublicationId.set(publicationId, snapshots.slice());
      }
      const updateChannelSnapshotCache = () => {
        const channelSnapshots = publicationIds.flatMap((publicationId) => (
          analyticsSnapshotsByPublicationId.get(publicationId) || []
        ));
        snapshotCache.channels[channelProfile.id] = {
          retained_after: analyticsHistoryCapturedAfter,
          synced_through: asOf,
          publication_ids: publicationIds,
          snapshots: mergeAnalyticsSnapshotRows({
            fetchedSnapshots: channelSnapshots.map((snapshot) => ({
              publication_id: snapshot.publication_id,
              captured_at: snapshot.captured_at,
              metrics: snapshot.metrics || {},
            })),
            publicationIds,
            retainedAfter: analyticsHistoryCapturedAfter,
          }),
        };
        snapshotCacheDirty = true;
      };

      const capturePlan = resolveVideoAnalyticsCapturePlan({
        publications,
        latestSnapshotsByPublicationId: snapshotHistory.latestByPublicationId,
        capturedAt: asOf,
      });
      const duePublications = capturePlan.filter((entry) => (
        entry.due && String(entry.publication?.external_id || '').trim()
      ));

      if (duePublications.length === 0) {
        sweepResults.push({
          channel_id: channelProfile.id,
          account_key: channelProfile.account_key,
          action: 'no_due_publications',
          publication_count: publications.length,
        });
        updateChannelSnapshotCache();
        completedChannelIds.add(channelProfile.id);
        continue;
      }

      const clientConfig = await loadClientCredentials(
        channelProfile.youtube.oauth_client_secret_path,
        projectRoot,
      );
      const accessToken = await runWithRetry(
        () => createAccessToken({ clientConfig, refreshToken, channelKey: channelProfile?.account_key, fetchImpl }),
        'YouTube access-token refresh',
        channelProfile,
      );
      const { statisticsByVideoId } = await runWithRetry(
        () => fetchStatisticsMap({
          externalIds: duePublications.map((entry) => entry.publication.external_id),
          accessToken,
          fetchImpl,
        }),
        'YouTube statistics lookup',
        channelProfile,
      );

      let captureFailureCount = 0;
      const capturedSnapshots = [];
      for (const entry of duePublications) {
        try {
          const analyticsSnapshot = await runWithRetry(
            () => fetchPublicationMetrics({
              publication: entry.publication,
              accessToken,
              statistics: statisticsByVideoId.get(String(entry.publication?.external_id || '').trim()) || null,
              fetchImpl,
              capturedAt: asOf,
            }),
            `YouTube analytics lookup for ${entry.publication.external_id}`,
            channelProfile,
          );
          const snapshotCandidate = {
            publication_id: entry.publication.id,
            captured_at: asOf,
            metrics: analyticsSnapshot.metrics,
            raw_payload: analyticsSnapshot.raw_payload,
          };
          capturedSnapshots.push({ entry, snapshotCandidate });
        } catch (error) {
          captureFailureCount += 1;
          sweepResults.push({
            channel_id: channelProfile.id,
            account_key: channelProfile.account_key,
            publication_id: entry.publication.id,
            external_id: entry.publication.external_id,
            action: 'failed',
            error: error.message,
          });
        }
      }
      const recordSavedSnapshot = ({ entry, snapshotCandidate }, savedSnapshot = null) => {
        const effectiveSnapshot = savedSnapshot || snapshotCandidate;
        latestSnapshotsByPublicationId.set(entry.publication.id, effectiveSnapshot);
        appendAnalyticsSnapshot(analyticsSnapshotsByPublicationId, effectiveSnapshot);
        sweepResults.push({
          channel_id: channelProfile.id,
          account_key: channelProfile.account_key,
          publication_id: entry.publication.id,
          external_id: entry.publication.external_id,
          action: 'captured',
          cadence_hours: entry.cadence_hours,
        });
      };
      if (capturedSnapshots.length > 0 && typeof store.upsertVideoAnalyticsSnapshots === 'function') {
        try {
          await runWithRetry(
            () => store.upsertVideoAnalyticsSnapshots(
              capturedSnapshots.map((item) => item.snapshotCandidate),
              {
                returnRepresentation: false,
                queryClass: 'youtube_analytics_snapshot_batch_upsert',
                retrySafe: true,
              },
            ),
            `analytics snapshot batch write (${capturedSnapshots.length} rows)`,
            channelProfile,
          );
          capturedSnapshots.forEach((item) => recordSavedSnapshot(item));
        } catch (batchError) {
          printWarn(`Analytics batch write failed for ${channelProfile.account_key}; isolating rows: ${batchError.message}`);
          for (const item of capturedSnapshots) {
            try {
              const savedSnapshot = await runWithRetry(
                () => store.upsertVideoAnalyticsSnapshot(item.snapshotCandidate),
                `analytics snapshot write for ${item.entry.publication.external_id}`,
                channelProfile,
              );
              recordSavedSnapshot(item, savedSnapshot);
            } catch (error) {
              captureFailureCount += 1;
              sweepResults.push({
                channel_id: channelProfile.id,
                account_key: channelProfile.account_key,
                publication_id: item.entry.publication.id,
                external_id: item.entry.publication.external_id,
                action: 'failed',
                error: error.message,
              });
            }
          }
        }
      } else {
        for (const item of capturedSnapshots) {
          try {
            const savedSnapshot = await runWithRetry(
              () => store.upsertVideoAnalyticsSnapshot(item.snapshotCandidate),
              `analytics snapshot write for ${item.entry.publication.external_id}`,
              channelProfile,
            );
            recordSavedSnapshot(item, savedSnapshot);
          } catch (error) {
            captureFailureCount += 1;
            sweepResults.push({
              channel_id: channelProfile.id,
              account_key: channelProfile.account_key,
              publication_id: item.entry.publication.id,
              external_id: item.entry.publication.external_id,
              action: 'failed',
              error: error.message,
            });
          }
        }
      }
      if (captureFailureCount > 0) {
        collectionWarnings.push({
          channel_id: channelProfile.id,
          account_key: channelProfile.account_key,
          error: `${captureFailureCount} publication capture(s) failed; last-known snapshots were used.`,
        });
      }
      updateChannelSnapshotCache();
      completedChannelIds.add(channelProfile.id);
    } catch (error) {
      printWarn(`Analytics collection failed for ${channelProfile.account_key}: ${error.message}`);
      collectionWarnings.push({
        channel_id: channelProfile.id,
        account_key: channelProfile.account_key,
        error: error.message,
      });
      sweepResults.push({
        channel_id: channelProfile.id,
        account_key: channelProfile.account_key,
        action: 'channel_failed',
        error: error.message,
      });
    }
  }

  if (snapshotCacheDirty) {
    try {
      await saveSnapshotCache(snapshotCachePath, snapshotCache);
    } catch (error) {
      printWarn(`Could not save the rebuildable analytics snapshot cache: ${error.message}`);
    }
  }

  let digestPosted = false;
  let postedChannelId = '';
  const hasDiscordToken = Boolean(runtimeConfig?.env?.DISCORD_BOT_TOKEN);
  const digestDue = postDiscord && analyticsChannelId && hasDiscordToken && (
    digestMode === 'on_demand'
      || shouldPostWeeklyDigest({
        asOf,
        state,
        forceDigest,
        digestWeekday,
        digestHour,
      })
  );
  const digestComplete = collectionWarnings.length === 0;
  const retryRecommended = digestDue && digestMode === 'weekly' && !digestComplete;
  if (digestDue) {
    const channelDigests = profiles.filter((channelProfile) => (
      completedChannelIds.has(channelProfile.id)
    )).map((channelProfile) => ({
      ...buildChannelVideoAnalyticsDigest({
        channelProfile,
        publications: publicationsByChannelId.get(channelProfile.id) || [],
        latestSnapshotsByPublicationId,
        analyticsSnapshotsByPublicationId,
        videoRowsById: videoRowsByChannelId.get(channelProfile.id) || new Map(),
        asOf,
        windowDays,
      }),
      channel_url: resolvePublicationChannelUrl(channelProfile),
    }));
    const socialDigestBundles = await buildSocialDigestBundles({
      store,
      profiles,
      asOf,
      windowDays,
      digestMode,
    });
    const postResult = await postWeeklyDigest({
      runtimeConfig,
      analyticsChannelId,
      channelDigests,
      asOf,
      windowDays,
      state,
      postChannelThreads,
      sendDiscordMessage,
      fetchImpl,
      digestMode,
      postTarget,
      collectionWarnings,
      markWeeklyComplete: digestComplete,
      socialDigestBundles,
    });
    postedChannelId = postResult?.postedChannelId || '';
    await saveState(statePath, state);
    digestPosted = true;
  } else if (postDiscord && !analyticsChannelId) {
    printWarn('An analytics digest was requested, but no analytics Discord channel is configured.');
  } else if (postDiscord && analyticsChannelId && !hasDiscordToken) {
    printWarn('An analytics digest was requested, but DISCORD_BOT_TOKEN is not configured.');
  }

  return {
    as_of: asOf,
    channel_count: profiles.length,
    analytics_channel_id: analyticsChannelId || null,
    posted_channel_id: postedChannelId || null,
    digest_posted: digestPosted,
    digest_complete: digestComplete,
    retry_recommended: retryRecommended,
    digest_mode: digestMode,
    post_target: postTarget,
    collection_warnings: collectionWarnings,
    state_path: statePath,
    snapshot_cache_path: snapshotCachePath,
    results: sweepResults,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const options = parseArgs();
  if (options.help) {
    printUsage([
      'Usage: node services/product-video-agent/scripts/run-video-analytics-sweep.mjs [options]',
      '',
      'Options:',
      `  --channels <path>            Channel registry JSON. Default: ${DEFAULT_CHANNELS_PATH}`,
      '  --channel <id>               Optional channel id or account_key filter.',
      '  --as-of <ISO>                Deterministic capture timestamp. Default: now.',
      '  --post-discord               Post the weekly digest when due.',
      '  --post-channel-threads       Also post per-channel detail messages into dedicated threads. Default: weekly and corresponding-target digests.',
      '  --force-digest               Post the weekly digest immediately, ignoring the due check.',
      `  --digest-mode <mode>         Digest mode: weekly or on_demand. Default: ${DEFAULT_DIGEST_MODE}`,
      `  --digest-window-days <n>     Window size for the weekly digest. Default: ${DEFAULT_DIGEST_WINDOW_DAYS}`,
      `  --digest-weekday <0-6>       Local weekday for the digest. Default: ${DEFAULT_DIGEST_WEEKDAY} (Monday=1)`,
      `  --digest-hour <0-23>         Local hour gate for digest posting. Default: ${DEFAULT_DIGEST_HOUR}`,
      `  --request-attempts <n>       Retries for transient API failures. Default: ${DEFAULT_REQUEST_MAX_ATTEMPTS}`,
      `  --retry-base-delay-ms <n>    Initial exponential retry delay. Default: ${DEFAULT_RETRY_BASE_DELAY_MS}`,
      `  --post-target <target>       Digest post target: shared or corresponding. Default: ${DEFAULT_POST_TARGET}`,
      '  --analytics-channel-id <id>  Override the Discord analytics channel id.',
      `  --state-path <path>          Digest thread/state file. Default: ${DEFAULT_STATE_PATH}`,
      `  --snapshot-cache-path <path> Rebuildable analytics snapshot cache. Default: ${DEFAULT_SNAPSHOT_CACHE_PATH}`,
    ]);
    process.exit(0);
  }

  runVideoAnalyticsSweep(options).then((result) => {
    printInfo(`Analytics sweep processed ${result.results.length} publication result(s).`);
    if (result.digest_posted) {
      printInfo(`Posted the analytics digest to ${result.posted_channel_id || result.analytics_channel_id}.`);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
