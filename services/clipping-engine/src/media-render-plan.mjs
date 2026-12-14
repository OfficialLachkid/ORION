import { resolve } from 'node:path';
import { RenderPlanSchema } from './media-contract.mjs';

function filterPath(path) {
  return resolve(path).replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "\\'");
}

export function buildClippingRenderPlan({ sourceManifest, candidate, recipe, audioHandling, campaign,
  captionCorrectionSha256 = null, captionTextMode = 'raw_transcript' }) {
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
  if (captionTextMode === 'proposed_corrections') {
    reviewReasons.push('caption_corrections_included_in_operator_review');
  }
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
    caption_text_mode: captionsMode === 'none' ? 'none' : captionTextMode,
    caption_correction_sha256: captionsMode === 'none' ? null : captionCorrectionSha256,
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
