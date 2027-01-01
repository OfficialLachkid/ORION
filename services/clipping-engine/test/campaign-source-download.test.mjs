import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  downloadCampaignSource,
  resolveCampaignDownloadUrl,
} from '../src/campaign-source-download.mjs';

const CDN_URL = 'https://crusercontent.com/assets/campaign-video.mp4';

test('download adapter accepts an individual Drive file, not a folder or creator page', () => {
  assert.equal(resolveCampaignDownloadUrl('https://drive.google.com/file/d/abc_123/view').toString(),
    'https://drive.google.com/uc?export=download&id=abc_123');
  assert.throws(() => resolveCampaignDownloadUrl('https://drive.google.com/drive/folders/abc_123'),
    /individual video or Google Drive file/u);
  assert.throws(() => resolveCampaignDownloadUrl('https://youtube.com/watch?v=abc'),
    /individual video or Google Drive file/u);
  assert.throws(() => resolveCampaignDownloadUrl('https://user:secret@crusercontent.com/video.mp4'),
    /individual video or Google Drive file/u);
  assert.throws(() => resolveCampaignDownloadUrl('https://evil.crusercontent.com/video.mp4'),
    /authorized download adapter/u);
});

test('download adapter streams a bounded video into T7-style quarantine', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-source-download-'));
  try {
    const calls = [];
    const result = await downloadCampaignSource({
      sourceUrl: CDN_URL, quarantineDirectory: directory, maximumBytes: 100,
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), redirect: options.redirect });
        return new Response(Buffer.from('video-bytes'), {
          headers: { 'content-type': 'video/mp4', 'content-length': '11' },
        });
      },
    });
    assert.equal(result.size_bytes, 11);
    assert.equal(result.extension, '.mp4');
    assert.equal(await readFile(result.path, 'utf8'), 'video-bytes');
    assert.deepEqual(calls, [{ url: CDN_URL, redirect: 'manual' }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('download adapter rejects HTML, untrusted redirects and oversized streams without residue', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orion-source-download-'));
  try {
    await assert.rejects(() => downloadCampaignSource({
      sourceUrl: CDN_URL, quarantineDirectory: directory, maximumBytes: 100,
      fetchImpl: async () => new Response('<html>login</html>', {
        headers: { 'content-type': 'text/html' },
      }),
    }), /did not return a video/u);
    await assert.rejects(() => downloadCampaignSource({
      sourceUrl: CDN_URL, quarantineDirectory: directory, maximumBytes: 100,
      fetchImpl: async () => new Response(null, {
        status: 302, headers: { location: 'https://127.0.0.1/secret.mp4' },
      }),
    }), /redirected outside/u);
    await assert.rejects(() => downloadCampaignSource({
      sourceUrl: CDN_URL, quarantineDirectory: directory, maximumBytes: 3,
      fetchImpl: async () => new Response(Buffer.from('too-large'), {
        headers: { 'content-type': 'video/mp4' },
      }),
    }), /streaming byte ceiling/u);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
