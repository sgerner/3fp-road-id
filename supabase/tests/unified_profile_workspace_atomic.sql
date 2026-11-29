begin;

do $$
declare
	v_rider_id uuid := '00000000-0000-4000-8000-000000000901';
	v_other_id uuid := '00000000-0000-4000-8000-000000000902';
	v_admin_id uuid := '00000000-0000-4000-8000-000000000903';
	v_contact_keep_id bigint;
	v_contact_drop_id bigint;
	v_result jsonb;
begin
	-- 1. Verify function privilege lockdown: anon cannot execute; authenticated and service_role can.
	if has_function_privilege('anon', 'public.save_unified_profile_workspace(uuid, jsonb)', 'EXECUTE') then
		raise exception 'anon must not have EXECUTE privilege on public.save_unified_profile_workspace';
	end if;
	if not has_function_privilege('authenticated', 'public.save_unified_profile_workspace(uuid, jsonb)', 'EXECUTE')
		or not has_function_privilege('service_role', 'public.save_unified_profile_workspace(uuid, jsonb)', 'EXECUTE') then
		raise exception 'authenticated and service_role must have EXECUTE privilege on public.save_unified_profile_workspace';
	end if;

	insert into auth.users (id, email)
	values
		(v_rider_id, 'rider901@example.com'),
		(v_other_id, 'other902@example.com'),
		(v_admin_id, 'admin903@example.com');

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
	set full_name = 'Global Admin',
		email = 'admin903@example.com',
		admin = true
	where user_id = v_admin_id;

	insert into public.road_id_profiles (user_id, full_name, phone, blood_type, allergies, medication)
	values (v_rider_id, 'Original Rider', '+14805550101', 'A+', 'Latex', 'Aspirin');

	insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
	values (v_rider_id, 'Keep Contact', '+14805550111', 'Spouse')
	returning id into v_contact_keep_id;

	insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
	values (v_rider_id, 'Drop Contact', '+14805550122', 'Sibling')
	returning id into v_contact_drop_id;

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

	-- 2. Authenticated caller authorization checks (cannot write another user or include sms).
	perform set_config('request.jwt.claim.role', 'authenticated', true);
	perform set_config('request.jwt.claim.sub', v_rider_id::text, true);

	begin
		perform public.save_unified_profile_workspace(
			v_other_id,
			'{"profile":{"full_name":"Intruder"}}'::jsonb
		);
		raise exception 'Expected cross-user authenticated call to fail';
	exception
		when insufficient_privilege then null;
	end;

	begin
		perform public.save_unified_profile_workspace(
			v_rider_id,
			'{"profile":{"full_name":"Rider"},"sms":{"phone_for_subscription":"+14805550101","active_requested":true}}'::jsonb
		);
		raise exception 'Expected authenticated SMS write to fail without service_role';
	exception
		when insufficient_privilege then null;
	end;

	-- 3. Service-role coordinated happy-path save updates SMS, consent event, welcome outbox,
	--    thread + admin member, road_id_profiles, emergency_contacts, and profiles atomically.
	perform set_config('request.jwt.claim.role', 'service_role', true);
	perform set_config('request.jwt.claim.sub', '', true);

	v_result := public.save_unified_profile_workspace(
		v_rider_id,
		jsonb_build_object(
			'profile', jsonb_build_object(
				'full_name', 'Maya Chen',
				'avatar_url', 'https://example.supabase.co/storage/v1/object/public/storage/profiles/u/a.webp',
				'bio', 'Updated commuter bio',
				'has_phone_input', true,
				'phone', '+14805550101',
				'recommendation_context', jsonb_build_object('location', 'Tempe, AZ')
			),
			'safety', jsonb_build_object(
				'effective_name', 'Maya Chen',
				'effective_phone', '+14805550101',
				'allow_blank_identity', true,
				'has_emergency_name', true,
				'emergency_full_name', 'Maya L. Chen',
				'has_emergency_phone', true,
				'emergency_phone', '+14805550101',
				'has_medical_fields', true,
				'blood_type', 'O-',
				'allergies', 'None known',
				'medication', 'Albuterol',
				'has_contacts_list', true,
				'emergency_contacts', jsonb_build_array(
					jsonb_build_object(
						'id', v_contact_keep_id,
						'contact_name', 'Jordan Chen',
						'contact_phone', '+14805550133',
						'contact_relationship', 'Partner'
					),
					jsonb_build_object(
						'id', null,
						'contact_name', 'Taylor Diaz',
						'contact_phone', '+14805550144',
						'contact_relationship', 'Friend'
					)
				)
			),
			'sms', jsonb_build_object(
				'is_explicit_profile_phone_clear', false,
				'phone_for_subscription', '+16025559901',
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
		or (v_result -> 'profile' ->> 'email') <> 'rider901@example.com'
		or ((v_result -> 'profile' -> 'metadata' ->> 'preserved_flag')::boolean) is not true
		or (v_result -> 'road_id_profile' ->> 'full_name') <> 'Maya L. Chen'
		or (v_result -> 'road_id_profile' ->> 'blood_type') <> 'O-'
		or jsonb_array_length(v_result -> 'emergency_contacts') <> 2
		or (v_result ->> 'welcome_queued')::boolean is not true then
		raise exception 'Unexpected atomic save result: %', v_result;
	end if;

	if exists (select 1 from public.emergency_contacts where id = v_contact_drop_id) then
		raise exception 'Removed emergency contact should have been deleted';
	end if;

	-- 4. Mid-RPC failure on a later table write (public.profiles) rolls back earlier SMS,
	--    consent event, road_id_profiles, and emergency_contacts mutations in the same call.
	execute $trg$
		create function pg_temp.fail_profile_write_in_atomic_suite()
		returns trigger
		language plpgsql
		as $fn$
		begin
			raise exception 'simulated_mid_save_profile_failure';
		end;
		$fn$;
	$trg$;
	execute 'create trigger trg_fail_profile_write_atomic before update on public.profiles for each row execute function pg_temp.fail_profile_write_in_atomic_suite()';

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

	-- Verify SMS subscription was NOT deleted, contacts were NOT wiped, and medical/profile rows stayed intact.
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

rollback;
