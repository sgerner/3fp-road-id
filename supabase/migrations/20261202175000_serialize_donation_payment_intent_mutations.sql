-- Serialize and fence donation PaymentIntent updates and finalizations across
-- multiple server processes (overlapping container cutovers, webhook workers,
-- and multi-instance runtimes) using row-level leases and monotonic revisions.

alter table public.donations
	add column if not exists payment_intent_update_revision integer not null default 0
		check (payment_intent_update_revision >= 0),
	add column if not exists payment_intent_lease_id uuid,
	add column if not exists payment_intent_lease_operation text
		check (payment_intent_lease_operation in ('update', 'finalize')),
	add column if not exists payment_intent_lease_expires_at timestamptz;

create or replace function public.claim_donation_payment_intent_lease(
	p_payment_intent_id text,
	p_lease_id uuid,
	p_operation text,
	p_lease_seconds integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_payment_intent_id text := btrim(coalesce(p_payment_intent_id, ''));
	v_row public.donations;
	v_now timestamptz := timezone('utc', clock_timestamp());
	v_ttl_seconds integer := greatest(1, least(coalesce(p_lease_seconds, 60), 300));
begin
	if v_payment_intent_id = '' or p_lease_id is null then
		raise exception 'payment_intent_id and lease_id are required';
	end if;
	if p_operation not in ('update', 'finalize') then
		raise exception 'Unsupported donation payment intent lease operation';
	end if;

	select *
	into v_row
	from public.donations
	where stripe_payment_intent_id is not null
		and stripe_payment_intent_id = v_payment_intent_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	if v_row.payment_intent_lease_id is not null
		and v_row.payment_intent_lease_id <> p_lease_id
		and v_row.payment_intent_lease_expires_at is not null
		and v_row.payment_intent_lease_expires_at > v_now then
		return jsonb_build_object(
			'status', 'busy',
			'active_operation', v_row.payment_intent_lease_operation,
			'lease_expires_at', v_row.payment_intent_lease_expires_at
		);
	end if;

	if p_operation = 'update' and v_row.status = 'paid' then
		return jsonb_build_object(
			'status', 'already_paid',
			'donation', to_jsonb(v_row)
		);
	end if;

	update public.donations
	set payment_intent_lease_id = p_lease_id,
		payment_intent_lease_operation = p_operation,
		payment_intent_lease_expires_at = v_now + make_interval(secs => v_ttl_seconds)
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'status', 'acquired',
		'lease_expires_at', v_row.payment_intent_lease_expires_at,
		'donation', to_jsonb(v_row)
	);
end;
$$;

create or replace function public.renew_donation_payment_intent_lease(
	p_payment_intent_id text,
	p_lease_id uuid,
	p_lease_seconds integer default 60
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_payment_intent_id text := btrim(coalesce(p_payment_intent_id, ''));
	v_row public.donations;
	v_now timestamptz := timezone('utc', clock_timestamp());
	v_ttl_seconds integer := greatest(1, least(coalesce(p_lease_seconds, 60), 300));
begin
	if v_payment_intent_id = '' or p_lease_id is null then
		raise exception 'payment_intent_id and lease_id are required';
	end if;

	select *
	into v_row
	from public.donations
	where stripe_payment_intent_id is not null
		and stripe_payment_intent_id = v_payment_intent_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	if v_row.payment_intent_lease_id is distinct from p_lease_id then
		return jsonb_build_object(
			'status', 'lease_lost',
			'current_revision', v_row.payment_intent_update_revision,
			'donation_status', v_row.status
		);
	end if;

	if v_row.payment_intent_lease_operation = 'update' and v_row.status = 'paid' then
		update public.donations
		set payment_intent_lease_id = null,
			payment_intent_lease_operation = null,
			payment_intent_lease_expires_at = null
		where id = v_row.id;
		return jsonb_build_object(
			'status', 'already_paid',
			'donation', to_jsonb(v_row)
		);
	end if;

	update public.donations
	set payment_intent_lease_expires_at = v_now + make_interval(secs => v_ttl_seconds)
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'status', 'renewed',
		'lease_expires_at', v_row.payment_intent_lease_expires_at,
		'donation', to_jsonb(v_row)
	);
end;
$$;

create or replace function public.release_donation_payment_intent_lease(
	p_payment_intent_id text,
	p_lease_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_payment_intent_id text := btrim(coalesce(p_payment_intent_id, ''));
	v_released integer := 0;
begin
	if v_payment_intent_id = '' or p_lease_id is null then
		return false;
	end if;

	update public.donations
	set payment_intent_lease_id = null,
		payment_intent_lease_operation = null,
		payment_intent_lease_expires_at = null
	where stripe_payment_intent_id is not null
		and stripe_payment_intent_id = v_payment_intent_id
		and payment_intent_lease_id = p_lease_id;

	get diagnostics v_released = row_count;
	return v_released > 0;
end;
$$;

create or replace function public.commit_donation_payment_intent_update(
	p_payment_intent_id text,
	p_lease_id uuid,
	p_revision integer,
	p_amount_total_cents integer,
	p_donor_name text,
	p_donor_email text,
	p_donor_message text,
	p_donor_requested_anonymity boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_payment_intent_id text := btrim(coalesce(p_payment_intent_id, ''));
	v_row public.donations;
	v_now timestamptz := timezone('utc', clock_timestamp());
begin
	if v_payment_intent_id = '' or p_lease_id is null then
		raise exception 'payment_intent_id and lease_id are required';
	end if;
	if p_revision is null or p_revision < 0 then
		raise exception 'revision must be a non-negative integer';
	end if;
	if p_amount_total_cents is null or p_amount_total_cents <= 0 then
		raise exception 'amount_total_cents must be positive';
	end if;

	select *
	into v_row
	from public.donations
	where stripe_payment_intent_id is not null
		and stripe_payment_intent_id = v_payment_intent_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	if v_row.payment_intent_lease_id is distinct from p_lease_id then
		return jsonb_build_object(
			'status', 'lease_lost',
			'current_revision', v_row.payment_intent_update_revision,
			'donation_status', v_row.status
		);
	end if;

	if v_row.status = 'paid' then
		update public.donations
		set payment_intent_lease_id = null,
			payment_intent_lease_operation = null,
			payment_intent_lease_expires_at = null
		where id = v_row.id;
		return jsonb_build_object(
			'status', 'already_paid',
			'donation', to_jsonb(v_row)
		);
	end if;

	if (p_revision = 0 and v_row.payment_intent_update_revision > 0)
		or (p_revision > 0 and p_revision <= v_row.payment_intent_update_revision) then
		update public.donations
		set payment_intent_lease_id = null,
			payment_intent_lease_operation = null,
			payment_intent_lease_expires_at = null
		where id = v_row.id;
		return jsonb_build_object(
			'status', 'stale_revision',
			'current_revision', v_row.payment_intent_update_revision
		);
	end if;

	update public.donations
	set amount_total_cents = p_amount_total_cents,
		donor_name = nullif(btrim(coalesce(p_donor_name, '')), ''),
		donor_email = nullif(btrim(coalesce(p_donor_email, '')), ''),
		donor_message = nullif(btrim(coalesce(p_donor_message, '')), ''),
		donor_requested_anonymity = coalesce(p_donor_requested_anonymity, false),
		payment_intent_update_revision = greatest(v_row.payment_intent_update_revision, p_revision),
		payment_intent_lease_id = null,
		payment_intent_lease_operation = null,
		payment_intent_lease_expires_at = null,
		updated_at = v_now
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'status', 'committed',
		'donation', to_jsonb(v_row)
	);
end;
$$;

create or replace function public.commit_donation_payment_intent_finalization(
	p_payment_intent_id text,
	p_lease_id uuid,
	p_next_status text,
	p_amount_total_cents integer,
	p_currency text,
	p_donor_email text,
	p_donor_name text,
	p_donor_message text,
	p_donor_requested_anonymity boolean,
	p_reconciled_revision integer,
	p_paid_at timestamptz,
	p_keep_lease boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_payment_intent_id text := btrim(coalesce(p_payment_intent_id, ''));
	v_row public.donations;
	v_now timestamptz := timezone('utc', clock_timestamp());
	v_effective_status text;
	v_effective_paid_at timestamptz;
begin
	if v_payment_intent_id = '' or p_lease_id is null then
		raise exception 'payment_intent_id and lease_id are required';
	end if;
	if p_next_status not in ('pending', 'paid', 'failed', 'expired') then
		raise exception 'Unsupported donation status';
	end if;

	select *
	into v_row
	from public.donations
	where stripe_payment_intent_id is not null
		and stripe_payment_intent_id = v_payment_intent_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	if v_row.payment_intent_lease_id is distinct from p_lease_id then
		return jsonb_build_object(
			'status', 'lease_lost',
			'donation_status', v_row.status
		);
	end if;

	v_effective_status := case
		when v_row.status = 'paid' then 'paid'
		else p_next_status
	end;
	v_effective_paid_at := case
		when v_effective_status = 'paid' then coalesce(v_row.paid_at, p_paid_at, v_now)
		else v_row.paid_at
	end;

	update public.donations
	set status = v_effective_status,
		amount_total_cents = case
			when p_amount_total_cents is not null and p_amount_total_cents > 0 then p_amount_total_cents
			else v_row.amount_total_cents
		end,
		currency = coalesce(nullif(lower(btrim(coalesce(p_currency, ''))), ''), v_row.currency, 'usd'),
		donor_email = coalesce(nullif(btrim(coalesce(p_donor_email, '')), ''), v_row.donor_email),
		donor_name = coalesce(nullif(btrim(coalesce(p_donor_name, '')), ''), v_row.donor_name),
		donor_message = coalesce(nullif(btrim(coalesce(p_donor_message, '')), ''), v_row.donor_message),
		donor_requested_anonymity = coalesce(p_donor_requested_anonymity, v_row.donor_requested_anonymity, false),
		payment_intent_update_revision = greatest(
			v_row.payment_intent_update_revision,
			coalesce(p_reconciled_revision, v_row.payment_intent_update_revision, 0)
		),
		paid_at = v_effective_paid_at,
		payment_intent_lease_id = case when coalesce(p_keep_lease, false) then v_row.payment_intent_lease_id else null end,
		payment_intent_lease_operation = case when coalesce(p_keep_lease, false) then v_row.payment_intent_lease_operation else null end,
		payment_intent_lease_expires_at = case when coalesce(p_keep_lease, false) then v_row.payment_intent_lease_expires_at else null end,
		updated_at = v_now
	where id = v_row.id
	returning * into v_row;

	return jsonb_build_object(
		'status', 'committed',
		'donation', to_jsonb(v_row)
	);
end;
$$;

revoke all on function public.claim_donation_payment_intent_lease(text, uuid, text, integer)
	from public, anon, authenticated;
revoke all on function public.renew_donation_payment_intent_lease(text, uuid, integer)
	from public, anon, authenticated;
revoke all on function public.release_donation_payment_intent_lease(text, uuid)
	from public, anon, authenticated;
revoke all on function public.commit_donation_payment_intent_update(text, uuid, integer, integer, text, text, text, boolean)
	from public, anon, authenticated;
revoke all on function public.commit_donation_payment_intent_finalization(text, uuid, text, integer, text, text, text, text, boolean, integer, timestamptz, boolean)
	from public, anon, authenticated;

grant execute on function public.claim_donation_payment_intent_lease(text, uuid, text, integer)
	to service_role;
grant execute on function public.renew_donation_payment_intent_lease(text, uuid, integer)
	to service_role;
grant execute on function public.release_donation_payment_intent_lease(text, uuid)
	to service_role;
grant execute on function public.commit_donation_payment_intent_update(text, uuid, integer, integer, text, text, text, boolean)
	to service_role;
grant execute on function public.commit_donation_payment_intent_finalization(text, uuid, text, integer, text, text, text, text, boolean, integer, timestamptz, boolean)
	to service_role;
