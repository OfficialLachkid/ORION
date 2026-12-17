import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import { runCampaignIntakeWorkerOnce } from '../src/campaign-intake-worker.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';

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
    },
  };
  return { config, job };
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
    store,
    now: NOW,
    intake: async () => ({ status: 'not_shortlisted' }),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.intake_status, 'not_shortlisted');
  assert.equal(transitions[0].outputRef.intake_status, 'not_shortlisted');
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
    store,
    now: NOW,
    intake: async () => ({ status: 'deferred_resource_busy', retryable: true }),
  });
  assert.equal(result.status, 'deferred');
  assert.equal(deferred.nextRetryAt, '2026-12-18T10:02:00.000Z');
});
