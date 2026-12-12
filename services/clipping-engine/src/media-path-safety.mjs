import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export function isPathInside(root, candidate) {
  const pathFromRoot = relative(resolve(root), resolve(candidate));
  return pathFromRoot === '' || (pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`));
}

export function resolveProjectPath(projectRoot, path) {
  return isAbsolute(path) ? path : resolve(projectRoot, path);
}

export async function assertRealFileInside(root, path, label, options = {}) {
  const fileLstat = options.lstat || lstat;
  if (!isPathInside(root, path)) throw new Error(`${label} escaped its workspace root.`);
  const directoryPath = dirname(resolve(path));
  const relativeDirectory = relative(resolve(root), directoryPath);
  let current = resolve(root);
  for (const segment of relativeDirectory.split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    const entry = await fileLstat(current);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`${label} parent is not a real directory: ${current}`);
    }
  }
  const entry = await fileLstat(path);
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
}

export async function ensureRealDirectoryInside(root, path, label) {
  if (!isPathInside(root, path)) throw new Error(`${label} escaped its workspace root.`);
  await mkdir(path, { recursive: true });
  const relativeDirectory = relative(resolve(root), resolve(path));
  let current = resolve(root);
  for (const segment of relativeDirectory.split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    const entry = await lstat(current);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`${label} is not a real directory: ${current}`);
    }
  }
}

export async function writeImmutableText(path, value, root, label) {
  if (existsSync(path)) {
    await assertRealFileInside(root, path, label);
    if (await readFile(path, 'utf8') !== value) {
      throw new Error(`${label} changed after its plan was fixed.`);
    }
    return;
  }
  const partialPath = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partialPath, value, { encoding: 'utf8', flag: 'wx' });
    await rename(partialPath, path);
  } finally {
    await rm(partialPath, { force: true });
  }
  await assertRealFileInside(root, path, label);
}
