const FINAL_DECISIONS = new Set(['pending', 'accepted', 'rejected']);

export function deriveInspectionMembershipDisposition({
  joinedForInspection = false,
  finalDecision = 'pending',
  hasPendingSubmissions = false,
  hasUnsettledEarnings = false,
  hasActiveTracking = false,
} = {}) {
  if (!FINAL_DECISIONS.has(finalDecision)) {
    throw new Error(`Unsupported campaign decision: ${finalDecision}`);
  }

  const protectedReasons = [
    ...(hasPendingSubmissions ? ['pending_submissions'] : []),
    ...(hasUnsettledEarnings ? ['unsettled_earnings'] : []),
    ...(hasActiveTracking ? ['active_tracking'] : []),
  ];

  if (!joinedForInspection) {
    return {
      membership_state: 'not_joined',
      automatic_unjoin_allowed: false,
      leave_action: 'none',
      protected_reasons: protectedReasons,
    };
  }

  const membershipState = finalDecision === 'accepted'
    ? 'accepted_active'
    : finalDecision === 'rejected'
      ? 'inactive_after_inspection'
      : 'joined_pending_inspection';

  return {
    membership_state: membershipState,
    automatic_unjoin_allowed: false,
    leave_action: 'none',
    leave_review_reason: finalDecision === 'rejected'
      ? (protectedReasons.length > 0
        ? 'financial_or_submission_state_protected'
        : 'marketplace_leave_contract_unproven')
      : null,
    protected_reasons: protectedReasons,
  };
}
