begin;

-- 1. Confirm migration order, SECURITY DEFINER / search_path settings, and strict RPC ACL lockdown.
do $$
declare
	v_rpc_oid constant regprocedure := 'public.save_unified_profile_workspace(uuid, jsonb)'::regprocedure;
	v_claim_rpc_oid constant regprocedure := 'public.claim_road_id_code(text, uuid, text, text)'::regprocedure;
	v_unlink_rpc_oid constant regprocedure := 'public.unlink_road_id_code(text, uuid)'::regprocedure;
	v_enqueue_sms_oid constant regprocedure := 'public.enqueue_sms_outbox(uuid, uuid, uuid, text, public.sms_message_kind, text, text, uuid, jsonb)'::regprocedure;
	v_claim_sms_oid constant regprocedure := 'public.claim_sms_outbox(integer)'::regprocedure;
	v_ins_helper_oid constant regprocedure := 'public.can_insert_volunteer_managed_profile(uuid)'::regprocedure;
	v_upd_helper_oid constant regprocedure := 'public.can_update_volunteer_managed_profile(uuid)'::regprocedure;
	v_trig_fn_oid constant regprocedure := 'public.protect_profile_privileged_fields()'::regprocedure;
	v_prof_fmt_trig_oid constant regprocedure := 'public.validate_profile_field_formats()'::regprocedure;
	v_road_fmt_trig_oid constant regprocedure := 'public.validate_road_id_profile_formats()'::regprocedure;
	v_srv_fn regprocedure;
	v_public_execute boolean;
	v_fn_config text[];
	v_is_secdef boolean;
	v_tbl text;
	v_expected_migration_versions constant text[] := array[
		'20261121200000',
		'20261122000000',
		'20261124033000',
		'20261124035028',
		'20261124041500',
		'20261126000000',
		'20261130220000',
		'20261202060000',
		'20261202061000',
		'20261202072700',
		'20261202091600',
		'20261202091700'
	];
	v_applied_migration_versions text[];
	v_applied_migration_count bigint;
begin
	if to_regclass('supabase_migrations.schema_migrations') is not null then
		select array_agg(version order by version), count(*)
		into v_applied_migration_versions, v_applied_migration_count
		from supabase_migrations.schema_migrations
		where version = any(v_expected_migration_versions);

		if v_applied_migration_count <> cardinality(v_expected_migration_versions)
			or v_applied_migration_versions is distinct from v_expected_migration_versions then
			raise exception 'Expected required migration versions once and in order: %, got %',
				v_expected_migration_versions,
				v_applied_migration_versions;
		end if;
	end if;

	if to_regprocedure('public.can_insert_volunteer_managed_profile()') is not null then
		raise exception 'Unscoped zero-arg can_insert_volunteer_managed_profile() must not remain';
	end if;

	select proc.prosecdef, proc.proconfig
	into v_is_secdef, v_fn_config
	from pg_proc proc
	where proc.oid = v_rpc_oid;

	if not v_is_secdef or v_fn_config is null or not ('search_path=public, pg_temp' = any(v_fn_config)) then
		raise exception 'save_unified_profile_workspace must be SECURITY DEFINER with search_path=public, pg_temp';
	end if;

	select exists (
		select 1
		from pg_proc proc,
			aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
		where proc.oid = v_rpc_oid
			and acl.grantee = 0
			and acl.privilege_type = 'EXECUTE'
	)
	into v_public_execute;

	if v_public_execute then
		raise exception 'PUBLIC must not retain EXECUTE on save_unified_profile_workspace';
	end if;
	if has_function_privilege('anon', v_rpc_oid, 'EXECUTE') then
		raise exception 'anon must not have EXECUTE privilege on save_unified_profile_workspace';
	end if;
	if has_function_privilege('authenticated', v_rpc_oid, 'EXECUTE') then
		raise exception 'authenticated must not have EXECUTE privilege on save_unified_profile_workspace';
	end if;
	if not has_function_privilege('service_role', v_rpc_oid, 'EXECUTE') then
		raise exception 'service_role must have EXECUTE privilege on save_unified_profile_workspace';
	end if;

	if has_function_privilege('anon', v_ins_helper_oid, 'EXECUTE')
		or has_function_privilege('anon', v_upd_helper_oid, 'EXECUTE') then
		raise exception 'anon must not have EXECUTE privilege on volunteer profile helpers';
	end if;
	if not has_function_privilege('authenticated', v_ins_helper_oid, 'EXECUTE')
		or not has_function_privilege('authenticated', v_upd_helper_oid, 'EXECUTE') then
		raise exception 'authenticated must have EXECUTE privilege on volunteer profile helpers';
	end if;

	foreach v_srv_fn in array array[
		v_rpc_oid,
		v_claim_rpc_oid,
		v_unlink_rpc_oid,
		v_enqueue_sms_oid,
		v_claim_sms_oid
	] loop
		select exists (
			select 1
			from pg_proc proc,
				aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
			where proc.oid = v_srv_fn
				and acl.grantee = 0
				and acl.privilege_type = 'EXECUTE'
		)
		into v_public_execute;

		if v_public_execute then
			raise exception 'PUBLIC must not retain EXECUTE on %', v_srv_fn;
		end if;
		if has_function_privilege('anon', v_srv_fn, 'EXECUTE')
			or has_function_privilege('authenticated', v_srv_fn, 'EXECUTE')
			or not has_function_privilege('service_role', v_srv_fn, 'EXECUTE') then
			raise exception 'Service-role RPC % must deny anon/authenticated and allow service_role', v_srv_fn;
		end if;
	end loop;

	foreach v_srv_fn in array array[
		v_trig_fn_oid,
		v_prof_fmt_trig_oid,
		v_road_fmt_trig_oid
	] loop
		if has_function_privilege('anon', v_srv_fn, 'EXECUTE')
			or has_function_privilege('authenticated', v_srv_fn, 'EXECUTE')
			or has_function_privilege('service_role', v_srv_fn, 'EXECUTE') then
			raise exception 'Trigger function % must not be directly callable by client/service roles', v_srv_fn;
		end if;
	end loop;

	foreach v_tbl in array array[
		'public.sms_subscriptions',
		'public.sms_consent_events',
		'public.sms_outbox',
		'public.sms_threads',
		'public.sms_thread_members',
		'public.qr_codes'
	] loop
		if has_table_privilege('anon', v_tbl, 'INSERT, UPDATE, DELETE')
			or has_table_privilege('authenticated', v_tbl, 'INSERT, UPDATE, DELETE') then
			raise exception 'Direct anon/authenticated writes must be revoked on %', v_tbl;
		end if;
	end loop;

	if exists (
		select 1
		from pg_policies
		where schemaname = 'public'
			and tablename = 'sms_subscriptions'
			and cmd in ('INSERT', 'UPDATE', 'DELETE')
	) then
		raise exception 'Stale write RLS policies must not remain on public.sms_subscriptions';
	end if;
end $$;

-- Seed fixture users, profiles, Road ID records, volunteer event, group roles, and signups.
do $$
declare
	v_rider_id constant uuid := '00000000-0000-4000-8000-000000000901';
	v_other_id constant uuid := '00000000-0000-4000-8000-000000000902';
	v_admin_id constant uuid := '00000000-0000-4000-8000-000000000903';
	v_vol_host_id constant uuid := '00000000-0000-4000-8000-000000000904';
	v_vol_cohost_id constant uuid := '00000000-0000-4000-8000-000000000905';
	v_group_admin_id constant uuid := '00000000-0000-4000-8000-000000000906';
	v_group_member_id constant uuid := '00000000-0000-4000-8000-000000000907';
	v_signed_volunteer_id constant uuid := '00000000-0000-4000-8000-000000000908';
	v_no_profile_user_id constant uuid := '00000000-0000-4000-8000-000000000909';
	v_group_owner_id constant uuid := '00000000-0000-4000-8000-000000000910';
	v_other_event_host_id constant uuid := '00000000-0000-4000-8000-000000000912';

	v_group_id constant uuid := '00000000-0000-4000-8000-000000000911';
	v_event_id constant uuid := '00000000-0000-4000-8000-000000000921';
	v_other_event_id constant uuid := '00000000-0000-4000-8000-000000000922';
	v_opp_id constant uuid := '00000000-0000-4000-8000-000000000931';
begin
	insert into auth.users (id, email)
	values
		(v_rider_id, 'rider901@example.com'),
		(v_other_id, 'other902@example.com'),
		(v_admin_id, 'admin903@example.com'),
		(v_vol_host_id, 'volhost904@example.com'),
		(v_vol_cohost_id, 'volcohost905@example.com'),
		(v_group_admin_id, 'groupadmin906@example.com'),
		(v_group_member_id, 'groupmember907@example.com'),
		(v_signed_volunteer_id, 'volunteer908@example.com'),
		(v_no_profile_user_id, 'noprofile909@example.com'),
		(v_group_owner_id, 'groupowner910@example.com'),
		(v_other_event_host_id, 'otherhost912@example.com');

	delete from public.profiles where user_id = v_no_profile_user_id;

	update public.profiles
	set full_name = 'Original Rider',
		email = 'rider901@example.com',
		phone = '+14805550101',
		bio = 'Original bio',
		emergency_contact_name = 'Keep Contact',
		emergency_contact_phone = '+14805550111',
		metadata = '{"preserved_flag": true}'::jsonb
	where user_id = v_rider_id;

	update public.profiles
	set full_name = 'Other Rider',
		email = 'other902@example.com',
		phone = '+14805550202'
	where user_id = v_other_id;

	update public.profiles
	set full_name = 'Global Admin',
		email = 'admin903@example.com',
		admin = true
	where user_id = v_admin_id;

	update public.profiles
	set full_name = 'Signed Volunteer',
		email = 'volunteer908@example.com',
		phone = '+14805550808',
		bio = 'Volunteer private bio',
		avatar_url = 'https://example.supabase.co/storage/v1/object/public/storage/profiles/v/avatar.webp',
		metadata = '{"volunteer_pref":"keep"}'::jsonb
	where user_id = v_signed_volunteer_id;

	insert into public.road_id_profiles (user_id, full_name, phone, blood_type, allergies, medication)
	values
		(v_rider_id, 'Original Rider', '+14805550101', 'A+', 'Latex', 'Aspirin'),
		(v_other_id, 'Other Rider', '+14805550202', 'B+', 'None known', 'None known'),
		(v_signed_volunteer_id, 'Signed Volunteer', '+14805550808', 'O+', 'Bee stings', 'EpiPen');

	insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
	values
		(v_rider_id, 'Keep Contact', '+14805550111', 'Spouse'),
		(v_rider_id, 'Drop Contact', '+14805550122', 'Sibling'),
		(v_other_id, 'Other Contact', '+14805550299', 'Partner'),
		(v_signed_volunteer_id, 'Volunteer Contact', '+14805550899', 'Parent');

	insert into public.qr_codes (code, profile_id)
	values ('TESTBAND901', v_rider_id);

	insert into public.sms_subscriptions (
		user_id,
		phone_e164,
		status,
		ride_reminders,
		consent_version,
		consent_text,
		consent_source
	) values (
		v_other_id,
		'+16025559902',
		'active',
		true,
		'2026-09-23',
		'Consent text',
		'profile'
	);

	insert into public.groups (id, name, slug, microsite_slug, city, state_region)
	values (v_group_id, 'Safety Test Club', 'safety-test-club-911', 'safety-test-club-911', 'Tempe', 'AZ');

	insert into public.group_members (group_id, user_id, role)
	values
		(v_group_id, v_group_owner_id, 'owner'),
		(v_group_id, v_group_admin_id, 'admin'),
		(v_group_id, v_group_member_id, 'member');

	insert into public.volunteer_events (
		id, host_user_id, created_by_user_id, host_group_id, title, slug, status, event_start, event_end
	) values
		(
			v_event_id,
			v_vol_host_id,
			v_vol_host_id,
			v_group_id,
			'Bike Valet Shift',
			'bike-valet-shift-921',
			'published',
			now() + interval '1 day',
			now() + interval '2 days'
		),
		(
			v_other_event_id,
			v_other_event_host_id,
			v_other_event_host_id,
			null,
			'Unrelated Shift',
			'unrelated-shift-922',
			'published',
			now() + interval '3 days',
			now() + interval '4 days'
		);

	insert into public.volunteer_event_hosts (event_id, user_id)
	values (v_event_id, v_vol_cohost_id);

	insert into public.volunteer_opportunities (id, event_id, title)
	values (v_opp_id, v_event_id, 'Check-in Crew');

	insert into public.volunteer_signups (
		event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email
	) values (
		v_event_id, v_opp_id, v_signed_volunteer_id, 'Signed Volunteer', 'volunteer908@example.com'
	);
end $$;

-- 2. Verify anon & authenticated roles cannot call save_unified_profile_workspace directly,
--    and anon cannot write directly to any profile, safety, QR, or SMS table.
set local role anon;
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claim.sub', '', true);

do $$
declare
	v_rpc_stmt text;
begin
	foreach v_rpc_stmt in array array[
		'select public.save_unified_profile_workspace(''00000000-0000-4000-8000-000000000901'', ''{"profile":{"full_name":"Anon Bypass"}}''::jsonb)',
		'select * from public.claim_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'', null, null)',
		'select public.unlink_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'')',
		'select * from public.enqueue_sms_outbox(null, null, ''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''system'', ''Body'', ''anon-rpc-dedupe'')',
		'select * from public.claim_sms_outbox(5)'
	] loop
		begin
			execute v_rpc_stmt;
			raise exception 'anon should be denied EXECUTE: %', v_rpc_stmt;
		exception
			when insufficient_privilege then null;
		end;
	end loop;
end $$;

do $$
declare
	v_stmt text;
begin
	foreach v_stmt in array array[
		'update public.profiles set full_name = ''Anon'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'insert into public.road_id_profiles (user_id, full_name) values (''00000000-0000-4000-8000-000000000901'', ''Anon'')',
		'insert into public.emergency_contacts (profile_id, contact_name, contact_phone) values (''00000000-0000-4000-8000-000000000901'', ''Anon'', ''+14805550199'')',
		'insert into public.qr_codes (code, profile_id) values (''ANON901'', ''00000000-0000-4000-8000-000000000901'')',
		'insert into public.sms_subscriptions (user_id, phone_e164, status) values (''00000000-0000-4000-8000-000000000901'', ''+14805550199'', ''paused'')',
		'insert into public.sms_consent_events (phone_e164, event_type, status) values (''+14805550199'', ''web_opt_in'', ''active'')',
		'insert into public.sms_outbox (phone_e164, kind, body, dedupe_key) values (''+14805550199'', ''opt_in'', ''Body'', ''anon-dedupe'')',
		'insert into public.sms_threads (phone_e164, context_key) values (''+14805550199'', ''general'')'
	] loop
		begin
			execute v_stmt;
			raise exception 'Expected anon write to fail with 42501: %', v_stmt;
		exception
			when insufficient_privilege then null;
		end;
	end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000901', true);

do $$
declare
	v_rpc_stmt text;
begin
	foreach v_rpc_stmt in array array[
		'select public.save_unified_profile_workspace(''00000000-0000-4000-8000-000000000901'', ''{"profile":{"full_name":"Authenticated Direct Bypass","phone":"unvalidated-phone"}}''::jsonb)',
		'select * from public.claim_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'', ''Auth Bypass'', ''+14805550101'')',
		'select public.unlink_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'')',
		'select * from public.enqueue_sms_outbox(null, null, ''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''system'', ''Body'', ''auth-rpc-dedupe'')',
		'select * from public.claim_sms_outbox(5)'
	] loop
		begin
			execute v_rpc_stmt;
			raise exception 'authenticated should be denied EXECUTE: %', v_rpc_stmt;
		exception
			when insufficient_privilege then null;
		end;
	end loop;
end $$;

-- 3. Verify RLS ownership, volunteer-role profile checks, and denied writes under `authenticated`.
do $$
declare
	v_rider_id constant uuid := '00000000-0000-4000-8000-000000000901';
	v_other_id constant uuid := '00000000-0000-4000-8000-000000000902';
	v_admin_id constant uuid := '00000000-0000-4000-8000-000000000903';
	v_vol_host_id constant uuid := '00000000-0000-4000-8000-000000000904';
	v_vol_cohost_id constant uuid := '00000000-0000-4000-8000-000000000905';
	v_group_admin_id constant uuid := '00000000-0000-4000-8000-000000000906';
	v_group_member_id constant uuid := '00000000-0000-4000-8000-000000000907';
	v_signed_volunteer_id constant uuid := '00000000-0000-4000-8000-000000000908';
	v_no_profile_user_id constant uuid := '00000000-0000-4000-8000-000000000909';
	v_group_owner_id constant uuid := '00000000-0000-4000-8000-000000000910';
	v_other_event_host_id constant uuid := '00000000-0000-4000-8000-000000000912';
	v_denied_stmt text;
	v_rows integer;
begin
	-- 3a. Rider can update own mutable profile/Road ID/contact rows without policy recursion,
	--     cannot escalate admin/email, and cannot write another user's rows or sms_subscriptions.
	perform set_config('request.jwt.claim.sub', v_rider_id::text, true);

	update public.profiles
	set bio = 'Self RLS bio check'
	where user_id = v_rider_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Rider should be able to update own profile row under RLS';
	end if;

	-- Revert bio back to 'Original bio' for later snapshot assertions
	update public.profiles set bio = 'Original bio' where user_id = v_rider_id;

	begin
		execute 'update public.profiles set admin = true where user_id = $1' using v_rider_id;
		raise exception 'Authenticated rider must not be able to update profiles.admin';
	exception
		when insufficient_privilege then null;
	end;

	begin
		execute 'update public.profiles set email = $1 where user_id = $2'
			using 'spoof@example.com', v_rider_id;
		raise exception 'Authenticated rider must not be able to update profiles.email';
	exception
		when insufficient_privilege then null;
	end;

	update public.profiles
	set full_name = 'Cross-User Tamper'
	where user_id = v_other_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Rider must not be able to update another user profile';
	end if;

	update public.road_id_profiles
	set allergies = 'Tampered'
	where user_id = v_other_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Rider must not be able to update another user road_id_profiles row';
	end if;

	delete from public.emergency_contacts where profile_id = v_other_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Rider must not be able to delete another user emergency_contacts';
	end if;

	foreach v_denied_stmt in array array[
		'insert into public.sms_subscriptions (user_id, phone_e164, status) values (''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''active'')',
		'update public.sms_subscriptions set status = ''paused'' where user_id = ''00000000-0000-4000-8000-000000000902''',
		'delete from public.sms_subscriptions where user_id = ''00000000-0000-4000-8000-000000000902''',
		'insert into public.sms_consent_events (user_id, phone_e164, event_type, status) values (''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''web_opt_in'', ''active'')',
		'insert into public.sms_outbox (user_id, phone_e164, kind, body, dedupe_key) values (''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''opt_in'', ''Body'', ''auth-dedupe'')',
		'insert into public.sms_threads (user_id, phone_e164, context_key) values (''00000000-0000-4000-8000-000000000901'', ''+14805550101'', ''general'')',
		'insert into public.qr_codes (code, profile_id) values (''AUTHBYPASS901'', ''00000000-0000-4000-8000-000000000901'')',
		'delete from public.qr_codes where code = ''TESTBAND901'''
	] loop
		begin
			execute v_denied_stmt;
			raise exception 'Direct authenticated write must be denied: %', v_denied_stmt;
		exception
			when insufficient_privilege then null;
		end;
	end loop;

	-- 3b. Volunteer event host, invited co-host, and host-group admin CAN update mutable contact fields
	--     on a signed-up volunteer's profile, CANNOT update an unrelated rider's profile, and CANNOT
	--     insert a profile row for an unrelated user_id who has not signed up on their event.
	perform set_config('request.jwt.claim.sub', v_vol_host_id::text, true);

	update public.profiles
	set emergency_contact_name = 'Host Added Contact',
		emergency_contact_phone = '+14805550811'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Volunteer event host should be able to update signed-up volunteer profile';
	end if;

	update public.profiles
	set full_name = 'Unrelated Tamper By Host'
	where user_id = v_other_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Volunteer event host must not update a profile not signed up on their event';
	end if;

	begin
		insert into public.profiles (user_id, full_name, phone)
		values (v_no_profile_user_id, 'Injected Unrelated Profile', '+14805550909');
		raise exception 'Volunteer event host must not insert a profile for an unrelated user_id';
	exception
		when insufficient_privilege then null;
	end;

	-- Once v_no_profile_user_id is signed up on the host's event, the volunteer manager CAN insert their missing profile
	reset role;
	insert into public.volunteer_signups (
		event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email
	) values (
		'00000000-0000-4000-8000-000000000921',
		'00000000-0000-4000-8000-000000000931',
		v_no_profile_user_id,
		'No Profile Volunteer',
		'noprofile909@example.com'
	);
	set local role authenticated;
	perform set_config('request.jwt.claim.role', 'authenticated', true);
	perform set_config('request.jwt.claim.sub', v_vol_host_id::text, true);

	insert into public.profiles (user_id, full_name, phone)
	values (v_no_profile_user_id, 'Managed Signed Volunteer', '+14805550909');
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Volunteer event host should be able to insert missing profile for signed-up volunteer';
	end if;

	-- Invited volunteer co-host can also update signed-up volunteer mutable details
	perform set_config('request.jwt.claim.sub', v_vol_cohost_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Cohost Updated Contact'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Invited volunteer event co-host should update signed-up volunteer profile';
	end if;

	-- Host-group owner can also update signed-up volunteer contact details
	perform set_config('request.jwt.claim.sub', v_group_owner_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Group Owner Updated Contact'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Host group owner should update signed-up volunteer profile';
	end if;

	-- Host-group admin can also update signed-up volunteer mutable details
	perform set_config('request.jwt.claim.sub', v_group_admin_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Group Admin Updated Contact'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Host group admin should update signed-up volunteer profile';
	end if;

	-- Global site admin (via can_manage_volunteer_event) can update signed-up volunteer contact details
	perform set_config('request.jwt.claim.sub', v_admin_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Site Admin Updated Contact'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Site admin should update signed-up volunteer contact fields';
	end if;

	-- Plain group member (non-owner/non-admin) CANNOT update signed-up volunteer profile
	perform set_config('request.jwt.claim.sub', v_group_member_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Unauthorized Member Edit'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Non-manager group member must not update signed-up volunteer profile';
	end if;

	-- Host of a DIFFERENT volunteer event where the rider did NOT sign up CANNOT update their profile
	perform set_config('request.jwt.claim.sub', v_other_event_host_id::text, true);
	update public.profiles
	set emergency_contact_name = 'Unrelated Event Host Edit'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Host of an unrelated volunteer event must not update volunteer profile';
	end if;

	-- Volunteer event host CANNOT escalate admin/email, CANNOT modify non-contact profile fields
	-- (bio, avatar_url, metadata), CANNOT delete the volunteer's profile row, and CANNOT modify
	-- the signed-up volunteer's road_id_profiles or emergency_contacts rows.
	perform set_config('request.jwt.claim.sub', v_vol_host_id::text, true);
	begin
		execute 'update public.profiles set admin = true where user_id = $1' using v_signed_volunteer_id;
		raise exception 'Volunteer event host must not escalate profiles.admin';
	exception
		when insufficient_privilege then null;
	end;

	begin
		update public.profiles
		set bio = 'Host overwrote volunteer bio'
		where user_id = v_signed_volunteer_id;
		raise exception 'Volunteer event host must not overwrite volunteer bio';
	exception
		when insufficient_privilege then null;
	end;

	begin
		update public.profiles
		set avatar_url = 'https://evil.example/avatar.png'
		where user_id = v_signed_volunteer_id;
		raise exception 'Volunteer event host must not overwrite volunteer avatar_url';
	exception
		when insufficient_privilege then null;
	end;

	begin
		update public.profiles
		set metadata = '{"tampered":true}'::jsonb
		where user_id = v_signed_volunteer_id;
		raise exception 'Volunteer event host must not overwrite volunteer metadata';
	exception
		when insufficient_privilege then null;
	end;

	delete from public.profiles where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Volunteer event host must not delete signed-up volunteer profile';
	end if;

	update public.road_id_profiles
	set allergies = 'Host Tamper'
	where user_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Volunteer event host must not update signed-up volunteer road_id_profiles';
	end if;

	delete from public.emergency_contacts where profile_id = v_signed_volunteer_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 0 then
		raise exception 'Volunteer event host must not delete signed-up volunteer emergency_contacts';
	end if;
end $$;

-- 3c. Defense-in-depth: even if invoked by a role with EXECUTE, an authenticated JWT role claim is rejected (42501).
reset role;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000901', true);
do $$
declare
	v_guard_stmt text;
begin
	foreach v_guard_stmt in array array[
		'select public.save_unified_profile_workspace(''00000000-0000-4000-8000-000000000901'', ''{"profile":{"full_name":"Role Guard Check"}}''::jsonb)',
		'select * from public.claim_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'', null, null)',
		'select public.unlink_road_id_code(''TESTBAND901'', ''00000000-0000-4000-8000-000000000901'')'
	] loop
		begin
			execute v_guard_stmt;
			raise exception 'Expected authenticated JWT claim role to be rejected inside RPC body: %', v_guard_stmt;
		exception
			when insufficient_privilege then null;
		end;
	end loop;
end $$;

-- 4. Switch to trusted service_role to verify PostgreSQL RPC validation, normalization,
--    denied invalid payloads, coordinated commit, and mid-RPC transaction rollback.
reset role;
set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claim.sub', '', true);

do $$
declare
	v_rider_id constant uuid := '00000000-0000-4000-8000-000000000901';
	v_contact_keep_id bigint;
	v_contact_drop_id bigint;
	v_result jsonb;
	v_bad_payload jsonb;
begin
	select id into v_contact_keep_id
	from public.emergency_contacts
	where profile_id = v_rider_id and contact_name = 'Keep Contact';

	select id into v_contact_drop_id
	from public.emergency_contacts
	where profile_id = v_rider_id and contact_name = 'Drop Contact';

	-- 4a. Verify PostgreSQL rejects invalid inputs (22023) with zero writes:
	--     malformed profile phone, non-http avatar_url, injected/malformed recommendation_context,
	--     invalid blood_type, partial emergency contact, >10 contacts, and invalid SMS payloads.
	foreach v_bad_payload in array array[
		'{"unexpected_top_key":true}'::jsonb,
		'{"profile":{"admin":true}}'::jsonb,
		'{"profile":{"email":"spoof@example.com"}}'::jsonb,
		'{"profile":{"metadata":{"injected":true}}}'::jsonb,
		'{"profile":{"has_phone_input":true,"phone":"not-a-phone"}}'::jsonb,
		'{"profile":{"has_phone_input":true,"phone":"555-0100"}}'::jsonb,
		'{"profile":{"avatar_url":"javascript:alert(1)"}}'::jsonb,
		'{"profile":{"recommendation_context":"not-an-object"}}'::jsonb,
		'{"profile":{"recommendation_context":{"injected_key":true}}}'::jsonb,
		'{"profile":{"recommendation_context":{"location":"Tempe","home_location":{"label":"Tempe","latitude":95,"longitude":-111.9}}}}'::jsonb,
		'{"profile":{"recommendation_context":{"interests":"not-an-array"}}}'::jsonb,
		'{"profile":{"recommendation_context":{"recommendation_focus":["hacked"]}}}'::jsonb,
		'{"safety":{"unexpected_safety_key":true}}'::jsonb,
		'{"safety":{"has_medical_fields":true,"blood_type":"Z+"}}'::jsonb,
		'{"safety":{"has_emergency_phone":true,"emergency_phone":"123"}}'::jsonb,
		'{"safety":{"has_emergency_phone":true,"emergency_phone":"4805550101<script>"}}'::jsonb,
		'{"safety":{"effective_phone":"+04805550101"}}'::jsonb,
		'{"safety":{"has_medical_fields":true,"blood_type":123}}'::jsonb,
		'{"safety":{"has_contacts_list":true,"emergency_contacts":[{"contact_name":"Only Name","contact_phone":""}]}}'::jsonb,
		'{"safety":{"has_contacts_list":true,"emergency_contacts":[{"contact_name":"Name","contact_phone":"4805550133<script>"}]}}'::jsonb,
		'{"safety":{"has_contacts_list":true,"emergency_contacts":[{"contact_name":["bad"],"contact_phone":"+14805550133"}]}}'::jsonb,
		'{"safety":{"has_contacts_list":true,"emergency_contacts":[{"contact_name":"Name","contact_phone":"+14805550133","extra":true}]}}'::jsonb,
		'{"sms":{"unexpected_sms_key":true}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"12345","active_requested":false}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"+16025559901","active_requested":false,"welcome_segments":1.5}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"+16025559901","active_requested":false,"welcome_segments":11}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"+16025559901","active_requested":true,"categories":{"ride_reminders":false}}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"+16025559901","active_requested":true,"categories":{"ride_reminders":true,"extra_cat":true}}}'::jsonb,
		'{"sms":{"is_explicit_profile_phone_clear":false,"phone_for_subscription":"+16025559901","active_requested":false,"consent_source":"spoofed-source"}}'::jsonb
	] loop
		begin
			perform public.save_unified_profile_workspace(v_rider_id, v_bad_payload);
			raise exception 'Expected invalid payload to fail with 22023: %', v_bad_payload;
		exception
			when invalid_parameter_value then null;
		end;
	end loop;

	if (select full_name from public.profiles where user_id = v_rider_id) <> 'Original Rider'
		or (select phone from public.profiles where user_id = v_rider_id) <> '+14805550101' then
		raise exception 'Rejected payloads must leave existing profile untouched';
	end if;

	-- 4b. Service-role coordinated happy-path save normalizes raw phone numbers, medication tokens,
	--     and recommendation_context (case-insensitive interest dedup, focus casing) and updates
	--     SMS, consent event, welcome outbox, thread + admin member, road_id_profiles,
	--     emergency_contacts, and profiles atomically.
	v_result := public.save_unified_profile_workspace(
		v_rider_id,
		jsonb_build_object(
			'profile', jsonb_build_object(
				'full_name', '  Maya Chen  ',
				'avatar_url', 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u/a.webp',
				'bio', 'Updated commuter bio',
				'has_phone_input', true,
				'phone', '(480) 555-0101',
				'recommendation_context', jsonb_build_object(
					'location', '  Tempe, AZ  ',
					'home_location', jsonb_build_object(
						'label', 'Tempe, AZ',
						'latitude', 33.4255,
						'longitude', -111.94
					),
					'interests', jsonb_build_array('Road riding', 'road riding', '  Night loops  ', ''),
					'recommendation_focus', jsonb_build_array('RIDES', 'volunteer', 'rides')
				)
			),
			'safety', jsonb_build_object(
				'effective_name', 'Maya Chen',
				'effective_phone', '(480) 555-0101',
				'allow_blank_identity', true,
				'has_emergency_name', true,
				'emergency_full_name', 'Maya L. Chen',
				'has_emergency_phone', true,
				'emergency_phone', '(480) 555-0101',
				'has_medical_fields', true,
				'blood_type', 'O-',
				'allergies', 'None known',
				'medication', 'asprin,  Albuterol ',
				'has_contacts_list', true,
				'emergency_contacts', jsonb_build_array(
					jsonb_build_object(
						'id', v_contact_keep_id,
						'contact_name', 'Jordan Chen',
						'contact_phone', '(480) 555-0133',
						'contact_relationship', 'Partner'
					),
					jsonb_build_object(
						'id', null,
						'contact_name', 'Taylor Diaz',
						'contact_phone', '1-480-555-0144',
						'contact_relationship', 'Friend'
					)
				)
			),
			'sms', jsonb_build_object(
				'is_explicit_profile_phone_clear', false,
				'phone_for_subscription', '(602) 555-9901',
				'active_requested', true,
				'consent_source', 'profile',
				'source_provided', true,
				'consent_version', '2026-09-23',
				'consent_text', 'Consent text',
				'welcome_body', '3FP: You are subscribed to selected updates. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.',
				'welcome_segments', 1,
				'categories', jsonb_build_object(
					'ride_reminders', true,
					'volunteer_reminders', false,
					'admin_messages', true,
					'bike_valet_messages', false
				)
			)
		)
	);

	if (v_result -> 'profile' ->> 'full_name') <> 'Maya Chen'
		or (v_result -> 'profile' ->> 'phone') <> '+14805550101'
		or (v_result -> 'profile' ->> 'email') <> 'rider901@example.com'
		or ((v_result -> 'profile' ->> 'admin')::boolean) is not false
		or ((v_result -> 'profile' -> 'metadata' ->> 'preserved_flag')::boolean) is not true
		or (v_result -> 'profile' -> 'metadata' -> 'recommendation_context' ->> 'location') <> 'Tempe, AZ'
		or (v_result -> 'profile' -> 'metadata' -> 'recommendation_context' -> 'interests') <> '["Road riding", "Night loops"]'::jsonb
		or (v_result -> 'profile' -> 'metadata' -> 'recommendation_context' -> 'recommendation_focus') <> '["rides", "volunteer"]'::jsonb
		or (v_result -> 'road_id_profile' ->> 'full_name') <> 'Maya L. Chen'
		or (v_result -> 'road_id_profile' ->> 'phone') <> '+14805550101'
		or (v_result -> 'road_id_profile' ->> 'blood_type') <> 'O-'
		or (v_result -> 'road_id_profile' ->> 'medication') <> 'Aspirin, Albuterol'
		or jsonb_array_length(v_result -> 'emergency_contacts') <> 2
		or (v_result -> 'emergency_contacts' -> 0 ->> 'contact_phone') <> '+14805550133'
		or (v_result -> 'emergency_contacts' -> 1 ->> 'contact_phone') <> '+14805550144'
		or (v_result -> 'sms_subscription' ->> 'phone_e164') <> '+16025559901'
		or (v_result ->> 'welcome_queued')::boolean is not true then
		raise exception 'Unexpected atomic save result: %', v_result;
	end if;

	if exists (select 1 from public.emergency_contacts where id = v_contact_drop_id) then
		raise exception 'Removed emergency contact should have been deleted';
	end if;

	-- 4c. Intentional blank responder overrides ("") and clear_emergency_* (NULL) persist accurately
	--     while omitting profile fields preserves existing full_name/bio/avatar_url.
	v_result := public.save_unified_profile_workspace(
		v_rider_id,
		jsonb_build_object(
			'safety', jsonb_build_object(
				'effective_name', 'Maya Chen',
				'effective_phone', '+14805550101',
				'has_emergency_name', true,
				'emergency_full_name', '   ',
				'clear_emergency_phone', true
			)
		)
	);
	if (v_result -> 'profile' ->> 'full_name') <> 'Maya Chen'
		or (v_result -> 'profile' ->> 'bio') <> 'Updated commuter bio'
		or (v_result -> 'road_id_profile' ->> 'full_name') <> ''
		or (v_result -> 'road_id_profile' -> 'phone') <> 'null'::jsonb then
		raise exception 'Expected blank emergency name ("") + cleared emergency phone (null) + preserved profile fields: %', v_result;
	end if;

	-- Subsequent save without responder identity flags preserves "" on full_name and NULL on phone
	v_result := public.save_unified_profile_workspace(
		v_rider_id,
		jsonb_build_object(
			'profile', jsonb_build_object('full_name', 'Maya Chen')
		)
	);
	if (v_result -> 'road_id_profile' ->> 'full_name') <> ''
		or (v_result -> 'road_id_profile' -> 'phone') <> 'null'::jsonb then
		raise exception 'Expected omitted safety flags to preserve "" name override and NULL phone: %', v_result;
	end if;

	-- Restore Maya L. Chen & +14805550101 for section 5 rollback baseline
	perform public.save_unified_profile_workspace(
		v_rider_id,
		jsonb_build_object(
			'safety', jsonb_build_object(
				'has_emergency_name', true,
				'emergency_full_name', 'Maya L. Chen',
				'has_emergency_phone', true,
				'emergency_phone', '+14805550101'
			)
		)
	);
end $$;

-- 5. Mid-RPC failure on a later table write (public.profiles) rolls back earlier SMS,
--    consent event, road_id_profiles, and emergency_contacts mutations in the same call.
reset role;
create function pg_temp.fail_profile_write_in_atomic_suite()
returns trigger
language plpgsql
as $fn$
begin
	raise exception 'simulated_mid_save_profile_failure';
end;
$fn$;
create trigger trg_fail_profile_write_atomic
	before update on public.profiles
	for each row execute function pg_temp.fail_profile_write_in_atomic_suite();

set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);

do $$
declare
	v_rider_id constant uuid := '00000000-0000-4000-8000-000000000901';
begin
	begin
		perform public.save_unified_profile_workspace(
			v_rider_id,
			jsonb_build_object(
				'profile', jsonb_build_object(
					'full_name', 'Should Roll Back',
					'has_phone_input', true,
					'phone', '+14805550177'
				),
				'safety', jsonb_build_object(
					'effective_name', 'Should Roll Back',
					'effective_phone', '+14805550177',
					'allow_blank_identity', true,
					'has_medical_fields', true,
					'blood_type', 'AB+',
					'allergies', 'Peanuts',
					'medication', 'Insulin',
					'has_contacts_list', true,
					'emergency_contacts', '[]'::jsonb
				),
				'sms', jsonb_build_object(
					'is_explicit_profile_phone_clear', true,
					'phone_for_subscription', '',
					'active_requested', false,
					'consent_source', 'profile',
					'source_provided', true,
					'categories', jsonb_build_object(
						'ride_reminders', false,
						'volunteer_reminders', false,
						'admin_messages', false,
						'bike_valet_messages', false
					)
				)
			)
		);
		raise exception 'Expected mid-save profile trigger failure';
	exception
		when others then
			if sqlerrm not like '%simulated_mid_save_profile_failure%' then
				raise;
			end if;
	end;

	if not exists (
		select 1
		from public.sms_subscriptions
		where user_id = v_rider_id
			and phone_e164 = '+16025559901'
			and status = 'active'
	) then
		raise exception 'SMS subscription should have rolled back to active +16025559901 after profile write failure';
	end if;

	if (select count(*) from public.emergency_contacts where profile_id = v_rider_id) <> 2 then
		raise exception 'Emergency contacts should have rolled back to 2 rows after profile write failure';
	end if;

	if (select blood_type from public.road_id_profiles where user_id = v_rider_id) <> 'O-' then
		raise exception 'road_id_profiles.blood_type should have rolled back to O- after profile write failure';
	end if;

	if (select full_name from public.profiles where user_id = v_rider_id) <> 'Maya Chen' then
		raise exception 'profiles.full_name should have remained Maya Chen after profile write failure';
	end if;
end $$;

reset role;
drop trigger trg_fail_profile_write_atomic on public.profiles;
drop function pg_temp.fail_profile_write_in_atomic_suite();

-- 6. Validate all remaining service_role RPCs (`claim_road_id_code`, `unlink_road_id_code`,
--    `enqueue_sms_outbox`) and PostgreSQL table CHECK constraints on direct service_role writes.
insert into public.qr_codes (code, profile_id) values ('SEEDBAND904', null);

set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);

do $$
declare
	v_rider_id constant uuid := '00000000-0000-4000-8000-000000000901';
	v_other_id constant uuid := '00000000-0000-4000-8000-000000000902';
	v_seed_user_id constant uuid := '00000000-0000-4000-8000-000000000904';
	v_missing_user_id constant uuid := '00000000-0000-4000-8000-000000009999';
	v_claim_res record;
	v_enq_res record;
	v_bad_sql text;
	v_i integer;
begin
	-- 6a. claim_road_id_code rejects missing auth.users ID, bad code format, >200 seed_full_name,
	--     and malformed/scripted seed_phone as 'invalid' with zero writes.
	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_missing_user_id, 'Ghost', '+14805550199');
	if v_claim_res.status <> 'invalid' then
		raise exception 'Expected missing auth.users claimant to return invalid, got %', v_claim_res.status;
	end if;

	select * into v_claim_res from public.claim_road_id_code('bad code!', v_seed_user_id, 'Host', '+14805550199');
	if v_claim_res.status <> 'invalid' then
		raise exception 'Expected malformed target_code to return invalid, got %', v_claim_res.status;
	end if;

	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_seed_user_id, repeat('N', 201), '+14805550199');
	if v_claim_res.status <> 'invalid' then
		raise exception 'Expected oversized seed_full_name to return invalid, got %', v_claim_res.status;
	end if;

	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_seed_user_id, 'Host', '4805550199<script>');
	if v_claim_res.status <> 'invalid' then
		raise exception 'Expected scripted seed_phone to return invalid, got %', v_claim_res.status;
	end if;

	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_seed_user_id, 'Host', '+04805550199');
	if v_claim_res.status <> 'invalid' then
		raise exception 'Expected invalid E.164 seed_phone to return invalid, got %', v_claim_res.status;
	end if;

	if exists (select 1 from public.road_id_profiles where user_id = v_seed_user_id)
		or (select profile_id from public.qr_codes where code = 'SEEDBAND904') is not null then
		raise exception 'Rejected claim_road_id_code inputs must not mutate road_id_profiles or qr_codes';
	end if;

	-- Valid claim normalizes seed_phone to E.164, claims QR code, and blocks cross-user conflict/unlink
	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_seed_user_id, '  Host Rider  ', '(480) 555-0188');
	if v_claim_res.status <> 'claimed'
		or (select phone from public.road_id_profiles where user_id = v_seed_user_id) <> '+14805550188'
		or (select full_name from public.road_id_profiles where user_id = v_seed_user_id) <> 'Host Rider' then
		raise exception 'Expected claim_road_id_code to normalize seed_phone and seed road_id_profiles';
	end if;

	-- Re-claiming when road_id_profiles has intentional blank override ("") preserves "" while filling NULL
	update public.road_id_profiles
	set full_name = '', phone = null
	where user_id = v_seed_user_id;
	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_seed_user_id, 'Should Not Overwrite Blank', '(480) 555-0188');
	if v_claim_res.status <> 'already_owned'
		or (select full_name from public.road_id_profiles where user_id = v_seed_user_id) <> ''
		or (select phone from public.road_id_profiles where user_id = v_seed_user_id) <> '+14805550188' then
		raise exception 'Expected claim_road_id_code to preserve blank full_name ("") while populating NULL phone';
	end if;

	select * into v_claim_res from public.claim_road_id_code('SEEDBAND904', v_other_id, null, null);
	if v_claim_res.status <> 'conflict' then
		raise exception 'Expected cross-user claim_road_id_code to return conflict, got %', v_claim_res.status;
	end if;

	if public.unlink_road_id_code('SEEDBAND904', v_other_id) is not false
		or public.unlink_road_id_code('bad code!', v_seed_user_id) is not false then
		raise exception 'unlink_road_id_code must return false for non-owner or malformed code';
	end if;

	if public.unlink_road_id_code('SEEDBAND904', v_seed_user_id) is not true then
		raise exception 'unlink_road_id_code must return true for actual code owner';
	end if;

	-- 6b. enqueue_sms_outbox enforces sms_outbox phone/body CHECK constraints and 12/24h daily limit
	begin
		perform * from public.enqueue_sms_outbox(null, null, v_rider_id, 'not-e164', 'system', 'Valid body', 'bad-phone-outbox');
		raise exception 'enqueue_sms_outbox must reject non-E.164 phone';
	exception
		when check_violation then null;
	end;

	begin
		perform * from public.enqueue_sms_outbox(null, null, v_rider_id, '+16025559955', 'system', '', 'empty-body-outbox');
		raise exception 'enqueue_sms_outbox must reject empty body';
	exception
		when check_violation then null;
	end;

	for v_i in 1..12 loop
		select * into v_enq_res from public.enqueue_sms_outbox(
			null, null, v_rider_id, '+16025559955', 'ride_reminder', 'Reminder #' || v_i::text, 'cap-dedupe-' || v_i::text
		);
		if v_enq_res.id is null or v_enq_res.status <> 'queued' then
			raise exception 'Expected outbox message % <= 12 to queue, got %', v_i, v_enq_res.status;
		end if;
	end loop;

	begin
		perform * from public.enqueue_sms_outbox(
			null, null, v_rider_id, '+16025559955', 'ride_reminder', 'Reminder #13', 'cap-dedupe-13'
		);
		raise exception 'Expected 13th non-compliance SMS within 24h to raise sms_daily_limit';
	exception
		when raise_exception then
			if sqlerrm <> 'sms_daily_limit' then
				raise;
			end if;
	end;

	-- 6c. Direct service_role table writes are bounded by PostgreSQL CHECK constraints (23514)
	foreach v_bad_sql in array array[
		'update public.profiles set avatar_url = ''javascript:alert(1)'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.profiles set phone = ''not-a-phone'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.profiles set emergency_contact_phone = ''123'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.road_id_profiles set blood_type = ''ZZ+'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.road_id_profiles set phone = ''4805550101<script>'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.road_id_profiles set allergies = repeat(''a'', 2001) where user_id = ''00000000-0000-4000-8000-000000000901''',
		'insert into public.emergency_contacts (profile_id, contact_name, contact_phone) values (''00000000-0000-4000-8000-000000000901'', ''   '', ''+14805550199'')',
		'insert into public.emergency_contacts (profile_id, contact_name, contact_phone) values (''00000000-0000-4000-8000-000000000901'', ''Valid Name'', ''4805550199<script>'')',
		'update public.sms_subscriptions set consent_source = ''spoofed-source'' where user_id = ''00000000-0000-4000-8000-000000000901''',
		'update public.sms_subscriptions set ride_reminders = false, volunteer_reminders = false, admin_messages = false, bike_valet_messages = false where user_id = ''00000000-0000-4000-8000-000000000901''',
		'insert into public.sms_consent_events (user_id, phone_e164, event_type, status, source) values (''00000000-0000-4000-8000-000000000901'', ''+16025559901'', ''web_opt_in'', ''active'', ''spoofed-source'')',
		'insert into public.sms_consent_events (user_id, phone_e164, event_type, status, source) values (''00000000-0000-4000-8000-000000000901'', ''bad-phone'', ''web_opt_in'', ''active'', ''profile'')'
	] loop
		begin
			execute v_bad_sql;
			raise exception 'Expected service_role CHECK constraint rejection (23514) for: %', v_bad_sql;
		exception
			when check_violation then null;
		end;
	end loop;
end $$;

-- 7. Legacy nonconforming emergency_contact_phone / phone values do NOT block unrelated profile
--    updates (authenticated avatar_url / bio writes, volunteer-host full_name updates, or
--    service_role save_unified_profile_workspace when has_contacts_list = false), while still
--    rejecting any newly inserted or changed invalid emergency_contact_phone (23514).
reset role;
alter table public.profiles disable trigger validate_profile_field_formats;
insert into auth.users (id, email)
values
	('00000000-0000-4000-8000-000000000991', 'legacy991@example.com'),
	('00000000-0000-4000-8000-000000000992', 'legacy992@example.com');
delete from public.profiles where user_id = '00000000-0000-4000-8000-000000000992';
update public.profiles
set full_name = 'Legacy Phone Rider',
	email = 'legacy991@example.com',
	phone = '555-legacy-ext',
	bio = 'Legacy initial bio',
	emergency_contact_name = 'Front Desk',
	emergency_contact_phone = 'ext 404 / call desk'
where user_id = '00000000-0000-4000-8000-000000000991';
alter table public.profiles enable trigger validate_profile_field_formats;

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000991', true);

do $$
declare
	v_legacy_id constant uuid := '00000000-0000-4000-8000-000000000991';
	v_new_id constant uuid := '00000000-0000-4000-8000-000000000992';
	v_rows integer;
begin
	-- 7a. Authenticated owner updating avatar_url and bio (profileAvatar.js / upsertOwnProfileRow)
	--     succeeds even though emergency_contact_phone holds a legacy nonconforming string.
	update public.profiles
	set avatar_url = 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u991/avatar.webp',
		bio = 'Authenticated bio & avatar update with legacy emergency phone'
	where user_id = v_legacy_id;
	get diagnostics v_rows = row_count;
	if v_rows <> 1 then
		raise exception 'Expected authenticated owner update on legacy emergency_contact_phone row to succeed';
	end if;

	if (select emergency_contact_phone from public.profiles where user_id = v_legacy_id) <> 'ext 404 / call desk' then
		raise exception 'Unchanged legacy emergency_contact_phone must remain intact';
	end if;

	-- 7b. Changing emergency_contact_phone to a new invalid value OR inserting a new row with an
	--     invalid emergency_contact_phone is rejected with check_violation (23514).
	begin
		update public.profiles
		set emergency_contact_phone = 'still-invalid-new'
		where user_id = v_legacy_id;
		raise exception 'Expected new invalid emergency_contact_phone UPDATE to fail';
	exception
		when check_violation then null;
	end;

	perform set_config('request.jwt.claim.sub', v_new_id::text, true);
	begin
		insert into public.profiles (user_id, full_name, emergency_contact_phone)
		values (v_new_id, 'New Invalid Insert', 'invalid-phone');
		raise exception 'Expected new invalid emergency_contact_phone INSERT to fail';
	exception
		when check_violation then null;
	end;
end $$;

reset role;
set local role service_role;
select set_config('request.jwt.claim.role', 'service_role', true);

do $$
declare
	v_legacy_id constant uuid := '00000000-0000-4000-8000-000000000991';
	v_rpc_out jsonb;
begin
	-- 7c. save_unified_profile_workspace with has_contacts_list = false preserves legacy emergency_contact_phone
	--     and updates avatar_url / bio cleanly without failing on unchanged legacy phone fields.
	v_rpc_out := public.save_unified_profile_workspace(
		v_legacy_id,
		jsonb_build_object(
			'profile', jsonb_build_object(
				'full_name', 'Legacy Rider RPC Updated',
				'avatar_url', 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u991/rpc.webp',
				'bio', 'RPC bio update preserving legacy emergency phone'
			)
		)
	);

	if (v_rpc_out -> 'profile' ->> 'bio') <> 'RPC bio update preserving legacy emergency phone'
		or (v_rpc_out -> 'profile' ->> 'emergency_contact_phone') <> 'ext 404 / call desk'
		or (v_rpc_out -> 'profile' ->> 'phone') <> '555-legacy-ext' then
		raise exception 'Unexpected RPC result for legacy emergency_contact_phone profile: %', v_rpc_out;
	end if;

	-- Replacing the legacy phone with a valid phone succeeds
	update public.profiles
	set emergency_contact_phone = '+14805550199'
	where user_id = v_legacy_id;

	if (select emergency_contact_phone from public.profiles where user_id = v_legacy_id) <> '+14805550199' then
		raise exception 'Expected valid replacement emergency_contact_phone to save';
	end if;
end $$;

rollback;
