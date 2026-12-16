import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { discordRequest } from '../../digital-asset-engine/src/discord-review.mjs';
import { DigitalAssetResearchStore } from './research-store.mjs';
import { ResearchRecommendationSchema, ResearchReviewDecisionSchema } from './schemas.mjs';
import { enqueueResearchGenerationJob } from './generation-jobs.mjs';

const PREFIX = 'dar';
const CATEGORY = 4;
const TEXT_CHANNEL = 0;

function clean(value, maximum = 1024) {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  return text.length <= maximum ? text : `${text.slice(0, maximum - 3)}...`;
}

// Evidence labels arrive in two shapes depending on where the
// recommendation came from: the local adapter writes
// "<view_id> rank <N>: <title>", while the simulation paths write
// the bare title. Strip the view/rank prefix if present so the pack
// name reads naturally inside a [title](url) link.
function extractListingTitle(label) {
  const text = String(label || '').trim();
  const match = /^\S+\s+rank\s+\d+:\s*(.+)$/iu.exec(text);
  return (match ? match[1] : text).replace(/\s+/gu, ' ').trim();
}

function escapeDiscordLinkText(value) {
  // Discord markdown links break on unescaped square brackets in the
  // label — titles like "Pack [v2]" would otherwise split the link.
  return String(value || '').replace(/([[\]])/gu, '\\$1');
}

// Render the cited listings as clickable `[Title](URL)` lines for the
// Discord embed, matching the leadgen/qualification posts. Deduplicates
// by URL (the same listing can be cited across snapshots under
// different observation_ids) and caps the list so the field value
// stays under Discord's 1024-char limit; any trailing listings are
// summarized with a `+N more` footer line.
export function renderCitedListings(evidence, { maximum = 6, charLimit = 1000 } = {}) {
  const seen = new Set();
  const lines = [];
  let hidden = 0;
  for (const item of evidence || []) {
    const url = String(item?.source || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = extractListingTitle(item.label) || url;
    const candidate = `- [${escapeDiscordLinkText(title)}](${url})`;
    if (lines.length >= maximum
      || lines.join('\n').length + candidate.length + 1 > charLimit) {
      hidden += 1;
      continue;
    }
    lines.push(candidate);
  }
  if (hidden > 0) lines.push(`- _+${hidden} more cited listing${hidden === 1 ? '' : 's'}_`);
  return lines.join('\n');
}

export function renderProposedAssetList(assets, { maximum = 6 } = {}) {
  const list = Array.isArray(assets) ? assets : [];
  if (!list.length) return '';
  const shown = list.slice(0, maximum).map((asset, index) => {
    const name = clean(asset?.name || asset?.asset_key || `Asset ${index + 1}`, 80);
    const kind = clean(asset?.kind || '', 40);
    return kind ? `- ${name} _(${kind})_` : `- ${name}`;
  });
  const hidden = list.length - shown.length;
  if (hidden > 0) shown.push(`- _+${hidden} more_`);
  return shown.join('\n');
}

function formatPackSummary(opportunity) {
  const assets = opportunity?.generation?.assets || [];
  const price = opportunity?.commercial?.base_price;
  const width = opportunity?.generation?.width;
  const height = opportunity?.generation?.height;
  const parts = [`**${assets.length}** asset${assets.length === 1 ? '' : 's'}`];
  if (Number.isFinite(width) && Number.isFinite(height)) parts.push(`**${width}×${height}** px`);
  if (price && Number.isFinite(price.amount)) {
    parts.push(`${price.currency || 'EUR'} **${Number(price.amount).toFixed(2)}**`);
  }
  return parts.join(' · ');
}

function customId(action, recommendationId, evidenceHash) {
  return [PREFIX, action, recommendationId, evidenceHash.slice(0, 16)].join('|');
}

function parseCustomId(value) {
  const [prefix, action, recommendationId, hashPrefix, extra] = String(value || '').split('|');
  if (extra !== undefined || prefix !== PREFIX || !['a', 'm', 'r'].includes(action)) return null;
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(recommendationId) || !/^[a-f0-9]{16}$/u.test(hashPrefix)) return null;
  return { action, recommendationId, hashPrefix };
}

async function findOrCreateChannel(options) {
  // Discord API call — not Supabase, so no egress-ledger attribution here.
  // A prior change landed `egressLedgerDir: options.config.runtimePaths?.…`
  // on this call site; `options.config` is never passed in by the caller
  // (postResearchReview), so every nightly run crashed with
  // `TypeError: Cannot read properties of undefined (reading 'runtimePaths')`
  // and no research reached Discord. Supabase-side egress attribution
  // already lives in research-store.mjs where it belongs.
  const channels = await discordRequest(options.token, `/guilds/${options.guildId}/channels`, {
    fetchImpl: options.fetchImpl,
  });
  const category = channels.find((item) => item.type === CATEGORY
    && String(item.name).toLowerCase() === options.categoryName.toLowerCase());
  if (!category) throw new Error(`Discord category "${options.categoryName}" was not found.`);
  const existing = channels.find((item) => item.type === TEXT_CHANNEL
    && item.parent_id === category.id && item.name === options.channelName);
  if (existing) return existing;
  return discordRequest(options.token, `/guilds/${options.guildId}/channels`, {
    method: 'POST',
    body: {
      type: TEXT_CHANNEL,
      name: options.channelName,
      parent_id: category.id,
      topic: 'Evidence-backed digital asset opportunities. Human approval is required before generation planning.',
    },
    fetchImpl: options.fetchImpl,
  });
}

export function buildResearchEmbed(report, recommendation = null) {
  if (!recommendation) {
    const baseline = report.snapshot_count < report.minimum_snapshots;
    return {
      title: baseline
        ? 'Digital Asset Research · BASELINE MONITORING'
        : 'Digital Asset Research · EVIDENCE MONITORING',
      color: 0x5865f2,
      description: report.reason,
      fields: [
        {
          name: 'Comparable snapshots (rolling window)',
          value: `**${report.snapshot_count}** retained · **${report.minimum_snapshots}** minimum`,
          inline: true,
        },
        {
          name: 'Decision gate',
          value: baseline
            ? 'No approval is available until comparable evidence exists.'
            : 'No approval is available because no recommendation passed the evidence-quality gates.',
          inline: false,
        },
        ...(!baseline && report.analysis_issue ? [{
          name: 'Latest analysis result',
          value: clean(report.analysis_issue, 900),
          inline: false,
        }] : []),
      ],
    };
  }
  return {
    title: recommendation.simulation
      ? `${recommendation.title} · WORKFLOW SIMULATION`
      : `${recommendation.title} · RESEARCH RECOMMENDATION`,
    color: 0x35d9ff,
    description: clean(recommendation.summary, 4000),
    fields: [
      { name: 'Action', value: `**${recommendation.action === 'new_product' ? 'Create a new product' : `Extend ${recommendation.existing_product_slug}`}**`, inline: true },
      { name: 'Confidence', value: `**${recommendation.confidence}%**`, inline: true },
      { name: 'Evidence', value: `**${recommendation.evidence_ids.length}** cited observations across **${report.snapshot_count}** snapshots`, inline: true },
      { name: 'Pack', value: formatPackSummary(recommendation.opportunity), inline: false },
      ...(() => {
        const assetList = renderProposedAssetList(recommendation.opportunity?.generation?.assets);
        return assetList ? [{ name: 'Assets', value: assetList, inline: false }] : [];
      })(),
      { name: 'Why', value: recommendation.rationale.map((item) => `- ${clean(item, 350)}`).join('\n'), inline: false },
      ...(() => {
        const listings = renderCitedListings(recommendation.opportunity?.evidence);
        return listings ? [{ name: 'Cited listings', value: listings, inline: false }] : [];
      })(),
      ...(recommendation.simulation ? [{
        name: 'Simulation notice',
        value: 'This candidate tests ORION\'s workflow. Its product choice is **not** presented as a market conclusion.',
        inline: false,
      }] : []),
      {
        name: 'Safety boundary',
        value: recommendation.action === 'new_product'
          ? 'Approval queues local generation. It does **not** create an itch.io page or authorize publication.'
          : 'Approval creates an extension handoff only. Versioned extension generation remains blocked until its recipe is supported.',
        inline: false,
      },
    ],
    footer: { text: 'itch.io ranks are demand proxies, not sales counts' },
  };
}

export async function postResearchReview(options) {
  const token = options.runtimeConfig?.env?.DISCORD_BOT_TOKEN;
  const guildId = options.runtimeConfig?.guildId;
  if (!token || !guildId) throw new Error('Research Discord posting requires bot token and guild ID.');
  const channel = await findOrCreateChannel({
    token,
    guildId,
    categoryName: options.config.discord.category_name,
    channelName: options.config.discord.channel_name,
    fetchImpl: options.fetchImpl,
  });
  const recommendation = options.recommendation || null;
  const operatorUserIds = recommendation
    ? (options.runtimeConfig?.operatorUserIds || []).map(String).filter(Boolean)
    : [];
  const content = operatorUserIds.map((userId) => `<@${userId}>`).join(' ');
  const components = recommendation ? [{
    type: 1,
    components: [
      {
        type: 2,
        style: 3,
        label: recommendation.action === 'new_product' ? 'Approve & Queue Generation' : 'Approve Extension Handoff',
        custom_id: customId('a', recommendation.recommendation_id, options.evidenceHash),
      },
      { type: 2, style: 2, label: 'Keep Monitoring', custom_id: customId('m', recommendation.recommendation_id, options.evidenceHash) },
      { type: 2, style: 4, label: 'Reject', custom_id: customId('r', recommendation.recommendation_id, options.evidenceHash) },
    ],
  }] : [];
  const message = await discordRequest(token, `/channels/${channel.id}/messages`, {
    method: 'POST',
    body: {
      ...(content ? { content } : {}),
      embeds: [buildResearchEmbed(options.report, recommendation)],
      components,
      allowed_mentions: { parse: [], users: operatorUserIds },
    },
    fetchImpl: options.fetchImpl,
  });
  return { channelId: channel.id, messageId: message.id };
}

export async function postResearchFailureAlert(options) {
  const token = options.runtimeConfig?.env?.DISCORD_BOT_TOKEN;
  const channelId = options.runtimeConfig?.channelIds?.alerts;
  if (!token || !channelId) return { posted: false, reason: 'alerts_channel_missing' };
  const message = await discordRequest(token, `/channels/${channelId}/messages`, {
    method: 'POST',
    body: {
      embeds: [{
        title: 'Digital-asset research failed',
        color: 0xed4245,
        description: clean(options.error?.message || options.error, 2000),
        fields: [{ name: 'Run', value: clean(options.runId, 100), inline: true }],
        footer: { text: 'Monitoring results remain local; this alert represents an execution failure.' },
      }],
      allowed_mentions: { parse: [] },
    },
    fetchImpl: options.fetchImpl,
  });
  return { posted: true, channelId, messageId: message.id };
}

export function isResearchReviewInteraction(interaction) {
  return interaction?.type === 3 && Boolean(parseCustomId(interaction?.data?.custom_id));
}

function assertAuthorized(interaction, config) {
  if (config.guildId && String(interaction.guild_id || '') !== String(config.guildId)) {
    throw new Error('Research decision came from an unexpected Discord guild.');
  }
  const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '');
  const roles = interaction?.member?.roles || [];
  if (!(config.operatorUserIds || []).includes(userId)
    && !(config.operatorRoleId && roles.includes(config.operatorRoleId))) {
    throw new Error('Only an approved ORION operator can review research recommendations.');
  }
}

function archiveRoot(config) {
  const explicit = String(config.env.DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT || '').trim();
  if (explicit) return resolve(explicit);
  const products = String(config.env.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim();
  if (!products) throw new Error('DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT or DIGITAL_ASSET_ARCHIVE_ROOT is required.');
  // Research pipeline writes to <products>/research (see
  // scripts/lib/night-shift/digital-asset-research.mjs). The earlier
  // resolve(products, '..', 'research') pointed at a sibling root and
  // silently created orphan approved/ and generation-jobs/ folders
  // there — found neither by the pipeline nor any UI.
  return resolve(products, 'research');
}

export async function recordResearchReviewDecision(options) {
  const reference = parseCustomId(options.interaction?.data?.custom_id);
  if (!reference || !isResearchReviewInteraction(options.interaction)) return null;
  assertAuthorized(options.interaction, options.config);
  const store = options.store || new DigitalAssetResearchStore({
    supabaseUrl: options.config.env.SUPABASE_URL,
    apiKey: options.config.env.SUPABASE_SECRET_KEY || options.config.env.SUPABASE_SERVICE_ROLE_KEY,
    fetchImpl: options.fetchImpl,
  });
  const row = await store.getRecommendation(reference.recommendationId);
  if (!row || row.status !== 'awaiting_review') throw new Error('This recommendation is no longer awaiting review.');
  if (!row.evidence_hash.startsWith(reference.hashPrefix)) throw new Error('This action belongs to stale research evidence.');
  if (String(row.discord_channel_id) !== String(options.interaction.channel_id)
    || String(row.discord_message_id) !== String(options.interaction.message?.id || '')) {
    throw new Error('This action belongs to a different Discord research message.');
  }
  const decisions = { a: 'approve_handoff', m: 'monitor', r: 'reject' };
  const decision = decisions[reference.action];
  const actorId = String(options.interaction?.member?.user?.id || options.interaction?.user?.id || '');
  const decidedAt = new Date().toISOString();
  const review = ResearchReviewDecisionSchema.parse({
    recommendation_id: reference.recommendationId,
    evidence_hash: row.evidence_hash,
    decision,
    reviewer_discord_id: actorId,
    reason: '',
    decided_at: decidedAt,
    discord_message_id: row.discord_message_id,
    discord_interaction_id: String(options.interaction.id || ''),
  });
  await store.insertReview(review);
  let handoffPath = null;
  let generationJob = null;
  if (decision === 'approve_handoff') {
    const recommendation = ResearchRecommendationSchema.parse(row.recommendation);
    handoffPath = resolve(archiveRoot(options.config), 'approved', recommendation.recommendation_id, 'product-opportunity.json');
    if (recommendation.action === 'new_product') {
      generationJob = await (options.enqueueGenerationJob || enqueueResearchGenerationJob)({
        archiveRoot: archiveRoot(options.config),
        recommendation,
        evidenceHash: row.evidence_hash,
        queuedAt: decidedAt,
        queuedByDiscordId: actorId,
        researchChannelId: row.discord_channel_id,
        researchMessageId: row.discord_message_id,
      });
    }
    await mkdir(dirname(handoffPath), { recursive: true });
    await writeFile(handoffPath, `${JSON.stringify({
      approved_at: decidedAt,
      approved_by_discord_id: actorId,
      evidence_hash: row.evidence_hash,
      recommendation_id: recommendation.recommendation_id,
      action: recommendation.action,
      existing_product_slug: recommendation.existing_product_slug,
      simulation: recommendation.simulation,
      generation_enqueued: Boolean(generationJob),
      generation_job_path: generationJob?.path || null,
      generation_job_hash: generationJob?.jobHash || null,
      opportunity: recommendation.opportunity,
    }, null, 2)}\n`, 'utf8');
  }
  await store.updateRecommendation(reference.recommendationId, {
    status: decision === 'approve_handoff' ? 'approved_handoff' : decision,
    decided_at: decidedAt,
  });
  // Monitor and reject decisions leave the operator looking at a stale
  // card whose only purpose was the now-resolved question. Worse, the
  // research pipeline upserts recommendations by id, so a later run can
  // post a FRESH card for the same recommendation_id and the operator
  // sees both side-by-side with no clear signal which one to click.
  // Delete the old card for those two outcomes. Approve keeps the card
  // as an audit trail that tied the generated pack back to this review.
  const deleteMessage = decision === 'monitor' || decision === 'reject';
  return {
    review,
    handoffPath,
    generationJobPath: generationJob?.path || null,
    generationQueued: Boolean(generationJob),
    channelId: row.discord_channel_id,
    messageId: row.discord_message_id,
    deleteMessage,
    messagePatch: deleteMessage
      ? null
      : {
        components: [],
        content: decision === 'approve_handoff'
          ? generationJob
            ? 'Research handoff approved. A durable local generation job was queued; marketplace staging remains blocked.'
            : 'Extension handoff approved. No generation job was started because versioned extension recipes require a separate guarded workflow.'
          : 'Recommendation decision recorded.',
      },
  };
}

export function researchEvidenceHash(report, recommendation) {
  return createHash('sha256').update(JSON.stringify({ report, recommendation })).digest('hex');
}
