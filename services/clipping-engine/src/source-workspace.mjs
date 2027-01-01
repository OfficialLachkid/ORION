import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { runLocalProcess } from '../../product-video-agent/src/process-runner.mjs';
import { resolveFfmpegExecutable } from '../../product-video-agent/src/runtime-executables.mjs';
import {
  ClippingSourceManifestSchema,
  normalizeLocalSourceIntake,
} from './source-contract.mjs';
import { accountRequirementsWereAssessed } from './campaign-account-requirements.mjs';

export const CLIPPING_WORKSPACE_DIRECTORIES = Object.freeze([
  'evidence',
  'sources',
  'proxies',
  'transcripts',
  'renders',
  'manifests',
  'quarantine',
]);

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.avi', '.m4v', '.mkv', '.mov', '.mp4', '.webm']);

function isInside(root, candidate) {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const pathFromRoot = relative(resolvedRoot, resolvedCandidate);
  return pathFromRoot === '' || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== '..');
}

function assertProductionArchiveRoot(root, options = {}) {
  if (!isAbsolute(root)) throw new Error('Clipping archive root must be absolute.');
  if (options.allowNonT7Root === true) return;
  if (!isInside('/Volumes/T7', root) || resolve(root) === '/Volumes/T7') {
    throw new Error('Clipping media archive must be a child of /Volumes/T7.');
  }
}

function availableBytes(fileSystemStats) {
  return Number(fileSystemStats.bavail) * Number(fileSystemStats.bsize);
}

function atomicWriteJson(path, value, dependencies = {}) {
  const write = dependencies.writeFileSync || writeFileSync;
  const rename = dependencies.renameSync || renameSync;
  const remove = dependencies.rmSync || rmSync;
  const temporaryPath = `${path}.${randomUUID()}.partial`;
  try {
    write(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    rename(temporaryPath, path);
  } finally {
    remove(temporaryPath, { force: true });
  }
}

function assertDirectoryChain(root, target, lstat = lstatSync) {
  const pathFromRoot = relative(resolve(root), resolve(target));
  if (!isInside(root, target)) throw new Error('Clipping workspace directory escaped its root.');
  let current = resolve(root);
  for (const segment of pathFromRoot.split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    const entry = lstat(current);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Clipping workspace directory is not a real directory: ${current}`);
    }
  }
}

export function inspectClippingWorkspace(config, options = {}) {
  const archiveRoot = resolve(config.archive_root);
  assertProductionArchiveRoot(archiveRoot, options);
  const fs = {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statfsSync,
    writeFileSync,
    ...options,
  };
  if (options.provision === true) fs.mkdirSync(archiveRoot, { recursive: true });
  if (!fs.existsSync(archiveRoot)) {
    return { ready: false, reason: 'archive_root_missing', archive_root: archiveRoot };
  }
  if (fs.lstatSync(archiveRoot).isSymbolicLink() || !fs.lstatSync(archiveRoot).isDirectory()) {
    return { ready: false, reason: 'archive_root_invalid', archive_root: archiveRoot };
  }
  const paths = Object.fromEntries(CLIPPING_WORKSPACE_DIRECTORIES.map((name) => [name, resolve(archiveRoot, name)]));
  if (options.provision === true) {
    for (const path of Object.values(paths)) fs.mkdirSync(path, { recursive: true });
  }
  const missing = Object.entries(paths).filter(([, path]) => !fs.existsSync(path)).map(([name]) => name);
  if (missing.length > 0) {
    return { ready: false, reason: 'workspace_directories_missing', archive_root: archiveRoot, missing };
  }
  const invalid = Object.entries(paths).filter(([, path]) => {
    const entry = fs.lstatSync(path);
    return entry.isSymbolicLink() || !entry.isDirectory();
  }).map(([name]) => name);
  if (invalid.length > 0) {
    return { ready: false, reason: 'workspace_directories_invalid', archive_root: archiveRoot, invalid };
  }
  const freeBytes = availableBytes(fs.statfsSync(archiveRoot));
  if (freeBytes < config.media.minimum_free_bytes) {
    return { ready: false, reason: 'insufficient_free_space', archive_root: archiveRoot, free_bytes: freeBytes };
  }
  const probePath = resolve(paths.manifests, `.write-probe-${randomUUID()}`);
  try {
    fs.writeFileSync(probePath, 'orion-clipping-write-probe', { flag: 'wx' });
    const renamedPath = `${probePath}.verified`;
    fs.renameSync(probePath, renamedPath);
    if (fs.readFileSync(renamedPath, 'utf8') !== 'orion-clipping-write-probe') {
      throw new Error('Workspace write probe readback differed.');
    }
    fs.rmSync(renamedPath, { force: true });
  } catch (error) {
    fs.rmSync(probePath, { force: true });
    return {
      ready: false,
      reason: 'atomic_write_unavailable',
      archive_root: archiveRoot,
      detail: String(error?.message || error).slice(0, 300),
    };
  }
  return { ready: true, reason: 'ready', archive_root: archiveRoot, free_bytes: freeBytes, paths };
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function parseFrameRate(value) {
  const [numerator, denominator = '1'] = String(value || '').split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const result = numerator / denominator;
  return Number.isFinite(result) && result > 0 ? Number(result.toFixed(3)) : null;
}

function parseProbe(payload, sizeBytes) {
  const durationSeconds = Number(payload.format?.duration);
  const video = payload.streams?.find((stream) => stream.codec_type === 'video');
  const audio = payload.streams?.find((stream) => stream.codec_type === 'audio');
  if (!video || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('FFprobe did not return a valid video stream and duration.');
  }
  return {
    duration_seconds: Number(durationSeconds.toFixed(3)),
    size_bytes: sizeBytes,
    format_names: String(payload.format?.format_name || '').split(',').map((item) => item.trim()).filter(Boolean),
    video: {
      codec: String(video.codec_name || ''),
      width: Number(video.width),
      height: Number(video.height),
      frame_rate: parseFrameRate(video.avg_frame_rate),
    },
    audio: audio ? {
      codec: String(audio.codec_name || ''),
      channels: Number.isInteger(Number(audio.channels)) && Number(audio.channels) > 0 ? Number(audio.channels) : null,
      sample_rate: Number.isInteger(Number(audio.sample_rate)) && Number(audio.sample_rate) > 0
        ? Number(audio.sample_rate) : null,
    } : null,
  };
}

async function probeVideo(path, sizeBytes, config, options = {}) {
  const ffmpeg = resolveFfmpegExecutable(options.ffmpegConfig || { executable: 'auto' });
  const ffprobe = options.ffprobeExecutable || (isAbsolute(ffmpeg) ? resolve(dirname(ffmpeg), 'ffprobe') : 'ffprobe');
  const runProcess = options.runProcess || runLocalProcess;
  const result = await runProcess({
    executable: ffprobe,
    args: [
      '-v', 'error',
      '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate,channels,sample_rate',
      '-of', 'json',
      path,
    ],
    cwd: process.cwd(),
    timeoutMs: config.media.ffprobe_timeout_seconds * 1000,
  });
  return parseProbe(JSON.parse(result.stdout), sizeBytes);
}

async function assertAcceptedCampaign(store, request) {
  if (!store?.getCampaignRevision || !store?.getLatestCampaignRevision) {
    throw new Error('Source import requires the clipping campaign store.');
  }
  const campaign = await store.getCampaignRevision({
    campaignId: request.campaign_id,
    revisionHash: request.revision_hash,
  });
  if (!campaign || campaign.status !== 'accepted') {
    throw new Error('Source import requires the exact accepted campaign revision.');
  }
  if (!accountRequirementsWereAssessed(campaign.terms_summary?.account_requirements)) {
    throw new Error('Source import requires account obligations to be assessed on the accepted revision.');
  }
  const latest = await store.getLatestCampaignRevision({
    marketplaceKey: campaign.marketplace_key,
    externalCampaignId: campaign.external_campaign_id,
  });
  if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
    throw new Error('Source import refuses a stale accepted campaign revision; inspect and accept the latest revision.');
  }
  return campaign;
}

export async function prepareLocalClippingSource({ input, config, store, enqueue = false, ...options }) {
  const request = normalizeLocalSourceIntake(input);
  await assertAcceptedCampaign(store, request);
  const workspace = inspectClippingWorkspace(config, options);
  if (!workspace.ready) throw new Error(`Clipping workspace is unavailable: ${workspace.reason}.`);

  const sourcePath = resolve(request.local_path);
  const sourceStat = await (options.stat || stat)(sourcePath);
  const sourceLstat = (options.lstatSync || lstatSync)(sourcePath);
  if (!sourceStat.isFile() || sourceLstat.isSymbolicLink()) {
    throw new Error('Local clipping source must be a regular non-symlink file.');
  }
  if (sourceStat.size <= 0 || sourceStat.size > config.media.maximum_source_bytes) {
    throw new Error('Local clipping source violates the configured size ceiling.');
  }
  const extension = extname(sourcePath).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(extension)) throw new Error('Local clipping source has an unsupported extension.');

  const sourceSha256 = await (options.hashFile || hashFile)(sourcePath);
  const sourceAssetId = `source-${sourceSha256.slice(0, 16)}`;
  const bindingHash = createHash('sha256').update(JSON.stringify({
    composition_strategy: request.composition_strategy,
    permission: request.permission,
  })).digest('hex').slice(0, 16);
  const revisionDirectory = resolve(workspace.paths.sources, request.campaign_id, request.revision_hash);
  (options.mkdirSync || mkdirSync)(revisionDirectory, { recursive: true });
  assertDirectoryChain(workspace.paths.sources, revisionDirectory, options.lstatSync || lstatSync);
  const destinationPath = resolve(revisionDirectory, `${sourceSha256}${extension}`);
  if (!isInside(workspace.paths.sources, destinationPath)) throw new Error('Resolved clipping source escaped the source root.');
  const partialPath = `${destinationPath}.${randomUUID()}.partial`;
  const quarantinePath = resolve(workspace.paths.quarantine, `${sourceSha256}-${Date.now()}${extension}`);

  try {
    const destinationExists = (options.existsSync || existsSync)(destinationPath);
    if (!destinationExists && workspace.free_bytes - sourceStat.size < config.media.minimum_free_bytes) {
      throw new Error('Clipping workspace lacks the configured post-import free-space reserve.');
    }
    if (destinationExists && await (options.hashFile || hashFile)(destinationPath) !== sourceSha256) {
      throw new Error('Existing canonical clipping source failed SHA-256 verification.');
    }
    if (!destinationExists) {
      await (options.copyFile || copyFile)(sourcePath, partialPath);
      if (await (options.hashFile || hashFile)(partialPath) !== sourceSha256) {
        throw new Error('Copied clipping source failed SHA-256 readback.');
      }
    }
    const probeTarget = (options.existsSync || existsSync)(destinationPath) ? destinationPath : partialPath;
    const probe = await (options.probeVideo || probeVideo)(probeTarget, sourceStat.size, config, options);
    if (probe.duration_seconds > config.media.maximum_source_duration_seconds) {
      throw new Error('Local clipping source violates the configured duration ceiling.');
    }
    if (!(options.existsSync || existsSync)(destinationPath)) (options.renameSync || renameSync)(partialPath, destinationPath);
    const manifestDirectory = resolve(workspace.paths.manifests, request.campaign_id, request.revision_hash);
    (options.mkdirSync || mkdirSync)(manifestDirectory, { recursive: true });
    assertDirectoryChain(workspace.paths.manifests, manifestDirectory, options.lstatSync || lstatSync);
    const manifestPath = resolve(manifestDirectory, `${sourceSha256}-${bindingHash}.json`);
    const existingManifest = (options.existsSync || existsSync)(manifestPath)
      ? ClippingSourceManifestSchema.parse(JSON.parse((options.readFileSync || readFileSync)(manifestPath, 'utf8')))
      : null;
    const manifest = existingManifest || ClippingSourceManifestSchema.parse({
      schema: 'orion-clipping-source-manifest.v1',
      campaign_id: request.campaign_id,
      revision_hash: request.revision_hash,
      source_asset_id: sourceAssetId,
      source_sha256: sourceSha256,
      source_relative_path: relative(workspace.archive_root, destinationPath),
      display_name: request.display_name || basename(sourcePath),
      composition_strategy: request.composition_strategy,
      permission: request.permission,
      probe,
      imported_at: (options.now || new Date()).toISOString(),
    });
    if (!existingManifest) atomicWriteJson(manifestPath, manifest, options);
    const manifestSha256 = await (options.hashFile || hashFile)(manifestPath);
    const job = enqueue ? await store.enqueueClipProduction({
      campaignId: request.campaign_id,
      revisionHash: request.revision_hash,
      sourceManifestPath: manifestPath,
      sourceManifestSha256: manifestSha256,
      sourceSha256,
      compositionStrategy: request.composition_strategy,
      discordChannelId: options.discordChannelId || null,
      discordMessageId: options.discordMessageId || null,
    }) : null;
    return {
      schema: 'orion-clipping-source-preparation.v1',
      status: enqueue ? 'queued' : 'prepared',
      manifest_path: manifestPath,
      manifest_sha256: manifestSha256,
      source_asset_id: sourceAssetId,
      source_sha256: sourceSha256,
      job,
    };
  } catch (error) {
    if ((options.existsSync || existsSync)(partialPath)) {
      (options.mkdirSync || mkdirSync)(dirname(quarantinePath), { recursive: true });
      (options.renameSync || renameSync)(partialPath, quarantinePath);
    }
    throw error;
  }
}
