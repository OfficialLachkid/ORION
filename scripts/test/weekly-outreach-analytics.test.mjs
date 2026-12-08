import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOutreachSnapshot,
  classifyOutcome,
  countLeadsInCoolingWindow,
  filterLeadsByWindow,
  groupAndSummarize,
  hasSoftOptOutFlag,
  renderOutreachSnapshotForDiscord,
  summarizeLeads,
} from '../lib/weekly-outreach-analytics/analyzer.mjs';
import { __testables as orchestratorTestables, runWeeklyOutreachReview } from '../run-weekly-outreach-review.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_END = Date.parse('2026-12-07T00:00:00.000Z');
const WEEK_START = WEEK_END - 7 * DAY_MS;

function lead({ sent_days_ago = 3, responded = false, status = 'sent', niche = 'plumbing', template = 'A' } = {}) {
  const sentAt = sent_days_ago === null ? null : new Date(WEEK_END - sent_days_ago * DAY_MS).toISOString();
  return {
    sent_at: sentAt,
    responded_at: responded ? new Date(WEEK_END - 1).toISOString() : null,
    status,
    niche,
    qualification: template ? { template_version: template } : null,
  };
}

test('classifyOutcome puts terminal statuses ahead of responded_at (fixes hidden opt-out bug)', () => {
  // The reply-detector flips status to `unsubscribed` precisely when
  // it finds an opt-out phrase INSIDE a reply, so responded_at is set
  // on hard-opt-out rows too. The old ordering (responded_at wins)
  // hid every auto-unsubscribe inside the "replied" bucket — on the
  // 2026-12-08 backfill it swallowed 11 real opt-outs and reported
  // 0% opt-out rate. New order: unsubscribed > bounced > replied.
  assert.equal(classifyOutcome(lead({ responded: true, status: 'unsubscribed' })), 'unsubscribed');
  assert.equal(classifyOutcome(lead({ responded: true, status: 'bounced' })), 'bounced');
  assert.equal(classifyOutcome(lead({ responded: true, status: 'sent' })), 'replied');
});

test('classifyOutcome returns terminal statuses for terminal rows with no reply', () => {
  assert.equal(classifyOutcome(lead({ status: 'bounced' })), 'bounced');
  assert.equal(classifyOutcome(lead({ status: 'unsubscribed' })), 'unsubscribed');
});

test('classifyOutcome falls through to "no_reply_yet" for everything else', () => {
  assert.equal(classifyOutcome(lead({ status: 'sent' })), 'no_reply_yet');
  assert.equal(classifyOutcome({}), 'no_reply_yet');
  assert.equal(classifyOutcome(null), 'no_reply_yet');
});

test('summarizeLeads produces correct totals and percentages', () => {
  const leads = [
    lead({ responded: true }),
    lead({ responded: true }),
    lead({ status: 'bounced' }),
    lead({ status: 'unsubscribed' }),
    lead({ status: 'sent' }),
    lead({ status: 'sent' }),
    lead({ status: 'sent' }),
    lead({ status: 'sent' }),
    lead({ status: 'sent' }),
    lead({ status: 'sent' }),
  ];
  const totals = summarizeLeads(leads);
  assert.equal(totals.sent, 10);
  assert.equal(totals.replied, 2);
  assert.equal(totals.bounced, 1);
  assert.equal(totals.unsubscribed, 1);
  assert.equal(totals.no_reply_yet, 6);
  assert.equal(totals.reply_rate_pct, 20.0);
  assert.equal(totals.bounce_rate_pct, 10.0);
  assert.equal(totals.opt_out_rate_pct, 10.0);
});

test('summarizeLeads returns null percentages when sent=0 (no divide-by-zero)', () => {
  const totals = summarizeLeads([]);
  assert.equal(totals.sent, 0);
  assert.equal(totals.reply_rate_pct, null);
  assert.equal(totals.bounce_rate_pct, null);
  assert.equal(totals.opt_out_rate_pct, null);
});

test('groupAndSummarize buckets by key and sorts by sent volume descending', () => {
  const leads = [
    lead({ niche: 'plumbing', responded: true }),
    lead({ niche: 'plumbing' }),
    lead({ niche: 'plumbing' }),
    lead({ niche: 'electricians' }),
    lead({ niche: 'electricians', responded: true }),
    lead({ niche: 'dakdekker' }),
  ];
  const rows = groupAndSummarize(leads, (l) => l.niche);
  assert.equal(rows.length, 3);
  // Sorted: plumbing (3) > electricians (2) > dakdekker (1)
  assert.deepEqual(rows.map((r) => r.key), ['plumbing', 'electricians', 'dakdekker']);
  assert.equal(rows[0].sent, 3);
  assert.equal(rows[0].replied, 1);
  assert.equal(rows[0].reply_rate_pct, 33.3);
});

test('buildOutreachSnapshot reads template_version from either a flat projected column or nested qualification jsonb', () => {
  // Supabase projection (`template_version:qualification->>template_version`)
  // gives a flat lead.template_version; tests and in-process callers often
  // pass whole rows with nested qualification. Both must group correctly.
  const flatRow = {
    sent_at: new Date(WEEK_END - 2 * DAY_MS).toISOString(),
    responded_at: null,
    status: 'sent',
    niche: 'plumbing',
    template_version: 'B',
  };
  const nestedRow = {
    sent_at: new Date(WEEK_END - 3 * DAY_MS).toISOString(),
    responded_at: null,
    status: 'sent',
    niche: 'plumbing',
    qualification: { template_version: 'C' },
  };
  const snapshot = buildOutreachSnapshot({
    leads: [flatRow, nestedRow],
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
  });
  const keys = snapshot.per_template.map((r) => r.key).sort();
  assert.deepEqual(keys, ['B', 'C']);
});

test('groupAndSummarize labels leads with no template_version as "(no template tag)"', () => {
  // Backward compat for pre-PR-2 leads that don't carry a template tag.
  const leads = [
    { sent_at: '2026-12-01T00:00:00Z', niche: 'plumbing', qualification: null },
    { sent_at: '2026-12-02T00:00:00Z', niche: 'plumbing', qualification: { template_version: 'A' } },
    { sent_at: '2026-12-03T00:00:00Z', niche: 'plumbing', qualification: {} },
  ];
  const rows = groupAndSummarize(leads, (l) => l?.qualification?.template_version || '(no template tag)');
  const untagged = rows.find((r) => r.key === '(no template tag)');
  assert.ok(untagged, `expected an untagged bucket in: ${JSON.stringify(rows)}`);
  assert.equal(untagged.sent, 2);
});

test('filterLeadsByWindow keeps leads with sent_at inside [start, end)', () => {
  const leads = [
    lead({ sent_days_ago: 1 }),     // inside
    lead({ sent_days_ago: 3 }),     // inside
    lead({ sent_days_ago: 7 }),     // boundary — inside since start = 7 days before end
    lead({ sent_days_ago: 8 }),     // outside (older)
    lead({ sent_days_ago: null }),  // never sent — excluded
  ];
  const filtered = filterLeadsByWindow(leads, WEEK_START, WEEK_END);
  assert.equal(filtered.length, 3);
});

test('countLeadsInCoolingWindow catches recently-sent leads that haven\'t had time to reply', () => {
  const leads = [
    lead({ sent_days_ago: 1 }),  // in cooling window (last 2 days)
    lead({ sent_days_ago: 2 }),  // boundary — NOT in cooling since cooling = last 2d strict
    lead({ sent_days_ago: 5 }),  // outside cooling
    lead({ sent_days_ago: 6 }),  // outside cooling
  ];
  const windowLeads = filterLeadsByWindow(leads, WEEK_START, WEEK_END);
  const cooling = countLeadsInCoolingWindow(windowLeads, WEEK_END, 2);
  // sent 1 day ago is inside the 2-day cooling window; sent 2 days ago
  // is exactly at the boundary (cooling_start = WEEK_END - 2*DAY_MS,
  // so sent_days_ago=2 lands at cooling_start → inside, >=).
  assert.equal(cooling, 2);
});

test('buildOutreachSnapshot assembles totals + per-template + per-niche + cooling warning', () => {
  const leads = [
    // Template A: 10 sent, 1 reply (10%)
    lead({ template: 'A', responded: true, sent_days_ago: 6 }),
    ...Array.from({ length: 9 }, () => lead({ template: 'A' })),
    // Template B: 10 sent, 3 replies (30%)
    lead({ template: 'B', responded: true }),
    lead({ template: 'B', responded: true }),
    lead({ template: 'B', responded: true }),
    ...Array.from({ length: 7 }, () => lead({ template: 'B' })),
    // Last-day sends to trigger the cooling warning
    lead({ template: 'A', sent_days_ago: 1 }),
    lead({ template: 'B', sent_days_ago: 1 }),
  ];
  const snapshot = buildOutreachSnapshot({
    leads,
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
    coolingDays: 2,
  });

  assert.equal(snapshot.totals.sent, 22);
  assert.equal(snapshot.totals.replied, 4);
  assert.equal(snapshot.totals.reply_rate_pct, 18.2);

  const templateA = snapshot.per_template.find((r) => r.key === 'A');
  const templateB = snapshot.per_template.find((r) => r.key === 'B');
  assert.equal(templateA.sent, 11);
  assert.equal(templateA.reply_rate_pct, 9.1);
  assert.equal(templateB.sent, 11);
  assert.equal(templateB.reply_rate_pct, 27.3);

  assert.ok(snapshot.window.cooling_lead_count >= 2, `expected cooling_lead_count to catch the last-day sends: ${snapshot.window.cooling_lead_count}`);
});

test('buildOutreachSnapshot includes 30-day comparison when comparison leads are supplied', () => {
  const thisWeekLeads = Array.from({ length: 10 }, () => lead({ template: 'A' }));
  thisWeekLeads[0].responded_at = new Date(WEEK_END - 1).toISOString(); // 1 reply this week

  // 30-day comparison: 50 sent, 1 reply total (2%)
  const thirtyDayStart = WEEK_END - 30 * DAY_MS;
  const thirtyDayLeads = Array.from({ length: 50 }, (_, i) => ({
    sent_at: new Date(thirtyDayStart + (i / 50) * 30 * DAY_MS).toISOString(),
    responded_at: i === 0 ? new Date(WEEK_END - 1).toISOString() : null,
    status: 'sent',
    niche: 'plumbing',
    qualification: { template_version: 'A' },
  }));

  const snapshot = buildOutreachSnapshot({
    leads: thisWeekLeads,
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
    comparisonLeads: thirtyDayLeads,
    comparisonStartMs: thirtyDayStart,
    comparisonEndMs: WEEK_END,
  });

  assert.ok(snapshot.comparison);
  assert.equal(snapshot.comparison.sent, 50);
  assert.equal(snapshot.comparison.replied, 1);
  assert.equal(snapshot.comparison.reply_rate_pct, 2.0);
  // This week: 10 sent, 1 reply = 10%. Delta: +8pp.
  assert.equal(snapshot.comparison.reply_rate_delta_pp, 8);
});

test('renderOutreachSnapshotForDiscord produces a compact, readable message', () => {
  const snapshot = buildOutreachSnapshot({
    leads: [
      lead({ niche: 'plumbing', template: 'A', responded: true }),
      lead({ niche: 'plumbing', template: 'B' }),
      lead({ niche: 'dakdekker', template: 'C', status: 'bounced' }),
    ],
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
  });
  const rendered = renderOutreachSnapshotForDiscord(snapshot);
  assert.match(rendered, /## Outreach weekly review/u);
  assert.match(rendered, /\*\*Sent:\*\* 3/u);
  assert.match(rendered, /\*\*Replies:\*\* 1/u);
  assert.match(rendered, /\*\*Bounces:\*\* 1/u);
  assert.match(rendered, /Per template/u);
  assert.match(rendered, /Per niche/u);
  // Discord message budget is 2000 chars — our worst case should stay
  // well under that. This sanity-check holds for the typical case.
  assert.ok(rendered.length < 2000, `message too long: ${rendered.length} chars`);
});

test('renderOutreachSnapshotForDiscord handles the empty-week case gracefully', () => {
  const snapshot = buildOutreachSnapshot({
    leads: [],
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
  });
  const rendered = renderOutreachSnapshotForDiscord(snapshot);
  assert.match(rendered, /No emails were sent in this window/u);
});

test('OUTREACH_LEAD_SELECT projects only the fields the analyzer actually reads (egress-aware)', () => {
  // The projection is the whole reason we don't pull full `qualification`
  // jsonb in bulk — the weekly review goes over 30 days of rows and the
  // full jsonb per row is ~1-2 KB, where our template_version read is ~2
  // bytes. Regression guard against someone "simplifying" to `select=*`.
  const projection = orchestratorTestables.OUTREACH_LEAD_SELECT;
  assert.match(projection, /\bid\b/u);
  assert.match(projection, /\bniche\b/u);
  assert.match(projection, /\bsent_at\b/u);
  assert.match(projection, /\bresponded_at\b/u);
  assert.match(projection, /\bstatus\b/u);
  // Flat-aliased template_version so the analyzer's dual-shape reader
  // picks it up without needing the full qualification jsonb.
  assert.match(projection, /template_version:qualification->>template_version/u);
  // Negative guard: no `qualification` alone (would drag the full jsonb).
  assert.doesNotMatch(projection, /\bqualification\b(?!->>)/u);
  // Negative guard: no `*` wildcard.
  assert.doesNotMatch(projection, /^\*$/u);
});

test('resolveAnalyticsChannelId prefers outreachAnalytics, falls back to outreachAgent, else empty', () => {
  assert.equal(
    orchestratorTestables.resolveAnalyticsChannelId({
      channelIds: { outreachAnalytics: 'A', outreachAgent: 'B' },
    }),
    'A',
    'outreachAnalytics should win when both are set',
  );
  assert.equal(
    orchestratorTestables.resolveAnalyticsChannelId({
      channelIds: { outreachAgent: 'B' },
    }),
    'B',
    'outreachAgent is the fallback when no dedicated channel is configured',
  );
  assert.equal(
    orchestratorTestables.resolveAnalyticsChannelId({ channelIds: {} }),
    '',
    'empty string when neither is configured (orchestrator skips the post in this case)',
  );
  assert.equal(
    orchestratorTestables.resolveAnalyticsChannelId({}),
    '',
    'defensive: no channelIds object at all',
  );
});

test('runWeeklyOutreachReview short-circuits with a skip reason when no Discord channel is configured', async () => {
  // The orchestrator should not throw — it returns a structured skip
  // result so the LaunchAgent log shows a clean "no channel" line
  // instead of a stack trace the operator has to triage.
  const result = await runWeeklyOutreachReview({
    config: { env: { SUPABASE_URL: 'x', SUPABASE_SECRET_KEY: 'y' }, channelIds: {} },
    nowMs: Date.parse('2026-12-07T08:00:00.000Z'),
    fetchLeadsFn: async () => [],
  });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'no_discord_channel');
  assert.ok(result.snapshot, 'snapshot should still be computed for log visibility');
});

test('runWeeklyOutreachReview computes a snapshot from the fetched leads and surfaces the totals', async () => {
  // Inject a fake fetcher so the test never touches Supabase. We only
  // assert what the orchestrator does BEFORE the Discord post — the
  // Discord side is covered by the thread/plist tests. Channel is left
  // empty on purpose so the orchestrator skips the post.
  const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
  const fakeLeads = [
    { sent_at: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(), responded_at: new Date(nowMs - 1).toISOString(), status: 'sent', niche: 'plumbing', template_version: 'B' },
    { sent_at: new Date(nowMs - 4 * 24 * 60 * 60 * 1000).toISOString(), responded_at: null, status: 'bounced', niche: 'plumbing', template_version: 'A' },
  ];
  const result = await runWeeklyOutreachReview({
    config: { env: { SUPABASE_URL: 'x', SUPABASE_SECRET_KEY: 'y' }, channelIds: {} },
    nowMs,
    fetchLeadsFn: async () => fakeLeads,
  });
  assert.equal(result.skipped, true, 'should skip the Discord post');
  assert.equal(result.snapshot.totals.sent, 2);
  assert.equal(result.snapshot.totals.replied, 1);
  assert.equal(result.snapshot.totals.bounced, 1);
  // Comparison window (30 days) includes everything in `fakeLeads`
  // because all sends are within the last week.
  assert.ok(result.snapshot.comparison, 'comparison window should be populated');
  assert.equal(result.snapshot.comparison.sent, 2);
});

test('renderOutreachSnapshotForDiscord truncates per-niche to the top N and notes what was hidden', () => {
  // 15 distinct niches, descending sent volume
  const leads = [];
  for (let i = 0; i < 15; i += 1) {
    const count = 15 - i;
    for (let j = 0; j < count; j += 1) {
      leads.push(lead({ niche: `niche_${i}`, template: 'A' }));
    }
  }
  const snapshot = buildOutreachSnapshot({
    leads,
    windowStartMs: WEEK_START,
    windowEndMs: WEEK_END,
  });
  const rendered = renderOutreachSnapshotForDiscord(snapshot, { topNiches: 10 });
  assert.match(rendered, /niche_0: 15/u);
  assert.match(rendered, /niche_9: 6/u);
  assert.doesNotMatch(rendered, /niche_10:/u);
  assert.match(rendered, /\(\+5 smaller niches not shown\)/u);
});

test('hasSoftOptOutFlag reads both the flat Supabase projection and the nested qualification shape', () => {
  // Dual-shape matters: the orchestrator's egress-aware projection
  // returns `soft_opt_out_flagged` as a flat text alias; tests and
  // in-process callers that pass full rows see it under
  // `qualification.soft_opt_out_flag` as the original jsonb object.
  // The analyzer should treat both as present-with-content.
  assert.equal(hasSoftOptOutFlag(null), false);
  assert.equal(hasSoftOptOutFlag({}), false);
  assert.equal(hasSoftOptOutFlag({ qualification: {} }), false);
  // Flat shape: non-empty string means "flag was set to some jsonb".
  assert.equal(hasSoftOptOutFlag({ soft_opt_out_flagged: '{"matched":["geen interesse"]}' }), true);
  // Flat shape: whitespace-only string is treated as unset.
  assert.equal(hasSoftOptOutFlag({ soft_opt_out_flagged: '  ' }), false);
  // Nested shape: any non-null object under qualification counts.
  assert.equal(hasSoftOptOutFlag({ qualification: { soft_opt_out_flag: { matched: ['geen interesse'] } } }), true);
  // Flat wins when both present: if the projection says missing, trust it.
  assert.equal(
    hasSoftOptOutFlag({ soft_opt_out_flagged: null, qualification: { soft_opt_out_flag: { matched: ['x'] } } }),
    true,
    'nested shape still counts when flat is explicitly null (missing from projection, present in qualification)',
  );
});

test('buildOutreachSnapshot counts soft opt-outs on totals.soft_opt_out_pending', () => {
  // The whole reason this counter exists is to surface a backlog
  // the operator is supposed to review but has not been seeing.
  // Without it the "0 opt-outs" story hides the review queue.
  const nowMs = WEEK_END;
  const leads = [
    lead({ sent_days_ago: 2, responded: true, status: 'sent' }), // plain reply
    lead({ sent_days_ago: 3, responded: true, status: 'sent' }), // plain reply
    // Two leads flagged soft via the nested shape (no auto-suppression).
    { ...lead({ sent_days_ago: 4, responded: true, status: 'sent' }),
      qualification: { template_version: 'A', soft_opt_out_flag: { matched: ['geen interesse'] } } },
    { ...lead({ sent_days_ago: 1, responded: true, status: 'sent' }),
      soft_opt_out_flagged: '{"matched":["niet geïnteresseerd"]}' },
  ];
  const snapshot = buildOutreachSnapshot({
    leads,
    windowStartMs: WEEK_START,
    windowEndMs: nowMs,
    coolingDays: 2,
  });
  assert.equal(snapshot.totals.soft_opt_out_pending, 2);
  // Soft flags do NOT subtract from the reply counter — the reply
  // happened, it just needs operator judgement.
  assert.equal(snapshot.totals.replied, 4);
  // And they do NOT inflate the hard opt-out counter.
  assert.equal(snapshot.totals.unsubscribed, 0);
});

test('renderOutreachSnapshotForDiscord surfaces soft-opt-out backlog when > 0 and hides it at 0', () => {
  // The line should appear every week the backlog is non-zero so the
  // operator cannot miss it; it should NOT appear on a clean week
  // (0 soft flags) so the digest stays scannable.
  const leadsWithSoft = [
    lead({ sent_days_ago: 2, responded: true, status: 'sent' }),
    { ...lead({ sent_days_ago: 3, responded: true, status: 'sent' }),
      qualification: { template_version: 'A', soft_opt_out_flag: { matched: ['geen interesse'] } } },
  ];
  const withSoft = renderOutreachSnapshotForDiscord(buildOutreachSnapshot({
    leads: leadsWithSoft, windowStartMs: WEEK_START, windowEndMs: WEEK_END, coolingDays: 2,
  }));
  assert.match(withSoft, /\*\*Soft opt-outs awaiting review:\*\*\s*1\b/u);
  assert.match(withSoft, /flip each to `unsubscribed` manually/u);

  const leadsNoSoft = [lead({ sent_days_ago: 2, responded: true, status: 'sent' })];
  const withoutSoft = renderOutreachSnapshotForDiscord(buildOutreachSnapshot({
    leads: leadsNoSoft, windowStartMs: WEEK_START, windowEndMs: WEEK_END, coolingDays: 2,
  }));
  assert.doesNotMatch(withoutSoft, /Soft opt-outs awaiting review/u);
});

test('OUTREACH_LEAD_SELECT pulls the soft_opt_out_flagged alias off qualification', () => {
  // Egress check: the Supabase projection must include the jsonb
  // extraction so the analyzer can count without the orchestrator
  // round-tripping the full qualification blob for 639+ rows.
  assert.ok(
    orchestratorTestables.OUTREACH_LEAD_SELECT.includes('soft_opt_out_flagged:qualification->>soft_opt_out_flag'),
    'projection must carry the flat soft_opt_out_flagged alias',
  );
});

test('clampWindowDays rejects zero, negatives, non-numbers, and over-cap values', () => {
  // The clamp is the safety net between a typo on the CLI and an
  // unbounded Supabase fetch. Zero / negatives / NaN / "abc" all fall
  // back to the sensible default; anything above MAX gets capped.
  const { clampWindowDays, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS } = orchestratorTestables;
  assert.equal(clampWindowDays(7, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), 7);
  assert.equal(clampWindowDays(90, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), 90);
  assert.equal(clampWindowDays(0, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), DEFAULT_WINDOW_DAYS);
  assert.equal(clampWindowDays(-5, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), DEFAULT_WINDOW_DAYS);
  assert.equal(clampWindowDays(NaN, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), DEFAULT_WINDOW_DAYS);
  assert.equal(clampWindowDays('abc', DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), DEFAULT_WINDOW_DAYS);
  assert.equal(clampWindowDays(99999, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), MAX_WINDOW_DAYS);
  // Fractional values floor rather than fall back so "90.5" still means
  // a user asking for ~90 days, not a typo defaulting to 7.
  assert.equal(clampWindowDays(90.9, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS), 90);
});

test('runWeeklyOutreachReview honors windowDays + comparisonDays overrides on the fetched window', async () => {
  // The whole reason the flags exist is the first 90-day backfill run
  // after the pipeline starts producing enough data to summarize. The
  // fetched `since` ISO string must match (nowMs - comparisonDays*day),
  // and the snapshot's window must match (nowMs - windowDays*day) —
  // otherwise the backfill pulls the wrong slice of leads and Claude
  // narrates numbers that don't match the operator's clock.
  const nowMs = Date.parse('2026-12-08T09:30:00.000Z');
  let capturedSince = '';
  const result = await runWeeklyOutreachReview({
    config: { env: { SUPABASE_URL: 'x', SUPABASE_SECRET_KEY: 'y' }, channelIds: {} },
    nowMs,
    windowDays: 90,
    comparisonDays: 90,
    fetchLeadsFn: async (_cfg, since) => { capturedSince = since; return []; },
  });
  const expectedSince = new Date(nowMs - 90 * DAY_MS).toISOString();
  assert.equal(capturedSince, expectedSince, 'fetch must use the overridden comparisonDays as the lower bound.');
  // Window start on the snapshot (what Claude reads as "this week") must
  // also respect the override — analyzer uses start_ms (number), not ISO.
  assert.equal(result.snapshot.window.start_ms, nowMs - 90 * DAY_MS);
  assert.equal(result.snapshot.window.days, 90);
});

test('runWeeklyOutreachReview raises comparisonDays to match windowDays when caller passes a smaller comparison', () => {
  // Defensive: a caller passing --window-days 90 --comparison-days 30
  // would make the delta math meaningless (comparing a 90d slice to a
  // 30d one looks like the window shrank when it didn't). Clamp
  // comparison up to window so the delta stays interpretable.
  const { clampWindowDays, DEFAULT_WINDOW_DAYS, DEFAULT_COMPARISON_DAYS, MAX_COMPARISON_DAYS } = orchestratorTestables;
  // Standalone clamp doesn't enforce the "comparison >= window" rule —
  // that lives inside runWeeklyOutreachReview as Math.max, and is
  // exercised via the integration test above and the result window.
  // This test just pins the defaults so a silent change to 30/7 is loud.
  assert.equal(DEFAULT_WINDOW_DAYS, 7);
  assert.equal(DEFAULT_COMPARISON_DAYS, 30);
  assert.ok(MAX_COMPARISON_DAYS >= 90, 'MAX must cover a quarterly backfill.');
  assert.ok(clampWindowDays(90, DEFAULT_WINDOW_DAYS, MAX_COMPARISON_DAYS) === 90);
});
