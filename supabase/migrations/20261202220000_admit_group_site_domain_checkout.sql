-- Enforce durable single-order checkout admission, persisted Stripe idempotency
-- keys, and uniqueness across active domain purchase checkouts (Elements
-- PaymentIntent and Hosted Checkout Session paths).
--
-- Pre-migration requirement for duplicate legacy rows with live Stripe pointers:
--   Run `reconcileLegacyDuplicateDomainCheckoutOrders` first so any paid legacy
--   pointers are finalized/refunded and any open duplicate PaymentIntents or
--   Checkout Sessions are canceled/expired on Stripe before demotion. This
--   migration fails closed (raises an exception) if any duplicate open row still
--   carries an unreconciled `stripe_payment_intent_id` or `stripe_checkout_session_id`.
--
-- Rollback instructions (service_role / postgres):
--   drop function if exists public.admit_group_site_domain_checkout(jsonb);
--   drop index if exists public.group_site_domain_orders_active_checkout_uidx;
--   with restorable as (
--     select distinct on (o.group_id, lower(trim(o.requested_domain)))
--       o.id,
--       b.prior_status,
--       b.prior_updated_at
--     from public.group_site_domain_orders o
--     join public.group_site_domain_orders_duplicate_pending_backup_20261130 b
--       on b.order_id = o.id
--     where o.status = 'cancelled'
--       and o.paid_at is null
--       and b.stripe_pointer_cancelled is false
--       and b.stripe_payment_intent_id is null
--       and b.stripe_checkout_session_id is null
--       and not exists (
--         select 1
--         from public.group_site_domains d
--         where lower(trim(d.domain)) = lower(trim(o.requested_domain))
--       )
--       and not exists (
--         select 1
--         from public.group_site_domain_orders active_o
--         where active_o.id <> o.id
--           and active_o.group_id = o.group_id
--           and lower(trim(active_o.requested_domain)) = lower(trim(o.requested_domain))
--           and (
--             active_o.status in ('quoted', 'checkout_pending', 'paid', 'registering', 'registered')
--             or (active_o.status = 'failed' and active_o.paid_at is not null)
--           )
--       )
--     order by
--       o.group_id,
--       lower(trim(o.requested_domain)),
--       b.prior_updated_at desc nulls last,
--       o.id desc
--   )
--   update public.group_site_domain_orders o
--   set status = r.prior_status,
--       price_snapshot = coalesce(o.price_snapshot, '{}'::jsonb) - 'legacy_duplicate_reconciliation',
--       updated_at = coalesce(r.prior_updated_at, o.updated_at)
--   from restorable r
--   where o.id = r.id;
--   drop table if exists public.group_site_domain_orders_duplicate_pending_backup_20261130;

create table if not exists public.group_site_domain_orders_duplicate_pending_backup_20261130 (
	order_id uuid primary key,
	group_id uuid not null,
	requested_domain text not null,
	prior_status text not null,
	prior_updated_at timestamptz,
	stripe_payment_intent_id text,
	stripe_checkout_session_id text,
	stripe_pointer_cancelled boolean not null default false,
	backed_up_at timestamptz not null default timezone('utc', now())
);

alter table public.group_site_domain_orders_duplicate_pending_backup_20261130
	enable row level security;

revoke all on table public.group_site_domain_orders_duplicate_pending_backup_20261130
	from public, anon, authenticated;
grant all on table public.group_site_domain_orders_duplicate_pending_backup_20261130
	to service_role;

insert into public.group_site_domain_orders_duplicate_pending_backup_20261130 (
	order_id,
	group_id,
	requested_domain,
	prior_status,
	prior_updated_at,
	stripe_payment_intent_id,
	stripe_checkout_session_id,
	stripe_pointer_cancelled
)
select
	o.id,
	o.group_id,
	o.requested_domain,
	coalesce(
		nullif(trim(o.price_snapshot->'legacy_duplicate_reconciliation'->>'prior_status'), ''),
		'checkout_pending'
	),
	nullif(
		trim(coalesce(o.price_snapshot->'legacy_duplicate_reconciliation'->>'prior_updated_at', '')),
		''
	)::timestamptz,
	o.stripe_payment_intent_id,
	o.stripe_checkout_session_id,
	coalesce(
		(o.price_snapshot->'legacy_duplicate_reconciliation'->>'stripe_pointer_cancelled')::boolean,
		false
	)
from public.group_site_domain_orders o
where o.status = 'cancelled'
	and o.paid_at is null
	and jsonb_typeof(o.price_snapshot->'legacy_duplicate_reconciliation') = 'object'
on conflict (order_id) do nothing;

do $$
declare
	v_unreconciled_count integer := 0;
	v_sample_order_id text := null;
begin
	with ranked_open as (
		select
			o.id,
			o.stripe_payment_intent_id,
			o.stripe_checkout_session_id,
			coalesce(
				(o.price_snapshot->'legacy_duplicate_reconciliation'->>'stripe_pointer_cancelled')::boolean,
				false
			) as stripe_pointer_cancelled,
			row_number() over (
				partition by o.group_id, lower(trim(o.requested_domain))
				order by
					case
						when o.stripe_payment_intent_id is not null or o.stripe_checkout_session_id is not null
							then 0
						else 1
					end,
					o.updated_at desc nulls last,
					o.created_at desc nulls last,
					o.id desc
			) as rn,
			(
				exists (
					select 1
					from public.group_site_domains d
					where lower(trim(d.domain)) = lower(trim(o.requested_domain))
				)
				or exists (
					select 1
					from public.group_site_domain_orders paid_row
					where lower(trim(paid_row.requested_domain)) = lower(trim(o.requested_domain))
						and (
							paid_row.status in ('paid', 'registering', 'registered')
							or (
								paid_row.status = 'failed'
								and paid_row.paid_at is not null
								and (
									paid_row.group_id = o.group_id
									or paid_row.vercel_order_id is not null
									or paid_row.price_snapshot->'registrar_reconcile_required' = 'true'::jsonb
								)
							)
						)
				)
			) as has_blocking_domain_state
		from public.group_site_domain_orders o
		where o.status in ('quoted', 'checkout_pending')
			and o.paid_at is null
	)
	select count(*), min(id::text)
	into v_unreconciled_count, v_sample_order_id
	from ranked_open
	where (rn > 1 or has_blocking_domain_state)
		and (stripe_payment_intent_id is not null or stripe_checkout_session_id is not null)
		and stripe_pointer_cancelled is distinct from true;

	if v_unreconciled_count > 0 then
		raise exception 'Cannot demote % duplicate open group_site_domain_orders row(s) with unreconciled Stripe pointers (sample order_id=%). Run reconcileLegacyDuplicateDomainCheckoutOrders to reconcile or cancel live Stripe pointers before applying migration 20261202220000.', v_unreconciled_count, v_sample_order_id;
	end if;
end $$;

with ranked_open as (
	select
		o.id,
		o.group_id,
		o.requested_domain,
		o.status,
		o.updated_at,
		o.paid_at,
		o.stripe_payment_intent_id,
		o.stripe_checkout_session_id,
		coalesce(
			(o.price_snapshot->'legacy_duplicate_reconciliation'->>'stripe_pointer_cancelled')::boolean,
			false
		) as stripe_pointer_cancelled,
		row_number() over (
			partition by o.group_id, lower(trim(o.requested_domain))
			order by
				case
					when o.stripe_payment_intent_id is not null or o.stripe_checkout_session_id is not null
						then 0
					else 1
				end,
				o.updated_at desc nulls last,
				o.created_at desc nulls last,
				o.id desc
		) as rn,
		(
			exists (
				select 1
				from public.group_site_domains d
				where lower(trim(d.domain)) = lower(trim(o.requested_domain))
			)
			or exists (
				select 1
				from public.group_site_domain_orders paid_row
				where lower(trim(paid_row.requested_domain)) = lower(trim(o.requested_domain))
					and (
						paid_row.status in ('paid', 'registering', 'registered')
						or (
							paid_row.status = 'failed'
							and paid_row.paid_at is not null
							and (
								paid_row.group_id = o.group_id
								or paid_row.vercel_order_id is not null
								or paid_row.price_snapshot->'registrar_reconcile_required' = 'true'::jsonb
							)
						)
					)
			)
		) as has_blocking_domain_state
	from public.group_site_domain_orders o
	where o.status in ('quoted', 'checkout_pending')
		and o.paid_at is null
),
demote as (
	select
		id,
		group_id,
		requested_domain,
		status,
		updated_at,
		stripe_payment_intent_id,
		stripe_checkout_session_id,
		stripe_pointer_cancelled
	from ranked_open
	where (rn > 1 or has_blocking_domain_state)
		and (
			(stripe_payment_intent_id is null and stripe_checkout_session_id is null)
			or stripe_pointer_cancelled is true
		)
),
backed_up as (
	insert into public.group_site_domain_orders_duplicate_pending_backup_20261130 (
		order_id,
		group_id,
		requested_domain,
		prior_status,
		prior_updated_at,
		stripe_payment_intent_id,
		stripe_checkout_session_id,
		stripe_pointer_cancelled
	)
	select
		d.id,
		d.group_id,
		d.requested_domain,
		d.status,
		d.updated_at,
		d.stripe_payment_intent_id,
		d.stripe_checkout_session_id,
		d.stripe_pointer_cancelled
	from demote d
	on conflict (order_id) do nothing
	returning order_id
)
update public.group_site_domain_orders o
set status = 'cancelled',
	updated_at = timezone('utc', now())
from demote d
where o.id = d.id
	and o.status in ('quoted', 'checkout_pending')
	and o.paid_at is null
	and (
		(o.stripe_payment_intent_id is null and o.stripe_checkout_session_id is null)
		or coalesce(
			(o.price_snapshot->'legacy_duplicate_reconciliation'->>'stripe_pointer_cancelled')::boolean,
			false
		) is true
	);

create unique index if not exists group_site_domain_orders_active_checkout_uidx
	on public.group_site_domain_orders (group_id, lower(trim(requested_domain)))
	where status in ('quoted', 'checkout_pending');

create or replace function public.admit_group_site_domain_checkout(p_payload jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_group_id uuid := null;
	v_domain text := '';
	v_mode text := '';
	v_params_digest text := '';
	v_customer_digest text := '';
	v_years integer := 1;
	v_currency text := 'USD';
	v_base_price_cents integer := 0;
	v_markup_cents integer := 0;
	v_stripe_fee_cents integer := 0;
	v_total_cents integer := 0;
	v_contact jsonb := '{}'::jsonb;
	v_quote_snapshot jsonb := '{}'::jsonb;
	v_connected_account_id text := null;
	v_receipt_email text := null;
	v_created_by_user_id uuid := null;
	v_now timestamptz := timezone('utc', now());
	v_attached_domain record;
	v_scan public.group_site_domain_orders%rowtype;
	v_existing public.group_site_domain_orders%rowtype;
	v_has_existing boolean := false;
	v_order public.group_site_domain_orders%rowtype;
	v_order_id uuid;
	v_mode_short text;
	v_slot_key text;
	v_cus_slot_key text;
	v_effective_cus_digest text;
	v_prior_pi text;
	v_prior_cs text;
	v_prior_cus text;
	v_prior_acct text;
	v_pointer_sig text;
	v_existing_admission jsonb;
	v_prev_epoch integer;
	v_prev_sig text;
	v_prev_in_flight boolean := false;
	v_prev_admitted_at timestamptz := null;
	v_keep_epoch boolean := false;
	v_concurrent_in_flight boolean := false;
	v_epoch integer;
	v_keys jsonb;
	v_stripe_idem_key text;
	v_customer_idem_key text;
	v_admission jsonb;
	v_next_snapshot jsonb;
	v_effective_now timestamptz;
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		return jsonb_build_object(
			'ok', false,
			'status', 400,
			'reason', 'invalid_payload',
			'error', 'Checkout admission payload must be a JSON object.'
		);
	end if;

	begin
		v_group_id := nullif(trim(coalesce(p_payload->>'group_id', '')), '')::uuid;
	exception when others then
		v_group_id := null;
	end;

	begin
		v_created_by_user_id := nullif(trim(coalesce(p_payload->>'created_by_user_id', '')), '')::uuid;
	exception when others then
		v_created_by_user_id := null;
	end;

	v_domain := lower(trim(coalesce(p_payload->>'domain', '')));
	v_mode := lower(trim(coalesce(p_payload->>'checkout_mode', '')));
	v_params_digest := lower(regexp_replace(coalesce(p_payload->>'params_digest', ''), '[^a-zA-Z0-9]', '', 'g'));
	v_customer_digest := lower(regexp_replace(coalesce(p_payload->>'customer_digest', ''), '[^a-zA-Z0-9]', '', 'g'));

	if v_group_id is null or v_domain = '' then
		return jsonb_build_object(
			'ok', false,
			'status', 400,
			'reason', 'invalid_domain_or_group',
			'error', 'Domain and group are required.'
		);
	end if;

	if v_mode not in ('payment_intent', 'checkout_session') or v_params_digest = '' then
		return jsonb_build_object(
			'ok', false,
			'status', 400,
			'reason', 'invalid_admission_mode',
			'error', 'Valid checkout mode and parameter digest are required.'
		);
	end if;

	begin
		v_years := greatest(1, least(10, coalesce((p_payload->>'years')::integer, 1)));
		v_base_price_cents := greatest(0, coalesce((p_payload->>'base_price_cents')::integer, 0));
		v_markup_cents := greatest(0, coalesce((p_payload->>'markup_cents')::integer, 0));
		v_stripe_fee_cents := greatest(0, coalesce((p_payload->>'stripe_fee_cents')::integer, 0));
		v_total_cents := greatest(0, coalesce((p_payload->>'total_cents')::integer, 0));
	exception when others then
		return jsonb_build_object(
			'ok', false,
			'status', 400,
			'reason', 'invalid_pricing_fields',
			'error', 'Valid integer pricing fields are required.'
		);
	end;

	v_currency := upper(coalesce(nullif(trim(p_payload->>'currency'), ''), 'USD'));
	v_connected_account_id := nullif(trim(coalesce(p_payload->>'stripe_connected_account_id', '')), '');
	v_receipt_email := nullif(trim(coalesce(p_payload->>'receipt_email', '')), '');
	v_contact := case
		when jsonb_typeof(p_payload->'contact_information') = 'object'
			then p_payload->'contact_information'
		else '{}'::jsonb
	end;
	v_quote_snapshot := case
		when jsonb_typeof(p_payload->'price_snapshot') = 'object'
			then p_payload->'price_snapshot'
		else '{}'::jsonb
	end;

	if v_total_cents <= 0 or v_connected_account_id is null then
		return jsonb_build_object(
			'ok', false,
			'status', 400,
			'reason', 'invalid_checkout_pricing_or_account',
			'error', 'Positive total amount and connected Stripe account are required.'
		);
	end if;

	if to_regclass('public.group_site_domain_orders_active_checkout_uidx') is null then
		return jsonb_build_object(
			'ok', false,
			'status', 503,
			'reason', 'active_checkout_uidx_missing',
			'error', 'Domain checkout is temporarily unavailable while a database update finishes. Please try again shortly.'
		);
	end if;

	perform pg_advisory_xact_lock(hashtextextended('group_site_domain_checkout:' || v_domain, 0));

	select d.id, d.group_id
	into v_attached_domain
	from public.group_site_domains d
	where lower(trim(d.domain)) = v_domain
	limit 1;

	if found then
		return jsonb_build_object(
			'ok', false,
			'status', 409,
			'reason', case
				when v_attached_domain.group_id = v_group_id then 'domain_connected_same_group'
				else 'domain_connected_other_group'
			end,
			'error', case
				when v_attached_domain.group_id = v_group_id
					then 'This domain is already connected to this group.'
				else 'This domain is already connected to another group.'
			end
		);
	end if;

	perform 1
	from public.group_site_domain_orders o
	where lower(trim(o.requested_domain)) = v_domain
		and o.group_id <> v_group_id
		and (
			o.status in ('paid', 'registering', 'registered')
			or (
				o.status = 'failed'
				and o.paid_at is not null
				and (
					o.vercel_order_id is not null
					or o.price_snapshot->'registrar_reconcile_required' = 'true'::jsonb
				)
			)
		)
	for update;

	if found then
		return jsonb_build_object(
			'ok', false,
			'status', 409,
			'reason', 'domain_in_progress_other_group',
			'error', 'This domain is already being registered by another group.'
		);
	end if;

	for v_scan in
		select *
		from public.group_site_domain_orders o
		where o.group_id = v_group_id
			and lower(trim(o.requested_domain)) = v_domain
		order by
			case when o.status in ('checkout_pending', 'quoted') then 0 else 1 end,
			o.updated_at desc nulls last,
			o.created_at desc nulls last,
			o.id desc
		for update
	loop
		if v_scan.status = 'registered' then
			return jsonb_build_object(
				'ok', false,
				'status', 409,
				'reason', 'already_registered',
				'error', 'This domain was already purchased for this group.'
			);
		end if;
		if v_scan.status in ('registering', 'paid') then
			return jsonb_build_object(
				'ok', false,
				'status', 409,
				'reason', 'already_processing',
				'error', 'Payment for this domain is already processing. Refresh to check registration status.'
			);
		end if;
		if v_scan.status = 'failed' and v_scan.paid_at is not null then
			return jsonb_build_object(
				'ok', false,
				'status', 409,
				'reason', 'paid_failed_requires_recovery',
				'error', 'A paid order for this domain requires reconciliation or refund before starting a new checkout.'
			);
		end if;
		if not v_has_existing
			and v_scan.paid_at is null
			and v_scan.status in ('checkout_pending', 'quoted')
		then
			v_existing := v_scan;
			v_has_existing := true;
		end if;
	end loop;

	v_mode_short := case when v_mode = 'checkout_session' then 'cs' else 'pi' end;
	v_effective_cus_digest := coalesce(nullif(v_customer_digest, ''), v_params_digest);
	v_slot_key := v_mode || ':' || left(v_params_digest, 32);
	v_cus_slot_key := 'customer:' || left(v_effective_cus_digest, 32);

	if not v_has_existing then
		v_order_id := extensions.uuid_generate_v4();
		v_epoch := 1;
		v_pointer_sig := 'none:none';
		v_stripe_idem_key := 'domain-order-' || v_order_id::text || '-e1-' || v_mode_short || '-' || left(v_params_digest, 24);
		v_customer_idem_key := 'domain-order-' || v_order_id::text || '-e1-cus-' || left(v_effective_cus_digest, 24);
		v_keys := jsonb_build_object(
			v_slot_key, v_stripe_idem_key,
			v_cus_slot_key, v_customer_idem_key
		);
		v_admission := jsonb_build_object(
			'epoch', v_epoch,
			'pointer_signature', v_pointer_sig,
			'prior_payment_intent_id', null,
			'prior_checkout_session_id', null,
			'in_flight', true,
			'concurrent_in_flight', false,
			'idempotency_keys', v_keys,
			'admitted_at', to_jsonb(v_now)
		);

		insert into public.group_site_domain_orders (
			id,
			group_id,
			requested_domain,
			status,
			years,
			currency,
			base_price_cents,
			markup_cents,
			stripe_fee_cents,
			total_cents,
			contact_information,
			price_snapshot,
			stripe_connected_account_id,
			stripe_checkout_session_id,
			stripe_payment_intent_id,
			stripe_customer_id,
			receipt_email,
			last_error,
			created_by_user_id,
			created_at,
			updated_at
		) values (
			v_order_id,
			v_group_id,
			v_domain,
			'checkout_pending',
			v_years,
			v_currency,
			v_base_price_cents,
			v_markup_cents,
			v_stripe_fee_cents,
			v_total_cents,
			v_contact,
			v_quote_snapshot || jsonb_build_object('checkout_admission', v_admission),
			v_connected_account_id,
			null,
			null,
			null,
			v_receipt_email,
			null,
			v_created_by_user_id,
			v_now,
			v_now
		)
		returning * into v_order;

		return jsonb_build_object(
			'ok', true,
			'reused_order', false,
			'concurrent_in_flight', false,
			'prior_status', null,
			'prior_payment_intent_id', null,
			'prior_checkout_session_id', null,
			'prior_customer_id', null,
			'prior_connected_account_id', null,
			'epoch', v_epoch,
			'stripe_idempotency_key', v_stripe_idem_key,
			'customer_idempotency_key', v_customer_idem_key,
			'checkout_admission', v_admission,
			'order', to_jsonb(v_order)
		);
	end if;

	v_prior_pi := nullif(trim(coalesce(v_existing.stripe_payment_intent_id, '')), '');
	v_prior_cs := nullif(trim(coalesce(v_existing.stripe_checkout_session_id, '')), '');
	v_prior_cus := nullif(trim(coalesce(v_existing.stripe_customer_id, '')), '');
	v_prior_acct := nullif(trim(coalesce(v_existing.stripe_connected_account_id, '')), '');
	v_pointer_sig := coalesce(v_prior_pi, 'none') || ':' || coalesce(v_prior_cs, 'none');

	v_existing_admission := case
		when jsonb_typeof(v_existing.price_snapshot->'checkout_admission') = 'object'
			then v_existing.price_snapshot->'checkout_admission'
		else '{}'::jsonb
	end;
	v_prev_epoch := greatest(coalesce((v_existing_admission->>'epoch')::integer, 0), 0);
	v_prev_sig := coalesce(v_existing_admission->>'pointer_signature', '');
	v_prev_in_flight := case
		when jsonb_typeof(v_existing_admission->'in_flight') = 'boolean'
			then (v_existing_admission->>'in_flight')::boolean
		else false
	end;
	begin
		v_prev_admitted_at := nullif(trim(coalesce(v_existing_admission->>'admitted_at', '')), '')::timestamptz;
	exception when others then
		v_prev_admitted_at := null;
	end;

	v_keep_epoch := v_prev_epoch >= 1
		and v_prev_sig = v_pointer_sig
		and v_existing.status in ('checkout_pending', 'quoted')
		and v_prev_in_flight
		and (v_prev_admitted_at is null or v_prev_admitted_at > v_now - interval '5 minutes');

	if v_keep_epoch then
		v_epoch := v_prev_epoch;
		v_keys := case
			when jsonb_typeof(v_existing_admission->'idempotency_keys') = 'object'
				then v_existing_admission->'idempotency_keys'
			else '{}'::jsonb
		end;
		v_concurrent_in_flight := (
			case
				when jsonb_typeof(v_existing_admission->'concurrent_in_flight') = 'boolean'
					then (v_existing_admission->>'concurrent_in_flight')::boolean
				else false
			end
		) or not (v_keys ? v_slot_key);
	else
		v_epoch := v_prev_epoch + 1;
		v_concurrent_in_flight := false;
		v_keys := '{}'::jsonb;
	end if;

	v_stripe_idem_key := nullif(trim(coalesce(v_keys->>v_slot_key, '')), '');
	if v_stripe_idem_key is null then
		v_stripe_idem_key := 'domain-order-' || v_existing.id::text || '-e' || v_epoch::text || '-' || v_mode_short || '-' || left(v_params_digest, 24);
		v_keys := v_keys || jsonb_build_object(v_slot_key, v_stripe_idem_key);
	end if;

	v_customer_idem_key := nullif(trim(coalesce(v_keys->>v_cus_slot_key, '')), '');
	if v_customer_idem_key is null then
		v_customer_idem_key := 'domain-order-' || v_existing.id::text || '-e' || v_epoch::text || '-cus-' || left(v_effective_cus_digest, 24);
		v_keys := v_keys || jsonb_build_object(v_cus_slot_key, v_customer_idem_key);
	end if;

	v_effective_now := greatest(v_now, coalesce(v_existing.updated_at + interval '1 millisecond', v_now));
	v_admission := jsonb_build_object(
		'epoch', v_epoch,
		'pointer_signature', v_pointer_sig,
		'prior_payment_intent_id', v_prior_pi,
		'prior_checkout_session_id', v_prior_cs,
		'in_flight', true,
		'concurrent_in_flight', v_concurrent_in_flight,
		'idempotency_keys', v_keys,
		'admitted_at', to_jsonb(v_effective_now)
	);

	if v_prior_pi is null and v_prior_cs is null and not v_keep_epoch then
		v_next_snapshot := (coalesce(v_existing.price_snapshot, '{}'::jsonb) || v_quote_snapshot)
			|| jsonb_build_object('checkout_admission', v_admission);

		update public.group_site_domain_orders
		set status = 'checkout_pending',
			years = v_years,
			currency = v_currency,
			base_price_cents = v_base_price_cents,
			markup_cents = v_markup_cents,
			stripe_fee_cents = v_stripe_fee_cents,
			total_cents = v_total_cents,
			contact_information = v_contact,
			price_snapshot = v_next_snapshot,
			stripe_connected_account_id = v_connected_account_id,
			receipt_email = v_receipt_email,
			last_error = null,
			updated_at = v_effective_now
		where id = v_existing.id
		returning * into v_order;
	else
		v_next_snapshot := coalesce(v_existing.price_snapshot, '{}'::jsonb)
			|| jsonb_build_object('checkout_admission', v_admission);

		update public.group_site_domain_orders
		set status = 'checkout_pending',
			price_snapshot = v_next_snapshot,
			updated_at = v_effective_now
		where id = v_existing.id
		returning * into v_order;
	end if;

	return jsonb_build_object(
		'ok', true,
		'reused_order', true,
		'concurrent_in_flight', v_concurrent_in_flight,
		'prior_status', v_existing.status,
		'prior_payment_intent_id', v_prior_pi,
		'prior_checkout_session_id', v_prior_cs,
		'prior_customer_id', v_prior_cus,
		'prior_connected_account_id', v_prior_acct,
		'epoch', v_epoch,
		'stripe_idempotency_key', v_stripe_idem_key,
		'customer_idempotency_key', v_customer_idem_key,
		'checkout_admission', v_admission,
		'order', to_jsonb(v_order)
	);
end;
$function$;

revoke all on function public.admit_group_site_domain_checkout(jsonb)
	from public, anon, authenticated;
grant execute on function public.admit_group_site_domain_checkout(jsonb)
	to service_role;
