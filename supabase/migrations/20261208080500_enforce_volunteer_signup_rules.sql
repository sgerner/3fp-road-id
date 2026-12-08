-- Enforce event-level signup approval, per-shift capacity under a row lock,
-- and waitlist assignment rules in protect_volunteer_signup_shift_transitions.

create or replace function public.protect_volunteer_signup_shift_transitions()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  caller_id uuid := (select auth.uid());
  caller_role text := coalesce((select auth.role()), '');
  event_id uuid;
  requires_approval boolean;
  waitlist_enabled boolean;
  shift_capacity integer;
  occupied_count integer;
  is_shift_full boolean;
  shift_start timestamptz;
begin
  if caller_id is null or caller_role in ('service_role', 'supabase_admin', 'postgres') then
    return new;
  end if;

  select
    vs.event_id,
    coalesce(ve.require_signup_approval, false) or coalesce(vo.requires_approval, false),
    coalesce(ve.waitlist_enabled, false),
    os.capacity
  into event_id, requires_approval, waitlist_enabled, shift_capacity
  from public.volunteer_opportunity_shifts os
  join public.volunteer_opportunities vo on vo.id = os.opportunity_id
  join public.volunteer_events ve on ve.id = vo.event_id
  join public.volunteer_signups vs
    on vs.opportunity_id = vo.id
   and vs.event_id = vo.event_id
  where vs.id = new.signup_id
    and os.id = new.shift_id
  for update of os;

  if event_id is null then
    raise exception using
      errcode = '42501',
      message = 'The selected volunteer shift is not part of the signup event';
  end if;

  if public.can_manage_volunteer_event(event_id) then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.status::text not in ('registered', 'pending', 'approved', 'waitlisted') then
      raise exception using
        errcode = '42501',
        message = 'A volunteer may only create a registered, pending, approved, or waitlisted assignment';
    end if;

    if new.confirmed_at is not null or new.cancelled_at is not null then
      raise exception using
        errcode = '42501',
        message = 'Attendance timestamps are managed by the volunteer workflow';
    end if;

    select count(*)
    into occupied_count
    from public.volunteer_signup_shifts vss
    where vss.shift_id = new.shift_id
      and vss.id is distinct from new.id
      and vss.cancelled_at is null
      and vss.status::text in ('approved', 'confirmed', 'checked_in');

    is_shift_full := shift_capacity is not null
      and shift_capacity > 0
      and occupied_count >= shift_capacity;

    if is_shift_full then
      if not waitlist_enabled then
        raise exception using
          errcode = 'P0001',
          message = 'Shift is full';
      end if;
      new.status := 'waitlisted';
    else
      if new.status::text = 'waitlisted' then
        raise exception using
          errcode = '42501',
          message = 'Waitlist is only available when a shift is full';
      end if;
      if requires_approval and new.status::text <> 'pending' then
        raise exception using
          errcode = '42501',
          message = 'This assignment requires host approval';
      end if;
    end if;

    return new;
  end if;

  if new.signup_id is distinct from old.signup_id
     or new.shift_id is distinct from old.shift_id then
    raise exception using
      errcode = '42501',
      message = 'A volunteer cannot move an existing assignment directly';
  end if;

  if new.status::text is distinct from old.status::text then
    if new.status::text = 'cancelled' then
      if new.cancelled_at is null or new.confirmed_at is not null then
        raise exception using
          errcode = '42501',
          message = 'Cancelled assignments must include only a cancellation timestamp';
      end if;
    elsif new.status::text in ('pending', 'approved', 'waitlisted') then
      if old.status::text <> 'cancelled'
         or new.cancelled_at is not null
         or new.confirmed_at is not null then
        raise exception using
          errcode = '42501',
          message = 'Only a cancelled assignment can be reactivated';
      end if;

      select count(*)
      into occupied_count
      from public.volunteer_signup_shifts vss
      where vss.shift_id = new.shift_id
        and vss.id is distinct from new.id
        and vss.cancelled_at is null
        and vss.status::text in ('approved', 'confirmed', 'checked_in');

      is_shift_full := shift_capacity is not null
        and shift_capacity > 0
        and occupied_count >= shift_capacity;

      if is_shift_full then
        if not waitlist_enabled then
          raise exception using
            errcode = 'P0001',
            message = 'Shift is full';
        end if;
        new.status := 'waitlisted';
      else
        if new.status::text = 'waitlisted' then
          raise exception using
            errcode = '42501',
            message = 'Waitlist is only available when a shift is full';
        end if;
        if requires_approval and new.status::text <> 'pending' then
          raise exception using
            errcode = '42501',
            message = 'This assignment requires host approval';
        end if;
      end if;
    else
      raise exception using
        errcode = '42501',
        message = 'Only the event host can set this assignment status';
    end if;
  end if;

  if new.confirmed_at is distinct from old.confirmed_at then
    if new.confirmed_at is null then
      if new.status::text <> 'cancelled' then
        raise exception using
          errcode = '42501',
          message = 'A confirmation cannot be cleared except while cancelling';
      end if;
    else
      if new.status::text <> 'approved' or new.cancelled_at is not null then
        raise exception using
          errcode = '42501',
          message = 'Only an active approved assignment can be confirmed';
      end if;

      select os.starts_at
      into shift_start
      from public.volunteer_opportunity_shifts os
      where os.id = new.shift_id;

      if shift_start is null
         or shift_start < now()
         or shift_start > now() + interval '48 hours' then
        raise exception using
          errcode = '42501',
          message = 'Assignments can only be confirmed within 48 hours of the shift';
      end if;
    end if;
  end if;

  if new.cancelled_at is distinct from old.cancelled_at then
    if new.cancelled_at is null then
      if new.status::text not in ('pending', 'approved', 'waitlisted')
         or old.status::text <> 'cancelled' then
        raise exception using
          errcode = '42501',
          message = 'Only a cancelled assignment can be reactivated';
      end if;
    elsif new.status::text <> 'cancelled' or new.confirmed_at is not null then
      raise exception using
        errcode = '42501',
        message = 'Cancellation timestamps require cancelled status';
    end if;
  end if;

  return new;
end;
$function$;
