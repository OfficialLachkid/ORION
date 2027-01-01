import { editDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';
import { hashMediaFile } from './media-artifacts.mjs';
import { startMediaJobHeartbeat } from './media-job-heartbeat.mjs';
import { MediaBenchmarkRequestSchema } from './media-contract.mjs';
import { ClippingPublicationReviewRequestSchema } from './publication-review.mjs';

const JOB_TYPE = 'produce_clip';
const WORKER_SCHEMA = 'orion-clipping-production-worker.v1';

function safeError(error) {
  return String(error?.message || error || 'Unknown clip production failure.')
    .replace(/https?:\/\/\S+/gu, '[URL redacted]').slice(0, 1000);
}

function chooseAudioHandling(terms) {
  const audio = terms.rights?.audio || {};
  if (audio.permission?.status === 'confirmed' && audio.permission?.evidence_text
      && ['original', 'creator_owned', 'campaign_provided_license', 'game_dialogue_and_sfx']
        .includes(audio.basis)) {
    return { mode: 'verified_allowed', evidence: audio.permission.evidence_text.slice(0, 1000) };
  }
  return { mode: 'preserve_for_review' };
}

export function buildAcceptedClipReviewRequest({ campaign, benchmark, config }) {
  const terms = campaign.terms_summary || {};
  const searchProfile = config.search_profiles.find((item) => item.key === campaign.search_profile_key);
  const channelProfile = config.channel_profiles.find(
    (item) => item.key === searchProfile?.channel_profile_key,
  );
  if (!searchProfile?.enabled || !channelProfile?.enabled || !channelProfile.review?.preview?.enabled) {
    throw new Error('Accepted campaign niche and review route must be enabled for preview production.');
  }
  const allowed = new Set(terms.distribution?.allowed_platforms || []);
  const destination = channelProfile.destinations.find((item) => (
    item.enabled && allowed.has(item.platform) && ['youtube_api', 'instagram_graph_api']
      .includes(item.publication_adapter)
  ));
  if (!destination) throw new Error('No enabled campaign destination is available for this channel niche.');
  const title = String(terms.title || '').trim().slice(0, 100);
  if (!title) throw new Error('Accepted campaign title is missing.');
  const requiredCopy = [
    ...(terms.constraints?.cta || []),
    ...(terms.constraints?.attribution || []),
    ...(terms.constraints?.disclosure || []),
  ].map((line) => String(line || '').trim()).filter(Boolean);
  const caption = [title, ...new Set(requiredCopy)].join('\n').slice(0, 5000);
  return ClippingPublicationReviewRequestSchema.parse({
    schema: 'orion-clipping-publication-review-request.v1',
    benchmark_manifest_sha256: benchmark.manifest_sha256,
    channel_profile_key: channelProfile.key,
    destinations: [{
      platform: destination.platform,
      copy: { title, caption, tags: [], disclosure: '' },
    }],
    known_quality_blockers: [],
  });
}

async function updateCard(runtimeConfig, job, message, editDiscord) {
  if (!runtimeConfig?.env?.DISCORD_BOT_TOKEN
      || !job.discord_channel_id || !job.discord_message_id) return false;
  try {
    const result = await editDiscord(runtimeConfig, job.discord_channel_id,
      job.discord_message_id, { content: message });
    return result?.posted === true;
  } catch {
    return false;
  }
}

export async function runClippingProductionWorkerOnce({
  config,
  recipe,
  runtimeConfig,
  store,
  projectRoot = process.cwd(),
  workerId = `clipping-produce-${process.pid}`,
  now = new Date(),
  benchmark,
  publishPreview,
  editDiscord = editDiscordChannelMessage,
} = {}) {
  if (!store || !benchmark || !publishPreview) {
    throw new Error('Clip production requires the store, benchmark and preview adapters.');
  }
  if (config?.enabled !== true || config.media?.production_enabled !== true || recipe?.enabled !== true) {
    throw new Error('Clip production requires the enabled engine, media switch and recipe.');
  }
  const [job] = await store.claimClippingJobsByType({
    workerId, jobTypes: [JOB_TYPE], limit: 1, leaseSeconds: 900,
  });
  if (!job) return { status: 'idle', job_type: JOB_TYPE };
  const heartbeat = startMediaJobHeartbeat(store, job);
  try {
    const input = job.input_ref || {};
    if (input.campaign_id !== job.subject_id?.split(':')[0]
        || input.production_contract_revision !== 'clipping-production-v1') {
      throw new Error('Clip-production job input binding is incomplete or stale.');
    }
    const campaign = await store.getCampaignRevision({
      campaignId: input.campaign_id, revisionHash: input.revision_hash,
    });
    if (campaign?.status !== 'accepted') throw new Error('Clip production requires an accepted campaign.');
    const latest = await store.getLatestCampaignRevision({
      marketplaceKey: campaign.marketplace_key, externalCampaignId: campaign.external_campaign_id,
    });
    if (latest?.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
      throw new Error('Campaign revision changed before clip production.');
    }
    const searchProfile = config.search_profiles.find((item) => item.key === campaign.search_profile_key);
    const channelProfile = config.channel_profiles.find(
      (item) => item.key === searchProfile?.channel_profile_key,
    );
    if (searchProfile?.composition_strategy !== input.composition_strategy
        || !channelProfile?.enabled || !channelProfile.review?.preview?.enabled) {
      throw new Error('Clip composition or channel preview route is unavailable.');
    }
    const request = MediaBenchmarkRequestSchema.parse({
      schema: 'orion-clipping-media-benchmark-request.v1',
      source_manifest_path: input.source_manifest_path,
      source_manifest_sha256: input.source_manifest_sha256,
      audio_handling: chooseAudioHandling(campaign.terms_summary || {}),
    });
    await updateCard(runtimeConfig, job, 'Source verified. Transcribing, selecting and rendering one clip…', editDiscord);
    const rendered = await benchmark({
      request, config, recipe, store, projectRoot, execute: true,
    });
    await heartbeat.assertHealthy();
    if (rendered.status !== 'rendered_review_required'
        || !rendered.quality?.hard_checks_passed || !rendered.artifacts?.render_path) {
      throw new Error('No clip passed the local editorial and deterministic render checks.');
    }
    const manifestSha256 = await hashMediaFile(rendered.manifest_path);
    const reviewRequest = buildAcceptedClipReviewRequest({
      campaign, benchmark: { ...rendered, manifest_sha256: manifestSha256 }, config,
    });
    const preview = await publishPreview({ reviewRequest, rendered, campaign, config, runtimeConfig,
      projectRoot, store, now });
    await heartbeat.assertHealthy();
    if (!['preview_ready', 'awaiting_publish_submit_approval'].includes(preview?.status)
        || !preview.discord_message_id || !preview.preview_url) {
      throw new Error('Rendered clip did not reach a verified Discord preview approval card.');
    }
    const completed = await store.completeClaimedJob({
      jobId: job.id, claimToken: job.claim_token,
      outputRef: {
        benchmark_manifest_path: rendered.manifest_path,
        benchmark_manifest_sha256: manifestSha256,
        render_sha256: rendered.artifacts.render_sha256,
        review_id: preview.review_id,
        discord_thread_id: preview.discord_thread_id,
        discord_message_id: preview.discord_message_id,
      },
      receipt: { worker_schema: WORKER_SCHEMA, preview_status: preview.status,
        completed_at: new Date().toISOString() },
    });
    if (completed !== true) throw new Error('Clip job completion lost its database claim.');
    await updateCard(runtimeConfig, job,
      `Clip preview ready for your separate publication approval: ${preview.preview_url}`, editDiscord);
    return { status: 'preview_ready', job_type: JOB_TYPE, job_id: job.id,
      preview_url: preview.preview_url, discord_message_id: preview.discord_message_id };
  } catch (error) {
    const reason = safeError(error);
    if (/Resource lock is already held/u.test(reason)) {
      await store.deferClaimedJob({
        jobId: job.id, claimToken: job.claim_token,
        nextRetryAt: new Date(now.getTime() + 2 * 60_000).toISOString(),
        receipt: { worker_schema: WORKER_SCHEMA, deferred_at: new Date().toISOString() },
        error: reason,
      });
      await updateCard(runtimeConfig, job,
        'Clip production is waiting for the shared media resource; no publication was attempted.', editDiscord);
      return { status: 'deferred_resource_busy', job_type: JOB_TYPE, job_id: job.id, reason };
    }
    await store.markClaimedJobForReview({
      jobId: job.id, claimToken: job.claim_token,
      receipt: { worker_schema: WORKER_SCHEMA, failed_at: new Date().toISOString() },
      error: reason,
    });
    await updateCard(runtimeConfig, job,
      `Clip production needs review: ${reason}. No publication was approved.`, editDiscord);
    return { status: 'review', job_type: JOB_TYPE, job_id: job.id, reason };
  } finally {
    await heartbeat.stop();
  }
}
