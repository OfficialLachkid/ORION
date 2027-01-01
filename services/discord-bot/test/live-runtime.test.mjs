import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  buildApprovalDecisionModal,
  buildApprovalRejectModal,
  buildApprovalButtons,
  buildResolvedApprovalButtons,
  buildResolvedApprovalContent,
  buildResolvedApprovalEmbeds,
  getApprovalModalRequest,
  normalizeInteractionAsApprovalMessage,
  parseApprovalButtonCustomId,
  shouldOpenRejectApprovalModal,
} from '../src/approval-buttons.mjs';
import {
  attachImageContextToTasks,
  buildImageContextKey,
  collectApprovalDeleteTargets,
  findTrackedApprovalMessagesForTask,
  isLeadOutreachSendComplete,
  mergeImageAttachments,
  prepareCommandTasksForExecution,
  recordDeferredInteractionDecision,
  rehydratePokeQuizzReviewTask,
  resolveResearchGenerationArchiveRoot,
  resolveInteractionApprovalOrigin,
  searchApprovalMessageInThreads,
  sendDiscordApiRequest,
  scheduleAssetExpansionReleaseWorker,
  scheduleClippingAcceptedMediaWorker,
  scheduleDigitalAssetDistributionPreparationWorker,
  scheduleItchPublicationWorker,
  scheduleItchThemeRevisionWorker,
  scheduleMarketplaceSetupWorker,
  scheduleManualImageGenerationWorker,
  scheduleResearchGenerationWorker,
  shouldScheduleDeferredDiscordBotRestart,
} from '../src/live-runtime.mjs';

test('persistent Discord decisions acknowledge ephemerally before slow recording starts', async () => {
  const calls = [];
  const outcome = await recordDeferredInteractionDecision({
    interaction: {
      id: 'interaction-1',
      token: 'interaction-token',
      application_id: 'application-1',
    },
    sendCallback: async (id, token, body) => {
      calls.push(['ack', id, token, body]);
    },
    record: async () => {
      calls.push(['record']);
      return { row: { decision: 'approve' } };
    },
    successContent: (result) => `Recorded ${result.row.decision}.`,
    failurePrefix: 'Decision was not recorded',
    editResponse: async (applicationId, token, body) => {
      calls.push(['status', applicationId, token, body]);
    },
  });

  assert.deepEqual(calls, [
    ['ack', 'interaction-1', 'interaction-token', { type: 5, data: { flags: 64 } }],
    ['record'],
    ['status', 'application-1', 'interaction-token', { content: 'Recorded approve.' }],
  ]);
  assert.equal(outcome.error, null);
  assert.equal(outcome.result.row.decision, 'approve');
});

test('persistent Discord decision failures update the already deferred response', async () => {
  const calls = [];
  const outcome = await recordDeferredInteractionDecision({
    interaction: {
      id: 'interaction-2',
      token: 'interaction-token-2',
      application_id: 'application-1',
    },
    sendCallback: async () => {
      calls.push('ack');
    },
    record: async () => {
      calls.push('record');
      throw new Error('stale manifest');
    },
    successContent: () => 'Recorded.',
    failurePrefix: 'Digital asset decision was not recorded',
    editResponse: async (applicationId, token, body) => {
      calls.push(['status', applicationId, token, body]);
    },
  });

  assert.deepEqual(calls, [
    'ack',
    'record',
    [
      'status',
      'application-1',
      'interaction-token-2',
      { content: 'Digital asset decision was not recorded: stale manifest' },
    ],
  ]);
  assert.equal(outcome.result, null);
  assert.match(outcome.error.message, /stale manifest/u);
});

test('Discord message updates honor retry_after responses for older review messages', async () => {
  const sleeps = [];
  const responses = [
    {
      ok: false,
      status: 429,
      json: async () => ({ retry_after: 0.25, code: 30046 }),
    },
    {
      ok: true,
      status: 200,
      json: async () => ({ id: 'message-1' }),
    },
  ];
  const result = await sendDiscordApiRequest(
    'token',
    '/channels/channel-1/messages/message-1',
    { components: [] },
    'PATCH',
    {
      fetchImpl: async () => responses.shift(),
      sleep: async (durationMs) => sleeps.push(durationMs),
    },
  );

  assert.deepEqual(sleeps, [250]);
  assert.deepEqual(result, { id: 'message-1' });
});

test('parseApprovalButtonCustomId understands approve, reject, and delete actions', () => {
  assert.deepEqual(
    parseApprovalButtonCustomId('approve:TASK-202606291339-2AA8A8F209'),
    {
      decision: 'approve',
      taskId: 'TASK-202606291339-2AA8A8F209',
    }
  );

  assert.deepEqual(
    parseApprovalButtonCustomId('reject:TASK-202606291339-2AA8A8F209'),
    {
      decision: 'reject',
      taskId: 'TASK-202606291339-2AA8A8F209',
    }
  );

  assert.deepEqual(
    parseApprovalButtonCustomId('delete:TASK-202606291339-2AA8A8F209'),
    {
      decision: 'delete',
      taskId: 'TASK-202606291339-2AA8A8F209',
    }
  );

  assert.equal(parseApprovalButtonCustomId('noop:TASK-123'), null);
});

test('buildApprovalButtons creates green approve and red reject buttons', () => {
  const components = buildApprovalButtons('TASK-202606291339-2AA8A8F209');
  assert.equal(components.length, 1);
  assert.equal(components[0].components[0].label, 'Approve');
  assert.equal(components[0].components[0].style, 3);
  assert.equal(components[0].components[1].label, 'Reject');
  assert.equal(components[0].components[1].style, 4);
});

test('buildApprovalButtons uses email-specific labels without changing custom_id values', () => {
  const components = buildApprovalButtons('TASK-202606291339-2AA8A8F209', { isEmailAction: true });
  assert.equal(components[0].components[0].label, 'Send Email');
  assert.equal(components[0].components[0].custom_id, 'approve:TASK-202606291339-2AA8A8F209');
  assert.equal(components[0].components[1].label, 'Give Feedback');
  assert.equal(components[0].components[1].custom_id, 'reject:TASK-202606291339-2AA8A8F209');
});

test('buildApprovalButtons accepts explicit label overrides for custom approval flows', () => {
  const components = buildApprovalButtons('TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456', {
    approveLabel: 'Publish',
    rejectLabel: 'Give Feedback',
    deleteLabel: 'Delete',
  });

  assert.equal(components[0].components[0].label, 'Publish');
  assert.equal(components[0].components[0].style, 3);
  assert.equal(components[0].components[1].label, 'Give Feedback');
  assert.equal(components[0].components[1].style, 2);
  assert.equal(components[0].components[2].label, 'Delete');
  assert.equal(components[0].components[2].style, 4);
});

test('buildApprovalRejectModal creates a required feedback form', () => {
  const modal = buildApprovalRejectModal('TASK-202606291339-2AA8A8F209');

  assert.equal(modal.custom_id, 'reject-modal:TASK-202606291339-2AA8A8F209');
  assert.equal(modal.components[0].components[0].custom_id, 'rejection_reason');
  assert.equal(modal.components[0].components[0].required, true);
});

test('buildApprovalRejectModal uses PR-specific copy for merge approvals', () => {
  const modal = buildApprovalRejectModal('TASK-PR-MERGE-42-1234567890AB');

  assert.equal(modal.title, 'Reject PR Merge');
  assert.match(modal.components[0].components[0].label, /PR remain open/u);
});

test('buildApprovalRejectModal uses preview-feedback copy for Poke Quizz review tasks', () => {
  const modal = buildApprovalRejectModal('TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456');

  assert.equal(modal.title, 'Give Preview Feedback');
  assert.match(modal.components[0].components[0].label, /next preview/u);
});

test('buildApprovalDecisionModal creates a delete confirmation form for Poke Quizz review tasks', () => {
  const modal = buildApprovalDecisionModal('delete', 'TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456');

  assert.equal(modal.title, 'Delete Preview');
  assert.equal(modal.custom_id, 'delete-modal:TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456');
  assert.equal(modal.components[0].components[0].custom_id, 'delete_confirmation');
});

test('buildResolvedApprovalButtons removes the approval buttons after resolution', () => {
  const components = buildResolvedApprovalButtons('TASK-202606291339-2AA8A8F209', 'approve');
  assert.deepEqual(components, []);
});

test('buildResolvedApprovalContent appends a visible resolution line', () => {
  assert.equal(
    buildResolvedApprovalContent('Approval needed for TASK-202606291339-2AA8A8F209: Deploy to production', 'approve', 'Valen'),
    'Approval needed for TASK-202606291339-2AA8A8F209: Deploy to production\n\n**Decision: APPROVE by Valen.**'
  );
});

test('buildResolvedApprovalEmbeds recolors and retitles the first embed on resolution', () => {
  const originalEmbeds = [
    { title: '⏳ Approval Needed · TASK-1', color: 0xFEE75C, description: 'Send drafted email.' },
  ];

  const approved = buildResolvedApprovalEmbeds(originalEmbeds, 'approve', 'TASK-1');
  assert.equal(approved[0].title, '✅ Approval Resolved · TASK-1');
  assert.equal(approved[0].color, 0x57F287);
  assert.equal(approved[0].description, 'Send drafted email.');

  const rejected = buildResolvedApprovalEmbeds(originalEmbeds, 'reject', 'TASK-1');
  assert.equal(rejected[0].title, '❌ Approval Resolved · TASK-1');
  assert.equal(rejected[0].color, 0xED4245);
});

test('buildResolvedApprovalEmbeds returns undefined when there are no embeds to clone', () => {
  assert.equal(buildResolvedApprovalEmbeds([], 'approve', 'TASK-1'), undefined);
  assert.equal(buildResolvedApprovalEmbeds(undefined, 'approve', 'TASK-1'), undefined);
});

test('buildResolvedApprovalEmbeds marks Poke Quizz approvals as queued for publish', () => {
  const originalEmbeds = [
    {
      title: 'Approval Needed',
      color: 0x9B59B6,
      fields: [
        { name: 'State', value: '`preview_uploaded`', inline: true },
      ],
    },
  ];

  const approved = buildResolvedApprovalEmbeds(
    originalEmbeds,
    'approve',
    'TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456',
  );

  assert.equal(approved[0].title, 'Publish Queued · TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456');
  assert.equal(approved[0].color, 0x3498DB);
  assert.equal(approved[0].fields[0].value, '`queued_for_publish`');
});

test('buildResolvedApprovalEmbeds marks Poke Quizz deletes as queued removal', () => {
  const originalEmbeds = [
    {
      title: 'Approval Needed',
      color: 0x9B59B6,
      fields: [
        { name: 'State', value: '`preview_uploaded`', inline: true },
      ],
    },
  ];

  const deleted = buildResolvedApprovalEmbeds(
    originalEmbeds,
    'delete',
    'TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456',
  );

  assert.equal(deleted[0].title, 'Delete Queued · TASK-ORION-PQ-PUBLISH-20260731204500-ABCDEF123456');
  assert.equal(deleted[0].color, 0xED4245);
  assert.equal(deleted[0].fields[0].value, '`delete_requested`');
});

test('shouldScheduleDeferredDiscordBotRestart only triggers for deferred Mac sync completions', () => {
  assert.equal(shouldScheduleDeferredDiscordBotRestart({
    outcome: 'completed',
    executionPlan: {
      action: 'mac_runtime_safe_sync',
    },
    executionResult: {
      report: {
        restartDiscordBotDeferred: true,
      },
    },
  }), true);

  assert.equal(shouldScheduleDeferredDiscordBotRestart({
    outcome: 'completed',
    executionPlan: {
      action: 'disk_space_health_check',
    },
    executionResult: {
      report: {
        restartDiscordBotDeferred: true,
      },
    },
  }), false);
});

test('research generation worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleResearchGenerationWorker('/tmp/research/job.json', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /generation-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), ['--job', '/tmp/research/job.json']);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[1], { unref: true });
});

test('accepted clipping media starts one detached worker without publishing in the callback', () => {
  const calls = [];
  const scheduled = scheduleClippingAcceptedMediaWorker({
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /clipping-engine\/index\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    'accepted-media-once', '--execute-accepted-media', '--post-to-discord',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[1], { unref: true });
});

test('manual image worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleManualImageGenerationWorker('/Volumes/T7/O.R.I.O.N. Manual Image Jobs', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /manual-image-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--archive-root',
    '/Volumes/T7/O.R.I.O.N. Manual Image Jobs',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.deepEqual(calls[1], { unref: true });
});

test('marketplace setup worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleMarketplaceSetupWorker('/tmp/products/pack/review/marketplace-setup.json', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /marketplace-setup-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--state',
    '/tmp/products/pack/review/marketplace-setup.json',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[1], { unref: true });
});

test('asset expansion release worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleAssetExpansionReleaseWorker('/tmp/products/pack/extensions/upgrade/review/discord.json', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /asset-expansion-release-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--state',
    '/tmp/products/pack/extensions/upgrade/review/discord.json',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.deepEqual(calls[1], { unref: true });
});

test('itch theme revision worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleItchThemeRevisionWorker('/tmp/products/pack/review/itch-theme-revision.json', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /theme-revision-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--state',
    '/tmp/products/pack/review/itch-theme-revision.json',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[1], { unref: true });
});

test('itch publication worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleItchPublicationWorker('/tmp/products/pack/review/distribution.json', {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return { unref() { calls.push({ unref: true }); } };
    },
  });
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /itch-publication-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--state',
    '/tmp/products/pack/review/distribution.json',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.deepEqual(calls[1], { unref: true });
});

test('distribution preparation worker is detached from the Discord interaction lifecycle', () => {
  const calls = [];
  const scheduled = scheduleDigitalAssetDistributionPreparationWorker(
    '/tmp/products/pack/review/distribution-preparation.json',
    {
      spawnImpl(command, args, options) {
        calls.push({ command, args, options });
        return { unref() { calls.push({ unref: true }); } };
      },
    },
  );
  assert.equal(scheduled, true);
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /distribution-preparation-worker\.mjs$/u);
  assert.deepEqual(calls[0].args.slice(1), [
    '--state',
    '/tmp/products/pack/review/distribution-preparation.json',
  ]);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.deepEqual(calls[1], { unref: true });
});

test('research generation recovery resolves its archive inside the product archive', () => {
  // Research writes to <products>/research (see
  // scripts/lib/night-shift/digital-asset-research.mjs). The bot's
  // fallback used to resolve('..', 'research') and silently landed
  // handoffs in a sibling root nothing else looked at; align it with
  // where the pipeline actually writes.
  assert.equal(
    resolveResearchGenerationArchiveRoot({
      env: { DIGITAL_ASSET_ARCHIVE_ROOT: '/Volumes/T7/O.R.I.O.N. Digital Assets' },
    }),
    resolve('/Volumes/T7/O.R.I.O.N. Digital Assets', 'research'),
  );
  assert.equal(
    resolveResearchGenerationArchiveRoot({
      env: { DIGITAL_ASSET_RESEARCH_ARCHIVE_ROOT: '/Volumes/T7/custom-research' },
    }),
    resolve('/Volumes/T7/custom-research'),
  );
});

test('normalizeInteractionAsApprovalMessage converts an approve button click into approval text', () => {
  const message = normalizeInteractionAsApprovalMessage({
    type: 3,
    guild_id: 'guild-1',
    channel_id: 'channel-1',
    data: {
      custom_id: 'approve:TASK-202606291339-2AA8A8F209',
    },
    message: {
      id: 'message-1',
    },
    member: {
      nick: 'Valen',
      roles: ['role-1'],
      user: {
        id: 'user-1',
        username: 'vbjservices',
        global_name: 'VBJ Services',
      },
    },
  });

  assert.deepEqual(message, {
    guildId: 'guild-1',
    channelId: 'channel-1',
    messageId: 'message-1',
    content: 'approve TASK-202606291339-2AA8A8F209',
    validationError: '',
    attachments: [],
    author: {
      id: 'user-1',
      username: 'vbjservices',
      displayName: 'Valen',
      roleIds: ['role-1'],
      isOperator: false,
    },
  });
});

test('normalizeInteractionAsApprovalMessage converts a delete button click into delete text', () => {
  const message = normalizeInteractionAsApprovalMessage({
    type: 3,
    guild_id: 'guild-1',
    channel_id: 'channel-1',
    data: {
      custom_id: 'delete:TASK-202606291339-2AA8A8F209',
    },
    message: {
      id: 'message-1',
    },
    member: {
      nick: 'Valen',
      roles: ['role-1'],
      user: {
        id: 'user-1',
        username: 'vbjservices',
        global_name: 'VBJ Services',
      },
    },
  });

  assert.equal(message?.content, 'delete TASK-202606291339-2AA8A8F209');
});

test('shouldOpenRejectApprovalModal flags reject button interactions', () => {
  assert.equal(shouldOpenRejectApprovalModal({
    type: 3,
    data: {
      custom_id: 'reject:TASK-202606291339-2AA8A8F209',
    },
  }), true);
});

test('getApprovalModalRequest flags delete button interactions for confirmation', () => {
  assert.deepEqual(getApprovalModalRequest({
    type: 3,
    data: {
      custom_id: 'delete:TASK-202606291339-2AA8A8F209',
    },
  }), {
    decision: 'delete',
    taskId: 'TASK-202606291339-2AA8A8F209',
  });
});

test('normalizeInteractionAsApprovalMessage converts a reject modal submit into approval text with feedback', () => {
  const message = normalizeInteractionAsApprovalMessage({
    type: 5,
    guild_id: 'guild-1',
    channel_id: 'channel-1',
    data: {
      custom_id: 'reject-modal:TASK-202606291339-2AA8A8F209',
      components: [
        {
          components: [
            {
              custom_id: 'rejection_reason',
              value: 'Needs a clearer CTA and shorter opening sentence.',
            },
          ],
        },
      ],
    },
    message: {
      id: 'message-1',
    },
    member: {
      nick: 'Valen',
      roles: ['role-1'],
      user: {
        id: 'user-1',
        username: 'vbjservices',
        global_name: 'VBJ Services',
      },
    },
  });

  assert.equal(
    message?.content,
    'reject TASK-202606291339-2AA8A8F209 because Needs a clearer CTA and shorter opening sentence.'
  );
});

test('normalizeInteractionAsApprovalMessage requires DELETE confirmation for delete modals', () => {
  const message = normalizeInteractionAsApprovalMessage({
    type: 5,
    guild_id: 'guild-1',
    channel_id: 'channel-1',
    data: {
      custom_id: 'delete-modal:TASK-202606291339-2AA8A8F209',
      components: [
        {
          components: [
            {
              custom_id: 'delete_confirmation',
              value: 'yes',
            },
          ],
        },
      ],
    },
    member: {
      nick: 'Valen',
      roles: ['role-1'],
      user: {
        id: 'user-1',
        username: 'vbjservices',
        global_name: 'VBJ Services',
      },
    },
  });

  assert.equal(message?.validationError, 'Type DELETE exactly to confirm preview deletion.');
});

test('normalizeInteractionAsApprovalMessage converts a confirmed delete modal submit into delete text', () => {
  const message = normalizeInteractionAsApprovalMessage({
    type: 5,
    guild_id: 'guild-1',
    channel_id: 'channel-1',
    data: {
      custom_id: 'delete-modal:TASK-202606291339-2AA8A8F209',
      components: [
        {
          components: [
            {
              custom_id: 'delete_confirmation',
              value: 'DELETE',
            },
          ],
        },
      ],
    },
    member: {
      nick: 'Valen',
      roles: ['role-1'],
      user: {
        id: 'user-1',
        username: 'vbjservices',
        global_name: 'VBJ Services',
      },
    },
  });

  assert.equal(message?.content, 'delete TASK-202606291339-2AA8A8F209');
  assert.equal(message?.validationError, '');
});

test('mergeImageAttachments de-duplicates image attachments by id', () => {
  const merged = mergeImageAttachments(
    [{ id: 'img-1', filename: 'a.png' }],
    [{ id: 'img-1', filename: 'a.png' }, { id: 'img-2', filename: 'b.png' }]
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'img-1');
  assert.equal(merged[1].id, 'img-2');
});

test('attachImageContextToTasks updates task image metadata', () => {
  const tasks = [{
    task_id: 'TASK-1',
    image_attachment_count: 0,
    image_attachments: [],
    image_attachment_filenames: [],
  }];

  attachImageContextToTasks(tasks, [
    { id: 'img-1', filename: 'screen-1.png', contentType: 'image/png' },
    { id: 'img-2', filename: 'screen-2.png', contentType: 'image/png' },
  ]);

  assert.equal(tasks[0].image_attachment_count, 2);
  assert.deepEqual(tasks[0].image_attachment_filenames, ['screen-1.png', 'screen-2.png']);
});

test('buildImageContextKey scopes image context by author and channel', () => {
  assert.equal(
    buildImageContextKey({
      channelId: 'channel-1',
      author: { id: 'user-1' },
    }),
    'user-1:channel-1'
  );
});

test('prepareCommandTasksForExecution queues executable slash-command tasks', () => {
  const queuedTasks = [];
  const result = {
    route: 'command',
    normalizedTask: {
      task_id: 'TASK-ORION-PQ-GENERATE-TEST',
      full_text: 'generate video template: find-the-shiny channel: trivamon-youtube',
      domain: 'content',
      priority: 'normal',
      approval_required: false,
      target_agent: 'product-video-agent',
      submitted_by: 'Valen',
      source_type: 'discord_text_command',
      status: 'queued',
    },
  };

  const prepared = prepareCommandTasksForExecution(result, {
    author: {
      id: 'operator-1',
    },
  }, {
    activeExecutionTaskId: '',
    executionQueueLength: 0,
    queueExecutableTask: (task) => {
      queuedTasks.push(task.task_id);
      return {
        taskId: task.task_id,
        state: 'starting',
        action: 'poke_quizz_generate_review',
        queuePosition: 0,
        blockedByTaskId: '',
      };
    },
  });

  assert.deepEqual(queuedTasks, ['TASK-ORION-PQ-GENERATE-TEST']);
  assert.equal(prepared.tasks.length, 1);
  assert.equal(prepared.runtimeOutboundEvents.length, 0);
  assert.equal(result.commandRuntimeSummary.taskCount, 1);
  assert.equal(result.commandRuntimeSummary.startingCount, 1);
  assert.equal(result.commandRuntimeSummary.queuedCount, 0);
});

test('rehydratePokeQuizzReviewTask finds TrivaMon reviews without assuming the Poke Quizz account', async () => {
  const publication = {
    id: 'publication-trivamon-review-1',
    video_id: 'video-trivamon-review-1',
    created_at: '2026-08-10T09:39:37.000Z',
    metadata: {
      review_task_id: 'TASK-ORION-PQ-PUBLISH-20260810093937-6EF1E8780A08',
      review_thread_id: '1536146358749233222',
      review_requested_at: '2026-08-10T09:39:37.000Z',
      type_pair: ['rock', 'fairy'],
      seed: 'shiny-review-3',
      render_path: 'data/runtime/product-video-agent/poke-quizz/reviews/trivamon-rock-fairy.mp4',
    },
  };
  const video = {
    id: 'video-trivamon-review-1',
    render: {
      type_pair: ['rock', 'fairy'],
      output_path: 'data/runtime/product-video-agent/poke-quizz/reviews/trivamon-rock-fairy.mp4',
    },
  };

  const task = await rehydratePokeQuizzReviewTask(
    {
      taskId: 'TASK-ORION-PQ-PUBLISH-20260810093937-6EF1E8780A08',
      messageId: '1536308033032945767',
    },
    {
      env: {
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SECRET_KEY: 'secret',
      },
      channelIds: {},
    },
    {
      loadPublicationChannelProfiles: async () => ([
        {
          id: 'video-channel-poke-quizz-youtube',
          name: 'Poke Quizz',
          platform: 'youtube_shorts',
          account_key: 'poke-quizz-youtube',
          metadata: {
            review_thread_id: '1532709429902839810',
          },
        },
        {
          id: 'video-channel-trivamon-youtube',
          name: 'TrivaMon',
          platform: 'youtube_shorts',
          account_key: 'trivamon-youtube',
          metadata: {
            review_thread_id: '1536146358749233222',
          },
        },
      ]),
      publicationStore: {
        async fetchPublicationsByChannel({ accountKey }) {
          return accountKey === 'trivamon-youtube' ? [publication] : [];
        },
        async fetchVideoById(id) {
          assert.equal(id, 'video-trivamon-review-1');
          return video;
        },
      },
      resolvePokeQuizzReviewTaskPaths: async () => ({
        planPath: 'data/runtime/product-video-agent/poke-quizz/reviews/trivamon-rock-fairy.plan.json',
        catalogJsonPath: 'data/runtime/product-video-agent/pokedex/gen1-gen9-localized.json',
        templatePath: 'services/product-video-agent/config/templates/pokemon/find-the-shiny.v1.json',
        configPath: 'services/product-video-agent/config.example.json',
      }),
    },
  );

  assert.equal(task?.poke_quizz_publication_review?.publicationId, 'publication-trivamon-review-1');
  assert.equal(task?.poke_quizz_publication_review?.channelSelector, 'trivamon-youtube');
  assert.equal(task?.poke_quizz_publication_review?.reviewThreadId, '1536146358749233222');
});

test('isLeadOutreachSendComplete only fires for completed lead-outreach gmail sends', () => {
  // Positive: gmail_send_draft that completed AND carries a lead_id.
  assert.equal(
    isLeadOutreachSendComplete(
      { outcome: 'completed', executionPlan: { action: 'gmail_send_draft' } },
      { task_id: 'TASK-1', lead_id: 'lead-abc' },
    ),
    true,
  );
  // Ops-tool gmail send (no lead_id): must NOT clean up any approval msg.
  assert.equal(
    isLeadOutreachSendComplete(
      { outcome: 'completed', executionPlan: { action: 'gmail_send_draft' } },
      { task_id: 'TASK-1' },
    ),
    false,
  );
  // Send failed: keep the message for triage.
  assert.equal(
    isLeadOutreachSendComplete(
      { outcome: 'failed', executionPlan: { action: 'gmail_send_draft' } },
      { task_id: 'TASK-1', lead_id: 'lead-abc' },
    ),
    false,
  );
  // Wrong action (create vs send): must NOT delete.
  assert.equal(
    isLeadOutreachSendComplete(
      { outcome: 'completed', executionPlan: { action: 'gmail_create_draft' } },
      { task_id: 'TASK-1', lead_id: 'lead-abc' },
    ),
    false,
  );
});

test('findTrackedApprovalMessagesForTask matches the approval stream, not queue/result/parsed', () => {
  // Regression guard for 2026-08-29 delete-on-send fix: the trackedTaskMessages
  // key format is <channelId>:<stream>:<taskId>. We must match ONLY the
  // approval stream so we don't accidentally delete task-queue update
  // messages or the sent-outreach confirmation that just landed.
  const tracked = new Map([
    ['CHAN-WAITING:approval:TASK-1', { channelId: 'CHAN-WAITING', messageId: 'MSG-APPROVAL' }],
    ['CHAN-QUEUE:queue:TASK-1', { channelId: 'CHAN-QUEUE', messageId: 'MSG-QUEUE' }],
    ['CHAN-RESULT:result:TASK-1', { channelId: 'CHAN-RESULT', messageId: 'MSG-RESULT' }],
    ['CHAN-WAITING:approval:TASK-OTHER', { channelId: 'CHAN-WAITING', messageId: 'MSG-OTHER' }],
  ]);

  const matches = findTrackedApprovalMessagesForTask(tracked, 'TASK-1');

  assert.equal(matches.length, 1);
  assert.equal(matches[0].channelId, 'CHAN-WAITING');
  assert.equal(matches[0].messageId, 'MSG-APPROVAL');
});

test('findTrackedApprovalMessagesForTask skips entries missing channelId or messageId', () => {
  const tracked = new Map([
    ['CHAN-A:approval:TASK-1', { channelId: 'CHAN-A', messageId: 'MSG-1' }],
    ['CHAN-B:approval:TASK-1', { channelId: '', messageId: 'MSG-2' }],
    ['CHAN-C:approval:TASK-1', { channelId: 'CHAN-C' }],
  ]);

  const matches = findTrackedApprovalMessagesForTask(tracked, 'TASK-1');

  assert.equal(matches.length, 1);
  assert.equal(matches[0].messageId, 'MSG-1');
});

test('findTrackedApprovalMessagesForTask returns empty array for empty/missing taskId', () => {
  const tracked = new Map([['CHAN-A:approval:TASK-1', { channelId: 'CHAN-A', messageId: 'MSG-1' }]]);
  assert.deepEqual(findTrackedApprovalMessagesForTask(tracked, ''), []);
  assert.deepEqual(findTrackedApprovalMessagesForTask(tracked, null), []);
});

test('resolveInteractionApprovalOrigin keeps approval message origin available after deferred updates', () => {
  const trackedMap = new Map([
    ['CHAN-APPROVAL:approval:TASK-1', { channelId: 'CHAN-APPROVAL', messageId: 'MSG-TRACKED' }],
  ]);

  const resolved = resolveInteractionApprovalOrigin({
    channel_id: 'CHAN-APPROVAL',
    message: {
      id: 'MSG-FALLBACK',
    },
  }, trackedMap, 'TASK-1');

  assert.deepEqual(resolved, {
    interactionChannelId: 'CHAN-APPROVAL',
    approvalMessageId: 'MSG-TRACKED',
    approvalOrigin: {
      channelId: 'CHAN-APPROVAL',
      messageId: 'MSG-TRACKED',
    },
  });
});

test('collectApprovalDeleteTargets uses task.approval_origin from the interaction payload', () => {
  // Regression guard for 2026-09-01: approval messages posted by batch
  // scripts (run-follow-ups, run-lead-qualification) don't flow through
  // the bot's fanOutOutboundEvents, so trackedTaskMessages has nothing
  // for them. The interaction handler DOES have the messageId from the
  // Discord button-click payload and stashes it as task.approval_origin.
  // Without this fallback the delete-on-send fix silently no-op'd for
  // the most common case (all outreach approvals come from batch scripts).
  const task = {
    task_id: 'TASK-1',
    lead_id: 'lead-abc',
    approval_origin: {
      channelId: '1541759565274808410',
      messageId: '1611234567890',
    },
  };
  const trackedMap = new Map();

  const targets = collectApprovalDeleteTargets({ task, trackedMap });

  assert.equal(targets.length, 1);
  assert.equal(targets[0].channelId, '1541759565274808410');
  assert.equal(targets[0].messageId, '1611234567890');
  assert.equal(targets[0].source, 'approval_origin');
});

test('collectApprovalDeleteTargets also picks up tracked-map entries for bot-posted approvals', () => {
  // Non-batch-script approvals (e.g. from Discord bot processing an
  // incoming task) still flow through trackedTaskMessages the way they
  // always did — the fallback path must keep working alongside the
  // new approval_origin path.
  const task = { task_id: 'TASK-1', lead_id: 'lead-abc' };
  const trackedMap = new Map([
    ['CHAN-BOT:approval:TASK-1', { channelId: 'CHAN-BOT', messageId: 'MSG-BOT' }],
  ]);

  const targets = collectApprovalDeleteTargets({ task, trackedMap });

  assert.equal(targets.length, 1);
  assert.equal(targets[0].source, 'tracked_messages');
  assert.equal(targets[0].messageId, 'MSG-BOT');
});

test('collectApprovalDeleteTargets deduplicates when tracked and origin point to the same message', () => {
  // Belt-and-braces: if a message ended up in BOTH sources (unlikely
  // but possible with future refactoring), don't double-DELETE it.
  const task = {
    task_id: 'TASK-1',
    lead_id: 'lead-abc',
    approval_origin: { channelId: 'CHAN-A', messageId: 'MSG-A' },
  };
  const trackedMap = new Map([
    ['CHAN-A:approval:TASK-1', { channelId: 'CHAN-A', messageId: 'MSG-A' }],
  ]);

  const targets = collectApprovalDeleteTargets({ task, trackedMap });

  assert.equal(targets.length, 1);
  assert.equal(targets[0].source, 'approval_origin');
});

test('collectApprovalDeleteTargets returns empty when neither source has a target', () => {
  assert.deepEqual(collectApprovalDeleteTargets({ task: { task_id: 'TASK-1' }, trackedMap: new Map() }), []);
  assert.deepEqual(collectApprovalDeleteTargets({}), []);
});

test('searchApprovalMessageInThreads: finds the message by task_id in content or embeds', async () => {
  // Last-resort fallback for the delete-on-send cleanup: when both the
  // interaction-payload approval_origin AND the trackedTaskMessages
  // bot-posted map come up empty (bot restart, modal path, etc.), scan
  // the configured outreach threads and match on taskId.
  const fetched = [];
  const fetchChannelMessages = async (threadId, limit, { beforeId } = {}) => {
    fetched.push({ threadId, limit, beforeId });
    if (threadId === 'THREAD-WAITING') {
      return [
        { id: 'MSG-OLD', content: 'TASK-OTHER lives here', embeds: [] },
        { id: 'MSG-HIT', content: '', embeds: [{ title: 'Draft outreach', fields: [{ name: 'Task', value: 'TASK-1' }] }] },
      ];
    }
    return [];
  };
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-1',
    threadIds: ['THREAD-WAITING', 'THREAD-FOLLOWUPS'],
    fetchChannelMessages,
  });
  assert.deepEqual(target, {
    channelId: 'THREAD-WAITING',
    messageId: 'MSG-HIT',
    key: null,
    source: 'thread_search',
  });
  // Stops after the first hit — doesn't scan unused later threads
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].beforeId, null, 'first page uses no before cursor');
});

test('searchApprovalMessageInThreads: paginates backward via `before` cursor until match found', async () => {
  // Reproduces the 2026-10-03 bulk-send cleanup gap: the Discord Get
  // Channel Messages endpoint returns at most 100 messages per call.
  // When the target card is older than the top page, we must page
  // backward using the oldest message's id as the `before` cursor.
  const calls = [];
  const fetchChannelMessages = async (threadId, limit, { beforeId } = {}) => {
    calls.push({ beforeId });
    if (!beforeId) {
      // Full first page: 3 recent, none match
      return [
        { id: 'MSG-1003', content: 'misc', embeds: [] },
        { id: 'MSG-1002', content: 'misc', embeds: [] },
        { id: 'MSG-1001', content: 'misc', embeds: [] },
      ];
    }
    if (beforeId === 'MSG-1001') {
      // Second page: the hit is here
      return [
        { id: 'MSG-900', content: 'approve TASK-TARGET', embeds: [] },
        { id: 'MSG-899', content: 'misc', embeds: [] },
        { id: 'MSG-898', content: 'misc', embeds: [] },
      ];
    }
    return [];
  };
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-TARGET',
    threadIds: ['THREAD-DEEP'],
    fetchChannelMessages,
    pageLimit: 3,
    maxDepth: 100,
  });
  assert.equal(target?.messageId, 'MSG-900');
  assert.equal(calls.length, 2, 'exactly 2 pages scanned: first + before=MSG-1001');
  assert.equal(calls[1].beforeId, 'MSG-1001');
});

test('searchApprovalMessageInThreads: stops at maxDepth to bound rate-limit cost', async () => {
  let page = 0;
  const fetchChannelMessages = async (_t, limit) => {
    page += 1;
    return Array.from({ length: limit }, (_v, i) => ({
      id: `MSG-p${page}-${i}`,
      content: 'nothing matches',
      embeds: [],
    }));
  };
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-NOWHERE',
    threadIds: ['THREAD-X'],
    fetchChannelMessages,
    pageLimit: 10,
    maxDepth: 25,
  });
  assert.equal(target, null);
  // maxDepth=25, pageLimit=10 → 3 pages (10+10+10=30, loop breaks when scanned >= 25)
  assert.equal(page, 3);
});

test('searchApprovalMessageInThreads: short final page ends pagination (reached channel start)', async () => {
  let page = 0;
  const fetchChannelMessages = async (_t, limit) => {
    page += 1;
    if (page === 1) return Array.from({ length: limit }, (_v, i) => ({ id: `MSG-${100 - i}`, content: 'misc', embeds: [] }));
    // Partial page = end of channel
    return [{ id: 'MSG-1', content: 'misc', embeds: [] }];
  };
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-ABSENT',
    threadIds: ['THREAD-END'],
    fetchChannelMessages,
    pageLimit: 10,
    maxDepth: 1000,
  });
  assert.equal(target, null);
  assert.equal(page, 2, 'stops after short page, does not request a third');
});

test('searchApprovalMessageInThreads: content substring match also works', async () => {
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-ABC',
    threadIds: ['THREAD-1'],
    fetchChannelMessages: async () => ([
      { id: 'MSG-TEXT', content: 'approve TASK-ABC', embeds: [] },
    ]),
  });
  assert.equal(target?.messageId, 'MSG-TEXT');
  assert.equal(target?.source, 'thread_search');
});

test('searchApprovalMessageInThreads: returns null when no thread contains the task', async () => {
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-MISSING',
    threadIds: ['THREAD-1', 'THREAD-2'],
    fetchChannelMessages: async () => ([]),
  });
  assert.equal(target, null);
});

test('searchApprovalMessageInThreads: a thread-fetch error is swallowed and the next thread is tried', async () => {
  let callCount = 0;
  const target = await searchApprovalMessageInThreads({
    taskId: 'TASK-9',
    threadIds: ['THREAD-BAD', 'THREAD-GOOD'],
    fetchChannelMessages: async (threadId) => {
      callCount += 1;
      if (threadId === 'THREAD-BAD') throw new Error('rate limited');
      return [{ id: 'MSG-9', content: 'TASK-9 approved', embeds: [] }];
    },
  });
  assert.equal(callCount, 2);
  assert.equal(target?.messageId, 'MSG-9');
  assert.equal(target?.channelId, 'THREAD-GOOD');
});

test('searchApprovalMessageInThreads: refuses to run without a taskId or fetcher', async () => {
  assert.equal(await searchApprovalMessageInThreads({ taskId: '', threadIds: ['T'], fetchChannelMessages: async () => [] }), null);
  assert.equal(await searchApprovalMessageInThreads({ taskId: 'TASK-1', threadIds: ['T'] }), null);
});
