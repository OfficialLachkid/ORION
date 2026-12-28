const CYCLE_SCHEMA = 'orion-clipping-supervised-campaign-cycle.v1';

function compactOutcome(stage, result) {
  return {
    stage,
    status: String(result?.status || 'unknown'),
    ...(result?.job_id ? { job_id: result.job_id } : {}),
    ...(result?.intake_status ? { intake_status: result.intake_status } : {}),
    ...(result?.join_status ? { join_status: result.join_status } : {}),
    ...(result?.inspection_issue ? { inspection_issue: result.inspection_issue } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.rejection ? { rejection: result.rejection } : {}),
  };
}

function rejectionFrom(stage, result) {
  if (stage === 'intake' && result?.intake_status === 'not_shortlisted') {
    return { stage, job_id: result.job_id || null, ...(result.rejection || {}) };
  }
  if (stage === 'intake' && result?.intake_status === 'inspection_blocked') {
    return {
      stage,
      job_id: result.job_id || null,
      deterministic_status: 'inspection_blocked',
      blockers: [String(result.inspection_issue || 'inspection_blocked').slice(0, 500)],
      review: [],
      score: null,
    };
  }
  if (stage === 'intake' && result?.error) {
    return {
      stage,
      job_id: result.job_id || null,
      deterministic_status: 'intake_worker_error',
      blockers: [String(result.error).slice(0, 500)],
      review: [],
      score: null,
    };
  }
  if (stage === 'qualification' && ['not_shortlisted', 'model_skipped'].includes(result?.status)) {
    return {
      stage,
      job_id: result.job_id || null,
      deterministic_status: result.rejection?.deterministic_status || result.status,
      blockers: result.rejection?.blockers || [],
      review: result.rejection?.review || [],
      score: result.rejection?.score ?? null,
    };
  }
  return null;
}

export function buildCampaignCycleDiscordSummary(report) {
  const reasonCounts = new Map();
  for (const rejection of report.rejections || []) {
    const reasons = rejection.blockers?.length > 0
      ? rejection.blockers
      : [rejection.deterministic_status || 'not_shortlisted'];
    for (const reason of reasons) reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
  }
  const reasons = [...reasonCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join('\n')
    .slice(0, 1000) || 'No deterministic campaign rejections.';
  return {
    embeds: [{
      title: 'Clipping campaign cycle',
      description: report.status === 'approval_ready'
        ? 'A campaign acceptance card is ready for operator review.'
        : 'The supervised cycle finished without producing a campaign acceptance card.',
      color: report.status === 'approval_ready' ? 0x1f7a3a : 0xd4a017,
      fields: [
        { name: 'Outcome', value: report.status, inline: true },
        { name: 'Stages executed', value: String(report.outcomes.length), inline: true },
        { name: 'Rejections', value: String(report.rejections.length), inline: true },
        { name: 'Top reasons', value: reasons, inline: false },
      ],
      timestamp: report.finished_at,
    }],
    allowed_mentions: { parse: [] },
  };
}

async function postSummary({ report, runtimeConfig, channelId, sendDiscord }) {
  const posted = await sendDiscord(
    runtimeConfig,
    channelId,
    buildCampaignCycleDiscordSummary(report),
  );
  return {
    posted: posted?.posted === true,
    message_id: posted?.messageId || null,
    reason: posted?.posted ? null : String(posted?.reason || 'unknown_discord_failure'),
  };
}

export async function runSupervisedCampaignCycle({
  discover,
  recover,
  join,
  intake,
  qualify,
  runtimeConfig,
  channelId,
  sendDiscord,
  maxSteps = 60,
  now = new Date(),
} = {}) {
  for (const [name, dependency] of Object.entries({ discover, recover, join, intake, qualify, sendDiscord })) {
    if (typeof dependency !== 'function') throw new Error(`Campaign cycle requires ${name}.`);
  }
  if (!channelId) throw new Error('Campaign cycle requires the clipping Discord channel.');
  const boundedSteps = Math.max(1, Math.min(100, Number(maxSteps || 60)));
  const report = {
    schema: CYCLE_SCHEMA,
    status: 'running',
    started_at: now.toISOString(),
    finished_at: null,
    discovery: null,
    recovery: null,
    outcomes: [],
    rejections: [],
    approval: null,
    discord_summary: null,
  };

  try {
    report.discovery = await discover();
    if (report.discovery?.status === 'deferred_resource_busy') {
      report.status = 'resource_busy';
    } else {
      report.recovery = await recover();
      for (let step = 0; step < boundedSteps; step += 1) {
        const qualification = await qualify();
        if (qualification.status !== 'idle') {
          report.outcomes.push(compactOutcome('qualification', qualification));
          const rejection = rejectionFrom('qualification', qualification);
          if (rejection) report.rejections.push(rejection);
          if (qualification.status === 'awaiting_campaign_decision') {
            report.status = 'approval_ready';
            report.approval = qualification;
            break;
          }
          continue;
        }

        const intakeResult = await intake();
        if (intakeResult.status !== 'idle') {
          report.outcomes.push(compactOutcome('intake', intakeResult));
          const rejection = rejectionFrom('intake', intakeResult);
          if (rejection) report.rejections.push(rejection);
          if (intakeResult.status === 'deferred_resource_busy') {
            report.status = 'resource_busy';
            break;
          }
          continue;
        }

        const joinResult = await join();
        if (joinResult.status !== 'idle') {
          report.outcomes.push(compactOutcome('join', joinResult));
          if (joinResult.status === 'deferred_resource_busy') {
            report.status = 'resource_busy';
            break;
          }
          continue;
        }

        report.status = report.rejections.length > 0 ? 'candidates_exhausted' : 'no_work';
        break;
      }
      if (report.status === 'running') report.status = 'step_limit_reached';
    }
    report.finished_at = new Date().toISOString();
    if (report.status !== 'approval_ready') {
      report.discord_summary = await postSummary({
        report, runtimeConfig, channelId, sendDiscord,
      });
    }
    return report;
  } catch (error) {
    report.status = 'failed';
    report.finished_at = new Date().toISOString();
    report.failure = {
      name: String(error?.name || 'Error'),
      message: String(error?.message || error || 'Unknown campaign cycle failure.').slice(0, 1000),
    };
    try {
      report.discord_summary = await postSummary({ report, runtimeConfig, channelId, sendDiscord });
    } catch (discordError) {
      report.discord_summary = {
        posted: false,
        reason: String(discordError?.message || discordError || 'Discord reporting failed.').slice(0, 500),
      };
    }
    throw new AggregateError([error], JSON.stringify(report));
  }
}
