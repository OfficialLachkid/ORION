import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  allocateDiscoveryCandidates,
  createDiscoveryCardFingerprint,
  createDiscoveryCandidateCacheRepository,
  createEmptyDiscoveryCandidateCache,
  observeDiscoveryCandidates,
  recordDiscoveryOutcome,
  recordDiscoveryInspection,
} from '../src/discovery-candidate-cache.mjs';

const NOW = new Date('2026-12-20T12:00:00.000Z');

function candidate({ id, rank, profile = 'podcast-proof-profile', priority = 80, budget = 10_000 }) {
  const value = {
    rank,
    source_url: `https://contentrewards.com/c/campaigns/${id}`,
    title: `Campaign ${id}`,
    access_mode: 'unknown',
    routes: [{ search_profile_key: profile, channel_profile_key: 'podcast-fixture' }],
    priority: {
      priority_score: priority,
      visible_economics: {
        budget_remaining: budget,
        budget_total: 20_000,
        rate_maximum_per_thousand: 2,
        minimum_views: 1_000,
        age_label: 'today',
      },
    },
  };
  return { ...value, card_fingerprint: createDiscoveryCardFingerprint(value) };
}

test('new campaigns enter allocation while unchanged recent campaigns remain cached', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const first = candidate({ id: 'first', rank: 1 });
  let cache = createEmptyDiscoveryCandidateCache('content-rewards', NOW);
  cache = observeDiscoveryCandidates(cache, [first], allocator, NOW);
  cache = recordDiscoveryInspection(
    cache,
    first,
    { status: 'inspected', accessMode: 'open' },
    allocator,
    NOW,
  );
  const later = new Date('2026-12-20T14:00:00.000Z');
  const newCampaign = candidate({ id: 'new', rank: 2, priority: 60 });
  const allocation = allocateDiscoveryCandidates({
    candidates: [first, newCampaign],
    cache,
    allocator,
    limit: 20,
    now: later,
  });

  assert.deepEqual(allocation.selected.map((item) => item.candidate.source_url), [
    newCampaign.source_url,
  ]);
  assert.equal(allocation.selected[0].allocation_reason, 'new_candidate');
  assert.equal(allocation.skipped_recent_count, 1);
});

test('material public-card changes bypass the ordinary recheck cooldown', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const original = candidate({ id: 'changed', rank: 1, budget: 10_000 });
  let cache = createEmptyDiscoveryCandidateCache('content-rewards', NOW);
  cache = observeDiscoveryCandidates(cache, [original], allocator, NOW);
  cache = recordDiscoveryInspection(
    cache,
    original,
    { status: 'inspected', accessMode: 'open' },
    allocator,
    NOW,
  );
  const changed = candidate({ id: 'changed', rank: 1, budget: 4_000 });
  const allocation = allocateDiscoveryCandidates({
    candidates: [changed],
    cache,
    allocator,
    limit: 20,
    now: new Date('2026-12-20T14:00:00.000Z'),
  });

  assert.equal(allocation.selected.length, 1);
  assert.equal(allocation.selected[0].allocation_reason, 'material_card_change');
});

test('an unchanged completed outcome cools down and a material budget change revives it', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const original = candidate({ id: 'outcome', rank: 1, budget: 10_000 });
  let cache = createEmptyDiscoveryCandidateCache('content-rewards', NOW);
  cache = observeDiscoveryCandidates(cache, [original], allocator, NOW);
  cache = recordDiscoveryOutcome(
    cache,
    original.source_url,
    { status: 'not_shortlisted', reason: 'insufficient evidence' },
    allocator,
    NOW,
  );

  const unchanged = allocateDiscoveryCandidates({
    candidates: [original],
    cache,
    allocator,
    limit: 20,
    now: new Date('2026-12-21T12:00:00.000Z'),
  });
  assert.equal(unchanged.selected.length, 0);
  assert.equal(unchanged.skipped_recent_count, 1);

  const changed = candidate({ id: 'outcome', rank: 1, budget: 4_000 });
  const revived = allocateDiscoveryCandidates({
    candidates: [changed],
    cache,
    allocator,
    limit: 20,
    now: new Date('2026-12-21T12:00:00.000Z'),
  });
  assert.equal(revived.selected.length, 1);
  assert.equal(revived.selected[0].allocation_reason, 'material_card_change');
});

test('a changed intake contract revives an unchanged completed outcome without deleting history', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const original = candidate({ id: 'contract-change', rank: 1, budget: 10_000 });
  let cache = createEmptyDiscoveryCandidateCache('content-rewards', NOW);
  cache = observeDiscoveryCandidates(cache, [original], allocator, NOW);
  cache = recordDiscoveryOutcome(
    cache,
    original.source_url,
    {
      status: 'not_shortlisted',
      reason: 'old deterministic result',
      contractRevision: 'clipping-intake-v1',
    },
    allocator,
    NOW,
  );

  const allocation = allocateDiscoveryCandidates({
    candidates: [original],
    cache,
    allocator,
    limit: 20,
    outcomeContractRevision: 'clipping-intake-v2',
    now: new Date('2026-12-21T12:00:00.000Z'),
  });

  assert.equal(allocation.selected.length, 1);
  assert.equal(allocation.selected[0].allocation_reason, 'intake_contract_changed');
  assert.equal(cache.entries[0].last_outcome_status, 'not_shortlisted');
  assert.equal(cache.entries[0].outcome_reason, 'old deterministic result');
});

test('an unchanged outcome becomes eligible for a bounded periodic recheck', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const original = candidate({ id: 'periodic', rank: 1 });
  let cache = createEmptyDiscoveryCandidateCache('content-rewards', NOW);
  cache = observeDiscoveryCandidates(cache, [original], allocator, NOW);
  cache = recordDiscoveryOutcome(
    cache,
    original.source_url,
    { status: 'inspection_blocked', reason: 'linked evidence unavailable' },
    allocator,
    NOW,
  );

  const allocation = allocateDiscoveryCandidates({
    candidates: [original],
    cache,
    allocator,
    limit: 20,
    now: new Date('2026-12-28T12:00:00.000Z'),
  });
  assert.equal(allocation.selected.length, 1);
  assert.equal(allocation.selected[0].allocation_reason, 'outcome_recheck_due');
});

test('volatile card counters and age labels do not manufacture a material change', () => {
  const first = candidate({ id: 'stable', rank: 1, budget: 10_200 });
  const noisyRefresh = {
    ...first,
    title: 'Campaign stable 912 clips 3.4M views',
    priority: {
      ...first.priority,
      visible_economics: {
        ...first.priority.visible_economics,
        budget_remaining: 10_150,
        age_label: '1 day ago',
      },
    },
  };

  assert.equal(
    createDiscoveryCardFingerprint(first),
    createDiscoveryCardFingerprint(noisyRefresh),
  );
});

test('gaining a configured topic preference is a material card change', () => {
  const ordinaryGaming = candidate({
    id: 'trend-change',
    rank: 1,
    profile: 'gaming-gta-vi-pilot',
  });
  const currentlyPreferred = {
    ...ordinaryGaming,
    routes: ordinaryGaming.routes.map((route) => ({
      ...route,
      matched_preferred_terms: ['gta vi'],
    })),
  };

  assert.notEqual(
    createDiscoveryCardFingerprint(ordinaryGaming),
    createDiscoveryCardFingerprint(currentlyPreferred),
  );
});

test('selection shares bounded detail capacity across routed profiles', async () => {
  const config = await loadClippingEngineConfig();
  const allocator = config.discovery_allocator;
  const candidates = [
    candidate({ id: 'podcast-1', rank: 1, profile: 'podcast-proof-profile', priority: 100 }),
    candidate({ id: 'podcast-2', rank: 2, profile: 'podcast-proof-profile', priority: 99 }),
    candidate({ id: 'gaming-1', rank: 3, profile: 'gaming-gta-vi-pilot', priority: 50 }),
    candidate({ id: 'gaming-2', rank: 4, profile: 'gaming-gta-vi-pilot', priority: 49 }),
  ];
  const allocation = allocateDiscoveryCandidates({
    candidates,
    cache: createEmptyDiscoveryCandidateCache('content-rewards', NOW),
    allocator,
    limit: 2,
    now: NOW,
  });

  assert.deepEqual(allocation.selected.map((item) => item.candidate.source_url), [
    candidates[0].source_url,
    candidates[2].source_url,
  ]);
  assert.deepEqual(allocation.selected_by_profile, {
    'gaming-gta-vi-pilot': 1,
    'podcast-proof-profile': 1,
  });
});

test('local repository round-trips the bounded cache and rejects corrupt state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-discovery-cache-'));
  const repository = createDiscoveryCandidateCacheRepository({
    cacheDirectory: directory,
    marketplaceKey: 'content-rewards',
  });
  try {
    const empty = await repository.load(NOW);
    await repository.save(empty);
    assert.deepEqual(await repository.load(NOW), empty);

    await writeFile(repository.path, '{not-json', 'utf8');
    await assert.rejects(repository.load(NOW));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
