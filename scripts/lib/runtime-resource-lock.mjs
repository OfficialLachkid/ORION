import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export function processExists(pid, options = {}) {
  const normalizedPid = Number(pid);
  if (!Number.isInteger(normalizedPid) || normalizedPid <= 0) return false;
  try {
    (options.kill || process.kill)(normalizedPid, 0);
    return true;
  } catch {
    return false;
  }
}

export function inspectRuntimeResourceLock(lockPath, options = {}) {
  if (!(options.existsSync || existsSync)(lockPath)) {
    return { held: false, reason: 'missing', pid: null, startedAt: '' };
  }
  try {
    const parsed = JSON.parse((options.readFileSync || readFileSync)(lockPath, 'utf8'));
    const pid = Number(parsed.pid);
    const held = processExists(pid, options);
    return {
      held,
      reason: held ? 'active' : 'stale',
      pid: Number.isInteger(pid) ? pid : null,
      startedAt: String(parsed.startedAt || parsed.started_at || ''),
    };
  } catch {
    return { held: true, reason: 'unreadable', pid: null, startedAt: '' };
  }
}

export function acquireRuntimeResourceLock(lockPath, options = {}) {
  const fileSystem = {
    closeSync: options.closeSync || closeSync,
    existsSync: options.existsSync || existsSync,
    mkdirSync: options.mkdirSync || mkdirSync,
    openSync: options.openSync || openSync,
    readFileSync: options.readFileSync || readFileSync,
    unlinkSync: options.unlinkSync || unlinkSync,
    writeFileSync: options.writeFileSync || writeFileSync,
  };
  fileSystem.mkdirSync(dirname(lockPath), { recursive: true });
  if (fileSystem.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(fileSystem.readFileSync(lockPath, 'utf8'));
      if (processExists(Number(existing.pid), options)) {
        throw new Error(`Resource lock is already held: ${lockPath}`);
      }
      if (options.rejectStale === true) {
        throw new Error(`Resource lock has a stale owner: ${lockPath}`);
      }
      fileSystem.unlinkSync(lockPath);
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`Resource lock is unreadable: ${lockPath}`);
      if (String(error?.message || '').startsWith('Resource lock is already held:')) throw error;
      if (String(error?.message || '').startsWith('Resource lock has a stale owner:')) throw error;
      if (fileSystem.existsSync(lockPath)) throw error;
    }
  }

  const token = (options.randomUUID || randomUUID)();
  let descriptor;
  try {
    descriptor = fileSystem.openSync(lockPath, 'wx');
    fileSystem.writeFileSync(descriptor, JSON.stringify({
      pid: Number(options.pid || process.pid),
      token,
      startedAt: (options.now || new Date()).toISOString(),
    }));
  } catch (error) {
    if (descriptor !== undefined) fileSystem.closeSync(descriptor);
    throw new Error(`Could not acquire resource lock: ${lockPath}`, { cause: error });
  }
  fileSystem.closeSync(descriptor);

  return () => {
    try {
      const current = JSON.parse(fileSystem.readFileSync(lockPath, 'utf8'));
      if (current.token === token) fileSystem.unlinkSync(lockPath);
    } catch {
      // Never remove another process's lock when ownership cannot be proven.
    }
  };
}
