import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { CompositionStrategySchema } from './schemas.mjs';

const KeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);

const CompositionRecipeSchema = z.object({
  mode: z.enum(['center_crop', 'blurred_background', 'letterbox']),
  rationale: z.string().min(1).max(300),
}).strict();

export const ClippingMediaRecipeSchema = z.object({
  schema: z.literal('orion-clipping-media-recipe.v1'),
  key: KeySchema,
  enabled: z.boolean(),
  analysis: z.object({
    proxy: z.object({
      width: z.number().int().min(320).max(1920),
      height: z.number().int().min(180).max(1080),
      video_codec: z.literal('libx264'),
      preset: z.enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium']),
      crf: z.number().int().min(18).max(40),
      audio_bitrate_kbps: z.number().int().min(32).max(320),
      timeout_seconds: z.number().int().min(30).max(3600),
    }).strict(),
  }).strict(),
  transcription: z.object({
    executable: z.string().min(1).max(1000),
    script_path: z.string().min(1).max(1000),
    model: z.string().min(1).max(200),
    language: z.string().min(2).max(20),
    timeout_seconds: z.number().int().min(30).max(7200),
    minimum_word_probability: z.number().min(0).max(1),
  }).strict(),
  caption_correction: z.object({
    mode: z.literal('supervised_local'),
    acoustic_model: z.string().min(1).max(200),
    beam_size: z.number().int().min(1).max(10),
    maximum_glossary_terms: z.number().int().min(1).max(100),
    maximum_proposals: z.number().int().min(1).max(30),
    context_words: z.number().int().min(1).max(50),
    prompt_revision: KeySchema,
    auto_apply: z.literal(false),
  }).strict(),
  selection: z.object({
    minimum_duration_seconds: z.number().min(5).max(300),
    preferred_duration_seconds: z.number().min(5).max(300),
    maximum_duration_seconds: z.number().min(5).max(300),
    sentence_gap_seconds: z.number().min(0.1).max(5),
    maximum_candidates: z.number().int().min(1).max(50),
    model_batch_size: z.number().int().min(1).max(5),
    maximum_overlap_ratio: z.number().min(0).max(1),
    minimum_self_containment_score: z.number().int().min(0).max(3),
    minimum_total_score: z.number().int().min(0).max(12),
    prompt_revision: KeySchema,
  }).strict(),
  render: z.object({
    width: z.literal(1080),
    height: z.literal(1920),
    video_codec: z.literal('libx264'),
    preset: z.enum(['veryfast', 'faster', 'fast', 'medium', 'slow']),
    crf: z.number().int().min(14).max(32),
    audio_codec: z.literal('aac'),
    audio_bitrate_kbps: z.number().int().min(64).max(320),
    loudness_lufs: z.number().min(-24).max(-8),
    true_peak_db: z.number().min(-6).max(-0.1),
    max_words_per_caption: z.number().int().min(1).max(8),
    font_name: z.string().min(1).max(100),
    font_size: z.number().int().min(24).max(140),
    caption_margin_vertical: z.number().int().min(100).max(700),
    timeout_seconds: z.number().int().min(30).max(7200),
    composition: z.record(CompositionStrategySchema, CompositionRecipeSchema),
  }).strict(),
  quality: z.object({
    maximum_duration_drift_seconds: z.number().min(0.05).max(3),
    maximum_file_bytes: z.number().int().positive().max(5_000_000_000),
    black_frame_minimum_seconds: z.number().min(0.1).max(10),
    freeze_minimum_seconds: z.number().min(0.5).max(30),
    silence_minimum_seconds: z.number().min(0.5).max(30),
    scan_timeout_seconds: z.number().int().min(30).max(3600),
  }).strict(),
}).strict().superRefine((recipe, context) => {
  const { minimum_duration_seconds: minimum, preferred_duration_seconds: preferred,
    maximum_duration_seconds: maximum } = recipe.selection;
  if (!(minimum <= preferred && preferred <= maximum)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['selection'],
      message: 'Clip durations must satisfy minimum <= preferred <= maximum.',
    });
  }
  for (const strategy of CompositionStrategySchema.options) {
    if (!recipe.render.composition[strategy]) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['render', 'composition', strategy],
        message: `Missing composition fallback for ${strategy}.`,
      });
    }
  }
});

export const DEFAULT_CLIPPING_MEDIA_RECIPE_PATH = 'config/clipping/media-recipes/local-canary-v1.json';
export const LOCAL_CLIPPING_MEDIA_RECIPE_PATH = 'config/clipping/media-recipes/local-canary-v1.runtime.json';

export async function loadClippingMediaRecipe(
  recipePath = DEFAULT_CLIPPING_MEDIA_RECIPE_PATH,
  projectRoot = process.cwd(),
) {
  const selectedPath = recipePath === DEFAULT_CLIPPING_MEDIA_RECIPE_PATH
    && existsSync(resolve(projectRoot, LOCAL_CLIPPING_MEDIA_RECIPE_PATH))
    ? LOCAL_CLIPPING_MEDIA_RECIPE_PATH : recipePath;
  const absolutePath = isAbsolute(selectedPath) ? selectedPath : resolve(projectRoot, selectedPath);
  return ClippingMediaRecipeSchema.parse(JSON.parse(await readFile(absolutePath, 'utf8')));
}

export function buildClippingMediaRecipeSummary(recipe) {
  return {
    schema: recipe.schema,
    key: recipe.key,
    enabled: recipe.enabled,
    proxy_dimensions: `${recipe.analysis.proxy.width}x${recipe.analysis.proxy.height}`,
    transcription_model: recipe.transcription.model,
    caption_correction: {
      mode: recipe.caption_correction.mode,
      acoustic_model: recipe.caption_correction.acoustic_model,
      auto_apply: recipe.caption_correction.auto_apply,
    },
    clip_duration_seconds: {
      minimum: recipe.selection.minimum_duration_seconds,
      preferred: recipe.selection.preferred_duration_seconds,
      maximum: recipe.selection.maximum_duration_seconds,
    },
    output_dimensions: `${recipe.render.width}x${recipe.render.height}`,
    composition: Object.fromEntries(Object.entries(recipe.render.composition)
      .map(([strategy, value]) => [strategy, value.mode])),
  };
}
