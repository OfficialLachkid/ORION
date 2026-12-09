import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGatewayConnectionUrl,
  createEmptySessionState,
  getReconnectPlan,
  hasResumableSession,
} from '../src/gateway-state.mjs';

test('buildGatewayConnectionUrl normalizes version and encoding', () => {
  assert.equal(
    buildGatewayConnectionUrl('wss://gateway.discord.gg'),
    'wss://gateway.discord.gg/?v=10&encoding=json'
  );

  assert.equal(
    buildGatewayConnectionUrl('wss://gateway.discord.gg/?encoding=etf&v=9'),
    'wss://gateway.discord.gg/?encoding=json&v=10'
  );
});

test('hasResumableSession requires session id, resume URL, and sequence', () => {
  const sessionState = {
    sessionId: 'session-1',
    resumeGatewayUrl: 'wss://gateway.discord.gg',
  };

  assert.equal(hasResumableSession(sessionState, 42), true);
  assert.equal(hasResumableSession(sessionState, null), false);
  assert.equal(hasResumableSession(createEmptySessionState(), 42), false);
});

test('getReconnectPlan reconnects and resumes on 1005 when session state exists', () => {
  const plan = getReconnectPlan({
    closeCode: 1005,
    shuttingDown: false,
    sessionState: {
      sessionId: 'session-1',
      resumeGatewayUrl: 'wss://gateway.discord.gg',
    },
    sequence: 7,
  });

  assert.deepEqual(plan, {
    shouldReconnect: true,
    shouldResume: true,
  });
});

test('getReconnectPlan stops on terminal Discord close codes', () => {
  const plan = getReconnectPlan({
    closeCode: 4014,
    shuttingDown: false,
    sessionState: {
      sessionId: 'session-1',
      resumeGatewayUrl: 'wss://gateway.discord.gg',
    },
    sequence: 7,
  });

  assert.deepEqual(plan, {
    shouldReconnect: false,
    shouldResume: false,
  });
});

test('getReconnectPlan reconnects with a fresh identify on close codes 1000 and 1001', () => {
  // Discord can send these for session expiry / server rotation when
  // the bot never initiated the close. Prior logic stopped reconnecting
  // and the bot sat as a half-zombie process, missing interactions
  // until a manual restart. Reconnect without resuming (the session is
  // likely invalidated) so the next identify takes us back online.
  for (const closeCode of [1000, 1001]) {
    const plan = getReconnectPlan({
      closeCode,
      shuttingDown: false,
      sessionState: {
        sessionId: 'session-1',
        resumeGatewayUrl: 'wss://gateway.discord.gg',
      },
      sequence: 7,
    });
    assert.deepEqual(plan, { shouldReconnect: true, shouldResume: false });
  }
});

test('getReconnectPlan still honors shuttingDown over a 1000 close', () => {
  const plan = getReconnectPlan({
    closeCode: 1000,
    shuttingDown: true,
    sessionState: { sessionId: 's', resumeGatewayUrl: 'u' },
    sequence: 1,
  });
  assert.deepEqual(plan, { shouldReconnect: false, shouldResume: false });
});
