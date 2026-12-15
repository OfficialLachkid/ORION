import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InstagramTokenRefreshError,
  fingerprintInstagramToken,
  maintainInstagramAccessTokens,
  refreshInstagramLongLivedToken,
  resolveInstagramTokenAccounts,
} from '../src/instagram-token-refresh.mjs';

function profile({
  id = 'channel-one',
  name = 'Channel One',
  status = 'active',
  accountKey = 'channel-one-instagram',
  tokenEnv = 'INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN',
  userId = 'user-one',
  username = 'channelone',
} = {}) {
  return {
    id,
    name,
    status,
    metadata: {
      publisher: {
        targets: [{
          platform: 'instagram_reels',
          account_key: accountKey,
          enabled: true,
          instagram: {
            access_token_env: tokenEnv,
            user_id: userId,
            expected_username: username,
          },
        }],
      },
    },
  };
}

async function withTempDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'orion-instagram-token-test-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('Instagram token accounts are discovered dynamically, including configured paused channels', () => {
  const profiles = [
    profile(),
    profile({
      id: 'channel-two',
      name: 'Channel Two',
      status: 'paused',
      accountKey: 'channel-two-instagram',
      tokenEnv: 'INSTAGRAM_CHANNEL_TWO_ACCESS_TOKEN',
      userId: 'user-two',
      username: 'channeltwo',
    }),
  ];
  const accounts = resolveInstagramTokenAccounts(profiles);

  assert.deepEqual(accounts.map((account) => account.accountKey), [
    'channel-one-instagram',
    'channel-two-instagram',
  ]);
  assert.deepEqual(accounts.map((account) => account.tokenEnv), [
    'INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN',
    'INSTAGRAM_CHANNEL_TWO_ACCESS_TOKEN',
  ]);
  assert.equal(Object.hasOwn(accounts[0], 'token'), false);
});

test('accounts first observed on different dates receive independent refresh deadlines', async () => {
  await withTempDirectory(async (directory) => {
    const statePath = join(directory, 'state.json');
    const envPath = join(directory, '.env');
    const firstProfile = profile();
    const secondProfile = profile({
      id: 'channel-two',
      name: 'Channel Two',
      accountKey: 'channel-two-instagram',
      tokenEnv: 'INSTAGRAM_CHANNEL_TWO_ACCESS_TOKEN',
      userId: 'user-two',
      username: 'channeltwo',
    });
    const runtimeConfig = {
      env: { INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN: 'token-one' },
      channelIds: {},
    };
    const options = {
      statePath,
      envPath,
      verifyIdentity: async () => ({}),
    };

    await maintainInstagramAccessTokens({
      profiles: [firstProfile],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-01T08:00:00.000Z',
    }, options);
    runtimeConfig.env.INSTAGRAM_CHANNEL_TWO_ACCESS_TOKEN = 'token-two';
    await maintainInstagramAccessTokens({
      profiles: [firstProfile, secondProfile],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-02T08:00:00.000Z',
    }, options);

    const accounts = JSON.parse(await readFile(statePath, 'utf8')).accounts;
    assert.equal(
      accounts.INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN.next_refresh_at,
      '2026-12-02T10:00:00.000Z',
    );
    assert.equal(
      accounts.INSTAGRAM_CHANNEL_TWO_ACCESS_TOKEN.next_refresh_at,
      '2026-12-03T10:00:00.000Z',
    );
  });
});

test('new Instagram tokens are identity-verified and scheduled independently without storing secrets', async () => {
  await withTempDirectory(async (directory) => {
    const statePath = join(directory, 'state.json');
    const envPath = join(directory, '.env');
    const runtimeConfig = {
      env: { INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN: 'secret-token-one' },
      channelIds: {},
    };
    const results = await maintainInstagramAccessTokens({
      profiles: [profile()],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-15T12:00:00.000Z',
    }, {
      statePath,
      envPath,
      verifyIdentity: async (account, token) => {
        assert.equal(account.accountKey, 'channel-one-instagram');
        assert.equal(token, 'secret-token-one');
        return { userId: 'user-one', username: 'channelone' };
      },
    });

    assert.deepEqual(results, [{
      account_key: 'channel-one-instagram',
      action: 'token_registered',
    }]);
    const stateText = await readFile(statePath, 'utf8');
    const state = JSON.parse(stateText);
    const accountState = state.accounts.INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN;
    assert.equal(stateText.includes('secret-token-one'), false);
    assert.equal(accountState.token_fingerprint, fingerprintInstagramToken('secret-token-one'));
    assert.equal(accountState.first_observed_at, '2026-12-15T12:00:00.000Z');
    assert.equal(accountState.next_refresh_at, '2026-12-16T14:00:00.000Z');
  });
});

test('a due Instagram token is refreshed, verified, atomically persisted, and rescheduled from expires_in', async () => {
  await withTempDirectory(async (directory) => {
    const statePath = join(directory, 'state.json');
    const envPath = join(directory, '.env');
    const runtimeConfig = {
      env: { INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN: 'old-token' },
      channelIds: {},
    };
    const options = {
      statePath,
      envPath,
      verifyIdentity: async () => ({ userId: 'user-one', username: 'channelone' }),
      refreshToken: async (token) => {
        assert.equal(token, 'old-token');
        return { accessToken: 'new-token', expiresIn: 60 * 24 * 60 * 60 };
      },
    };

    await maintainInstagramAccessTokens({
      profiles: [profile()],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-15T12:00:00.000Z',
    }, options);
    await writeFile(envPath, 'UNRELATED=value\nINSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN=old-token\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    const results = await maintainInstagramAccessTokens({
      profiles: [profile()],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-16T15:00:00.000Z',
    }, options);

    assert.equal(results[0].action, 'token_refreshed');
    assert.equal(runtimeConfig.env.INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN, 'new-token');
    assert.equal(
      await readFile(envPath, 'utf8'),
      'UNRELATED=value\nINSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN=new-token\n',
    );
    const stateText = await readFile(statePath, 'utf8');
    assert.equal(stateText.includes('old-token'), false);
    assert.equal(stateText.includes('new-token'), false);
    const state = JSON.parse(stateText).accounts.INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN;
    assert.equal(state.expiry_source, 'instagram_refresh_response');
    assert.equal(state.expires_at, '2027-02-14T15:00:00.000Z');
    assert.equal(state.failure_count, 0);
  });
});

test('a failed refreshed-token identity check never replaces the existing token', async () => {
  await withTempDirectory(async (directory) => {
    const statePath = join(directory, 'state.json');
    const envPath = join(directory, '.env');
    const runtimeConfig = {
      env: { INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN: 'old-token' },
      channelIds: {},
    };
    let verificationCount = 0;
    let persisted = false;
    const options = {
      statePath,
      envPath,
      verifyIdentity: async () => {
        verificationCount += 1;
        if (verificationCount > 1) {
          throw new InstagramTokenRefreshError('wrong account', {
            code: 'instagram_token_identity_mismatch',
            classification: 'reauth_required',
          });
        }
      },
      refreshToken: async () => ({ accessToken: 'wrong-token', expiresIn: 5_184_000 }),
      persistEnvValues: () => {
        persisted = true;
      },
      alertImpl: async () => ({ posted: true }),
    };

    await maintainInstagramAccessTokens({
      profiles: [profile()],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-15T12:00:00.000Z',
    }, options);
    const results = await maintainInstagramAccessTokens({
      profiles: [profile()],
      runtimeConfig,
      projectRoot: directory,
      asOf: '2026-12-16T15:00:00.000Z',
    }, options);

    assert.equal(persisted, false);
    assert.equal(runtimeConfig.env.INSTAGRAM_CHANNEL_ONE_ACCESS_TOKEN, 'old-token');
    assert.deepEqual(results[0], {
      account_key: 'channel-one-instagram',
      action: 'token_refresh_failed',
      classification: 'reauth_required',
      error_code: 'instagram_token_identity_mismatch',
      alerted: true,
    });
  });
});

test('Instagram refresh uses the documented refresh endpoint without exposing the token in errors', async () => {
  let requestUrl = '';
  const result = await refreshInstagramLongLivedToken('private-token', {
    fetchImpl: async (url) => {
      requestUrl = String(url);
      return new Response(JSON.stringify({ access_token: 'refreshed-token', expires_in: 5_184_000 }), {
        status: 200,
      });
    },
  });

  const parsed = new URL(requestUrl);
  assert.equal(parsed.pathname, '/refresh_access_token');
  assert.equal(parsed.searchParams.get('grant_type'), 'ig_refresh_token');
  assert.equal(parsed.searchParams.get('access_token'), 'private-token');
  assert.deepEqual(result, { accessToken: 'refreshed-token', expiresIn: 5_184_000 });

  await assert.rejects(
    refreshInstagramLongLivedToken('private-token', {
      fetchImpl: async () => new Response(JSON.stringify({
        error: { message: 'invalid private-token' },
      }), { status: 401 }),
    }),
    (error) => {
      assert.equal(error.classification, 'reauth_required');
      assert.equal(error.message.includes('private-token'), false);
      assert.match(error.message, /\[REDACTED\]/u);
      return true;
    },
  );
});
