begin;

do $$
declare
	fn_oid constant regprocedure := 'public.admit_group_site_domain_checkout(jsonb)'::regprocedure;
	backup_rel constant regclass := 'public.group_site_domain_orders_duplicate_pending_backup_20261130'::regclass;
	public_execute boolean;
	unexpected_grantee text;
	fn_secdef boolean;
	fn_config text[];
	backup_rls boolean;
	uidx_exists boolean;
	invalid_payload_res jsonb;
	invalid_uuid_res jsonb;
	invalid_pricing_res jsonb;
	expected_migration_versions constant text[] := array[
		'20261202060000',
		'20261202061000',
		'20261202072700',
		'20261202091500',
		'20261202091600',
		'20261202091700',
		'20261202202000',
		'20261202205000',
		'20261202213000',
		'20261202213001',
		'20261202213002',
		'20261202234500',
		'20261202235823'
	];
	applied_migration_versions text[];
	applied_migration_count bigint;
begin
	if to_regclass('supabase_migrations.schema_migrations') is not null then
		select array_agg(version order by version), count(*)
		into applied_migration_versions, applied_migration_count
		from supabase_migrations.schema_migrations
		where version = any(expected_migration_versions);

		if applied_migration_count <> cardinality(expected_migration_versions)
			or applied_migration_versions is distinct from expected_migration_versions then
			raise exception 'Expected migration ledger versions in order %, got %',
				expected_migration_versions,
				applied_migration_versions;
		end if;
	end if;

	select p.prosecdef, p.proconfig
	into fn_secdef, fn_config
	from pg_proc p
	where p.oid = fn_oid;

	if fn_secdef is distinct from true then
		raise exception 'admit_group_site_domain_checkout(jsonb) must be SECURITY DEFINER';
	end if;

	if fn_config is null or not ('search_path=public, pg_temp' = any(fn_config)) then
		raise exception 'admit_group_site_domain_checkout(jsonb) must lock search_path=public, pg_temp (got %)', fn_config;
	end if;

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
		raise exception 'PUBLIC retains EXECUTE on admit_group_site_domain_checkout(jsonb)';
	end if;

	if has_function_privilege('anon', fn_oid, 'EXECUTE') then
		raise exception 'anon retains EXECUTE on admit_group_site_domain_checkout(jsonb)';
	end if;

	if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
		raise exception 'authenticated retains EXECUTE on admit_group_site_domain_checkout(jsonb)';
	end if;

	if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
		raise exception 'service_role lacks EXECUTE on admit_group_site_domain_checkout(jsonb)';
	end if;

	select rol.rolname
	into unexpected_grantee
	from pg_proc proc,
		aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
		left join pg_roles rol on rol.oid = acl.grantee
	where proc.oid = fn_oid
		and acl.privilege_type = 'EXECUTE'
		and acl.grantee <> proc.proowner
		and coalesce(rol.rolname, 'PUBLIC') not in ('service_role', 'postgres', 'supabase_admin')
	limit 1;

	if unexpected_grantee is not null then
		raise exception 'Unexpected EXECUTE grantee on admit_group_site_domain_checkout(jsonb): %', unexpected_grantee;
	end if;

	select c.relrowsecurity
	into backup_rls
	from pg_class c
	where c.oid = backup_rel;

	if backup_rls is distinct from true then
		raise exception 'Backup table group_site_domain_orders_duplicate_pending_backup_20261130 must enable RLS';
	end if;

	if has_table_privilege('anon', backup_rel, 'SELECT')
		or has_table_privilege('authenticated', backup_rel, 'SELECT') then
		raise exception 'anon/authenticated must not have SELECT on duplicate pending backup table';
	end if;

	select exists (
		select 1
		from pg_indexes
		where schemaname = 'public'
			and tablename = 'group_site_domain_orders'
			and indexname = 'group_site_domain_orders_active_checkout_uidx'
	)
	into uidx_exists;

	if not uidx_exists then
		raise exception 'group_site_domain_orders_active_checkout_uidx partial unique index is missing';
	end if;

	invalid_payload_res := public.admit_group_site_domain_checkout('[]'::jsonb);
	if (invalid_payload_res->>'ok')::boolean is distinct from false
		or (invalid_payload_res->>'status')::integer <> 400 then
		raise exception 'Expected status 400 for non-object payload, got %', invalid_payload_res;
	end if;

	invalid_uuid_res := public.admit_group_site_domain_checkout(
		jsonb_build_object(
			'group_id', 'not-a-uuid',
			'domain', 'acl-test.bike',
			'checkout_mode', 'payment_intent',
			'params_digest', 'abc123'
		)
	);
	if (invalid_uuid_res->>'ok')::boolean is distinct from false
		or (invalid_uuid_res->>'status')::integer <> 400 then
		raise exception 'Expected status 400 for invalid group_id UUID, got %', invalid_uuid_res;
	end if;

	invalid_pricing_res := public.admit_group_site_domain_checkout(
		jsonb_build_object(
			'group_id', '00000000-0000-4000-8000-000000000501',
			'domain', 'acl-test.bike',
			'checkout_mode', 'payment_intent',
			'params_digest', 'abc123',
			'total_cents', 0
		)
	);
	if (invalid_pricing_res->>'ok')::boolean is distinct from false
		or (invalid_pricing_res->>'status')::integer <> 400 then
		raise exception 'Expected status 400 for missing connected account / zero total, got %', invalid_pricing_res;
	end if;
end $$;

set local role anon;
do $$
begin
	perform public.admit_group_site_domain_checkout('{}'::jsonb);
	raise exception 'anon should not be able to invoke admit_group_site_domain_checkout(jsonb)';
exception
	when insufficient_privilege then
		null;
end $$;

set local role authenticated;
do $$
begin
	perform public.admit_group_site_domain_checkout('{}'::jsonb);
	raise exception 'authenticated should not be able to invoke admit_group_site_domain_checkout(jsonb)';
exception
	when insufficient_privilege then
		null;
end $$;

rollback;
