import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { buildAssCaptions } from '../../product-video-agent/src/caption-timing.mjs';
import { resolveFfmpegExecutable } from '../../product-video-agent/src/runtime-executables.mjs';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';
import { accountRequirementsWereAssessed } from './campaign-account-requirements.mjs';
import { ClippingSourceManifestSchema } from './source-contract.mjs';
import { inspectClippingWorkspace } from './source-workspace.mjs';
import {
  ClippingTranscriptSchema,
  EditorialDecisionSchema,
  MediaBenchmarkManifestSchema,
  MediaBenchmarkRequestSchema,
  ProxyReceiptSchema,
  RenderPlanSchema,
  RenderReceiptSchema,
} from './media-contract.mjs';
import {
  buildHighlightCandidates,
  rankHighlightsWithOllama,
  selectRankedHighlight,
} from './highlight-candidates.mjs';
import {
  atomicWriteMediaJson,
  hashJson,
  hashMediaFile,
  readVerifiedJson,
} from './media-artifacts.mjs';
import { runBoundedLocalProcess } from './bounded-process.mjs';
import {
  assertRealFileInside,
  ensureRealDirectoryInside,
  isPathInside,
  resolveProjectPath,
  writeImmutableText,
} from './media-path-safety.mjs';

export { assertRealFileInside } from './media-path-safety.mjs';

export function resolveClippingTranscriptionExecutable(recipe, projectRoot, options = {}) {
  if (recipe.transcription.executable !== 'auto') {
    return resolveProjectPath(projectRoot, recipe.transcription.executable);
  }
  const environment = options.environment || process.env;
  if (environment.ORION_TRANSCRIPTION_PYTHON_BIN || environment.TRANSCRIPTION_PYTHON_BIN) {
    return environment.ORION_TRANSCRIPTION_PYTHON_BIN || environment.TRANSCRIPTION_PYTHON_BIN;
  }
  const fileExists = options.existsSync || existsSync;
  const candidates = ['.venv-transcription/bin/python', '.venv-product-video/bin/python']
    .map((path) => resolve(projectRoot, path));
  return candidates.find((path) => fileExists(path)) || 'python3';
}

function filterPath(path) {
  return resolve(path).replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "\\'");
}

function benchmarkId(sourceSha256, recipe, request) {
  const digest = createHash('sha256').update(`${sourceSha256}\n${hashJson(recipe)}\n${hashJson(request)}`)
    .digest('hex').slice(0, 16);
  return `benchmark-${digest}`;
}

function clipWords(words, candidate) {
  return words.filter((word) => word.end > candidate.start_seconds && word.start < candidate.end_seconds)
    .map((word) => ({
      ...word,
      start: Number(Math.max(0, word.start - candidate.start_seconds).toFixed(3)),
      end: Number(Math.min(candidate.duration_seconds, word.end - candidate.start_seconds).toFixed(3)),
    }));
}

export function buildClippingRenderPlan({ sourceManifest, candidate, recipe, audioHandling, campaign }) {
  const composition = recipe.render.composition[sourceManifest.composition_strategy];
  const constraints = campaign?.terms_summary?.constraints || {};
  const captionsMode = constraints.captions === 'prohibited' ? 'none' : 'burned_in';
  const reviewReasons = ['operator_render_approval_required'];
  if (audioHandling.mode === 'preserve_for_review') reviewReasons.push('audio_rights_require_review');
  if (composition.mode !== 'center_crop') reviewReasons.push('composition_tracking_not_yet_proven');
  if (sourceManifest.composition_strategy === 'gameplay') reviewReasons.push('gameplay_subject_tracking_not_yet_proven');
  if (!constraints.captions || constraints.captions === 'unknown') reviewReasons.push('caption_requirement_unknown');
  if ((constraints.cta || []).length > 0) reviewReasons.push('campaign_cta_not_rendered');
  if ((constraints.attribution || []).length > 0) reviewReasons.push('campaign_attribution_not_rendered');
  if ((constraints.disclosure || []).length > 0) reviewReasons.push('campaign_disclosure_not_rendered');
  return RenderPlanSchema.parse({
    schema: 'orion-clipping-render-plan.v1',
    source_sha256: sourceManifest.source_sha256,
    campaign_revision_hash: sourceManifest.revision_hash,
    candidate_id: candidate.candidate_id,
    composition_strategy: sourceManifest.composition_strategy,
    composition_mode: composition.mode,
    start_seconds: candidate.start_seconds,
    duration_seconds: candidate.duration_seconds,
    width: recipe.render.width,
    height: recipe.render.height,
    audio_mode: audioHandling.mode,
    captions_mode: captionsMode,
    publication_eligible: false,
    review_reasons: reviewReasons,
  });
}

export function buildClippingVideoFilter(renderPlan, recipe, assPath) {
  const { width, height } = recipe.render;
  let composition;
  if (renderPlan.composition_mode === 'center_crop') {
    composition = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
  } else if (renderPlan.composition_mode === 'blurred_background') {
    composition = [
      'split=2[background][foreground]',
      `[background]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=28,eq=brightness=-0.18,setsar=1[background_ready]`,
      `[foreground]scale=${width}:${height}:force_original_aspect_ratio=decrease,setsar=1[foreground_ready]`,
      '[background_ready][foreground_ready]overlay=(W-w)/2:(H-h)/2:shortest=1',
    ].join(';');
  } else {
    composition = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
  }
  return renderPlan.captions_mode === 'none'
    ? composition
    : `${composition},subtitles=filename='${filterPath(assPath)}'`;
}

async function assertCurrentAcceptedCampaign(store, sourceManifest, now) {
  if (!store?.getCampaignRevision || !store?.getLatestCampaignRevision) {
    throw new Error('Clipping media benchmark requires the campaign store.');
  }
  const campaign = await store.getCampaignRevision({
    campaignId: sourceManifest.campaign_id,
    revisionHash: sourceManifest.revision_hash,
  });
  if (!campaign || campaign.status !== 'accepted') {
    throw new Error('Clipping media benchmark requires the exact accepted campaign revision.');
  }
  if (!accountRequirementsWereAssessed(campaign.terms_summary?.account_requirements)) {
    throw new Error('Clipping media benchmark requires assessed destination-account obligations.');
  }
  const latest = await store.getLatestCampaignRevision({
    marketplaceKey: campaign.marketplace_key,
    externalCampaignId: campaign.external_campaign_id,
  });
  if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
    throw new Error('Clipping media benchmark refuses a stale accepted campaign revision.');
  }
  for (const value of [campaign.terms_summary?.timing?.expires_at,
    campaign.terms_summary?.timing?.submission_deadline_at]) {
    if (value && Date.parse(value) <= now.getTime()) {
      throw new Error('Clipping media benchmark refuses an expired campaign deadline.');
    }
  }
  return campaign;
}

function campaignBoundSelection(recipe, campaign) {
  const campaignDuration = campaign.terms_summary?.constraints?.duration_seconds || {};
  const minimum = Math.max(recipe.selection.minimum_duration_seconds,
    Number.isFinite(campaignDuration.minimum) ? campaignDuration.minimum : 0);
  const maximum = Math.min(recipe.selection.maximum_duration_seconds,
    Number.isFinite(campaignDuration.maximum) ? campaignDuration.maximum : Infinity);
  if (!Number.isFinite(maximum) || maximum < minimum) {
    throw new Error('Campaign duration requirements do not overlap the enabled media recipe.');
  }
  return {
    ...recipe.selection,
    minimum_duration_seconds: minimum,
    maximum_duration_seconds: maximum,
    preferred_duration_seconds: Math.min(maximum, Math.max(minimum,
      recipe.selection.preferred_duration_seconds)),
  };
}

function normalizeTranscription(payload, sourceManifest, proxySha256, recipe, now) {
  const words = (payload.words || []).map((word) => ({
    start: Number(word.start),
    end: Number(word.end),
    word: String(word.word || '').trim(),
    probability: Number(word.probability),
  })).filter((word) => word.word);
  return ClippingTranscriptSchema.parse({
    schema: 'orion-clipping-transcript.v1',
    source_sha256: sourceManifest.source_sha256,
    proxy_sha256: proxySha256,
    provider: 'faster_whisper',
    model: recipe.transcription.model,
    language: payload.language || recipe.transcription.language,
    duration_seconds: Number(payload.durationSeconds || 0),
    confidence: Number(payload.confidence || 0),
    words,
    warnings: (payload.warnings || []).map(String),
    created_at: now.toISOString(),
  });
}

async function ensureProxy({ sourcePath, sourceSha256, proxyPath, proxyReceiptPath, recipe, recipeSha256,
  ffmpeg, runProcess, projectRoot, now, proxyRoot }) {
  if (existsSync(proxyPath)) {
    if (!existsSync(proxyReceiptPath)) {
      throw new Error('Existing analysis proxy has no immutable source receipt.');
    }
    await assertRealFileInside(proxyRoot, proxyPath, 'Analysis proxy');
    await assertRealFileInside(proxyRoot, proxyReceiptPath, 'Analysis proxy receipt');
    const receipt = ProxyReceiptSchema.parse(JSON.parse(await readFile(proxyReceiptPath, 'utf8')));
    const proxySha256 = await hashMediaFile(proxyPath);
    if (receipt.source_sha256 !== sourceSha256
        || receipt.recipe_sha256 !== recipeSha256
        || receipt.proxy_sha256 !== proxySha256) {
      throw new Error('Existing analysis proxy failed its immutable source and recipe binding.');
    }
    return { proxySha256, proxyReceiptSha256: await hashMediaFile(proxyReceiptPath) };
  }
  await ensureRealDirectoryInside(proxyRoot, dirname(proxyPath), 'Analysis proxy directory');
  const partialPath = `${proxyPath}.${randomUUID()}.partial.mp4`;
  const proxy = recipe.analysis.proxy;
  try {
    await runProcess({
      executable: ffmpeg,
      args: [
        '-hide_banner', '-nostdin', '-y', '-i', sourcePath,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', `scale=${proxy.width}:${proxy.height}:force_original_aspect_ratio=decrease,pad=${proxy.width}:${proxy.height}:(ow-iw)/2:(oh-ih)/2:black`,
        '-c:v', proxy.video_codec, '-preset', proxy.preset, '-crf', String(proxy.crf),
        '-c:a', 'aac', '-b:a', `${proxy.audio_bitrate_kbps}k`, '-movflags', '+faststart', partialPath,
      ],
      cwd: projectRoot,
      timeoutMs: proxy.timeout_seconds * 1000,
    });
    await rename(partialPath, proxyPath);
  } finally {
    await rm(partialPath, { force: true });
  }
  await assertRealFileInside(proxyRoot, proxyPath, 'Analysis proxy');
  const proxySha256 = await hashMediaFile(proxyPath);
  const proxyReceiptSha256 = await atomicWriteMediaJson(proxyReceiptPath, ProxyReceiptSchema.parse({
    schema: 'orion-clipping-proxy-receipt.v1',
    source_sha256: sourceSha256,
    recipe_sha256: recipeSha256,
    proxy_sha256: proxySha256,
    created_at: now.toISOString(),
  }));
  return { proxySha256, proxyReceiptSha256 };
}

async function transcribeProxy({ proxyPath, transcriptPath, sourceManifest, proxySha256,
  recipe, runProcess, projectRoot, now, environment, transcriptRoot }) {
  if (existsSync(transcriptPath)) {
    await assertRealFileInside(transcriptRoot, transcriptPath, 'Clipping transcript');
    const parsed = ClippingTranscriptSchema.parse(JSON.parse(await readFile(transcriptPath, 'utf8')));
    if (parsed.source_sha256 === sourceManifest.source_sha256 && parsed.proxy_sha256 === proxySha256
        && parsed.model === recipe.transcription.model) return parsed;
    throw new Error('Existing clipping transcript does not match the source, proxy, and model binding.');
  }
  const result = await runProcess({
    executable: resolveClippingTranscriptionExecutable(recipe, projectRoot, { environment }),
    args: [
      resolveProjectPath(projectRoot, recipe.transcription.script_path),
      '--audio-path', proxyPath,
      '--model', recipe.transcription.model,
      '--language', recipe.transcription.language,
      '--word-timestamps',
    ],
    cwd: projectRoot,
    timeoutMs: recipe.transcription.timeout_seconds * 1000,
  });
  const transcript = normalizeTranscription(JSON.parse(result.stdout), sourceManifest, proxySha256, recipe, now);
  await atomicWriteMediaJson(transcriptPath, transcript);
  await assertRealFileInside(transcriptRoot, transcriptPath, 'Clipping transcript');
  return transcript;
}

async function renderClip({ sourcePath, outputPath, assPath, renderPlan, recipe, ffmpeg,
  runProcess, projectRoot }) {
  await mkdir(dirname(outputPath), { recursive: true });
  const partialPath = `${outputPath}.${randomUUID()}.partial.mp4`;
  const args = [
    '-hide_banner', '-nostdin', '-y',
    '-ss', String(renderPlan.start_seconds), '-i', sourcePath,
    '-t', String(renderPlan.duration_seconds),
    '-map', '0:v:0',
  ];
  if (renderPlan.audio_mode !== 'mute_output') args.push('-map', '0:a:0?');
  args.push(
    '-vf', buildClippingVideoFilter(renderPlan, recipe, assPath),
    '-c:v', recipe.render.video_codec, '-preset', recipe.render.preset, '-crf', String(recipe.render.crf),
    '-pix_fmt', 'yuv420p',
  );
  if (renderPlan.audio_mode === 'mute_output') args.push('-an');
  else args.push(
    '-af', `loudnorm=I=${recipe.render.loudness_lufs}:TP=${recipe.render.true_peak_db}:LRA=11`,
    '-c:a', recipe.render.audio_codec, '-b:a', `${recipe.render.audio_bitrate_kbps}k`,
  );
  args.push('-movflags', '+faststart', partialPath);
  try {
    await runProcess({
      executable: ffmpeg,
      args,
      cwd: projectRoot,
      timeoutMs: recipe.render.timeout_seconds * 1000,
    });
    await rename(partialPath, outputPath);
  } finally {
    await rm(partialPath, { force: true });
  }
}

function qaCheck(code, passed, detail) {
  return { code, passed, detail };
}

async function inspectRenderedClip({ outputPath, renderPlan, recipe, ffmpeg, runProcess, projectRoot }) {
  const ffprobe = isAbsolute(ffmpeg) ? resolve(dirname(ffmpeg), 'ffprobe') : 'ffprobe';
  const probeResult = await runProcess({
    executable: ffprobe,
    args: ['-v', 'error', '-show_entries',
      'format=duration:stream=codec_type,codec_name,width,height,pix_fmt,sample_aspect_ratio', '-of', 'json', outputPath],
    cwd: projectRoot,
    timeoutMs: recipe.quality.scan_timeout_seconds * 1000,
  });
  const probe = JSON.parse(probeResult.stdout);
  const video = probe.streams?.find((stream) => stream.codec_type === 'video');
  const audio = probe.streams?.find((stream) => stream.codec_type === 'audio');
  const duration = Number(probe.format?.duration);
  const outputStat = await stat(outputPath);
  const checks = [
    qaCheck('exact_dimensions', video?.width === recipe.render.width && video?.height === recipe.render.height,
      `Observed ${video?.width || 0}x${video?.height || 0}; required ${recipe.render.width}x${recipe.render.height}.`),
    qaCheck('video_codec', video?.codec_name === 'h264', `Observed video codec ${video?.codec_name || 'missing'}.`),
    qaCheck('pixel_format', video?.pix_fmt === 'yuv420p', `Observed pixel format ${video?.pix_fmt || 'missing'}.`),
    qaCheck('square_pixels', ['1:1', '1/1'].includes(video?.sample_aspect_ratio),
      `Observed sample aspect ratio ${video?.sample_aspect_ratio || 'missing'}.`),
    qaCheck('duration_drift', Number.isFinite(duration)
      && Math.abs(duration - renderPlan.duration_seconds) <= recipe.quality.maximum_duration_drift_seconds,
    `Observed ${duration}s; planned ${renderPlan.duration_seconds}s.`),
    qaCheck('file_size', outputStat.size <= recipe.quality.maximum_file_bytes,
      `Observed ${outputStat.size} bytes; ceiling ${recipe.quality.maximum_file_bytes}.`),
    qaCheck('audio_policy', renderPlan.audio_mode === 'mute_output' ? !audio : Boolean(audio),
      `Audio stream ${audio ? 'present' : 'absent'} for mode ${renderPlan.audio_mode}.`),
  ];
  const scanArgs = [
    '-hide_banner', '-nostdin', '-i', outputPath,
    '-vf', `blackdetect=d=${recipe.quality.black_frame_minimum_seconds},freezedetect=d=${recipe.quality.freeze_minimum_seconds}`,
  ];
  if (audio) scanArgs.push('-af', `silencedetect=d=${recipe.quality.silence_minimum_seconds}`);
  scanArgs.push('-f', 'null', '-');
  const scan = await runProcess({
    executable: ffmpeg,
    args: scanArgs,
    cwd: projectRoot,
    timeoutMs: recipe.quality.scan_timeout_seconds * 1000,
  });
  const diagnostics = `${scan.stdout}\n${scan.stderr}`;
  checks.push(
    qaCheck('black_segments', !diagnostics.includes('black_start:'),
      diagnostics.includes('black_start:') ? 'Black segment above threshold detected.' : 'No black segment above threshold detected.'),
    qaCheck('frozen_segments', !diagnostics.includes('freeze_start:'),
      diagnostics.includes('freeze_start:') ? 'Frozen segment above threshold detected.' : 'No frozen segment above threshold detected.'),
  );
  if (audio) checks.push(qaCheck('silence_segments', !diagnostics.includes('silence_start:'),
    diagnostics.includes('silence_start:') ? 'Silence above threshold detected.' : 'No silence above threshold detected.'));
  return {
    hard_checks_passed: checks.filter((check) => ['exact_dimensions', 'video_codec', 'pixel_format', 'square_pixels',
      'duration_drift', 'file_size', 'audio_policy']
      .includes(check.code)).every((check) => check.passed),
    checks,
  };
}

async function reuseCompletedBenchmark(finalManifestPath, expectedArtifacts, expectedIdentity, workspace) {
  if (!existsSync(finalManifestPath)) return null;
  await assertRealFileInside(workspace.paths.manifests, finalManifestPath, 'Benchmark manifest');
  const manifest = MediaBenchmarkManifestSchema.parse(JSON.parse(await readFile(finalManifestPath, 'utf8')));
  for (const [key, expected] of Object.entries(expectedIdentity)) {
    if (manifest[key] !== expected) throw new Error(`Reusable benchmark identity mismatch: ${key}.`);
  }
  for (const [pathKey, hashKey] of [
    ['proxy_path', 'proxy_sha256'],
    ['proxy_receipt_path', 'proxy_receipt_sha256'],
    ['transcript_path', 'transcript_sha256'],
    ['decision_path', 'decision_sha256'],
    ['render_plan_path', 'render_plan_sha256'],
    ['render_path', 'render_sha256'],
    ['render_receipt_path', 'render_receipt_sha256'],
  ]) {
    const path = manifest.artifacts[pathKey];
    const expected = manifest.artifacts[hashKey];
    if ((path === null) !== (expected === null)) throw new Error(`Reusable benchmark has an incomplete ${pathKey} binding.`);
    if (path && resolve(path) !== resolve(expectedArtifacts[pathKey])) {
      throw new Error(`Reusable benchmark artifact escaped its expected path: ${path}`);
    }
    const root = pathKey.startsWith('proxy_') ? workspace.paths.proxies
      : pathKey.startsWith('transcript_') ? workspace.paths.transcripts
        : pathKey.startsWith('render_') && pathKey === 'render_path' ? workspace.paths.renders
          : workspace.paths.manifests;
    if (path) await assertRealFileInside(root, path, `Reusable ${pathKey}`);
    if (path && await hashMediaFile(path) !== expected) throw new Error(`Reusable benchmark artifact changed: ${path}`);
  }
  return { ...manifest, manifest_path: finalManifestPath, reused: true };
}

async function executeClippingMediaBenchmark({ request: rawRequest, config, recipe,
  projectRoot = process.cwd(), store, ...options }) {
  const request = MediaBenchmarkRequestSchema.parse(rawRequest);
  const workspace = inspectClippingWorkspace(config, options);
  if (!workspace.ready) throw new Error(`Clipping workspace is unavailable: ${workspace.reason}.`);
  const sourceManifestPath = resolveProjectPath(projectRoot, request.source_manifest_path);
  if (!isPathInside(workspace.paths.manifests, sourceManifestPath)) {
    throw new Error('Clipping source manifest must be inside the clipping manifest workspace.');
  }
  await assertRealFileInside(workspace.paths.manifests, sourceManifestPath, 'Clipping source manifest');
  const sourceManifest = await readVerifiedJson(
    sourceManifestPath,
    request.source_manifest_sha256,
    ClippingSourceManifestSchema,
  );
  const sourcePath = resolve(workspace.archive_root, sourceManifest.source_relative_path);
  if (!isPathInside(workspace.paths.sources, sourcePath)) throw new Error('Clipping source manifest escaped the source workspace.');
  await assertRealFileInside(workspace.paths.sources, sourcePath, 'Canonical clipping source');
  if (await hashMediaFile(sourcePath) !== sourceManifest.source_sha256) {
    throw new Error('Canonical clipping source failed SHA-256 verification.');
  }
  if (!sourceManifest.probe.audio) {
    throw new Error('Audio-less source cannot be transcribed without an explicit alternate transcript path.');
  }
  const runProcess = options.runProcess || runBoundedLocalProcess;
  const ffmpeg = options.ffmpegExecutable || resolveFfmpegExecutable({ executable: 'auto' });
  const recipeSha256 = hashJson(recipe);
  const requestSha256 = hashJson(request);
  const id = benchmarkId(sourceManifest.source_sha256, recipe, request);
  const recipeRevision = recipeSha256.slice(0, 16);
  const proxyPath = resolve(workspace.paths.proxies, `${sourceManifest.source_sha256}-${recipeRevision}.mp4`);
  const proxyReceiptPath = resolve(workspace.paths.proxies,
    `${sourceManifest.source_sha256}-${recipeRevision}.receipt.json`);
  const transcriptPath = resolve(workspace.paths.transcripts, `${sourceManifest.source_sha256}-${recipeRevision}.json`);
  const artifactDirectory = resolve(workspace.paths.manifests, sourceManifest.campaign_id,
    sourceManifest.revision_hash, id);
  const decisionPath = resolve(artifactDirectory, 'editorial-decision.json');
  const renderPlanPath = resolve(artifactDirectory, 'render-plan.json');
  const renderReceiptPath = resolve(artifactDirectory, 'render-receipt.json');
  const finalManifestPath = resolve(artifactDirectory, 'benchmark-manifest.json');
  const outputPath = resolve(workspace.paths.renders, sourceManifest.campaign_id,
    sourceManifest.revision_hash, `${id}.mp4`);
  const assPath = resolve(artifactDirectory, 'captions.ass');
  const now = options.now || new Date();
  const campaign = await assertCurrentAcceptedCampaign(store, sourceManifest, now);
  const selection = campaignBoundSelection(recipe, campaign);
  const campaignTermsSha256 = hashJson(campaign.terms_summary);
  await ensureRealDirectoryInside(workspace.paths.manifests, artifactDirectory, 'Benchmark artifact directory');
  await ensureRealDirectoryInside(workspace.paths.renders, dirname(outputPath), 'Benchmark render directory');
  const expectedArtifacts = {
    proxy_path: proxyPath,
    proxy_receipt_path: proxyReceiptPath,
    transcript_path: transcriptPath,
    decision_path: decisionPath,
    render_plan_path: renderPlanPath,
    render_path: outputPath,
    render_receipt_path: renderReceiptPath,
  };
  const expectedIdentity = {
    benchmark_id: id,
    campaign_id: sourceManifest.campaign_id,
    revision_hash: sourceManifest.revision_hash,
    source_sha256: sourceManifest.source_sha256,
    source_manifest_sha256: request.source_manifest_sha256,
    request_sha256: requestSha256,
    recipe_sha256: recipeSha256,
    campaign_terms_sha256: campaignTermsSha256,
    recipe_key: recipe.key,
  };
  const reusable = await reuseCompletedBenchmark(
    finalManifestPath, expectedArtifacts, expectedIdentity, workspace,
  );
  if (reusable) return reusable;
  const { proxySha256, proxyReceiptSha256 } = await ensureProxy({
    sourcePath,
    sourceSha256: sourceManifest.source_sha256,
    proxyPath,
    proxyReceiptPath,
    recipe,
    recipeSha256,
    ffmpeg,
    runProcess,
    projectRoot,
    now,
    proxyRoot: workspace.paths.proxies,
  });
  const transcript = await transcribeProxy({ proxyPath, transcriptPath, sourceManifest, proxySha256,
    recipe, runProcess, projectRoot, now, environment: options.environment,
    transcriptRoot: workspace.paths.transcripts });
  const transcriptSha256 = await hashMediaFile(transcriptPath);
  let decision;
  let selected;
  let decisionSha256;
  if (existsSync(decisionPath)) {
    await assertRealFileInside(workspace.paths.manifests, decisionPath, 'Editorial decision');
    decision = EditorialDecisionSchema.parse(JSON.parse(await readFile(decisionPath, 'utf8')));
    if (decision.source_sha256 !== sourceManifest.source_sha256
        || decision.campaign_revision_hash !== sourceManifest.revision_hash
        || decision.campaign_terms_sha256 !== campaignTermsSha256
        || decision.transcript_sha256 !== transcriptSha256
        || decision.recipe_key !== recipe.key
        || decision.prompt_revision !== recipe.selection.prompt_revision
        || decision.model !== config.models.qualification.model) {
      throw new Error('Existing editorial decision does not match the benchmark input revision.');
    }
    selected = decision.candidates.find((candidate) => candidate.candidate_id === decision.selected_candidate_id) || null;
    if ((decision.status === 'selected') !== Boolean(selected)) {
      throw new Error('Existing editorial decision has an inconsistent selected candidate.');
    }
    decisionSha256 = await hashMediaFile(decisionPath);
  } else {
    const candidates = buildHighlightCandidates(transcript.words, selection, {
      minimumWordProbability: recipe.transcription.minimum_word_probability,
    });
    if (candidates.length === 0) throw new Error('No transcript window satisfied the configured clip-duration rules.');
    const acquireLock = options.acquireLock || acquireRuntimeResourceLock;
    const releaseOllama = acquireLock(
      resolve(projectRoot, 'data/runtime/resource-locks/ollama.lock'),
      { rejectStale: true },
    );
    let assessments;
    try {
      assessments = await (options.rankHighlights || rankHighlightsWithOllama)({
        candidates,
        selection,
        modelConfig: config.models.qualification,
        fetchImpl: options.fetchImpl,
      });
    } finally {
      releaseOllama();
    }
    selected = selectRankedHighlight(candidates, assessments, selection);
    decision = EditorialDecisionSchema.parse({
      schema: 'orion-clipping-editorial-decision.v1',
      source_sha256: sourceManifest.source_sha256,
      campaign_revision_hash: sourceManifest.revision_hash,
      campaign_terms_sha256: campaignTermsSha256,
      transcript_sha256: transcriptSha256,
      recipe_key: recipe.key,
      prompt_revision: recipe.selection.prompt_revision,
      model: config.models.qualification.model,
      selection_constraints: {
        minimum_duration_seconds: selection.minimum_duration_seconds,
        preferred_duration_seconds: selection.preferred_duration_seconds,
        maximum_duration_seconds: selection.maximum_duration_seconds,
      },
      candidates,
      assessments,
      selected_candidate_id: selected?.candidate_id || null,
      status: selected ? 'selected' : 'review_required',
      blockers: selected ? [] : ['No candidate passed deterministic self-containment and completion gates.'],
      created_at: now.toISOString(),
    });
    decisionSha256 = await atomicWriteMediaJson(decisionPath, decision);
  }
  let renderPlan = null;
  let renderPlanSha256 = null;
  let renderSha256 = null;
  let renderReceiptSha256 = null;
  let quality = { hard_checks_passed: false, checks: [] };
  const blockers = ['benchmark_output_never_publication_eligible'];
  if (selected) {
    const expectedRenderPlan = buildClippingRenderPlan({
      sourceManifest, candidate: selected, recipe, audioHandling: request.audio_handling, campaign,
    });
    if (existsSync(renderPlanPath)) {
      await assertRealFileInside(workspace.paths.manifests, renderPlanPath, 'Render plan');
      renderPlan = RenderPlanSchema.parse(JSON.parse(await readFile(renderPlanPath, 'utf8')));
      if (hashJson(renderPlan) !== hashJson(expectedRenderPlan)) {
        throw new Error('Existing render plan does not match the immutable editorial decision.');
      }
      renderPlanSha256 = await hashMediaFile(renderPlanPath);
    } else {
      renderPlan = expectedRenderPlan;
      renderPlanSha256 = await atomicWriteMediaJson(renderPlanPath, renderPlan);
    }
    const captionWords = clipWords(transcript.words, selected);
    const assCaptions = buildAssCaptions(captionWords, {
      maxWordsPerLine: recipe.render.max_words_per_caption,
      fontName: recipe.render.font_name,
      fontSize: recipe.render.font_size,
      marginV: recipe.render.caption_margin_vertical,
    });
    await writeImmutableText(assPath, assCaptions, workspace.paths.manifests, 'Caption artifact');
    if (!existsSync(outputPath)) {
      await renderClip({ sourcePath, outputPath, assPath, renderPlan, recipe, ffmpeg, runProcess, projectRoot });
      await assertRealFileInside(workspace.paths.renders, outputPath, 'Rendered clip');
      renderSha256 = await hashMediaFile(outputPath);
      renderReceiptSha256 = await atomicWriteMediaJson(renderReceiptPath, RenderReceiptSchema.parse({
        schema: 'orion-clipping-render-receipt.v1',
        source_sha256: sourceManifest.source_sha256,
        render_plan_sha256: renderPlanSha256,
        render_sha256: renderSha256,
        rendered_at: now.toISOString(),
      }));
    } else {
      if (!existsSync(renderReceiptPath)) {
        throw new Error('Existing render has no immutable receipt; manual review is required.');
      }
      await assertRealFileInside(workspace.paths.renders, outputPath, 'Rendered clip');
      await assertRealFileInside(workspace.paths.manifests, renderReceiptPath, 'Render receipt');
      const renderReceipt = RenderReceiptSchema.parse(JSON.parse(await readFile(renderReceiptPath, 'utf8')));
      renderSha256 = await hashMediaFile(outputPath);
      if (renderReceipt.source_sha256 !== sourceManifest.source_sha256
          || renderReceipt.render_plan_sha256 !== renderPlanSha256
          || renderReceipt.render_sha256 !== renderSha256) {
        throw new Error('Existing render failed its immutable receipt binding.');
      }
      renderReceiptSha256 = await hashMediaFile(renderReceiptPath);
    }
    quality = await inspectRenderedClip({
      outputPath, renderPlan, recipe, ffmpeg, runProcess, projectRoot,
    });
    if (!quality.hard_checks_passed) blockers.push('deterministic_render_qa_failed');
    for (const check of quality.checks.filter((item) => !item.passed)) blockers.push(`qa_${check.code}`);
    blockers.push(...renderPlan.review_reasons);
  } else {
    blockers.push(...decision.blockers);
  }
  const manifest = MediaBenchmarkManifestSchema.parse({
    schema: 'orion-clipping-media-benchmark.v1',
    benchmark_id: id,
    status: selected ? 'rendered_review_required' : 'review_required',
    campaign_id: sourceManifest.campaign_id,
    revision_hash: sourceManifest.revision_hash,
    source_sha256: sourceManifest.source_sha256,
    source_manifest_sha256: request.source_manifest_sha256,
    request_sha256: requestSha256,
    recipe_sha256: recipeSha256,
    campaign_terms_sha256: campaignTermsSha256,
    recipe_key: recipe.key,
    artifacts: {
      proxy_path: proxyPath,
      proxy_sha256: proxySha256,
      proxy_receipt_path: proxyReceiptPath,
      proxy_receipt_sha256: proxyReceiptSha256,
      transcript_path: transcriptPath,
      transcript_sha256: transcriptSha256,
      decision_path: decisionPath,
      decision_sha256: decisionSha256,
      render_plan_path: renderPlan ? renderPlanPath : null,
      render_plan_sha256: renderPlanSha256,
      render_path: renderPlan ? outputPath : null,
      render_sha256: renderSha256,
      render_receipt_path: renderPlan ? renderReceiptPath : null,
      render_receipt_sha256: renderReceiptSha256,
    },
    quality,
    publication_eligible: false,
    blockers: [...new Set(blockers)],
    completed_at: now.toISOString(),
  });
  await atomicWriteMediaJson(finalManifestPath, manifest);
  return { ...manifest, manifest_path: finalManifestPath };
}

export async function runClippingMediaBenchmark({ request, config, recipe, store,
  projectRoot = process.cwd(), execute = false, ...options }) {
  if (!execute) throw new Error('Local clipping benchmark requires explicit execution authorization.');
  if (recipe.enabled !== true) throw new Error('Local clipping media recipe is disabled.');
  const acquireLock = options.acquireLock || acquireRuntimeResourceLock;
  const releases = [];
  try {
    for (const name of ['clipping-media.lock', 't7-heavy.lock', 'video-render.lock']) {
      releases.push(acquireLock(
        resolve(projectRoot, `data/runtime/resource-locks/${name}`),
        { rejectStale: true },
      ));
    }
    return await executeClippingMediaBenchmark({
      request, config, recipe, projectRoot, ...options, acquireLock,
      store,
    });
  } finally {
    for (const release of releases.reverse()) release();
  }
}
