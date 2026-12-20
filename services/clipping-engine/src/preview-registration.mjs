import { basename } from 'node:path';
import { ClippingPublicationReviewManifestSchema } from './publication-review.mjs';

function reviewCopyDestination(manifest) {
  return manifest.destinations.find((item) => item.platform === 'youtube_shorts')
    || manifest.destinations[0];
}

export function createClippingPreviewRegistration({
  manifest: manifestInput,
  publicationProfile,
  renderFile,
  reviewManifestPath,
  reviewManifestSha256,
  registeredAt = new Date().toISOString(),
} = {}) {
  const manifest = ClippingPublicationReviewManifestSchema.parse(manifestInput);
  const destination = reviewCopyDestination(manifest);
  if (!['publish_exact_youtube_preview', 'approve_exact_destinations']
    .includes(manifest.approval.action)) {
    throw new Error('Clipping preview registration requires a publication-ready exact review manifest.');
  }
  if (manifest.preview.account_key !== publicationProfile?.account_key) {
    throw new Error('Clipping preview account drifted from the exact review manifest.');
  }
  if (destination.platform === 'youtube_shorts'
      && destination.account_key !== manifest.preview.account_key) {
    throw new Error('Clipping preview destination account drifted from the review transport.');
  }
  if (manifest.preview.youtube_channel_id !== publicationProfile?.youtube?.channel_id) {
    throw new Error('Clipping preview YouTube channel drifted from the exact review manifest.');
  }
  if (renderFile?.sha256 !== manifest.media.render_sha256) {
    throw new Error('Rendered clip SHA-256 does not match the exact review manifest.');
  }

  const videoId = `clip-video-${manifest.media.render_sha256.slice(0, 24)}`;
  const publicationId = `clip-preview-${manifest.review_id.slice(-16)}`;
  const binding = {
    review_id: manifest.review_id,
    manifest_sha256: reviewManifestSha256,
    manifest_path: reviewManifestPath,
    campaign_id: manifest.campaign.id,
    campaign_revision_hash: manifest.campaign.revision_hash,
    benchmark_id: manifest.media.benchmark_id,
    benchmark_manifest_sha256: manifest.media.benchmark_manifest_sha256,
    render_sha256: manifest.media.render_sha256,
    render_plan_sha256: manifest.media.render_plan_sha256,
    destination_platforms: manifest.destinations.map((item) => item.platform),
    discord_thread_id: manifest.route.discord_thread_id,
  };

  return {
    videoRow: {
      id: videoId,
      channel_id: publicationProfile.id,
      title: destination.copy.title,
      niche: publicationProfile.niche,
      content_lane: publicationProfile.content_lane,
      template_key: 'dynamic-clipping-v1',
      status: 'completed',
      subjects: [],
      source_data: {
        schema: 'orion-clipping-video-source.v1',
        campaign_id: manifest.campaign.id,
        campaign_revision_hash: manifest.campaign.revision_hash,
        source_sha256: manifest.media.source_sha256,
        source_manifest_sha256: manifest.media.source_manifest_sha256,
        benchmark_id: manifest.media.benchmark_id,
      },
      score: {},
      scripts: {},
      selected_script: {},
      voice: {},
      captions: manifest.media.caption_correction,
      render: {
        output_path: manifest.media.render_path,
        output_file_name: basename(manifest.media.render_path),
        file_size_bytes: renderFile.sizeBytes,
        modified_at: renderFile.modifiedAt,
        sha256: renderFile.sha256,
        render_plan_sha256: manifest.media.render_plan_sha256,
        render_receipt_sha256: manifest.media.render_receipt_sha256,
        content_format: 'short_form',
        content_surface: 'youtube_shorts',
      },
      approvals: { workflow: [], publication: [] },
      affiliate_links: [],
      workflow: {
        schema: 'orion-clipping-preview-workflow.v1',
        state: 'preview_upload_intent',
        exact_review: binding,
      },
      archive: { render_results: [{ source_path: manifest.media.render_path, registered_at: registeredAt }] },
      cost: { currency: 'USD', estimated: 0, incurred: 0 },
      last_error: null,
      completed_at: renderFile.modifiedAt || registeredAt,
    },
    publicationRow: {
      id: publicationId,
      video_id: videoId,
      platform: 'youtube_shorts',
      account_key: manifest.preview.account_key,
      status: 'review',
      visibility: 'unlisted',
      title: destination.copy.title,
      description: destination.copy.caption,
      hashtags: destination.copy.tags,
      disclosure: destination.copy.disclosure,
      preview_url: null,
      public_url: null,
      external_id: null,
      scheduled_for: null,
      uploaded_at: null,
      published_at: null,
      metadata: {
        workflow_state: 'preview_upload_intent',
        content_format: 'short_form',
        content_surface: 'youtube_shorts',
        registration_source: 'clipping-exact-review',
        render_path: manifest.media.render_path,
        clipping_review: binding,
        preview_upload_intent: {
          recorded_at: registeredAt,
          retry_without_reconciliation: false,
        },
      },
    },
  };
}

export function isSameClippingPreview(existing, candidate) {
  if (!existing || !candidate) return false;
  const left = existing.metadata?.clipping_review || {};
  const right = candidate.metadata?.clipping_review || {};
  return existing.id === candidate.id
    && existing.video_id === candidate.video_id
    && left.review_id === right.review_id
    && left.manifest_sha256 === right.manifest_sha256
    && left.render_sha256 === right.render_sha256;
}
