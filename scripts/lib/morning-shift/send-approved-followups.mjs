// Morning-shift drain: auto-send follow-up drafts that the previous night
// shift queued into the pending-approval store. This replaces the manual
// "click approve on every follow-up card in #outreach-followups" step —
// drafts drafted the night before go out at 07:00 without a human click.
//
// Scope on purpose: ONLY `lead_follow_up` + `gmail_send_draft` tasks. Fresh
// outreach drafts (`lead_qualification`) still require human approval so a
// bad batch can't blast overnight. Extending to outreach is a one-line
// change in `pickApprovedFollowUpSends`, intentionally gated for now.
//
// All I/O is injected (executeTask, discordApi, pending-store accessors,
// sleep). The entry point `run-morning-shift.mjs` wires in the real deps;
// tests wire in fakes.

import { hasValidEmailTld } from '../email-tld-allowlist.mjs';
import { dispatchMorningShiftOutboundEvents } from './dispatch-outbound-events.mjs';

const DEFAULT_DISCORD_API = 'https://discord.com/api/v10';
const DEFAULT_SLEEP_MS = 800;

export function pickApprovedFollowUpSends(tasks) {
  return tasks
    .filter((t) => (
      t?.source_type === 'lead_follow_up'
      && t?.runtime_action === 'gmail_send_draft'
      && t?.database_receipt_pending !== true
    ))
    .sort((a, b) => String(a.task_id).localeCompare(String(b.task_id)));
}

// Returns the reason to skip a follow-up at send time, or null to
// proceed. Defense in depth — the drafter-side gate in run-follow-ups.mjs
// catches new drafts; this catches legacy drafts already in the
// pending-approval store from before the drafter gate landed.
export function followUpPresendRejectionReason(task) {
  const to = String(task?.email_request?.to || '').trim();
  if (!to) return 'missing_to_address';
  if (!hasValidEmailTld(to)) return `invalid_to_address_tld:${to}`;
  return null;
}

export function buildDiscordApi(token, fetchImpl, sleep, apiBase = DEFAULT_DISCORD_API) {
  return async function discordApi(path, method = 'GET', body = undefined) {
    const response = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 429) {
      const rateLimit = await response.json().catch(() => ({}));
      await sleep(Math.max(1000, Math.ceil(((rateLimit.retry_after || 1) * 1000) + 150)));
      return discordApi(path, method, body);
    }
    if (!response.ok) {
      throw new Error(`Discord ${method} ${path} → ${response.status}`);
    }
    if (response.status === 204) return null;
    return response.json();
  };
}

// Pulls the three channels the approval cards could live in. Follow-up cards
// live in `outreachFollowups` but outreach-agent + waiting-approval are kept
// as fallbacks because historical cards sometimes landed there before the
// routing settled in #166.
function approvalThreadIds(config) {
  return [
    config?.channelIds?.outreachFollowups,
    config?.channelIds?.outreachWaitingApproval,
    config?.channelIds?.outreachAgent,
  ].filter(Boolean);
}

export async function deleteApprovalCard({ config, taskId, discordApi, searchApprovalMessageInThreads }) {
  const threadIds = approvalThreadIds(config);
  if (threadIds.length === 0) return { deleted: false, reason: 'no_channels_configured' };
  const target = await searchApprovalMessageInThreads({
    taskId,
    threadIds,
    fetchChannelMessages: (threadId, limit, { beforeId } = {}) => discordApi(
      `/channels/${threadId}/messages?limit=${limit}${beforeId ? `&before=${beforeId}` : ''}`,
    ),
    maxDepth: 1000,
  });
  if (!target?.messageId) return { deleted: false, reason: 'card_not_found' };
  try {
    await discordApi(`/channels/${target.channelId}/messages/${target.messageId}`, 'DELETE');
    return { deleted: true };
  } catch (error) {
    return { deleted: false, reason: 'delete_failed', error: error.message || String(error) };
  }
}

export function isDatabaseReceiptPending(result) {
  return result?.executionResult?.report?.databaseReceiptPending === true;
}

export async function markApprovalCardReceiptPending({
  config,
  taskId,
  discordApi,
  searchApprovalMessageInThreads,
}) {
  const threadIds = approvalThreadIds(config);
  if (threadIds.length === 0) return { updated: false, reason: 'no_channels_configured' };
  const target = await searchApprovalMessageInThreads({
    taskId,
    threadIds,
    fetchChannelMessages: (threadId, limit, { beforeId } = {}) => discordApi(
      `/channels/${threadId}/messages?limit=${limit}${beforeId ? `&before=${beforeId}` : ''}`,
    ),
    maxDepth: 1000,
  });
  if (!target?.messageId) return { updated: false, reason: 'card_not_found' };
  await discordApi(`/channels/${target.channelId}/messages/${target.messageId}`, 'PATCH', {
    content: `✅ **Sent — database receipt pending**\nTask \`${taskId}\` was sent successfully. ORION will reconcile its Supabase receipt automatically.`,
    components: [],
  });
  return { updated: true, channelId: target.channelId, messageId: target.messageId };
}

// Sends one follow-up: execute the gmail_send_draft task, remove it from the
// pending-approval store on success, then best-effort delete the Discord
// card. A send failure leaves the task in the store so it's retried the next
// morning. A card-delete failure is intentionally non-fatal — the email is
// already out and the stale card can be cleaned up by hand.
export async function sendOneFollowUp(task, deps) {
  const skipReason = followUpPresendRejectionReason(task);
  if (skipReason) {
    return { ok: false, skipped: true, taskId: task.task_id, to: task.email_request?.to, reason: skipReason };
  }
  const result = await deps.executeTask(task, deps.config);
  if (result?.outcome !== 'completed') {
    const message = result?.error?.message || 'executeTask did not complete';
    return { ok: false, skipped: false, taskId: task.task_id, to: task.email_request?.to, error: message };
  }
  // Mirror the live-runtime's fanOutOutboundEvents — this is the hop
  // that posts the task_execution_result card to #sent-outreach.
  const dispatchFn = deps.dispatchOutboundEvents || dispatchMorningShiftOutboundEvents;
  const dispatchResults = await dispatchFn(deps.config, result.outboundEvents).catch(() => []);
  const sentOutreachPosted = dispatchResults.some((r) => r?.channelKey === 'outreachSent' && r?.posted);
  if (isDatabaseReceiptPending(result)) {
    deps.upsertPersistedPendingTask(deps.config, {
      ...task,
      database_receipt_pending: true,
      delivery_state: 'sent_receipt_pending',
      receipt_pending_since: new Date().toISOString(),
    });
    const cardResult = await deps.markApprovalCardReceiptPending({
      config: deps.config,
      taskId: task.task_id,
      discordApi: deps.discordApi,
      searchApprovalMessageInThreads: deps.searchApprovalMessageInThreads,
    }).catch((error) => ({ updated: false, reason: 'update_failed', error: error.message || String(error) }));
    return {
      ok: true,
      skipped: false,
      receiptPending: true,
      taskId: task.task_id,
      to: task.email_request?.to,
      cardUpdated: Boolean(cardResult?.updated),
      cardReason: cardResult?.updated ? null : (cardResult?.reason || null),
      sentOutreachPosted,
    };
  }
  deps.removePersistedPendingTask(deps.config, task.task_id);
  const cardResult = await deps.deleteApprovalCard({
    config: deps.config,
    taskId: task.task_id,
    discordApi: deps.discordApi,
    searchApprovalMessageInThreads: deps.searchApprovalMessageInThreads,
  }).catch((error) => ({ deleted: false, reason: 'delete_failed', error: error.message || String(error) }));
  return {
    ok: true,
    skipped: false,
    taskId: task.task_id,
    to: task.email_request?.to,
    cardDeleted: Boolean(cardResult?.deleted),
    cardReason: cardResult?.deleted ? null : (cardResult?.reason || null),
    sentOutreachPosted,
  };
}

export async function sendApprovedFollowUps(options) {
  const {
    config,
    executeTask,
    loadPersistedPendingTasks,
    removePersistedPendingTask,
    upsertPersistedPendingTask = () => {},
    searchApprovalMessageInThreads,
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    sleepMs = DEFAULT_SLEEP_MS,
    discordApi: discordApiOverride = null,
    deleteApprovalCard: deleteApprovalCardOverride = null,
    markApprovalCardReceiptPending: markApprovalCardReceiptPendingOverride = null,
    dispatchOutboundEvents: dispatchOutboundEventsOverride = null,
    stdout = process.stdout,
  } = options;

  if (typeof executeTask !== 'function') throw new Error('executeTask dependency is required');
  if (typeof loadPersistedPendingTasks !== 'function') throw new Error('loadPersistedPendingTasks dependency is required');
  if (typeof removePersistedPendingTask !== 'function') throw new Error('removePersistedPendingTask dependency is required');
  if (typeof searchApprovalMessageInThreads !== 'function') throw new Error('searchApprovalMessageInThreads dependency is required');

  const token = config?.env?.DISCORD_BOT_TOKEN || '';
  const discordApi = discordApiOverride || buildDiscordApi(token, fetchImpl, sleep);
  const doDeleteCard = deleteApprovalCardOverride || deleteApprovalCard;
  const doMarkReceiptPending = markApprovalCardReceiptPendingOverride || markApprovalCardReceiptPending;
  const doDispatchOutboundEvents = dispatchOutboundEventsOverride || dispatchMorningShiftOutboundEvents;

  const pending = loadPersistedPendingTasks(config);
  const picks = pickApprovedFollowUpSends(pending);
  stdout.write(`[morning-shift] approved follow-ups to send: ${picks.length}\n`);
  if (picks.length === 0) {
    return { picked: 0, sent: 0, skipped: 0, failed: 0, cardsDeleted: 0, failures: [], outcomes: [] };
  }

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let cardsDeleted = 0;
  const failures = [];
  const outcomes = [];

  for (const [i, task] of picks.entries()) {
    const marker = `[${i + 1}/${picks.length}] ${task.task_id} → ${task.email_request?.to || '(no-to)'}`;
    try {
      const outcome = await sendOneFollowUp(task, {
        config,
        executeTask,
        removePersistedPendingTask,
        upsertPersistedPendingTask,
        deleteApprovalCard: doDeleteCard,
        markApprovalCardReceiptPending: doMarkReceiptPending,
        dispatchOutboundEvents: doDispatchOutboundEvents,
        discordApi,
        searchApprovalMessageInThreads,
      });
      outcomes.push(outcome);
      if (outcome.ok) {
        sent += 1;
        if (outcome.cardDeleted) cardsDeleted += 1;
        stdout.write(`[morning-shift] sent ${marker}${outcome.cardDeleted ? ' (card deleted)' : ''}\n`);
      } else if (outcome.skipped) {
        skipped += 1;
        stdout.write(`[morning-shift] SKIPPED ${marker}: ${outcome.reason}\n`);
      } else {
        failed += 1;
        failures.push({ taskId: task.task_id, to: task.email_request?.to, error: outcome.error });
        stdout.write(`[morning-shift] FAILED ${marker}: ${outcome.error}\n`);
      }
    } catch (error) {
      failed += 1;
      failures.push({ taskId: task.task_id, to: task.email_request?.to, error: error.message || String(error) });
      outcomes.push({ ok: false, skipped: false, taskId: task.task_id, to: task.email_request?.to, error: error.message || String(error) });
      stdout.write(`[morning-shift] THREW ${marker}: ${error.message || error}\n`);
    }
    if (i < picks.length - 1) await sleep(sleepMs);
  }

  const summary = { picked: picks.length, sent, skipped, failed, cardsDeleted, failures, outcomes };
  stdout.write(`[morning-shift] summary: ${JSON.stringify({ picked: picks.length, sent, skipped, failed, cardsDeleted })}\n`);
  return summary;
}
