// Executes the expand_pack decision an operator submits in the pack
// review modal: takes the operator-supplied new asset specs (one per
// line, format `Name - Description`), appends them to the originating
// opportunity's generation.assets, re-derives the product specification
// so the new assets inherit the pack's existing style and seed strategy
// while existing assets keep their asset_ids, seeds, and on-disk paths,
// then re-runs generation (existing assets short-circuit via
// loadReusableAsset; only the new ones are actually generated),
// re-renders cover + marketplace preview + manifest, bumps
// review_revision, clears last_decision, and re-posts the updated
// pack review to Discord.
//
// Trigger path: review-decisions.mjs returns nextAction: 'pack_expansion'
// for expand_pack decisions; the bot's schedulePackExpansionWorker hook
// spawns this worker.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { CanonicalProductStore } from './canonical-store.mjs';
import { loadEngineConfig } from './config.mjs';
import { postDigitalAssetReview } from './discord-review.mjs';
import { generateDigitalAssetProduct } from './pipeline.mjs';
import { packageDigitalAssetPreview } from './packager.mjs';
import { createProductSpecification, slugify } from './product-planner.mjs';
import { validateOpportunity } from './opportunity-validator.mjs';

const ENGINE_CONFIG = 'services/digital-asset-engine/config.example.json';
const MAX_NEW_ASSETS = 10;

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function tryReadJson(path) {
  try { return await readJson(path); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

async function findOpportunityPathForProduct(product, researchArchiveRoot) {
  if (!researchArchiveRoot) return null;
  const approvedRoot = resolve(researchArchiveRoot, 'approved');
  let entries;
  try { entries = await readdir(approvedRoot); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const path = resolve(approvedRoot, entry, 'product-opportunity.json');
    const handoff = await tryReadJson(path);
    if (handoff?.opportunity?.opportunity_id === product.opportunity_id) {
      return { path, handoff };
    }
  }
  return null;
}

// Parse the operator's modal input: one asset per line, each line as
// either `Name - Description` or `Name — Description` or `Name: Description`.
// Blank lines are ignored. Lines without a separator are treated as
// name-only (description reused from name). Returns an array of
// { name, description, asset_key } ready to drop into
// opportunity.generation.assets alongside the existing entries.
export function parseAssetPlansFromModalInput(input, existingKeys = []) {
  const lines = String(input || '').split(/\r?\n/u);
  const existing = new Set(existingKeys);
  const plans = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(.+?)\s*(?:[-–—:]+)\s*(.+)$/u.exec(line);
    const name = (match ? match[1] : line).trim();
    const description = (match ? match[2] : line).trim();
    if (!name) continue;
    let baseKey = slugify(name);
    if (!baseKey) continue;
    let candidate = baseKey;
    let suffix = 2;
    while (existing.has(candidate)) {
      candidate = `${baseKey}-${suffix}`;
      suffix += 1;
    }
    existing.add(candidate);
    plans.push({ name, description, asset_key: candidate });
  }
  if (!plans.length) throw new Error('Pack expansion requires at least one asset plan line.');
  if (plans.length > MAX_NEW_ASSETS) {
    throw new Error(`Pack expansion accepts at most ${MAX_NEW_ASSETS} new assets per request; received ${plans.length}.`);
  }
  return plans;
}

// Merge the regenerated product spec against the existing product so
// that assets already generated keep their asset_id, seed, status, and
// on-disk paths — which is what loadReusableAsset needs to recognize
// them and skip regeneration. New assets keep the fresh planned state
// from createProductSpecification.
export function mergeExpansionPlanIntoProduct(freshSpec, existingProduct) {
  const existingByKey = new Map((existingProduct.assets || []).map((asset) => [asset.asset_key, asset]));
  return {
    ...freshSpec,
    created_at: existingProduct.created_at || freshSpec.created_at,
    assets: freshSpec.assets.map((asset) => {
      const prior = existingByKey.get(asset.asset_key);
      if (!prior) return asset;
      return {
        ...asset,
        asset_id: prior.asset_id,
        seed: prior.seed,
        status: prior.status,
        source_path: prior.source_path,
        final_path: prior.final_path,
        validation_path: prior.validation_path,
      };
    }),
  };
}

export async function runPackExpansionJob(options) {
  const projectRoot = resolve(options.projectRoot || process.cwd());
  const outputRoot = String(options.outputRoot || '').trim();
  if (!outputRoot) throw new Error('outputRoot is required for pack expansion.');
  const slug = String(options.slug || '').trim();
  if (!slug) throw new Error('product slug is required for pack expansion.');

  const store = options.store || new CanonicalProductStore(outputRoot);
  const product = await store.loadProduct(slug);
  const productRoot = store.productRoot(product);
  const reviewStatePath = resolve(productRoot, 'review', 'discord.json');
  const reviewState = await readJson(reviewStatePath);
  const lastDecision = reviewState.last_decision;
  if (!lastDecision || lastDecision.decision !== 'expand_pack') {
    throw new Error('Pack expansion requires an expand_pack decision on review/discord.json.');
  }
  const planInput = String(lastDecision.asset_plans_input || lastDecision.reason || '').trim();
  const existingKeys = product.assets.map((asset) => asset.asset_key);
  const plans = parseAssetPlansFromModalInput(planInput, existingKeys);

  // Locate + mutate the originating opportunity so the re-derived
  // product spec knows about the appended assets.
  const researchArchiveRoot = String(options.researchArchiveRoot
    || options.runtimeConfig?.env?.DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT
    || resolve(outputRoot, 'research')).trim();
  const located = options.opportunityLocation
    || await findOpportunityPathForProduct(product, researchArchiveRoot);
  if (!located) {
    throw new Error('Could not locate the originating opportunity for this product.');
  }
  const { path: opportunityPath, handoff } = located;
  const opportunity = handoff.opportunity;
  const expandedAssets = [
    ...opportunity.generation.assets,
    ...plans.map((plan) => ({
      asset_key: plan.asset_key,
      name: plan.name,
      kind: opportunity.generation.assets[0]?.kind || 'sprite',
      description: plan.description,
      prompt_notes: [],
    })),
  ];
  const expandedOpportunity = {
    ...opportunity,
    generation: { ...opportunity.generation, assets: expandedAssets },
  };
  await writeFile(
    opportunityPath,
    `${JSON.stringify({ ...handoff, opportunity: expandedOpportunity }, null, 2)}\n`,
    'utf8',
  );

  // Re-derive the product spec against the expanded opportunity, then
  // merge back the existing asset_ids/seeds/paths so loadReusableAsset
  // can short-circuit the already-generated assets.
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
  const validation = validateOpportunity(expandedOpportunity, config, {
    now: options.now,
    existingProducts: [],
  });
  if (!validation.generation_eligible) {
    throw new Error(`Expanded opportunity rejected: ${validation.failures.join(', ')}.`);
  }
  const freshSpec = createProductSpecification(validation, config, { now: options.now });
  const merged = mergeExpansionPlanIntoProduct(freshSpec, product);
  await store.saveProduct(merged);

  // Re-run generation: existing assets are reused by loadReusableAsset,
  // new ones produce fresh output.
  const generation = await (options.generateProduct || generateDigitalAssetProduct)({
    config,
    opportunity: expandedOpportunity,
    outputRoot,
    projectRoot,
    now: merged.updated_at,
    store,
  });

  // Audit trail on discord.json before repackage. postDigitalAssetReview
  // preserves unknown fields and bumps review_revision when manifest_hash
  // changes.
  const previousRevision = Number(reviewState.review_revision) || 1;
  const annotatedState = {
    ...reviewState,
    revision_history: [
      ...(Array.isArray(reviewState.revision_history) ? reviewState.revision_history : []),
      {
        revision: previousRevision,
        decision: 'expand_pack',
        added_asset_keys: plans.map((plan) => plan.asset_key),
        reviewer_discord_id: lastDecision.reviewer_discord_id,
        asset_plans_input: planInput,
        decided_at: lastDecision.decided_at,
        completed_at: merged.updated_at,
      },
    ],
  };
  await writeFile(reviewStatePath, `${JSON.stringify(annotatedState, null, 2)}\n`, 'utf8');

  const packaged = await (options.packageProduct || packageDigitalAssetPreview)({
    outputRoot,
    slug,
    store,
    now: merged.updated_at,
  });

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
      now: merged.updated_at,
    });
  }

  return {
    product_slug: slug,
    previous_revision: previousRevision,
    next_revision: previousRevision + 1,
    added_asset_keys: plans.map((plan) => plan.asset_key),
    manifest_hash: packaged.manifest.manifest_hash,
    listing_hash: packaged.manifest.listing_hash,
    discord_review: discordReview ? {
      channel_id: discordReview.channel_id,
      thread_id: discordReview.thread_id,
      overview_message_id: discordReview.overview_message_id,
    } : null,
  };
}
