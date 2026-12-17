import { buildApprovalButtons } from '../../discord-bot/src/approval-buttons.mjs';
import {
  buildClippingPublicationReviewTask,
  ClippingPublicationReviewManifestSchema,
} from './publication-review.mjs';
import {
  buildClippingPublishSubmitCard,
  buildClippingPublishSubmitTask,
} from './publish-submit-review.mjs';

function truncate(value, limit = 1024) {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function captionSummary(correction) {
  const ratio = Number(correction.proposed_word_ratio || 0) * 100;
  return [
    `State: ${correction.status}`,
    `Accepted substitutions: ${correction.proposed_word_count}/${correction.selected_word_count} (${ratio.toFixed(2)}%)`,
    correction.detail,
  ].filter(Boolean).join('\n');
}

function reviewNotesSummary(notes) {
  return notes.map((note) => `- ${String(note).replaceAll('_', ' ')}`).join('\n');
}

export function buildClippingPreviewReview({
  manifest: manifestInput,
  publication,
  video,
  uploadReceiptPath,
  uploadReceiptSha256,
  discordMessageId = '',
  submittedAt = new Date().toISOString(),
  publishSubmit = null,
} = {}) {
  const manifest = ClippingPublicationReviewManifestSchema.parse(manifestInput);
  if (publishSubmit?.manifest) {
    const task = buildClippingPublishSubmitTask(publishSubmit.manifest, {
      manifestPath: publishSubmit.manifestPath,
      discordMessageId,
      configPath: publishSubmit.configPath,
      channelsPath: publishSubmit.channelsPath,
    });
    task.submitted_at = submittedAt;
    task.submitted_by = 'clipping-engine';
    task.source_type = 'clipping_exact_publish_submit';
    const payload = {
      ...buildClippingPublishSubmitCard({ manifest: publishSubmit.manifest, task }),
      nonce: `clip-${manifest.review_id.slice(-16)}`,
      enforce_nonce: true,
    };
    return { task, payload };
  }
  const task = buildClippingPublicationReviewTask(manifest, {
    publicationId: publication?.id,
    videoId: video?.id,
    previewUrl: publication?.preview_url,
    youtubeVideoId: publication?.external_id,
    youtubeVisibility: publication?.visibility,
    uploadReceiptPath,
    uploadReceiptSha256,
    discordMessageId,
  });
  task.submitted_at = submittedAt;
  task.submitted_by = 'clipping-engine';
  task.source_type = 'clipping_exact_preview';
  const destinations = manifest.destinations.map((item) => item.platform).join(', ');
  const correction = manifest.media.caption_correction;
  const payload = {
    content: '',
    embeds: [{
      title: truncate(`Clipping preview · ${manifest.campaign.title}`, 256),
      url: publication.preview_url,
      description: 'The exact correction-aware render is uploaded as unlisted and verified. Approval records this exact file for later publication; it does not publish or submit it yet.',
      color: 0xd4a017,
      fields: [
        { name: 'Status', value: '`preview_ready`', inline: true },
        { name: 'Visibility', value: `\`${publication.visibility}\``, inline: true },
        { name: 'Destination account', value: truncate(publication.account_key), inline: true },
        { name: 'Open preview', value: `[Watch the unlisted video](${publication.preview_url})`, inline: false },
        { name: 'Campaign destinations', value: truncate(destinations), inline: false },
        { name: 'Caption correction', value: truncate(captionSummary(correction)), inline: false },
        ...(manifest.approval.operator_review_notes.length > 0 ? [{
          name: 'Operator review notes',
          value: truncate(reviewNotesSummary(manifest.approval.operator_review_notes)),
          inline: false,
        }] : []),
        {
          name: 'Feedback status',
          value: 'Feedback records an exact revision request and a required preview-cleanup state. Automatic rerender and YouTube cleanup are not active yet.',
          inline: false,
        },
        { name: 'Render', value: `\`${manifest.media.render_sha256}\``, inline: false },
        { name: 'Campaign revision', value: `\`${manifest.campaign.revision_hash}\``, inline: false },
        { name: 'Review binding', value: `\`${task.clipping_publication_review.manifest_sha256}\``, inline: false },
      ],
      footer: { text: 'Marketplace submission remains separate and manual.' },
      timestamp: submittedAt,
    }],
    components: buildApprovalButtons(task.task_id, {
      approveLabel: 'Approve Exact Clip',
      rejectLabel: 'Give Feedback',
    }),
    allowed_mentions: { parse: [] },
    // Discord limits message nonces to 25 characters. Keep the stable review
    // suffix while leaving enough room for a recognizable domain prefix.
    nonce: `clip-${manifest.review_id.slice(-16)}`,
    enforce_nonce: true,
  };
  return { task, payload };
}
