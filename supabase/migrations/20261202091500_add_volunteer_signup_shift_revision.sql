-- Track a monotonic persisted revision on volunteer_signup_shifts so compare-and-swap
-- assignment writes and email retries detect intermediate updates even when a row
-- returns to an earlier status (for example: approved -> waitlisted -> approved).

alter table public.volunteer_signup_shifts
  add column if not exists revision bigint not null default 1 check (revision >= 1);

create or replace function public.bump_volunteer_signup_shift_revision()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $function$
begin
  if tg_op = 'INSERT' then
    new.revision := 1;
    return new;
  end if;

  new.revision := coalesce(old.revision, 1) + 1;
  return new;
end;
$function$;

drop trigger if exists zz_bump_volunteer_signup_shift_revision
  on public.volunteer_signup_shifts;
create trigger zz_bump_volunteer_signup_shift_revision
before insert or update on public.volunteer_signup_shifts
for each row execute function public.bump_volunteer_signup_shift_revision();

revoke all on function public.bump_volunteer_signup_shift_revision()
  from public, anon, authenticated, service_role;
