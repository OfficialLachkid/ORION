-- Operator-initiated pack expansion joins approve/request_changes/reject
-- as a fourth review decision. The modal captures the list of new
-- asset plans into last_decision.asset_plans_input; the reason column
-- stays empty for this decision type because the plans themselves
-- carry the operator intent.
alter table public.digital_asset_release_reviews
  drop constraint if exists digital_asset_release_reviews_decision_check;
alter table public.digital_asset_release_reviews
  add constraint digital_asset_release_reviews_decision_check
    check (decision in ('approve', 'request_changes', 'reject', 'expand_pack'));

alter table public.digital_asset_release_reviews
  drop constraint if exists digital_asset_release_reviews_check;
alter table public.digital_asset_release_reviews
  add constraint digital_asset_release_reviews_check
    check (decision in ('approve', 'expand_pack') or length(trim(reason)) >= 3);
