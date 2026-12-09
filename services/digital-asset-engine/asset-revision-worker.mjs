#!/usr/bin/env node
// Detached worker spawned by the Discord bot when an operator submits a
// request_changes decision on a pack review. See
// src/asset-revision-job.mjs for the implementation.
import process from 'node:process';
import { loadRuntimeConfig, projectRoot } from '../lib/runtime-config.mjs';
import { runAssetRevisionJob } from './src/asset-revision-job.mjs';

function parseArguments(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--slug') args.slug = argv[++index];
    else if (token === '--output-root') args.outputRoot = argv[++index];
    else if (token === '--runtime-env') args.runtimeEnv = argv[++index];
    else throw new Error(`Unknown argument: ${token}`);
  }
  if (!args.slug) throw new Error('--slug is required.');
  return args;
}

const args = parseArguments(process.argv);
const runtimeConfig = loadRuntimeConfig({ envFilePath: args.runtimeEnv });
const outputRoot = args.outputRoot
  || String(runtimeConfig?.env?.DIGITAL_ASSET_ARCHIVE_ROOT || '').trim();

runAssetRevisionJob({
  outputRoot,
  slug: args.slug,
  projectRoot,
  runtimeConfig,
}).then((result) => {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}).catch((error) => {
  process.stderr.write(`${error.stack || error.message || error}\n`);
  process.exitCode = 1;
});
