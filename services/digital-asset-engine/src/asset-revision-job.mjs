// Executes the request_changes decision an operator submits in the pack
// review modal: deletes the files for the specific assets the operator
// rejected, mutates their baked generation prompts to carry the
// operator's revision reason, re-runs generation for just those assets
// (unaffected ones are reused), re-renders the cover / marketplace
// previews / sprite sheet / manifest, bumps review_revision, clears
// last_decision, and re-posts the updated asset messages to the pack's
// Discord review thread.
//
// Trigger path: review-decisions.mjs returns nextAction: 'asset_revision'
// for request_changes decisions with affected_asset_ids; the bot's
// scheduleAssetRevisionWorker hook spawns this worker.
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadEngineConfig } from './config.mjs';
import { generateDigitalAssetProduct } from './pipeline.mjs';
import { packageDigitalAssetPreview } from './packager.mjs';
import { postDigitalAssetReview } from './discord-review.mjs';
import { CanonicalProductStore } from './canonical-store.mjs';

const ENGINE_CONFIG = 'services/digital-asset-engine/config.example.json';

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function tryReadJson(path) {
  try { return await readJson(path); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

// Look up the opportunity that produced this product. Research-origin
// opportunities land their handoff at
//   <research_archive>/approved/<recommendation_id>/product-opportunity.json
// Scan that tree for the file whose opportunity.opportunity_id matches
// this product. Without the opportunity the engine cannot regenerate
// an asset (the adapter needs generation.source_width / source_height
// and planDigitalAssetProduct re-validates the opportunity on resume).
async function findOpportunityForProduct(product, researchArchiveRoot) {
  if (!researchArchiveRoot) return null;
  const approvedRoot = resolve(researchArchiveRoot, 'approved');
  let entries;
  try { entries = await readdir(approvedRoot); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const handoff = await tryReadJson(resolve(approvedRoot, entry, 'product-opportunity.json'));
    if (handoff?.opportunity?.opportunity_id === product.opportunity_id) {
      return handoff.opportunity;
    }
  }
  return null;
}

function assetFilesForRemoval(productRoot, asset) {
  const paths = new Set();
  if (asset.final_path) paths.add(resolve(productRoot, asset.final_path));
  if (asset.source_path) paths.add(resolve(productRoot, asset.source_path));
  if (asset.validation_path) paths.add(resolve(productRoot, asset.validation_path));
  // The preview images that packageDigitalAssetPreview will re-render
  // are also stale; the packager always overwrites them so we don't
  // technically need to delete them, but doing so makes it explicit
  // which files on disk belong to the rejected revision.
  paths.add(resolve(productRoot, 'previews', `${asset.asset_key}-transparency.png`));
  return [...paths];
}

async function deleteAll(paths) {
  await Promise.all(paths.map((path) => rm(path, { force: true })));
}

// Vague feedback phrases that carry no actionable negative guidance.
// Prepending "Avoid: redo this one" to the prompt doesn't help the
// model and actively hurts by adding noise. When the reason matches
// one of these we fall back to the original prompt so the regen is
// just a re-roll on a fresh seed, which is the honest behaviour.
const VAGUE_REASON_PATTERNS = Object.freeze([
  /^(redo|retry|try again|again|one more|another)( this( one)?)?\.?$/iu,
  // Standalone negations only — "no" followed by concrete guidance
  // like "no small ornaments on the blade" is actionable and must NOT
  // match here. Each phrase has to be the whole reason.
  /^(no good|not good|not quite|no|bad|wrong|nope|meh|nah)\.?$/iu,
  /^(fix|change|update)( this( one)?)?\.?$/iu,
]);

export function isVagueRevisionReason(reason) {
  const text = String(reason || '').replace(/\s+/gu, ' ').trim();
  if (!text) return true;
  if (text.length <= 10) return true;
  return VAGUE_REASON_PATTERNS.some((pattern) => pattern.test(text));
}

// Always rebuild from the immutable base prompt. The previous
// implementation wrapped the asset's current generation_prompt which
// after six revisions produced a 1441-character prompt with six nested
// "Avoid: ... Then regenerate the asset:" layers. Falling back to
// generation_prompt is only for packs created before generation_prompt_base
// existed; in that case, the current generation_prompt IS the original
// (first revision has not run yet) and the asset-revision worker stamps
// the base alongside this call.
//
// Open-ended wording: operators mostly give POSITIVE guidance ("create a
// backpack and a sword" was previously rewritten as "Avoid: Create a
// backpack and a sword" which told the model the opposite). "Operator
// feedback" is neutral — the model treats it as guidance to apply.
function applyRevisionReasonToPrompt(asset, reason) {
  const base = String(asset?.generation_prompt_base || asset?.generation_prompt || '').trim();
  if (isVagueRevisionReason(reason)) return base;
  const trimmed = String(reason || '').replace(/\s+/gu, ' ').trim();
  const normalized = trimmed.replace(/[.!?]$/u, '');
  return `Operator feedback for this asset: ${normalized}. Apply this guidance when regenerating. Base prompt: ${base}`;
}

export async function runAssetRevisionJob(options) {
  const projectRoot = resolve(options.projectRoot || process.cwd());
  const outputRoot = String(options.outputRoot || '').trim();
  if (!outputRoot) throw new Error('outputRoot is required for asset revision.');
  const slug = String(options.slug || '').trim();
  if (!slug) throw new Error('product slug is required for asset revision.');

  const store = options.store || new CanonicalProductStore(outputRoot);
  const product = await store.loadProduct(slug);
  const productRoot = store.productRoot(product);
  const reviewStatePath = resolve(productRoot, 'review', 'discord.json');
  const reviewState = await readJson(reviewStatePath);
  const lastDecision = reviewState.last_decision;
  if (!lastDecision || lastDecision.decision !== 'request_changes') {
    throw new Error('Asset revision requires a request_changes decision on review/discord.json.');
  }
  const affectedIds = Array.isArray(lastDecision.affected_asset_ids) ? lastDecision.affected_asset_ids : [];
  if (!affectedIds.length) {
    throw new Error('Asset revision requires at least one affected_asset_id.');
  }
  const affected = product.assets.filter((asset) => affectedIds.includes(asset.asset_id));
  if (affected.length !== affectedIds.length) {
    throw new Error('One or more affected asset ids are not present on the product.');
  }

  // 1. Delete the rejected files so the regeneration loop will produce
  //    fresh output. loadReusableAsset finds the remaining (unaffected)
  //    assets intact and skips over them.
  const toDelete = affected.flatMap((asset) => assetFilesForRemoval(productRoot, asset));
  await deleteAll(toDelete);

  // 2. Mutate baked generation prompts with the reason so the next
  //    adapter.generateAsset call carries the negative guidance. We
  //    do NOT touch unaffected assets' prompts.
  const reason = String(lastDecision.reason || '').trim();
  const revisedProduct = {
    ...product,
    assets: product.assets.map((asset) => {
      if (!affectedIds.includes(asset.asset_id)) return asset;
      // Backfill generation_prompt_base from the current prompt the first
      // time we touch a pack that pre-dates this field. On older packs
      // the current prompt may already be wrapped by past revisions;
      // operators on those packs should use the slug-level rebuild
      // workflow, but we at least avoid re-wrapping on top of the
      // wrapping for the remaining assets.
      const base = asset.generation_prompt_base || asset.generation_prompt;
      return {
        ...asset,
        generation_prompt_base: base,
        generation_prompt: applyRevisionReasonToPrompt({ ...asset, generation_prompt_base: base }, reason),
      };
    }),
    updated_at: options.now || new Date().toISOString(),
  };
  await store.saveProduct(revisedProduct);

  // 3. Re-run the pipeline. Unaffected assets short-circuit via
  //    loadReusableAsset; affected assets are regenerated fresh.
  const researchArchiveRoot = String(options.researchArchiveRoot
    || options.runtimeConfig?.env?.DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT
    || resolve(outputRoot, 'research')).trim();
  const opportunity = options.opportunity
    || await findOpportunityForProduct(revisedProduct, researchArchiveRoot);
  if (!opportunity) {
    throw new Error('Could not locate the originating opportunity for this product.');
  }
  const runtimeEndpoint = String(options.runtimeConfig?.env?.OLLAMA_URL || '').trim();
  const runtimeModel = String(options.runtimeConfig?.env?.DIGITAL_ASSET_IMAGE_MODEL || '').trim();
  const config = options.config || await loadEngineConfig(
    options.engineConfigPath || ENGINE_CONFIG,
    projectRoot,
    {
      output_root: outputRoot,
      ...((runtimeEndpoint || runtimeModel) ? {
        generation: {
          ...(runtimeEndpoint ? { endpoint: runtimeEndpoint } : {}),
          ...(runtimeModel ? { model: runtimeModel } : {}),
        },
      } : {}),
    },
  );
  const generation = await (options.generateProduct || generateDigitalAssetProduct)({
    config,
    opportunity,
    outputRoot,
    projectRoot,
    now: revisedProduct.updated_at,
    store,
  });

  // 4. Record the completed revision into review_history on the
  //    existing discord.json BEFORE re-packaging. postDigitalAssetReview
  //    preserves unknown fields on the state object, so appending here
  //    keeps an audit trail even though postDigitalAssetReview is the
  //    one that actually bumps review_revision and clears last_decision
  //    when it sees the manifest hash has changed.
  const previousRevision = Number(reviewState.review_revision) || 1;
  const annotatedState = {
    ...reviewState,
    revision_history: [
      ...(Array.isArray(reviewState.revision_history) ? reviewState.revision_history : []),
      {
        revision: previousRevision,
        decision: 'request_changes',
        affected_asset_ids: affectedIds,
        reviewer_discord_id: lastDecision.reviewer_discord_id,
        reason: lastDecision.reason,
        vague_reason_fallback: isVagueRevisionReason(lastDecision.reason),
        decided_at: lastDecision.decided_at,
        completed_at: revisedProduct.updated_at,
      },
    ],
  };
  await writeFile(reviewStatePath, `${JSON.stringify(annotatedState, null, 2)}\n`, 'utf8');

  // 5. Re-package so cover / marketplace-preview / sprite-sheet /
  //    manifest / readme / listing-json are rebuilt from the new asset
  //    set. Writes are unconditional so the old cover is replaced.
  const packaged = await (options.packageProduct || packageDigitalAssetPreview)({
    outputRoot,
    slug,
    store,
    now: revisedProduct.updated_at,
  });

  // 6. Re-post the review to Discord. postDigitalAssetReview is
  //    idempotent: reuses the existing channel / thread, detects that
  //    manifest_hash changed, bumps review_revision, clears
  //    last_decision, updates asset messages in place and re-enables
  //    the Approve / Request Changes / Reject buttons on the overview.
  let discordReview = null;
  if (options.postReview !== null && options.runtimeConfig) {
    discordReview = await (options.postReview || postDigitalAssetReview)({
      runtimeConfig: options.runtimeConfig,
      outputRoot,
      slug,
      store,
      product: generation.product,
      categoryName: options.categoryName || 'DIGITAL ASSETS',
      localReview: true,
      fetchImpl: options.fetchImpl,
      now: revisedProduct.updated_at,
    });
  }

  return {
    product_slug: slug,
    previous_revision: previousRevision,
    next_revision: previousRevision + 1,
    affected_asset_ids: affectedIds,
    manifest_hash: packaged.manifest.manifest_hash,
    listing_hash: packaged.manifest.listing_hash,
    discord_review: discordReview ? {
      channel_id: discordReview.channel_id,
      thread_id: discordReview.thread_id,
      overview_message_id: discordReview.overview_message_id,
    } : null,
  };
}
