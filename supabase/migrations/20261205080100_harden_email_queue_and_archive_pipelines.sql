-- 1. Enforce global case-insensitive sender domain uniqueness and per-group DNS ownership tokens.
alter table public.group_email_sending_domains
	add column if not exists verification_token text;

update public.group_email_sending_domains
set verification_token = encode(extensions.gen_random_bytes(16), 'hex')
where verification_token is null
	or btrim(verification_token) = '';

alter table public.group_email_sending_domains
	alter column verification_token set default encode(extensions.gen_random_bytes(16), 'hex'),
	alter column verification_token set not null;

-- Safely deduplicate any pre-existing case-insensitive domain collisions before adding the unique index,
-- retaining verified rows first and earliest created rows second.
with ranked_domains as (
	select
		id,
		row_number() over (
			partition by lower(domain)
			order by
				(status = 'verified' and ses_verified_for_sending = true) desc,
				created_at asc,
				id asc
		) as domain_rank
	from public.group_email_sending_domains
)
delete from public.group_email_sending_domains d
using ranked_domains r
where d.id = r.id
	and r.domain_rank > 1;

create unique index if not exists group_email_sending_domains_domain_lower_uidx
	on public.group_email_sending_domains (lower(domain));

create unique index if not exists group_email_sending_domains_verification_token_uidx
	on public.group_email_sending_domains (verification_token);

-- 2. Seed cron secret and schedule automatic pg_cron dispatch for due membership email campaigns.
insert into private.cron_secrets (name, secret)
values ('membership_emails', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (name) do nothing;

do $$
declare
	existing_job_id bigint;
begin
	for existing_job_id in
		select jobid
		from cron.job
		where jobname = 'membership-emails-5m'
	loop
		perform cron.unschedule(existing_job_id);
	end loop;
end $$;

select
	cron.schedule(
		'membership-emails-5m',
		'*/5 * * * *',
		$$
		select
			net.http_post(
				url := coalesce(
					(select value from private.app_settings where key = 'site_origin'),
					'https://3fp.org'
				) || '/api/cron/membership-emails',
				headers := jsonb_build_object(
					'Content-Type', 'application/json',
					'x-cron-secret',
					(select secret from private.cron_secrets where name = 'membership_emails')
				),
				body := '{}'::jsonb,
				timeout_milliseconds := 120000
			)
		$$
	);

-- 3. Grant active group_memberships and group admin/owner managers read access to published private updates
-- while keeping anonymous/public reads strictly scoped to published non-private posts.
drop policy if exists "group_news_posts_select_public_or_manager" on public.group_news_posts;
drop policy if exists "group_news_posts_select_member_or_manager" on public.group_news_posts;

create policy "group_news_posts_select_public_or_manager"
	on public.group_news_posts
	for select
	to anon, authenticated
	using (
		published_at is not null
		and is_private = false
	);

create policy "group_news_posts_select_member_or_manager"
	on public.group_news_posts
	for select
	to authenticated
	using (
		(select auth.uid()) is not null
		and (
			exists (
				select 1
				from public.group_members gm
				where gm.group_id = group_news_posts.group_id
					and gm.user_id = (select auth.uid())
					and gm.role in ('owner', 'admin')
			)
			or exists (
				select 1
				from public.profiles p
				where p.user_id = (select auth.uid())
					and p.admin = true
			)
			or (
				published_at is not null
				and exists (
					select 1
					from public.group_memberships m
					where m.group_id = group_news_posts.group_id
						and m.user_id = (select auth.uid())
						and m.status = 'active'
						and (m.ends_at is null or m.ends_at > timezone('utc', now()))
				)
			)
		)
	);
