const VIDEO_EXTENSION = /\.(?:mp4|m4v|mov|webm|mkv)$/iu;
const NON_SOURCE_HOSTS = [
  'youtube.com', 'youtu.be', 'tiktok.com', 'instagram.com',
  'twitch.tv', 'facebook.com', 'x.com', 'twitter.com',
];
const SOURCE_LABEL = /\b(?:source|footage|video|media|trailer)\b|\.(?:mp4|m4v|mov|webm|mkv)\b/iu;
const SUPPLIED_MEDIA = /\b(?:we|our|the\s+(?:campaign|brand|creator))\b[^.!?\n]{0,100}\b(?:provide|provided|supply|supplied|attach|attached|upload|uploaded)\b[^.!?\n]{0,120}\b(?:trailer|footage|clips?|videos?|media|assets?|files?)\b|\b(?:use|download)\s+(?:the|our)\s+(?:provided|supplied|attached)\s+(?:trailer|footage|clips?|videos?|media|assets?|files?)\b/iu;
const MAKE_VIDEO = /\b(?:make|create|edit|clip|cut|turn)\b[^.!?\n]{0,100}\b(?:clips?|videos?|reels?|shorts?)\b/iu;
const PUBLICATION = /\b(?:post|publish|submit)\b[^.!?\n]{0,100}\b(?:clips?|videos?|reels?|shorts?|it|them|publicly)\b/iu;
const CONTRADICTION = /\b(?:non[- ]commercial\s+only|no\s+commercial\s+use|do\s+not\s+(?:edit|modify|post|publish|redistribute|reuse)\b|not\s+(?:allowed|permitted)\s+to\s+(?:edit|post|publish|redistribute))\b/iu;

function normalizedUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function isCampaignMediaCandidateUrl(value) {
  const url = normalizedUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (NON_SOURCE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))) return false;
  if (host === 'drive.google.com') {
    return /^\/file\/d\/[a-z\d_-]+(?:\/|$)/iu.test(url.pathname)
      || (['/open', '/uc'].includes(url.pathname)
        && /^[a-z\d_-]+$/iu.test(url.searchParams.get('id') || ''));
  }
  if (host === 'drive.usercontent.google.com') {
    return url.pathname === '/download'
      && /^[a-z\d_-]+$/iu.test(url.searchParams.get('id') || '');
  }
  return VIDEO_EXTENSION.test(url.pathname);
}

export function isCreatorOrCollectionPageUrl(value) {
  const url = normalizedUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return NON_SOURCE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))
    || (host === 'drive.google.com' && !isCampaignMediaCandidateUrl(value));
}

export function collectLabeledSourceUrls(snapshot) {
  return [...new Set((snapshot?.links || [])
    .filter((link) => SOURCE_LABEL.test(String(link?.label || ''))
      || isCampaignMediaCandidateUrl(link?.url))
    .map((link) => normalizedUrl(link?.url))
    .filter((url) => url && !isCreatorOrCollectionPageUrl(url.toString())
      && !/\/c\/campaigns\//u.test(url.pathname)
      && url.hostname !== 'app.notion.com' && !url.hostname.endsWith('.notion.so'))
    .map((url) => url.toString()))];
}

function evidenceFragments(snapshot) {
  return [
    { source_url: snapshot?.url, body: snapshot?.body },
    ...(snapshot?.evidenceSections || []),
  ].filter((fragment) => normalizedUrl(fragment?.source_url) && fragment?.body);
}

function evidenceLine(body, pattern) {
  return String(body).split(/\r?\n|(?<=[.!?])\s+/u)
    .map((line) => line.trim())
    .find((line) => pattern.test(line));
}

export function inferCampaignSuppliedScope({ snapshot, mediaUrls = [], identity, rights }) {
  const mediaCandidates = mediaUrls.filter(isCampaignMediaCandidateUrl);
  const unchanged = { identity, rights, mediaCandidates };
  if (mediaCandidates.length === 0
      || identity?.source_permission_status === 'conflicting'
      || rights?.commercial_redistribution_status === 'conflicting'
      || evidenceFragments(snapshot).some((fragment) => CONTRADICTION.test(fragment.body))) {
    return unchanged;
  }
  for (const fragment of evidenceFragments(snapshot)) {
    const supplied = evidenceLine(fragment.body, SUPPLIED_MEDIA);
    const made = evidenceLine(fragment.body, MAKE_VIDEO);
    const posted = evidenceLine(fragment.body, PUBLICATION);
    if (!supplied || !made || !posted) continue;
    const evidenceText = [...new Set([supplied, made, posted])].join(' ').slice(0, 1000);
    return {
      mediaCandidates,
      identity: {
        ...identity,
        ...(identity.source_permission_status === 'missing'
          ? {
            source_permission_status: 'claimed',
            source_permission_evidence_url: fragment.source_url,
            source_permission_evidence_text: evidenceText,
          }
          : {}),
      },
      rights: {
        ...rights,
        ...(rights.commercial_redistribution_status === 'missing'
          ? {
            commercial_redistribution_status: 'claimed',
            commercial_redistribution_evidence_url: fragment.source_url,
            commercial_redistribution_evidence_text: evidenceText,
          }
          : {}),
        ...(rights.underlying_ip_basis === 'unknown'
          ? {
            underlying_ip_basis: 'campaign_claimed_scope',
            underlying_ip_evidence_url: fragment.source_url,
          }
          : {}),
      },
    };
  }
  return unchanged;
}
