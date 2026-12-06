import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TEMPLATE_WEIGHTS,
  TEMPLATE_VERSIONS,
  getTemplateOverrideInstructions,
  pickTemplateVersion,
} from '../src/draft-templates.mjs';
import { buildQualificationPrompt } from '../src/qualifier.mjs';

function baseLead(overrides = {}) {
  return {
    id: 'lead-abc-123',
    business_name: 'Testbedrijf',
    source_url: 'https://example.com/',
    domain: 'example.com',
    contact_email: null,
    contact_phone: null,
    kvk_number: '12345678',
    services: [],
    social_links: [],
    niche: 'plumbing',
    ...overrides,
  };
}

test('TEMPLATE_VERSIONS ships exactly the 5 agreed variants (A..E)', () => {
  assert.deepEqual(TEMPLATE_VERSIONS, ['A', 'B', 'C', 'D', 'E']);
});

test('DEFAULT_TEMPLATE_WEIGHTS sums to 1.0 within floating-point tolerance', () => {
  // Weights outside [0,1] or summing far from 1.0 would misallocate the
  // pool and silently skew the data pull. Regression guard.
  const total = TEMPLATE_VERSIONS.reduce((acc, v) => acc + (DEFAULT_TEMPLATE_WEIGHTS[v] ?? 0), 0);
  assert.ok(Math.abs(total - 1.0) < 1e-9, `weights sum to ${total}, expected 1.0`);
  for (const v of TEMPLATE_VERSIONS) {
    const w = DEFAULT_TEMPLATE_WEIGHTS[v];
    assert.ok(w >= 0 && w <= 1, `weight for ${v} is out of range: ${w}`);
  }
});

test('pickTemplateVersion is deterministic for a given leadId (same input → same output)', () => {
  // Redraft after operator feedback or retryUnreachable must land on the
  // same template, not drift mid-conversation.
  const first = pickTemplateVersion('lead-abc-123');
  const second = pickTemplateVersion('lead-abc-123');
  const third = pickTemplateVersion('lead-abc-123');
  assert.equal(first, second);
  assert.equal(second, third);
  assert.ok(TEMPLATE_VERSIONS.includes(first));
});

test('pickTemplateVersion distributes roughly evenly across 10k synthetic IDs', () => {
  // With equal 20% weights, every bucket should land within ~1.5% of 20%
  // over 10k samples — a loose tolerance that catches a broken hash
  // (everything landing in one bucket) without flaking on reasonable drift.
  const counts = Object.fromEntries(TEMPLATE_VERSIONS.map((v) => [v, 0]));
  const N = 10000;
  for (let i = 0; i < N; i += 1) {
    counts[pickTemplateVersion(`lead-${i}-x`)] += 1;
  }
  for (const v of TEMPLATE_VERSIONS) {
    const share = counts[v] / N;
    assert.ok(
      Math.abs(share - 0.2) < 0.025,
      `template ${v} share ${share} far from 0.2 (counts: ${JSON.stringify(counts)})`,
    );
  }
});

test('pickTemplateVersion returns the first version for empty/falsy leadId', () => {
  // Defensive fallback; empty id should not throw or return undefined.
  assert.equal(pickTemplateVersion(''), 'A');
  assert.equal(pickTemplateVersion(null), 'A');
  assert.equal(pickTemplateVersion(undefined), 'A');
});

test('pickTemplateVersion respects custom weights (100% to one variant)', () => {
  const weights = { A: 0, B: 1, C: 0, D: 0, E: 0 };
  for (let i = 0; i < 100; i += 1) {
    assert.equal(pickTemplateVersion(`lead-${i}`, { weights }), 'B');
  }
});

test('getTemplateOverrideInstructions returns null for A (control uses the default prompt block)', () => {
  assert.equal(getTemplateOverrideInstructions('A'), null);
});

test('getTemplateOverrideInstructions returns a non-empty override string for B/C/D/E', () => {
  for (const v of ['B', 'C', 'D', 'E']) {
    const block = getTemplateOverrideInstructions(v);
    assert.equal(typeof block, 'string', `version ${v} should return a string`);
    assert.ok(block.length > 100, `version ${v} override block is suspiciously short (${block.length} chars)`);
    // Each override must identify itself so a reader of the prompt can
    // tell which template is in play.
    assert.match(block, new RegExp(`TEMPLATE VARIANT FOR THIS LEAD: ${v}\\b`, 'u'));
    // Each override must re-anchor the mandatory sign-off block.
    assert.match(block, /Met vriendelijke groet,/u);
    assert.match(block, /Valentijn Jacobs/u);
    assert.match(block, /VBJ Services/u);
    // And the mandatory opt-out PS (verbatim — the reply-detector depends
    // on this exact phrasing per CLAUDE.md feedback guard).
    assert.match(block, /liever geen mails meer van mij/u);
    // Explicit no-em/en-dash reminder — a known failure mode across the
    // prompt rewrite history (draft-style.mjs sanitizer is the backstop).
    assert.match(block, /em\/en-dashes/u);
  }
});

test('getTemplateOverrideInstructions returns null for unknown versions (defensive)', () => {
  assert.equal(getTemplateOverrideInstructions('Z'), null);
  assert.equal(getTemplateOverrideInstructions(null), null);
  assert.equal(getTemplateOverrideInstructions(''), null);
});

test('buildQualificationPrompt without a templateVersion keeps the prompt shape unchanged (A control path)', () => {
  // Defaulting to null preserves backward compat: callers that haven't
  // been updated yet still get the original prompt body. No template_version
  // JSON field, no override block appended.
  const prompt = buildQualificationPrompt(baseLead());
  assert.doesNotMatch(prompt, /TEMPLATE VARIANT FOR THIS LEAD/u);
  assert.doesNotMatch(prompt, /"template_version"/u);
});

test('buildQualificationPrompt with templateVersion="A" also skips the override block (control)', () => {
  // A is the control — its guidance comes from QUALIFICATION_RULES, not
  // from an override. But the JSON schema line SHOULD include
  // template_version so Claude echoes it back.
  const prompt = buildQualificationPrompt(baseLead(), null, null, null, null, 'A');
  assert.doesNotMatch(prompt, /TEMPLATE VARIANT FOR THIS LEAD/u);
  assert.match(prompt, /"template_version": "A"/u);
});

test('buildQualificationPrompt with templateVersion="B" appends the B override block and adds template_version to JSON schema', () => {
  const prompt = buildQualificationPrompt(baseLead(), null, null, null, null, 'B');
  assert.match(prompt, /TEMPLATE VARIANT FOR THIS LEAD: B\b/u);
  assert.match(prompt, /"template_version": "B"/u);
  // B is short-form — the instruction block must say so explicitly.
  assert.match(prompt, /short-form/u);
});

test('buildQualificationPrompt with templateVersion="C" switches the offer intro to benefit-first', () => {
  const prompt = buildQualificationPrompt(baseLead(), null, null, null, null, 'C');
  assert.match(prompt, /TEMPLATE VARIANT FOR THIS LEAD: C\b/u);
  assert.match(prompt, /benefit-first/u);
  assert.match(prompt, /aanvragen zonder het door te hebben/u);
});

test('buildQualificationPrompt with templateVersion="D" switches the CTA to a free report (no free design)', () => {
  const prompt = buildQualificationPrompt(baseLead(), null, null, null, null, 'D');
  assert.match(prompt, /TEMPLATE VARIANT FOR THIS LEAD: D\b/u);
  assert.match(prompt, /kort rapport/u);
  assert.match(prompt, /NOT a free design/u);
});

test('buildQualificationPrompt with templateVersion="E" instructs Claude to include ONE concrete suggestion in the body', () => {
  const prompt = buildQualificationPrompt(baseLead(), null, null, null, null, 'E');
  assert.match(prompt, /TEMPLATE VARIANT FOR THIS LEAD: E\b/u);
  assert.match(prompt, /Eén ding dat ik direct zou aanpassen/u);
  // E's fallback clause: if no concrete suggestion comes to mind, drop
  // back to A's style but keep template_version="E" for measurement.
  assert.match(prompt, /do NOT use template E/u);
});

test('every override block bans em/en-dashes and the "concurrent" framing for safety', () => {
  // The override blocks replace the Draft style inspiration default.
  // The hard rules (no dashes, no competitor framing) live in
  // QUALIFICATION_RULES and still fire, but the override itself must
  // not reintroduce those tells by example — explicit reminder lives
  // in each override's hard-rules reference line.
  for (const v of ['B', 'C', 'D', 'E']) {
    const block = getTemplateOverrideInstructions(v);
    assert.doesNotMatch(block, /[—–]/u, `${v} override contains an em/en-dash`);
    assert.doesNotMatch(block, /\bconcurrent(en)?\b/iu, `${v} override mentions "concurrent(en)"`);
  }
});
