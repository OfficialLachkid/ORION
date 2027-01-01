import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { INTAKE_CONTRACT_REVISION } from '../src/campaign-store.mjs';
import { queueRankedCampaignInspections } from '../src/discovery-orchestrator.mjs';
import { createEmptyDiscoveryCandidateCache } from '../src/discovery-candidate-cache.mjs';

const NOW = new Date('2026-12-18T10:00:00.000Z');

function rankedCandidate(rank, suffix) {
  return {
    rank,
    source_url: `https://contentrewards.com/c/campaigns/${suffix}`,
    title: `GTA VI campaign ${suffix}`,
    access_mode: 'unknown',
    routes: [{
      search_profile_key: 'gaming-gta-vi-pilot',
      channel_profile_key: 'gaming-pilot',
      matched_include_terms: ['gta vi'],
    }],
    priority: { priority_score: 90 - rank },
  };
}

function memoryCacheRepository() {
  let current = null;
  return {
    path: 'memory://content-rewards',
    async load(now) {
      current ||= createEmptyDiscoveryCandidateCache('content-rewards', now);
      return structuredClone(current);
    },
    async save(cache) {
      current = structuredClone(cache);
      return structuredClone(current);
    },
    snapshot() { return structuredClone(current); },
  };
}

test('ranked discovery queues multiple candidates and continues after unsuitable access', async () => {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const calls = [];
  const store = {
    async enqueueInspectionJoin(input) {
      calls.push(['join', input]);
      return { id: `join-${input.externalCampaignId}` };
    },
    async enqueueCampaignIntake(input) {
      calls.push(['intake', input]);
      return { id: `intake-${input.externalCampaignId}` };
    },
  };
  const statuses = new Map([
    ['first', { status: 'join_required', access_mode: 'open' }],
    ['second', { status: 'application_only', access_mode: 'application_only' }],
    ['third', { status: 'inspected', access_mode: 'open' }],
  ]);
  const result = await queueRankedCampaignInspections({
    discovery: {
      status: 'ranked_for_read_only_inspection',
      discovered_count: 48,
      ranked_count: 3,
      candidates: [
        rankedCandidate(1, 'first'),
        rankedCandidate(2, 'second'),
        rankedCandidate(3, 'third'),
      ],
    },
    config,
    marketplace,
    runtimeConfig: { env: {} },
    store,
    candidateCacheRepository: memoryCacheRepository(),
    now: NOW,
    inspectCampaign: async ({ campaignUrl, approval }) => {
      assert.equal(approval.approved, true);
      assert.equal(approval.action, 'discovery');
      return statuses.get(new URL(campaignUrl).pathname.split('/').at(-1));
    },
  });
  assert.equal(result.status, 'inspection_work_queued');
  assert.equal(result.inspected_count, 3);
  assert.equal(result.queued_count, 2);
  assert.deepEqual(calls.map(([type, input]) => [type, input.externalCampaignId]), [
    ['join', 'first'],
    ['intake', 'third'],
  ]);
  assert.equal(
    calls.find(([type]) => type === 'intake')[1].intakeContractRevision,
    INTAKE_CONTRACT_REVISION,
  );
  assert.equal(result.candidates[1].queued_jobs.length, 0);
});

test('discovery orchestration bounds detail reads without a hard one-candidate stop', async () => {
  const config = await loadClippingEngineConfig();
  config.budgets.max_inspection_joins_per_run = 3;
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  let detailReads = 0;
  const result = await queueRankedCampaignInspections({
    discovery: {
      status: 'ranked_for_read_only_inspection',
      discovered_count: 100,
      ranked_count: 10,
      candidates: Array.from({ length: 10 }, (_, index) => (
        rankedCandidate(index + 1, `candidate-${index + 1}`)
      )),
    },
    config,
    marketplace,
    runtimeConfig: { env: {} },
    store: {
      async enqueueInspectionJoin(input) { return { id: `job-${input.externalCampaignId}` }; },
    },
    candidateCacheRepository: memoryCacheRepository(),
    now: NOW,
    inspectCampaign: async () => {
      detailReads += 1;
      return { status: 'join_required', access_mode: 'open' };
    },
  });
  assert.equal(detailReads, 3);
  assert.equal(result.detail_limit, 3);
  assert.equal(result.queued_count, 3);
});

test('later runs advance through the uninspected backlog instead of repeating the same leaders', async () => {
  const config = await loadClippingEngineConfig();
  config.budgets.max_inspection_joins_per_run = 3;
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const repository = memoryCacheRepository();
  const inspected = [];
  const options = {
    discovery: {
      status: 'ranked_for_read_only_inspection',
      discovered_count: 10,
      ranked_count: 10,
      candidates: Array.from({ length: 10 }, (_, index) => (
        rankedCandidate(index + 1, `candidate-${index + 1}`)
      )),
    },
    config,
    marketplace,
    runtimeConfig: { env: {} },
    candidateCacheRepository: repository,
    store: {
      async enqueueInspectionJoin(input) { return { id: `job-${input.externalCampaignId}` }; },
    },
    inspectCampaign: async ({ campaignUrl }) => {
      inspected.push(new URL(campaignUrl).pathname.split('/').at(-1));
      return { status: 'join_required', access_mode: 'open' };
    },
  };
  const first = await queueRankedCampaignInspections({ ...options, now: NOW });
  const second = await queueRankedCampaignInspections({
    ...options,
    now: new Date('2026-12-18T12:00:00.000Z'),
  });

  assert.deepEqual(inspected, [
    'candidate-1', 'candidate-2', 'candidate-3',
    'candidate-4', 'candidate-5', 'candidate-6',
  ]);
  assert.deepEqual(first.candidates.map((item) => item.allocation_reason), [
    'new_candidate', 'new_candidate', 'new_candidate',
  ]);
  assert.deepEqual(second.candidates.map((item) => item.allocation_reason), [
    'uninspected_backlog', 'uninspected_backlog', 'uninspected_backlog',
  ]);
  assert.equal(second.allocator.skipped_recent_count, 3);
  assert.equal(repository.snapshot().entries.length, 10);
});

test('one detail failure is cached for retry and does not block later candidates', async () => {
  const config = await loadClippingEngineConfig();
  config.budgets.max_inspection_joins_per_run = 3;
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const calls = [];
  const result = await queueRankedCampaignInspections({
    discovery: {
      status: 'ranked_for_read_only_inspection',
      discovered_count: 3,
      ranked_count: 3,
      candidates: [
        rankedCandidate(1, 'fails'),
        rankedCandidate(2, 'continues'),
        rankedCandidate(3, 'also-continues'),
      ],
    },
    config,
    marketplace,
    runtimeConfig: { env: {} },
    candidateCacheRepository: memoryCacheRepository(),
    store: {
      async enqueueInspectionJoin(input) {
        calls.push(input.externalCampaignId);
        return { id: `job-${input.externalCampaignId}` };
      },
    },
    now: NOW,
    inspectCampaign: async ({ campaignUrl }) => {
      if (campaignUrl.endsWith('/fails')) throw new Error('temporary browser failure');
      return { status: 'join_required', access_mode: 'open' };
    },
  });

  assert.equal(result.candidates[0].inspection_status, 'inspection_error');
  assert.match(result.candidates[0].error, /temporary browser failure/u);
  assert.deepEqual(calls, ['continues', 'also-continues']);
  assert.equal(result.queued_count, 2);
});

test('a material card change enqueues a new durable inspection attempt', async () => {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const repository = memoryCacheRepository();
  const queued = [];
  const store = {
    async enqueueCampaignIntake(input) {
      queued.push(input);
      return { id: `intake-${queued.length}`, status: 'queued' };
    },
  };
  const candidate = rankedCandidate(1, 'changed');
  const options = {
    config,
    marketplace,
    runtimeConfig: { env: {} },
    store,
    candidateCacheRepository: repository,
    inspectCampaign: async () => ({ status: 'inspected', access_mode: 'open' }),
  };
  const discover = (cardFingerprint) => ({
    status: 'ranked_for_read_only_inspection',
    discovered_count: 1,
    ranked_count: 1,
    candidates: [{ ...candidate, card_fingerprint: cardFingerprint }],
  });
  const first = await queueRankedCampaignInspections({
    ...options,
    discovery: discover('a'.repeat(64)),
    now: NOW,
  });
  const unchanged = await queueRankedCampaignInspections({
    ...options,
    discovery: discover('a'.repeat(64)),
    now: new Date('2026-12-18T10:01:00.000Z'),
  });
  const changed = await queueRankedCampaignInspections({
    ...options,
    discovery: discover('b'.repeat(64)),
    now: new Date('2026-12-18T10:02:00.000Z'),
  });

  assert.equal(first.queued_count, 1);
  assert.equal(unchanged.queued_count, 0);
  assert.equal(changed.candidates[0].allocation_reason, 'material_card_change');
  assert.equal(changed.queued_count, 1);
  assert.ok(queued.every((item) => /^[a-f0-9]{64}$/u.test(item.discoveryInspectionId)));
  assert.notEqual(queued[0].discoveryInspectionId, queued[1].discoveryInspectionId);
  assert.deepEqual(changed.candidates[0].queued_jobs, [{
    job_id: 'intake-2',
    job_type: 'inspect_campaign_revision',
  }]);
  assert.equal(repository.snapshot().entries[0].detail_attempt_count, 2);

  await queueRankedCampaignInspections({
    ...options,
    candidateCacheRepository: memoryCacheRepository(),
    discovery: discover('a'.repeat(64)),
    now: new Date('2027-02-01T10:00:00.000Z'),
  });
  assert.notEqual(queued[0].discoveryInspectionId, queued[2].discoveryInspectionId);
});

test('a deduplicated terminal job is reported but never counted as fresh work', async () => {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const result = await queueRankedCampaignInspections({
    discovery: {
      status: 'ranked_for_read_only_inspection',
      discovered_count: 1,
      ranked_count: 1,
      candidates: [rankedCandidate(1, 'replayed')],
    },
    config,
    marketplace,
    runtimeConfig: { env: {} },
    candidateCacheRepository: memoryCacheRepository(),
    store: {
      async enqueueCampaignIntake() { return { id: 'existing-job', status: 'completed' }; },
    },
    inspectCampaign: async () => ({ status: 'inspected', access_mode: 'open' }),
    now: NOW,
  });
  assert.equal(result.queued_count, 0);
  assert.deepEqual(result.candidates[0].queued_jobs, []);
  assert.deepEqual(result.candidates[0].already_terminal_jobs, [{
    job_id: 'existing-job',
    job_type: 'inspect_campaign_revision',
    status: 'completed',
  }]);
});
