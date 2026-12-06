// Outreach draft templates (A/B/C/D/E) rotated per-lead to broaden the
// style surface and give the weekly review a signal on which structure
// converts best. The qualifier picks ONE template per lead and injects
// its instruction block at the very end of the prompt so it overrides
// the "Draft style inspiration" default earlier in QUALIFICATION_RULES
// without needing to restructure that block.
//
// All templates share the hard rules from qualifier.mjs:
//   - Dutch, ~100-170 words (short-form templates go lower on purpose)
//   - No em/en-dashes, no competitor framing, no web-dev jargon
//   - Three-line sign-off: "Met vriendelijke groet," <blank> "Valentijn Jacobs" <newline> "VBJ Services"
//   - Mandatory opt-out PS verbatim
//   - 2-4 word lowercase subject, no "gratis"/"aanbieding"/emoji
//
// A/B/C/D/E differ ONLY on body structure and the specific offer phrasing;
// everything else is inherited from QUALIFICATION_RULES.
//
// A = control (unchanged from the original "Draft style inspiration" block).
// B = short-form (~85 words, mobile-triage).
// C = benefit-first (lead with "aanvragen die wegglippen" business cost).
// D = audit/report offer ("kort rapport" instead of "voorbeeldontwerp").
// E = value-first with one concrete suggestion inline.

export const TEMPLATE_VERSIONS = Object.freeze(['A', 'B', 'C', 'D', 'E']);

// Equal 20% distribution to start — cleanest signal for the first data
// pull. Operator can adjust in draft-templates.mjs once the weekly
// outreach-analytics review surfaces which templates actually earn replies.
export const DEFAULT_TEMPLATE_WEIGHTS = Object.freeze({
  A: 0.2,
  B: 0.2,
  C: 0.2,
  D: 0.2,
  E: 0.2,
});

// Deterministic template pick: same lead.id always maps to the same
// template so a redraft (retryUnreachable, operator-feedback redraft)
// doesn't accidentally switch style mid-conversation. Uses a cheap
// 32-bit FNV-1a-style hash on the lead.id string; downstream only needs
// uniform distribution over ~thousands of leads, not crypto-strength.
export function pickTemplateVersion(leadId, { weights = DEFAULT_TEMPLATE_WEIGHTS } = {}) {
  const key = String(leadId || '');
  if (!key) {
    return TEMPLATE_VERSIONS[0];
  }
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bucket = ((hash >>> 0) % 10000) / 10000;
  let acc = 0;
  for (const version of TEMPLATE_VERSIONS) {
    const weight = weights[version] ?? 0;
    acc += weight;
    if (bucket < acc) {
      return version;
    }
  }
  return TEMPLATE_VERSIONS[TEMPLATE_VERSIONS.length - 1];
}

// Template-specific instruction block appended at the end of the
// qualification prompt. For version A (control), returns null — the
// prompt's own "Draft style inspiration" block handles it. For B/C/D/E,
// the returned text overrides that default.
export function getTemplateOverrideInstructions(version) {
  switch (version) {
    case 'A':
      return null;

    case 'B':
      return `TEMPLATE VARIANT FOR THIS LEAD: B (short-form, ~85 words).
This overrides the "Draft style inspiration to follow" block above. All other hard rules (tone, sign-off, opt-out PS, no em/en-dashes, no competitor framing, subject constraints) still apply unchanged.

Write the draft_body in this exact shape, adapted to the real lead (do NOT copy placeholders):
"Beste [naam of bedrijfsnaam],

Ik keek net even naar de website van [bedrijfsnaam], en één ding viel mij direct op: [concrete observatie uit personalization_hook]. Een klein detail, maar precies zoiets waarop een bezoeker binnen enkele seconden besluit of hij doorklikt of afhaakt.

Zou het een gekke gedachte zijn als ik u vrijblijvend een gratis voorbeeldontwerp voor uw site maak, zodat u concreet ziet wat er mogelijk is? Pas als het u aanspreekt, kijken we naar een vervolg.

Met vriendelijke groet,

Valentijn Jacobs
VBJ Services

PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af."

No stats, no VBJ intro paragraph, no 53%-speed line. Keep the draft_body under ~100 words excluding sign-off and PS. Subject must stay 2-4 words, lowercase, curiosity-driven (e.g. "iets opgevallen", "uw website", "korte vraag").`;

    case 'C':
      return `TEMPLATE VARIANT FOR THIS LEAD: C (benefit-first, ~135 words).
This overrides the "Draft style inspiration to follow" block above. All other hard rules (tone, sign-off, opt-out PS, no em/en-dashes, no competitor framing, subject constraints) still apply unchanged.

Write the draft_body in this exact shape, adapted to the real lead (do NOT copy placeholders):
"Beste [naam of bedrijfsnaam],

Veel ondernemers in [niche in NL, e.g. "loodgieters" / "dakdekkers" / "makelaars"] verliezen aanvragen zonder het door te hebben. Een bezoeker die na een paar seconden weer weg is omdat de site niet meteen vertrouwen wekt, of een telefoonnummer dat net iets te lang zoeken is, en de aanvraag gaat verloren.

Toen ik naar de website van [bedrijfsnaam] keek, viel mij op dat [concrete observatie uit personalization_hook]. Daardoor krijgen bezoekers niet meteen het beeld van het vakwerk dat u dagelijks levert.

Mijn naam is Valentijn Jacobs. Ik help bedrijven met websites die het echte werk eerlijk laten zien en bezoekers wel vasthouden.

Zou het een gekke gedachte zijn als ik vrijblijvend een gratis voorbeeldontwerp voor [bedrijfsnaam] maak? U ziet dan concreet wat het voor uw bedrijf kan betekenen, zonder enige verplichting.

Met vriendelijke groet,

Valentijn Jacobs
VBJ Services

PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af."

Lead with the industry-level cost pattern first, THEN the specific observation. No 53%-speed stat. Subject must stay 2-4 words, lowercase, cost/outcome-oriented (e.g. "aanvragen die wegglippen", "gemiste aanvragen").`;

    case 'D':
      return `TEMPLATE VARIANT FOR THIS LEAD: D (audit/report offer, ~130 words).
This overrides the "Draft style inspiration to follow" block above. All other hard rules (tone, sign-off, opt-out PS, no em/en-dashes, no competitor framing, subject constraints) still apply unchanged.

Write the draft_body in this exact shape, adapted to the real lead (do NOT copy placeholders):
"Beste [naam of bedrijfsnaam],

Tijdens het bekijken van de website van [bedrijfsnaam] viel mij op dat [concrete observatie uit personalization_hook]. Op zich een klein detail, maar bezoekers beslissen vaak binnen enkele seconden of ze doorklikken of afhaken, en dat kost op jaarbasis zomaar een flink aantal gemiste aanvragen.

Mijn naam is Valentijn Jacobs. Ik help bedrijven met websites die vertrouwen wekken en meer bezoekers omzetten in klanten.

Ik kan vrijblijvend en kosteloos een kort rapport voor [bedrijfsnaam] maken: wat werkt goed op uw huidige site, waar haken bezoekers waarschijnlijk af, en wat zou dat u kosten. Geen verkoopverhaal, puur een eerlijke blik van buitenaf.

Zou u daar iets aan hebben?

Met vriendelijke groet,

Valentijn Jacobs
VBJ Services

PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af."

The CTA is a "kort rapport" (short report / audit), NOT a free design. Soft close with "Zou u daar iets aan hebben?", no "gekke gedachte" opener. Lower-friction ask for owners who don't think in design terms (plumbers, roofers, car garages). Subject must stay 2-4 words, lowercase, neutral (e.g. "korte vraag", "over uw site").`;

    case 'E':
      return `TEMPLATE VARIANT FOR THIS LEAD: E (value-first, one concrete suggestion inline, ~115 words).
This overrides the "Draft style inspiration to follow" block above. All other hard rules (tone, sign-off, opt-out PS, no em/en-dashes, no competitor framing, subject constraints) still apply unchanged.

Write the draft_body in this exact shape, adapted to the real lead (do NOT copy placeholders):
"Beste [naam of bedrijfsnaam],

Ik keek net even naar de website van [bedrijfsnaam] en zag [concrete observatie uit personalization_hook]. Eén ding dat ik direct zou aanpassen: [EEN concrete, specifieke suggestie die bij DEZE site past, bijv. "een duidelijk telefoonnummer bovenaan, zichtbaar op mobiel, zodat een bezoeker die met spoed belt het nummer niet eerst hoeft te zoeken"]. Dat kost weinig werk en levert in de praktijk meestal meteen meer aanvragen op.

Mijn naam is Valentijn Jacobs. Ik heb nog twee of drie van dit soort concrete ideeën voor [bedrijfsnaam] liggen, die ik graag kort met u zou delen, vrijblijvend.

Zou het een gekke gedachte zijn om daar tien minuten telefoon of een korte mail aan te besteden? U kijkt gewoon of er iets bij zit dat u aanspreekt.

Met vriendelijke groet,

Valentijn Jacobs
VBJ Services

PS: liever geen mails meer van mij? Laat het even weten met een korte reactie ('geen interesse' of 'afmelden') en ik houd u van deze lijst af."

CRITICAL for E: the concrete suggestion must be REAL, specific to this site, and sensible in a business-owner's language, not a generic "add a contact form". It should sound like something you'd actually say if you spent 2 minutes looking at their site. If no concrete suggestion comes to mind, do NOT use template E, write the draft under template A's style instead (keep template_version "E" in the response though, so we can measure fallback rate). Subject must stay 2-4 words, lowercase, idea-oriented (e.g. "één idee", "een idee", "over uw site").`;

    default:
      return null;
  }
}
