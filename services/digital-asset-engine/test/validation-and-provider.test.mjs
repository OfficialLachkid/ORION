import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { validateGeneratedAsset } from '../src/asset-validator.mjs';
import { loadEngineConfig } from '../src/config.mjs';
import { validateOpportunity } from '../src/opportunity-validator.mjs';
import { OllamaImageAdapter } from '../src/ollama-image-adapter.mjs';
import { createProductSpecification } from '../src/product-planner.mjs';

const testDirectory = resolve(fileURLToPath(new URL('.', import.meta.url)));
const projectRoot = resolve(testDirectory, '../../..');

async function fixtures() {
  const [opportunity, config] = await Promise.all([
    readFile(resolve(projectRoot, 'services/digital-asset-engine/fixtures/sci-fi-plasma-rifle.opportunity.json'), 'utf8').then(JSON.parse),
    loadEngineConfig('services/digital-asset-engine/config.example.json', projectRoot),
  ]);
  return { opportunity, config };
}

test('final opportunity validation rejects stale and high-risk work', async () => {
  const { opportunity, config } = await fixtures();
  const result = validateOpportunity({
    ...opportunity,
    expires_at: '2026-09-01T00:00:00.000Z',
    risk: { ...opportunity.risk, ip_risk: 'high' },
  }, config, { now: '2026-10-12T12:00:00.000Z' });

  assert.equal(result.generation_eligible, false);
  assert.deepEqual(result.failures.sort(), ['freshness', 'ip_risk']);
});

test('research-origin opportunity bypasses the minimum_confidence floor but still fails other checks', async () => {
  // The research adapter produces opportunities with confidence 20-60
  // on purpose (one source, two snapshots) and the operator's Discord
  // Approve click is the real gate. The engine's confidence floor must
  // skip for origin: research or every research-approved rec would be
  // structurally rejected at planning; every other gate (freshness,
  // IP risk, demand) stays active.
  const { opportunity, config } = await fixtures();
  const research = { ...opportunity, origin: 'research', signals: { ...opportunity.signals, confidence: 40 } };
  const pass = validateOpportunity(research, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.equal(pass.generation_eligible, true);
  assert.equal(pass.checks.find((check) => check.name === 'confidence').status, 'pass');
  assert.match(pass.checks.find((check) => check.name === 'confidence').detail, /operator approval/u);

  // Still fails on unrelated gates.
  const stillFails = validateOpportunity(
    { ...research, risk: { ...research.risk, ip_risk: 'high' } },
    config,
    { now: '2026-10-12T12:00:00.000Z' },
  );
  assert.equal(stillFails.generation_eligible, false);
  assert.ok(stillFails.failures.includes('ip_risk'));

  // Opportunities without origin still get the floor enforced.
  const unlabeled = { ...opportunity, signals: { ...opportunity.signals, confidence: 40 } };
  const unlabeledResult = validateOpportunity(unlabeled, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.equal(unlabeledResult.generation_eligible, false);
  assert.ok(unlabeledResult.failures.includes('confidence'));
});

test('existing 16x16 opportunities still validate so their packs can be re-run through revision and expansion workers', async () => {
  // The 32px floor is enforced upstream in the research adapter so new
  // recommendations never land below it, but the runtime Zod validator
  // must stay permissive — otherwise the asset-revision-worker and
  // pack-expansion-worker both crash on pre-existing packs
  // (e.g. "16x16 pixel art item icons"), leaving the Discord review
  // card yellow with no visible failure.
  const { opportunity, config } = await fixtures();
  const legacySmall = {
    ...opportunity,
    generation: { ...opportunity.generation, width: 16, height: 16 },
  };
  const result = validateOpportunity(legacySmall, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.equal(result.generation_eligible, true);
});

test('an opportunity may pin a reproducible generation seed', async () => {
  const { opportunity, config } = await fixtures();
  const validation = validateOpportunity({
    ...opportunity,
    generation: { ...opportunity.generation, seed: 814 },
  }, config, { now: '2026-10-12T12:00:00.000Z' });
  const product = createProductSpecification(validation, config);

  assert.equal(product.assets[0].seed, 814);
});

test('planner rejects an opportunity whose outline/lighting slipped through as a hex code', async () => {
  // Defense-in-depth. The research adapter is the first gate for new
  // recommendations, but fixtures or hand-edits can also arrive here.
  // Without this check, 40 minutes of generation would burn on a prompt
  // like "Perspective: 2D. #FFFFFF. #AAAAAA." before anyone noticed.
  const { opportunity, config } = await fixtures();
  const badOutline = validateOpportunity({
    ...opportunity,
    generation: { ...opportunity.generation, outline: '#FFFFFF' },
  }, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.throws(() => createProductSpecification(badOutline, config), /outline must describe the aesthetic in prose/u);

  const badLighting = validateOpportunity({
    ...opportunity,
    generation: { ...opportunity.generation, lighting: '#AAAAAA' },
  }, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.throws(() => createProductSpecification(badLighting, config), /lighting must describe the aesthetic in prose/u);
});

test('planner rejects a rainbow-primary palette so 40 minutes of generation never burns on it', async () => {
  const { opportunity, config } = await fixtures();
  const rainbow = validateOpportunity({
    ...opportunity,
    generation: {
      ...opportunity.generation,
      palette: ['#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF'],
    },
  }, config, { now: '2026-10-12T12:00:00.000Z' });
  assert.throws(() => createProductSpecification(rainbow, config), /pure saturated primaries/u);
});

test('Ollama adapter refuses non-local endpoints by default', async () => {
  const { config } = await fixtures();
  assert.throws(
    () => new OllamaImageAdapter({ ...config.generation, endpoint: 'https://example.com' }),
    /local endpoint/u,
  );
});

test('Ollama adapter accepts the image field from a non-streaming response', async () => {
  const { config } = await fixtures();
  const png = await sharp({
    create: { width: 2, height: 2, channels: 4, background: '#ff00ff' },
  }).png().toBuffer();
  const requests = [];
  const adapter = new OllamaImageAdapter(config.generation, {
    async fetchImpl(url, options = {}) {
      requests.push({ url, options });
      if (url.endsWith('/api/tags')) {
        return { ok: true, async json() { return { models: [{ name: config.generation.model }] }; } };
      }
      return {
        ok: true,
        async text() {
          return JSON.stringify({ image: png.toString('base64'), done: true });
        },
      };
    },
  });

  assert.equal((await adapter.checkReadiness()).status, 'ready');
  const generated = await adapter.generateAsset({
    asset: { generation_prompt: 'original asset', seed: 146 },
    sourceWidth: 1024,
    sourceHeight: 1024,
  });
  const body = JSON.parse(requests[1].options.body);
  assert.equal(generated.format, 'png');
  assert.equal(generated.estimated_cost, 0);
  assert.equal(body.model, 'x/flux2-klein:4b-fp8');
  assert.equal(body.width, 1024);
  assert.equal(body.keep_alive, 0);
});

test('asset validation rejects an opaque chroma background even when alpha exists', async () => {
  const png = await sharp({
    create: { width: 16, height: 16, channels: 4, background: '#d91691' },
  }).png().toBuffer();
  const report = await validateGeneratedAsset(png, {
    width: 16,
    height: 16,
    maxPaletteColors: 32,
    minimumTransparentRatio: 0,
    forbiddenChroma: '#d91691',
    chromaTolerance: 45,
    maximumChromaRatio: 0.05,
  });

  assert.equal(report.status, 'failed');
  assert.equal(report.checks.find((item) => item.name === 'chroma_spill').passed, false);
});
