import { spawn } from 'node:child_process';
import { projectRoot } from '../../lib/runtime-config.mjs';
import { sanitizeGeneratedDraftFields } from './draft-style.mjs';
import {
  TEMPLATE_VERSIONS,
  getTemplateOverrideInstructions,
  pickTemplateVersion,
} from './draft-templates.mjs';

// Qualification is a judgment task, deliberately NOT run on the local
// Ollama model, every judgment-shaped task this pipeline tried on the
// 8B model (directory detection, KvK sanity, niche matching) needed a
// deterministic backstop. Drafting outreach under the operator's name is
// the highest-judgment step in the pipeline, so it runs on Claude via the
// existing Claude Code subscription (claude -p), volume is a handful of
// leads per run, and every draft stays approval-gated in Discord.
// 300s (was 240s), the playwright-cli screenshot step (2026-07-22) adds a
// real browser launch+navigate+render round-trip on top of WebFetch; 2/10
// leads already hit the old 240s ceiling before this step existed.
const CLAUDE_TIMEOUT_MS = 300000;

const PRODUCT_CONTEXT = `VBJ Services sells to Dutch small/local businesses. Offer priority (operator's explicit ordering, websites require the least delivery work on VBJ's side, so they are the PREFERRED lead offer):
1. Website builder (PREFERRED lead offer), modern template-based websites for businesses with weak, dated, slow, or defective sites.
2. Website chatbot (ready to sell), embedded site chatbot, FAQ/support automation, product guidance.
3. n8n workflow automation (sellable with setup work), self-hosted automation for repetitive processes.
4. Voice receptionist (later-stage/upsell only), Dutch voice AI answering calls; never the lead offer.
Even when website_builder is the chosen angle, still note in secondary_flags if a chatbot or automation need is visible, those become upsells later.`;

const QUALIFICATION_RULES = `Qualification rules (from the operator's playbook):
- Lead generation is a qualification function: reject weak fits early rather than pass noise to outreach.
- Strong fit signals: weak/dated/slow website, visible site defects, repetitive customer question flows, booking/support/product-guidance needs, limited after-hours response, visible friction that can be named concretely in outreach.
- When judging website_builder fit, name CONCRETE observable defects where you can: dated design, stale content (e.g. an old copyright year or long-untouched news section), missing/thin mobile experience, broken layout, missing HTTPS, thin/generic copy. Only claim what you actually observed, never invent a defect. (Note: WebFetch gives you the site as text/markdown, not a rendering, text alone cannot support a claim about visual polish, animations, layout modernity, or parallax/scroll effects. If you completed the screenshot step below and actually viewed the image, you MAY make real visual-design claims grounded in what you saw in that image. If the screenshot step failed, timed out, or you skipped it, you still cannot invent a visual judgment from text alone, stick to structural/content signals instead.)
- Page speed (LCP) is a SECONDARY signal, not the primary reason to qualify or reject a website_builder fit, a slow load matters, but a 5-10s LCP alone does not make a strong case on its own, and a fast LCP does not rule out a real fit if the site is otherwise dated or thin. Weigh it alongside the other observable defects above; never lead the reasoning or draft with the LCP number as if it were the main argument.
- AI-GENERATED / low-effort "template slop" sites are a STRONG website_builder fit signal, a business that put up a quick AI-generated or generic-template site cheaply is precisely the kind that would benefit from a real, professional, custom site. Tells (assess from both the screenshot AND the fetched text; needs 2+ corroborating signals, not just one, since any single one occurs on legitimate sites too): generic/uncanny AI hero imagery (too-perfect stock-like "worker holding a tool" shots, slightly-off hands/tools/faces, characterless polish); arrow-heavy structural copy (literal "→" in headings/bullets, e.g. "Probleem → Oplossing", a ChatGPT-structure tell); fluent-but-characterless filler with no specific local/personal detail; inconsistent invented details (a founder name appearing once then never again, mismatched claims). Record what you saw in "ai_site_signals". This is an INTERNAL prioritization signal only, it does NOT change the mandatory respectful tone below: the outreach email must reference the observable SYMPTOM respectfully ("een moderne site met eigen fotografie oogt persoonlijker/betrouwbaarder"), and must NEVER say or imply the current site is "AI-generated", "slop", "fake", or "cheap". Never insult their existing site; frame purely as opportunity.
- Weak fit signals: no clear relevance to the offers, huge corporates/chains with in-house teams (e.g. international agencies, national franchises with professional web presences), speculative fit with no visible evidence, no way to personalize outreach with something real.
- The draft must be specific and commercially grounded, name something real observed on their site. Generic "we help businesses grow" messaging is explicitly against the playbook.
- Write in the BUSINESS OWNER's language, not a web developer's. The recipient is a plumber/electrician/shop owner, not a designer, they care about customers, being found, and looking trustworthy, NOT about web jargon. Do NOT use technical terms like "static banner image", "hero section", "LCP", "parallax", "responsive breakpoints", "CTA". Translate the observation into a plain business benefit: instead of "your homepage uses a static banner image with underlined menu links", say something like "uw site oogt wat verouderd" or "een frisse, moderne uitstraling wekt meer vertrouwen bij nieuwe klanten". Name the real thing you saw, but phrase it as what it means for THEIR business, in words they'd use themselves.
- Tone is MANDATORY: courteous and professional at all times. Never disparage or mock their current site, frame observations as opportunity, respectfully. This is non-negotiable in every draft and every future contact.
- Make the observation SPECIFIC enough that it's clear you actually looked closely, reference a concrete detail unique to their site, not a generic remark that could apply to anyone. And frame the gap as a REAL, concrete disadvantage for their business, not a vague soft "would be nicer": e.g. a bezoeker who afhaakt within enkele seconden because the site doesn't immediately wek vertrouwen, an enquiry form/phone number that's hard to find, a site that undersells the genuine craftsmanship / years of experience they clearly have, or a mobile visitor who leaves before the page finishes loading. It should read as "we noticed something real that's costing you enquiries", not "your site could be a bit nicer", while STILL staying respectful and never insulting. When the site is generic/template/AI-generated (see ai_site_signals), lean into showing you noticed the impersonal, interchangeable feel, the goal is to make them think "they clearly actually looked at MY site and see what's missing", without ever using the words "AI", "template", "slop", or "generic" about their site.
- NEVER frame the cost as customers going to "de concurrent" / "concurrenten" or losing them to competitors. Do NOT use phrases like "stappen naar de concurrent", "klanten gaan naar de concurrent", "gemist worden door de concurrent". Frame the cost only as: bezoekers die afhaken, aanvragen die niet doorkomen, gemiste telefoontjes, een site die het echte vakwerk onderschat, of "hoeveel potentiële klanten loopt uw huidige website nu mis?" That framing keeps the message about THEIR business, not a fight against someone else.
- THE OFFER / CALL-TO-ACTION is a FREE, no-obligation website design: VBJ makes them a free design/mockup of a new website, they look at it, and ONLY if they like it do we build it out further, fully to their wishes. This is the standard close, do NOT ask "shall we call?" or "are you open to a chat?" as the main ask. Instead offer the free design and invite a low-friction yes with the "gekke gedachte" opener that softens the ask, e.g. "Zou het een gekke gedachte zijn als ik vrijblijvend en gratis een voorbeeldontwerp voor uw website maak, zodat u concreet kunt zien wat het voor uw bedrijf kan betekenen?" Phrase it naturally per lead, but the essence is always: "zou het een gekke gedachte zijn" style opener, free design first, no obligation, only proceed if they like it. This lowers the barrier, they risk nothing to see what's possible.
- Email drafts are in Dutch, concise but complete (roughly 100-170 words, short paragraphs). Lead with the one concrete observation, explain why it can cost trust or enquiries (without invoking competitors), introduce Valentijn/VBJ Services, then make the free-design offer with a low-friction "gekke gedachte" question. No false claims, no fake urgency. The sign-off is ALWAYS the full three-line block, never compressed onto one line: "Met vriendelijke groet,", then a blank line, then "Valentijn Jacobs", then on the next line "VBJ Services". Sending stays approval-gated; you only draft.
- OPT-OUT LINE (mandatory, legally required by NL Telecommunicatiewet art. 11.7 + GDPR): AFTER the "VBJ Services" line, add a blank line and then this exact one-liner in a soft, human tone that matches the "gekke gedachte" register — do NOT phrase it as a corporate footer. Use exactly: "PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af." Include this on EVERY draft body without exception. Do not add any additional legal / unsubscribe disclaimer beyond this one line — the reply-detector already catches these phrases and marks the lead as unsubscribed automatically.
- Draft style inspiration to follow, adapt it to the actual lead and do NOT copy placeholders:
  "Beste [naam],

  Tijdens het bekijken van de website van [bedrijfsnaam] viel mij op dat [concrete persoonlijke observatie].

  Dat lijkt misschien een klein detail, maar bezoekers beslissen binnen enkele seconden of een bedrijf professioneel en betrouwbaar overkomt. Ook de snelheid speelt daarin een belangrijke rol: uit onderzoek van Google blijkt dat 53% van de mobiele bezoekers afhaakt wanneer een website langer dan drie seconden nodig heeft om te laden.

  Mijn naam is Valentijn Jacobs. Ik help bedrijven met websites die niet alleen modern ogen, maar vooral vertrouwen wekken en meer bezoekers omzetten in aanvragen.

  Een nieuwe website gaat wat mij betreft dan ook niet alleen over een modernere uitstraling. De belangrijkste vraag is: hoeveel potentiële klanten loopt jouw huidige website nu mis?

  Ik heb inmiddels een aantal ideeën over hoe de website van [bedrijfsnaam] sterker kan worden. Zou het een gekke gedachte zijn als ik vrijblijvend een gratis ontwerp voor je maak, zodat je concreet kan laten zien wat ik voor jouw website kan betekenen?

  Met vriendelijke groet,

  Valentijn Jacobs
  VBJ Services

  PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af."
- Use the Google 53% speed statistic only when measured page speed or observed site loading supports a speed-related point. If speed is not relevant, keep the same trust/conversion structure without the statistic.
- Do NOT use em dashes or en dashes in generated draft_subject or draft_body. Use commas, periods, or parentheses instead.
- Subject line is SHORT and CURIOSITY-DRIVEN, 2 to 4 words, lowercase, no marketing/salesy phrasing, no "gratis", no "aanbieding", no exclamation marks, no emoji, no company name, no "vraag over X". It should read like something a real person would send, not a campaign. Prefer a short reference to their site or the concrete thing you noticed, e.g. "uw website", "website crash", "even iets opgevallen", "korte vraag", "over uw site". Never long-form and never a full sentence pitch. Goal: make them open it out of curiosity, not because it looks like an ad.`;

// Google PageSpeed Insights (keyless anonymous quota is plenty at a few
// leads per batch). A slow site is itself a sales signal for the
// website-builder offer, the operator's insight: "a website that needs to
// load quite long is also worth it to sell a website to."
const PSI_TIMEOUT_MS = 60000;
const FETCH_TIMING_TIMEOUT_MS = 30000;

async function measureWithLighthouse(url, apiKey, strategy) {
  const psiUrl = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  psiUrl.searchParams.set('url', url);
  psiUrl.searchParams.set('strategy', strategy);
  psiUrl.searchParams.set('category', 'performance');
  // Keyless PSI shares an anonymous quota pool that's often exhausted,
  // a free key (25k/day) makes this reliable: PAGESPEED_API_KEY in
  // config/discord/.env (the runtime env file loadRuntimeConfig reads).
  if (apiKey) {
    psiUrl.searchParams.set('key', apiKey);
  }

  const response = await fetch(psiUrl, { signal: AbortSignal.timeout(PSI_TIMEOUT_MS) });
  if (!response.ok) {
    return null;
  }

  const body = await response.json();
  const lcpMs = body?.lighthouseResult?.audits?.['largest-contentful-paint']?.numericValue;
  const score = body?.lighthouseResult?.categories?.performance?.score;
  if (!Number.isFinite(lcpMs)) {
    return null;
  }

  return {
    lcp_seconds: Math.round(lcpMs / 100) / 10,
    performance_score: Number.isFinite(score) ? Math.round(score * 100) : null,
  };
}

// Fallback when Lighthouse is unavailable: time the raw HTML fetch. Not
// LCP (no rendering, no assets), but "the HTML alone took 4s" is still an
// honest, nameable slowness signal, labeled as such so the prompt and the
// stored data never pass it off as a real LCP.
async function measureWithFetchTiming(url) {
  const startedAt = Date.now();
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMING_TIMEOUT_MS),
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  });
  const ttfbMs = Date.now() - startedAt;
  await response.text();
  const totalMs = Date.now() - startedAt;

  return {
    method: 'fetch_timing',
    ttfb_seconds: Math.round(ttfbMs / 100) / 10,
    html_seconds: Math.round(totalMs / 100) / 10,
  };
}

// Lighthouse's mobile strategy runs under Google's standardized throttled
// mobile profile (simulated mid-tier device + slow 4G), deliberately
// pessimistic to model a real worst-case mobile visitor, not "how fast does
// this feel on a real phone with WiFi." Desktop runs unthrottled. A large
// gap between the two (operator found one 10.1s mobile vs. 2.2s desktop) is
// expected methodology, not a sign either number is wrong. Both get passed
// to the qualifier so it isn't drawing a conclusion from mobile alone.
export async function measurePageSpeed(url, apiKey = process.env.PAGESPEED_API_KEY) {
  let mobile = null;
  let desktop = null;

  try {
    mobile = await measureWithLighthouse(url, apiKey, 'mobile');
  } catch {
    // fall through to timing fallback below
  }

  if (mobile) {
    try {
      desktop = await measureWithLighthouse(url, apiKey, 'desktop');
    } catch {
      // desktop is a bonus data point, mobile alone is still usable
    }

    return {
      method: 'lighthouse',
      lcp_seconds: mobile.lcp_seconds,
      performance_score: mobile.performance_score,
      desktop_lcp_seconds: desktop?.lcp_seconds ?? null,
      desktop_performance_score: desktop?.performance_score ?? null,
    };
  }

  try {
    return await measureWithFetchTiming(url);
  } catch {
    return null; // measurement is a bonus signal, never a blocker
  }
}

// screenshotSessionName scopes the playwright-cli browser session to this
// one qualification call (`-s=<name>`), qualifyLead() force-closes that
// exact session after the call regardless of outcome, so a slow/failed
// screenshot attempt can never leak an orphaned Chromium process across a
// batch run the way an un-cleaned session could on a shared 16GB machine.
export function buildQualificationPrompt(lead, pageSpeed = null, renderedSiteText = null, screenshotSessionName = null, operatorFeedback = null, templateVersion = null) {
  let pageSpeedNote = '';
  if (pageSpeed?.method === 'lighthouse') {
    const desktopPart = Number.isFinite(pageSpeed.desktop_lcp_seconds)
      ? ` Desktop (unthrottled): LCP ${pageSpeed.desktop_lcp_seconds}s, score ${pageSpeed.desktop_performance_score ?? 'n/a'}/100.`
      : '';
    pageSpeedNote = `\nMEASURED PAGE PERFORMANCE (Google Lighthouse). Mobile (throttled to a simulated slow connection/device, deliberately pessimistic, not real-world mobile speed): LCP ${pageSpeed.lcp_seconds}s, performance score ${pageSpeed.performance_score ?? 'n/a'}/100.${desktopPart} A large mobile-vs-desktop gap is expected methodology, not a data error, do not treat the mobile number alone as decisive. Speed is ONE input among several, not the primary driver of website_builder fit, weigh it alongside the other observable defects below, and note explicitly if mobile and desktop tell different stories rather than picking whichever number is more dramatic.\n`;
  } else if (pageSpeed?.method === 'fetch_timing') {
    pageSpeedNote = `\nMEASURED PAGE TIMING (raw HTML fetch, not a full Lighthouse LCP): time-to-first-byte ${pageSpeed.ttfb_seconds}s, full HTML in ${pageSpeed.html_seconds}s. Only treat this as a slowness signal if clearly bad (several seconds); do not present it as an LCP measurement.\n`;
  }

  if (renderedSiteText) {
    pageSpeedNote += `\nRENDERED SITE TEXT (the site blocks plain fetches, so our headless browser rendered it, treat this as the site content; WebFetch will likely 403):\n---\n${renderedSiteText}\n---\n`;
  }

  return buildQualificationPromptBody(lead, pageSpeedNote, screenshotSessionName, operatorFeedback, templateVersion);
}

function buildQualificationPromptBody(lead, pageSpeedNote, screenshotSessionName, operatorFeedback, templateVersion) {
  const feedbackNote = operatorFeedback
    ? `\nOPERATOR FEEDBACK ON A PRIOR DRAFT FOR THIS LEAD (the human reviewer rejected the previous draft and left this note, treat it as authoritative, incorporate it into the new draft, and verify it yourself where you can):\n"${operatorFeedback}"\n`
    : '';
  const screenshotStep = screenshotSessionName ? `2. Take ONE screenshot for a real visual read, bounded effort, this step is a bonus signal, not a blocker: run \`playwright-cli -s=${screenshotSessionName} open ${lead.source_url}\`, then \`playwright-cli -s=${screenshotSessionName} screenshot --filename=/tmp/${screenshotSessionName}.png\`, then read that file with the Read tool to actually view the rendered page. If any of these fail, time out, or the page won't load, stop trying after one attempt and proceed with text-only judgment, do not retry, do not treat this as a reason to reject the lead. If you do view the screenshot, you may now make real visual-design claims (modern vs. dated look, animations/effects if visible in the static image, layout quality) grounded in what you actually saw, set "screenshot_reviewed": true in your response. If you skipped or it failed, set "screenshot_reviewed": false and do not claim any visual judgment beyond what the text/structure supports.\n` : '';

  return `You are the lead-qualification step of VBJ Services' sales pipeline.

${PRODUCT_CONTEXT}

${QUALIFICATION_RULES}

THE LEAD (extracted from public web data by a local pipeline; fields may be imperfect):
${JSON.stringify({
    business_name: lead.business_name,
    business_type: lead.business_type,
    services: lead.services,
    website: lead.source_url,
    niche: lead.niche,
    contact_email: lead.contact_email,
    contact_phone: lead.contact_phone,
    kvk_number: lead.kvk_number,
    social_links: lead.social_links,
  }, null, 2)}
${pageSpeedNote}${feedbackNote}
TASK:
1. Fetch ${lead.source_url} with WebFetch and judge the actual website: does the business look like a fit for one of the offers, and is there something concrete and real to personalize outreach with? Also sanity-check the extraction: if the page is actually a directory/platform/association rather than this business's own site, reject with decision "extraction_error".
${screenshotStep}3. FIND A PUBLIC CONTACT EMAIL AND PHONE. Small businesses hide contact info in unexpected places, check ALL of these before returning null (our extraction misses these routinely, especially footers and mailto/tel links; operator has repeatedly found visible contact info on leads we marked as "no email"):
   a. FOOTER of the fetched page, WebFetch's markdown shows the whole page in reading order, so scroll to the very bottom. Small businesses very often only put their contact info in a tiny footer block that's easy to miss on a quick skim.
   b. \`mailto:\` and \`tel:\` LINKS, these render in WebFetch markdown as \`[label](mailto:foo@bar.com)\` and \`[label](tel:+31201234567)\` respectively. They can appear anywhere on the page (nav, floating button, footer) and are often the ONLY machine-readable contact even when nothing looks like an address in the visible text.
   c. DEDICATED CONTACT PAGE if nothing on the homepage, try these URLs in order and stop at the first one that surfaces contact info: ${String(lead.source_url || '').replace(/[/]+$/u, '')}/contact, .../contact-us, .../kontakt, .../over-ons, .../about, .../colofon, .../impressum. Don't attempt more than 3.
   d. SCREENSHOT, some sites render the email as an image (font-icon obfuscation, decorative styling) that WebFetch can't parse but a rendered view can.

   Return both:
   - "contact_email"${lead.contact_email ? ` (we already have "${lead.contact_email}", only correct it if the site clearly shows a better/more official one, otherwise return it unchanged)` : ''}: an address ACTUALLY shown on THEIR site (never invent one, never guess "info@<domain>" without seeing it); prefer a general business address (info@/contact@) over a personal one; only return null if you genuinely couldn't find one after all four checks above.

     REJECT and return null — do NOT return these as "contact_email":
     • File-extension TLDs: ".webp .png .jpg .svg .gif .css .js .pdf .woff2" etc. These are asset paths from <img>/<script>/<link>/<style> tags, not inboxes. Seen in production: "flags@2x.webp" from an image srcset.
     • Glued-word TLDs: an allowlisted TLD with 3+ extra letters stuck on it (".commaandag", ".netmaandag", ".comtelefoonnummer", ".netwij"). This means you swallowed the next word on the page. Isolate the real "foo@bar.com" or "foo@bar.nl" and return THAT; if the clean form is ambiguous, return null.
     • Punctuation-glued addresses: "info@foo.nl\\", "info@foo.nl)", "info@foo.nl/contact/", "[info@foo.nl](mailto:info@foo.nl)". Strip the stray char or markdown wrapper and return the clean "info@foo.nl". Never return the raw cruft.
     • Placeholder / description strings: "Contact via website", "*protected email*", "geen email adres", "see contact form", "Not available on this page.". These aren't emails — return null.
     • HTML-entity-encoded addresses ("i&#x6e;f&#x6f;&#64;foo.nl") — decode the entities first; if you cannot, return null, don't pass the raw encoded form through.
   - "contact_phone"${lead.contact_phone ? ` (we already have "${lead.contact_phone}", only correct it if the site shows a different official one, otherwise return it unchanged)` : ''}: a phone number ACTUALLY shown on their site (Dutch numbers preferred in international format like "+31 20 123 4567" or "+31612345678"); null only if genuinely none is displayed.

   Why this matters: a qualified lead with no email is dropped from EMAIL outreach entirely and only surfaces in the phone-only #qualified-call-leads thread, so missing an email that's actually there costs us the highest-value outreach channel for that lead.
4. Decide: "qualified", "rejected", "extraction_error", or "unverifiable".
   Use "unverifiable" when you could not fetch the site at all (403/blocked/timeout), do NOT reject a possibly-good lead just because our fetch was blocked; that's a retry case, not a verdict on the business.
5. If qualified, pick ONE primary offer angle and write the Dutch outreach email.

Respond with ONLY a JSON object, no markdown fences, no commentary:
{
  "decision": "qualified" | "rejected" | "extraction_error" | "unverifiable",
  "confidence": 0.0-1.0,
  "offer_angle": "website_builder" | "website_chatbot" | "n8n_automation" | null,
  "secondary_flags": ["website_chatbot" | "n8n_automation" | "website_builder", ...] or [],
  "reasoning": "2-4 sentences: why this decision, referencing what you saw on the site",
  "personalization_hook": "the concrete observed detail the draft is built around, or null",
  "contact_email": "a public email actually shown on their site in a sendable form (NOT an asset path, glued-word TLD, placeholder string, or HTML-entity-encoded cruft — see rejection rules in task step 3); null if genuinely none is displayed or cannot be cleanly isolated",
  "contact_phone": "a public phone actually shown on their site (Dutch preferred in international format), or null if genuinely none is displayed",
  "ai_site_signals": "short note on AI-generated/template-slop tells you observed (2+ corroborating), or null if none/not applicable",
  "draft_subject": "Dutch subject line, or null",
  "draft_body": "Dutch email body, or null"${screenshotSessionName ? ',\n  "screenshot_reviewed": true | false' : ''}${templateVersion ? `,\n  "template_version": "${templateVersion}"` : ''}
}${templateVersion ? `\n\n${getTemplateOverrideInstructions(templateVersion) || ''}` : ''}`;
}

function extractJson(text) {
  const trimmed = String(text || '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error(`No JSON object in Claude output: ${trimmed.slice(0, 200)}`);
  }

  return JSON.parse(trimmed.slice(start, end + 1));
}

// Force-closes a playwright-cli session regardless of how the qualifyLead
// call ended (clean success, JSON parse failure, non-zero exit, or a
// SIGKILL on timeout), a session Claude opened but never closed itself
// (most likely exactly on the timeout/SIGKILL path, since Claude never gets
// a chance to run its own `close` step) would otherwise leave an orphaned
// Chromium process running indefinitely on a shared 16GB machine. Fire-
// and-forget: closing a session that was never opened is a harmless no-op,
// not worth blocking or failing the qualification result over.
// Build the error message for a non-zero `claude -p` exit. Claude Code's
// usage-limit rejection message is written to STDOUT (as part of the JSON
// error envelope), not stderr, so a bare `stderr.trim() || "claude exited
// with code N."` fallback silently discards the real reason. The observed
// 2026-08-09 incident: iQ Makelaars Groningen errored, digest showed only
// "(claude exited with code 1.)", and the night-shift rate-limit detector
// couldn't match it → marker was written → 07:00 fallback no-op'd → the
// lead sat trapped for the day.
//
// Prefer stderr first (that's where real crash traces live when Claude Code
// itself throws), fall back to stdout (which carries usage-limit rejection
// text), fall back to the exit-code string only if BOTH are empty.
export function formatQualifierExitError(code, stdout, stderr) {
  const trimmedStderr = String(stderr || '').trim();
  const trimmedStdout = String(stdout || '').trim();
  if (trimmedStderr) return trimmedStderr;
  if (trimmedStdout) return trimmedStdout;
  return `claude exited with code ${code}.`;
}

function closePlaywrightSession(sessionName) {
  if (!sessionName) {
    return;
  }

  // Best-effort cleanup only — never let a missing binary or an async
  // spawn failure crash the qualifier. Note: `spawn` emits 'error'
  // ASYNCHRONOUSLY when the executable can't be found (ENOENT), so a
  // bare try/catch does NOT catch it — the emitted 'error' event on
  // the child becomes an uncaughtException instead. Attach an .on('error')
  // handler so the failure is truly swallowed. Observed 2026-09-26 as
  // "manual qualification stuck on lead #1" when the discord-bot's
  // LaunchAgent PATH lacked /opt/homebrew/bin and playwright-cli
  // couldn't be located; the cleanup crash killed the whole child.
  try {
    const child = spawn('playwright-cli', ['-s', sessionName, 'close'], {
      stdio: 'ignore',
      detached: true,
    });
    child.on('error', () => { /* swallowed — best-effort cleanup */ });
    child.unref();
  } catch {
    // synchronous spawn failures land here — same treatment
  }
}

export function qualifyLead(lead, config, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const command = config?.env?.CLAUDE_COMMAND || 'claude';
    const model = options.model || config?.env?.CLAUDE_MODEL || 'sonnet';
    const enableScreenshot = options.enableScreenshot !== false;
    // Short, filesystem/CLI-safe token, lead.id is a UUID (safe as-is) but
    // don't depend on that always being true for every caller.
    const screenshotSessionName = enableScreenshot
      ? `qualifier-${String(lead.id || '').replace(/[^a-zA-Z0-9-]/gu, '').slice(0, 24) || Date.now().toString(36)}`
      : null;

    // Template-pool pick (hash-based so a redraft of the same lead reuses
    // the same template unless the caller explicitly overrides). Caller
    // can pass options.templateVersion (one of TEMPLATE_VERSIONS) to force
    // a specific variant — used by tests and the feedback-redraft path if
    // operator requests a style switch.
    const templateVersion = TEMPLATE_VERSIONS.includes(options.templateVersion)
      ? options.templateVersion
      : pickTemplateVersion(lead.id);

    const args = [
      '-p',
      buildQualificationPrompt(lead, options.pageSpeed || null, options.renderedSiteText || null, screenshotSessionName, options.operatorFeedback || null, templateVersion),
      '--model', model,
      '--allowedTools', screenshotSessionName ? `WebFetch,Bash(playwright-cli *),Read` : 'WebFetch',
    ];

    const child = spawn(command, args, {
      cwd: projectRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      closePlaywrightSession(screenshotSessionName);
      rejectPromise(new Error(`Qualification timed out after ${CLAUDE_TIMEOUT_MS / 1000}s.`));
    }, CLAUDE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      closePlaywrightSession(screenshotSessionName);
      rejectPromise(new Error(`Could not start claude: ${error.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      closePlaywrightSession(screenshotSessionName);
      if (code !== 0) {
        rejectPromise(new Error(formatQualifierExitError(code, stdout, stderr)));
        return;
      }

      try {
        const parsed = sanitizeGeneratedDraftFields(extractJson(stdout));
        if (!['qualified', 'rejected', 'extraction_error', 'unverifiable'].includes(parsed.decision)) {
          throw new Error(`Unexpected decision '${parsed.decision}'.`);
        }
        // Record which template variant drove this draft (hash-pick or
        // explicit override) so the weekly outreach-analytics review can
        // group reply rates by template_version. Trust the model's own
        // echo if present and valid; fall back to the version we asked
        // for so the field is never missing.
        parsed.template_version = TEMPLATE_VERSIONS.includes(parsed.template_version)
          ? parsed.template_version
          : templateVersion;
        resolvePromise(parsed);
      } catch (error) {
        rejectPromise(new Error(`Could not parse qualification output: ${error.message}`));
      }
    });
  });
}
