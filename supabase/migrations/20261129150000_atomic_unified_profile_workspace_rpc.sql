-- Coordinate unified /profile workspace writes across sms_subscriptions,
-- sms_consent_events, sms_outbox, sms_threads, sms_thread_members,
-- road_id_profiles, emergency_contacts, and profiles inside a single
-- database transaction so mid-save failures roll back all prior writes.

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
	v_caller_uid uuid := (select auth.uid());
	v_is_privileged_caller boolean := v_caller_role in ('service_role', 'supabase_admin', 'postgres');
	v_now timestamptz := timezone('utc', now());

	v_profile_input jsonb := coalesce(p_payload -> 'profile', '{}'::jsonb);
	v_safety_input jsonb := coalesce(p_payload -> 'safety', '{}'::jsonb);
	v_has_sms_plan boolean := (
		p_payload is not null
		and (p_payload ? 'sms')
		and p_payload -> 'sms' is not null
		and jsonb_typeof(p_payload -> 'sms') = 'object'
	);
	v_sms_input jsonb := case when v_has_sms_plan then p_payload -> 'sms' else '{}'::jsonb end;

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
	v_phone_for_subscription text;
	v_active_requested boolean;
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
	v_has_phone_input boolean;
	v_profile_phone text;
	v_effective_name text;
	v_effective_phone text;
	v_allow_blank_identity boolean;
	v_has_emergency_name boolean;
	v_emergency_full_name text;
	v_has_emergency_phone boolean;
	v_emergency_phone text;
	v_has_medical_fields boolean;
	v_has_contacts_list boolean;
	v_next_road_name text;
	v_next_road_phone text;
	v_next_blood_type text;
	v_next_allergies text;
	v_next_medication text;
	v_should_write_road_id boolean;

	v_contacts_input jsonb;
	v_retained_ids bigint[] := '{}'::bigint[];
	v_seen_ids text[] := '{}'::text[];
	v_contact_elem jsonb;
	v_contact_id_text text;
	v_contact_name text;
	v_contact_phone text;
	v_contact_relationship text;
	v_saved_contacts_json jsonb := '[]'::jsonb;
	v_primary_contact_name text := null;
	v_primary_contact_phone text := null;

	v_profile_full_name text;
	v_profile_avatar_url text;
	v_profile_bio text;
	v_base_metadata jsonb;
	v_next_metadata jsonb;
	v_linked_codes_json jsonb := '[]'::jsonb;
begin
	if p_user_id is null then
		raise exception 'User ID is required.' using errcode = '22023';
	end if;

	if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
		raise exception 'Invalid profile workspace payload.' using errcode = '22023';
	end if;

	if not v_is_privileged_caller then
		if v_caller_uid is null or p_user_id is distinct from v_caller_uid then
			raise exception 'Not authorized to modify this profile.' using errcode = '42501';
		end if;
		if v_has_sms_plan then
			raise exception 'SMS preference writes require service_role.' using errcode = '42501';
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
		v_is_explicit_clear := coalesce((v_sms_input ->> 'is_explicit_profile_phone_clear')::boolean, false);
		v_phone_for_subscription := btrim(coalesce(v_sms_input ->> 'phone_for_subscription', ''));
		v_active_requested := coalesce((v_sms_input ->> 'active_requested')::boolean, false);
		v_consent_source := coalesce(nullif(btrim(v_sms_input ->> 'consent_source'), ''), 'profile');
		v_source_provided := coalesce((v_sms_input ->> 'source_provided')::boolean, false);
		v_consent_version := coalesce(nullif(btrim(v_sms_input ->> 'consent_version'), ''), '2026-09-23');
		v_consent_text := coalesce(
			nullif(btrim(v_sms_input ->> 'consent_text'), ''),
			'By checking the SMS consent box or selecting “Agree & enable SMS,” I agree to receive recurring 3 Feet Please SMS messages about the categories I select. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help.'
		);
		v_welcome_body := coalesce(
			nullif(btrim(v_sms_input ->> 'welcome_body'), ''),
			'3FP: You are subscribed to selected updates. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.'
		);
		v_welcome_segments := greatest(1, coalesce((v_sms_input ->> 'welcome_segments')::integer, 1));
		v_categories := coalesce(v_sms_input -> 'categories', '{}'::jsonb);
		v_ride_reminders := coalesce((v_categories ->> 'ride_reminders')::boolean, false);
		v_volunteer_reminders := coalesce((v_categories ->> 'volunteer_reminders')::boolean, false);
		v_admin_messages := coalesce((v_categories ->> 'admin_messages')::boolean, false);
		v_bike_valet_messages := coalesce((v_categories ->> 'bike_valet_messages')::boolean, false);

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
	v_has_phone_input := coalesce((v_profile_input ->> 'has_phone_input')::boolean, false);
	v_profile_phone := nullif(btrim(coalesce(v_profile_input ->> 'phone', '')), '');
	v_effective_name := left(btrim(coalesce(v_safety_input ->> 'effective_name', v_profile_input ->> 'full_name', '')), 200);
	v_effective_phone := left(
		btrim(
			case
				when v_safety_input ? 'effective_phone' then coalesce(v_safety_input ->> 'effective_phone', '')
				when v_has_phone_input then coalesce(v_profile_phone, '')
				else coalesce(
					nullif(btrim(coalesce(v_current_profile.phone, '')), ''),
					nullif(btrim(coalesce(v_current_road_id.phone, '')), ''),
					''
				)
			end
		),
		64
	);

	v_allow_blank_identity := coalesce((v_safety_input ->> 'allow_blank_identity')::boolean, false);
	v_has_emergency_name := coalesce((v_safety_input ->> 'has_emergency_name')::boolean, false);
	v_emergency_full_name := left(btrim(coalesce(v_safety_input ->> 'emergency_full_name', '')), 200);
	v_has_emergency_phone := coalesce((v_safety_input ->> 'has_emergency_phone')::boolean, false);
	v_emergency_phone := left(btrim(coalesce(v_safety_input ->> 'emergency_phone', '')), 64);
	v_has_medical_fields := coalesce((v_safety_input ->> 'has_medical_fields')::boolean, false);
	v_has_contacts_list := coalesce((v_safety_input ->> 'has_contacts_list')::boolean, false);

	v_next_road_name := coalesce(
		case
			when v_has_emergency_name then coalesce(nullif(v_emergency_full_name, ''), v_effective_name)
			when v_allow_blank_identity then v_effective_name
			else coalesce(nullif(v_effective_name, ''), left(btrim(coalesce(v_current_road_id.full_name, '')), 200))
		end,
		''
	);
	v_next_road_phone := coalesce(
		case
			when v_has_emergency_phone then coalesce(nullif(v_emergency_phone, ''), v_effective_phone)
			when v_allow_blank_identity then v_effective_phone
			else coalesce(nullif(v_effective_phone, ''), left(btrim(coalesce(v_current_road_id.phone, '')), 64))
		end,
		''
	);

	if v_has_medical_fields then
		v_next_blood_type := left(btrim(coalesce(v_safety_input ->> 'blood_type', '')), 64);
		v_next_allergies := left(btrim(coalesce(v_safety_input ->> 'allergies', '')), 2000);
		v_next_medication := left(btrim(coalesce(v_safety_input ->> 'medication', '')), 2000);
	else
		v_next_blood_type := left(btrim(coalesce(v_current_road_id.blood_type, '')), 64);
		v_next_allergies := left(btrim(coalesce(v_current_road_id.allergies, '')), 2000);
		v_next_medication := left(btrim(coalesce(v_current_road_id.medication, '')), 2000);
	end if;

	v_should_write_road_id := (
		v_has_current_road_id
		or v_has_medical_fields
		or v_has_contacts_list
		or v_next_road_name <> ''
		or v_next_road_phone <> ''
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
		v_contacts_input := case
			when jsonb_typeof(v_safety_input -> 'emergency_contacts') = 'array'
				then v_safety_input -> 'emergency_contacts'
			else '[]'::jsonb
		end;

		select coalesce(array_agg(distinct ec.id), '{}'::bigint[])
		into v_retained_ids
		from public.emergency_contacts ec
		where ec.profile_id = p_user_id
			and exists (
				select 1
				from jsonb_array_elements(v_contacts_input) elem
				where nullif(btrim(coalesce(elem ->> 'id', '')), '') = ec.id::text
			);

		delete from public.emergency_contacts ec
		where ec.profile_id = p_user_id
			and not (ec.id = any(v_retained_ids));

		for v_contact_elem in
			select value from jsonb_array_elements(v_contacts_input)
		loop
			v_contact_id_text := nullif(btrim(coalesce(v_contact_elem ->> 'id', '')), '');
			v_contact_name := left(btrim(coalesce(v_contact_elem ->> 'contact_name', '')), 200);
			v_contact_phone := left(btrim(coalesce(v_contact_elem ->> 'contact_phone', '')), 64);
			v_contact_relationship := left(btrim(coalesce(v_contact_elem ->> 'contact_relationship', '')), 120);

			if v_contact_name = '' and v_contact_phone = '' and v_contact_relationship = '' then
				continue;
			end if;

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
	v_profile_full_name := nullif(left(btrim(coalesce(v_profile_input ->> 'full_name', '')), 120), '');
	v_profile_avatar_url := nullif(left(btrim(coalesce(v_profile_input ->> 'avatar_url', '')), 2000), '');
	v_profile_bio := nullif(left(btrim(coalesce(v_profile_input ->> 'bio', '')), 600), '');

	v_base_metadata := case
		when v_has_current_profile and jsonb_typeof(v_current_profile.metadata) = 'object'
			then v_current_profile.metadata
		else '{}'::jsonb
	end;
	if v_profile_input ? 'recommendation_context'
		and jsonb_typeof(v_profile_input -> 'recommendation_context') = 'object' then
		v_next_metadata := jsonb_set(
			v_base_metadata,
			'{recommendation_context}',
			v_profile_input -> 'recommendation_context',
			true
		);
	else
		v_next_metadata := v_base_metadata;
	end if;

	if v_has_current_profile then
		update public.profiles p
		set
			full_name = v_profile_full_name,
			avatar_url = v_profile_avatar_url,
			bio = v_profile_bio,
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
	to authenticated, service_role;
