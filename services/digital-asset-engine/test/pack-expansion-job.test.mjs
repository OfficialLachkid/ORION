import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeExpansionPlanIntoProduct,
  parseAssetPlansFromModalInput,
} from '../src/pack-expansion-job.mjs';

test('parseAssetPlansFromModalInput splits by line and supports dash, en-dash, em-dash, and colon separators', () => {
  const input = [
    'War Scythe - Heavy two-handed battle scythe',
    "Reaper's Call – Ornate dark scythe with skull motif",
    'Blood Harvest — Serrated crimson blade for horror packs',
    'Spirit Scythe: Ethereal translucent blade',
  ].join('\n');
  const plans = parseAssetPlansFromModalInput(input, []);
  assert.equal(plans.length, 4);
  assert.deepEqual(plans.map((plan) => plan.name), [
    'War Scythe', "Reaper's Call", 'Blood Harvest', 'Spirit Scythe',
  ]);
  assert.match(plans[0].description, /Heavy two-handed/u);
  assert.match(plans[2].description, /Serrated crimson/u);
});

test('parseAssetPlansFromModalInput skips blank lines, treats name-only lines as description=name, and ignores unslugifiable names', () => {
  const input = ['', 'Lonesome Edge', '   ', '   !!!!   ', 'Final Rest - calm ending blade'].join('\n');
  const plans = parseAssetPlansFromModalInput(input, []);
  assert.equal(plans.length, 2);
  assert.equal(plans[0].name, 'Lonesome Edge');
  assert.equal(plans[0].description, 'Lonesome Edge');
  assert.equal(plans[0].asset_key, 'lonesome-edge');
  assert.equal(plans[1].asset_key, 'final-rest');
});

test('parseAssetPlansFromModalInput avoids colliding with existing asset_keys by suffixing a numeric tail', () => {
  const plans = parseAssetPlansFromModalInput('Fantasy Scythe - new variant', [
    'fantasy-scythe', 'fantasy-scythe-2',
  ]);
  assert.equal(plans[0].asset_key, 'fantasy-scythe-3');
});

test('parseAssetPlansFromModalInput rejects empty input and caps at 10 plans', () => {
  assert.throws(() => parseAssetPlansFromModalInput('', []), /at least one asset plan/u);
  assert.throws(() => parseAssetPlansFromModalInput('   \n\n   ', []), /at least one asset plan/u);
  const eleven = Array.from({ length: 11 }, (_v, i) => `Asset ${i + 1} - row ${i}`).join('\n');
  assert.throws(() => parseAssetPlansFromModalInput(eleven, []), /at most 10/u);
});

test('mergeExpansionPlanIntoProduct preserves existing asset_ids, seeds, status, and on-disk paths while adding fresh planned entries', () => {
  // The expansion job re-derives the product spec from the expanded
  // opportunity, which resets every asset to status=planned with null
  // paths. If we did not merge back the existing generated-asset state,
  // loadReusableAsset would regenerate everything from scratch.
  const existing = {
    created_at: '2026-12-01T10:00:00.000Z',
    assets: [
      {
        asset_key: 'scythe-1', asset_id: 'asset-scythe-1-prior', seed: 101,
        status: 'generated', source_path: 'assets/source/scythe-1.png',
        final_path: 'assets/items/scythe-1.png', validation_path: 'validation/scythe-1.json',
      },
      {
        asset_key: 'scythe-2', asset_id: 'asset-scythe-2-prior', seed: 102,
        status: 'generated', source_path: 'assets/source/scythe-2.png',
        final_path: 'assets/items/scythe-2.png', validation_path: 'validation/scythe-2.json',
      },
    ],
  };
  const fresh = {
    created_at: '2026-12-10T12:00:00.000Z',
    assets: [
      { asset_key: 'scythe-1', asset_id: 'asset-scythe-1-fresh', seed: 999, status: 'planned',
        source_path: null, final_path: null, validation_path: null },
      { asset_key: 'scythe-2', asset_id: 'asset-scythe-2-fresh', seed: 1000, status: 'planned',
        source_path: null, final_path: null, validation_path: null },
      { asset_key: 'war-scythe', asset_id: 'asset-war-scythe-fresh', seed: 1001, status: 'planned',
        source_path: null, final_path: null, validation_path: null },
    ],
  };
  const merged = mergeExpansionPlanIntoProduct(fresh, existing);
  assert.equal(merged.created_at, '2026-12-01T10:00:00.000Z', 'created_at must come from the existing product, not the fresh spec');
  assert.equal(merged.assets[0].asset_id, 'asset-scythe-1-prior');
  assert.equal(merged.assets[0].seed, 101);
  assert.equal(merged.assets[0].status, 'generated');
  assert.equal(merged.assets[0].final_path, 'assets/items/scythe-1.png');
  assert.equal(merged.assets[2].asset_key, 'war-scythe');
  assert.equal(merged.assets[2].asset_id, 'asset-war-scythe-fresh');
  assert.equal(merged.assets[2].status, 'planned');
  assert.equal(merged.assets[2].final_path, null);
});
