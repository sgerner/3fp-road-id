-- Compute each manager's visible IDs once per statement instead of walking
-- every event again for each profile. Keep the existing event authorization
-- helpers and run outside recursive event/profile RLS, as before.
create function private.activity_profile_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  with managed as materialized (
    select id, host_user_id, created_by_user_id, host_group_id
    from public.activity_events
    where (select auth.uid()) is not null and public.can_manage_activity(id)
  )
  select host_user_id from managed
  union select created_by_user_id from managed
  union select h.user_id from managed m
    join public.activity_hosts h on h.activity_event_id = m.id
  union select g.user_id from managed m
    join public.group_members g on g.group_id = m.host_group_id
    where g.role in ('owner', 'admin');
$$;

create function private.volunteer_profile_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  with managed as materialized (
    select id, host_user_id, created_by_user_id, host_group_id
    from public.volunteer_events
    where (select auth.uid()) is not null and public.can_manage_volunteer_event(id)
  )
  select host_user_id from managed
  union select created_by_user_id from managed
  union select h.user_id from managed m
    join public.volunteer_event_hosts h on h.event_id = m.id
  union select s.volunteer_user_id from managed m
    join public.volunteer_signups s on s.event_id = m.id
  union select g.user_id from managed m
    join public.group_members g on g.group_id = m.host_group_id
    where g.role in ('owner', 'admin');
$$;

revoke all on function private.activity_profile_ids(), private.volunteer_profile_ids()
  from public, anon, authenticated;
grant execute on function private.activity_profile_ids(), private.volunteer_profile_ids()
  to authenticated;

alter policy profiles_select_activity_manager on public.profiles
  using (user_id in (select private.activity_profile_ids()));
alter policy profiles_select_volunteer_manager on public.profiles
  using (user_id in (select private.volunteer_profile_ids()));
