#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from '../../../../../lib/runtime-config.mjs';
import {
  INSTAGRAM_REEL_PLATFORM,
  listConfiguredPlatformPublicationTargets,
  reconcileAdditionalPlatformPublicationLifecycles,
} from '../../../../src/social-publication-targets.mjs';
import {
  InstagramGraphApiError,
  InstagramPublicationUncertainError,
  createInstagramGraphClient,
  createInstagramStagingClient,
  publishInstagramReel,
} from '../../../../src/instagram-publication-executor.mjs';
import { InstagramPublicationValidationError } from '../../../../src/instagram-publication.mjs';
import { maybeDeliverR2UsageWarning } from '../../../../src/r2-publication-alerts.mjs';
import {
  isInstagramAutoCommentDue,
  syncInstagramAutoCommentState,
} from '../../../../src/instagram-auto-comments.mjs';
import {
  deliverPublicationFailureAlertResolutions,
  deliverPublicationFailureAlerts,
  deliverSocialPublicationLifecycleAlerts,
  persistAndDeliverPublicationFailureAlert,
} from '../../../../src/social-publication-alerts.mjs';
import { loadPublicationChannelProfiles } from '../../../../src/publication-channels.mjs';
import {
  SOCIAL_STAGING_PUBLICATION_SELECT,
  hydratePublication,
  hydratePublications,
  needsFailureAlertHydration,
  needsLifecycleAlertHydration,
  normalizeRuntimePublication,
} from '../../../../src/publication-runtime-snapshot.mjs';
import {
  buildSocialMissedWindowPatch,
  buildSocialMetadataPatch as buildMetadataPatch,
  createSocialPublicationStore as createPublicationStore,
  isSocialPublicationDueAt as isDueAt,
  limitSocialItems as withLimit,
  loadSocialPublicationCandidates,
  nextSocialStatusPollAt as nextStatusPollAt,
  normalizeSocialBoolean as normalizeBoolean,
  normalizeSocialText as normalizeText,
  normalizeSocialWorkflowState as normalizeWorkflowState,
  resolveSocialPublicationMaxLatenessHours,
  resolveSocialUploadAction,
} from '../../../../src/social-publication-runtime.mjs';
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  printUsage,
  projectRoot,
} from '../../../../../../scripts/lib/ruflo-wrapper-utils.mjs';

function resolveStoredTarget(publication = {}) {
  const target = publication.metadata?.publisher_target || {};
  return {
    platform: INSTAGRAM_REEL_PLATFORM,
    accountKey: normalizeText(target.account_key || publication.account_key),
    deliveryProvider: normalizeText(target.delivery_provider || 'instagram_graph'),
    visibility: normalizeText(target.visibility || publication.visibility || 'public'),
    instagram: target.instagram && typeof target.instagram === 'object' ? target.instagram : {},
    metadata: target.metadata && typeof target.metadata === 'object' ? target.metadata : {},
  };
}

export function resolveInstagramDueAction(
  publication = {},
  asOf = new Date().toISOString(),
  maxLatenessHours,
) {
  if (normalizeText(publication.platform) !== INSTAGRAM_REEL_PLATFORM) return '';
  const state = normalizeWorkflowState(publication);
  if (state === 'published' && isInstagramAutoCommentDue(publication)) {
    return 'comment';
  }
  if (state === 'publishing' && normalizeText(publication.external_id)) {
    return isDueAt(publication.metadata?.next_status_poll_at, asOf) ? 'status' : '';
  }
  if (!['queued', 'scheduled'].includes(state)) return '';
  return resolveSocialUploadAction(publication, asOf, maxLatenessHours);
}

export async function diagnoseInstagramAccount(options = {}, dependencies = {}) {
  const accountKey = getStringOption(options, 'diagnose-account', '');
  if (!accountKey) {
    throw new Error('Instagram diagnosis requires --diagnose-account <account-key>.');
  }
  const channelsPath = getStringOption(
    options,
    'channels',
    'services/product-video-agent/publication-channels.example.json',
  );
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const profiles = await (dependencies.loadPublicationChannelProfiles || loadPublicationChannelProfiles)(
    channelsPath,
    { projectRoot },
  );
  const targets = profiles.flatMap((profile) => listConfiguredPlatformPublicationTargets(profile));
  const target = targets.find((item) => (
    item.platform === INSTAGRAM_REEL_PLATFORM && item.accountKey === accountKey
  ));
  if (!target) {
    throw new Error(`Instagram target ${accountKey} was not found in ${channelsPath}.`);
  }
  const client = dependencies.graphClient
    || createInstagramGraphClient(runtimeConfig.env || {}, target);
  const profile = await client.fetchAuthenticatedProfile();
  const expectedId = normalizeText(target.instagram?.user_id || target.instagram?.userId);
  const expectedUsername = normalizeText(
    target.instagram?.expected_username || target.instagram?.expectedUsername,
  ).replace(/^@/u, '').toLowerCase();
  if (!profile.userId || profile.userId !== expectedId || profile.username !== expectedUsername) {
    throw new InstagramPublicationValidationError(
      `Instagram identity mismatch: expected @${expectedUsername} (${expectedId}), received @${profile.username || 'unknown'} (${profile.userId || 'unknown'}).`,
      { code: 'instagram_identity_mismatch' },
    );
  }
  return {
    account_key: accountKey,
    instagram_user_id: profile.userId,
    app_scoped_user_id: profile.appScopedId,
    username: profile.username,
    account_type: profile.accountType,
    identity_verified: true,
    delivery_enabled: normalizeBoolean(runtimeConfig.env?.INSTAGRAM_DELIVERY_ENABLED),
  };
}

export async function cleanupInstagramStaging(options = {}, dependencies = {}) {
  const asOf = getStringOption(options, 'as-of', new Date().toISOString());
  const maxAgeHours = Number(getStringOption(options, 'max-age-hours', '48'));
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 1) {
    throw new Error('Instagram staging cleanup requires --max-age-hours >= 1.');
  }
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const store = dependencies.publicationStore || createPublicationStore(runtimeConfig);
  const stagingClient = dependencies.stagingClient
    || createInstagramStagingClient(runtimeConfig.env || {});
  const publications = (await Promise.all([
    store.fetchPublicationsByPlatform({
      platform: INSTAGRAM_REEL_PLATFORM,
      order: 'created_at.asc',
      select: SOCIAL_STAGING_PUBLICATION_SELECT,
    }),
    store.fetchPublicationsByPlatform({
      platform: 'instagram_story',
      order: 'created_at.asc',
      select: SOCIAL_STAGING_PUBLICATION_SELECT,
    }),
  ])).flat();
  const protectedPaths = publications.map(normalizeRuntimePublication)
    .flatMap((publication) => [
      !normalizeText(publication.metadata?.instagram_staging_removed_at)
        ? normalizeText(publication.metadata?.instagram_staging_object_path)
        : '',
      !normalizeText(publication.metadata?.instagram_story_staging_removed_at)
        ? normalizeText(publication.metadata?.instagram_story_staging_object_path)
        : '',
    ])
    .filter(Boolean);
  const cutoff = new Date(new Date(asOf).getTime() - maxAgeHours * 60 * 60 * 1000);
  const [reels, stories] = await Promise.all([
    stagingClient.cleanupStaleObjects({
      prefix: 'instagram',
      olderThan: cutoff.toISOString(),
      protectedPaths,
    }),
    stagingClient.cleanupStaleObjects({
      prefix: 'instagram-story',
      olderThan: cutoff.toISOString(),
      protectedPaths,
    }),
  ]);
  return {
    removedPaths: [...(reels.removedPaths || []), ...(stories.removedPaths || [])],
    scannedCount: Number(reels.scannedCount || 0) + Number(stories.scannedCount || 0),
  };
}

export async function executeDueInstagramPublications(options = {}, dependencies = {}) {
  const asOf = getStringOption(options, 'as-of', new Date().toISOString());
  const accountKey = getStringOption(options, 'account-key', '');
  const publicationId = getStringOption(options, 'publication-id', '');
  const limit = getStringOption(options, 'limit', '');
  const dryRun = getBooleanOption(options, 'dry-run', false);
  const liveOverride = getBooleanOption(options, 'allow-instagram-live', false);
  if (liveOverride && !publicationId) {
    throw new Error('--allow-instagram-live requires --publication-id <id>.');
  }
  const runtimeConfig = dependencies.runtimeConfig || loadRuntimeConfig();
  const maxLatenessHours = resolveSocialPublicationMaxLatenessHours(runtimeConfig.env);
  const store = dependencies.publicationStore || createPublicationStore(runtimeConfig);
  const publishImpl = dependencies.publishInstagramReel || publishInstagramReel;
  const syncAutoComment = dependencies.syncInstagramAutoCommentState
    || syncInstagramAutoCommentState;
  const deliverAlerts = dependencies.deliverSocialPublicationLifecycleAlerts
    || deliverSocialPublicationLifecycleAlerts;
  const deliverFailureAlerts = dependencies.deliverPublicationFailureAlerts
    || deliverPublicationFailureAlerts;
  const deliverFailureAlertResolutionsImpl = dependencies.deliverPublicationFailureAlertResolutions
    || deliverPublicationFailureAlertResolutions;
  const commentingEnabled = normalizeBoolean(runtimeConfig.env?.INSTAGRAM_COMMENTING_ENABLED);
  const channelsPath = getStringOption(
    options,
    'channels',
    'services/product-video-agent/publication-channels.example.json',
  );
  const sourceProfiles = commentingEnabled
    ? await (dependencies.loadPublicationChannelProfiles || loadPublicationChannelProfiles)(
      channelsPath,
      { projectRoot },
    )
    : [];
  const sourceProfilesByAccountKey = new Map(
    sourceProfiles.map((profile) => [normalizeText(profile.account_key), profile]),
  );
  const fetched = await loadSocialPublicationCandidates({
    store,
    platform: INSTAGRAM_REEL_PLATFORM,
    accountKey,
    publicationId,
    includePublishedComments: commentingEnabled,
  });
  const selected = fetched.map(normalizeRuntimePublication);
  const lifecycle = await reconcileAdditionalPlatformPublicationLifecycles({
    store,
    publications: selected,
    asOf,
    dryRun,
  });
  const failureAlertPublications = await hydratePublications(
    store,
    lifecycle.publications,
    needsFailureAlertHydration,
  );
  const failureAlerts = await deliverFailureAlerts({
    store,
    publications: failureAlertPublications,
    runtimeConfig,
    asOf,
    dryRun,
    ...(dependencies.sendDiscordMessage
      ? { sendDiscordMessage: dependencies.sendDiscordMessage }
      : {}),
  });
  const lifecycleAlertPublications = await hydratePublications(
    store,
    failureAlerts.publications,
    needsLifecycleAlertHydration,
  );
  const alerts = await deliverAlerts({
    store,
    publications: lifecycleAlertPublications,
    runtimeConfig,
    asOf,
    dryRun,
    ...(dependencies.sendDiscordMessage
      ? { sendDiscordMessage: dependencies.sendDiscordMessage }
      : {}),
  });
  // Resolve lingering failure-alert embeds for candidates that already
  // reached `published` on a previous run (idempotent no-op otherwise).
  const failureAlertResolutions = await deliverFailureAlertResolutionsImpl({
    store,
    publications: alerts.publications,
    runtimeConfig,
    asOf,
    dryRun,
    ...(dependencies.sendDiscordMessage
      ? { sendDiscordMessage: dependencies.sendDiscordMessage }
      : {}),
  });
  const dueCandidates = withLimit(
    failureAlertResolutions.publications
      .map((publication) => ({
        publication,
        dueAction: resolveInstagramDueAction(publication, asOf, maxLatenessHours),
      }))
      .filter((item) => item.dueAction),
    limit,
  );
  const due = await Promise.all(dueCandidates.map(async ({ publication, dueAction }) => ({
    publication: await hydratePublication(store, publication),
    dueAction,
  })));
  const results = [
    ...lifecycle.results,
    ...failureAlerts.results,
    ...alerts.results,
    ...failureAlertResolutions.results,
  ];

  const runAutoComment = async (publication) => {
    if (!commentingEnabled) {
      return {
        publication,
        results: [],
      };
    }
    const sourceAccountKey = normalizeText(publication.metadata?.source_account_key);
    const sourceProfile = sourceProfilesByAccountKey.get(sourceAccountKey);
    const sourcePublicationId = normalizeText(publication.metadata?.source_publication_id);
    const sourcePublication = sourcePublicationId && store.fetchPublicationById
      ? await store.fetchPublicationById(sourcePublicationId)
      : null;
    const target = resolveStoredTarget(publication);
    const commentResult = await syncAutoComment({
      store,
      publication,
      sourcePublication,
      sourceChannelProfile: sourceProfile,
      target,
      runtimeEnv: runtimeConfig.env || {},
      asOf,
    });
    let updatedPublication = commentResult.publication || publication;
    const commentResults = [{
      publication_id: publication.id,
      platform: INSTAGRAM_REEL_PLATFORM,
      account_key: publication.account_key,
      action: `instagram_comment_${commentResult.action || 'skipped'}`,
      status: commentResult.status || '',
      reason: commentResult.reason || '',
      comment_id: commentResult.commentId || commentResult.record?.comment_id || '',
      variant_id: commentResult.variantId || commentResult.record?.variant_id || '',
      error: commentResult.error || '',
    }];
    if (['failed', 'uncertain'].includes(normalizeText(commentResult.status).toLowerCase())) {
      const failureAlert = await persistAndDeliverPublicationFailureAlert({
        store,
        publication: updatedPublication,
        patch: { metadata: updatedPublication.metadata || {} },
        failure: {
          action: 'instagram_auto_comment_failed',
          workflowState: 'published',
          reason: commentResult.reason || 'instagram_auto_comment_failed',
          error: commentResult.error || commentResult.record?.last_error || commentResult.reason,
        },
        runtimeConfig,
        asOf,
        dryRun,
        ...(dependencies.sendDiscordMessage
          ? { sendDiscordMessage: dependencies.sendDiscordMessage }
          : {}),
      });
      updatedPublication = failureAlert.publication || updatedPublication;
      commentResults.push(...failureAlert.results);
    }
    return { publication: updatedPublication, results: commentResults };
  };

  for (const { publication, dueAction } of due) {
    if (dryRun) {
      results.push({
        publication_id: publication.id,
        platform: INSTAGRAM_REEL_PLATFORM,
        account_key: publication.account_key,
        action: dueAction === 'status'
          ? 'instagram_status_due'
          : dueAction === 'comment'
            ? 'instagram_comment_due'
            : dueAction === 'expire'
              ? 'instagram_missed_window_due'
              : 'instagram_publish_due',
        workflow_state: normalizeWorkflowState(publication),
        scheduled_for: publication.scheduled_for || '',
        external_id: publication.external_id || '',
      });
      continue;
    }
    if (dueAction === 'expire') {
      await store.updatePublication(publication.id, buildSocialMissedWindowPatch(
        publication,
        asOf,
        maxLatenessHours,
      ), { currentPublication: publication, returnRepresentation: false });
      results.push({
        publication_id: publication.id,
        platform: INSTAGRAM_REEL_PLATFORM,
        account_key: publication.account_key,
        action: 'instagram_missed_window_withdrawn',
        workflow_state: 'withdrawn',
        reason: 'missed_delivery_window',
        scheduled_for: publication.scheduled_for || '',
      });
      continue;
    }
    if (dueAction === 'comment') {
      if (!commentingEnabled) {
        results.push({
          publication_id: publication.id,
          platform: INSTAGRAM_REEL_PLATFORM,
          account_key: publication.account_key,
          action: 'instagram_comment_blocked',
          reason: 'instagram_commenting_disabled',
        });
        continue;
      }
      const commentRun = await runAutoComment(publication);
      results.push(...commentRun.results);
      continue;
    }
    const deliveryEnabled = normalizeBoolean(runtimeConfig.env?.INSTAGRAM_DELIVERY_ENABLED)
      || (liveOverride && publication.id === publicationId);
    if (dueAction === 'upload' && !deliveryEnabled) {
      results.push({
        publication_id: publication.id,
        platform: INSTAGRAM_REEL_PLATFORM,
        account_key: publication.account_key,
        action: 'instagram_publish_blocked',
        workflow_state: normalizeWorkflowState(publication),
        reason: 'instagram_live_delivery_disabled',
      });
      continue;
    }

    let activePublication = publication;
    if (dueAction === 'upload') {
      activePublication = await store.claimPublicationForUpload(publication.id, {
        status: 'publishing',
        metadata: buildMetadataPatch(publication, {
          workflow_state: 'publishing',
          publish_claim_token: randomUUID(),
          publish_claimed_at: asOf,
          publish_attempted_at: asOf,
          publish_attempt_error: '',
        }),
      });
      if (!activePublication) {
        results.push({
          publication_id: publication.id,
          platform: INSTAGRAM_REEL_PLATFORM,
          account_key: publication.account_key,
          action: 'instagram_claim_skipped',
          workflow_state: normalizeWorkflowState(publication),
          reason: 'already_claimed_or_not_uploadable',
        });
        continue;
      }
    }

    try {
      const videoRow = activePublication.video_id
        ? await store.fetchVideoById(activePublication.video_id)
        : null;
      const target = resolveStoredTarget(activePublication);
      const delivered = await publishImpl({
        publication: activePublication,
        videoRow,
        target,
        runtimeEnv: runtimeConfig.env || {},
        projectRoot,
        asOf,
        onStagingIntent: async (intent) => {
          activePublication = await store.updatePublication(publication.id, {
            status: 'publishing',
            metadata: buildMetadataPatch(activePublication, {
              workflow_state: 'publishing',
              instagram_staging_provider: intent.provider || '',
              instagram_staging_object_path: intent.objectPath,
              instagram_staging_public_url: intent.publicUrl,
              instagram_staging_intent_at: intent.intentAt || asOf,
            }),
          }) || activePublication;
          if (!normalizeText(activePublication.metadata?.instagram_staging_object_path)) {
            throw new Error('Instagram staging intent could not be persisted before upload.');
          }
        },
        onStaged: async (staged) => {
          activePublication = await store.updatePublication(publication.id, {
            status: 'publishing',
            metadata: buildMetadataPatch(activePublication, {
              workflow_state: 'publishing',
              instagram_staging_object_path: staged.objectPath,
              instagram_staging_public_url: staged.publicUrl,
              instagram_staged_at: staged.stagedAt || asOf,
              instagram_staged_video_sha256: staged.videoSha256 || '',
              instagram_staging_usage_ratio: staged.usageAssessment?.highestRatio || 0,
            }),
          }) || activePublication;
          await maybeDeliverR2UsageWarning({
            staged,
            runtimeConfig,
            projectRoot,
            asOf,
          });
        },
        onInitialized: async (initialized) => {
          activePublication = await store.updatePublication(publication.id, {
            status: 'publishing',
            external_id: initialized.containerId,
            metadata: buildMetadataPatch(activePublication, {
              workflow_state: 'publishing',
              instagram_container_id: initialized.containerId,
              instagram_initialized_at: initialized.initializedAt || asOf,
              next_status_poll_at: nextStatusPollAt(asOf),
            }),
          }) || activePublication;
          if (!normalizeText(activePublication.external_id)) {
            throw new Error(`Instagram container ${initialized.containerId} was not persisted.`);
          }
        },
        onPublished: async (published) => {
          activePublication = await store.updatePublication(publication.id, {
            status: 'publishing',
            metadata: buildMetadataPatch(activePublication, {
              workflow_state: 'publishing',
              instagram_media_id: published.mediaId,
              instagram_media_id_persisted_at: published.publishedAt || asOf,
            }),
          }) || activePublication;
          if (!normalizeText(activePublication.metadata?.instagram_media_id)) {
            throw new Error(`Instagram media ${published.mediaId} was not persisted.`);
          }
        },
      });
      const published = delivered.workflowState === 'published';
      activePublication = await store.updatePublication(publication.id, {
        status: published ? 'published' : 'publishing',
        external_id: delivered.externalId || activePublication.external_id || '',
        uploaded_at: activePublication.uploaded_at || delivered.uploadedAt || asOf,
        ...(published ? { published_at: delivered.publishedAt || asOf } : {}),
        ...(delivered.publicUrl ? { public_url: delivered.publicUrl } : {}),
        metadata: buildMetadataPatch(activePublication, {
          workflow_state: published ? 'published' : 'publishing',
          instagram_container_id: delivered.containerId
            || activePublication.metadata?.instagram_container_id
            || '',
          instagram_media_id: delivered.mediaId
            || activePublication.metadata?.instagram_media_id
            || '',
          instagram_status: delivered.status || '',
          instagram_status_checked_at: asOf,
          instagram_staging_removed_at: delivered.stagingRemoved ? asOf : '',
          instagram_publish_uncertain: false,
          next_status_poll_at: published ? '' : nextStatusPollAt(asOf),
        }),
      }) || activePublication;
      results.push({
        publication_id: publication.id,
        platform: INSTAGRAM_REEL_PLATFORM,
        account_key: publication.account_key,
        action: published ? 'instagram_published' : 'instagram_processing',
        workflow_state: normalizeWorkflowState(activePublication),
        external_id: activePublication.external_id || '',
        public_url: activePublication.public_url || '',
      });
      if (published) {
        const commentRun = await runAutoComment(activePublication);
        activePublication = commentRun.publication || activePublication;
        results.push(...commentRun.results);
      }
    } catch (error) {
      const uncertain = error instanceof InstagramPublicationUncertainError;
      const validation = error instanceof InstagramPublicationValidationError;
      const hasContainer = Boolean(normalizeText(activePublication.external_id));
      const authRequired = validation && error.code === 'instagram_auth_required';
      const workflowState = uncertain
        ? 'reconciliation_required'
        : authRequired
          ? 'auth_required'
          : validation
            ? 'approval_required'
            : hasContainer
              ? 'publishing'
              : 'failed';
      const status = ['auth_required', 'approval_required', 'reconciliation_required'].includes(workflowState)
        ? 'blocked'
        : workflowState;
      const failureMetadata = buildMetadataPatch(activePublication, {
        workflow_state: workflowState,
        publish_attempt_error: error.message || String(error),
        instagram_publish_uncertain: uncertain,
        instagram_publish_uncertain_at: uncertain ? asOf : '',
        instagram_graph_error: error instanceof InstagramGraphApiError,
        next_status_poll_at: hasContainer && !uncertain ? nextStatusPollAt(asOf) : '',
      });
      const failureAlert = await persistAndDeliverPublicationFailureAlert({
        store,
        publication: activePublication,
        patch: { status, metadata: failureMetadata },
        failure: {
          action: uncertain ? 'instagram_publish_uncertain' : 'instagram_publish_failed',
          workflowState,
          reason: error.code || 'instagram_publish_failed',
          error: error.message || String(error),
        },
        runtimeConfig,
        asOf,
        dryRun,
        ...(dependencies.sendDiscordMessage
          ? { sendDiscordMessage: dependencies.sendDiscordMessage }
          : {}),
      });
      activePublication = failureAlert.publication;
      const failureResult = {
        publication_id: publication.id,
        platform: INSTAGRAM_REEL_PLATFORM,
        account_key: publication.account_key,
        action: uncertain ? 'instagram_publish_uncertain' : 'instagram_publish_failed',
        workflow_state: workflowState,
        reason: error.code || 'instagram_publish_failed',
        error: error.message || String(error),
      };
      results.push(failureResult);
      results.push(...failureAlert.results);
    }
  }
  return results;
}

async function main() {
  const options = parseArgs();
  if (options.help) {
    printUsage([
      'Usage: node services/product-video-agent/scripts/publication/social/instagram/execute-due-publications.mjs [options]',
      '',
      'Options:',
      '  --diagnose-account <key>  Verify the configured token identity without publishing.',
      '  --channels <path>          Channel registry used by account diagnosis.',
      '  --account-key <key>        Limit execution to one Instagram account key.',
      '  --publication-id <id>      Limit execution to one publication id.',
      '  --limit <n>                Maximum due publications to process.',
      '  --dry-run                  Report due rows without publishing.',
      '  --allow-instagram-live      Permit one targeted live publication; requires --publication-id.',
      '  --cleanup-instagram-staging Remove stale, unreferenced Instagram staging objects.',
      '  --max-age-hours <n>         Cleanup threshold. Default: 48.',
      '  --as-of <ISO>               Deterministic timestamp. Default: now.',
    ]);
    return;
  }
  if (getStringOption(options, 'diagnose-account', '')) {
    const result = await diagnoseInstagramAccount(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (getBooleanOption(options, 'cleanup-instagram-staging', false)) {
    const result = await cleanupInstagramStaging(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const results = await executeDueInstagramPublications(options);
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
}

if (!process.argv.includes('--test') && process.argv[1]
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
