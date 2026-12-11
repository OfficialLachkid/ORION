import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  backfillDigitalAssetPackCards,
  resolveCurrentPackCardComponents,
} from '../src/pack-card-backfill.mjs';

const manifestHash = 'a'.repeat(64);
const listingHash = 'c'.repeat(64);

async function createArchive() {
  const root = await mkdtemp(resolve(tmpdir(), 'orion-backfill-'));
  async function writePackState(slug, discordState, releaseState = null) {
    const reviewDir = resolve(root, slug, 'review');
    await mkdir(reviewDir, { recursive: true });
    await writeFile(resolve(reviewDir, 'discord.json'), `${JSON.stringify(discordState, null, 2)}\n`);
    if (releaseState) {
      await writeFile(resolve(reviewDir, 'itch-release.json'), `${JSON.stringify(releaseState, null, 2)}\n`);
    }
  }
  return { root, writePackState };
}

test('resolveCurrentPackCardComponents returns full Pack buttons when no decision has been made yet', () => {
  const components = resolveCurrentPackCardComponents({
    guildId: 'guild-1',
    discordState: {
      channel_id: 'c1',
      overview_message_id: 'm1',
      product_slug: 'fantasy-scythe-pack',
      manifest_hash: manifestHash,
      listing_hash: listingHash,
      marketplace_review_mode: 'local_generation',
      review_revision: 1,
      last_decision: null,
    },
  });
  const labels = components[0].components.map((component) => component.label);
  assert.ok(labels.includes('Approve Pack'));
  assert.ok(labels.includes('Expand Pack'));
  assert.ok(labels.includes('Reject Pack'));
});

test('resolveCurrentPackCardComponents returns link-only after any decision but before publication', () => {
  // Mid-pipeline (approved but not yet verified_public, or
  // request_changes with a revision worker in flight) must stay
  // link-only so iteration cannot race the workers.
  const components = resolveCurrentPackCardComponents({
    guildId: 'guild-1',
    discordState: {
      channel_id: 'c1',
      overview_message_id: 'm1',
      product_slug: 'fantasy-scythe-pack',
      manifest_hash: manifestHash,
      itch_url: 'https://vbjservices.itch.io/fantasy-scythe-pack',
      last_decision: { decision: 'approve', decided_at: 't' },
    },
  });
  const labels = components[0].components.map((component) => component.label);
  assert.deepEqual(labels, ['Open itch.io Draft', 'Open Manifest']);
});

test('resolveCurrentPackCardComponents restores Request Changes + Expand Pack once the release is verified_public', () => {
  const components = resolveCurrentPackCardComponents({
    guildId: 'guild-1',
    discordState: {
      channel_id: 'c1',
      overview_message_id: 'm1',
      product_slug: 'fantasy-scythe-pack',
      manifest_hash: manifestHash,
      last_decision: { decision: 'approve' },
    },
    releaseState: {
      status: 'verified_public',
      public_url: 'https://vbjservices.itch.io/fantasy-scythe-pack',
    },
  });
  const labels = components[0].components.map((component) => component.label);
  assert.deepEqual(labels, [
    'Request Changes',
    'Expand Pack',
    'Open Public itch.io Page',
    'Open Manifest',
  ]);
});

test('resolveCurrentPackCardComponents returns null when the pack has no overview message bound', () => {
  assert.equal(resolveCurrentPackCardComponents({
    guildId: 'guild-1',
    discordState: { product_slug: 'x', manifest_hash: manifestHash, channel_id: 'c1', overview_message_id: null },
  }), null);
  assert.equal(resolveCurrentPackCardComponents({
    guildId: 'guild-1',
    discordState: { product_slug: 'x', manifest_hash: 'invalid-hash', channel_id: 'c1', overview_message_id: 'm1' },
  }), null);
});

test('backfillDigitalAssetPackCards patches every bound pack, skips unbound and research/assets subdirs, and is rate-limited', async () => {
  const { root, writePackState } = await createArchive();
  await writePackState('alpha-pack', {
    channel_id: 'ch-1', overview_message_id: 'msg-1', product_slug: 'alpha-pack',
    manifest_hash: manifestHash, last_decision: null, review_revision: 1,
  });
  await writePackState('beta-pack', {
    channel_id: 'ch-2', overview_message_id: 'msg-2', product_slug: 'beta-pack',
    manifest_hash: 'b'.repeat(64), last_decision: { decision: 'approve' },
  });
  await writePackState('gamma-pack', {
    channel_id: 'ch-3', overview_message_id: 'msg-3', product_slug: 'gamma-pack',
    manifest_hash: 'd'.repeat(64), last_decision: { decision: 'approve' },
  }, { status: 'verified_public', public_url: 'https://x.itch.io/g' });
  // No overview message -> must be skipped, not errored.
  await writePackState('unbound-pack', {
    channel_id: 'ch-4', overview_message_id: null, product_slug: 'unbound-pack',
    manifest_hash: 'e'.repeat(64),
  });
  // Non-pack subdirectories must not be treated as packs.
  await mkdir(resolve(root, 'research'), { recursive: true });
  await mkdir(resolve(root, 'assets'), { recursive: true });

  const patches = [];
  let sleepCalls = 0;
  const result = await backfillDigitalAssetPackCards({
    token: 'test-token',
    guildId: 'guild-1',
    archiveRoot: root,
    discordRequest: async (_token, path, init) => {
      patches.push({ path, body: init?.body });
      return { id: path.split('/').pop() };
    },
    sleep: async () => { sleepCalls += 1; },
    rateLimitMs: 1,
  });

  assert.equal(result.attempted, 3, 'alpha, beta, gamma count as attempts; unbound/research/assets do not');
  assert.equal(result.patched, 3);
  assert.equal(result.skipped, 1, 'unbound-pack is the only skip');
  assert.equal(result.errors, 0);
  // Rate limiting fires between attempts (sleeping after the final
  // attempt is harmless and keeps the loop simple).
  assert.ok(sleepCalls >= 2, `expected at least 2 sleep calls, got ${sleepCalls}`);
  // alpha-pack has no decision -> full Pack buttons.
  const alphaBody = patches.find((patch) => patch.path.includes('msg-1')).body;
  assert.deepEqual(alphaBody.components[0].components.map((component) => component.label), [
    'Approve Pack', 'Request Changes', 'Expand Pack', 'Reject Pack', 'Open Manifest',
  ]);
  // beta-pack mid-pipeline -> link-only.
  const betaBody = patches.find((patch) => patch.path.includes('msg-2')).body;
  assert.deepEqual(betaBody.components[0].components.map((component) => component.label), [
    'Open Manifest',
  ]);
  // gamma-pack verified_public -> restored Request Changes + Expand Pack.
  const gammaBody = patches.find((patch) => patch.path.includes('msg-3')).body;
  assert.deepEqual(gammaBody.components[0].components.map((component) => component.label), [
    'Request Changes', 'Expand Pack', 'Open Public itch.io Page', 'Open Manifest',
  ]);
});

test('backfillDigitalAssetPackCards bails cleanly when token/guild/archive are missing', async () => {
  const result = await backfillDigitalAssetPackCards({
    token: '', guildId: '', archiveRoot: '',
    discordRequest: async () => { throw new Error('should not be called'); },
  });
  assert.equal(result.reason, 'missing_runtime');
  assert.equal(result.attempted, 0);
});

test('backfillDigitalAssetPackCards records patch errors without aborting the whole run', async () => {
  const { root, writePackState } = await createArchive();
  await writePackState('alpha-pack', {
    channel_id: 'ch-1', overview_message_id: 'msg-1', product_slug: 'alpha-pack',
    manifest_hash: manifestHash, last_decision: null,
  });
  await writePackState('beta-pack', {
    channel_id: 'ch-2', overview_message_id: 'msg-2', product_slug: 'beta-pack',
    manifest_hash: 'b'.repeat(64), last_decision: null,
  });
  let call = 0;
  const result = await backfillDigitalAssetPackCards({
    token: 't', guildId: 'g', archiveRoot: root,
    discordRequest: async () => {
      call += 1;
      if (call === 1) throw new Error('Discord 404: Unknown Message');
      return { id: 'ok' };
    },
    sleep: async () => {},
  });
  assert.equal(result.attempted, 2);
  assert.equal(result.patched, 1);
  assert.equal(result.errors, 1);
});
