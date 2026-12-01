import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  EMBED_COLORS,
  buildNoticeDiscordPayload,
} from '../../discord-bot/src/message-formatting.mjs';
import { sendDiscordChannelMessage } from '../../../scripts/lib/discord-post.mjs';

const DEFAULT_STATE_PATH = 'data/runtime/product-video-agent/r2-publication-alert-state.json';

function normalizeText(value) {
  return String(value || '').trim();
}
async function readState(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return {};
    throw error;
  }
}

async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

function percentage(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
}

export function buildR2UsageWarningPayload(assessment = {}) {
  return buildNoticeDiscordPayload({
    title: 'Cloudflare R2 free-tier guard warning',
    description: 'Temporary publication media remains enabled, but usage crossed the early warning threshold.',
    color: EMBED_COLORS.alert,
    fields: [
      { name: 'Highest projected usage', value: percentage(assessment.highestRatio), inline: true },
      { name: 'Automatic stop threshold', value: '80.0%', inline: true },
      {
        name: 'Projected storage',
        value: `${Number(assessment.projected?.storageBytes || 0).toLocaleString('en-US')} bytes`,
        inline: false,
      },
      {
        name: 'Projected operations',
        value: `Class A: ${Number(assessment.projected?.classAOperations || 0).toLocaleString('en-US')}\nClass B: ${Number(assessment.projected?.classBOperations || 0).toLocaleString('en-US')}`,
        inline: false,
      },
      ...(assessment.analyticsStale
        ? [{ name: 'Analytics', value: 'Cloudflare snapshot is stale; local usage was applied conservatively.', inline: false }]
        : []),
    ],
    footerText: 'O.R.I.O.N. publication-media usage guard',
    allowedMentions: { parse: [] },
  });
}

export async function maybeDeliverR2UsageWarning({
  staged = {},
  runtimeConfig = {},
  projectRoot = process.cwd(),
  asOf = new Date().toISOString(),
  statePath = '',
  sendDiscordMessage = sendDiscordChannelMessage,
} = {}) {
  if (staged.provider !== 'cloudflare_r2' || staged.usageWarning !== true) {
    return { posted: false, reason: 'warning_not_due' };
  }
  const assessment = staged.usageAssessment || {};
  const month = String(asOf).slice(0, 7);
  const band = Math.floor(Number(assessment.highestRatio || 0) * 10) / 10;
  const fingerprint = `${month}:${band.toFixed(1)}`;
  const resolvedStatePath = resolve(projectRoot, statePath || DEFAULT_STATE_PATH);
  let state;
  try {
    state = await readState(resolvedStatePath);
  } catch (error) {
    return { posted: false, reason: 'warning_state_read_failed', error: error.message || String(error) };
  }
  if (state.last_fingerprint === fingerprint) {
    return { posted: false, reason: 'warning_already_sent' };
  }
  const alertsChannelId = normalizeText(runtimeConfig?.channelIds?.alerts);
  if (!alertsChannelId) return { posted: false, reason: 'alerts_channel_missing' };

  let delivery;
  try {
    delivery = await sendDiscordMessage(
      runtimeConfig,
      alertsChannelId,
      buildR2UsageWarningPayload(assessment),
      { explicit: true },
    );
  } catch (error) {
    return { posted: false, reason: 'discord_exception', error: error.message || String(error) };
  }
  if (delivery?.posted !== true) {
    return {
      posted: false,
      reason: normalizeText(delivery?.reason || delivery?.error) || 'discord_delivery_failed',
    };
  }
  try {
    await writeState(resolvedStatePath, {
      last_fingerprint: fingerprint,
      last_ratio: Number(assessment.highestRatio || 0),
      alerted_at: asOf,
      channel_id: delivery.channelId || alertsChannelId,
      message_id: delivery.messageId || '',
    });
    return { posted: true, reason: 'warning_sent', messageId: delivery.messageId || '' };
  } catch (error) {
    return {
      posted: true,
      reason: 'warning_sent_state_write_failed',
      messageId: delivery.messageId || '',
      error: error.message || String(error),
    };
  }
}
