-- Durable serialized winner election and loser reconciliation ledger for
-- paid and zero-amount group membership replacements. Prevents concurrent or
-- stale completions from overwriting successor subscription pointers and
-- leaving live Stripe subscriptions untracked.

create table if not exists public.group_membership_payment_transitions (
	id uuid primary key default gen_random_uuid(),
	group_id uuid not null references public.groups(id) on delete cascade,
	user_id uuid not null references auth.users(id) on delete cascade,
	membership_id uuid references public.group_memberships(id) on delete set null,
	payment_key text not null check (length(btrim(payment_key)) > 0),
	transition_seq bigint not null check (transition_seq >= 0),
	billing_type text not null check (billing_type in ('recurring', 'one_time', 'zero')),
	stripe_subscription_id text,
	stripe_payment_intent_id text,
	stripe_charge_id text,
	stripe_invoice_id text,
	stripe_checkout_session_id text,
	expected_predecessor_sub_id text,
	expected_predecessor_seq bigint,
	observed_predecessor_sub_id text,
	observed_predecessor_seq bigint not null default 0,
	resolution text not null check (
		resolution in ('winner_pending', 'winner_completed', 'loser_pending', 'loser_reconciled')
	),
	reconciliation_action text,
	stripe_refund_id text,
	tier_id uuid references public.group_membership_tiers(id) on delete set null,
	interval_unit text,
	amount_cents integer,
	last_error text,
	created_at timestamptz not null default timezone('utc', now()),
	updated_at timestamptz not null default timezone('utc', now()),
	completed_at timestamptz,
	unique (group_id, payment_key)
);

create unique index if not exists group_membership_payment_transitions_active_winner_idx
	on public.group_membership_payment_transitions (group_id, user_id)
	where resolution = 'winner_pending';

create unique index if not exists group_membership_payment_transitions_winner_seq_idx
	on public.group_membership_payment_transitions (group_id, user_id, transition_seq)
	where resolution in ('winner_pending', 'winner_completed');

create index if not exists group_membership_payment_transitions_user_group_seq_idx
	on public.group_membership_payment_transitions (
		group_id,
		user_id,
		transition_seq desc,
		created_at desc
	);

create index if not exists group_membership_payment_transitions_sub_idx
	on public.group_membership_payment_transitions (group_id, stripe_subscription_id)
	where stripe_subscription_id is not null;

alter table public.group_membership_payment_transitions enable row level security;

revoke all on table public.group_membership_payment_transitions from public, anon, authenticated;
grant select, insert, update, delete
	on table public.group_membership_payment_transitions
	to service_role;

create or replace function public.claim_group_membership_payment_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_payment_key text,
	p_billing_type text,
	p_stripe_subscription_id text default null,
	p_stripe_payment_intent_id text default null,
	p_stripe_charge_id text default null,
	p_stripe_invoice_id text default null,
	p_stripe_checkout_session_id text default null,
	p_expected_predecessor_sub_id text default null,
	p_expected_predecessor_seq bigint default null,
	p_tier_id uuid default null,
	p_interval_unit text default null,
	p_amount_cents integer default null,
	p_force_loser boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_payment_key text := nullif(btrim(p_payment_key), '');
	v_billing_type text := nullif(btrim(p_billing_type), '');
	v_sub_id text := nullif(btrim(p_stripe_subscription_id), '');
	v_pi_id text := nullif(btrim(p_stripe_payment_intent_id), '');
	v_charge_id text := nullif(btrim(p_stripe_charge_id), '');
	v_invoice_id text := nullif(btrim(p_stripe_invoice_id), '');
	v_cs_id text := nullif(btrim(p_stripe_checkout_session_id), '');
	v_expected_sub_raw text := nullif(btrim(p_expected_predecessor_sub_id), '');
	v_expected_sub text := null;
	v_interval text := nullif(btrim(p_interval_unit), '');
	v_now timestamptz := timezone('utc', now());
	v_membership public.group_memberships;
	v_has_membership boolean := false;
	v_billing public.group_membership_billing;
	v_current_sub_id text := null;
	v_latest_winner_seq bigint := 0;
	v_completed_winner_seq bigint := 0;
	v_existing public.group_membership_payment_transitions;
	v_active_winner public.group_membership_payment_transitions;
	v_has_active_winner boolean := false;
	v_is_same_current_sub boolean := false;
	v_is_loser boolean := false;
	v_loser_reason text := null;
	v_observed_sub text := null;
	v_inserted public.group_membership_payment_transitions;
begin
	if p_group_id is null or p_user_id is null or v_payment_key is null then
		raise exception 'group_id, user_id, and payment_key are required' using errcode = '22023';
	end if;
	if v_billing_type is null or v_billing_type not in ('recurring', 'one_time') then
		raise exception 'billing_type must be recurring or one_time' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('membership_replacement:' || p_group_id::text || ':' || p_user_id::text, 0)
	);

	select *
	into v_membership
	from public.group_memberships m
	where m.group_id = p_group_id
		and m.user_id = p_user_id
		and m.status in ('active', 'past_due', 'paused')
	order by m.created_at desc
	limit 1
	for update;
	v_has_membership := found;

	if v_has_membership then
		select *
		into v_billing
		from public.group_membership_billing b
		where b.membership_id = v_membership.id
		for update;
		if found then
			v_current_sub_id := nullif(btrim(v_billing.stripe_subscription_id), '');
		end if;
	end if;

	select
		coalesce(max(t.transition_seq), 0),
		coalesce(max(t.transition_seq) filter (where t.resolution = 'winner_completed'), 0)
	into v_latest_winner_seq, v_completed_winner_seq
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.resolution in ('winner_pending', 'winner_completed');

	select *
	into v_existing
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.payment_key = v_payment_key
	for update;

	if found then
		if (v_sub_id is not null and v_existing.stripe_subscription_id is null)
			or (v_pi_id is not null and v_existing.stripe_payment_intent_id is null)
			or (v_charge_id is not null and v_existing.stripe_charge_id is null)
			or (v_invoice_id is not null and v_existing.stripe_invoice_id is null)
			or (v_cs_id is not null and v_existing.stripe_checkout_session_id is null) then
			update public.group_membership_payment_transitions
			set stripe_subscription_id = coalesce(stripe_subscription_id, v_sub_id),
				stripe_payment_intent_id = coalesce(stripe_payment_intent_id, v_pi_id),
				stripe_charge_id = coalesce(stripe_charge_id, v_charge_id),
				stripe_invoice_id = coalesce(stripe_invoice_id, v_invoice_id),
				stripe_checkout_session_id = coalesce(stripe_checkout_session_id, v_cs_id),
				updated_at = v_now
			where id = v_existing.id
			returning * into v_existing;
		end if;

		if v_existing.resolution = 'winner_completed' then
			if v_existing.transition_seq < v_latest_winner_seq
				or (v_sub_id is not null and v_current_sub_id is distinct from v_sub_id) then
				return jsonb_build_object(
					'outcome', 'superseded_historical_winner',
					'transition', to_jsonb(v_existing),
					'membership_id', case when v_has_membership then v_membership.id else v_existing.membership_id end,
					'current_subscription_id', v_current_sub_id,
					'completed_seq', v_completed_winner_seq
				);
			end if;

			return jsonb_build_object(
				'outcome', 'already_completed_winner',
				'transition', to_jsonb(v_existing),
				'membership_id', case when v_has_membership then v_membership.id else v_existing.membership_id end,
				'current_subscription_id', v_current_sub_id,
				'completed_seq', v_completed_winner_seq
			);
		end if;

		if v_existing.resolution = 'winner_pending' then
			return jsonb_build_object(
				'outcome', 'winner_pending',
				'transition', to_jsonb(v_existing),
				'membership_id', case when v_has_membership then v_membership.id else v_existing.membership_id end,
				'current_subscription_id', v_current_sub_id,
				'completed_seq', v_completed_winner_seq
			);
		end if;

		if v_existing.resolution = 'loser_pending' then
			return jsonb_build_object(
				'outcome', 'loser_pending',
				'transition', to_jsonb(v_existing),
				'membership_id', case when v_has_membership then v_membership.id else v_existing.membership_id end,
				'current_subscription_id', v_current_sub_id,
				'completed_seq', v_completed_winner_seq
			);
		end if;

		return jsonb_build_object(
			'outcome', 'already_reconciled_loser',
			'transition', to_jsonb(v_existing),
			'membership_id', case when v_has_membership then v_membership.id else v_existing.membership_id end,
			'current_subscription_id', v_current_sub_id,
			'completed_seq', v_completed_winner_seq
		);
	end if;

	if v_sub_id is not null and exists (
		select 1
		from public.group_membership_payment_transitions t
		where t.group_id = p_group_id
			and t.user_id = p_user_id
			and t.resolution in ('winner_pending', 'winner_completed')
			and (
				t.observed_predecessor_sub_id = v_sub_id
				or t.expected_predecessor_sub_id = v_sub_id
			)
	) then
		return jsonb_build_object(
			'outcome', 'superseded_historical_winner',
			'transition', null,
			'membership_id', case when v_has_membership then v_membership.id else null end,
			'current_subscription_id', v_current_sub_id,
			'completed_seq', v_completed_winner_seq
		);
	end if;

	select *
	into v_active_winner
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.resolution = 'winner_pending'
	limit 1
	for update;
	v_has_active_winner := found;

	v_is_same_current_sub := (v_sub_id is not null and v_current_sub_id is not distinct from v_sub_id);

	if coalesce(p_force_loser, false) then
		v_is_loser := true;
		v_loser_reason := 'forced_stale_or_conflicting';
	elsif v_has_active_winner then
		v_is_loser := true;
		v_loser_reason := 'concurrent_winner_pending';
	elsif not v_is_same_current_sub
		and p_expected_predecessor_seq is not null
		and p_expected_predecessor_seq <> v_completed_winner_seq then
		v_is_loser := true;
		v_loser_reason := 'predecessor_seq_mismatch';
	elsif not v_is_same_current_sub
		and v_expected_sub_raw is not null then
		v_expected_sub := case
			when lower(v_expected_sub_raw) = 'none' then null
			else v_expected_sub_raw
		end;
		if v_expected_sub is distinct from v_current_sub_id then
			v_is_loser := true;
			v_loser_reason := 'predecessor_sub_mismatch';
		end if;
	end if;

	if v_is_loser then
		insert into public.group_membership_payment_transitions (
			group_id,
			user_id,
			membership_id,
			payment_key,
			transition_seq,
			billing_type,
			stripe_subscription_id,
			stripe_payment_intent_id,
			stripe_charge_id,
			stripe_invoice_id,
			stripe_checkout_session_id,
			expected_predecessor_sub_id,
			expected_predecessor_seq,
			observed_predecessor_sub_id,
			observed_predecessor_seq,
			resolution,
			reconciliation_action,
			tier_id,
			interval_unit,
			amount_cents,
			created_at,
			updated_at
		)
		values (
			p_group_id,
			p_user_id,
			case when v_has_membership then v_membership.id else null end,
			v_payment_key,
			v_completed_winner_seq,
			v_billing_type,
			v_sub_id,
			v_pi_id,
			v_charge_id,
			v_invoice_id,
			v_cs_id,
			v_expected_sub_raw,
			p_expected_predecessor_seq,
			v_current_sub_id,
			v_completed_winner_seq,
			'loser_pending',
			v_loser_reason,
			p_tier_id,
			v_interval,
			p_amount_cents,
			v_now,
			v_now
		)
		returning * into v_inserted;

		return jsonb_build_object(
			'outcome', 'loser_pending',
			'reason', v_loser_reason,
			'transition', to_jsonb(v_inserted),
			'membership_id', case when v_has_membership then v_membership.id else null end,
			'current_subscription_id', v_current_sub_id,
			'completed_seq', v_completed_winner_seq
		);
	end if;

	v_observed_sub := case
		when v_current_sub_id is distinct from v_sub_id then v_current_sub_id
		else null
	end;

	insert into public.group_membership_payment_transitions (
		group_id,
		user_id,
		membership_id,
		payment_key,
		transition_seq,
		billing_type,
		stripe_subscription_id,
		stripe_payment_intent_id,
		stripe_charge_id,
		stripe_invoice_id,
		stripe_checkout_session_id,
		expected_predecessor_sub_id,
		expected_predecessor_seq,
		observed_predecessor_sub_id,
		observed_predecessor_seq,
		resolution,
		tier_id,
		interval_unit,
		amount_cents,
		created_at,
		updated_at
	)
	values (
		p_group_id,
		p_user_id,
		case when v_has_membership then v_membership.id else null end,
		v_payment_key,
		v_completed_winner_seq + 1,
		v_billing_type,
		v_sub_id,
		v_pi_id,
		v_charge_id,
		v_invoice_id,
		v_cs_id,
		v_expected_sub_raw,
		p_expected_predecessor_seq,
		v_observed_sub,
		v_completed_winner_seq,
		'winner_pending',
		p_tier_id,
		v_interval,
		p_amount_cents,
		v_now,
		v_now
	)
	returning * into v_inserted;

	return jsonb_build_object(
		'outcome', 'winner_pending',
		'transition', to_jsonb(v_inserted),
		'membership_id', case when v_has_membership then v_membership.id else null end,
		'current_subscription_id', v_current_sub_id,
		'completed_seq', v_completed_winner_seq
	);
end;
$function$;

revoke all on function public.claim_group_membership_payment_transition(
	uuid, uuid, text, text, text, text, text, text, text, text, bigint, uuid, text, integer, boolean
) from public, anon, authenticated;
grant execute on function public.claim_group_membership_payment_transition(
	uuid, uuid, text, text, text, text, text, text, text, text, bigint, uuid, text, integer, boolean
) to service_role;

create or replace function public.complete_group_membership_payment_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_payment_key text,
	p_membership_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_payment_key text := nullif(btrim(p_payment_key), '');
	v_now timestamptz := timezone('utc', now());
	v_row public.group_membership_payment_transitions;
begin
	if p_group_id is null or p_user_id is null or v_payment_key is null then
		raise exception 'group_id, user_id, and payment_key are required' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('membership_replacement:' || p_group_id::text || ':' || p_user_id::text, 0)
	);

	select *
	into v_row
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.payment_key = v_payment_key
	for update;

	if not found then
		return jsonb_build_object('ok', false, 'reason', 'not_found');
	end if;

	if v_row.resolution = 'winner_completed' then
		return jsonb_build_object(
			'ok', true,
			'already_completed', true,
			'transition', to_jsonb(v_row)
		);
	end if;

	if v_row.resolution <> 'winner_pending' then
		return jsonb_build_object(
			'ok', false,
			'reason', 'not_winner_pending',
			'transition', to_jsonb(v_row)
		);
	end if;

	update public.group_membership_payment_transitions
	set resolution = 'winner_completed',
		membership_id = coalesce(p_membership_id, membership_id),
		last_error = null,
		completed_at = v_now,
		updated_at = v_now
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'ok', true,
		'already_completed', false,
		'transition', to_jsonb(v_row)
	);
end;
$function$;

revoke all on function public.complete_group_membership_payment_transition(
	uuid, uuid, text, uuid
) from public, anon, authenticated;
grant execute on function public.complete_group_membership_payment_transition(
	uuid, uuid, text, uuid
) to service_role;

create or replace function public.mark_group_membership_loser_reconciled(
	p_group_id uuid,
	p_user_id uuid,
	p_payment_key text,
	p_reconciliation_action text,
	p_stripe_refund_id text default null,
	p_error text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_payment_key text := nullif(btrim(p_payment_key), '');
	v_action text := left(coalesce(nullif(btrim(p_reconciliation_action), ''), 'reconciled'), 80);
	v_refund_id text := nullif(btrim(p_stripe_refund_id), '');
	v_error text := nullif(btrim(p_error), '');
	v_now timestamptz := timezone('utc', now());
	v_row public.group_membership_payment_transitions;
begin
	if p_group_id is null or p_user_id is null or v_payment_key is null then
		raise exception 'group_id, user_id, and payment_key are required' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('membership_replacement:' || p_group_id::text || ':' || p_user_id::text, 0)
	);

	select *
	into v_row
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.payment_key = v_payment_key
	for update;

	if not found then
		return jsonb_build_object('ok', false, 'reason', 'not_found');
	end if;

	if v_row.resolution = 'loser_reconciled' then
		return jsonb_build_object(
			'ok', true,
			'reconciled', true,
			'already_reconciled', true,
			'transition', to_jsonb(v_row)
		);
	end if;

	if v_row.resolution <> 'loser_pending' then
		return jsonb_build_object(
			'ok', false,
			'reason', 'not_loser_pending',
			'transition', to_jsonb(v_row)
		);
	end if;

	if v_error is not null then
		update public.group_membership_payment_transitions
		set stripe_refund_id = coalesce(v_refund_id, stripe_refund_id),
			last_error = left(v_error, 500),
			updated_at = v_now
		where id = v_row.id
		returning * into v_row;

		return jsonb_build_object(
			'ok', true,
			'reconciled', false,
			'transition', to_jsonb(v_row)
		);
	end if;

	update public.group_membership_payment_transitions
	set resolution = 'loser_reconciled',
		reconciliation_action = v_action,
		stripe_refund_id = coalesce(v_refund_id, stripe_refund_id),
		last_error = null,
		completed_at = v_now,
		updated_at = v_now
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'ok', true,
		'reconciled', true,
		'already_reconciled', false,
		'transition', to_jsonb(v_row)
	);
end;
$function$;

revoke all on function public.mark_group_membership_loser_reconciled(
	uuid, uuid, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.mark_group_membership_loser_reconciled(
	uuid, uuid, text, text, text, text
) to service_role;

create or replace function public.record_group_membership_zero_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_membership_id uuid default null,
	p_observed_predecessor_sub_id text default null,
	p_tier_id uuid default null,
	p_interval_unit text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_observed_sub text := nullif(btrim(p_observed_predecessor_sub_id), '');
	v_interval text := nullif(btrim(p_interval_unit), '');
	v_now timestamptz := timezone('utc', now());
	v_membership public.group_memberships;
	v_billing public.group_membership_billing;
	v_current_sub_id text := null;
	v_completed_seq bigint := 0;
	v_last_winner public.group_membership_payment_transitions;
	v_inserted public.group_membership_payment_transitions;
begin
	if p_group_id is null or p_user_id is null then
		raise exception 'group_id and user_id are required' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('membership_replacement:' || p_group_id::text || ':' || p_user_id::text, 0)
	);

	select *
	into v_membership
	from public.group_memberships m
	where m.group_id = p_group_id
		and m.user_id = p_user_id
		and m.status in ('active', 'past_due', 'paused')
	order by m.created_at desc
	limit 1
	for update;

	if found then
		select *
		into v_billing
		from public.group_membership_billing b
		where b.membership_id = v_membership.id
		for update;
		if found then
			v_current_sub_id := nullif(btrim(v_billing.stripe_subscription_id), '');
		end if;
	end if;

	if exists (
		select 1
		from public.group_membership_payment_transitions t
		where t.group_id = p_group_id
			and t.user_id = p_user_id
			and t.resolution = 'winner_pending'
	) then
		return jsonb_build_object(
			'ok', false,
			'reason', 'winner_pending_conflict',
			'current_subscription_id', v_current_sub_id
		);
	end if;

	if v_current_sub_id is not null and v_current_sub_id is distinct from v_observed_sub then
		return jsonb_build_object(
			'ok', false,
			'reason', 'predecessor_changed',
			'current_subscription_id', v_current_sub_id
		);
	end if;

	select coalesce(max(t.transition_seq), 0)
	into v_completed_seq
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.resolution = 'winner_completed';

	if v_completed_seq > 0 and (v_current_sub_id is null or v_current_sub_id is not distinct from v_observed_sub) then
		select *
		into v_last_winner
		from public.group_membership_payment_transitions t
		where t.group_id = p_group_id
			and t.user_id = p_user_id
			and t.resolution = 'winner_completed'
			and t.transition_seq = v_completed_seq
		limit 1;

		if found
			and v_last_winner.billing_type = 'zero'
			and v_last_winner.tier_id is not distinct from p_tier_id
			and v_last_winner.observed_predecessor_sub_id is not distinct from v_observed_sub then
			return jsonb_build_object(
				'ok', true,
				'already_recorded', true,
				'transition', to_jsonb(v_last_winner)
			);
		end if;
	end if;

	insert into public.group_membership_payment_transitions (
		group_id,
		user_id,
		membership_id,
		payment_key,
		transition_seq,
		billing_type,
		observed_predecessor_sub_id,
		observed_predecessor_seq,
		resolution,
		tier_id,
		interval_unit,
		amount_cents,
		created_at,
		updated_at,
		completed_at
	)
	values (
		p_group_id,
		p_user_id,
		coalesce(p_membership_id, v_membership.id),
		'zero:' || gen_random_uuid()::text,
		v_completed_seq + 1,
		'zero',
		v_observed_sub,
		v_completed_seq,
		'winner_completed',
		p_tier_id,
		v_interval,
		0,
		v_now,
		v_now,
		v_now
	)
	returning * into v_inserted;

	return jsonb_build_object(
		'ok', true,
		'already_recorded', false,
		'transition', to_jsonb(v_inserted)
	);
end;
$function$;

revoke all on function public.record_group_membership_zero_transition(
	uuid, uuid, uuid, text, uuid, text
) from public, anon, authenticated;
grant execute on function public.record_group_membership_zero_transition(
	uuid, uuid, uuid, text, uuid, text
) to service_role;
