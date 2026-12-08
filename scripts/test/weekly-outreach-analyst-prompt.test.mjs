import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTREACH_ANALYST_SECTIONS,
  SAMPLE_SIZE_MENTION_THRESHOLD,
  SAMPLE_SIZE_RECOMMEND_THRESHOLD,
  buildOutreachAnalystPrompt,
} from '../lib/weekly-outreach-analytics/analyst-prompt.mjs';
import { runClaudeAnalystLayer } from '../run-weekly-outreach-review.mjs';

const sampleSnapshot = {
  window: { start: '2026-12-01T00:00:00.000Z', end: '2026-12-07T23:59:59.999Z' },
  totals: { sent: 120, replied: 4, bounced: 2, unsubscribed: 1 },
  per_template: {
    A: { sent: 24, replied: 1 },
    B: { sent: 26, replied: 0 },
    C: { sent: 20, replied: 2 },
    D: { sent: 25, replied: 1 },
    E: { sent: 25, replied: 0 },
  },
  per_niche: {
    plumbing: { sent: 30, replied: 2, bounced: 0 },
    tegelzetter: { sent: 40, replied: 0, bounced: 2 },
  },
  comparison: { sent: 480, replied: 14, bounced: 6, unsubscribed: 3 },
  cooling_window_pending: 8,
};

test('prompt includes every expected analyst section, in order', () => {
  // These section names are the operator contract — Claude is told to
  // produce them, and the orchestrator post-processes assuming they
  // appear. A silent rename here would land a messy digest in Discord.
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  const expectedHeadings = [
    'This week in numbers',
    'Template performance',
    'Niche performance',
    'What is working',
    'What is not working',
    'Concrete adjustments to consider',
    'Needs manual investigation',
  ];
  let lastIndex = -1;
  for (const heading of expectedHeadings) {
    const index = prompt.indexOf(heading);
    assert.ok(index > -1, `Prompt is missing expected heading: "${heading}"`);
    assert.ok(index > lastIndex, `Heading "${heading}" appeared out of expected order.`);
    lastIndex = index;
  }
});

test('OUTREACH_ANALYST_SECTIONS stays frozen so the contract cannot be mutated at runtime', () => {
  assert.equal(Object.isFrozen(OUTREACH_ANALYST_SECTIONS), true);
  assert.equal(OUTREACH_ANALYST_SECTIONS.length, 7);
});

test('prompt bakes in the 5-template rotation and all 5 variant letters', () => {
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  for (const variant of ['A', 'B', 'C', 'D', 'E']) {
    assert.ok(prompt.includes(variant), `Prompt missing variant letter ${variant} in the rotation context block.`);
  }
  // Claude should be told these are hash-picked by lead.id so it does
  // not recommend "change the assignment randomly" ideas.
  assert.ok(/hash-picked/u.test(prompt), 'Prompt should describe the hash-picked assignment.');
});

test('prompt restates the VBJ sender constraints so Claude does not recommend breaking them', () => {
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  // Dutch-only, three-line sign-off, opt-out PS verbatim, lowercase
  // subjects, and no em-dashes are the hard rules the qualifier already
  // enforces. Claude must know them or it will suggest "add an English
  // version" / "punchier subject in Title Case" etc.
  assert.ok(/Dutch only/u.test(prompt), 'Dutch-only constraint should be in the prompt.');
  assert.ok(/three-line sign-off/u.test(prompt), 'Three-line sign-off constraint should be in the prompt.');
  assert.ok(/opt-out PS/u.test(prompt), 'Opt-out PS constraint should be in the prompt.');
  assert.ok(/lowercase subjects/u.test(prompt), 'Lowercase subject constraint should be in the prompt.');
  assert.ok(/no em-dashes/u.test(prompt), 'No-em-dash constraint should be in the prompt.');
});

test('prompt restates the sample-size guard thresholds so recommendations stay defensible', () => {
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  // The two thresholds are the whole reason the analyst does not
  // over-fit on a quiet week. If they disappear from the prompt the
  // first digest after a slow week will recommend killing templates
  // off a 2-send sample.
  assert.ok(prompt.includes(String(SAMPLE_SIZE_RECOMMEND_THRESHOLD)), 'Recommendation threshold must be present.');
  assert.ok(prompt.includes(String(SAMPLE_SIZE_MENTION_THRESHOLD)), 'Mention threshold must be present.');
});

test('prompt frames the qualifier as the usual pipeline bottleneck', () => {
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  // Memory says qualification is the bottleneck lever (project memory
  // "outreach pipeline stages"). Claude should interpret flat reply
  // numbers as a template/targeting signal, not a sender one.
  assert.ok(/bottleneck/u.test(prompt), 'Prompt should name the pipeline bottleneck explicitly.');
  assert.ok(/qualifi(er|cation)/iu.test(prompt), 'Prompt should name the qualifier.');
});

test('prompt embeds the snapshot as JSON so Claude can quote exact numbers', () => {
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  // Claude is told to bold every number; it can only do that reliably
  // if the exact numbers appear in the prompt. Spot-check a couple.
  assert.ok(prompt.includes('"sent": 120'), 'Totals sent should appear in the embedded JSON.');
  assert.ok(prompt.includes('"replied": 4'), 'Totals replied should appear in the embedded JSON.');
  assert.ok(prompt.includes('```json'), 'JSON block should be fenced for Claude.');
});

test('prompt interpolates priorSummary when supplied and omits the block when empty', () => {
  const priorSummary = 'Last week: template C pulled 3 replies on 28 sends (10.7%).';
  const withPrior = buildOutreachAnalystPrompt(sampleSnapshot, priorSummary);
  const withoutPrior = buildOutreachAnalystPrompt(sampleSnapshot, '');

  assert.ok(withPrior.includes(priorSummary), 'Prior summary should be interpolated verbatim.');
  assert.ok(/Previous week's summary/u.test(withPrior), 'Prior-summary header should appear.');
  assert.ok(!/Previous week's summary/u.test(withoutPrior), 'No prior-summary header when nothing was passed.');
});

test('prompt explains the opt-out semantics so Claude does not conflate hard/soft/reply buckets', () => {
  // The 2026-12-08 backfill reported 0% opt-out on 11 real hard
  // unsubscribes because the analyzer had an ordering bug AND Claude
  // repeated the number without flagging it. The prompt must spell
  // out what each counter actually measures so narratives stay honest.
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  assert.ok(/HARD opt-outs only/u.test(prompt), 'prompt must call hard opt-outs explicit.');
  assert.ok(/soft_opt_out_pending/u.test(prompt), 'prompt must name the soft counter.');
  assert.ok(/manually/u.test(prompt), 'prompt must say soft opt-outs need manual review.');
  assert.ok(/no opt-out LINK/u.test(prompt), 'prompt must clarify there is no link, only reply detection.');
  assert.ok(/reply_rate/u.test(prompt), 'prompt must warn that reply_rate is not a proxy for interest.');
});

test('prompt itself does not contain em-dashes or en-dashes (practice-what-you-preach)', () => {
  // Claude is told not to use em/en-dashes in its output. The prompt
  // would be hypocritical if it modeled the thing it forbids — this
  // guard catches that in CI the way the draft-template pool does.
  const prompt = buildOutreachAnalystPrompt(sampleSnapshot);
  assert.ok(!prompt.includes('—'), 'Prompt must not contain em-dashes.');
  assert.ok(!prompt.includes('–'), 'Prompt must not contain en-dashes.');
});

test('runClaudeAnalystLayer honors skipClaude and does NOT call Claude', async () => {
  // --skip-claude is the escape hatch for backfill / Discord-wiring
  // verification runs. If it leaks and still burns tokens the operator
  // discovers it only via the usage bill — guard it in CI.
  let claudeCalls = 0;
  let postCalls = 0;
  const result = await runClaudeAnalystLayer({
    snapshot: sampleSnapshot,
    priorSummary: '',
    config: { env: {} },
    threadId: 'T1',
    skipClaude: true,
    runClaudeAnalysisFn: async () => { claudeCalls += 1; return 'should not run'; },
    notifyClaudeFailureFn: async () => {},
    postToThreadFn: async () => { postCalls += 1; },
  });
  assert.equal(claudeCalls, 0, 'Claude must not be invoked when skipClaude is true.');
  assert.equal(postCalls, 0, 'No post should fire when skipClaude is true.');
  assert.deepEqual(result, { narrative: '', posted: false, error: '' });
});

test('runClaudeAnalystLayer posts narrative to thread on success', async () => {
  const captured = [];
  const result = await runClaudeAnalystLayer({
    snapshot: sampleSnapshot,
    priorSummary: 'last week: X',
    config: { env: {} },
    threadId: 'T42',
    skipClaude: false,
    runClaudeAnalysisFn: async (prompt) => {
      // Smoke-check the prompt wiring: the prior summary must be
      // interpolated so Claude can reference continuity.
      assert.ok(prompt.includes('last week: X'));
      return 'Reply-rate held flat at **3.3%**.';
    },
    notifyClaudeFailureFn: async () => { throw new Error('should not be called on success'); },
    postToThreadFn: async (args) => { captured.push(args); },
  });
  assert.equal(result.posted, true);
  assert.equal(result.error, '');
  assert.equal(captured.length, 1);
  assert.match(captured[0].content, /Analyst read \(Claude\)/u);
  assert.match(captured[0].content, /Reply-rate held flat/u);
});

test('runClaudeAnalystLayer swallows Claude failures, notifies alerts, and returns an error string', async () => {
  // Failure path: the raw snapshot is already posted upstream. Losing
  // the narrative to a Claude outage must NOT fail the whole run or
  // the operator stops getting the raw digest too — the outage then
  // compounds silently. The alerts channel is how the operator finds
  // out something is wrong.
  let notified = false;
  let postCalls = 0;
  const result = await runClaudeAnalystLayer({
    snapshot: sampleSnapshot,
    priorSummary: '',
    config: { env: {} },
    threadId: 'T1',
    skipClaude: false,
    runClaudeAnalysisFn: async () => { throw new Error('usage limit reached'); },
    notifyClaudeFailureFn: async () => { notified = true; },
    postToThreadFn: async () => { postCalls += 1; },
  });
  assert.equal(result.posted, false);
  assert.equal(result.narrative, '');
  assert.match(result.error, /usage limit reached/u);
  assert.equal(notified, true, 'alerts channel should have been notified.');
  assert.equal(postCalls, 0, 'no thread post should fire when Claude failed.');
});

test('runClaudeAnalystLayer tolerates a notifier that also fails', async () => {
  // Defensive: a broken alerts-channel ID should never turn a Claude
  // outage into a full orchestrator crash. Both failures must be
  // swallowed with the narrative-result still coming back cleanly.
  const result = await runClaudeAnalystLayer({
    snapshot: sampleSnapshot,
    priorSummary: '',
    config: { env: {} },
    threadId: 'T1',
    skipClaude: false,
    runClaudeAnalysisFn: async () => { throw new Error('claude down'); },
    notifyClaudeFailureFn: async () => { throw new Error('alerts channel unknown'); },
    postToThreadFn: async () => {},
  });
  assert.equal(result.posted, false);
  assert.match(result.error, /claude down/u);
});
