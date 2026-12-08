import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvidenceReport,
  conceptTokens,
  selectCoherentEvidenceCluster,
  tokenMatches,
} from '../src/analyzer.mjs';

function row(runId, observedAt, rank, suffix = 'weapon') {
  return {
    run_id: runId,
    observation_id: `${rank}1111111-1111-4111-8111-111111111111`.slice(0, 36),
    view_id: 'top-sellers-pixel-art',
    signal: 'marketplace_rank_proxy',
    listing_url: `https://maker.itch.io/${suffix}`,
    title: suffix,
    creator: 'maker',
    price_text: '$4.99',
    observed_at: observedAt,
    rank,
  };
}

test('keeps a first snapshot in monitoring without a model recommendation gate', () => {
  const report = buildEvidenceReport([row('run-1', '2026-10-16T10:00:00.000Z', 2)], 2);
  assert.equal(report.status, 'monitoring');
  assert.equal(report.snapshot_count, 1);
});

test('exposes transparent rank movement after two snapshots', () => {
  const report = buildEvidenceReport([
    row('run-2', '2026-10-16T10:00:00.000Z', 2),
    row('run-1', '2026-10-15T10:00:00.000Z', 5),
  ], 2);
  assert.equal(report.status, 'eligible_for_local_analysis');
  assert.equal(report.minimum_snapshots, 2);
  assert.equal(report.evidence[0].rank_change, 3);
  assert.match(report.limitations[0], /proxy/u);
});

test('selects one coherent multi-creator concept before local inference', () => {
  const report = buildEvidenceReport([
    { ...row('run-2', '2026-10-16T10:00:00.000Z', 2, 'magic-effects'), title: 'Magic Effects', creator: 'one' },
    { ...row('run-2', '2026-10-16T10:00:00.000Z', 3, 'combat-effects'), title: 'Combat Effects', creator: 'two' },
    { ...row('run-2', '2026-10-16T10:00:00.000Z', 4, 'forest-tiles'), title: 'Forest Tiles', creator: 'three' },
    row('run-1', '2026-10-15T10:00:00.000Z', 5, 'magic-effects'),
  ], 2);
  const clustered = selectCoherentEvidenceCluster(report);
  assert.equal(clustered.evidence_cluster.concept, 'effect');
  assert.equal(clustered.evidence_cluster.creator_count, 2);
  assert.deepEqual(clustered.evidence.map((item) => item.title), ['Magic Effects', 'Combat Effects']);
});

test('conceptTokens stems trailing plurals and drops generic marketplace words', () => {
  // Shared with the adapter validator: if these rules drift between
  // the two stages the analyzer can pick a cluster the validator will
  // never let through. "pixel"/"pack"/"original" are noise; "character"
  // and "characters" must collapse to the same stem so a cluster on
  // "character" matches listings titled "Characters".
  assert.deepEqual(conceptTokens('Pixel RPG original pack'), []);
  assert.deepEqual(conceptTokens('Characters'), ['character']);
  assert.deepEqual(conceptTokens('Combat Effects'), ['combat', 'effect']);
});

test('tokenMatches allows morphological variants but not short prefix collisions', () => {
  assert.equal(tokenMatches('character', 'character'), true);
  // After stemming, both sides should normalize to the same token, but
  // tokenMatches also handles the longer-stem case (characteristic).
  assert.equal(tokenMatches('character', 'characteristic'), true);
  assert.equal(tokenMatches('spell', 'spelling'), true);
  // Shorter than 5 chars on the shorter side: must not prefix-match
  // unrelated longer words. Keeps "fire" from matching "firearm" via
  // prefix alone.
  assert.equal(tokenMatches('fire', 'firearm'), false);
  assert.equal(tokenMatches('combat', 'tileset'), false);
});

test('does not invoke inference for unrelated marketplace listings', () => {
  const report = buildEvidenceReport([
    { ...row('run-2', '2026-10-16T10:00:00.000Z', 2, 'magic-effects'), title: 'Magic Effects', creator: 'one' },
    { ...row('run-2', '2026-10-16T10:00:00.000Z', 3, 'forest-tiles'), title: 'Forest Tiles', creator: 'two' },
    row('run-1', '2026-10-15T10:00:00.000Z', 5, 'magic-effects'),
  ], 2);
  assert.equal(selectCoherentEvidenceCluster(report), null);
});
