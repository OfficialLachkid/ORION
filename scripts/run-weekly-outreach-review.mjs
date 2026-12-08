#!/usr/bin/env node
// Weekly outreach analytics: pulls the last 30 days of outreach-sent
// leads from Supabase, computes send/reply/bounce/opt-out stats for the
// most recent 7 days (plus a 30-day comparison), posts the raw summary
// to a dedicated Discord thread, then hands the snapshot to Claude for
// a "what is working / not working / concrete adjustments" narrative
// posted as a second message in the same thread. Operator reads both
// and adjusts template weights, follow-up cadence, or niche pruning
// manually. Matches the video weekly-review's operator-ask pattern
// (scripts/run-weekly-analytics-review.mjs).
//
// Scheduled via scripts/install-weekly-outreach-review-schedule.mjs
// (Tuesdays 09:30 CEST, same morning as the social-media weekly review
// at 09:15 so the operator reads both digests in one sitting).
//
// Pass --skip-claude on the CLI to post only the raw snapshot (useful
// when backfilling or verifying Discord wiring without burning tokens).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig, projectRoot } from '../services/lib/runtime-config.mjs';
import { createSupabaseApiHeaders } from '../services/lib/supabase-api-headers.mjs';
import { sendDiscordChannelMessage } from './lib/discord-post.mjs';
import {
  buildOutreachSnapshot,
  renderOutreachSnapshotForDiscord,
} from './lib/weekly-outreach-analytics/analyzer.mjs';
import { buildOutreachAnalystPrompt } from './lib/weekly-outreach-analytics/analyst-prompt.mjs';
import {
  runClaudeAnalysis,
  notifyWeeklyAnalyticsClaudeFailure,
} from './lib/weekly-analytics-claude.mjs';

const STATE_PATH = resolve(projectRoot, 'data', 'analytics', 'weekly-outreach-review-state.json');
const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
const THREAD_AUTO_ARCHIVE_MINUTES = 10080; // 7 days

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 7;
const DEFAULT_COMPARISON_DAYS = 30;
const COOLING_DAYS = 2;
// Hard caps so a typo (e.g. --window-days 90000) cannot hang on a huge
// Supabase fetch or a multi-megabyte Discord post. 180d covers roughly
// 6 months of history, well past any realistic one-shot backfill run.
const MAX_WINDOW_DAYS = 180;
const MAX_COMPARISON_DAYS = 180;

// Supabase projection — only pull the fields the analyzer reads. Egress
// matters here: 1000+ rows with full `qualification` jsonb would drag
// the weekly request to several MB; this projection keeps it under
// 100 KB. Pattern mirrors scripts/run-weekly-analytics-review.mjs's
// WEEKLY_REVIEW_PUBLICATION_SELECT.
const OUTREACH_LEAD_SELECT = [
  'id',
  'niche',
  'sent_at',
  'responded_at',
  'status',
  'template_version:qualification->>template_version',
  // soft_opt_out_flag is a jsonb sub-object — ->> gives the text form
  // (NULL when missing). The analyzer only needs the presence check.
  'soft_opt_out_flagged:qualification->>soft_opt_out_flag',
].join(',');

async function supabaseFetch(config, path) {
  const url = new URL(`/rest/v1/${path}`, config.env.SUPABASE_URL);
  const apiKey = config.env.SUPABASE_SECRET_KEY || config.env.SUPABASE_PUBLISHABLE_KEY;
  if (!config.env.SUPABASE_URL || !apiKey) {
    throw new Error('Weekly outreach review requires SUPABASE_URL and a Supabase API key.');
  }
  const response = await fetch(url, {
    headers: createSupabaseApiHeaders(apiKey, { 'Content-Type': 'application/json' }),
  });
  if (!response.ok) {
    throw new Error(`Supabase ${path} failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

async function fetchRecentOutreachLeads(config, sinceIso) {
  // One request covers the whole 30-day window; the analyzer slices it
  // in-memory into 7-day vs comparison, cheaper than two round-trips.
  const rows = await supabaseFetch(
    config,
    `leads?sent_at=gte.${encodeURIComponent(sinceIso)}&sent_at=not.is.null&select=${OUTREACH_LEAD_SELECT}&order=sent_at.asc&limit=5000`,
  );
  return Array.isArray(rows) ? rows : [];
}

async function loadState() {
  const empty = { thread_id: '', last_run_at: '', last_summary_totals: null, last_summary: '' };
  if (!existsSync(STATE_PATH)) return empty;
  try {
    return { ...empty, ...JSON.parse(await readFile(STATE_PATH, 'utf8')) };
  } catch {
    return empty;
  }
}

async function saveState(state) {
  await mkdir(dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function createDiscordThreadFromMessage({ config, channelId, messageId, name }) {
  const token = config?.env?.DISCORD_BOT_TOKEN || '';
  if (!token) throw new Error('Discord thread creation requires DISCORD_BOT_TOKEN.');
  const response = await fetch(
    `${DISCORD_API_BASE_URL}/channels/${channelId}/messages/${messageId}/threads`,
    {
      method: 'POST',
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, auto_archive_duration: THREAD_AUTO_ARCHIVE_MINUTES }),
    },
  );
  if (!response.ok) {
    throw new Error(`Discord thread creation failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

async function postToThread({ config, threadId, content, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const token = config?.env?.DISCORD_BOT_TOKEN || '';
  if (!token) throw new Error('Discord thread post requires DISCORD_BOT_TOKEN.');
  // Discord 2000-char cap; chunk on newlines. Same pattern as the video
  // weekly review's postToThread — honor Retry-After on 429s so the
  // summary never gets dropped on a transient rate limit.
  const chunks = [];
  let remaining = content;
  while (remaining.length > 0) {
    if (remaining.length <= 1950) {
      chunks.push(remaining);
      break;
    }
    let cut = remaining.lastIndexOf('\n', 1950);
    if (cut < 500) cut = 1950;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).trimStart();
  }
  const INTER_CHUNK_MS = 300;
  for (const [i, chunk] of chunks.entries()) {
    let attempt = 0;
    while (true) {
      const response = await fetch(`${DISCORD_API_BASE_URL}/channels/${threadId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: chunk }),
      });
      if (response.status === 429 && attempt < 3) {
        const rateLimit = await response.json().catch(() => ({}));
        const retryAfterMs = Math.max(1000, Math.ceil(((rateLimit.retry_after || 1) * 1000) + 150));
        await sleep(retryAfterMs);
        attempt += 1;
        continue;
      }
      if (!response.ok) {
        throw new Error(`Discord thread post failed (${response.status}): ${await response.text()}`);
      }
      break;
    }
    if (i < chunks.length - 1) await sleep(INTER_CHUNK_MS);
  }
}

function resolveAnalyticsChannelId(config) {
  // Dedicated channel preferred (channelIds.outreachAnalytics), else
  // fall back to the main outreach channel so operators still see it.
  return config.channelIds?.outreachAnalytics
    || config.channelIds?.outreachAgent
    || '';
}

// Claude analyst layer, extracted so it is testable without needing to
// mock Discord's REST calls. Returns { narrative, posted, error } so the
// caller can decide whether to overwrite last_summary in state (a failed
// week should not break next week's continuity reference). Failures are
// ALWAYS swallowed here: the raw snapshot is already posted upstream;
// losing the narrative to a Claude outage is not a reason to error out.
export async function runClaudeAnalystLayer({
  snapshot,
  priorSummary = '',
  config,
  threadId,
  skipClaude = false,
  runClaudeAnalysisFn = runClaudeAnalysis,
  notifyClaudeFailureFn = notifyWeeklyAnalyticsClaudeFailure,
  postToThreadFn,
} = {}) {
  if (skipClaude) {
    process.stdout.write('[weekly-outreach-review] skipClaude set, skipping analyst layer.\n');
    return { narrative: '', posted: false, error: '' };
  }
  const analystPrompt = buildOutreachAnalystPrompt(snapshot, priorSummary);
  let narrative = '';
  let error = '';
  try {
    narrative = await runClaudeAnalysisFn(analystPrompt, config);
  } catch (claudeError) {
    error = claudeError?.message || String(claudeError);
    process.stderr.write(`[weekly-outreach-review] claude analyst failed: ${error}\n`);
    try {
      await notifyClaudeFailureFn(config, claudeError);
    } catch (notifyError) {
      process.stderr.write(
        `[weekly-outreach-review] claude failure notify also failed: ${notifyError?.message || notifyError}\n`,
      );
    }
    return { narrative: '', posted: false, error };
  }
  if (!narrative) return { narrative: '', posted: false, error: '' };
  await postToThreadFn({
    config,
    threadId,
    content: `**Analyst read (Claude):**\n\n${narrative}`,
  });
  process.stdout.write(
    `[weekly-outreach-review] posted claude narrative (${narrative.length} chars) to thread ${threadId}.\n`,
  );
  return { narrative, posted: true, error: '' };
}

function clampWindowDays(value, fallback, max) {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded <= 0) return fallback;
  if (rounded > max) return max;
  return rounded;
}

export async function runWeeklyOutreachReview({
  config,
  nowMs = Date.now(),
  fetchLeadsFn = null,
  skipClaude = false,
  windowDays = DEFAULT_WINDOW_DAYS,
  comparisonDays = DEFAULT_COMPARISON_DAYS,
  runClaudeAnalysisFn = runClaudeAnalysis,
  notifyClaudeFailureFn = notifyWeeklyAnalyticsClaudeFailure,
} = {}) {
  const resolvedConfig = config || await loadRuntimeConfig();
  // A backfill run wider than the default (e.g. 90d / 180d) is the only
  // reason we'd stray from 7/30. Comparison must be >= window so the
  // delta math in the analyzer stays meaningful (comparing a 90-day
  // slice against a 7-day slice would mislead on direction of travel).
  const resolvedWindowDays = clampWindowDays(windowDays, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS);
  const resolvedComparisonDays = Math.max(
    resolvedWindowDays,
    clampWindowDays(comparisonDays, DEFAULT_COMPARISON_DAYS, MAX_COMPARISON_DAYS),
  );

  const windowEndMs = nowMs;
  const windowStartMs = windowEndMs - resolvedWindowDays * DAY_MS;
  const comparisonStartMs = windowEndMs - resolvedComparisonDays * DAY_MS;

  const sinceIso = new Date(comparisonStartMs).toISOString();
  const untilIso = new Date(windowEndMs).toISOString();

  const fetchFn = fetchLeadsFn || ((cfg, since) => fetchRecentOutreachLeads(cfg, since));
  const allLeads = await fetchFn(resolvedConfig, sinceIso);

  const snapshot = buildOutreachSnapshot({
    leads: allLeads,
    windowStartMs,
    windowEndMs,
    comparisonLeads: allLeads,
    comparisonStartMs,
    comparisonEndMs: windowEndMs,
    coolingDays: COOLING_DAYS,
  });

  const rendered = renderOutreachSnapshotForDiscord(snapshot);

  const analyticsChannelId = resolveAnalyticsChannelId(resolvedConfig);
  if (!analyticsChannelId) {
    process.stderr.write(
      '[weekly-outreach-review] no outreachAnalytics or outreachAgent channel configured; skipping Discord post.\n',
    );
    return {
      skipped: true,
      reason: 'no_discord_channel',
      snapshot,
      window: { since: sinceIso, until: untilIso },
    };
  }

  const state = await loadState();
  let threadId = state.thread_id;
  if (!threadId) {
    const anchor = await sendDiscordChannelMessage(resolvedConfig, analyticsChannelId, {
      content:
        '**ORION Weekly Outreach Review** — automated weekly digest of send/reply/bounce stats, grouped by niche and template variant. New summary posts here every Monday morning.',
    });
    if (!anchor.posted || !anchor.messageId) {
      throw new Error('Could not create weekly outreach anchor message.');
    }
    const thread = await createDiscordThreadFromMessage({
      config: resolvedConfig,
      channelId: analyticsChannelId,
      messageId: anchor.messageId,
      name: 'ORION Weekly Outreach Review',
    });
    threadId = String(thread?.id || '').trim();
    process.stdout.write(`[weekly-outreach-review] created thread ${threadId}\n`);
  }

  await postToThread({ config: resolvedConfig, threadId, content: rendered });
  process.stdout.write(
    `[weekly-outreach-review] posted summary (${rendered.length} chars, ${snapshot.totals.sent} sent, ${snapshot.totals.replied} replies) to thread ${threadId}.\n`,
  );

  const { narrative: claudeNarrative, posted: claudePosted, error: claudeError } = await runClaudeAnalystLayer({
    snapshot,
    priorSummary: state.last_summary || '',
    config: resolvedConfig,
    threadId,
    skipClaude,
    runClaudeAnalysisFn,
    notifyClaudeFailureFn,
    postToThreadFn: postToThread,
  });

  await saveState({
    thread_id: threadId,
    last_run_at: untilIso,
    last_summary_totals: snapshot.totals,
    // Only overwrite last_summary on a successful Claude post, so a
    // failed week does not break next week's continuity reference.
    last_summary: claudePosted ? claudeNarrative : (state.last_summary || ''),
  });

  return {
    skipped: false,
    thread_id: threadId,
    rendered_chars: rendered.length,
    window: { since: new Date(windowStartMs).toISOString(), until: untilIso },
    totals: snapshot.totals,
    claude_posted: claudePosted,
    claude_error: claudeError,
  };
}

// Exports for tests — the analyzer is already testable via its own
// module; this exports the thin orchestrator helpers so tests can
// assert on the Supabase projection string and the channel resolution.
export const __testables = {
  OUTREACH_LEAD_SELECT,
  resolveAnalyticsChannelId,
  clampWindowDays,
  DEFAULT_WINDOW_DAYS,
  DEFAULT_COMPARISON_DAYS,
  MAX_WINDOW_DAYS,
  MAX_COMPARISON_DAYS,
  COOLING_DAYS,
};

function parseIntFlag(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return null;
  const raw = process.argv[index + 1];
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.floor(parsed) !== parsed || parsed <= 0) {
    throw new Error(`${flag} expects a positive integer; got ${JSON.stringify(raw)}.`);
  }
  return parsed;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const skipClaude = process.argv.includes('--skip-claude');
  const windowDays = parseIntFlag('--window-days') ?? DEFAULT_WINDOW_DAYS;
  const comparisonDays = parseIntFlag('--comparison-days') ?? DEFAULT_COMPARISON_DAYS;
  runWeeklyOutreachReview({ skipClaude, windowDays, comparisonDays })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exit(0);
    })
    .catch((error) => {
      process.stderr.write(`[weekly-outreach-review] fatal: ${error.stack || error.message}\n`);
      process.exit(1);
    });
}
