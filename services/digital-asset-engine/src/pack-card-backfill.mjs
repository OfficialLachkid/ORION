// Scans the digital-asset archive and patches every existing pack
// review overview message with the current component layout, so packs
// posted before a bot deploy pick up new buttons (Expand Pack,
// post-publish Request Changes) without the operator doing anything.
// Called from the bot's READY handler once per connection.
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  buildDigitalAssetPackReviewComponents,
  buildResolvedDigitalAssetReviewComponents,
} from './review-components.mjs';

const BACKFILL_RATE_LIMIT_MS = 500;
const BACKFILL_MAX_PACKS = 200;

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function tryReadJson(path) {
  try { return await readJson(path); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function sleep(ms) {
  return new Promise((resolveFn) => { setTimeout(resolveFn, ms); });
}

// Decide which component layout the card SHOULD have right now, based
// purely on local state files (no Discord read). Returns null when we
// have no reason to update (no overview message bound yet, or no
// enough context to render).
export function resolveCurrentPackCardComponents({ guildId, discordState, releaseState }) {
  if (!discordState?.overview_message_id || !discordState?.channel_id) return null;
  const manifestHash = String(discordState.manifest_hash || '').trim();
  if (!/^[a-f0-9]{64}$/u.test(manifestHash)) return null;
  const productSlug = String(discordState.product_slug || '').trim();
  if (!productSlug) return null;
  const manifestUrl = `https://discord.com/channels/${guildId}/${discordState.channel_id}/${discordState.overview_message_id}`;
  const itchUrl = discordState.itch_url || releaseState?.public_url || null;
  const marketplaceReviewMode = discordState.marketplace_review_mode || 'local_generation';
  const lastDecision = discordState.last_decision || null;
  const publicationVerified = releaseState?.status === 'verified_public';

  if (publicationVerified) {
    return buildResolvedDigitalAssetReviewComponents({
      productSlug,
      manifestHash,
      publicationVerified: true,
      itchUrl: itchUrl,
      itchLabel: 'Open Public itch.io Page',
      manifestUrl,
    });
  }
  if (lastDecision && lastDecision.decision) {
    // Approved-but-not-yet-published (mid-pipeline) and reject /
    // request_changes decisions all show link-only.
    return buildResolvedDigitalAssetReviewComponents({
      productSlug,
      manifestHash,
      itchUrl,
      itchLabel: marketplaceReviewMode === 'published_update'
        ? 'Open Current itch.io Page'
        : 'Open itch.io Draft',
      manifestUrl,
    });
  }
  return buildDigitalAssetPackReviewComponents({
    productSlug,
    manifestHash,
    manifestUrl,
    itchUrl,
    itchLabel: marketplaceReviewMode === 'published_update'
      ? 'Open Current itch.io Page'
      : 'Open itch.io Draft',
  });
}

// Walk the archive root, read discord.json + itch-release.json per
// pack, compute the intended components, and PATCH the overview
// message when it would differ. Rate-limited and bounded so a cold
// restart cannot hammer Discord.
export async function backfillDigitalAssetPackCards(options) {
  const token = options.token || options.runtimeConfig?.env?.DISCORD_BOT_TOKEN;
  const guildId = options.guildId || options.runtimeConfig?.guildId;
  const archiveRoot = String(options.archiveRoot
    || options.runtimeConfig?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim();
  if (!token || !guildId || !archiveRoot) {
    return { attempted: 0, patched: 0, skipped: 0, errors: 0, reason: 'missing_runtime' };
  }
  const discordRequest = options.discordRequest;
  if (typeof discordRequest !== 'function') {
    throw new Error('backfillDigitalAssetPackCards requires a discordRequest function.');
  }
  let entries;
  try {
    entries = await readdir(archiveRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { attempted: 0, patched: 0, skipped: 0, errors: 0, reason: 'archive_missing' };
    }
    throw error;
  }
  const maxPacks = options.maxPacks || BACKFILL_MAX_PACKS;
  const delayMs = options.rateLimitMs ?? BACKFILL_RATE_LIMIT_MS;
  const sleepFn = options.sleep || sleep;
  const logger = options.logger || (() => {});
  let attempted = 0;
  let patched = 0;
  let skipped = 0;
  let errors = 0;
  for (const entry of entries) {
    if (entry.startsWith('.') || entry === 'research' || entry === 'assets') continue;
    if (attempted >= maxPacks) break;
    const discordStatePath = resolve(archiveRoot, entry, 'review', 'discord.json');
    const releaseStatePath = resolve(archiveRoot, entry, 'review', 'itch-release.json');
    const discordState = await tryReadJson(discordStatePath);
    if (!discordState?.overview_message_id || !discordState?.channel_id) {
      skipped += 1;
      continue;
    }
    const releaseState = await tryReadJson(releaseStatePath);
    const components = resolveCurrentPackCardComponents({ guildId, discordState, releaseState });
    if (!components) {
      skipped += 1;
      continue;
    }
    attempted += 1;
    try {
      await discordRequest(
        token,
        `/channels/${discordState.channel_id}/messages/${discordState.overview_message_id}`,
        { method: 'PATCH', body: { components }, fetchImpl: options.fetchImpl },
      );
      patched += 1;
      logger({ event: 'patched', slug: entry });
    } catch (error) {
      errors += 1;
      logger({ event: 'patch_failed', slug: entry, error: String(error?.message || error) });
    }
    if (delayMs > 0 && attempted < maxPacks) await sleepFn(delayMs);
  }
  return { attempted, patched, skipped, errors, reason: 'completed' };
}
