-- Durable serialized winner election and loser reconciliation ledger for
-- paid and zero-amount group membership replacements. Prevents concurrent or
-- stale completions and zero-payment downgrades from overwriting successor
-- subscription pointers or leaving live Stripe subscriptions untracked.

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
	v_reclaimed_zero_predecessor_sub text := null;
	v_effective_current_sub text := null;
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

	if v_has_active_winner
		and v_active_winner.billing_type = 'zero'
		and v_active_winner.updated_at < v_now - interval '5 minutes' then
		v_reclaimed_zero_predecessor_sub := nullif(btrim(v_active_winner.observed_predecessor_sub_id), '');
		delete from public.group_membership_payment_transitions
		where id = v_active_winner.id;
		v_has_active_winner := false;
	end if;

	v_effective_current_sub := coalesce(v_current_sub_id, v_reclaimed_zero_predecessor_sub);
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
		if v_expected_sub is distinct from v_current_sub_id
			and v_expected_sub is distinct from v_effective_current_sub then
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
			v_effective_current_sub,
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
		when v_effective_current_sub is distinct from v_sub_id then v_effective_current_sub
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

create or replace function public.reserve_group_membership_zero_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_tier_id uuid default null,
	p_interval_unit text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_interval text := nullif(btrim(p_interval_unit), '');
	v_now timestamptz := timezone('utc', now());
	v_membership public.group_memberships;
	v_has_membership boolean := false;
	v_billing public.group_membership_billing;
	v_current_sub_id text := null;
	v_active_winner public.group_membership_payment_transitions;
	v_observed_sub text := null;
	v_completed_seq bigint := 0;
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

	select *
	into v_active_winner
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.resolution = 'winner_pending'
	limit 1
	for update;

	if found then
		if v_active_winner.billing_type <> 'zero' then
			return jsonb_build_object(
				'ok', false,
				'reason', 'winner_pending_conflict',
				'current_subscription_id', v_current_sub_id
			);
		end if;

		if v_active_winner.tier_id is distinct from p_tier_id
			and v_active_winner.updated_at > v_now - interval '2 minutes' then
			return jsonb_build_object(
				'ok', false,
				'reason', 'winner_pending_conflict',
				'current_subscription_id', v_current_sub_id
			);
		end if;

		v_observed_sub := nullif(btrim(v_active_winner.observed_predecessor_sub_id), '');
		if v_current_sub_id is not null
			and v_observed_sub is not null
			and v_current_sub_id is distinct from v_observed_sub then
			return jsonb_build_object(
				'ok', false,
				'reason', 'predecessor_changed',
				'current_subscription_id', v_current_sub_id
			);
		end if;

		v_observed_sub := coalesce(v_observed_sub, v_current_sub_id);

		update public.group_membership_payment_transitions
		set membership_id = case when v_has_membership then v_membership.id else membership_id end,
			observed_predecessor_sub_id = v_observed_sub,
			tier_id = p_tier_id,
			interval_unit = v_interval,
			updated_at = v_now
		where id = v_active_winner.id
		returning * into v_active_winner;

		return jsonb_build_object(
			'ok', true,
			'reused', true,
			'transition', to_jsonb(v_active_winner),
			'membership', case when v_has_membership then to_jsonb(v_membership) else null end,
			'observed_predecessor_sub_id', v_observed_sub
		);
	end if;

	select coalesce(max(t.transition_seq), 0)
	into v_completed_seq
	from public.group_membership_payment_transitions t
	where t.group_id = p_group_id
		and t.user_id = p_user_id
		and t.resolution = 'winner_completed';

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
		updated_at
	)
	values (
		p_group_id,
		p_user_id,
		case when v_has_membership then v_membership.id else null end,
		'zero:' || gen_random_uuid()::text,
		v_completed_seq + 1,
		'zero',
		v_current_sub_id,
		v_completed_seq,
		'winner_pending',
		p_tier_id,
		v_interval,
		0,
		v_now,
		v_now
	)
	returning * into v_inserted;

	return jsonb_build_object(
		'ok', true,
		'reused', false,
		'transition', to_jsonb(v_inserted),
		'membership', case when v_has_membership then to_jsonb(v_membership) else null end,
		'observed_predecessor_sub_id', v_current_sub_id
	);
end;
$function$;

revoke all on function public.reserve_group_membership_zero_transition(
	uuid, uuid, uuid, text
) from public, anon, authenticated;
grant execute on function public.reserve_group_membership_zero_transition(
	uuid, uuid, uuid, text
) to service_role;

create or replace function public.release_group_membership_zero_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_payment_key text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_payment_key text := nullif(btrim(p_payment_key), '');
	v_membership public.group_memberships;
	v_billing public.group_membership_billing;
	v_current_sub_id text := null;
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

	if not found or v_row.billing_type <> 'zero' or v_row.resolution <> 'winner_pending' then
		return jsonb_build_object('ok', true, 'released', false);
	end if;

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

	if nullif(btrim(v_row.observed_predecessor_sub_id), '') is not null and v_current_sub_id is null then
		return jsonb_build_object('ok', true, 'released', false, 'preserved_for_recovery', true);
	end if;

	delete from public.group_membership_payment_transitions
	where id = v_row.id;

	return jsonb_build_object('ok', true, 'released', true);
end;
$function$;

revoke all on function public.release_group_membership_zero_transition(
	uuid, uuid, text
) from public, anon, authenticated;
grant execute on function public.release_group_membership_zero_transition(
	uuid, uuid, text
) to service_role;

create or replace function public.finalize_group_membership_zero_transition(
	p_group_id uuid,
	p_user_id uuid,
	p_payment_key text,
	p_tier_id uuid,
	p_is_one_time boolean default false,
	p_interval_unit text default null,
	p_renews_at timestamptz default null,
	p_target_status text default 'active',
	p_source text default 'online',
	p_application_id uuid default null,
	p_contact_full_name text default null,
	p_contact_email text default null,
	p_contact_phone text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
	v_payment_key text := nullif(btrim(p_payment_key), '');
	v_interval text := case
		when coalesce(p_is_one_time, false) then null
		else nullif(btrim(p_interval_unit), '')
	end;
	v_target_status text := case
		when nullif(btrim(p_target_status), '') in ('active', 'past_due', 'cancelled', 'expired', 'paused')
			then btrim(p_target_status)
		else 'active'
	end;
	v_source text := case
		when nullif(btrim(p_source), '') in ('online', 'manual_offline')
			then btrim(p_source)
		else 'online'
	end;
	v_contact_name text := nullif(btrim(p_contact_full_name), '');
	v_contact_email text := nullif(btrim(p_contact_email), '');
	v_contact_phone text := nullif(btrim(p_contact_phone), '');
	v_now timestamptz := timezone('utc', now());
	v_row public.group_membership_payment_transitions;
	v_observed_sub text := null;
	v_membership public.group_memberships;
	v_has_membership boolean := false;
	v_billing public.group_membership_billing;
	v_has_billing boolean := false;
	v_current_sub_id text := null;
	v_next_renews_at timestamptz := null;
	v_next_status text := null;
	v_action text := null;
	v_has_scoped_contacts boolean := false;
	v_membership_json jsonb := null;
begin
	if p_group_id is null or p_user_id is null or v_payment_key is null or p_tier_id is null then
		raise exception 'group_id, user_id, payment_key, and tier_id are required' using errcode = '22023';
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
		return jsonb_build_object(
			'ok', false,
			'reason', 'reservation_not_found'
		);
	end if;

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

	v_observed_sub := nullif(btrim(v_row.observed_predecessor_sub_id), '');

	if v_row.resolution = 'winner_completed' then
		return jsonb_build_object(
			'ok', true,
			'already_completed', true,
			'action', coalesce(nullif(btrim(v_row.reconciliation_action), ''), 'changed_immediately'),
			'membership', case when v_has_membership then to_jsonb(v_membership) else null end,
			'superseded_subscription_id', v_observed_sub,
			'transition', to_jsonb(v_row)
		);
	end if;

	if v_row.resolution <> 'winner_pending' or v_row.billing_type <> 'zero' then
		return jsonb_build_object(
			'ok', false,
			'reason', 'not_zero_winner_pending',
			'transition', to_jsonb(v_row)
		);
	end if;

	if v_has_membership then
		select *
		into v_billing
		from public.group_membership_billing b
		where b.membership_id = v_membership.id
		for update;
		v_has_billing := found;
		if v_has_billing then
			v_current_sub_id := nullif(btrim(v_billing.stripe_subscription_id), '');
		end if;
	end if;

	if v_current_sub_id is not null and v_current_sub_id is distinct from v_observed_sub then
		return jsonb_build_object(
			'ok', false,
			'reason', 'predecessor_changed',
			'current_subscription_id', v_current_sub_id
		);
	end if;

	if not v_has_membership then
		v_action := 'joined';
		v_next_renews_at := case when coalesce(p_is_one_time, false) then null else p_renews_at end;

		insert into public.group_memberships (
			group_id,
			user_id,
			tier_id,
			status,
			source,
			started_at,
			renews_at,
			ends_at,
			cancel_at_period_end,
			interval_unit,
			contribution_amount_cents,
			created_by_owner_id,
			created_from_application_id,
			created_at,
			updated_at
		)
		values (
			p_group_id,
			p_user_id,
			p_tier_id,
			v_target_status,
			v_source,
			v_now,
			v_next_renews_at,
			null,
			false,
			v_interval,
			0,
			null,
			p_application_id,
			v_now,
			v_now
		)
		returning * into v_membership;
	else
		v_action := 'changed_immediately';

		if v_observed_sub is not null then
			insert into public.group_membership_billing (
				membership_id,
				stripe_customer_id,
				stripe_subscription_id,
				stripe_price_id,
				last_payment_status,
				next_billing_at,
				created_at,
				updated_at
			)
			values (
				v_membership.id,
				case when v_has_billing then v_billing.stripe_customer_id else null end,
				null,
				null,
				'canceled',
				null,
				v_now,
				v_now
			)
			on conflict (membership_id) do update
			set stripe_customer_id = excluded.stripe_customer_id,
				stripe_subscription_id = null,
				stripe_price_id = null,
				last_payment_status = 'canceled',
				next_billing_at = null,
				updated_at = v_now;
		elsif v_has_billing then
			update public.group_membership_billing
			set stripe_subscription_id = null,
				stripe_price_id = null,
				next_billing_at = null,
				updated_at = v_now
			where membership_id = v_membership.id;
		end if;

		if to_regclass('public.group_membership_tier_change_requests') is not null then
			update public.group_membership_tier_change_requests
			set status = 'cancelled',
				updated_at = v_now
			where membership_id = v_membership.id
				and status = 'pending';
		end if;

		v_next_renews_at := case
			when coalesce(p_is_one_time, false) then null
			when v_observed_sub is not null
				or v_membership.tier_id is distinct from p_tier_id
				or v_membership.interval_unit is distinct from v_interval
				or v_membership.renews_at is null
				then p_renews_at
			else v_membership.renews_at
		end;

		v_next_status := case
			when v_membership.status = 'active' then v_target_status
			else v_membership.status
		end;

		update public.group_memberships
		set tier_id = p_tier_id,
			status = v_next_status,
			contribution_amount_cents = 0,
			renews_at = v_next_renews_at,
			interval_unit = v_interval,
			cancel_at_period_end = false,
			ends_at = null,
			updated_at = v_now
		where id = v_membership.id
		returning * into v_membership;
	end if;

	v_membership_json := to_jsonb(v_membership);

	if v_contact_name is not null or v_contact_email is not null or v_contact_phone is not null then
		select exists (
			select 1
			from information_schema.columns c
			where c.table_schema = 'public'
				and c.table_name = 'group_memberships'
				and c.column_name = 'contact_full_name'
		)
		into v_has_scoped_contacts;

		if v_has_scoped_contacts then
			execute '
				update public.group_memberships
				set contact_full_name = coalesce($1, contact_full_name),
					contact_email = coalesce($2, contact_email),
					contact_phone = coalesce($3, contact_phone)
				where id = $4
				returning to_jsonb(group_memberships.*)
			'
			into v_membership_json
			using v_contact_name, v_contact_email, v_contact_phone, v_membership.id;
		end if;
	end if;

	if p_application_id is not null
		and to_regclass('public.group_membership_applications') is not null then
		update public.group_membership_applications
		set status = 'completed',
			updated_at = v_now
		where id = p_application_id
			and group_id = p_group_id
			and user_id = p_user_id
			and status in ('approved', 'payment_pending');
	end if;

	update public.group_membership_payment_transitions
	set resolution = 'winner_completed',
		reconciliation_action = v_action,
		membership_id = v_membership.id,
		tier_id = p_tier_id,
		interval_unit = v_interval,
		last_error = null,
		completed_at = v_now,
		updated_at = v_now
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'ok', true,
		'already_completed', false,
		'action', v_action,
		'membership', v_membership_json,
		'superseded_subscription_id', v_observed_sub,
		'transition', to_jsonb(v_row)
	);
end;
$function$;

revoke all on function public.finalize_group_membership_zero_transition(
	uuid, uuid, text, uuid, boolean, text, timestamptz, text, text, uuid, text, text, text
) from public, anon, authenticated;
grant execute on function public.finalize_group_membership_zero_transition(
	uuid, uuid, text, uuid, boolean, text, timestamptz, text, text, uuid, text, text, text
) to service_role;
