import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

export function canonicalJson(value) {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}

export function hashJson(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export async function hashMediaFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function atomicWriteMediaJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const partialPath = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partialPath, canonicalJson(value), { encoding: 'utf8', flag: 'wx' });
    await rename(partialPath, path);
  } finally {
    await rm(partialPath, { force: true });
  }
  return hashMediaFile(path);
}

export async function readVerifiedJson(path, expectedSha256, schema) {
  const actualSha256 = await hashMediaFile(path);
  if (actualSha256 !== expectedSha256) throw new Error(`Artifact SHA-256 mismatch: ${path}`);
  return schema.parse(JSON.parse(await readFile(path, 'utf8')));
}
