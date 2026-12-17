import { access, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SupabasePublicationStore } from '../../product-video-agent/src/publication-store.mjs';
import {
  fetchYoutubeVideoStatus,
  loadYoutubeClientCredentials,
  uploadYoutubePreviewVideo,
} from '../../product-video-agent/src/youtube-publication-executor.mjs';
import {
  INSTAGRAM_GRAPH_DELIVERY_PROVIDER,
  listConfiguredPlatformPublicationTargets,
} from '../../product-video-agent/src/social-publication-targets.mjs';
import {
  editDiscordChannelMessage,
  sendDiscordChannelMessage,
} from '../../../scripts/lib/discord-post.mjs';
import {
  removePersistedPendingTask,
  upsertPersistedPendingTask,
} from '../../discord-bot/src/pending-task-store.mjs';
import { inspectClippingWorkspace } from './source-workspace.mjs';
import {
  atomicWriteMediaJson,
  hashJson,
  hashMediaFile,
} from './media-artifacts.mjs';
import {
  ClippingPublicationReviewManifestSchema,
  createClippingPublicationReviewHash,
} from './publication-review.mjs';
import {
  createClippingPreviewRegistration,
  isSameClippingPreview,
} from './preview-registration.mjs';
import { buildClippingPreviewReview } from './preview-review-card.mjs';
import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { resolveMarketplaceSubmissionAdapter } from './marketplace-submission-registry.mjs';
import {
  buildClippingMarketplaceSubmissionRequest,
  createClippingDestinationPublishSubmitManifest,
  createClippingPublishSubmitManifest,
  createClippingPublishSubmitManifestHash,
} from './publish-submit-review.mjs';
import {
  assertRealFileInside,
  ensureRealDirectoryInside,
} from './media-path-safety.mjs';

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function mergeMetadata(publication, patch) {
  return { ...(publication?.metadata || {}), ...patch };
}

function defaultPublicationStore(runtimeConfig) {
  return new SupabasePublicationStore({
    supabaseUrl: runtimeConfig.env.SUPABASE_URL,
    apiKey: runtimeConfig.env.SUPABASE_SECRET_KEY || runtimeConfig.env.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: runtimeConfig.runtimePaths?.logsDir,
    telemetryService: 'clipping-preview-review',
  });
}

async function loadUploadReceipt(path, expected) {
  if (!await fileExists(path)) return null;
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  if (receipt.schema !== 'orion-clipping-youtube-preview-receipt.v1'
      || receipt.review_id !== expected.reviewId
      || receipt.review_manifest_sha256 !== expected.reviewManifestSha256
      || receipt.render_sha256 !== expected.renderSha256
      || !receipt.youtube_video_id) {
    throw new Error('Existing YouTube preview receipt does not match the exact clipping review.');
  }
  return receipt;
}

function assertYoutubeReadback(readback, manifest, publication) {
  if (!readback?.found) throw new Error('YouTube preview readback could not find the uploaded video.');
  if (readback.externalId !== publication.external_id) {
    throw new Error('YouTube preview readback returned a different video id.');
  }
  if (readback.privacyStatus !== 'unlisted') {
    throw new Error(`YouTube preview readback visibility is ${readback.privacyStatus || 'unknown'}, not unlisted.`);
  }
  if (readback.channelId && readback.channelId !== manifest.preview.youtube_channel_id) {
    throw new Error('YouTube preview readback returned a different channel id.');
  }
  if (readback.title !== publication.title) {
    throw new Error('YouTube preview readback title does not match the exact publication copy.');
  }
}

async function postOrEditReview({ runtimeConfig, publication, manifest, payload, dependencies }) {
  const threadId = manifest.route.discord_thread_id;
  const messageId = String(publication?.metadata?.review_message_id || '').trim();
  if (messageId) {
    const edited = await dependencies.editDiscord(runtimeConfig, threadId, messageId, payload);
    if (edited?.posted) return { ...edited, messageId };
  }
  return dependencies.sendDiscord(runtimeConfig, threadId, payload);
}

export async function publishClippingPreviewReview({
  manifest: manifestInput,
  reviewManifestPath,
  config,
  publicationProfile,
  runtimeConfig,
  projectRoot = process.cwd(),
  publicationStore = null,
  configPath = '',
  channelsPath = '',
  now = new Date(),
  workspaceOptions = {},
  dependencies = {},
} = {}) {
  const manifest = ClippingPublicationReviewManifestSchema.parse(manifestInput);
  if (manifest.status !== 'review_ready'
      || !['publish_exact_youtube_preview', 'approve_exact_destinations']
        .includes(manifest.approval.action)
      || manifest.preview_blockers.length > 0
      || manifest.approval.publication_blockers.length > 0) {
    throw new Error('Only an unblocked exact clipping review may upload a YouTube preview.');
  }
  if (!runtimeConfig?.env?.DISCORD_BOT_TOKEN) throw new Error('Clipping preview review requires DISCORD_BOT_TOKEN.');
  const refreshToken = runtimeConfig.env[manifest.preview.credential_env] || '';
  if (!refreshToken) throw new Error(`Missing refresh token env value: ${manifest.preview.credential_env}`);

  const workspace = inspectClippingWorkspace(config, workspaceOptions);
  if (!workspace.ready) throw new Error(`Clipping workspace is unavailable: ${workspace.reason}.`);
  await assertRealFileInside(workspace.paths.renders, manifest.media.render_path, 'Clipping preview render');
  const renderStats = await stat(manifest.media.render_path);
  if (!renderStats.isFile()) throw new Error('Clipping preview render is not a regular file.');
  const renderSha256 = await hashMediaFile(manifest.media.render_path);
  const reviewManifestSha256 = createClippingPublicationReviewHash(manifest);
  const artifactDirectory = resolve(
    workspace.paths.manifests,
    manifest.campaign.id,
    manifest.review_id,
  );
  const intentPath = resolve(artifactDirectory, 'youtube-preview-intent.json');
  const receiptPath = resolve(artifactDirectory, 'youtube-preview-receipt.json');
  const failurePath = resolve(artifactDirectory, 'youtube-preview-uncertain.json');
  await ensureRealDirectoryInside(workspace.paths.manifests, artifactDirectory, 'Preview receipt directory');
  const registration = createClippingPreviewRegistration({
    manifest,
    publicationProfile,
    renderFile: {
      sha256: renderSha256,
      sizeBytes: renderStats.size,
      modifiedAt: renderStats.mtime.toISOString(),
    },
    reviewManifestPath,
    reviewManifestSha256,
    registeredAt: now.toISOString(),
  });
  const store = publicationStore || defaultPublicationStore(runtimeConfig);
  const deps = {
    loadCredentials: loadYoutubeClientCredentials,
    uploadYoutube: uploadYoutubePreviewVideo,
    fetchYoutube: fetchYoutubeVideoStatus,
    sendDiscord: sendDiscordChannelMessage,
    editDiscord: editDiscordChannelMessage,
    persistPendingTask: upsertPersistedPendingTask,
    removePendingTask: removePersistedPendingTask,
    resolveSubmissionAdapter: resolveMarketplaceSubmissionAdapter,
    ...dependencies,
  };

  const existing = await store.fetchPublicationById(registration.publicationRow.id);
  if (existing && !isSameClippingPreview(existing, registration.publicationRow)) {
    throw new Error('Stable clipping preview id already belongs to a different exact review.');
  }
  if (existing && !existing.external_id && await fileExists(intentPath) && !await fileExists(receiptPath)) {
    throw new Error('A prior YouTube preview upload has no success receipt. Reconcile it manually before retrying.');
  }
  if (existing?.external_id && !await fileExists(receiptPath)) {
    throw new Error('Existing YouTube preview has no immutable local upload receipt. Reconcile it manually.');
  }

  await atomicWriteMediaJson(intentPath, {
    schema: 'orion-clipping-youtube-preview-intent.v1',
    review_id: manifest.review_id,
    review_manifest_sha256: reviewManifestSha256,
    publication_id: registration.publicationRow.id,
    render_sha256: manifest.media.render_sha256,
    youtube_channel_id: manifest.preview.youtube_channel_id,
    visibility: 'unlisted',
    retry_without_reconciliation: false,
    recorded_at: now.toISOString(),
  });

  await store.upsertChannelProfile(publicationProfile);
  const video = await store.upsertVideo(registration.videoRow) || registration.videoRow;
  let publication = existing || await store.upsertPublication(registration.publicationRow)
    || registration.publicationRow;
  let receipt = await loadUploadReceipt(receiptPath, {
    reviewId: manifest.review_id,
    reviewManifestSha256,
    renderSha256: manifest.media.render_sha256,
  });

  if (!publication.external_id && receipt) {
    publication = await store.updatePublication(publication.id, {
      external_id: receipt.youtube_video_id,
      preview_url: receipt.preview_url,
      visibility: 'unlisted',
      uploaded_at: receipt.uploaded_at,
      metadata: mergeMetadata(publication, {
        workflow_state: 'preview_uploaded',
        youtube_preview_upload: receipt,
      }),
    }) || publication;
  }

  if (!publication.external_id) {
    let uploaded;
    try {
      const clientConfig = await deps.loadCredentials(
        publicationProfile.youtube.oauth_client_secret_path,
        projectRoot,
      );
      uploaded = await deps.uploadYoutube({
        publication,
        videoRow: video,
        channelProfile: publicationProfile,
        clientConfig,
        refreshToken,
      });
      receipt = {
        schema: 'orion-clipping-youtube-preview-receipt.v1',
        review_id: manifest.review_id,
        review_manifest_sha256: reviewManifestSha256,
        publication_id: publication.id,
        render_sha256: manifest.media.render_sha256,
        youtube_channel_id: manifest.preview.youtube_channel_id,
        youtube_video_id: uploaded.externalId,
        preview_url: uploaded.previewUrl,
        visibility: 'unlisted',
        uploaded_at: uploaded.uploadedAt,
        response_sha256: hashJson(uploaded.payload || {}),
      };
      await atomicWriteMediaJson(receiptPath, receipt);
    } catch (error) {
      await atomicWriteMediaJson(failurePath, {
        schema: 'orion-clipping-youtube-preview-uncertain.v1',
        review_id: manifest.review_id,
        review_manifest_sha256: reviewManifestSha256,
        publication_id: publication.id,
        render_sha256: manifest.media.render_sha256,
        state: 'upload_outcome_uncertain',
        retry_without_reconciliation: false,
        error: String(error?.message || error).slice(0, 1200),
        recorded_at: new Date().toISOString(),
      });
      await store.updatePublication(publication.id, {
        status: 'review',
        metadata: mergeMetadata(publication, {
          workflow_state: 'preview_upload_uncertain',
          preview_upload_error: String(error?.message || error).slice(0, 1200),
          preview_upload_uncertain_at: new Date().toISOString(),
        }),
      });
      throw error;
    }
    publication = await store.updatePublication(publication.id, {
      external_id: receipt.youtube_video_id,
      preview_url: receipt.preview_url,
      visibility: 'unlisted',
      uploaded_at: receipt.uploaded_at,
      metadata: mergeMetadata(publication, {
        workflow_state: 'preview_uploaded',
        youtube_preview_upload: receipt,
      }),
    }) || { ...publication, external_id: receipt.youtube_video_id, preview_url: receipt.preview_url };
  }

  const clientConfig = await deps.loadCredentials(
    publicationProfile.youtube.oauth_client_secret_path,
    projectRoot,
  );
  const readback = await deps.fetchYoutube({
    externalId: publication.external_id,
    clientConfig,
    refreshToken,
  });
  assertYoutubeReadback(readback, manifest, publication);
  publication = await store.updatePublication(publication.id, {
    status: 'review',
    visibility: readback.privacyStatus,
    preview_url: readback.publicUrl || publication.preview_url,
    metadata: mergeMetadata(publication, {
      workflow_state: 'preview_ready',
      youtube_preview_readback: {
        verified_at: new Date().toISOString(),
        youtube_video_id: readback.externalId,
        channel_id: readback.channelId || manifest.preview.youtube_channel_id,
        privacy_status: readback.privacyStatus,
        title: readback.title,
      },
    }),
  }) || publication;

  let publishSubmit = null;
  const marketplace = config.marketplaces?.find(
    (item) => item.key === manifest.campaign.marketplace_key,
  );
  const youtubeDestination = manifest.destinations.find(
    (item) => item.platform === 'youtube_shorts',
  );
  if (marketplace && youtubeDestination && manifest.campaign.source_url) {
    try {
      const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
      const submissionRequest = buildClippingMarketplaceSubmissionRequest({
        reviewManifest: manifest,
        publication,
        marketplacePermissionRevision: permissionRevision,
      });
      const adapter = deps.resolveSubmissionAdapter(marketplace.key);
      const submissionPreflight = await adapter.preflight({
        marketplace,
        request: submissionRequest,
        expectedRevision: permissionRevision,
        env: runtimeConfig.env,
        asOf: now,
        cwd: projectRoot,
      });
      if (submissionPreflight.status === 'ready') {
        const approvalManifest = createClippingPublishSubmitManifest({
          reviewManifest: manifest,
          submissionRequest,
          submissionPreflight,
          now,
        });
        const approvalManifestPath = resolve(artifactDirectory, 'publish-submit-approval.json');
        await atomicWriteMediaJson(approvalManifestPath, approvalManifest);
        const approvalManifestSha256 = createClippingPublishSubmitManifestHash(approvalManifest);
        publication = await store.updatePublication(publication.id, {
          metadata: mergeMetadata(publication, {
            clipping_publish_submit: {
              manifest_path: approvalManifestPath,
              manifest_sha256: approvalManifestSha256,
              request_sha256: submissionPreflight.request_sha256,
              form_fingerprint: submissionPreflight.form_fingerprint,
              preflight_checked_at: submissionPreflight.checked_at,
            },
          }),
        }) || publication;
        publishSubmit = {
          manifest: approvalManifest,
          manifestPath: approvalManifestPath,
          configPath,
          channelsPath,
        };
      } else {
        publication = await store.updatePublication(publication.id, {
          metadata: mergeMetadata(publication, {
            publish_submit_preflight_blocked: {
              reason: submissionPreflight.reason,
              checked_at: submissionPreflight.checked_at,
            },
          }),
        }) || publication;
      }
    } catch (error) {
      publication = await store.updatePublication(publication.id, {
        metadata: mergeMetadata(publication, {
          publish_submit_preflight_blocked: {
            reason: `preflight_error: ${String(error?.message || error).slice(0, 900)}`,
            checked_at: now.toISOString(),
          },
        }),
      }) || publication;
    }
  } else if (marketplace && manifest.campaign.source_url) {
    const instagramDestinations = manifest.destinations.filter(
      (item) => item.platform === 'instagram_reels',
    );
    if (manifest.destinations.length === 1 && instagramDestinations.length === 1) {
      const destination = instagramDestinations[0];
      const target = listConfiguredPlatformPublicationTargets(publicationProfile).find(
        (item) => item.platform === 'instagram_reels'
          && item.accountKey === destination.account_key,
      );
      if (target?.enabled && target.deliveryProvider === INSTAGRAM_GRAPH_DELIVERY_PROVIDER) {
        try {
          const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
          const approvalManifest = createClippingDestinationPublishSubmitManifest({
            reviewManifest: manifest,
            publication,
            marketplacePermissionRevision: permissionRevision,
            now,
          });
          const approvalManifestPath = resolve(artifactDirectory, 'publish-submit-approval.json');
          await atomicWriteMediaJson(approvalManifestPath, approvalManifest);
          const approvalManifestSha256 = createClippingPublishSubmitManifestHash(approvalManifest);
          publication = await store.updatePublication(publication.id, {
            metadata: mergeMetadata(publication, {
              clipping_publish_submit: {
                manifest_path: approvalManifestPath,
                manifest_sha256: approvalManifestSha256,
                request_sha256: approvalManifest.destination_binding_sha256,
                form_fingerprint: 'pending_after_destination_publication',
                preflight_checked_at: '',
              },
            }),
          }) || publication;
          publishSubmit = {
            manifest: approvalManifest,
            manifestPath: approvalManifestPath,
            configPath,
            channelsPath,
          };
        } catch (error) {
          publication = await store.updatePublication(publication.id, {
            metadata: mergeMetadata(publication, {
              publish_submit_preflight_blocked: {
                reason: `instagram_approval_error: ${String(error?.message || error).slice(0, 900)}`,
                checked_at: now.toISOString(),
              },
            }),
          }) || publication;
        }
      } else {
        publication = await store.updatePublication(publication.id, {
          metadata: mergeMetadata(publication, {
            publish_submit_preflight_blocked: {
              reason: 'instagram_destination_target_not_enabled',
              checked_at: now.toISOString(),
            },
          }),
        }) || publication;
      }
    }
  }

  const receiptSha256 = await hashMediaFile(receiptPath);
  let review = buildClippingPreviewReview({
    manifest,
    publication,
    video,
    uploadReceiptPath: receiptPath,
    uploadReceiptSha256: receiptSha256,
    discordMessageId: publication.metadata?.review_message_id || '',
    submittedAt: now.toISOString(),
    publishSubmit,
  });
  deps.persistPendingTask(runtimeConfig, review.task);
  const posted = await postOrEditReview({
    runtimeConfig,
    publication,
    manifest,
    payload: review.payload,
    dependencies: deps,
  });
  if (!posted?.posted || !posted.messageId) {
    deps.removePendingTask(runtimeConfig, review.task.task_id);
    const discordError = String(
      posted?.error || posted?.reason || 'unknown Discord error',
    ).slice(0, 1200);
    await store.updatePublication(publication.id, {
      metadata: mergeMetadata(publication, {
        workflow_state: 'preview_ready_discord_failed',
        review_post_error: discordError,
      }),
    });
    throw new Error(`Could not post clipping preview review card: ${discordError}`);
  }

  review = buildClippingPreviewReview({
    manifest,
    publication,
    video,
    uploadReceiptPath: receiptPath,
    uploadReceiptSha256: receiptSha256,
    discordMessageId: posted.messageId,
    submittedAt: now.toISOString(),
    publishSubmit,
  });
  deps.persistPendingTask(runtimeConfig, review.task);
  publication = await store.updatePublication(publication.id, {
    metadata: mergeMetadata(publication, {
      workflow_state: 'preview_ready',
      review_task_id: review.task.task_id,
      review_thread_id: manifest.route.discord_thread_id,
      review_message_id: posted.messageId,
      review_requested_at: now.toISOString(),
    }),
  }) || publication;

  return {
    schema: 'orion-clipping-preview-review-result.v1',
    status: publishSubmit ? 'awaiting_publish_submit_approval' : 'preview_ready',
    review_id: manifest.review_id,
    review_manifest_sha256: reviewManifestSha256,
    publication_id: publication.id,
    video_id: video.id,
    youtube_video_id: publication.external_id,
    preview_url: publication.preview_url,
    visibility: publication.visibility,
    discord_thread_id: manifest.route.discord_thread_id,
    discord_message_id: posted.messageId,
    task_id: review.task.task_id,
    upload_receipt_path: receiptPath,
    upload_receipt_sha256: receiptSha256,
  };
}
