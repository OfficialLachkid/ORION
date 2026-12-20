import { resolve } from 'node:path';
import { executeDueInstagramPublications } from '../../product-video-agent/scripts/publication/social/instagram/execute-due-publications.mjs';
import {
  INSTAGRAM_GRAPH_DELIVERY_PROVIDER,
  listConfiguredPlatformPublicationTargets,
  upsertAdditionalPlatformPublicationTargets,
} from '../../product-video-agent/src/social-publication-targets.mjs';
import { atomicWriteMediaJson, hashJson } from './media-artifacts.mjs';
import {
  MarketplaceSubmissionRequestSchema,
  createMarketplaceSubmissionRequestHash,
} from './marketplace-submission-contract.mjs';
import {
  ClippingPublishSubmitManifestSchema,
  buildClippingPublishSubmitCard,
  createClippingPublishSubmitManifestHash,
} from './publish-submit-review.mjs';

function normalize(value) {
  return String(value || '').trim();
}

function mergeMetadata(publication, patch) {
  return { ...(publication?.metadata || {}), ...patch };
}

function assertJobBinding(job, manifest) {
  const input = job.input_ref || {};
  const manifestSha256 = createClippingPublishSubmitManifestHash(manifest);
  if (input.approval_manifest_sha256 !== manifestSha256
      || input.campaign_id !== manifest.campaign.id
      || input.campaign_revision_hash !== manifest.campaign.revision_hash
      || input.publication_id !== manifest.preview.publication_id
      || input.publication_external_id !== manifest.preview.youtube_video_id
      || input.submission_request_sha256 !== manifest.destination_binding_sha256
      || input.form_fingerprint !== 'pending_after_destination_publication'
      || input.destination_platform !== 'instagram_reels') {
    throw new Error('Claimed Instagram Publish & Submit job does not match the exact approval manifest.');
  }
  return manifestSha256;
}

function instagramPermalinkIdentity(publicUrl) {
  const url = new URL(publicUrl);
  const match = url.pathname.match(/^\/reel\/([^/]+)\/?$/u);
  if (!match) throw new Error('Instagram readback did not return a canonical Reel permalink.');
  return match[1];
}

function exactInstagramSourceProfile(sourceProfile, target) {
  return {
    ...sourceProfile,
    metadata: {
      ...(sourceProfile.metadata || {}),
      publisher: {
        targets: [{
          platform: 'instagram_reels',
          account_key: target.accountKey,
          enabled: true,
          schedule_mode: 'immediate',
          delivery_provider: target.deliveryProvider,
          visibility: 'public',
          instagram: target.instagram,
        }],
      },
    },
  };
}

async function updateDiscord({ runtimeConfig, manifest, job, status, detail, editDiscord }) {
  const threadId = normalize(job.input_ref?.discord_thread_id || manifest.discord_thread_id);
  const messageId = normalize(job.input_ref?.discord_message_id);
  if (!threadId || !messageId) return;
  await editDiscord(
    runtimeConfig,
    threadId,
    messageId,
    buildClippingPublishSubmitCard({ manifest, status, detail }),
  );
}

export async function runInstagramPublishSubmitJob({
  job,
  manifest,
  config,
  runtimeConfig,
  publicationProfiles,
  projectRoot,
  campaignStore,
  publicationStore,
  artifactDirectory,
  resolveSubmissionAdapter,
  editDiscord,
  now = new Date(),
  dependencies = {},
} = {}) {
  const manifestSha256 = assertJobBinding(job, manifest);
  const campaign = await campaignStore.getCampaignRevision({
    campaignId: manifest.campaign.id,
    revisionHash: manifest.campaign.revision_hash,
  });
  if (!campaign || campaign.status !== 'accepted') {
    throw new Error('Instagram Publish & Submit references a campaign revision that is no longer accepted.');
  }
  const latest = await campaignStore.getLatestCampaignRevision({
    marketplaceKey: campaign.marketplace_key,
    externalCampaignId: campaign.external_campaign_id,
  });
  if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
    throw new Error('Instagram Publish & Submit references a stale campaign revision.');
  }

  const preview = await publicationStore.fetchPublicationById(manifest.preview.publication_id);
  const decision = preview?.metadata?.clipping_publish_submit_decision || {};
  if (!preview
      || preview.external_id !== manifest.preview.youtube_video_id
      || preview.account_key !== manifest.preview.account_key
      || preview.metadata?.clipping_publish_submit?.manifest_sha256 !== manifestSha256
      || decision.decision !== 'approved'
      || decision.approval_manifest_sha256 !== manifestSha256) {
    throw new Error('Instagram Publish & Submit is not bound to the exact approved preview.');
  }

  const sourceProfile = (publicationProfiles || []).find(
    (profile) => profile.account_key === manifest.preview.account_key,
  );
  if (!sourceProfile) throw new Error(`Missing preview publication profile: ${manifest.preview.account_key}`);
  const target = listConfiguredPlatformPublicationTargets(sourceProfile).find(
    (item) => item.platform === 'instagram_reels'
      && item.accountKey === manifest.destination.account_key,
  );
  if (!target?.enabled || target.deliveryProvider !== INSTAGRAM_GRAPH_DELIVERY_PROVIDER) {
    throw new Error(`Instagram destination ${manifest.destination.account_key} is not enabled for Graph API delivery.`);
  }
  const video = await publicationStore.fetchVideoById(preview.video_id);
  if (!video) throw new Error('Instagram Publish & Submit could not load the exact reviewed video row.');
  const approval = {
    approvedAt: decision.decided_at,
    approvedBy: decision.operator_name,
    approvedById: decision.operator_id,
    reviewTaskId: manifest.approval_id,
    instagramReels: [{
      accountKey: target.accountKey,
      instagramUserId: target.instagram?.user_id || target.instagram?.userId,
      creatorUsername: target.instagram?.expected_username || target.instagram?.expectedUsername,
      caption: manifest.destination.copy.caption,
      shareToFeed: target.instagram?.share_to_feed !== false,
    }],
  };
  const [planned] = await (dependencies.upsertTargets || upsertAdditionalPlatformPublicationTargets)({
    store: publicationStore,
    sourcePublication: preview,
    videoRow: video,
    sourceChannelProfile: exactInstagramSourceProfile(sourceProfile, target),
    approval,
    projectRoot,
    asOf: now.toISOString(),
  });
  if (!planned?.publication_id) throw new Error('Instagram destination publication was not durably created.');

  await (dependencies.executeInstagram || executeDueInstagramPublications)({
    'publication-id': planned.publication_id,
    'allow-instagram-live': true,
    'as-of': now.toISOString(),
  }, {
    runtimeConfig,
    publicationStore,
    ...(dependencies.publishInstagramReel
      ? { publishInstagramReel: dependencies.publishInstagramReel }
      : {}),
  });
  const instagram = await publicationStore.fetchPublicationById(planned.publication_id);
  const workflowState = normalize(instagram?.metadata?.workflow_state || instagram?.status).toLowerCase();
  if (workflowState !== 'published' || !instagram?.public_url || !instagram?.external_id) {
    if (['failed', 'blocked', 'approval_required', 'auth_required', 'reconciliation_required']
      .includes(workflowState)) {
      throw new Error(`Instagram publication entered ${workflowState || 'an invalid state'}.`);
    }
    const retryAt = new Date(now.getTime() + 30_000).toISOString();
    await campaignStore.deferClaimedJob({
      jobId: job.id,
      claimToken: job.claim_token,
      nextRetryAt: retryAt,
      receipt: {
        state: 'instagram_processing',
        instagram_publication_id: planned.publication_id,
        checked_at: now.toISOString(),
      },
      error: 'Instagram is still processing the exact Reel.',
    });
    await updateDiscord({
      runtimeConfig,
      manifest,
      job,
      status: 'instagram_processing',
      detail: 'Instagram accepted the exact render and is still processing it. ORION will resume from the durable publication receipt.',
      editDiscord,
    });
    return { status: 'deferred', workflow_state: 'instagram_processing', retry_at: retryAt };
  }

  const marketplace = config.marketplaces.find((item) => item.key === manifest.marketplace_key);
  if (!marketplace) throw new Error(`Unknown clipping marketplace: ${manifest.marketplace_key}`);
  const request = MarketplaceSubmissionRequestSchema.parse({
    schema: 'orion-marketplace-submission-request.v1',
    marketplace_key: manifest.marketplace_key,
    marketplace_permission_revision: manifest.marketplace_permission_revision,
    campaign: manifest.campaign,
    destination: {
      platform: manifest.destination.platform,
      account_key: manifest.destination.account_key,
    },
    publication: {
      id: instagram.id,
      external_id: instagram.external_id,
      url_identity: instagramPermalinkIdentity(instagram.public_url),
      public_url: instagram.public_url,
      channel_id: normalize(target.instagram?.user_id || target.instagram?.userId),
      render_sha256: manifest.preview.render_sha256,
      review_manifest_sha256: manifest.review_manifest_sha256,
    },
  });
  const adapter = resolveSubmissionAdapter(marketplace.key);
  const preflight = await adapter.preflight({
    marketplace,
    request,
    expectedRevision: manifest.marketplace_permission_revision,
    env: runtimeConfig.env,
    asOf: now,
    cwd: projectRoot,
  });
  if (preflight.status !== 'ready' || !preflight.form_fingerprint) {
    throw new Error(`Instagram is public but marketplace submission preflight is blocked: ${preflight.reason}.`);
  }
  const exactExecutionManifest = ClippingPublishSubmitManifestSchema.parse({
    schema: 'orion-clipping-publish-submit-review.v1',
    approval_id: manifest.approval_id,
    review_id: manifest.review_id,
    review_manifest_sha256: manifest.review_manifest_sha256,
    campaign_title: manifest.campaign_title,
    discord_thread_id: manifest.discord_thread_id,
    submission_request: request,
    submission_preflight: preflight,
    ...(manifest.preview.delete_after_verified_external_submission
      ? {
        review_transport_cleanup: {
          enabled: true,
          trigger: 'after_destination_publication_and_submission_verified',
          platform: 'youtube_unlisted',
          publication_id: manifest.preview.publication_id,
          account_key: manifest.preview.account_key,
          youtube_video_id: manifest.preview.youtube_video_id,
          preview_url: manifest.preview.preview_url,
        },
      }
      : {}),
    created_at: now.toISOString(),
  });
  const executionPath = resolve(artifactDirectory, 'instagram-submission-execution.json');
  await atomicWriteMediaJson(executionPath, exactExecutionManifest);
  const executionSha256 = createClippingPublishSubmitManifestHash(exactExecutionManifest);
  const submissionJob = await campaignStore.enqueueMarketplaceSubmission({
    campaignId: manifest.campaign.id,
    campaignRevisionHash: manifest.campaign.revision_hash,
    publicationId: instagram.id,
    publicationExternalId: instagram.external_id,
    submissionRequestSha256: createMarketplaceSubmissionRequestHash(request),
    formFingerprint: preflight.form_fingerprint,
    approvalManifestPath: executionPath,
    approvalManifestSha256: executionSha256,
    discordThreadId: manifest.discord_thread_id,
    discordMessageId: job.input_ref?.discord_message_id,
    parentJobId: job.id,
  });
  if (!submissionJob?.id) throw new Error('Instagram publication succeeded but exact submission enqueue failed.');
  await publicationStore.updatePublication(instagram.id, {
    metadata: mergeMetadata(instagram, {
      clipping_publish_submit: {
        manifest_path: executionPath,
        manifest_sha256: executionSha256,
        request_sha256: preflight.request_sha256,
        form_fingerprint: preflight.form_fingerprint,
        parent_approval_manifest_sha256: manifestSha256,
      },
      clipping_publish_submit_decision: decision,
      workflow_state: 'published_submission_queued',
    }),
  });
  await campaignStore.completeClaimedJob({
    jobId: job.id,
    claimToken: job.claim_token,
    outputRef: {
      instagram_publication_id: instagram.id,
      instagram_public_url: instagram.public_url,
      submission_job_id: submissionJob.id,
    },
    receipt: {
      state: 'instagram_published_submission_queued',
      public_url_sha256: hashJson(instagram.public_url),
      completed_at: now.toISOString(),
    },
  });
  await updateDiscord({
    runtimeConfig,
    manifest,
    job,
    status: 'instagram_published_submission_queued',
    detail: 'Instagram publication was read back successfully. The exact public URL is queued for immediate marketplace submission.',
    editDiscord,
  });
  return {
    status: 'completed',
    workflow_state: 'instagram_published_submission_queued',
    instagram_publication_id: instagram.id,
    submission_job_id: submissionJob.id,
  };
}
