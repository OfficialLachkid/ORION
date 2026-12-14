import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { benchmarkClippingMedia } from '../index.mjs';
import { MediaBenchmarkRequestSchema } from '../src/media-contract.mjs';
import {
  buildClippingRenderPlan,
  buildClippingVideoFilter,
  assertRealFileInside,
  resolveClippingTranscriptionExecutable,
  runClippingMediaBenchmark,
} from '../src/media-benchmark.mjs';
import { loadClippingMediaRecipe } from '../src/media-recipe.mjs';
import { atomicWriteMediaJson, hashMediaFile } from '../src/media-artifacts.mjs';
import { inspectClippingWorkspace } from '../src/source-workspace.mjs';
import { emptyCampaignAccountRequirements } from '../src/campaign-account-requirements.mjs';

const SHA = 'a'.repeat(64);
const sourceManifest = {
  source_sha256: SHA,
  revision_hash: 'b'.repeat(64),
  composition_strategy: 'gameplay',
};
const candidate = {
  candidate_id: 'candidate-1234567890abcdef',
  start_seconds: 10,
  duration_seconds: 35,
};

test('benchmark request requires evidence only when audio is marked verified', () => {
  const base = {
    schema: 'orion-clipping-media-benchmark-request.v1',
    source_manifest_path: '/Volumes/T7/ORION/clipping/manifests/source.json',
    source_manifest_sha256: SHA,
  };
  assert.throws(() => MediaBenchmarkRequestSchema.parse({
    ...base,
    audio_handling: { mode: 'verified_allowed' },
  }), /requires evidence/u);
  assert.equal(MediaBenchmarkRequestSchema.parse({
    ...base,
    audio_handling: { mode: 'preserve_for_review' },
  }).audio_handling.mode, 'preserve_for_review');
});

test('gameplay render plan is conservative, review-only and uses a stable center crop', async () => {
  const recipe = await loadClippingMediaRecipe();
  const plan = buildClippingRenderPlan({
    sourceManifest,
    candidate,
    recipe,
    audioHandling: { mode: 'preserve_for_review' },
  });
  assert.equal(plan.composition_mode, 'center_crop');
  assert.equal(plan.publication_eligible, false);
  assert.ok(plan.review_reasons.includes('gameplay_subject_tracking_not_yet_proven'));
  const filter = buildClippingVideoFilter(plan, recipe, '/tmp/captions.ass');
  assert.match(filter, /force_original_aspect_ratio=increase,crop=1080:1920/u);
  assert.match(filter, /subtitles=/u);
});

test('multi-speaker fallback fills portrait space while preserving the complete frame', async () => {
  const recipe = await loadClippingMediaRecipe();
  const plan = buildClippingRenderPlan({
    sourceManifest: { ...sourceManifest, composition_strategy: 'multi_speaker' },
    candidate,
    recipe,
    audioHandling: { mode: 'mute_output' },
  });
  assert.equal(plan.composition_mode, 'blurred_background');
  assert.ok(plan.review_reasons.includes('composition_tracking_not_yet_proven'));
  const filter = buildClippingVideoFilter(plan, recipe, '/tmp/captions.ass');
  assert.match(filter, /split=2\[background\]\[foreground\]/u);
  assert.match(filter, /gblur=sigma=28/u);
  assert.match(filter, /overlay=\(W-w\)\/2:\(H-h\)\/2/u);
  assert.doesNotMatch(filter, /pad=1080:1920/u);
});

test('benchmark cannot run without explicit CLI authorization or an enabled recipe', async () => {
  await assert.rejects(() => benchmarkClippingMedia({ inputPath: 'unused.json' }),
    /execute-local-benchmark/u);
  const recipe = await loadClippingMediaRecipe();
  await assert.rejects(() => runClippingMediaBenchmark({
    request: {}, config: {}, recipe, execute: true,
  }), /recipe is disabled/u);
});

test('transcription runtime resolves a dedicated environment before shared fallbacks', async () => {
  const recipe = await loadClippingMediaRecipe();
  assert.equal(resolveClippingTranscriptionExecutable(recipe, '/workspace/orion', {
    environment: { ORION_TRANSCRIPTION_PYTHON_BIN: '/runtime/transcription/python' },
    existsSync: () => false,
  }), '/runtime/transcription/python');
  assert.equal(resolveClippingTranscriptionExecutable(recipe, '/workspace/orion', {
    environment: {},
    existsSync: (path) => path.includes('.venv-transcription'),
  }), resolve('/workspace/orion', '.venv-transcription/bin/python'));
});

test('media paths reject a symlinked nested directory before reading or writing artifacts', async () => {
  const root = resolve('fixture-archive');
  const nested = join(root, 'campaign', 'revision', 'artifact.json');
  await assert.rejects(() => assertRealFileInside(root, nested, 'Fixture artifact', {
    lstat: async (path) => ({
      isSymbolicLink: () => path === join(root, 'campaign'),
      isDirectory: () => path !== nested,
      isFile: () => path === nested,
    }),
  }), /not a real directory/u);
});

test('completed benchmark reuses immutable decisions and rendered artifacts on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-media-benchmark-'));
  const archiveRoot = join(directory, 'archive');
  const config = {
    archive_root: archiveRoot,
    media: { minimum_free_bytes: 0 },
    models: { qualification: {
      provider: 'ollama', endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b',
      keep_alive: '5m', request_timeout_seconds: 30, max_output_tokens: 512,
    } },
  };
  try {
    const workspace = inspectClippingWorkspace(config, { provision: true, allowNonT7Root: true });
    const sourcePath = join(workspace.paths.sources, 'fixture.mp4');
    await writeFile(sourcePath, 'rights-cleared-fixture');
    const sourceSha256 = await hashMediaFile(sourcePath);
    const manifestPath = join(workspace.paths.manifests, 'source.json');
    const manifest = {
      schema: 'orion-clipping-source-manifest.v1',
      campaign_id: '5f94f0cc-e64b-4a89-8246-6a10e77d1125',
      revision_hash: 'b'.repeat(64),
      source_asset_id: `source-${sourceSha256.slice(0, 16)}`,
      source_sha256: sourceSha256,
      source_relative_path: relative(archiveRoot, sourcePath),
      display_name: 'fixture.mp4',
      composition_strategy: 'gameplay',
      permission: {
        basis: 'operator_owned',
        evidence_url: 'https://example.com/rights',
        evidence_revision: 'fixture-v1',
        allows_editing: true,
        allows_commercial_publication: true,
        accepted_by: 'operator',
        accepted_at: '2026-12-12T10:00:00.000Z',
      },
      probe: {
        duration_seconds: 30,
        size_bytes: 22,
        format_names: ['mp4'],
        video: { codec: 'h264', width: 1920, height: 1080, frame_rate: 30 },
        audio: { codec: 'aac', channels: 2, sample_rate: 48_000 },
      },
      imported_at: '2026-12-12T10:00:00.000Z',
    };
    const manifestSha256 = await atomicWriteMediaJson(manifestPath, manifest);
    const recipe = structuredClone(await loadClippingMediaRecipe());
    recipe.enabled = true;
    recipe.selection = {
      ...recipe.selection,
      minimum_duration_seconds: 5,
      preferred_duration_seconds: 7,
      maximum_duration_seconds: 12,
    };
    let plannedDuration = 7;
    let rankCalls = 0;
    let renderWrites = 0;
    let finalRenderArgs = null;
    const acquiredLocks = [];
    let releasedLocks = 0;
    const acquireLock = (path) => {
      acquiredLocks.push(path);
      return () => { releasedLocks += 1; };
    };
    const runProcess = async ({ executable, args }) => {
      if (String(executable).endsWith('ffprobe')) {
        return { stdout: JSON.stringify({
          format: { duration: String(plannedDuration) },
          streams: [
            {
              codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920,
              pix_fmt: 'yuv420p', sample_aspect_ratio: '1:1',
            },
            { codec_type: 'audio', codec_name: 'aac' },
          ],
        }), stderr: '', code: 0 };
      }
      if (String(executable).includes('python')) {
        const acousticRedecode = args.includes('--beam-size');
        const words = Array.from({ length: 14 }, (_, index) => ({
          start: index * 0.6,
          end: index * 0.6 + 0.5,
          word: index === 13 ? 'payoff.' : acousticRedecode && index === 0 ? 'term0' : `word${index}`,
          probability: 0.99,
        }));
        return { stdout: JSON.stringify({
          transcript: words.map((word) => word.word).join(' '), confidence: 0.9,
          language: 'en', durationSeconds: 8.3, words, warnings: [],
        }), stderr: '', code: 0 };
      }
      const outputPath = args.at(-1);
      if (outputPath !== '-') {
        if (args.includes('-t')) {
          plannedDuration = Number(args[args.indexOf('-t') + 1]);
          finalRenderArgs = args;
        }
        await mkdir(join(outputPath, '..'), { recursive: true }).catch(() => {});
        await writeFile(outputPath, `render-${renderWrites}`);
        renderWrites += 1;
      }
      return { stdout: '', stderr: '', code: 0 };
    };
    const rankHighlights = async ({ candidates }) => {
      rankCalls += 1;
      return candidates.map((item) => ({
        candidate_id: item.candidate_id,
        scores: { hook: 3, context: 3, payoff: 3, self_containment: 3 },
        disqualifiers: [],
        rationale: 'Complete fixture moment.',
      }));
    };
    const request = {
      schema: 'orion-clipping-media-benchmark-request.v1',
      source_manifest_path: manifestPath,
      source_manifest_sha256: manifestSha256,
      audio_handling: { mode: 'preserve_for_review' },
    };
    const acceptedCampaign = {
      id: manifest.campaign_id,
      revision_hash: manifest.revision_hash,
      status: 'accepted',
      marketplace_key: 'content-rewards',
      external_campaign_id: 'fixture-campaign',
      terms_summary: {
        account_requirements: emptyCampaignAccountRequirements('not_stated'),
        timing: { expires_at: null, submission_deadline_at: null },
        constraints: {
          duration_seconds: { minimum: 5, maximum: 12 },
          captions: 'required',
          cta: [],
          attribution: [],
          disclosure: [],
        },
      },
    };
    const store = {
      getCampaignRevision: async () => acceptedCampaign,
      getLatestCampaignRevision: async () => acceptedCampaign,
    };
    const options = {
      request, config, recipe, store, projectRoot: directory, execute: true, allowNonT7Root: true,
      ffmpegExecutable: 'ffmpeg', runProcess, rankHighlights,
      proposeCaptionCorrections: async () => [{
        proposal_id: 'correction-0123456789abcdef',
        word_start_index: 0,
        word_end_index: 0,
        original_text: 'word0',
        replacement_text: 'term0',
        confidence: 'high',
        evidence: ['acoustic_redecode', 'language_model_context'],
        rationale: 'The bounded acoustic re-decode resolves the first fixture term.',
      }],
      acquireLock,
      now: new Date('2026-12-12T12:00:00.000Z'),
    };
    const first = await runClippingMediaBenchmark(options);
    const second = await runClippingMediaBenchmark(options);
    assert.equal(first.status, 'rendered_review_required');
    assert.equal(first.publication_eligible, false);
    assert.equal(second.reused, true);
    assert.equal(rankCalls, 1);
    assert.equal(renderWrites, 3); // proxy, selected caption audio, and final render
    assert.ok(first.artifacts.caption_correction_path);
    assert.equal(first.caption_correction.status, 'review_required');
    assert.equal(first.caption_correction.proposed_word_count, 1);
    assert.equal(first.quality.checks.find((check) => check.code === 'caption_correction')?.passed, true);
    const correctionManifest = JSON.parse(await readFile(first.artifacts.caption_correction_path, 'utf8'));
    const captionPath = join(dirname(first.artifacts.caption_correction_path),
      `captions-proposed_corrections-${first.artifacts.caption_correction_sha256.slice(0, 12)}.ass`);
    assert.equal(correctionManifest.proposals[0].replacement_text, 'term0');
    assert.match(await readFile(captionPath, 'utf8'), /TERM0/iu);
    assert.deepEqual(finalRenderArgs.slice(finalRenderArgs.indexOf('-pix_fmt'),
      finalRenderArgs.indexOf('-pix_fmt') + 2), ['-pix_fmt', 'yuv420p']);
    assert.match(finalRenderArgs[finalRenderArgs.indexOf('-vf') + 1], /setsar=1/u);
    assert.equal(acquiredLocks.filter((path) => path.endsWith('ollama.lock')).length, 2);
    assert.equal(acquiredLocks.filter((path) => path.endsWith('clipping-media.lock')).length, 2);
    assert.equal(acquiredLocks.filter((path) => path.endsWith('t7-heavy.lock')).length, 2);
    assert.equal(acquiredLocks.filter((path) => path.endsWith('video-render.lock')).length, 2);
    assert.equal(releasedLocks, 8);
    const rawFallback = await runClippingMediaBenchmark({
      ...options,
      request: { ...request, audio_handling: { mode: 'mute_output' } },
      prepareCaptionCorrection: async () => { throw new Error('local correction model unavailable'); },
    });
    assert.ok(rawFallback.blockers.includes('caption_correction_unavailable'));
    assert.equal(rawFallback.artifacts.caption_correction_path, null);
    assert.match(rawFallback.quality.checks.find((check) => check.code === 'caption_correction')?.detail,
      /Raw captions rendered/u);
    const integrityFailure = new Error('caption correction receipt changed');
    integrityFailure.code = 'CLIPPING_CAPTION_INTEGRITY';
    await assert.rejects(() => runClippingMediaBenchmark({
      ...options,
      request: {
        ...request,
        audio_handling: { mode: 'verified_allowed', evidence: 'Fixture rights evidence.' },
      },
      prepareCaptionCorrection: async () => { throw integrityFailure; },
    }), /receipt changed/u);
    const manifestText = await readFile(first.manifest_path, 'utf8');
    const wrongIdentity = JSON.parse(manifestText);
    wrongIdentity.recipe_key = 'wrong-recipe';
    await writeFile(first.manifest_path, `${JSON.stringify(wrongIdentity, null, 2)}\n`);
    await assert.rejects(() => runClippingMediaBenchmark(options), /identity mismatch: recipe_key/u);
    await writeFile(first.manifest_path, manifestText);
    await writeFile(first.artifacts.proxy_path, 'changed-proxy');
    await assert.rejects(() => runClippingMediaBenchmark(options), /artifact changed/u);
    const staleStore = {
      ...store,
      getLatestCampaignRevision: async () => ({ ...acceptedCampaign, id: 'newer-revision' }),
    };
    await assert.rejects(() => runClippingMediaBenchmark({ ...options, store: staleStore }),
      /stale accepted campaign revision/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
