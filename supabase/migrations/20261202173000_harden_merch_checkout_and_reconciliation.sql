-- Harden merch checkout quote binding, idempotent admission, atomic repricing,
-- side-effect leases, and opaque hashed guest order tokens.

alter table public.merch_orders
	add column if not exists checkout_attempt_key text,
	add column if not exists quote_version text,
	add column if not exists quote_expires_at timestamptz,
	add column if not exists checkout_state text not null default 'ready'
		check (
			checkout_state in (
				'admitted',
				'ready',
				'repricing',
				'paid',
				'failed',
				'canceled',
				'refunded'
			)
		),
	add column if not exists checkout_metadata jsonb not null default '{}'::jsonb;

with ranked_duplicate_intents as (
	select
		id,
		row_number() over (
			partition by stripe_payment_intent_id
			order by
				(case when payment_status = 'paid' then 0 else 1 end),
				created_at desc,
				id desc
		) as row_num
	from public.merch_orders
	where stripe_payment_intent_id is not null
)
update public.merch_orders o
set stripe_payment_intent_id = null
from ranked_duplicate_intents d
where o.id = d.id
	and d.row_num > 1
	and o.payment_status <> 'paid';

create unique index if not exists merch_orders_store_checkout_attempt_uidx
	on public.merch_orders (store_id, checkout_attempt_key)
	where checkout_attempt_key is not null;

create unique index if not exists merch_orders_stripe_payment_intent_uidx
	on public.merch_orders (stripe_payment_intent_id)
	where stripe_payment_intent_id is not null;

create table if not exists public.merch_guest_order_tokens (
	token_hash text primary key check (char_length(trim(token_hash)) >= 32),
	order_id uuid not null references public.merch_orders(id) on delete cascade,
	email_hash text not null check (char_length(trim(email_hash)) >= 32),
	expires_at timestamptz not null,
	revoked_at timestamptz,
	created_at timestamptz not null default timezone('utc', now())
);

create index if not exists merch_guest_order_tokens_order_id_idx
	on public.merch_guest_order_tokens (order_id, created_at desc);

alter table public.merch_guest_order_tokens enable row level security;

revoke all on table public.merch_guest_order_tokens from public, anon, authenticated;
grant all on table public.merch_guest_order_tokens to service_role;

create or replace function public.admit_merch_checkout_attempt(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_store_id uuid;
	v_attempt_key text;
	v_stripe_idempotency_key text;
	v_order_input jsonb;
	v_items_input jsonb;
	v_existing public.merch_orders%rowtype;
	v_inserted public.merch_orders%rowtype;
	v_items_json jsonb;
	v_expected_subtotal integer;
	v_items_subtotal integer;
	v_item_count integer;
	v_now timestamptz := timezone('utc', now());
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid checkout admission payload.';
	end if;

	v_store_id := nullif(trim(coalesce(p_payload->>'store_id', '')), '')::uuid;
	v_attempt_key := nullif(trim(coalesce(p_payload->>'checkout_attempt_key', '')), '');
	v_stripe_idempotency_key := nullif(trim(coalesce(p_payload->>'stripe_idempotency_key', '')), '');
	v_order_input := coalesce(p_payload->'order', '{}'::jsonb);
	v_items_input := coalesce(p_payload->'items', '[]'::jsonb);

	if v_store_id is null or v_attempt_key is null or v_stripe_idempotency_key is null then
		raise exception 'store_id, checkout_attempt_key, and stripe_idempotency_key are required.';
	end if;

	if jsonb_typeof(v_items_input) <> 'array' or jsonb_array_length(v_items_input) = 0 then
		raise exception 'At least one order item is required for checkout admission.';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('merch_attempt:' || v_store_id::text || ':' || v_attempt_key, 0)
	);

	select *
	into v_existing
	from public.merch_orders
	where store_id = v_store_id
		and checkout_attempt_key = v_attempt_key
	for update;

	if found then
		select coalesce(
			jsonb_agg(to_jsonb(i) order by i.created_at asc, i.id asc),
			'[]'::jsonb
		)
		into v_items_json
		from public.merch_order_items i
		where i.order_id = v_existing.id;

		if v_existing.payment_status = 'paid'
			or v_existing.status in ('paid', 'processing', 'fulfilled', 'refunded')
			or v_existing.checkout_state in ('paid', 'refunded') then
			return jsonb_build_object(
				'action', 'already_paid',
				'order', to_jsonb(v_existing),
				'items', v_items_json
			);
		end if;

		-- If a previous attempt failed before binding any Stripe reference, refresh the staged order
		-- and assign the caller's retry idempotency key atomically.
		if v_existing.checkout_state in ('failed', 'canceled')
			and v_existing.stripe_payment_intent_id is null
			and v_existing.stripe_checkout_session_id is null then
			v_expected_subtotal := greatest(0, coalesce((v_order_input->>'subtotal_cents')::integer, 0));

			select
				count(*),
				coalesce(sum(greatest(0, coalesce((elem->>'line_total_cents')::integer, 0))), 0)
			into v_item_count, v_items_subtotal
			from jsonb_array_elements(v_items_input) elem;

			if v_item_count = 0 or v_items_subtotal <> v_expected_subtotal then
				raise exception 'Order item totals do not match order subtotal.';
			end if;

			update public.merch_orders
			set
				customer_user_id = nullif(trim(coalesce(v_order_input->>'customer_user_id', '')), '')::uuid,
				customer_email = trim(coalesce(v_order_input->>'customer_email', customer_email)),
				customer_name = nullif(trim(coalesce(v_order_input->>'customer_name', '')), ''),
				customer_phone = nullif(trim(coalesce(v_order_input->>'customer_phone', '')), ''),
				fulfillment_method_id = nullif(trim(coalesce(v_order_input->>'fulfillment_method_id', '')), '')::uuid,
				fulfillment_snapshot = coalesce(v_order_input->'fulfillment_snapshot', '{}'::jsonb),
				shipping_address = coalesce(v_order_input->'shipping_address', '{}'::jsonb),
				notes = nullif(trim(coalesce(v_order_input->>'notes', '')), ''),
				donation_cents = greatest(0, coalesce((v_order_input->>'donation_cents')::integer, 0)),
				subtotal_cents = v_expected_subtotal,
				tax_cents = greatest(0, coalesce((v_order_input->>'tax_cents')::integer, 0)),
				fulfillment_fee_cents = greatest(0, coalesce((v_order_input->>'fulfillment_fee_cents')::integer, 0)),
				total_cents = greatest(0, coalesce((v_order_input->>'total_cents')::integer, 0)),
				currency = lower(coalesce(nullif(trim(v_order_input->>'currency'), ''), 'usd')),
				status = 'pending',
				payment_status = 'unpaid',
				fulfillment_status = 'not_started',
				stripe_connected_account_id = nullif(trim(coalesce(v_order_input->>'stripe_connected_account_id', '')), ''),
				manual_shipping_method_id = nullif(trim(coalesce(v_order_input->>'manual_shipping_method_id', '')), '')::uuid,
				manual_shipping_snapshot = coalesce(v_order_input->'manual_shipping_snapshot', '{}'::jsonb),
				manual_shipping_fee_cents = greatest(0, coalesce((v_order_input->>'manual_shipping_fee_cents')::integer, 0)),
				printful_shipping_option_id = nullif(trim(coalesce(v_order_input->>'printful_shipping_option_id', '')), ''),
				printful_shipping_snapshot = coalesce(v_order_input->'printful_shipping_snapshot', '{}'::jsonb),
				printful_shipping_fee_cents = greatest(0, coalesce((v_order_input->>'printful_shipping_fee_cents')::integer, 0)),
				shipping_breakdown = coalesce(v_order_input->'shipping_breakdown', '{}'::jsonb),
				quote_version = nullif(trim(coalesce(v_order_input->>'quote_version', '')), ''),
				quote_expires_at = nullif(trim(coalesce(v_order_input->>'quote_expires_at', '')), '')::timestamptz,
				checkout_state = 'admitted',
				checkout_metadata = coalesce(checkout_metadata, '{}'::jsonb)
					|| coalesce(v_order_input->'checkout_metadata', '{}'::jsonb)
					|| jsonb_build_object(
						'stripe_idempotency_key', v_stripe_idempotency_key,
						'readmitted_at', v_now
					),
				updated_at = v_now
			where id = v_existing.id
			returning * into v_existing;

			delete from public.merch_order_items where order_id = v_existing.id;

			insert into public.merch_order_items (
				order_id,
				product_id,
				variant_id,
				product_name,
				variant_name,
				sku,
				quantity,
				unit_price_cents,
				line_total_cents,
				partner_provider,
				partner_variant_ref,
				option_values
			)
			select
				v_existing.id,
				nullif(trim(coalesce(elem->>'product_id', '')), '')::uuid,
				nullif(trim(coalesce(elem->>'variant_id', '')), '')::uuid,
				trim(coalesce(elem->>'product_name', 'Item')),
				trim(coalesce(elem->>'variant_name', 'Default')),
				nullif(trim(coalesce(elem->>'sku', '')), ''),
				greatest(1, coalesce((elem->>'quantity')::integer, 1)),
				greatest(0, coalesce((elem->>'unit_price_cents')::integer, 0)),
				greatest(0, coalesce((elem->>'line_total_cents')::integer, 0)),
				case when trim(coalesce(elem->>'partner_provider', '')) = 'printful' then 'printful' else 'manual' end,
				nullif(trim(coalesce(elem->>'partner_variant_ref', '')), ''),
				coalesce(elem->'option_values', '{}'::jsonb)
			from jsonb_array_elements(v_items_input) elem;

			select coalesce(
				jsonb_agg(to_jsonb(i) order by i.created_at asc, i.id asc),
				'[]'::jsonb
			)
			into v_items_json
			from public.merch_order_items i
			where i.order_id = v_existing.id;

			return jsonb_build_object(
				'action', 'readmitted',
				'order', to_jsonb(v_existing),
				'items', v_items_json
			);
		end if;

		return jsonb_build_object(
			'action', 'existing',
			'order', to_jsonb(v_existing),
			'items', v_items_json
		);
	end if;

	v_expected_subtotal := greatest(0, coalesce((v_order_input->>'subtotal_cents')::integer, 0));
	select
		count(*),
		coalesce(sum(greatest(0, coalesce((elem->>'line_total_cents')::integer, 0))), 0)
	into v_item_count, v_items_subtotal
	from jsonb_array_elements(v_items_input) elem;

	if v_item_count = 0 or v_items_subtotal <> v_expected_subtotal then
		raise exception 'Order item totals do not match order subtotal.';
	end if;

	insert into public.merch_orders (
		order_number,
		store_id,
		customer_user_id,
		customer_email,
		customer_name,
		customer_phone,
		fulfillment_method_id,
		fulfillment_snapshot,
		shipping_address,
		notes,
		donation_cents,
		subtotal_cents,
		tax_cents,
		fulfillment_fee_cents,
		total_cents,
		currency,
		status,
		payment_status,
		fulfillment_status,
		stripe_connected_account_id,
		manual_shipping_method_id,
		manual_shipping_snapshot,
		manual_shipping_fee_cents,
		printful_shipping_option_id,
		printful_shipping_snapshot,
		printful_shipping_fee_cents,
		shipping_breakdown,
		checkout_attempt_key,
		quote_version,
		quote_expires_at,
		checkout_state,
		checkout_metadata,
		created_at,
		updated_at
	)
	values (
		trim(coalesce(v_order_input->>'order_number', '')),
		v_store_id,
		nullif(trim(coalesce(v_order_input->>'customer_user_id', '')), '')::uuid,
		trim(coalesce(v_order_input->>'customer_email', '')),
		nullif(trim(coalesce(v_order_input->>'customer_name', '')), ''),
		nullif(trim(coalesce(v_order_input->>'customer_phone', '')), ''),
		nullif(trim(coalesce(v_order_input->>'fulfillment_method_id', '')), '')::uuid,
		coalesce(v_order_input->'fulfillment_snapshot', '{}'::jsonb),
		coalesce(v_order_input->'shipping_address', '{}'::jsonb),
		nullif(trim(coalesce(v_order_input->>'notes', '')), ''),
		greatest(0, coalesce((v_order_input->>'donation_cents')::integer, 0)),
		v_expected_subtotal,
		greatest(0, coalesce((v_order_input->>'tax_cents')::integer, 0)),
		greatest(0, coalesce((v_order_input->>'fulfillment_fee_cents')::integer, 0)),
		greatest(0, coalesce((v_order_input->>'total_cents')::integer, 0)),
		lower(coalesce(nullif(trim(v_order_input->>'currency'), ''), 'usd')),
		'pending',
		'unpaid',
		'not_started',
		nullif(trim(coalesce(v_order_input->>'stripe_connected_account_id', '')), ''),
		nullif(trim(coalesce(v_order_input->>'manual_shipping_method_id', '')), '')::uuid,
		coalesce(v_order_input->'manual_shipping_snapshot', '{}'::jsonb),
		greatest(0, coalesce((v_order_input->>'manual_shipping_fee_cents')::integer, 0)),
		nullif(trim(coalesce(v_order_input->>'printful_shipping_option_id', '')), ''),
		coalesce(v_order_input->'printful_shipping_snapshot', '{}'::jsonb),
		greatest(0, coalesce((v_order_input->>'printful_shipping_fee_cents')::integer, 0)),
		coalesce(v_order_input->'shipping_breakdown', '{}'::jsonb),
		v_attempt_key,
		nullif(trim(coalesce(v_order_input->>'quote_version', '')), ''),
		nullif(trim(coalesce(v_order_input->>'quote_expires_at', '')), '')::timestamptz,
		'admitted',
		coalesce(v_order_input->'checkout_metadata', '{}'::jsonb)
			|| jsonb_build_object(
				'stripe_idempotency_key', v_stripe_idempotency_key,
				'admitted_at', v_now
			),
		v_now,
		v_now
	)
	returning * into v_inserted;

	insert into public.merch_order_items (
		order_id,
		product_id,
		variant_id,
		product_name,
		variant_name,
		sku,
		quantity,
		unit_price_cents,
		line_total_cents,
		partner_provider,
		partner_variant_ref,
		option_values
	)
	select
		v_inserted.id,
		nullif(trim(coalesce(elem->>'product_id', '')), '')::uuid,
		nullif(trim(coalesce(elem->>'variant_id', '')), '')::uuid,
		trim(coalesce(elem->>'product_name', 'Item')),
		trim(coalesce(elem->>'variant_name', 'Default')),
		nullif(trim(coalesce(elem->>'sku', '')), ''),
		greatest(1, coalesce((elem->>'quantity')::integer, 1)),
		greatest(0, coalesce((elem->>'unit_price_cents')::integer, 0)),
		greatest(0, coalesce((elem->>'line_total_cents')::integer, 0)),
		case when trim(coalesce(elem->>'partner_provider', '')) = 'printful' then 'printful' else 'manual' end,
		nullif(trim(coalesce(elem->>'partner_variant_ref', '')), ''),
		coalesce(elem->'option_values', '{}'::jsonb)
	from jsonb_array_elements(v_items_input) elem;

	select coalesce(
		jsonb_agg(to_jsonb(i) order by i.created_at asc, i.id asc),
		'[]'::jsonb
	)
	into v_items_json
	from public.merch_order_items i
	where i.order_id = v_inserted.id;

	return jsonb_build_object(
		'action', 'created',
		'order', to_jsonb(v_inserted),
		'items', v_items_json
	);
end;
$$;

create or replace function public.bind_merch_order_payment_reference(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order_id uuid;
	v_payment_intent_id text;
	v_checkout_session_id text;
	v_connected_account_id text;
	v_guest_token jsonb;
	v_metadata_patch jsonb;
	v_order public.merch_orders%rowtype;
	v_item_count integer;
	v_now timestamptz := timezone('utc', now());
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid payment bind payload.';
	end if;

	v_order_id := nullif(trim(coalesce(p_payload->>'order_id', '')), '')::uuid;
	v_payment_intent_id := nullif(trim(coalesce(p_payload->>'stripe_payment_intent_id', '')), '');
	v_checkout_session_id := nullif(trim(coalesce(p_payload->>'stripe_checkout_session_id', '')), '');
	v_connected_account_id := nullif(trim(coalesce(p_payload->>'stripe_connected_account_id', '')), '');
	v_guest_token := p_payload->'guest_token';
	v_metadata_patch := coalesce(p_payload->'checkout_metadata_patch', '{}'::jsonb);

	if v_order_id is null then
		raise exception 'order_id is required.';
	end if;
	if v_payment_intent_id is null and v_checkout_session_id is null then
		raise exception 'A Stripe payment intent or checkout session id is required.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = v_order_id
	for update;

	if not found then
		raise exception 'Merch order not found.';
	end if;

	select count(*)
	into v_item_count
	from public.merch_order_items
	where order_id = v_order_id;

	if v_item_count = 0 then
		raise exception 'Cannot bind payment reference to an order with zero items.';
	end if;

	update public.merch_orders
	set
		stripe_payment_intent_id = coalesce(v_payment_intent_id, stripe_payment_intent_id),
		stripe_checkout_session_id = coalesce(v_checkout_session_id, stripe_checkout_session_id),
		stripe_connected_account_id = coalesce(v_connected_account_id, stripe_connected_account_id),
		checkout_state = case
			when payment_status = 'paid' or checkout_state in ('paid', 'refunded') then checkout_state
			else 'ready'
		end,
		checkout_metadata = coalesce(checkout_metadata, '{}'::jsonb)
			|| v_metadata_patch
			|| jsonb_build_object('bound_at', v_now),
		updated_at = v_now
	where id = v_order_id
	returning * into v_order;

	if v_guest_token is not null
		and jsonb_typeof(v_guest_token) = 'object'
		and nullif(trim(coalesce(v_guest_token->>'token_hash', '')), '') is not null
		and nullif(trim(coalesce(v_guest_token->>'email_hash', '')), '') is not null
		and nullif(trim(coalesce(v_guest_token->>'expires_at', '')), '') is not null then
		insert into public.merch_guest_order_tokens (
			token_hash,
			order_id,
			email_hash,
			expires_at,
			created_at
		)
		values (
			trim(v_guest_token->>'token_hash'),
			v_order_id,
			trim(v_guest_token->>'email_hash'),
			(v_guest_token->>'expires_at')::timestamptz,
			v_now
		)
		on conflict (token_hash) do nothing;
	end if;

	return jsonb_build_object('order', to_jsonb(v_order));
end;
$$;

create or replace function public.stage_merch_order_reprice(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order_id uuid;
	v_reprice_key text;
	v_quote_version text;
	v_quote_expires_at timestamptz;
	v_order_patch jsonb;
	v_items_input jsonb;
	v_order public.merch_orders%rowtype;
	v_expected_subtotal integer;
	v_items_subtotal integer;
	v_item_count integer;
	v_now timestamptz := timezone('utc', now());
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid reprice stage payload.';
	end if;

	v_order_id := nullif(trim(coalesce(p_payload->>'order_id', '')), '')::uuid;
	v_reprice_key := nullif(trim(coalesce(p_payload->>'reprice_idempotency_key', '')), '');
	v_quote_version := nullif(trim(coalesce(p_payload->>'quote_version', '')), '');
	v_quote_expires_at := nullif(trim(coalesce(p_payload->>'quote_expires_at', '')), '')::timestamptz;
	v_order_patch := coalesce(p_payload->'order_patch', '{}'::jsonb);
	v_items_input := coalesce(p_payload->'items', '[]'::jsonb);

	if v_order_id is null or v_reprice_key is null or v_quote_version is null or v_quote_expires_at is null then
		raise exception 'order_id, reprice_idempotency_key, quote_version, and quote_expires_at are required.';
	end if;

	if jsonb_typeof(v_items_input) <> 'array' or jsonb_array_length(v_items_input) = 0 then
		raise exception 'At least one order item is required to stage a reprice.';
	end if;

	v_expected_subtotal := greatest(0, coalesce((v_order_patch->>'subtotal_cents')::integer, 0));
	select
		count(*),
		coalesce(sum(greatest(0, coalesce((elem->>'line_total_cents')::integer, 0))), 0)
	into v_item_count, v_items_subtotal
	from jsonb_array_elements(v_items_input) elem;

	if v_item_count = 0 or v_items_subtotal <> v_expected_subtotal then
		raise exception 'Staged item totals do not match staged order subtotal.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = v_order_id
	for update;

	if not found then
		raise exception 'Merch order not found.';
	end if;

	if v_order.payment_status = 'paid'
		or v_order.status in ('paid', 'processing', 'fulfilled', 'refunded')
		or v_order.checkout_state in ('paid', 'refunded') then
		return jsonb_build_object(
			'action', 'already_paid',
			'order', to_jsonb(v_order)
		);
	end if;

	update public.merch_orders
	set
		checkout_state = 'repricing',
		checkout_metadata = coalesce(checkout_metadata, '{}'::jsonb)
			|| jsonb_build_object(
				'pending_reprice',
				jsonb_build_object(
					'reprice_idempotency_key', v_reprice_key,
					'quote_version', v_quote_version,
					'quote_expires_at', v_quote_expires_at,
					'order_patch', v_order_patch,
					'items', v_items_input,
					'staged_at', v_now
				)
			),
		updated_at = v_now
	where id = v_order_id
	returning * into v_order;

	return jsonb_build_object(
		'action', 'staged',
		'order', to_jsonb(v_order)
	);
end;
$$;

create or replace function public.commit_merch_order_reprice(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order_id uuid;
	v_expected_quote_version text;
	v_payment_intent_id text;
	v_guest_token jsonb;
	v_revoke_other_email_tokens boolean;
	v_order public.merch_orders%rowtype;
	v_pending jsonb;
	v_patch jsonb;
	v_items_input jsonb;
	v_items_json jsonb;
	v_expected_subtotal integer;
	v_items_subtotal integer;
	v_item_count integer;
	v_now timestamptz := timezone('utc', now());
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid reprice commit payload.';
	end if;

	v_order_id := nullif(trim(coalesce(p_payload->>'order_id', '')), '')::uuid;
	v_expected_quote_version := nullif(trim(coalesce(p_payload->>'expected_quote_version', '')), '');
	v_payment_intent_id := nullif(trim(coalesce(p_payload->>'stripe_payment_intent_id', '')), '');
	v_guest_token := p_payload->'guest_token';
	v_revoke_other_email_tokens := coalesce((p_payload->>'revoke_other_email_tokens')::boolean, true);

	if v_order_id is null then
		raise exception 'order_id is required.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = v_order_id
	for update;

	if not found then
		raise exception 'Merch order not found.';
	end if;

	v_pending := v_order.checkout_metadata->'pending_reprice';

	if v_pending is null or jsonb_typeof(v_pending) <> 'object' then
		if v_expected_quote_version is not null
			and v_order.quote_version = v_expected_quote_version
			and v_order.checkout_state in ('ready', 'paid') then
			if v_guest_token is not null
				and jsonb_typeof(v_guest_token) = 'object'
				and nullif(trim(coalesce(v_guest_token->>'token_hash', '')), '') is not null
				and nullif(trim(coalesce(v_guest_token->>'email_hash', '')), '') is not null
				and nullif(trim(coalesce(v_guest_token->>'expires_at', '')), '') is not null then
				insert into public.merch_guest_order_tokens (
					token_hash,
					order_id,
					email_hash,
					expires_at,
					created_at
				)
				values (
					trim(v_guest_token->>'token_hash'),
					v_order_id,
					trim(v_guest_token->>'email_hash'),
					(v_guest_token->>'expires_at')::timestamptz,
					v_now
				)
				on conflict (token_hash) do nothing;
			end if;

			select coalesce(
				jsonb_agg(to_jsonb(i) order by i.created_at asc, i.id asc),
				'[]'::jsonb
			)
			into v_items_json
			from public.merch_order_items i
			where i.order_id = v_order_id;

			return jsonb_build_object(
				'action', 'already_committed',
				'order', to_jsonb(v_order),
				'items', v_items_json
			);
		end if;

		raise exception 'No staged reprice exists for this order.';
	end if;

	if v_expected_quote_version is not null
		and (v_pending->>'quote_version') is distinct from v_expected_quote_version then
		raise exception 'Staged reprice quote version does not match expected quote version.';
	end if;

	v_patch := coalesce(v_pending->'order_patch', '{}'::jsonb);
	v_items_input := coalesce(v_pending->'items', '[]'::jsonb);

	if jsonb_typeof(v_items_input) <> 'array' or jsonb_array_length(v_items_input) = 0 then
		raise exception 'Staged reprice items are missing or empty.';
	end if;

	v_expected_subtotal := greatest(0, coalesce((v_patch->>'subtotal_cents')::integer, 0));
	select
		count(*),
		coalesce(sum(greatest(0, coalesce((elem->>'line_total_cents')::integer, 0))), 0)
	into v_item_count, v_items_subtotal
	from jsonb_array_elements(v_items_input) elem;

	if v_item_count = 0 or v_items_subtotal <> v_expected_subtotal then
		raise exception 'Staged reprice item totals do not match staged subtotal.';
	end if;

	update public.merch_orders
	set
		customer_email = trim(coalesce(v_patch->>'customer_email', customer_email)),
		customer_name = nullif(trim(coalesce(v_patch->>'customer_name', '')), ''),
		customer_phone = nullif(trim(coalesce(v_patch->>'customer_phone', '')), ''),
		fulfillment_method_id = nullif(trim(coalesce(v_patch->>'fulfillment_method_id', '')), '')::uuid,
		fulfillment_snapshot = coalesce(v_patch->'fulfillment_snapshot', '{}'::jsonb),
		shipping_address = coalesce(v_patch->'shipping_address', '{}'::jsonb),
		notes = nullif(trim(coalesce(v_patch->>'notes', '')), ''),
		donation_cents = greatest(0, coalesce((v_patch->>'donation_cents')::integer, 0)),
		subtotal_cents = v_expected_subtotal,
		tax_cents = greatest(0, coalesce((v_patch->>'tax_cents')::integer, 0)),
		fulfillment_fee_cents = greatest(0, coalesce((v_patch->>'fulfillment_fee_cents')::integer, 0)),
		total_cents = greatest(0, coalesce((v_patch->>'total_cents')::integer, 0)),
		currency = lower(coalesce(nullif(trim(v_patch->>'currency'), ''), 'usd')),
		manual_shipping_method_id = nullif(trim(coalesce(v_patch->>'manual_shipping_method_id', '')), '')::uuid,
		manual_shipping_snapshot = coalesce(v_patch->'manual_shipping_snapshot', '{}'::jsonb),
		manual_shipping_fee_cents = greatest(0, coalesce((v_patch->>'manual_shipping_fee_cents')::integer, 0)),
		printful_shipping_option_id = nullif(trim(coalesce(v_patch->>'printful_shipping_option_id', '')), ''),
		printful_shipping_snapshot = coalesce(v_patch->'printful_shipping_snapshot', '{}'::jsonb),
		printful_shipping_fee_cents = greatest(0, coalesce((v_patch->>'printful_shipping_fee_cents')::integer, 0)),
		shipping_breakdown = coalesce(v_patch->'shipping_breakdown', '{}'::jsonb),
		stripe_payment_intent_id = coalesce(v_payment_intent_id, stripe_payment_intent_id),
		quote_version = nullif(trim(coalesce(v_pending->>'quote_version', '')), ''),
		quote_expires_at = nullif(trim(coalesce(v_pending->>'quote_expires_at', '')), '')::timestamptz,
		status = case
			when payment_status = 'paid' or status in ('paid', 'processing', 'fulfilled', 'refunded') then status
			else 'pending'
		end,
		payment_status = case
			when payment_status in ('paid', 'refunded') then payment_status
			else 'unpaid'
		end,
		checkout_state = case
			when payment_status = 'paid' or checkout_state in ('paid', 'refunded') then checkout_state
			else 'ready'
		end,
		checkout_metadata = (coalesce(checkout_metadata, '{}'::jsonb) - 'pending_reprice')
			|| jsonb_build_object(
				'last_committed_quote_version', v_pending->>'quote_version',
				'last_committed_at', v_now
			),
		updated_at = v_now
	where id = v_order_id
	returning * into v_order;

	delete from public.merch_order_items
	where order_id = v_order_id;

	insert into public.merch_order_items (
		order_id,
		product_id,
		variant_id,
		product_name,
		variant_name,
		sku,
		quantity,
		unit_price_cents,
		line_total_cents,
		partner_provider,
		partner_variant_ref,
		option_values
	)
	select
		v_order_id,
		nullif(trim(coalesce(elem->>'product_id', '')), '')::uuid,
		nullif(trim(coalesce(elem->>'variant_id', '')), '')::uuid,
		trim(coalesce(elem->>'product_name', 'Item')),
		trim(coalesce(elem->>'variant_name', 'Default')),
		nullif(trim(coalesce(elem->>'sku', '')), ''),
		greatest(1, coalesce((elem->>'quantity')::integer, 1)),
		greatest(0, coalesce((elem->>'unit_price_cents')::integer, 0)),
		greatest(0, coalesce((elem->>'line_total_cents')::integer, 0)),
		case when trim(coalesce(elem->>'partner_provider', '')) = 'printful' then 'printful' else 'manual' end,
		nullif(trim(coalesce(elem->>'partner_variant_ref', '')), ''),
		coalesce(elem->'option_values', '{}'::jsonb)
	from jsonb_array_elements(v_items_input) elem;

	if v_guest_token is not null
		and jsonb_typeof(v_guest_token) = 'object'
		and nullif(trim(coalesce(v_guest_token->>'token_hash', '')), '') is not null
		and nullif(trim(coalesce(v_guest_token->>'email_hash', '')), '') is not null
		and nullif(trim(coalesce(v_guest_token->>'expires_at', '')), '') is not null then
		if v_revoke_other_email_tokens then
			update public.merch_guest_order_tokens
			set revoked_at = v_now
			where order_id = v_order_id
				and revoked_at is null
				and email_hash <> trim(v_guest_token->>'email_hash');
		end if;

		insert into public.merch_guest_order_tokens (
			token_hash,
			order_id,
			email_hash,
			expires_at,
			created_at
		)
		values (
			trim(v_guest_token->>'token_hash'),
			v_order_id,
			trim(v_guest_token->>'email_hash'),
			(v_guest_token->>'expires_at')::timestamptz,
			v_now
		)
		on conflict (token_hash) do nothing;
	end if;

	select coalesce(
		jsonb_agg(to_jsonb(i) order by i.created_at asc, i.id asc),
		'[]'::jsonb
	)
	into v_items_json
	from public.merch_order_items i
	where i.order_id = v_order_id;

	return jsonb_build_object(
		'action', 'committed',
		'order', to_jsonb(v_order),
		'items', v_items_json
	);
end;
$$;

create or replace function public.claim_merch_order_side_effect(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
	v_order_id uuid;
	v_effect_key text;
	v_operation text;
	v_lease_seconds integer;
	v_error_message text;
	v_order public.merch_orders%rowtype;
	v_leases jsonb;
	v_entry jsonb;
	v_lease_until timestamptz;
	v_existing_lease timestamptz;
	v_claim_token text;
	v_now timestamptz := timezone('utc', now());
begin
	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid side-effect claim payload.';
	end if;

	v_order_id := nullif(trim(coalesce(p_payload->>'order_id', '')), '')::uuid;
	v_effect_key := nullif(trim(coalesce(p_payload->>'effect_key', '')), '');
	v_operation := lower(coalesce(nullif(trim(p_payload->>'operation'), ''), 'claim'));
	v_lease_seconds := least(900, greatest(15, coalesce((p_payload->>'lease_seconds')::integer, 120)));
	v_error_message := nullif(trim(coalesce(p_payload->>'error_message', '')), '');

	if v_order_id is null or v_effect_key is null then
		raise exception 'order_id and effect_key are required.';
	end if;

	select *
	into v_order
	from public.merch_orders
	where id = v_order_id
	for update;

	if not found then
		raise exception 'Merch order not found.';
	end if;

	v_leases := coalesce(v_order.checkout_metadata->'side_effect_leases', '{}'::jsonb);
	v_entry := coalesce(v_leases->v_effect_key, '{}'::jsonb);

	if v_operation = 'complete' then
		v_leases := jsonb_set(
			v_leases,
			array[v_effect_key],
			(v_entry - 'lease_until' - 'last_error')
				|| jsonb_build_object('completed_at', v_now),
			true
		);

		update public.merch_orders
		set
			email_customer_sent_at = case
				when v_effect_key = 'email_customer' and email_customer_sent_at is null then v_now
				else email_customer_sent_at
			end,
			email_admin_sent_at = case
				when v_effect_key = 'email_admin' and email_admin_sent_at is null then v_now
				else email_admin_sent_at
			end,
			checkout_metadata = jsonb_set(
				coalesce(checkout_metadata, '{}'::jsonb),
				array['side_effect_leases'],
				v_leases,
				true
			),
			updated_at = v_now
		where id = v_order_id;

		return jsonb_build_object('completed', true, 'completed_at', v_now);
	end if;

	if v_operation = 'release' then
		v_leases := jsonb_set(
			v_leases,
			array[v_effect_key],
			(v_entry - 'lease_until')
				|| jsonb_build_object(
					'released_at', v_now,
					'last_error', v_error_message
				),
			true
		);

		update public.merch_orders
		set
			checkout_metadata = jsonb_set(
				coalesce(checkout_metadata, '{}'::jsonb),
				array['side_effect_leases'],
				v_leases,
				true
			),
			updated_at = v_now
		where id = v_order_id;

		return jsonb_build_object('released', true);
	end if;

	if (v_effect_key = 'email_customer' and v_order.email_customer_sent_at is not null)
		or (v_effect_key = 'email_admin' and v_order.email_admin_sent_at is not null)
		or nullif(trim(coalesce(v_entry->>'completed_at', '')), '') is not null then
		return jsonb_build_object(
			'claimed', false,
			'reason', 'already_completed'
		);
	end if;

	if nullif(trim(coalesce(v_entry->>'lease_until', '')), '') is not null then
		v_existing_lease := (v_entry->>'lease_until')::timestamptz;
		if v_existing_lease > v_now then
			return jsonb_build_object(
				'claimed', false,
				'reason', 'in_progress',
				'lease_until', v_existing_lease
			);
		end if;
	end if;

	v_lease_until := v_now + make_interval(secs => v_lease_seconds);
	v_claim_token := extensions.uuid_generate_v4()::text;
	v_leases := jsonb_set(
		v_leases,
		array[v_effect_key],
		v_entry || jsonb_build_object(
			'claim_token', v_claim_token,
			'claimed_at', v_now,
			'lease_until', v_lease_until
		),
		true
	);

	update public.merch_orders
	set
		checkout_metadata = jsonb_set(
			coalesce(checkout_metadata, '{}'::jsonb),
			array['side_effect_leases'],
			v_leases,
			true
		),
		updated_at = v_now
	where id = v_order_id;

	return jsonb_build_object(
		'claimed', true,
		'claim_token', v_claim_token,
		'lease_until', v_lease_until
	);
end;
$$;

revoke all on function public.admit_merch_checkout_attempt(jsonb) from public, anon, authenticated;
grant execute on function public.admit_merch_checkout_attempt(jsonb) to service_role;

revoke all on function public.bind_merch_order_payment_reference(jsonb) from public, anon, authenticated;
grant execute on function public.bind_merch_order_payment_reference(jsonb) to service_role;

revoke all on function public.stage_merch_order_reprice(jsonb) from public, anon, authenticated;
grant execute on function public.stage_merch_order_reprice(jsonb) to service_role;

revoke all on function public.commit_merch_order_reprice(jsonb) from public, anon, authenticated;
grant execute on function public.commit_merch_order_reprice(jsonb) to service_role;

revoke all on function public.claim_merch_order_side_effect(jsonb) from public, anon, authenticated;
grant execute on function public.claim_merch_order_side_effect(jsonb) to service_role;
