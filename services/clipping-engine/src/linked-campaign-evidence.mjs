import {
  buildGoogleDocumentEvidenceRunCode,
  googleDocumentId,
  unwrapGoogleRedirectUrl,
} from './google-doc-evidence.mjs';

const EVIDENCE_LABEL_PATTERN = /\b(?:account|bio|brief|campaign|engagement|formats?|guides?|modules?|profile|requirements?|resources?|rules?|setup|sources?|target|warmup)\b/iu;
const SUPPORTING_LINK_PATTERN = /\b(?:asset|clip|download|end card|episode|footage|headline|media|reference|resource|source|video)\b/iu;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, parsed));
}

function canonicalPrefix(value) {
  const parsed = new URL(String(value || ''));
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Linked evidence URL prefixes must use HTTPS without embedded credentials.');
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString();
}

export function resolveLinkedEvidenceSettings(marketplace = {}) {
  const raw = marketplace.linked_evidence_settings;
  if (!raw) {
    return {
      enabled: false,
      allowedUrlPrefixes: [],
      maxPages: 0,
      maxDepth: 0,
      maxResponseBytesPerPage: 0,
      maxTotalResponseBytes: 0,
      maxCharsPerPage: 0,
      maxTotalChars: 0,
    };
  }
  return {
    enabled: true,
    allowedUrlPrefixes: [...new Set(raw.allowed_url_prefixes.map(canonicalPrefix))],
    maxPages: boundedInteger(raw.max_pages_per_inspection, 10, 1, 20),
    maxDepth: boundedInteger(raw.max_depth, 2, 0, 3),
    maxResponseBytesPerPage: boundedInteger(
      raw.max_response_bytes_per_page,
      1_000_000,
      100_000,
      16_000_000,
    ),
    maxTotalResponseBytes: boundedInteger(
      raw.max_total_response_bytes,
      4_000_000,
      500_000,
      64_000_000,
    ),
    maxCharsPerPage: boundedInteger(raw.max_chars_per_page, 20_000, 1_000, 30_000),
    maxTotalChars: boundedInteger(raw.max_total_chars, 80_000, 5_000, 200_000),
  };
}

export function canonicalizeLinkedEvidenceUrl(value, settings) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    parsed.hash = '';
    parsed.search = '';
    const canonical = parsed.toString();
    return settings.allowedUrlPrefixes.some((prefix) => canonical.startsWith(prefix))
      ? canonical
      : null;
  } catch {
    return null;
  }
}

function safeSupportingUrl(value) {
  try {
    const unwrapped = unwrapGoogleRedirectUrl(value);
    if (!unwrapped) return null;
    const parsed = new URL(unwrapped);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (parsed.hostname === 'drive.google.com'
        && !/^\/(?:drive\/folders|file\/d)\//u.test(parsed.pathname)) return null;
    parsed.hash = '';
    parsed.search = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function plainTextSupportingLinks(body) {
  const lines = String(body || '').split(/\r?\n/gu).map((value) => value.trim()).filter(Boolean);
  const output = [];
  for (let index = 0; index < lines.length; index += 1) {
    const urls = lines[index].match(/https:\/\/[^\s<>()"']+/giu) || [];
    for (const rawUrl of urls) {
      const url = safeSupportingUrl(rawUrl.replace(/[.,;:!?]+$/gu, ''));
      if (!url) continue;
      const sameLineLabel = lines[index].replace(rawUrl, '').replace(/[:\-\s]+$/gu, '').trim();
      const contextualLabel = sameLineLabel || lines
        .slice(Math.max(0, index - 3), index)
        .reverse()
        .find((line) => !/https:\/\//iu.test(line) && SUPPORTING_LINK_PATTERN.test(line));
      if (!contextualLabel || !SUPPORTING_LINK_PATTERN.test(contextualLabel)) continue;
      output.push({ label: contextualLabel.slice(0, 300), url });
    }
  }
  return output;
}

function evidencePriority(link = {}) {
  const label = String(link.label || '');
  if (/\b(?:rules?|requirements?)\b/iu.test(label)) return 0;
  if (/\b(?:account setup|formats?|resources?|source)\b/iu.test(label)) return 1;
  if (/\b(?:bio|engagement|guides?|modules?|profile|warmup|target)\b/iu.test(label)) return 2;
  return 3;
}

function candidateLinks(links, settings, depth) {
  return (Array.isArray(links) ? links : [])
    .map((link) => ({
      label: String(link?.label || '').trim().slice(0, 300),
      url: canonicalizeLinkedEvidenceUrl(link?.url, settings),
      depth,
    }))
    .filter((link) => link.url && (depth === 0 || EVIDENCE_LABEL_PATTERN.test(link.label)))
    .sort((left, right) => evidencePriority(left) - evidencePriority(right));
}

export function buildLinkedEvidencePageRunCode({ targetUrl, settings }) {
  const canonicalTarget = canonicalizeLinkedEvidenceUrl(targetUrl, settings);
  if (!canonicalTarget) throw new Error('Linked evidence target is outside configured URL prefixes.');
  if (googleDocumentId(canonicalTarget)) {
    return buildGoogleDocumentEvidenceRunCode({
      targetUrl: canonicalTarget,
      maximumChars: settings.maxCharsPerPage,
      maximumBytes: settings.maxResponseBytesPerPage,
    });
  }
  return `async (page) => {
    const targetUrl = ${JSON.stringify(canonicalTarget)};
    const allowedPrefixes = ${JSON.stringify(settings.allowedUrlPrefixes)};
    const maximumChars = ${settings.maxCharsPerPage};
    const maximumBytes = ${settings.maxResponseBytesPerPage};
    const allowed = (value) => allowedPrefixes.some((prefix) => String(value || '').startsWith(prefix));
    if (!allowed(targetUrl)) return { status: 'blocked_target', url: targetUrl };
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const currentUrl = page.url();
    if (!allowed(currentUrl)) return { status: 'blocked_redirect', url: currentUrl };
    return page.evaluate(({ maximumChars: limit, maximumResponseBytes }) => {
      const normalize = (value) => String(value || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
      const ignored = /^(?:skip to content|sign up or login|accept all|reject all|notion uses cookies.*)$/i;
      const responseBytes = new Blob([document.documentElement?.outerHTML || '']).size;
      if (responseBytes > maximumResponseBytes) {
        return { status: 'response_too_large', url: location.href };
      }
      const lines = String(document.body?.innerText || '')
        .split(/\\r?\\n/g)
        .map(normalize)
        .filter((line) => line && !ignored.test(line));
      const fullBody = lines.join('\\n');
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map((link) => ({ label: normalize(link.innerText), url: link.href }))
        .filter((link) => /^https:\\/\\//i.test(link.url))
        .filter((link, index, all) => all.findIndex((item) => item.url === link.url) === index)
        .slice(0, 100);
      return {
        status: 'captured',
        url: location.href,
        title: normalize(document.title || document.querySelector('h1')?.textContent || ''),
        body: fullBody.slice(0, limit),
        body_truncated: fullBody.length > limit,
        response_bytes: responseBytes,
        links,
      };
    }, { maximumChars, maximumResponseBytes: maximumBytes });
  }`;
}

export async function collectLinkedCampaignEvidence({
  initialLinks = [],
  settings,
  readPage,
} = {}) {
  if (!settings?.enabled) {
    return { status: 'disabled', sections: [], supporting_links: [], errors: [], truncated: false };
  }
  const queue = candidateLinks(initialLinks, settings, 0);
  const queued = new Set(queue.map((item) => item.url));
  const visited = new Set();
  const sections = [];
  const errors = [];
  const supportingLinks = [];
  let totalChars = 0;
  let totalResponseBytes = 0;
  let truncated = false;

  while (queue.length > 0 && sections.length < settings.maxPages) {
    const candidate = queue.shift();
    if (!candidate?.url || visited.has(candidate.url)) continue;
    visited.add(candidate.url);
    let page;
    try {
      page = await readPage(candidate.url);
    } catch (error) {
      errors.push({ url: candidate.url, reason: String(error?.name || 'read_failed') });
      continue;
    }
    if (page?.status !== 'captured') {
      errors.push({ url: candidate.url, reason: String(page?.status || 'read_failed') });
      continue;
    }
    const responseBytes = Math.max(0, Number(page.response_bytes || 0));
    if (responseBytes > settings.maxResponseBytesPerPage) {
      errors.push({ url: candidate.url, reason: 'response_too_large' });
      continue;
    }
    if (responseBytes > 0 && totalResponseBytes + responseBytes > settings.maxTotalResponseBytes) {
      errors.push({ url: candidate.url, reason: 'response_budget_exhausted' });
      truncated = true;
      break;
    }
    totalResponseBytes += responseBytes;
    const body = String(page.body || '');
    const remaining = settings.maxTotalChars - totalChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const boundedBody = body.slice(0, remaining);
    totalChars += boundedBody.length;
    const sourceUrl = canonicalizeLinkedEvidenceUrl(page.url, settings) || candidate.url;
    const section = {
      source_url: sourceUrl,
      title: String(page.title || candidate.label || '').slice(0, 500),
      body: boundedBody,
      depth: candidate.depth,
    };
    sections.push(section);
    if (page.body_truncated || boundedBody.length < body.length) truncated = true;

    for (const link of page.links || []) {
      const label = String(link?.label || '').trim().slice(0, 300);
      const supportingUrl = safeSupportingUrl(link?.url);
      if (supportingUrl && SUPPORTING_LINK_PATTERN.test(label)) {
        supportingLinks.push({ label, url: supportingUrl });
      }
    }
    supportingLinks.push(...plainTextSupportingLinks(body));
    if (candidate.depth >= settings.maxDepth) continue;
    for (const link of candidateLinks(page.links, settings, candidate.depth + 1)) {
      if (visited.has(link.url) || queued.has(link.url)) continue;
      queued.add(link.url);
      queue.push(link);
    }
    queue.sort((left, right) => evidencePriority(left) - evidencePriority(right));
  }

  if (queue.some((item) => !visited.has(item.url))) truncated = true;
  const uniqueSupporting = supportingLinks.filter((link, index, all) => (
    all.findIndex((item) => item.url === link.url) === index
  )).slice(0, 50);
  return {
    status: errors.length > 0 || truncated ? 'incomplete' : 'complete',
    sections,
    supporting_links: uniqueSupporting,
    errors,
    truncated,
    page_count: sections.length,
    total_chars: totalChars,
    total_response_bytes: totalResponseBytes,
  };
}
