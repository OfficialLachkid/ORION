import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isCampaignMediaCandidateUrl } from './campaign-supplied-source.mjs';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const CDN_HOST = 'crusercontent.com';
const DRIVE_HOSTS = new Set(['drive.google.com', 'drive.usercontent.google.com']);
const CONTENT_TYPE_EXTENSION = new Map([
  ['video/mp4', '.mp4'],
  ['video/quicktime', '.mov'],
  ['video/webm', '.webm'],
  ['video/x-matroska', '.mkv'],
]);

function safeUrl(value) {
  const url = new URL(String(value || ''));
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Campaign source URL must be ordinary HTTPS without credentials or a port.');
  }
  return url;
}

function permittedHost(url) {
  const host = url.hostname.toLowerCase();
  return host === CDN_HOST || DRIVE_HOSTS.has(host);
}

export function resolveCampaignDownloadUrl(value) {
  if (!isCampaignMediaCandidateUrl(value)) {
    throw new Error('Campaign source is not an individual video or Google Drive file link.');
  }
  const url = safeUrl(value);
  if (!permittedHost(url)) {
    throw new Error('Campaign source host has no authorized download adapter.');
  }
  if (url.hostname === 'drive.google.com') {
    const fileId = url.pathname.match(/^\/file\/d\/([a-z\d_-]+)(?:\/|$)/iu)?.[1]
      || url.searchParams.get('id');
    if (!fileId || !/^[a-z\d_-]+$/iu.test(fileId)) {
      throw new Error('Google Drive source must identify one file.');
    }
    return new URL(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`);
  }
  return url;
}

function checkedRedirect(current, location) {
  const next = safeUrl(new URL(String(location || ''), current));
  if (!permittedHost(next)) {
    throw new Error('Campaign source redirected outside its authorized media hosts.');
  }
  return next;
}

function contentExtension(response, url) {
  const type = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('video/') && type !== 'application/octet-stream') {
    throw new Error('Campaign source did not return a video download.');
  }
  const disposition = String(response.headers.get('content-disposition') || '');
  const filename = disposition.match(/filename\s*=\s*"?([^";]+)"?/iu)?.[1] || '';
  const extension = extname(filename || url.pathname).toLowerCase();
  const resolved = VIDEO_EXTENSIONS.has(extension) ? extension : CONTENT_TYPE_EXTENSION.get(type);
  if (!resolved) throw new Error('Campaign source video format could not be verified from its response.');
  return resolved;
}

export async function downloadCampaignSource({
  sourceUrl,
  quarantineDirectory,
  maximumBytes,
  fetchImpl = fetch,
  now = new Date(),
} = {}) {
  let url = resolveCampaignDownloadUrl(sourceUrl);
  const maxBytes = Number(maximumBytes);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Campaign source download requires a finite byte ceiling.');
  }
  let response;
  const signal = AbortSignal.timeout(20 * 60_000);
  for (let hop = 0; hop <= 5; hop += 1) {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    if (hop === 5) throw new Error('Campaign source exceeded the redirect ceiling.');
    url = checkedRedirect(url, response.headers.get('location'));
    await response.body?.cancel();
  }
  if (!response?.ok || !response.body) {
    throw new Error(`Campaign source was unavailable (HTTP ${response?.status || 'unknown'}).`);
  }
  const declaredBytes = Number(response.headers.get('content-length') || 0);
  if (declaredBytes > maxBytes) throw new Error('Campaign source exceeds the configured byte ceiling.');
  const extension = contentExtension(response, url);
  const stagedPath = resolve(quarantineDirectory, `campaign-source-${now.getTime()}-${randomUUID()}${extension}`);
  let receivedBytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      receivedBytes += chunk.length;
      callback(receivedBytes > maxBytes
        ? new Error('Campaign source exceeded the configured streaming byte ceiling.')
        : null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(stagedPath, { flags: 'wx' }));
    if (receivedBytes === 0) throw new Error('Campaign source download was empty.');
    return { path: stagedPath, size_bytes: receivedBytes, extension };
  } catch (error) {
    await unlink(stagedPath).catch(() => {});
    throw error;
  }
}
