import process from 'node:process';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { processDiscordEvent } from './intake.mjs';
import {
  buildAcknowledgementDiscordPayload,
  buildNoticeDiscordPayload,
  buildOutboundEventDiscordPayload,
  upgradeLegacyDiscordPayload,
} from './message-formatting.mjs';
import { normalizeTaskMessage } from '../../task-router/src/router.mjs';
import { buildExecutionPlan, buildExecutionStartedEvents, executeTask } from '../../task-router/src/executor.mjs';
import { processTranscriptionRequest } from '../../transcription-worker/src/worker.mjs';
import { recordOpsMetric } from '../../lib/metrics-store.mjs';
import { projectRoot } from '../../lib/runtime-config.mjs';
import {
  buildApprovalOutcomeWriteBackCandidates,
  buildExecutionWriteBackCandidates,
} from '../../lib/memory-writeback-candidates.mjs';
import {
  buildApprovalDecisionModal,
  buildApprovalButtons,
  buildResolvedApprovalButtons,
  buildResolvedApprovalContent,
  buildResolvedApprovalEmbeds,
  getApprovalModalRequest,
  normalizeInteractionAsApprovalMessage,
} from './approval-buttons.mjs';
import { buildMemoryWriteBackCandidateEvent } from './memory-writeback-events.mjs';
import { normalizeSupportedSlashCommandInteraction } from './slash-commands.mjs';
import {
  buildGatewayConnectionUrl,
  createEmptySessionState,
  getReconnectPlan,
  hasResumableSession,
} from './gateway-state.mjs';
import { parseGitHubCiObservation } from './github-ci-observer.mjs';
import { deleteGmailDraft } from '../../gmail/src/send.mjs';
import {
  buildDeveloperMergeApprovalEvents,
  buildDeveloperMergeApprovalTask,
} from '../../developer-agent/src/pr-merge-approval.mjs';
import {
  findPersistedPendingTask,
  loadPersistedPendingTasks,
  removePersistedPendingTask,
  selectPendingTaskForDecision,
  upsertPersistedPendingTask,
} from './pending-task-store.mjs';
import {
  isClippingCampaignDecisionTask,
  persistClippingCampaignDecision,
  publicClippingDecisionError,
} from '../../clipping-engine/src/campaign-decision.mjs';
import {
  isClippingPreviewDecisionTask,
  persistClippingPreviewDecision,
  publicClippingPreviewDecisionError,
} from '../../clipping-engine/src/preview-decision.mjs';
import {
  isClippingPublishSubmitDecisionTask,
  persistClippingPublishSubmitDecision,
  publicClippingPublishSubmitDecisionError,
} from '../../clipping-engine/src/publish-submit-decision.mjs';
import { buildClippingPublishSubmitCard } from '../../clipping-engine/src/publish-submit-review.mjs';
import { loadClippingEngineConfig } from '../../clipping-engine/src/config.mjs';
import { loadClippingMediaRecipe } from '../../clipping-engine/src/media-recipe.mjs';
import {
  buildPokeQuizzDeleteTask,
  buildPokeQuizzFeedbackRegenerationTask,
  buildPokeQuizzPublicationReviewTask,
} from '../../product-video-agent/src/poke-quizz-publication-review.mjs';
import { resolvePokeQuizzReviewTaskPaths } from '../../product-video-agent/src/poke-quizz-review-paths.mjs';
import { SupabasePublicationStore } from '../../product-video-agent/src/publication-store.mjs';
import {
  ACTIVE_RUNTIME_EXCLUDED_STATUSES,
  POKE_QUIZZ_RUNTIME_PUBLICATION_SELECT,
  hydratePublication,
  normalizeRuntimePublication,
} from '../../product-video-agent/src/publication-runtime-snapshot.mjs';
import {
  loadPublicationChannelProfiles,
  resolvePublicationReviewThreadId,
} from '../../product-video-agent/src/publication-channels.mjs';
import {
  getDigitalAssetReviewModalRequest,
  isDigitalAssetReviewInteraction,
} from '../../digital-asset-engine/src/review-components.mjs';
import {
  buildResolvedAssetReviewEmbeds,
  buildResolvedDigitalAssetReviewEmbeds,
  prepareDigitalAssetReviewModal,
  recordDigitalAssetReviewDecision,
} from '../../digital-asset-engine/src/review-decisions.mjs';
import {
  buildResolvedAssetExpansionReviewEmbeds,
  buildResolvedExpansionAssetEmbeds,
  getAssetExpansionModalRequest,
  isAssetExpansionReviewInteraction,
  prepareAssetExpansionReviewModal,
  recordAssetExpansionReviewDecision,
} from '../../digital-asset-engine/src/asset-expansion-review.mjs';
import {
  buildAssetExpansionReleaseJobEmbeds,
  queueApprovedAssetExpansionRelease,
  recoverAssetExpansionReleaseJobs,
} from '../../digital-asset-engine/src/asset-expansion-job.mjs';
import {
  buildDistributionReviewEmbeds,
  isDigitalAssetDistributionInteraction,
  recordDigitalAssetDistributionDecision,
} from '../../digital-asset-engine/src/distribution-review.mjs';
import {
  queueDigitalAssetDistributionPreparation,
  recoverDigitalAssetDistributionPreparationJobs,
} from '../../digital-asset-engine/src/distribution-preparation-job.mjs';
import {
  isMarketplaceSetupInteraction,
  postMarketplaceSetupReview,
  queueMarketplaceSetupAfterThemeApproval,
  recordMarketplaceSetupRequest,
  recoverMarketplaceSetupJobs,
} from '../../digital-asset-engine/src/marketplace-setup.mjs';
import { recoverItchPublicationJobs } from '../../digital-asset-engine/src/itch-publication-job.mjs';
import { backfillDigitalAssetPackCards } from '../../digital-asset-engine/src/pack-card-backfill.mjs';
import { discordRequest as digitalAssetDiscordRequest } from '../../digital-asset-engine/src/discord-review.mjs';
import {
  buildItchThemeFeedbackModal,
  buildItchThemeReviewEmbeds,
  getItchThemeModalRequest,
  isItchThemeReviewInteraction,
  recordItchThemeDecision,
} from '../../digital-asset-engine/src/theme-review.mjs';
import {
  queueItchThemeRevision,
  recoverItchThemeRevisionJobs,
} from '../../digital-asset-engine/src/theme-revision.mjs';
import {
  isResearchReviewInteraction,
  recordResearchReviewDecision,
} from '../../digital-asset-research/src/discord-review.mjs';
import { recoverResearchGenerationJobs } from '../../digital-asset-research/src/generation-recovery.mjs';
import { resolveManualImageGenerationConfig } from '../../manual-image-generation/src/config.mjs';
import {
  ensureManualImageGenerationChannel,
  postManualImageQueuedStatus,
} from '../../manual-image-generation/src/discord.mjs';
import {
  bindManualImageStatusMessage,
  cleanupAbandonedManualImageJobs,
  enqueueManualImageGenerationJob,
  recoverManualImageGenerationJobs,
} from '../../manual-image-generation/src/jobs.mjs';
import {
  assertManualImageOperator,
  isManualImageGenerationInteraction,
  parseManualImageGenerationRequest,
} from '../../manual-image-generation/src/request.mjs';

const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/';
const GATEWAY_INTENTS =
  (1 << 0) | // GUILDS
  (1 << 9) | // GUILD_MESSAGES
  (1 << 15); // MESSAGE_CONTENT

const DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE = 4;
const DISCORD_INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE = 5;
const DISCORD_INTERACTION_CALLBACK_DEFERRED_UPDATE_MESSAGE = 6;
const DISCORD_INTERACTION_CALLBACK_UPDATE_MESSAGE = 7;
const DISCORD_INTERACTION_CALLBACK_MODAL = 9;
const DISCORD_MESSAGE_FLAG_EPHEMERAL = 1 << 6;
const IMAGE_CONTEXT_WINDOW_MS = 10 * 60 * 1000;
const DISCORD_BOT_LAUNCH_AGENT = 'io.vbj.orion.discord-bot';
const POKE_QUIZZ_CHANNELS_PATH = 'services/product-video-agent/publication-channels.example.json';

function assertLiveRuntimeConfig(config) {
  const missing = [];

  if (!config.env.DISCORD_BOT_TOKEN) {
    missing.push('DISCORD_BOT_TOKEN');
  }

  if (!config.guildId) {
    missing.push('DISCORD_GUILD_ID');
  }

  for (const [key, channelId] of Object.entries({
    commands: config.channelIds.commands,
    parsedTasks: config.channelIds.parsedTasks,
    taskQueue: config.channelIds.taskQueue,
    approvals: config.channelIds.approvals,
    pullRequests: config.channelIds.pullRequests,
    alerts: config.channelIds.alerts,
    dailySummary: config.channelIds.dailySummary,
    systemLogs: config.channelIds.systemLogs,
  })) {
    if (!channelId) {
      missing.push(`channelIds.${key}`);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Live Discord runtime is missing required config: ${missing.join(', ')}`);
  }
}

function buildAuthHeaders(token) {
  return {
    Authorization: `Bot ${token}`,
    'Content-Type': 'application/json',
  };
}

function matchesPokeQuizzReviewPublication(publication, decision) {
  const taskId = String(decision?.taskId || '').trim();
  const messageId = String(decision?.messageId || '').trim();
  if (!taskId && !messageId) {
    return false;
  }

  return (
    String(publication?.metadata?.review_task_id || '').trim() === taskId
    || (
      messageId
      && String(publication?.metadata?.review_message_id || '').trim() === messageId
    )
  );
}

export async function rehydratePokeQuizzReviewTask(decision, config, dependencies = {}) {
  if (!String(decision?.taskId || '').startsWith('TASK-ORION-PQ-PUBLISH-')) {
    return null;
  }
  if (!config?.env?.SUPABASE_URL) {
    return null;
  }

  try {
    const profilesLoader = dependencies.loadPublicationChannelProfiles || loadPublicationChannelProfiles;
    const reviewPathsResolver = dependencies.resolvePokeQuizzReviewTaskPaths || resolvePokeQuizzReviewTaskPaths;
    const store = dependencies.publicationStore || new SupabasePublicationStore({
      supabaseUrl: config.env.SUPABASE_URL,
      apiKey: config.env.SUPABASE_SECRET_KEY || config.env.SUPABASE_PUBLISHABLE_KEY || '',
      egressLedgerDir: config.runtimePaths?.supabaseEgressLedgerDir,
      telemetryService: 'discord_bot',
    });
    const profiles = await profilesLoader(POKE_QUIZZ_CHANNELS_PATH, { projectRoot });

    for (const channelProfile of profiles) {
      const publications = await store.fetchPublicationsByChannel({
        platform: channelProfile.platform,
        accountKey: channelProfile.account_key,
        status: `not.in.(${ACTIVE_RUNTIME_EXCLUDED_STATUSES})`,
        select: POKE_QUIZZ_RUNTIME_PUBLICATION_SELECT,
      });
      const candidate = publications
        .map(normalizeRuntimePublication)
        .find((item) => matchesPokeQuizzReviewPublication(item, decision));
      const publication = await hydratePublication(store, candidate);
      if (!publication?.video_id) {
        continue;
      }

      const video = await store.fetchVideoById(publication.video_id);
      const reviewThreadId = String(
        publication?.metadata?.review_thread_id
          || resolvePublicationReviewThreadId(config, channelProfile)
          || '',
      ).trim();
      if (!video || !reviewThreadId) {
        return null;
      }

      const reviewPaths = await reviewPathsResolver(publication);
      return buildPokeQuizzPublicationReviewTask({
        publication,
        video,
        channelProfile,
        reviewThreadId,
        planPath: reviewPaths.planPath,
        renderPath: publication?.metadata?.render_path || video?.render?.output_path || '',
        catalogJsonPath: reviewPaths.catalogJsonPath,
        templatePath: reviewPaths.templatePath,
        configPath: reviewPaths.configPath,
        channelSelector: channelProfile.account_key,
        submittedAt: publication?.metadata?.review_requested_at || publication?.created_at || new Date().toISOString(),
      });
    }

    return null;
  } catch (error) {
    process.stderr.write(`Could not rehydrate Poke Quizz review task ${decision?.taskId || ''}: ${error.message}\n`);
    return null;
  }
}

export async function sendDiscordApiRequest(token, path, body, method = 'POST', options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || ((durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs)));
  const maxRateLimitRetries = options.maxRateLimitRetries ?? 3;
  for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
    const response = await fetchImpl(`${DISCORD_API_BASE_URL}${path}`, {
      method,
      headers: buildAuthHeaders(token),
      body: JSON.stringify(body),
    });

    if (response.status === 429 && attempt < maxRateLimitRetries) {
      const rateLimit = await response.json();
      const retryAfterMs = Math.max(50, Math.ceil((Number(rateLimit?.retry_after) || 1) * 1000));
      await sleep(retryAfterMs);
      continue;
    }
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Discord API request failed (${response.status}): ${errorText}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }
  throw new Error('Discord API request exhausted its rate-limit retries.');
}

async function sendDiscordInteractionCallback(interactionId, interactionToken, body) {
  const response = await fetch(`${DISCORD_API_BASE_URL}/interactions/${interactionId}/${interactionToken}/callback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Discord interaction callback failed (${response.status}): ${errorText}`);
  }
}

async function editDiscordInteractionResponse(applicationId, interactionToken, body) {
  const response = await fetch(
    `${DISCORD_API_BASE_URL}/webhooks/${applicationId}/${interactionToken}/messages/@original`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Discord deferred interaction response failed (${response.status}): ${errorText}`);
  }
}

function scheduleDiscordBotSelfRestart() {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    return false;
  }

  try {
    const uid = process.getuid();
    const child = spawn(
      '/bin/sh',
      ['-lc', `sleep 1; launchctl kickstart -k gui/${uid}/${DISCORD_BOT_LAUNCH_AGENT}`],
      {
        detached: true,
        stdio: 'ignore',
      }
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not schedule Discord bot restart: ${error.message}\n`);
    return false;
  }
}

export function shouldScheduleDeferredDiscordBotRestart(execution) {
  return execution?.outcome === 'completed'
    && execution?.executionPlan?.action === 'mac_runtime_safe_sync'
    && execution?.executionResult?.report?.restartDiscordBotDeferred === true;
}

export function scheduleResearchGenerationWorker(jobPath, options = {}) {
  if (!jobPath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-research/generation-worker.mjs`, '--job', jobPath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start research generation worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleClippingAcceptedMediaWorker(options = {}) {
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(process.execPath, [
      `${projectRoot}/services/clipping-engine/index.mjs`,
      'accepted-media-once', '--execute-accepted-media', '--post-to-discord',
    ], { cwd: projectRoot, detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start accepted clipping media worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleAssetRevisionWorker({ outputRoot, slug }, options = {}) {
  if (!outputRoot || !slug) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [
        `${projectRoot}/services/digital-asset-engine/asset-revision-worker.mjs`,
        '--output-root', outputRoot,
        '--slug', slug,
      ],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start asset revision worker: ${error.message}\n`);
    return false;
  }
}

export function schedulePackExpansionWorker({ outputRoot, slug }, options = {}) {
  if (!outputRoot || !slug) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [
        `${projectRoot}/services/digital-asset-engine/pack-expansion-worker.mjs`,
        '--output-root', outputRoot,
        '--slug', slug,
      ],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start pack expansion worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleManualImageGenerationWorker(archiveRoot, options = {}) {
  if (!archiveRoot) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/manual-image-generation/manual-image-worker.mjs`, '--archive-root', archiveRoot],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start manual image generation worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleMarketplaceSetupWorker(statePath, options = {}) {
  if (!statePath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-engine/marketplace-setup-worker.mjs`, '--state', statePath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start marketplace setup worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleAssetExpansionReleaseWorker(statePath, options = {}) {
  if (!statePath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-engine/asset-expansion-release-worker.mjs`, '--state', statePath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start asset expansion release worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleItchThemeRevisionWorker(statePath, options = {}) {
  if (!statePath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-engine/theme-revision-worker.mjs`, '--state', statePath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start itch theme revision worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleItchPublicationWorker(statePath, options = {}) {
  if (!statePath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-engine/itch-publication-worker.mjs`, '--state', statePath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start itch publication worker: ${error.message}\n`);
    return false;
  }
}

export function scheduleDigitalAssetDistributionPreparationWorker(statePath, options = {}) {
  if (!statePath) return false;
  try {
    const spawnImpl = options.spawnImpl || spawn;
    const child = spawnImpl(
      process.execPath,
      [`${projectRoot}/services/digital-asset-engine/distribution-preparation-worker.mjs`, '--state', statePath],
      {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return true;
  } catch (error) {
    process.stderr.write(`Could not start digital asset distribution preparation worker: ${error.message}\n`);
    return false;
  }
}

export function resolveResearchGenerationArchiveRoot(config) {
  const explicit = String(config?.env?.DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT || '').trim();
  if (explicit) return resolve(explicit);
  const products = String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim();
  // The research pipeline itself writes to <products>/research (see
  // scripts/lib/night-shift/digital-asset-research.mjs); the earlier
  // resolve(products, '..', 'research') pattern pointed at a sibling
  // of the products root and silently created orphan handoff and job
  // files there, where neither the pipeline nor any UI would look.
  return products ? resolve(products, 'research') : '';
}

function truncateMessage(content) {
  const text = String(content || '').trim();
  if (text.length <= 2000) {
    return text;
  }

  return `${text.slice(0, 1997)}...`;
}

export async function recordDeferredInteractionDecision(options) {
  const sendCallback = options.sendCallback || sendDiscordInteractionCallback;
  const editResponse = options.editResponse || editDiscordInteractionResponse;
  const interaction = options.interaction;
  await sendCallback(interaction.id, interaction.token, {
    type: DISCORD_INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
  });

  let result;
  try {
    result = await options.record();
  } catch (error) {
    try {
      await editResponse(interaction.application_id, interaction.token, {
        content: truncateMessage(`${options.failurePrefix}: ${error.message}`),
      });
    } catch (responseError) {
      process.stderr.write(`Could not report deferred Discord decision failure: ${responseError.message}\n`);
    }
    return { result: null, error };
  }

  try {
    await editResponse(interaction.application_id, interaction.token, {
      content: truncateMessage(options.successContent(result)),
    });
  } catch (responseError) {
    process.stderr.write(`Could not complete deferred Discord decision response: ${responseError.message}\n`);
  }
  return { result, error: null };
}

function isCommandChannelMessage(message, config) {
  return Boolean(config?.channelIds?.commands && message?.channelId === config.channelIds.commands);
}

function hasMessageTextContent(message) {
  return Boolean(String(message?.content || '').trim());
}

function isImageAttachment(attachment) {
  return Boolean(attachment?.contentType && String(attachment.contentType).toLowerCase().startsWith('image/'));
}

function extractImageAttachments(message) {
  return Array.isArray(message?.attachments) ? message.attachments.filter((attachment) => isImageAttachment(attachment)) : [];
}

export function buildImageContextKey(message) {
  return `${message?.author?.id || ''}:${message?.channelId || ''}`;
}

export function mergeImageAttachments(primary = [], secondary = []) {
  const merged = [];
  const seen = new Set();

  for (const attachment of [...primary, ...secondary]) {
    const key = attachment?.id || attachment?.url || attachment?.filename || JSON.stringify(attachment || {});
    if (!key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    merged.push(attachment);
  }

  return merged;
}

export function attachImageContextToTasks(tasks = [], imageAttachments = []) {
  const mergedImages = mergeImageAttachments([], imageAttachments);
  if (mergedImages.length === 0) {
    return tasks;
  }

  for (const task of tasks) {
    const existingImages = Array.isArray(task?.image_attachments) ? task.image_attachments : [];
    const combined = mergeImageAttachments(existingImages, mergedImages);
    task.image_attachments = combined;
    task.image_attachment_count = combined.length;
    task.image_attachment_filenames = combined
      .map((attachment) => attachment?.filename || '')
      .filter(Boolean);
  }

  return tasks;
}

function buildImageContextUpdateEvents(tasks, imageAttachments) {
  return tasks.map((task) => ({
    channelKey: 'parsedTasks',
    type: 'task_context_update',
    body: `Linked ${imageAttachments.length} image attachment(s) to ${task.task_id}.`,
    metadata: {
      taskId: task.task_id,
      summary: task.summary,
      imageAttachmentCount: task.image_attachment_count || imageAttachments.length,
      imageAttachmentFilenames: task.image_attachment_filenames || imageAttachments.map((attachment) => attachment.filename || '').filter(Boolean),
    },
  }));
}

function hydrateApprovalOutcomeEvents(outboundEvents = [], pendingTask) {
  if (!pendingTask?.task_id) {
    return outboundEvents;
  }

  return outboundEvents.map((outboundEvent) => {
    if (outboundEvent?.type !== 'approval_outcome') {
      return outboundEvent;
    }

    const metadata = outboundEvent.metadata || {};
    return {
      ...outboundEvent,
      metadata: {
        ...metadata,
        status: metadata.status || (metadata.decision === 'approve' ? 'approved' : metadata.decision === 'reject' ? 'rejected' : ''),
        summary: metadata.summary || pendingTask.summary || '',
        targetAgent: metadata.targetAgent || pendingTask.target_agent || '',
        domain: metadata.domain || pendingTask.domain || '',
        priority: metadata.priority || pendingTask.priority || '',
        publicationId: metadata.publicationId || String(
          pendingTask?.poke_quizz_publication_review?.publicationId
          || pendingTask?.poke_quizz_feedback?.publicationId
          || pendingTask?.poke_quizz_delete?.publicationId
          || ''
        ).trim(),
        imageAttachmentCount: metadata.imageAttachmentCount || pendingTask.image_attachment_count || 0,
        imageAttachmentFilenames: metadata.imageAttachmentFilenames || pendingTask.image_attachment_filenames || [],
      },
    };
  });
}

function buildVoiceTranscriptEvent(message, transcriptionResult) {
  return {
    channelKey: 'parsedTasks',
    type: 'voice_transcript',
    body: `Transcript from ${message.author.displayName || message.author.username || message.author.id}: ${transcriptionResult.transcript}`,
    metadata: {
      sourceMessageId: message.messageId || '',
      confidence: transcriptionResult.confidence,
      language: transcriptionResult.language || '',
      segmentCount: transcriptionResult.segmentCount || 0,
    },
  };
}

function resolveTrackedTaskId(outboundEvent) {
  return outboundEvent?.metadata?.taskId || outboundEvent?.metadata?.task?.task_id || '';
}

function resolveTrackedPublicationId(outboundEvent) {
  return String(outboundEvent?.metadata?.publicationId || '').trim();
}

function buildTrackedOutboundEventKey(channelId, outboundEvent) {
  const publicationId = resolveTrackedPublicationId(outboundEvent);
  if (
    channelId
    && publicationId
    && (
      outboundEvent?.type === 'approval_outcome'
      || outboundEvent?.type === 'task_queue_update'
      || outboundEvent?.type === 'task_execution_result'
    )
  ) {
    return `${channelId}:publication:${publicationId}`;
  }

  const taskId = resolveTrackedTaskId(outboundEvent);
  if (!channelId || !taskId) {
    return '';
  }

  let stream = '';
  switch (outboundEvent.type) {
    case 'parsed_task_preview':
    case 'task_context_update':
      stream = 'parsed';
      break;
    case 'approval_request':
      stream = 'approval';
      break;
    case 'approval_outcome':
    case 'task_queue_update':
      stream = 'queue';
      break;
    case 'task_execution_result':
      stream = 'result';
      break;
    default:
      return '';
  }

  return `${channelId}:${stream}:${taskId}`;
}

export function resolveInteractionApprovalOrigin(interactionPayload, trackedTaskMessages, taskId) {
  const interactionChannelId = interactionPayload?.channel_id || '';
  const trackedApprovalKey = buildTrackedOutboundEventKey(interactionChannelId, {
    type: 'approval_request',
    metadata: { taskId },
  });
  const trackedApprovalMessage = trackedApprovalKey ? trackedTaskMessages.get(trackedApprovalKey) : null;
  const approvalMessageId = trackedApprovalMessage?.messageId || interactionPayload?.message?.id || '';

  return {
    interactionChannelId,
    approvalMessageId,
    approvalOrigin: (interactionChannelId && approvalMessageId)
      ? { channelId: interactionChannelId, messageId: approvalMessageId }
      : null,
  };
}

// Extract the tracked entries for a given task's approval message. Used
// after a successful lead-outreach send to know which Discord message to
// delete from the waiting-approval / outreach-followups thread. Exported
// so the deletion logic has a unit test — the key format is otherwise
// opaque and easy to mis-match.
export function findTrackedApprovalMessagesForTask(trackedMap, taskId) {
  const id = String(taskId || '').trim();
  if (!id) return [];
  const suffix = `:approval:${id}`;
  const results = [];
  for (const [key, tracked] of trackedMap.entries()) {
    if (!key.endsWith(suffix)) continue;
    if (!tracked?.channelId || !tracked?.messageId) continue;
    results.push({ key, channelId: tracked.channelId, messageId: tracked.messageId });
  }
  return results;
}

// Merge the two possible sources of "which Discord message to delete after a
// lead-outreach send completes" into a single list, deduplicated so we don't
// double-DELETE the same message. Prefers task.approval_origin (set by the
// button interaction handler at click time — works for approval messages
// posted by batch scripts that never flow through fanOutOutboundEvents) and
// falls back to trackedTaskMessages (used when the bot itself posted the
// approval via fanOutOutboundEvents).
export function collectApprovalDeleteTargets({ task, trackedMap = new Map() } = {}) {
  const seen = new Set();
  const results = [];
  const dedupeKey = (channelId, messageId) => `${channelId}:${messageId}`;
  const originChannelId = String(task?.approval_origin?.channelId || '').trim();
  const originMessageId = String(task?.approval_origin?.messageId || '').trim();
  if (originChannelId && originMessageId) {
    seen.add(dedupeKey(originChannelId, originMessageId));
    results.push({ channelId: originChannelId, messageId: originMessageId, key: null, source: 'approval_origin' });
  }
  const tracked = findTrackedApprovalMessagesForTask(trackedMap, task?.task_id);
  for (const entry of tracked) {
    if (seen.has(dedupeKey(entry.channelId, entry.messageId))) continue;
    seen.add(dedupeKey(entry.channelId, entry.messageId));
    results.push({ ...entry, source: 'tracked_messages' });
  }
  return results;
}

// Guard: only delete the original approval message when the outreach send
// truly went out. Rejects + failures keep their message so the operator
// has full context for triage. Non-outreach gmail sends (ops tools etc.)
// don't touch waiting-approval anyway.
export function isLeadOutreachSendComplete(execution, task) {
  return Boolean(
    execution
    && execution.outcome === 'completed'
    && String(execution.executionPlan?.action || '') === 'gmail_send_draft'
    && String(task?.lead_id || '').trim()
    && execution.executionResult?.report?.databaseReceiptPending !== true,
  );
}

// Last-resort fallback for the delete-on-send cleanup. If both
// `task.approval_origin` AND `trackedTaskMessages` came up empty — e.g.
// bot restarted after the approval card was posted, or the interaction
// payload didn't carry message.id (modal-submit path) — fetch the
// configured outreach-approval threads' recent messages and find the
// one whose content/embeds reference this taskId. Returns a target
// shaped like the other two sources so the delete loop treats it the
// same.
//
// Paginates backward through each thread via the `before` cursor until
// a match is found or `maxDepth` messages have been scanned. The
// default depth (1000 messages = 10 pages at Discord's 100-per-page
// cap) covers the realistic worst case — a batch-send of hundreds of
// drafts clicked days later in a chatty parent channel — without
// burning through rate limits on the common case where the card is on
// the first page.
//
// Pure function: `fetchChannelMessages(threadId, limit, { beforeId })`
// is injected for test coverage; production wires it to the Discord
// Get Channel Messages endpoint.
export async function searchApprovalMessageInThreads({
  taskId,
  threadIds = [],
  fetchChannelMessages,
  pageLimit = 100,
  maxDepth = 1000,
}) {
  const normalizedTaskId = String(taskId || '').trim();
  if (!normalizedTaskId || typeof fetchChannelMessages !== 'function') return null;
  for (const threadId of threadIds) {
    const normalizedThread = String(threadId || '').trim();
    if (!normalizedThread) continue;
    let scanned = 0;
    let beforeId = null;
    while (scanned < maxDepth) {
      let messages = [];
      try {
        messages = await fetchChannelMessages(normalizedThread, pageLimit, { beforeId });
      } catch {
        break; // skip this thread on error, try the next
      }
      if (!Array.isArray(messages) || messages.length === 0) break;
      for (const message of messages) {
        const content = String(message?.content || '');
        // Embeds carry title/description/fields where the taskId usually
        // shows up on these approval cards; stringify the whole array to
        // cover title, description, field names and field values at once.
        const embedBlob = Array.isArray(message?.embeds) ? JSON.stringify(message.embeds) : '';
        if (content.includes(normalizedTaskId) || embedBlob.includes(normalizedTaskId)) {
          return {
            channelId: normalizedThread,
            messageId: String(message?.id || ''),
            key: null,
            source: 'thread_search',
          };
        }
      }
      scanned += messages.length;
      if (messages.length < pageLimit) break; // reached the end of the channel
      // Discord returns messages newest-first; the oldest in this page
      // becomes the `before` cursor for the next page.
      beforeId = String(messages[messages.length - 1]?.id || '');
      if (!beforeId) break;
    }
  }
  return null;
}

function buildTaskDispatchBlockedEvents(task) {
  const reason = 'No executor is mapped for this request yet.';
  const publicationId = String(
    task?.poke_quizz_publication_review?.publicationId
    || task?.poke_quizz_feedback?.publicationId
    || task?.poke_quizz_delete?.publicationId
    || ''
  ).trim();

  return [
    {
      channelKey: 'taskQueue',
      type: 'task_queue_update',
      body: `${task.task_id} is blocked because no executor is mapped for this request yet.`,
      metadata: {
        taskId: task.task_id,
        status: 'blocked',
        summary: task.summary,
        priority: task.priority,
        targetAgent: task.target_agent,
        domain: task.domain,
        reason,
        publicationId,
      },
    },
    {
      channelKey: 'alerts',
      type: 'task_dispatch_blocked',
      body: `Dispatch blocked for ${task.task_id}: no executor is mapped for this request yet.`,
      metadata: {
        taskId: task.task_id,
        targetAgent: task.target_agent,
        domain: task.domain,
        reason,
      },
    },
  ];
}

export function prepareCommandTasksForExecution(
  result,
  message,
  {
    activeExecutionTaskId = '',
    executionQueueLength = 0,
    queueExecutableTask = () => ({
      taskId: '',
      state: 'no_executor',
      action: '',
      queuePosition: 0,
      blockedByTaskId: '',
    }),
    rememberPendingTaskIfNeeded = () => {},
    recordTaskStateChange = () => {},
    safeRecordMetric = () => {},
  } = {},
) {
  if (result?.route !== 'command') {
    return {
      tasks: [],
      runtimeOutboundEvents: [],
    };
  }

  const tasks = Array.isArray(result.normalizedTasks) && result.normalizedTasks.length > 0
    ? result.normalizedTasks
    : result.normalizedTask?.task_id
      ? [result.normalizedTask]
      : [];
  const queueBacklogBefore = (activeExecutionTaskId ? 1 : 0) + executionQueueLength;
  const executionStates = [];
  const runtimeOutboundEvents = [];

  for (const task of tasks) {
    safeRecordMetric('command_accepted', {
      taskId: task.task_id,
      domain: task.domain,
      priority: task.priority,
      approvalRequired: task.approval_required,
      targetAgent: task.target_agent,
      authorId: message?.author?.id || '',
      submittedBy: task.submitted_by,
      sourceType: task.source_type,
      estimatedInputTokens: estimateTextTokens(task.full_text),
      estimatedCostUsd: 0,
    });
    recordTaskStateChange(task, task.status);
    rememberPendingTaskIfNeeded(task);

    if (task.approval_required) {
      executionStates.push({
        taskId: task.task_id,
        state: 'awaiting_approval',
        action: '',
        queuePosition: 0,
        blockedByTaskId: '',
      });
      continue;
    }

    const executionState = queueExecutableTask(task);
    executionStates.push(executionState);
    if (executionState.state === 'no_executor') {
      runtimeOutboundEvents.push(...buildTaskDispatchBlockedEvents(task));
      safeRecordMetric('task_dispatch_blocked', {
        taskId: task.task_id,
        domain: task.domain || '',
        targetAgent: task.target_agent || '',
        reason: 'no_executor',
      });
      recordTaskStateChange(task, 'blocked', {
        reason: 'No executor is mapped for this request yet.',
      });
    }
  }

  result.commandRuntimeSummary = {
    taskCount: tasks.length,
    queueBacklogBefore,
    activeExecutionTaskId,
    executionStates,
    awaitingApprovalCount: executionStates.filter((item) => item.state === 'awaiting_approval').length,
    queuedCount: executionStates.filter((item) => item.state === 'queued').length,
    startingCount: executionStates.filter((item) => item.state === 'starting').length,
    noExecutorCount: executionStates.filter((item) => item.state === 'no_executor').length,
  };

  return {
    tasks,
    runtimeOutboundEvents,
  };
}

function isBlockedExecution(execution) {
  const report = execution?.executionResult?.report || {};
  const state = String(report.state || '').trim().toLowerCase();
  const severity = String(report.severity || '').trim().toLowerCase();
  if (report.paused === true || state === 'paused') {
    return false;
  }

  return report.blocked === true || severity === 'blocked' || state.startsWith('blocked');
}

function isPausedExecution(execution) {
  const report = execution?.executionResult?.report || {};
  const state = String(report.state || '').trim().toLowerCase();
  return report.paused === true || state === 'paused';
}

function isAwaitingApprovalExecution(execution) {
  const report = execution?.executionResult?.report || {};
  const state = String(report.state || '').trim().toLowerCase();
  return report.awaitingApproval === true || state === 'awaiting_approval';
}

function buildTranscribedTaskEvents(normalizedTask) {
  const task = normalizedTask.task;
  const outboundEvents = [
    {
      channelKey: 'systemLogs',
      type: 'accepted_transcribed_command',
      body: `Accepted transcribed ${task.task_id} from ${task.submitted_by}.`,
      metadata: { taskId: task.task_id },
    },
    {
      channelKey: 'parsedTasks',
      type: 'parsed_task_preview',
      body: `Parsed ${task.task_id} for ${task.target_agent}: ${task.summary}`,
      metadata: { task },
    },
    {
      channelKey: 'taskQueue',
      type: 'task_queue_update',
      body: `${task.task_id} is ${task.status} with priority ${task.priority}.`,
      metadata: {
        taskId: task.task_id,
        status: task.status,
        priority: task.priority,
        summary: task.summary,
        targetAgent: task.target_agent,
        domain: task.domain,
      },
    },
  ];

  const memoryWriteBackEvent = buildMemoryWriteBackCandidateEvent(task, normalizedTask.writeBackCandidates);
  if (memoryWriteBackEvent) {
    outboundEvents.push(memoryWriteBackEvent);
  }

  if (task.approval_required) {
    outboundEvents.push({
      channelKey: 'approvals',
      type: 'approval_request',
      body: `Approval needed for ${task.task_id}: ${task.summary}`,
      metadata: {
        taskId: task.task_id,
        approvalReason: task.approval_reason,
        responsePattern: ['approve TASK-123', 'reject TASK-123 because <reason>'],
      },
    });
  }

  return outboundEvents;
}

function channelMention(channelId, fallbackLabel) {
  return channelId ? `<#${channelId}>` : fallbackLabel;
}

function buildSourceAcknowledgement(result, config) {
  if (!result?.accepted) {
    return '';
  }

  if (result.route === 'command') {
    const tasks = Array.isArray(result.normalizedTasks) && result.normalizedTasks.length > 0
      ? result.normalizedTasks
      : result.normalizedTask?.task_id
        ? [result.normalizedTask]
        : [];
    const parsedTasksChannel = channelMention(config?.channelIds?.parsedTasks, '#parsed-tasks');
    const approvalsChannel = channelMention(config?.channelIds?.approvals, '#approvals');
    const runtimeSummary = result.commandRuntimeSummary || {};

    if (tasks.length > 1) {
      if (runtimeSummary.awaitingApprovalCount > 0) {
        return `Accepted ${tasks.length} tasks. Parsed tasks posted to ${parsedTasksChannel}. Approval requests posted to ${approvalsChannel}.`;
      }

      return `Accepted ${tasks.length} tasks. Parsed tasks posted to ${parsedTasksChannel}.`;
    }

    if (tasks[0]?.task_id) {
      if (tasks[0].approval_required) {
        return `Accepted ${tasks[0].task_id}. Parsed task posted to ${parsedTasksChannel}. Approval request posted to ${approvalsChannel}.`;
      }

      return `Accepted ${tasks[0].task_id}. Parsed task posted to ${parsedTasksChannel}.`;
    }
  }

  if (result.route === 'approval' && result.decision?.taskId) {
    return `Registered ${result.decision.decision} for ${result.decision.taskId}.`;
  }

  if (result.route === 'help' && result.helpTopic === 'commands') {
    return 'Showing the current operator command guide.';
  }

  if (result.route === 'voice') {
    return 'Voice note accepted. Transcription handoff prepared.';
  }

  return '';
}

function normalizeDiscordMessage(message) {
  return {
    guildId: message.guild_id || '',
    channelId: message.channel_id || '',
    messageId: message.id || '',
    content: message.content || '',
    attachments: Array.isArray(message.attachments)
      ? message.attachments.map((attachment) => ({
          id: attachment.id || '',
          url: attachment.url || '',
          proxyUrl: attachment.proxy_url || '',
          filename: attachment.filename || '',
          contentType: attachment.content_type || '',
          size: attachment.size || 0,
        }))
      : [],
    author: {
      id: message.author?.id || '',
      username: message.author?.username || '',
      displayName: message.member?.nick || message.author?.global_name || message.author?.username || '',
      roleIds: Array.isArray(message.member?.roles) ? message.member.roles : [],
      isOperator: false,
    },
  };
}

async function postChannelMessage(token, channelId, payloadOrContent) {
  if (!channelId || !payloadOrContent) {
    return null;
  }

  const body = upgradeLegacyDiscordPayload(
    typeof payloadOrContent === 'string'
      ? { content: payloadOrContent }
      : payloadOrContent
  );

  return sendDiscordApiRequest(token, `/channels/${channelId}/messages`, body);
}

async function fanOutOutboundEvents(token, config, outboundEvents = [], trackedMessages = new Map()) {
  for (const outboundEvent of outboundEvents) {
    if (!outboundEvent) {
      continue;
    }
    const targetChannelId = config.channelIds[outboundEvent.channelKey];
    if (!targetChannelId) {
      process.stderr.write(`No Discord channel mapped for outbound key '${outboundEvent.channelKey}'.\n`);
      continue;
    }

    if (outboundEvent.type === 'approval_request') {
      outboundEvent.metadata = {
        ...outboundEvent.metadata,
        approverMentions: buildApprovalMentions(config),
        approverUserIds: config.operatorUserIds || [],
        approverRoleIds: config.operatorRoleId ? [config.operatorRoleId] : [],
      };
    }

    const body = upgradeLegacyDiscordPayload(buildOutboundEventDiscordPayload(outboundEvent));

    if (outboundEvent.type === 'approval_request' && outboundEvent.metadata?.taskId) {
      body.components = buildApprovalButtons(outboundEvent.metadata.taskId, {
        approveDisabled: outboundEvent.metadata.approvalBlocked === true
          || outboundEvent.metadata.approvalResolved === true,
        rejectDisabled: outboundEvent.metadata.approvalResolved === true,
        isEmailAction: Boolean(outboundEvent.metadata?.emailTo),
        approveLabel: outboundEvent.metadata?.approveLabel || '',
        rejectLabel: outboundEvent.metadata?.rejectLabel || '',
      });
    }

    const trackedKey = buildTrackedOutboundEventKey(targetChannelId, outboundEvent);
    const existingMessage = trackedKey ? trackedMessages.get(trackedKey) : null;

    if (existingMessage?.messageId) {
      try {
        const updated = await sendDiscordApiRequest(
          token,
          `/channels/${targetChannelId}/messages/${existingMessage.messageId}`,
          body,
          'PATCH'
        );

        if (updated?.id) {
          trackedMessages.set(trackedKey, {
            channelId: targetChannelId,
            messageId: updated.id,
          });
        }
        continue;
      } catch (error) {
        process.stderr.write(
          `Could not update tracked Discord message ${existingMessage.messageId} for ${trackedKey}: ${error.message}\n`
        );
      }
    }

    const created = await sendDiscordApiRequest(token, `/channels/${targetChannelId}/messages`, body);
    if (trackedKey && created?.id) {
      trackedMessages.set(trackedKey, {
        channelId: targetChannelId,
        messageId: created.id,
      });
    }
  }
}

function buildApprovalMentions(config) {
  if (Array.isArray(config.operatorUserIds) && config.operatorUserIds.length > 0) {
    return config.operatorUserIds.map((userId) => `<@${userId}>`).join(' ');
  }

  if (config.operatorRoleId) {
    return `<@&${config.operatorRoleId}>`;
  }

  return '';
}

function createGatewayConnection() {
  return new WebSocket(DISCORD_GATEWAY_URL);
}

function computeElapsedMs(timestamp) {
  if (!timestamp) {
    return 0;
  }

  const parsed = new Date(timestamp).getTime();
  if (!Number.isFinite(parsed)) {
    return 0;
  }

  return Math.max(0, Date.now() - parsed);
}

function estimateTextTokens(text) {
  const normalized = String(text || '').trim();
  if (!normalized) {
    return 0;
  }

  return Math.max(1, Math.ceil(normalized.length / 4));
}

export async function runLiveDiscordBot(config) {
  assertLiveRuntimeConfig(config);

  const token = config.env.DISCORD_BOT_TOKEN;
  const resolvedApprovals = new Map();
  const pendingTasks = new Map(
    loadPersistedPendingTasks(config).map((task) => [task.task_id, task])
  );
  const executionQueue = [];
  const pendingImageContexts = new Map();
  const recentCommandTaskContexts = new Map();
  const trackedTaskMessages = new Map();
  let sessionState = createEmptySessionState();
  let sequence = null;
  let heartbeatTimer = null;
  let initialHeartbeatTimer = null;
  let activeSocket = null;
  let shuttingDown = false;
  let reconnectTimer = null;
  let lastHeartbeatAck = true;
  let resumeNextConnection = false;
  let activeExecutionTaskId = '';
  let executionDrainPromise = null;

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    if (initialHeartbeatTimer) {
      clearTimeout(initialHeartbeatTimer);
      initialHeartbeatTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (shuttingDown || reconnectTimer) {
      return;
    }

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, 5000);
  };

  const sendGatewayPayload = (payload) => {
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      return;
    }

    activeSocket.send(JSON.stringify(payload));
  };

  const sendHeartbeat = () => {
    if (!lastHeartbeatAck) {
      process.stderr.write('Discord heartbeat ACK timeout. Terminating socket and attempting resume.\n');
      resumeNextConnection = hasResumableSession(sessionState, sequence);
      activeSocket?.terminate();
      return;
    }

    lastHeartbeatAck = false;
    sendGatewayPayload({ op: 1, d: sequence });
  };

  const identify = () => {
    process.stdout.write('Discord gateway identify requested.\n');
    sendGatewayPayload({
      op: 2,
      d: {
        token,
        intents: GATEWAY_INTENTS,
        properties: {
          os: process.platform,
          browser: 'ruflo',
          device: 'ruflo',
        },
      },
    });
  };

  const resume = () => {
    process.stdout.write('Discord gateway resume requested.\n');
    sendGatewayPayload({
      op: 6,
      d: {
        token,
        session_id: sessionState.sessionId,
        seq: sequence,
      },
    });
  };

  const connect = () => {
    const gatewayUrl = resumeNextConnection && sessionState.resumeGatewayUrl
      ? buildGatewayConnectionUrl(sessionState.resumeGatewayUrl)
      : buildGatewayConnectionUrl(DISCORD_GATEWAY_URL);

    activeSocket = new WebSocket(gatewayUrl);

    activeSocket.on('open', () => {
      process.stdout.write(`Discord gateway connected (${resumeNextConnection ? 'resume' : 'identify'} mode).\n`);
    });

    activeSocket.on('message', async (rawMessage) => {
      try {
        const payload = JSON.parse(rawMessage.toString());

        if (payload.s !== null && payload.s !== undefined) {
          sequence = payload.s;
        }

        if (payload.op === 10) {
          clearHeartbeat();
          lastHeartbeatAck = true;
          const heartbeatInterval = payload.d.heartbeat_interval;
          const initialDelay = Math.floor(heartbeatInterval * Math.random());
          heartbeatTimer = setInterval(sendHeartbeat, heartbeatInterval);
          initialHeartbeatTimer = setTimeout(sendHeartbeat, initialDelay);

          if (resumeNextConnection && hasResumableSession(sessionState, sequence)) {
            resume();
          } else {
            resumeNextConnection = false;
            identify();
          }
          return;
        }

        if (payload.op === 11) {
          lastHeartbeatAck = true;
          return;
        }

        if (payload.op === 1) {
          sendHeartbeat();
          return;
        }

        if (payload.op === 7) {
          process.stderr.write('Discord gateway requested reconnect.\n');
          resumeNextConnection = hasResumableSession(sessionState, sequence);
          activeSocket?.close();
          return;
        }

        if (payload.op === 9) {
          const resumable = payload.d === true;
          process.stderr.write(`Discord gateway invalid session (resumable=${resumable}).\n`);
          resumeNextConnection = resumable && hasResumableSession(sessionState, sequence);
          if (!resumable) {
            sessionState = createEmptySessionState();
            sequence = null;
          }
          activeSocket?.close();
          return;
        }

        if (payload.op !== 0) {
          return;
        }

        if (payload.t === 'READY') {
          sessionState = {
            sessionId: payload.d.session_id || '',
            resumeGatewayUrl: payload.d.resume_gateway_url || '',
          };
          resumeNextConnection = false;
          process.stdout.write(`Discord bot ready as ${payload.d.user?.username || 'bot'}.\n`);
          safeRecordMetric('discord_runtime_ready', {
            user: payload.d.user?.username || 'bot',
            sessionId: payload.d.session_id || '',
          });
          if (config.channelIds.systemLogs) {
            await postChannelMessage(token, config.channelIds.systemLogs, buildNoticeDiscordPayload({
              title: 'System Log',
              description: 'Discord bot up and running on Mac Mini.',
            }));
          }
          // Backfill digital-asset pack review cards so packs posted
          // before this deploy pick up new button layouts (Expand Pack,
          // post-publish iteration buttons) without operator action.
          // Fire-and-forget so the gateway main loop isn't blocked; the
          // backfill is internally rate-limited.
          Promise.resolve().then(() => backfillDigitalAssetPackCards({
            runtimeConfig: config,
            discordRequest: digitalAssetDiscordRequest,
          })).then((result) => {
            process.stdout.write(
              `Pack card backfill: ${result.patched}/${result.attempted} patched, `
              + `${result.skipped} skipped, ${result.errors} errors (${result.reason}).\n`,
            );
          }).catch((error) => {
            process.stderr.write(`Pack card backfill failed: ${error.message}\n`);
          });
          return;
        }

        if (payload.t === 'RESUMED') {
          resumeNextConnection = false;
          process.stdout.write('Discord gateway resumed previous session.\n');
          return;
        }

        if (payload.t === 'INTERACTION_CREATE') {
          if (isManualImageGenerationInteraction(payload.d)) {
            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
              data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
            });
            try {
              assertManualImageOperator(payload.d, config);
              const manualConfig = resolveManualImageGenerationConfig(config);
              const request = parseManualImageGenerationRequest(payload.d);
              const queued = await enqueueManualImageGenerationJob({
                config: manualConfig,
                request,
              });
              let job = queued.job;
              if (!job.status_message_id) {
                const statusMessage = await postManualImageQueuedStatus({
                  runtimeConfig: config,
                  job,
                });
                job = await bindManualImageStatusMessage(queued.path, {
                  channelId: request.channel_id,
                  messageId: statusMessage.id,
                });
              }
              const workerScheduled = scheduleManualImageGenerationWorker(manualConfig.archiveRoot);
              await editDiscordInteractionResponse(payload.d.application_id, payload.d.token, {
                content: workerScheduled
                  ? `Queued local image job \`${job.job_id}\`. Progress and results will update in <#${request.channel_id}>.`
                  : `Job \`${job.job_id}\` is durably queued, but its worker could not start. Startup recovery will retry it.`,
              });
            } catch (error) {
              await editDiscordInteractionResponse(payload.d.application_id, payload.d.token, {
                content: truncateMessage(`Manual image generation was not queued: ${error.message}`),
              });
            }
            return;
          }

          const slashCommandMessage = normalizeSupportedSlashCommandInteraction(payload.d);
          if (slashCommandMessage) {
            const result = processDiscordEvent(slashCommandMessage, config);
            const { runtimeOutboundEvents } = prepareCommandTasksForExecution(result, slashCommandMessage, {
              activeExecutionTaskId,
              executionQueueLength: executionQueue.length,
              queueExecutableTask,
              rememberPendingTaskIfNeeded,
              recordTaskStateChange,
              safeRecordMetric,
            });
            const acknowledgement = result.accepted
              ? buildSourceAcknowledgement(result, config)
              : result.reason || 'Slash command request was rejected.';

            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
              data: result.accepted
                ? {
                    ...buildAcknowledgementDiscordPayload(result, acknowledgement, config),
                    flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                  }
                : {
                    content: truncateMessage(acknowledgement),
                    flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                  },
            });

            const outboundEvents = result.route === 'command'
              ? [...(result.outboundEvents || []), ...runtimeOutboundEvents]
              : (result.outboundEvents || []);
            if (outboundEvents.length > 0) {
              await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);
            }

            if (result.route === 'command') {
              ensureExecutionDrain();
            }
            return;
          }

          const expansionModalRequest = getAssetExpansionModalRequest(payload.d);
          if (expansionModalRequest) {
            try {
              const modal = await prepareAssetExpansionReviewModal({ interaction: payload.d, config });
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_MODAL,
                data: modal,
              });
            } catch (error) {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: truncateMessage(`Could not open expansion review: ${error.message}`),
                  flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                },
              });
            }
            return;
          }

          const digitalAssetModalRequest = getDigitalAssetReviewModalRequest(payload.d);
          if (digitalAssetModalRequest) {
            try {
              const modal = await prepareDigitalAssetReviewModal({ interaction: payload.d, config });
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_MODAL,
                data: modal,
              });
            } catch (error) {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: truncateMessage(`Could not open package review: ${error.message}`),
                  flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                },
              });
            }
            return;
          }

          const themeModalRequest = getItchThemeModalRequest(payload.d);
          if (themeModalRequest) {
            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_MODAL,
              data: buildItchThemeFeedbackModal(themeModalRequest),
            });
            return;
          }

          if (isItchThemeReviewInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const decision = await recordItchThemeDecision({ interaction: payload.d, config });
                if (!decision) throw new Error('Unsupported itch.io theme review action.');
                return decision;
              },
              failurePrefix: 'Theme decision was not recorded',
              successContent: (decision) => decision.row.decision === 'approve'
                  ? 'Theme approval recorded. Draft workflows queue the exact theme for application and verification automatically.'
                  : 'Theme feedback recorded. ORION is preparing a revised local candidate; the itch.io page remains unchanged.',
            });
            if (error) return;
            let continuation = null;
            let revision = null;
            let workerScheduled = false;
            if (recorded.row.decision === 'approve') {
              continuation = await queueMarketplaceSetupAfterThemeApproval({
                archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
                themeDecision: recorded,
              });
              workerScheduled = continuation?.reused === true
                || scheduleMarketplaceSetupWorker(continuation?.statePath);
            } else {
              revision = await queueItchThemeRevision({
                archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
                productSlug: recorded.state.product_slug,
              });
            }
            const currentMessage = await sendDiscordApiRequest(
              token,
              `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
              undefined,
              'GET',
            );
            await sendDiscordApiRequest(
              token,
              `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
              {
                ...recorded.messagePatch,
                ...(revision ? {
                  content: `Theme feedback recorded. Generating revision **${revision.state.revision_number}** locally; the itch.io page remains unchanged.`,
                } : {}),
                embeds: buildItchThemeReviewEmbeds(recorded.state, recorded.row.decision, recorded.actor),
                attachments: currentMessage.attachments,
              },
              'PATCH',
            );
            if (revision) {
              workerScheduled = revision.state.status !== 'queued'
                || scheduleItchThemeRevisionWorker(revision.statePath);
              if (!workerScheduled) {
                await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                  {
                    content: 'Theme revision is durably queued, but its worker could not be started. It will be recovered after the next bot restart.',
                  },
                  'PATCH',
                );
              }
            }
            if (continuation && !continuation.reused) {
              await sendDiscordApiRequest(
                token,
                `/channels/${continuation.channelId}/messages/${continuation.messageId}`,
                workerScheduled ? continuation.messagePatch : {
                  ...continuation.messagePatch,
                  content: 'Theme application is durably queued, but its worker could not be started. It will be recovered after the next bot restart.',
                },
                'PATCH',
              );
            }
            return;
          }

          if (isResearchReviewInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const decision = await recordResearchReviewDecision({ interaction: payload.d, config });
                if (!decision) throw new Error('Unsupported research review action.');
                return decision;
              },
              failurePrefix: 'Research decision was not recorded',
              successContent: (decision) => decision.review.decision === 'approve_handoff'
                  ? decision.generationQueued
                    ? 'Research handoff approved. Local generation was queued; no marketplace action was authorized.'
                    : 'Extension handoff approved. Generation remains blocked pending its versioned recipe.'
                  : decision.review.decision === 'monitor'
                    ? 'Recommendation kept in monitoring.'
                    : 'Research recommendation rejected.',
            });
            if (error) return;
            const workerScheduled = !recorded.generationQueued
              || scheduleResearchGenerationWorker(recorded.generationJobPath);
            // Monitor and reject outcomes delete the original research
            // card so the operator never confuses it with a later card
            // that the research pipeline re-posts for the same
            // recommendation_id. Approve keeps the card patched with
            // link-only / status content as an audit trail.
            if (recorded.deleteMessage) {
              try {
                await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                  undefined,
                  'DELETE',
                );
              } catch (deleteError) {
                process.stderr.write(
                  `Could not delete resolved research card ${recorded.messageId}: ${deleteError.message}\n`,
                );
              }
            } else {
              await sendDiscordApiRequest(
                token,
                `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                workerScheduled ? recorded.messagePatch : {
                  ...recorded.messagePatch,
                  content: 'Generation is durably queued, but the worker could not be started. No marketplace action occurred.',
                },
                'PATCH',
              );
            }
            return;
          }

          if (isMarketplaceSetupInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const request = await recordMarketplaceSetupRequest({ interaction: payload.d, config });
                if (!request) throw new Error('Unsupported marketplace setup action.');
                return request;
              },
              failurePrefix: 'Marketplace setup was not queued',
              successContent: () => 'Marketplace setup queued. ORION will create or reconcile the itch.io draft, upload the package, verify it, and then post a separate publication gate.',
            });
            if (error) return;
            const workerScheduled = scheduleMarketplaceSetupWorker(recorded.statePath);
            await sendDiscordApiRequest(
              token,
              `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
              workerScheduled ? recorded.messagePatch : {
                ...recorded.messagePatch,
                content: 'Marketplace setup is durably queued, but its worker could not be started. It will be recovered after the next bot restart.',
              },
              'PATCH',
            );
            return;
          }

          if (isDigitalAssetDistributionInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const decision = await recordDigitalAssetDistributionDecision({
                  interaction: payload.d,
                  config,
                });
                if (!decision) throw new Error('Unsupported digital asset distribution action.');
                return decision;
              },
              failurePrefix: 'Distribution decision was not recorded',
              successContent: (decision) => decision.row.decision === 'approve_publish'
                  ? 'Distribution approval recorded. Publication is queued for the exact verified itch.io draft.'
                  : 'The package will remain an itch.io draft.',
            });
            if (error) return;
            const publicationScheduled = recorded.row.decision !== 'approve_publish'
              || scheduleItchPublicationWorker(recorded.statePath);
            const currentMessage = await sendDiscordApiRequest(
              token,
              `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
              undefined,
              'GET',
            );
            await sendDiscordApiRequest(
              token,
              `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
              {
                ...recorded.messagePatch,
                ...(!publicationScheduled ? {
                  content: 'Publication is durably approved, but its worker could not be started. It will be recovered after the next bot restart.',
                } : {}),
                embeds: buildDistributionReviewEmbeds(currentMessage?.embeds, recorded.state, recorded.actor),
              },
              'PATCH',
            );
            return;
          }

          if (isAssetExpansionReviewInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const decision = await recordAssetExpansionReviewDecision({ interaction: payload.d, config });
                if (!decision) throw new Error('Unsupported asset expansion review action.');
                return decision;
              },
              failurePrefix: 'Expansion decision was not recorded',
              successContent: (decision) => decision.row.decision === 'approve'
                  ? 'Expansion approved. The versioned buyer package and storefront-media review are being queued; the public package is unchanged.'
                  : `Recorded ${decision.row.decision.toUpperCase()} for this expansion proposal.`,
            });
            if (error) return;
            let continuation = null;
            let workerScheduled = true;
            if (recorded.row.decision === 'approve') {
              try {
                continuation = await queueApprovedAssetExpansionRelease({ statePath: recorded.statePath });
                workerScheduled = continuation.reused === true
                  || scheduleAssetExpansionReleaseWorker(continuation.statePath);
              } catch (queueError) {
                workerScheduled = false;
                process.stderr.write(`Could not queue asset expansion release: ${queueError.message}\n`);
              }
            }
            try {
              const currentMessage = await sendDiscordApiRequest(
                token,
                `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                undefined,
                'GET',
              );
              await sendDiscordApiRequest(
                token,
                `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                {
                  ...recorded.messagePatch,
                  embeds: continuation
                    ? buildAssetExpansionReleaseJobEmbeds(buildResolvedAssetExpansionReviewEmbeds(
                      currentMessage?.embeds,
                      recorded.decision,
                      recorded.actor,
                    ), continuation.state)
                    : buildResolvedAssetExpansionReviewEmbeds(
                      currentMessage?.embeds,
                      recorded.decision,
                      recorded.actor,
                    ),
                  ...(!workerScheduled ? {
                    content: 'The approval is durable, but the package worker could not start. Startup recovery will retry it after the next bot restart.',
                  } : {}),
                  attachments: currentMessage.attachments,
                },
                'PATCH',
              );
              for (const assetPatch of recorded.assetMessagePatches || []) {
                if (!assetPatch.messageId) continue;
                const assetMessage = await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.threadId}/messages/${assetPatch.messageId}`,
                  undefined,
                  'GET',
                );
                await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.threadId}/messages/${assetPatch.messageId}`,
                  {
                    embeds: buildResolvedExpansionAssetEmbeds(
                      assetMessage?.embeds,
                      assetPatch,
                      recorded.actor,
                    ),
                    components: [],
                  },
                  'PATCH',
                );
              }
            } catch (error) {
              process.stderr.write(`Could not update expansion review message ${recorded.messageId}: ${error.message}\n`);
            }
            return;
          }

          if (isDigitalAssetReviewInteraction(payload.d)) {
            const { result: recorded, error } = await recordDeferredInteractionDecision({
              interaction: payload.d,
              record: async () => {
                const decision = await recordDigitalAssetReviewDecision({
                  interaction: payload.d,
                  config,
                });
                if (!decision) throw new Error('Unsupported digital asset review action.');
                return decision;
              },
              failurePrefix: 'Digital asset decision was not recorded',
              successContent: (decision) => decision.nextAction === 'marketplace_setup'
                ? `Package revision ${decision.row.review_revision} approved creatively. It is ready for a separate marketplace setup step; nothing was published.`
                : decision.nextAction === 'distribution_review'
                  ? `Package revision ${decision.row.review_revision} approved. The separate publication gate is being prepared; the current public release is unchanged.`
                : decision.nextAction === 'asset_revision'
                  ? `Revision requested for ${decision.row.affected_asset_ids.length} asset(s). The rejected files are being deleted and regenerated; you'll see the refreshed previews back in this thread with new review buttons.`
                : decision.nextAction === 'pack_expansion'
                  ? `Pack expansion queued. The new asset specs are being generated and the pack will be re-posted here for a fresh review once the cover and previews rebuild.`
                : `Recorded ${decision.row.decision.toUpperCase()} for package revision ${decision.row.review_revision}.`,
            });
            if (error) return;
            try {
              const currentMessage = await sendDiscordApiRequest(
                token,
                `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                undefined,
                'GET',
              );
              await sendDiscordApiRequest(
                token,
                `/channels/${recorded.channelId}/messages/${recorded.messageId}`,
                {
                  ...recorded.messagePatch,
                  embeds: buildResolvedDigitalAssetReviewEmbeds(
                    currentMessage?.embeds,
                    recorded.decision,
                    recorded.actor,
                  ),
                },
                'PATCH',
              );
              for (const assetPatch of recorded.assetMessagePatches || []) {
                if (!assetPatch.messageId) continue;
                const assetMessage = await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.threadId}/messages/${assetPatch.messageId}`,
                  undefined,
                  'GET',
                );
                await sendDiscordApiRequest(
                  token,
                  `/channels/${recorded.threadId}/messages/${assetPatch.messageId}`,
                  {
                    embeds: buildResolvedAssetReviewEmbeds(
                      assetMessage?.embeds,
                      assetPatch,
                      recorded.actor,
                    ),
                    components: [],
                  },
                  'PATCH',
                );
              }
              if (recorded.nextAction === 'marketplace_setup') {
                await postMarketplaceSetupReview({
                  runtimeConfig: config,
                  outputRoot: config.env.DIGITAL_ASSET_ARCHIVE_ROOT,
                  slug: recorded.productSlug,
                });
              } else if (recorded.nextAction === 'distribution_review') {
                const continuation = await queueDigitalAssetDistributionPreparation({
                  outputRoot: config.env.DIGITAL_ASSET_ARCHIVE_ROOT,
                  slug: recorded.productSlug,
                  releaseVersion: recorded.releaseVersion,
                });
                if (!continuation.reused) {
                  scheduleDigitalAssetDistributionPreparationWorker(continuation.statePath);
                }
              } else if (recorded.nextAction === 'asset_revision') {
                // Operator submitted request_changes on specific assets.
                // The worker deletes those files, mutates their baked
                // prompts to carry the reason, regenerates only the
                // deleted assets, repackages cover/preview/manifest,
                // bumps review_revision, clears last_decision, and
                // re-posts the asset messages with fresh review buttons.
                scheduleAssetRevisionWorker({
                  outputRoot: config.env.DIGITAL_ASSET_ARCHIVE_ROOT,
                  slug: recorded.productSlug,
                });
              } else if (recorded.nextAction === 'pack_expansion') {
                // Operator submitted expand_pack with new asset plans.
                // The worker appends them to the originating opportunity,
                // regenerates only the new assets (existing ones are
                // reused via loadReusableAsset), repackages the pack,
                // bumps review_revision, and re-posts the overview with
                // fresh review buttons.
                schedulePackExpansionWorker({
                  outputRoot: config.env.DIGITAL_ASSET_ARCHIVE_ROOT,
                  slug: recorded.productSlug,
                });
              }
            } catch (error) {
              process.stderr.write(
                `Could not update digital asset review message ${recorded.messageId}: ${error.message}\n`,
              );
            }
            return;
          }

          const approvalModalRequest = getApprovalModalRequest(payload.d);
          if (approvalModalRequest) {
            const modal = buildApprovalDecisionModal(
              approvalModalRequest.decision,
              approvalModalRequest.taskId,
            );
            if (!modal) {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: approvalModalRequest.decision === 'delete'
                    ? 'Could not open the delete confirmation form for this approval.'
                    : 'Could not open the reject feedback form for this approval.',
                  flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                },
              });
              return;
            }

            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_MODAL,
              data: modal,
            });
            return;
          }

          const approvalMessage = normalizeInteractionAsApprovalMessage(payload.d);
          if (!approvalMessage) {
            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                content: 'This button is not supported by the current bot runtime.',
                flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
              },
            });
            return;
          }
          if (approvalMessage.validationError) {
            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                content: truncateMessage(approvalMessage.validationError),
                flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
              },
            });
            return;
          }

          const result = processDiscordEvent(approvalMessage, config);
          if (result.route === 'approval' && result.decision?.taskId) {
            result.decision.messageId = approvalMessage.messageId || payload.d.message?.id || '';
          }
          const actorName = approvalMessage.author.displayName || approvalMessage.author.username || approvalMessage.author.id || 'operator';
          let pendingApprovalTask = null;

          if (result.route === 'approval' && result.decision?.taskId) {
            const existingResolution = resolvedApprovals.get(result.decision.taskId);
            if (existingResolution) {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: truncateMessage(
                    `${result.decision.taskId} was already resolved as ${existingResolution.decision.toUpperCase()} by ${existingResolution.actor}.`
                  ),
                  flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
                },
              });
              return;
            }
          }

          const acknowledgement = result.accepted
            ? buildSourceAcknowledgement(result)
            : result.reason || 'Approval action was rejected.';
          let interactionApprovalOrigin = {
            interactionChannelId: '',
            approvalMessageId: '',
            approvalOrigin: null,
          };

          if (result.accepted && result.route === 'approval' && result.decision?.taskId) {
            pendingApprovalTask = pendingTasks.get(result.decision.taskId)
              || findPersistedPendingTask(config, result.decision.taskId);
            interactionApprovalOrigin = resolveInteractionApprovalOrigin(
              payload.d,
              trackedTaskMessages,
              result.decision.taskId,
            );
            result.decision.actor = actorName;
            result.decision.actorId = approvalMessage.author?.id || '';
            result.decision.channelId = interactionApprovalOrigin.interactionChannelId || '';
            result.decision.messageId = result.decision.messageId
              || interactionApprovalOrigin.approvalMessageId
              || '';
            result.decision.interactionId = payload.d.id || '';
            const isClippingCampaignDecision = isClippingCampaignDecisionTask(pendingApprovalTask);
            const isClippingPreviewDecision = isClippingPreviewDecisionTask(pendingApprovalTask);
            const isClippingPublishSubmitDecision = isClippingPublishSubmitDecisionTask(pendingApprovalTask);
            const isClippingDecision = isClippingCampaignDecision
              || isClippingPreviewDecision
              || isClippingPublishSubmitDecision;
            if (isClippingDecision) {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
                data: { flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
              });
            }
            try {
              const domainDecision = await persistClippingCampaignDecision({
                task: pendingApprovalTask,
                decision: result.decision,
                config,
              });
              result.decision.clippingDecisionPersisted = Boolean(domainDecision);
              result.decision.clippingSourceJobId = domainDecision?.source_job_id || '';
              result.decision.clippingSourceJobStatus = domainDecision?.source_job_status || 'missing';
              const previewDecision = await persistClippingPreviewDecision({
                task: pendingApprovalTask,
                decision: result.decision,
                config,
              });
              result.decision.clippingPreviewDecisionPersisted = Boolean(previewDecision);
              result.decision.clippingPreviewCleanupRequired = previewDecision?.cleanupRequired === true;
              const publishSubmitDecision = await persistClippingPublishSubmitDecision({
                task: pendingApprovalTask,
                decision: result.decision,
                config,
              });
              result.decision.clippingPublishSubmitDecisionPersisted = Boolean(publishSubmitDecision);
              result.decision.clippingPublishSubmitCleanupRequired = publishSubmitDecision?.cleanupRequired === true;
              result.decision.clippingPublishSubmitManifest = publishSubmitDecision?.manifest || null;
              result.decision.clippingPublishSubmitJobId = publishSubmitDecision?.job?.id || '';
            } catch (error) {
              const content = truncateMessage(
                isClippingPublishSubmitDecision
                  ? `Publish & Submit decision was not accepted: ${publicClippingPublishSubmitDecisionError(error)}`
                  : isClippingPreviewDecision
                  ? `Clip decision was not accepted: ${publicClippingPreviewDecisionError(error)}`
                  : `Campaign decision was not accepted: ${publicClippingDecisionError(error)}`,
              );
              if (isClippingDecision) {
                await editDiscordInteractionResponse(payload.d.application_id, payload.d.token, { content });
              } else {
                await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                  type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
                  data: { content, flags: DISCORD_MESSAGE_FLAG_EPHEMERAL },
                });
              }
              return;
            }
            resolvedApprovals.set(result.decision.taskId, {
              decision: result.decision.decision,
              actor: actorName,
            });
            const approvalWaitMs = computeElapsedMs(pendingApprovalTask?.submitted_at);
            safeRecordMetric('approval_button_resolution', {
              taskId: result.decision.taskId,
              decision: result.decision.decision,
              actor: actorName,
              actorId: approvalMessage.author?.id || '',
              approvalWaitMs,
              sourceType: pendingApprovalTask?.source_type || '',
              automationType: pendingApprovalTask?.automation_type || '',
            });
            safeRecordMetric('approval_decision_received', {
              taskId: result.decision.taskId,
              decision: result.decision.decision,
              actor: actorName,
              actorId: approvalMessage.author?.id || '',
              source: 'button',
              approvalWaitMs,
              sourceType: pendingApprovalTask?.source_type || '',
              automationType: pendingApprovalTask?.automation_type || '',
              countTowardHumanTaskLatency: !pendingApprovalTask?.automation_type,
            });

            // Ack immediately with a bare deferred update (valid for both
            // MESSAGE_COMPONENT and MODAL_SUBMIT), then do the actual edit as
            // a direct REST PATCH fetched fresh from Discord. payload.d.message
            // is reliably present for a direct button click but NOT for a
            // MODAL_SUBMIT interaction (the reject-with-feedback path) — that
            // gap is why content/buttons updated on reject but the embed color
            // stayed yellow: embeds silently evaluated to undefined and got
            // dropped from the interaction-callback body, which Discord then
            // treats as "leave embeds unchanged". Fetching the live message by
            // ID sidesteps payload.d.message entirely, so both paths behave
            // the same way.
            interactionApprovalOrigin = resolveInteractionApprovalOrigin(
              payload.d,
              trackedTaskMessages,
              result.decision.taskId,
            );
            const { interactionChannelId, approvalMessageId } = interactionApprovalOrigin;

            if (result.decision.clippingDecisionPersisted
                || result.decision.clippingPreviewDecisionPersisted
                || result.decision.clippingPublishSubmitDecisionPersisted) {
              await editDiscordInteractionResponse(payload.d.application_id, payload.d.token, {
                content: truncateMessage(
                  result.decision.clippingPublishSubmitDecisionPersisted
                    ? 'Exact Publish & Submit decision recorded; the durable worker is now responsible for execution.'
                    : result.decision.clippingPreviewDecisionPersisted
                    ? 'Exact clip decision recorded in durable state.'
                    : 'Campaign decision recorded in durable state.',
                ),
              });
            } else {
              await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
                type: DISCORD_INTERACTION_CALLBACK_DEFERRED_UPDATE_MESSAGE,
              });
            }

            if (interactionChannelId && approvalMessageId) {
              try {
                const currentMessage = await sendDiscordApiRequest(
                  token,
                  `/channels/${interactionChannelId}/messages/${approvalMessageId}`,
                  undefined,
                  'GET'
                );

                const publishSubmitPayload = result.decision.clippingPublishSubmitDecisionPersisted
                  ? buildClippingPublishSubmitCard({
                    manifest: result.decision.clippingPublishSubmitManifest,
                    status: result.decision.decision === 'approve'
                      ? 'publish_submit_queued'
                      : 'revision_requested',
                    detail: result.decision.decision === 'approve'
                      ? 'Approval is durable. ORION queued the exact publication and submission job.'
                      : 'Publication remains unlisted. Operator feedback was recorded for revision.',
                  })
                  : null;
                await sendDiscordApiRequest(
                  token,
                  `/channels/${interactionChannelId}/messages/${approvalMessageId}`,
                  {
                    content: publishSubmitPayload?.content ?? truncateMessage(
                      buildResolvedApprovalContent(currentMessage?.content, result.decision.decision, actorName)
                    ),
                    components: publishSubmitPayload?.components
                      ?? buildResolvedApprovalButtons(result.decision.taskId, result.decision.decision),
                    embeds: publishSubmitPayload?.embeds
                      ?? buildResolvedApprovalEmbeds(
                        currentMessage?.embeds,
                        result.decision.decision,
                        result.decision.taskId,
                      ),
                    ...(publishSubmitPayload?.allowed_mentions
                      ? { allowed_mentions: publishSubmitPayload.allowed_mentions }
                      : {}),
                  },
                  'PATCH'
                );
              } catch (error) {
                process.stderr.write(
                  `Could not update approval message ${approvalMessageId} for ${result.decision.taskId}: ${error.message}\n`
                );
              }
            } else {
              process.stderr.write(
                `Could not resolve approval message reference for ${result.decision.taskId}; visual state not updated.\n`
              );
            }
          } else {
            await sendDiscordInteractionCallback(payload.d.id, payload.d.token, {
              type: DISCORD_INTERACTION_CALLBACK_CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                content: truncateMessage(acknowledgement || 'Registered interaction.'),
                flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
              },
            });
          }

          const outboundEvents = result.route === 'approval'
            ? hydrateApprovalOutcomeEvents(result.outboundEvents, pendingApprovalTask)
            : result.outboundEvents;

          await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);
          if (result.accepted && result.route === 'approval' && result.decision?.decision) {
            // Pass the approval message origin through so runExecutableTask
            // can delete it after a successful lead-outreach send — the
            // approval message posted by batch scripts (run-follow-ups,
            // run-lead-qualification) doesn't flow through the bot's
            // trackedTaskMessages, so trackedTaskMessages lookup returns
            // nothing for these. The interaction payload IS the source
            // of truth for the message ID at click time.
            await resolvePendingTask({
              ...result.decision,
              approvalOrigin: interactionApprovalOrigin.approvalOrigin,
            });
          }
          return;
        }

        if (payload.t === 'MESSAGE_CREATE' || payload.t === 'MESSAGE_UPDATE') {
          const githubCiObservation = parseGitHubCiObservation(payload.d, config);
          if (githubCiObservation) {
            safeRecordMetric('github_ci_result_observed', githubCiObservation);
            await handleGitHubCiObservation(githubCiObservation);
            return;
          }
        }

        if (payload.t !== 'MESSAGE_CREATE') {
          return;
        }

        if (payload.d.author?.bot) {
          return;
        }

        const message = normalizeDiscordMessage(payload.d);
        const receivedAtMs = Date.now();
        const commandChannelMessage = isCommandChannelMessage(message, config);
        const imageContextKey = buildImageContextKey(message);
        const messageImageAttachments = extractImageAttachments(message);
        const hasOnlyImages = commandChannelMessage && messageImageAttachments.length > 0 && !hasMessageTextContent(message);
        pruneImageContextCaches(receivedAtMs);

        if (hasOnlyImages) {
          const recentTaskContext = recentCommandTaskContexts.get(imageContextKey);

          if (recentTaskContext?.tasks?.length) {
            attachImageContextToTasks(recentTaskContext.tasks, messageImageAttachments);
            safeRecordMetric('image_context_linked', {
              authorId: message.author?.id || '',
              channelId: message.channelId || '',
              imageAttachmentCount: messageImageAttachments.length,
              taskIds: recentTaskContext.tasks.map((task) => task.task_id),
              source: 'follow_up_message',
            });
            await postChannelMessage(token, message.channelId, buildNoticeDiscordPayload({
              title: 'Image Context Linked',
              description: `Linked ${messageImageAttachments.length} image attachment(s) to the latest task context from this channel.`,
              fields: [
                {
                  name: 'Tasks',
                  value: recentTaskContext.tasks.map((task) => `\`${task.task_id}\``).join('\n'),
                  inline: false,
                },
              ],
              footerText: 'Ruflo intake',
            }));
            await fanOutOutboundEvents(
              token,
              config,
              buildImageContextUpdateEvents(recentTaskContext.tasks, messageImageAttachments),
              trackedTaskMessages
            );
          } else {
            const existingPendingContext = pendingImageContexts.get(imageContextKey);
            pendingImageContexts.set(imageContextKey, {
              createdAt: receivedAtMs,
              attachments: mergeImageAttachments(existingPendingContext?.attachments || [], messageImageAttachments),
              sourceMessageId: message.messageId || '',
            });
            safeRecordMetric('image_context_stored', {
              authorId: message.author?.id || '',
              channelId: message.channelId || '',
              imageAttachmentCount: messageImageAttachments.length,
              source: 'pre_command_message',
            });
            await postChannelMessage(token, message.channelId, buildNoticeDiscordPayload({
              title: 'Image Context Stored',
              description: `Stored ${messageImageAttachments.length} image attachment(s) for your next command in this channel for 10 minutes.`,
              footerText: 'Ruflo intake',
            }));
          }

          return;
        }

        const pendingImageContext = commandChannelMessage ? pendingImageContexts.get(imageContextKey) : null;
        if (commandChannelMessage && pendingImageContext?.attachments?.length && hasMessageTextContent(message)) {
          message.attachments = mergeImageAttachments(message.attachments, pendingImageContext.attachments);
          pendingImageContexts.delete(imageContextKey);
        }

        const result = processDiscordEvent(message, config);
        const runtimeOutboundEvents = [];

        if (!result.accepted) {
          safeRecordMetric('discord_event_rejected', {
            route: result.route,
            reason: result.reason || '',
            channelId: message.channelId || '',
            authorId: message.author?.id || '',
            username: message.author?.username || '',
            displayName: message.author?.displayName || '',
            mention: message.author?.id ? `<@${message.author.id}>` : '',
          });
        }

        let pendingApprovalTask = null;
        if (result.route === 'approval' && result.decision?.taskId) {
          result.decision.messageId = message.messageId || '';
          const existingResolution = resolvedApprovals.get(result.decision.taskId);
          if (existingResolution) {
            await postChannelMessage(
              token,
              message.channelId,
              truncateMessage(`${result.decision.taskId} was already resolved as ${existingResolution.decision.toUpperCase()} by ${existingResolution.actor}.`)
            );
            return;
          }

          if (result.accepted) {
            const actorName = message.author.displayName || message.author.username || message.author.id || 'operator';
            result.decision.actor = actorName;
            result.decision.actorId = message.author?.id || '';
            result.decision.channelId = message.channelId || '';
            result.decision.interactionId = message.messageId || '';
            pendingApprovalTask = pendingTasks.get(result.decision.taskId)
              || findPersistedPendingTask(config, result.decision.taskId);
            try {
              const domainDecision = await persistClippingCampaignDecision({
                task: pendingApprovalTask,
                decision: result.decision,
                config,
              });
              result.decision.clippingDecisionPersisted = Boolean(domainDecision);
              result.decision.clippingSourceJobId = domainDecision?.source_job_id || '';
              result.decision.clippingSourceJobStatus = domainDecision?.source_job_status || 'missing';
            } catch (error) {
              await postChannelMessage(
                token,
                message.channelId,
                truncateMessage(`Campaign decision was not accepted: ${publicClippingDecisionError(error)}`),
              );
              return;
            }
            resolvedApprovals.set(result.decision.taskId, {
              decision: result.decision.decision,
              actor: actorName,
            });
            const approvalWaitMs = computeElapsedMs(pendingApprovalTask?.submitted_at);
            safeRecordMetric('approval_text_resolution', {
              taskId: result.decision.taskId,
              decision: result.decision.decision,
              actor: actorName,
              actorId: message.author?.id || '',
              approvalWaitMs,
              sourceType: pendingApprovalTask?.source_type || '',
              automationType: pendingApprovalTask?.automation_type || '',
            });
            safeRecordMetric('approval_decision_received', {
              taskId: result.decision.taskId,
              decision: result.decision.decision,
              actor: actorName,
              actorId: message.author?.id || '',
              source: 'text',
              approvalWaitMs,
              sourceType: pendingApprovalTask?.source_type || '',
              automationType: pendingApprovalTask?.automation_type || '',
              countTowardHumanTaskLatency: !pendingApprovalTask?.automation_type,
            });
          }
        }

        if (result.route === 'command') {
          const { tasks, runtimeOutboundEvents: commandRuntimeOutboundEvents } = prepareCommandTasksForExecution(result, message, {
            activeExecutionTaskId,
            executionQueueLength: executionQueue.length,
            queueExecutableTask,
            rememberPendingTaskIfNeeded,
            recordTaskStateChange,
            safeRecordMetric,
          });
          runtimeOutboundEvents.push(...commandRuntimeOutboundEvents);
          rememberRecentCommandTasks(message, tasks);
        }

        const acknowledgement = buildSourceAcknowledgement(result, config);

        if (acknowledgement) {
          await postChannelMessage(token, message.channelId, buildAcknowledgementDiscordPayload(result, acknowledgement, config));
          safeRecordMetric('source_acknowledged', {
            route: result.route,
            channelId: message.channelId || '',
            taskId: result.normalizedTask?.task_id || result.decision?.taskId || '',
            latencyMs: Math.max(0, Date.now() - receivedAtMs),
            sourceType: result.normalizedTask?.source_type || '',
          });
        }

        const outboundEvents = result.route === 'approval'
          ? hydrateApprovalOutcomeEvents(result.outboundEvents, pendingApprovalTask)
          : [...result.outboundEvents, ...runtimeOutboundEvents];

        await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);

        if (result.route === 'command') {
          ensureExecutionDrain();
        }

        if (result.route === 'approval' && result.accepted && result.decision?.decision) {
          await resolvePendingTask(result.decision);
        }

        if (result.route === 'voice' && result.transcriptionRequest) {
          safeRecordMetric('voice_note_received', {
            sourceMessageId: result.transcriptionRequest.sourceMessageId || '',
            submittedBy: result.transcriptionRequest.submittedBy || '',
            attachmentCount: Array.isArray(result.transcriptionRequest.attachments)
              ? result.transcriptionRequest.attachments.length
              : 0,
          });

          const transcriptionStartedAt = Date.now();
          const transcriptionResult = await processTranscriptionRequest(result.transcriptionRequest, config);

          if (transcriptionResult.status !== 'completed') {
            safeRecordMetric('voice_transcription_failed', {
              status: transcriptionResult.status,
              sourceMessageId: message.messageId || '',
              warnings: transcriptionResult.warnings || [],
              latencyMs: Date.now() - transcriptionStartedAt,
            });
            await fanOutOutboundEvents(token, config, [
              {
                channelKey: 'alerts',
                type: 'voice_transcription_failed',
                body: `Voice transcription ${transcriptionResult.status} for ${message.author.displayName || message.author.username || message.author.id}.`,
                metadata: {
                  sourceMessageId: message.messageId || '',
                  warnings: transcriptionResult.warnings || [],
                },
              },
            ], trackedTaskMessages);
            return;
          }

          safeRecordMetric('voice_transcription_completed', {
            sourceMessageId: message.messageId || '',
            confidence: transcriptionResult.confidence,
            language: transcriptionResult.language || '',
            segmentCount: transcriptionResult.segmentCount || 0,
            latencyMs: Date.now() - transcriptionStartedAt,
          });

          await fanOutOutboundEvents(token, config, [
            buildVoiceTranscriptEvent(message, transcriptionResult),
          ], trackedTaskMessages);

          const transcribedCommand = normalizeTaskMessage({
            guildId: message.guildId,
            channelKey: 'commands',
            channelId: config.channelIds.commands,
            content: transcriptionResult.transcript,
            author: message.author,
          }, config);

          await fanOutOutboundEvents(token, config, buildTranscribedTaskEvents(transcribedCommand), trackedTaskMessages);
          safeRecordMetric('transcribed_command_accepted', {
            taskId: transcribedCommand.task.task_id,
            domain: transcribedCommand.task.domain,
            priority: transcribedCommand.task.priority,
            approvalRequired: transcribedCommand.task.approval_required,
            targetAgent: transcribedCommand.task.target_agent,
            authorId: message.author?.id || '',
            submittedBy: transcribedCommand.task.submitted_by,
            sourceType: transcribedCommand.task.source_type,
            estimatedInputTokens: estimateTextTokens(transcribedCommand.task.full_text),
            estimatedCostUsd: 0,
          });
          recordTaskStateChange(transcribedCommand.task, transcribedCommand.task.status);
          rememberPendingTaskIfNeeded(transcribedCommand.task);
          if (!transcribedCommand.task.approval_required) {
            const executionState = queueExecutableTask(transcribedCommand.task);
            if (executionState.state === 'no_executor') {
              safeRecordMetric('task_dispatch_blocked', {
                taskId: transcribedCommand.task.task_id,
                domain: transcribedCommand.task.domain || '',
                targetAgent: transcribedCommand.task.target_agent || '',
                reason: 'no_executor',
                sourceType: transcribedCommand.task.source_type || '',
              });
              recordTaskStateChange(transcribedCommand.task, 'blocked', {
                reason: 'No executor is mapped for this request yet.',
              });
              await fanOutOutboundEvents(
                token,
                config,
                buildTaskDispatchBlockedEvents(transcribedCommand.task),
                trackedTaskMessages
              );
            } else {
              ensureExecutionDrain();
            }
          }
        }
      } catch (error) {
        process.stderr.write(`Discord bot runtime error: ${error.message}\n`);
        try {
          await postChannelMessage(
            token,
            config.channelIds.alerts,
            buildNoticeDiscordPayload({
              title: '⚠️ Runtime Error',
              description: `Discord bot runtime error: ${error.message}`,
              color: 0xED4245,
              footerText: 'Ruflo runtime',
            })
          );
        } catch (postError) {
          process.stderr.write(`Could not post alert: ${postError.message}\n`);
        }
      }
    });

    activeSocket.on('close', (code, reasonBuffer) => {
      clearHeartbeat();
      const reason = reasonBuffer?.toString() || 'no reason';
      process.stderr.write(`Discord gateway closed (${code}): ${reason}\n`);
      const reconnectPlan = getReconnectPlan({
        closeCode: code,
        shuttingDown,
        sessionState,
        sequence,
      });
      resumeNextConnection = reconnectPlan.shouldResume;
      if (reconnectPlan.shouldReconnect) {
        scheduleReconnect();
      } else {
        process.stderr.write('Discord gateway close code is not reconnectable; leaving socket closed.\n');
        if (!shuttingDown) {
          process.stderr.write('Discord runtime exiting so the LaunchAgent KeepAlive policy can relaunch it.\n');
          setTimeout(() => {
            process.exit(1);
          }, 50).unref();
        }
      }
    });

    activeSocket.on('error', (error) => {
      process.stderr.write(`Discord gateway error: ${error.message}\n`);
    });
  };

  const shutdown = () => {
    shuttingDown = true;
    clearHeartbeat();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    activeSocket?.close(1000, 'shutdown');
  };

  const safeRecordMetric = (eventType, payload = {}) => {
    try {
      recordOpsMetric(config, eventType, payload);
    } catch (error) {
      process.stderr.write(`Could not record metrics event '${eventType}': ${error.message}\n`);
    }
  };

  const pruneImageContextCaches = (nowMs = Date.now()) => {
    for (const [key, context] of pendingImageContexts.entries()) {
      if (!context?.createdAt || nowMs - context.createdAt > IMAGE_CONTEXT_WINDOW_MS) {
        pendingImageContexts.delete(key);
      }
    }

    for (const [key, context] of recentCommandTaskContexts.entries()) {
      if (!context?.createdAt || nowMs - context.createdAt > IMAGE_CONTEXT_WINDOW_MS) {
        recentCommandTaskContexts.delete(key);
      }
    }
  };

  const rememberRecentCommandTasks = (message, tasks = []) => {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return;
    }

    recentCommandTaskContexts.set(buildImageContextKey(message), {
      createdAt: Date.now(),
      tasks,
    });
  };

  const recordTaskStateChange = (task, status, extra = {}) => {
    if (!task?.task_id) {
      return;
    }

    safeRecordMetric('task_state_changed', {
      taskId: task.task_id,
      status,
      domain: task.domain || '',
      priority: task.priority || '',
      approvalRequired: Boolean(task.approval_required),
      targetAgent: task.target_agent || '',
      sourceType: task.source_type || '',
      submittedBy: task.submitted_by || '',
      ...extra,
    });
  };

  const queueExecutableTask = (task) => {
    const executionPlan = buildExecutionPlan(task);
    if (!executionPlan) {
      return {
        taskId: task.task_id,
        state: 'no_executor',
        action: '',
        queuePosition: 0,
        blockedByTaskId: '',
      };
    }

    // A task already active or already sitting in the queue must not be
    // enqueued a second time — e.g. a gmail_send_draft re-queued this way
    // sends the email twice. resolvedApprovals is supposed to make this
    // unreachable for approval-triggered runs, but this is a second,
    // independent backstop at the point where a duplicate would actually
    // cause a duplicate side effect, regardless of how it got triggered
    // (observed once in production: two near-simultaneous Discord
    // interaction deliveries for one click both reached here).
    if (
      activeExecutionTaskId === task.task_id
      || executionQueue.some((queued) => queued.task.task_id === task.task_id)
    ) {
      return {
        taskId: task.task_id,
        state: 'duplicate_ignored',
        action: executionPlan.action,
        queuePosition: 0,
        blockedByTaskId: activeExecutionTaskId || executionQueue[0]?.task.task_id || '',
      };
    }

    const blockedByTaskId = activeExecutionTaskId || executionQueue[0]?.task.task_id || '';
    const queuePosition = (activeExecutionTaskId ? 1 : 0) + executionQueue.length;
    const state = queuePosition === 0 ? 'starting' : 'queued';

    executionQueue.push({ task, executionPlan });

    return {
      taskId: task.task_id,
      state,
      action: executionPlan.action,
      queuePosition,
      blockedByTaskId,
    };
  };

  const ensureExecutionDrain = () => {
    if (!executionDrainPromise && executionQueue.length > 0) {
      executionDrainPromise = drainExecutionQueue();
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const runExecutableTask = async (task, executionPlan) => {
    activeExecutionTaskId = task.task_id;
    await fanOutOutboundEvents(token, config, buildExecutionStartedEvents(task, executionPlan), trackedTaskMessages);
    recordTaskStateChange(task, 'running', {
      action: executionPlan.action,
      queueDwellMs: computeElapsedMs(task.submitted_at),
    });
    safeRecordMetric('task_execution_started', {
      taskId: task.task_id,
      action: executionPlan.action,
      domain: task.domain || '',
      targetAgent: task.target_agent || '',
      queueDwellMs: computeElapsedMs(task.submitted_at),
    });
    const executionStartedAt = Date.now();
    const execution = await executeTask(task, config);
    const executionDurationMs = Date.now() - executionStartedAt;
    const pendingApprovalTaskFromExecution = execution?.executionResult?.report?.pendingApprovalTask || null;
    if (pendingApprovalTaskFromExecution?.task_id) {
      pendingTasks.set(pendingApprovalTaskFromExecution.task_id, pendingApprovalTaskFromExecution);
      upsertPersistedPendingTask(config, pendingApprovalTaskFromExecution);
    }
    safeRecordMetric('task_execution_finished', {
      taskId: task.task_id,
      action: execution.executionPlan?.action || executionPlan.action,
      outcome: execution.outcome || '',
      state: execution.executionResult?.report?.state || '',
      error: execution.error?.message || '',
      durationMs: executionDurationMs,
      lifecycleMs: computeElapsedMs(task.submitted_at),
    });
    const finalTaskState = isPausedExecution(execution)
      ? 'paused'
      : isAwaitingApprovalExecution(execution)
        ? 'awaiting_approval'
      : isBlockedExecution(execution)
        ? 'blocked'
        : execution.outcome === 'completed'
        ? 'completed'
        : 'failed';
    recordTaskStateChange(pendingApprovalTaskFromExecution || task, finalTaskState, {
      action: execution.executionPlan?.action || executionPlan.action,
      state: execution.executionResult?.report?.state || '',
      durationMs: executionDurationMs,
    });
    await fanOutOutboundEvents(token, config, execution.outboundEvents, trackedTaskMessages);

    if (
      execution.executionPlan?.action === 'gmail_send_draft'
      && execution.executionResult?.report?.databaseReceiptPending === true
    ) {
      const receiptPendingTask = {
        ...task,
        database_receipt_pending: true,
        delivery_state: 'sent_receipt_pending',
        receipt_pending_since: new Date().toISOString(),
      };
      pendingTasks.set(task.task_id, receiptPendingTask);
      upsertPersistedPendingTask(config, receiptPendingTask);

      const pendingTargets = collectApprovalDeleteTargets({ task, trackedMap: trackedTaskMessages });
      if (pendingTargets.length === 0) {
        const fallbackTarget = await searchApprovalMessageInThreads({
          taskId: task.task_id,
          threadIds: [
            config?.channelIds?.outreachWaitingApproval,
            config?.channelIds?.outreachFollowups,
            config?.channelIds?.outreachAgent,
          ],
          fetchChannelMessages: async (threadId, limit, { beforeId } = {}) => sendDiscordApiRequest(
            token,
            `/channels/${threadId}/messages?limit=${limit}${beforeId ? `&before=${beforeId}` : ''}`,
            undefined,
            'GET',
          ),
        });
        if (fallbackTarget?.messageId) pendingTargets.push(fallbackTarget);
      }
      for (const target of pendingTargets) {
        await sendDiscordApiRequest(
          token,
          `/channels/${target.channelId}/messages/${target.messageId}`,
          {
            content: `✅ **Sent — database receipt pending**\nTask \`${task.task_id}\` was sent successfully. ORION will reconcile its Supabase receipt automatically.`,
            components: [],
          },
          'PATCH',
        ).catch((error) => {
          process.stderr.write(`Could not mark approval card receipt-pending for ${task.task_id}: ${error.message}\n`);
        });
      }
      safeRecordMetric('outbound_receipt_pending', {
        taskId: task.task_id,
        leadId: task.lead_id || '',
        cardsUpdated: pendingTargets.length,
      });
    }

    if (execution.outcome === 'completed') {
      const writeBackCandidates = buildExecutionWriteBackCandidates(task, execution, config.memoryPromotionRules);
      const writeBackEvent = buildMemoryWriteBackCandidateEvent(task, writeBackCandidates);
      if (writeBackEvent) {
        await fanOutOutboundEvents(token, config, [writeBackEvent], trackedTaskMessages);
      }
    }

    // After a lead-outreach send completes successfully, delete the original
    // approval message from the waiting-approval / outreach-followups thread
    // so those threads stay pending-only. The send confirmation already lives
    // in #sent-outreach (via the executor's channelKey routing), which serves
    // as the audit trail. Failures / rejects keep their message in place so
    // the operator has full context for triage.
    //
    // Look in two places for the approval message location:
    //   1. task.approval_origin — set by the button interaction handler
    //      from the Discord interaction payload; works for approval
    //      messages posted OUT-OF-BAND by batch scripts (run-follow-ups,
    //      run-lead-qualification), which don't flow through the bot's
    //      trackedTaskMessages map.
    //   2. trackedTaskMessages — populated when the bot itself posts an
    //      approval via fanOutOutboundEvents.
    // Both paths need to work — 2026-08-29 fix only covered path (2) and
    // silently no-op'd for the far more common batch-script case.
    if (isLeadOutreachSendComplete(execution, task)) {
      const targets = collectApprovalDeleteTargets({ task, trackedMap: trackedTaskMessages });
      // Diagnostics (2026-10-03): operator reported the original approval
      // card stays in waiting-approval / followups / outreach-agent after a
      // successful send. Record the outcome of each delete attempt — and
      // the no-targets case explicitly — so the next click produces data
      // in ops-events.jsonl to root-cause from.
      //
      // Fallback: when the two primary sources (approval_origin from the
      // interaction + trackedTaskMessages for bot-posted cards) both come
      // up empty — e.g. bot restarted between card-posted and click, or
      // reject-with-feedback modal where interaction.message.id is absent —
      // scan the configured outreach approval threads for a message whose
      // content/embeds reference this task_id. Not elegant but reliable;
      // runs ONLY when the normal sources failed.
      if (targets.length === 0) {
        const fallbackTarget = await searchApprovalMessageInThreads({
          taskId: task.task_id,
          threadIds: [
            config?.channelIds?.outreachWaitingApproval,
            // Canonical key is `outreachFollowups` (see intake.mjs
            // VALID_CHANNEL_KEYS). The prior `outreachFollowupsAgent`
            // name was never populated by runtime-config, so this
            // fallback silently skipped the follow-ups thread, leaving
            // every follow-up approval card stranded after send
            // (operator flagged 2026-10-10, 88-card bulk send).
            config?.channelIds?.outreachFollowups,
            config?.channelIds?.outreachAgent,
          ],
          fetchChannelMessages: async (threadId, limit, { beforeId } = {}) => sendDiscordApiRequest(
            token,
            `/channels/${threadId}/messages?limit=${limit}${beforeId ? `&before=${beforeId}` : ''}`,
            undefined,
            'GET',
          ),
        });
        if (fallbackTarget?.messageId) {
          targets.push(fallbackTarget);
        } else {
          safeRecordMetric('approval_message_delete_result', {
            taskId: task.task_id,
            leadId: task.lead_id || '',
            sourceType: task.source_type || '',
            outcome: 'skipped_no_targets',
            approvalOriginChannelId: task.approval_origin?.channelId || '',
            approvalOriginMessageId: task.approval_origin?.messageId || '',
            trackedMapSize: trackedTaskMessages.size,
          });
        }
      }
      for (const target of targets) {
        try {
          await sendDiscordApiRequest(
            token,
            `/channels/${target.channelId}/messages/${target.messageId}`,
            undefined,
            'DELETE',
          );
          if (target.key) trackedTaskMessages.delete(target.key);
          safeRecordMetric('approval_message_delete_result', {
            taskId: task.task_id,
            leadId: task.lead_id || '',
            source: target.source || '',
            channelId: target.channelId,
            messageId: target.messageId,
            outcome: 'deleted',
          });
        } catch (error) {
          // 404 is fine — message may have already been cleaned up manually
          // or by a prior handler. Any other error just logs, we don't want
          // a Discord blip to fail the send report (the email is already
          // gone by this point).
          const errorMessage = error?.message || String(error);
          const is404 = /\(404\)/u.test(errorMessage);
          process.stderr.write(
            `Could not delete resolved approval message ${target.messageId} for outreach send ${task.task_id}: ${errorMessage}\n`,
          );
          safeRecordMetric('approval_message_delete_result', {
            taskId: task.task_id,
            leadId: task.lead_id || '',
            source: target.source || '',
            channelId: target.channelId,
            messageId: target.messageId,
            outcome: is404 ? 'already_gone_404' : 'failed_api',
            error: errorMessage,
          });
        }
      }
    }

    if (shouldScheduleDeferredDiscordBotRestart(execution)) {
      const scheduled = scheduleDiscordBotSelfRestart();
      if (scheduled) {
        safeRecordMetric('discord_bot_restart_scheduled', {
          taskId: task.task_id,
          reason: 'mac_runtime_safe_sync_deferred',
        });
      }
    }
  };

  const drainExecutionQueue = async () => {
    try {
      while (executionQueue.length > 0) {
        const next = executionQueue.shift();
        if (!next) {
          continue;
        }

        await runExecutableTask(next.task, next.executionPlan);
        activeExecutionTaskId = '';
      }
    } finally {
      activeExecutionTaskId = '';
      executionDrainPromise = null;
    }
  };

  const rememberPendingTaskIfNeeded = (task) => {
    if (task?.approval_required && task?.task_id) {
      pendingTasks.set(task.task_id, task);
      upsertPersistedPendingTask(config, task);
    }
  };

  const handleGitHubCiObservation = async (observation) => {
    const task = buildDeveloperMergeApprovalTask(observation, config);
    if (!task) {
      return;
    }

    const isAlreadyTracked = pendingTasks.has(task.task_id)
      || Boolean(findPersistedPendingTask(config, task.task_id))
      || resolvedApprovals.has(task.task_id);
    if (isAlreadyTracked) {
      safeRecordMetric('developer_agent_merge_approval_deduplicated', {
        taskId: task.task_id,
        pullRequestNumber: task.github_merge_request.pullRequestNumber,
        expectedHeadSha: task.github_merge_request.expectedHeadSha,
      });
      return;
    }

    rememberPendingTaskIfNeeded(task);
    recordTaskStateChange(task, 'awaiting_approval', {
      action: task.runtime_action,
    });
    safeRecordMetric('developer_agent_merge_approval_requested', {
      taskId: task.task_id,
      repository: task.github_merge_request.repository,
      pullRequestNumber: task.github_merge_request.pullRequestNumber,
      sourceBranch: task.github_merge_request.sourceBranch,
      targetBranch: task.github_merge_request.targetBranch,
      expectedHeadSha: task.github_merge_request.expectedHeadSha,
      ciRunUrl: task.github_merge_request.ciRunUrl,
    });
    await fanOutOutboundEvents(
      token,
      config,
      buildDeveloperMergeApprovalEvents(task),
      trackedTaskMessages
    );
  };

  const resolvePendingTask = async (decision) => {
    if (!decision?.taskId) {
      return;
    }

    let pendingTask = selectPendingTaskForDecision(
      pendingTasks.get(decision.taskId),
      findPersistedPendingTask(config, decision.taskId),
    );
    if (!pendingTask) {
      pendingTask = await rehydratePokeQuizzReviewTask(decision, config);
      if (pendingTask?.task_id) {
        upsertPersistedPendingTask(config, pendingTask);
      }
    }
    if (!pendingTask) {
      return;
    }

    pendingTasks.delete(decision.taskId);
    removePersistedPendingTask(config, decision.taskId);
    const approvalWaitMs = computeElapsedMs(pendingTask?.submitted_at);

    if (isClippingPublishSubmitDecisionTask(pendingTask)) {
      if (decision.clippingPublishSubmitDecisionPersisted !== true) {
        throw new Error('Clipping Publish & Submit decision was not durably persisted.');
      }
      const accepted = decision.decision === 'approve';
      recordTaskStateChange(pendingTask, accepted ? 'approved' : 'rejected', {
        approvalWaitMs,
      });
      await fanOutOutboundEvents(token, config, [{
        channelKey: 'clipping',
        type: 'clipping_publish_submit_decision',
        body: accepted
          ? `${decision.taskId} was approved. The exact Publish & Submit job is durably queued.`
          : `${decision.taskId} received revision feedback. The YouTube preview remains unlisted.`,
        metadata: {
          taskId: decision.taskId,
          status: accepted ? 'publish_submit_queued' : 'revision_requested',
          jobId: decision.clippingPublishSubmitJobId || '',
          campaignId: pendingTask.clipping_publish_submit.campaign_id,
          revisionHash: pendingTask.clipping_publish_submit.revision_hash,
          publicationId: pendingTask.clipping_publish_submit.publication_id,
          youtubeVideoId: pendingTask.clipping_publish_submit.youtube_video_id,
          approvalManifestSha256: pendingTask.clipping_publish_submit.manifest_sha256,
          actor: decision.actor || '',
          actorId: decision.actorId || '',
          reason: decision.reason || '',
          cleanupRequired: decision.clippingPublishSubmitCleanupRequired === true,
          publicationExecuted: false,
          marketplaceSubmissionExecuted: false,
        },
      }], trackedTaskMessages);
      return;
    }

    if (isClippingPreviewDecisionTask(pendingTask)) {
      if (decision.clippingPreviewDecisionPersisted !== true) {
        throw new Error('Clipping preview decision was not durably persisted.');
      }
      const accepted = decision.decision === 'approve';
      recordTaskStateChange(pendingTask, accepted ? 'approved' : 'rejected', {
        approvalWaitMs,
      });
      await fanOutOutboundEvents(token, config, [{
        channelKey: 'clipping',
        type: 'clipping_preview_decision',
        body: accepted
          ? `${decision.taskId} was approved for the exact rendered preview. Publication and marketplace submission remain disabled.`
          : `${decision.taskId} received revision feedback. The preview is not approved; cleanup is required before replacement.`,
        metadata: {
          taskId: decision.taskId,
          status: accepted ? 'preview_approved' : 'revision_requested',
          publicationId: pendingTask.clipping_publication_review.publication_id,
          reviewId: pendingTask.clipping_publication_review.review_id,
          reviewManifestSha256: pendingTask.clipping_publication_review.manifest_sha256,
          renderSha256: pendingTask.clipping_publication_review.render_sha256,
          youtubeVideoId: pendingTask.clipping_publication_review.youtube_video_id,
          previewUrl: pendingTask.clipping_publication_review.preview_url,
          actor: decision.actor || '',
          actorId: decision.actorId || '',
          reason: decision.reason || '',
          cleanupRequired: decision.clippingPreviewCleanupRequired === true,
          publicationEnabled: false,
          marketplaceSubmissionEnabled: false,
        },
      }], trackedTaskMessages);
      return;
    }

    if (isClippingCampaignDecisionTask(pendingTask)) {
      if (decision.clippingDecisionPersisted !== true) {
        throw new Error('Clipping campaign decision was not durably persisted.');
      }
      const accepted = decision.decision === 'approve';
      recordTaskStateChange(pendingTask, accepted ? 'approved' : 'rejected', {
        approvalWaitMs,
      });
      let mediaEnabled = false;
      let mediaWorkerScheduled = false;
      if (accepted && decision.clippingSourceJobId) {
        try {
          const [engine, recipe] = await Promise.all([
            loadClippingEngineConfig(),
            loadClippingMediaRecipe(),
          ]);
          mediaEnabled = engine.enabled && engine.media.production_enabled && recipe.enabled;
          if (mediaEnabled) mediaWorkerScheduled = scheduleClippingAcceptedMediaWorker();
        } catch (error) {
          process.stderr.write(`Could not check clipping media switches: ${error.message}\n`);
        }
      }
      const acceptedBody = !decision.clippingSourceJobId
        ? `${decision.taskId} was accepted, but its source job could not be verified. Check the acceptance migration and durable queue before retrying media work.`
        : mediaWorkerScheduled
          ? `${decision.taskId} was accepted. Source acquisition and one preview clip are starting; publication still needs a separate approval.`
          : mediaEnabled
            ? `${decision.taskId} was accepted and source acquisition queued, but its worker could not start. Run the accepted-media canary command.`
            : `${decision.taskId} was accepted and source acquisition queued. Media production is paused by its kill switches.`;
      await fanOutOutboundEvents(token, config, [{
        channelKey: 'clipping',
        type: 'clipping_campaign_decision',
        body: accepted
          ? acceptedBody
          : `${decision.taskId} was rejected. No media production was started.`,
        metadata: {
          taskId: decision.taskId,
          status: accepted ? 'accepted' : 'rejected',
          campaignId: pendingTask.clipping_campaign_decision.campaign_id,
          revisionHash: pendingTask.clipping_campaign_decision.revision_hash,
          actor: decision.actor || '',
          actorId: decision.actorId || '',
          reason: decision.reason || '',
          mediaProductionEnabled: mediaEnabled,
          sourceJobId: decision.clippingSourceJobId || '',
          sourceJobStatus: decision.clippingSourceJobStatus || 'missing',
          mediaWorkerScheduled,
        },
      }], trackedTaskMessages);
      return;
    }

    if (decision.decision === 'reject') {
      recordTaskStateChange(pendingTask, 'rejected', {
        approvalWaitMs,
      });

      // Persist the operator's rejection feedback onto the lead row so it's
      // durable (not only in the Discord task-queue message) and can auto-feed
      // a future redraft — this is the seed of the outcome/feedback loop.
      // Best-effort: a Supabase blip must never break the reject flow. Merges
      // into the existing qualification jsonb rather than clobbering it.
      if (pendingTask.lead_id && decision.reason) {
        try {
          const { fetchLeadById, updateLead } = await import('../../../scripts/lib/leadgen-supabase.mjs');
          const lead = await fetchLeadById(pendingTask.lead_id);
          const existingQualification = lead?.qualification && typeof lead.qualification === 'object' ? lead.qualification : {};
          await updateLead(pendingTask.lead_id, {
            status: 'draft_rejected',
            qualification: {
              ...existingQualification,
              rejection_feedback: decision.reason,
              rejected_by: decision.actor || '',
              rejected_at: new Date().toISOString(),
            },
          });
        } catch (error) {
          process.stderr.write(`Could not persist rejection feedback for lead ${pendingTask.lead_id}: ${error.message}\n`);
        }
      }

      // Delete the underlying Gmail draft on reject so a rejected version can
      // never be sent later — either by a stray click on a still-live approval
      // card or by the operator opening it in Gmail — and so the next
      // qualification pass (--redraft-rejected) doesn't leave the previous
      // draft behind as an orphan. Best-effort; a Gmail API blip must never
      // break the reject flow. 404 is already treated as success by
      // deleteGmailDraft (idempotent).
      const rejectedDraftId = String(pendingTask?.gmail_draft?.draftId || '').trim();
      if (rejectedDraftId && pendingTask.runtime_action === 'gmail_send_draft') {
        try {
          await deleteGmailDraft(config.env, rejectedDraftId);
        } catch (error) {
          process.stderr.write(`Could not delete rejected Gmail draft ${rejectedDraftId} for ${decision.taskId}: ${error.message}\n`);
        }
      }

      const approvalCandidates = buildApprovalOutcomeWriteBackCandidates(pendingTask, decision, config.memoryPromotionRules);
      const approvalWriteBackEvent = buildMemoryWriteBackCandidateEvent(pendingTask, approvalCandidates);

      if (pendingTask.automation_type === 'poke_quizz_publication_review' && decision.reason) {
        const regenerationTask = buildPokeQuizzFeedbackRegenerationTask({
          reviewTask: pendingTask,
          feedback: decision.reason,
          actor: decision.actor || '',
          actorId: decision.actorId || '',
        });
        const publicationId = String(
          pendingTask?.poke_quizz_publication_review?.publicationId
          || regenerationTask?.poke_quizz_feedback?.publicationId
          || '',
        ).trim();
        const executionState = queueExecutableTask(regenerationTask);
        const outboundEvents = [
          {
            channelKey: 'taskQueue',
            type: 'task_queue_update',
            body: `${decision.taskId} was rejected; generating a revised Poke Quizz preview from operator feedback.`,
            metadata: {
              taskId: decision.taskId,
              status: 'rejected',
              summary: pendingTask.summary,
              targetAgent: pendingTask.target_agent,
              domain: pendingTask.domain,
              reason: decision.reason || '',
              decision: decision.decision,
              publicationId,
            },
          },
        ];
        if (approvalWriteBackEvent) {
          outboundEvents.push(approvalWriteBackEvent);
        }

        if (executionState.state === 'no_executor') {
          recordTaskStateChange(regenerationTask, 'blocked', {
            reason: 'No executor is mapped for this request yet.',
          });
          await fanOutOutboundEvents(
            token,
            config,
            [...outboundEvents, ...buildTaskDispatchBlockedEvents(regenerationTask)],
            trackedTaskMessages
          );
          return;
        }

        if (executionState.state !== 'duplicate_ignored') {
          recordTaskStateChange(
            regenerationTask,
            executionState.state === 'starting' ? 'queued' : executionState.state,
            { action: regenerationTask.runtime_action }
          );
          outboundEvents.push({
            channelKey: 'taskQueue',
            type: 'task_queue_update',
            body: `${regenerationTask.task_id} is ${executionState.state} ${regenerationTask.runtime_action}.`,
            metadata: {
              taskId: regenerationTask.task_id,
              status: executionState.state,
              summary: regenerationTask.summary,
              targetAgent: regenerationTask.target_agent,
              domain: regenerationTask.domain,
              action: regenerationTask.runtime_action,
              reason: decision.reason || '',
              publicationId,
            },
          });
          ensureExecutionDrain();
        }

        await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);
        return;
      }

      const outboundEvents = [
        {
          channelKey: 'taskQueue',
          type: 'task_queue_update',
          body: `${decision.taskId} was rejected and will not execute.`,
          metadata: {
            taskId: decision.taskId,
            status: 'rejected',
            summary: pendingTask.summary,
            targetAgent: pendingTask.target_agent,
            domain: pendingTask.domain,
            reason: decision.reason || '',
            decision: decision.decision,
          },
        },
      ];
      if (approvalWriteBackEvent) {
        outboundEvents.push(approvalWriteBackEvent);
      }
      await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);
      return;
    }

    if (decision.decision === 'delete') {
      recordTaskStateChange(pendingTask, 'rejected', {
        approvalWaitMs,
      });
      const approvalCandidates = buildApprovalOutcomeWriteBackCandidates(pendingTask, decision, config.memoryPromotionRules);
      const approvalWriteBackEvent = buildMemoryWriteBackCandidateEvent(pendingTask, approvalCandidates);

      if (pendingTask.automation_type === 'poke_quizz_publication_review') {
        const deleteTask = buildPokeQuizzDeleteTask({
          reviewTask: pendingTask,
          actor: decision.actor || '',
          actorId: decision.actorId || '',
        });
        const publicationId = String(
          pendingTask?.poke_quizz_publication_review?.publicationId
          || deleteTask?.poke_quizz_delete?.publicationId
          || '',
        ).trim();
        const executionState = queueExecutableTask(deleteTask);
        const outboundEvents = [
          {
            channelKey: 'taskQueue',
            type: 'task_queue_update',
            body: `${decision.taskId} was deleted; removing the current Poke Quizz preview without generating a replacement.`,
            metadata: {
              taskId: decision.taskId,
              status: 'rejected',
              summary: pendingTask.summary,
              targetAgent: pendingTask.target_agent,
              domain: pendingTask.domain,
              decision: decision.decision,
              publicationId,
            },
          },
        ];
        if (approvalWriteBackEvent) {
          outboundEvents.push(approvalWriteBackEvent);
        }

        if (executionState.state === 'no_executor') {
          recordTaskStateChange(deleteTask, 'blocked', {
            reason: 'No executor is mapped for this request yet.',
          });
          await fanOutOutboundEvents(
            token,
            config,
            [...outboundEvents, ...buildTaskDispatchBlockedEvents(deleteTask)],
            trackedTaskMessages
          );
          return;
        }

        if (executionState.state !== 'duplicate_ignored') {
          recordTaskStateChange(
            deleteTask,
            executionState.state === 'starting' ? 'queued' : executionState.state,
            { action: deleteTask.runtime_action }
          );
          outboundEvents.push({
            channelKey: 'taskQueue',
            type: 'task_queue_update',
            body: `${deleteTask.task_id} is ${executionState.state} ${deleteTask.runtime_action}.`,
            metadata: {
              taskId: deleteTask.task_id,
              status: executionState.state,
              summary: deleteTask.summary,
              targetAgent: deleteTask.target_agent,
              domain: deleteTask.domain,
              action: deleteTask.runtime_action,
              publicationId,
            },
          });
          ensureExecutionDrain();
        }

        await fanOutOutboundEvents(token, config, outboundEvents, trackedTaskMessages);
        return;
      }
    }

    recordTaskStateChange(pendingTask, 'approved', {
      approvalWaitMs,
    });
    pendingTask.approval_state = 'approved';
    pendingTask.approved_by = decision.actor || '';
    pendingTask.approved_by_id = decision.actorId || '';
    // Carry the approval message origin onto the task so runExecutableTask
    // can delete it after a successful outreach send. Approval messages
    // posted by batch scripts aren't in trackedTaskMessages, but the
    // interaction handler DID have the messageId at click time and
    // passed it through on decision.approvalOrigin.
    if (decision.approvalOrigin?.channelId && decision.approvalOrigin?.messageId) {
      pendingTask.approval_origin = {
        channelId: String(decision.approvalOrigin.channelId),
        messageId: String(decision.approvalOrigin.messageId),
      };
    }
    const approvalCandidates = buildApprovalOutcomeWriteBackCandidates(pendingTask, decision, config.memoryPromotionRules);
    const approvalWriteBackEvent = buildMemoryWriteBackCandidateEvent(pendingTask, approvalCandidates);
    if (approvalWriteBackEvent) {
      await fanOutOutboundEvents(token, config, [approvalWriteBackEvent], trackedTaskMessages);
    }
    const executionState = queueExecutableTask(pendingTask);
    if (executionState.state === 'duplicate_ignored') {
      // Should be unreachable — resolvedApprovals already blocks a second
      // resolution of the same taskId — but this is the point where a
      // duplicate would actually cause a duplicate send/action, so it's
      // worth a metric if the earlier guard is ever bypassed some other way.
      safeRecordMetric('task_dispatch_duplicate_ignored', {
        taskId: pendingTask.task_id,
        domain: pendingTask.domain || '',
        targetAgent: pendingTask.target_agent || '',
        source: 'approval_resolution',
      });
      return;
    }
    if (executionState.state === 'no_executor') {
      safeRecordMetric('task_dispatch_blocked', {
        taskId: pendingTask.task_id,
        domain: pendingTask.domain || '',
        targetAgent: pendingTask.target_agent || '',
        reason: 'no_executor',
        source: 'approval_resolution',
      });
      recordTaskStateChange(pendingTask, 'blocked', {
        approvalWaitMs,
        reason: 'No executor is mapped for this request yet.',
      });
      await fanOutOutboundEvents(token, config, buildTaskDispatchBlockedEvents(pendingTask), trackedTaskMessages);
      return;
    }

    ensureExecutionDrain();
  };

  try {
    const manualConfig = resolveManualImageGenerationConfig(config);
    const channel = await ensureManualImageGenerationChannel({
      runtimeConfig: config,
      config: manualConfig,
    });
    config.channelIds.manualImageGeneration = channel.channel.id;
    const cleanup = await cleanupAbandonedManualImageJobs({ config: manualConfig });
    const recovery = await recoverManualImageGenerationJobs({ config: manualConfig });
    if (recovery.runnable.length > 0) {
      scheduleManualImageGenerationWorker(manualConfig.archiveRoot);
    }
    if (channel.created || cleanup.cleaned.length > 0 || recovery.recovered.length > 0) {
      process.stdout.write(
        `Manual image startup: channel ${channel.created ? 'created' : 'ready'}, ${cleanup.cleaned.length} cleaned, ${recovery.recovered.length} recovered, ${recovery.runnable.length} runnable.\n`,
      );
    }
    try {
      const [clippingEngine, clippingRecipe] = await Promise.all([
        loadClippingEngineConfig(),
        loadClippingMediaRecipe(),
      ]);
      if (clippingEngine.enabled && clippingEngine.media.production_enabled && clippingRecipe.enabled) {
        scheduleClippingAcceptedMediaWorker();
      }
    } catch (error) {
      process.stderr.write(`Clipping media startup recovery was unavailable: ${error.message}\n`);
    }
    const cleanupTimer = setInterval(() => {
      void cleanupAbandonedManualImageJobs({ config: manualConfig }).catch((error) => {
        process.stderr.write(`Manual image cleanup failed: ${error.message}\n`);
      });
    }, manualConfig.cleanupIntervalHours * 60 * 60 * 1000);
    cleanupTimer.unref?.();
  } catch (error) {
    process.stderr.write(`Manual image generation startup check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverResearchGenerationJobs({
      archiveRoot: resolveResearchGenerationArchiveRoot(config),
      scheduleJob: (jobPath) => scheduleResearchGenerationWorker(jobPath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Research generation recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Research generation recovery check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverAssetExpansionReleaseJobs({
      archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
      scheduleJob: (statePath) => scheduleAssetExpansionReleaseWorker(statePath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Asset expansion release recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Asset expansion release recovery check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverItchThemeRevisionJobs({
      archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
      scheduleJob: (statePath) => scheduleItchThemeRevisionWorker(statePath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Itch theme revision recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Itch theme revision recovery check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverMarketplaceSetupJobs({
      archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
      scheduleJob: (statePath) => scheduleMarketplaceSetupWorker(statePath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Marketplace setup recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Marketplace setup recovery check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverDigitalAssetDistributionPreparationJobs({
      archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
      scheduleJob: (statePath) => scheduleDigitalAssetDistributionPreparationWorker(statePath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Digital asset distribution preparation recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Digital asset distribution preparation recovery check failed: ${error.message}\n`);
  }

  try {
    const recovery = await recoverItchPublicationJobs({
      archiveRoot: String(config?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim(),
      scheduleJob: (statePath) => scheduleItchPublicationWorker(statePath),
    });
    if (recovery.recovered.length > 0 || recovery.active.length > 0) {
      process.stdout.write(
        `Itch publication recovery: ${recovery.recovered.length} resumed, ${recovery.active.length} already active.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`Itch publication recovery check failed: ${error.message}\n`);
  }

  connect();

  await new Promise(() => {});
}
