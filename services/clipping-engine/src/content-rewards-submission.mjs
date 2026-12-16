import { existsSync } from 'node:fs';
import { evaluateMarketplaceAutomation } from './automation-policy.mjs';
import {
  parsePlaywrightCliJson,
  runPlaywrightCli,
} from './content-rewards-browser.mjs';
import {
  MarketplaceSubmissionPreflightSchema,
  assertMarketplaceDestinationUrl,
  createMarketplaceSubmissionFormFingerprint,
  createMarketplaceSubmissionRequestHash,
  normalizeMarketplaceSubmissionRequest,
  validateMarketplaceSubmissionIntent,
} from './marketplace-submission-contract.mjs';

export function resolveContentRewardsSubmissionSettings(marketplace, env = process.env) {
  const settings = marketplace?.submission_settings || {};
  const profileDir = String(env?.[settings.profile_dir_env] || '').trim();
  return {
    executable: String(env?.CLIPPING_BROWSER_EXECUTABLE || 'playwright-cli').trim(),
    browser: String(env?.CLIPPING_BROWSER_NAME || 'chrome').trim(),
    sessionName: String(
      env?.CLIPPING_CONTENT_REWARDS_SUBMISSION_SESSION
      || env?.CLIPPING_CONTENT_REWARDS_SESSION
      || 'clipping-content-rewards',
    ).trim(),
    profileDir,
    allowedOrigins: settings.allowed_origins || [],
    supportedPlatforms: settings.supported_platforms || [],
    submissionsUrl: String(settings.submissions_url || '').trim(),
    campaignUrlTemplate: String(settings.campaign_url_template || '').trim(),
    recentPostMaxAgeMinutes: Number(settings.recent_post_max_age_minutes || 30),
    maxRuntimeSeconds: Number(settings.max_runtime_seconds || 120),
    headed: String(env?.CLIPPING_BROWSER_HEADED || '').toLowerCase() === 'true',
  };
}

function parseCliPayload(stdout) {
  const outer = parsePlaywrightCliJson(stdout) || {};
  return typeof outer.result === 'string'
    ? (parsePlaywrightCliJson(outer.result) || {})
    : outer;
}

function safeTarget(urlValue, settings, expectedPathPattern) {
  const target = new URL(urlValue);
  if (target.protocol !== 'https:' || target.username || target.password
      || !settings.allowedOrigins.includes(target.origin)
      || !expectedPathPattern.test(target.pathname)) {
    throw new Error('Content Rewards submission target is not an allowed campaign URL.');
  }
  return target;
}

function openArgs(settings, targetUrl) {
  const args = [
    '-s', settings.sessionName,
    'open', targetUrl,
    '--browser', settings.browser,
    '--persistent',
    '--profile', settings.profileDir,
    '--json',
  ];
  if (settings.headed) args.splice(args.length - 1, 0, '--headed');
  return args;
}

function blockedPreflight({ requestSha256, reason, settings, observed = {}, now }) {
  return MarketplaceSubmissionPreflightSchema.parse({
    schema: 'orion-marketplace-submission-preflight.v1',
    status: 'blocked',
    reason,
    request_sha256: requestSha256,
    form_fingerprint: null,
    form_contract: null,
    observed: {
      campaign_status: String(observed.campaign_status || ''),
      budget_text: String(observed.budget_text || ''),
      submit_control_count: Number(observed.submit_control_count || 0),
      link_field_count: Number(observed.link_field_count || 0),
      compliance_checkbox_count: Number(observed.compliance_checkbox_count || 0),
      final_submit_count: Number(observed.final_submit_count || 0),
      recent_post_max_age_minutes: settings.recentPostMaxAgeMinutes,
      linked_account_validation: 'url_ownership_checked_by_marketplace',
    },
    checked_at: now.toISOString(),
  });
}

export function buildContentRewardsSubmissionPreflightRunCode({
  allowedOrigins,
  campaignUrl,
  recentPostMaxAgeMinutes,
}) {
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const campaignUrl = ${JSON.stringify(campaignUrl)};
    const recentPostMaxAgeMinutes = ${Number(recentPostMaxAgeMinutes)};
    const normalize = (value) => String(value || '').replace(/\\p{Cf}/gu, '').replace(/\\s+/g, ' ').trim();
    const normalizeUrl = (value) => String(value || '').replace(/\\/$/u, '');
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const location = await page.evaluate(() => ({ origin: location.origin, href: location.href }));
    const body = normalize(await page.locator('body').innerText().catch(() => ''));
    if (!allowedOrigins.includes(location.origin) || normalizeUrl(location.href) !== normalizeUrl(campaignUrl)) {
      return { status: 'blocked_target' };
    }
    if (/sign in|send you a 6 digit code|continue with google/i.test(body)) {
      return { status: 'login_required' };
    }
    const joined = /\\bjoined\\b/i.test(body);
    const availability = /\\baccepting clips\\b/i.test(body)
      ? 'accepting'
      : /\\balmost full\\b/i.test(body) && /\\byou can still submit\\b/i.test(body)
        ? 'almost_full'
        : 'unknown';
    const campaignStatus = joined ? 'joined_' + availability : 'not_joined';
    const budgetMatch = body.match(/\\$[0-9,.]+\\s+(?:still up for grabs|remaining)/i);
    const submitControls = page.getByRole('button', { name: /^Submit clip$/i });
    const submitControlCount = await submitControls.count().catch(() => 0);
    const base = {
      campaign_status: campaignStatus,
      budget_text: normalize(budgetMatch?.[0] || ''),
      submit_control_count: submitControlCount,
    };
    if (!joined) return { status: 'campaign_not_joined', ...base };
    if (availability === 'unknown') return { status: 'campaign_not_accepting_clips', ...base };
    if (submitControlCount !== 1) return { status: 'ambiguous_submit_control', ...base };
    await submitControls.click({ timeout: 10000 });
    await page.waitForTimeout(1000);
    const dialog = page.getByRole('dialog', { name: /Submit clip/i });
    const dialogCount = await dialog.count().catch(() => 0);
    if (dialogCount !== 1) return { status: 'submission_dialog_missing', ...base };
    const dialogText = normalize(await dialog.innerText().catch(() => ''));
    const linkFields = dialog.getByRole('textbox', { name: /Clip link/i });
    const checkboxes = dialog.getByRole('checkbox', { name: /read the requirements/i });
    const finalButtons = dialog.getByRole('button', { name: /^Submit clip$/i });
    const [linkFieldCount, complianceCheckboxCount, finalSubmitCount] = await Promise.all([
      linkFields.count().catch(() => 0),
      checkboxes.count().catch(() => 0),
      finalButtons.count().catch(() => 0),
    ]);
    const observed = {
      ...base,
      link_field_count: linkFieldCount,
      compliance_checkbox_count: complianceCheckboxCount,
      final_submit_count: finalSubmitCount,
    };
    if (!/posted from one of your linked accounts/i.test(dialogText)) {
      return { status: 'linked_account_requirement_missing', ...observed };
    }
    const agePattern = new RegExp('posted within the last\\\\s+' + recentPostMaxAgeMinutes + '\\\\s+minutes?', 'i');
    if (!agePattern.test(dialogText)) return { status: 'post_age_contract_changed', ...observed };
    if (linkFieldCount !== 1 || complianceCheckboxCount !== 1 || finalSubmitCount !== 1) {
      return { status: 'submission_form_ambiguous', ...observed };
    }
    const complianceLabel = normalize(await checkboxes.getAttribute('aria-label').catch(() => ''))
      || normalize(await checkboxes.locator('xpath=..').innerText().catch(() => ''));
    return {
      status: 'ready',
      ...observed,
      form: {
        dialog_heading: 'Submit clip',
        link_field_label: 'Clip link',
        compliance_label: complianceLabel,
        submit_label: 'Submit clip',
      },
    };
  }`;
}

export function buildContentRewardsSubmissionExecuteRunCode({
  allowedOrigins,
  campaignUrl,
  submissionsUrl,
  publicUrl,
  expectedForm,
}) {
  return `async (page) => {
    const allowedOrigins = ${JSON.stringify(allowedOrigins)};
    const campaignUrl = ${JSON.stringify(campaignUrl)};
    const submissionsUrl = ${JSON.stringify(submissionsUrl)};
    const publicUrl = ${JSON.stringify(publicUrl)};
    const expectedForm = ${JSON.stringify(expectedForm)};
    const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const normalizeUrl = (value) => String(value || '').replace(/\\/$/u, '');
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const location = await page.evaluate(() => ({ origin: location.origin, href: location.href }));
    if (!allowedOrigins.includes(location.origin) || normalizeUrl(location.href) !== normalizeUrl(campaignUrl)) {
      return { status: 'blocked_target', submit_attempted: false };
    }
    const body = normalize(await page.locator('body').innerText().catch(() => ''));
    if (/sign in|send you a 6 digit code|continue with google/i.test(body)) {
      return { status: 'login_required', submit_attempted: false };
    }
    const accepting = /\\baccepting clips\\b/i.test(body)
      || (/\\balmost full\\b/i.test(body) && /\\byou can still submit\\b/i.test(body));
    if (!/\\bjoined\\b/i.test(body) || !accepting) {
      return { status: 'campaign_state_changed', submit_attempted: false };
    }
    const submitControls = page.getByRole('button', { name: /^Submit clip$/i });
    if (await submitControls.count().catch(() => 0) !== 1) {
      return { status: 'ambiguous_submit_control', submit_attempted: false };
    }
    await submitControls.click({ timeout: 10000 });
    await page.waitForTimeout(1000);
    const dialog = page.getByRole('dialog', { name: /Submit clip/i });
    if (await dialog.count().catch(() => 0) !== 1) {
      return { status: 'submission_dialog_missing', submit_attempted: false };
    }
    const linkField = dialog.getByRole('textbox', { name: /Clip link/i });
    const checkbox = dialog.getByRole('checkbox', { name: /read the requirements/i });
    const finalButton = dialog.getByRole('button', { name: /^Submit clip$/i });
    if (await linkField.count() !== 1 || await checkbox.count() !== 1 || await finalButton.count() !== 1) {
      return { status: 'submission_form_ambiguous', submit_attempted: false };
    }
    const complianceLabel = normalize(await checkbox.getAttribute('aria-label').catch(() => ''))
      || normalize(await checkbox.locator('xpath=..').innerText().catch(() => ''));
    const actualForm = {
      dialog_heading: 'Submit clip',
      link_field_label: 'Clip link',
      compliance_label: complianceLabel,
      submit_label: 'Submit clip',
    };
    if (JSON.stringify(actualForm) !== JSON.stringify(expectedForm)) {
      return { status: 'submission_form_changed', submit_attempted: false, actual_form: actualForm };
    }
    await linkField.fill(publicUrl);
    await checkbox.check();
    await page.waitForTimeout(1500);
    const validationText = normalize(await dialog.innerText().catch(() => ''));
    if (await finalButton.isDisabled().catch(() => true)) {
      return {
        status: 'publication_url_not_eligible',
        submit_attempted: false,
        validation_text: validationText.slice(0, 1000),
      };
    }
    await finalButton.click({ timeout: 10000 });
    await page.waitForTimeout(3000);
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const afterText = normalize(await page.locator('body').innerText().catch(() => '')).slice(0, 3000);
    await page.goto(submissionsUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    const readbackLocation = await page.evaluate(() => ({ origin: location.origin, href: location.href }))
      .catch(() => ({ origin: '', href: '' }));
    if (!allowedOrigins.includes(readbackLocation.origin)) {
      return { status: 'submission_outcome_uncertain', submit_attempted: true, after_text: afterText };
    }
    const matchingLinks = await page.locator('a[href]').evaluateAll((links, expected) => (
      links.filter((link) => String(link.href || '').replace(/\\/$/u, '') === String(expected).replace(/\\/$/u, '')).length
    ), publicUrl).catch(() => 0);
    const readbackText = normalize(await page.locator('body').innerText().catch(() => ''));
    const exactTextMatch = readbackText.includes(publicUrl);
    if (matchingLinks > 0 || exactTextMatch) {
      return {
        status: 'submitted_and_verified',
        submit_attempted: true,
        matching_link_count: matchingLinks,
        submissions_url: page.url(),
      };
    }
    return {
      status: 'submission_outcome_uncertain',
      submit_attempted: true,
      after_text: afterText,
      submissions_url: page.url(),
    };
  }`;
}

function assertSubmissionCapability({ marketplace, request, expectedRevision, env, asOf, fsExists }) {
  const policy = evaluateMarketplaceAutomation({
    marketplace,
    action: 'submission',
    expectedRevision,
    asOf,
  });
  const settings = resolveContentRewardsSubmissionSettings(marketplace, env);
  if (!policy.allowed) return { allowed: false, reason: policy.reason, policy, settings };
  if (!settings.profileDir) return { allowed: false, reason: 'browser_profile_not_configured', policy, settings };
  if (!fsExists(settings.profileDir)) return { allowed: false, reason: 'browser_profile_missing', policy, settings };
  if (!settings.allowedOrigins.length || !settings.submissionsUrl || !settings.campaignUrlTemplate) {
    return { allowed: false, reason: 'submission_settings_missing', policy, settings };
  }
  if (!settings.supportedPlatforms.includes(request.destination.platform)) {
    return { allowed: false, reason: 'platform_not_supported', policy, settings };
  }
  return { allowed: true, reason: 'configured', policy, settings };
}

export async function preflightContentRewardsSubmission({
  marketplace,
  request: requestInput,
  expectedRevision,
  env = process.env,
  asOf = new Date(),
  fsExists = existsSync,
  cliRunner = runPlaywrightCli,
  cwd = process.cwd(),
} = {}) {
  const request = normalizeMarketplaceSubmissionRequest(requestInput);
  const requestSha256 = createMarketplaceSubmissionRequestHash(request);
  assertMarketplaceDestinationUrl({
    platform: request.destination.platform,
    publicUrl: request.publication.public_url,
    externalId: request.publication.external_id,
  });
  const capability = assertSubmissionCapability({
    marketplace, request, expectedRevision, env, asOf, fsExists,
  });
  if (!capability.allowed) {
    return blockedPreflight({
      requestSha256, reason: capability.reason, settings: capability.settings, now: asOf,
    });
  }
  const { settings } = capability;
  const target = safeTarget(request.campaign.url, settings, /^\/c\/campaigns\/[^/]+\/?$/u);
  const expectedCampaignUrl = settings.campaignUrlTemplate.replace(
    '{external_campaign_id}',
    encodeURIComponent(request.campaign.external_campaign_id),
  );
  if (new URL(expectedCampaignUrl).pathname !== target.pathname) {
    return blockedPreflight({
      requestSha256, reason: 'campaign_url_identity_mismatch', settings, now: asOf,
    });
  }
  const opened = cliRunner(settings.executable, openArgs(settings, target.toString()), {
    cwd, env, timeoutMs: 90_000,
  });
  if (!opened.ok) {
    return blockedPreflight({
      requestSha256, reason: 'browser_open_failed', settings, now: asOf,
    });
  }
  try {
    const result = cliRunner(settings.executable, [
      '-s', settings.sessionName,
      'run-code', buildContentRewardsSubmissionPreflightRunCode({
        allowedOrigins: settings.allowedOrigins,
        campaignUrl: target.toString(),
        recentPostMaxAgeMinutes: settings.recentPostMaxAgeMinutes,
      }),
      '--json',
    ], { cwd, env, timeoutMs: settings.maxRuntimeSeconds * 1000 });
    if (!result.ok) {
      return blockedPreflight({
        requestSha256, reason: 'browser_run_failed', settings, now: asOf,
      });
    }
    const payload = parseCliPayload(result.stdout);
    if (payload.status !== 'ready' || !payload.form) {
      return blockedPreflight({
        requestSha256,
        reason: String(payload.status || 'invalid_browser_result'),
        settings,
        observed: payload,
        now: asOf,
      });
    }
    const formFingerprint = createMarketplaceSubmissionFormFingerprint({
      marketplaceKey: request.marketplace_key,
      campaignUrl: request.campaign.url,
      dialogHeading: payload.form.dialog_heading,
      linkFieldLabel: payload.form.link_field_label,
      complianceLabel: payload.form.compliance_label,
      submitLabel: payload.form.submit_label,
      recentPostMaxAgeMinutes: settings.recentPostMaxAgeMinutes,
    });
    return MarketplaceSubmissionPreflightSchema.parse({
      schema: 'orion-marketplace-submission-preflight.v1',
      status: 'ready',
      reason: payload.campaign_status === 'joined_almost_full'
        ? 'submission_form_verified_campaign_almost_full'
        : 'submission_form_verified',
      request_sha256: requestSha256,
      form_fingerprint: formFingerprint,
      form_contract: payload.form,
      observed: {
        campaign_status: payload.campaign_status,
        budget_text: payload.budget_text,
        submit_control_count: payload.submit_control_count,
        link_field_count: payload.link_field_count,
        compliance_checkbox_count: payload.compliance_checkbox_count,
        final_submit_count: payload.final_submit_count,
        recent_post_max_age_minutes: settings.recentPostMaxAgeMinutes,
        linked_account_validation: 'url_ownership_checked_by_marketplace',
      },
      checked_at: asOf.toISOString(),
    });
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd, env, timeoutMs: 15_000,
    });
  }
}
export async function executeContentRewardsSubmission({
  marketplace,
  request: requestInput,
  preflight: preflightInput,
  expectedRevision,
  intent,
  env = process.env,
  asOf = new Date(),
  fsExists = existsSync,
  cliRunner = runPlaywrightCli,
  cwd = process.cwd(),
} = {}) {
  const preflight = MarketplaceSubmissionPreflightSchema.parse(preflightInput);
  if (preflight.status !== 'ready' || !preflight.form_fingerprint || !preflight.form_contract) {
    throw new Error('Content Rewards submission requires a ready form preflight.');
  }
  const request = validateMarketplaceSubmissionIntent({
    intent,
    request: requestInput,
    requestSha256: preflight.request_sha256,
  });
  const capability = assertSubmissionCapability({
    marketplace, request, expectedRevision, env, asOf, fsExists,
  });
  if (!capability.allowed) return { status: 'blocked', reason: capability.reason, submit_attempted: false };
  const { settings, policy } = capability;
  const target = safeTarget(request.campaign.url, settings, /^\/c\/campaigns\/[^/]+\/?$/u);
  const actualFingerprint = createMarketplaceSubmissionFormFingerprint({
    marketplaceKey: request.marketplace_key,
    campaignUrl: request.campaign.url,
    dialogHeading: preflight.form_contract.dialog_heading,
    linkFieldLabel: preflight.form_contract.link_field_label,
    complianceLabel: preflight.form_contract.compliance_label,
    submitLabel: preflight.form_contract.submit_label,
    recentPostMaxAgeMinutes: settings.recentPostMaxAgeMinutes,
  });
  if (actualFingerprint !== preflight.form_fingerprint) {
    throw new Error('Content Rewards submission form fingerprint no longer matches the approved preflight.');
  }
  const opened = cliRunner(settings.executable, openArgs(settings, target.toString()), {
    cwd, env, timeoutMs: 90_000,
  });
  if (!opened.ok) return { status: 'browser_open_failed', submit_attempted: false };
  try {
    const result = cliRunner(settings.executable, [
      '-s', settings.sessionName,
      'run-code', buildContentRewardsSubmissionExecuteRunCode({
        allowedOrigins: settings.allowedOrigins,
        campaignUrl: target.toString(),
        submissionsUrl: settings.submissionsUrl,
        publicUrl: request.publication.public_url,
        expectedForm: preflight.form_contract,
      }),
      '--json',
    ], { cwd, env, timeoutMs: settings.maxRuntimeSeconds * 1000 });
    if (!result.ok) {
      return {
        status: 'submission_outcome_uncertain',
        submit_attempted: true,
        retry_without_reconciliation: false,
        reason: 'browser_process_failed_after_execution_started',
      };
    }
    const payload = parseCliPayload(result.stdout);
    return {
      status: String(payload.status || 'submission_outcome_uncertain'),
      submit_attempted: payload.submit_attempted === true,
      retry_without_reconciliation: false,
      request_sha256: preflight.request_sha256,
      form_fingerprint: preflight.form_fingerprint,
      marketplace_permission_revision: policy.revision,
      publication_id: request.publication.id,
      public_url: request.publication.public_url,
      submissions_url: String(payload.submissions_url || settings.submissionsUrl),
      verified_at: payload.status === 'submitted_and_verified' ? asOf.toISOString() : null,
      readback: {
        matching_link_count: Number(payload.matching_link_count || 0),
        reason: String(payload.status || 'invalid_browser_result'),
      },
    };
  } finally {
    cliRunner(settings.executable, ['-s', settings.sessionName, 'close'], {
      cwd, env, timeoutMs: 15_000,
    });
  }
}
