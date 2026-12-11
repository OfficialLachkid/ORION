const EXPIRY_CLAIM = /\bexpir(?:e|es|ed|ing|y|ation)|deadline\b/iu;
const HIGH_MINIMUM_CLAIM = /\b(?:high|large|steep|unreachable|difficult)\b[^.!?]{0,80}\b(?:minimum|view|payout|threshold)|\b(?:minimum|view|payout|threshold)\b[^.!?]{0,80}\b(?:high|large|steep|unreachable|difficult)\b/iu;
const COMPLICATED_PROOF_CLAIM = /\b(?:complicated|complex|burdensome|difficult)\b[^.!?]{0,80}\b(?:proof|verification|requirement)/iu;
const PROOF_EVIDENCE = /\b(?:proof|screenshot|analytics|verification|insights|screen\s+recording)\b/iu;
const OPERATIONAL_REVIEW_REASON = /\b(?:rights?|permission|cross[- ]?posting|account|destination|proof|verification|missing|incomplete|unclear|unknown|unconfirmed|approval|submission)\b/iu;

function payoutMinimumIsDifficult(item) {
  const terms = item?.eligibility?.payout_reachability?.terms || [];
  const numeric = terms.filter((term) => Number.isInteger(term?.minimum_views));
  return numeric.length > 0 && numeric.every((term) => (
    ['difficult', 'aggregate_difficult'].includes(term.band)
  ));
}

function proofIsComplicated(item) {
  const requirements = item?.campaign?.review?.requirements || [];
  return requirements.length >= 5 || requirements.some((value) => PROOF_EVIDENCE.test(value));
}

function supportedStatement(statement, item) {
  const semanticStatement = String(statement).replace(/[_-]+/gu, ' ');
  if (EXPIRY_CLAIM.test(semanticStatement) && !item?.campaign?.timing?.expires_at
      && !item?.campaign?.timing?.submission_deadline_at) return false;
  if (HIGH_MINIMUM_CLAIM.test(semanticStatement) && !payoutMinimumIsDifficult(item)) return false;
  if (COMPLICATED_PROOF_CLAIM.test(semanticStatement) && !proofIsComplicated(item)) return false;
  return true;
}

function fallbackReason(item) {
  const payout = item?.eligibility?.payout_reachability?.terms?.find((term) => (
    Number.isInteger(term?.minimum_views)
  ));
  if (payout) {
    return `Listed ${payout.platform} payout floor is ${payout.minimum_views} views; scope still requires evidence review.`;
  }
  return 'Deterministic qualification requires a bounded operator review.';
}

function shouldReplaceZeroScore(assessment, item) {
  if (assessment.fit_score !== 0 || (item?.score || 0) <= 0) return false;
  if ((item?.eligibility?.blockers || []).length > 0) return false;
  return assessment.reasons.every((reason) => OPERATIONAL_REVIEW_REASON.test(reason));
}

export function groundCampaignQualificationResponse(response, shortlist = []) {
  const byRevision = new Map(shortlist.map((item) => [item.revision_hash, item]));
  return {
    ...response,
    assessments: response.assessments.map((assessment) => {
      const item = byRevision.get(assessment.revision_hash);
      if (!item) return assessment;
      const reasons = assessment.reasons.filter((value) => supportedStatement(value, item));
      const risks = assessment.risks.filter((value) => supportedStatement(value, item));
      const groundedReasons = reasons.length > 0 ? reasons : [fallbackReason(item)];
      const grounded = { ...assessment, reasons: groundedReasons, risks };
      if (!shouldReplaceZeroScore(grounded, item)) return grounded;
      return {
        ...grounded,
        fit_score: Math.max(10, Math.min(60, Math.trunc(item.score))),
        recommendation: 'review',
      };
    }),
  };
}
