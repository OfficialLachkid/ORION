import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeDeliverR2UsageWarning } from '../src/r2-publication-alerts.mjs';

test('R2 usage warning posts once per monthly usage band', async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'orion-r2-alert-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const sent = [];
  const input = {
    staged: {
      provider: 'cloudflare_r2',
      usageWarning: true,
      usageAssessment: {
        highestRatio: 0.72,
        projected: { storageBytes: 100, classAOperations: 720_000, classBOperations: 200 },
      },
    },
    runtimeConfig: { channelIds: { alerts: 'alerts-1' } },
    projectRoot,
    asOf: '2026-12-01T12:00:00.000Z',
    sendDiscordMessage: async (_config, channelId, payload) => {
      sent.push({ channelId, payload });
      return { posted: true, channelId, messageId: 'message-1' };
    },
  };

  const first = await maybeDeliverR2UsageWarning(input);
  const second = await maybeDeliverR2UsageWarning(input);

  assert.equal(first.posted, true);
  assert.equal(second.reason, 'warning_already_sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channelId, 'alerts-1');
});
