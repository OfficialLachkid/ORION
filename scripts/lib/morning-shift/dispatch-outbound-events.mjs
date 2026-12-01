// Best-effort dispatcher for the `outboundEvents` that `executeTask`
// returns alongside its outcome. The discord-bot live-runtime does
// this automatically via `fanOutOutboundEvents` when a task runs
// through the normal command/approval path, but the morning-shift
// auto-sender bypasses that runtime and was dropping the events —
// which is why #sent-outreach never saw the auto-sent emails even
// though the gmail_send_draft action's event carries channelKey
// `outreachSent`. See services/task-router/src/executor.mjs:1568
// (gmail_send_draft routing) and services/discord-bot/src/live-runtime.mjs:1173
// (fanOutOutboundEvents) for the shape this mirrors.
//
// Scope on purpose: morning-shift only produces completed
// gmail_send_draft events (task_queue_update + task_execution_result
// + task_execution_completed), none of which need the approval-button
// wiring, trackedMessages dedup, or operator-mention logic that the
// live-runtime version threads through. A failure here is logged and
// swallowed so a Discord hiccup never fails the actual send.

import { sendDiscordChannelMessage } from '../discord-post.mjs';
import {
  buildOutboundEventDiscordPayload,
  upgradeLegacyDiscordPayload,
} from '../../../services/discord-bot/src/message-formatting.mjs';

export async function dispatchMorningShiftOutboundEvents(config, outboundEvents, options = {}) {
  const events = Array.isArray(outboundEvents) ? outboundEvents : [];
  const results = [];
  if (events.length === 0) return results;
  const send = options.sendDiscordChannelMessage || sendDiscordChannelMessage;
  for (const event of events) {
    if (!event?.channelKey) {
      results.push({ posted: false, reason: 'no_channel_key' });
      continue;
    }
    const channelId = config?.channelIds?.[event.channelKey];
    if (!channelId || /DISCORD_/u.test(String(channelId))) {
      results.push({ posted: false, reason: 'no_channel_id', channelKey: event.channelKey });
      continue;
    }
    try {
      const payload = upgradeLegacyDiscordPayload(buildOutboundEventDiscordPayload(event));
      const result = await send(config, channelId, payload, { fetch: options.fetch });
      results.push({ ...result, channelKey: event.channelKey });
    } catch (error) {
      results.push({ posted: false, reason: 'dispatch_threw', channelKey: event.channelKey, error: error?.message || String(error) });
    }
  }
  return results;
}
