import { conceptTokens, tokenMatches } from './analyzer.mjs';
import { ResearchRecommendationSchema } from './schemas.mjs';

export class ResearchRecommendationQualityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ResearchRecommendationQualityError';
  }
}

const identifier = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' };
const isoDateTime = { type: 'string', format: 'date-time' };
const confidence = { type: 'integer', minimum: 20, maximum: 60 };
const nonEmptyString = { type: 'string', minLength: 1 };

function strictObject(properties) {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const assetSchema = strictObject({
  asset_key: identifier,
  name: nonEmptyString,
  kind: nonEmptyString,
  description: nonEmptyString,
  prompt_notes: { type: 'array', items: nonEmptyString },
});

const opportunitySchema = strictObject({
  schema_version: { type: 'string', const: '1.0' },
  opportunity_id: nonEmptyString,
  status: { type: 'string', const: 'validated' },
  title: nonEmptyString,
  category: nonEmptyString,
  product_type: nonEmptyString,
  theme: nonEmptyString,
  target_audience: { type: 'array', minItems: 1, items: nonEmptyString },
  observed_at: isoDateTime,
  expires_at: isoDateTime,
  signals: strictObject({
    trend_direction: { type: 'string', enum: ['rising', 'stable', 'falling'] },
    demand: { type: 'string', enum: ['medium', 'low'] },
    competition: { type: 'string', enum: ['low', 'medium', 'high', 'saturated'] },
    cross_marketplace_evidence: { type: 'string', const: 'weak' },
    confidence,
  }),
  generation: strictObject({
    medium: { type: 'string', const: 'pixel art' },
    perspective: nonEmptyString,
    width: { type: 'integer', minimum: 32, maximum: 4096 },
    height: { type: 'integer', minimum: 32, maximum: 4096 },
    source_width: { type: 'integer', minimum: 64, maximum: 4096 },
    source_height: { type: 'integer', minimum: 64, maximum: 4096 },
    max_palette_colors: { type: 'integer', minimum: 4, maximum: 256 },
    palette: {
      type: 'array',
      // A 2-color black+white palette is a research-adapter smell: it
      // tells the image model it may only use those two colors, so any
      // sprite comes out as monochrome noise. Require at least 4 so
      // the pack has room for a subject color, an accent, plus the
      // light/dark anchors a legible silhouette needs.
      minItems: 4,
      maxItems: 256,
      items: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    },
    outline: nonEmptyString,
    lighting: nonEmptyString,
    background: { type: 'string', const: 'transparent' },
    chroma_key: { type: 'string', const: '#ff00ff' },
    assets: { type: 'array', minItems: 1, maxItems: 100, items: assetSchema },
  }),
  commercial: strictObject({
    base_price: strictObject({
      amount: { type: 'number', minimum: 0 },
      currency: { type: 'string', const: 'EUR' },
    }),
    marketplace_candidates: {
      type: 'array',
      minItems: 1,
      maxItems: 1,
      items: { type: 'string', const: 'itch.io' },
    },
  }),
  risk: strictObject({
    ip_risk: { type: 'string', const: 'low' },
    prohibited_references: { type: 'array', items: nonEmptyString },
    notes: { type: 'array', items: nonEmptyString },
  }),
  evidence: {
    type: 'array',
    minItems: 2,
    maxItems: 30,
    items: strictObject({
      label: nonEmptyString,
      source: { type: 'string', format: 'uri' },
      observed_at: isoDateTime,
    }),
  },
});

const researchRecommendationJsonSchema = strictObject({
  schema_version: { type: 'string', const: '1.0' },
  recommendation_id: { ...identifier, maxLength: 48 },
  action: { type: 'string', enum: ['new_product', 'extend_existing_product'] },
  existing_product_slug: { anyOf: [identifier, { type: 'null' }] },
  title: { type: 'string', minLength: 1, maxLength: 120 },
  summary: { type: 'string', minLength: 1, maxLength: 1000 },
  rationale: { type: 'array', minItems: 1, maxItems: 8, items: nonEmptyString },
  confidence,
  evidence_ids: {
    type: 'array',
    minItems: 2,
    maxItems: 30,
    items: { type: 'string', format: 'uuid' },
  },
  opportunity: opportunitySchema,
});

export function buildResearchRecommendationJsonSchema(report, existingProducts = []) {
  const evidence = report.evidence || [];
  const observationIds = [...new Set(evidence.map((item) => item.observation_id))];
  const listingUrls = [...new Set(evidence.map((item) => item.listing_url))];
  const observedTimes = [...new Set(evidence.map((item) => item.observed_at))];
  if (!observationIds.length || !listingUrls.length || !observedTimes.length) {
    throw new Error('Research recommendation schema requires supplied evidence identifiers, URLs, and timestamps.');
  }
  const latestObservedAt = [...observedTimes]
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  const expiresAt = new Date(Date.parse(latestObservedAt) + (30 * 24 * 60 * 60 * 1000)).toISOString();
  const dynamicOpportunity = {
    ...opportunitySchema,
    properties: {
      ...opportunitySchema.properties,
      observed_at: { type: 'string', const: latestObservedAt },
      expires_at: { type: 'string', const: expiresAt },
      evidence: {
        ...opportunitySchema.properties.evidence,
        items: strictObject({
          label: nonEmptyString,
          source: { type: 'string', enum: listingUrls },
          observed_at: { type: 'string', enum: observedTimes },
        }),
      },
    },
  };
  const existingSlugs = [...new Set(existingProducts.map((item) => item.slug).filter(Boolean))];
  return {
    ...researchRecommendationJsonSchema,
    properties: {
      ...researchRecommendationJsonSchema.properties,
      existing_product_slug: existingSlugs.length
        ? { anyOf: [{ type: 'string', enum: existingSlugs }, { type: 'null' }] }
        : { type: 'null' },
      evidence_ids: {
        ...researchRecommendationJsonSchema.properties.evidence_ids,
        uniqueItems: true,
        items: { type: 'string', enum: observationIds },
      },
      opportunity: dynamicOpportunity,
    },
  };
}

function assertLocalEndpoint(value) {
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
    throw new Error('Research recommendations must use the local Ollama endpoint.');
  }
  return url;
}

// itch.io renders prices in whatever currency the viewer's locale has
// resolved, so research observations can mix USD, EUR, GBP, JPY, CAD,
// and AUD rows. Benchmarking against raw numeric values would treat
// "$4.99" and "EUR 4.99" as equivalent, which they are not. Detect the
// currency explicitly so computeEvidencePricingBenchmark can normalise
// each sample to EUR before taking the median. "$" and "A$"/"C$" are
// distinguished by the prefix so plain "$" defaults to USD instead of
// collapsing into "unknown".
// CAD/AUD must be tested before USD so "C$6" and "A$7" are not swallowed
// by the plain "$" alternative in the USD pattern. Pure currency symbols
// may be followed immediately by a digit ($4.99, €4.99) so no right
// word-boundary; the code alternatives use \b to prevent "EURO" being
// matched as EUR.
const CURRENCY_PATTERNS = Object.freeze([
  { currency: 'CAD', pattern: /(?:^|[^A-Z])(?:CAD\b|CA\$|C\$)/iu },
  { currency: 'AUD', pattern: /(?:^|[^A-Z])(?:AUD\b|AU\$|A\$)/iu },
  { currency: 'EUR', pattern: /\bEUR\b|€|\beuros?\b/iu },
  { currency: 'GBP', pattern: /\bGBP\b|£|\bpounds?\b/iu },
  { currency: 'JPY', pattern: /\bJPY\b|¥|\byen\b/iu },
  { currency: 'USD', pattern: /\bUSD\b|\$|\bdollars?\b/iu },
]);

// Static reference rates: approximate EUR per 1 unit of each currency.
// Precision does not matter for benchmarking inside a [0.5x, 1.5x] band
// but currencies would still collapse without some normalisation. Tune
// if the mix of observed marketplaces changes meaningfully.
const FX_TO_EUR = Object.freeze({ EUR: 1, USD: 0.90, GBP: 1.15, JPY: 0.0065, CAD: 0.65, AUD: 0.60 });

export function detectEvidencePriceCurrency(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  for (const { currency, pattern } of CURRENCY_PATTERNS) {
    if (pattern.test(text)) return currency;
  }
  return null;
}

export function parseEvidencePrice(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (/\b(?:free|name your own price|pay what you want|pwyw)\b/iu.test(text)) return null;
  const numbers = text.replace(/[^0-9.,]/gu, ' ').split(/\s+/u).filter(Boolean);
  if (!numbers.length) return null;
  const first = numbers[0].replace(/,/gu, '.');
  const amount = Number(first);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currency = detectEvidencePriceCurrency(text);
  if (!currency) return null;
  return { amount, currency };
}

export function parseEvidencePriceAmount(value) {
  const parsed = parseEvidencePrice(value);
  return parsed ? parsed.amount : null;
}

export function normaliseEvidencePriceToEur(amount, currency) {
  const rate = FX_TO_EUR[currency];
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(rate) || rate <= 0) return null;
  return amount * rate;
}

// Infer a competitor pack's asset count from its listing title/summary.
// Looks for the largest plausible count (2-500) that is not a year or a
// dimension-looking token. Returns null when no credible number is present.
export function inferEvidencePackSize(label, summary = '') {
  const text = `${String(label || '')} ${String(summary || '')}`;
  const candidates = [];
  for (const match of text.matchAll(/\b(\d{1,4})\b/giu)) {
    const value = Number(match[1]);
    if (!Number.isInteger(value) || value < 2 || value > 500) continue;
    // Skip values that look like a year (19xx/20xx).
    if (value >= 1900 && value <= 2100) continue;
    // Skip values that are part of a dimension token like "32x32" or "512x512".
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 3);
    const before = text.slice(Math.max(0, match.index - 3), match.index);
    if (/^\s*[x×]\s*\d/iu.test(after) || /\d\s*[x×]\s*$/iu.test(before)) continue;
    candidates.push(value);
  }
  if (!candidates.length) return null;
  return Math.max(...candidates);
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function computeEvidencePricingBenchmark(citedRows) {
  const samples = [];
  for (const row of citedRows || []) {
    const parsed = parseEvidencePrice(row?.price_text);
    if (!parsed) continue;
    const eurAmount = normaliseEvidencePriceToEur(parsed.amount, parsed.currency);
    if (eurAmount === null) continue;
    const packSize = inferEvidencePackSize(row?.title, row?.summary);
    if (packSize === null) continue;
    samples.push({
      perAsset: eurAmount / packSize,
      amountEur: eurAmount,
      amount: parsed.amount,
      currency: parsed.currency,
      packSize,
      title: row?.title || '',
    });
  }
  if (samples.length < 2) return { benchmarkable: false, sampleCount: samples.length, samples };
  const medianPerAsset = median(samples.map((sample) => sample.perAsset));
  const currencies = [...new Set(samples.map((sample) => sample.currency))];
  return { benchmarkable: true, sampleCount: samples.length, medianPerAsset, currencies, samples };
}

const PRICING_BENCHMARK_LOWER = 0.5;
const PRICING_BENCHMARK_UPPER = 1.5;
const MINIMUM_NEW_PACK_ASSETS = 6;
const MINIMUM_PALETTE_COLORS = 4;
// A palette entirely (or mostly) made of pure saturated RGB/CMY primaries —
// the eight corners of the color cube minus pure black/white — is the LLM
// defaulting to a rainbow placeholder instead of picking theme-appropriate
// hues. The 16x16 fantasy pack shipped with #FF0000/#00FF00/#0000FF/
// #FFFF00/#FF00FF/#00FFFF, which produced reddish backgrounds (chroma key
// detection drifted away from #FF00FF) and 3-color items unfit to sell.
const MAX_SATURATED_PRIMARIES = 2;
// Matches "#FFF", "#FFFFFF", "#FFFFFFFF", "FFFFFF" etc. The adapter uses
// this to reject outline/lighting fields where Ollama dropped a hex code
// instead of describing the aesthetic in prose.
const HEX_ONLY_PATTERN = /^\s*#?[0-9a-fA-F]{3,8}\s*$/u;

function isPureSaturatedPrimary(hex) {
  const match = /^#?([0-9a-fA-F]{6})$/u.exec(String(hex || '').trim());
  if (!match) return false;
  const r = parseInt(match[1].slice(0, 2), 16);
  const g = parseInt(match[1].slice(2, 4), 16);
  const b = parseInt(match[1].slice(4, 6), 16);
  if (![r, g, b].every((channel) => channel === 0 || channel === 255)) return false;
  // Exclude pure black and pure white: both appear in many legitimate
  // palettes as anchor colors and are not by themselves a smell.
  return !(r === g && g === b);
}

function assertProposedPriceAgainstBenchmark(recommendation, citedRows) {
  const benchmark = computeEvidencePricingBenchmark(citedRows);
  if (!benchmark.benchmarkable) return;
  const assetCount = recommendation.opportunity.generation.assets.length;
  const proposed = recommendation.opportunity.commercial.base_price.amount;
  if (!assetCount || !Number.isFinite(proposed) || proposed <= 0) return;
  const proposedPerAsset = proposed / assetCount;
  const lower = benchmark.medianPerAsset * PRICING_BENCHMARK_LOWER;
  const upper = benchmark.medianPerAsset * PRICING_BENCHMARK_UPPER;
  if (proposedPerAsset < lower || proposedPerAsset > upper) {
    const fmt = (value) => Number(value).toFixed(2);
    const currencyNote = Array.isArray(benchmark.currencies) && benchmark.currencies.length
      ? ` (mixed from ${benchmark.currencies.join('/')}, normalised to EUR via static FX)`
      : '';
    throw new Error(
      `Proposed price EUR ${fmt(proposed)} across ${assetCount} asset${assetCount === 1 ? '' : 's'} `
      + `is EUR ${fmt(proposedPerAsset)}/asset, outside the [${fmt(lower)}, ${fmt(upper)}] EUR/asset `
      + `band set by ${benchmark.sampleCount} benchmarkable cited listings `
      + `(median EUR ${fmt(benchmark.medianPerAsset)}/asset${currencyNote}).`,
    );
  }
}

function extractJson(value) {
  const text = String(value || '').trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  return JSON.parse(text);
}

function validateRecommendation(content, options) {
  const parsed = extractJson(content);
  if (parsed?.action === 'new_product') parsed.existing_product_slug = null;
  // Stamp origin: research on the opportunity so the engine's
  // validator skips the minimum_confidence floor downstream. The
  // operator's Discord Approve click is the real gate for this path,
  // and the research adapter deliberately caps confidence at 60.
  if (parsed?.opportunity && typeof parsed.opportunity === 'object') {
    parsed.opportunity.origin = 'research';
  }
  const suppliedById = new Map(options.report.evidence.map((item) => [item.observation_id, item]));
  if (Array.isArray(parsed?.evidence_ids) && parsed?.opportunity) {
    const citedRows = parsed.evidence_ids.map((id) => suppliedById.get(id));
    if (citedRows.every(Boolean)) {
      parsed.opportunity.evidence = citedRows.map((item) => ({
        label: `${item.view_id} rank ${item.current_rank}: ${item.title}`,
        source: item.listing_url,
        observed_at: item.observed_at,
      }));
    }
  }
  const recommendation = ResearchRecommendationSchema.parse(parsed);
  const existingSlugs = new Set((options.existingProducts || []).map((item) => item.slug));
  if (recommendation.action === 'extend_existing_product'
    && !existingSlugs.has(recommendation.existing_product_slug)) {
    throw new Error('An extension recommendation must target a product in the canonical catalog.');
  }
  if (!recommendation.evidence_ids.every((id) => suppliedById.has(id))) {
    throw new Error('The local model cited evidence that was not supplied by the research adapter.');
  }
  if (new Set(recommendation.evidence_ids).size < 2) {
    throw new Error('A recommendation requires at least two distinct cited observations.');
  }
  const citedRows = recommendation.evidence_ids.map((id) => suppliedById.get(id));
  if (new Set(citedRows.map((item) => item.creator).filter(Boolean)).size < 2) {
    throw new Error('A recommendation requires evidence from at least two distinct creators.');
  }
  const opportunityConcepts = conceptTokens([
    recommendation.title,
    recommendation.opportunity.title,
    recommendation.opportunity.theme,
    recommendation.opportunity.product_type,
  ].join(' '));
  // Reject new_product proposals whose concept already matches a shipped
  // product. The 16x16 fantasy icons cluster kept firing nightly after
  // orion-001 was approved, and the LLM happily re-proposed the same
  // pack because the schema's existing_products hint is a suggestion,
  // not a constraint. Two or more shared concept tokens means we are
  // looking at essentially the same pack again; propose a differentiated
  // concept or extend the existing one.
  if (recommendation.action === 'new_product' && (options.existingProducts || []).length) {
    const recTokenSet = new Set(opportunityConcepts);
    for (const product of options.existingProducts) {
      const productTokens = conceptTokens([
        product.title || '',
        product.theme || '',
        product.product_type || '',
        (product.slug || '').replace(/-/gu, ' '),
      ].join(' '));
      let overlap = 0;
      for (const token of productTokens) {
        if (recTokenSet.has(token) || [...recTokenSet].some((other) => tokenMatches(token, other))) {
          overlap += 1;
        }
      }
      if (overlap >= 2) {
        throw new Error(
          `A product matching this concept already exists in the archive (slug: ${product.slug}); `
          + `${overlap} shared concept tokens with the proposed recommendation. `
          + 'Propose a differentiated concept, or set action to extend_existing_product with that slug.',
        );
      }
    }
  }
  // When the analyzer picked the evidence cluster around a specific
  // concept word, require the recommendation to actually name that
  // concept. Without this the per-listing check below can be satisfied
  // by scattered incidental tokens, and the recommendation drifts off
  // the cluster the analyzer identified. Checked first because its
  // error message is more actionable than the generic per-listing one.
  const clusterConcept = options.evidenceCluster?.concept;
  if (clusterConcept) {
    const clusterMatches = opportunityConcepts.some((word) => tokenMatches(word, clusterConcept));
    if (!clusterMatches) {
      throw new Error(`The recommendation must name the evidence cluster concept "${clusterConcept}" in its title, theme, or product_type.`);
    }
  }
  const conceptMatches = citedRows.filter((item) => {
    const listingConcepts = conceptTokens(item.title);
    return opportunityConcepts.some((word) => listingConcepts.some((other) => tokenMatches(word, other)));
  });
  if (conceptMatches.length < 2) {
    throw new Error('At least two cited listing titles must support a specific theme or product-type term in the recommendation.');
  }
  const citedEvidence = new Set(citedRows.map((item) => `${item.listing_url}|${item.observed_at}`));
  if (!recommendation.opportunity.evidence.every((item) => citedEvidence.has(`${item.source}|${item.observed_at}`))) {
    throw new Error('Opportunity evidence must be drawn from the recommendation citation set.');
  }
  if (recommendation.opportunity.evidence.length < 2) {
    throw new Error('An opportunity requires at least two evidence references.');
  }
  if (recommendation.opportunity.signals.cross_marketplace_evidence !== 'weak') {
    throw new Error('The first-source MVP cannot claim moderate or strong cross-marketplace evidence.');
  }
  if (!Number.isInteger(recommendation.confidence)
    || !Number.isInteger(recommendation.opportunity.signals.confidence)
    || recommendation.confidence < 20 || recommendation.confidence > 60
    || recommendation.opportunity.signals.confidence < 20
    || recommendation.opportunity.signals.confidence > 60) {
    throw new Error('Two-snapshot confidence must be an integer percentage from 20 through 60.');
  }
  const genericTitles = new Set([
    'original product opportunity',
    'pixel art asset',
    'pixel art asset pack',
    'new asset pack',
  ]);
  if (genericTitles.has(recommendation.title.trim().toLowerCase())
    || genericTitles.has(recommendation.opportunity.title.trim().toLowerCase())) {
    throw new Error('The recommendation must name a concrete product concept, not a placeholder title.');
  }
  const unsupportedClaims = /\b(?:sales|downloads|revenue|conversion rate|purchase count)\b/iu;
  if (unsupportedClaims.test([
    recommendation.summary,
    ...recommendation.rationale,
  ].join(' '))) {
    throw new Error('The recommendation claimed a marketplace metric unavailable to this source adapter.');
  }
  // Monochrome 2-color palettes (e.g. #000000 + #FFFFFF) constrain the
  // model to pure black-and-white output. The pipeline drops the palette
  // into the prompt as "Use a cohesive limited palette based on: ..."
  // so any sprite comes out as unusable pixel noise. Require at least
  // four hex colors — a subject hue, an accent, plus light/dark anchors —
  // so the pack can actually depict recognisable items.
  const paletteSize = new Set((recommendation.opportunity.generation.palette || [])
    .map((value) => String(value || '').toLowerCase())).size;
  if (paletteSize < MINIMUM_PALETTE_COLORS) {
    throw new Error(
      `Palette has ${paletteSize} unique color${paletteSize === 1 ? '' : 's'}; a pack needs at least `
      + `${MINIMUM_PALETTE_COLORS} so the image model can depict recognisable items. Add subject + accent + light/dark hues.`,
    );
  }
  // Reject palettes dominated by pure saturated RGB/CMY primaries. The LLM
  // emits them when it has no theme-appropriate colors in mind; the prompt
  // then instructs the image model to paint a fantasy sword from a rainbow,
  // which produces 3-color items on drifted chroma backgrounds.
  const saturatedPrimaries = (recommendation.opportunity.generation.palette || [])
    .filter(isPureSaturatedPrimary);
  if (saturatedPrimaries.length > MAX_SATURATED_PRIMARIES) {
    throw new Error(
      `Palette contains ${saturatedPrimaries.length} pure saturated primaries `
      + `(${saturatedPrimaries.join(', ')}); this is the LLM defaulting to a rainbow placeholder. `
      + `Choose theme-appropriate hues (e.g. steel/bronze/wood for fantasy weapons, pastel for cozy, `
      + `neon for arcade); avoid #FF0000/#00FF00/#0000FF/#FFFF00/#FF00FF/#00FFFF as placeholders.`,
    );
  }
  // Outline and lighting must describe the aesthetic in prose. The 16x16
  // fantasy pack regenerated with outline: "#FFFFFF" / lighting: "#AAAAAA",
  // which the engine dropped straight into the prompt as orphan hex codes
  // ("Perspective: 2D. #FFFFFF. #AAAAAA.") — gibberish to the image model.
  const outline = String(recommendation.opportunity.generation.outline || '').trim();
  const lighting = String(recommendation.opportunity.generation.lighting || '').trim();
  if (HEX_ONLY_PATTERN.test(outline)) {
    throw new Error(
      `Outline must describe the aesthetic in prose (e.g. "thin 1px dark outline"), not a hex code; got "${outline}".`,
    );
  }
  if (HEX_ONLY_PATTERN.test(lighting)) {
    throw new Error(
      `Lighting must describe the aesthetic in prose (e.g. "flat top-down lighting, no shadows"), not a hex code; got "${lighting}".`,
    );
  }
  // New-pack opportunities need enough assets to feel like a pack
  // worth buying. A 2-3 asset "pack" is weaker than any serious
  // competitor and tanks perceived value on the storefront. Extensions
  // of existing products are intentionally exempt because they already
  // ride on top of a parent pack.
  if (recommendation.action === 'new_product') {
    const assetCount = recommendation.opportunity.generation.assets.length;
    if (assetCount < MINIMUM_NEW_PACK_ASSETS) {
      throw new Error(
        `A new asset pack must contain at least ${MINIMUM_NEW_PACK_ASSETS} assets; this proposal lists ${assetCount}. `
        + `Buyers compare against established packs on the marketplace and pass over 2-3 asset bundles.`,
      );
    }
  }
  // Placeholder asset names like "Item 1", "Item Icon 2", "Asset 3",
  // "Sprite 1" give the image model nothing to anchor a recognizable
  // shape on, so the output reads as noise at 32x32. Force the
  // recommendation to name the actual object (e.g. "Red Health
  // Potion", "War Scythe") before approval.
  const placeholderNamePattern = /^(?:item|item icon|asset|sprite|icon|tile|sheet|element|graphic)\s*\d+$/iu;
  const placeholderAssets = (recommendation.opportunity.generation.assets || [])
    .filter((asset) => placeholderNamePattern.test(String(asset.name || '').trim()));
  if (placeholderAssets.length) {
    const sample = placeholderAssets.slice(0, 3).map((asset) => `"${asset.name}"`).join(', ');
    throw new Error(`Asset names must name the actual object, not a placeholder (${sample}). Rename them to the concrete item they depict.`);
  }
  const genericDescriptionPattern = /^(?:asset|sprite|icon|item|graphic|placeholder)\s*(?:\d+)?\.?$/iu;
  const vagueDescriptionAssets = (recommendation.opportunity.generation.assets || [])
    .filter((asset) => {
      const text = String(asset.description || '').trim();
      return !text || text.length < 10 || genericDescriptionPattern.test(text);
    });
  if (vagueDescriptionAssets.length) {
    const sample = vagueDescriptionAssets.slice(0, 3).map((asset) => `"${asset.name}"`).join(', ');
    throw new Error(`Every asset needs a concrete description of what the image shows (${sample}). Placeholder or near-empty descriptions give the model nothing to draw.`);
  }
  // When enough cited listings expose a parseable price and an inferable
  // pack size, reject a proposed EUR/asset that falls outside the band set
  // by their median. Prevents "EUR 4.99 for 3 scythes" when comparable
  // competitors are "EUR 4.99 for 20 scythes".
  assertProposedPriceAgainstBenchmark(recommendation, citedRows);
  return recommendation;
}

async function requestRecommendation(options, endpoint, messages) {
  const response = await (options.fetchImpl || fetch)(new URL('/api/chat', endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(options.model.timeout_ms),
    body: JSON.stringify({
      model: options.model.model,
      stream: false,
      format: buildResearchRecommendationJsonSchema(options.report, options.existingProducts || []),
      options: { temperature: 0 },
      messages,
    }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Local Ollama research request failed (${response.status}): ${body.slice(0, 300)}`);
  const envelope = JSON.parse(body);
  return String(envelope.message?.content || '');
}

export async function generateResearchRecommendation(options) {
  if (options.report.status !== 'eligible_for_local_analysis') {
    throw new Error('Local recommendation generation requires at least two comparable snapshots.');
  }
  const endpoint = assertLocalEndpoint(options.model.endpoint);
  const clusterConcept = options.evidenceCluster?.concept;
  const clusterDirective = clusterConcept
    ? `The evidence clusters around the concept "${clusterConcept}". The recommendation title, theme, or product_type must contain this exact word (or a direct variant such as "${clusterConcept}s" or "${clusterConcept}ing") so the product names the pattern you are citing.`
    : null;
  const systemLines = [
    'You are ORION research. Return one JSON recommendation only.',
    'Fill every field required by the provided response schema with concrete values.',
    'Name a specific original product; placeholder titles such as Original Product Opportunity are forbidden.',
    'Cite at least two coherent observations from at least two different creators.',
    'At least two cited listing titles must share a specific theme or product-type term with the recommendation.',
    'Generic words such as pixel, art, asset, pack, game, and RPG do not establish concept support.',
  ];
  if (clusterDirective) systemLines.push(clusterDirective);
  systemLines.push(
    'Rationales must use the exact titles, ranks, and rank changes in the cited evidence.',
    'Do not repeat the schema, required shape, or evidence report.',
    'Use only supplied evidence. Marketplace rank is a proxy, never a sales count.',
    'Do not claim sales, downloads, revenue, purchases, or conversion rates.',
    'Do not cite brands, copyrighted franchises, or facts absent from the evidence.',
    'Because this is one source and two snapshots, demand cannot be high and confidence must be an integer from 20 to 60.',
    `For a new product, the pack must contain at least ${MINIMUM_NEW_PACK_ASSETS} distinct assets; smaller bundles are not competitive on the marketplace.`,
    `The palette must list at least ${MINIMUM_PALETTE_COLORS} distinct hex colors (subject color + accent + light and dark anchors) so the image model can actually depict recognisable items.`,
    'Palette colors must fit the proposed theme: pick material tones (steel grey, bronze, oak brown, dark leather) for fantasy weapons; pastel hues for cozy items; saturated neon for arcade. Do not emit a rainbow of pure saturated primaries (#FF0000, #00FF00, #0000FF, #FFFF00, #FF00FF, #00FFFF) as a placeholder — the image model then produces unusable 3-color sprites.',
    'The outline and lighting fields must be prose that describes the aesthetic (e.g. outline: "thin 1px dark outline"; lighting: "flat top-down lighting, no shadows"). They must never be hex color codes — the engine drops those fields straight into the generation prompt and hex codes there are gibberish to the image model.',
    'If a product already in the supplied existing_products list matches the same concept as the evidence cluster, do not propose it again as a new_product. Either name a differentiated concept (different theme, different asset class) or set action to extend_existing_product with that product\'s exact slug.',
    'The opportunity field must conform to ORION ProductOpportunity schema_version 1.0 and status validated.',
    'Set generation medium to pixel art, background to transparent, and chroma_key to #ff00ff.',
    'Set currency to EUR, marketplace_candidates to ["itch.io"], cross_marketplace_evidence to weak, and ip_risk to low.',
    'Every recommendation evidence_id must be an observation_id supplied below.',
  );
  const messages = [
    { role: 'system', content: systemLines.join(' ') },
    {
      role: 'user',
      content: JSON.stringify({
        existing_products: options.existingProducts || [],
        evidence_report: options.report,
        ...(clusterConcept ? { evidence_cluster_concept: clusterConcept } : {}),
        decision_request: 'Recommend one concrete, original product opportunity supported by a pattern across the supplied observations.',
      }),
    },
  ];
  const firstContent = await requestRecommendation(options, endpoint, messages);
  try {
    return validateRecommendation(firstContent, options);
  } catch (firstError) {
    const repairMessages = [
      ...messages,
      { role: 'assistant', content: firstContent },
      {
        role: 'user',
        content: `Your recommendation failed ORION semantic validation: ${String(firstError.message || firstError).slice(0, 1200)} Correct the evidence and product concept, then return the complete JSON object again.`,
      },
    ];
    const repairedContent = await requestRecommendation(options, endpoint, repairMessages);
    try {
      return validateRecommendation(repairedContent, options);
    } catch (repairError) {
      throw new ResearchRecommendationQualityError(
        `Local research recommendation failed semantic validation after one repair attempt: ${repairError.message}`,
      );
    }
  }
}
