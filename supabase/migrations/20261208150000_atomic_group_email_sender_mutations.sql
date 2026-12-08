-- Atomically serialize all group_email_sending_domains mutations per group so default
-- switches, upserts, and deletions with fallback default promotion never race or leave
-- partial state behind when any write fails.

create or replace function public.upsert_group_email_sending_domain(
	p_group_id uuid,
	p_existing_id uuid default null,
	p_domain text default null,
	p_verification_token text default null,
	p_mail_from_subdomain text default null,
	p_from_name text default null,
	p_from_local_part text default 'hello',
	p_reply_to_email text default null,
	p_is_default boolean default true,
	p_status text default 'pending_dns',
	p_ses_identity_arn text default null,
	p_ses_verified_for_sending boolean default false,
	p_ses_dkim_status text default null,
	p_ses_mail_from_status text default null,
	p_dns_records jsonb default '[]'::jsonb,
	p_verification_details jsonb default '{}'::jsonb,
	p_error_text text default null,
	p_created_by uuid default null,
	p_updated_at timestamptz default timezone('utc', now()),
	p_last_synced_at timestamptz default timezone('utc', now()),
	p_last_verified_at timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
	v_domain text := lower(nullif(btrim(coalesce(p_domain, '')), ''));
	v_verification_token text := nullif(btrim(coalesce(p_verification_token, '')), '');
	v_mail_from_subdomain text := lower(nullif(btrim(coalesce(p_mail_from_subdomain, '')), ''));
	v_from_local_part text := nullif(btrim(coalesce(p_from_local_part, '')), '');
	v_status text := coalesce(nullif(btrim(coalesce(p_status, '')), ''), 'pending_dns');
	v_is_default boolean := coalesce(p_is_default, false);
	v_now timestamptz := coalesce(p_updated_at, timezone('utc', now()));
	v_existing public.group_email_sending_domains;
	v_saved public.group_email_sending_domains;
begin
	if p_group_id is null then
		raise exception 'group_id is required' using errcode = '22023';
	end if;
	if v_domain is null then
		raise exception 'domain is required' using errcode = '22023';
	end if;
	if v_verification_token is null then
		raise exception 'verification_token is required' using errcode = '22023';
	end if;
	if v_mail_from_subdomain is null then
		raise exception 'mail_from_subdomain is required' using errcode = '22023';
	end if;
	if v_from_local_part is null then
		raise exception 'from_local_part is required' using errcode = '22023';
	end if;
	if v_status not in ('pending_dns', 'pending_verification', 'verified', 'failed') then
		raise exception 'Unsupported sender domain status' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('group_email_sending_domains:' || p_group_id::text, 0)
	);

	if p_existing_id is not null then
		select *
		into v_existing
		from public.group_email_sending_domains
		where id = p_existing_id
			and group_id = p_group_id
		for update;

		if not found then
			return jsonb_build_object('status', 'not_found');
		end if;
	end if;

	if v_is_default then
		update public.group_email_sending_domains
		set is_default = false,
			updated_at = v_now
		where group_id = p_group_id
			and is_default = true
			and (p_existing_id is null or id <> p_existing_id);
	end if;

	if p_existing_id is not null then
		update public.group_email_sending_domains
		set domain = v_domain,
			verification_token = v_verification_token,
			mail_from_subdomain = v_mail_from_subdomain,
			from_name = p_from_name,
			from_local_part = v_from_local_part,
			reply_to_email = p_reply_to_email,
			is_default = v_is_default,
			status = v_status,
			ses_identity_arn = p_ses_identity_arn,
			ses_verified_for_sending = coalesce(p_ses_verified_for_sending, false),
			ses_dkim_status = p_ses_dkim_status,
			ses_mail_from_status = p_ses_mail_from_status,
			dns_records = coalesce(p_dns_records, '[]'::jsonb),
			verification_details = coalesce(p_verification_details, '{}'::jsonb),
			error_text = p_error_text,
			created_by = coalesce(created_by, p_created_by),
			updated_at = v_now,
			last_synced_at = coalesce(p_last_synced_at, v_now),
			last_verified_at = coalesce(p_last_verified_at, v_now)
		where id = p_existing_id
			and group_id = p_group_id
		returning * into v_saved;
	else
		insert into public.group_email_sending_domains (
			group_id,
			domain,
			verification_token,
			mail_from_subdomain,
			from_name,
			from_local_part,
			reply_to_email,
			is_default,
			status,
			ses_identity_arn,
			ses_verified_for_sending,
			ses_dkim_status,
			ses_mail_from_status,
			dns_records,
			verification_details,
			error_text,
			created_by,
			updated_at,
			last_synced_at,
			last_verified_at
		) values (
			p_group_id,
			v_domain,
			v_verification_token,
			v_mail_from_subdomain,
			p_from_name,
			v_from_local_part,
			p_reply_to_email,
			v_is_default,
			v_status,
			p_ses_identity_arn,
			coalesce(p_ses_verified_for_sending, false),
			p_ses_dkim_status,
			p_ses_mail_from_status,
			coalesce(p_dns_records, '[]'::jsonb),
			coalesce(p_verification_details, '{}'::jsonb),
			p_error_text,
			p_created_by,
			v_now,
			coalesce(p_last_synced_at, v_now),
			coalesce(p_last_verified_at, v_now)
		)
		returning * into v_saved;
	end if;

	return jsonb_build_object(
		'status', 'saved',
		'domain', to_jsonb(v_saved)
	);
end;
$$;

create or replace function public.update_group_email_sending_domain(
	p_group_id uuid,
	p_domain_id uuid,
	p_set_from_name boolean default false,
	p_from_name text default null,
	p_set_from_local_part boolean default false,
	p_from_local_part text default null,
	p_set_reply_to_email boolean default false,
	p_reply_to_email text default null,
	p_set_is_default boolean default false,
	p_is_default boolean default null,
	p_updated_at timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
	v_from_local_part text := nullif(btrim(coalesce(p_from_local_part, '')), '');
	v_now timestamptz := coalesce(p_updated_at, timezone('utc', now()));
	v_existing public.group_email_sending_domains;
	v_next_is_default boolean;
	v_updated public.group_email_sending_domains;
begin
	if p_group_id is null or p_domain_id is null then
		raise exception 'group_id and domain_id are required' using errcode = '22023';
	end if;
	if coalesce(p_set_from_local_part, false) and v_from_local_part is null then
		raise exception 'From address local part is invalid.' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('group_email_sending_domains:' || p_group_id::text, 0)
	);

	select *
	into v_existing
	from public.group_email_sending_domains
	where id = p_domain_id
		and group_id = p_group_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	v_next_is_default := case
		when coalesce(p_set_is_default, false) then coalesce(p_is_default, v_existing.is_default)
		else v_existing.is_default
	end;

	if v_next_is_default then
		update public.group_email_sending_domains
		set is_default = false,
			updated_at = v_now
		where group_id = p_group_id
			and id <> p_domain_id
			and is_default = true;
	end if;

	update public.group_email_sending_domains
	set from_name = case when coalesce(p_set_from_name, false) then p_from_name else from_name end,
		from_local_part = case
			when coalesce(p_set_from_local_part, false) then v_from_local_part
			else from_local_part
		end,
		reply_to_email = case
			when coalesce(p_set_reply_to_email, false) then p_reply_to_email
			else reply_to_email
		end,
		is_default = v_next_is_default,
		updated_at = v_now
	where id = p_domain_id
		and group_id = p_group_id
	returning * into v_updated;

	return jsonb_build_object(
		'status', 'updated',
		'domain', to_jsonb(v_updated)
	);
end;
$$;

create or replace function public.delete_group_email_sending_domain(
	p_group_id uuid,
	p_domain_id uuid,
	p_updated_at timestamptz default timezone('utc', now())
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
	v_now timestamptz := coalesce(p_updated_at, timezone('utc', now()));
	v_existing public.group_email_sending_domains;
	v_blocking_campaign_id uuid;
	v_fallback_id uuid := null;
	v_promoted_id uuid := null;
begin
	if p_group_id is null or p_domain_id is null then
		raise exception 'group_id and domain_id are required' using errcode = '22023';
	end if;

	perform pg_advisory_xact_lock(
		hashtextextended('group_email_sending_domains:' || p_group_id::text, 0)
	);

	select *
	into v_existing
	from public.group_email_sending_domains
	where id = p_domain_id
		and group_id = p_group_id
	for update;

	if not found then
		return jsonb_build_object('status', 'not_found');
	end if;

	select e.id
	into v_blocking_campaign_id
	from public.group_membership_emails e
	where e.group_id = p_group_id
		and e.status in ('scheduled', 'sending')
		and lower(btrim(coalesce(e.audience_filters ->> 'sender_domain_id', ''))) = lower(p_domain_id::text)
	limit 1;

	if found then
		return jsonb_build_object(
			'status', 'in_use',
			'blocking_campaign_id', v_blocking_campaign_id
		);
	end if;

	delete from public.group_email_sending_domains
	where id = p_domain_id
		and group_id = p_group_id;

	if v_existing.is_default then
		select d.id
		into v_fallback_id
		from public.group_email_sending_domains d
		where d.group_id = p_group_id
		order by d.ses_verified_for_sending desc, d.updated_at desc, d.id asc
		limit 1
		for update;

		if found then
			update public.group_email_sending_domains
			set is_default = true,
				updated_at = v_now
			where id = v_fallback_id
				and group_id = p_group_id;
			v_promoted_id := v_fallback_id;
		end if;
	end if;

	return jsonb_build_object(
		'status', 'deleted',
		'id', v_existing.id,
		'promoted_default_id', v_promoted_id
	);
end;
$$;

revoke all on function public.upsert_group_email_sending_domain(
	uuid,
	uuid,
	text,
	text,
	text,
	text,
	text,
	text,
	boolean,
	text,
	text,
	boolean,
	text,
	text,
	jsonb,
	jsonb,
	text,
	uuid,
	timestamptz,
	timestamptz,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.upsert_group_email_sending_domain(
	uuid,
	uuid,
	text,
	text,
	text,
	text,
	text,
	text,
	boolean,
	text,
	text,
	boolean,
	text,
	text,
	jsonb,
	jsonb,
	text,
	uuid,
	timestamptz,
	timestamptz,
	timestamptz
) to service_role;

revoke all on function public.update_group_email_sending_domain(
	uuid,
	uuid,
	boolean,
	text,
	boolean,
	text,
	boolean,
	text,
	boolean,
	boolean,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.update_group_email_sending_domain(
	uuid,
	uuid,
	boolean,
	text,
	boolean,
	text,
	boolean,
	text,
	boolean,
	boolean,
	timestamptz
) to service_role;

revoke all on function public.delete_group_email_sending_domain(
	uuid,
	uuid,
	timestamptz
) from public, anon, authenticated;
grant execute on function public.delete_group_email_sending_domain(
	uuid,
	uuid,
	timestamptz
) to service_role;

create or replace function public.guard_group_membership_email_active_sender()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
	v_source text := lower(nullif(btrim(coalesce(new.audience_filters ->> 'source', '')), ''));
	v_sender_domain_id_text text := nullif(
		btrim(coalesce(new.audience_filters ->> 'sender_domain_id', '')),
		''
	);
	v_old_sender_domain_id_text text := null;
	v_sender_domain_id uuid;
	v_sender public.group_email_sending_domains;
begin
	-- Only active membership email campaigns ('scheduled' or 'sending') require a valid sender.
	-- Group update emails (audience_filters->>'source' = 'group_update') use a separate delivery path.
	if new.status not in ('scheduled', 'sending') or v_source = 'group_update' then
		return new;
	end if;

	-- Skip locking and re-checking when an already-active campaign updates non-sender metadata
	-- (for example, lease renewals updating updated_at while status remains 'sending').
	if tg_op = 'UPDATE' then
		v_old_sender_domain_id_text := nullif(
			btrim(coalesce(old.audience_filters ->> 'sender_domain_id', '')),
			''
		);
		if old.status = new.status
			and old.group_id = new.group_id
			and old.status in ('scheduled', 'sending')
			and lower(coalesce(v_old_sender_domain_id_text, '')) is not distinct from lower(coalesce(v_sender_domain_id_text, '')) then
			return new;
		end if;
	end if;

	-- Coordinate with delete_group_email_sending_domain and other sender mutations using the same
	-- per-group advisory lock so an active campaign always retains a valid verified sender.
	perform pg_advisory_xact_lock(
		hashtextextended('group_email_sending_domains:' || new.group_id::text, 0)
	);

	if v_sender_domain_id_text is null then
		raise exception 'Choose a verified sender before scheduling or sending.'
			using errcode = '22023';
	end if;

	begin
		v_sender_domain_id := v_sender_domain_id_text::uuid;
	exception
		when invalid_text_representation then
			raise exception 'Selected sender domain does not belong to this group.'
				using errcode = '22023';
	end;

	select *
	into v_sender
	from public.group_email_sending_domains d
	where d.id = v_sender_domain_id
		and d.group_id = new.group_id
	for share;

	if not found then
		raise exception 'Selected sender domain does not belong to this group.'
			using errcode = '23503';
	end if;

	if v_sender.ses_verified_for_sending is distinct from true then
		raise exception 'Selected sender domain is not verified yet.'
			using errcode = '22023';
	end if;

	return new;
end;
$$;

revoke all on function public.guard_group_membership_email_active_sender()
	from public, anon, authenticated;

drop trigger if exists trg_guard_group_membership_email_active_sender
	on public.group_membership_emails;

create trigger trg_guard_group_membership_email_active_sender
	before insert or update on public.group_membership_emails
	for each row
	execute function public.guard_group_membership_email_active_sender();
