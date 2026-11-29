import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  resolveAnalyticsSnapshotQueryPlan,
  runVideoAnalyticsSweep,
} from '../scripts/run-video-analytics-sweep.mjs';
import { normalizePublicationChannelProfile } from '../src/publication-channels.mjs';

const analyticsChannelProfile = normalizePublicationChannelProfile({
  id: 'video-channel-poke-quizz-youtube',
  name: 'Poke Quizz',
  niche: 'pokemon_quiz',
  content_lane: 'poke-quizz',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  timezone: 'Europe/Amsterdam',
  workflow: {
    preview_visibility: 'unlisted',
    publish_visibility: 'public',
    require_preview_approval: true,
    require_publish_approval: true,
    delete_preview_on_reject: true,
  },
  youtube: {
    channel_id: 'UC-POKE-QUIZZ',
    default_category_id: '24',
    oauth_client_secret_path: 'config/youtube/client-secret.json',
    oauth_refresh_token_env: 'YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN',
  },
});

test('runVideoAnalyticsSweep captures due snapshots and posts only the shared overview digest by default', async () => {
  const statePath = resolve(tmpdir(), `orion-video-analytics-state-${Date.now()}.json`);
  const snapshotCachePath = resolve(tmpdir(), `orion-video-analytics-cache-${Date.now()}.json`);
  const sendCalls = [];
  const upserts = [];
  const publicationQueryOptions = [];
  const videoQueryOptions = [];
  const snapshotQueryOptions = [];
  let messageCounter = 0;

  const store = {
    async fetchPublishedPublicationsByChannel(options) {
      publicationQueryOptions.push(options);
      return [
        {
          id: 'pub-123',
          video_id: 'video-123',
          platform: 'youtube_shorts',
          account_key: 'poke-quizz-youtube',
          status: 'published',
          external_id: 'yt-123',
          title: 'Electric Grass #shorts',
          published_at: '2026-08-09T12:00:00.000Z',
          type_pair: ['electric', 'grass'],
          background_path: '/tmp/type-quiz-backgrounds/checkers.gif',
          template_id: 'pokemon.type-quiz.v1',
          render_path: '/tmp/electric-grass.mp4',
        },
      ];
    },
    async fetchVideosByIds(_videoIds, options) {
      videoQueryOptions.push(options);
      return [
        {
          id: 'video-123',
          hook: 'Can you guess the typing?',
        },
      ];
    },
    async fetchAnalyticsSnapshotsByPublicationIds(_publicationIds, options) {
      snapshotQueryOptions.push(options);
      return [];
    },
    async upsertVideoAnalyticsSnapshot(row) {
      upserts.push(row);
      return {
        publication_id: row.publication_id,
        captured_at: row.captured_at,
        metrics: row.metrics,
        raw_payload: row.raw_payload,
      };
    },
  };

  try {
    const result = await runVideoAnalyticsSweep({
      'as-of': '2026-08-10T09:00:00.000Z',
      'post-discord': true,
      'force-digest': true,
      'state-path': statePath,
      'snapshot-cache-path': snapshotCachePath,
    }, {
      runtimeConfig: {
        env: {
          DISCORD_BOT_TOKEN: 'discord-token',
          YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN: 'refresh-token',
        },
        channelIds: {
          orionAnalytics: '1528783542195323061',
        },
      },
      store,
      loadPublicationChannelProfiles: async () => [analyticsChannelProfile],
      loadYoutubeClientCredentials: async () => ({
        clientId: 'client-id',
        clientSecret: 'client-secret',
      }),
      createYoutubeAnalyticsAccessToken: async () => 'access-token',
      fetchYoutubeVideoStatisticsMap: async () => ({
        statisticsByVideoId: new Map([
          ['yt-123', {
            statistics: {
              viewCount: '1200',
              likeCount: '80',
              commentCount: '5',
            },
            snippet: {
              title: 'Electric Grass #shorts',
            },
          }],
        ]),
      }),
      fetchYoutubePublicationMetrics: async () => ({
        metrics: {
          views: 1200,
          likes: 80,
          comments: 5,
          shares: 3,
          avg_view_duration_sec: 18,
          avg_view_percentage: 72,
          subs_gained: 4,
          subs_lost: 1,
        },
        raw_payload: {
          source: 'test',
        },
      }),
      sendDiscordChannelMessage: async (_config, channelId, payload) => {
        messageCounter += 1;
        sendCalls.push({ channelId, payload });
        return {
          posted: true,
          messageId: `message-${messageCounter}`,
          channelId,
        };
      },
      fetchImpl: async (url) => {
        if (String(url).includes('/threads')) {
          return {
            ok: true,
            json: async () => ({
              id: 'analytics-thread-poke-quizz',
            }),
          };
        }
        throw new Error(`Unexpected fetch call: ${url}`);
      },
    });

    const state = JSON.parse(await readFile(statePath, 'utf8'));
    const snapshotCache = JSON.parse(await readFile(snapshotCachePath, 'utf8'));

    assert.equal(result.digest_posted, true);
    assert.equal(result.digest_complete, true);
    assert.equal(result.retry_recommended, false);
    assert.equal(result.analytics_channel_id, '1528783542195323061');
    assert.deepEqual(upserts, [
      {
        publication_id: 'pub-123',
        captured_at: '2026-08-10T09:00:00.000Z',
        metrics: {
          views: 1200,
          likes: 80,
          comments: 5,
          shares: 3,
          avg_view_duration_sec: 18,
          avg_view_percentage: 72,
          subs_gained: 4,
          subs_lost: 1,
        },
        raw_payload: {
          source: 'test',
        },
      },
    ]);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].action, 'captured');
    assert.equal(result.snapshot_cache_path, snapshotCachePath);
    assert.equal(snapshotCache.channels[analyticsChannelProfile.id].synced_through, '2026-08-10T09:00:00.000Z');
    assert.equal(snapshotCache.channels[analyticsChannelProfile.id].snapshots.length, 1);
    assert.deepEqual(
      Object.keys(snapshotCache.channels[analyticsChannelProfile.id].snapshots[0]).sort(),
      ['captured_at', 'metrics', 'publication_id'],
    );
    assert.match(publicationQueryOptions[0].select, /template_id:metadata->>template_id/u);
    assert.match(videoQueryOptions[0].select, /hook:selected_script->>hook/u);
    assert.equal(snapshotQueryOptions[0].capturedAfter, '2026-07-26T09:00:00.000Z');
    assert.equal(snapshotQueryOptions[0].select, 'publication_id,captured_at,metrics');
    assert.equal(sendCalls.length, 3);
    assert.equal(sendCalls[0].channelId, '1528783542195323061');
    assert.equal(sendCalls[0].payload.embeds[0].title, 'Weekly YouTube Analytics Digest (7d) | 2026-08-10');
    assert.match(sendCalls[0].payload.embeds[0].description, /New videos \(7D\): \*\*1\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].description, /Videos with snapshots \(7D\): \*\*1\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].description, /Reached 10k views \(7D\): \*\*0\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].description, /Combined views \(7D\): \*\*1,200\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].description, /Total views \(all time\): \*\*1,200\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- Channel: \[Poke Quizz\]\(https:\/\/www\.youtube\.com\/channel\/UC-POKE-QUIZZ\)/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- New videos \(7D\): 1/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- Views \(7D\): 1,200/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- Views \(all time\): 1,200/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- Best performer \(7D\): \[Electric Grass #shorts\]\(https:\/\/www\.youtube\.com\/watch\?v=yt-123\) \(1,200 views\)/u);
    assert.match(sendCalls[0].payload.embeds[0].fields[0].value, /- Signal: insufficient data/u);
    assert.equal('footer' in sendCalls[0].payload.embeds[0], false);
    assert.equal('timestamp' in sendCalls[0].payload.embeds[0], false);
    assert.equal(sendCalls[1].channelId, '1528783542195323061');
    assert.equal(sendCalls[1].payload.content, 'Analytics thread for **Poke Quizz** (poke-quizz-youtube).');
    assert.equal(sendCalls[2].channelId, 'analytics-thread-poke-quizz');
    assert.equal(sendCalls[2].payload.embeds.length, 3);
    assert.equal(sendCalls[2].payload.embeds[0].title, 'Poke Quizz Drilldown (7d) | 2026-08-10');
    assert.match(sendCalls[2].payload.embeds[1].fields[0].value, /\[Electric Grass #shorts\]\(https:\/\/www\.youtube\.com\/watch\?v=yt-123\)/u);
    assert.match(sendCalls[2].payload.embeds[2].fields[2].value, /Can you guess the typing\?/u);
    assert.equal(state.last_weekly_digest_at, '2026-08-10T09:00:00.000Z');
    assert.deepEqual(state.analytics_threads, {
      'video-channel-poke-quizz-youtube': {
        thread_id: 'analytics-thread-poke-quizz',
        anchor_message_id: 'message-2',
        channel_name: 'Poke Quizz',
        account_key: 'poke-quizz-youtube',
        created_at: state.analytics_threads['video-channel-poke-quizz-youtube'].created_at,
      },
    });
  } finally {
    await rm(statePath, { force: true });
    await rm(snapshotCachePath, { force: true });
  }
});

test('runVideoAnalyticsSweep posts an on-demand single-channel digest into the corresponding analytics thread', async () => {
  const statePath = resolve(tmpdir(), `orion-video-analytics-state-${Date.now()}-ondemand.json`);
  const snapshotCachePath = resolve(tmpdir(), `orion-video-analytics-cache-${Date.now()}-ondemand.json`);
  const sendCalls = [];
  let messageCounter = 0;

  const store = {
    async fetchPublishedPublicationsByChannel() {
      return [
        {
          id: 'pub-ondemand-123',
          video_id: 'video-ondemand-123',
          platform: 'youtube_shorts',
          account_key: 'poke-quizz-youtube',
          status: 'published',
          external_id: 'yt-ondemand-123',
          title: 'Ghost Ground #shorts',
          published_at: '2026-08-09T12:00:00.000Z',
          metadata: {
            type_pair: ['ghost', 'ground'],
            background_path: '/tmp/fire-backgrounds/lava.png',
            template_id: 'pokemon.dual-type-reveal.v1',
            render_path: '/tmp/ghost-ground.mp4',
          },
        },
      ];
    },
    async fetchVideosByIds() {
      return [
        {
          id: 'video-ondemand-123',
          selected_script: {
            hook: 'Which typing fits this monster?',
          },
        },
      ];
    },
    async fetchLatestAnalyticsSnapshot() {
      return null;
    },
    async upsertVideoAnalyticsSnapshot(row) {
      return {
        publication_id: row.publication_id,
        captured_at: row.captured_at,
        metrics: row.metrics,
        raw_payload: row.raw_payload,
      };
    },
  };

  try {
    const result = await runVideoAnalyticsSweep({
      'as-of': '2026-08-10T09:00:00.000Z',
      channel: 'poke-quizz-youtube',
      'post-discord': true,
      'digest-mode': 'on_demand',
      'post-target': 'corresponding',
      'digest-window-days': 3,
      'state-path': statePath,
      'snapshot-cache-path': snapshotCachePath,
    }, {
      runtimeConfig: {
        env: {
          DISCORD_BOT_TOKEN: 'discord-token',
          YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN: 'refresh-token',
        },
        channelIds: {
          orionAnalytics: '1528783542195323061',
        },
      },
      store,
      loadPublicationChannelProfiles: async () => [analyticsChannelProfile],
      loadYoutubeClientCredentials: async () => ({
        clientId: 'client-id',
        clientSecret: 'client-secret',
      }),
      createYoutubeAnalyticsAccessToken: async () => 'access-token',
      fetchYoutubeVideoStatisticsMap: async () => ({
        statisticsByVideoId: new Map([
          ['yt-ondemand-123', {
            statistics: {
              viewCount: '2400',
              likeCount: '90',
              commentCount: '8',
            },
            snippet: {
              title: 'Ghost Ground #shorts',
            },
          }],
        ]),
      }),
      fetchYoutubePublicationMetrics: async () => ({
        metrics: {
          views: 2400,
          likes: 90,
          comments: 8,
          shares: 4,
          avg_view_duration_sec: null,
          avg_view_percentage: null,
          subs_gained: 5,
          subs_lost: 1,
        },
        raw_payload: {
          source: 'test',
        },
      }),
      sendDiscordChannelMessage: async (_config, channelId, payload) => {
        messageCounter += 1;
        sendCalls.push({ channelId, payload });
        return {
          posted: true,
          messageId: `message-${messageCounter}`,
          channelId,
        };
      },
      fetchImpl: async (url) => {
        if (String(url).includes('/threads')) {
          return {
            ok: true,
            json: async () => ({
              id: 'analytics-thread-poke-quizz',
            }),
          };
        }
        throw new Error(`Unexpected fetch call: ${url}`);
      },
    });

    const state = JSON.parse(await readFile(statePath, 'utf8'));

    assert.equal(result.digest_posted, true);
    assert.equal(result.analytics_channel_id, '1528783542195323061');
    assert.equal(result.posted_channel_id, 'analytics-thread-poke-quizz');
    assert.equal(result.digest_mode, 'on_demand');
    assert.equal(result.post_target, 'corresponding');
    assert.equal(sendCalls.length, 3);
    assert.equal(sendCalls[0].channelId, '1528783542195323061');
    assert.equal(sendCalls[0].payload.content, 'Analytics thread for **Poke Quizz** (poke-quizz-youtube).');
    assert.equal(sendCalls[1].channelId, 'analytics-thread-poke-quizz');
    assert.equal(sendCalls[1].payload.embeds[0].title, 'YouTube Analytics Digest (3d) | 2026-08-10');
    assert.match(sendCalls[1].payload.embeds[0].description, /New videos \(3D\): \*\*1\*\*/u);
    assert.match(sendCalls[1].payload.embeds[0].description, /Combined views \(3D\): \*\*2,400\*\*/u);
    assert.match(sendCalls[1].payload.embeds[0].description, /Retention metrics pending: \*\*1\*\*/u);
    assert.match(sendCalls[1].payload.embeds[0].fields[0].value, /- Channel: \[Poke Quizz\]\(https:\/\/www\.youtube\.com\/channel\/UC-POKE-QUIZZ\)/u);
    assert.match(sendCalls[1].payload.embeds[0].fields[0].value, /- New videos \(3D\): 1/u);
    assert.match(sendCalls[1].payload.embeds[0].fields[0].value, /- Views \(3D\): 2,400/u);
    assert.match(sendCalls[1].payload.embeds[0].fields[0].value, /- Median AVD: n\/a/u);
    assert.match(sendCalls[1].payload.embeds[0].fields[0].value, /- Best performer \(3D\): \[Ghost Ground #shorts\]\(https:\/\/www\.youtube\.com\/watch\?v=yt-ondemand-123\) \(2,400 views\)/u);
    assert.equal(sendCalls[2].channelId, 'analytics-thread-poke-quizz');
    assert.equal(sendCalls[2].payload.embeds.length, 3);
    assert.equal(sendCalls[2].payload.embeds[0].title, 'Poke Quizz Drilldown (3d) | 2026-08-10');
    assert.match(sendCalls[2].payload.embeds[1].fields[0].value, /\[Ghost Ground #shorts\]\(https:\/\/www\.youtube\.com\/watch\?v=yt-ondemand-123\)/u);
    assert.match(sendCalls[2].payload.embeds[2].fields[2].value, /Which typing fits this monster\?/u);
    assert.equal(state.last_weekly_digest_at, '');
    assert.deepEqual(state.analytics_threads, {
      'video-channel-poke-quizz-youtube': {
        thread_id: 'analytics-thread-poke-quizz',
        anchor_message_id: 'message-1',
        channel_name: 'Poke Quizz',
        account_key: 'poke-quizz-youtube',
        created_at: state.analytics_threads['video-channel-poke-quizz-youtube'].created_at,
      },
    });
  } finally {
    await rm(statePath, { force: true });
    await rm(snapshotCachePath, { force: true });
  }
});

test('runVideoAnalyticsSweep posts healthy channels and leaves weekly retry pending when one channel fails', async () => {
  const statePath = resolve(tmpdir(), `orion-video-analytics-state-${Date.now()}-degraded.json`);
  const snapshotCachePath = resolve(tmpdir(), `orion-video-analytics-cache-${Date.now()}-degraded.json`);
  const healthyProfile = normalizePublicationChannelProfile({
    ...analyticsChannelProfile,
    id: 'video-channel-trivamon-youtube',
    name: 'TrivaMon',
    account_key: 'trivamon-youtube',
    youtube: {
      ...analyticsChannelProfile.youtube,
      channel_id: 'UC-TRIVAMON',
      oauth_refresh_token_env: 'YOUTUBE_TRIVAMON_REFRESH_TOKEN',
    },
  });
  const sendCalls = [];
  let failedChannelAttempts = 0;
  const store = {
    async fetchPublishedPublicationsByChannel({ accountKey }) {
      if (accountKey === 'poke-quizz-youtube') {
        failedChannelAttempts += 1;
        throw new Error('Supabase video_publications request failed (504): Gateway Timeout');
      }
      return [{
        id: 'pub-healthy',
        video_id: 'video-healthy',
        platform: 'youtube_shorts',
        account_key: 'trivamon-youtube',
        status: 'published',
        external_id: 'yt-healthy',
        title: 'Healthy video',
        published_at: '2026-09-14T06:00:00.000Z',
      }];
    },
    async fetchVideosByIds() {
      return [{ id: 'video-healthy' }];
    },
    async fetchLatestAnalyticsSnapshot() {
      return null;
    },
    async upsertVideoAnalyticsSnapshot(row) {
      return row;
    },
  };

  try {
    const result = await runVideoAnalyticsSweep({
      'as-of': '2026-09-14T09:00:00.000Z',
      'post-discord': true,
      'post-channel-threads': false,
      'force-digest': true,
      'request-attempts': 2,
      'retry-base-delay-ms': 1,
      'state-path': statePath,
      'snapshot-cache-path': snapshotCachePath,
    }, {
      runtimeConfig: {
        env: {
          DISCORD_BOT_TOKEN: 'discord-token',
          YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN: 'refresh-token',
          YOUTUBE_TRIVAMON_REFRESH_TOKEN: 'refresh-token',
        },
        channelIds: { orionAnalytics: 'analytics-channel' },
      },
      store,
      sleep: async () => {},
      loadPublicationChannelProfiles: async () => [analyticsChannelProfile, healthyProfile],
      loadYoutubeClientCredentials: async () => ({ clientId: 'client-id', clientSecret: 'client-secret' }),
      createYoutubeAnalyticsAccessToken: async () => 'access-token',
      fetchYoutubeVideoStatisticsMap: async () => ({
        statisticsByVideoId: new Map([['yt-healthy', { statistics: { viewCount: '1200' } }]]),
      }),
      fetchYoutubePublicationMetrics: async () => ({
        metrics: { views: 1200, avg_view_duration_sec: 15, avg_view_percentage: 60 },
        raw_payload: { source: 'test' },
      }),
      sendDiscordChannelMessage: async (_config, channelId, payload) => {
        sendCalls.push({ channelId, payload });
        return { posted: true, messageId: 'message-overview', channelId };
      },
    });

    const state = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(failedChannelAttempts, 2);
    assert.equal(result.digest_posted, true);
    assert.equal(result.digest_complete, false);
    assert.equal(result.retry_recommended, true);
    assert.equal(result.collection_warnings.length, 1);
    assert.equal(result.results.some((entry) => entry.action === 'channel_failed'), true);
    assert.equal(result.results.some((entry) => entry.action === 'captured'), true);
    assert.equal(sendCalls.length, 1);
    assert.match(sendCalls[0].payload.embeds[0].description, /Channels: \*\*1\*\*/u);
    assert.match(sendCalls[0].payload.embeds[0].description, /Collection status: \*\*degraded - automatic retry pending\*\*/u);
    assert.equal(sendCalls[0].payload.embeds[0].fields[0].name, 'Collection warnings');
    assert.equal(state.last_weekly_digest_at, '');
  } finally {
    await rm(statePath, { force: true });
    await rm(snapshotCachePath, { force: true });
  }
});

test('runVideoAnalyticsSweep posts Instagram, Facebook, and TikTok digests after the YT overview when social targets are configured', async () => {
  const socialProfile = normalizePublicationChannelProfile({
    id: 'video-channel-poke-quizz-youtube',
    name: 'Poke Quizz',
    niche: 'pokemon_quiz',
    content_lane: 'poke-quizz',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    timezone: 'Europe/Amsterdam',
    workflow: {
      preview_visibility: 'unlisted',
      publish_visibility: 'public',
      require_preview_approval: true,
      require_publish_approval: true,
      delete_preview_on_reject: true,
    },
    youtube: {
      channel_id: 'UC-POKE-QUIZZ',
      default_category_id: '24',
      oauth_client_secret_path: 'config/youtube/client-secret.json',
      oauth_refresh_token_env: 'YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN',
    },
    metadata: {
      publisher: {
        targets: [
          {
            platform: 'instagram_reels',
            account_key: 'poke-quizzz-instagram',
            enabled: true,
            instagram: { expected_username: 'pokequizzz' },
          },
          {
            platform: 'facebook_reels',
            account_key: 'poke-quizz-facebook',
            enabled: true,
            facebook: { page_id: 'poke-fb-page', expected_page_name: 'Poke Quizz FB' },
          },
          {
            platform: 'tiktok_video',
            account_key: 'poke-quizz-tiktok',
            enabled: true,
            delivery_provider: 'buffer',
            buffer: { expected_username: 'pokequizz7' },
          },
        ],
      },
    },
  });

  const statePath = resolve(tmpdir(), `orion-video-analytics-state-${Date.now()}-social.json`);
  const snapshotCachePath = resolve(tmpdir(), `orion-video-analytics-cache-${Date.now()}-social.json`);
  const sendCalls = [];
  const platformQueries = [];
  let messageCounter = 0;

  const store = {
    async fetchPublishedPublicationsByChannel() {
      return [];
    },
    async fetchVideosByIds() {
      return [];
    },
    async fetchAnalyticsSnapshotsByPublicationIds(_ids, options = {}) {
      if (options.select === 'publication_id,captured_at,metrics' && options.order === 'captured_at.desc') {
        return [
          { publication_id: 'ig-pub', captured_at: '2026-11-28T09:00:00.000Z', metrics: { views: 1500, likes: 60 } },
          { publication_id: 'fb-pub', captured_at: '2026-11-28T09:00:00.000Z', metrics: { views: 900, likes: 20 } },
        ];
      }
      return [];
    },
    async fetchPublicationsByPlatform({ platform }) {
      platformQueries.push(platform);
      if (platform === 'instagram_reels') {
        return [{ id: 'ig-pub', account_key: 'poke-quizzz-instagram', platform, status: 'published', published_at: '2026-11-25T10:00:00.000Z' }];
      }
      if (platform === 'facebook_reels') {
        return [{ id: 'fb-pub', account_key: 'poke-quizz-facebook', platform, status: 'published', published_at: '2026-11-25T10:00:00.000Z' }];
      }
      if (platform === 'tiktok_video') {
        return [
          { id: 'tt-pub-1', account_key: 'poke-quizz-tiktok', platform, status: 'published', published_at: '2026-11-27T08:00:00.000Z' },
          { id: 'tt-pub-2', account_key: 'poke-quizz-tiktok', platform, status: 'published', published_at: '2026-11-21T08:00:00.000Z' },
        ];
      }
      return [];
    },
    async upsertVideoAnalyticsSnapshot() {
      return null;
    },
  };

  try {
    const result = await runVideoAnalyticsSweep({
      'as-of': '2026-11-29T09:00:00.000Z',
      'post-discord': true,
      'force-digest': true,
      'state-path': statePath,
      'snapshot-cache-path': snapshotCachePath,
    }, {
      runtimeConfig: {
        env: {
          DISCORD_BOT_TOKEN: 'discord-token',
          YOUTUBE_POKE_QUIZZ_REFRESH_TOKEN: 'refresh-token',
        },
        channelIds: {
          orionAnalytics: '1528783542195323061',
        },
      },
      store,
      loadPublicationChannelProfiles: async () => [socialProfile],
      loadYoutubeClientCredentials: async () => ({ clientId: 'client-id', clientSecret: 'client-secret' }),
      createYoutubeAnalyticsAccessToken: async () => 'access-token',
      fetchYoutubeVideoStatisticsMap: async () => ({ statisticsByVideoId: new Map() }),
      fetchYoutubePublicationMetrics: async () => ({ metrics: {}, raw_payload: {} }),
      sendDiscordChannelMessage: async (_config, channelId, payload) => {
        messageCounter += 1;
        sendCalls.push({ channelId, payload });
        return { posted: true, messageId: `message-${messageCounter}`, channelId };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'analytics-thread' }) }),
    });

    assert.equal(result.digest_posted, true);
    assert.deepEqual(platformQueries.sort(), ['facebook_reels', 'instagram_reels', 'tiktok_video']);
    const analyticsEmbedPosts = sendCalls.filter((call) => (
      call.channelId === '1528783542195323061' && Array.isArray(call.payload.embeds)
    ));
    assert.equal(analyticsEmbedPosts.length, 4);
    assert.match(analyticsEmbedPosts[0].payload.embeds[0].title, /Weekly YouTube Analytics Digest/);
    assert.match(analyticsEmbedPosts[1].payload.embeds[0].title, /Weekly Instagram Reels Digest/);
    assert.match(analyticsEmbedPosts[2].payload.embeds[0].title, /Weekly Facebook Reels Digest/);
    assert.match(analyticsEmbedPosts[3].payload.embeds[0].title, /Weekly TikTok Cadence Digest/);
    assert.match(analyticsEmbedPosts[3].payload.embeds[0].description, /Scheduled via Buffer/);
    assert.match(analyticsEmbedPosts[1].payload.embeds[0].fields[0].value, /Views \(7D\): 1,500/);
    assert.match(analyticsEmbedPosts[2].payload.embeds[0].fields[0].value, /Views \(7D\): 900/);
    assert.match(analyticsEmbedPosts[3].payload.embeds[0].fields[0].value, /Published \(7D\): 1/);
  } finally {
    await rm(statePath, { force: true });
    await rm(snapshotCachePath, { force: true });
  }
});

test('resolveAnalyticsSnapshotQueryPlan incrementally refreshes known publications and backfills new ones', () => {
  const plan = resolveAnalyticsSnapshotQueryPlan({
    publications: [{ id: 'known' }, { id: 'new' }],
    cachedChannel: {
      retained_after: '2026-07-01T00:00:00.000Z',
      synced_through: '2026-07-20T12:00:00.000Z',
      publication_ids: ['known'],
      snapshots: [{
        publication_id: 'known',
        captured_at: '2026-07-20T08:00:00.000Z',
        metrics: { views: 10 },
      }],
    },
    retainedAfter: '2026-07-05T00:00:00.000Z',
  });

  assert.deepEqual(plan.incrementalPublications, [{ id: 'known' }]);
  assert.deepEqual(plan.fullPublications, [{ id: 'new' }]);
  assert.equal(plan.incrementalCapturedAfter, '2026-07-20T11:50:00.000Z');
  assert.equal(plan.cachedSnapshots.length, 1);
});
