import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { evaluateMarketplaceAutomation } from './automation-policy.mjs';

function parseJson(value) {
  try {
    return JSON.parse(String(value || '').trim());
  } catch {
    return null;
  }
}

function defaultCliRunner(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    timeout: Number(options.timeoutMs || 120_000),
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
  });
  return {
    ok: result.status === 0 && !result.error,
    exitCode: result.status ?? null,
    stdout: String(result.stdout || '').trim(),
    stderr: String(result.stderr || '').trim(),
    error: result.error ? String(result.error.message || result.error) : '',
  };
}

export function resolveContentRewardsBrowserSettings(marketplace, env = process.env) {
  const settings = marketplace?.discovery_settings || {};
  const profileDir = String(env?.[settings.profile_dir_env] || '').trim();
  return {
    executable: String(env?.CLIPPING_BROWSER_EXECUTABLE || 'playwright-cli').trim(),
    browser: String(env?.CLIPPING_BROWSER_NAME || 'chrome').trim(),
    sessionName: String(env?.CLIPPING_CONTENT_REWARDS_SESSION || 'clipping-content-rewards').trim(),
    profileDir,
    startUrl: String(settings.start_url || '').trim(),
    allowedOrigins: settings.allowed_origins || [],
    maxPagesPerRun: Number(settings.max_pages_per_run || 1),
    headed: String(env?.CLIPPING_BROWSER_HEADED || '').toLowerCase() === 'true',
  };
}

export function probeContentRewardsBrowser({ marketplace, approval, expectedRevision, env, fsExists = existsSync, asOf }) {
  const policy = evaluateMarketplaceAutomation({
    marketplace,
    action: 'discovery',
    approval,
    expectedRevision,
    asOf,
  });
  const settings = resolveContentRewardsBrowserSettings(marketplace, env);
  if (!policy.allowed) return { canRun: false, reason: policy.reason, policy, settings };
  if (!settings.startUrl || settings.allowedOrigins.length === 0) {
    return { canRun: false, reason: 'browser_settings_missing', policy, settings };
  }
  if (!settings.profileDir) return { canRun: false, reason: 'browser_profile_not_configured', policy, settings };
  if (!fsExists(settings.profileDir)) return { canRun: false, reason: 'browser_profile_missing', policy, settings };
  return { canRun: true, reason: 'configured', policy, settings };
}

export function buildContentRewardsDiscoveryRunCode({ allowedOrigins, includeTerms, excludeTerms, limit = 25 }) {
  const boundedLimit = Math.max(1, Math.min(25, Number(limit || 25)));
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const includeTerms = ${JSON.stringify(includeTerms || [])}.map((value) => String(value).toLowerCase());
    const excludeTerms = ${JSON.stringify(excludeTerms || [])}.map((value) => String(value).toLowerCase());
    const limit = ${boundedLimit};
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const currentLocation = await page.evaluate(() => ({
      origin: window.location.origin,
      pathname: window.location.pathname,
    })).catch(() => ({ origin: '', pathname: '' }));
    if (!allowedOrigins.includes(currentLocation.origin)) {
      return { status: 'blocked_origin', url: page.url(), candidates: [] };
    }
    const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    if (/sign in|send you a 6 digit code|continue with google/i.test(bodyText) && /login|sign-in|enter/i.test(currentLocation.pathname)) {
      return { status: 'login_required', url: page.url(), candidates: [] };
    }
    const candidates = await page.evaluate(({ includeTerms: includes, excludeTerms: excludes, limit: maximum }) => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const campaignLinks = Array.from(document.querySelectorAll('a[href*="/campaign"], a[href*="/c/"]'));
      const seen = new Set();
      const rows = [];
      for (const link of campaignLinks) {
        const href = link.href;
        if (!href || seen.has(href)) continue;
        const card = link.closest('article, li, [role="listitem"], [class*="card" i], [class*="campaign" i]') || link.parentElement;
        const text = normalize(card?.innerText || link.innerText || '');
        const lower = text.toLowerCase();
        if (includes.length > 0 && !includes.some((term) => lower.includes(term))) continue;
        if (excludes.some((term) => lower.includes(term))) continue;
        const title = normalize(link.innerText || card?.querySelector('h1,h2,h3,h4')?.textContent || text.split('\\n')[0]);
        if (!title || title.length > 500) continue;
        seen.add(href);
        rows.push({ source_url: href, title, observed_text: text.slice(0, 12000) });
        if (rows.length >= maximum) break;
      }
      return rows;
    }, { includeTerms, excludeTerms, limit });
    return { status: 'discovered', url: page.url(), candidates };
  }`;
}

export function buildContentRewardsInspectionRunCode({ allowedOrigins }) {
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const currentLocation = await page.evaluate(() => ({
      origin: window.location.origin,
      pathname: window.location.pathname,
    })).catch(() => ({ origin: '', pathname: '' }));
    if (!allowedOrigins.includes(currentLocation.origin)) {
      return { status: 'blocked_origin', url: page.url() };
    }
    const snapshot = await page.evaluate(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const body = normalize(document.body?.innerText || '');
      const title = normalize(document.querySelector('h1')?.textContent || document.title || '');
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map((link) => ({ label: normalize(link.innerText), url: link.href }))
        .filter((link) => /^https:\\/\\//i.test(link.url))
        .filter((link, index, all) => all.findIndex((item) => item.url === link.url) === index)
        .slice(0, 100);
      const joinVisible = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .some((element) => /join campaign/i.test(normalize(element.textContent)));
      const hiddenEvidence = /visible once you join|join to view|join campaign to view/i.test(body);
      return { title, body: body.slice(0, 30000), links, joinVisible, hiddenEvidence };
    });
    if (/sign in|send you a 6 digit code|continue with google/i.test(snapshot.body) && /login|sign-in|enter/i.test(currentLocation.pathname)) {
      return { status: 'login_required', url: page.url(), ...snapshot };
    }
    return {
      status: snapshot.hiddenEvidence ? 'join_required' : 'inspected',
      url: page.url(),
      ...snapshot,
    };
  }`;
}

export async function runContentRewardsInspection({
  marketplace,
  campaignUrl,
  approval,
  expectedRevision,
  env = process.env,
  asOf = new Date(),
  cliRunner = defaultCliRunner,
  fsExists,
  cwd = process.cwd(),
} = {}) {
  const capability = probeContentRewardsBrowser({
    marketplace,
    approval,
    expectedRevision,
    env,
    asOf,
    ...(fsExists ? { fsExists } : {}),
  });
  if (!capability.canRun) return { status: 'blocked', capability };
  const { settings } = capability;
  const targetUrl = new URL(campaignUrl);
  if (!settings.allowedOrigins.includes(targetUrl.origin)) {
    return { status: 'blocked_origin', capability, sourceUrl: targetUrl.toString() };
  }
  const openArgs = [
    '-s', settings.sessionName,
    'open', targetUrl.toString(),
    '--browser', settings.browser,
    '--persistent',
    '--profile', settings.profileDir,
    '--json',
  ];
  if (settings.headed) openArgs.splice(openArgs.length - 1, 0, '--headed');
  const opened = cliRunner(settings.executable, openArgs, { cwd, env, timeoutMs: 90_000 });
  if (!opened.ok) {
    return { status: 'browser_open_failed', capability, error: opened.stderr || opened.stdout || opened.error };
  }
  try {
    const result = cliRunner(settings.executable, [
      '-s', settings.sessionName,
      'run-code', buildContentRewardsInspectionRunCode({ allowedOrigins: settings.allowedOrigins }),
      '--json',
    ], { cwd, env, timeoutMs: 120_000 });
    if (!result.ok) {
      return { status: 'browser_run_failed', capability, error: result.stderr || result.stdout || result.error };
    }
    const outer = parseJson(result.stdout) || {};
    const payload = typeof outer.result === 'string' ? (parseJson(outer.result) || {}) : outer;
    return { ...payload, capability };
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd, env, timeoutMs: 15_000,
    });
  }
}

export async function runContentRewardsDiscovery({
  marketplace,
  searchProfile,
  approval,
  expectedRevision,
  env = process.env,
  asOf = new Date(),
  cliRunner = defaultCliRunner,
  fsExists,
  cwd = process.cwd(),
  limit = 25,
} = {}) {
  const capability = probeContentRewardsBrowser({
    marketplace,
    approval,
    expectedRevision,
    env,
    asOf,
    ...(fsExists ? { fsExists } : {}),
  });
  if (!capability.canRun) return { status: 'blocked', candidates: [], capability };

  const { settings } = capability;
  const openArgs = [
    '-s', settings.sessionName,
    'open', settings.startUrl,
    '--browser', settings.browser,
    '--persistent',
    '--profile', settings.profileDir,
    '--json',
  ];
  if (settings.headed) openArgs.splice(openArgs.length - 1, 0, '--headed');
  const opened = cliRunner(settings.executable, openArgs, { cwd, env, timeoutMs: 90_000 });
  if (!opened.ok) {
    return {
      status: 'browser_open_failed',
      candidates: [],
      capability,
      error: opened.stderr || opened.stdout || opened.error,
    };
  }

  try {
    const runCode = buildContentRewardsDiscoveryRunCode({
      allowedOrigins: settings.allowedOrigins,
      includeTerms: searchProfile.topic.include_terms,
      excludeTerms: searchProfile.topic.exclude_terms,
      limit,
    });
    const result = cliRunner(settings.executable, [
      '-s', settings.sessionName,
      'run-code', runCode,
      '--json',
    ], { cwd, env, timeoutMs: 120_000 });
    if (!result.ok) {
      return {
        status: 'browser_run_failed',
        candidates: [],
        capability,
        error: result.stderr || result.stdout || result.error,
      };
    }
    const outer = parseJson(result.stdout) || {};
    const payload = typeof outer.result === 'string' ? (parseJson(outer.result) || {}) : outer;
    return {
      status: String(payload.status || 'unknown'),
      candidates: Array.isArray(payload.candidates) ? payload.candidates.slice(0, Math.min(25, limit)) : [],
      sourceUrl: String(payload.url || settings.startUrl),
      capability,
    };
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd,
      env,
      timeoutMs: 15_000,
    });
  }
}
