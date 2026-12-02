-- Retain historical membership application answers when custom form fields are retired,
-- and execute unified membership program, tier, default-tier, policy, and form-field
-- setup saves inside a single atomic PostgreSQL transaction.
--
-- Rollback SQL (if needed):
--   drop function if exists public.save_group_membership_program_bundle(uuid, jsonb, timestamptz);
--   alter table public.group_membership_application_answers
--     drop constraint if exists group_membership_application_answers_field_id_fkey,
--     add constraint group_membership_application_answers_field_id_fkey
--       foreign key (field_id) references public.group_membership_form_fields(id) on delete cascade not valid;
--   alter table public.group_membership_application_answers
--     validate constraint group_membership_application_answers_field_id_fkey;

create index if not exists group_membership_application_answers_field_id_idx
	on public.group_membership_application_answers (field_id);

do $$
declare
	fk_record record;
begin
	for fk_record in
		select c.conname
		from pg_constraint c
		join pg_attribute a
			on a.attrelid = c.conrelid
			and a.attnum = any(c.conkey)
		where c.conrelid = 'public.group_membership_application_answers'::regclass
			and c.confrelid = 'public.group_membership_form_fields'::regclass
			and c.contype = 'f'
			and a.attname = 'field_id'
			and c.confdeltype <> 'r'
	loop
		execute format(
			'alter table public.group_membership_application_answers drop constraint %I',
			fk_record.conname
		);
	end loop;

	if not exists (
		select 1
		from pg_constraint c
		join pg_attribute a
			on a.attrelid = c.conrelid
			and a.attnum = any(c.conkey)
		where c.conrelid = 'public.group_membership_application_answers'::regclass
			and c.confrelid = 'public.group_membership_form_fields'::regclass
			and c.contype = 'f'
			and a.attname = 'field_id'
			and c.confdeltype = 'r'
	) then
		alter table public.group_membership_application_answers
			add constraint group_membership_application_answers_field_id_fkey
			foreign key (field_id)
			references public.group_membership_form_fields(id)
			on delete restrict
			not valid;

		alter table public.group_membership_application_answers
			validate constraint group_membership_application_answers_field_id_fkey;
	end if;
end $$;

create or replace function public.save_group_membership_program_bundle(
	p_program_id uuid,
	p_mutation_plan jsonb,
	p_now timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
	v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
	v_now timestamptz := coalesce(p_now, timezone('utc', now()));
	v_plan jsonb := coalesce(p_mutation_plan, '{}'::jsonb);
	v_program public.group_membership_programs%rowtype;
	v_before_tier public.group_membership_tiers%rowtype;
	v_after_tier public.group_membership_tiers%rowtype;
	v_target_tier public.group_membership_tiers%rowtype;
	v_before_field public.group_membership_form_fields%rowtype;
	v_after_field public.group_membership_form_fields%rowtype;
	v_item jsonb;
	v_upd jsonb;
	v_ins jsonb;
	v_prog_upd jsonb;
	v_tier_id uuid;
	v_field_id uuid;
	v_client_id text;
	v_soft_deleted boolean;
	v_has_transition_ref boolean := false;
	v_create_idx integer := 0;
	v_created_map jsonb := '{}'::jsonb;
	v_desired_default_tier_id uuid := nullif(v_plan->>'desired_default_tier_id', '')::uuid;
	v_desired_default_client_id text := nullif(v_plan->>'desired_default_client_id', '');
	v_desired_default_create_index integer := coalesce((v_plan->>'desired_default_create_index')::integer, -1);
	v_resolved_default_tier_id uuid := null;
	v_created_tiers jsonb := '[]'::jsonb;
	v_updated_tiers jsonb := '[]'::jsonb;
	v_deleted_tiers jsonb := '[]'::jsonb;
	v_created_fields jsonb := '[]'::jsonb;
	v_updated_fields jsonb := '[]'::jsonb;
	v_deleted_fields jsonb := '[]'::jsonb;
begin
	if current_user not in ('postgres', 'supabase_admin', 'service_role')
		and (current_user in ('anon', 'authenticated') or v_jwt_role <> 'service_role') then
		raise exception 'Insufficient privilege to invoke save_group_membership_program_bundle.'
			using errcode = '42501';
	end if;

	select *
	into v_program
	from public.group_membership_programs
	where id = p_program_id
	for update;

	if not found then
		raise exception 'Membership program not found.'
			using errcode = 'P0002';
	end if;

	-- 1. Delete or soft-deactivate removed tiers inside the transaction.
	if v_program.default_tier_id is not null and exists (
		select 1
		from jsonb_array_elements(coalesce(v_plan->'tier_deletes', '[]'::jsonb)) elem
		where nullif(elem->>'id', '')::uuid = v_program.default_tier_id
	) then
		update public.group_membership_programs
		set default_tier_id = null, updated_at = v_now
		where id = p_program_id;
	end if;

	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'tier_deletes', '[]'::jsonb))
	loop
		v_tier_id := nullif(v_item->>'id', '')::uuid;
		select *
		into v_before_tier
		from public.group_membership_tiers
		where id = v_tier_id
			and program_id = p_program_id
		for update;

		if not found then
			raise exception 'All deleted tiers must belong to this membership program.'
				using errcode = '22023';
		end if;

		if exists (
			select 1
			from public.group_memberships gm
			where gm.tier_id = v_tier_id
				and lower(coalesce(gm.status, '')) in ('active', 'past_due', 'paused')
		) then
			raise exception 'Cannot delete a tier while members are actively assigned to it. Deactivate the tier instead.'
				using errcode = '23503', detail = 'live_membership_conflict';
		end if;

		v_has_transition_ref := false;
		if to_regclass('public.group_membership_payment_transitions') is not null then
			execute 'select exists (select 1 from public.group_membership_payment_transitions where tier_id = $1)'
				into v_has_transition_ref
				using v_tier_id;
		end if;

		if coalesce((v_item->>'soft_delete')::boolean, false)
			or v_has_transition_ref
			or exists (select 1 from public.group_memberships gm where gm.tier_id = v_tier_id)
			or exists (
				select 1
				from public.group_membership_applications app
				where app.selected_tier_id = v_tier_id
			)
			or exists (
				select 1
				from public.group_membership_tier_change_requests tcr
				where tcr.requested_tier_id = v_tier_id
			) then
			update public.group_membership_tiers
			set is_active = false, is_default = false, updated_at = v_now
			where id = v_tier_id
				and program_id = p_program_id
			returning * into v_after_tier;

			v_deleted_tiers := v_deleted_tiers || jsonb_build_array(
				jsonb_build_object(
					'before', to_jsonb(v_before_tier),
					'after', to_jsonb(v_after_tier),
					'soft_deleted', true
				)
			);
		else
			begin
				delete from public.group_membership_tiers
				where id = v_tier_id
					and program_id = p_program_id;
				v_soft_deleted := false;
			exception
				when foreign_key_violation then
					update public.group_membership_tiers
					set is_active = false, is_default = false, updated_at = v_now
					where id = v_tier_id
						and program_id = p_program_id
					returning * into v_after_tier;
					v_soft_deleted := true;
			end;

			v_deleted_tiers := v_deleted_tiers || jsonb_build_array(
				jsonb_build_object(
					'before', to_jsonb(v_before_tier),
					'after', case when v_soft_deleted then to_jsonb(v_after_tier) else null end,
					'soft_deleted', v_soft_deleted
				)
			);
		end if;
	end loop;

	-- 2. Update existing tiers (deferring is_default switches to step 7).
	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'tier_updates', '[]'::jsonb))
	loop
		v_tier_id := nullif(v_item->>'id', '')::uuid;
		v_upd := coalesce(v_item->'updates', '{}'::jsonb);

		select *
		into v_before_tier
		from public.group_membership_tiers
		where id = v_tier_id
			and program_id = p_program_id
		for update;

		if not found then
			raise exception 'All edited tiers must belong to this membership program.'
				using errcode = '22023';
		end if;

		update public.group_membership_tiers
		set
			name = coalesce(v_upd->>'name', v_before_tier.name),
			description = case
				when v_upd ? 'description' then v_upd->>'description'
				else v_before_tier.description
			end,
			amount_cents = coalesce((v_upd->>'amount_cents')::integer, v_before_tier.amount_cents),
			monthly_amount_cents = case
				when v_upd ? 'monthly_amount_cents' then (v_upd->>'monthly_amount_cents')::integer
				else v_before_tier.monthly_amount_cents
			end,
			annual_amount_cents = case
				when v_upd ? 'annual_amount_cents' then (v_upd->>'annual_amount_cents')::integer
				else v_before_tier.annual_amount_cents
			end,
			currency = coalesce(v_upd->>'currency', v_before_tier.currency),
			billing_type = coalesce(v_upd->>'billing_type', v_before_tier.billing_type),
			interval_unit = case
				when v_upd ? 'interval_unit' then v_upd->>'interval_unit'
				else v_before_tier.interval_unit
			end,
			interval_count = case
				when v_upd ? 'interval_count' then (v_upd->>'interval_count')::integer
				else v_before_tier.interval_count
			end,
			is_active = coalesce((v_upd->>'is_active')::boolean, v_before_tier.is_active),
			is_default = case
				when coalesce((v_upd->>'is_active')::boolean, v_before_tier.is_active) = false
					or v_before_tier.is_active = false then false
				else v_before_tier.is_default
			end,
			sort_order = coalesce((v_upd->>'sort_order')::integer, v_before_tier.sort_order),
			allow_custom_amount = coalesce((v_upd->>'allow_custom_amount')::boolean, v_before_tier.allow_custom_amount),
			min_amount_cents = case
				when v_upd ? 'min_amount_cents' then (v_upd->>'min_amount_cents')::integer
				else v_before_tier.min_amount_cents
			end,
			stripe_price_id = case
				when v_upd ? 'stripe_price_id' then v_upd->>'stripe_price_id'
				else v_before_tier.stripe_price_id
			end,
			stripe_product_id = case
				when v_upd ? 'stripe_product_id' then v_upd->>'stripe_product_id'
				else v_before_tier.stripe_product_id
			end,
			stripe_monthly_price_id = case
				when v_upd ? 'stripe_monthly_price_id' then v_upd->>'stripe_monthly_price_id'
				else v_before_tier.stripe_monthly_price_id
			end,
			stripe_annual_price_id = case
				when v_upd ? 'stripe_annual_price_id' then v_upd->>'stripe_annual_price_id'
				else v_before_tier.stripe_annual_price_id
			end,
			stripe_account_id = case
				when v_upd ? 'stripe_account_id' then v_upd->>'stripe_account_id'
				else v_before_tier.stripe_account_id
			end,
			updated_at = v_now
		where id = v_tier_id
			and program_id = p_program_id
		returning * into v_after_tier;

		v_updated_tiers := v_updated_tiers || jsonb_build_array(
			jsonb_build_object(
				'before', to_jsonb(v_before_tier),
				'after', to_jsonb(v_after_tier)
			)
		);
	end loop;

	-- 3. Insert newly staged tiers (mapping draft client IDs to generated UUIDs).
	v_resolved_default_tier_id := v_desired_default_tier_id;
	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'tier_creates', '[]'::jsonb))
	loop
		v_client_id := nullif(v_item->>'client_id', '');
		v_ins := coalesce(v_item->'insert', '{}'::jsonb);

		insert into public.group_membership_tiers (
			program_id,
			name,
			description,
			amount_cents,
			monthly_amount_cents,
			annual_amount_cents,
			currency,
			billing_type,
			interval_unit,
			interval_count,
			is_default,
			is_active,
			sort_order,
			allow_custom_amount,
			min_amount_cents,
			stripe_price_id,
			stripe_product_id,
			stripe_monthly_price_id,
			stripe_annual_price_id,
			stripe_account_id,
			created_at,
			updated_at
		) values (
			p_program_id,
			v_ins->>'name',
			v_ins->>'description',
			coalesce((v_ins->>'amount_cents')::integer, 0),
			(v_ins->>'monthly_amount_cents')::integer,
			(v_ins->>'annual_amount_cents')::integer,
			coalesce(v_ins->>'currency', 'usd'),
			coalesce(v_ins->>'billing_type', 'one_time'),
			v_ins->>'interval_unit',
			(v_ins->>'interval_count')::integer,
			false,
			coalesce((v_ins->>'is_active')::boolean, true),
			coalesce((v_ins->>'sort_order')::integer, v_create_idx),
			coalesce((v_ins->>'allow_custom_amount')::boolean, false),
			(v_ins->>'min_amount_cents')::integer,
			v_ins->>'stripe_price_id',
			v_ins->>'stripe_product_id',
			v_ins->>'stripe_monthly_price_id',
			v_ins->>'stripe_annual_price_id',
			v_ins->>'stripe_account_id',
			v_now,
			v_now
		)
		returning * into v_after_tier;

		if v_client_id is not null then
			v_created_map := jsonb_set(v_created_map, array[v_client_id], to_jsonb(v_after_tier.id::text));
		end if;
		if v_resolved_default_tier_id is null
			and v_desired_default_client_id is null
			and v_desired_default_create_index = v_create_idx
			and v_after_tier.is_active is not false then
			v_resolved_default_tier_id := v_after_tier.id;
		end if;

		v_created_tiers := v_created_tiers || jsonb_build_array(to_jsonb(v_after_tier));
		v_create_idx := v_create_idx + 1;
	end loop;

	if v_desired_default_client_id is not null and (v_created_map ? v_desired_default_client_id) then
		v_resolved_default_tier_id := (v_created_map->>v_desired_default_client_id)::uuid;
	end if;

	-- 4. Delete unreferenced custom form fields, or soft-deactivate fields that have historical answers.
	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'field_deletes', '[]'::jsonb))
	loop
		v_field_id := nullif(v_item->>'id', '')::uuid;
		select *
		into v_before_field
		from public.group_membership_form_fields
		where id = v_field_id
			and program_id = p_program_id
		for update;

		if not found then
			raise exception 'All deleted form fields must belong to this membership program.'
				using errcode = '22023';
		end if;

		if coalesce((v_item->>'soft_delete')::boolean, false)
			or exists (
				select 1
				from public.group_membership_application_answers ans
				where ans.field_id = v_field_id
			) then
			update public.group_membership_form_fields
			set active = false, required = false, updated_at = v_now
			where id = v_field_id
				and program_id = p_program_id
			returning * into v_after_field;

			v_deleted_fields := v_deleted_fields || jsonb_build_array(
				jsonb_build_object(
					'before', to_jsonb(v_before_field),
					'after', to_jsonb(v_after_field),
					'soft_deleted', true
				)
			);
		else
			begin
				delete from public.group_membership_form_fields
				where id = v_field_id
					and program_id = p_program_id;
				v_soft_deleted := false;
			exception
				when foreign_key_violation then
					update public.group_membership_form_fields
					set active = false, required = false, updated_at = v_now
					where id = v_field_id
						and program_id = p_program_id
					returning * into v_after_field;
					v_soft_deleted := true;
			end;

			v_deleted_fields := v_deleted_fields || jsonb_build_array(
				jsonb_build_object(
					'before', to_jsonb(v_before_field),
					'after', case when v_soft_deleted then to_jsonb(v_after_field) else null end,
					'soft_deleted', v_soft_deleted
				)
			);
		end if;
	end loop;

	-- 5. Update existing custom form fields.
	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'field_updates', '[]'::jsonb))
	loop
		v_field_id := nullif(v_item->>'id', '')::uuid;
		v_upd := coalesce(v_item->'updates', '{}'::jsonb);

		select *
		into v_before_field
		from public.group_membership_form_fields
		where id = v_field_id
			and program_id = p_program_id
		for update;

		if not found then
			raise exception 'All edited form fields must belong to this membership program.'
				using errcode = '22023';
		end if;

		update public.group_membership_form_fields
		set
			field_type = coalesce(v_upd->>'field_type', v_before_field.field_type),
			label = coalesce(v_upd->>'label', v_before_field.label),
			help_text = case
				when v_upd ? 'help_text' then v_upd->>'help_text'
				else v_before_field.help_text
			end,
			required = coalesce((v_upd->>'required')::boolean, v_before_field.required),
			options_json = case
				when v_upd ? 'options_json' and jsonb_typeof(v_upd->'options_json') = 'array'
					then v_upd->'options_json'
				else v_before_field.options_json
			end,
			sort_order = coalesce((v_upd->>'sort_order')::integer, v_before_field.sort_order),
			active = coalesce((v_upd->>'active')::boolean, v_before_field.active),
			updated_at = v_now
		where id = v_field_id
			and program_id = p_program_id
		returning * into v_after_field;

		v_updated_fields := v_updated_fields || jsonb_build_array(
			jsonb_build_object(
				'before', to_jsonb(v_before_field),
				'after', to_jsonb(v_after_field)
			)
		);
	end loop;

	-- 6. Insert newly staged custom form fields.
	v_create_idx := 0;
	for v_item in
		select value from jsonb_array_elements(coalesce(v_plan->'field_creates', '[]'::jsonb))
	loop
		v_ins := coalesce(v_item->'insert', '{}'::jsonb);

		insert into public.group_membership_form_fields (
			program_id,
			field_type,
			label,
			help_text,
			required,
			options_json,
			sort_order,
			active,
			created_at,
			updated_at
		) values (
			p_program_id,
			coalesce(v_ins->>'field_type', 'text'),
			v_ins->>'label',
			v_ins->>'help_text',
			coalesce((v_ins->>'required')::boolean, false),
			case
				when jsonb_typeof(v_ins->'options_json') = 'array' then v_ins->'options_json'
				else '[]'::jsonb
			end,
			coalesce((v_ins->>'sort_order')::integer, v_create_idx * 10),
			coalesce((v_ins->>'active')::boolean, true),
			v_now,
			v_now
		)
		returning * into v_after_field;

		v_created_fields := v_created_fields || jsonb_build_array(to_jsonb(v_after_field));
		v_create_idx := v_create_idx + 1;
	end loop;

	-- 7. Synchronize default tier and update program settings atomically.
	if v_resolved_default_tier_id is not null then
		select *
		into v_target_tier
		from public.group_membership_tiers
		where id = v_resolved_default_tier_id
			and program_id = p_program_id;

		if not found then
			raise exception 'Default tier must belong to this membership program.'
				using errcode = '22023';
		end if;

		if v_target_tier.is_active is false then
			v_resolved_default_tier_id := null;
		end if;
	end if;

	update public.group_membership_tiers
	set is_default = false, updated_at = v_now
	where program_id = p_program_id
		and is_default = true
		and (v_resolved_default_tier_id is null or id <> v_resolved_default_tier_id);

	if v_resolved_default_tier_id is not null then
		update public.group_membership_tiers
		set is_default = true, updated_at = v_now
		where id = v_resolved_default_tier_id
			and program_id = p_program_id;
	end if;

	v_created_tiers := coalesce(
		(
			select jsonb_agg(
				jsonb_set(
					elem,
					'{is_default}',
					to_jsonb(
						v_resolved_default_tier_id is not null
						and (elem->>'id')::uuid = v_resolved_default_tier_id
					)
				)
			)
			from jsonb_array_elements(v_created_tiers) elem
		),
		'[]'::jsonb
	);

	v_updated_tiers := coalesce(
		(
			select jsonb_agg(
				jsonb_set(
					elem,
					'{after,is_default}',
					to_jsonb(
						v_resolved_default_tier_id is not null
						and (elem->'after'->>'id')::uuid = v_resolved_default_tier_id
					)
				)
			)
			from jsonb_array_elements(v_updated_tiers) elem
		),
		'[]'::jsonb
	);

	v_prog_upd := coalesce(v_plan->'program_updates', '{}'::jsonb);

	update public.group_membership_programs
	set
		enabled = coalesce((v_prog_upd->>'enabled')::boolean, v_program.enabled),
		access_mode = coalesce(v_prog_upd->>'access_mode', v_program.access_mode),
		cta_label = coalesce(v_prog_upd->>'cta_label', v_program.cta_label),
		contribution_mode = coalesce(v_prog_upd->>'contribution_mode', v_program.contribution_mode),
		default_tier_id = v_resolved_default_tier_id,
		policy_markdown = case
			when coalesce((v_prog_upd->>'has_policy_markdown')::boolean, false) then v_prog_upd->>'policy_markdown'
			else v_program.policy_markdown
		end,
		policy_updated_at = case
			when coalesce((v_prog_upd->>'update_policy_timestamp')::boolean, false) then v_now
			else v_program.policy_updated_at
		end,
		policy_version = case
			when coalesce((v_prog_upd->>'has_policy_markdown')::boolean, false)
				then coalesce((v_prog_upd->>'policy_version')::integer, v_program.policy_version)
			else v_program.policy_version
		end,
		updated_at = v_now
	where id = p_program_id
	returning * into v_program;

	return jsonb_build_object(
		'program', to_jsonb(v_program),
		'default_tier_id', v_resolved_default_tier_id,
		'created_tiers', v_created_tiers,
		'updated_tiers', v_updated_tiers,
		'deleted_tiers', v_deleted_tiers,
		'created_fields', v_created_fields,
		'updated_fields', v_updated_fields,
		'deleted_fields', v_deleted_fields
	);
end;
$function$;

revoke all on function public.save_group_membership_program_bundle(uuid, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.save_group_membership_program_bundle(uuid, jsonb, timestamptz) to service_role;
