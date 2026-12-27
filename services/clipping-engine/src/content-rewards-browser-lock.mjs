import { resolve } from 'node:path';
import { acquireRuntimeResourceLock } from '../../../scripts/lib/runtime-resource-lock.mjs';

export const CONTENT_REWARDS_BROWSER_LOCK_RELATIVE_PATH =
  'data/runtime/resource-locks/content-rewards-browser.lock';

export function tryAcquireContentRewardsBrowserLock({
  projectRoot = process.cwd(),
  acquireLock = acquireRuntimeResourceLock,
} = {}) {
  const lockPath = resolve(projectRoot, CONTENT_REWARDS_BROWSER_LOCK_RELATIVE_PATH);
  try {
    return {
      acquired: true,
      lock_path: lockPath,
      release: acquireLock(lockPath),
    };
  } catch (error) {
    const message = String(error?.message || error || 'Unknown browser lock failure.');
    if (/Resource lock is already held/u.test(message) || error?.cause?.code === 'EEXIST') {
      return {
        acquired: false,
        lock_path: lockPath,
        reason: 'content_rewards_browser_busy',
        error: message.slice(0, 500),
        release: null,
      };
    }
    throw error;
  }
}
