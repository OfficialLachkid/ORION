import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  applyCaptionCorrections,
  buildCaptionCorrectionManifest,
  buildDynamicCaptionGlossary,
  proposeCaptionCorrectionsWithOllama,
} from './caption-correction.mjs';
import {
  CaptionAcousticRedecodeSchema,
  CaptionAudioReceiptSchema,
  CaptionCorrectionManifestSchema,
} from './media-contract.mjs';
import { atomicWriteMediaJson, hashJson, hashMediaFile } from './media-artifacts.mjs';
import { assertRealFileInside, ensureRealDirectoryInside, resolveProjectPath } from './media-path-safety.mjs';

function normalizedWords(payload) {
  return (payload.words || []).map((word) => ({
    start: Number(word.start),
    end: Number(word.end),
    word: String(word.word || '').trim(),
    probability: Number(word.probability),
  })).filter((word) => word.word);
}

function boundedInitialPrompt(glossary) {
  return glossary.join('. ').slice(0, 4000);
}

function integrityError(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = 'CLIPPING_CAPTION_INTEGRITY';
  return error;
}

async function assertCorrectionFile(root, path, label) {
  try {
    await assertRealFileInside(root, path, label);
  } catch (error) {
    throw integrityError(`${label} failed path-integrity validation.`, error);
  }
}

async function ensureCorrectionDirectory(root, path, label) {
  try {
    await ensureRealDirectoryInside(root, path, label);
  } catch (error) {
    throw integrityError(`${label} failed path-integrity validation.`, error);
  }
}

async function readImmutableJson(path, schema, label) {
  try {
    return schema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    throw integrityError(`${label} is unreadable or violates its immutable contract.`, error);
  }
}

async function ensureCaptionAudio({
  sourcePath,
  sourceManifest,
  candidate,
  recipeSha256,
  audioPath,
  audioReceiptPath,
  proxyRoot,
  ffmpeg,
  runProcess,
  projectRoot,
  timeoutMs,
  now,
}) {
  if (existsSync(audioPath)) {
    if (!existsSync(audioReceiptPath)) {
      throw integrityError('Existing caption audio has no immutable source receipt.');
    }
    await assertCorrectionFile(proxyRoot, audioPath, 'Caption correction audio');
    await assertCorrectionFile(proxyRoot, audioReceiptPath, 'Caption correction audio receipt');
    const receipt = await readImmutableJson(
      audioReceiptPath, CaptionAudioReceiptSchema, 'Caption correction audio receipt',
    );
    const audioSha256 = await hashMediaFile(audioPath);
    if (receipt.source_sha256 !== sourceManifest.source_sha256
        || receipt.candidate_id !== candidate.candidate_id
        || receipt.recipe_sha256 !== recipeSha256
        || receipt.start_seconds !== candidate.start_seconds
        || receipt.duration_seconds !== candidate.duration_seconds
        || receipt.audio_sha256 !== audioSha256) {
      throw integrityError('Existing caption audio failed its immutable source and candidate binding.');
    }
    return {
      audioSha256,
      audioReceiptSha256: await hashMediaFile(audioReceiptPath),
    };
  }
  await ensureCorrectionDirectory(proxyRoot, dirname(audioPath), 'Caption correction audio directory');
  const partialPath = `${audioPath}.${randomUUID()}.partial.wav`;
  try {
    await runProcess({
      executable: ffmpeg,
      args: [
        '-hide_banner', '-nostdin', '-y',
        '-ss', String(candidate.start_seconds), '-i', sourcePath,
        '-t', String(candidate.duration_seconds),
        '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
        partialPath,
      ],
      cwd: projectRoot,
      timeoutMs,
    });
    await rename(partialPath, audioPath);
  } finally {
    await rm(partialPath, { force: true });
  }
  await assertCorrectionFile(proxyRoot, audioPath, 'Caption correction audio');
  const audioSha256 = await hashMediaFile(audioPath);
  const audioReceiptSha256 = await atomicWriteMediaJson(audioReceiptPath, CaptionAudioReceiptSchema.parse({
    schema: 'orion-clipping-caption-audio-receipt.v1',
    source_sha256: sourceManifest.source_sha256,
    candidate_id: candidate.candidate_id,
    recipe_sha256: recipeSha256,
    start_seconds: candidate.start_seconds,
    duration_seconds: candidate.duration_seconds,
    audio_sha256: audioSha256,
    created_at: now.toISOString(),
  }));
  await assertCorrectionFile(proxyRoot, audioReceiptPath, 'Caption correction audio receipt');
  return { audioSha256, audioReceiptSha256 };
}

async function ensureAcousticRedecode({
  sourceManifest,
  candidate,
  recipe,
  recipeSha256,
  audioPath,
  audioSha256,
  acousticPath,
  manifestRoot,
  glossary,
  transcriptionExecutable,
  runProcess,
  projectRoot,
  now,
}) {
  const initialPrompt = boundedInitialPrompt(glossary);
  const initialPromptSha256 = hashJson({ initial_prompt: initialPrompt });
  if (existsSync(acousticPath)) {
    await assertCorrectionFile(manifestRoot, acousticPath, 'Caption acoustic re-decode');
    const existing = await readImmutableJson(
      acousticPath, CaptionAcousticRedecodeSchema, 'Caption acoustic re-decode',
    );
    if (existing.source_sha256 !== sourceManifest.source_sha256
        || existing.candidate_id !== candidate.candidate_id
        || existing.recipe_sha256 !== recipeSha256
        || existing.caption_audio_sha256 !== audioSha256
        || existing.initial_prompt_sha256 !== initialPromptSha256
        || existing.model !== recipe.caption_correction.acoustic_model
        || existing.beam_size !== recipe.caption_correction.beam_size) {
      throw integrityError('Existing caption acoustic re-decode does not match its immutable inputs.');
    }
    return { acoustic: existing, acousticSha256: await hashMediaFile(acousticPath) };
  }
  const result = await runProcess({
    executable: transcriptionExecutable,
    args: [
      resolveProjectPath(projectRoot, recipe.transcription.script_path),
      '--audio-path', audioPath,
      '--model', recipe.caption_correction.acoustic_model,
      '--language', recipe.transcription.language,
      '--word-timestamps',
      '--beam-size', String(recipe.caption_correction.beam_size),
      `--initial-prompt=${initialPrompt}`,
    ],
    cwd: projectRoot,
    timeoutMs: recipe.transcription.timeout_seconds * 1000,
  });
  const payload = JSON.parse(result.stdout);
  const acoustic = CaptionAcousticRedecodeSchema.parse({
    schema: 'orion-clipping-caption-acoustic-redecode.v1',
    source_sha256: sourceManifest.source_sha256,
    candidate_id: candidate.candidate_id,
    recipe_sha256: recipeSha256,
    caption_audio_sha256: audioSha256,
    initial_prompt_sha256: initialPromptSha256,
    provider: 'faster_whisper',
    model: recipe.caption_correction.acoustic_model,
    beam_size: recipe.caption_correction.beam_size,
    language: payload.language || recipe.transcription.language,
    duration_seconds: Number(payload.durationSeconds || 0),
    confidence: Number(payload.confidence || 0),
    transcript: String(payload.transcript || '').trim(),
    words: normalizedWords(payload),
    warnings: (payload.warnings || []).map(String),
    created_at: now.toISOString(),
  });
  const acousticSha256 = await atomicWriteMediaJson(acousticPath, acoustic);
  await assertCorrectionFile(manifestRoot, acousticPath, 'Caption acoustic re-decode');
  return { acoustic, acousticSha256 };
}

function assertExistingCorrection(existing, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (existing[key] !== value) {
      throw integrityError(`Existing caption correction identity mismatch: ${key}.`);
    }
  }
}

export async function prepareCaptionCorrection({
  sourcePath,
  sourceManifest,
  candidate,
  campaign,
  transcript,
  transcriptSha256,
  recipe,
  recipeSha256,
  campaignTermsSha256,
  modelConfig,
  paths,
  roots,
  ffmpeg,
  runProcess,
  projectRoot,
  transcriptionExecutable,
  acquireLock,
  now,
  fetchImpl,
  proposeCorrections = proposeCaptionCorrectionsWithOllama,
}) {
  const glossary = buildDynamicCaptionGlossary(campaign, {
    maximumTerms: recipe.caption_correction.maximum_glossary_terms,
  });
  const { audioSha256, audioReceiptSha256 } = await ensureCaptionAudio({
    sourcePath,
    sourceManifest,
    candidate,
    recipeSha256,
    audioPath: paths.audio,
    audioReceiptPath: paths.audioReceipt,
    proxyRoot: roots.proxies,
    ffmpeg,
    runProcess,
    projectRoot,
    timeoutMs: recipe.transcription.timeout_seconds * 1000,
    now,
  });
  const { acoustic, acousticSha256 } = await ensureAcousticRedecode({
    sourceManifest,
    candidate,
    recipe,
    recipeSha256,
    audioPath: paths.audio,
    audioSha256,
    acousticPath: paths.acoustic,
    manifestRoot: roots.manifests,
    glossary,
    transcriptionExecutable,
    runProcess,
    projectRoot,
    now,
  });
  const expectedCorrection = {
    source_sha256: sourceManifest.source_sha256,
    campaign_revision_hash: sourceManifest.revision_hash,
    campaign_terms_sha256: campaignTermsSha256,
    transcript_sha256: transcriptSha256,
    candidate_id: candidate.candidate_id,
    recipe_sha256: recipeSha256,
    prompt_revision: recipe.caption_correction.prompt_revision,
    text_model: modelConfig.model,
    acoustic_model: recipe.caption_correction.acoustic_model,
    caption_audio_sha256: audioSha256,
    acoustic_redecode_sha256: acousticSha256,
  };
  let correction;
  let correctionSha256;
  if (existsSync(paths.correction)) {
    await assertCorrectionFile(roots.manifests, paths.correction, 'Caption correction manifest');
    correction = await readImmutableJson(
      paths.correction, CaptionCorrectionManifestSchema, 'Caption correction manifest',
    );
    assertExistingCorrection(correction, expectedCorrection);
    correctionSha256 = await hashMediaFile(paths.correction);
  } else {
    const releaseOllama = acquireLock(paths.ollamaLock, { rejectStale: true });
    let proposalResult;
    try {
      proposalResult = await proposeCorrections({
        words: transcript.words,
        candidate,
        acousticTranscript: acoustic.transcript,
        glossary,
        correction: {
          ...recipe.caption_correction,
          minimum_word_probability: recipe.transcription.minimum_word_probability,
        },
        modelConfig,
        fetchImpl,
      });
    } finally {
      releaseOllama();
    }
    const proposals = Array.isArray(proposalResult)
      ? proposalResult
      : proposalResult.proposals;
    const rejectionReasons = Array.isArray(proposalResult)
      ? []
      : proposalResult.rejectionReasons;
    correction = buildCaptionCorrectionManifest({
      ...expectedCorrection,
      glossary,
      proposals,
      rejection_reasons: rejectionReasons,
      selected_word_count: candidate.word_end_index - candidate.word_start_index + 1,
      created_at: now.toISOString(),
    });
    correctionSha256 = await atomicWriteMediaJson(paths.correction, correction);
    await assertCorrectionFile(roots.manifests, paths.correction, 'Caption correction manifest');
  }
  return {
    correction,
    correctedWords: applyCaptionCorrections(transcript.words, correction.proposals),
    artifacts: {
      caption_audio_path: paths.audio,
      caption_audio_sha256: audioSha256,
      caption_audio_receipt_path: paths.audioReceipt,
      caption_audio_receipt_sha256: audioReceiptSha256,
      acoustic_redecode_path: paths.acoustic,
      acoustic_redecode_sha256: acousticSha256,
      caption_correction_path: paths.correction,
      caption_correction_sha256: correctionSha256,
    },
  };
}

function emptyCorrectionArtifacts() {
  return {
    caption_audio_path: null,
    caption_audio_sha256: null,
    caption_audio_receipt_path: null,
    caption_audio_receipt_sha256: null,
    acoustic_redecode_path: null,
    acoustic_redecode_sha256: null,
    caption_correction_path: null,
    caption_correction_sha256: null,
  };
}

export function resolveCaptionCorrectionPaths({ workspace, artifactDirectory, sourceManifest, benchmarkId,
  projectRoot }) {
  const audioDirectory = resolve(workspace.paths.proxies, 'caption-audio',
    sourceManifest.campaign_id, sourceManifest.revision_hash, benchmarkId);
  return {
    audio: resolve(audioDirectory, 'selected.wav'),
    audioReceipt: resolve(audioDirectory, 'selected.receipt.json'),
    acoustic: resolve(artifactDirectory, 'caption-acoustic-redecode.json'),
    correction: resolve(artifactDirectory, 'caption-correction.json'),
    ollamaLock: resolve(projectRoot, 'data/runtime/resource-locks/ollama.lock'),
  };
}

export async function prepareBenchmarkCaptionTrack({
  campaign,
  transcript,
  candidate,
  prepareCorrection = prepareCaptionCorrection,
  ...input
}) {
  const selectedWordCount = candidate.word_end_index - candidate.word_start_index + 1;
  if (campaign.terms_summary?.constraints?.captions === 'prohibited') {
    return {
      words: transcript.words,
      textMode: 'raw_transcript',
      correctionSha256: null,
      artifacts: emptyCorrectionArtifacts(),
      blockers: [],
      qualityCheck: {
        code: 'caption_correction', passed: true,
        detail: 'Campaign terms prohibit captions; correction was not run.',
      },
      summary: {
        status: 'not_run', selected_word_count: 0, proposed_word_count: 0,
        proposed_word_ratio: 0, rejected_proposal_count: 0, rejection_reasons: [],
        proposals: [], detail: 'Campaign terms prohibit captions.',
      },
    };
  }
  let result;
  try {
    result = await prepareCorrection({ campaign, transcript, candidate, ...input });
  } catch (error) {
    if (error?.code === 'CLIPPING_CAPTION_INTEGRITY') throw error;
    const detail = String(error?.message || error).slice(0, 400);
    return {
      words: transcript.words,
      textMode: 'raw_transcript',
      correctionSha256: null,
      artifacts: emptyCorrectionArtifacts(),
      blockers: ['caption_correction_unavailable'],
      qualityCheck: {
        code: 'caption_correction', passed: false,
        detail: `Raw captions rendered because correction was unavailable: ${detail}`,
      },
      summary: {
        status: 'unavailable', selected_word_count: selectedWordCount, proposed_word_count: 0,
        proposed_word_ratio: 0, rejected_proposal_count: 0, rejection_reasons: [],
        proposals: [], detail: `Raw captions were rendered: ${detail}`,
      },
    };
  }
  const { correction } = result;
  const proposed = correction.metrics.proposed_word_count;
  const ratio = correction.metrics.proposed_word_ratio;
  const rejected = correction.metrics.rejected_proposal_count;
  return {
    words: result.correctedWords,
    textMode: correction.proposals.length > 0 ? 'proposed_corrections' : 'raw_transcript',
    correctionSha256: result.artifacts.caption_correction_sha256,
    artifacts: result.artifacts,
    blockers: [],
    qualityCheck: {
      code: 'caption_correction', passed: true,
      detail: `${proposed} proposed word correction(s); proposal ratio ${(ratio * 100).toFixed(2)}%; ${rejected} unsafe or invalid proposal(s) discarded.`,
    },
    summary: {
      status: correction.status,
      selected_word_count: correction.metrics.selected_word_count,
      proposed_word_count: proposed,
      proposed_word_ratio: ratio,
      rejected_proposal_count: rejected,
      rejection_reasons: correction.rejection_reasons,
      proposals: correction.proposals,
      detail: correction.proposals.length > 0
        ? `${rejected} unsafe or invalid proposal(s) were discarded; accepted corrections are rendered into the exact operator-review preview.`
        : `${rejected} unsafe or invalid proposal(s) were discarded; no evidence-supported corrections remain.`,
    },
  };
}
