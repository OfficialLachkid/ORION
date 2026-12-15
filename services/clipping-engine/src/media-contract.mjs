import { z } from 'zod';
import { CompositionStrategySchema } from './schemas.mjs';

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const CandidateIdSchema = z.string().regex(/^candidate-[a-f0-9]{16}$/u);

export const TranscriptWordSchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  word: z.string().trim().min(1).max(200),
  probability: z.number().min(0).max(1),
}).strict().refine((word) => word.end >= word.start, {
  message: 'Transcript word end must be at or after its start.',
});

export const ClippingTranscriptSchema = z.object({
  schema: z.literal('orion-clipping-transcript.v1'),
  source_sha256: Sha256Schema,
  proxy_sha256: Sha256Schema,
  provider: z.literal('faster_whisper'),
  model: z.string().min(1).max(200),
  language: z.string().min(1).max(20),
  duration_seconds: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  words: z.array(TranscriptWordSchema).max(200_000),
  warnings: z.array(z.string().max(500)).max(100),
  created_at: z.string().datetime({ offset: true }),
}).strict().superRefine((transcript, context) => {
  for (let index = 1; index < transcript.words.length; index += 1) {
    if (transcript.words[index].start < transcript.words[index - 1].start) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['words', index, 'start'],
        message: 'Transcript words must be ordered by start time.',
      });
    }
  }
});

const CaptionCorrectionEvidenceSchema = z.enum([
  'acoustic_redecode',
  'campaign_glossary',
  'low_word_probability',
  'language_model_context',
]);

export const CaptionCorrectionProposalSchema = z.object({
  proposal_id: z.string().regex(/^correction-[a-f0-9]{16}$/u),
  word_start_index: z.number().int().nonnegative(),
  word_end_index: z.number().int().nonnegative(),
  original_text: z.string().trim().min(1).max(500),
  replacement_text: z.string().trim().min(1).max(500),
  confidence: z.enum(['low', 'medium', 'high']),
  evidence: z.array(CaptionCorrectionEvidenceSchema).min(1).max(4),
  rationale: z.string().trim().min(1).max(500),
}).strict().refine((proposal) => proposal.word_end_index >= proposal.word_start_index, {
  message: 'Caption correction word range is invalid.',
}).refine((proposal) => proposal.original_text !== proposal.replacement_text, {
  message: 'Caption correction must change the text.',
});

export const CaptionCorrectionManifestSchema = z.object({
  schema: z.literal('orion-clipping-caption-correction.v1'),
  source_sha256: Sha256Schema,
  campaign_revision_hash: Sha256Schema,
  campaign_terms_sha256: Sha256Schema,
  transcript_sha256: Sha256Schema,
  candidate_id: CandidateIdSchema,
  recipe_sha256: Sha256Schema,
  prompt_revision: z.string().min(1).max(100),
  text_model: z.string().min(1).max(200),
  acoustic_model: z.string().min(1).max(200),
  caption_audio_sha256: Sha256Schema,
  acoustic_redecode_sha256: Sha256Schema,
  glossary: z.array(z.string().trim().min(1).max(200)).max(100),
  proposals: z.array(CaptionCorrectionProposalSchema).max(30),
  rejection_reasons: z.array(z.string().trim().min(1).max(240)).max(30).default([]),
  status: z.enum(['no_changes', 'review_required']),
  auto_apply: z.literal(false),
  metrics: z.object({
    selected_word_count: z.number().int().positive(),
    proposed_word_count: z.number().int().nonnegative(),
    proposed_word_ratio: z.number().min(0).max(1),
    rejected_proposal_count: z.number().int().nonnegative().default(0),
  }).strict(),
  created_at: z.string().datetime({ offset: true }),
}).strict().superRefine((manifest, context) => {
  if ((manifest.status === 'no_changes') !== (manifest.proposals.length === 0)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['status'],
      message: 'Caption correction status must reflect whether proposals exist.',
    });
  }
  const proposedWordCount = manifest.proposals.reduce((sum, proposal) => (
    sum + proposal.word_end_index - proposal.word_start_index + 1
  ), 0);
  const expectedRatio = Number((proposedWordCount / manifest.metrics.selected_word_count).toFixed(6));
  if (manifest.metrics.proposed_word_count !== proposedWordCount
      || manifest.metrics.proposed_word_ratio !== expectedRatio) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['metrics'],
      message: 'Caption correction metrics must match the exact proposed word spans.',
    });
  }
  if (manifest.metrics.rejected_proposal_count !== manifest.rejection_reasons.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['metrics', 'rejected_proposal_count'],
      message: 'Caption correction rejection metrics must match the recorded reasons.',
    });
  }
  let previousEnd = -1;
  for (let index = 0; index < manifest.proposals.length; index += 1) {
    const proposal = manifest.proposals[index];
    if (proposal.word_start_index <= previousEnd) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposals', index, 'word_start_index'],
        message: 'Caption correction proposals must be ordered and non-overlapping.',
      });
    }
    previousEnd = proposal.word_end_index;
  }
});

export const CaptionAudioReceiptSchema = z.object({
  schema: z.literal('orion-clipping-caption-audio-receipt.v1'),
  source_sha256: Sha256Schema,
  candidate_id: CandidateIdSchema,
  recipe_sha256: Sha256Schema,
  start_seconds: z.number().nonnegative(),
  duration_seconds: z.number().positive(),
  audio_sha256: Sha256Schema,
  created_at: z.string().datetime({ offset: true }),
}).strict();

export const CaptionAcousticRedecodeSchema = z.object({
  schema: z.literal('orion-clipping-caption-acoustic-redecode.v1'),
  source_sha256: Sha256Schema,
  candidate_id: CandidateIdSchema,
  recipe_sha256: Sha256Schema,
  caption_audio_sha256: Sha256Schema,
  initial_prompt_sha256: Sha256Schema,
  provider: z.literal('faster_whisper'),
  model: z.string().min(1).max(200),
  beam_size: z.number().int().min(1).max(10),
  language: z.string().min(1).max(20),
  duration_seconds: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  transcript: z.string().max(20_000),
  words: z.array(TranscriptWordSchema).max(10_000),
  warnings: z.array(z.string().max(500)).max(100),
  created_at: z.string().datetime({ offset: true }),
}).strict();

export const HighlightCandidateSchema = z.object({
  candidate_id: CandidateIdSchema,
  start_seconds: z.number().nonnegative(),
  end_seconds: z.number().positive(),
  duration_seconds: z.number().positive(),
  text: z.string().trim().min(1).max(20_000),
  word_start_index: z.number().int().nonnegative(),
  word_end_index: z.number().int().nonnegative(),
  sentence_count: z.number().int().positive(),
  heuristic_score: z.number().min(0).max(100),
}).strict().refine((candidate) => candidate.end_seconds > candidate.start_seconds, {
  message: 'Candidate end must be after its start.',
}).refine((candidate) => candidate.word_end_index >= candidate.word_start_index, {
  message: 'Candidate word range is invalid.',
});

const EditorialScoresSchema = z.object({
  hook: z.number().int().min(0).max(3),
  context: z.number().int().min(0).max(3),
  payoff: z.number().int().min(0).max(3),
  self_containment: z.number().int().min(0).max(3),
}).strict();

export const EditorialAssessmentSchema = z.object({
  candidate_id: CandidateIdSchema,
  scores: EditorialScoresSchema,
  disqualifiers: z.array(z.enum([
    'missing_premise',
    'unfinished_ending',
    'weak_hook',
    'duplicate_moment',
  ])).max(5),
  rationale: z.string().trim().min(1).max(500),
}).strict();

export const EditorialDecisionSchema = z.object({
  schema: z.literal('orion-clipping-editorial-decision.v1'),
  source_sha256: Sha256Schema,
  campaign_revision_hash: Sha256Schema,
  campaign_terms_sha256: Sha256Schema,
  transcript_sha256: Sha256Schema,
  recipe_key: z.string().min(1).max(100),
  prompt_revision: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  selection_constraints: z.object({
    minimum_duration_seconds: z.number().positive(),
    preferred_duration_seconds: z.number().positive(),
    maximum_duration_seconds: z.number().positive(),
  }).strict(),
  candidates: z.array(HighlightCandidateSchema).min(1).max(50),
  assessments: z.array(EditorialAssessmentSchema).min(1).max(50),
  selected_candidate_id: CandidateIdSchema.nullable(),
  status: z.enum(['selected', 'review_required']),
  blockers: z.array(z.string().min(1).max(500)).max(20),
  created_at: z.string().datetime({ offset: true }),
}).strict().superRefine((decision, context) => {
  const candidateIds = decision.candidates.map((candidate) => candidate.candidate_id);
  const assessmentIds = decision.assessments.map((assessment) => assessment.candidate_id);
  const candidateSet = new Set(candidateIds);
  const assessmentSet = new Set(assessmentIds);
  if (candidateSet.size !== candidateIds.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['candidates'], message: 'Candidate IDs must be unique.' });
  }
  if (assessmentSet.size !== assessmentIds.length || assessmentSet.size !== candidateSet.size
      || [...candidateSet].some((id) => !assessmentSet.has(id))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['assessments'],
      message: 'Assessments must cover the exact candidate set once.',
    });
  }
  const hasSelectedCandidate = decision.selected_candidate_id !== null
    && candidateSet.has(decision.selected_candidate_id);
  if ((decision.status === 'selected') !== hasSelectedCandidate) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['selected_candidate_id'],
      message: 'Selected status requires one known selected candidate.',
    });
  }
});

export const MediaBenchmarkRequestSchema = z.object({
  schema: z.literal('orion-clipping-media-benchmark-request.v1'),
  source_manifest_path: z.string().min(1).max(2000),
  source_manifest_sha256: Sha256Schema,
  audio_handling: z.object({
    mode: z.enum(['preserve_for_review', 'verified_allowed', 'mute_output']),
    evidence: z.string().trim().min(1).max(1000).optional(),
  }).strict(),
}).strict().superRefine((request, context) => {
  if (request.audio_handling.mode === 'verified_allowed' && !request.audio_handling.evidence) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['audio_handling', 'evidence'],
      message: 'Verified audio requires evidence.',
    });
  }
});

export const RenderPlanSchema = z.object({
  schema: z.literal('orion-clipping-render-plan.v1'),
  source_sha256: Sha256Schema,
  campaign_revision_hash: Sha256Schema,
  candidate_id: CandidateIdSchema,
  composition_strategy: CompositionStrategySchema,
  composition_mode: z.enum(['center_crop', 'blurred_background', 'letterbox']),
  start_seconds: z.number().nonnegative(),
  duration_seconds: z.number().positive(),
  width: z.literal(1080),
  height: z.literal(1920),
  audio_mode: z.enum(['preserve_for_review', 'verified_allowed', 'mute_output']),
  captions_mode: z.enum(['burned_in', 'none']),
  caption_text_mode: z.enum(['raw_transcript', 'proposed_corrections', 'none'])
    .default('raw_transcript'),
  caption_correction_sha256: Sha256Schema.nullable().default(null),
  publication_eligible: z.literal(false),
  review_reasons: z.array(z.string().min(1).max(500)).min(1).max(20),
}).strict();

export const RenderReceiptSchema = z.object({
  schema: z.literal('orion-clipping-render-receipt.v1'),
  source_sha256: Sha256Schema,
  render_plan_sha256: Sha256Schema,
  render_sha256: Sha256Schema,
  rendered_at: z.string().datetime({ offset: true }),
}).strict();

export const ProxyReceiptSchema = z.object({
  schema: z.literal('orion-clipping-proxy-receipt.v1'),
  source_sha256: Sha256Schema,
  recipe_sha256: Sha256Schema,
  proxy_sha256: Sha256Schema,
  created_at: z.string().datetime({ offset: true }),
}).strict();

export const CaptionCorrectionSummarySchema = z.object({
  status: z.enum(['not_run', 'unavailable', 'no_changes', 'review_required']),
  selected_word_count: z.number().int().nonnegative(),
  proposed_word_count: z.number().int().nonnegative(),
  proposed_word_ratio: z.number().min(0).max(1),
  rejected_proposal_count: z.number().int().nonnegative().default(0),
  rejection_reasons: z.array(z.string().trim().min(1).max(240)).max(30).default([]),
  proposals: z.array(CaptionCorrectionProposalSchema).max(30),
  detail: z.string().max(500),
}).strict();

export const MediaBenchmarkManifestSchema = z.object({
  schema: z.literal('orion-clipping-media-benchmark.v1'),
  benchmark_id: z.string().regex(/^benchmark-[a-f0-9]{16}$/u),
  status: z.enum(['rendered_review_required', 'review_required']),
  campaign_id: z.string().uuid(),
  revision_hash: Sha256Schema,
  source_sha256: Sha256Schema,
  source_manifest_sha256: Sha256Schema,
  request_sha256: Sha256Schema,
  recipe_sha256: Sha256Schema,
  campaign_terms_sha256: Sha256Schema,
  recipe_key: z.string().min(1).max(100),
  caption_correction: CaptionCorrectionSummarySchema.default({
    status: 'not_run',
    selected_word_count: 0,
    proposed_word_count: 0,
    proposed_word_ratio: 0,
    proposals: [],
    detail: 'Caption correction was not part of this benchmark revision.',
  }),
  artifacts: z.object({
    proxy_path: z.string().min(1),
    proxy_sha256: Sha256Schema,
    proxy_receipt_path: z.string().min(1),
    proxy_receipt_sha256: Sha256Schema,
    transcript_path: z.string().min(1),
    transcript_sha256: Sha256Schema,
    decision_path: z.string().min(1),
    decision_sha256: Sha256Schema,
    caption_audio_path: z.string().min(1).nullable().default(null),
    caption_audio_sha256: Sha256Schema.nullable().default(null),
    caption_audio_receipt_path: z.string().min(1).nullable().default(null),
    caption_audio_receipt_sha256: Sha256Schema.nullable().default(null),
    acoustic_redecode_path: z.string().min(1).nullable().default(null),
    acoustic_redecode_sha256: Sha256Schema.nullable().default(null),
    caption_correction_path: z.string().min(1).nullable().default(null),
    caption_correction_sha256: Sha256Schema.nullable().default(null),
    render_plan_path: z.string().min(1).nullable(),
    render_plan_sha256: Sha256Schema.nullable(),
    render_path: z.string().min(1).nullable(),
    render_sha256: Sha256Schema.nullable(),
    render_receipt_path: z.string().min(1).nullable(),
    render_receipt_sha256: Sha256Schema.nullable(),
  }).strict(),
  quality: z.object({
    hard_checks_passed: z.boolean(),
    checks: z.array(z.object({
      code: z.string().regex(/^[a-z0-9_]+$/u),
      passed: z.boolean(),
      detail: z.string().min(1).max(500),
    }).strict()).max(50),
  }).strict(),
  publication_eligible: z.literal(false),
  blockers: z.array(z.string().min(1).max(500)).min(1).max(20),
  completed_at: z.string().datetime({ offset: true }),
}).strict().superRefine((manifest, context) => {
  for (const [pathKey, hashKey] of [
    ['caption_audio_path', 'caption_audio_sha256'],
    ['caption_audio_receipt_path', 'caption_audio_receipt_sha256'],
    ['acoustic_redecode_path', 'acoustic_redecode_sha256'],
    ['caption_correction_path', 'caption_correction_sha256'],
    ['render_plan_path', 'render_plan_sha256'],
    ['render_path', 'render_sha256'],
    ['render_receipt_path', 'render_receipt_sha256'],
  ]) {
    if ((manifest.artifacts[pathKey] === null) !== (manifest.artifacts[hashKey] === null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['artifacts', pathKey],
        message: `${pathKey} and ${hashKey} must be present together.`,
      });
    }
  }
  if (manifest.status === 'rendered_review_required'
      && (!manifest.artifacts.render_path || !manifest.artifacts.render_receipt_path)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['artifacts'],
      message: 'Rendered benchmark status requires a render and receipt.',
    });
  }
  const correction = manifest.caption_correction;
  const proposalWordCount = correction.proposals.reduce((sum, proposal) => (
    sum + proposal.word_end_index - proposal.word_start_index + 1
  ), 0);
  const expectedProposalRatio = correction.selected_word_count > 0
    ? Number((proposalWordCount / correction.selected_word_count).toFixed(6)) : 0;
  if (proposalWordCount !== correction.proposed_word_count
      || correction.proposed_word_count > correction.selected_word_count
      || correction.proposed_word_ratio !== expectedProposalRatio
      || (correction.status === 'review_required') !== (correction.proposals.length > 0)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['caption_correction'],
      message: 'Caption correction summary must match its exact proposals.',
    });
  }
  if (['no_changes', 'review_required'].includes(correction.status)
      && !manifest.artifacts.caption_correction_path) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['artifacts', 'caption_correction_path'],
      message: 'Completed caption correction requires its immutable artifact.',
    });
  }
});
