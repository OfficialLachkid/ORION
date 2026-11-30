import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { test } from 'node:test';

const databaseUrl = String(process.env.CLIPPING_TEST_DATABASE_URL || '').trim();
const integrationTest = databaseUrl ? test : test.skip;

function runPsql(sql, options = {}) {
  const args = [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-At'];
  if (options.file) args.push('-f', resolve(process.cwd(), options.file));
  else args.push('-c', sql);
  const result = spawnSync('psql', args, { encoding: 'utf8' });
  if (result.status !== 0 || result.error) {
    const error = new Error(String(result.stderr || result.stdout || result.error?.message || 'psql failed').trim());
    error.exitCode = result.status;
    throw error;
  }
  return String(result.stdout || '').trim();
}

function runPsqlAsync(sql) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('psql', [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(stderr || stdout || `psql exited ${code}`));
      else resolvePromise(stdout.trim());
    });
  });
}

integrationTest('disposable Postgres proves clipping claims, leases, decisions and grants', {
  timeout: 60_000,
}, async () => {
  const parsedUrl = new URL(databaseUrl);
  assert.match(parsedUrl.pathname, /clipping_test/u, 'Integration test refuses to reset a non-test database.');
  assert.equal(process.env.CLIPPING_TEST_ALLOW_RESET, '1');
  const migrationPaths = [
    'supabase/migrations/20261124_create_orion_jobs_and_clipping_campaigns.sql',
    'supabase/migrations/20261130_create_clipping_campaign_decisions.sql',
  ];

  runPsql(`
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
    end
    $$;
  `);
  for (const file of migrationPaths) runPsql('', { file });
  for (const file of migrationPaths) runPsql('', { file });
  runPsql('truncate public.clipping_campaign_decisions, public.clipping_campaigns, public.orion_jobs restart identity cascade');

  const jobId = runPsql(`
    insert into public.orion_jobs (
      namespace, job_type, subject_id, idempotency_key, input_revision
    ) values ('clipping', 'qualify_campaign', 'campaign-1', 'idem-1', 'revision-1')
    returning id;
  `).split('\n')[0];
  const claimOutputs = await Promise.all([
    runPsqlAsync("select id || '|' || claim_token from public.claim_orion_jobs('clipping', 'worker-a', 1, 900)"),
    runPsqlAsync("select id || '|' || claim_token from public.claim_orion_jobs('clipping', 'worker-b', 1, 900)"),
  ]);
  const claims = claimOutputs.filter(Boolean);
  assert.equal(claims.length, 1);
  const [claimedJobId, claimToken] = claims[0].split('|');
  assert.equal(claimedJobId, jobId);

  assert.equal(
    runPsql(`select public.heartbeat_orion_job('${jobId}', '00000000-0000-0000-0000-000000000000', 900);`),
    'f',
  );
  runPsql(`update public.orion_jobs set lease_expires_at = timezone('utc', now()) - interval '1 second' where id = '${jobId}';`);
  assert.equal(
    runPsql(`select public.heartbeat_orion_job('${jobId}', '${claimToken}', 900);`),
    'f',
  );
  const recovered = runPsql("select id || '|' || status from public.recover_stale_orion_jobs('clipping', 25, 0);");
  assert.equal(recovered, `${jobId}|retry`);

  assert.throws(() => runPsql(`
    insert into public.orion_jobs (
      namespace, job_type, subject_id, idempotency_key, input_revision
    ) values ('clipping', 'qualify_campaign', 'campaign-2', 'idem-1', 'revision-2');
  `), /duplicate key value/u);

  const campaignId = runPsql(`
    insert into public.clipping_campaigns (
      marketplace_key, external_campaign_id, search_profile_key, source_url, revision_hash
    ) values (
      'content-rewards', 'foltyn-gta-6', 'gaming-gta-vi-pilot',
      'https://contentrewards.com/c/campaigns/foltyn-gta-6', repeat('a', 64)
    ) returning id;
  `).split('\n')[0];
  runPsql(`
    insert into public.clipping_campaign_decisions (
      campaign_id, revision_hash, decision, operator_id
    ) values ('${campaignId}', repeat('a', 64), 'accepted', 'operator-1');
  `);
  assert.throws(() => runPsql(`
    insert into public.clipping_campaign_decisions (
      campaign_id, revision_hash, decision, operator_id
    ) values ('${campaignId}', repeat('a', 64), 'accepted', 'operator-2');
  `), /duplicate key value/u);

  assert.equal(runPsql(`
    select concat_ws('|',
      has_table_privilege('anon', 'public.orion_jobs', 'select'),
      has_table_privilege('authenticated', 'public.clipping_campaigns', 'select'),
      has_table_privilege('service_role', 'public.orion_jobs', 'select'),
      has_table_privilege('service_role', 'public.clipping_campaign_decisions', 'insert')
    );
  `), 'false|false|true|true');
});
