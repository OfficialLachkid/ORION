import { buildApprovalButtons } from '../../discord-bot/src/approval-buttons.mjs';
import { formatAccountRequirements } from './campaign-account-requirements.mjs';
import { isCampaignMediaCandidateUrl } from './campaign-supplied-source.mjs';

function truncate(value, maximum) {
  const text = String(value || '').replace(/\s+/gu, ' ').trim();
  return text.length <= maximum ? text : `${text.slice(0, maximum - 3)}...`;
}

function formatMoney(value, currency = 'USD') {
  if (!Number.isFinite(value)) return 'unknown';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value);
}

function bestPayout(campaign) {
  return [...campaign.payout.terms_by_platform]
    .sort((left, right) => (right.per_thousand_views || 0) - (left.per_thousand_views || 0))[0];
}

function payoutSummary(campaign) {
  return campaign.payout.terms_by_platform.map((term) => {
    const threshold = term.minimum_views === null ? 'unknown views' : `${term.minimum_views} views`;
    return `${term.platform}: ${formatMoney(term.per_thousand_views, term.currency)} / 1K; minimum ${threshold} (${term.minimum_scope})`;
  }).join('\n');
}

function performanceSummary(campaign) {
  const snapshot = campaign.performance_snapshot;
  if (!snapshot) return 'No campaign performance snapshot captured.';
  return [
    `Approved views: ${snapshot.approved_views_total ?? 'unknown'}`,
    `Approved clips: ${snapshot.approved_clip_count ?? 'unknown'}`,
    `Participants: ${snapshot.participant_count ?? 'unknown'}`,
    `Observed: ${snapshot.observed_at}`,
  ].join(' | ');
}

function campaignRequirements(campaign) {
  return [...new Set([
    ...campaign.review.requirements,
    ...campaign.constraints.required,
    ...campaign.constraints.attribution,
    ...campaign.constraints.cta,
    ...campaign.constraints.disclosure,
  ])];
}

export function createCampaignApprovalTask(shortlistItem, options = {}) {
  const { campaign, revision_hash: revisionHash, eligibility, score } = shortlistItem;
  const taskId = `TASK-CLIP-CAMPAIGN-${revisionHash.slice(0, 16).toUpperCase()}`;
  return {
    task_id: taskId,
    summary: `Accept clipping campaign revision: ${campaign.title}`,
    full_text: `Review ${campaign.title} from ${campaign.source_creator.name}.`,
    domain: 'clipping',
    target_agent: 'clipping-engine',
    source_type: 'clipping_campaign_shortlist',
    automation_type: 'clipping_campaign_acceptance',
    runtime_action: 'clipping_campaign_decision',
    approval_required: true,
    approval_reason: 'Accepting binds the exact campaign revision and rights evidence. It does not authorize publication or marketplace submission.',
    approval_state: 'pending',
    status: 'awaiting_approval',
    submitted_at: options.submittedAt || new Date().toISOString(),
    submitted_by: options.submittedBy || 'clipping-engine',
    clipping_campaign_decision: {
      campaign_id: String(options.campaignId || ''),
      job_id: String(options.jobId || ''),
      revision_hash: revisionHash,
      discord_channel_id: String(options.discordChannelId || ''),
      discord_message_id: '',
      marketplace_key: campaign.marketplace_key,
      external_campaign_id: campaign.external_campaign_id,
      source_url: campaign.source_url,
      title: campaign.title,
      score,
      eligibility_status: eligibility.status,
      platform_submission_limit: eligibility.platform_submission_limit,
      cross_posting_evidence: campaign.distribution.cross_posting,
      cross_posting_operator_assumption: campaign.operator_assumptions.cross_posting.status,
      account_requirements: campaign.account_requirements,
    },
  };
}

export function buildCampaignShortlistDiscordPayload(shortlistItem, options = {}) {
  const task = createCampaignApprovalTask(shortlistItem, options);
  const { campaign, eligibility, score, revision_hash: revisionHash } = shortlistItem;
  const payout = bestPayout(campaign);
  const platforms = campaign.distribution.allowed_platforms.join(', ');
  const reviewItems = [...eligibility.review, ...eligibility.warnings];
  const color = eligibility.status === 'qualified' ? 0x1f7a3a : 0xd4a017;
  const payload = {
    content: options.approverMentions || '',
    embeds: [{
      title: truncate(`Clipping campaign · ${campaign.title}`, 256),
      url: campaign.source_url,
      description: truncate(campaign.brief || 'No campaign brief was captured.', 1800),
      color,
      fields: [
        { name: 'Campaign owner', value: truncate(campaign.campaign_owner, 1024), inline: true },
        { name: 'Creator / source', value: truncate(campaign.source_creator.name, 1024), inline: true },
        { name: 'Fit score', value: `${score}/100`, inline: true },
        ...(options.modelAssessment ? [{
          name: 'Local model assessment',
          value: truncate([
            `${options.modelAssessment.recommendation} (${options.modelAssessment.fit_score}/100)`,
            ...options.modelAssessment.reasons,
            ...options.modelAssessment.risks.map((risk) => `Risk: ${risk}`),
          ].join('\n'), 1024),
          inline: false,
        }] : []),
        { name: 'Platforms', value: truncate(platforms, 1024), inline: true },
        {
          name: 'Best listed payout',
          value: payout
            ? `${formatMoney(payout.per_thousand_views, payout.currency)} / 1K · minimum ${payout.minimum_views ?? 'unknown'} views`
            : 'unknown',
          inline: false,
        },
        {
          name: 'Payout thresholds',
          value: truncate(payoutSummary(campaign), 1024),
          inline: false,
        },
        {
          name: 'Campaign approval',
          value: truncate(
            `Actor: ${campaign.review.approval_actor}; mode: ${campaign.review.approval_mode}; minimum engagement: ${campaign.review.minimum_engagement_rate_percent ?? 'unknown'}%; appeal: ${campaign.review.appeal_available}`,
            1024,
          ),
          inline: false,
        },
        {
          name: 'Approval requirements',
          value: truncate(campaignRequirements(campaign).join('\n') || 'No explicit requirements captured.', 1024),
          inline: false,
        },
        {
          name: 'Account / profile obligations',
          value: truncate(
            formatAccountRequirements(campaign.account_requirements).join('\n')
              || 'No account or profile mutations were stated in the inspected evidence.',
            1024,
          ),
          inline: false,
        },
        {
          name: 'Prohibited content',
          value: truncate(campaign.constraints.prohibited.join('\n') || 'No explicit prohibitions captured.', 1024),
          inline: false,
        },
        {
          name: 'Observed campaign performance',
          value: truncate(performanceSummary(campaign), 1024),
          inline: false,
        },
        {
          name: 'Rights basis',
          value: truncate(
            `Source: ${campaign.source.permission.status}; commercial: ${campaign.rights.commercial_redistribution.status}; IP: ${campaign.rights.underlying_ip_basis}; audio: ${campaign.rights.audio.basis}/${campaign.rights.audio.permission.status}`,
            1024,
          ),
          inline: false,
        },
        ...(campaign.rights.underlying_ip_basis === 'campaign_claimed_scope' ? [{
          name: 'Campaign-supplied source claim',
          value: truncate([
            `${campaign.source.media_urls.filter(isCampaignMediaCandidateUrl).length} video/file candidate(s); not downloaded or verified.`,
            `Campaign evidence: ${campaign.source.permission.evidence_text.replace(/https?:\/\/\S+/gu, '[link in evidence]')}`,
            'This is a campaign claim for its supplied material, not proof it owns third-party footage.',
          ].join('\n'), 1024),
          inline: false,
        }] : []),
        {
          name: 'Cross-posting',
          value: campaign.distribution.cross_posting === 'unknown'
            ? campaign.operator_assumptions.cross_posting.status === 'accepted'
              ? 'Campaign evidence is unknown. Operator accepts testing the same asset on listed platforms; this is not marketplace permission and each publication needs separate approval.'
              : 'Unconfirmed - approve only one destination until the brief proves otherwise.'
            : campaign.distribution.cross_posting,
          inline: false,
        },
        ...(reviewItems.length > 0 ? [{
          name: 'Needs operator attention',
          value: truncate(reviewItems.join('\n'), 1024),
          inline: false,
        }] : []),
        { name: 'Revision', value: revisionHash, inline: false },
      ],
      footer: { text: 'Acceptance does not start media production and does not authorize publication or marketplace submission.' },
      timestamp: task.submitted_at,
    }],
    components: buildApprovalButtons(task.task_id, {
      approveLabel: 'Accept Campaign Revision',
      rejectLabel: 'Reject / Feedback',
    }),
  };
  return { task, payload };
}
