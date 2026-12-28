import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCampaignCycleDiscordSummary,
  runSupervisedCampaignCycle,
} from '../src/campaign-cycle.mjs';
import { executeSupervisedClippingCampaignCycle } from '../index.mjs';

const NOW = new Date('2026-12-27T10:00:00.000Z');

function sequence(values) {
  const queue = [...values];
  return async () => queue.shift() || { status: 'idle' };
}

test('bounded cycle continues after rejection and stops at one campaign approval card', async () => {
  const messages = [];
  const result = await runSupervisedCampaignCycle({
    discover: async () => ({ status: 'inspection_work_queued', queued_count: 2 }),
    recover: async () => ({ status: 'no_recoverable_joins', recovered_count: 0 }),
    qualify: sequence([
      { status: 'idle' },
      { status: 'idle' },
      { status: 'idle' },
      { status: 'not_shortlisted', job_id: 'qualification-1', rejection: {
        deterministic_status: 'rejected', blockers: ['topic_mismatch'], review: [], score: 0,
      } },
      { status: 'idle' },
      { status: 'awaiting_campaign_decision', job_id: 'qualification-2' },
    ]),
    intake: sequence([
      { status: 'idle' },
      { status: 'completed', job_id: 'intake-1', intake_status: 'qualification_queued' },
      { status: 'idle' },
      { status: 'completed', job_id: 'intake-2', intake_status: 'qualification_queued' },
    ]),
    join: sequence([
      { status: 'completed', job_id: 'join-1', join_status: 'joined_and_verified' },
      { status: 'completed', job_id: 'join-2', join_status: 'joined_and_verified' },
    ]),
    runtimeConfig: { env: {} },
    channelId: 'clipping-channel',
    sendDiscord: async (...args) => { messages.push(args); return { posted: true }; },
    maxSteps: 20,
    now: NOW,
  });

  assert.equal(result.status, 'approval_ready');
  assert.equal(result.approval.job_id, 'qualification-2');
  assert.equal(result.rejections.length, 1);
  assert.equal(result.rejections[0].blockers[0], 'topic_mismatch');
  assert.equal(messages.length, 0, 'the campaign acceptance card is the Discord outcome');
  assert.ok(result.outcomes.length < 20);
});

test('exhausted cycle posts one compact Discord summary with rejection reasons', async () => {
  const posted = [];
  const result = await runSupervisedCampaignCycle({
    discover: async () => ({ status: 'inspection_work_queued', queued_count: 1 }),
    recover: async () => ({ status: 'no_recoverable_joins', recovered_count: 0 }),
    qualify: sequence([{ status: 'not_shortlisted', job_id: 'q1', rejection: {
      deterministic_status: 'rejected', blockers: ['account_bio_link_required'], review: [], score: 0,
    } }, { status: 'idle' }]),
    intake: async () => ({ status: 'idle' }),
    join: async () => ({ status: 'idle' }),
    runtimeConfig: { env: {} },
    channelId: 'clipping-channel',
    sendDiscord: async (_runtime, channelId, payload) => {
      posted.push({ channelId, payload });
      return { posted: true, messageId: 'summary-message' };
    },
    maxSteps: 10,
    now: NOW,
  });

  assert.equal(result.status, 'candidates_exhausted');
  assert.equal(result.discord_summary.message_id, 'summary-message');
  assert.equal(posted.length, 1);
  assert.match(JSON.stringify(posted[0].payload), /account_bio_link_required/u);
  assert.deepEqual(posted[0].payload, buildCampaignCycleDiscordSummary(result));
});

test('exhausted cycle exposes the exact linked-evidence blocker in Discord', async () => {
  const posted = [];
  const result = await runSupervisedCampaignCycle({
    discover: async () => ({ status: 'inspection_work_queued', queued_count: 1 }),
    recover: async () => ({ status: 'no_recoverable_joins', recovered_count: 0 }),
    qualify: async () => ({ status: 'idle' }),
    intake: sequence([{
      status: 'review',
      job_id: 'intake-blocked',
      intake_status: 'inspection_blocked',
      inspection_issue: 'linked_evidence_incomplete (response_too_large) at https://docs.google.com/document/d/example/edit',
    }, { status: 'idle' }]),
    join: async () => ({ status: 'idle' }),
    runtimeConfig: { env: {} },
    channelId: 'clipping-channel',
    sendDiscord: async (_runtime, _channel, payload) => {
      posted.push(payload);
      return { posted: true, messageId: 'blocked-summary' };
    },
    maxSteps: 10,
    now: NOW,
  });

  assert.equal(result.status, 'candidates_exhausted');
  assert.equal(result.rejections.length, 1);
  assert.match(JSON.stringify(posted[0]), /response_too_large/u);
  assert.match(JSON.stringify(posted[0]), /docs\.google\.com/u);
});

test('unexpected cycle failures alert Discord and remain visible to the caller', async () => {
  let alertCount = 0;
  await assert.rejects(() => runSupervisedCampaignCycle({
    discover: async () => { throw new Error('discovery exploded'); },
    recover: async () => ({ status: 'idle' }),
    qualify: async () => ({ status: 'idle' }),
    intake: async () => ({ status: 'idle' }),
    join: async () => ({ status: 'idle' }),
    runtimeConfig: { env: {} },
    channelId: 'clipping-channel',
    sendDiscord: async (_runtime, _channel, payload) => {
      alertCount += 1;
      assert.match(JSON.stringify(payload), /failed/u);
      return { posted: true, messageId: 'alert-message' };
    },
    now: NOW,
  }), /discovery exploded/u);
  assert.equal(alertCount, 1);
});

test('cycle stops cleanly when the shared browser is busy', async () => {
  let workerCalled = false;
  const result = await runSupervisedCampaignCycle({
    discover: async () => ({ status: 'deferred_resource_busy' }),
    recover: async () => { workerCalled = true; return {}; },
    qualify: async () => { workerCalled = true; return {}; },
    intake: async () => { workerCalled = true; return {}; },
    join: async () => { workerCalled = true; return {}; },
    runtimeConfig: { env: {} },
    channelId: 'clipping-channel',
    sendDiscord: async () => ({ posted: true, messageId: 'busy-message' }),
    now: NOW,
  });
  assert.equal(result.status, 'resource_busy');
  assert.equal(workerCalled, false);
});

test('explicit canary enables disabled profiles only in memory and adds no schedule', async () => {
  const result = await executeSupervisedClippingCampaignCycle({
    execute: true,
    includeDisabledProfiles: true,
    postToDiscord: true,
    runtimeConfig: { channelIds: { clipping: 'clipping-channel' }, env: {} },
    store: {},
    dependencies: {
      discover: async () => ({ status: 'inspection_work_queued', queued_count: 0 }),
      recover: async () => ({ status: 'no_recoverable_joins', recovered_count: 0 }),
      qualify: async () => ({ status: 'idle' }),
      intake: async () => ({ status: 'idle' }),
      join: async () => ({ status: 'idle' }),
      sendDiscord: async () => ({ posted: true, messageId: 'summary' }),
    },
  });
  assert.equal(result.status, 'no_work');
  assert.equal(result.discord_summary.message_id, 'summary');
});
