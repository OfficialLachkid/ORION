import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClippingMediaRecipeSchema,
  buildClippingMediaRecipeSummary,
  loadClippingMediaRecipe,
} from '../src/media-recipe.mjs';

test('checked-in local media recipe validates but remains disabled', async () => {
  const recipe = await loadClippingMediaRecipe();
  assert.equal(recipe.enabled, false);
  assert.equal(recipe.render.composition.gameplay.mode, 'center_crop');
  assert.equal(recipe.render.composition.multi_speaker.mode, 'blurred_background');
  assert.equal(recipe.caption_correction.mode, 'supervised_local');
  assert.equal(recipe.caption_correction.auto_apply, false);
  assert.equal(recipe.caption_correction.beam_size, 5);
  assert.deepEqual(buildClippingMediaRecipeSummary(recipe).clip_duration_seconds, {
    minimum: 20,
    preferred: 35,
    maximum: 60,
  });
});

test('media recipe requires ordered durations and a fallback for every composition strategy', async () => {
  const recipe = await loadClippingMediaRecipe();
  assert.throws(() => ClippingMediaRecipeSchema.parse({
    ...recipe,
    selection: {
      ...recipe.selection,
      minimum_duration_seconds: 50,
      preferred_duration_seconds: 30,
    },
  }), /minimum <= preferred <= maximum/u);
  const incomplete = structuredClone(recipe);
  delete incomplete.render.composition.mixed;
  assert.throws(() => ClippingMediaRecipeSchema.parse(incomplete), /Missing composition fallback for mixed/u);
});
