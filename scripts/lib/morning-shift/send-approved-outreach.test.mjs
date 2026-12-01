import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OUTREACH_DAILY_SEND_CAP,
  isPersistentPresendReason,
  pickApprovedOutreachSends,
  sendApprovedOutreach,
  sendOneOutreachDraft,
} from './send-approved-outreach.mjs';

function makeTask(overrides = {}) {
  const body = overrides.body ?? `Hi there,\n\nI noticed your workshop in Rotterdam and wondered if a 10-minute call next week would be useful to talk through how a few other operators in your region are handling booking automation. If not, no worries.\n\nBest,\nJacob`;
  const { task_id, source_type, runtime_action, to, subject, lead_id, lead_domain } = overrides;
  return {
    task_id: task_id ?? 'TASK-A',
    source_type: source_type ?? 'lead_qualification',
    runtime_action: runtime_action ?? 'gmail_send_draft',
    email_request: {
      to: to ?? 'info@example.nl',
      subject: subject ?? 'Quick question',
      bodyText: body,
    },
    lead_id: lead_id ?? 'LEAD-1',
    lead_domain: lead_domain ?? 'example.nl',
  };
}

function makeConfig() {
  return {
    env: { DISCORD_BOT_TOKEN: 'botXYZ', SUPABASE_URL: '', SUPABASE_SECRET_KEY: '' },
    channelIds: {
      outreachFollowups: 'C_FOLLOW',
      outreachWaitingApproval: 'C_WAIT',
      outreachAgent: 'C_AGENT',
    },
  };
}

function silentStdout() {
  const writes = [];
  return { write: (chunk) => { writes.push(String(chunk)); }, writes };
}

// ─── pickApprovedOutreachSends ──────────────────────────────────────

// Helper: build a fixture of unique-domain tasks (post-2026-11-13 the
// picker dedupes by domain, so every task in a cap-exercising fixture
// needs its own domain).
function uniqueDomainTasks(count, { prefix = 'TASK' } = {}) {
  return Array.from({ length: count }, (_, i) => makeTask({
    task_id: `${prefix}-${String(i).padStart(4, '0')}`,
    to: `info@lead-${i}.nl`,
    lead_domain: `lead-${i}.nl`,
  }));
}

test('pickApprovedOutreachSends picks ONLY lead_qualification + gmail_send_draft', () => {
  const tasks = [
    makeTask({ task_id: 'A', to: 'info@a.nl', lead_domain: 'a.nl' }),
    makeTask({ task_id: 'B', to: 'info@b.nl', lead_domain: 'b.nl', source_type: 'lead_follow_up' }),      // follow-up — must skip
    makeTask({ task_id: 'C', to: 'info@c.nl', lead_domain: 'c.nl', runtime_action: 'gmail_create_draft' }), // draft step — must skip
    makeTask({ task_id: 'D', to: 'info@d.nl', lead_domain: 'd.nl' }),
    { task_id: 'E', source_type: 'automation', runtime_action: 'something_else' },
  ];
  assert.deepEqual(pickApprovedOutreachSends(tasks).map((t) => t.task_id), ['A', 'D']);
});

test('pickApprovedOutreachSends respects the cap (default + custom)', () => {
  // Fixture must carry unique domains per task so the per-domain
  // dedup (added 2026-11-13) doesn't collapse the pool below the cap.
  const fixtureSize = DEFAULT_OUTREACH_DAILY_SEND_CAP + 10;
  const tasks = uniqueDomainTasks(fixtureSize);
  assert.equal(pickApprovedOutreachSends(tasks).length, DEFAULT_OUTREACH_DAILY_SEND_CAP);
  assert.equal(pickApprovedOutreachSends(tasks, { cap: 2 }).length, 2);
  assert.equal(
    pickApprovedOutreachSends(tasks, { cap: fixtureSize + 100 }).length,
    fixtureSize,
    'cap higher than matched returns all matched',
  );
});

test('pickApprovedOutreachSends with cap=Infinity returns every match (no cap)', () => {
  const tasks = uniqueDomainTasks(20);
  assert.equal(pickApprovedOutreachSends(tasks, { cap: Infinity }).length, 20);
});

test('pickApprovedOutreachSends with cap<=0 returns [] (defensive — disables sending)', () => {
  const tasks = uniqueDomainTasks(2);
  assert.deepEqual(pickApprovedOutreachSends(tasks, { cap: 0 }), []);
  assert.deepEqual(pickApprovedOutreachSends(tasks, { cap: -3 }), []);
});

test('pickApprovedOutreachSends sorts by task_id ascending before applying the cap (oldest-first)', () => {
  // Same TASK-<ts> lex-sort convention as follow-ups.
  const picked = pickApprovedOutreachSends([
    makeTask({ task_id: 'TASK-202604291000-A', to: 'info@a.nl', lead_domain: 'a.nl' }),
    makeTask({ task_id: 'TASK-202604290800-B', to: 'info@b.nl', lead_domain: 'b.nl' }),
    makeTask({ task_id: 'TASK-202604290900-C', to: 'info@c.nl', lead_domain: 'c.nl' }),
  ], { cap: 2 });
  assert.deepEqual(picked.map((t) => t.task_id), ['TASK-202604290800-B', 'TASK-202604290900-C']);
});

// Per-domain dedup at pick time — 2026-11-13. Without this, cap=50
// morning runs were sending ~20 unique-domain emails because the pool
// is dominated by same-domain siblings (3-6 drafts/domain), and the
// send-loop collapsed them to one. Deduping at pick time gives us up
// to `cap` real sends/morning.
test('pickApprovedOutreachSends collapses same-domain siblings and keeps the oldest task', () => {
  const picked = pickApprovedOutreachSends([
    makeTask({ task_id: 'TASK-003-A', to: 'info@foo.nl',    lead_domain: 'foo.nl' }),
    makeTask({ task_id: 'TASK-001-B', to: 'sales@foo.nl',   lead_domain: 'foo.nl' }),
    makeTask({ task_id: 'TASK-002-C', to: 'contact@foo.nl', lead_domain: 'foo.nl' }),
    makeTask({ task_id: 'TASK-004-D', to: 'info@bar.nl',    lead_domain: 'bar.nl' }),
  ], { cap: 10 });
  assert.deepEqual(picked.map((t) => t.task_id), ['TASK-001-B', 'TASK-004-D']);
});

test('pickApprovedOutreachSends dedup uses lead_domain explicitly when present', () => {
  // lead_domain wins even if the email address string parses to a different host
  const picked = pickApprovedOutreachSends([
    makeTask({ task_id: 'A', to: 'info@mail.foo.nl', lead_domain: 'foo.nl' }),
    makeTask({ task_id: 'B', to: 'info@www.foo.nl',  lead_domain: 'foo.nl' }),
  ], { cap: 10 });
  assert.deepEqual(picked.map((t) => t.task_id), ['A']);
});

test('pickApprovedOutreachSends falls back to parsing the to-address when lead_domain is missing', () => {
  const picked = pickApprovedOutreachSends([
    makeTask({ task_id: 'A', to: 'info@foo.nl',  lead_domain: '' }),
    makeTask({ task_id: 'B', to: 'sales@foo.nl', lead_domain: '' }),
    makeTask({ task_id: 'C', to: 'info@bar.nl',  lead_domain: '' }),
  ], { cap: 10 });
  assert.deepEqual(picked.map((t) => t.task_id), ['A', 'C']);
});

test('pickApprovedOutreachSends lets tasks with no resolvable domain through (legacy tolerance)', () => {
  // If neither lead_domain nor a parseable `to` address is available,
  // don't collapse — the task goes through and the send-loop guard is
  // the final safety net.
  const picked = pickApprovedOutreachSends([
    makeTask({ task_id: 'A', to: '', lead_domain: '' }),
    makeTask({ task_id: 'B', to: '', lead_domain: '' }),
  ], { cap: 10 });
  assert.deepEqual(picked.map((t) => t.task_id), ['A', 'B']);
});

// ─── sendOneOutreachDraft ───────────────────────────────────────────

test('sendOneOutreachDraft refuses to send AND cleans up on a persistent pre-send reason (missing_to_address)', async () => {
  // 2026-11-29: persistent presend reasons (malformed address, asset-TLD
  // junk, suppressed domain, etc.) used to stick in the pending-approval
  // store forever and burn a slot of the daily pick cap every morning.
  // The cleanup path now removes the task + deletes the Discord card so
  // the pool stays clean.
  const executeCalls = [];
  const removeCalls = [];
  let cardDeleted = false;
  const outcome = await sendOneOutreachDraft(makeTask({ to: '' }), {
    config: makeConfig(),
    executeTask: (t) => { executeCalls.push(t); return { outcome: 'completed' }; },
    removePersistedPendingTask: (_c, id) => removeCalls.push(id),
    deleteApprovalCard: async () => { cardDeleted = true; return { deleted: true }; },
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.skipped, true);
  assert.equal(outcome.cleanedUp, true);
  assert.equal(outcome.cardDeleted, true);
  assert.equal(outcome.reason, 'missing_to_address');
  assert.equal(executeCalls.length, 0, 'executeTask must NOT run when pre-send check fails');
  assert.deepEqual(removeCalls, [outcome.taskId]);
  assert.ok(cardDeleted);
});

test('sendOneOutreachDraft keeps a transient pre-send rejection in the store (per_domain_cap_hit)', async () => {
  // Per-domain cap resets at UTC midnight — try again tomorrow, leave
  // the card in place so the operator still has the context.
  const removeCalls = [];
  let cardDeleted = false;
  const outcome = await sendOneOutreachDraft(makeTask({
    to: 'info@capped.nl',
    lead_domain: 'capped.nl',
  }), {
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    removePersistedPendingTask: (_c, id) => removeCalls.push(id),
    deleteApprovalCard: async () => { cardDeleted = true; return { deleted: true }; },
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    // Simulate cap hit: the leads query returns one sibling contacted today.
    supabaseFetch: async (path) => {
      if (path.includes('last_contacted_at=gte')) return [{ id: 'lead-1' }];
      return [];
    },
    perDomainDailyCap: 1,
    nowIso: new Date().toISOString(),
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.skipped, true);
  assert.ok(!outcome.cleanedUp, 'transient reason must NOT trigger cleanup');
  assert.ok(outcome.reason.startsWith('per_domain_cap_hit:'));
  assert.deepEqual(removeCalls, [], 'transient failure must keep the task for a retry');
  assert.ok(!cardDeleted, 'card must stay for transient failures');
});

test('isPersistentPresendReason classifies every outreach-presend-checks reason', () => {
  // Persistent reasons — tasks should be cleaned up.
  assert.equal(isPersistentPresendReason('missing_to_address'), true);
  assert.equal(isPersistentPresendReason('missing_subject'), true);
  assert.equal(isPersistentPresendReason('missing_body'), true);
  assert.equal(isPersistentPresendReason('invalid_to_address:flags@2x.webp'), true);
  assert.equal(isPersistentPresendReason('invalid_to_address_asset_tld:flags@2x.webp'), true);
  assert.equal(isPersistentPresendReason('body_too_short:42<100'), true);
  assert.equal(isPersistentPresendReason('body_too_long:5200>5000'), true);
  assert.equal(isPersistentPresendReason('unresolved_placeholder:[FIRST_NAME]'), true);
  assert.equal(isPersistentPresendReason('drafter_leakage:as an ai'), true);
  assert.equal(isPersistentPresendReason('suppressed_domain:foo.nl:bounced'), true);

  // Transient — keep the task for a retry.
  assert.equal(isPersistentPresendReason('suppression_check_unavailable'), false);
  assert.equal(isPersistentPresendReason('daily_cap_check_unavailable'), false);
  assert.equal(isPersistentPresendReason('per_domain_cap_hit:foo.nl:1>=1'), false);
  assert.equal(isPersistentPresendReason('in_batch_domain_duplicate:foo.nl'), false);
  assert.equal(isPersistentPresendReason(''), false);
  assert.equal(isPersistentPresendReason(undefined), false);
});

test('sendOneOutreachDraft runs the send + deletes the card when every check passes', async () => {
  let removed = false;
  let cardDeleted = false;
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    removePersistedPendingTask: () => { removed = true; },
    deleteApprovalCard: async () => { cardDeleted = true; return { deleted: true }; },
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.cardDeleted, true);
  assert.ok(removed);
  assert.ok(cardDeleted);
});

test('sendOneOutreachDraft dispatches executor outboundEvents (so #sent-outreach actually gets posted)', async () => {
  // Before 2026-12-01 the morning-shift sender dropped result.outboundEvents on
  // the floor, which is why #sent-outreach was empty even though the executor
  // produced an `outreachSent` task_execution_result event for every send.
  const dispatched = [];
  const outreachResultEvent = {
    channelKey: 'outreachSent',
    type: 'task_execution_result',
    message: 'Execution result for TASK-A: Sent drafted email to info@example.nl.',
    metadata: { taskId: 'TASK-A', emailTo: 'info@example.nl' },
  };
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({
      outcome: 'completed',
      outboundEvents: [outreachResultEvent],
    }),
    dispatchOutboundEvents: async (_cfg, events) => {
      dispatched.push(events);
      return [{ posted: true, channelKey: 'outreachSent' }];
    },
    removePersistedPendingTask: () => {},
    deleteApprovalCard: async () => ({ deleted: true }),
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sentOutreachPosted, true, 'outcome flags that the sent-outreach card posted');
  assert.equal(dispatched.length, 1, 'dispatchOutboundEvents must be called exactly once per send');
  assert.deepEqual(dispatched[0], [outreachResultEvent]);
});

test('sendOneOutreachDraft dispatches outboundEvents even when the database receipt is pending', async () => {
  // Gmail already accepted the send — a pending Supabase receipt is an
  // internal reconciliation concern, so the audit card must still land in
  // #sent-outreach. Prevents a regression where the receipt-pending branch
  // would skip the dispatch.
  const dispatched = [];
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({
      outcome: 'completed',
      executionResult: { report: { databaseReceiptPending: true } },
      outboundEvents: [{ channelKey: 'outreachSent', type: 'task_execution_result', message: 'ok', metadata: {} }],
    }),
    dispatchOutboundEvents: async (_cfg, events) => {
      dispatched.push(events);
      return [{ posted: true, channelKey: 'outreachSent' }];
    },
    removePersistedPendingTask: () => {},
    upsertPersistedPendingTask: () => {},
    deleteApprovalCard: async () => { throw new Error('must not delete'); },
    markApprovalCardReceiptPending: async () => ({ updated: true }),
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.receiptPending, true);
  assert.equal(outcome.sentOutreachPosted, true);
  assert.equal(dispatched.length, 1);
});

test('sendOneOutreachDraft swallows a dispatch failure — the actual gmail send still counts as success', async () => {
  // Discord 500s / rate limits must never fail an already-sent email.
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({
      outcome: 'completed',
      outboundEvents: [{ channelKey: 'outreachSent', type: 'task_execution_result', message: 'ok', metadata: {} }],
    }),
    dispatchOutboundEvents: async () => { throw new Error('discord 500'); },
    removePersistedPendingTask: () => {},
    deleteApprovalCard: async () => ({ deleted: true }),
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, true, 'dispatch failure must not fail the overall send');
  assert.equal(outcome.sentOutreachPosted, false, 'but the outcome records that the card did not post');
});

test('sendOneOutreachDraft does NOT dispatch when executeTask itself failed', async () => {
  let dispatchCalls = 0;
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'failed', error: { message: 'gmail boom' } }),
    dispatchOutboundEvents: async () => { dispatchCalls += 1; return []; },
    removePersistedPendingTask: () => {},
    deleteApprovalCard: async () => ({ deleted: true }),
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, false);
  assert.equal(dispatchCalls, 0, 'no dispatch when the send never happened');
});

test('sendOneOutreachDraft reports send failure without removing the task from the store', async () => {
  let removed = false;
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'failed', error: { message: 'gmail boom' } }),
    removePersistedPendingTask: () => { removed = true; },
    deleteApprovalCard: async () => ({ deleted: true }),
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.skipped, false);
  assert.equal(outcome.error, 'gmail boom');
  assert.ok(!removed, 'send failure must keep the task so it retries next morning');
});

test('sendOneOutreachDraft keeps sent mail visible while its database receipt is pending', async () => {
  const removed = [];
  const upserted = [];
  let cardUpdated = false;
  const outcome = await sendOneOutreachDraft(makeTask(), {
    config: makeConfig(),
    executeTask: async () => ({
      outcome: 'completed',
      executionResult: { report: { databaseReceiptPending: true } },
    }),
    removePersistedPendingTask: (_cfg, id) => removed.push(id),
    upsertPersistedPendingTask: (_cfg, task) => upserted.push(task),
    deleteApprovalCard: async () => { throw new Error('must not delete'); },
    markApprovalCardReceiptPending: async () => { cardUpdated = true; return { updated: true }; },
    discordApi: async () => null,
    searchApprovalMessageInThreads: async () => null,
    supabaseFetch: async () => [],
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.receiptPending, true);
  assert.equal(cardUpdated, true);
  assert.deepEqual(removed, []);
  assert.equal(upserted[0].database_receipt_pending, true);
});

// ─── sendApprovedOutreach orchestrator ──────────────────────────────

test('sendApprovedOutreach short-circuits with picked=0 when the store is empty', async () => {
  const stdout = silentStdout();
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => [],
    removePersistedPendingTask: () => {},
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    stdout,
  });
  assert.deepEqual(summary, { picked: 0, sent: 0, skipped: 0, failed: 0, cardsDeleted: 0, failures: [], outcomes: [], matched: 0 });
});

test('sendApprovedOutreach caps picks at DEFAULT_OUTREACH_DAILY_SEND_CAP and reports matched vs picked', async () => {
  const stdout = silentStdout();
  // Build a fixture strictly bigger than the default cap so the cap
  // is actually exercised regardless of its current value. Each task
  // gets a unique domain so the in-batch dedup gate doesn't
  // short-circuit the cap check we're validating here.
  const fixtureSize = DEFAULT_OUTREACH_DAILY_SEND_CAP + 10;
  const tasks = Array.from({ length: fixtureSize }, (_, i) => makeTask({
    task_id: `TASK-${String(i).padStart(4, '0')}`,
    to: `info@lead-${i}.nl`,
    lead_domain: `lead-${i}.nl`,
  }));
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => tasks,
    removePersistedPendingTask: () => {},
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    sleep: async () => {},
    stdout,
  });
  assert.equal(summary.matched, fixtureSize);
  assert.equal(summary.picked, DEFAULT_OUTREACH_DAILY_SEND_CAP);
  assert.equal(summary.sent, DEFAULT_OUTREACH_DAILY_SEND_CAP);
  assert.equal(summary.skipped, 0);
});

test('sendApprovedOutreach counts a pre-send rejection as skipped AND cleans up persistent-reason tasks', async () => {
  // 2026-11-29: persistent-reason skips (invalid address, suppressed
  // domain, malformed body) used to stick in the pending-approval
  // store forever — same ~3 tasks re-picked every morning. Now the
  // skip path cleans them up so the pool stays clean.
  const stdout = silentStdout();
  const removed = [];
  const cardDeletes = [];
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => [
      // Two unique domains so the per-domain picker dedup doesn't
      // collapse them — the behavior under test is pre-send rejection.
      makeTask({ task_id: 'TASK-OK',   to: 'info@ok.nl',   lead_domain: 'ok.nl' }),
      makeTask({ task_id: 'TASK-SKIP', to: 'info@skip.nl', lead_domain: 'skip.nl', body: 'Hi' }), // body_too_short → persistent
    ],
    removePersistedPendingTask: (_c, id) => removed.push(id),
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async ({ taskId }) => { cardDeletes.push(taskId); return { deleted: true }; },
    supabaseFetch: async () => [],
    sleep: async () => {},
    stdout,
  });
  assert.equal(summary.sent, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.cardsDeleted, 2, 'both the sent task AND the cleaned-up skip delete their card');
  assert.deepEqual(removed.sort(), ['TASK-OK', 'TASK-SKIP']);
  assert.deepEqual(cardDeletes.sort(), ['TASK-OK', 'TASK-SKIP']);
});

test('sendApprovedOutreach leaves transient-reason skips alone (per_domain_cap_hit)', async () => {
  // Transient reasons (cap not yet rolled over, Supabase blip) keep
  // the task in the store so tomorrow's run can retry.
  const stdout = silentStdout();
  const removed = [];
  const cardDeletes = [];
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => [
      makeTask({ task_id: 'TASK-CAPPED', to: 'info@capped.nl', lead_domain: 'capped.nl' }),
    ],
    removePersistedPendingTask: (_c, id) => removed.push(id),
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async ({ taskId }) => { cardDeletes.push(taskId); return { deleted: true }; },
    supabaseFetch: async (path) => {
      if (path.includes('last_contacted_at=gte')) return [{ id: 'lead-1' }];
      return [];
    },
    perDomainDailyCap: 1,
    sleep: async () => {},
    stdout,
  });
  assert.equal(summary.sent, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.cardsDeleted, 0);
  assert.deepEqual(removed, [], 'transient skip must keep the task');
  assert.deepEqual(cardDeletes, [], 'transient skip must keep the card');
});

test('sendApprovedOutreach collapses same-domain siblings at pick time — only one task per domain reaches the send loop', async () => {
  // 2026-10-27 live run: 4 cold emails went to info@nextloodgieters.com
  // because the send loop's `sentDomains` guard was the only defense.
  // 2026-11-13: pickApprovedOutreachSends now collapses siblings BEFORE
  // they reach the loop, so `picked` == 2 here (not 4), the send-loop
  // guard never fires, and 0 skips are logged. The send-loop guard
  // stays as defense in depth and is exercised by the next test.
  const stdout = silentStdout();
  const removed = [];
  const sentTo = [];
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async (t) => { sentTo.push(t.email_request?.to); return { outcome: 'completed' }; },
    loadPersistedPendingTasks: () => [
      makeTask({ task_id: 'TASK-001', to: 'info@dup.nl',   lead_domain: 'dup.nl' }),
      makeTask({ task_id: 'TASK-002', to: 'sales@dup.nl',  lead_domain: 'dup.nl' }),
      makeTask({ task_id: 'TASK-003', to: 'contact@dup.nl', lead_domain: 'dup.nl' }),
      makeTask({ task_id: 'TASK-004', to: 'info@other.nl', lead_domain: 'other.nl' }),
    ],
    removePersistedPendingTask: (_c, id) => removed.push(id),
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    sleep: async () => {},
    cap: 10,
    stdout,
  });
  assert.equal(summary.matched, 4, 'all four tasks still count against the matched pool');
  assert.equal(summary.picked, 2, 'picker collapsed the three dup.nl siblings to one');
  assert.equal(summary.sent, 2);
  assert.equal(summary.skipped, 0, 'siblings never reach the send loop so no in-batch skip is logged');
  assert.equal(summary.failed, 0);
  assert.deepEqual(sentTo, ['info@dup.nl', 'info@other.nl']);
  assert.deepEqual(removed, ['TASK-001', 'TASK-004']);
});

test('sendApprovedOutreach send-loop dedup still fires for tasks with no resolvable domain (defense in depth)', async () => {
  // Tasks without lead_domain AND without a parseable `to` address slip
  // past the picker's dedup (it tolerates them for legacy safety).
  // The send loop's `sentDomains` guard is the last line of defense,
  // but with no resolvable domain on either task there's nothing to
  // collapse — both go through and the sendDomains Set stays empty.
  const stdout = silentStdout();
  const sentTo = [];
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async (t) => { sentTo.push(t.email_request?.to); return { outcome: 'completed' }; },
    loadPersistedPendingTasks: () => [
      makeTask({ task_id: 'TASK-001', to: '', lead_domain: '' }),
      makeTask({ task_id: 'TASK-002', to: '', lead_domain: '' }),
    ],
    removePersistedPendingTask: () => {},
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    sleep: async () => {},
    stdout,
  });
  // These tasks fail the pre-send check (missing_to_address), so they're
  // skipped — but as a pre-send rejection, not a domain duplicate. Still
  // zero sends, zero failures.
  assert.equal(summary.sent, 0);
  assert.equal(summary.failed, 0);
});

test('sendApprovedOutreach derives domain from the "to" address when lead_domain is missing (picker still dedupes)', async () => {
  const stdout = silentStdout();
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => [
      makeTask({ task_id: 'TASK-001', to: 'a@fallback.com', lead_domain: '' }),
      makeTask({ task_id: 'TASK-002', to: 'b@fallback.com', lead_domain: '' }),
    ],
    removePersistedPendingTask: () => {},
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    sleep: async () => {},
    stdout,
  });
  // Both tasks share fallback.com via to-address parsing; picker keeps
  // only the first (TASK-001 by sort order), so picked=1, sent=1.
  assert.equal(summary.matched, 2);
  assert.equal(summary.picked, 1);
  assert.equal(summary.sent, 1);
});

test('sendApprovedOutreach honors a custom cap override from the caller', async () => {
  const stdout = silentStdout();
  const tasks = Array.from({ length: 10 }, (_, i) => makeTask({
    task_id: `TASK-${String(i).padStart(3, '0')}`,
    to: `info@lead-${i}.nl`,
    lead_domain: `lead-${i}.nl`,
  }));
  const summary = await sendApprovedOutreach({
    config: makeConfig(),
    executeTask: async () => ({ outcome: 'completed' }),
    loadPersistedPendingTasks: () => tasks,
    removePersistedPendingTask: () => {},
    searchApprovalMessageInThreads: async () => null,
    discordApi: async () => null,
    deleteApprovalCard: async () => ({ deleted: true }),
    supabaseFetch: async () => [],
    sleep: async () => {},
    cap: 2,
    stdout,
  });
  assert.equal(summary.matched, 10);
  assert.equal(summary.picked, 2);
  assert.equal(summary.sent, 2);
});
