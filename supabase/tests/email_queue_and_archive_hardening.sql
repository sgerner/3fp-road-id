begin;

do $$
declare
	v_secret text;
	v_cron_schedule text;
	v_cron_command text;
begin
	-- 1. Verify verification_token column and unique indexes exist on group_email_sending_domains
	if not exists (
		select 1
		from information_schema.columns
		where table_schema = 'public'
			and table_name = 'group_email_sending_domains'
			and column_name = 'verification_token'
			and is_nullable = 'NO'
	) then
		raise exception 'Expected public.group_email_sending_domains.verification_token NOT NULL column';
	end if;

	if not exists (
		select 1
		from pg_indexes
		where schemaname = 'public'
			and tablename = 'group_email_sending_domains'
			and indexname = 'group_email_sending_domains_domain_lower_uidx'
	) then
		raise exception 'Expected group_email_sending_domains_domain_lower_uidx index';
	end if;

	-- 2. Verify private.cron_secrets and pg_cron job for membership_emails
	select secret into v_secret
	from private.cron_secrets
	where name = 'membership_emails';

	if coalesce(v_secret, '') = '' then
		raise exception 'Expected private.cron_secrets row for membership_emails';
	end if;

	if not public.verify_internal_cron_secret('membership_emails', v_secret) then
		raise exception 'Expected verify_internal_cron_secret to accept stored membership_emails secret';
	end if;

	if public.verify_internal_cron_secret('membership_emails', 'wrong-secret') then
		raise exception 'Expected verify_internal_cron_secret to reject invalid membership_emails secret';
	end if;

	if to_regnamespace('cron') is not null then
		select schedule, command
		into v_cron_schedule, v_cron_command
		from cron.job
		where jobname = 'membership-emails-5m'
		limit 1;

		if v_cron_schedule is distinct from '*/5 * * * *'
			or position('/api/cron/membership-emails' in coalesce(v_cron_command, '')) = 0 then
			raise exception 'Expected cron.job membership-emails-5m (*/5 * * * *) targeting /api/cron/membership-emails';
		end if;
	end if;
end $$;

-- Seed fixture users, groups, memberships, sending domains, and news posts
insert into auth.users (id, email) values
	('00000000-0000-4000-8000-000000009101', 'owner-email-pipe@example.invalid'),
	('00000000-0000-4000-8000-000000009102', 'groupadmin-email-pipe@example.invalid'),
	('00000000-0000-4000-8000-000000009103', 'activemember-email-pipe@example.invalid'),
	('00000000-0000-4000-8000-000000009104', 'expiredmember-email-pipe@example.invalid'),
	('00000000-0000-4000-8000-000000009105', 'outsider-email-pipe@example.invalid');

insert into public.profiles (user_id, email, admin) values
	('00000000-0000-4000-8000-000000009101', 'owner-email-pipe@example.invalid', false),
	('00000000-0000-4000-8000-000000009102', 'groupadmin-email-pipe@example.invalid', false),
	('00000000-0000-4000-8000-000000009103', 'activemember-email-pipe@example.invalid', false),
	('00000000-0000-4000-8000-000000009104', 'expiredmember-email-pipe@example.invalid', false),
	('00000000-0000-4000-8000-000000009105', 'outsider-email-pipe@example.invalid', false)
on conflict (user_id) do update set email = excluded.email, admin = excluded.admin;

insert into public.groups (id, name, slug, microsite_slug, city, state_region, country, is_published) values
	(
		'00000000-0000-4000-8000-000000009201',
		'Alpha Sender Club',
		'alpha-sender-club',
		'alpha-sender-club',
		'Tempe',
		'AZ',
		'US',
		true
	),
	(
		'00000000-0000-4000-8000-000000009202',
		'Bravo Sender Club',
		'bravo-sender-club',
		'bravo-sender-club',
		'Phoenix',
		'AZ',
		'US',
		true
	);

insert into public.group_members (group_id, user_id, role) values
	('00000000-0000-4000-8000-000000009201', '00000000-0000-4000-8000-000000009101', 'owner'),
	('00000000-0000-4000-8000-000000009201', '00000000-0000-4000-8000-000000009102', 'admin');

insert into public.group_memberships (
	id,
	group_id,
	user_id,
	status,
	interval_unit,
	contribution_amount_cents,
	started_at,
	ends_at
) values
	(
		'00000000-0000-4000-8000-000000009401',
		'00000000-0000-4000-8000-000000009201',
		'00000000-0000-4000-8000-000000009103',
		'active',
		'year',
		2500,
		now() - interval '30 days',
		now() + interval '335 days'
	),
	(
		'00000000-0000-4000-8000-000000009402',
		'00000000-0000-4000-8000-000000009201',
		'00000000-0000-4000-8000-000000009104',
		'active',
		'year',
		2500,
		now() - interval '400 days',
		now() - interval '5 days'
	);

-- Verify global case-insensitive domain uniqueness across groups
insert into public.group_email_sending_domains (
	group_id,
	domain,
	from_local_part,
	mail_from_subdomain
) values (
	'00000000-0000-4000-8000-000000009201',
	'rides.alphasender.example',
	'hello',
	'ounces.rides.alphasender.example'
);

do $$
begin
	begin
		insert into public.group_email_sending_domains (
			group_id,
			domain,
			from_local_part,
			mail_from_subdomain
		) values (
			'00000000-0000-4000-8000-000000009202',
			'RIDES.AlphaSender.Example',
			'news',
			'ounces.rides.alphasender.example'
		);
		raise exception 'Expected cross-group case-insensitive duplicate domain insert to fail';
	exception
		when unique_violation then
			null;
	end;
end $$;

-- Seed public, private, and draft posts on Alpha Sender Club
insert into public.group_news_posts (
	id,
	group_id,
	created_by_user_id,
	updated_by_user_id,
	title,
	slug,
	summary,
	body_markdown,
	is_private,
	published_at
) values
	(
		'00000000-0000-4000-8000-000000009501',
		'00000000-0000-4000-8000-000000009201',
		'00000000-0000-4000-8000-000000009101',
		'00000000-0000-4000-8000-000000009101',
		'Public Spring Ride',
		'public-spring-ride',
		'Open community ride.',
		'Meet at the park at 8am.',
		false,
		now() - interval '2 hours'
	),
	(
		'00000000-0000-4000-8000-000000009502',
		'00000000-0000-4000-8000-000000009201',
		'00000000-0000-4000-8000-000000009101',
		'00000000-0000-4000-8000-000000009101',
		'Private Board Notes',
		'private-board-notes',
		'Members-only meeting notes.',
		'Confidential member vote details.',
		true,
		now() - interval '1 hour'
	),
	(
		'00000000-0000-4000-8000-000000009503',
		'00000000-0000-4000-8000-000000009201',
		'00000000-0000-4000-8000-000000009101',
		'00000000-0000-4000-8000-000000009101',
		'Unpublished Draft Notes',
		'unpublished-draft-notes',
		'Draft summary.',
		'Draft body.',
		true,
		null
	);

-- Verify anon role sees ONLY public published post (and does not hit permission denied on group_members)
set local role anon;
set local "request.jwt.claims" = '{}';

do $$
declare
	v_slugs text[];
begin
	select array_agg(slug order by slug)
	into v_slugs
	from public.group_news_posts
	where group_id = '00000000-0000-4000-8000-000000009201';

	if v_slugs is distinct from array['public-spring-ride'] then
		raise exception 'Expected anon to read only public-spring-ride, got %', v_slugs;
	end if;
end $$;

reset role;

-- Verify authenticated non-member sees ONLY public published post
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"00000000-0000-4000-8000-000000009105","role":"authenticated"}';

do $$
declare
	v_slugs text[];
begin
	select array_agg(slug order by slug)
	into v_slugs
	from public.group_news_posts
	where group_id = '00000000-0000-4000-8000-000000009201';

	if v_slugs is distinct from array['public-spring-ride'] then
		raise exception 'Expected non-member authenticated user to read only public-spring-ride, got %', v_slugs;
	end if;
end $$;

-- Verify authenticated expired member does NOT see private post
set local "request.jwt.claims" = '{"sub":"00000000-0000-4000-8000-000000009104","role":"authenticated"}';

do $$
declare
	v_slugs text[];
begin
	select array_agg(slug order by slug)
	into v_slugs
	from public.group_news_posts
	where group_id = '00000000-0000-4000-8000-000000009201';

	if v_slugs is distinct from array['public-spring-ride'] then
		raise exception 'Expected expired member to read only public-spring-ride, got %', v_slugs;
	end if;
end $$;

-- Verify authenticated active member SEES published private post (but NOT unpublished draft)
set local "request.jwt.claims" = '{"sub":"00000000-0000-4000-8000-000000009103","role":"authenticated"}';

do $$
declare
	v_slugs text[];
begin
	select array_agg(slug order by slug)
	into v_slugs
	from public.group_news_posts
	where group_id = '00000000-0000-4000-8000-000000009201';

	if v_slugs is distinct from array['private-board-notes', 'public-spring-ride'] then
		raise exception 'Expected active member to read private-board-notes and public-spring-ride, got %', v_slugs;
	end if;
end $$;

-- Verify group admin SEES published private post AND drafts
set local "request.jwt.claims" = '{"sub":"00000000-0000-4000-8000-000000009102","role":"authenticated"}';

do $$
declare
	v_slugs text[];
begin
	select array_agg(slug order by slug)
	into v_slugs
	from public.group_news_posts
	where group_id = '00000000-0000-4000-8000-000000009201';

	if v_slugs is distinct from array['private-board-notes', 'public-spring-ride', 'unpublished-draft-notes'] then
		raise exception 'Expected group admin to read all group posts including private and draft, got %', v_slugs;
	end if;
end $$;

reset role;
rollback;
