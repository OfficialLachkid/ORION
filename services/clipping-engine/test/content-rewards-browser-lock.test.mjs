import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tryAcquireContentRewardsBrowserLock } from '../src/content-rewards-browser-lock.mjs';

test('Content Rewards operations resolve one shared browser lock path', () => {
  let observedPath = '';
  let released = false;
  const lock = tryAcquireContentRewardsBrowserLock({
    projectRoot: 'C:/orion',
    acquireLock: (lockPath) => {
      observedPath = lockPath;
      return () => { released = true; };
    },
  });
  assert.equal(lock.acquired, true);
  assert.match(observedPath.replaceAll('\\', '/'), /data\/runtime\/resource-locks\/content-rewards-browser\.lock$/u);
  lock.release();
  assert.equal(released, true);
});

test('Content Rewards browser contention is a safe deferral instead of an exception', () => {
  const lock = tryAcquireContentRewardsBrowserLock({
    acquireLock: () => { throw new Error('Resource lock is already held: browser.lock'); },
  });
  assert.equal(lock.acquired, false);
  assert.equal(lock.reason, 'content_rewards_browser_busy');
  assert.equal(lock.release, null);
});

test('Content Rewards lock permission failures remain visible incidents', () => {
  assert.throws(() => tryAcquireContentRewardsBrowserLock({
    acquireLock: () => { throw new Error('Could not acquire resource lock: permission denied'); },
  }), /permission denied/u);
});
