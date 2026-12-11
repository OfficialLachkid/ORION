import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { isVagueRevisionReason, runAssetRevisionJob } from '../src/asset-revision-job.mjs';

async function writeJson(path, value) {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sampleProduct() {
  return {
    schema_version: '1.0',
    product_id: 'asset-product-test',
    opportunity_id: 'test-opportunity-001',
    slug: 'test-pack',
    title: 'Test Pack',
    version: '0.1.0',
    status: 'awaiting_asset_review',
    category: '2D game assets',
    product_type: 'test',
    theme: 'test',
    target_audience: ['testers'],
    style: {
      medium: 'pixel art',
      perspective: '2D',
      width: 64,
      height: 64,
      max_palette_colors: 16,
      palette: ['#000000', '#ffffff'],
      outline: 'one-pixel dark outline',
      lighting: 'flat',
      background: 'transparent',
      chroma_key: '#ff00ff',
    },
    assets: [
      {
        asset_id: 'asset-one',
        asset_key: 'one',
        name: 'One',
        kind: 'sprite',
        description: 'first sprite',
        generation_prompt: 'ORIGINAL PROMPT ONE',
        alpha_mode: 'chroma',
        alpha_palette: [],
        alpha_tolerance: 32,
        seed: 1,
        status: 'generated',
        source_path: 'assets/source/one.png',
        final_path: 'assets/items/one.png',
        validation_path: 'assets/items/one.validation.json',
      },
      {
        asset_id: 'asset-two',
        asset_key: 'two',
        name: 'Two',
        kind: 'sprite',
        description: 'second sprite',
        generation_prompt: 'ORIGINAL PROMPT TWO',
        alpha_mode: 'chroma',
        alpha_palette: [],
        alpha_tolerance: 32,
        seed: 2,
        status: 'generated',
        source_path: 'assets/source/two.png',
        final_path: 'assets/items/two.png',
        validation_path: 'assets/items/two.validation.json',
      },
    ],
    pricing: {
      base_price: { amount: 3.99, currency: 'EUR' },
      marketplace_prices: {},
      human_approval_required: true,
    },
    distribution: { marketplaces: ['itch.io'], status: 'not_started' },
    license: { status: 'draft', redistribution_of_raw_assets: false },
    generation_provider: { provider: 'ollama', model: 'test-model', estimated_cost: 0, execution: 'local' },
    approvals: { generation: 'approved', distribution: 'pending' },
    created_at: '2026-12-09T11:00:00.000Z',
    updated_at: '2026-12-09T12:00:00.000Z',
  };
}

function sampleOpportunity() {
  const product = sampleProduct();
  return {
    schema_version: '1.0',
    opportunity_id: product.opportunity_id,
    status: 'validated',
    origin: 'research',
    title: product.title,
    category: product.category,
    product_type: product.product_type,
    theme: product.theme,
    target_audience: product.target_audience,
    observed_at: '2026-12-09T10:00:00.000Z',
    expires_at: '2027-01-09T10:00:00.000Z',
    signals: { trend_direction: 'rising', demand: 'medium', competition: 'low', cross_marketplace_evidence: 'weak', confidence: 40 },
    generation: {
      medium: 'pixel art',
      perspective: '2D',
      width: 64,
      height: 64,
      source_width: 512,
      source_height: 512,
      max_palette_colors: 16,
      palette: ['#000000', '#ffffff'],
      outline: 'one-pixel dark outline',
      lighting: 'flat',
      background: 'transparent',
      chroma_key: '#ff00ff',
      assets: product.assets.map((asset) => ({
        asset_key: asset.asset_key,
        name: asset.name,
        kind: asset.kind,
        description: asset.description,
        prompt_notes: [],
        alpha_mode: asset.alpha_mode,
        alpha_palette: asset.alpha_palette,
        alpha_tolerance: asset.alpha_tolerance,
      })),
    },
    commercial: { base_price: { amount: 3.99, currency: 'EUR' }, marketplace_candidates: ['itch.io'] },
    risk: { ip_risk: 'low', prohibited_references: [], notes: [] },
    evidence: [
      { label: 'a', source: 'https://x/a', observed_at: '2026-12-09T10:00:00.000Z' },
      { label: 'b', source: 'https://x/b', observed_at: '2026-12-09T10:00:00.000Z' },
    ],
  };
}

async function setupFixture(affectedAssetIds = ['asset-two']) {
  const outputRoot = await mkdtemp(resolve(tmpdir(), 'orion-asset-revision-'));
  const product = sampleProduct();
  const productRoot = resolve(outputRoot, product.slug);
  await writeJson(resolve(productRoot, 'product.json'), product);
  await writeJson(resolve(productRoot, 'review', 'discord.json'), {
    schema_version: '2.0',
    review_revision: 1,
    manifest_hash: 'aa'.repeat(32),
    listing_hash: 'bb'.repeat(32),
    channel_id: 'chan-1',
    thread_id: 'thread-1',
    overview_message_id: 'msg-1',
    asset_messages: { 'asset-one': 'm-one', 'asset-two': 'm-two' },
    last_decision: {
      decision: 'request_changes',
      affected_asset_ids: affectedAssetIds,
      reviewer_discord_id: 'operator-1',
      reason: 'The silhouette has an extra ornament near the tip, regenerate without it.',
      decided_at: '2026-12-09T11:37:29.510Z',
      discord_interaction_id: 'interact-1',
    },
  });
  // Touch all asset artifacts so the cleanup step has something to
  // delete. The unaffected one must survive.
  await mkdir(resolve(productRoot, 'assets', 'items'), { recursive: true });
  await mkdir(resolve(productRoot, 'assets', 'source'), { recursive: true });
  for (const asset of product.assets) {
    await writeFile(resolve(productRoot, asset.source_path), Buffer.from('src'));
    await writeFile(resolve(productRoot, asset.final_path), Buffer.from('final'));
    await writeJson(resolve(productRoot, asset.validation_path), { ok: true });
  }
  await mkdir(resolve(productRoot, 'previews'), { recursive: true });
  for (const asset of product.assets) {
    await writeFile(resolve(productRoot, 'previews', `${asset.asset_key}-transparency.png`), Buffer.from('preview'));
  }
  return { outputRoot, productRoot, product };
}

test('asset revision deletes rejected asset files and leaves the others intact', async () => {
  // The user explicitly asked for the rejected files to be deleted —
  // they are never used again and leaving them on disk would accumulate
  // orphans over many revisions. Only the affected asset's files go.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  let generateCalled = false;
  let packageCalled = false;
  await runAssetRevisionJob({
    outputRoot,
    slug: 'test-pack',
    opportunity: sampleOpportunity(),
    config: {},
    generateProduct: async ({ opportunity }) => {
      generateCalled = true;
      assert.equal(opportunity.opportunity_id, 'test-opportunity-001');
      // Simulate the pipeline writing a fresh asset-two file.
      await writeFile(resolve(productRoot, 'assets/items/two.png'), Buffer.from('regenerated'));
      return { product: sampleProduct() };
    },
    packageProduct: async () => {
      packageCalled = true;
      return { manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } };
    },
    postReview: null,
  });
  assert.equal(generateCalled, true);
  assert.equal(packageCalled, true);
  // asset-one files survive.
  assert.equal(existsSync(resolve(productRoot, 'assets/items/one.png')), true);
  assert.equal(existsSync(resolve(productRoot, 'assets/source/one.png')), true);
  assert.equal(existsSync(resolve(productRoot, 'previews/one-transparency.png')), true);
  // asset-two source + validation + preview are gone; items/two.png was
  // just rewritten by our fake generator, so it should exist again.
  assert.equal(existsSync(resolve(productRoot, 'assets/source/two.png')), false);
  assert.equal(existsSync(resolve(productRoot, 'assets/items/two.validation.json')), false);
  assert.equal(existsSync(resolve(productRoot, 'previews/two-transparency.png')), false);
  assert.equal(existsSync(resolve(productRoot, 'assets/items/two.png')), true);
});

test('asset revision rewraps from the base prompt with open-ended operator feedback and leaves others untouched', async () => {
  // Operator feedback is applied as neutral guidance (never "Avoid: X"
  // which inverted positive instructions like "create a backpack") and
  // always built from generation_prompt_base so successive revisions
  // do not compound layer-on-layer.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  await runAssetRevisionJob({
    outputRoot,
    slug: 'test-pack',
    opportunity: sampleOpportunity(),
    config: {},
    generateProduct: async () => ({ product: sampleProduct() }),
    packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
    postReview: null,
  });
  const updated = JSON.parse(await readFile(resolve(productRoot, 'product.json'), 'utf8'));
  const unaffected = updated.assets.find((asset) => asset.asset_id === 'asset-one');
  const affected = updated.assets.find((asset) => asset.asset_id === 'asset-two');
  assert.equal(unaffected.generation_prompt, 'ORIGINAL PROMPT ONE');
  assert.match(
    affected.generation_prompt,
    /^Operator feedback for this asset: The silhouette has an extra ornament near the tip, regenerate without it\. Apply this guidance when regenerating\. Base prompt: ORIGINAL PROMPT TWO$/u,
  );
  // The base must be stamped so later revisions do not wrap the wrapped
  // value.
  assert.equal(affected.generation_prompt_base, 'ORIGINAL PROMPT TWO');
});

test('asset revision rewraps from generation_prompt_base on successive revisions instead of compounding', async () => {
  // Reproduces the 16x16 pack bug: six revisions deep the prompt was
  // 1441 chars with six nested "Avoid: ... Then regenerate the asset:"
  // layers, each wrapping the previously-wrapped value. The new path
  // must always re-wrap from the base.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  const run = async (reason) => {
    await writeFile(resolve(productRoot, 'review/discord.json'), JSON.stringify({
      product_slug: 'test-pack',
      channel_id: 'chan',
      overview_message_id: 'overview',
      manifest_hash: 'aa'.repeat(32),
      listing_hash: 'bb'.repeat(32),
      review_revision: 1,
      last_decision: {
        decision: 'request_changes',
        affected_asset_ids: ['asset-two'],
        reason,
        reviewer_discord_id: 'operator-1',
        decided_at: '2026-12-11T10:00:00.000Z',
        discord_interaction_id: 'interaction-xyz',
      },
    }, null, 2));
    await runAssetRevisionJob({
      outputRoot,
      slug: 'test-pack',
      opportunity: sampleOpportunity(),
      config: {},
      generateProduct: async () => ({ product: sampleProduct() }),
      packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
      postReview: null,
    });
  };
  await run('Make it rounder.');
  await run('Add a scabbard strap.');
  await run('Lighten the color.');
  const updated = JSON.parse(await readFile(resolve(productRoot, 'product.json'), 'utf8'));
  const affected = updated.assets.find((asset) => asset.asset_id === 'asset-two');
  // The latest reason should appear exactly once; earlier reasons
  // must not be nested inside the current prompt.
  assert.equal(affected.generation_prompt_base, 'ORIGINAL PROMPT TWO');
  assert.match(affected.generation_prompt, /Operator feedback for this asset: Lighten the color/u);
  assert.equal(affected.generation_prompt.match(/Operator feedback for this asset/gu).length, 1);
  assert.doesNotMatch(affected.generation_prompt, /Make it rounder/u);
  assert.doesNotMatch(affected.generation_prompt, /Add a scabbard strap/u);
  assert.ok(affected.generation_prompt.length < 300,
    `revision chain must not compound; got ${affected.generation_prompt.length} chars`);
});

test('asset revision records the completed revision into revision_history for audit', async () => {
  // postDigitalAssetReview bumps review_revision and clears
  // last_decision when manifest changes. We only own the audit trail
  // here — the completed revision entry must land on disk even if the
  // Discord re-post is skipped.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  await runAssetRevisionJob({
    outputRoot,
    slug: 'test-pack',
    opportunity: sampleOpportunity(),
    config: {},
    generateProduct: async () => ({ product: sampleProduct() }),
    packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
    postReview: null,
  });
  const reviewState = JSON.parse(await readFile(resolve(productRoot, 'review', 'discord.json'), 'utf8'));
  assert.equal(reviewState.revision_history.length, 1);
  assert.deepEqual(reviewState.revision_history[0].affected_asset_ids, ['asset-two']);
  assert.equal(reviewState.revision_history[0].revision, 1);
  assert.equal(reviewState.revision_history[0].reviewer_discord_id, 'operator-1');
  assert.match(reviewState.revision_history[0].reason, /silhouette/u);
});

test('isVagueRevisionReason catches short / non-actionable feedback and spares descriptive feedback', () => {
  // These phrases carry no actionable negative guidance, so we must
  // fall back to the original prompt rather than inject them.
  for (const vague of ['Redo this one', 'redo', 'retry', 'try again', 'bad', 'no good', 'nope', 'meh', '', '  ', 'fix']) {
    assert.equal(isVagueRevisionReason(vague), true, `expected "${vague}" to be vague`);
  }
  // These phrases are specific enough to feed the model as negative
  // guidance verbatim.
  for (const actionable of [
    'no small ornaments on the blade',
    'remove the floating blue symbol near the tip',
    'make the handle longer and the blade shorter',
    'avoid any green glowing elements',
  ]) {
    assert.equal(isVagueRevisionReason(actionable), false, `expected "${actionable}" to be actionable`);
  }
});

test('asset revision falls back to the original prompt when the reason is vague', async () => {
  // "Redo this one" is not useful as negative guidance. Prepending
  // "Avoid: Redo this one" to the prompt just adds noise; the honest
  // behaviour is to re-roll with a fresh seed and nothing else.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  const reviewStatePath = resolve(productRoot, 'review', 'discord.json');
  const state = JSON.parse(await readFile(reviewStatePath, 'utf8'));
  state.last_decision.reason = 'Redo this one';
  await writeFile(reviewStatePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await runAssetRevisionJob({
    outputRoot,
    slug: 'test-pack',
    opportunity: sampleOpportunity(),
    config: {},
    generateProduct: async () => ({ product: sampleProduct() }),
    packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
    postReview: null,
  });
  const updated = JSON.parse(await readFile(resolve(productRoot, 'product.json'), 'utf8'));
  const affected = updated.assets.find((asset) => asset.asset_id === 'asset-two');
  assert.equal(affected.generation_prompt, 'ORIGINAL PROMPT TWO');
  // Audit entry marks the revision as a vague-reason fallback so the
  // operator can see which revisions were pure re-rolls vs guided.
  const reviewState = JSON.parse(await readFile(reviewStatePath, 'utf8'));
  assert.equal(reviewState.revision_history[0].vague_reason_fallback, true);
});

test('asset revision refuses to run without a request_changes last_decision', async () => {
  // Defensive: the bot schedules this worker from the request_changes
  // nextAction branch, but a stale schedule or a manual trigger must
  // not accidentally regenerate files when no revision was actually
  // requested.
  const { outputRoot, productRoot } = await setupFixture(['asset-two']);
  const reviewPath = resolve(productRoot, 'review', 'discord.json');
  const state = JSON.parse(await readFile(reviewPath, 'utf8'));
  state.last_decision = null;
  await writeFile(reviewPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await assert.rejects(
    () => runAssetRevisionJob({
      outputRoot,
      slug: 'test-pack',
      opportunity: sampleOpportunity(),
      config: {},
      generateProduct: async () => ({ product: sampleProduct() }),
      packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
      postReview: null,
    }),
    /requires a request_changes decision/iu,
  );
  // Nothing was deleted.
  assert.equal(existsSync(resolve(productRoot, 'assets/items/two.png')), true);
  assert.equal(existsSync(resolve(productRoot, 'assets/source/two.png')), true);
});

test('asset revision refuses to run if affected_asset_ids contain unknown ids', async () => {
  // A malformed last_decision referencing an asset that no longer
  // exists on the product would otherwise silently regenerate nothing
  // and bump the revision. Fail fast instead.
  const { outputRoot } = await setupFixture(['asset-ghost']);
  await assert.rejects(
    () => runAssetRevisionJob({
      outputRoot,
      slug: 'test-pack',
      opportunity: sampleOpportunity(),
      config: {},
      generateProduct: async () => ({ product: sampleProduct() }),
      packageProduct: async () => ({ manifest: { manifest_hash: 'cc'.repeat(32), listing_hash: 'dd'.repeat(32) } }),
      postReview: null,
    }),
    /not present on the product/iu,
  );
});
