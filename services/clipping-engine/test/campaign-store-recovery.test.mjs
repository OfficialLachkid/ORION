import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  enqueueInspectionJoinRecovery,
  listRecoverableInspectionJoinJobs,
} from '../src/inspection-join-recovery.mjs';

function recoverableReview(overrides = {}) {
  return {
    id: 'review-job',
    status: 'review',
    job_type: 'join_campaign_for_inspection',
    priority: 88,
    input_ref: {
      marketplace_key: 'content-rewards',
      external_campaign_id: 'campaign-1',
      campaign_url: 'https://contentrewards.com/c/campaigns/campaign-1',
      access_mode: 'open',
      policy_revision: 'policy-revision',
      search_profile_keys: ['gaming-gta-vi-pilot'],
    },
    receipt: {
      readback_status: 'browser_open_failed',
      join_attempted: false,
    },
    ...overrides,
  };
}

test('recoverable inspection query keeps only exact pre-mutation evidence', async () => {
  const store = { request: async () => [
    recoverableReview(),
    recoverableReview({ id: 'ambiguous', receipt: {
      readback_status: 'ambiguous_after_attempt', join_attempted: true,
    } }),
    recoverableReview({ id: 'already-recovered', input_ref: {
      ...recoverableReview().input_ref,
      recovery_generation: 1,
    } }),
  ] };
  const jobs = await listRecoverableInspectionJoinJobs({ store, limit: 10 });
  assert.deepEqual(jobs.map((job) => job.id), ['review-job']);
});

test('inspection recovery preserves the reviewed receipt and creates a bounded generation', async () => {
  const store = {};
  let enqueued;
  store.enqueueInspectionJoin = async (input) => {
    enqueued = input;
    return { id: 'recovery-job' };
  };
  const job = await enqueueInspectionJoinRecovery({ store, reviewJob: recoverableReview() });
  assert.equal(job.id, 'recovery-job');
  assert.equal(enqueued.recoveryOfJobId, 'review-job');
  assert.equal(enqueued.recoveryGeneration, 1);
  assert.deepEqual(enqueued.searchProfileKeys, ['gaming-gta-vi-pilot']);
});

test('inspection recovery refuses any outcome that may have crossed the mutation boundary', async () => {
  const store = { enqueueInspectionJoin: async () => ({ id: 'not-expected' }) };
  await assert.rejects(() => enqueueInspectionJoinRecovery({ store,
    reviewJob: recoverableReview({ receipt: {
      readback_status: 'submission_outcome_uncertain', join_attempted: true,
    } }),
  }), /exact pre-mutation/u);
});
