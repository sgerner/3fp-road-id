-- Add durable in-flight claim and idempotency metadata to merch_refunds so
-- partial and full Stripe refunds survive timeouts/replays and serialize
-- concurrent refund attempts per order.
alter table public.merch_refunds
	add column if not exists idempotency_key text,
	add column if not exists caller_supplied_key boolean not null default false,
	add column if not exists request_fingerprint text,
	add column if not exists claimed_at timestamptz,
	add column if not exists completed_at timestamptz,
	add column if not exists email_sent_at timestamptz,
	add column if not exists error_message text,
	add column if not exists updated_at timestamptz not null default timezone('utc', now());

create unique index if not exists merch_refunds_order_idempotency_key_unique
	on public.merch_refunds (order_id, idempotency_key)
	where idempotency_key is not null;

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

			if v_existing.completed_at is not null then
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
			and completed_at is null
			and idempotency_key is not null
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
		completed_at,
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
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_refund public.merch_refunds;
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

	update public.merch_refunds
	set stripe_refund_id = coalesce(nullif(btrim(p_stripe_refund_id), ''), stripe_refund_id),
		amount_cents = case
			when p_amount_cents is not null and p_amount_cents > 0 then p_amount_cents
			else amount_cents
		end,
		status = p_status,
		error_message = case
			when p_status = 'failed' then nullif(btrim(p_error_message), '')
			else null
		end,
		claimed_at = null,
		completed_at = coalesce(completed_at, p_now),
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
set search_path = public, pg_temp
as $$
declare
	v_order public.merch_orders;
	v_refund public.merch_refunds;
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

	if v_refund.completed_at is not null then
		return to_jsonb(v_refund);
	end if;

	update public.merch_refunds
	set stripe_refund_id = coalesce(nullif(btrim(p_stripe_refund_id), ''), stripe_refund_id),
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
