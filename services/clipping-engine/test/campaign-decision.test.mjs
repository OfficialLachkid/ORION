import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isClippingCampaignDecisionTask,
  persistClippingCampaignDecision,
} from '../src/campaign-decision.mjs';

function task() {
  return {
    runtime_action: 'clipping_campaign_decision',
    automation_type: 'clipping_campaign_acceptance',
    clipping_campaign_decision: {
      campaign_id: 'campaign-id',
      job_id: 'job-id',
      revision_hash: 'a'.repeat(64),
      discord_channel_id: 'channel-id',
      discord_message_id: 'message-id',
    },
  };
}

test('campaign decision persists the exact revision and Discord receipt', async () => {
  let input;
  const result = await persistClippingCampaignDecision({
    task: task(),
    decision: {
      decision: 'approve', actorId: 'operator-id', reason: '',
      channelId: 'channel-id', messageId: 'message-id', interactionId: 'interaction-id',
    },
    store: { recordDecision: async (value) => { input = value; return { decision: 'accepted', duplicate: false }; } },
  });
  assert.equal(isClippingCampaignDecisionTask(task()), true);
  assert.equal(input.campaignId, 'campaign-id');
  assert.equal(input.jobId, 'job-id');
  assert.equal(input.revisionHash, 'a'.repeat(64));
  assert.equal(input.decision, 'accepted');
  assert.equal(input.discordInteractionId, 'interaction-id');
  assert.equal(result.decision, 'accepted');
});

test('accepted campaign reports the transactionally queued source job', async () => {
  const result = await persistClippingCampaignDecision({
    task: task(),
    decision: {
      decision: 'approve', actorId: 'operator-id',
      channelId: 'channel-id', messageId: 'message-id', interactionId: 'interaction-id',
    },
    store: {
      recordDecision: async () => ({ id: 'decision-id', decision: 'accepted', duplicate: false }),
      getSourceJobForDecision: async ({ campaignId, decisionId }) => {
        assert.equal(campaignId, 'campaign-id');
        assert.equal(decisionId, 'decision-id');
        return { id: 'source-job-id', status: 'queued' };
      },
    },
  });
  assert.equal(result.source_job_id, 'source-job-id');
  assert.equal(result.source_job_status, 'queued');
});

test('acceptance readback failure does not falsely report a rolled-back decision', async () => {
  const result = await persistClippingCampaignDecision({
    task: task(),
    decision: {
      decision: 'approve', actorId: 'operator-id',
      channelId: 'channel-id', messageId: 'message-id', interactionId: 'interaction-id',
    },
    store: {
      recordDecision: async () => ({ id: 'decision-id', decision: 'accepted', duplicate: false }),
      getSourceJobForDecision: async () => { throw new Error('Temporary database readback failure'); },
    },
  });
  assert.equal(result.decision, 'accepted');
  assert.equal(result.source_job_status, 'unverified');
});

test('campaign decision fails closed without its exact qualification job binding', async () => {
  const missingJob = task();
  delete missingJob.clipping_campaign_decision.job_id;
  await assert.rejects(() => persistClippingCampaignDecision({
    task: missingJob,
    decision: {
      decision: 'approve', actorId: 'operator-id',
      channelId: 'channel-id', messageId: 'message-id', interactionId: 'interaction-id',
    },
    store: { recordDecision: async () => { throw new Error('store must not be called'); } },
  }), /requires job_id/u);
});

test('campaign decision rejects stale message references before persistence', async () => {
  let called = false;
  await assert.rejects(() => persistClippingCampaignDecision({
    task: task(),
    decision: {
      decision: 'reject', actorId: 'operator-id', reason: 'No fit.',
      channelId: 'channel-id', messageId: 'newer-message', interactionId: 'interaction-id',
    },
    store: { recordDecision: async () => { called = true; } },
  }), /stale or unexpected Discord message/u);
  assert.equal(called, false);
});

test('campaign decision rejects duplicate durable decisions', async () => {
  await assert.rejects(() => persistClippingCampaignDecision({
    task: task(),
    decision: {
      decision: 'approve', actorId: 'operator-id',
      channelId: 'channel-id', messageId: 'message-id', interactionId: 'interaction-id-2',
    },
    store: { recordDecision: async () => ({ decision: 'accepted', duplicate: true }) },
  }), /already accepted/u);
});
