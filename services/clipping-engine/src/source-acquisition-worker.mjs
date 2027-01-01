import { unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { editDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';
import { accountRequirementsWereAssessed } from './campaign-account-requirements.mjs';
import { isCampaignMediaCandidateUrl } from './campaign-supplied-source.mjs';
import { downloadCampaignSource, resolveCampaignDownloadUrl } from './campaign-source-download.mjs';
import { startMediaJobHeartbeat } from './media-job-heartbeat.mjs';
import { inspectClippingWorkspace, prepareLocalClippingSource } from './source-workspace.mjs';

const JOB_TYPE = 'acquire_campaign_source';
const WORKER_SCHEMA = 'orion-clipping-source-acquisition-worker.v1';

function safeError(error) {
  return String(error?.message || error || 'Unknown source acquisition failure.')
    .replace(/https?:\/\/\S+/gu, '[source URL redacted]').slice(0, 1000);
}

function chooseSource(campaign) {
  const candidates = (campaign.terms_summary?.source?.media_urls || [])
    .filter(isCampaignMediaCandidateUrl);
  for (const candidate of candidates) {
    try {
      resolveCampaignDownloadUrl(candidate);
      return candidate;
    } catch { /* Another configured source candidate may be supported. */ }
  }
  throw new Error('No individual campaign-supplied video has an authorized download adapter.');
}

function permissionForAcceptedClaim(campaign, decision) {
  const terms = campaign.terms_summary || {};
  const source = terms.source?.permission || {};
  const commercial = terms.rights?.commercial_redistribution || {};
  if (!['claimed', 'confirmed'].includes(source.status)
      || !['claimed', 'confirmed'].includes(commercial.status)
      || !source.evidence_url || !source.evidence_text
      || !commercial.evidence_url || !commercial.evidence_text
      || !['campaign_claimed_scope', 'explicit_license', 'published_policy', 'operator_risk_acceptance']
        .includes(terms.rights?.underlying_ip_basis)) {
    throw new Error('Accepted campaign lacks evidence-bound source/editing and commercial publication claims.');
  }
  return {
    basis: terms.rights.underlying_ip_basis === 'campaign_claimed_scope'
      ? 'campaign_claimed_scope_operator_accepted'
      : 'campaign_supplied_assets',
    evidence_url: source.evidence_url,
    evidence_revision: campaign.revision_hash,
    allows_editing: true,
    allows_commercial_publication: true,
    accepted_by: decision.operator_id,
    accepted_at: decision.decided_at,
  };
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

export async function runClippingSourceAcquisitionWorkerOnce({
  config,
  runtimeConfig,
  store,
  projectRoot = process.cwd(),
  workerId = `clipping-source-${process.pid}`,
  now = new Date(),
  acquireLock = acquireRuntimeResourceLock,
  inspectWorkspace = inspectClippingWorkspace,
  downloadSource = downloadCampaignSource,
  prepareSource = prepareLocalClippingSource,
  editDiscord = editDiscordChannelMessage,
} = {}) {
  if (!store) throw new Error('Source acquisition requires the clipping campaign store.');
  if (config?.enabled !== true || config.media?.production_enabled !== true) {
    throw new Error('Source acquisition requires enabled clipping and media-production switches.');
  }
  let releaseLock;
  try {
    releaseLock = acquireLock(
      resolve(projectRoot, 'data/runtime/resource-locks/t7-heavy.lock'), { rejectStale: true },
    );
  } catch (error) {
    if (/Resource lock is already held/u.test(String(error?.message || ''))) {
      return { status: 'deferred_resource_busy', job_type: JOB_TYPE, resource: 't7-heavy' };
    }
    throw error;
  }
  try {
    const [job] = await store.claimClippingJobsByType({
      workerId, jobTypes: [JOB_TYPE], limit: 1, leaseSeconds: 900,
    });
    if (!job) return { status: 'idle', job_type: JOB_TYPE };
    const heartbeat = startMediaJobHeartbeat(store, job);
    let stagedPath = '';
    try {
      const input = job.input_ref || {};
      if (input.source_contract_revision !== 'clipping-source-acquisition-v1'
          || input.campaign_id !== job.subject_id || !input.revision_hash || !input.decision_id) {
        throw new Error('Source job input binding is incomplete or stale.');
      }
      const [campaign, decision] = await Promise.all([
        store.getCampaignRevision({ campaignId: input.campaign_id, revisionHash: input.revision_hash }),
        store.getCampaignDecision({
          campaignId: input.campaign_id, revisionHash: input.revision_hash,
          decisionId: input.decision_id,
        }),
      ]);
      if (!campaign || campaign.status !== 'accepted' || decision?.decision !== 'accepted') {
        throw new Error('Source acquisition requires the exact accepted campaign and decision.');
      }
      const latest = await store.getLatestCampaignRevision({
        marketplaceKey: campaign.marketplace_key,
        externalCampaignId: campaign.external_campaign_id,
      });
      if (latest?.id !== campaign.id || latest.revision_hash !== campaign.revision_hash) {
        throw new Error('Campaign terms changed after acceptance; inspect and accept the new revision.');
      }
      if (!accountRequirementsWereAssessed(campaign.terms_summary?.account_requirements)) {
        throw new Error('Campaign account requirements were not assessed on this revision.');
      }
      const deadline = campaign.deadline_at || campaign.terms_summary?.timing?.expires_at;
      if (deadline && Date.parse(deadline) <= now.getTime()) {
        throw new Error('Accepted campaign deadline has passed.');
      }
      const profile = config.search_profiles.find((item) => item.key === campaign.search_profile_key);
      if (!profile?.enabled) throw new Error('Accepted campaign search profile is not enabled for production.');
      const permission = permissionForAcceptedClaim(campaign, decision);
      const sourceUrl = chooseSource(campaign);
      const workspace = inspectWorkspace(config);
      if (!workspace.ready) throw new Error(`T7 clipping workspace unavailable: ${workspace.reason}.`);
      if (workspace.free_bytes < config.media.minimum_free_bytes
          + (2 * config.media.maximum_source_bytes)) {
        throw new Error('T7 lacks the reserve for a bounded download and canonical source copy.');
      }
      await updateCard(runtimeConfig, job, 'Accepted. Verifying the campaign-supplied source on T7…', editDiscord);
      const downloaded = await downloadSource({
        sourceUrl,
        quarantineDirectory: workspace.paths.quarantine,
        maximumBytes: config.media.maximum_source_bytes,
        now,
      });
      stagedPath = downloaded.path;
      await heartbeat.assertHealthy();
      const prepared = await prepareSource({
        input: {
          campaign_id: campaign.id,
          revision_hash: campaign.revision_hash,
          local_path: stagedPath,
          composition_strategy: profile.composition_strategy,
          permission,
        },
        config, store, enqueue: true,
        discordChannelId: job.discord_channel_id,
        discordMessageId: job.discord_message_id,
      });
      if (!prepared.job?.id) throw new Error('Verified source did not enqueue a clip-production job.');
      await heartbeat.assertHealthy();
      const completed = await store.completeClaimedJob({
        jobId: job.id,
        claimToken: job.claim_token,
        outputRef: {
          source_manifest_path: prepared.manifest_path,
          source_manifest_sha256: prepared.manifest_sha256,
          source_sha256: prepared.source_sha256,
          produce_clip_job_id: prepared.job.id,
        },
        receipt: {
          worker_schema: WORKER_SCHEMA,
          source_bytes: downloaded.size_bytes,
          source_verified_at: now.toISOString(),
        },
      });
      if (completed !== true) throw new Error('Source job completion lost its database claim.');
      await updateCard(runtimeConfig, job, 'Source verified on T7. Clip production is queued; publication is not approved.', editDiscord);
      return { status: 'completed', job_type: JOB_TYPE, job_id: job.id,
        produce_clip_job_id: prepared.job.id };
    } catch (error) {
      await store.markClaimedJobForReview({
        jobId: job.id, claimToken: job.claim_token,
        receipt: { worker_schema: WORKER_SCHEMA, failed_at: new Date().toISOString() },
        error: safeError(error),
      });
      await updateCard(runtimeConfig, job,
        `Source acquisition needs review: ${safeError(error)}. No clip was published.`, editDiscord);
      return { status: 'review', job_type: JOB_TYPE, job_id: job.id, reason: safeError(error) };
    } finally {
      await heartbeat.stop();
      if (stagedPath) await unlink(stagedPath).catch(() => {});
    }
  } finally {
    releaseLock();
  }
}
