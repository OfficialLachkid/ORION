import { z } from 'zod';

export const ACCOUNT_REQUIREMENT_KEYS = Object.freeze([
  'bio_link',
  'dedicated_account',
  'username_change',
  'profile_photo_change',
  'warmup',
  'engagement_actions',
  'audience_geo_targeting',
]);

const RequirementStatusSchema = z.enum([
  'required',
  'optional',
  'prohibited',
  'not_stated',
  'unknown',
  'conflicting',
]);

const EvidenceRequirementSchema = z.object({
  status: RequirementStatusSchema.default('unknown'),
  minimum_duration_days: z.number().int().nonnegative().nullable().default(null),
  evidence_url: z.string().url().optional(),
  evidence_text: z.string().max(1000).default(''),
}).strict();

const BioLinkRequirementSchema = EvidenceRequirementSchema.extend({
  target_url: z.string().url().nullable().default(null),
}).strict();

const EngagementRequirementSchema = EvidenceRequirementSchema.extend({
  actions: z.array(z.enum(['like', 'comment', 'follow', 'repost', 'save', 'share'])).max(6).default([]),
}).strict();

const GeoTargetingRequirementSchema = EvidenceRequirementSchema.extend({
  minimum_share_percent: z.number().min(0).max(100).nullable().default(null),
}).strict();

function emptyRequirement(status = 'unknown') {
  return { status, minimum_duration_days: null, evidence_text: '' };
}

export function emptyCampaignAccountRequirements(status = 'unknown') {
  return {
    bio_link: { ...emptyRequirement(status), target_url: null },
    dedicated_account: emptyRequirement(status),
    username_change: emptyRequirement(status),
    profile_photo_change: emptyRequirement(status),
    warmup: emptyRequirement(status),
    engagement_actions: { ...emptyRequirement(status), actions: [] },
    audience_geo_targeting: { ...emptyRequirement(status), minimum_share_percent: null },
  };
}

export const CampaignAccountRequirementsSchema = z.object({
  bio_link: BioLinkRequirementSchema,
  dedicated_account: EvidenceRequirementSchema,
  username_change: EvidenceRequirementSchema,
  profile_photo_change: EvidenceRequirementSchema,
  warmup: EvidenceRequirementSchema,
  engagement_actions: EngagementRequirementSchema,
  audience_geo_targeting: GeoTargetingRequirementSchema,
}).strict().superRefine((requirements, context) => {
  for (const key of ACCOUNT_REQUIREMENT_KEYS) {
    const requirement = requirements[key];
    if (['unknown', 'not_stated'].includes(requirement.status)) continue;
    if (!requirement.evidence_url) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A stated account requirement needs an evidence URL.',
        path: [key, 'evidence_url'],
      });
    }
    if (!requirement.evidence_text) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A stated account requirement needs evidence text.',
        path: [key, 'evidence_text'],
      });
    }
  }
}).default(emptyCampaignAccountRequirements());

const DispositionSchema = z.enum(['allow', 'review', 'reject']);

export const AccountRequirementsPolicySchema = z.object({
  bio_link: DispositionSchema,
  dedicated_account: DispositionSchema,
  username_change: DispositionSchema,
  profile_photo_change: DispositionSchema,
  warmup: z.literal('reject'),
  engagement_actions: z.literal('reject'),
  audience_geo_targeting: DispositionSchema,
}).strict();

function normalizedText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[‘’]/gu, "'")
    .replace(/[‐‑‒–—−]/gu, '-')
    .replace(/\bdon't\b/giu, 'do not')
    .replace(/\bdoesn't\b/giu, 'does not')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizedUrl(value) {
  const text = normalizedText(value);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeRequirement(value = {}, extra = {}) {
  const evidenceUrl = normalizedUrl(value.evidence_url);
  return {
    status: normalizedText(value.status || 'unknown').toLowerCase(),
    minimum_duration_days: value.minimum_duration_days ?? null,
    ...(evidenceUrl ? { evidence_url: evidenceUrl } : {}),
    evidence_text: normalizedText(value.evidence_text),
    ...extra,
  };
}

export function normalizeCampaignAccountRequirements(value = {}) {
  return CampaignAccountRequirementsSchema.parse({
    bio_link: normalizeRequirement(value.bio_link, {
      target_url: normalizedUrl(value.bio_link?.target_url) || null,
    }),
    dedicated_account: normalizeRequirement(value.dedicated_account),
    username_change: normalizeRequirement(value.username_change),
    profile_photo_change: normalizeRequirement(value.profile_photo_change),
    warmup: normalizeRequirement(value.warmup),
    engagement_actions: normalizeRequirement(value.engagement_actions, {
      actions: [...new Set(value.engagement_actions?.actions || [])].sort(),
    }),
    audience_geo_targeting: normalizeRequirement(value.audience_geo_targeting, {
      minimum_share_percent: value.audience_geo_targeting?.minimum_share_percent ?? null,
    }),
  });
}

function evidenceFragments(snapshot) {
  return [
    { source_url: String(snapshot?.url || ''), body: String(snapshot?.body || '') },
    ...(snapshot?.evidenceSections || []).map((section) => ({
      source_url: String(section?.source_url || ''),
      body: String(section?.body || ''),
    })),
  ].filter((fragment) => fragment.body.trim());
}

function evidenceLines(snapshot) {
  const lines = [];
  for (const fragment of evidenceFragments(snapshot)) {
    for (const rawLine of fragment.body.split(/\r?\n+/gu)) {
      const line = normalizedText(rawLine);
      if (!line) continue;
      const sentences = line.split(/(?<=[.!?])\s+/gu).map(normalizedText).filter(Boolean);
      for (const text of sentences.length > 0 ? sentences : [line]) {
        lines.push({ source_url: fragment.source_url, text: text.slice(0, 1000), index: lines.length });
      }
    }
  }
  return lines;
}

const REQUIREMENT_PATTERNS = {
  bio_link: [
    /\b(?:add|put|place|keep|set|include|point)[^\n]{0,160}\b(?:link|website)[^\n]{0,100}\b(?:bio|profile)\b/iu,
    /\b(?:your|the\s+posting\s+account(?:'s)?|the\s+account(?:'s)?)\s+(?:bio|profile)\b[^\n]{0,100}\b(?:must|needs?\s+to|required|mandatory)[^\n]{0,100}\b(?:include|contain|have|show|link|website)\b/iu,
    /\b(?:use|set)[^\n]{0,120}\b(?:link|website)\b[^\n]{0,50}\bas\s+(?:your|the\s+account(?:'s)?)\s+(?:bio|profile)(?:\s+link)?\b/iu,
    /\bno\s+(?:clickable\s+)?link\s+in\s+(?:the\s+|your\s+)?bio\b[^\n]{0,120}\b(?:not\s+approved|reject|unpaid)\b/iu,
  ],
  dedicated_account: [
    /\bdedicated\s+accounts?\s+only\b/iu,
    /\b(?:create|make|use|post\s+from)\s+(?:a\s+)?new[^.!?\n]{0,80}\baccount\b/iu,
    /\baccount\b[^.!?\n]{0,80}\b(?:created|made)\b[^.!?\n]{0,80}\b(?:just|only|specifically)\s+for\b/iu,
    /\buse\s+(?:an?\s+)?[^.!?\n]{0,80}\b(?:niche\s+page|page\s+dedicated\s+to)\b/iu,
  ],
  username_change: [
    /\b(?:choose|pick|set|change|update)\s+(?:your|the\s+account(?:'s)?|the\s+profile(?:'s)?|the\s+posting)?[^.!?\n]{0,40}\b(?:username|handle)\b/iu,
    /\b(?:your|account|profile|posting)\s+(?:username|handle)\b[^.!?\n]{0,80}\b(?:must|required|mandatory)\b/iu,
    /\buse\b[^.!?\n]{0,60}\bas\s+(?:your|the\s+account(?:'s)?|the\s+profile(?:'s)?)\s+(?:username|handle)\b/iu,
  ],
  profile_photo_change: [
    /\b(?:choose|pick|set|change|update|add)[^.!?\n]{0,80}\b(?:avatar|profile\s+(?:picture|photo|image))\b/iu,
    /\b(?:avatar|profile\s+(?:picture|photo|image))\b[^.!?\n]{0,80}\b(?:must|required|mandatory)\b/iu,
  ],
  warmup: [
    /\baccount\s+warm[ -]?up\b/iu,
    /\bwarm[ -]?up\s+(?:guide|your|the|a|an)?\s*account\b/iu,
    /\b\d+[- ]day\s+(?:account\s+)?warm[ -]?up\b/iu,
  ],
  engagement_actions: [
    /(?:^|\b)(?:like|comment(?:\s+on)?|follow|repost|favorite|save|share)\s+(?:about\s+|at\s+least\s+|around\s+|approximately\s+)?\d+[^.!?\n]{0,50}\b(?:videos?|posts?|accounts?|pages?|creators?|profiles?|clips?|reels?)\b/iu,
    /\bleave\s+(?:about\s+|at\s+least\s+|around\s+|approximately\s+)?\d+\s+comments?\b/iu,
    /\b(?:like|comment\s+on|follow|repost|favorite|save|share)\s+(?:some|relevant|niche|similar|gaming|gta)[^.!?\n]{0,60}\b(?:videos?|posts?|accounts?|pages?|content)\b/iu,
  ],
  audience_geo_targeting: [
    /\b(?:at\s+least|minimum)\s+\d+(?:\.\d+)?%[^.!?\n]{0,180}(?:t(?:ier)?\s*1|countries?|markets?)\b/iu,
    /\b(?:t(?:ier)?\s*1|priority\s+markets?|target\s+countries?)[^.!?\n]{0,120}\b(?:audience|views?|required|must|target)\b/iu,
    /\b(?:audience|views?)[^.!?\n]{0,120}\b(?:must|required)[^.!?\n]{0,80}\b(?:country|countries|market|t(?:ier)?\s*1)\b/iu,
  ],
};

const OPTIONAL_PATTERN = /\b(?:optional|not\s+required|not\s+necessary|do(?:es)?\s+not\s+(?:have|need)\s+to|do(?:es)n't\s+(?:have|need)\s+to)\b/iu;
const PROHIBITED_PATTERN = /\b(?:must\s+not|do(?:es)?\s+not|do(?:es)n't|never|prohibited|forbidden)\b/iu;
const CONTEXTUAL_OPTIONAL_PATTERN = /\b(?:this(?:\s+(?:step|requirement|action))?|it)\s+(?:is\s+)?(?:optional|not\s+required|not\s+necessary)\b/iu;
const NON_MUTATING_BIO_CONTEXT = /\b(?:caption|on[- ]screen|overlay|script|spoken|say|write|words?|text|hook|cta)\b[^.!?\n]{0,100}\blink\s+in\s+(?:the\s+|your\s+)?bio\b/iu;

function requirementStatus(text, context = '') {
  if (OPTIONAL_PATTERN.test(text)) return 'optional';
  if (PROHIBITED_PATTERN.test(text)) return 'prohibited';
  if (CONTEXTUAL_OPTIONAL_PATTERN.test(context)) return 'optional';
  return 'required';
}

function durationDays(text) {
  const days = /\b(\d{1,4})[- ]days?\b|\b(?:at\s+least|minimum(?:\s+of)?)\s+(\d{1,4})\s+days?\b/iu.exec(text);
  if (days) return Number(days[1] || days[2]);
  const weeks = /\b(\d{1,3}|one|two|three|four)[- ]weeks?\b/iu.exec(text);
  if (weeks) {
    const wordNumber = { one: 1, two: 2, three: 3, four: 4 };
    return (Number(weeks[1]) || wordNumber[weeks[1].toLowerCase()]) * 7;
  }
  const hours = /\b(\d{1,4})[- ]hours?\b/iu.exec(text);
  return hours ? Math.ceil(Number(hours[1]) / 24) : null;
}

function httpsUrl(text) {
  const match = /https:\/\/[^\s<>()"']+/iu.exec(text);
  return normalizedUrl(match?.[0]) || null;
}

function matchingEvidence(lines, key) {
  return lines.filter((line) => (
    REQUIREMENT_PATTERNS[key].some((pattern) => pattern.test(line.text))
      && !(key === 'bio_link' && NON_MUTATING_BIO_CONTEXT.test(line.text))
  ));
}

function contextualEvidence(lines, selected) {
  if (!selected) return '';
  return lines
    .filter((line) => line.source_url === selected.source_url && Math.abs(line.index - selected.index) <= 1)
    .map((line) => line.text)
    .join(' ')
    .slice(0, 1000);
}

function groundedRequirement(lines, key) {
  const matches = matchingEvidence(lines, key);
  if (matches.length === 0) return emptyRequirement('not_stated');
  const classified = matches.map((line) => ({
    line,
    context: contextualEvidence(lines, line),
    status: requirementStatus(line.text, contextualEvidence(lines, line)),
  }));
  const statuses = [...new Set(classified.map((item) => item.status))];
  const selectedStatus = statuses.length > 1 ? 'conflicting' : statuses[0];
  const selected = classified.find((item) => item.status === statuses[0]) || classified[0];
  const evidenceText = selectedStatus === 'conflicting'
    ? matches.slice(0, 3).map((line) => line.text).join(' ').slice(0, 1000)
    : selected.context;
  return {
    status: selectedStatus,
    minimum_duration_days: durationDays(evidenceText),
    ...(normalizedUrl(selected.line.source_url)
      ? { evidence_url: normalizedUrl(selected.line.source_url) }
      : {}),
    evidence_text: evidenceText,
  };
}

export function detectCampaignAccountRequirements(snapshot) {
  if (snapshot?.linkedEvidence?.status !== 'complete') {
    return emptyCampaignAccountRequirements('unknown');
  }
  const lines = evidenceLines(snapshot);
  const result = emptyCampaignAccountRequirements('not_stated');
  for (const key of ACCOUNT_REQUIREMENT_KEYS) {
    result[key] = { ...result[key], ...groundedRequirement(lines, key) };
  }
  result.bio_link.target_url = result.bio_link.status === 'required'
    ? httpsUrl(result.bio_link.evidence_text) || null
    : null;
  const engagementText = matchingEvidence(lines, 'engagement_actions')
    .filter((line) => requirementStatus(line.text) === 'required')
    .map((line) => line.text)
    .concat(result.warmup.status === 'required'
      ? lines.filter((line) => (
        normalizedUrl(line.source_url) === result.warmup.evidence_url
          && /^(?:[-*]\s*)?\d+\s+(?:likes?|comments?|follows?|reposts?|saves?|shares?)\b/iu.test(line.text)
      )).map((line) => line.text)
      : [])
    .join(' ');
  result.engagement_actions.actions = [
    ['like', /\blikes?\b/iu],
    ['comment', /\bcomments?\b/iu],
    ['follow', /\bfollows?\b/iu],
    ['repost', /\breposts?\b/iu],
    ['save', /\b(?:saves?|favorite)\b/iu],
    ['share', /\bshares?\b/iu],
  ].filter(([, pattern]) => pattern.test(engagementText)).map(([action]) => action);
  const geoText = matchingEvidence(lines, 'audience_geo_targeting')
    .filter((line) => requirementStatus(line.text) === 'required')
    .map((line) => line.text).join(' ');
  const percentage = /\b(\d+(?:\.\d+)?)%/u.exec(geoText);
  result.audience_geo_targeting.minimum_share_percent = percentage ? Number(percentage[1]) : null;
  return normalizeCampaignAccountRequirements(result);
}

export function accountRequirementsWereAssessed(requirements) {
  try {
    const normalized = normalizeCampaignAccountRequirements(requirements);
    return ACCOUNT_REQUIREMENT_KEYS.every((key) => normalized[key].status !== 'unknown');
  } catch {
    return false;
  }
}

export function accountRequirementsAreLegacyUnknown(requirements) {
  return ACCOUNT_REQUIREMENT_KEYS.every((key) => requirements?.[key]?.status === 'unknown');
}

export function evaluateAccountRequirementsPolicy(requirements, policy) {
  if (!accountRequirementsWereAssessed(requirements)) {
    return { blockers: [], review: ['account_requirements_not_assessed'], warnings: [], score_adjustment: -20 };
  }
  const blockers = [];
  const review = [];
  const warnings = [];
  for (const key of ACCOUNT_REQUIREMENT_KEYS) {
    const requirement = requirements[key];
    if (requirement.status === 'conflicting') {
      if (policy[key] === 'reject') blockers.push(`account_requirement_conflicting_rejected:${key}`);
      else review.push(`account_requirement_conflicting:${key}`);
      continue;
    }
    if (requirement.status !== 'required') continue;
    const disposition = policy[key];
    if (disposition === 'reject') blockers.push(`account_requirement_rejected:${key}`);
    if (disposition === 'review') review.push(`account_requirement_review:${key}`);
    if (disposition === 'allow') warnings.push(`account_requirement_allowed:${key}`);
    if (disposition !== 'reject' && requirement.minimum_duration_days === null) {
      review.push(`account_requirement_duration_unknown:${key}`);
    }
  }
  return {
    blockers,
    review,
    warnings,
    score_adjustment: -Math.min(30, review.length * 8 + warnings.length * 2),
  };
}

export function formatAccountRequirements(requirements) {
  const labels = {
    bio_link: 'Bio link', dedicated_account: 'Dedicated account', username_change: 'Username change',
    profile_photo_change: 'Profile photo change', warmup: 'Account warm-up',
    engagement_actions: 'Likes/comments/follows', audience_geo_targeting: 'Audience geo-targeting',
  };
  return ACCOUNT_REQUIREMENT_KEYS
    .filter((key) => requirements[key].status !== 'not_stated')
    .map((key) => {
      const requirement = requirements[key];
      const duration = requirement.minimum_duration_days === null
        ? (['required', 'conflicting'].includes(requirement.status) ? '; duration unknown' : '')
        : `; minimum ${requirement.minimum_duration_days} days`;
      return `${labels[key]}: ${requirement.status}${duration}${requirement.evidence_url ? `; evidence ${requirement.evidence_url}` : ''}`;
    });
}
