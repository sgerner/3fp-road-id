begin;

do $$
declare
	fn_oid constant regprocedure := 'public.save_group_membership_program_bundle(uuid,jsonb,timestamp with time zone)'::regprocedure;
	public_execute boolean;
begin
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
		raise exception 'PUBLIC must not retain EXECUTE on save_group_membership_program_bundle';
	end if;

	if has_function_privilege('anon', fn_oid, 'EXECUTE') then
		raise exception 'anon must not retain EXECUTE on save_group_membership_program_bundle';
	end if;

	if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
		raise exception 'authenticated must not retain EXECUTE on save_group_membership_program_bundle';
	end if;

	if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
		raise exception 'service_role must retain EXECUTE on save_group_membership_program_bundle';
	end if;
end $$;

set local role anon;
do $$
begin
	perform public.save_group_membership_program_bundle(
		'00000000-0000-4000-8000-000000009001',
		'{}'::jsonb,
		timezone('utc', now())
	);
	raise exception 'anon should not be able to invoke save_group_membership_program_bundle';
exception
	when insufficient_privilege then
		null;
end $$;

set local role authenticated;
do $$
begin
	perform public.save_group_membership_program_bundle(
		'00000000-0000-4000-8000-000000009001',
		'{}'::jsonb,
		timezone('utc', now())
	);
	raise exception 'authenticated should not be able to invoke save_group_membership_program_bundle';
exception
	when insufficient_privilege then
		null;
end $$;

reset role;

do $$
declare
	v_user_id uuid := '00000000-0000-4000-8000-000000009101';
	v_group_id uuid := '00000000-0000-4000-8000-000000009102';
	v_program_id uuid := '00000000-0000-4000-8000-000000009103';
	v_old_default_tier_id uuid := '00000000-0000-4000-8000-000000009104';
	v_unused_tier_id uuid := '00000000-0000-4000-8000-000000009105';
	v_answered_field_id uuid := '00000000-0000-4000-8000-000000009106';
	v_unused_field_id uuid := '00000000-0000-4000-8000-000000009107';
	v_app_id uuid := '00000000-0000-4000-8000-000000009108';
	v_answer_id uuid := '00000000-0000-4000-8000-000000009109';
	v_result jsonb;
	v_tier_count integer;
	v_answer_count integer;
	v_saved_default uuid;
	v_answered_field public.group_membership_form_fields%rowtype;
begin
	insert into auth.users (id, email, raw_user_meta_data, created_at, updated_at)
	values (v_user_id, 'atomic-test@example.org', '{}'::jsonb, now(), now())
	on conflict (id) do nothing;

	insert into public.groups (id, slug, name, city, state_region, country, is_published)
	values (v_group_id, 'atomic-tx-test-club', 'Atomic TX Test Club', 'Tempe', 'AZ', 'US', true);

	insert into public.group_membership_programs (
		id, group_id, enabled, access_mode, contribution_mode, cta_label, policy_markdown, policy_version
	) values (
		v_program_id, v_group_id, true, 'public', 'donation', 'Follow', 'Initial policy v1', 1
	);

	insert into public.group_membership_tiers (
		id, program_id, name, description, amount_cents, monthly_amount_cents, annual_amount_cents,
		currency, billing_type, interval_unit, interval_count, is_default, is_active, sort_order
	) values
		(v_old_default_tier_id, v_program_id, 'Old Default', 'Original default', 0, null, null, 'usd', 'one_time', null, null, true, true, 0),
		(v_unused_tier_id, v_program_id, 'Unused Supporter', 'To be deleted', 500, 500, null, 'usd', 'recurring', 'month', 1, false, true, 1);

	update public.group_membership_programs
	set default_tier_id = v_old_default_tier_id
	where id = v_program_id;

	insert into public.group_membership_form_fields (
		id, program_id, field_type, label, required, options_json, sort_order, active
	) values
		(v_answered_field_id, v_program_id, 'text', 'Historical Question', true, '[]'::jsonb, 0, true),
		(v_unused_field_id, v_program_id, 'checkbox', 'Unused Question', false, '[]'::jsonb, 10, true);

	insert into public.group_membership_applications (
		id, group_id, user_id, status, selected_tier_id, policy_version_accepted
	) values (
		v_app_id, v_group_id, v_user_id, 'submitted', v_old_default_tier_id, 1
	);

	insert into public.group_membership_application_answers (
		id, application_id, field_id, value_json
	) values (
		v_answer_id, v_app_id, v_answered_field_id, '"My historical response"'::jsonb
	);

	-- 1. Direct hard DELETE of a form field with historical answers must be blocked by ON DELETE RESTRICT.
	begin
		delete from public.group_membership_form_fields where id = v_answered_field_id;
		raise exception 'Expected ON DELETE RESTRICT to block hard delete of referenced form field';
	exception
		when foreign_key_violation then
			null;
	end;

	-- 2. Mid-transaction failure (invalid field_type on field_creates after deleting old default + inserting draft tier)
	--    must roll back ALL changes, leaving default_tier_id intact and creating zero duplicate tiers.
	begin
		perform public.save_group_membership_program_bundle(
			v_program_id,
			jsonb_build_object(
				'tier_deletes', jsonb_build_array(
					jsonb_build_object('id', v_old_default_tier_id, 'soft_delete', false),
					jsonb_build_object('id', v_unused_tier_id, 'soft_delete', false)
				),
				'tier_creates', jsonb_build_array(
					jsonb_build_object(
						'client_id', 'draft-neighbor',
						'insert', jsonb_build_object(
							'name', 'Neighbor',
							'amount_cents', 0,
							'billing_type', 'one_time',
							'is_active', true,
							'sort_order', 0,
							'allow_custom_amount', false
						)
					)
				),
				'field_creates', jsonb_build_array(
					jsonb_build_object(
						'client_id', 'draft-invalid-field',
						'insert', jsonb_build_object(
							'field_type', 'not_a_valid_type',
							'label', 'Should Trigger Check Failure'
						)
					)
				),
				'desired_default_client_id', 'draft-neighbor',
				'program_updates', jsonb_build_object(
					'enabled', true,
					'access_mode', 'private_request',
					'cta_label', 'Join',
					'contribution_mode', 'donation',
					'has_policy_markdown', true,
					'policy_markdown', 'Failed policy v2',
					'update_policy_timestamp', true,
					'policy_version', 2
				)
			),
			'2026-11-30T08:00:00Z'::timestamptz
		);
		raise exception 'Expected mid-save check_violation to abort save_group_membership_program_bundle';
	exception
		when check_violation then
			null;
	end;

	select default_tier_id into v_saved_default
	from public.group_membership_programs
	where id = v_program_id;
	if v_saved_default is distinct from v_old_default_tier_id then
		raise exception 'Expected default_tier_id to roll back to %, got %', v_old_default_tier_id, v_saved_default;
	end if;

	select count(*) into v_tier_count
	from public.group_membership_tiers
	where program_id = v_program_id;
	if v_tier_count <> 2 then
		raise exception 'Expected 2 original tiers after failed save rollback, got %', v_tier_count;
	end if;

	-- 3. Retrying the corrected save succeeds without duplicate tiers, assigns the new draft default tier,
	--    hard-deletes the unused field, and soft-deactivates the answered field while retaining historical answers.
	v_result := public.save_group_membership_program_bundle(
		v_program_id,
		jsonb_build_object(
			'tier_deletes', jsonb_build_array(
				jsonb_build_object('id', v_old_default_tier_id, 'soft_delete', false),
				jsonb_build_object('id', v_unused_tier_id, 'soft_delete', false)
			),
			'tier_creates', jsonb_build_array(
				jsonb_build_object(
					'client_id', 'draft-neighbor',
					'insert', jsonb_build_object(
						'name', 'Neighbor',
						'amount_cents', 0,
						'billing_type', 'one_time',
						'is_active', true,
						'sort_order', 0,
						'allow_custom_amount', false
					)
				)
			),
			'field_deletes', jsonb_build_array(
				jsonb_build_object('id', v_answered_field_id, 'soft_delete', false),
				jsonb_build_object('id', v_unused_field_id, 'soft_delete', false)
			),
			'field_creates', jsonb_build_array(
				jsonb_build_object(
					'client_id', 'draft-valid-field',
					'insert', jsonb_build_object(
						'field_type', 'text',
						'label', 'Emergency Contact'
					)
				)
			),
			'desired_default_client_id', 'draft-neighbor',
			'program_updates', jsonb_build_object(
				'enabled', true,
				'access_mode', 'private_request',
				'cta_label', 'Join',
				'contribution_mode', 'donation',
				'has_policy_markdown', true,
				'policy_markdown', 'Committed policy v2',
				'update_policy_timestamp', true,
				'policy_version', 2
			)
		),
		'2026-11-30T08:05:00Z'::timestamptz
	);

	select count(*) into v_tier_count
	from public.group_membership_tiers
	where program_id = v_program_id;
	if v_tier_count <> 1 then
		raise exception 'Expected exactly 1 tier (Neighbor) after retry without duplicates, got %', v_tier_count;
	end if;

	select default_tier_id into v_saved_default
	from public.group_membership_programs
	where id = v_program_id;
	if v_saved_default is null then
		raise exception 'Expected new Neighbor tier to become default_tier_id after retry';
	end if;

	select count(*) into v_answer_count
	from public.group_membership_application_answers
	where id = v_answer_id;
	if v_answer_count <> 1 then
		raise exception 'Expected historical application answer to be retained, got count %', v_answer_count;
	end if;

	select * into v_answered_field
	from public.group_membership_form_fields
	where id = v_answered_field_id;
	if not found or v_answered_field.active is not false or v_answered_field.required is not false then
		raise exception 'Expected answered form field to be soft-deactivated (active=false, required=false)';
	end if;

	if exists (select 1 from public.group_membership_form_fields where id = v_unused_field_id) then
		raise exception 'Expected unreferenced form field to be hard-deleted';
	end if;
end $$;

rollback;
