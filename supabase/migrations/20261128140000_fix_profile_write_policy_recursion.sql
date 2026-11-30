-- Prevent authenticated INSERT/UPDATE on public.profiles from recursively
-- re-entering public.profiles RLS through volunteer_events / volunteer_signups
-- visibility policies (matching 20260915121500_fix_profile_policy_recursion_and_grants.sql),
-- while scoping volunteer-managed inserts and updates strictly to signed-up
-- volunteers on an event managed by the caller and restricting non-owner writes
-- exclusively to volunteer contact fields.

drop function if exists public.can_insert_volunteer_managed_profile();

create or replace function public.can_insert_volunteer_managed_profile(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select (select auth.uid()) is not null
    and target_user_id is not null
    and exists (
      select 1
      from public.volunteer_signups vs
      where vs.volunteer_user_id = target_user_id
        and public.can_manage_volunteer_event(vs.event_id)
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
    and target_user_id is not null
    and exists (
      select 1
      from public.volunteer_signups vs
      where vs.volunteer_user_id = target_user_id
        and public.can_manage_volunteer_event(vs.event_id)
    );
$function$;

revoke all on function public.can_insert_volunteer_managed_profile(uuid) from public, anon;
grant execute on function public.can_insert_volunteer_managed_profile(uuid) to authenticated, service_role;
revoke all on function public.can_update_volunteer_managed_profile(uuid) from public, anon;
grant execute on function public.can_update_volunteer_managed_profile(uuid) to authenticated, service_role;

create or replace function public.protect_profile_privileged_fields()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
begin
  -- Service-role/auth-trigger writes have no end-user auth.uid() or carry a
  -- privileged role. Any end-user request must not change identity, email, or
  -- admin, and non-owner volunteer managers may only write contact fields.
  if (select auth.uid()) is not null
     and coalesce((select auth.role()), '') not in ('service_role', 'supabase_admin', 'postgres') then
    if tg_op = 'INSERT' then
      if new.admin is distinct from false or new.email is not null then
        raise exception 'Privileged profile fields are managed by the system'
          using errcode = '42501';
      end if;
      if new.user_id is distinct from (select auth.uid())
         and (
           new.avatar_url is not null
           or new.bio is not null
           or coalesce(new.metadata, '{}'::jsonb) <> '{}'::jsonb
         ) then
        raise exception 'Volunteer managers may only manage volunteer contact fields'
          using errcode = '42501';
      end if;
    else
      if new.user_id is distinct from old.user_id
         or new.admin is distinct from old.admin
         or new.email is distinct from old.email then
        raise exception 'Privileged profile fields are managed by the system'
          using errcode = '42501';
      end if;
      if old.user_id is distinct from (select auth.uid())
         and (
           new.avatar_url is distinct from old.avatar_url
           or new.bio is distinct from old.bio
           or new.metadata is distinct from old.metadata
         ) then
        raise exception 'Volunteer managers may only manage volunteer contact fields'
          using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end;
$function$;

revoke all on function public.protect_profile_privileged_fields()
  from public, anon, authenticated, service_role;

drop trigger if exists protect_profile_privileged_fields on public.profiles;
create trigger protect_profile_privileged_fields
before insert or update on public.profiles
for each row execute function public.protect_profile_privileged_fields();

drop policy if exists profiles_insert_volunteer_manager on public.profiles;
create policy profiles_insert_volunteer_manager
on public.profiles
for insert to authenticated
with check (
  public.can_insert_volunteer_managed_profile(user_id)
  and admin = false
  and email is null
  and avatar_url is null
  and bio is null
  and metadata = '{}'::jsonb
);

drop policy if exists profiles_update_volunteer_manager on public.profiles;
create policy profiles_update_volunteer_manager
on public.profiles
for update to authenticated
using (public.can_update_volunteer_managed_profile(user_id))
with check (public.can_update_volunteer_managed_profile(user_id));
