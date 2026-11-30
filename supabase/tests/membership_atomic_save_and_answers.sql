begin;

do $$
declare
	fn_oid constant regprocedure := 'public.save_group_membership_program_bundle(uuid,jsonb,timestamp with time zone)'::regprocedure;
	public_execute boolean;
	is_secdef boolean;
	fn_config text[];
	fk_deltype "char";
	has_field_idx boolean;
begin
	select proc.prosecdef, proc.proconfig
	into is_secdef, fn_config
	from pg_proc proc
	where proc.oid = fn_oid;

	if is_secdef is distinct from true then
		raise exception 'save_group_membership_program_bundle must be SECURITY DEFINER';
	end if;

	if fn_config is null or not ('search_path=public, pg_temp' = any(fn_config)) then
		raise exception 'save_group_membership_program_bundle must pin search_path = public, pg_temp (got %)', fn_config;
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

	select c.confdeltype
	into fk_deltype
	from pg_constraint c
	join pg_attribute a
		on a.attrelid = c.conrelid
		and a.attnum = any(c.conkey)
	where c.conrelid = 'public.group_membership_application_answers'::regclass
		and c.confrelid = 'public.group_membership_form_fields'::regclass
		and c.contype = 'f'
		and a.attname = 'field_id';

	if fk_deltype is distinct from 'r' then
		raise exception 'Expected ON DELETE RESTRICT (r) on group_membership_application_answers.field_id, got %', fk_deltype;
	end if;

	select exists (
		select 1
		from pg_indexes
		where schemaname = 'public'
			and tablename = 'group_membership_application_answers'
			and indexname = 'group_membership_application_answers_field_id_idx'
	)
	into has_field_idx;

	if not has_field_idx then
		raise exception 'Expected group_membership_application_answers_field_id_idx index to exist';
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
	v_live_member_user_id uuid := '00000000-0000-4000-8000-000000009110';
	v_group_id uuid := '00000000-0000-4000-8000-000000009102';
	v_program_id uuid := '00000000-0000-4000-8000-000000009103';
	v_old_default_tier_id uuid := '00000000-0000-4000-8000-000000009104';
	v_unused_tier_id uuid := '00000000-0000-4000-8000-000000009105';
	v_keep_tier_id uuid := '00000000-0000-4000-8000-000000009111';
	v_answered_field_id uuid := '00000000-0000-4000-8000-000000009106';
	v_unused_field_id uuid := '00000000-0000-4000-8000-000000009107';
	v_keep_field_id uuid := '00000000-0000-4000-8000-000000009112';
	v_app_id uuid := '00000000-0000-4000-8000-000000009108';
	v_answer_id uuid := '00000000-0000-4000-8000-000000009109';
	v_live_membership_id uuid := '00000000-0000-4000-8000-000000009113';
	v_result jsonb;
	v_program_row public.group_membership_programs%rowtype;
	v_old_default_row public.group_membership_tiers%rowtype;
	v_keep_tier_row public.group_membership_tiers%rowtype;
	v_neighbor_row public.group_membership_tiers%rowtype;
	v_answered_field public.group_membership_form_fields%rowtype;
	v_keep_field_row public.group_membership_form_fields%rowtype;
	v_created_field_row public.group_membership_form_fields%rowtype;
	v_answer_row public.group_membership_application_answers%rowtype;
	v_app_selected_tier uuid;
	v_tier_count integer;
	v_neighbor_count integer;
	v_field_count integer;
	v_answer_count integer;
begin
	insert into auth.users (id, email, raw_user_meta_data, created_at, updated_at)
	values
		(v_user_id, 'atomic-test@example.org', '{}'::jsonb, now(), now()),
		(v_live_member_user_id, 'atomic-live-member@example.org', '{}'::jsonb, now(), now())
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
		(v_keep_tier_id, v_program_id, 'Keep Supporter', 'Original supporter', 500, 500, 5000, 'usd', 'recurring', 'month', 1, false, true, 1),
		(v_unused_tier_id, v_program_id, 'Unused Supporter', 'To be deleted', 2500, 2500, null, 'usd', 'recurring', 'month', 1, false, true, 2);

	update public.group_membership_programs
	set default_tier_id = v_old_default_tier_id
	where id = v_program_id;

	insert into public.group_membership_form_fields (
		id, program_id, field_type, label, help_text, required, options_json, sort_order, active
	) values
		(v_answered_field_id, v_program_id, 'text', 'Historical Question', 'Original help', true, '[]'::jsonb, 0, true),
		(v_keep_field_id, v_program_id, 'select', 'Preferred Pace', 'Pick one', false, '["Casual","Tempo"]'::jsonb, 10, true),
		(v_unused_field_id, v_program_id, 'checkbox', 'Unused Question', null, false, '[]'::jsonb, 20, true);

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

	-- 2. Deleting a tier with an active membership must raise live_membership_conflict (23503) and roll back.
	insert into public.group_memberships (
		id, group_id, user_id, tier_id, status, source, contribution_amount_cents
	) values (
		v_live_membership_id, v_group_id, v_live_member_user_id, v_keep_tier_id, 'active', 'online', 500
	);

	begin
		perform public.save_group_membership_program_bundle(
			v_program_id,
			jsonb_build_object(
				'tier_deletes', jsonb_build_array(
					jsonb_build_object('id', v_old_default_tier_id, 'soft_delete', false),
					jsonb_build_object('id', v_keep_tier_id, 'soft_delete', false)
				)
			),
			'2026-11-30T07:55:00Z'::timestamptz
		);
		raise exception 'Expected active membership on tier to abort deletion';
	exception
		when foreign_key_violation then
			null;
	end;

	delete from public.group_memberships where id = v_live_membership_id;

	-- 3. Mid-transaction failure AFTER tier_deletes, tier_updates, tier_creates, field_deletes, and field_updates
	--    must roll back ALL changes, preserving default/tier/form/application state and historical answers.
	begin
		perform public.save_group_membership_program_bundle(
			v_program_id,
			jsonb_build_object(
				'tier_deletes', jsonb_build_array(
					jsonb_build_object('id', v_old_default_tier_id, 'soft_delete', false),
					jsonb_build_object('id', v_unused_tier_id, 'soft_delete', false)
				),
				'tier_updates', jsonb_build_array(
					jsonb_build_object(
						'id', v_keep_tier_id,
						'updates', jsonb_build_object(
							'name', 'Mutated Before Crash',
							'amount_cents', 1500,
							'monthly_amount_cents', 1500,
							'annual_amount_cents', 15000,
							'billing_type', 'recurring',
							'interval_unit', 'month',
							'interval_count', 1,
							'is_active', true,
							'sort_order', 1
						)
					)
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
				'field_updates', jsonb_build_array(
					jsonb_build_object(
						'id', v_keep_field_id,
						'updates', jsonb_build_object(
							'label', 'Mutated Pace Before Crash',
							'required', true,
							'sort_order', 50
						)
					)
				),
				'field_creates', jsonb_build_array(
					jsonb_build_object(
						'client_id', 'draft-valid-before-crash',
						'insert', jsonb_build_object(
							'field_type', 'text',
							'label', 'Inserted Before Crash'
						)
					),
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

	-- Verify complete preservation of program & default state after mid-save failure
	select * into v_program_row
	from public.group_membership_programs
	where id = v_program_id;
	if v_program_row.default_tier_id is distinct from v_old_default_tier_id
		or v_program_row.access_mode <> 'public'
		or v_program_row.cta_label <> 'Follow'
		or v_program_row.policy_markdown <> 'Initial policy v1'
		or v_program_row.policy_version <> 1 then
		raise exception 'Program/default state was not preserved on mid-save failure: %', to_jsonb(v_program_row);
	end if;

	-- Verify complete preservation of tier state & application selected_tier_id after mid-save failure
	select count(*) into v_tier_count
	from public.group_membership_tiers
	where program_id = v_program_id;
	if v_tier_count <> 3 then
		raise exception 'Expected 3 original tiers after failed save rollback, got %', v_tier_count;
	end if;

	select * into v_old_default_row
	from public.group_membership_tiers
	where id = v_old_default_tier_id;
	if v_old_default_row.is_default is not true or v_old_default_row.is_active is not true then
		raise exception 'Old Default tier flags were not preserved on rollback: %', to_jsonb(v_old_default_row);
	end if;

	select * into v_keep_tier_row
	from public.group_membership_tiers
	where id = v_keep_tier_id;
	if v_keep_tier_row.name <> 'Keep Supporter' or v_keep_tier_row.monthly_amount_cents <> 500 then
		raise exception 'Keep Supporter tier was not preserved on rollback: %', to_jsonb(v_keep_tier_row);
	end if;

	if not exists (select 1 from public.group_membership_tiers where id = v_unused_tier_id) then
		raise exception 'Unused Supporter tier should still exist after failed save rollback';
	end if;

	select selected_tier_id into v_app_selected_tier
	from public.group_membership_applications
	where id = v_app_id;
	if v_app_selected_tier is distinct from v_old_default_tier_id then
		raise exception 'Application selected_tier_id should remain %, got %', v_old_default_tier_id, v_app_selected_tier;
	end if;

	-- Verify complete preservation of form-field state & historical answers after mid-save failure
	select count(*) into v_field_count
	from public.group_membership_form_fields
	where program_id = v_program_id;
	if v_field_count <> 3 then
		raise exception 'Expected 3 original form fields after failed save rollback, got %', v_field_count;
	end if;

	select * into v_answered_field
	from public.group_membership_form_fields
	where id = v_answered_field_id;
	if v_answered_field.active is not true
		or v_answered_field.required is not true
		or v_answered_field.label <> 'Historical Question' then
		raise exception 'Answered form field state was not preserved on rollback: %', to_jsonb(v_answered_field);
	end if;

	select * into v_keep_field_row
	from public.group_membership_form_fields
	where id = v_keep_field_id;
	if v_keep_field_row.label <> 'Preferred Pace'
		or v_keep_field_row.required is not false
		or v_keep_field_row.sort_order <> 10 then
		raise exception 'Edited form field state was not preserved on rollback: %', to_jsonb(v_keep_field_row);
	end if;

	if not exists (select 1 from public.group_membership_form_fields where id = v_unused_field_id) then
		raise exception 'Unused form field should still exist after failed save rollback';
	end if;

	select * into v_answer_row
	from public.group_membership_application_answers
	where id = v_answer_id;
	if not found or v_answer_row.value_json <> '"My historical response"'::jsonb then
		raise exception 'Historical application answer was not preserved on rollback';
	end if;

	-- 4. Retrying the corrected save succeeds cleanly with zero duplicate tiers, promotes the new draft default tier,
	--    soft-deactivates application-referenced Old Default (preserving selected_tier_id), hard-deletes Unused Supporter,
	--    updates Keep Supporter, hard-deletes Unused Question, and soft-deactivates Historical Question while retaining answers.
	v_result := public.save_group_membership_program_bundle(
		v_program_id,
		jsonb_build_object(
			'tier_deletes', jsonb_build_array(
				jsonb_build_object('id', v_old_default_tier_id, 'soft_delete', false),
				jsonb_build_object('id', v_unused_tier_id, 'soft_delete', false)
			),
			'tier_updates', jsonb_build_array(
				jsonb_build_object(
					'id', v_keep_tier_id,
					'updates', jsonb_build_object(
						'name', 'Supporter Plus',
						'amount_cents', 1000,
						'monthly_amount_cents', 1000,
						'annual_amount_cents', 10000,
						'billing_type', 'recurring',
						'interval_unit', 'month',
						'interval_count', 1,
						'is_active', true,
						'sort_order', 1
					)
				)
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
			'field_updates', jsonb_build_array(
				jsonb_build_object(
					'id', v_keep_field_id,
					'updates', jsonb_build_object(
						'label', 'Preferred Ride Pace',
						'required', true,
						'options_json', jsonb_build_array('Social', 'Tempo', 'Fast'),
						'sort_order', 10
					)
				)
			),
			'field_creates', jsonb_build_array(
				jsonb_build_object(
					'client_id', 'draft-valid-field',
					'insert', jsonb_build_object(
						'field_type', 'text',
						'label', 'Emergency Contact',
						'required', true,
						'sort_order', 0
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

	select count(*) into v_neighbor_count
	from public.group_membership_tiers
	where program_id = v_program_id
		and name = 'Neighbor';
	if v_neighbor_count <> 1 then
		raise exception 'Expected exactly 1 Neighbor tier after retry (zero duplicates), got %', v_neighbor_count;
	end if;

	select * into v_neighbor_row
	from public.group_membership_tiers
	where program_id = v_program_id
		and name = 'Neighbor';

	select * into v_program_row
	from public.group_membership_programs
	where id = v_program_id;
	if v_program_row.default_tier_id is distinct from v_neighbor_row.id
		or v_neighbor_row.is_default is not true
		or v_neighbor_row.is_active is not true
		or v_program_row.policy_markdown <> 'Committed policy v2'
		or v_program_row.policy_version <> 2
		or v_program_row.access_mode <> 'private_request' then
		raise exception 'Expected committed program & Neighbor default tier state after retry, got % / %',
			to_jsonb(v_program_row), to_jsonb(v_neighbor_row);
	end if;

	-- Old Default was referenced by v_app_id, so it must be soft-deactivated (preserving selected_tier_id),
	-- while unreferenced Unused Supporter must be hard-deleted.
	select * into v_old_default_row
	from public.group_membership_tiers
	where id = v_old_default_tier_id;
	if not found or v_old_default_row.is_active is not false or v_old_default_row.is_default is not false then
		raise exception 'Expected application-referenced Old Default tier to be soft-deactivated, got %', to_jsonb(v_old_default_row);
	end if;

	if exists (select 1 from public.group_membership_tiers where id = v_unused_tier_id) then
		raise exception 'Expected unreferenced Unused Supporter tier to be hard-deleted';
	end if;

	select selected_tier_id into v_app_selected_tier
	from public.group_membership_applications
	where id = v_app_id;
	if v_app_selected_tier is distinct from v_old_default_tier_id then
		raise exception 'Expected historical application selected_tier_id to remain %, got %', v_old_default_tier_id, v_app_selected_tier;
	end if;

	select * into v_keep_tier_row
	from public.group_membership_tiers
	where id = v_keep_tier_id;
	if v_keep_tier_row.name <> 'Supporter Plus' or v_keep_tier_row.monthly_amount_cents <> 1000 then
		raise exception 'Expected Keep Supporter to update to Supporter Plus ($10/mo), got %', to_jsonb(v_keep_tier_row);
	end if;

	-- Historical application answers & answered question label are retained (soft-deactivated), unused question hard-deleted.
	select count(*) into v_answer_count
	from public.group_membership_application_answers
	where id = v_answer_id
		and field_id = v_answered_field_id
		and value_json = '"My historical response"'::jsonb;
	if v_answer_count <> 1 then
		raise exception 'Expected historical application answer to be retained intact, got count %', v_answer_count;
	end if;

	select * into v_answered_field
	from public.group_membership_form_fields
	where id = v_answered_field_id;
	if not found
		or v_answered_field.active is not false
		or v_answered_field.required is not false
		or v_answered_field.label <> 'Historical Question' then
		raise exception 'Expected answered form field to be soft-deactivated with label preserved, got %', to_jsonb(v_answered_field);
	end if;

	if exists (select 1 from public.group_membership_form_fields where id = v_unused_field_id) then
		raise exception 'Expected unreferenced form field to be hard-deleted';
	end if;

	select * into v_keep_field_row
	from public.group_membership_form_fields
	where id = v_keep_field_id;
	if v_keep_field_row.label <> 'Preferred Ride Pace'
		or v_keep_field_row.required is not true
		or v_keep_field_row.options_json <> '["Social","Tempo","Fast"]'::jsonb then
		raise exception 'Expected updated form field state on retry, got %', to_jsonb(v_keep_field_row);
	end if;

	select * into v_created_field_row
	from public.group_membership_form_fields
	where program_id = v_program_id
		and label = 'Emergency Contact';
	if not found or v_created_field_row.active is not true or v_created_field_row.required is not true then
		raise exception 'Expected newly created Emergency Contact field after retry';
	end if;
end $$;

rollback;
