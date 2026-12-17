import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function readJsonFile(filePath, fallbackValue = null) {
  if (!filePath) return fallbackValue;
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return fallbackValue;
  }
}

export async function writeJsonFileAtomic(filePath, value, options = {}) {
  if (!filePath) return false;
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, options.pretty === false ? 0 : 2)}\n`, {
    encoding: 'utf8',
    mode: options.mode ?? 0o600,
  });
  await rename(temporaryPath, filePath);
  return true;
}
