begin;

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000000501', 'event-host-fixture@example.invalid'),
  ('00000000-0000-4000-8000-000000000502', 'event-admin-fixture@example.invalid'),
  ('00000000-0000-4000-8000-000000000503', 'event-cohost-fixture@example.invalid'),
  ('00000000-0000-4000-8000-000000000504', 'group-owner-fixture@example.invalid');

insert into public.profiles (user_id, email, admin) values
  ('00000000-0000-4000-8000-000000000501', 'event-host-fixture@example.invalid', false),
  ('00000000-0000-4000-8000-000000000502', 'event-admin-fixture@example.invalid', true),
  ('00000000-0000-4000-8000-000000000503', 'event-cohost-fixture@example.invalid', false),
  ('00000000-0000-4000-8000-000000000504', 'group-owner-fixture@example.invalid', false)
on conflict (user_id) do update set admin = excluded.admin;

insert into public.groups (id, name, slug, microsite_slug, city, state_region) values
  ('00000000-0000-4000-8000-000000000511', 'Original fixture', 'event-org-original-fixture', 'event-org-original-fixture', 'Phoenix', 'AZ'),
  ('00000000-0000-4000-8000-000000000512', 'Managed fixture', 'event-org-managed-fixture', 'event-org-managed-fixture', 'Phoenix', 'AZ'),
  ('00000000-0000-4000-8000-000000000513', 'Unmanaged fixture', 'event-org-unmanaged-fixture', 'event-org-unmanaged-fixture', 'Phoenix', 'AZ');

insert into public.group_members (group_id, user_id, role) values
  ('00000000-0000-4000-8000-000000000512', '00000000-0000-4000-8000-000000000501', 'owner'),
  ('00000000-0000-4000-8000-000000000513', '00000000-0000-4000-8000-000000000504', 'owner');

insert into public.activity_events (
  id, activity_type, host_user_id, created_by_user_id, host_group_id,
  title, slug, starts_at, ends_at, start_location_name
) values (
  '00000000-0000-4000-8000-000000000521', 'ride',
  '00000000-0000-4000-8000-000000000501', '00000000-0000-4000-8000-000000000501',
  '00000000-0000-4000-8000-000000000511', 'Ride fixture',
  'event-affiliation-ride-fixture', now(), now() + interval '1 hour', 'Start'
);

insert into public.volunteer_events (
  id, host_user_id, created_by_user_id, host_group_id, title, slug, event_start, event_end
) values (
  '00000000-0000-4000-8000-000000000521',
  '00000000-0000-4000-8000-000000000501', '00000000-0000-4000-8000-000000000501',
  '00000000-0000-4000-8000-000000000511', 'Volunteer fixture',
  'event-affiliation-volunteer-fixture', now(), now() + interval '1 hour'
);

insert into public.activity_hosts (activity_event_id, user_id)
values ('00000000-0000-4000-8000-000000000521', '00000000-0000-4000-8000-000000000503');

-- A profile visible through volunteer signup only, not activity hosting.
insert into public.volunteer_opportunities (id, event_id, title)
values ('00000000-0000-4000-8000-000000000522', '00000000-0000-4000-8000-000000000521', 'Check-in');

insert into public.volunteer_signups (
  event_id, opportunity_id, volunteer_user_id, volunteer_name, volunteer_email
) values (
  '00000000-0000-4000-8000-000000000521', '00000000-0000-4000-8000-000000000522',
  '00000000-0000-4000-8000-000000000504', 'Group Owner', 'group-owner-fixture@example.invalid'
);

set local role authenticated;

-- Compare unfiltered RLS results with the previous per-profile checks for the
-- host, site admin, cohost and a volunteer with no event management rights.
do $$
declare
  fixtures constant uuid[] := array[
    '00000000-0000-4000-8000-000000000501',
    '00000000-0000-4000-8000-000000000502',
    '00000000-0000-4000-8000-000000000503',
    '00000000-0000-4000-8000-000000000504'
  ]::uuid[];
  actor uuid;
  expected uuid[];
  visible uuid[];
  profile_plan json;
begin
  foreach actor in array fixtures loop
    perform set_config('request.jwt.claim.sub', actor::text, true);
    select array_agg(user_id order by user_id) into visible from public.profiles;
    select array_agg(id order by id) into expected
    from unnest(fixtures) as fixture(id)
    where id = actor or public.can_view_activity_profile(id) or public.can_view_volunteer_profile(id);
    if visible is distinct from expected then
      raise exception 'Profile visibility changed for %', actor;
    end if;
  end loop;

  -- Guard against reintroducing the per-row event scans without a timing threshold.
  execute 'explain (format json) select id from public.profiles limit 3' into profile_plan;
  if profile_plan::text ~ 'can_view_(activity|volunteer)_profile' then
    raise exception 'Profile scan still checks manager access per row';
  end if;
end $$;

rollback;
