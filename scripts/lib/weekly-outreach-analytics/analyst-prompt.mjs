// Builds the analyst prompt that the weekly outreach review hands to
// Claude (via `claude -p`). Mirrors the social weekly review's
// buildAnalystPrompt pattern: baked-in operator context + the week's
// data pack + explicit structure for the output + sample-size guards.
//
// Kept separate from the orchestrator so tests can pin the prompt
// structure and so future tweaks (new templates, new niches, new
// bottleneck framing) don't require touching the orchestrator.

export const OUTREACH_ANALYST_SECTIONS = Object.freeze([
  'this_week_in_numbers',
  'template_performance',
  'niche_performance',
  'what_is_working',
  'what_is_not_working',
  'concrete_adjustments',
  'needs_manual_investigation',
]);

// Minimum sends-per-bucket before a recommendation is defensible.
// Below the first threshold the bucket is reported but called out as
// undersampled; below the second it is skipped entirely.
export const SAMPLE_SIZE_RECOMMEND_THRESHOLD = 20;
export const SAMPLE_SIZE_MENTION_THRESHOLD = 5;

function formatSnapshotForPrompt(snapshot) {
  // The analyzer's snapshot is already JSON-serializable and compact.
  // Pretty-print with 2-space indent for readability inside the prompt;
  // Claude parses it fine either way.
  return JSON.stringify(snapshot, null, 2);
}

export function buildOutreachAnalystPrompt(snapshot, priorSummary = '') {
  const lines = [
    'You are an analyst for VBJ Services\' Dutch SMB outreach pipeline. VBJ sells website builds, chatbot integrations, and workflow automation to small/medium businesses in the Netherlands via cold email. Read the JSON snapshot below (last 7 days of outreach, with a 30-day comparison) and produce a concise operator-facing weekly review.',
    '',
    'PIPELINE CONTEXT (do not re-explain this to the operator, use it to interpret the numbers):',
    '- Three stages: leadgen (scrapes 33 Dutch niches across ~2500 woonplaatsen, upserts on domain) -> qualify (per-lead Claude call picks a template version and drafts a mail) -> send (daily cap of 50).',
    '- The qualifier is the usual bottleneck lever, not the sender. If reply-rate looks flat but sent-volume is up, suspect template quality or targeting; if sent-volume is flat, suspect the qualifier backlog or the presend-skip noise path.',
    '- Template rotation: five variants (A/B/C/D/E), hash-picked on lead.id so a redraft stays on the same template. Equal 20% weights by default.',
    '  * A: control (original template).',
    '  * B: short-form, ~85 words.',
    '  * C: benefit-first, leads with "aanvragen die wegglippen".',
    '  * D: offers a short written audit/report (NOT a free design).',
    '  * E: value-first with one concrete suggestion inline.',
    '- Sender constraints (do NOT recommend breaking these): Dutch only, three-line sign-off, verbatim opt-out PS, 2-4 word lowercase subjects, no em-dashes or en-dashes, no competitor framing.',
    '- Opt-out semantics (read these before quoting the numbers):',
    '  * `unsubscribed` / `opt_out_rate_pct` covers HARD opt-outs only: a reply-classifier match on explicit markers like "afmelden", "uitschrijven", "unsubscribe", "stuur geen mails" which auto-flip the lead to `status=unsubscribed` and suppress the whole domain.',
    '  * `soft_opt_out_pending` is a SEPARATE counter of leads whose reply matched a LOW-confidence marker ("geen interesse", "niet geïnteresseerd", "geen behoefte", etc.). These are NOT auto-suppressed; the operator reviews each and decides whether to flip to `unsubscribed` manually. If this counter is > 0, call it out in the manual-investigation section so the operator actually sees the backlog.',
    '  * `reply_rate_pct` counts every lead with `responded_at` set, EXCLUDING hard opt-outs and bounces (those lose to their terminal status). In cold outreach a meaningful fraction of these are still polite declines the system did not auto-classify (wording outside the LOW-marker list). Do NOT treat reply_rate as a proxy for "interested"; frame it as "engagement" and name the ambiguity in the narrative.',
    '  * There is no opt-out LINK in the mail; opt-outs come only via reply detection. If reply volume is up but neither hard nor soft counters moved, that is a signal the LOW-marker vocabulary may be missing Dutch phrasings and is worth a line in the manual-investigation section.',
    '',
    'FORMATTING: every concrete number you cite (sends, replies, bounces, opt-out %, reply-rate %, delta vs prior 30d, hour, etc.) MUST be wrapped in bold with double-asterisks so it stands out in Discord. Example: "Template **C** pulled **3 replies** on **42 sends** (reply-rate **7.1%**)."',
    '',
    'Structure your response as these sections, in order:',
    '',
    '1. **This week in numbers** - 2-3 sentences on total sent, reply rate, bounce rate, opt-out rate, with 30-day deltas. Bold every number. If total sent < 20, say so and skip detailed comparisons.',
    '',
    '2. **Template performance** - rank A/B/C/D/E by reply-rate with sample sizes shown. Call out the clear leader and clear laggard. SAMPLE-SIZE GUARD: do not recommend changing weights for any variant with fewer than ' + SAMPLE_SIZE_RECOMMEND_THRESHOLD + ' sends in the window; call undersampled variants out explicitly rather than ranking them. If every variant has fewer than ' + SAMPLE_SIZE_MENTION_THRESHOLD + ' sends, say the pilot is too early this week and skip the ranking.',
    '',
    '3. **Niche performance** - which of the 33 niches are pulling replies vs. silence. Same sample-size guard applies: do not recommend pruning a niche with fewer than ' + SAMPLE_SIZE_RECOMMEND_THRESHOLD + ' sends in the window. Flag niches that bounce disproportionately (deliverability signal, not messaging signal).',
    '',
    '4. **What is working** - 2-4 bullets on the template/niche combos moving up, each with the specific reply-rate or sends as evidence. Bold every number.',
    '',
    '5. **What is not working** - 2-4 bullets on underperformers or regressions. Separate deliverability issues (bounces) from messaging issues (low reply-rate on delivered mail). Do NOT recommend killing anything with fewer than ' + SAMPLE_SIZE_RECOMMEND_THRESHOLD + ' sends.',
    '',
    '6. **Concrete adjustments to consider** - a bulleted list. Each bullet must say WHAT to change (template weight, niche add/prune, qualifier prompt tweak, send cadence, follow-up timing), WHERE (which template/niche), and WHY (which number in the snapshot supports it). Bold every number cited as evidence. Respect the sample-size thresholds above. Do NOT suggest editing the sender constraints listed above.',
    '',
    '7. **Needs manual investigation** - anything the data cannot decide alone (e.g. "bounces spiked on tegelzetter - worth checking Postmark headers manually", "replies on template D are longer than on A - worth reading them to see what resonated"). Also list any obvious instrumentation gaps.',
    '',
    'Tone: analytical, terse, no marketing language, no filler. Say "no clear signal this week" for any section if the data does not support a conclusion. Do NOT recommend permanent changes based on a single week of data. Do NOT use em-dashes or en-dashes in your output (sender constraint; propagate the rule to your own writing too).',
    '',
    'Do NOT open PRs or edit configs. The operator reads your summary in Discord and applies changes manually. Your job is to help them SEE the signal, not to act on it.',
    '',
  ];
  if (priorSummary) {
    lines.push('=== Previous week\'s summary (for continuity - reference briefly if any of your prior suggestions produced visible movement) ===');
    lines.push(priorSummary);
    lines.push('');
  }
  lines.push('=== This week\'s data pack (JSON) ===');
  lines.push('```json');
  lines.push(formatSnapshotForPrompt(snapshot));
  lines.push('```');
  return lines.join('\n');
}
