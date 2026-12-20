import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { editDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';
import {
  deleteYoutubeVideo,
  fetchYoutubeVideoStatus,
  loadYoutubeClientCredentials,
  publishYoutubeVideoNow,
} from '../../product-video-agent/src/youtube-publication-executor.mjs';
import {
  findPublicationChannelProfile,
} from '../../product-video-agent/src/publication-channels.mjs';
import { SupabasePublicationStore } from '../../product-video-agent/src/publication-store.mjs';
import { createMarketplacePermissionRevision } from './automation-policy.mjs';
import { ClippingCampaignStore } from './campaign-store.mjs';
import { atomicWriteMediaJson } from './media-artifacts.mjs';
import { assertMarketplaceDestinationUrl } from './marketplace-submission-contract.mjs';
import { resolveMarketplaceSubmissionAdapter } from './marketplace-submission-registry.mjs';
import { assertRealFileInside } from './media-path-safety.mjs';
import {
  ClippingPublishSubmitApprovalManifestSchema,
  buildClippingPublishSubmitCard,
  createClippingPublishSubmitManifestHash,
} from './publish-submit-review.mjs';
import { runInstagramPublishSubmitJob } from './instagram-publish-submit-worker.mjs';
import { inspectClippingWorkspace } from './source-workspace.mjs';
import { cleanupYoutubeReviewTransportAfterSubmission } from './youtube-review-cleanup.mjs';

const JOB_TYPE = 'publish_and_submit_clip';

function safeError(error) {
  return String(error?.message || error || 'Unknown clipping Publish & Submit failure.').slice(0, 1200);
}

function mergeMetadata(publication, patch) {
  return { ...(publication?.metadata || {}), ...patch };
}

function verifiedSubmissionReceipt(publication, manifestSha256) {
  const receipt = publication?.metadata?.clipping_marketplace_submission;
  return receipt?.schema === 'orion-clipping-marketplace-submission-receipt.v1'
    && receipt.approval_manifest_sha256 === manifestSha256
    && receipt.status === 'submitted_and_verified'
    ? receipt
    : null;
}

function defaultPublicationStore(runtimeConfig) {
  return new SupabasePublicationStore({
    supabaseUrl: runtimeConfig?.env?.SUPABASE_URL,
    apiKey: runtimeConfig?.env?.SUPABASE_SECRET_KEY || runtimeConfig?.env?.SUPABASE_PUBLISHABLE_KEY,
    egressLedgerDir: runtimeConfig?.runtimePaths?.logsDir,
    telemetryService: 'clipping-publish-submit-worker',
  });
}

function assertJobBinding(job, manifest) {
  const input = job.input_ref || {};
  const request = manifest.submission_request;
  const manifestSha256 = createClippingPublishSubmitManifestHash(manifest);
  if (input.approval_manifest_sha256 !== manifestSha256
      || input.campaign_id !== request.campaign.id
      || input.campaign_revision_hash !== request.campaign.revision_hash
      || input.publication_id !== request.publication.id
      || input.publication_external_id !== request.publication.external_id
      || input.submission_request_sha256 !== manifest.submission_preflight.request_sha256
      || input.form_fingerprint !== manifest.submission_preflight.form_fingerprint) {
    throw new Error('Claimed Publish & Submit job does not match the exact approval manifest.');
  }
  return manifestSha256;
}

function assertPublicReadback(readback, manifest) {
  const request = manifest.submission_request;
  if (!readback?.found || readback.externalId !== request.publication.external_id) {
    throw new Error('YouTube publication readback could not verify the exact video.');
  }
  if (readback.privacyStatus !== 'public') {
    throw new Error(`YouTube publication readback is ${readback.privacyStatus || 'unknown'}, not public.`);
  }
  if (readback.channelId && request.publication.channel_id
      && readback.channelId !== request.publication.channel_id) {
    throw new Error('YouTube publication readback returned a different channel.');
  }
  assertMarketplaceDestinationUrl({
    platform: request.destination.platform,
    publicUrl: request.publication.public_url,
    externalId: request.publication.external_id,
  });
}

async function updateDiscordState({
  runtimeConfig,
  manifest,
  job,
  status,
  detail,
  editDiscord,
}) {
  const threadId = String(job.input_ref?.discord_thread_id || manifest.discord_thread_id || '').trim();
  const messageId = String(job.input_ref?.discord_message_id || '').trim();
  if (!threadId || !messageId) return 'Discord message binding is missing.';
  try {
    const result = await editDiscord(
      runtimeConfig,
      threadId,
      messageId,
      buildClippingPublishSubmitCard({ manifest, status, detail }),
    );
    if (!result?.posted) return String(result?.error || result?.reason || 'Discord update failed.');
    return '';
  } catch (error) {
    return safeError(error);
  }
}

export async function runClippingPublishSubmitWorkerOnce({
  config,
  runtimeConfig,
  publicationProfiles,
  projectRoot = process.cwd(),
  store = null,
  publicationStore = null,
  workerId = `clipping-publish-submit-${process.pid}`,
  now = new Date(),
  workspaceOptions = {},
  dependencies = {},
} = {}) {
  const campaignStore = store || ClippingCampaignStore.fromEnv(runtimeConfig?.env);
  const [job] = await campaignStore.claimClippingJobsByType({
    workerId,
    jobTypes: [JOB_TYPE, 'submit_published_clip'],
    limit: 1,
    leaseSeconds: 900,
  });
  if (!job) return { status: 'idle', job_type: JOB_TYPE };

  const publications = publicationStore || defaultPublicationStore(runtimeConfig);
  const deps = {
    loadCredentials: loadYoutubeClientCredentials,
    fetchYoutube: fetchYoutubeVideoStatus,
    publishYoutube: publishYoutubeVideoNow,
    deleteYoutube: deleteYoutubeVideo,
    cleanupReviewTransport: cleanupYoutubeReviewTransportAfterSubmission,
    resolveSubmissionAdapter: resolveMarketplaceSubmissionAdapter,
    editDiscord: editDiscordChannelMessage,
    ...dependencies,
  };
  let manifest = null;
  let publication = null;
  let artifactDirectory = '';
  let youtubeWasPublic = false;
  let youtubeMutationAttempted = false;
  try {
    const workspace = inspectClippingWorkspace(config, workspaceOptions);
    if (!workspace.ready) throw new Error(`Clipping workspace is unavailable: ${workspace.reason}.`);
    const manifestPath = String(job.input_ref?.approval_manifest_path || '').trim();
    if (!manifestPath) throw new Error('Publish & Submit job has no approval manifest path.');
    await assertRealFileInside(workspace.paths.manifests, manifestPath, 'Publish & Submit approval manifest');
    manifest = ClippingPublishSubmitApprovalManifestSchema.parse(
      JSON.parse(await readFile(manifestPath, 'utf8')),
    );
    artifactDirectory = dirname(resolve(manifestPath));
    if (manifest.schema === 'orion-clipping-destination-publish-submit-review.v1') {
      return await runInstagramPublishSubmitJob({
        job,
        manifest,
        config,
        runtimeConfig,
        publicationProfiles,
        projectRoot,
        campaignStore,
        publicationStore: publications,
        artifactDirectory,
        resolveSubmissionAdapter: deps.resolveSubmissionAdapter,
        editDiscord: deps.editDiscord,
        now,
        dependencies,
      });
    }
    const manifestSha256 = assertJobBinding(job, manifest);
    const request = manifest.submission_request;

    const campaign = await campaignStore.getCampaignRevision({
      campaignId: request.campaign.id,
      revisionHash: request.campaign.revision_hash,
    });
    if (!campaign || campaign.status !== 'accepted') {
      throw new Error('Publish & Submit job references a campaign revision that is no longer accepted.');
    }
    const latest = await campaignStore.getLatestCampaignRevision({
      marketplaceKey: campaign.marketplace_key,
      externalCampaignId: campaign.external_campaign_id,
    });
    if (!latest || latest.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
      throw new Error('Publish & Submit job references a stale campaign revision.');
    }

    publication = await publications.fetchPublicationById(request.publication.id);
    const decision = publication?.metadata?.clipping_publish_submit_decision || {};
    const execution = publication?.metadata?.clipping_publish_submit || {};
    const decisionMatchesManifest = job.job_type === 'submit_published_clip'
      ? Boolean(execution.parent_approval_manifest_sha256)
        && execution.parent_approval_manifest_sha256 === decision.approval_manifest_sha256
      : decision.approval_manifest_sha256 === manifestSha256;
    if (!publication
        || publication.external_id !== request.publication.external_id
        || execution.manifest_sha256 !== manifestSha256
        || decision.decision !== 'approved'
        || !decisionMatchesManifest) {
      throw new Error('Publish & Submit job is not bound to the exact approved publication.');
    }

    if (job.job_type === 'submit_published_clip') {
      assertMarketplaceDestinationUrl({
        platform: request.destination.platform,
        publicUrl: request.publication.public_url,
        externalId: request.publication.external_id,
        urlIdentity: request.publication.url_identity,
      });
      let submissionReceipt = verifiedSubmissionReceipt(publication, manifestSha256);
      if (!submissionReceipt) {
        const marketplace = config.marketplaces.find((item) => item.key === request.marketplace_key);
        if (!marketplace) throw new Error(`Unknown clipping marketplace: ${request.marketplace_key}`);
        const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
        const adapter = deps.resolveSubmissionAdapter(marketplace.key);
        const submission = await adapter.execute({
          marketplace,
          request,
          preflight: manifest.submission_preflight,
          expectedRevision: permissionRevision,
          intent: job,
          env: runtimeConfig?.env,
          asOf: now,
          cwd: projectRoot,
        });
        if (submission.status !== 'submitted_and_verified') {
          const state = submission.submit_attempted
            ? 'marketplace_submission_uncertain'
            : 'marketplace_submission_blocked';
          const failureReceipt = {
            schema: 'orion-clipping-marketplace-submission-review.v1',
            approval_manifest_sha256: manifestSha256,
            state,
            submission,
            retry_without_reconciliation: false,
            recorded_at: now.toISOString(),
          };
          await atomicWriteMediaJson(
            resolve(artifactDirectory, 'publish-submit-marketplace-review.json'),
            failureReceipt,
          );
          publication = await publications.updatePublication(publication.id, {
            status: 'published',
            metadata: mergeMetadata(publication, {
              workflow_state: state,
              clipping_marketplace_submission: failureReceipt,
            }),
          }) || publication;
          await campaignStore.markClaimedJobForReview({
            jobId: job.id,
            claimToken: job.claim_token,
            receipt: failureReceipt,
            error: `Marketplace submission ended in ${submission.status}; automatic retry is disabled.`,
          });
          await updateDiscordState({
            runtimeConfig,
            manifest,
            job,
            status: state,
            detail: `Instagram is public, but marketplace submission ended in ${submission.status}. Manual reconciliation is required.`,
            editDiscord: deps.editDiscord,
          });
          return { status: 'review', job_id: job.id, workflow_state: state };
        }
        submissionReceipt = {
          schema: 'orion-clipping-marketplace-submission-receipt.v1',
          approval_manifest_sha256: manifestSha256,
          ...submission,
        };
        await atomicWriteMediaJson(
          resolve(artifactDirectory, 'publish-submit-marketplace-receipt.json'),
          submissionReceipt,
        );
        publication = await publications.updatePublication(publication.id, {
          status: 'published',
          visibility: 'public',
          public_url: request.publication.public_url,
          metadata: mergeMetadata(publication, {
            workflow_state: 'published_and_submitted_cleanup_pending',
            clipping_marketplace_submission: submissionReceipt,
          }),
        }) || publication;
      }

      let cleanupReceipt = null;
      if (manifest.review_transport_cleanup?.enabled) {
        try {
          const cleanup = await deps.cleanupReviewTransport({
            cleanup: manifest.review_transport_cleanup,
            runtimeConfig,
            publicationProfiles,
            projectRoot,
            publicationStore: publications,
            now,
            dependencies: {
              loadCredentials: deps.loadCredentials,
              fetchYoutube: deps.fetchYoutube,
              deleteYoutube: deps.deleteYoutube,
            },
          });
          cleanupReceipt = cleanup.receipt || cleanup;
          await atomicWriteMediaJson(
            resolve(artifactDirectory, 'publish-submit-review-transport-cleanup.json'),
            cleanupReceipt,
          );
        } catch (error) {
          const failureReceipt = {
            schema: 'orion-clipping-review-transport-cleanup-review.v1',
            approval_manifest_sha256: manifestSha256,
            state: 'review_transport_cleanup_review',
            marketplace_submission: submissionReceipt,
            cleanup: error?.receipt || {},
            error: safeError(error),
            retry_without_reconciliation: false,
            recorded_at: now.toISOString(),
          };
          await atomicWriteMediaJson(
            resolve(artifactDirectory, 'publish-submit-review-transport-cleanup-review.json'),
            failureReceipt,
          );
          publication = await publications.updatePublication(publication.id, {
            status: 'published',
            metadata: mergeMetadata(publication, {
              workflow_state: 'review_transport_cleanup_review',
              clipping_marketplace_submission: submissionReceipt,
              clipping_review_transport_cleanup: failureReceipt,
            }),
          }) || publication;
          await campaignStore.markClaimedJobForReview({
            jobId: job.id,
            claimToken: job.claim_token,
            receipt: failureReceipt,
            error: 'Instagram and marketplace submission succeeded, but YouTube review cleanup requires reconciliation.',
          });
          await updateDiscordState({
            runtimeConfig,
            manifest,
            job,
            status: 'review_transport_cleanup_review',
            detail: 'Instagram is public and its URL was submitted successfully. The YouTube review upload could not be safely reconciled, so ORION did not retry or delete anything else.',
            editDiscord: deps.editDiscord,
          });
          return {
            status: 'review',
            job_id: job.id,
            workflow_state: 'review_transport_cleanup_review',
            submission_status: submissionReceipt.status,
          };
        }
      }
      publication = await publications.updatePublication(publication.id, {
        status: 'published',
        visibility: 'public',
        public_url: request.publication.public_url,
        metadata: mergeMetadata(publication, {
          workflow_state: 'published_and_submitted',
          clipping_marketplace_submission: submissionReceipt,
        }),
      }) || publication;
      const discordUpdateError = await updateDiscordState({
        runtimeConfig,
        manifest,
        job,
        status: 'published_and_submitted',
        detail: cleanupReceipt
          ? 'The exact Instagram Reel is public, its URL was submitted and read back from Content Rewards, and the unlisted YouTube review upload was deleted and verified absent.'
          : 'The exact Instagram Reel is public and its URL was submitted and read back from Content Rewards. The YouTube review transport remains unlisted.',
        editDiscord: deps.editDiscord,
      });
      await campaignStore.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: {
          publication_id: request.publication.id,
          instagram_media_id: request.publication.external_id,
          public_url: request.publication.public_url,
          marketplace_key: request.marketplace_key,
          submission_status: submissionReceipt.status,
          review_transport_cleanup_status: cleanupReceipt?.state || 'not_requested',
        },
        receipt: {
          marketplace: submissionReceipt,
          ...(cleanupReceipt ? { review_transport_cleanup: cleanupReceipt } : {}),
          ...(discordUpdateError ? { discord_update_error: discordUpdateError } : {}),
        },
      });
      return {
        status: 'completed',
        job_id: job.id,
        publication_id: request.publication.id,
        public_url: request.publication.public_url,
        submission_status: submissionReceipt.status,
        review_transport_cleanup_status: cleanupReceipt?.state || 'not_requested',
        discord_update_error: discordUpdateError,
      };
    }

    const profile = findPublicationChannelProfile(
      publicationProfiles || [],
      request.destination.account_key,
    );
    if (!profile?.youtube) {
      throw new Error(`Missing YouTube publication profile: ${request.destination.account_key}`);
    }
    const credentialEnv = profile.youtube?.oauth_refresh_token_env;
    const refreshToken = credentialEnv ? runtimeConfig?.env?.[credentialEnv] : '';
    if (!refreshToken) throw new Error(`Missing refresh token env value: ${credentialEnv || 'unknown'}`);
    const clientConfig = await deps.loadCredentials(
      profile.youtube.oauth_client_secret_path,
      projectRoot,
    );

    await atomicWriteMediaJson(resolve(artifactDirectory, 'publish-submit-intent.json'), {
      schema: 'orion-clipping-publish-submit-intent.v1',
      job_id: job.id,
      claim_token: job.claim_token,
      idempotency_key: job.idempotency_key,
      approval_manifest_sha256: manifestSha256,
      submission_request_sha256: manifest.submission_preflight.request_sha256,
      retry_without_reconciliation: false,
      recorded_at: now.toISOString(),
    });

    let readback = await deps.fetchYoutube({
      externalId: request.publication.external_id,
      clientConfig,
      refreshToken,
    });
    if (readback.privacyStatus !== 'public') {
      if (readback.privacyStatus !== 'unlisted') {
        throw new Error(`YouTube video visibility changed to ${readback.privacyStatus || 'unknown'} before approval execution.`);
      }
      try {
        youtubeMutationAttempted = true;
        await deps.publishYoutube({
          externalId: request.publication.external_id,
          clientConfig,
          refreshToken,
        });
      } catch (publishError) {
        readback = await deps.fetchYoutube({
          externalId: request.publication.external_id,
          clientConfig,
          refreshToken,
        });
        if (readback.privacyStatus !== 'public') throw publishError;
      }
      readback = await deps.fetchYoutube({
        externalId: request.publication.external_id,
        clientConfig,
        refreshToken,
      });
    }
    assertPublicReadback(readback, manifest);
    youtubeWasPublic = true;
    const publishedAt = now.toISOString();
    const youtubeReceipt = {
      schema: 'orion-clipping-youtube-publication-receipt.v1',
      approval_manifest_sha256: manifestSha256,
      publication_id: request.publication.id,
      youtube_video_id: request.publication.external_id,
      public_url: readback.publicUrl || request.publication.public_url,
      privacy_status: readback.privacyStatus,
      verified_at: publishedAt,
    };
    await atomicWriteMediaJson(
      resolve(artifactDirectory, 'publish-submit-youtube-receipt.json'),
      youtubeReceipt,
    );
    publication = await publications.updatePublication(request.publication.id, {
      status: 'published',
      visibility: 'public',
      public_url: youtubeReceipt.public_url,
      published_at: publication.published_at || publishedAt,
      metadata: mergeMetadata(publication, {
        workflow_state: 'published_submission_pending',
        clipping_youtube_publication: youtubeReceipt,
      }),
    }) || publication;

    const marketplace = config.marketplaces.find((item) => item.key === request.marketplace_key);
    if (!marketplace) throw new Error(`Unknown clipping marketplace: ${request.marketplace_key}`);
    const permissionRevision = createMarketplacePermissionRevision(marketplace, 'submission');
    const adapter = deps.resolveSubmissionAdapter(marketplace.key);
    const submission = await adapter.execute({
      marketplace,
      request,
      preflight: manifest.submission_preflight,
      expectedRevision: permissionRevision,
      intent: job,
      env: runtimeConfig?.env,
      asOf: now,
      cwd: projectRoot,
    });
    if (submission.status !== 'submitted_and_verified') {
      const state = submission.submit_attempted
        ? 'marketplace_submission_uncertain'
        : 'marketplace_submission_blocked';
      const failureReceipt = {
        schema: 'orion-clipping-marketplace-submission-review.v1',
        approval_manifest_sha256: manifestSha256,
        state,
        submission,
        retry_without_reconciliation: false,
        recorded_at: now.toISOString(),
      };
      await atomicWriteMediaJson(
        resolve(artifactDirectory, 'publish-submit-marketplace-review.json'),
        failureReceipt,
      );
      publication = await publications.updatePublication(request.publication.id, {
        status: 'published',
        metadata: mergeMetadata(publication, {
          workflow_state: state,
          clipping_marketplace_submission: failureReceipt,
        }),
      }) || publication;
      await campaignStore.markClaimedJobForReview({
        jobId: job.id,
        claimToken: job.claim_token,
        receipt: failureReceipt,
        error: `Marketplace submission ended in ${submission.status}; automatic retry is disabled.`,
      });
      const discordUpdateError = await updateDiscordState({
        runtimeConfig,
        manifest,
        job,
        status: state,
        detail: `YouTube is public, but marketplace submission ended in ${submission.status}. Manual reconciliation is required.`,
        editDiscord: deps.editDiscord,
      });
      return {
        status: 'review',
        job_id: job.id,
        workflow_state: state,
        submission_status: submission.status,
        discord_update_error: discordUpdateError,
      };
    }

    const submissionReceipt = {
      schema: 'orion-clipping-marketplace-submission-receipt.v1',
      approval_manifest_sha256: manifestSha256,
      ...submission,
    };
    await atomicWriteMediaJson(
      resolve(artifactDirectory, 'publish-submit-marketplace-receipt.json'),
      submissionReceipt,
    );
    publication = await publications.updatePublication(request.publication.id, {
      status: 'published',
      visibility: 'public',
      public_url: youtubeReceipt.public_url,
      metadata: mergeMetadata(publication, {
        workflow_state: 'published_and_submitted',
        clipping_marketplace_submission: submissionReceipt,
      }),
    }) || publication;
    const discordUpdateError = await updateDiscordState({
      runtimeConfig,
      manifest,
      job,
      status: 'published_and_submitted',
      detail: 'The exact YouTube video is public and its URL was submitted and read back from Content Rewards.',
      editDiscord: deps.editDiscord,
    });
    await campaignStore.completeClaimedJob({
      jobId: job.id,
      claimToken: job.claim_token,
      outputRef: {
        publication_id: request.publication.id,
        youtube_video_id: request.publication.external_id,
        public_url: youtubeReceipt.public_url,
        marketplace_key: request.marketplace_key,
        submission_status: submission.status,
      },
      receipt: {
        youtube: youtubeReceipt,
        marketplace: submissionReceipt,
        ...(discordUpdateError ? { discord_update_error: discordUpdateError } : {}),
      },
    });
    return {
      status: 'completed',
      job_id: job.id,
      publication_id: request.publication.id,
      public_url: youtubeReceipt.public_url,
      submission_status: submission.status,
      discord_update_error: discordUpdateError,
    };
  } catch (error) {
    const message = safeError(error);
    const failureState = youtubeWasPublic
      ? 'published_submission_failed'
      : youtubeMutationAttempted
        ? 'youtube_publication_uncertain'
        : 'publish_submit_failed';
    const failureReceipt = {
      schema: 'orion-clipping-publish-submit-failure.v1',
      state: failureState,
      error: message,
      retry_without_reconciliation: false,
      recorded_at: now.toISOString(),
    };
    if (artifactDirectory) {
      await atomicWriteMediaJson(
        resolve(artifactDirectory, 'publish-submit-failure.json'),
        failureReceipt,
      ).catch(() => {});
    }
    if (publication?.id) {
      await publications.updatePublication(publication.id, {
        status: youtubeWasPublic ? 'published' : 'review',
        metadata: mergeMetadata(publication, {
          workflow_state: failureReceipt.state,
          clipping_publish_submit_failure: failureReceipt,
        }),
      }).catch(() => {});
    }
    await campaignStore.markClaimedJobForReview({
      jobId: job.id,
      claimToken: job.claim_token,
      receipt: failureReceipt,
      error: message,
    });
    if (manifest) {
      await updateDiscordState({
        runtimeConfig,
        manifest,
        job,
        status: failureReceipt.state,
        detail: message,
        editDiscord: deps.editDiscord,
      });
    }
    return { status: 'review', job_id: job.id, error: message, workflow_state: failureReceipt.state };
  }
}
