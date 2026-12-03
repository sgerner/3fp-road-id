-- Database performance audit improvements:
-- 1. Drop exact duplicate indexes that add write overhead without planner benefit.
-- 2. Add missing foreign-key indexes on SMS, accounting, volunteer email, and
--    membership payment transition tables to avoid sequential scans on joins
--    and cascading deletes.

DROP INDEX IF EXISTS public.idx_groups_slug;
DROP INDEX IF EXISTS public.learn_article_chunks_article_idx;

-- SMS tables
CREATE INDEX IF NOT EXISTS idx_sms_outbox_thread_id
	ON public.sms_outbox (thread_id)
	WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_outbox_subscription_id
	ON public.sms_outbox (subscription_id)
	WHERE subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_outbox_user_id
	ON public.sms_outbox (user_id)
	WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_outbox_created_by_user_id
	ON public.sms_outbox (created_by_user_id)
	WHERE created_by_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sms_consent_events_subscription_id
	ON public.sms_consent_events (subscription_id)
	WHERE subscription_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_consent_events_user_id
	ON public.sms_consent_events (user_id)
	WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sms_threads_activity_event_id
	ON public.sms_threads (activity_event_id)
	WHERE activity_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_threads_activity_occurrence_id
	ON public.sms_threads (activity_occurrence_id)
	WHERE activity_occurrence_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_threads_volunteer_event_id
	ON public.sms_threads (volunteer_event_id)
	WHERE volunteer_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sms_threads_volunteer_signup_id
	ON public.sms_threads (volunteer_signup_id)
	WHERE volunteer_signup_id IS NOT NULL;

-- Accounting & reconciliation tables
CREATE INDEX IF NOT EXISTS idx_group_accounting_bank_feed_items_resolved_by
	ON public.group_accounting_bank_feed_items (provider_correction_resolved_by)
	WHERE provider_correction_resolved_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_receipts_feed_item_id
	ON public.group_accounting_receipts (feed_item_id)
	WHERE feed_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_decisions_recon_id
	ON public.group_accounting_reconciliation_line_decisions (reconciliation_id);
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_decisions_actor_user_id
	ON public.group_accounting_reconciliation_line_decisions (actor_user_id)
	WHERE actor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_matches_entry_id
	ON public.group_accounting_reconciliation_line_matches (entry_id)
	WHERE entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_matches_feed_item_id
	ON public.group_accounting_reconciliation_line_matches (feed_item_id)
	WHERE feed_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_matches_statement_line_id
	ON public.group_accounting_reconciliation_line_matches (statement_line_id)
	WHERE statement_line_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_matches_created_by
	ON public.group_accounting_reconciliation_line_matches (created_by_user_id)
	WHERE created_by_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_matches_decided_by
	ON public.group_accounting_reconciliation_line_matches (decided_by_user_id)
	WHERE decided_by_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_recon_stmt_lines_decided_by
	ON public.group_accounting_reconciliation_statement_lines (decided_by_user_id)
	WHERE decided_by_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_accounting_reconciliations_reopened_by
	ON public.group_accounting_reconciliations (reopened_by_user_id)
	WHERE reopened_by_user_id IS NOT NULL;

-- Volunteer & membership transition tables
CREATE INDEX IF NOT EXISTS idx_volunteer_event_email_deliveries_signup_id
	ON public.volunteer_event_email_deliveries (volunteer_signup_id)
	WHERE volunteer_signup_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_membership_payment_transitions_membership_id
	ON public.group_membership_payment_transitions (membership_id);
CREATE INDEX IF NOT EXISTS idx_group_membership_payment_transitions_tier_id
	ON public.group_membership_payment_transitions (tier_id)
	WHERE tier_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_membership_payment_transitions_user_id
	ON public.group_membership_payment_transitions (user_id)
	WHERE user_id IS NOT NULL;
