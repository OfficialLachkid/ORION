import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  buildResearchEmbed,
  postResearchFailureAlert,
  postResearchReview,
  recordResearchReviewDecision,
  renderCitedListings,
  renderProposedAssetList,
} from '../src/discord-review.mjs';

// Regression: 2026-11-04 → 2026-11-13 the nightly research pipeline
// crashed with `TypeError: Cannot read properties of undefined
// (reading 'runtimePaths')` because findOrCreateChannel was reaching
// into `options.config.runtimePaths`, but postResearchReview never
// forwarded `config` to it. Guard that the Discord post path only
// needs token + guildId + discord.{category,channel}_name, no more.
test('postResearchReview finds the research channel without needing runtimePaths', async () => {
  const requests = [];
  const fakeChannelsList = [
    { id: 'cat-1', type: 4, name: 'orion-research', parent_id: null },
    { id: 'chan-1', type: 0, name: 'digital-asset-research', parent_id: 'cat-1' },
  ];
  const fakeFetch = async (url, init) => {
    requests.push({
      url,
      method: init?.method || 'GET',
      body: init?.body ? JSON.parse(init.body) : null,
    });
    if (String(url).endsWith('/guilds/guild-1/channels') && (init?.method || 'GET') === 'GET') {
      return { ok: true, status: 200, json: async () => fakeChannelsList, text: async () => '' };
    }
    if (String(url).endsWith('/channels/chan-1/messages') && init?.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ id: 'msg-1' }), text: async () => '' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' };
  };
  const result = await postResearchReview({
    runtimeConfig: { env: { DISCORD_BOT_TOKEN: 'tok' }, guildId: 'guild-1' },
    config: { discord: { category_name: 'ORION-Research', channel_name: 'digital-asset-research' } },
    report: { snapshot_count: 2, minimum_snapshots: 2, reason: 'ok' },
    recommendation: null,
    evidenceHash: 'a'.repeat(64),
    fetchImpl: fakeFetch,
  });
  assert.equal(result.channelId, 'chan-1');
  assert.equal(result.messageId, 'msg-1');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body.allowed_mentions, { parse: [], users: [] });
});

test('recommendation approval card explicitly mentions configured operators', async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/guilds/guild-1/channels')) {
      return { ok: true, status: 200, json: async () => [
        { id: 'cat-1', type: 4, name: 'digital assets', parent_id: null },
        { id: 'chan-1', type: 0, name: 'asset-research', parent_id: 'cat-1' },
      ], text: async () => '' };
    }
    return { ok: true, status: 200, json: async () => ({ id: 'msg-1' }), text: async () => '' };
  };
  await postResearchReview({
    runtimeConfig: {
      env: { DISCORD_BOT_TOKEN: 'tok' }, guildId: 'guild-1', operatorUserIds: ['operator-1'],
    },
    config: { discord: { category_name: 'DIGITAL ASSETS', channel_name: 'asset-research' } },
    report: { snapshot_count: 2 },
    recommendation: {
      recommendation_id: 'effects-pack', action: 'new_product', existing_product_slug: null,
      title: 'Effects Pack', summary: 'Evidence-backed effects.', confidence: 50,
      evidence_ids: ['one', 'two'], rationale: ['Two creators support the effect concept.'],
    },
    evidenceHash: 'a'.repeat(64),
    fetchImpl: fakeFetch,
  });
  assert.equal(requests[1].body.content, '<@operator-1>');
  assert.deepEqual(requests[1].body.allowed_mentions, { parse: [], users: ['operator-1'] });
  assert.equal(requests[1].body.components[0].components.length, 3);
});

test('genuine research failures post only to the configured alerts channel', async () => {
  let request;
  const result = await postResearchFailureAlert({
    runtimeConfig: { env: { DISCORD_BOT_TOKEN: 'tok' }, channelIds: { alerts: 'alerts-1' } },
    runId: 'run-1',
    error: new Error('Marketplace request failed.'),
    fetchImpl: async (url, init) => {
      request = { url, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({ id: 'alert-1' }), text: async () => '' };
    },
  });
  assert.equal(result.posted, true);
  assert.match(String(request.url), /channels\/alerts-1\/messages$/u);
  assert.match(request.body.embeds[0].description, /Marketplace request failed/iu);
  assert.deepEqual(request.body.allowed_mentions, { parse: [] });
});

test('renderCitedListings strips view/rank prefix and renders clickable links', () => {
  // Local-adapter labels look like "top-sellers-pixel-art rank 3: Pack
  // Title"; simulation labels are the bare title. The operator reads
  // the Discord card, so pack names should link straight to itch.io
  // like leadgen posts do for business names.
  const value = renderCitedListings([
    { label: 'top-sellers-pixel-art rank 3: Pixel Effects', source: 'https://a.itch.io/pixel-effects', observed_at: 'x' },
    { label: 'Combat Effects', source: 'https://b.itch.io/combat-effects', observed_at: 'x' },
  ]);
  assert.equal(value, '- [Pixel Effects](https://a.itch.io/pixel-effects)\n- [Combat Effects](https://b.itch.io/combat-effects)');
});

test('renderCitedListings deduplicates by URL and truncates with a +N footer', () => {
  // Same listing_url can appear across snapshots as separate
  // observation_ids. We cite the pack once, and we cap at the
  // configured maximum so the embed field stays well under Discord's
  // 1024-char limit.
  const evidence = [];
  for (let i = 0; i < 10; i += 1) {
    evidence.push({ label: `view rank ${i + 1}: Pack ${i + 1}`, source: `https://maker.itch.io/pack-${i + 1}`, observed_at: 'x' });
  }
  evidence.push({ label: 'view rank 1: Pack 1 (duplicate snapshot)', source: 'https://maker.itch.io/pack-1', observed_at: 'y' });
  const value = renderCitedListings(evidence, { maximum: 3 });
  const lines = value.split('\n');
  assert.equal(lines.length, 4);
  assert.match(lines[0], /\[Pack 1\]/u);
  assert.match(lines[3], /_\+7 more cited listings_/u);
});

test('renderProposedAssetList shows first names with kind and truncates with +N footer', () => {
  // Operators approve or reject a research recommendation from the embed
  // alone; before this field they saw only confidence + evidence counts
  // and had no idea whether the proposal was "3 scythes" or "20 icons".
  const assets = Array.from({ length: 9 }, (_v, index) => ({
    name: `Fantasy Scythe ${index + 1}`, kind: 'sprite',
  }));
  const value = renderProposedAssetList(assets, { maximum: 4 });
  const lines = value.split('\n');
  assert.equal(lines.length, 5);
  assert.match(lines[0], /Fantasy Scythe 1 _\(sprite\)_/u);
  assert.match(lines[4], /_\+5 more_/u);
  assert.equal(renderProposedAssetList([]), '');
});

test('buildResearchEmbed surfaces pack size, dimensions, price, and the first asset names', () => {
  // Pricing-vs-asset-count mismatches and placeholder asset names
  // (`Item Icon 1`) must be visible before an operator clicks Approve.
  const recommendation = {
    schema_version: '1.0', recommendation_id: 'opp-002', action: 'new_product',
    title: 'Fantasy Scythe Pack', summary: 'summary', rationale: ['one', 'two'],
    confidence: 55, evidence_ids: ['a', 'b'],
    opportunity: {
      generation: {
        width: 512, height: 256,
        assets: [
          { name: 'Fantasy Scythe - Ultra', kind: 'sprite' },
          { name: 'Fantasy Scythe - Elite', kind: 'sprite' },
          { name: 'Fantasy Scythe - Standard', kind: 'sprite' },
        ],
      },
      commercial: { base_price: { amount: 1.99, currency: 'EUR' } },
      evidence: [{ label: 'rank 1: Fantasy Scythe Pack', source: 'https://x.itch.io/scythe', observed_at: 'x' }],
    },
  };
  const embed = buildResearchEmbed({ snapshot_count: 4, minimum_snapshots: 2 }, recommendation);
  const pack = embed.fields.find((field) => field.name === 'Pack');
  const list = embed.fields.find((field) => field.name === 'Assets');
  assert.ok(pack, 'Pack summary should appear on the approval embed.');
  assert.match(pack.value, /\*\*3\*\* assets/u);
  assert.match(pack.value, /\*\*512×256\*\* px/u);
  assert.match(pack.value, /EUR \*\*1\.99\*\*/u);
  assert.ok(list, 'Assets listing should appear on the approval embed.');
  assert.match(list.value, /Fantasy Scythe - Ultra _\(sprite\)_/u);
});

test('buildResearchEmbed includes a Cited listings field with clickable pack names', () => {
  const recommendation = {
    schema_version: '1.0',
    recommendation_id: 'opp-001',
    action: 'new_product',
    title: 'Fantasy Scythe Pack',
    summary: 'summary',
    rationale: ['one', 'two'],
    confidence: 55,
    evidence_ids: ['a', 'b'],
    opportunity: {
      evidence: [
        { label: 'top-sellers-pixel-art rank 2: Cute Fantasy RPG', source: 'https://kenmi-art.itch.io/cute-fantasy-rpg', observed_at: 'x' },
        { label: 'newest-pixel-art rank 3: Fantasy Scythe Elite Edition', source: 'https://pixellootstore.itch.io/pixelloot-fantasy-scythe-elite-edition', observed_at: 'x' },
      ],
    },
  };
  const embed = buildResearchEmbed({ snapshot_count: 4, minimum_snapshots: 2 }, recommendation);
  const listings = embed.fields.find((field) => field.name === 'Cited listings');
  assert.ok(listings, 'Cited listings field should appear on the approval embed.');
  assert.match(listings.value, /\[Cute Fantasy RPG\]\(https:\/\/kenmi-art\.itch\.io\/cute-fantasy-rpg\)/u);
  assert.match(listings.value, /\[Fantasy Scythe Elite Edition\]\(https:\/\/pixellootstore\.itch\.io\//u);
});

test('labels a quality-gated result as evidence monitoring without approval', () => {
  const embed = buildResearchEmbed({
    snapshot_count: 2,
    minimum_snapshots: 2,
    reason: 'No recommendation passed.',
    analysis_issue: 'At least two cited listing titles must support one concrete concept.',
  });
  assert.equal(embed.title, 'Digital Asset Research · EVIDENCE MONITORING');
  assert.equal(embed.fields[0].value, '**2** retained · **2** minimum');
  assert.match(embed.fields[1].value, /evidence-quality gates/iu);
  assert.match(embed.fields[2].value, /two cited listing titles/iu);
});

test('research approval writes an exact handoff and durable generation job', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'orion-research-review-'));
  const opportunity = JSON.parse(await readFile(
    resolve(process.cwd(), 'services/digital-asset-engine/fixtures/sci-fi-plasma-rifle.opportunity.json'),
    'utf8',
  ));
  const evidenceHash = 'a'.repeat(64);
  const persisted = [];
  const store = {
    async getRecommendation() {
      return {
        recommendation_id: 'pixel-effects-pack',
        evidence_hash: evidenceHash,
        status: 'awaiting_review',
        discord_channel_id: 'channel-1',
        discord_message_id: 'message-1',
        recommendation: {
          schema_version: '1.0',
          recommendation_id: 'pixel-effects-pack',
          action: 'new_product',
          existing_product_slug: null,
          title: 'Pixel Effects Pack',
          summary: 'Comparable listings remained visible across snapshots.',
          rationale: ['Two ranked snapshots contain the cited observations.'],
          confidence: 74,
          evidence_ids: ['11111111-1111-4111-8111-111111111111'],
          opportunity,
        },
      };
    },
    async insertReview(row) { persisted.push(row); },
    async updateRecommendation(id, patch) { persisted.push({ id, patch }); },
  };
  const result = await recordResearchReviewDecision({
    store,
    config: {
      guildId: 'guild-1',
      operatorUserIds: ['operator-1'],
      operatorRoleId: '',
      env: { DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT: root },
    },
    interaction: {
      id: 'interaction-1',
      type: 3,
      guild_id: 'guild-1',
      channel_id: 'channel-1',
      member: { user: { id: 'operator-1' }, roles: [] },
      message: { id: 'message-1' },
      data: { custom_id: `dar|a|pixel-effects-pack|${evidenceHash.slice(0, 16)}` },
    },
  });
  const handoff = JSON.parse(await readFile(result.handoffPath, 'utf8'));
  const job = JSON.parse(await readFile(result.generationJobPath, 'utf8'));
  assert.equal(result.review.decision, 'approve_handoff');
  assert.equal(handoff.generation_enqueued, true);
  assert.equal(job.status, 'queued');
  assert.equal(job.evidence_hash, evidenceHash);
  assert.equal(job.opportunity.opportunity_id, opportunity.opportunity_id);
  assert.equal(handoff.opportunity.opportunity_id, opportunity.opportunity_id);
  assert.equal(persisted.length, 2);
});

test('extension approval stays a planning handoff until a versioned recipe is supported', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'orion-research-extension-'));
  const opportunity = JSON.parse(await readFile(
    resolve(process.cwd(), 'services/digital-asset-engine/fixtures/sci-fi-plasma-rifle.opportunity.json'),
    'utf8',
  ));
  const evidenceHash = 'c'.repeat(64);
  const store = {
    async getRecommendation() {
      return {
        recommendation_id: 'extend-armory', evidence_hash: evidenceHash, status: 'awaiting_review',
        discord_channel_id: 'channel-1', discord_message_id: 'message-1',
        recommendation: {
          schema_version: '1.0', recommendation_id: 'extend-armory', simulation: false,
          action: 'extend_existing_product', existing_product_slug: 'neon-plasma-armory',
          title: 'Extend Armory', summary: 'Add evidence-backed items.', rationale: ['Observed demand.'],
          confidence: 74, evidence_ids: ['11111111-1111-4111-8111-111111111111'], opportunity,
        },
      };
    },
    async insertReview() {},
    async updateRecommendation() {},
  };
  const result = await recordResearchReviewDecision({
    store,
    enqueueGenerationJob: async () => { throw new Error('must not enqueue'); },
    config: {
      guildId: 'guild-1', operatorUserIds: ['operator-1'], operatorRoleId: '',
      env: { DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT: root },
    },
    interaction: {
      id: 'interaction-2', type: 3, guild_id: 'guild-1', channel_id: 'channel-1',
      member: { user: { id: 'operator-1' }, roles: [] }, message: { id: 'message-1' },
      data: { custom_id: `dar|a|extend-armory|${evidenceHash.slice(0, 16)}` },
    },
  });
  const handoff = JSON.parse(await readFile(result.handoffPath, 'utf8'));
  assert.equal(result.generationQueued, false);
  assert.equal(result.generationJobPath, null);
  assert.equal(handoff.generation_enqueued, false);
});

test('monitor and reject decisions flag deleteMessage so the bot removes the stale card from the channel', async () => {
  // When the research pipeline re-upserts the same recommendation_id a
  // week later (new market signals, same concept), a fresh card is
  // posted. If the old monitor/reject card is still visible, the
  // operator can click the wrong one. Delete the card on those two
  // outcomes so only the latest card is ever on screen.
  const opportunity = JSON.parse(await readFile(
    resolve(process.cwd(), 'services/digital-asset-engine/fixtures/sci-fi-plasma-rifle.opportunity.json'),
    'utf8',
  ));
  const evidenceHash = 'd'.repeat(64);
  const baseStore = (decisionCode) => ({
    async getRecommendation() {
      return {
        recommendation_id: 'monitored-pack', evidence_hash: evidenceHash, status: 'awaiting_review',
        discord_channel_id: 'channel-1', discord_message_id: 'message-1',
        recommendation: {
          schema_version: '1.0', recommendation_id: 'monitored-pack', simulation: false,
          action: 'new_product', existing_product_slug: null,
          title: 'Monitored Pack', summary: 'Early signals.', rationale: ['Two listings.'],
          confidence: 55, evidence_ids: ['11111111-1111-4111-8111-111111111111'], opportunity,
        },
      };
    },
    async insertReview() {}, async updateRecommendation() {},
  });
  const baseInteraction = (decisionCode) => ({
    id: `interaction-${decisionCode}`, type: 3, guild_id: 'guild-1', channel_id: 'channel-1',
    member: { user: { id: 'operator-1' }, roles: [] }, message: { id: 'message-1' },
    data: { custom_id: `dar|${decisionCode}|monitored-pack|${evidenceHash.slice(0, 16)}` },
  });
  const config = {
    guildId: 'guild-1', operatorUserIds: ['operator-1'], operatorRoleId: '',
    env: { DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT: '/tmp/orion-research-decision-tests' },
  };
  const monitored = await recordResearchReviewDecision({
    store: baseStore('m'), config, interaction: baseInteraction('m'),
  });
  assert.equal(monitored.review.decision, 'monitor');
  assert.equal(monitored.deleteMessage, true);
  assert.equal(monitored.messagePatch, null);
  const rejected = await recordResearchReviewDecision({
    store: baseStore('r'), config, interaction: baseInteraction('r'),
  });
  assert.equal(rejected.review.decision, 'reject');
  assert.equal(rejected.deleteMessage, true);
  assert.equal(rejected.messagePatch, null);
});

test('approve decisions keep the card as an audit trail (no deleteMessage, carries status content)', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'orion-research-approve-audit-'));
  const opportunity = JSON.parse(await readFile(
    resolve(process.cwd(), 'services/digital-asset-engine/fixtures/sci-fi-plasma-rifle.opportunity.json'),
    'utf8',
  ));
  const evidenceHash = 'e'.repeat(64);
  const store = {
    async getRecommendation() {
      return {
        recommendation_id: 'approved-pack', evidence_hash: evidenceHash, status: 'awaiting_review',
        discord_channel_id: 'channel-1', discord_message_id: 'message-1',
        recommendation: {
          schema_version: '1.0', recommendation_id: 'approved-pack', simulation: false,
          action: 'new_product', existing_product_slug: null,
          title: 'Approved Pack', summary: 'Ready.', rationale: ['Two listings.'],
          confidence: 55, evidence_ids: ['11111111-1111-4111-8111-111111111111'], opportunity,
        },
      };
    },
    async insertReview() {}, async updateRecommendation() {},
  };
  const result = await recordResearchReviewDecision({
    store,
    config: {
      guildId: 'guild-1', operatorUserIds: ['operator-1'], operatorRoleId: '',
      env: { DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT: root },
    },
    interaction: {
      id: 'interaction-approve-audit', type: 3, guild_id: 'guild-1', channel_id: 'channel-1',
      member: { user: { id: 'operator-1' }, roles: [] }, message: { id: 'message-1' },
      data: { custom_id: `dar|a|approved-pack|${evidenceHash.slice(0, 16)}` },
    },
  });
  assert.equal(result.deleteMessage, false);
  assert.ok(result.messagePatch, 'approve must still patch the card with status content');
  assert.deepEqual(result.messagePatch.components, []);
  assert.match(result.messagePatch.content, /approved/iu);
});
