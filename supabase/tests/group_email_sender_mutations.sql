begin;

-- Seed fixture users and groups
insert into auth.users (id, email) values
	('00000000-0000-4000-8000-000000009701', 'sender-atomic-owner@example.invalid');

insert into public.profiles (user_id, email, admin) values
	('00000000-0000-4000-8000-000000009701', 'sender-atomic-owner@example.invalid', false)
on conflict (user_id) do update set email = excluded.email, admin = excluded.admin;

insert into public.groups (id, name, slug, microsite_slug, city, state_region, country, is_published) values
	(
		'00000000-0000-4000-8000-000000009801',
		'Atomic Sender Club',
		'atomic-sender-club',
		'atomic-sender-club',
		'Tempe',
		'AZ',
		'US',
		true
	),
	(
		'00000000-0000-4000-8000-000000009802',
		'Other Sender Club',
		'other-sender-club',
		'other-sender-club',
		'Phoenix',
		'AZ',
		'US',
		true
	);

insert into public.group_email_sending_domains (
	id,
	group_id,
	domain,
	verification_token,
	mail_from_subdomain,
	from_name,
	from_local_part,
	is_default,
	status,
	ses_verified_for_sending,
	updated_at
) values
	(
		'00000000-0000-4000-8000-000000009901',
		'00000000-0000-4000-8000-000000009801',
		'primary.atomic-sender.example',
		'tok_atomic_primary_00000000000001',
		'mail.primary.atomic-sender.example',
		'Primary Club',
		'hello',
		true,
		'verified',
		true,
		'2026-12-01T00:00:00Z'
	),
	(
		'00000000-0000-4000-8000-000000009902',
		'00000000-0000-4000-8000-000000009801',
		'verified-fallback.atomic-sender.example',
		'tok_atomic_fallback_0000000000002',
		'mail.verified-fallback.atomic-sender.example',
		'Verified Fallback',
		'news',
		false,
		'verified',
		true,
		'2026-12-02T00:00:00Z'
	),
	(
		'00000000-0000-4000-8000-000000009903',
		'00000000-0000-4000-8000-000000009801',
		'unverified-newer.atomic-sender.example',
		'tok_atomic_unverified_00000000003',
		'mail.unverified-newer.atomic-sender.example',
		'Unverified Newer',
		'rides',
		false,
		'pending_dns',
		false,
		'2026-12-05T00:00:00Z'
	),
	(
		'00000000-0000-4000-8000-000000009904',
		'00000000-0000-4000-8000-000000009802',
		'claimed-elsewhere.atomic-sender.example',
		'tok_atomic_other_0000000000000004',
		'mail.claimed-elsewhere.atomic-sender.example',
		'Other Club',
		'hello',
		true,
		'verified',
		true,
		'2026-12-01T00:00:00Z'
	);

-- 1. Verify anon and authenticated cannot execute the service_role-only RPCs
do $$
begin
	if has_function_privilege(
		'anon',
		'public.update_group_email_sending_domain(uuid,uuid,boolean,text,boolean,text,boolean,text,boolean,boolean,timestamptz)',
		'execute'
	) or has_function_privilege(
		'authenticated',
		'public.update_group_email_sending_domain(uuid,uuid,boolean,text,boolean,text,boolean,text,boolean,boolean,timestamptz)',
		'execute'
	) then
		raise exception 'update_group_email_sending_domain must not be executable by anon or authenticated';
	end if;

	if has_function_privilege(
		'anon',
		'public.delete_group_email_sending_domain(uuid,uuid,timestamptz)',
		'execute'
	) or has_function_privilege(
		'authenticated',
		'public.delete_group_email_sending_domain(uuid,uuid,timestamptz)',
		'execute'
	) then
		raise exception 'delete_group_email_sending_domain must not be executable by anon or authenticated';
	end if;

	if not has_function_privilege(
		'service_role',
		'public.update_group_email_sending_domain(uuid,uuid,boolean,text,boolean,text,boolean,text,boolean,boolean,timestamptz)',
		'execute'
	) or not has_function_privilege(
		'service_role',
		'public.delete_group_email_sending_domain(uuid,uuid,timestamptz)',
		'execute'
	) then
		raise exception 'sender mutation RPCs must be executable by service_role';
	end if;
end $$;

-- 2. Verify upsert failure (cross-group duplicate domain) rolls back default clearing
do $$
declare
	v_primary_is_default boolean;
begin
	begin
		perform public.upsert_group_email_sending_domain(
			p_group_id => '00000000-0000-4000-8000-000000009801',
			p_domain => 'claimed-elsewhere.atomic-sender.example',
			p_verification_token => 'tok_atomic_conflict_0000000000005',
			p_mail_from_subdomain => 'mail.claimed-elsewhere.atomic-sender.example',
			p_is_default => true
		);
		raise exception 'Expected duplicate cross-group domain upsert to fail';
	exception
		when unique_violation then
			null;
	end;

	select is_default into v_primary_is_default
	from public.group_email_sending_domains
	where id = '00000000-0000-4000-8000-000000009901';

	if v_primary_is_default is distinct from true then
		raise exception 'Expected primary sender to remain default after failed upsert';
	end if;
end $$;

-- 3. Verify delete is blocked when referenced by a scheduled campaign, and succeeds + promotes verified fallback once unblocked
insert into public.group_membership_emails (
	id,
	group_id,
	campaign_name,
	audience_filters,
	subject_template,
	body_template,
	status
) values (
	'00000000-0000-4000-8000-000000009951',
	'00000000-0000-4000-8000-000000009801',
	'Scheduled Campaign',
	jsonb_build_object('sender_domain_id', '00000000-0000-4000-8000-000000009901'),
	'Ride update',
	'<p>Hello</p>',
	'scheduled'
);

do $$
declare
	v_res jsonb;
	v_default_id uuid;
begin
	v_res := public.delete_group_email_sending_domain(
		p_group_id => '00000000-0000-4000-8000-000000009801',
		p_domain_id => '00000000-0000-4000-8000-000000009901'
	);
	if v_res ->> 'status' is distinct from 'in_use' then
		raise exception 'Expected scheduled campaign to block sender deletion, got %', v_res;
	end if;

	update public.group_membership_emails
	set status = 'draft'
	where id = '00000000-0000-4000-8000-000000009951';

	v_res := public.delete_group_email_sending_domain(
		p_group_id => '00000000-0000-4000-8000-000000009801',
		p_domain_id => '00000000-0000-4000-8000-000000009901'
	);
	if v_res ->> 'status' is distinct from 'deleted'
		or v_res ->> 'promoted_default_id' is distinct from '00000000-0000-4000-8000-000000009902' then
		raise exception 'Expected deletion to promote verified fallback sender, got %', v_res;
	end if;

	select id into v_default_id
	from public.group_email_sending_domains
	where group_id = '00000000-0000-4000-8000-000000009801'
		and is_default = true;

	if v_default_id is distinct from '00000000-0000-4000-8000-000000009902' then
		raise exception 'Expected verified fallback to be default, got %', v_default_id;
	end if;
end $$;

-- 4. Verify active-sender guard trigger rejects missing, deleted, or unverified senders on schedule/sending,
--    and allows lease renewals and group_update rows without sender_domain_id
do $$
begin
	-- Deleted sender (9901 was just deleted above) cannot be scheduled
	begin
		update public.group_membership_emails
		set status = 'scheduled'
		where id = '00000000-0000-4000-8000-000000009951';
		raise exception 'Expected scheduling with deleted sender to fail';
	exception
		when foreign_key_violation then
			null;
	end;

	-- Unverified sender (9903) cannot transition to sending
	begin
		update public.group_membership_emails
		set audience_filters = jsonb_build_object('sender_domain_id', '00000000-0000-4000-8000-000000009903'),
			status = 'sending'
		where id = '00000000-0000-4000-8000-000000009951';
		raise exception 'Expected transition to sending with unverified sender to fail';
	exception
		when invalid_parameter_value then
			null;
	end;

	-- Missing sender_domain_id cannot be scheduled
	begin
		update public.group_membership_emails
		set audience_filters = '{}'::jsonb,
			status = 'scheduled'
		where id = '00000000-0000-4000-8000-000000009951';
		raise exception 'Expected scheduling without sender_domain_id to fail';
	exception
		when invalid_parameter_value then
			null;
	end;

	-- Valid verified sender (9902) succeeds for schedule, transition to sending, and lease renewal
	update public.group_membership_emails
	set audience_filters = jsonb_build_object('sender_domain_id', '00000000-0000-4000-8000-000000009902'),
		status = 'scheduled'
	where id = '00000000-0000-4000-8000-000000009951';

	update public.group_membership_emails
	set status = 'sending'
	where id = '00000000-0000-4000-8000-000000009951';

	update public.group_membership_emails
	set updated_at = timezone('utc', now())
	where id = '00000000-0000-4000-8000-000000009951';

	-- Group update emails without sender_domain_id remain permitted
	insert into public.group_membership_emails (
		id,
		group_id,
		campaign_name,
		audience_filters,
		subject_template,
		body_template,
		status
	) values (
		'00000000-0000-4000-8000-000000009952',
		'00000000-0000-4000-8000-000000009801',
		'Group Update Dispatch',
		jsonb_build_object('source', 'group_update'),
		'Update',
		'Body',
		'sending'
	);
end $$;

rollback;
