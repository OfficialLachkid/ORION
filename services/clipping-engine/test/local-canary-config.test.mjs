import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { loadClippingEngineConfig } from '../src/config.mjs';
import { loadClippingMediaRecipe } from '../src/media-recipe.mjs';

test('ignored Mac-local clipping config and recipe activate only when explicitly provisioned', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-clipping-config-'));
  try {
    const configDirectory = join(directory, 'config', 'clipping');
    const recipeDirectory = join(configDirectory, 'media-recipes');
    await mkdir(recipeDirectory, { recursive: true });
    const engineExample = JSON.parse(await readFile(resolve('config/clipping/engine.example.json'), 'utf8'));
    const recipeExample = JSON.parse(await readFile(resolve('config/clipping/media-recipes/local-canary-v1.json'), 'utf8'));
    await writeFile(join(configDirectory, 'engine.example.json'), JSON.stringify(engineExample));
    await writeFile(join(recipeDirectory, 'local-canary-v1.json'), JSON.stringify(recipeExample));
    assert.equal((await loadClippingEngineConfig(undefined, directory)).enabled, false);
    assert.equal((await loadClippingMediaRecipe(undefined, directory)).enabled, false);
    engineExample.enabled = true;
    engineExample.media.production_enabled = true;
    recipeExample.enabled = true;
    await writeFile(join(configDirectory, 'engine.json'), JSON.stringify(engineExample));
    await writeFile(join(recipeDirectory, 'local-canary-v1.runtime.json'), JSON.stringify(recipeExample));
    assert.equal((await loadClippingEngineConfig(undefined, directory)).media.production_enabled, true);
    assert.equal((await loadClippingMediaRecipe(undefined, directory)).enabled, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
