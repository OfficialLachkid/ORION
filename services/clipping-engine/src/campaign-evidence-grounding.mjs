function normalizedBody(value) {
  return String(value || '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\t ]+/gu, ' ')
    .trim();
}

function evidenceFragments(snapshot) {
  return [
    {
      body: normalizedBody(snapshot?.body),
      source_url: String(snapshot?.url || ''),
    },
    ...(Array.isArray(snapshot?.evidenceSections) ? snapshot.evidenceSections : []).map((section) => ({
      body: normalizedBody(section?.body),
      source_url: String(section?.source_url || ''),
    })),
  ].filter((fragment) => fragment.body);
}

function completeEvidenceBody(snapshot) {
  return evidenceFragments(snapshot).map((fragment) => fragment.body).join('\n');
}

function evidenceSentence(snapshot, pattern) {
  for (const fragment of evidenceFragments(snapshot)) {
    const sentences = fragment.body.split(/(?<=[.!?])\s+|\n+/u).map((value) => value.trim());
    const sentence = sentences.find((value) => pattern.test(value));
    if (sentence) {
      return {
        text: sentence.slice(0, 1000),
        source_url: fragment.source_url,
      };
    }
  }
  return null;
}

const SOURCE_USE_PERMISSION_PATTERN = /\b(?:you|creators?|clippers?|participants?)\s+(?:can|may|are\s+(?:allowed|authorized)\s+to)\s+use\b[^.!?\n]{0,240}\b(?:clips?|footage|videos?|media|assets?|resources?)\b|\buse\s+(?:the|our)\s+(?:supplied|provided)?\s*(?:clips?|footage|videos?|media|assets?|resources?)\b|\buse\s+(?:real\s+)?campaign\s+(?:clips?|footage|videos?|media|assets?)\b/iu;
const PUBLICATION_INSTRUCTION_PATTERN = /\b(?:post\s+and\s+submit|submit\s+(?:the|your|a)\s+(?:post|reel|clip|video)(?:\s+link)?|publish\s+(?:the|your|a)\s+(?:post|reel|clip|video))\b/iu;
const REQUIRED_AUDIO_PATTERN = /\b(?:must|required|requires?|need(?:s|ed)?\s+to)\b[^.!?\n]{0,120}\b(?:use|include|feature|play)\b[^.!?\n]{0,100}\b(?:music|song|audio|soundtrack)\b|\b(?:music|song|audio|soundtrack)\b[^.!?\n]{0,100}\b(?:must|required)\b/iu;
const POST_PUBLICATION_SUBMISSION_PATTERN = /\b(?:submit|submission)\b[^.!?\n]{0,140}\bwithin\s+\d+\s+(?:minutes?|hours?)\s+(?:of|after)\s+(?:posting|publishing|publication|going\s+live)\b|\bwithin\s+\d+\s+(?:minutes?|hours?)\s+(?:of|after)\s+(?:posting|publishing|publication|going\s+live)\b[^.!?\n]{0,140}\b(?:submit|submission)\b/iu;
const CAPTION_PATTERN = /\b(?:subtitles?|closed\s+captions?|on[- ]screen\s+captions?|caption(?:ed|ing)\s+(?:speech|dialogue|audio|every\s+video))\b/iu;
const DRAFT_APPROVAL_PATTERN = /\b(?:draft\s+approval|approve(?:d|s)?\s+(?:the\s+)?draft|pre[- ]?approval|pre[- ]?approved)\b/iu;
const CTA_PATTERN = /\b(?:call\s+to\s+action|cta|click|visit|follow|subscribe|download|sign\s*up|buy|shop|comment|send\s+(?:a\s+)?dm|link\s+in\s+bio|use\s+(?:the\s+)?code)\b/iu;
const ATTRIBUTION_PATTERN = /\b(?:attribute|attribution|credit|tag|mention\s+@|creator\s+handle|source\s+credit)\b/iu;
const DISCLOSURE_PATTERN = /(?:\b(?:disclose|disclosure)\b[^.!?\n]{0,180}\b(?:ai|artificial\s+intelligence|sponsor(?:ed)?|advertisement|paid\s+partnership)\b)|(?:\b(?:say|state|mention|make\s+(?:it\s+)?clear|identify|label)\b[^.!?\n]{0,100}\b(?:she|he|it|they|character|creator|person|content|video)\b[^.!?\n]{0,50}\b(?:is|are|was|were|(?:'|\u2019)s|uses?|contains?|generated|made)\b[^.!?\n]{0,50}\b(?:ai|artificial\s+intelligence|sponsor(?:ed)?|advertisement|paid\s+partnership)\b)|(?:\b(?:ai|artificial\s+intelligence|sponsor(?:ed)?|advertisement|paid\s+partnership)\b[^.!?\n]{0,120}\b(?:before|by\s+the\s+end|in\s+the\s+video)\b)/iu;
const DURATION_RANGE_PATTERN = /\b(\d{1,4}(?:\.\d+)?)\s*(?:to|-|\u2013|\u2014)\s*(\d{1,4}(?:\.\d+)?)\s*seconds?\b/iu;

export function groundIdentitySource(identity, snapshot) {
  const permission = evidenceSentence(snapshot, SOURCE_USE_PERMISSION_PATTERN);
  if (!permission || identity.source_permission_status === 'conflicting') return identity;
  return {
    ...identity,
    source_permission_status: 'claimed',
    source_permission_evidence_url: permission.source_url,
    source_permission_evidence_text: permission.text,
  };
}

function campaignPublicationPermission(snapshot) {
  for (const fragment of evidenceFragments(snapshot)) {
    const lines = fragment.body.split(/\n+/gu).map((value) => value.trim()).filter(Boolean);
    const sourceLine = lines.find((line) => SOURCE_USE_PERMISSION_PATTERN.test(line));
    const publicationLine = lines.find((line) => PUBLICATION_INSTRUCTION_PATTERN.test(line));
    if (sourceLine && publicationLine) {
      return {
        source_url: fragment.source_url,
        text: `${sourceLine} ${publicationLine}`.slice(0, 1000),
      };
    }
  }
  return null;
}

export function groundRightsDistribution(rights, snapshot) {
  const publicationPermission = campaignPublicationPermission(snapshot);
  const requiredAudio = evidenceSentence(snapshot, REQUIRED_AUDIO_PATTERN);
  const grounded = {
    ...rights,
    ...(publicationPermission && rights.commercial_redistribution_status !== 'conflicting'
      ? {
        commercial_redistribution_status:
          rights.commercial_redistribution_status === 'confirmed' ? 'confirmed' : 'claimed',
        commercial_redistribution_evidence_url: publicationPermission.source_url,
        commercial_redistribution_evidence_text: publicationPermission.text,
        ...(rights.underlying_ip_basis === 'unknown'
          ? {
            underlying_ip_basis: 'campaign_claimed_scope',
            underlying_ip_evidence_url: publicationPermission.source_url,
          }
          : {}),
      }
      : {}),
  };
  if (!requiredAudio) {
    return {
      ...grounded,
      audio_basis: 'unknown',
      audio_required: false,
      audio_permission_status: 'missing',
      audio_permission_evidence_url: '',
      audio_permission_evidence_text: '',
    };
  }
  return {
    ...grounded,
    audio_required: true,
    audio_permission_status:
      rights.audio_permission_status === 'confirmed' ? 'confirmed' : 'claimed',
    audio_permission_evidence_url: requiredAudio.source_url,
    audio_permission_evidence_text: requiredAudio.text,
  };
}

export function groundReview(economics, snapshot) {
  const body = completeEvidenceBody(snapshot);
  const postPublication = POST_PUBLICATION_SUBMISSION_PATTERN.test(body);
  return {
    ...economics,
    approval_mode: postPublication ? 'post_publication_manual' : economics.approval_mode,
    appeal_available: /\bappeals?\b/iu.test(body) ? economics.appeal_available : 'unknown',
  };
}

function groundedSemanticList(values, body, pattern) {
  if (!pattern.test(body)) return [];
  const normalizedEvidence = normalizedBody(body).toLowerCase();
  return values.filter((value) => {
    const normalizedValue = normalizedBody(value).toLowerCase();
    return normalizedValue.length >= 12
      && pattern.test(normalizedValue)
      && normalizedEvidence.includes(normalizedValue);
  });
}

export function groundConstraints(constraints, snapshot) {
  const body = completeEvidenceBody(snapshot);
  const duration = DURATION_RANGE_PATTERN.exec(body);
  const disclosure = evidenceSentence(snapshot, DISCLOSURE_PATTERN);
  return {
    ...constraints,
    duration_minimum_seconds: duration ? Number(duration[1]) : constraints.duration_minimum_seconds,
    duration_maximum_seconds: duration ? Number(duration[2]) : constraints.duration_maximum_seconds,
    captions: CAPTION_PATTERN.test(body) ? constraints.captions : 'unknown',
    cta: groundedSemanticList(constraints.cta, body, CTA_PATTERN),
    attribution: groundedSemanticList(constraints.attribution, body, ATTRIBUTION_PATTERN),
    disclosure: disclosure ? [disclosure.text] : [],
    draft_approval: DRAFT_APPROVAL_PATTERN.test(body) ? constraints.draft_approval : 'unknown',
  };
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function countTokens(value) {
  if (!Number.isInteger(value) || value < 0) return [];
  const tokens = [String(value), value.toLocaleString('en-US')];
  if (value >= 1_000 && value % 1_000 === 0) tokens.push(`${value / 1_000}k`);
  if (value >= 1_000_000 && value % 1_000_000 === 0) tokens.push(`${value / 1_000_000}m`);
  return [...new Set(tokens.map((token) => escapeRegex(token)))];
}

function bodyExplicitlyLabelsCount(body, value, labels) {
  const tokens = countTokens(value);
  if (tokens.length === 0) return false;
  const tokenPattern = `(?:${tokens.join('|')})`;
  const labelPattern = `(?:${labels.join('|')})`;
  return new RegExp(
    `(?:${tokenPattern}[^.!?\\n]{0,50}${labelPattern}|${labelPattern}[^.!?\\n]{0,50}${tokenPattern})`,
    'iu',
  ).test(body);
}

function groundedPerformance(economics, body) {
  const labels = {
    approved_views_total: ['approved\\s+views', 'views\\s+across\\s+(?:all|every)\\s+approved\\s+clips?'],
    approved_clip_count: ['approved\\s+clips?'],
    submitted_clip_count: ['submitted\\s+clips?'],
    pending_clip_count: ['pending\\s+clips?'],
    rejected_clip_count: ['rejected\\s+clips?'],
    participant_count: ['participants?', 'participating\\s+(?:creators?|clippers?)'],
  };
  return Object.fromEntries(Object.entries(labels).map(([field, fieldLabels]) => [
    field,
    bodyExplicitlyLabelsCount(body, economics[field], fieldLabels) ? economics[field] : null,
  ]));
}

function explicitMinimumScope(body, scope, platform) {
  if (scope === 'unknown') return 'unknown';
  const platformLabels = {
    youtube_shorts: '(?:youtube|youtube shorts)',
    instagram_reels: '(?:instagram|instagram reels)',
    tiktok: 'tiktok',
  };
  const patterns = {
    per_clip: /(?:per|for each|each)\s+(?:approved\s+)?(?:clip|post|video|submission)/iu,
    per_platform_total: new RegExp(
      `(?:across|combined|cumulative|total)[^.!?\\n]{0,40}${platformLabels[platform] || 'platform'}`,
      'iu',
    ),
    campaign_total: /(?:across|combined|cumulative|total)[^.!?\n]{0,40}(?:campaign|all\s+(?:campaign\s+)?submissions)/iu,
    account_total: /(?:across|combined|cumulative|total)[^.!?\n]{0,40}(?:account|creator\s+account)/iu,
  };
  return patterns[scope]?.test(body) ? scope : 'unknown';
}

// Content Rewards documents CPM minimums as applying to each clip on each
// platform; Pool campaigns use a different, aggregate minimum. Only apply
// that marketplace rule when the inspected page identifies itself as CPM.
function contentRewardsCpmMinimumScope(snapshot, body) {
  let hostname;
  try {
    hostname = new URL(String(snapshot?.url || '')).hostname.toLowerCase();
  } catch {
    return false;
  }
  return ['contentrewards.com', 'beta.contentrewards.com'].includes(hostname)
    && /\bCPM\b/iu.test(body)
    && !/\bPool\s+Campaign\b/iu.test(body);
}

function explicitCurrency(body, currency) {
  if (currency === 'UNK') return 'UNK';
  return new RegExp(`\\b${escapeRegex(currency)}\\b`, 'iu').test(body) ? currency : 'UNK';
}

const PLATFORM_BODY_LABELS = {
  youtube_shorts: 'YouTube(?: Shorts?)?',
  instagram_reels: '(?:Instagram(?: Reels?)?|IG Reels?)',
  tiktok: 'TikTok',
};

function platformBodySegment(body, platform) {
  const label = PLATFORM_BODY_LABELS[platform];
  if (!label) return '';
  const startPattern = new RegExp(`(?:^|\\n)${label}(?:\\n|$)`, 'iu');
  const start = startPattern.exec(body);
  if (!start) return '';
  const offset = start.index + start[0].length;
  const nextPlatform = new RegExp(
    `\\n(?:${Object.values(PLATFORM_BODY_LABELS).join('|')}|X)(?:\\n|$)`,
    'iu',
  ).exec(body.slice(offset));
  return body.slice(start.index, nextPlatform ? offset + nextPlatform.index : body.length);
}

function explicitBodyPlatforms(body) {
  return Object.keys(PLATFORM_BODY_LABELS).filter((platform) => (
    platformBodySegment(body, platform)
  ));
}

function bodyContainsNumber(body, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  const tokens = [String(value), value.toLocaleString('en-US')];
  for (const [divisor, suffix] of [[1_000_000, 'm'], [1_000, 'k']]) {
    if (value < divisor) continue;
    const compact = value / divisor;
    if (Number.isInteger(compact) || Number.isInteger(compact * 10)) {
      tokens.push(`${compact}${suffix}`);
    }
  }
  return [...new Set(tokens)].some((token) => new RegExp(
    `(?:^|[^\\d.,])${escapeRegex(token)}(?:$|[^\\d.,])`,
    'iu',
  ).test(body));
}

function parsedMoneyAmount(value) {
  const match = /^(\d[\d,.]*)([km])?$/iu.exec(String(value || '').replace(/\s+/gu, ''));
  if (!match) return null;
  const number = Number(match[1].replace(/,/gu, ''));
  if (!Number.isFinite(number)) return null;
  const multiplier = match[2]?.toLowerCase() === 'm' ? 1_000_000
    : match[2]?.toLowerCase() === 'k' ? 1_000 : 1;
  return number * multiplier;
}

function explicitCampaignBudget(body) {
  const compact = /\bbudget\b[^\n]{0,100}?(?:[$\u20ac\u00a3]\s*)(\d[\d,.]*[km]?)\s*\/\s*(?:[$\u20ac\u00a3]\s*)(\d[\d,.]*[km]?)|\bbudget\b[^\n]{0,100}\n\s*(?:[$\u20ac\u00a3]\s*)(\d[\d,.]*[km]?)\s*\/\s*(?:[$\u20ac\u00a3]\s*)(\d[\d,.]*[km]?)/iu.exec(body);
  if (!compact) return null;
  const spent = parsedMoneyAmount(compact[1] || compact[3]);
  const total = parsedMoneyAmount(compact[2] || compact[4]);
  if (spent === null || total === null || spent > total) {
    return { budget_total: null, budget_spent: null, remaining_budget: null };
  }
  const nearby = body.slice(compact.index, compact.index + 320);
  const remainingMatch = /(?:[$\u20ac\u00a3]\s*)?(\d[\d,.]*[km]?)\s+(?:still\s+(?:up\s+for\s+grabs|remaining)|remaining|left\s+to\s+pay)|(?:remaining|left\s+to\s+pay)[^\d]{0,30}(?:[$\u20ac\u00a3]\s*)?(\d[\d,.]*[km]?)/iu.exec(nearby);
  const statedRemaining = parsedMoneyAmount(remainingMatch?.[1] || remainingMatch?.[2]);
  const calculatedRemaining = total - spent;
  const tolerance = Math.max(0.01, total * 0.001);
  if (statedRemaining !== null && Math.abs(statedRemaining - calculatedRemaining) > tolerance) {
    return { budget_total: null, budget_spent: null, remaining_budget: null };
  }
  return {
    budget_total: total,
    budget_spent: spent,
    remaining_budget: statedRemaining ?? calculatedRemaining,
  };
}

function groundedBudgetFields(value, body) {
  const result = { ...value };
  const { budget_total: total, budget_spent: spent, remaining_budget: remaining } = result;
  if ([total, spent, remaining].every((item) => typeof item === 'number')) {
    const tolerance = Math.max(1, total * 0.01);
    if (Math.abs(total - spent - remaining) > tolerance) {
      result.budget_total = null;
      result.budget_spent = null;
      result.remaining_budget = null;
    }
  }
  for (const field of ['budget_total', 'budget_spent', 'remaining_budget']) {
    if (result[field] !== null && !bodyContainsNumber(body, result[field])) {
      result[field] = null;
    }
  }
  return result;
}

export function groundCampaignEconomics(economics, snapshot) {
  const body = normalizedBody(snapshot?.body);
  const cpmMinimumPerClip = contentRewardsCpmMinimumScope(snapshot, body);
  const explicitPlatforms = new Set(explicitBodyPlatforms(body));
  const campaignBudget = {
    ...groundedBudgetFields(economics, body),
    ...(explicitCampaignBudget(body) || {}),
  };
  const payoutTerms = economics.payout_terms.filter((term) => (
    explicitPlatforms.size === 0 || explicitPlatforms.has(term.platform)
  )).map((term) => {
    const budget = groundedBudgetFields(term, platformBodySegment(body, term.platform));
    const minimumViews = typeof budget.minimum_payout === 'number'
      && typeof budget.per_thousand_views === 'number'
      && budget.per_thousand_views > 0
      ? Math.ceil((budget.minimum_payout / budget.per_thousand_views) * 1000)
      : budget.minimum_views;
    return {
      ...budget,
      currency: explicitCurrency(body, budget.currency),
      minimum_views: minimumViews,
      minimum_scope: cpmMinimumPerClip
        ? 'per_clip'
        : explicitMinimumScope(body, budget.minimum_scope, budget.platform),
    };
  });
  return {
    ...campaignBudget,
    ...groundedPerformance(economics, body),
    payout_terms: payoutTerms,
  };
}

export function groundAllowedPlatforms(platforms, snapshot) {
  const grounded = explicitBodyPlatforms(normalizedBody(snapshot?.body));
  return grounded.length > 0 ? grounded : platforms;
}
