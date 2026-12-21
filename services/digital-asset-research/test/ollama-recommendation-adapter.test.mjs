import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildResearchRecommendationJsonSchema,
  computeEvidencePricingBenchmark,
  detectEvidencePriceCurrency,
  generateResearchRecommendation,
  inferEvidencePackSize,
  normaliseEvidencePriceToEur,
  parseEvidencePrice,
  parseEvidencePriceAmount,
} from '../src/ollama-recommendation-adapter.mjs';

const observationId = '11111111-1111-4111-8111-111111111111';
const secondObservationId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-10-17T15:00:00.000Z';
const listingUrl = 'https://maker.itch.io/pixel-effects';
const secondListingUrl = 'https://another-maker.itch.io/combat-effects';

function evidence() {
  return [
    {
      observation_id: observationId,
      view_id: 'top-sellers-pixel-art',
      current_rank: 3,
      title: 'Pixel Effects',
      listing_url: listingUrl,
      observed_at: observedAt,
      creator: 'Maker',
    },
    {
      observation_id: secondObservationId,
      view_id: 'top-sellers-pixel-art',
      current_rank: 7,
      title: 'Combat Effects',
      listing_url: secondListingUrl,
      observed_at: observedAt,
      creator: 'Another Maker',
    },
  ];
}

function recommendation() {
  return {
    schema_version: '1.0',
    recommendation_id: 'pixel-effects-opportunity',
    action: 'new_product',
    existing_product_slug: null,
    title: 'Pixel Effects Opportunity',
    summary: 'A compact original effects pack supported by the supplied listing evidence.',
    rationale: ['Two effects listings from different creators persisted across both snapshots.'],
    confidence: 55,
    evidence_ids: [observationId, secondObservationId],
    opportunity: {
      schema_version: '1.0',
      opportunity_id: 'OPPORTUNITY-RESEARCH-001',
      status: 'validated',
      title: 'Original Pixel Effects Pack',
      category: 'Pixel Art',
      product_type: 'effects pack',
      theme: 'original fantasy combat effects',
      target_audience: ['indie game developers'],
      observed_at: observedAt,
      expires_at: '2026-11-16T15:00:00.000Z',
      signals: {
        trend_direction: 'stable',
        demand: 'medium',
        competition: 'medium',
        cross_marketplace_evidence: 'weak',
        confidence: 55,
      },
      generation: {
        medium: 'pixel art',
        perspective: 'side view',
        width: 64,
        height: 64,
        source_width: 1024,
        source_height: 1024,
        max_palette_colors: 24,
        palette: ['#10131d', '#35d9ff', '#ff5c5c', '#f7f7f7'],
        outline: 'one-pixel dark outline',
        lighting: 'readable high-contrast glow',
        background: 'transparent',
        chroma_key: '#ff00ff',
        assets: [
          { asset_key: 'energy-impact', name: 'Energy Impact', kind: 'effect',
            description: 'An original animated energy impact burst.', prompt_notes: [] },
          { asset_key: 'plasma-slash', name: 'Plasma Slash', kind: 'effect',
            description: 'A horizontal plasma slash arc effect.', prompt_notes: [] },
          { asset_key: 'ion-ring', name: 'Ion Ring', kind: 'effect',
            description: 'An expanding ion ring shockwave.', prompt_notes: [] },
          { asset_key: 'thunder-strike', name: 'Thunder Strike', kind: 'effect',
            description: 'A vertical thunder strike bolt effect.', prompt_notes: [] },
          { asset_key: 'void-tear', name: 'Void Tear', kind: 'effect',
            description: 'A tear-shaped void rip opening effect.', prompt_notes: [] },
          { asset_key: 'nova-burst', name: 'Nova Burst', kind: 'effect',
            description: 'A radial nova burst with falloff rays.', prompt_notes: [] },
        ],
      },
      commercial: {
        base_price: { amount: 3.99, currency: 'EUR' },
        marketplace_candidates: ['itch.io'],
      },
      risk: { ip_risk: 'low', prohibited_references: [], notes: [] },
      evidence: [
        { label: 'Persisted ranked listing', source: listingUrl, observed_at: observedAt },
        { label: 'Second persisted ranked listing', source: secondListingUrl, observed_at: observedAt },
      ],
    },
  };
}

test('sends a strict JSON schema to Ollama instead of a prompt template', async () => {
  let requestBody;
  const result = await generateResearchRecommendation({
    report: {
      status: 'eligible_for_local_analysis',
      snapshot_count: 2,
      evidence: evidence(),
    },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), {
        status: 200,
      });
    },
  });

  assert.deepEqual(requestBody.format, buildResearchRecommendationJsonSchema({
    evidence: evidence(),
  }, []));
  assert.deepEqual(requestBody.format.properties.existing_product_slug, { type: 'null' });
  assert.deepEqual(requestBody.format.properties.evidence_ids.items.enum, [observationId, secondObservationId]);
  assert.deepEqual(
    requestBody.format.properties.opportunity.properties.evidence.items.properties.source.enum,
    [listingUrl, secondListingUrl],
  );
  assert.equal(requestBody.options.temperature, 0);
  assert.equal(requestBody.messages[1].content.includes('required_shape'), false);
  assert.equal(result.recommendation_id, 'pixel-effects-opportunity');
  assert.deepEqual(result.opportunity.evidence, [
    {
      label: 'top-sellers-pixel-art rank 3: Pixel Effects',
      source: listingUrl,
      observed_at: observedAt,
    },
    {
      label: 'top-sellers-pixel-art rank 7: Combat Effects',
      source: secondListingUrl,
      observed_at: observedAt,
    },
  ]);
});

test('repairs one semantically weak local recommendation before returning it', async () => {
  const invalid = recommendation();
  invalid.title = 'Original Product Opportunity';
  let requests = 0;
  let repairBody;
  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      requests += 1;
      repairBody = JSON.parse(options.body);
      const content = requests === 1 ? invalid : recommendation();
      return new Response(JSON.stringify({ message: { content: JSON.stringify(content) } }), { status: 200 });
    },
  });

  assert.equal(requests, 2);
  assert.match(repairBody.messages.at(-1).content, /placeholder title/iu);
  assert.equal(result.title, 'Pixel Effects Opportunity');
});

test('constrains extensions to product slugs present in the canonical catalog', () => {
  const schema = buildResearchRecommendationJsonSchema(
    { evidence: evidence() },
    [{ slug: 'neon-plasma-armory' }],
  );
  assert.deepEqual(
    schema.properties.existing_product_slug,
    { anyOf: [{ type: 'string', enum: ['neon-plasma-armory'] }, { type: 'null' }] },
  );
});

test('normalizes a new-product slug to null without weakening extension validation', async () => {
  const inconsistent = recommendation();
  inconsistent.existing_product_slug = 'neon-plasma-armory';
  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [{ slug: 'neon-plasma-armory' }],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(inconsistent) },
    }), { status: 200 }),
  });
  assert.equal(result.action, 'new_product');
  assert.equal(result.existing_product_slug, null);
});

test('rejects citations that do not support the proposed product concept', async () => {
  const incoherent = recommendation();
  incoherent.title = 'Dungeon Tileset';
  incoherent.opportunity.title = 'Dungeon Tileset';
  incoherent.opportunity.theme = 'dungeon';
  incoherent.opportunity.product_type = 'tileset';
  await assert.rejects(() => generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(incoherent) },
    }), { status: 200 }),
  }), /two cited listing titles must support/iu);
});

test('stamps origin: research on the opportunity so the engine skips its confidence floor', async () => {
  // Research-side recommendations must carry origin: research through
  // to the engine. Without it, planDigitalAssetProduct rejects every
  // approval at the 70-floor (adapter hard-caps confidence at 60).
  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 }),
  });
  assert.equal(result.opportunity.origin, 'research');
});

test('seeds the cluster concept into the system prompt when provided', async () => {
  // The analyzer picks a cluster around a specific word (e.g.
  // "character") and threads it through as evidenceCluster. The prompt
  // must name that word so the model stops producing titles like
  // "Original Fantasy Pack" that no listing in the cluster supports.
  let requestBody;
  await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    evidenceCluster: { concept: 'effect', listing_count: 2, creator_count: 2 },
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 });
    },
  });
  assert.match(requestBody.messages[0].content, /clusters around the concept "effect"/u);
  assert.match(requestBody.messages[1].content, /"evidence_cluster_concept":"effect"/u);
});

test('rejects a recommendation that names a different concept than the seeded cluster', async () => {
  // Even when per-listing concept tokens happen to overlap, the
  // recommendation must name the cluster concept the analyzer picked,
  // or the product drifts off the pattern that justified calling the
  // cluster coherent in the first place.
  const offCluster = recommendation();
  offCluster.title = 'Combat Hazards Pack';
  offCluster.opportunity.title = 'Combat Hazards Pack';
  offCluster.opportunity.theme = 'combat';
  offCluster.opportunity.product_type = 'hazards';
  await assert.rejects(() => generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    evidenceCluster: { concept: 'effect', listing_count: 2, creator_count: 2 },
    fetchImpl: async () => new Response(JSON.stringify({ message: { content: JSON.stringify(offCluster) } }), { status: 200 }),
  }), /evidence cluster concept "effect"/u);
});

test('loosened concept match accepts plural and prefix variants of listing titles', async () => {
  // Pre-fix: model titles like "Character Portraits Pack" would fail
  // concept support when listings were titled "Characters" because the
  // adapter compared literal lowercase tokens. Stem + prefix match
  // under tokenMatches lets character ↔ characters and effect ↔
  // effective pass without opening the gate to unrelated prefixes.
  const pluralEvidence = [
    {
      observation_id: '33333333-3333-4333-8333-333333333333',
      view_id: 'top-sellers-pixel-art',
      current_rank: 2,
      title: 'Fantasy Characters',
      listing_url: 'https://one.itch.io/fantasy-characters',
      observed_at: '2026-10-17T15:00:00.000Z',
      creator: 'One',
    },
    {
      observation_id: '44444444-4444-4444-8444-444444444444',
      view_id: 'top-sellers-pixel-art',
      current_rank: 5,
      title: 'Hero Characters',
      listing_url: 'https://two.itch.io/hero-characters',
      observed_at: '2026-10-17T15:00:00.000Z',
      creator: 'Two',
    },
  ];
  const singular = recommendation();
  singular.title = 'Pixel Character Portraits';
  singular.opportunity.title = 'Pixel Character Portraits';
  singular.opportunity.theme = 'character portraiture';
  singular.opportunity.product_type = 'character portrait pack';
  singular.evidence_ids = [pluralEvidence[0].observation_id, pluralEvidence[1].observation_id];
  singular.opportunity.evidence = [
    { label: 'one', source: pluralEvidence[0].listing_url, observed_at: pluralEvidence[0].observed_at },
    { label: 'two', source: pluralEvidence[1].listing_url, observed_at: pluralEvidence[1].observed_at },
  ];

  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: pluralEvidence },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    evidenceCluster: { concept: 'character', listing_count: 2, creator_count: 2 },
    fetchImpl: async () => new Response(JSON.stringify({ message: { content: JSON.stringify(singular) } }), { status: 200 }),
  });
  assert.equal(result.title, 'Pixel Character Portraits');
});

test('parseEvidencePriceAmount handles common itch.io price formats and skips free / PWYW', () => {
  // itch.io renders prices as "$4.99", "€4.99", "4,99 €", and "FREE" or
  // "Name your own price" for the non-priced paths. Non-priced listings
  // cannot anchor a competitor-price benchmark.
  assert.equal(parseEvidencePriceAmount('$4.99'), 4.99);
  assert.equal(parseEvidencePriceAmount('€4.99'), 4.99);
  assert.equal(parseEvidencePriceAmount('4,99 €'), 4.99);
  assert.equal(parseEvidencePriceAmount('FREE'), null);
  assert.equal(parseEvidencePriceAmount('Name your own price'), null);
  assert.equal(parseEvidencePriceAmount('pay what you want'), null);
  assert.equal(parseEvidencePriceAmount(''), null);
  assert.equal(parseEvidencePriceAmount(null), null);
});

test('detectEvidencePriceCurrency distinguishes USD, EUR, GBP, JPY, CAD, AUD and returns null when absent', () => {
  // itch.io's visible price_text depends on the viewer locale, so the
  // nightly scraper can see any of these in the wild. Without currency
  // detection a "$4.99" sample and a "EUR 4.99" sample would get
  // compared as if they were the same unit.
  assert.equal(detectEvidencePriceCurrency('$4.99'), 'USD');
  assert.equal(detectEvidencePriceCurrency('USD 4.99'), 'USD');
  assert.equal(detectEvidencePriceCurrency('€4.99'), 'EUR');
  assert.equal(detectEvidencePriceCurrency('EUR 4.99'), 'EUR');
  assert.equal(detectEvidencePriceCurrency('4,99 €'), 'EUR');
  assert.equal(detectEvidencePriceCurrency('£3.50'), 'GBP');
  assert.equal(detectEvidencePriceCurrency('¥500'), 'JPY');
  // C$ / A$ disambiguate CAD and AUD from plain USD.
  assert.equal(detectEvidencePriceCurrency('C$6.00'), 'CAD');
  assert.equal(detectEvidencePriceCurrency('A$7.50'), 'AUD');
  // Plain number with no symbol cannot anchor a benchmark.
  assert.equal(detectEvidencePriceCurrency('4.99'), null);
  assert.equal(detectEvidencePriceCurrency(''), null);
});

test('parseEvidencePrice returns both amount and detected currency', () => {
  assert.deepEqual(parseEvidencePrice('$4.99'), { amount: 4.99, currency: 'USD' });
  assert.deepEqual(parseEvidencePrice('€4.99'), { amount: 4.99, currency: 'EUR' });
  assert.deepEqual(parseEvidencePrice('£3.50'), { amount: 3.50, currency: 'GBP' });
  // Unparseable or symbol-less rows are null, not zero.
  assert.equal(parseEvidencePrice('4.99'), null);
  assert.equal(parseEvidencePrice('FREE'), null);
});

test('normaliseEvidencePriceToEur converts USD/GBP/JPY to EUR via the static FX table', () => {
  // Exact numbers depend on the hardcoded FX constants. Tune the
  // assertions along with FX_TO_EUR if those rates are updated.
  assert.ok(Math.abs(normaliseEvidencePriceToEur(10, 'EUR') - 10) < 1e-6);
  assert.ok(Math.abs(normaliseEvidencePriceToEur(10, 'USD') - 9) < 1e-6);
  assert.ok(Math.abs(normaliseEvidencePriceToEur(10, 'GBP') - 11.5) < 1e-6);
  assert.ok(Math.abs(normaliseEvidencePriceToEur(1000, 'JPY') - 6.5) < 1e-6);
  assert.equal(normaliseEvidencePriceToEur(10, 'XXX'), null);
  assert.equal(normaliseEvidencePriceToEur(0, 'USD'), null);
});

test('inferEvidencePackSize picks the largest plausible count and skips years / dimensions', () => {
  // Competitors state asset counts in their titles or summaries. A pack
  // size is required to turn a sticker price into a per-asset benchmark.
  assert.equal(inferEvidencePackSize('Pixel Combat Pack - 32 Sprites'), 32);
  assert.equal(inferEvidencePackSize('100-Piece Dungeon Kit'), 100);
  assert.equal(inferEvidencePackSize('Scythe Pack', '3 scythes included'), 3);
  // Year-looking numbers (1900-2100) are skipped.
  assert.equal(inferEvidencePackSize('Scythe Pack 2024', '45 assets'), 45);
  // Dimension tokens like "32x32" are skipped.
  assert.equal(inferEvidencePackSize('32x32 Icons (20-piece)'), 20);
  assert.equal(inferEvidencePackSize('No numbers here', ''), null);
});

test('computeEvidencePricingBenchmark needs at least two benchmarkable samples and normalises to EUR', () => {
  const one = [{ price_text: '$4.99', title: '20 assets' }];
  const two = [
    { price_text: '$4.99', title: '20 assets' },
    { price_text: '$9.99', title: '100 assets' },
  ];
  assert.equal(computeEvidencePricingBenchmark(one).benchmarkable, false);
  const benchmark = computeEvidencePricingBenchmark(two);
  assert.equal(benchmark.benchmarkable, true);
  assert.equal(benchmark.sampleCount, 2);
  assert.deepEqual(benchmark.currencies, ['USD']);
  // Samples are USD, normalised to EUR at 0.90: median of
  // [(4.99*0.90)/20, (9.99*0.90)/100] = median of [0.22455, 0.08991]
  // = 0.157230.
  assert.ok(Math.abs(benchmark.medianPerAsset - 0.157230) < 0.0001);
});

test('computeEvidencePricingBenchmark can mix USD and EUR samples by normalising each to EUR', () => {
  // Before FX normalisation, "$4.99" and "EUR 4.99" would have been
  // averaged as if identical. With FX, USD 4.99 -> EUR 4.491.
  const mixed = [
    { price_text: '$4.99', title: '20 assets' },
    { price_text: 'EUR 9.99', title: '100 assets' },
  ];
  const benchmark = computeEvidencePricingBenchmark(mixed);
  assert.equal(benchmark.benchmarkable, true);
  assert.deepEqual([...benchmark.currencies].sort(), ['EUR', 'USD']);
  // Median of [(4.99*0.90)/20, 9.99/100] = median of [0.22455, 0.0999]
  // = 0.162225.
  assert.ok(Math.abs(benchmark.medianPerAsset - 0.162225) < 0.0001);
});

test('adapter rejects a proposal whose EUR/asset is far outside the competitor-median band', async () => {
  // Three cited competitors at EUR 4.99 for 20/30/40 assets — median
  // EUR/asset ~ 0.17. "EUR 4.99 for 3 scythes" (EUR 1.66/asset) is 9x the
  // median and must be rejected before the operator ever sees the card.
  const pricedEvidence = [
    { observation_id: '11111111-1111-4111-8111-111111111111', view_id: 'top-sellers-pixel-art', current_rank: 1,
      title: '20 Scythes', listing_url: 'https://maker-a.itch.io/p', observed_at: observedAt, creator: 'Maker A',
      price_text: '$4.99' },
    { observation_id: '22222222-2222-4222-8222-222222222222', view_id: 'top-sellers-pixel-art', current_rank: 2,
      title: '30 Scythes', listing_url: 'https://maker-b.itch.io/p', observed_at: observedAt, creator: 'Maker B',
      price_text: '$4.99' },
    { observation_id: '33333333-3333-4333-8333-333333333333', view_id: 'top-sellers-pixel-art', current_rank: 3,
      title: '40 Scythes', listing_url: 'https://maker-c.itch.io/p', observed_at: observedAt, creator: 'Maker C',
      price_text: '$4.99' },
  ];
  const overpriced = recommendation();
  overpriced.title = 'Fantasy Scythe Pack';
  overpriced.opportunity.title = 'Fantasy Scythe Pack';
  overpriced.opportunity.product_type = 'scythe pack';
  overpriced.opportunity.theme = 'original fantasy scythes';
  overpriced.evidence_ids = pricedEvidence.map((item) => item.observation_id);
  overpriced.opportunity.evidence = pricedEvidence.map((item) => ({
    label: `rank ${item.current_rank}: ${item.title}`, source: item.listing_url, observed_at: item.observed_at,
  }));
  // Six named scythes (not placeholders): meets the min-6 floor so this
  // test genuinely exercises the pricing-band rejection and not the
  // minimum-asset rejection that lands later in validation.
  overpriced.opportunity.generation.assets = [
    { asset_key: 'war-scythe', name: 'War Scythe', kind: 'sprite', description: 'Heavy two-handed war scythe with reinforced haft.', prompt_notes: [] },
    { asset_key: 'reaper-scythe', name: "Reaper's Scythe", kind: 'sprite', description: 'Ornate reaper scythe with skull motif on the base.', prompt_notes: [] },
    { asset_key: 'blood-harvest', name: 'Blood Harvest', kind: 'sprite', description: 'Serrated crimson blade for horror-themed packs.', prompt_notes: [] },
    { asset_key: 'spirit-scythe', name: 'Spirit Scythe', kind: 'sprite', description: 'Ethereal translucent blade with faint glow.', prompt_notes: [] },
    { asset_key: 'ritual-scythe', name: 'Ritual Scythe', kind: 'sprite', description: 'Ceremonial scythe engraved with ritual runes.', prompt_notes: [] },
    { asset_key: 'harvester-scythe', name: "Harvester's Scythe", kind: 'sprite', description: 'Practical farmer scythe with worn wooden grip.', prompt_notes: [] },
  ];
  overpriced.opportunity.commercial.base_price = { amount: 4.99, currency: 'EUR' };
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: pricedEvidence },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(overpriced) },
    }), { status: 200 }),
  }), /outside the \[.*\] EUR\/asset band/u);
});

test('JSON schema requires at least 32x32 asset dimensions to keep output readable', () => {
  const schema = buildResearchRecommendationJsonSchema({ evidence: evidence() }, []);
  const gen = schema.properties.opportunity.properties.generation.properties;
  assert.equal(gen.width.minimum, 32, 'width must be at least 32px');
  assert.equal(gen.height.minimum, 32, 'height must be at least 32px');
});

test('adapter rejects placeholder asset names like "Item Icon 1" before they ever reach generation', async () => {
  // At 32x32 the image model still needs a recognizable shape to
  // render. Generic names ("Item 1") landed as pixel noise on the
  // operator approval card; this check forces concrete object names
  // before the operator is asked to approve.
  const placeholder = recommendation();
  placeholder.opportunity.generation.assets = placeholder.opportunity.generation.assets.map(
    (asset, index) => (index < 2
      ? { ...asset, name: index === 0 ? 'Item 1' : 'Item Icon 2' }
      : asset),
  );
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(placeholder) },
    }), { status: 200 }),
  }), /name the actual object, not a placeholder/u);
});

test('adapter rejects assets whose description is empty or a one-word placeholder', async () => {
  const vague = recommendation();
  vague.opportunity.generation.assets = vague.opportunity.generation.assets.map(
    (asset, index) => (index === 0 ? { ...asset, description: 'icon' } : asset),
  );
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(vague) },
    }), { status: 200 }),
  }), /concrete description of what the image shows/u);
});

test('adapter rejects a new-product proposal with fewer than 6 assets', async () => {
  // A 2-3 asset "pack" is weaker than any serious competitor and tanks
  // perceived value on the storefront. This gate runs for new_product
  // only; extensions are exempt because they ride on a parent pack.
  const tiny = recommendation();
  tiny.opportunity.generation.assets = tiny.opportunity.generation.assets.slice(0, 3);
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(tiny) },
    }), { status: 200 }),
  }), /must contain at least 6 assets; this proposal lists 3/u);
});

test('system prompt tells the model to produce at least 6 assets for new packs', async () => {
  let systemMessage = '';
  await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      systemMessage = body.messages[0].content;
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 });
    },
  });
  assert.match(systemMessage, /at least 6 distinct assets/u);
});

test('adapter rejects a 2-color palette (e.g. just black+white) before the opportunity ever runs', async () => {
  // The 16x16 pack shipped with palette: [#000000, #FFFFFF]. The
  // prompt then told the model "Use a cohesive limited palette based
  // on: #000000, #FFFFFF" and every sprite came out as monochrome
  // noise. Require at least 4 colors so the model has a subject hue,
  // an accent, plus light/dark anchors.
  const monochrome = recommendation();
  monochrome.opportunity.generation.palette = ['#10131d', '#f7f7f7'];
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(monochrome) },
    }), { status: 200 }),
  }), /Palette has 2 unique colors/u);
});

test('JSON schema requires palette >= 4 so the Ollama model never even produces a monochrome proposal', () => {
  const schema = buildResearchRecommendationJsonSchema({ evidence: evidence() }, []);
  const palette = schema.properties.opportunity.properties.generation.properties.palette;
  assert.equal(palette.minItems, 4, 'palette must require at least 4 entries');
});

test('system prompt tells the model palette must have at least 4 distinct hex colors', async () => {
  let systemMessage = '';
  await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      systemMessage = body.messages[0].content;
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 });
    },
  });
  assert.match(systemMessage, /at least 4 distinct hex colors/u);
});

test('adapter rejects a rainbow-primary palette the LLM dumped as a placeholder', async () => {
  // The 16x16 fantasy pack regenerated with palette: [#FF0000, #00FF00,
  // #0000FF, #FFFF00, #FF00FF, #00FFFF]. Rainbow primaries aren't a
  // theme palette; they're the LLM giving up. The image model then
  // produced 3-color items on reddish backgrounds (chroma key detection
  // drifted to #ff005c-ish values because #FF0000 bled into #FF00FF).
  const rainbow = recommendation();
  rainbow.opportunity.generation.palette = ['#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF'];
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(rainbow) },
    }), { status: 200 }),
  }), /pure saturated primaries/u);
});

test('adapter accepts a palette with one or two primaries when they fit a neon theme', async () => {
  // A legitimate neon-arcade palette might include #FF00FF and #00FFFF
  // alongside non-primary accents. Two pure primaries is below the
  // rainbow-placeholder threshold and must stay allowed.
  const neon = recommendation();
  neon.opportunity.generation.palette = ['#10131d', '#35d9ff', '#ff00ff', '#00ffff'];
  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(neon) },
    }), { status: 200 }),
  });
  assert.deepEqual(result.opportunity.generation.palette, ['#10131d', '#35d9ff', '#ff00ff', '#00ffff']);
});

test('adapter rejects outline when the LLM dropped a hex code instead of prose', async () => {
  // The 16x16 fantasy pack arrived with outline: "#FFFFFF". The engine
  // dropped that straight into the generation prompt as an orphan
  // "#FFFFFF." sentence; the image model has no idea what to do with
  // a naked hex code and the item quality collapsed.
  const hexOutline = recommendation();
  hexOutline.opportunity.generation.outline = '#FFFFFF';
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(hexOutline) },
    }), { status: 200 }),
  }), /Outline must describe the aesthetic in prose/u);
});

test('adapter rejects lighting when the LLM dropped a hex code instead of prose', async () => {
  const hexLighting = recommendation();
  hexLighting.opportunity.generation.lighting = '#AAAAAA';
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(hexLighting) },
    }), { status: 200 }),
  }), /Lighting must describe the aesthetic in prose/u);
});

test('system prompt steers the LLM away from rainbow palettes and hex-code outline/lighting', async () => {
  let systemMessage = '';
  await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      systemMessage = body.messages[0].content;
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 });
    },
  });
  assert.match(systemMessage, /theme-appropriate hues|material tones|rainbow of pure saturated primaries/u);
  assert.match(systemMessage, /outline and lighting .* must be prose|never be hex color codes/u);
});

test('adapter rejects a new_product proposal whose concept already matches a shipped pack', async () => {
  // The 16x16 fantasy icons cluster kept firing nightly after orion-001
  // was approved, and the LLM re-proposed the same pack because
  // existing_products was a hint, not a constraint. Two shared concept
  // tokens now triggers rejection and the repair loop asks the LLM
  // either to pick a differentiated concept or to extend the slug.
  const rec = recommendation();
  // Match existing fantasy-effects theme on multiple tokens.
  rec.opportunity.theme = 'original fantasy combat effects';
  rec.opportunity.title = 'Original Pixel Fantasy Combat Effects Pack';
  await assert.rejects(generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [
      { slug: 'fantasy-combat-effects-pack', title: 'Fantasy Combat Effects Pack', theme: 'fantasy combat effects', product_type: 'effects pack' },
    ],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(rec) },
    }), { status: 200 }),
  }), /already exists in the archive/u);
});

test('adapter accepts a new_product proposal whose concept differs from every shipped pack', async () => {
  // Only one weak overlap (common stems) is below the 2-token threshold;
  // the proposal is genuinely new and must pass.
  const rec = recommendation();
  const result = await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [
      { slug: 'cozy-village-tileset', title: 'Cozy Village Tileset', theme: 'cozy farm village', product_type: 'tileset' },
    ],
    fetchImpl: async () => new Response(JSON.stringify({
      message: { content: JSON.stringify(rec) },
    }), { status: 200 }),
  });
  assert.equal(result.opportunity.title, 'Original Pixel Effects Pack');
});

test('system prompt tells the LLM not to re-propose concepts already in existing_products', async () => {
  let systemMessage = '';
  await generateResearchRecommendation({
    report: { status: 'eligible_for_local_analysis', snapshot_count: 2, evidence: evidence() },
    model: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1:8b', timeout_ms: 1000 },
    existingProducts: [],
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      systemMessage = body.messages[0].content;
      return new Response(JSON.stringify({ message: { content: JSON.stringify(recommendation()) } }), { status: 200 });
    },
  });
  assert.match(systemMessage, /already in the supplied existing_products list|do not propose it again as a new_product/u);
});
