// Pure stats module for the weekly outreach review. Takes a list of
// lead rows (with sent_at, responded_at, status, niche, qualification)
// and produces a compact snapshot the orchestrator renders to Discord.
//
// Attribution: by sent_at — a lead sent Monday that replies Friday
// counts in the week the SEND happened (not the week of the reply).
// This is the honest frame for "did this week's batch work"; the
// orchestrator surfaces an explicit caveat that the final 2–3 days of
// sends haven't had full reply time yet.

const UNKNOWN_NICHE = '(unknown niche)';
const UNKNOWN_TEMPLATE = '(no template tag)';

function toTimestamp(value) {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function percent(numerator, denominator) {
  if (!denominator) return null;
  return round1((numerator / denominator) * 100);
}

// Classify one lead row into the mutually-exclusive outcome buckets we
// report. Terminal statuses take precedence over `responded_at`: the
// reply-detector flips status to `unsubscribed` precisely when the
// classifier recognized the opt-out inside a reply, so `responded_at`
// is set on those rows too. Before this fix the "replied" branch
// swallowed every hard opt-out; the backfill reported 0 opt-outs on
// 11 real auto-unsubscribes. Order is: unsubscribed > bounced >
// replied > no_reply_yet, so each lead lands in the bucket that best
// describes WHERE THE SEQUENCE ENDED, not the first signal we saw.
export function classifyOutcome(lead) {
  if (!lead) return 'no_reply_yet';
  if (lead.status === 'unsubscribed') return 'unsubscribed';
  if (lead.status === 'bounced') return 'bounced';
  if (lead.responded_at) return 'replied';
  return 'no_reply_yet';
}

function extractTemplateVersion(lead) {
  // Accept either shape: a flat lead.template_version (what the
  // orchestrator's Supabase projection returns via
  // `template_version:qualification->>template_version`) or a nested
  // lead.qualification.template_version (what tests and callers that
  // pass whole rows use). Flat wins when both are present.
  const flat = lead?.template_version;
  if (flat && typeof flat === 'string') return flat;
  const nested = lead?.qualification?.template_version;
  if (nested && typeof nested === 'string') return nested;
  return UNKNOWN_TEMPLATE;
}

// A lead carries a soft opt-out flag when the reply-classifier matched
// a LOW-confidence marker ("geen interesse", "niet geïnteresseerd",
// "geen behoefte", etc.) — the system does NOT auto-unsubscribe those,
// it flags them for operator review so a "not right now, try later"
// does not permanently suppress the lead. Dual-shape read: flat alias
// from the Supabase projection, or nested under qualification when
// callers pass whole rows.
export function hasSoftOptOutFlag(lead) {
  if (!lead) return false;
  if (lead.soft_opt_out_flagged !== undefined && lead.soft_opt_out_flagged !== null) {
    return String(lead.soft_opt_out_flagged).trim() !== '';
  }
  return lead?.qualification?.soft_opt_out_flag != null;
}

function extractNiche(lead) {
  const n = lead?.niche;
  if (!n || typeof n !== 'string') return UNKNOWN_NICHE;
  return n;
}

// Build a totals object for a flat subset of leads. Pure; no I/O.
export function summarizeLeads(leads) {
  const totals = { sent: 0, replied: 0, bounced: 0, unsubscribed: 0, no_reply_yet: 0 };
  for (const lead of leads || []) {
    totals.sent += 1;
    totals[classifyOutcome(lead)] += 1;
  }
  return {
    ...totals,
    reply_rate_pct: percent(totals.replied, totals.sent),
    bounce_rate_pct: percent(totals.bounced, totals.sent),
    opt_out_rate_pct: percent(totals.unsubscribed, totals.sent),
  };
}

// Group leads by a key-extractor and summarize each group. Sorted by
// sent-volume descending so the top-of-the-list items in the Discord
// message are the ones with real sample size (a 100% reply rate on
// n=1 is noise).
export function groupAndSummarize(leads, keyFn) {
  const buckets = new Map();
  for (const lead of leads || []) {
    const key = keyFn(lead);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(lead);
  }
  const rows = [];
  for (const [key, bucket] of buckets) {
    rows.push({ key, ...summarizeLeads(bucket) });
  }
  rows.sort((a, b) => b.sent - a.sent);
  return rows;
}

// Window filter: leads with sent_at inside [startMs, endMs). Rejects
// leads with no sent_at (never emailed, nothing to measure).
export function filterLeadsByWindow(leads, startMs, endMs) {
  return (leads || []).filter((lead) => {
    const ts = toTimestamp(lead.sent_at);
    return ts !== null && ts >= startMs && ts < endMs;
  });
}

// Attribution caveat: sends in the final `coolingDays` of the window
// haven't had enough time to receive follow-up replies. Compute how
// many of this week's sends are still inside that cooling window so
// the report can warn the operator explicitly.
export function countLeadsInCoolingWindow(leads, windowEndMs, coolingDays = 2) {
  const coolingStartMs = windowEndMs - (coolingDays * 24 * 60 * 60 * 1000);
  return (leads || []).filter((lead) => {
    const ts = toTimestamp(lead.sent_at);
    return ts !== null && ts >= coolingStartMs && ts < windowEndMs;
  }).length;
}

// Build the full snapshot the orchestrator needs for one window. Also
// takes an optional comparison window (e.g. rolling 30-day) so the
// report can call out drift vs. baseline.
export function buildOutreachSnapshot({
  leads,
  windowStartMs,
  windowEndMs,
  comparisonLeads = null,
  comparisonStartMs = null,
  comparisonEndMs = null,
  coolingDays = 2,
}) {
  const windowLeads = filterLeadsByWindow(leads, windowStartMs, windowEndMs);
  const totals = summarizeLeads(windowLeads);
  const perTemplate = groupAndSummarize(windowLeads, extractTemplateVersion);
  const perNiche = groupAndSummarize(windowLeads, extractNiche);
  const coolingCount = countLeadsInCoolingWindow(windowLeads, windowEndMs, coolingDays);
  // Soft opt-outs sit outside the hard-unsubscribe counter — they are
  // flagged for operator review, not auto-suppressed. Surface the count
  // so the digest makes the backlog visible every week.
  const softOptOutCount = windowLeads.filter(hasSoftOptOutFlag).length;

  const windowDays = Math.max(1, Math.round((windowEndMs - windowStartMs) / (24 * 60 * 60 * 1000)));

  let comparison = null;
  if (comparisonLeads && comparisonStartMs !== null && comparisonEndMs !== null) {
    const comparisonWindowLeads = filterLeadsByWindow(
      comparisonLeads,
      comparisonStartMs,
      comparisonEndMs,
    );
    const comparisonTotals = summarizeLeads(comparisonWindowLeads);
    comparison = {
      ...comparisonTotals,
      window_days: Math.max(1, Math.round((comparisonEndMs - comparisonStartMs) / (24 * 60 * 60 * 1000))),
      reply_rate_delta_pp:
        totals.reply_rate_pct !== null && comparisonTotals.reply_rate_pct !== null
          ? round1(totals.reply_rate_pct - comparisonTotals.reply_rate_pct)
          : null,
    };
  }

  return {
    window: {
      start_ms: windowStartMs,
      end_ms: windowEndMs,
      days: windowDays,
      cooling_days: coolingDays,
      cooling_lead_count: coolingCount,
    },
    totals: {
      ...totals,
      avg_sent_per_day: windowDays > 0 ? round1(totals.sent / windowDays) : 0,
      soft_opt_out_pending: softOptOutCount,
    },
    per_template: perTemplate,
    per_niche: perNiche,
    comparison,
  };
}

// Discord-safe rendering of the snapshot. Keeps it under ~2000 chars
// in the normal case (273 sent, 20 niches); truncates per-niche to top
// 10 so the message never blows past the 2000-char limit.
export function renderOutreachSnapshotForDiscord(snapshot, { topNiches = 10 } = {}) {
  const w = snapshot.window;
  const t = snapshot.totals;
  const start = new Date(w.start_ms).toISOString().slice(0, 10);
  const end = new Date(w.end_ms - 1).toISOString().slice(0, 10);

  const lines = [];
  lines.push(`## Outreach weekly review (${start} to ${end})`);
  lines.push('');
  lines.push(`**Sent:** ${t.sent} (avg ${t.avg_sent_per_day}/day over ${w.days} days)`);
  if (t.sent > 0) {
    lines.push(`**Replies:** ${t.replied} (**${t.reply_rate_pct ?? 0}%** reply rate)`);
    lines.push(`**Bounces:** ${t.bounced} (${t.bounce_rate_pct ?? 0}%)`);
    lines.push(`**Opt-outs:** ${t.unsubscribed} (${t.opt_out_rate_pct ?? 0}%)`);
    if (t.soft_opt_out_pending > 0) {
      lines.push(
        `**Soft opt-outs awaiting review:** ${t.soft_opt_out_pending} (operator must decide whether to flip each to \`unsubscribed\` manually).`,
      );
    }
    lines.push(`**No reply yet:** ${t.no_reply_yet}`);
  }

  if (t.sent > 0 && snapshot.per_template.length > 0) {
    lines.push('');
    lines.push('**Per template (reply rate):**');
    for (const row of snapshot.per_template) {
      const label = row.key;
      lines.push(
        `- ${label}: ${row.replied} / ${row.sent} (${row.reply_rate_pct ?? 0}%)`,
      );
    }
  }

  if (t.sent > 0 && snapshot.per_niche.length > 0) {
    lines.push('');
    lines.push(`**Per niche (top ${Math.min(topNiches, snapshot.per_niche.length)} by sent, with reply rate):**`);
    for (const row of snapshot.per_niche.slice(0, topNiches)) {
      lines.push(
        `- ${row.key}: ${row.sent} sent, ${row.replied} replies (${row.reply_rate_pct ?? 0}%)`,
      );
    }
    if (snapshot.per_niche.length > topNiches) {
      const hidden = snapshot.per_niche.length - topNiches;
      lines.push(`- (+${hidden} smaller niches not shown)`);
    }
  }

  if (snapshot.comparison) {
    const c = snapshot.comparison;
    lines.push('');
    lines.push(
      `**Rolling ${c.window_days}-day comparison:** ${c.sent} sent, ${c.replied} replies (${c.reply_rate_pct ?? 0}%).`,
    );
    if (c.reply_rate_delta_pp !== null) {
      const sign = c.reply_rate_delta_pp > 0 ? '+' : '';
      lines.push(`- This week vs ${c.window_days}d: ${sign}${c.reply_rate_delta_pp}pp reply-rate delta.`);
    }
  }

  if (w.cooling_lead_count > 0 && t.sent > 0) {
    const pct = percent(w.cooling_lead_count, t.sent);
    lines.push('');
    lines.push(
      `⚠️ Attribution caveat: ${w.cooling_lead_count} of ${t.sent} sends (${pct}%) were in the last ${w.cooling_days} days and haven't had full reply-window time yet. Numbers will shift up slightly over the coming week.`,
    );
  }

  if (t.sent === 0) {
    lines.push('');
    lines.push('_No emails were sent in this window._');
  }

  return lines.join('\n');
}
