import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import { runCampaignIntakeWorkerOnce } from '../src/campaign-intake-worker.mjs';
import { INTAKE_CONTRACT_REVISION } from '../src/campaign-store.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  createEmptyDiscoveryCandidateCache,
  observeDiscoveryCandidates,
} from '../src/discovery-candidate-cache.mjs';

const NOW = new Date('2026-12-18T10:00:00.000Z');

async function fixture() {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const policyRevision = createMarketplacePermissionRevision(marketplace, 'discovery');
  const job = {
    id: 'intake-job',
    claim_token: 'claim-token',
    input_ref: {
      marketplace_key: marketplace.key,
      external_campaign_id: 'campaign-1',
      campaign_url: 'https://contentrewards.com/c/campaigns/campaign-1',
      search_profile_key: 'gaming-gta-vi-pilot',
      discovery_policy_revision: policyRevision,
      intake_contract_revision: INTAKE_CONTRACT_REVISION,
    },
  };
  return { config, job };
}

function candidateCacheFixture(config, sourceUrl) {
  const candidate = {
    rank: 1,
    source_url: sourceUrl,
    title: 'Campaign 1',
    access_mode: 'open',
    routes: [{
      search_profile_key: 'gaming-gta-vi-pilot',
      channel_profile_key: 'gaming-pilot',
    }],
    priority: {
      priority_score: 70,
      visible_economics: {
        budget_remaining: 1_000,
        budget_total: 2_000,
        rate_maximum_per_thousand: 2,
        minimum_views: 1_000,
        age_label: 'today',
      },
    },
  };
  let cache = observeDiscoveryCandidates(
    createEmptyDiscoveryCandidateCache('content-rewards', NOW),
    [candidate],
    config.discovery_allocator,
    NOW,
  );
  return {
    repository: {
      async load() { return cache; },
      async save(value) { cache = value; return value; },
    },
    current() { return cache; },
  };
}

test('campaign intake worker persists a joined candidate and completes its durable job', async () => {
  const { config, job } = await fixture();
  const transitions = [];
  const store = {
    async claimClippingJobsByType() { return [job]; },
    async completeClaimedJob(input) { transitions.push(['complete', input]); },
    async markClaimedJobForReview(input) { transitions.push(['review', input]); },
  };
  const result = await runCampaignIntakeWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    now: NOW,
    intake: async ({ request, store: receivedStore }) => {
      assert.equal(receivedStore, store);
      assert.equal(request.discovery_approval.approved, true);
      assert.equal(request.search_profile_key, 'gaming-gta-vi-pilot');
      return {
        status: 'qualification_queued',
        persistence: { campaign_id: 'campaign-row', qualification_job_id: 'qualification-job' },
      };
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(transitions[0][0], 'complete');
  assert.equal(transitions.some(([type]) => type === 'review'), false);
});

test('an unsuitable joined campaign completes as evaluated instead of blocking later candidates', async () => {
  const { config, job } = await fixture();
  const transitions = [];
  const store = {
    async claimClippingJobsByType() { return [job]; },
    async completeClaimedJob(input) { transitions.push(input); },
    async markClaimedJobForReview() { throw new Error('not expected'); },
  };
  const result = await runCampaignIntakeWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    now: NOW,
    intake: async () => ({
      status: 'not_shortlisted',
      deterministic_assessment: {
        score: 0,
        eligibility: {
          status: 'rejected',
          blockers: ['account_bio_link_required'],
          review: ['source_permission_not_confirmed'],
        },
      },
    }),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.intake_status, 'not_shortlisted');
  assert.equal(transitions[0].outputRef.intake_status, 'not_shortlisted');
  assert.deepEqual(transitions[0].outputRef.rejection.blockers, ['account_bio_link_required']);
  assert.deepEqual(transitions[0].receipt.rejection.review, ['source_permission_not_confirmed']);
});

test('resource contention defers intake with a durable retry timestamp', async () => {
  const { config, job } = await fixture();
  let deferred = null;
  const store = {
    async claimClippingJobsByType() { return [job]; },
    async deferClaimedJob(input) { deferred = input; },
    async markClaimedJobForReview() { throw new Error('not expected'); },
  };
  const result = await runCampaignIntakeWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    now: NOW,
    intake: async () => ({ status: 'deferred_resource_busy', retryable: true }),
  });
  assert.equal(result.status, 'deferred');
  assert.equal(deferred.nextRetryAt, '2026-12-18T10:02:00.000Z');
});

test('transient linked evidence failures retry with exact evidence and suppress duplicate discovery', async () => {
  const { config, job } = await fixture();
  const cache = candidateCacheFixture(config, job.input_ref.campaign_url);
  let deferred = null;
  const store = {
    async claimClippingJobsByType() { return [{ ...job, attempt_count: 2 }]; },
    async deferClaimedJob(input) { deferred = input; },
    async markClaimedJobForReview() { throw new Error('not expected'); },
  };
  const inspection = {
    status: 'linked_evidence_incomplete',
    linked_evidence_errors: [{
      reason: 'http_error',
      url: 'https://docs.google.com/document/d/example/edit',
    }],
  };
  const result = await runCampaignIntakeWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    candidateCacheRepository: cache.repository,
    now: NOW,
    intake: async () => ({ status: 'inspection_blocked', retryable: true, inspection }),
  });

  assert.equal(result.status, 'deferred');
  assert.equal(result.retry_at, '2026-12-18T10:04:00.000Z');
  assert.deepEqual(deferred.receipt.inspection, inspection);
  assert.match(deferred.error, /http_error/u);
  assert.match(deferred.error, /docs\.google\.com/u);
  assert.equal(cache.current().entries[0].last_outcome_status, 'inspection_blocked');
  assert.equal(cache.current().entries[0].outcome_card_fingerprint, cache.current().entries[0].card_fingerprint);
  assert.equal(cache.current().entries[0].outcome_contract_revision, INTAKE_CONTRACT_REVISION);
});

test('non-transient inspection blockers preserve exact evidence for human review', async () => {
  const { config, job } = await fixture();
  const cache = candidateCacheFixture(config, job.input_ref.campaign_url);
  let reviewed = null;
  const store = {
    async claimClippingJobsByType() { return [job]; },
    async markClaimedJobForReview(input) { reviewed = input; },
  };
  const inspection = {
    status: 'linked_evidence_incomplete',
    linked_evidence_errors: [{
      reason: 'unsupported_host',
      url: 'https://files.example.invalid/terms',
    }],
  };
  const result = await runCampaignIntakeWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    candidateCacheRepository: cache.repository,
    now: NOW,
    intake: async () => ({ status: 'inspection_blocked', retryable: false, inspection }),
  });

  assert.equal(result.status, 'review');
  assert.deepEqual(reviewed.outputRef.inspection, inspection);
  assert.deepEqual(reviewed.receipt.inspection, inspection);
  assert.match(reviewed.error, /unsupported_host/u);
  assert.equal(cache.current().entries[0].last_outcome_status, 'inspection_blocked');
});
