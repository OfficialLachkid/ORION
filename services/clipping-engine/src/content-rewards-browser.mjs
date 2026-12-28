import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  evaluateInspectionJoinAuthorization,
  evaluateMarketplaceAutomation,
} from './automation-policy.mjs';
import {
  buildLinkedEvidencePageRunCode,
  collectLinkedCampaignEvidence,
  resolveLinkedEvidenceSettings,
} from './linked-campaign-evidence.mjs';

export function parsePlaywrightCliJson(value) {
  try {
    return JSON.parse(String(value || '').trim());
  } catch {
    return null;
  }
}

export function runPlaywrightCli(executable, args, options = {}) {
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
    maxScrollPassesPerRun: Number(settings.max_scroll_passes_per_run || 20),
    maxRuntimeSecondsPerRun: Number(settings.max_runtime_seconds_per_run || 60),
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

export function buildContentRewardsDiscoveryRunCode({
  allowedOrigins,
  includeTerms = [],
  excludeTerms = [],
  limit = 500,
  maxScrollPasses = 20,
  maxRuntimeMs = 60_000,
}) {
  const boundedLimit = Math.max(1, Math.min(1000, Number(limit || 500)));
  const boundedScrollPasses = Math.max(1, Math.min(100, Number(maxScrollPasses || 20)));
  const boundedRuntimeMs = Math.max(10_000, Math.min(600_000, Number(maxRuntimeMs || 60_000)));
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const includeTerms = ${JSON.stringify(includeTerms || [])}.map((value) => String(value).toLowerCase());
    const excludeTerms = ${JSON.stringify(excludeTerms || [])}.map((value) => String(value).toLowerCase());
    const limit = ${boundedLimit};
    const maxScrollPasses = ${boundedScrollPasses};
    const maxRuntimeMs = ${boundedRuntimeMs};
    const startedAt = Date.now();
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
    let unchangedPasses = 0;
    let previousLinkCount = 0;
    for (let pass = 0; pass < maxScrollPasses && Date.now() - startedAt < maxRuntimeMs; pass += 1) {
      const linkCount = await page.locator('a[href*="/c/campaigns/"]').count().catch(() => 0);
      if (linkCount >= limit) break;
      unchangedPasses = linkCount === previousLinkCount ? unchangedPasses + 1 : 0;
      if (unchangedPasses >= 3) break;
      previousLinkCount = linkCount;
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await page.waitForTimeout(500);
    }
    const candidates = await page.evaluate(({ includeTerms: includes, excludeTerms: excludes, limit: maximum }) => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const campaignLinks = Array.from(document.querySelectorAll('a[href*="/c/campaigns/"]'));
      const seen = new Set();
      const rows = [];
      for (const link of campaignLinks) {
        const href = link.href;
        if (!href || seen.has(href)) continue;
        const linkLabel = normalize(link.innerText);
        if (!linkLabel || /^(?:join campaign|apply|apply now|submit application|view campaign|show campaign|preview campaign)$/i.test(linkLabel)) continue;
        const card = link.closest('article, li, [role="listitem"], [class*="card" i], [class*="campaign" i]') || link;
        const text = normalize(card?.innerText || link.innerText || '');
        const collection = link.closest('section');
        const collectionLink = Array.from(collection?.querySelectorAll('a[href*="/c/discover/"]') || [])
          .find((item) => /see all/i.test(normalize(item.textContent)))
          || collection?.querySelector('a[href*="/c/discover/"]');
        const collectionLabel = normalize(
          collection?.querySelector('h1,h2,h3,h4,[role="heading"]')?.textContent || '',
        );
        const collectionUrl = String(collectionLink?.href || '');
        const lower = text.toLowerCase();
        if (includes.length > 0 && !includes.some((term) => lower.includes(term))) continue;
        if (excludes.some((term) => lower.includes(term))) continue;
        const title = normalize(
          card?.querySelector('h1,h2,h3,h4')?.textContent
          || linkLabel,
        );
        if (!title || title.length > 500) continue;
        seen.add(href);
        rows.push({
          source_url: href,
          title,
          observed_text: text.slice(0, 12000),
          collection_label: collectionLabel.slice(0, 500),
          collection_url: collectionUrl.slice(0, 2000),
          access_mode: 'unknown',
        });
        if (rows.length >= maximum) break;
      }
      return rows;
    }, { includeTerms, excludeTerms, limit });
    return {
      status: 'discovered',
      url: page.url(),
      candidates,
      scan: { elapsed_ms: Date.now() - startedAt, candidate_limit: limit },
    };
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
      const title = normalize(document.querySelector('h1')?.textContent || document.title || '');
      const bodyLines = String(document.body?.innerText || '')
        .split(/\\r?\\n/g)
        .map(normalize)
        .filter(Boolean);
      let body = bodyLines.join('\\n');
      const titleOffset = title ? body.indexOf(title) : -1;
      if (titleOffset >= 0) body = body.slice(titleOffset);
      const stopOffsets = [
        '\\nMore from ',
        '\\nSimilar live campaigns',
        '\\nChat\\nContent Rewards Support',
      ].map((marker) => body.indexOf(marker)).filter((offset) => offset > 0);
      if (stopOffsets.length > 0) body = body.slice(0, Math.min(...stopOffsets));
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map((link) => ({ label: normalize(link.innerText), url: link.href }))
        .filter((link) => /^https:\\/\\//i.test(link.url))
        .filter((link, index, all) => all.findIndex((item) => item.url === link.url) === index)
        .slice(0, 100);
      const joinVisible = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter((element) => /^join campaign$/i.test(normalize(element.textContent)));
      const applyVisible = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter((element) => /^(?:apply|apply now|submit application)$/i.test(normalize(element.textContent)));
      const hiddenEvidence = /visible once you join|join to view|join campaign to view/i.test(body);
      const privateEvidence = /\b(?:private campaign|invite[ -]only|invitation[ -]only)\b/i.test(body);
      const applicationEvidence = /\b(?:application required|apply to join|request access)\b/i.test(body);
      const accessSignals = [joinVisible.length > 0, applyVisible.length > 0 || applicationEvidence, privateEvidence]
        .filter(Boolean).length;
      const accessMode = accessSignals !== 1
        ? 'unknown'
        : joinVisible.length > 0
          ? 'open'
          : applyVisible.length > 0 || applicationEvidence
            ? 'application_only'
            : 'private';
      return {
        title,
        body: body.slice(0, 30000),
        links,
        joinVisible: joinVisible.length > 0,
        applyVisible: applyVisible.length > 0,
        hiddenEvidence,
        privateEvidence,
        applicationEvidence,
        access_mode: accessMode,
      };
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
  cliRunner = runPlaywrightCli,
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
    const outer = parsePlaywrightCliJson(result.stdout) || {};
    const payload = typeof outer.result === 'string' ? (parsePlaywrightCliJson(outer.result) || {}) : outer;
    if (payload.status !== 'inspected') return { ...payload, capability };

    const linkedEvidenceSettings = resolveLinkedEvidenceSettings(marketplace);
    const linkedEvidence = await collectLinkedCampaignEvidence({
      initialLinks: payload.links,
      settings: linkedEvidenceSettings,
      readPage: async (targetUrl) => {
        const evidenceResult = cliRunner(settings.executable, [
          '-s', settings.sessionName,
          'run-code', buildLinkedEvidencePageRunCode({
            targetUrl,
            settings: linkedEvidenceSettings,
          }),
          '--json',
        ], { cwd, env, timeoutMs: 60_000 });
        if (!evidenceResult.ok) return { status: 'browser_run_failed' };
        const evidenceOuter = parsePlaywrightCliJson(evidenceResult.stdout) || {};
        return typeof evidenceOuter.result === 'string'
          ? (parsePlaywrightCliJson(evidenceOuter.result) || { status: 'invalid_browser_result' })
          : evidenceOuter;
      },
    });
    const evidenceLinks = linkedEvidence.sections.map((section) => ({
      label: `Campaign guideline: ${section.title}`,
      url: section.source_url,
    }));
    const combinedLinks = [
      ...(payload.links || []),
      ...evidenceLinks,
      ...linkedEvidence.supporting_links,
    ].filter((link, index, all) => (
      all.findIndex((item) => item.url === link.url) === index
    )).slice(0, 100);
    if (linkedEvidence.status === 'incomplete') {
      return {
        ...payload,
        status: 'linked_evidence_incomplete',
        links: combinedLinks,
        evidenceSections: linkedEvidence.sections,
        linkedEvidence,
        capability,
      };
    }
    return {
      ...payload,
      links: combinedLinks,
      evidenceSections: linkedEvidence.sections,
      linkedEvidence,
      capability,
    };
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd, env, timeoutMs: 15_000,
    });
  }
}

export async function runContentRewardsDiscovery({
  marketplace,
  searchProfile = null,
  approval,
  expectedRevision,
  env = process.env,
  asOf = new Date(),
  cliRunner = runPlaywrightCli,
  fsExists,
  cwd = process.cwd(),
  limit = 500,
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
      includeTerms: searchProfile?.topic?.include_terms || [],
      excludeTerms: searchProfile?.topic?.exclude_terms || [],
      limit,
      maxScrollPasses: settings.maxScrollPassesPerRun,
      maxRuntimeMs: settings.maxRuntimeSecondsPerRun * 1000,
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
    const outer = parsePlaywrightCliJson(result.stdout) || {};
    const payload = typeof outer.result === 'string' ? (parsePlaywrightCliJson(outer.result) || {}) : outer;
    return {
      status: String(payload.status || 'unknown'),
      candidates: Array.isArray(payload.candidates)
        ? payload.candidates.slice(0, Math.min(1000, limit))
        : [],
      sourceUrl: String(payload.url || settings.startUrl),
      scan: payload.scan || null,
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

export function buildContentRewardsInspectionJoinRunCode({ allowedOrigins, campaignUrl }) {
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const expectedUrl = ${JSON.stringify(campaignUrl)};
    const normalizeUrl = (value) => String(value || '').replace(/\\\/$/u, '');
    const observe = async () => page.evaluate(() => {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const isActionableControl = (element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0
          && rect.height > 0
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && element.getAttribute('aria-hidden') !== 'true'
          && element.getAttribute('aria-disabled') !== 'true'
          && !element.disabled;
      };
      const body = normalize(document.body?.innerText || '');
      const joinButtons = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter((element) => /^join campaign$/i.test(normalize(element.textContent)))
        .filter(isActionableControl);
      const applyButtons = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter((element) => /^(?:apply|apply now|submit application)$/i.test(normalize(element.textContent)))
        .filter(isActionableControl);
      const dialog = document.querySelector('[role="dialog"], dialog[open]');
      const confirmationVisible = Boolean(dialog && /join campaign/i.test(normalize(dialog.textContent)));
      return {
        body: body.slice(0, 12000),
        join_button_count: joinButtons.length,
        apply_button_count: applyButtons.length,
        application_evidence: /\b(?:application required|apply to join|request access)\b/i.test(body),
        private_evidence: /\b(?:private campaign|invite[ -]only|invitation[ -]only)\b/i.test(body),
        hidden_evidence: /visible once you join|join to view|join campaign to view/i.test(body),
        confirmation_visible: confirmationVisible,
        confirmation_text: confirmationVisible ? normalize(dialog.textContent).slice(0, 2000) : '',
        confirmation_button_labels: confirmationVisible
          ? Array.from(dialog.querySelectorAll('button, [role="button"]'))
            .map((element) => normalize(element.textContent).slice(0, 200))
            .filter(Boolean)
            .slice(0, 10)
          : [],
      };
    });
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const location = await page.evaluate(() => ({ origin: location.origin, href: location.href }))
      .catch(() => ({ origin: '', href: '' }));
    if (!allowedOrigins.includes(location.origin) || normalizeUrl(location.href) !== normalizeUrl(expectedUrl)) {
      return { status: 'blocked_target', url: page.url(), join_attempted: false };
    }
    const before = await observe();
    if (/sign in|send you a 6 digit code|continue with google/i.test(before.body)) {
      return { status: 'login_required', url: page.url(), join_attempted: false, before };
    }
    if (before.private_evidence) {
      return { status: 'private_campaign', url: page.url(), join_attempted: false, before };
    }
    if (before.apply_button_count > 0 || before.application_evidence) {
      return { status: 'application_required', url: page.url(), join_attempted: false, before };
    }
    if (!before.hidden_evidence && before.join_button_count === 0) {
      return { status: 'already_joined', url: page.url(), join_attempted: false, before };
    }
    if (!before.hidden_evidence || before.join_button_count < 1 || before.join_button_count > 2) {
      return { status: 'ambiguous_precondition', url: page.url(), join_attempted: false, before };
    }
    const buttons = page.getByRole('button', { name: /^Join Campaign$/i });
    const buttonCount = await buttons.count().catch(() => 0);
    if (buttonCount < 1 || buttonCount > 2 || buttonCount !== before.join_button_count) {
      return { status: 'ambiguous_precondition', url: page.url(), join_attempted: false, before };
    }
    await buttons.first().click({ timeout: 10000 });
    await page.waitForTimeout(1500);
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const after = await observe();
    if (/sign in|send you a 6 digit code|continue with google/i.test(after.body)) {
      return { status: 'login_required_after_attempt', url: page.url(), join_attempted: true, before, after };
    }
    if (after.confirmation_visible) {
      return { status: 'confirmation_contract_unverified', url: page.url(), join_attempted: true, before, after };
    }
    if (!after.hidden_evidence && after.join_button_count === 0) {
      return { status: 'joined_and_verified', url: page.url(), join_attempted: true, before, after };
    }
    return { status: 'ambiguous_after_attempt', url: page.url(), join_attempted: true, before, after };
  }`;
}

function validateInspectionJoinIntent(intent, campaignUrl, policyRevision) {
  if (intent?.job_type !== 'join_campaign_for_inspection' || intent?.status !== 'running') {
    throw new Error('Inspection join requires a claimed running join_campaign_for_inspection job.');
  }
  if (!intent.claim_token || !intent.idempotency_key) {
    throw new Error('Inspection join requires a claim token and idempotency key.');
  }
  if (intent?.input_ref?.campaign_url !== campaignUrl
      || intent?.input_ref?.policy_revision !== policyRevision) {
    throw new Error('Inspection join intent does not match the campaign URL and policy revision.');
  }
  if (intent?.input_ref?.access_mode !== 'open') {
    throw new Error('Inspection join requires deterministic open campaign access evidence.');
  }
}

export async function runContentRewardsInspectionJoin({
  marketplace,
  campaignUrl,
  expectedRevision,
  intent,
  env = process.env,
  asOf = new Date(),
  cliRunner = runPlaywrightCli,
  fsExists = existsSync,
  cwd = process.cwd(),
} = {}) {
  const policy = evaluateInspectionJoinAuthorization({ marketplace, expectedRevision, asOf });
  const settings = resolveContentRewardsBrowserSettings(marketplace, env);
  if (!policy.allowed) return { status: 'blocked', policy, settings };
  validateInspectionJoinIntent(intent, campaignUrl, expectedRevision);
  if (!settings.profileDir) return { status: 'blocked', reason: 'browser_profile_not_configured', policy, settings };
  if (!fsExists(settings.profileDir)) return { status: 'blocked', reason: 'browser_profile_missing', policy, settings };
  const target = new URL(campaignUrl);
  if (target.protocol !== 'https:' || target.username || target.password
      || !settings.allowedOrigins.includes(target.origin)
      || !/^\/c\/campaigns\/[^/]+\/?$/u.test(target.pathname)) {
    return { status: 'blocked_target', policy, sourceUrl: target.toString() };
  }

  const openArgs = [
    '-s', settings.sessionName,
    'open', target.toString(),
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
      policy,
      error: opened.stderr || opened.stdout || opened.error,
      receipt: {
        schema_version: '1.0',
        action: 'join_campaign_for_inspection',
        campaign_url: target.toString(),
        access_mode: 'open',
        policy_revision: expectedRevision,
        idempotency_key: intent.idempotency_key,
        observed_at: asOf.toISOString(),
        join_attempted: false,
        readback_status: 'browser_open_failed',
      },
    };
  }
  try {
    const result = cliRunner(settings.executable, [
      '-s', settings.sessionName,
      'run-code', buildContentRewardsInspectionJoinRunCode({
        allowedOrigins: settings.allowedOrigins,
        campaignUrl: target.toString(),
      }),
      '--json',
    ], { cwd, env, timeoutMs: 120_000 });
    if (!result.ok) {
      return { status: 'browser_run_failed', policy, error: result.stderr || result.stdout || result.error };
    }
    const outer = parsePlaywrightCliJson(result.stdout) || {};
    const payload = typeof outer.result === 'string' ? (parsePlaywrightCliJson(outer.result) || {}) : outer;
    return {
      status: String(payload.status || 'unknown'),
      receipt: {
        schema_version: '1.0',
        action: 'join_campaign_for_inspection',
        campaign_url: target.toString(),
        access_mode: 'open',
        policy_revision: expectedRevision,
        idempotency_key: intent.idempotency_key,
        observed_at: asOf.toISOString(),
        join_attempted: payload.join_attempted === true,
        readback_status: String(payload.status || 'unknown'),
      },
      observed: {
        before: payload.before || null,
        after: payload.after || null,
      },
      policy,
    };
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd, env, timeoutMs: 15_000,
    });
  }
}
