import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchMorningShiftOutboundEvents } from './dispatch-outbound-events.mjs';

function makeConfig() {
  return {
    env: { DISCORD_BOT_TOKEN: 'botXYZ' },
    channelIds: {
      outreachSent: 'C_SENT',
      taskQueue: 'C_QUEUE',
      systemLogs: 'C_SYSLOG',
    },
  };
}

// The task_execution_result shape the executor emits for a sent
// gmail_send_draft with a lead_id — see executor.mjs:1575.
function makeSentOutreachEvent() {
  return {
    channelKey: 'outreachSent',
    type: 'task_execution_result',
    message: 'Execution result for TASK-X: Sent drafted email to lead@example.nl.',
    metadata: {
      taskId: 'TASK-X',
      action: 'gmail_send_draft',
      state: 'sent',
      severity: 'success',
      emailTo: 'lead@example.nl',
      emailSubject: 'Quick question',
      emailBody: 'Body preview',
      emailPreview: 'Body preview',
      gmailDraftId: 'DRAFT1',
      gmailMessageId: 'MSG1',
      gmailThreadId: 'THREAD1',
      leadId: 'LEAD-1',
      leadBusinessName: 'Example BV',
      leadDomain: 'example.nl',
    },
  };
}

test('dispatchMorningShiftOutboundEvents returns [] for empty/missing inputs', async () => {
  assert.deepEqual(await dispatchMorningShiftOutboundEvents(makeConfig(), []), []);
  assert.deepEqual(await dispatchMorningShiftOutboundEvents(makeConfig(), undefined), []);
  assert.deepEqual(await dispatchMorningShiftOutboundEvents(makeConfig(), null), []);
});

test('dispatchMorningShiftOutboundEvents routes task_execution_result to the mapped channel', async () => {
  const sends = [];
  const result = await dispatchMorningShiftOutboundEvents(
    makeConfig(),
    [makeSentOutreachEvent()],
    {
      sendDiscordChannelMessage: async (config, channelId, payload) => {
        sends.push({ channelId, payload });
        return { posted: true, channelId, messageId: 'MID-1' };
      },
    },
  );
  assert.equal(sends.length, 1);
  assert.equal(sends[0].channelId, 'C_SENT');
  assert.ok(sends[0].payload, 'payload must be built from the event');
  assert.equal(result.length, 1);
  assert.equal(result[0].posted, true);
  assert.equal(result[0].channelKey, 'outreachSent');
});

test('dispatchMorningShiftOutboundEvents skips events whose channelKey has no mapped channelId', async () => {
  const sends = [];
  const configWithoutSent = { ...makeConfig(), channelIds: { taskQueue: 'C_QUEUE' } };
  const result = await dispatchMorningShiftOutboundEvents(
    configWithoutSent,
    [makeSentOutreachEvent()],
    {
      sendDiscordChannelMessage: async (_c, channelId, payload) => {
        sends.push({ channelId, payload });
        return { posted: true };
      },
    },
  );
  assert.equal(sends.length, 0, 'unmapped channelKey must not trigger a Discord call');
  assert.equal(result[0].posted, false);
  assert.equal(result[0].reason, 'no_channel_id');
  assert.equal(result[0].channelKey, 'outreachSent');
});

test('dispatchMorningShiftOutboundEvents skips placeholder env-ref channel ids (DISCORD_*)', async () => {
  const sends = [];
  const configWithPlaceholder = {
    ...makeConfig(),
    channelIds: { outreachSent: 'DISCORD_OUTREACH_SENT_THREAD_ID' },
  };
  const result = await dispatchMorningShiftOutboundEvents(
    configWithPlaceholder,
    [makeSentOutreachEvent()],
    { sendDiscordChannelMessage: async () => { sends.push('sent'); return { posted: true }; } },
  );
  assert.equal(sends.length, 0, 'unresolved DISCORD_* placeholder must not trigger a send');
  assert.equal(result[0].posted, false);
  assert.equal(result[0].reason, 'no_channel_id');
});

test('dispatchMorningShiftOutboundEvents is best-effort — a send throw does not fail the batch', async () => {
  const events = [
    makeSentOutreachEvent(),
    { ...makeSentOutreachEvent(), channelKey: 'systemLogs', type: 'task_execution_completed' },
  ];
  const result = await dispatchMorningShiftOutboundEvents(
    makeConfig(),
    events,
    {
      sendDiscordChannelMessage: async (_c, channelId) => {
        if (channelId === 'C_SENT') throw new Error('discord 500');
        return { posted: true, channelId };
      },
    },
  );
  assert.equal(result.length, 2);
  assert.equal(result[0].posted, false);
  assert.equal(result[0].reason, 'dispatch_threw');
  assert.equal(result[1].posted, true, 'second event still goes out');
});

test('dispatchMorningShiftOutboundEvents skips events with no channelKey (defensive)', async () => {
  const sends = [];
  const result = await dispatchMorningShiftOutboundEvents(
    makeConfig(),
    [{ type: 'task_execution_result', message: 'malformed — no channelKey' }],
    { sendDiscordChannelMessage: async () => { sends.push('sent'); return { posted: true }; } },
  );
  assert.equal(sends.length, 0);
  assert.equal(result[0].posted, false);
  assert.equal(result[0].reason, 'no_channel_key');
});
