begin;

do $$
declare
	fn_signature text;
	fn_oid regprocedure;
	public_execute boolean;
	unexpected_grantees text[];
	fn_config text[];
begin
	foreach fn_signature in array array[
		'public.admit_merch_checkout_attempt(jsonb)',
		'public.bind_merch_order_payment_reference(jsonb)',
		'public.stage_merch_order_reprice(jsonb)',
		'public.commit_merch_order_reprice(jsonb)',
		'public.claim_merch_order_side_effect(jsonb)',
		'public.guard_merch_orders_monotonic_state()',
		'public.claim_merch_order_refund(uuid,integer,text,text,text,uuid,integer,timestamptz)',
		'public.mark_merch_refund_stripe_requested(uuid,uuid,timestamptz)',
		'public.finalize_merch_order_refund(uuid,uuid,text,integer,text,text,timestamptz)',
		'public.release_merch_order_refund_claim(uuid,uuid,text,text,timestamptz)',
		'public.reconcile_merch_stripe_refund(text,text,uuid,uuid,text,text,integer,text,text,text,timestamptz)',
		'public.claim_merch_refund_email(uuid,uuid,integer,timestamptz)',
		'public.complete_merch_refund_email(uuid,uuid,text,text,text,timestamptz)'
	]
	loop
		fn_oid := fn_signature::regprocedure;

		select exists (
			select 1
			from pg_proc proc,
				aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
			where proc.oid = fn_oid
				and acl.grantee = 0
				and acl.privilege_type = 'EXECUTE'
		)
		into public_execute;

		if public_execute then
			raise exception 'PUBLIC retains EXECUTE on %', fn_signature;
		end if;

		select coalesce(array_agg(distinct r.rolname order by r.rolname), array[]::text[])
		into unexpected_grantees
		from pg_proc proc
		cross join lateral aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
		join pg_roles r on r.oid = acl.grantee
		where proc.oid = fn_oid
			and acl.privilege_type = 'EXECUTE'
			and acl.grantee <> proc.proowner
			and r.rolname not in ('service_role', 'postgres', 'supabase_admin');

		if coalesce(array_length(unexpected_grantees, 1), 0) > 0 then
			raise exception 'Unexpected EXECUTE grantees on %: %', fn_signature, unexpected_grantees;
		end if;

		if has_function_privilege('anon', fn_oid, 'EXECUTE') then
			raise exception 'anon retains EXECUTE on %', fn_signature;
		end if;

		if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
			raise exception 'authenticated retains EXECUTE on %', fn_signature;
		end if;

		if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
			raise exception 'service_role lacks EXECUTE on %', fn_signature;
		end if;

		select p.proconfig
		into fn_config
		from pg_proc p
		where p.oid = fn_oid;

		if fn_config is null or not ('search_path=public, pg_temp' = any(fn_config)) then
			raise exception '% is missing pinned search_path=public, pg_temp: %', fn_signature, fn_config;
		end if;
	end loop;

	if has_table_privilege('anon', 'public.merch_guest_order_tokens', 'SELECT')
		or has_table_privilege('authenticated', 'public.merch_guest_order_tokens', 'SELECT') then
		raise exception 'anon or authenticated retains SELECT on merch_guest_order_tokens';
	end if;

	if has_table_privilege('anon', 'public.email_delivery_idempotency', 'SELECT')
		or has_table_privilege('authenticated', 'public.email_delivery_idempotency', 'SELECT') then
		raise exception 'anon or authenticated retains SELECT on email_delivery_idempotency';
	end if;

	if not has_table_privilege('service_role', 'public.email_delivery_idempotency', 'INSERT') then
		raise exception 'service_role lacks INSERT on email_delivery_idempotency';
	end if;
end $$;

set local role anon;
do $$
begin
	perform public.admit_merch_checkout_attempt('{}'::jsonb);
	raise exception 'anon must not execute admit_merch_checkout_attempt';
exception
	when insufficient_privilege then
		null;
end $$;
do $$
begin
	perform public.claim_merch_order_refund('00000000-0000-0000-0000-000000000001'::uuid, 100, 'duplicate', '100:duplicate', 'k1');
	raise exception 'anon must not execute claim_merch_order_refund';
exception
	when insufficient_privilege then
		null;
end $$;

set local role authenticated;
do $$
begin
	perform public.commit_merch_order_reprice('{}'::jsonb);
	raise exception 'authenticated must not execute commit_merch_order_reprice';
exception
	when insufficient_privilege then
		null;
end $$;
do $$
begin
	perform public.reconcile_merch_stripe_refund('pi_1', 're_1');
	raise exception 'authenticated must not execute reconcile_merch_stripe_refund';
exception
	when insufficient_privilege then
		null;
end $$;

reset role;

do $$
declare
	v_store_id uuid;
	v_product_id uuid;
	v_variant_id uuid;
	v_admit_first jsonb;
	v_admit_second jsonb;
	v_order_id uuid;
	v_bind_res jsonb;
	v_stage_res jsonb;
	v_commit_res jsonb;
	v_claim_first jsonb;
	v_claim_second jsonb;
	v_token_count integer;
begin
	select id into v_store_id from public.merch_stores where slug = 'main' limit 1;
	if v_store_id is null then
		raise exception 'Expected main merch store to exist';
	end if;

	insert into public.merch_products (store_id, name, slug, status, default_partner)
	values (v_store_id, 'SQL Integrity Jersey', 'sql-integrity-jersey', 'active', 'printful')
	returning id into v_product_id;

	insert into public.merch_product_variants (
		product_id,
		name,
		partner_provider,
		partner_variant_ref,
		price_cents,
		is_active
	)
	values (v_product_id, 'Medium', 'printful', '100:200', 2500, true)
	returning id into v_variant_id;

	v_admit_first := public.admit_merch_checkout_attempt(
		jsonb_build_object(
			'store_id', v_store_id,
			'checkout_attempt_key', 'attempt-sql-test-1',
			'stripe_idempotency_key', 'merch-pi:attempt-sql-test-1:qv1',
			'order', jsonb_build_object(
				'order_number', 'M-SQLTEST-001',
				'customer_email', 'rider@example.com',
				'customer_name', 'SQL Rider',
				'subtotal_cents', 2500,
				'tax_cents', 0,
				'fulfillment_fee_cents', 650,
				'donation_cents', 0,
				'total_cents', 3150,
				'currency', 'usd',
				'stripe_connected_account_id', 'acct_sql_test',
				'quote_version', 'qv1',
				'quote_expires_at', (timezone('utc', now()) + interval '15 minutes')
			),
			'items', jsonb_build_array(
				jsonb_build_object(
					'product_id', v_product_id,
					'variant_id', v_variant_id,
					'product_name', 'SQL Integrity Jersey',
					'variant_name', 'Medium',
					'quantity', 1,
					'unit_price_cents', 2500,
					'line_total_cents', 2500,
					'partner_provider', 'printful',
					'partner_variant_ref', '100:200'
				)
			)
		)
	);

	if v_admit_first->>'action' <> 'created' then
		raise exception 'Expected first admission to create order, got %', v_admit_first;
	end if;

	v_order_id := (v_admit_first->'order'->>'id')::uuid;

	-- Duplicate admission with same attempt key recovers existing order + idempotency key.
	v_admit_second := public.admit_merch_checkout_attempt(
		jsonb_build_object(
			'store_id', v_store_id,
			'checkout_attempt_key', 'attempt-sql-test-1',
			'stripe_idempotency_key', 'merch-pi:attempt-sql-test-1:qv1-dup',
			'order', jsonb_build_object(
				'order_number', 'M-SQLTEST-002',
				'customer_email', 'rider@example.com',
				'subtotal_cents', 2500,
				'total_cents', 3150,
				'quote_version', 'qv1'
			),
			'items', jsonb_build_array(
				jsonb_build_object(
					'product_id', v_product_id,
					'variant_id', v_variant_id,
					'product_name', 'SQL Integrity Jersey',
					'variant_name', 'Medium',
					'quantity', 1,
					'unit_price_cents', 2500,
					'line_total_cents', 2500
				)
			)
		)
	);

	if v_admit_second->>'action' <> 'existing'
		or (v_admit_second->'order'->>'id')::uuid <> v_order_id
		or (v_admit_second->'order'->'checkout_metadata'->>'stripe_idempotency_key') <> 'merch-pi:attempt-sql-test-1:qv1' then
		raise exception 'Expected duplicate admission to return original order and idempotency key: %', v_admit_second;
	end if;

	v_bind_res := public.bind_merch_order_payment_reference(
		jsonb_build_object(
			'order_id', v_order_id,
			'stripe_payment_intent_id', 'pi_sql_test_1',
			'guest_token', jsonb_build_object(
				'token_hash', repeat('a', 64),
				'email_hash', repeat('b', 64),
				'expires_at', (timezone('utc', now()) + interval '30 days')
			)
		)
	);

	if (v_bind_res->'order'->>'checkout_state') <> 'ready' then
		raise exception 'Expected bound order checkout_state = ready, got %', v_bind_res;
	end if;

	-- Stage and commit atomic reprice with updated quantity and rotated email.
	v_stage_res := public.stage_merch_order_reprice(
		jsonb_build_object(
			'order_id', v_order_id,
			'reprice_idempotency_key', 'merch-reprice:sql-1:qv2',
			'quote_version', 'qv2',
			'quote_expires_at', (timezone('utc', now()) + interval '15 minutes'),
			'order_patch', jsonb_build_object(
				'customer_email', 'updated@example.com',
				'subtotal_cents', 5000,
				'fulfillment_fee_cents', 850,
				'total_cents', 5850,
				'currency', 'usd'
			),
			'items', jsonb_build_array(
				jsonb_build_object(
					'product_id', v_product_id,
					'variant_id', v_variant_id,
					'product_name', 'SQL Integrity Jersey',
					'variant_name', 'Medium',
					'quantity', 2,
					'unit_price_cents', 2500,
					'line_total_cents', 5000,
					'partner_provider', 'printful',
					'partner_variant_ref', '100:200'
				)
			)
		)
	);

	if v_stage_res->>'action' <> 'staged'
		or (v_stage_res->'order'->>'checkout_state') <> 'repricing' then
		raise exception 'Expected staged reprice state, got %', v_stage_res;
	end if;

	v_commit_res := public.commit_merch_order_reprice(
		jsonb_build_object(
			'order_id', v_order_id,
			'expected_quote_version', 'qv2',
			'guest_token', jsonb_build_object(
				'token_hash', repeat('c', 64),
				'email_hash', repeat('d', 64),
				'expires_at', (timezone('utc', now()) + interval '30 days')
			)
		)
	);

	if v_commit_res->>'action' <> 'committed'
		or (v_commit_res->'order'->>'total_cents')::integer <> 5850
		or (v_commit_res->'order'->>'quote_version') <> 'qv2'
		or (v_commit_res->'items'->0->>'quantity')::integer <> 2 then
		raise exception 'Expected committed reprice with updated total and items, got %', v_commit_res;
	end if;

	select count(*)
	into v_token_count
	from public.merch_guest_order_tokens
	where order_id = v_order_id
		and revoked_at is null;

	if v_token_count <> 1 then
		raise exception 'Expected previous email token to be revoked after email change, active count = %', v_token_count;
	end if;

	-- Side-effect lease prevents duplicate concurrent claim until released or completed.
	v_claim_first := public.claim_merch_order_side_effect(
		jsonb_build_object(
			'order_id', v_order_id,
			'effect_key', 'email_customer',
			'lease_seconds', 60
		)
	);
	v_claim_second := public.claim_merch_order_side_effect(
		jsonb_build_object(
			'order_id', v_order_id,
			'effect_key', 'email_customer',
			'lease_seconds', 60
		)
	);

	if (v_claim_first->>'claimed')::boolean is distinct from true
		or (v_claim_second->>'claimed')::boolean is distinct from false
		or (v_claim_second->>'reason') <> 'in_progress' then
		raise exception 'Side-effect lease did not guard concurrent execution: % / %', v_claim_first, v_claim_second;
	end if;

	perform public.claim_merch_order_side_effect(
		jsonb_build_object(
			'order_id', v_order_id,
			'effect_key', 'email_customer',
			'operation', 'complete'
		)
	);

	v_claim_second := public.claim_merch_order_side_effect(
		jsonb_build_object(
			'order_id', v_order_id,
			'effect_key', 'email_customer'
		)
	);
	if (v_claim_second->>'claimed')::boolean is distinct from false
		or (v_claim_second->>'reason') <> 'already_completed' then
		raise exception 'Completed side-effect lease should report already_completed: %', v_claim_second;
	end if;

	-- Transition repriced order to paid, then exercise integrated durable refund claim + finalize + monotonic state guard.
	update public.merch_orders
	set
		status = 'paid',
		payment_status = 'paid',
		checkout_state = 'paid',
		paid_at = timezone('utc', now())
	where id = v_order_id;

	v_claim_first := public.claim_merch_order_refund(
		v_order_id,
		5850,
		'requested_by_customer',
		'5850:requested_by_customer',
		'sql-refund-idem-1'
	);
	if v_claim_first->>'action' <> 'claimed' then
		raise exception 'Expected durable refund claim to succeed, got %', v_claim_first;
	end if;

	v_claim_second := public.finalize_merch_order_refund(
		(v_claim_first->'refund'->>'id')::uuid,
		v_order_id,
		're_sql_integrity_1',
		5850,
		'succeeded'
	);
	if (v_claim_second->>'fully_refunded')::boolean is distinct from true
		or (v_claim_second->'order'->>'status') <> 'refunded'
		or (v_claim_second->'order'->>'payment_status') <> 'refunded'
		or (v_claim_second->'order'->>'checkout_state') <> 'refunded' then
		raise exception 'Expected full refund finalization to lock status/payment_status/checkout_state = refunded, got %', v_claim_second;
	end if;

	-- Late payment replay cannot regress refunded status, payment_status, or checkout_state.
	update public.merch_orders
	set status = 'paid', payment_status = 'paid', checkout_state = 'paid'
	where id = v_order_id;

	if (select checkout_state from public.merch_orders where id = v_order_id) <> 'refunded'
		or (select status from public.merch_orders where id = v_order_id) <> 'refunded'
		or (select payment_status from public.merch_orders where id = v_order_id) <> 'refunded' then
		raise exception 'Monotonic trigger failed to preserve refunded state across status/payment_status/checkout_state';
	end if;
end $$;

rollback;
