import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createMarketplacePermissionRevision } from '../src/automation-policy.mjs';
import { INTAKE_CONTRACT_REVISION } from '../src/campaign-store.mjs';
import { loadClippingEngineConfig } from '../src/config.mjs';
import {
  recoverPreMutationInspectionJoins,
  runInspectionJoinWorkerOnce,
} from '../src/inspection-join-worker.mjs';

async function fixture() {
  const config = await loadClippingEngineConfig();
  const marketplace = config.marketplaces.find((item) => item.key === 'content-rewards');
  const policyRevision = createMarketplacePermissionRevision(marketplace, 'inspection_join');
  return { config, policyRevision };
}

test('inspection worker claims only join jobs and completes verified readback', async () => {
  const { config, policyRevision } = await fixture();
  const calls = [];
  const job = {
    id: 'job-id',
    job_type: 'join_campaign_for_inspection',
    status: 'running',
    claim_token: 'claim-token',
    idempotency_key: 'idempotency-key',
    input_ref: {
      marketplace_key: 'content-rewards',
      campaign_url: 'https://contentrewards.com/c/campaigns/example',
      access_mode: 'open',
      policy_revision: policyRevision,
      search_profile_keys: [],
    },
  };
  const store = {
    claimClippingJobsByType: async (input) => {
      calls.push(['claim', input]);
      return [job];
    },
    completeClaimedJob: async (input) => calls.push(['complete', input]),
    markClaimedJobForReview: async (input) => calls.push(['review', input]),
    enqueueCampaignIntake: async (input) => {
      calls.push(['intake', input]);
      return { id: 'intake-job' };
    },
  };
  const result = await runInspectionJoinWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    joinCampaign: async ({ intent }) => {
      assert.equal(intent, job);
      return { status: 'joined_and_verified', receipt: { readback_status: 'joined_and_verified' } };
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls[0][1].jobTypes, ['join_campaign_for_inspection']);
  assert.equal(calls[1][0], 'complete');
  assert.equal(calls.some(([type]) => type === 'review'), false);
});

test('verified join enqueues each routed profile for evidence intake', async () => {
  const { config, policyRevision } = await fixture();
  const calls = [];
  const store = {
    claimClippingJobsByType: async () => [{
      id: 'job-id',
      status: 'running',
      claim_token: 'claim-token',
      priority: 80,
      input_ref: {
        marketplace_key: 'content-rewards',
        external_campaign_id: 'campaign-1',
        campaign_url: 'https://contentrewards.com/c/campaigns/campaign-1',
        access_mode: 'open',
        policy_revision: policyRevision,
        search_profile_keys: ['podcast-proof-profile', 'gaming-gta-vi-pilot'],
        discovery_inspection_id: 'a'.repeat(64),
      },
    }],
    enqueueCampaignIntake: async (input) => {
      calls.push(input);
      return { id: `intake-${input.searchProfileKey}` };
    },
    completeClaimedJob: async () => {},
    markClaimedJobForReview: async () => { throw new Error('not expected'); },
  };
  const result = await runInspectionJoinWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    joinCampaign: async () => ({ status: 'joined_and_verified', receipt: {} }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls.map((item) => item.searchProfileKey), [
    'gaming-gta-vi-pilot',
    'podcast-proof-profile',
  ]);
  assert.ok(calls.every((item) => item.priority === 80));
  assert.ok(calls.every(
    (item) => item.intakeContractRevision === INTAKE_CONTRACT_REVISION,
  ));
  assert.ok(calls.every((item) => item.discoveryInspectionId === 'a'.repeat(64)));
});

test('ambiguous join outcomes enter durable review without retry', async () => {
  const { config, policyRevision } = await fixture();
  const calls = [];
  const store = {
    claimClippingJobsByType: async () => [{
      id: 'job-id',
      status: 'running',
      claim_token: 'claim-token',
      input_ref: {
        marketplace_key: 'content-rewards',
        campaign_url: 'https://contentrewards.com/c/campaigns/example',
        access_mode: 'open',
        policy_revision: policyRevision,
      },
    }],
    completeClaimedJob: async () => calls.push('complete'),
    markClaimedJobForReview: async (input) => calls.push(input),
  };
  const result = await runInspectionJoinWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    acquireBrowserLock: () => () => {},
    store,
    joinCampaign: async () => ({
      status: 'ambiguous_after_attempt',
      receipt: { readback_status: 'ambiguous_after_attempt' },
    }),
  });
  assert.equal(result.status, 'review');
  assert.equal(calls.length, 1);
  assert.match(calls[0].error, /no automatic retry/u);
});

test('browser contention defers before a one-attempt join job is claimed', async () => {
  const { config } = await fixture();
  let claimed = false;
  const result = await runInspectionJoinWorkerOnce({
    config,
    runtimeConfig: { env: {} },
    store: {
      claimClippingJobsByType: async () => { claimed = true; return []; },
    },
    acquireBrowserLock: () => { throw new Error('Resource lock is already held: browser.lock'); },
  });
  assert.equal(result.status, 'deferred_resource_busy');
  assert.equal(result.resource, 'content_rewards_browser');
  assert.equal(claimed, false);
});

test('pre-mutation browser-open reviews produce one auditable recovery job', async () => {
  const queued = [];
  const reviewed = [{
    id: 'review-job',
    status: 'review',
    job_type: 'join_campaign_for_inspection',
    input_ref: {
      marketplace_key: 'content-rewards',
      external_campaign_id: 'example',
      campaign_url: 'https://contentrewards.com/c/campaigns/example',
      access_mode: 'open',
      policy_revision: 'policy-revision',
    },
    receipt: { readback_status: 'browser_open_failed', join_attempted: false },
  }];
  const result = await recoverPreMutationInspectionJoins({
    store: {
      request: async () => reviewed,
      enqueueInspectionJoin: async (input) => {
        queued.push(input.recoveryOfJobId);
        return { id: 'recovery-job' };
      },
    },
  });
  assert.equal(result.status, 'recovery_jobs_queued');
  assert.equal(result.recovered_count, 1);
  assert.deepEqual(queued, ['review-job']);
  assert.equal(result.recovered[0].recovery_job_id, 'recovery-job');
});

test('typed claim migration atomically filters job types and limits service-role execution', async () => {
  const sql = await readFile(
    new URL('../../../supabase/migrations/20261216_add_typed_orion_job_claim.sql', import.meta.url),
    'utf8',
  );
  assert.match(sql, /job_type = any\(p_job_types\)/u);
  assert.match(sql, /for update skip locked/u);
  assert.match(sql, /revoke all .*from public, anon, authenticated/isv);
  assert.match(sql, /grant execute .*to service_role/isv);
});
