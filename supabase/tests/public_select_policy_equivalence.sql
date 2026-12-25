-- Every actor must see exactly the rows that the original helper-only SELECT policies allowed.
begin;

do $$ begin
	if not (select rolsuper or rolbypassrls from pg_roles where rolname = current_user) then
		raise exception 'Expected rows must be computed by a role that bypasses RLS';
	end if;
end $$;

insert into auth.users (id, email)
select ('00000000-0000-4000-8000-00000000070' || n)::uuid, 'policy-' || n || '@example.invalid'
from generate_series(1, 8) as n;
-- 1 creator, 2 host, 3 co-host, 4 group owner, 5 group admin, 6 group member, 7 site admin, 8 stranger

insert into public.profiles (user_id, email, admin)
values ('00000000-0000-4000-8000-000000000707', 'policy-7@example.invalid', true)
on conflict (user_id) do update set admin = true;

insert into public.groups (id, name, slug, microsite_slug, city, state_region, is_published) values
	('00000000-0000-4000-8000-000000000711', 'Policy public', 'policy-public', 'policy-public', 'Phoenix', 'AZ', true),
	('00000000-0000-4000-8000-000000000712', 'Policy hidden', 'policy-hidden', 'policy-hidden', 'Phoenix', 'AZ', false);

insert into public.group_members (group_id, user_id, role)
select g::uuid, ('00000000-0000-4000-8000-00000000070' || n)::uuid, r::public.group_member_role
from unnest(array[
	'00000000-0000-4000-8000-000000000711',
	'00000000-0000-4000-8000-000000000712'
]) as g
cross join (values (4, 'owner'), (5, 'admin'), (6, 'member')) as m(n, r);

insert into public.group_types (name, slug) values ('Policy type', 'policy-type');
insert into public.riding_disciplines (name, slug) values ('Policy discipline', 'policy-discipline');

insert into public.group_x_group_types (group_id, group_type_id)
select g.id, t.id
from public.groups g
cross join (select id from public.group_types where slug = 'policy-type') t
where g.slug in ('policy-public', 'policy-hidden');

insert into public.activity_events (
	activity_type, host_user_id, created_by_user_id, host_group_id,
	title, slug, status, starts_at, ends_at, start_location_name
)
select 'ride', '00000000-0000-4000-8000-000000000702', '00000000-0000-4000-8000-000000000701', g::uuid,
	'Policy ride', 'policy-' || s || '-' || coalesce(right(g, 3), 'none'), s,
	now(), now() + interval '1 hour', 'Start'
from unnest(array['draft', 'published', 'cancelled', 'archived']) as s
cross join unnest(array[
	'00000000-0000-4000-8000-000000000711',
	'00000000-0000-4000-8000-000000000712',
	null
]) as g;

insert into public.activity_hosts (activity_event_id, user_id)
select id, '00000000-0000-4000-8000-000000000703'
from public.activity_events where slug like 'policy-%';

insert into public.activity_occurrences (activity_event_id, starts_at, ends_at, status)
select e.id, now() + o.delay, now() + o.delay + interval '1 hour', o.status
from public.activity_events e
cross join (values (interval '1 day', 'scheduled'), (interval '2 days', 'cancelled')) as o(delay, status)
where e.slug like 'policy-%';

insert into public.ride_details (activity_event_id)
select id from public.activity_events where slug like 'policy-%';

insert into public.activity_x_ride_difficulty_levels (activity_event_id, difficulty_level_id)
select e.id, (select min(id) from public.ride_difficulty_levels)
from public.activity_events e where e.slug like 'policy-%';

insert into public.activity_x_riding_disciplines (activity_event_id, riding_discipline_id)
select e.id, (select id from public.riding_disciplines where slug = 'policy-discipline')
from public.activity_events e where e.slug like 'policy-%';

do $$
declare
	-- table, row key, original USING clause
	checks constant text[][] := array[
		['activity_events', 't.id::text',
			'public.activity_is_published(t.id) or public.can_manage_activity(t.id)'],
		['activity_occurrences', 't.id::text',
			'(public.activity_is_published(t.activity_event_id) and t.status = ''scheduled'') or public.can_manage_activity(t.activity_event_id)'],
		['ride_details', 't.activity_event_id::text',
			'public.activity_is_published(t.activity_event_id) or public.can_manage_activity(t.activity_event_id)'],
		['activity_x_ride_difficulty_levels', 't.activity_event_id::text || t.difficulty_level_id',
			'public.activity_is_published(t.activity_event_id) or public.can_manage_activity(t.activity_event_id)'],
		['activity_x_riding_disciplines', 't.activity_event_id::text || t.riding_discipline_id',
			'public.activity_is_published(t.activity_event_id) or public.can_manage_activity(t.activity_event_id)'],
		['groups', 't.id::text', 'public.can_view_group(t.id)'],
		['group_x_group_types', 't.group_id::text || t.group_type_id', 'public.can_view_group(t.group_id)']
	];
	actor integer;
	i integer;
	expected text[];
	actual text[];
begin
	-- actor 0 is anon
	for actor in 0..8 loop
		perform set_config(
			'request.jwt.claim.sub',
			case when actor = 0 then '' else '00000000-0000-4000-8000-00000000070' || actor end,
			true
		);
		for i in 1..array_length(checks, 1) loop
			execute format('select array_agg(%s order by 1) from public.%I t where %s',
				checks[i][2], checks[i][1], checks[i][3]) into expected;
			perform set_config('role', case when actor = 0 then 'anon' else 'authenticated' end, true);
			execute format('select array_agg(%s order by 1) from public.%I t',
				checks[i][2], checks[i][1]) into actual;
			perform set_config('role', 'none', true);
			if actual is distinct from expected then
				raise exception 'Actor % sees different % rows: expected %, got %',
					actor, checks[i][1], cardinality(expected), cardinality(actual);
			end if;
		end loop;
	end loop;
end $$;

-- Guard against a vacuous comparison.
create function pg_temp.assert_visible(sub text, events integer, occurrences integer, groups integer)
returns void language plpgsql as $$
declare
	seen integer[];
begin
	perform set_config('request.jwt.claim.sub', sub, true);
	perform set_config('role', case when sub = '' then 'anon' else 'authenticated' end, true);
	select array[
		(select count(*) from public.activity_events where slug like 'policy-%'),
		(select count(*) from public.activity_occurrences o
			join public.activity_events e on e.id = o.activity_event_id where e.slug like 'policy-%'),
		(select count(*) from public.groups where slug like 'policy-%')
	] into seen;
	perform set_config('role', 'none', true);
	if seen <> array[events, occurrences, groups] then
		raise exception 'Unexpected visibility for "%": %', sub, seen;
	end if;
end $$;

select pg_temp.assert_visible('', 3, 3, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000707', 3, 3, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000708', 3, 3, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000706', 3, 3, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000701', 12, 24, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000702', 12, 24, 1);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000703', 12, 24, 1);
-- Group owner and admin: both hidden-group rows, plus all events their two groups host.
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000704', 9, 17, 2);
select pg_temp.assert_visible('00000000-0000-4000-8000-000000000705', 9, 17, 2);

-- A manager can still unpublish, and the row stays visible to them only.
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000701', true);
set local role authenticated;
do $$ declare saved text; begin
	update public.activity_events set status = 'draft'
	where slug = 'policy-published-none' returning status into saved;
	if saved is distinct from 'draft' then
		raise exception 'A manager should be able to unpublish and read the result';
	end if;
end $$;
set local role none;
select pg_temp.assert_visible('', 2, 2, 1);

rollback;
