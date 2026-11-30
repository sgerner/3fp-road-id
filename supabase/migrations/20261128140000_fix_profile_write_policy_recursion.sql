-- Prevent authenticated INSERT/UPDATE on public.profiles from recursively
-- re-entering public.profiles RLS through volunteer_events / volunteer_signups
-- visibility policies (matching 20260915121500_fix_profile_policy_recursion_and_grants.sql),
-- while scoping both volunteer-managed inserts and updates strictly to null-user
-- placeholders or riders signed up on an event managed by the caller.

drop function if exists public.can_insert_volunteer_managed_profile();

create or replace function public.can_insert_volunteer_managed_profile(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select (select auth.uid()) is not null
    and (
      (
        target_user_id is null
        and exists (
          select 1
          from public.volunteer_events ve
          where public.can_manage_volunteer_event(ve.id)
        )
      )
      or exists (
        select 1
        from public.volunteer_signups vs
        where vs.volunteer_user_id = target_user_id
          and public.can_manage_volunteer_event(vs.event_id)
      )
    );
$function$;

create or replace function public.can_update_volunteer_managed_profile(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select (select auth.uid()) is not null
    and (
      (
        target_user_id is null
        and exists (
          select 1
          from public.volunteer_events ve
          where public.can_manage_volunteer_event(ve.id)
        )
      )
      or exists (
        select 1
        from public.volunteer_signups vs
        where vs.volunteer_user_id = target_user_id
          and public.can_manage_volunteer_event(vs.event_id)
      )
    );
$function$;

revoke all on function public.can_insert_volunteer_managed_profile(uuid) from public, anon;
grant execute on function public.can_insert_volunteer_managed_profile(uuid) to authenticated, service_role;
revoke all on function public.can_update_volunteer_managed_profile(uuid) from public, anon;
grant execute on function public.can_update_volunteer_managed_profile(uuid) to authenticated, service_role;

drop policy if exists profiles_insert_volunteer_manager on public.profiles;
create policy profiles_insert_volunteer_manager
on public.profiles
for insert to authenticated
with check (
  public.can_insert_volunteer_managed_profile(user_id)
  and admin = false
  and email is null
);

drop policy if exists profiles_update_volunteer_manager on public.profiles;
create policy profiles_update_volunteer_manager
on public.profiles
for update to authenticated
using (public.can_update_volunteer_managed_profile(user_id))
with check (public.can_update_volunteer_managed_profile(user_id));
