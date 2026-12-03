-- Add durable in-flight claim, Stripe reconciliation, monotonic order state,
-- and crash-safe email delivery coordination for merch_refunds / merch_orders.
alter table public.merch_refunds
	add column if not exists idempotency_key text,
	add column if not exists caller_supplied_key boolean not null default false,
	add column if not exists request_fingerprint text,
	add column if not exists claimed_at timestamptz,
	add column if not exists stripe_requested_at timestamptz,
	add column if not exists completed_at timestamptz,
	add column if not exists email_status text not null default 'pending',
	add column if not exists email_claimed_at timestamptz,
	add column if not exists email_sent_at timestamptz,
	add column if not exists email_message_id text,
	add column if not exists email_error text,
	add column if not exists error_message text,
	add column if not exists updated_at timestamptz not null default timezone('utc', now());

do $$
begin
	if not exists (
		select 1
		from pg_constraint
		where conrelid = 'public.merch_refunds'::regclass
			and conname = 'merch_refunds_email_status_check'
	) then
		alter table public.merch_refunds
			add constraint merch_refunds_email_status_check
			check (email_status in ('pending', 'sending', 'sent', 'failed'));
	end if;
end $$;

create unique index if not exists merch_refunds_order_idempotency_key_unique
	on public.merch_refunds (order_id, idempotency_key)
	where idempotency_key is not null;

create table if not exists public.email_delivery_idempotency (
	idempotency_key text primary key,
	context text,
	message_id text,
	sent_at timestamptz not null default timezone('utc', now()),
	created_at timestamptz not null default timezone('utc', now())
);

alter table public.email_delivery_idempotency enable row level security;

drop policy if exists email_delivery_idempotency_no_access on public.email_delivery_idempotency;
create policy email_delivery_idempotency_no_access
	on public.email_delivery_idempotency
	for all
	to anon, authenticated
	using (false)
	with check (false);

revoke all on table public.email_delivery_idempotency from public, anon, authenticated;
grant select, insert, update, delete on table public.email_delivery_idempotency to service_role;

create or replace function public.guard_merch_orders_monotonic_state()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_can_readmit_unbound_canceled boolean := false;
begin
	if old.payment_status = 'refunded' or old.status = 'refunded' then
		new.payment_status := 'refunded';
		new.status := 'refunded';
	elsif old.payment_status = 'paid' and new.payment_status in ('unpaid', 'failed') then
		new.payment_status := 'paid';
	end if;

	v_can_readmit_unbound_canceled := (
		old.status = 'canceled'
		and new.status = 'pending'
		and coalesce(old.payment_status, 'unpaid') not in ('paid', 'refunded')
		and coalesce(new.payment_status, 'unpaid') = 'unpaid'
		and nullif(btrim(coalesce(old.stripe_payment_intent_id, '')), '') is null
		and nullif(btrim(coalesce(to_jsonb(old)->>'stripe_checkout_session_id', '')), '') is null
	);

	if old.status = 'refunded' then
		new.status := 'refunded';
	elsif old.status = 'canceled'
		and new.status in ('pending', 'paid', 'processing', 'failed')
		and not v_can_readmit_unbound_canceled then
		new.status := 'canceled';
	elsif old.status = 'fulfilled' and new.status in ('pending', 'paid', 'processing', 'failed') then
		new.status := 'fulfilled';
		new.fulfillment_status := 'fulfilled';
	elsif old.status = 'processing' and new.status in ('pending', 'paid', 'failed') then
		new.status := 'processing';
	elsif old.status = 'paid' and new.status in ('pending', 'failed') then
		new.status := 'paid';
	end if;

	if old.fulfillment_status = 'fulfilled'
		and new.fulfillment_status in ('not_started', 'queued', 'in_progress', 'failed') then
		new.fulfillment_status := 'fulfilled';
	end if;

	if new.payment_status = 'refunded' or new.status = 'refunded'
		or coalesce(to_jsonb(old)->>'checkout_state', '') = 'refunded' then
		new := jsonb_populate_record(new, '{"checkout_state":"refunded"}'::jsonb);
	elsif coalesce(to_jsonb(old)->>'checkout_state', '') = 'paid'
		and coalesce(to_jsonb(new)->>'checkout_state', '') in ('admitted', 'ready', 'repricing', 'failed', 'canceled') then
		new := jsonb_populate_record(new, '{"checkout_state":"paid"}'::jsonb);
	elsif old.status = 'canceled'
		and not v_can_readmit_unbound_canceled
		and coalesce(to_jsonb(old)->>'checkout_state', '') = 'canceled'
		and coalesce(to_jsonb(new)->>'checkout_state', '') in ('admitted', 'ready', 'repricing', 'paid', 'failed') then
		new := jsonb_populate_record(new, '{"checkout_state":"canceled"}'::jsonb);
	end if;

	new.paid_at := coalesce(old.paid_at, new.paid_at);
	return new;
end;
$$;

revoke all on function public.guard_merch_orders_monotonic_state() from public, anon, authenticated;
grant execute on function public.guard_merch_orders_monotonic_state() to service_role;

drop trigger if exists merch_orders_monotonic_state_guard on public.merch_orders;
create trigger merch_orders_monotonic_state_guard
	before update on public.merch_orders
	for each row
	execute function public.guard_merch_orders_monotonic_state();

create or replace function public.claim_merch_order_refund(
	p_order_id uuid,
	p_requested_amount_cents integer default null,
	p_reason text default null,
	p_request_fingerprint text default null,
	p_idempotency_key text default null,
	p_created_by_user_id uuid default null,
	p_claim_ttl_seconds integer default 120,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_existing public.merch_refunds;
	v_created public.merch_refunds;
	v_clean_key text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
	v_clean_reason text := nullif(btrim(coalesce(p_reason, '')), '');
	v_fingerprint text := coalesce(
		nullif(btrim(coalesce(p_request_fingerprint, '')), ''),
		coalesce(p_requested_amount_cents::text, 'full') || ':' || coalesce(v_clean_reason, '')
	);
	v_lease_cutoff timestamptz := p_now - make_interval(
		secs => greatest(1, coalesce(p_claim_ttl_seconds, 120))
	);
	v_succeeded_cents integer := 0;
	v_reserved_cents integer := 0;
	v_remaining_cents integer := 0;
	v_amount_cents integer := 0;
	v_has_unfinalized boolean := false;
	v_new_id uuid;
	v_effective_key text;
begin
	if p_order_id is null then
		raise exception 'Order id is required.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = p_order_id
	for update;

	if not found then
		raise exception 'Order not found.';
	end if;

	if coalesce(btrim(v_order.stripe_payment_intent_id), '') = ''
		or coalesce(btrim(v_order.stripe_connected_account_id), '') = '' then
		raise exception 'Order is missing Stripe payment details.';
	end if;

	perform 1
	from public.merch_refunds
	where order_id = p_order_id
	order by id
	for update;

	select coalesce(sum(amount_cents), 0)
	into v_succeeded_cents
	from public.merch_refunds
	where order_id = p_order_id
		and status = 'succeeded';

	if v_clean_key is not null then
		select *
		into v_existing
		from public.merch_refunds
		where order_id = p_order_id
			and idempotency_key = v_clean_key
		limit 1;

		if found then
			if v_existing.request_fingerprint is not null
				and v_existing.request_fingerprint is distinct from v_fingerprint then
				raise exception 'Idempotency key was already used with different refund parameters.';
			end if;

			if v_existing.completed_at is not null and v_existing.status in ('succeeded', 'failed') then
				if v_existing.status = 'failed' then
					raise exception '%', coalesce(
						nullif(btrim(v_existing.error_message), ''),
						'Previous refund attempt for this idempotency key failed.'
					);
				end if;

				return jsonb_build_object(
					'action', 'replayed',
					'order', to_jsonb(v_order),
					'refund', to_jsonb(v_existing),
					'fully_refunded', (v_succeeded_cents >= v_order.total_cents and v_order.total_cents > 0)
				);
			end if;

			if v_existing.claimed_at is not null and v_existing.claimed_at > v_lease_cutoff then
				raise exception 'Refund request is already in progress for this order.';
			end if;

			update public.merch_refunds
			set claimed_at = p_now,
				updated_at = p_now
			where id = v_existing.id
			returning * into v_existing;

			return jsonb_build_object(
				'action', 'reclaimed',
				'order', to_jsonb(v_order),
				'refund', to_jsonb(v_existing),
				'fully_refunded', (v_succeeded_cents >= v_order.total_cents and v_order.total_cents > 0)
			);
		end if;
	else
		if exists (
			select 1
			from public.merch_refunds
			where order_id = p_order_id
				and completed_at is null
				and idempotency_key is not null
				and claimed_at is not null
				and claimed_at > v_lease_cutoff
		) then
			raise exception 'Another refund is already in progress for this order.';
		end if;

		select *
		into v_existing
		from public.merch_refunds
		where order_id = p_order_id
			and completed_at is null
			and caller_supplied_key = false
			and idempotency_key is not null
			and (claimed_at is null or claimed_at <= v_lease_cutoff)
		order by created_at asc
		limit 1;

		if found then
			if v_existing.request_fingerprint is not distinct from v_fingerprint then
				update public.merch_refunds
				set claimed_at = p_now,
					updated_at = p_now
				where id = v_existing.id
				returning * into v_existing;

				return jsonb_build_object(
					'action', 'reclaimed',
					'order', to_jsonb(v_order),
					'refund', to_jsonb(v_existing),
					'fully_refunded', (v_succeeded_cents >= v_order.total_cents and v_order.total_cents > 0)
				);
			end if;

			raise exception 'A previous refund attempt on this order did not finish reconciling; retry that refund first.';
		end if;
	end if;

	if lower(coalesce(v_order.payment_status, '')) <> 'paid' then
		raise exception 'Only paid orders can be refunded.';
	end if;

	select coalesce(sum(amount_cents), 0)
	into v_reserved_cents
	from public.merch_refunds
	where order_id = p_order_id
		and status in ('succeeded', 'pending');

	select exists (
		select 1
		from public.merch_refunds
		where order_id = p_order_id
			and (completed_at is null or status = 'pending')
	)
	into v_has_unfinalized;

	v_remaining_cents := v_order.total_cents - v_reserved_cents;

	if v_remaining_cents <= 0 then
		if v_has_unfinalized then
			raise exception 'Another refund is already in progress for this order.';
		end if;
		raise exception 'Order has already been fully refunded.';
	end if;

	if p_requested_amount_cents is null then
		if v_has_unfinalized then
			raise exception 'Another refund is already in progress for this order.';
		end if;
		v_amount_cents := v_remaining_cents;
	else
		if p_requested_amount_cents <= 0 then
			raise exception 'Refund amount is invalid.';
		end if;
		if p_requested_amount_cents > v_remaining_cents then
			raise exception 'Refund amount exceeds remaining refundable balance ($%).',
				trim(to_char(v_remaining_cents::numeric / 100.0, 'FM999999990.00'));
		end if;
		v_amount_cents := p_requested_amount_cents;
	end if;

	v_new_id := gen_random_uuid();
	v_effective_key := coalesce(v_clean_key, 'merch-refund:' || v_new_id::text);

	insert into public.merch_refunds (
		id,
		order_id,
		stripe_refund_id,
		amount_cents,
		reason,
		status,
		created_by_user_id,
		idempotency_key,
		caller_supplied_key,
		request_fingerprint,
		claimed_at,
		stripe_requested_at,
		completed_at,
		email_status,
		updated_at
	) values (
		v_new_id,
		p_order_id,
		null,
		v_amount_cents,
		v_clean_reason,
		'pending',
		p_created_by_user_id,
		v_effective_key,
		(v_clean_key is not null),
		v_fingerprint,
		p_now,
		null,
		null,
		'pending',
		p_now
	)
	returning * into v_created;

	return jsonb_build_object(
		'action', 'claimed',
		'order', to_jsonb(v_order),
		'refund', to_jsonb(v_created),
		'fully_refunded', false
	);
end;
$$;

revoke all on function public.claim_merch_order_refund(
	uuid,
	integer,
	text,
	text,
	text,
	uuid,
	integer,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.claim_merch_order_refund(
	uuid,
	integer,
	text,
	text,
	text,
	uuid,
	integer,
	timestamptz
) to service_role;

create or replace function public.mark_merch_refund_stripe_requested(
	p_refund_id uuid,
	p_order_id uuid,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_refund public.merch_refunds;
begin
	if p_order_id is null or p_refund_id is null then
		raise exception 'Order id and refund id are required.';
	end if;

	update public.merch_refunds
	set stripe_requested_at = coalesce(stripe_requested_at, p_now),
		updated_at = p_now
	where id = p_refund_id
		and order_id = p_order_id
	returning * into v_refund;

	if not found then
		raise exception 'Refund claim not found.';
	end if;

	return to_jsonb(v_refund);
end;
$$;

revoke all on function public.mark_merch_refund_stripe_requested(
	uuid,
	uuid,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.mark_merch_refund_stripe_requested(
	uuid,
	uuid,
	timestamptz
) to service_role;

create or replace function public.finalize_merch_order_refund(
	p_refund_id uuid,
	p_order_id uuid,
	p_stripe_refund_id text default null,
	p_amount_cents integer default null,
	p_status text default 'succeeded',
	p_error_message text default null,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_refund public.merch_refunds;
	v_next_status text;
	v_clean_stripe_id text := nullif(btrim(coalesce(p_stripe_refund_id, '')), '');
	v_succeeded_cents integer := 0;
	v_fully_refunded boolean := false;
begin
	if p_order_id is null or p_refund_id is null then
		raise exception 'Order id and refund id are required.';
	end if;

	if p_status not in ('succeeded', 'pending', 'failed') then
		raise exception 'Invalid refund status.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = p_order_id
	for update;

	if not found then
		raise exception 'Order not found.';
	end if;

	select *
	into v_refund
	from public.merch_refunds
	where id = p_refund_id
		and order_id = p_order_id
	for update;

	if not found then
		raise exception 'Refund claim not found.';
	end if;

	if v_refund.status = 'succeeded' then
		v_next_status := 'succeeded';
	elsif v_refund.status = 'failed' and v_refund.completed_at is not null and p_status = 'pending' then
		v_next_status := 'failed';
	else
		v_next_status := p_status;
	end if;

	update public.merch_refunds
	set stripe_refund_id = coalesce(v_clean_stripe_id, stripe_refund_id),
		amount_cents = case
			when p_amount_cents is not null and p_amount_cents > 0 then p_amount_cents
			else amount_cents
		end,
		status = v_next_status,
		error_message = case
			when v_next_status = 'failed' then coalesce(nullif(btrim(p_error_message), ''), error_message)
			else null
		end,
		claimed_at = null,
		stripe_requested_at = case
			when coalesce(v_clean_stripe_id, stripe_refund_id) is not null then coalesce(stripe_requested_at, p_now)
			else stripe_requested_at
		end,
		completed_at = case
			when v_next_status in ('succeeded', 'failed') then coalesce(completed_at, p_now)
			else null
		end,
		updated_at = p_now
	where id = p_refund_id
	returning * into v_refund;

	select coalesce(sum(amount_cents), 0)
	into v_succeeded_cents
	from public.merch_refunds
	where order_id = p_order_id
		and status = 'succeeded';

	v_fully_refunded := (v_succeeded_cents >= v_order.total_cents and v_order.total_cents > 0);

	update public.merch_orders
	set status = case when v_fully_refunded then 'refunded' else v_order.status end,
		payment_status = case when v_fully_refunded then 'refunded' else v_order.payment_status end,
		updated_at = p_now
	where id = p_order_id
	returning * into v_order;

	return jsonb_build_object(
		'order', to_jsonb(v_order),
		'refund', to_jsonb(v_refund),
		'refunded_total_cents', v_succeeded_cents,
		'fully_refunded', v_fully_refunded
	);
end;
$$;

revoke all on function public.finalize_merch_order_refund(
	uuid,
	uuid,
	text,
	integer,
	text,
	text,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.finalize_merch_order_refund(
	uuid,
	uuid,
	text,
	integer,
	text,
	text,
	timestamptz
) to service_role;

create or replace function public.release_merch_order_refund_claim(
	p_refund_id uuid,
	p_order_id uuid,
	p_stripe_refund_id text default null,
	p_error_message text default null,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_refund public.merch_refunds;
	v_clean_stripe_id text := nullif(btrim(coalesce(p_stripe_refund_id, '')), '');
begin
	if p_order_id is null or p_refund_id is null then
		raise exception 'Order id and refund id are required.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = p_order_id
	for update;

	if not found then
		return null;
	end if;

	select *
	into v_refund
	from public.merch_refunds
	where id = p_refund_id
		and order_id = p_order_id
	for update;

	if not found then
		return null;
	end if;

	if v_refund.completed_at is not null and v_refund.status in ('succeeded', 'failed') then
		return to_jsonb(v_refund);
	end if;

	update public.merch_refunds
	set stripe_refund_id = coalesce(v_clean_stripe_id, stripe_refund_id),
		stripe_requested_at = case
			when v_clean_stripe_id is not null then coalesce(stripe_requested_at, p_now)
			else stripe_requested_at
		end,
		error_message = coalesce(nullif(btrim(p_error_message), ''), error_message),
		claimed_at = null,
		updated_at = p_now
	where id = p_refund_id
	returning * into v_refund;

	return to_jsonb(v_refund);
end;
$$;

revoke all on function public.release_merch_order_refund_claim(
	uuid,
	uuid,
	text,
	text,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.release_merch_order_refund_claim(
	uuid,
	uuid,
	text,
	text,
	timestamptz
) to service_role;

create or replace function public.reconcile_merch_stripe_refund(
	p_payment_intent_id text,
	p_stripe_refund_id text,
	p_order_id uuid default null,
	p_merch_refund_id uuid default null,
	p_idempotency_key text default null,
	p_connected_account_id text default null,
	p_amount_cents integer default null,
	p_reason text default null,
	p_status text default 'pending',
	p_error_message text default null,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_refund public.merch_refunds;
	v_clean_pi text := nullif(btrim(coalesce(p_payment_intent_id, '')), '');
	v_clean_stripe_id text := nullif(btrim(coalesce(p_stripe_refund_id, '')), '');
	v_clean_key text := nullif(btrim(coalesce(p_idempotency_key, '')), '');
	v_clean_account text := nullif(btrim(coalesce(p_connected_account_id, '')), '');
	v_clean_reason text := nullif(btrim(coalesce(p_reason, '')), '');
	v_next_status text;
	v_succeeded_cents integer := 0;
	v_fully_refunded boolean := false;
begin
	if p_status not in ('succeeded', 'pending', 'failed') then
		raise exception 'Invalid refund status.';
	end if;

	if v_clean_stripe_id is null then
		raise exception 'Stripe refund id is required.';
	end if;

	if p_order_id is not null then
		select *
		into v_order
		from public.merch_orders
		where id = p_order_id
		for update;
	elsif v_clean_pi is not null then
		select *
		into v_order
		from public.merch_orders
		where stripe_payment_intent_id = v_clean_pi
		order by created_at desc
		limit 1
		for update;
	end if;

	if not found or v_order.id is null then
		return jsonb_build_object('matched', false);
	end if;

	if v_clean_pi is not null
		and nullif(btrim(coalesce(v_order.stripe_payment_intent_id, '')), '') is not null
		and btrim(v_order.stripe_payment_intent_id) <> v_clean_pi then
		return jsonb_build_object('matched', false);
	end if;

	if v_clean_account is not null
		and nullif(btrim(coalesce(v_order.stripe_connected_account_id, '')), '') is not null
		and btrim(v_order.stripe_connected_account_id) <> v_clean_account then
		raise exception 'Connected Stripe account mismatch for merch order refund reconciliation.';
	end if;

	perform 1
	from public.merch_refunds
	where order_id = v_order.id
	order by id
	for update;

	select *
	into v_refund
	from public.merch_refunds
	where order_id = v_order.id
		and stripe_refund_id = v_clean_stripe_id
	limit 1;

	if not found and p_merch_refund_id is not null then
		select *
		into v_refund
		from public.merch_refunds
		where order_id = v_order.id
			and id = p_merch_refund_id
		limit 1;
	end if;

	if not found and v_clean_key is not null then
		select *
		into v_refund
		from public.merch_refunds
		where order_id = v_order.id
			and idempotency_key = v_clean_key
		limit 1;
	end if;

	if found and v_refund.id is not null then
		if v_refund.status = 'succeeded' then
			v_next_status := 'succeeded';
		elsif v_refund.status = 'failed' and v_refund.completed_at is not null and p_status = 'pending' then
			v_next_status := 'failed';
		else
			v_next_status := p_status;
		end if;

		update public.merch_refunds
		set stripe_refund_id = coalesce(v_clean_stripe_id, stripe_refund_id),
			amount_cents = case
				when p_amount_cents is not null and p_amount_cents > 0 then p_amount_cents
				else amount_cents
			end,
			reason = coalesce(v_clean_reason, reason),
			status = v_next_status,
			error_message = case
				when v_next_status = 'failed' then coalesce(nullif(btrim(p_error_message), ''), error_message)
				else null
			end,
			claimed_at = null,
			stripe_requested_at = coalesce(stripe_requested_at, p_now),
			completed_at = case
				when v_next_status in ('succeeded', 'failed') then coalesce(completed_at, p_now)
				else null
			end,
			updated_at = p_now
		where id = v_refund.id
		returning * into v_refund;
	else
		if p_amount_cents is null or p_amount_cents <= 0 then
			raise exception 'Refund amount is required to record external Stripe refund.';
		end if;

		insert into public.merch_refunds (
			id,
			order_id,
			stripe_refund_id,
			amount_cents,
			reason,
			status,
			idempotency_key,
			caller_supplied_key,
			request_fingerprint,
			claimed_at,
			stripe_requested_at,
			completed_at,
			email_status,
			error_message,
			updated_at
		) values (
			coalesce(p_merch_refund_id, gen_random_uuid()),
			v_order.id,
			v_clean_stripe_id,
			p_amount_cents,
			v_clean_reason,
			p_status,
			coalesce(v_clean_key, 'stripe-webhook:' || v_clean_stripe_id),
			false,
			p_amount_cents::text || ':' || coalesce(v_clean_reason, ''),
			null,
			p_now,
			case when p_status in ('succeeded', 'failed') then p_now else null end,
			'pending',
			case when p_status = 'failed' then nullif(btrim(p_error_message), '') else null end,
			p_now
		)
		returning * into v_refund;
	end if;

	select coalesce(sum(amount_cents), 0)
	into v_succeeded_cents
	from public.merch_refunds
	where order_id = v_order.id
		and status = 'succeeded';

	v_fully_refunded := (v_succeeded_cents >= v_order.total_cents and v_order.total_cents > 0);

	if v_fully_refunded and (v_order.status <> 'refunded' or v_order.payment_status <> 'refunded') then
		update public.merch_orders
		set status = 'refunded',
			payment_status = 'refunded',
			updated_at = p_now
		where id = v_order.id
		returning * into v_order;
	end if;

	return jsonb_build_object(
		'matched', true,
		'order', to_jsonb(v_order),
		'refund', to_jsonb(v_refund),
		'refunded_total_cents', v_succeeded_cents,
		'fully_refunded', v_fully_refunded
	);
end;
$$;

revoke all on function public.reconcile_merch_stripe_refund(
	text,
	text,
	uuid,
	uuid,
	text,
	text,
	integer,
	text,
	text,
	text,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.reconcile_merch_stripe_refund(
	text,
	text,
	uuid,
	uuid,
	text,
	text,
	integer,
	text,
	text,
	text,
	timestamptz
) to service_role;

create or replace function public.claim_merch_refund_email(
	p_refund_id uuid,
	p_order_id uuid,
	p_claim_ttl_seconds integer default 600,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_refund public.merch_refunds;
	v_ledger public.email_delivery_idempotency;
	v_email_key text;
	v_lease_cutoff timestamptz := p_now - make_interval(
		secs => greatest(1, coalesce(p_claim_ttl_seconds, 600))
	);
begin
	if p_order_id is null or p_refund_id is null then
		raise exception 'Order id and refund id are required.';
	end if;

	select *
	into v_refund
	from public.merch_refunds
	where id = p_refund_id
		and order_id = p_order_id
	for update;

	if not found then
		raise exception 'Refund record not found.';
	end if;

	if v_refund.status <> 'succeeded' then
		return jsonb_build_object(
			'claimed', false,
			'status', coalesce(v_refund.email_status, 'pending'),
			'refund', to_jsonb(v_refund)
		);
	end if;

	if v_refund.email_sent_at is not null or v_refund.email_status = 'sent' then
		return jsonb_build_object(
			'claimed', false,
			'status', 'sent',
			'refund', to_jsonb(v_refund)
		);
	end if;

	v_email_key := 'merch-refund-email:' || p_refund_id::text;
	select *
	into v_ledger
	from public.email_delivery_idempotency
	where idempotency_key = v_email_key
	limit 1;

	if found then
		update public.merch_refunds
		set email_status = 'sent',
			email_sent_at = coalesce(email_sent_at, v_ledger.sent_at, p_now),
			email_message_id = coalesce(email_message_id, v_ledger.message_id),
			email_claimed_at = null,
			email_error = null,
			updated_at = p_now
		where id = p_refund_id
		returning * into v_refund;

		return jsonb_build_object(
			'claimed', false,
			'status', 'sent',
			'recovered_from_ledger', true,
			'refund', to_jsonb(v_refund)
		);
	end if;

	if v_refund.email_status = 'sending'
		and v_refund.email_claimed_at is not null
		and v_refund.email_claimed_at > v_lease_cutoff then
		return jsonb_build_object(
			'claimed', false,
			'status', 'sending',
			'refund', to_jsonb(v_refund)
		);
	end if;

	update public.merch_refunds
	set email_status = 'sending',
		email_claimed_at = p_now,
		email_error = null,
		updated_at = p_now
	where id = p_refund_id
	returning * into v_refund;

	return jsonb_build_object(
		'claimed', true,
		'status', 'sending',
		'email_idempotency_key', v_email_key,
		'refund', to_jsonb(v_refund)
	);
end;
$$;

revoke all on function public.claim_merch_refund_email(
	uuid,
	uuid,
	integer,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.claim_merch_refund_email(
	uuid,
	uuid,
	integer,
	timestamptz
) to service_role;

create or replace function public.complete_merch_refund_email(
	p_refund_id uuid,
	p_order_id uuid,
	p_status text,
	p_message_id text default null,
	p_error_message text default null,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_refund public.merch_refunds;
	v_clean_msg_id text := nullif(btrim(coalesce(p_message_id, '')), '');
	v_email_key text;
begin
	if p_order_id is null or p_refund_id is null then
		raise exception 'Order id and refund id are required.';
	end if;

	if p_status not in ('sent', 'failed') then
		raise exception 'Invalid refund email status.';
	end if;

	select *
	into v_refund
	from public.merch_refunds
	where id = p_refund_id
		and order_id = p_order_id
	for update;

	if not found then
		raise exception 'Refund record not found.';
	end if;

	if v_refund.email_sent_at is not null or v_refund.email_status = 'sent' then
		return to_jsonb(v_refund);
	end if;

	if p_status = 'sent' then
		v_email_key := 'merch-refund-email:' || p_refund_id::text;
		insert into public.email_delivery_idempotency (
			idempotency_key,
			context,
			message_id,
			sent_at
		) values (
			v_email_key,
			'merch-refund-customer',
			v_clean_msg_id,
			p_now
		)
		on conflict (idempotency_key) do update
		set message_id = coalesce(excluded.message_id, public.email_delivery_idempotency.message_id);

		update public.merch_refunds
		set email_status = 'sent',
			email_sent_at = coalesce(email_sent_at, p_now),
			email_message_id = coalesce(v_clean_msg_id, email_message_id),
			email_claimed_at = null,
			email_error = null,
			updated_at = p_now
		where id = p_refund_id
		returning * into v_refund;
	else
		update public.merch_refunds
		set email_status = 'failed',
			email_claimed_at = null,
			email_error = nullif(btrim(p_error_message), ''),
			updated_at = p_now
		where id = p_refund_id
		returning * into v_refund;
	end if;

	return to_jsonb(v_refund);
end;
$$;

revoke all on function public.complete_merch_refund_email(
	uuid,
	uuid,
	text,
	text,
	text,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.complete_merch_refund_email(
	uuid,
	uuid,
	text,
	text,
	text,
	timestamptz
) to service_role;
