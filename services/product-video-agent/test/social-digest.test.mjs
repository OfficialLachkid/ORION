import assert from 'node:assert/strict';
import test from 'node:test';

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
} from '../src/analytics/social-digest.mjs';

function sampleChannelProfile({ accountKey, name, includeTargets = true }) {
  return {
    id: `youtube-${accountKey}`,
    name,
    account_key: accountKey,
    platform: 'youtube_shorts',
    timezone: 'Europe/Amsterdam',
    metadata: {
      publisher: {
        targets: includeTargets ? [
          {
            platform: 'instagram_reels',
            account_key: `${accountKey}-instagram`,
            enabled: true,
            instagram: { expected_username: `${accountKey}_ig` },
          },
          {
            platform: 'facebook_reels',
            account_key: `${accountKey}-facebook`,
            enabled: true,
            facebook: { page_id: `${accountKey}-page`, expected_page_name: `${name} FB` },
          },
          {
            platform: 'tiktok_video',
            account_key: `${accountKey}-tiktok`,
            enabled: true,
            delivery_provider: 'buffer',
            buffer: { expected_username: `${accountKey}_tt` },
          },
        ] : [],
      },
    },
  };
}

test('listSocialDigestAccounts collects enabled targets per platform, deduped by account key', () => {
  const profiles = [
    sampleChannelProfile({ accountKey: 'poke-quizz-youtube', name: 'Poke Quizz' }),
    sampleChannelProfile({ accountKey: 'trivamon-youtube', name: 'TrivaMon' }),
    sampleChannelProfile({ accountKey: 'extras-youtube', name: 'Extras', includeTargets: false }),
  ];

  const igAccounts = listSocialDigestAccounts(profiles, INSTAGRAM_REELS_PLATFORM);
  assert.equal(igAccounts.length, 2);
  assert.deepEqual(
    igAccounts.map((account) => account.accountKey).sort(),
    ['poke-quizz-youtube-instagram', 'trivamon-youtube-instagram'],
  );
  assert.ok(igAccounts.every((account) => account.channelUrl.startsWith('https://www.instagram.com/')));

  const fbAccounts = listSocialDigestAccounts(profiles, FACEBOOK_REELS_PLATFORM);
  assert.equal(fbAccounts.length, 2);
  assert.ok(fbAccounts.every((account) => account.channelUrl.startsWith('https://www.facebook.com/')));

  const tiktokAccounts = listSocialDigestAccounts(profiles, TIKTOK_VIDEO_PLATFORM);
  assert.equal(tiktokAccounts.length, 2);
  assert.ok(tiktokAccounts.every((account) => account.channelUrl.startsWith('https://www.tiktok.com/@')));
});

test('buildSocialAccountDigests produces per-account digests using the shared video digest builder', () => {
  const accounts = [
    {
      accountKey: 'poke-ig',
      displayName: 'pokequizzz',
      channelUrl: 'https://www.instagram.com/pokequizzz/',
      sourceAccountKey: 'poke-quizz-youtube',
      timezone: 'Europe/Amsterdam',
    },
  ];
  const publications = [
    {
      id: 'ig-pub-1',
      video_id: 'vid-1',
      account_key: 'poke-ig',
      platform: INSTAGRAM_REELS_PLATFORM,
      status: 'published',
      published_at: '2026-11-25T10:00:00.000Z',
    },
  ];
  const latestSnapshotsByPublicationId = new Map([
    ['ig-pub-1', {
      publication_id: 'ig-pub-1',
      captured_at: '2026-11-28T09:00:00.000Z',
      metrics: { views: 2500, likes: 110, comments: 4 },
    }],
  ]);

  const digests = buildSocialAccountDigests({
    accounts,
    publications,
    latestSnapshotsByPublicationId,
    platform: INSTAGRAM_REELS_PLATFORM,
    asOf: '2026-11-29T12:00:00.000Z',
    windowDays: 7,
  });

  assert.equal(digests.length, 1);
  assert.equal(digests[0].account_key, 'poke-ig');
  assert.equal(digests[0].channel_name, 'pokequizzz');
  assert.equal(digests[0].platform, INSTAGRAM_REELS_PLATFORM);
  assert.equal(digests[0].new_videos_count, 1);
  assert.equal(digests[0].total_views, 2500);
  assert.equal(digests[0].channel_url, 'https://www.instagram.com/pokequizzz/');
});

test('buildSocialOverviewEmbed uses the Instagram branding and links the account handle', () => {
  const digests = [
    {
      channel_id: 'instagram_reels:poke-ig',
      account_key: 'poke-ig',
      channel_name: 'pokequizzz',
      channel_url: 'https://www.instagram.com/pokequizzz/',
      platform: INSTAGRAM_REELS_PLATFORM,
      window_days: 7,
      new_videos_count: 2,
      videos_with_snapshots_count: 2,
      total_views: 5200,
      all_time_views: 48000,
      total_likes: 210,
      total_comments: 7,
      total_shares: 0,
      total_subscribers_gained: 0,
      total_subscribers_lost: 0,
      median_views: 2300,
      insufficient_data: true,
      crossed_10k_views_count: 0,
      crossed_10k_views: [],
      retention_metrics_pending_count: 0,
    },
  ];
  const payload = buildSocialOverviewEmbed(digests, {
    platform: INSTAGRAM_REELS_PLATFORM,
    asOf: '2026-11-29T00:00:00.000Z',
    windowDays: 7,
  });

  const embed = payload.embeds[0];
  assert.match(embed.title, /Weekly Instagram Reels Digest/);
  assert.match(embed.title, /📸/);
  assert.equal(embed.color, 0xE1306C);
  assert.equal(embed.fields.length, 1);
  assert.match(embed.fields[0].name, /\[pokequizzz\]\(https:\/\/www\.instagram\.com\/pokequizzz\/\)/);
  assert.match(embed.fields[0].value, /New videos \(7D\): 2/);
  assert.match(embed.fields[0].value, /Views \(7D\): 5,200/);
});

test('buildSocialOverviewEmbed uses the Facebook branding', () => {
  const digests = [
    {
      channel_id: 'facebook_reels:poke-fb',
      account_key: 'poke-fb',
      channel_name: 'Poke Quizz',
      channel_url: 'https://www.facebook.com/page-id-1',
      platform: FACEBOOK_REELS_PLATFORM,
      window_days: 7,
      new_videos_count: 3,
      videos_with_snapshots_count: 3,
      total_views: 7800,
      all_time_views: 120000,
      total_likes: 0,
      total_comments: 0,
      total_shares: 0,
      total_subscribers_gained: 0,
      total_subscribers_lost: 0,
      median_views: 2400,
      insufficient_data: false,
      crossed_10k_views_count: 0,
      crossed_10k_views: [],
      retention_metrics_pending_count: 0,
    },
  ];
  const payload = buildSocialOverviewEmbed(digests, {
    platform: FACEBOOK_REELS_PLATFORM,
    asOf: '2026-11-29T00:00:00.000Z',
    windowDays: 7,
  });
  const embed = payload.embeds[0];
  assert.match(embed.title, /Weekly Facebook Reels Digest/);
  assert.match(embed.title, /📘/);
  assert.equal(embed.color, 0x1877F2);
});

test('buildTikTokCadenceDigest counts publications in the window per account', () => {
  const accounts = [
    { accountKey: 'poke-tt', displayName: 'pokequizz7', channelUrl: 'https://www.tiktok.com/@pokequizz7', timezone: 'Europe/Amsterdam' },
  ];
  const publications = [
    { id: 'tt-1', account_key: 'poke-tt', platform: TIKTOK_VIDEO_PLATFORM, status: 'published', published_at: '2026-11-27T08:00:00.000Z' },
    { id: 'tt-2', account_key: 'poke-tt', platform: TIKTOK_VIDEO_PLATFORM, status: 'published', published_at: '2026-11-20T08:00:00.000Z' },
    { id: 'tt-3', account_key: 'poke-tt', platform: TIKTOK_VIDEO_PLATFORM, status: 'published', published_at: '2026-11-11T08:00:00.000Z' },
  ];
  const digest = buildTikTokCadenceDigest({
    accounts,
    publications,
    asOf: '2026-11-29T00:00:00.000Z',
    windowDays: 7,
  });
  assert.equal(digest.account_count, 1);
  assert.equal(digest.total_new_publications_count, 1);
  assert.equal(digest.total_all_time_publications_count, 3);
  assert.equal(digest.accounts[0].new_publications_count, 1);
  assert.equal(digest.accounts[0].latest_published_at, '2026-11-27T08:00:00.000Z');
});

test('buildTikTokCadenceEmbed includes the Buffer cadence-only caveat', () => {
  const digest = {
    as_of: '2026-11-29T00:00:00.000Z',
    window_start: '2026-11-22T00:00:00.000Z',
    window_end: '2026-11-29T00:00:00.000Z',
    window_days: 7,
    account_count: 1,
    total_new_publications_count: 2,
    total_all_time_publications_count: 10,
    accounts: [
      {
        account_key: 'poke-tt',
        display_name: 'pokequizz7',
        channel_url: 'https://www.tiktok.com/@pokequizz7',
        new_publications_count: 2,
        all_time_publications_count: 10,
        latest_published_at: '2026-11-27T08:00:00.000Z',
      },
    ],
  };
  const payload = buildTikTokCadenceEmbed(digest);
  const embed = payload.embeds[0];
  assert.match(embed.title, /Weekly TikTok Cadence Digest/);
  assert.match(embed.title, /🎵/);
  assert.match(embed.description, /Scheduled via Buffer/);
  assert.match(embed.description, /Engagement metrics are not available on the free TikTok plan/);
  assert.equal(embed.fields.length, 1);
  assert.match(embed.fields[0].value, /Published \(7D\): 2/);
});

test('fetchSocialPlatformData filters publications by account key and fetches snapshots for every published publication', async () => {
  // all_time_views depends on latestSnapshotsByPublicationId having an entry
  // for every published publication, not only those within the digest window —
  // otherwise videos published before the window contribute 0 views to the
  // all-time total and the embed's "Views (all time)" collapses to the 7D sum.
  let historyCalls = 0;
  const store = {
    fetchPublicationsByPlatform: async ({ platform }) => [
      { id: 'pub-a', account_key: 'poke-ig', platform, status: 'published', published_at: '2026-11-25T10:00:00.000Z' },
      { id: 'pub-b', account_key: 'other-ig', platform, status: 'published', published_at: '2026-11-25T10:00:00.000Z' },
      { id: 'pub-c', account_key: 'poke-ig', platform, status: 'published', published_at: '2026-11-01T10:00:00.000Z' },
    ],
  };
  const snapshotHistoryFetcher = async ({ publications }) => {
    historyCalls += 1;
    assert.deepEqual(publications.map((pub) => pub.id).sort(), ['pub-a', 'pub-c']);
    return {
      snapshots: [],
      snapshotsByPublicationId: new Map(),
      latestByPublicationId: new Map([
        ['pub-a', { publication_id: 'pub-a', captured_at: '2026-11-28T09:00:00.000Z', metrics: { views: 1200 } }],
        ['pub-c', { publication_id: 'pub-c', captured_at: '2026-11-15T09:00:00.000Z', metrics: { views: 46800 } }],
      ]),
    };
  };
  const { publications, latestSnapshotsByPublicationId } = await fetchSocialPlatformData({
    store,
    platform: INSTAGRAM_REELS_PLATFORM,
    accounts: [{ accountKey: 'poke-ig' }],
    snapshotHistoryFetcher,
  });
  assert.equal(historyCalls, 1);
  assert.equal(publications.length, 2);
  assert.deepEqual(publications.map((pub) => pub.id).sort(), ['pub-a', 'pub-c']);
  assert.equal(latestSnapshotsByPublicationId.size, 2);
  assert.equal(latestSnapshotsByPublicationId.get('pub-a').metrics.views, 1200);
  assert.equal(latestSnapshotsByPublicationId.get('pub-c').metrics.views, 46800);
});

test('buildSocialAccountDigests reports all_time_views that exceed the 7D total when old publications have snapshots', async () => {
  // Regression test. Before the all-publications snapshot fetch, the same
  // digest run produced all_time_views == total_views (7D) because any
  // publication older than the window had a null snapshot and contributed
  // zero to the all-time sum.
  const publications = [
    { id: 'ig-recent', video_id: 'v-recent', account_key: 'poke-ig', platform: INSTAGRAM_REELS_PLATFORM, status: 'published', published_at: '2026-12-26T10:00:00.000Z' },
    { id: 'ig-old', video_id: 'v-old', account_key: 'poke-ig', platform: INSTAGRAM_REELS_PLATFORM, status: 'published', published_at: '2026-10-05T10:00:00.000Z' },
  ];
  const latestSnapshotsByPublicationId = new Map([
    ['ig-recent', { publication_id: 'ig-recent', captured_at: '2026-12-28T09:00:00.000Z', metrics: { views: 1500 } }],
    ['ig-old', { publication_id: 'ig-old', captured_at: '2026-10-20T09:00:00.000Z', metrics: { views: 42000 } }],
  ]);
  const [digest] = buildSocialAccountDigests({
    accounts: [{ accountKey: 'poke-ig', displayName: 'pokequizzz', channelUrl: '', timezone: 'Europe/Amsterdam' }],
    publications,
    latestSnapshotsByPublicationId,
    platform: INSTAGRAM_REELS_PLATFORM,
    asOf: '2026-12-29T12:00:00.000Z',
    windowDays: 7,
  });
  assert.equal(digest.new_videos_count, 1);
  assert.equal(digest.total_views, 1500);
  assert.equal(digest.all_time_views, 43500);
});

test('fetchSocialPlatformData skips snapshot fetch when withSnapshots is false', async () => {
  let historyCalls = 0;
  const store = {
    fetchPublicationsByPlatform: async ({ platform }) => [
      { id: 'pub-tt', account_key: 'poke-tt', platform, status: 'published', published_at: '2026-11-27T08:00:00.000Z' },
    ],
  };
  const snapshotHistoryFetcher = async () => {
    historyCalls += 1;
    return { snapshots: [], snapshotsByPublicationId: new Map(), latestByPublicationId: new Map() };
  };
  const { publications, latestSnapshotsByPublicationId } = await fetchSocialPlatformData({
    store,
    platform: TIKTOK_VIDEO_PLATFORM,
    accounts: [{ accountKey: 'poke-tt' }],
    withSnapshots: false,
    snapshotHistoryFetcher,
  });
  assert.equal(historyCalls, 0);
  assert.equal(publications.length, 1);
  assert.equal(latestSnapshotsByPublicationId.size, 0);
});
