-- Coordinate unified /profile workspace writes across sms_subscriptions,
-- sms_consent_events, sms_outbox, sms_threads, sms_thread_members,
-- road_id_profiles, emergency_contacts, and profiles inside a single
-- service-role database transaction with PostgreSQL-enforced validation
-- and normalization so mid-save failures roll back all prior writes.

create or replace function public.save_unified_profile_workspace(
	p_user_id uuid,
	p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_caller_role text := coalesce(nullif((select auth.role()), ''), current_user);
	v_is_privileged_caller boolean := v_caller_role in ('service_role', 'supabase_admin', 'postgres');
	v_now timestamptz := timezone('utc', now());

	v_profile_input jsonb;
	v_safety_input jsonb;
	v_has_sms_plan boolean := false;
	v_sms_input jsonb := '{}'::jsonb;

	v_current_profile public.profiles%rowtype;
	v_has_current_profile boolean := false;
	v_saved_profile public.profiles%rowtype;

	v_current_road_id public.road_id_profiles%rowtype;
	v_has_current_road_id boolean := false;
	v_saved_road_id public.road_id_profiles%rowtype;
	v_has_saved_road_id boolean := false;

	v_existing_sms public.sms_subscriptions%rowtype;
	v_has_existing_sms boolean := false;
	v_saved_sms public.sms_subscriptions%rowtype;
	v_has_sms_subscription boolean := false;
	v_sms_subscription_json jsonb := null;
	v_welcome_queued boolean := false;

	-- SMS variables
	v_is_explicit_clear boolean;
	v_raw_sms_phone text;
	v_sms_digits text;
	v_phone_for_subscription text;
	v_active_requested boolean;
	v_raw_consent_source text;
	v_consent_source text;
	v_source_provided boolean;
	v_consent_version text;
	v_consent_text text;
	v_welcome_body text;
	v_welcome_segments integer;
	v_categories jsonb;
	v_ride_reminders boolean;
	v_volunteer_reminders boolean;
	v_admin_messages boolean;
	v_bike_valet_messages boolean;
	v_next_sms_status public.sms_subscription_status;
	v_sms_changed boolean;
	v_thread public.sms_threads%rowtype;
	v_dedupe_key text;
	v_outbox_id uuid;

	-- Profile & safety variables
	v_ws constant text := E' \t\n\r\f\v';
	v_has_full_name_input boolean;
	v_has_avatar_input boolean;
	v_has_bio_input boolean;
	v_has_phone_input boolean;
	v_raw_profile_phone text;
	v_phone_digits text;
	v_profile_phone text;
	v_raw_avatar_url text;
	v_effective_name text;
	v_raw_effective_phone text;
	v_effective_phone text;
	v_allow_blank_identity boolean;
	v_has_emergency_name boolean;
	v_clear_emergency_name boolean;
	v_raw_emergency_name text;
	v_emergency_full_name text;
	v_has_emergency_phone boolean;
	v_clear_emergency_phone boolean;
	v_raw_emergency_phone text;
	v_emergency_phone text;
	v_has_medical_fields boolean;
	v_has_blood_type boolean;
	v_has_allergies boolean;
	v_has_medication boolean;
	v_has_contacts_list boolean;
	v_next_road_name text;
	v_next_road_phone text;
	v_next_blood_type text;
	v_next_allergies text;
	v_raw_medication text;
	v_med_token text;
	v_med_tokens text[] := '{}'::text[];
	v_next_medication text;
	v_should_write_road_id boolean;

	v_contacts_input jsonb;
	v_validated_contacts jsonb := '[]'::jsonb;
	v_retained_ids bigint[] := '{}'::bigint[];
	v_seen_ids text[] := '{}'::text[];
	v_contact_elem jsonb;
	v_contact_id_text text;
	v_contact_name text;
	v_raw_contact_phone text;
	v_contact_phone text;
	v_contact_relationship text;
	v_saved_contacts_json jsonb := '[]'::jsonb;
	v_primary_contact_name text := null;
	v_primary_contact_phone text := null;

	-- Recommendation context normalization variables
	v_rc_input jsonb;
	v_rc_location text;
	v_rc_home_location jsonb;
	v_hl_label text;
	v_hl_lat double precision;
	v_hl_lng double precision;
	v_rc_interests jsonb := '[]'::jsonb;
	v_seen_interests text[] := '{}'::text[];
	v_rc_focus jsonb := '[]'::jsonb;
	v_seen_focus text[] := '{}'::text[];
	v_arr_elem jsonb;
	v_item_text text;
	v_rc_updated_raw text;
	v_rc_updated_at timestamptz;
	v_sanitized_rc jsonb := null;

	v_profile_full_name text;
	v_profile_avatar_url text;
	v_profile_bio text;
	v_base_metadata jsonb;
	v_next_metadata jsonb;
	v_linked_codes_json jsonb := '[]'::jsonb;
begin
	if not v_is_privileged_caller then
		raise exception 'Profile workspace writes require service_role.' using errcode = '42501';
	end if;

	if p_user_id is null then
		raise exception 'User ID is required.' using errcode = '22023';
	end if;

	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid profile workspace payload.' using errcode = '22023';
	end if;

	if exists (
		select 1
		from jsonb_object_keys(p_payload) as top_keys(key_name)
		where top_keys.key_name not in ('profile', 'safety', 'sms')
	) then
		raise exception 'Unexpected key in profile workspace payload.' using errcode = '22023';
	end if;

	if (p_payload ? 'profile')
		and p_payload -> 'profile' is not null
		and jsonb_typeof(p_payload -> 'profile') not in ('object', 'null') then
		raise exception 'Invalid profile payload.' using errcode = '22023';
	end if;

	if (p_payload ? 'safety')
		and p_payload -> 'safety' is not null
		and jsonb_typeof(p_payload -> 'safety') not in ('object', 'null') then
		raise exception 'Invalid safety payload.' using errcode = '22023';
	end if;

	if (p_payload ? 'sms')
		and p_payload -> 'sms' is not null
		and jsonb_typeof(p_payload -> 'sms') not in ('object', 'null') then
		raise exception 'Invalid SMS payload.' using errcode = '22023';
	end if;

	v_profile_input := case
		when jsonb_typeof(p_payload -> 'profile') = 'object' then p_payload -> 'profile'
		else '{}'::jsonb
	end;
	v_safety_input := case
		when jsonb_typeof(p_payload -> 'safety') = 'object' then p_payload -> 'safety'
		else '{}'::jsonb
	end;
	v_has_sms_plan := jsonb_typeof(p_payload -> 'sms') = 'object';
	if v_has_sms_plan then
		v_sms_input := p_payload -> 'sms';
	end if;

	if not exists (select 1 from auth.users u where u.id = p_user_id) then
		raise exception 'Target user does not exist.' using errcode = '22023';
	end if;

	-- Validate & normalize profile inputs before performing any table writes.
	if exists (
		select 1
		from jsonb_object_keys(v_profile_input) as profile_keys(key_name)
		where profile_keys.key_name not in (
			'full_name',
			'avatar_url',
			'bio',
			'has_phone_input',
			'phone',
			'recommendation_context'
		)
	) then
		raise exception 'Unexpected key in profile payload.' using errcode = '22023';
	end if;
	if (v_profile_input ? 'full_name')
		and jsonb_typeof(v_profile_input -> 'full_name') not in ('string', 'null') then
		raise exception 'Invalid profile full_name.' using errcode = '22023';
	end if;
	if (v_profile_input ? 'bio')
		and jsonb_typeof(v_profile_input -> 'bio') not in ('string', 'null') then
		raise exception 'Invalid profile bio.' using errcode = '22023';
	end if;
	if (v_profile_input ? 'avatar_url')
		and jsonb_typeof(v_profile_input -> 'avatar_url') not in ('string', 'null') then
		raise exception 'Invalid avatar URL.' using errcode = '22023';
	end if;
	if (v_profile_input ? 'has_phone_input')
		and jsonb_typeof(v_profile_input -> 'has_phone_input') not in ('boolean', 'null') then
		raise exception 'Invalid has_phone_input flag.' using errcode = '22023';
	end if;
	if (v_profile_input ? 'phone')
		and jsonb_typeof(v_profile_input -> 'phone') not in ('string', 'null') then
		raise exception 'Enter a valid phone number.' using errcode = '22023';
	end if;

	v_has_full_name_input := (v_profile_input ? 'full_name');
	v_has_bio_input := (v_profile_input ? 'bio');
	v_has_avatar_input := (v_profile_input ? 'avatar_url');

	v_profile_full_name := nullif(left(btrim(coalesce(v_profile_input ->> 'full_name', ''), v_ws), 120), '');
	if v_profile_full_name is not null and position('@' in v_profile_full_name) > 0 then
		v_profile_full_name := null;
	end if;
	v_profile_bio := nullif(left(btrim(coalesce(v_profile_input ->> 'bio', ''), v_ws), 600), '');

	v_raw_avatar_url := btrim(coalesce(v_profile_input ->> 'avatar_url', ''), v_ws);
	if v_raw_avatar_url <> '' then
		if length(v_raw_avatar_url) > 2000 or v_raw_avatar_url !~* '^https?://' then
			raise exception 'Invalid avatar URL.' using errcode = '22023';
		end if;
		v_profile_avatar_url := v_raw_avatar_url;
	else
		v_profile_avatar_url := null;
	end if;

	v_has_phone_input := coalesce(
		(v_profile_input ->> 'has_phone_input')::boolean,
		(v_profile_input ? 'phone'),
		false
	);
	v_profile_phone := null;
	if v_has_phone_input then
		v_raw_profile_phone := btrim(coalesce(v_profile_input ->> 'phone', ''));
		if length(v_raw_profile_phone) > 64 then
			raise exception 'Enter a valid phone number.' using errcode = '22023';
		end if;
		if v_raw_profile_phone <> '' then
			v_phone_digits := regexp_replace(v_raw_profile_phone, '\D', '', 'g');
			if left(v_raw_profile_phone, 1) = '+' then
				if length(v_phone_digits) between 8 and 15 and left(v_phone_digits, 1) <> '0' then
					v_profile_phone := '+' || v_phone_digits;
				else
					raise exception 'Enter a valid phone number.' using errcode = '22023';
				end if;
			elsif length(v_phone_digits) = 10 then
				v_profile_phone := '+1' || v_phone_digits;
			elsif length(v_phone_digits) = 11 and left(v_phone_digits, 1) = '1' then
				v_profile_phone := '+' || v_phone_digits;
			else
				raise exception 'Enter a valid phone number.' using errcode = '22023';
			end if;
		end if;
	end if;

	-- Validate & canonicalize recommendation_context to match JS normalization.
	if (v_profile_input ? 'recommendation_context')
		and jsonb_typeof(v_profile_input -> 'recommendation_context') <> 'null' then
		if jsonb_typeof(v_profile_input -> 'recommendation_context') <> 'object' then
			raise exception 'Invalid recommendation_context.' using errcode = '22023';
		end if;
		v_rc_input := v_profile_input -> 'recommendation_context';

		if exists (
			select 1
			from jsonb_object_keys(v_rc_input) as rc_keys(key_name)
			where rc_keys.key_name not in (
				'location',
				'home_location',
				'interests',
				'recommendation_focus',
				'updated_at'
			)
		) then
			raise exception 'Unexpected key in recommendation_context.' using errcode = '22023';
		end if;

		if (v_rc_input ? 'location')
			and jsonb_typeof(v_rc_input -> 'location') not in ('string', 'null') then
			raise exception 'Invalid recommendation_context.location.' using errcode = '22023';
		end if;
		v_rc_location := left(btrim(coalesce(v_rc_input ->> 'location', '')), 120);

		if not (v_rc_input ? 'home_location')
			or jsonb_typeof(v_rc_input -> 'home_location') = 'null' then
			v_rc_home_location := 'null'::jsonb;
		else
			if jsonb_typeof(v_rc_input -> 'home_location') <> 'object' then
				raise exception 'Invalid recommendation_context.home_location.' using errcode = '22023';
			end if;
			if exists (
				select 1
				from jsonb_object_keys(v_rc_input -> 'home_location') as hl_keys(key_name)
				where hl_keys.key_name not in ('label', 'latitude', 'longitude')
			) then
				raise exception 'Unexpected key in recommendation_context.home_location.' using errcode = '22023';
			end if;
			if (v_rc_input -> 'home_location' ? 'label')
				and jsonb_typeof(v_rc_input -> 'home_location' -> 'label') not in ('string', 'null') then
				raise exception 'Invalid recommendation_context.home_location.label.' using errcode = '22023';
			end if;
			if (v_rc_input -> 'home_location' ? 'latitude')
				and jsonb_typeof(v_rc_input -> 'home_location' -> 'latitude') not in ('number', 'null') then
				raise exception 'Invalid recommendation_context.home_location.latitude.' using errcode = '22023';
			end if;
			if (v_rc_input -> 'home_location' ? 'longitude')
				and jsonb_typeof(v_rc_input -> 'home_location' -> 'longitude') not in ('number', 'null') then
				raise exception 'Invalid recommendation_context.home_location.longitude.' using errcode = '22023';
			end if;

			v_hl_label := coalesce(
				nullif(left(btrim(coalesce(v_rc_input -> 'home_location' ->> 'label', '')), 120), ''),
				v_rc_location
			);
			v_hl_lat := case
				when jsonb_typeof(v_rc_input -> 'home_location' -> 'latitude') = 'number'
					then (v_rc_input -> 'home_location' ->> 'latitude')::double precision
				else null
			end;
			v_hl_lng := case
				when jsonb_typeof(v_rc_input -> 'home_location' -> 'longitude') = 'number'
					then (v_rc_input -> 'home_location' ->> 'longitude')::double precision
				else null
			end;
			if v_hl_lat is not null and (v_hl_lat < -90 or v_hl_lat > 90) then
				raise exception 'recommendation_context.home_location.latitude out of range.' using errcode = '22023';
			end if;
			if v_hl_lng is not null and (v_hl_lng < -180 or v_hl_lng > 180) then
				raise exception 'recommendation_context.home_location.longitude out of range.' using errcode = '22023';
			end if;

			if v_rc_location = '' then
				v_rc_home_location := 'null'::jsonb;
			else
				v_rc_home_location := jsonb_build_object(
					'label', v_hl_label,
					'latitude', v_hl_lat,
					'longitude', v_hl_lng
				);
			end if;
		end if;

		if (v_rc_input ? 'interests') and jsonb_typeof(v_rc_input -> 'interests') <> 'null' then
			if jsonb_typeof(v_rc_input -> 'interests') <> 'array' then
				raise exception 'Invalid recommendation_context.interests.' using errcode = '22023';
			end if;
			for v_arr_elem in
				select value from jsonb_array_elements(v_rc_input -> 'interests')
			loop
				if jsonb_typeof(v_arr_elem) <> 'string' then
					raise exception 'Invalid interest entry.' using errcode = '22023';
				end if;
				v_item_text := left(btrim(v_arr_elem #>> '{}'), 40);
				if v_item_text = '' or lower(v_item_text) = any(v_seen_interests) then
					continue;
				end if;
				v_seen_interests := array_append(v_seen_interests, lower(v_item_text));
				v_rc_interests := v_rc_interests || to_jsonb(v_item_text);
				exit when jsonb_array_length(v_rc_interests) >= 12;
			end loop;
		end if;

		if (v_rc_input ? 'recommendation_focus')
			and jsonb_typeof(v_rc_input -> 'recommendation_focus') <> 'null' then
			if jsonb_typeof(v_rc_input -> 'recommendation_focus') <> 'array' then
				raise exception 'Invalid recommendation_context.recommendation_focus.' using errcode = '22023';
			end if;
			for v_arr_elem in
				select value from jsonb_array_elements(v_rc_input -> 'recommendation_focus')
			loop
				if jsonb_typeof(v_arr_elem) <> 'string' then
					raise exception 'Invalid recommendation_focus entry.' using errcode = '22023';
				end if;
				v_item_text := lower(left(btrim(v_arr_elem #>> '{}'), 20));
				if v_item_text = '' then
					continue;
				end if;
				if v_item_text not in ('groups', 'rides', 'volunteer') then
					raise exception 'Invalid recommendation_focus value.' using errcode = '22023';
				end if;
				if v_item_text = any(v_seen_focus) then
					continue;
				end if;
				v_seen_focus := array_append(v_seen_focus, v_item_text);
				v_rc_focus := v_rc_focus || to_jsonb(v_item_text);
			end loop;
		end if;

		if (v_rc_input ? 'updated_at') and jsonb_typeof(v_rc_input -> 'updated_at') <> 'null' then
			if jsonb_typeof(v_rc_input -> 'updated_at') <> 'string' then
				raise exception 'Invalid recommendation_context.updated_at.' using errcode = '22023';
			end if;
			v_rc_updated_raw := btrim(v_rc_input ->> 'updated_at');
			if v_rc_updated_raw = '' then
				v_rc_updated_at := v_now;
			else
				begin
					v_rc_updated_at := v_rc_updated_raw::timestamptz;
				exception
					when others then
						raise exception 'Invalid recommendation_context.updated_at timestamp.' using errcode = '22023';
				end;
			end if;
		else
			v_rc_updated_at := v_now;
		end if;

		v_sanitized_rc := jsonb_build_object(
			'location', v_rc_location,
			'home_location', v_rc_home_location,
			'interests', v_rc_interests,
			'recommendation_focus', v_rc_focus,
			'updated_at', to_char(timezone('utc', v_rc_updated_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
		);
	end if;

	-- Validate & normalize safety and emergency contact inputs before locking or mutating rows.
	if exists (
		select 1
		from jsonb_object_keys(v_safety_input) as safety_keys(key_name)
		where safety_keys.key_name not in (
			'effective_name',
			'effective_phone',
			'allow_blank_identity',
			'has_emergency_name',
			'clear_emergency_name',
			'emergency_full_name',
			'has_emergency_phone',
			'clear_emergency_phone',
			'emergency_phone',
			'has_medical_fields',
			'has_blood_type',
			'has_allergies',
			'has_medication',
			'blood_type',
			'allergies',
			'medication',
			'has_contacts_list',
			'emergency_contacts'
		)
	) then
		raise exception 'Unexpected key in safety payload.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'allow_blank_identity')
		and jsonb_typeof(v_safety_input -> 'allow_blank_identity') not in ('boolean', 'null') then
		raise exception 'Invalid allow_blank_identity flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_emergency_name')
		and jsonb_typeof(v_safety_input -> 'has_emergency_name') not in ('boolean', 'null') then
		raise exception 'Invalid has_emergency_name flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'clear_emergency_name')
		and jsonb_typeof(v_safety_input -> 'clear_emergency_name') not in ('boolean', 'null') then
		raise exception 'Invalid clear_emergency_name flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_emergency_phone')
		and jsonb_typeof(v_safety_input -> 'has_emergency_phone') not in ('boolean', 'null') then
		raise exception 'Invalid has_emergency_phone flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'clear_emergency_phone')
		and jsonb_typeof(v_safety_input -> 'clear_emergency_phone') not in ('boolean', 'null') then
		raise exception 'Invalid clear_emergency_phone flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_medical_fields')
		and jsonb_typeof(v_safety_input -> 'has_medical_fields') not in ('boolean', 'null') then
		raise exception 'Invalid has_medical_fields flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_blood_type')
		and jsonb_typeof(v_safety_input -> 'has_blood_type') not in ('boolean', 'null') then
		raise exception 'Invalid has_blood_type flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_allergies')
		and jsonb_typeof(v_safety_input -> 'has_allergies') not in ('boolean', 'null') then
		raise exception 'Invalid has_allergies flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_medication')
		and jsonb_typeof(v_safety_input -> 'has_medication') not in ('boolean', 'null') then
		raise exception 'Invalid has_medication flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'has_contacts_list')
		and jsonb_typeof(v_safety_input -> 'has_contacts_list') not in ('boolean', 'null') then
		raise exception 'Invalid has_contacts_list flag.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'effective_name')
		and jsonb_typeof(v_safety_input -> 'effective_name') not in ('string', 'null') then
		raise exception 'Invalid effective_name.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'effective_phone')
		and jsonb_typeof(v_safety_input -> 'effective_phone') not in ('string', 'null') then
		raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'emergency_full_name')
		and jsonb_typeof(v_safety_input -> 'emergency_full_name') not in ('string', 'null') then
		raise exception 'Invalid emergency_full_name.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'emergency_phone')
		and jsonb_typeof(v_safety_input -> 'emergency_phone') not in ('string', 'null') then
		raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'blood_type')
		and jsonb_typeof(v_safety_input -> 'blood_type') not in ('string', 'null') then
		raise exception 'Select a valid blood type.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'allergies')
		and jsonb_typeof(v_safety_input -> 'allergies') not in ('string', 'null') then
		raise exception 'Invalid allergies payload.' using errcode = '22023';
	end if;
	if (v_safety_input ? 'medication')
		and jsonb_typeof(v_safety_input -> 'medication') not in ('string', 'null') then
		raise exception 'Invalid medication payload.' using errcode = '22023';
	end if;

	if (v_safety_input ? 'effective_name')
		and length(btrim(coalesce(v_safety_input ->> 'effective_name', ''), v_ws)) > 200 then
		raise exception 'Emergency name is too long.' using errcode = '22023';
	end if;

	v_allow_blank_identity := coalesce((v_safety_input ->> 'allow_blank_identity')::boolean, false);
	v_has_emergency_name := coalesce((v_safety_input ->> 'has_emergency_name')::boolean, false);
	v_clear_emergency_name := coalesce((v_safety_input ->> 'clear_emergency_name')::boolean, false);
	v_has_emergency_phone := coalesce((v_safety_input ->> 'has_emergency_phone')::boolean, false);
	v_clear_emergency_phone := coalesce((v_safety_input ->> 'clear_emergency_phone')::boolean, false);
	v_has_medical_fields := coalesce((v_safety_input ->> 'has_medical_fields')::boolean, false);
	v_has_blood_type := coalesce(
		(v_safety_input ->> 'has_blood_type')::boolean,
		v_has_medical_fields and (v_safety_input ? 'blood_type'),
		false
	);
	v_has_allergies := coalesce(
		(v_safety_input ->> 'has_allergies')::boolean,
		v_has_medical_fields and (v_safety_input ? 'allergies'),
		false
	);
	v_has_medication := coalesce(
		(v_safety_input ->> 'has_medication')::boolean,
		v_has_medical_fields and (v_safety_input ? 'medication'),
		false
	);
	v_has_contacts_list := coalesce((v_safety_input ->> 'has_contacts_list')::boolean, false);

	v_emergency_full_name := '';
	if v_has_emergency_name then
		v_raw_emergency_name := btrim(coalesce(v_safety_input ->> 'emergency_full_name', ''), v_ws);
		if length(v_raw_emergency_name) > 200 then
			raise exception 'Emergency name is too long.' using errcode = '22023';
		end if;
		v_emergency_full_name := case
			when position('@' in v_raw_emergency_name) > 0 then ''
			else v_raw_emergency_name
		end;
	end if;

	v_emergency_phone := '';
	if v_has_emergency_phone then
		v_raw_emergency_phone := btrim(coalesce(v_safety_input ->> 'emergency_phone', ''), v_ws);
		if length(v_raw_emergency_phone) > 64 then
			raise exception 'Emergency card phone number is too long.' using errcode = '22023';
		end if;
		if v_raw_emergency_phone <> '' then
			if v_raw_emergency_phone !~ '^[+0-9().\-\s]+$'
				or position('+' in substr(v_raw_emergency_phone, 2)) > 0 then
				raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
			end if;
			v_phone_digits := regexp_replace(v_raw_emergency_phone, '\D', '', 'g');
			if length(v_phone_digits) not between 7 and 15 then
				raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
			end if;
			if left(v_raw_emergency_phone, 1) = '+' then
				if length(v_phone_digits) between 8 and 15 and left(v_phone_digits, 1) <> '0' then
					v_emergency_phone := '+' || v_phone_digits;
				else
					raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
				end if;
			elsif length(v_phone_digits) = 10 then
				v_emergency_phone := '+1' || v_phone_digits;
			elsif length(v_phone_digits) = 11 and left(v_phone_digits, 1) = '1' then
				v_emergency_phone := '+' || v_phone_digits;
			else
				v_emergency_phone := v_raw_emergency_phone;
			end if;
		end if;
	end if;

	if v_has_blood_type then
		v_next_blood_type := btrim(coalesce(v_safety_input ->> 'blood_type', ''), v_ws);
		if v_next_blood_type not in ('', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-') then
			raise exception 'Select a valid blood type.' using errcode = '22023';
		end if;
	end if;

	if v_has_allergies then
		if length(btrim(coalesce(v_safety_input ->> 'allergies', ''), v_ws)) > 2000 then
			raise exception 'Allergies text is too long.' using errcode = '22023';
		end if;
		v_next_allergies := left(btrim(coalesce(v_safety_input ->> 'allergies', ''), v_ws), 2000);
	end if;

	if v_has_medication then
		if length(btrim(coalesce(v_safety_input ->> 'medication', ''), v_ws)) > 2000 then
			raise exception 'Medication text is too long.' using errcode = '22023';
		end if;
		v_raw_medication := left(btrim(coalesce(v_safety_input ->> 'medication', ''), v_ws), 2000);
		v_med_tokens := '{}'::text[];
		if v_raw_medication <> '' then
			foreach v_med_token in array string_to_array(v_raw_medication, ',')
			loop
				v_med_token := btrim(v_med_token, v_ws);
				if v_med_token = '' then
					continue;
				end if;
				if lower(v_med_token) = 'asprin' then
					v_med_token := 'Aspirin';
				end if;
				v_med_tokens := array_append(v_med_tokens, v_med_token);
			end loop;
		end if;
		v_next_medication := left(array_to_string(v_med_tokens, ', '), 2000);
	end if;

	if v_has_contacts_list then
		if not (v_safety_input ? 'emergency_contacts')
			or jsonb_typeof(v_safety_input -> 'emergency_contacts') <> 'array' then
			raise exception 'Invalid emergency contacts list.' using errcode = '22023';
		end if;
		v_contacts_input := v_safety_input -> 'emergency_contacts';
		if jsonb_array_length(v_contacts_input) > 10 then
			raise exception 'You can save up to 10 emergency contacts.' using errcode = '22023';
		end if;

		for v_contact_elem in
			select value from jsonb_array_elements(v_contacts_input)
		loop
			if jsonb_typeof(v_contact_elem) <> 'object' then
				raise exception 'Invalid emergency contact entry.' using errcode = '22023';
			end if;
			if exists (
				select 1
				from jsonb_object_keys(v_contact_elem) as contact_keys(key_name)
				where contact_keys.key_name not in (
					'id',
					'profile_id',
					'contact_name',
					'contact_phone',
					'contact_relationship',
					'created_at'
				)
			) then
				raise exception 'Unexpected key in emergency contact entry.' using errcode = '22023';
			end if;
			if (v_contact_elem ? 'id')
				and jsonb_typeof(v_contact_elem -> 'id') not in ('string', 'number', 'null') then
				raise exception 'Invalid emergency contact id.' using errcode = '22023';
			end if;
			if ((v_contact_elem ? 'profile_id') and jsonb_typeof(v_contact_elem -> 'profile_id') not in ('string', 'null'))
				or ((v_contact_elem ? 'created_at') and jsonb_typeof(v_contact_elem -> 'created_at') not in ('string', 'null'))
				or ((v_contact_elem ? 'contact_name') and jsonb_typeof(v_contact_elem -> 'contact_name') not in ('string', 'null'))
				or ((v_contact_elem ? 'contact_phone') and jsonb_typeof(v_contact_elem -> 'contact_phone') not in ('string', 'null'))
				or ((v_contact_elem ? 'contact_relationship') and jsonb_typeof(v_contact_elem -> 'contact_relationship') not in ('string', 'null')) then
				raise exception 'Invalid emergency contact entry.' using errcode = '22023';
			end if;
			v_contact_id_text := nullif(btrim(coalesce(v_contact_elem ->> 'id', '')), '');
			v_contact_name := btrim(coalesce(v_contact_elem ->> 'contact_name', ''));
			v_raw_contact_phone := btrim(coalesce(v_contact_elem ->> 'contact_phone', ''));
			v_contact_relationship := btrim(coalesce(v_contact_elem ->> 'contact_relationship', ''));

			if v_contact_name = '' and v_raw_contact_phone = '' and v_contact_relationship = '' then
				continue;
			end if;

			if v_contact_name = '' then
				raise exception 'Enter a name for each emergency contact.' using errcode = '22023';
			end if;
			if length(v_contact_name) > 200 then
				raise exception 'Emergency contact name is too long.' using errcode = '22023';
			end if;
			if v_raw_contact_phone = '' then
				raise exception 'Enter a valid phone number for each emergency contact.' using errcode = '22023';
			end if;
			if length(v_raw_contact_phone) > 64 then
				raise exception 'Emergency contact phone number is too long.' using errcode = '22023';
			end if;
			if v_raw_contact_phone !~ '^[+0-9().\-\s]+$'
				or position('+' in substr(v_raw_contact_phone, 2)) > 0 then
				raise exception 'Enter a valid phone number for each emergency contact.' using errcode = '22023';
			end if;
			v_phone_digits := regexp_replace(v_raw_contact_phone, '\D', '', 'g');
			if length(v_phone_digits) not between 7 and 15 then
				raise exception 'Enter a valid phone number for each emergency contact.' using errcode = '22023';
			end if;
			if length(v_contact_relationship) > 120 then
				raise exception 'Emergency contact relationship is too long.' using errcode = '22023';
			end if;

			if left(v_raw_contact_phone, 1) = '+' then
				if length(v_phone_digits) between 8 and 15 and left(v_phone_digits, 1) <> '0' then
					v_contact_phone := '+' || v_phone_digits;
				else
					raise exception 'Enter a valid phone number for each emergency contact.' using errcode = '22023';
				end if;
			elsif length(v_phone_digits) = 10 then
				v_contact_phone := '+1' || v_phone_digits;
			elsif length(v_phone_digits) = 11 and left(v_phone_digits, 1) = '1' then
				v_contact_phone := '+' || v_phone_digits;
			else
				v_contact_phone := v_raw_contact_phone;
			end if;

			v_validated_contacts := v_validated_contacts || jsonb_build_object(
				'id', v_contact_id_text,
				'contact_name', v_contact_name,
				'contact_phone', v_contact_phone,
				'contact_relationship', v_contact_relationship
			);
		end loop;
	end if;

	-- Validate & normalize SMS mutation inputs before locking or mutating rows.
	if v_has_sms_plan then
		if exists (
			select 1
			from jsonb_object_keys(v_sms_input) as sms_keys(key_name)
			where sms_keys.key_name not in (
				'is_explicit_profile_phone_clear',
				'phone_for_subscription',
				'active_requested',
				'consent_source',
				'source_provided',
				'consent_version',
				'consent_text',
				'welcome_body',
				'welcome_segments',
				'categories'
			)
		) then
			raise exception 'Unexpected key in SMS payload.' using errcode = '22023';
		end if;
		if (v_sms_input ? 'is_explicit_profile_phone_clear')
			and jsonb_typeof(v_sms_input -> 'is_explicit_profile_phone_clear') not in ('boolean', 'null') then
			raise exception 'Invalid SMS clear flag.' using errcode = '22023';
		end if;
		if (v_sms_input ? 'active_requested')
			and jsonb_typeof(v_sms_input -> 'active_requested') not in ('boolean', 'null') then
			raise exception 'Invalid SMS active_requested flag.' using errcode = '22023';
		end if;
		if (v_sms_input ? 'source_provided')
			and jsonb_typeof(v_sms_input -> 'source_provided') not in ('boolean', 'null') then
			raise exception 'Invalid SMS source_provided flag.' using errcode = '22023';
		end if;
		if ((v_sms_input ? 'phone_for_subscription') and jsonb_typeof(v_sms_input -> 'phone_for_subscription') not in ('string', 'null'))
			or ((v_sms_input ? 'consent_source') and jsonb_typeof(v_sms_input -> 'consent_source') not in ('string', 'null'))
			or ((v_sms_input ? 'consent_version') and jsonb_typeof(v_sms_input -> 'consent_version') not in ('string', 'null'))
			or ((v_sms_input ? 'consent_text') and jsonb_typeof(v_sms_input -> 'consent_text') not in ('string', 'null'))
			or ((v_sms_input ? 'welcome_body') and jsonb_typeof(v_sms_input -> 'welcome_body') not in ('string', 'null')) then
			raise exception 'Invalid SMS payload field type.' using errcode = '22023';
		end if;
		if (v_sms_input ? 'welcome_segments')
			and jsonb_typeof(v_sms_input -> 'welcome_segments') not in ('number', 'null') then
			raise exception 'Invalid SMS welcome_segments.' using errcode = '22023';
		end if;
		if jsonb_typeof(v_sms_input -> 'welcome_segments') = 'number'
			and (
				(v_sms_input ->> 'welcome_segments') !~ '^[0-9]+$'
				or (v_sms_input ->> 'welcome_segments')::integer not between 1 and 10
			) then
			raise exception 'Invalid SMS welcome_segments.' using errcode = '22023';
		end if;

		v_is_explicit_clear := coalesce((v_sms_input ->> 'is_explicit_profile_phone_clear')::boolean, false);
		v_raw_sms_phone := btrim(coalesce(v_sms_input ->> 'phone_for_subscription', ''));
		v_active_requested := coalesce((v_sms_input ->> 'active_requested')::boolean, false);
		v_raw_consent_source := lower(btrim(coalesce(v_sms_input ->> 'consent_source', '')));
		if v_raw_consent_source = '' then
			v_consent_source := 'profile';
		elsif v_raw_consent_source in (
			'profile',
			'ride-rsvp',
			'ride-rsvp-admin-messages',
			'volunteer-signup',
			'volunteer-signup-admin-messages',
			'volunteer-management'
		) then
			v_consent_source := v_raw_consent_source;
		else
			raise exception 'Invalid SMS consent source.' using errcode = '22023';
		end if;
		v_source_provided := coalesce((v_sms_input ->> 'source_provided')::boolean, false);
		v_consent_version := coalesce(nullif(btrim(v_sms_input ->> 'consent_version'), ''), '2026-09-23');
		if length(v_consent_version) > 64 then
			raise exception 'Invalid SMS consent_version.' using errcode = '22023';
		end if;
		v_consent_text := coalesce(
			nullif(btrim(v_sms_input ->> 'consent_text'), ''),
			'By checking the SMS consent box or selecting “Agree & enable SMS,” I agree to receive recurring 3 Feet Please SMS messages about the categories I select. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help.'
		);
		if length(v_consent_text) > 2000 then
			raise exception 'Invalid SMS consent_text.' using errcode = '22023';
		end if;
		v_welcome_body := coalesce(
			nullif(btrim(v_sms_input ->> 'welcome_body'), ''),
			'3FP: You are subscribed to selected updates. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.'
		);
		if char_length(v_welcome_body) not between 1 and 480 then
			raise exception 'Invalid SMS welcome_body.' using errcode = '22023';
		end if;
		v_welcome_segments := coalesce((v_sms_input ->> 'welcome_segments')::integer, 1);
		if (v_sms_input ? 'categories')
			and v_sms_input -> 'categories' is not null
			and jsonb_typeof(v_sms_input -> 'categories') not in ('object', 'null') then
			raise exception 'Invalid SMS categories payload.' using errcode = '22023';
		end if;
		v_categories := case
			when jsonb_typeof(v_sms_input -> 'categories') = 'object' then v_sms_input -> 'categories'
			else '{}'::jsonb
		end;
		if exists (
			select 1
			from jsonb_object_keys(v_categories) as cat_keys(key_name)
			where cat_keys.key_name not in (
				'ride_reminders',
				'volunteer_reminders',
				'admin_messages',
				'bike_valet_messages'
			)
		) then
			raise exception 'Unexpected key in SMS categories payload.' using errcode = '22023';
		end if;
		if ((v_categories ? 'ride_reminders') and jsonb_typeof(v_categories -> 'ride_reminders') not in ('boolean', 'null'))
			or ((v_categories ? 'volunteer_reminders') and jsonb_typeof(v_categories -> 'volunteer_reminders') not in ('boolean', 'null'))
			or ((v_categories ? 'admin_messages') and jsonb_typeof(v_categories -> 'admin_messages') not in ('boolean', 'null'))
			or ((v_categories ? 'bike_valet_messages') and jsonb_typeof(v_categories -> 'bike_valet_messages') not in ('boolean', 'null')) then
			raise exception 'Invalid SMS category flag.' using errcode = '22023';
		end if;
		v_ride_reminders := coalesce((v_categories ->> 'ride_reminders')::boolean, false);
		v_volunteer_reminders := coalesce((v_categories ->> 'volunteer_reminders')::boolean, false);
		v_admin_messages := coalesce((v_categories ->> 'admin_messages')::boolean, false);
		v_bike_valet_messages := coalesce((v_categories ->> 'bike_valet_messages')::boolean, false);

		v_phone_for_subscription := '';
		if not v_is_explicit_clear and v_raw_sms_phone <> '' then
			v_sms_digits := regexp_replace(v_raw_sms_phone, '\D', '', 'g');
			if left(v_raw_sms_phone, 1) = '+' then
				if length(v_sms_digits) between 8 and 15 and left(v_sms_digits, 1) <> '0' then
					v_phone_for_subscription := '+' || v_sms_digits;
				else
					raise exception 'Enter a valid mobile number.' using errcode = '22023';
				end if;
			elsif length(v_sms_digits) = 10 then
				v_phone_for_subscription := '+1' || v_sms_digits;
			elsif length(v_sms_digits) = 11 and left(v_sms_digits, 1) = '1' then
				v_phone_for_subscription := '+' || v_sms_digits;
			else
				raise exception 'Enter a valid mobile number.' using errcode = '22023';
			end if;

			if v_active_requested
				and not (v_ride_reminders or v_volunteer_reminders or v_admin_messages or v_bike_valet_messages) then
				raise exception 'Select at least one SMS category before enabling active SMS.' using errcode = '22023';
			end if;
		elsif not v_is_explicit_clear and v_active_requested then
			raise exception 'Enter a valid mobile number before enabling SMS updates.' using errcode = '22023';
		end if;
	end if;

	-- Serialize concurrent workspace saves for the same rider.
	perform pg_advisory_xact_lock(hashtextextended('profile_workspace:' || p_user_id::text, 0));

	select *
	into v_current_profile
	from public.profiles
	where user_id = p_user_id
	for update;
	v_has_current_profile := found;

	select *
	into v_current_road_id
	from public.road_id_profiles
	where user_id = p_user_id
	for update;
	v_has_current_road_id := found;

	perform 1
	from public.emergency_contacts
	where profile_id = p_user_id
	for update;

	if v_has_sms_plan then
		select *
		into v_existing_sms
		from public.sms_subscriptions
		where user_id = p_user_id
		for update;
		v_has_existing_sms := found;
	end if;

	-- 1. SMS preferences, consent audit events, thread closures, and outbox updates
	if v_has_sms_plan then
		if v_is_explicit_clear and v_has_existing_sms then
			update public.sms_outbox
			set status = 'cancelled',
				locked_at = null,
				last_error = 'Cancelled because the SMS phone number was removed.',
				updated_at = v_now
			where phone_e164 = v_existing_sms.phone_e164
				and status in ('queued', 'sending');

			update public.sms_threads
			set status = 'closed',
				updated_at = v_now
			where user_id = p_user_id
				and phone_e164 = v_existing_sms.phone_e164
				and status = 'open';

			insert into public.sms_consent_events (
				subscription_id,
				user_id,
				phone_e164,
				event_type,
				status,
				consent_version,
				consent_text,
				source,
				created_at
			) values (
				v_existing_sms.id,
				p_user_id,
				v_existing_sms.phone_e164,
				'web_pause',
				'paused',
				coalesce(nullif(v_existing_sms.consent_version, ''), v_consent_version),
				coalesce(nullif(v_existing_sms.consent_text, ''), v_consent_text),
				v_consent_source,
				v_now
			);

			delete from public.sms_subscriptions
			where id = v_existing_sms.id;

			v_has_sms_subscription := false;
			v_sms_subscription_json := null;
		elsif not v_is_explicit_clear and v_phone_for_subscription <> '' then
			v_next_sms_status := case
				when v_has_existing_sms and v_existing_sms.status = 'blocked'
					then 'blocked'::public.sms_subscription_status
				when v_active_requested
					then 'active'::public.sms_subscription_status
				when v_has_existing_sms
					and v_existing_sms.status = 'unsubscribed'
					and v_existing_sms.phone_e164 = v_phone_for_subscription
					then 'unsubscribed'::public.sms_subscription_status
				else 'paused'::public.sms_subscription_status
			end;

			insert into public.sms_subscriptions (
				user_id,
				phone_e164,
				status,
				ride_reminders,
				volunteer_reminders,
				admin_messages,
				bike_valet_messages,
				consent_version,
				consent_text,
				consent_source,
				phone_verified_at,
				verification_code_hash,
				verification_expires_at,
				verification_attempts,
				verification_last_sent_at,
				opted_in_at,
				opted_out_at,
				updated_at
			) values (
				p_user_id,
				v_phone_for_subscription,
				v_next_sms_status,
				v_ride_reminders,
				v_volunteer_reminders,
				v_admin_messages,
				v_bike_valet_messages,
				case
					when v_active_requested then v_consent_version
					else coalesce(nullif(v_existing_sms.consent_version, ''), v_consent_version)
				end,
				case
					when v_active_requested then v_consent_text
					else coalesce(nullif(v_existing_sms.consent_text, ''), v_consent_text)
				end,
				case
					when v_active_requested then v_consent_source
					else coalesce(nullif(v_existing_sms.consent_source, ''), 'profile')
				end,
				null,
				null,
				null,
				0,
				null,
				case
					when v_active_requested and v_next_sms_status = 'active' then
						case
							when not v_has_existing_sms
								or v_existing_sms.status <> 'active'
								or v_existing_sms.phone_e164 is distinct from v_phone_for_subscription
								then v_now
							else coalesce(v_existing_sms.opted_in_at, v_now)
						end
					else v_existing_sms.opted_in_at
				end,
				case
					when v_active_requested then null
					else coalesce(v_existing_sms.opted_out_at, v_now)
				end,
				v_now
			)
			on conflict (user_id) do update
			set
				phone_e164 = excluded.phone_e164,
				status = excluded.status,
				ride_reminders = excluded.ride_reminders,
				volunteer_reminders = excluded.volunteer_reminders,
				admin_messages = excluded.admin_messages,
				bike_valet_messages = excluded.bike_valet_messages,
				consent_version = excluded.consent_version,
				consent_text = excluded.consent_text,
				consent_source = excluded.consent_source,
				phone_verified_at = excluded.phone_verified_at,
				verification_code_hash = excluded.verification_code_hash,
				verification_expires_at = excluded.verification_expires_at,
				verification_attempts = excluded.verification_attempts,
				verification_last_sent_at = excluded.verification_last_sent_at,
				opted_in_at = excluded.opted_in_at,
				opted_out_at = excluded.opted_out_at,
				updated_at = excluded.updated_at
			returning * into v_saved_sms;

			v_sms_changed := (
				not v_has_existing_sms
				or v_existing_sms.status is distinct from v_next_sms_status
				or v_existing_sms.phone_e164 is distinct from v_phone_for_subscription
				or v_existing_sms.ride_reminders is distinct from v_ride_reminders
				or v_existing_sms.volunteer_reminders is distinct from v_volunteer_reminders
				or v_existing_sms.admin_messages is distinct from v_admin_messages
				or v_existing_sms.bike_valet_messages is distinct from v_bike_valet_messages
			);

			if v_sms_changed then
				insert into public.sms_consent_events (
					subscription_id,
					user_id,
					phone_e164,
					event_type,
					status,
					consent_version,
					consent_text,
					source,
					created_at
				) values (
					v_saved_sms.id,
					p_user_id,
					v_phone_for_subscription,
					case when v_active_requested then 'web_opt_in' else 'web_pause' end,
					v_next_sms_status,
					v_consent_version,
					v_consent_text,
					case
						when v_active_requested or v_source_provided then v_consent_source
						else coalesce(nullif(v_existing_sms.consent_source, ''), 'profile')
					end,
					v_now
				);
			end if;

			if v_active_requested then
				update public.sms_outbox
				set status = 'cancelled',
					locked_at = null,
					last_error = 'SMS phone verification is no longer required.',
					updated_at = v_now
				where phone_e164 = v_phone_for_subscription
					and status in ('queued', 'sending')
					and metadata @> '{"purpose":"sms_verification"}'::jsonb;

				if v_has_existing_sms and v_existing_sms.ride_reminders = true and not v_ride_reminders then
					update public.sms_outbox
					set status = 'cancelled',
						locked_at = null,
						last_error = 'Cancelled because ride reminders were turned off.',
						updated_at = v_now
					where phone_e164 = v_phone_for_subscription
						and kind = 'ride_reminder'
						and status = 'queued';
				end if;
			end if;

			if v_has_existing_sms
				and v_existing_sms.phone_e164 is not null
				and v_existing_sms.phone_e164 <> v_phone_for_subscription then
				update public.sms_outbox
				set status = 'cancelled',
					locked_at = null,
					last_error = 'Cancelled because the SMS phone number changed.',
					updated_at = v_now
				where phone_e164 = v_existing_sms.phone_e164
					and status in ('queued', 'sending');

				update public.sms_threads
				set status = 'closed',
					updated_at = v_now
				where user_id = p_user_id
					and phone_e164 = v_existing_sms.phone_e164
					and status = 'open';
			end if;

			if not v_active_requested then
				update public.sms_outbox
				set status = 'cancelled',
					locked_at = null,
					last_error = 'Cancelled from SMS preferences.',
					updated_at = v_now
				where phone_e164 = v_phone_for_subscription
					and status in ('queued', 'sending');
			end if;

			if v_active_requested
				and v_next_sms_status = 'active'
				and (
					not v_has_existing_sms
					or v_existing_sms.status <> 'active'
					or v_existing_sms.phone_e164 is distinct from v_phone_for_subscription
				) then
				perform pg_advisory_xact_lock(hashtextextended(v_phone_for_subscription, 0));

				select *
				into v_thread
				from public.sms_threads
				where phone_e164 = v_phone_for_subscription
					and context_key = 'general'
					and status = 'open'
				limit 1
				for update;

				if not found then
					insert into public.sms_threads (
						phone_e164,
						user_id,
						context_key,
						subject,
						status,
						last_message_at,
						created_at,
						updated_at
					) values (
						v_phone_for_subscription,
						p_user_id,
						'general',
						'SMS subscription',
						'open',
						v_now,
						v_now,
						v_now
					)
					on conflict (phone_e164, context_key) where (status = 'open') do update
					set
						user_id = coalesce(public.sms_threads.user_id, excluded.user_id),
						updated_at = case
							when public.sms_threads.user_id is null then v_now
							else public.sms_threads.updated_at
						end
					returning * into v_thread;
				elsif v_thread.user_id is null then
					update public.sms_threads
					set user_id = p_user_id,
						updated_at = v_now
					where id = v_thread.id
					returning * into v_thread;
				end if;

				insert into public.sms_thread_members (thread_id, user_id)
				select v_thread.id, p.user_id
				from public.profiles p
				where p.admin = true
					and p.user_id is not null
				limit 100
				on conflict (thread_id, user_id) do nothing;

				v_dedupe_key := 'sms-opt-in:' || p_user_id::text || ':' || v_phone_for_subscription || ':' || v_consent_version;
				v_outbox_id := null;

				insert into public.sms_outbox (
					subscription_id,
					thread_id,
					user_id,
					phone_e164,
					kind,
					body,
					dedupe_key,
					created_by_user_id,
					metadata
				) values (
					v_saved_sms.id,
					v_thread.id,
					p_user_id,
					v_phone_for_subscription,
					'opt_in',
					v_welcome_body,
					v_dedupe_key,
					p_user_id,
					jsonb_build_object('segments', v_welcome_segments)
				)
				on conflict (dedupe_key) do nothing
				returning id into v_outbox_id;

				if v_outbox_id is not null then
					v_welcome_queued := true;
				else
					update public.sms_outbox
					set status = 'queued',
						scheduled_at = v_now,
						attempts = 0,
						locked_at = null,
						sent_at = null,
						provider_message_id = null,
						provider_status = null,
						last_error = null,
						updated_at = v_now
					where dedupe_key = v_dedupe_key
						and status = 'failed'
						and kind = 'opt_in'
					returning id into v_outbox_id;

					v_welcome_queued := (v_outbox_id is not null);
				end if;
			end if;

			v_has_sms_subscription := true;
			v_sms_subscription_json := to_jsonb(v_saved_sms);
		else
			v_has_sms_subscription := v_has_existing_sms;
			v_sms_subscription_json := case
				when v_has_existing_sms then to_jsonb(v_existing_sms)
				else null
			end;
		end if;
	end if;

	-- 2. Road ID emergency profile upsert
	v_effective_name := left(
		btrim(coalesce(v_safety_input ->> 'effective_name', v_profile_full_name, '')),
		200
	);

	if v_safety_input ? 'effective_phone' then
		v_raw_effective_phone := btrim(coalesce(v_safety_input ->> 'effective_phone', ''));
		if length(v_raw_effective_phone) > 64 then
			raise exception 'Emergency card phone number is too long.' using errcode = '22023';
		end if;
		if v_raw_effective_phone = '' then
			v_effective_phone := '';
		elsif not v_has_phone_input
			and v_raw_effective_phone in (
				btrim(coalesce(v_current_profile.phone, '')),
				btrim(coalesce(v_current_road_id.phone, ''))
			) then
			v_effective_phone := v_raw_effective_phone;
		else
			if v_raw_effective_phone !~ '^[+0-9().\-\s]+$'
				or position('+' in substr(v_raw_effective_phone, 2)) > 0 then
				raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
			end if;
			v_phone_digits := regexp_replace(v_raw_effective_phone, '\D', '', 'g');
			if length(v_phone_digits) not between 7 and 15 then
				raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
			end if;
			if left(v_raw_effective_phone, 1) = '+' then
				if length(v_phone_digits) between 8 and 15 and left(v_phone_digits, 1) <> '0' then
					v_effective_phone := '+' || v_phone_digits;
				else
					raise exception 'Enter a valid phone number for your Emergency ID card.' using errcode = '22023';
				end if;
			elsif length(v_phone_digits) = 10 then
				v_effective_phone := '+1' || v_phone_digits;
			elsif length(v_phone_digits) = 11 and left(v_phone_digits, 1) = '1' then
				v_effective_phone := '+' || v_phone_digits;
			else
				v_effective_phone := v_raw_effective_phone;
			end if;
		end if;
	elsif v_has_phone_input then
		v_effective_phone := coalesce(v_profile_phone, '');
	else
		v_effective_phone := left(
			btrim(
				coalesce(
					case
						when v_current_profile.phone is not null
							and btrim(v_current_profile.phone) <> ''
							and (
								v_has_current_road_id
								or (
									char_length(btrim(v_current_profile.phone)) <= 64
									and btrim(v_current_profile.phone) ~ '^[+0-9().\-\s]+$'
									and position('+' in substr(btrim(v_current_profile.phone), 2)) = 0
									and char_length(regexp_replace(v_current_profile.phone, '\D', '', 'g')) between 7 and 15
								)
							)
							then btrim(v_current_profile.phone)
						else null
					end,
					nullif(btrim(coalesce(v_current_road_id.phone, '')), ''),
					''
				)
			),
			64
		);
	end if;

	v_next_road_name := case
		when v_has_emergency_name then v_emergency_full_name
		when v_clear_emergency_name then null
		when v_has_current_road_id then v_current_road_id.full_name
		else null
	end;
	v_next_road_phone := case
		when v_has_emergency_phone then v_emergency_phone
		when v_clear_emergency_phone then null
		when v_has_current_road_id then v_current_road_id.phone
		else null
	end;

	if not v_has_blood_type then
		v_next_blood_type := case
			when v_has_current_road_id then v_current_road_id.blood_type
			else null
		end;
	end if;
	if not v_has_allergies then
		v_next_allergies := case
			when v_has_current_road_id then v_current_road_id.allergies
			else null
		end;
	end if;
	if not v_has_medication then
		v_next_medication := case
			when v_has_current_road_id then v_current_road_id.medication
			else null
		end;
	end if;

	v_should_write_road_id := (
		v_has_current_road_id
		or v_has_emergency_name
		or v_clear_emergency_name
		or v_has_emergency_phone
		or v_clear_emergency_phone
		or v_has_blood_type
		or v_has_allergies
		or v_has_medication
		or (v_has_contacts_list and jsonb_array_length(v_validated_contacts) > 0)
	);

	if v_should_write_road_id then
		insert into public.road_id_profiles (
			user_id,
			full_name,
			phone,
			blood_type,
			allergies,
			medication
		) values (
			p_user_id,
			v_next_road_name,
			v_next_road_phone,
			v_next_blood_type,
			v_next_allergies,
			v_next_medication
		)
		on conflict (user_id) do update
		set
			full_name = excluded.full_name,
			phone = excluded.phone,
			blood_type = excluded.blood_type,
			allergies = excluded.allergies,
			medication = excluded.medication
		returning * into v_saved_road_id;
		v_has_saved_road_id := true;
	elsif v_has_current_road_id then
		v_saved_road_id := v_current_road_id;
		v_has_saved_road_id := true;
	end if;

	-- 3. Emergency contacts reconciliation (deletes, updates, inserts)
	if v_has_contacts_list then
		select coalesce(array_agg(distinct ec.id), '{}'::bigint[])
		into v_retained_ids
		from public.emergency_contacts ec
		where ec.profile_id = p_user_id
			and exists (
				select 1
				from jsonb_array_elements(v_validated_contacts) elem
				where nullif(btrim(coalesce(elem ->> 'id', '')), '') = ec.id::text
			);

		delete from public.emergency_contacts ec
		where ec.profile_id = p_user_id
			and not (ec.id = any(v_retained_ids));

		for v_contact_elem in
			select value from jsonb_array_elements(v_validated_contacts)
		loop
			v_contact_id_text := nullif(btrim(coalesce(v_contact_elem ->> 'id', '')), '');
			v_contact_name := v_contact_elem ->> 'contact_name';
			v_contact_phone := v_contact_elem ->> 'contact_phone';
			v_contact_relationship := v_contact_elem ->> 'contact_relationship';

			if v_contact_id_text is not null
				and not (v_contact_id_text = any(v_seen_ids))
				and exists (
					select 1
					from public.emergency_contacts ec
					where ec.profile_id = p_user_id
						and ec.id::text = v_contact_id_text
				) then
				v_seen_ids := array_append(v_seen_ids, v_contact_id_text);

				update public.emergency_contacts ec
				set
					contact_name = v_contact_name,
					contact_phone = v_contact_phone,
					contact_relationship = v_contact_relationship
				where ec.profile_id = p_user_id
					and ec.id::text = v_contact_id_text;
			else
				insert into public.emergency_contacts (
					profile_id,
					contact_name,
					contact_phone,
					contact_relationship
				) values (
					p_user_id,
					v_contact_name,
					v_contact_phone,
					v_contact_relationship
				);
			end if;
		end loop;
	end if;

	select coalesce(
		jsonb_agg(
			jsonb_build_object(
				'id', ec.id,
				'profile_id', ec.profile_id,
				'contact_name', coalesce(ec.contact_name, ''),
				'contact_phone', coalesce(ec.contact_phone, ''),
				'contact_relationship', coalesce(ec.contact_relationship, '')
			)
			order by ec.id asc
		),
		'[]'::jsonb
	)
	into v_saved_contacts_json
	from public.emergency_contacts ec
	where ec.profile_id = p_user_id;

	if jsonb_array_length(v_saved_contacts_json) > 0 then
		v_primary_contact_name := nullif(btrim(coalesce(v_saved_contacts_json -> 0 ->> 'contact_name', '')), '');
		v_primary_contact_phone := nullif(btrim(coalesce(v_saved_contacts_json -> 0 ->> 'contact_phone', '')), '');
	end if;

	-- 4. Rider profile upsert (preserving privileged admin & email fields and sibling metadata keys)
	v_base_metadata := case
		when v_has_current_profile and jsonb_typeof(v_current_profile.metadata) = 'object'
			then v_current_profile.metadata
		else '{}'::jsonb
	end;
	if v_sanitized_rc is not null then
		v_next_metadata := jsonb_set(
			v_base_metadata,
			'{recommendation_context}',
			v_sanitized_rc,
			true
		);
	else
		v_next_metadata := v_base_metadata;
	end if;

	if v_has_current_profile then
		update public.profiles p
		set
			full_name = case when v_has_full_name_input then v_profile_full_name else p.full_name end,
			avatar_url = case when v_has_avatar_input then v_profile_avatar_url else p.avatar_url end,
			bio = case when v_has_bio_input then v_profile_bio else p.bio end,
			metadata = v_next_metadata,
			phone = case when v_has_phone_input then v_profile_phone else p.phone end,
			emergency_contact_name = case when v_has_contacts_list then v_primary_contact_name else p.emergency_contact_name end,
			emergency_contact_phone = case when v_has_contacts_list then v_primary_contact_phone else p.emergency_contact_phone end,
			updated_at = v_now
		where p.user_id = p_user_id
		returning * into v_saved_profile;
	else
		insert into public.profiles (
			user_id,
			full_name,
			avatar_url,
			bio,
			metadata,
			phone,
			emergency_contact_name,
			emergency_contact_phone,
			updated_at
		) values (
			p_user_id,
			v_profile_full_name,
			v_profile_avatar_url,
			v_profile_bio,
			v_next_metadata,
			case when v_has_phone_input then v_profile_phone else null end,
			case when v_has_contacts_list then v_primary_contact_name else null end,
			case when v_has_contacts_list then v_primary_contact_phone else null end,
			v_now
		)
		returning * into v_saved_profile;
	end if;

	select coalesce(
		jsonb_agg(
			jsonb_build_object(
				'code', q.code,
				'created_at', q.created_at
			)
			order by q.created_at asc nulls last, q.code asc
		),
		'[]'::jsonb
	)
	into v_linked_codes_json
	from public.qr_codes q
	where q.profile_id = p_user_id
		and q.code is not null
		and btrim(q.code) <> '';

	return jsonb_build_object(
		'profile', jsonb_build_object(
			'id', v_saved_profile.id,
			'user_id', v_saved_profile.user_id,
			'full_name', v_saved_profile.full_name,
			'avatar_url', v_saved_profile.avatar_url,
			'bio', v_saved_profile.bio,
			'email', v_saved_profile.email,
			'phone', v_saved_profile.phone,
			'emergency_contact_name', v_saved_profile.emergency_contact_name,
			'emergency_contact_phone', v_saved_profile.emergency_contact_phone,
			'admin', v_saved_profile.admin,
			'metadata', v_saved_profile.metadata,
			'updated_at', v_saved_profile.updated_at,
			'created_at', v_saved_profile.created_at
		),
		'road_id_profile', case
			when v_has_saved_road_id then jsonb_build_object(
				'user_id', v_saved_road_id.user_id,
				'full_name', v_saved_road_id.full_name,
				'phone', v_saved_road_id.phone,
				'blood_type', v_saved_road_id.blood_type,
				'allergies', v_saved_road_id.allergies,
				'medication', v_saved_road_id.medication,
				'created_at', v_saved_road_id.created_at
			)
			else null
		end,
		'emergency_contacts', v_saved_contacts_json,
		'linked_codes', v_linked_codes_json,
		'sms_subscription', v_sms_subscription_json,
		'has_sms_subscription', v_has_sms_subscription,
		'welcome_queued', v_welcome_queued
	);
end;
$function$;

revoke all on function public.save_unified_profile_workspace(uuid, jsonb)
	from public, anon, authenticated;
grant execute on function public.save_unified_profile_workspace(uuid, jsonb)
	to service_role;

-- Harden remaining service_role Road ID claim/unlink RPCs with defense-in-depth
-- caller role checks, auth.users verification, and seed_full_name / seed_phone validation.
create or replace function public.claim_road_id_code(
	target_code text,
	claimant_user_id uuid,
	seed_full_name text default null,
	seed_phone text default null
)
returns table(status text, code text, profile_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_ws constant text := E' \t\n\r\f\v';
	v_caller_role text := coalesce(nullif((select auth.role()), ''), current_user);
	v_code text := btrim(coalesce(target_code, ''), v_ws);
	v_raw_seed_name text := btrim(coalesce(seed_full_name, ''), v_ws);
	v_raw_seed_phone text := btrim(coalesce(seed_phone, ''), v_ws);
	v_seed_digits text;
	v_normalized_seed_phone text := null;
	v_qr record;
	v_profile_name text;
	v_profile_phone text;
begin
	if v_caller_role not in ('service_role', 'supabase_admin', 'postgres') then
		raise exception 'Road ID claim writes require service_role.' using errcode = '42501';
	end if;

	if claimant_user_id is null or v_code = '' or v_code !~ '^[A-Za-z0-9_-]{4,64}$' then
		return query select 'invalid'::text, v_code, null::uuid;
		return;
	end if;

	if length(v_raw_seed_name) > 200 then
		return query select 'invalid'::text, v_code, null::uuid;
		return;
	end if;

	if v_raw_seed_phone <> '' then
		if length(v_raw_seed_phone) > 64
			or v_raw_seed_phone !~ '^[+0-9().\-\s]+$'
			or position('+' in substr(v_raw_seed_phone, 2)) > 0 then
			return query select 'invalid'::text, v_code, null::uuid;
			return;
		end if;
		v_seed_digits := regexp_replace(v_raw_seed_phone, '\D', '', 'g');
		if length(v_seed_digits) not between 7 and 15 then
			return query select 'invalid'::text, v_code, null::uuid;
			return;
		end if;
		if left(v_raw_seed_phone, 1) = '+' then
			if length(v_seed_digits) between 8 and 15 and left(v_seed_digits, 1) <> '0' then
				v_normalized_seed_phone := '+' || v_seed_digits;
			else
				return query select 'invalid'::text, v_code, null::uuid;
				return;
			end if;
		elsif length(v_seed_digits) = 10 then
			v_normalized_seed_phone := '+1' || v_seed_digits;
		elsif length(v_seed_digits) = 11 and left(v_seed_digits, 1) = '1' then
			v_normalized_seed_phone := '+' || v_seed_digits;
		else
			v_normalized_seed_phone := v_raw_seed_phone;
		end if;
	end if;

	if not exists (select 1 from auth.users u where u.id = claimant_user_id) then
		return query select 'invalid'::text, v_code, null::uuid;
		return;
	end if;

	select q.code, q.profile_id
	into v_qr
	from public.qr_codes q
	where q.code = v_code
	for update;

	if not found then
		return query select 'not_found'::text, v_code, null::uuid;
		return;
	end if;

	if v_qr.profile_id is not null and v_qr.profile_id <> claimant_user_id then
		return query select 'conflict'::text, v_qr.code, null::uuid;
		return;
	end if;

	select
		case
			when position('@' in coalesce(p.full_name, '')) > 0 then null
			else nullif(left(btrim(p.full_name, v_ws), 200), '')
		end,
		case
			when p.phone is not null
				and btrim(p.phone, v_ws) <> ''
				and char_length(btrim(p.phone, v_ws)) <= 64
				and btrim(p.phone, v_ws) ~ '^[+0-9().\-\s]+$'
				and position('+' in substr(btrim(p.phone, v_ws), 2)) = 0
				and char_length(regexp_replace(p.phone, '\D', '', 'g')) between 7 and 15
				then btrim(p.phone, v_ws)
			else null
		end
	into v_profile_name, v_profile_phone
	from public.profiles p
	where p.user_id = claimant_user_id;

	v_profile_name := coalesce(
		case
			when position('@' in v_raw_seed_name) > 0 then null
			else nullif(v_raw_seed_name, '')
		end,
		v_profile_name
	);
	v_profile_phone := coalesce(v_normalized_seed_phone, v_profile_phone);

	insert into public.road_id_profiles (user_id, full_name, phone)
	values (claimant_user_id, v_profile_name, v_profile_phone)
	on conflict (user_id) do update
	set
		full_name = case
			when public.road_id_profiles.full_name is null then excluded.full_name
			when position('@' in public.road_id_profiles.full_name) > 0 then coalesce(excluded.full_name, '')
			when btrim(public.road_id_profiles.full_name, v_ws) = '' then ''
			else public.road_id_profiles.full_name
		end,
		phone = case
			when public.road_id_profiles.phone is null then excluded.phone
			when btrim(public.road_id_profiles.phone, v_ws) = '' then ''
			else public.road_id_profiles.phone
		end;

	if v_qr.profile_id = claimant_user_id then
		return query select 'already_owned'::text, v_qr.code, claimant_user_id;
		return;
	end if;

	update public.qr_codes q
	set profile_id = claimant_user_id
	where q.code = v_qr.code
		and q.profile_id is null;

	return query select 'claimed'::text, v_qr.code, claimant_user_id;
end;
$function$;

revoke all on function public.claim_road_id_code(text, uuid, text, text)
	from public, anon, authenticated;
grant execute on function public.claim_road_id_code(text, uuid, text, text)
	to service_role;

create or replace function public.unlink_road_id_code(
	target_code text,
	owner_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_caller_role text := coalesce(nullif((select auth.role()), ''), current_user);
	v_code text := btrim(coalesce(target_code, ''));
	updated_rows integer;
begin
	if v_caller_role not in ('service_role', 'supabase_admin', 'postgres') then
		raise exception 'Road ID unlink writes require service_role.' using errcode = '42501';
	end if;

	if owner_user_id is null or v_code = '' or v_code !~ '^[A-Za-z0-9_-]{4,64}$' then
		return false;
	end if;

	perform 1
	from public.qr_codes q
	where q.code = v_code
		and q.profile_id = owner_user_id
	for update;

	if not found then
		return false;
	end if;

	update public.qr_codes q
	set profile_id = null
	where q.code = v_code
		and q.profile_id = owner_user_id;

	get diagnostics updated_rows = row_count;
	return updated_rows = 1;
end;
$function$;

revoke all on function public.unlink_road_id_code(text, uuid)
	from public, anon, authenticated;
grant execute on function public.unlink_road_id_code(text, uuid)
	to service_role;

-- Enforce database-level validation across service_role-writable profile, Road ID,
-- emergency contact, and SMS tables. For `profiles` and `road_id_profiles`, validate
-- each field on INSERT or when its value changes (`NEW.<col> IS DISTINCT FROM OLD.<col>`)
-- so pre-existing legacy rows (e.g. a legacy nonconforming `emergency_contact_phone`)
-- never block unrelated updates such as avatar uploads or bio saves, while any newly
-- inserted or modified invalid value fails with SQLSTATE `23514` (`check_violation`).
alter table public.profiles
	drop constraint if exists profiles_avatar_url_http_check;
alter table public.profiles
	drop constraint if exists profiles_phone_format_check;
alter table public.profiles
	drop constraint if exists profiles_emergency_phone_format_check;

create or replace function public.validate_profile_field_formats()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
begin
	if tg_op = 'INSERT' or new.avatar_url is distinct from old.avatar_url then
		if new.avatar_url is not null
			and btrim(new.avatar_url) <> ''
			and not (char_length(new.avatar_url) <= 2000 and new.avatar_url ~* '^https?://') then
			raise exception 'new row for relation "profiles" violates check constraint "profiles_avatar_url_http_check"'
				using errcode = '23514',
					constraint = 'profiles_avatar_url_http_check',
					table = 'profiles',
					schema = 'public';
		end if;
	end if;

	if tg_op = 'INSERT' or new.phone is distinct from old.phone then
		if new.phone is not null
			and btrim(new.phone) <> ''
			and not (
				char_length(new.phone) <= 64
				and new.phone ~ '^[+0-9().\-\s]+$'
				and position('+' in substr(btrim(new.phone), 2)) = 0
				and char_length(regexp_replace(new.phone, '\D', '', 'g')) between 7 and 15
			) then
			raise exception 'new row for relation "profiles" violates check constraint "profiles_phone_format_check"'
				using errcode = '23514',
					constraint = 'profiles_phone_format_check',
					table = 'profiles',
					schema = 'public';
		end if;
	end if;

	if tg_op = 'INSERT' or new.emergency_contact_phone is distinct from old.emergency_contact_phone then
		if new.emergency_contact_phone is not null
			and btrim(new.emergency_contact_phone) <> ''
			and not (
				char_length(new.emergency_contact_phone) <= 64
				and new.emergency_contact_phone ~ '^[+0-9().\-\s]+$'
				and position('+' in substr(btrim(new.emergency_contact_phone), 2)) = 0
				and char_length(regexp_replace(new.emergency_contact_phone, '\D', '', 'g')) between 7 and 15
			) then
			raise exception 'new row for relation "profiles" violates check constraint "profiles_emergency_phone_format_check"'
				using errcode = '23514',
					constraint = 'profiles_emergency_phone_format_check',
					table = 'profiles',
					schema = 'public';
		end if;
	end if;

	return new;
end;
$function$;

revoke all on function public.validate_profile_field_formats()
	from public, anon, authenticated, service_role;

drop trigger if exists validate_profile_field_formats on public.profiles;
create trigger validate_profile_field_formats
	before insert or update on public.profiles
	for each row execute function public.validate_profile_field_formats();

alter table public.road_id_profiles
	drop constraint if exists road_id_profiles_blood_type_check;
alter table public.road_id_profiles
	drop constraint if exists road_id_profiles_phone_format_check;
alter table public.road_id_profiles
	drop constraint if exists road_id_profiles_length_check;

create or replace function public.validate_road_id_profile_formats()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_ws constant text := E' \t\n\r\f\v';
begin
	if tg_op = 'INSERT' or new.blood_type is distinct from old.blood_type then
		if new.blood_type is not null
			and btrim(new.blood_type, v_ws) not in ('', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-') then
			raise exception 'new row for relation "road_id_profiles" violates check constraint "road_id_profiles_blood_type_check"'
				using errcode = '23514',
					constraint = 'road_id_profiles_blood_type_check',
					table = 'road_id_profiles',
					schema = 'public';
		end if;
	end if;

	if tg_op = 'INSERT' or new.phone is distinct from old.phone then
		if new.phone is not null
			and btrim(new.phone, v_ws) <> ''
			and not (
				char_length(new.phone) <= 64
				and new.phone ~ '^[+0-9().\-\s]+$'
				and position('+' in substr(btrim(new.phone, v_ws), 2)) = 0
				and char_length(regexp_replace(new.phone, '\D', '', 'g')) between 7 and 15
			) then
			raise exception 'new row for relation "road_id_profiles" violates check constraint "road_id_profiles_phone_format_check"'
				using errcode = '23514',
					constraint = 'road_id_profiles_phone_format_check',
					table = 'road_id_profiles',
					schema = 'public';
		end if;
	end if;

	if (
		(tg_op = 'INSERT' or new.full_name is distinct from old.full_name)
		and new.full_name is not null
		and char_length(new.full_name) > 200
	) or (
		(tg_op = 'INSERT' or new.allergies is distinct from old.allergies)
		and new.allergies is not null
		and char_length(new.allergies) > 2000
	) or (
		(tg_op = 'INSERT' or new.medication is distinct from old.medication)
		and new.medication is not null
		and char_length(new.medication) > 2000
	) then
		raise exception 'new row for relation "road_id_profiles" violates check constraint "road_id_profiles_length_check"'
			using errcode = '23514',
				constraint = 'road_id_profiles_length_check',
				table = 'road_id_profiles',
				schema = 'public';
	end if;

	return new;
end;
$function$;

revoke all on function public.validate_road_id_profile_formats()
	from public, anon, authenticated, service_role;

drop trigger if exists validate_road_id_profile_formats on public.road_id_profiles;
create trigger validate_road_id_profile_formats
	before insert or update on public.road_id_profiles
	for each row execute function public.validate_road_id_profile_formats();

alter table public.emergency_contacts
	drop constraint if exists emergency_contacts_fields_check;
alter table public.emergency_contacts
	add constraint emergency_contacts_fields_check
	check (
		btrim(contact_name) <> ''
		and char_length(contact_name) <= 200
		and char_length(contact_phone) <= 64
		and contact_phone ~ '^[+0-9().\-\s]+$'
		and position('+' in substr(btrim(contact_phone), 2)) = 0
		and char_length(regexp_replace(contact_phone, '\D', '', 'g')) between 7 and 15
		and (contact_relationship is null or char_length(contact_relationship) <= 120)
	) not valid;

alter table public.sms_subscriptions
	drop constraint if exists sms_subscriptions_consent_source_check;
alter table public.sms_subscriptions
	add constraint sms_subscriptions_consent_source_check
	check (
		consent_source is null
		or consent_source in (
			'profile',
			'ride-rsvp',
			'ride-rsvp-admin-messages',
			'volunteer-signup',
			'volunteer-signup-admin-messages',
			'volunteer-management',
			'signalwire-inbound'
		)
	) not valid;

alter table public.sms_consent_events
	drop constraint if exists sms_consent_events_source_check;
alter table public.sms_consent_events
	add constraint sms_consent_events_source_check
	check (
		source is null
		or source in (
			'profile',
			'ride-rsvp',
			'ride-rsvp-admin-messages',
			'volunteer-signup',
			'volunteer-signup-admin-messages',
			'volunteer-management',
			'signalwire-inbound'
		)
	) not valid;

-- Align RLS policies and table grants so server-managed SMS and QR tables deny
-- direct anon/authenticated writes at every layer.
drop policy if exists sms_subscriptions_insert_own on public.sms_subscriptions;
drop policy if exists sms_subscriptions_update_own on public.sms_subscriptions;

revoke insert, update, delete on table
	public.sms_subscriptions,
	public.sms_consent_events,
	public.sms_outbox,
	public.sms_threads,
	public.sms_thread_members,
	public.qr_codes
from public, anon, authenticated;
