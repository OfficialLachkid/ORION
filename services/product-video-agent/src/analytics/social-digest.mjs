import {
  buildChannelVideoAnalyticsDigest,
  buildVideoAnalyticsOverviewDigest,
} from '../video-analytics.mjs';
import { listEnabledAdditionalPublicationTargets } from '../social-publication-targets.mjs';

export const INSTAGRAM_REELS_PLATFORM = 'instagram_reels';
export const FACEBOOK_REELS_PLATFORM = 'facebook_reels';
export const TIKTOK_VIDEO_PLATFORM = 'tiktok_video';

export const SOCIAL_DIGEST_PLATFORMS = Object.freeze([
  INSTAGRAM_REELS_PLATFORM,
  FACEBOOK_REELS_PLATFORM,
  TIKTOK_VIDEO_PLATFORM,
]);

const PLATFORM_META = Object.freeze({
  [INSTAGRAM_REELS_PLATFORM]: {
    label: 'Instagram Reels',
    titlePrefix: 'Weekly Instagram Reels Digest',
    icon: '📸',
    color: 0xE1306C,
    kind: 'full',
  },
  [FACEBOOK_REELS_PLATFORM]: {
    label: 'Facebook Reels',
    titlePrefix: 'Weekly Facebook Reels Digest',
    icon: '📘',
    color: 0x1877F2,
    kind: 'full',
  },
  [TIKTOK_VIDEO_PLATFORM]: {
    label: 'TikTok',
    titlePrefix: 'Weekly TikTok Cadence Digest',
    icon: '🎵',
    color: 0x010101,
    kind: 'cadence',
  },
});

export function getSocialPlatformMeta(platform) {
  return PLATFORM_META[platform] || null;
}

function normalizeText(value) {
  return String(value || '').trim();
}

function formatNumber(value) {
  if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) {
    return 'n/a';
  }
  return Number(value).toLocaleString('en-US');
}

function formatDate(value) {
  const parsed = value instanceof Date ? value : new Date(value || '');
  if (Number.isNaN(parsed.valueOf())) return 'n/a';
  return parsed.toISOString().slice(0, 10);
}

function startOfWindow(endDate, windowDays) {
  const end = new Date(endDate.valueOf());
  end.setUTCDate(end.getUTCDate() - windowDays);
  return end;
}

function resolveSocialChannelUrl(platform, target = {}) {
  if (platform === INSTAGRAM_REELS_PLATFORM) {
    const handle = normalizeText(target?.instagram?.expected_username).replace(/^@/u, '');
    return handle ? `https://www.instagram.com/${handle}/` : '';
  }
  if (platform === FACEBOOK_REELS_PLATFORM) {
    const pageId = normalizeText(target?.facebook?.page_id);
    return pageId ? `https://www.facebook.com/${pageId}` : '';
  }
  if (platform === TIKTOK_VIDEO_PLATFORM) {
    const handle = normalizeText(
      target?.tiktok?.expected_username || target?.buffer?.expected_username,
    ).replace(/^@/u, '');
    return handle ? `https://www.tiktok.com/@${handle}` : '';
  }
  return '';
}

function resolveDisplayName(platform, target = {}, sourceProfileName = '') {
  if (platform === INSTAGRAM_REELS_PLATFORM) {
    return normalizeText(
      target?.instagram?.story?.display_name
        || target?.instagram?.expected_username
        || sourceProfileName,
    ) || target.accountKey;
  }
  if (platform === FACEBOOK_REELS_PLATFORM) {
    return normalizeText(
      target?.facebook?.expected_page_name || sourceProfileName,
    ) || target.accountKey;
  }
  if (platform === TIKTOK_VIDEO_PLATFORM) {
    return normalizeText(
      target?.tiktok?.expected_username
        || target?.buffer?.expected_username
        || sourceProfileName,
    ) || target.accountKey;
  }
  return normalizeText(sourceProfileName) || target.accountKey;
}

export function listSocialDigestAccounts(channelProfiles = [], platform) {
  const accounts = new Map();
  for (const profile of channelProfiles) {
    for (const target of listEnabledAdditionalPublicationTargets(profile)) {
      if (target.platform !== platform) continue;
      const accountKey = normalizeText(target.accountKey);
      if (!accountKey || accounts.has(accountKey)) continue;
      accounts.set(accountKey, {
        accountKey,
        platform,
        displayName: resolveDisplayName(platform, target, profile.name),
        channelUrl: resolveSocialChannelUrl(platform, target),
        sourceAccountKey: normalizeText(profile.account_key),
        sourceProfileName: normalizeText(profile.name),
        timezone: normalizeText(profile.timezone) || 'UTC',
      });
    }
  }
  return [...accounts.values()];
}

function groupPublicationsByAccount(publications = []) {
  const byAccount = new Map();
  for (const publication of publications) {
    const accountKey = normalizeText(publication?.account_key);
    if (!accountKey) continue;
    if (!byAccount.has(accountKey)) byAccount.set(accountKey, []);
    byAccount.get(accountKey).push(publication);
  }
  return byAccount;
}

export async function fetchSocialPlatformData({
  store,
  platform,
  accounts,
  asOf,
  windowDays,
  publicationSelect = 'id,video_id,platform,account_key,status,external_id,public_url,title,published_at,uploaded_at,created_at',
  withSnapshots = true,
}) {
  if (!accounts?.length) {
    return { publications: [], latestSnapshotsByPublicationId: new Map() };
  }

  const rawPublications = await store.fetchPublicationsByPlatform({
    platform,
    select: publicationSelect,
    status: 'eq.published',
    order: 'published_at.desc',
    queryClass: `social_digest_publications_${platform}`,
  });

  const accountKeys = new Set(accounts.map((account) => account.accountKey));
  const publications = (Array.isArray(rawPublications) ? rawPublications : [])
    .filter((row) => accountKeys.has(normalizeText(row?.account_key)));

  const latestSnapshotsByPublicationId = new Map();
  if (!withSnapshots || publications.length === 0) {
    return { publications, latestSnapshotsByPublicationId };
  }

  const windowStart = startOfWindow(new Date(asOf || Date.now()), windowDays);
  const windowPublicationIds = publications
    .filter((publication) => {
      const publishedAt = publication?.published_at
        || publication?.uploaded_at
        || publication?.created_at;
      const parsed = publishedAt ? new Date(publishedAt) : null;
      return parsed && !Number.isNaN(parsed.valueOf()) && parsed >= windowStart;
    })
    .map((publication) => normalizeText(publication.id))
    .filter(Boolean);

  if (windowPublicationIds.length === 0) {
    return { publications, latestSnapshotsByPublicationId };
  }

  const snapshotRows = await store.fetchAnalyticsSnapshotsByPublicationIds(windowPublicationIds, {
    select: 'publication_id,captured_at,metrics',
    order: 'captured_at.desc',
  });

  for (const row of Array.isArray(snapshotRows) ? snapshotRows : []) {
    const publicationId = normalizeText(row?.publication_id);
    if (!publicationId) continue;
    if (!latestSnapshotsByPublicationId.has(publicationId)) {
      latestSnapshotsByPublicationId.set(publicationId, row);
    }
  }

  return { publications, latestSnapshotsByPublicationId };
}

export function buildSocialAccountDigests({
  accounts = [],
  publications = [],
  latestSnapshotsByPublicationId = new Map(),
  platform,
  asOf,
  windowDays,
}) {
  const publicationsByAccount = groupPublicationsByAccount(publications);
  return accounts.map((account) => {
    const accountPublications = publicationsByAccount.get(account.accountKey) || [];
    const digest = buildChannelVideoAnalyticsDigest({
      channelProfile: {
        id: `${platform}:${account.accountKey}`,
        account_key: account.accountKey,
        name: account.displayName,
        platform,
        timezone: account.timezone,
      },
      publications: accountPublications,
      latestSnapshotsByPublicationId,
      asOf,
      windowDays,
    });
    return {
      ...digest,
      channel_url: account.channelUrl,
    };
  });
}

export function buildTikTokCadenceDigest({
  accounts = [],
  publications = [],
  asOf,
  windowDays,
}) {
  const endDate = new Date(asOf || Date.now());
  const windowStart = startOfWindow(endDate, windowDays);
  const publicationsByAccount = groupPublicationsByAccount(publications);
  const accountRows = accounts.map((account) => {
    const rows = publicationsByAccount.get(account.accountKey) || [];
    const windowRows = rows.filter((row) => {
      const publishedAt = row?.published_at || row?.uploaded_at || row?.created_at;
      const parsed = publishedAt ? new Date(publishedAt) : null;
      return parsed && !Number.isNaN(parsed.valueOf()) && parsed >= windowStart;
    });
    const sorted = windowRows.slice().sort((left, right) => (
      (new Date(right?.published_at || right?.uploaded_at || 0)).valueOf()
        - (new Date(left?.published_at || left?.uploaded_at || 0)).valueOf()
    ));
    return {
      account_key: account.accountKey,
      display_name: account.displayName,
      channel_url: account.channelUrl,
      new_publications_count: windowRows.length,
      all_time_publications_count: rows.length,
      latest_published_at: sorted[0]?.published_at || sorted[0]?.uploaded_at || null,
    };
  });
  return {
    as_of: endDate.toISOString(),
    window_start: windowStart.toISOString(),
    window_end: endDate.toISOString(),
    window_days: Number(windowDays),
    account_count: accountRows.length,
    total_new_publications_count: accountRows.reduce((sum, row) => sum + row.new_publications_count, 0),
    total_all_time_publications_count: accountRows.reduce((sum, row) => sum + row.all_time_publications_count, 0),
    accounts: accountRows,
  };
}

function buildSocialAccountField(digest, windowLabel) {
  const header = digest.channel_url
    ? `[${digest.channel_name}](${digest.channel_url}) (${digest.account_key})`
    : `${digest.channel_name} (${digest.account_key})`;
  return {
    name: header,
    value: [
      `- New videos (${windowLabel}): ${formatNumber(digest.new_videos_count)}`,
      `- Views (${windowLabel}): ${formatNumber(digest.total_views)}`,
      `- Views (all time): ${formatNumber(digest.all_time_views)}`,
      `- Median views: ${formatNumber(digest.median_views)}`,
      `- Likes (${windowLabel}): ${formatNumber(digest.total_likes)}`,
      `- Comments (${windowLabel}): ${formatNumber(digest.total_comments)}`,
      `- Signal: ${digest.videos_with_snapshots_count < digest.new_videos_count
        ? 'partial'
        : digest.insufficient_data ? 'insufficient data' : 'usable'}`,
    ].join('\n'),
    inline: false,
  };
}

export function buildSocialOverviewEmbed(accountDigests = [], { platform, asOf, windowDays } = {}) {
  const meta = getSocialPlatformMeta(platform) || { label: platform, titlePrefix: `Weekly ${platform} Digest`, color: 0x4f5664, icon: '' };
  const overview = buildVideoAnalyticsOverviewDigest({
    channelDigests: accountDigests,
    asOf,
    windowDays,
  });
  const windowLabel = `${overview.window_days}D`;
  const title = `${meta.icon ? `${meta.icon} ` : ''}${meta.titlePrefix} (${overview.window_days}d) | ${formatDate(overview.as_of)}`;
  const fields = accountDigests.slice(0, 25).map((digest) => buildSocialAccountField(digest, windowLabel));
  return {
    embeds: [
      {
        title,
        description: [
          `Accounts: **${overview.channel_count}**`,
          `New videos (${windowLabel}): **${formatNumber(overview.total_new_videos_count)}**`,
          `Videos with snapshots (${windowLabel}): **${formatNumber(overview.total_videos_with_snapshots_count)}**`,
          `Combined views (${windowLabel}): **${formatNumber(overview.total_views)}**`,
          `Total views (all time): **${formatNumber(overview.total_all_time_views)}**`,
        ].join('\n'),
        color: meta.color,
        fields,
      },
    ],
  };
}

export function buildTikTokCadenceEmbed(cadenceDigest = {}) {
  const meta = getSocialPlatformMeta(TIKTOK_VIDEO_PLATFORM);
  const windowLabel = `${cadenceDigest.window_days}D`;
  const accounts = Array.isArray(cadenceDigest.accounts) ? cadenceDigest.accounts : [];
  const fields = accounts.slice(0, 25).map((account) => ({
    name: account.channel_url
      ? `[${account.display_name}](${account.channel_url}) (${account.account_key})`
      : `${account.display_name} (${account.account_key})`,
    value: [
      `- Published (${windowLabel}): ${formatNumber(account.new_publications_count)}`,
      `- Published (all time): ${formatNumber(account.all_time_publications_count)}`,
      `- Latest: ${account.latest_published_at ? formatDate(account.latest_published_at) : 'n/a'}`,
    ].join('\n'),
    inline: false,
  }));
  return {
    embeds: [
      {
        title: `${meta.icon} ${meta.titlePrefix} (${cadenceDigest.window_days}d) | ${formatDate(cadenceDigest.as_of)}`,
        description: [
          `Accounts: **${cadenceDigest.account_count}**`,
          `Published (${windowLabel}): **${formatNumber(cadenceDigest.total_new_publications_count)}**`,
          `Published (all time): **${formatNumber(cadenceDigest.total_all_time_publications_count)}**`,
          '_Scheduled via Buffer. Engagement metrics are not available on the free TikTok plan — cadence only._',
        ].join('\n'),
        color: meta.color,
        fields,
      },
    ],
  };
}
