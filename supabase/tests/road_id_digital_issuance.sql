begin;

-- 1. Verify Road ID RPC privileges, SECURITY DEFINER hardening, and table grants.
do $$
declare
	fn_sig text;
	fn_oid regprocedure;
	is_secdef boolean;
	fn_config text[];
	public_execute boolean;
begin
	foreach fn_sig in array array[
		'public.issue_digital_road_id_code(text, uuid, text, text, integer)',
		'public.claim_road_id_code(text, uuid, text, text)',
		'public.unlink_road_id_code(text, uuid)'
	]
	loop
		fn_oid := to_regprocedure(fn_sig);
		if fn_oid is null then
			raise exception 'Expected RPC % to exist after migrations', fn_sig;
		end if;

		select p.prosecdef, p.proconfig
		into is_secdef, fn_config
		from pg_proc p
		where p.oid = fn_oid;

		if not coalesce(is_secdef, false) then
			raise exception 'Expected % to be SECURITY DEFINER', fn_sig;
		end if;

		if fn_config is null or not ('search_path=public, pg_temp' = any(fn_config)) then
			raise exception 'Expected % to pin search_path=public, pg_temp, got %', fn_sig, fn_config;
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
			raise exception 'PUBLIC retains EXECUTE on %', fn_sig;
		end if;

		if has_function_privilege('anon', fn_oid, 'EXECUTE') then
			raise exception 'anon retains EXECUTE on %', fn_sig;
		end if;

		if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
			raise exception 'authenticated retains EXECUTE on %', fn_sig;
		end if;

		if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
			raise exception 'service_role lacks EXECUTE on %', fn_sig;
		end if;
	end loop;

	if has_table_privilege('anon', 'public.qr_codes', 'SELECT, INSERT, UPDATE, DELETE') then
		raise exception 'anon must not hold table privileges on public.qr_codes';
	end if;

	if has_table_privilege('authenticated', 'public.qr_codes', 'INSERT, UPDATE, DELETE') then
		raise exception 'authenticated must not hold write privileges on public.qr_codes';
	end if;
end $$;

set local role anon;
do $$
begin
	perform * from public.issue_digital_road_id_code('qr-23456789abcdefgh', '00000000-0000-4000-8000-000000000901');
	raise exception 'anon should not be able to execute issue_digital_road_id_code';
exception
	when insufficient_privilege then
		null;
end $$;

set local role authenticated;
do $$
begin
	perform * from public.issue_digital_road_id_code('qr-23456789abcdefgh', '00000000-0000-4000-8000-000000000901');
	raise exception 'authenticated should not be able to execute issue_digital_road_id_code';
exception
	when insufficient_privilege then
		null;
end $$;

reset role;

-- 2. Verify deployed-RPC readiness probe, active-code cap with legacy codes, and legacy-code lookup.
do $$
declare
	rider_one constant uuid := '00000000-0000-4000-8000-000000000911';
	rider_deleted constant uuid := '00000000-0000-4000-8000-000000000912';
	rec record;
	digital_count integer;
	total_count integer;
begin
	insert into auth.users (id, email)
	values
		(rider_one, 'roadid-suite-1@example.test'),
		(rider_deleted, 'roadid-suite-deleted@example.test');

	insert into public.profiles (user_id, full_name, phone)
	values
		(rider_one, 'Elena Vance', '+14805550177'),
		(rider_deleted, 'Retired Rider', '+14805550178')
	on conflict (user_id) do update
	set full_name = excluded.full_name,
		phone = excluded.phone;

	insert into public.qr_codes (code)
	values
		('3feetpls_t'),
		('SpareBand99_t'),
		('QR_BAND_SUITE'),
		('BAND_UNCLAIMED_T'),
		('BAND_ORPHAN_T');

	set local role service_role;

	-- Zero-side-effect readiness probe used before enabling issuance in the UI
	select * into rec from public.issue_digital_road_id_code('', null);
	if rec.status is distinct from 'invalid' or rec.profile_id is not null then
		raise exception 'Expected readiness probe to return invalid without mutating rows, got %', rec;
	end if;
	if exists (select 1 from public.road_id_profiles where user_id = rider_one) then
		raise exception 'Readiness probe must not initialize road_id_profiles';
	end if;

	-- Verify the RPC fails closed with misconfigured_acl if EXECUTE leaks to authenticated/anon/PUBLIC
	reset role;
	grant execute on function public.issue_digital_road_id_code(text, uuid, text, text, integer) to authenticated;
	set local role service_role;
	select * into rec from public.issue_digital_road_id_code('', null);
	if rec.status is distinct from 'misconfigured_acl' then
		raise exception 'Expected readiness probe to fail closed with misconfigured_acl when authenticated holds EXECUTE, got %', rec;
	end if;
	select * into rec from public.issue_digital_road_id_code('qr-23456789abcdefgh', rider_one);
	if rec.status is distinct from 'misconfigured_acl' then
		raise exception 'Expected issuance to fail closed with misconfigured_acl when authenticated holds EXECUTE, got %', rec;
	end if;
	reset role;
	revoke all on function public.issue_digital_road_id_code(text, uuid, text, text, integer)
		from public, anon, authenticated;
	grant execute on function public.issue_digital_road_id_code(text, uuid, text, text, integer)
		to service_role;
	set local role service_role;

	-- Claim legacy physical wristbands (lowercase, mixed-case, and QR_ underscore prefix)
	select * into rec from public.claim_road_id_code('3feetpls_t', rider_one);
	if rec.status is distinct from 'claimed' then
		raise exception 'Expected 3feetpls_t claim to succeed, got %', rec;
	end if;
	select * into rec from public.claim_road_id_code('SpareBand99_t', rider_one);
	if rec.status is distinct from 'claimed' then
		raise exception 'Expected SpareBand99_t claim to succeed, got %', rec;
	end if;
	select * into rec from public.claim_road_id_code('QR_BAND_SUITE', rider_one);
	if rec.status is distinct from 'claimed' then
		raise exception 'Expected QR_BAND_SUITE claim to succeed, got %', rec;
	end if;

	update public.road_id_profiles
	set blood_type = 'O+', allergies = 'Penicillin', medication = 'Albuterol'
	where user_id = rider_one;

	insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
	values (rider_one, 'Marco Vance', '+14805550199', 'Partner');

	-- Seed pre-80-bit legacy qr- codes (containing 0/1 and mixed case)
	insert into public.qr_codes (code, profile_id)
	values
		('qr-01legacy', rider_one),
		('QR-LEGACY99', rider_one);

	-- Issue 3 modern 80-bit qr- codes -> 2 legacy + 3 modern = 5 active digital codes
	select * into rec from public.issue_digital_road_id_code('qr-23456789abcdefgh', rider_one);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected slot 3 digital issuance to succeed, got %', rec;
	end if;
	select * into rec from public.issue_digital_road_id_code('qr-3456789abcdefghj', rider_one);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected slot 4 digital issuance to succeed, got %', rec;
	end if;
	select * into rec from public.issue_digital_road_id_code('  QR-456789ABCDEFGHJK  ', rider_one);
	if rec.status is distinct from 'issued' or rec.code is distinct from 'qr-456789abcdefghjk' then
		raise exception 'Expected slot 5 normalized digital issuance to succeed, got %', rec;
	end if;

	-- 6th digital code must be rejected at the 5-code active cap
	select * into rec from public.issue_digital_road_id_code('qr-56789abcdefghjkm', rider_one);
	if rec.status is distinct from 'limit_reached' or rec.code is not null then
		raise exception 'Expected 6th digital code to hit limit_reached, got %', rec;
	end if;

	select count(*)::integer into digital_count
	from public.qr_codes
	where profile_id = rider_one and lower(code) like 'qr-%';
	if digital_count <> 5 then
		raise exception 'Expected exactly 5 active digital codes, got %', digital_count;
	end if;

	select count(*)::integer into total_count
	from public.qr_codes
	where profile_id = rider_one;
	if total_count <> 8 then
		raise exception 'Expected 8 total linked codes (3 wristbands + 5 digital), got %', total_count;
	end if;

	-- Verify legacy-code lookup joins across claimed wristbands, unclaimed wristbands, and legacy qr- codes
	if (
		select rp.full_name || '|' || rp.blood_type || '|' || ec.contact_name
		from public.qr_codes q
		join public.road_id_profiles rp on rp.user_id = q.profile_id
		join public.emergency_contacts ec on ec.profile_id = rp.user_id
		where q.code = '3feetpls_t'
	) is distinct from 'Elena Vance|O+|Marco Vance' then
		raise exception 'Legacy wristband 3feetpls_t lookup failed';
	end if;

	if (
		select rp.full_name || '|' || rp.blood_type
		from public.qr_codes q
		join public.road_id_profiles rp on rp.user_id = q.profile_id
		where q.code = 'SpareBand99_t'
	) is distinct from 'Elena Vance|O+' then
		raise exception 'Mixed-case legacy wristband SpareBand99_t lookup failed';
	end if;

	if (
		select rp.full_name || '|' || rp.allergies
		from public.qr_codes q
		join public.road_id_profiles rp on rp.user_id = q.profile_id
		where q.code = 'qr-01legacy'
	) is distinct from 'Elena Vance|Penicillin' then
		raise exception 'Pre-80-bit legacy digital code qr-01legacy lookup failed';
	end if;

	if (
		select rp.full_name || '|' || rp.medication
		from public.qr_codes q
		join public.road_id_profiles rp on rp.user_id = q.profile_id
		where q.code = 'QR-LEGACY99'
	) is distinct from 'Elena Vance|Albuterol' then
		raise exception 'Uppercase legacy digital code QR-LEGACY99 lookup failed';
	end if;

	if (
		select q.profile_id
		from public.qr_codes q
		where q.code = 'BAND_UNCLAIMED_T'
	) is not null then
		raise exception 'Unclaimed legacy wristband BAND_UNCLAIMED_T should retain null profile_id';
	end if;

	-- Verify #234 intentional blank ("") responder overrides and email-derived name scrubbing in issue_digital_road_id_code
	delete from public.qr_codes where code = 'qr-456789abcdefghjk';
	update public.road_id_profiles
	set full_name = '', phone = ''
	where user_id = rider_one;
	select * into rec
	from public.issue_digital_road_id_code(
		'qr-789abcdefghjkmnp',
		rider_one,
		'Elena Seed',
		'+14805550000'
	);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected blank-override digital issuance to succeed, got %', rec;
	end if;
	if (
		select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>')
		from public.road_id_profiles
		where user_id = rider_one
	) is distinct from '|' then
		raise exception 'Expected intentional blank overrides to stay blank after issue_digital_road_id_code';
	end if;

	delete from public.qr_codes where code = 'qr-789abcdefghjkmnp';
	update public.profiles set full_name = 'elena@example.test' where user_id = rider_one;
	update public.road_id_profiles set full_name = 'legacy@example.test', phone = '  ' where user_id = rider_one;
	select * into rec
	from public.issue_digital_road_id_code(
		'qr-89abcdefghjkmnpq',
		rider_one,
		'seed@example.test',
		'+14805550000'
	);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected email-scrubbed digital issuance to succeed, got %', rec;
	end if;
	if (
		select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>')
		from public.road_id_profiles
		where user_id = rider_one
	) is distinct from '|' then
		raise exception 'Expected @-containing names and whitespace phone clears to resolve to empty strings';
	end if;

	-- Verify legacy nonconforming telephone values on public.profiles and unchanged legacy
	-- public.road_id_profiles rows do not fail #197's validate_road_id_profile_formats trigger
	reset role;
	insert into auth.users (id, email)
	values ('00000000-0000-4000-8000-000000000913', 'roadid-legacy-phone@example.test');

	alter table public.profiles disable trigger validate_profile_field_formats;
	insert into public.profiles (user_id, full_name, phone, emergency_contact_name, emergency_contact_phone)
	values (
		'00000000-0000-4000-8000-000000000913',
		'Legacy Phone Rider',
		'480-555-0199 ext 7',
		'Legacy Contact',
		'ext 911'
	)
	on conflict (user_id) do update
	set full_name = excluded.full_name,
		phone = excluded.phone,
		emergency_contact_name = excluded.emergency_contact_name,
		emergency_contact_phone = excluded.emergency_contact_phone;
	alter table public.profiles enable trigger validate_profile_field_formats;

	set local role service_role;
	select * into rec
	from public.issue_digital_road_id_code(
		'qr-9abcdefghjkmnpqr',
		'00000000-0000-4000-8000-000000000913',
		null,
		'480-555-0199 ext 7'
	);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected digital issuance with legacy nonconforming profiles.phone to succeed, got %', rec;
	end if;
	if (
		select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>')
		from public.road_id_profiles
		where user_id = '00000000-0000-4000-8000-000000000913'
	) is distinct from 'Legacy Phone Rider|<NULL>' then
		raise exception 'Expected nonconforming legacy profiles.phone to seed null on road_id_profiles';
	end if;
	if (
		select phone from public.profiles where user_id = '00000000-0000-4000-8000-000000000913'
	) is distinct from '480-555-0199 ext 7' then
		raise exception 'Expected legacy profiles.phone to remain untouched during digital issuance';
	end if;

	reset role;
	alter table public.road_id_profiles disable trigger validate_road_id_profile_formats;
	update public.road_id_profiles
	set phone = '602-555-0188 ext 2'
	where user_id = '00000000-0000-4000-8000-000000000913';
	alter table public.road_id_profiles enable trigger validate_road_id_profile_formats;

	set local role service_role;
	select * into rec
	from public.issue_digital_road_id_code(
		'qr-abcdefghjkmnpqrs',
		'00000000-0000-4000-8000-000000000913',
		'Legacy Phone Rider',
		'+14805550123'
	);
	if rec.status is distinct from 'issued' then
		raise exception 'Expected digital issuance with unchanged legacy road_id_profiles.phone to succeed, got %', rec;
	end if;
	if (
		select phone from public.road_id_profiles where user_id = '00000000-0000-4000-8000-000000000913'
	) is distinct from '602-555-0188 ext 2' then
		raise exception 'Expected unchanged legacy road_id_profiles.phone to remain intact';
	end if;

	-- Verify ON DELETE SET NULL behavior when an account is deleted
	select * into rec from public.claim_road_id_code('BAND_ORPHAN_T', rider_deleted);
	select * into rec from public.issue_digital_road_id_code('qr-6789abcdefghjkmn', rider_deleted);

	reset role;
	delete from auth.users where id = rider_deleted;

	if (select profile_id from public.qr_codes where code = 'BAND_ORPHAN_T') is not null then
		raise exception 'Deleted account wristband should reset profile_id to null';
	end if;
	if (select profile_id from public.qr_codes where code = 'qr-6789abcdefghjkmn') is not null then
		raise exception 'Deleted account digital qr- row should have null profile_id (rejected as 404 by API)';
	end if;
end $$;

rollback;
