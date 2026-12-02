-- Durable, atomic, and revocable group co-owner invitations.
-- Prevents concurrent redemption races, single-use replay, and post-removal
-- renewal or re-redemption within the 24-hour resend window.

create schema if not exists private;

create table if not exists public.group_owner_invites (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  invited_email text not null,
  inviter_user_id uuid not null references auth.users(id) on delete cascade,
  active_nonce text not null,
  original_issued_at timestamptz not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  renewal_expires_at timestamptz not null,
  renewal_count integer not null default 0,
  consumed_at timestamptz,
  consumed_by_user_id uuid references auth.users(id) on delete set null,
  revoked_at timestamptz,
  revoked_by_user_id uuid references auth.users(id) on delete set null,
  revoked_reason text,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint group_owner_invites_email_normalized_chk check (
    invited_email <> ''
    and char_length(invited_email) <= 254
    and invited_email = lower(btrim(invited_email))
  ),
  constraint group_owner_invites_nonce_chk check (
    btrim(active_nonce) <> ''
    and char_length(active_nonce) between 16 and 128
  ),
  constraint group_owner_invites_renewal_count_chk check (renewal_count >= 0),
  constraint group_owner_invites_window_chk check (
    expires_at > issued_at
    and issued_at >= original_issued_at
    and renewal_expires_at > original_issued_at
  )
);

create unique index if not exists group_owner_invites_pending_group_email_uidx
  on public.group_owner_invites (group_id, invited_email)
  where consumed_at is null and revoked_at is null;

create index if not exists group_owner_invites_group_created_idx
  on public.group_owner_invites (group_id, created_at desc);

create index if not exists group_owner_invites_inviter_pending_idx
  on public.group_owner_invites (group_id, inviter_user_id)
  where consumed_at is null and revoked_at is null;

create index if not exists group_owner_invites_consumed_by_idx
  on public.group_owner_invites (group_id, consumed_by_user_id)
  where consumed_by_user_id is not null;

alter table public.group_owner_invites enable row level security;

revoke all on table public.group_owner_invites from public, anon, authenticated;
grant all on table public.group_owner_invites to service_role;

drop policy if exists group_owner_invites_service_role_all on public.group_owner_invites;
create policy group_owner_invites_service_role_all
  on public.group_owner_invites
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists group_owner_invites_no_client_access on public.group_owner_invites;
create policy group_owner_invites_no_client_access
  on public.group_owner_invites
  for all
  to anon, authenticated
  using (false)
  with check (false);

-- Automatically revoke any pending or consumed co-owner invitations associated
-- with an owner whenever their owner membership row is deleted or demoted.
create or replace function private.revoke_group_owner_invites_on_owner_removal()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_now timestamptz := timezone('utc', now());
  v_is_admin boolean := false;
  v_has_auth_email boolean := false;
  v_emails text[] := array[]::text[];
begin
  if old.role::text <> 'owner' then
    return coalesce(new, old);
  end if;

  if tg_op = 'UPDATE'
    and new.role::text = 'owner'
    and new.group_id = old.group_id
    and new.user_id = old.user_id then
    return new;
  end if;

  select exists (
    select 1
    from public.profiles p
    where p.user_id = old.user_id
      and p.admin = true
  ) into v_is_admin;

  select coalesce(array_agg(distinct lower(btrim(p.email))), array[]::text[])
  into v_emails
  from public.profiles p
  where p.user_id = old.user_id
    and p.email is not null
    and btrim(p.email) <> '';

  select exists (
    select 1
    from information_schema.columns c
    where c.table_schema = 'auth'
      and c.table_name = 'users'
      and c.column_name = 'email'
  ) into v_has_auth_email;

  if v_has_auth_email then
    execute
      'select coalesce(array_agg(distinct e), array[]::text[])
       from (
         select unnest($1::text[]) as e
         union
         select lower(btrim(u.email::text)) as e
         from auth.users u
         where u.id = $2
           and u.email is not null
           and btrim(u.email::text) <> ''''
       ) s
       where e is not null and e <> '''''
    into v_emails
    using v_emails, old.user_id;
  end if;

  update public.group_owner_invites i
  set
    revoked_at = v_now,
    revoked_reason = case
      when i.inviter_user_id = old.user_id
        and i.consumed_at is null
        and i.consumed_by_user_id is distinct from old.user_id
        and not (cardinality(v_emails) > 0 and i.invited_email = any(v_emails))
      then 'inviter_removed'
      else 'owner_removed'
    end,
    updated_at = v_now
  where i.group_id = old.group_id
    and i.revoked_at is null
    and (
      i.consumed_by_user_id = old.user_id
      or (
        cardinality(v_emails) > 0
        and i.invited_email = any(v_emails)
      )
      or (
        i.consumed_at is null
        and not v_is_admin
        and i.inviter_user_id = old.user_id
      )
    );

  return coalesce(new, old);
end;
$function$;

revoke all on function private.revoke_group_owner_invites_on_owner_removal()
  from public, anon, authenticated;

drop trigger if exists group_members_revoke_owner_invites_trg on public.group_members;
create trigger group_members_revoke_owner_invites_trg
  after delete or update of role on public.group_members
  for each row
  execute function private.revoke_group_owner_invites_on_owner_removal();

-- Atomically issue a durable pending co-owner invitation after verifying that
-- the inviter is an active group owner or site admin, superseding any earlier
-- unconsumed invite for the same (group_id, invited_email).
create or replace function public.issue_group_owner_invite(
  target_group_id uuid,
  target_invited_email text,
  actor_inviter_user_id uuid,
  initial_nonce text,
  issued_epoch bigint,
  expires_epoch bigint,
  renewal_expires_epoch bigint
)
returns table(status text, invite_id uuid, orig_iat bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_email text := lower(btrim(coalesce(target_invited_email, '')));
  v_nonce text := btrim(coalesce(initial_nonce, ''));
  v_issued_at timestamptz;
  v_expires_at timestamptz;
  v_renewal_expires_at timestamptz;
  v_inviter_active boolean := false;
  v_new_id uuid;
begin
  if target_group_id is null
    or actor_inviter_user_id is null
    or v_email = ''
    or char_length(v_email) > 254
    or char_length(v_nonce) < 16
    or char_length(v_nonce) > 128
    or issued_epoch is null
    or expires_epoch is null
    or renewal_expires_epoch is null
    or issued_epoch <= 0
    or expires_epoch <= issued_epoch
    or renewal_expires_epoch <= issued_epoch then
    return query select 'invalid_request'::text, null::uuid, null::bigint;
    return;
  end if;

  perform 1
  from public.groups g
  where g.id = target_group_id
  for update;

  if not found then
    return query select 'group_not_found'::text, null::uuid, null::bigint;
    return;
  end if;

  select (
    exists (
      select 1
      from public.profiles p
      where p.user_id = actor_inviter_user_id
        and p.admin = true
    )
    or exists (
      select 1
      from public.group_members gm
      where gm.group_id = target_group_id
        and gm.user_id = actor_inviter_user_id
        and gm.role::text = 'owner'
    )
  ) into v_inviter_active;

  if not v_inviter_active then
    return query select 'inviter_inactive'::text, null::uuid, null::bigint;
    return;
  end if;

  v_issued_at := to_timestamp(issued_epoch);
  v_expires_at := to_timestamp(expires_epoch);
  v_renewal_expires_at := to_timestamp(renewal_expires_epoch);

  update public.group_owner_invites i
  set
    revoked_at = v_issued_at,
    revoked_by_user_id = actor_inviter_user_id,
    revoked_reason = 'superseded',
    updated_at = v_issued_at
  where i.group_id = target_group_id
    and i.invited_email = v_email
    and i.consumed_at is null
    and i.revoked_at is null;

  insert into public.group_owner_invites (
    group_id,
    invited_email,
    inviter_user_id,
    active_nonce,
    original_issued_at,
    issued_at,
    expires_at,
    renewal_expires_at,
    created_at,
    updated_at
  ) values (
    target_group_id,
    v_email,
    actor_inviter_user_id,
    v_nonce,
    v_issued_at,
    v_issued_at,
    v_expires_at,
    v_renewal_expires_at,
    v_issued_at,
    v_issued_at
  )
  returning id into v_new_id;

  return query select 'issued'::text, v_new_id, issued_epoch;
end;
$function$;

revoke all on function public.issue_group_owner_invite(uuid, text, uuid, text, bigint, bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.issue_group_owner_invite(uuid, text, uuid, text, bigint, bigint, bigint)
  to service_role;

-- Atomically renew an unconsumed, unrevoked co-owner invitation within its
-- 24-hour renewal window by rotating active_nonce so superseded links cannot
-- fork or replay. Consumed or revoked invitations are strictly rejected.
create or replace function public.renew_group_owner_invite(
  target_invite_id uuid,
  target_group_id uuid,
  target_invited_email text,
  supplied_nonce text,
  next_nonce text,
  now_epoch bigint,
  next_expires_epoch bigint
)
returns table(
  status text,
  invite_id uuid,
  inviter_user_id uuid,
  orig_iat bigint,
  prev_nonce text,
  prev_issued_epoch bigint,
  prev_expires_epoch bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_email text := lower(btrim(coalesce(target_invited_email, '')));
  v_supplied_nonce text := btrim(coalesce(supplied_nonce, ''));
  v_next_nonce text := btrim(coalesce(next_nonce, ''));
  v_invite public.group_owner_invites%rowtype;
  v_orig_epoch bigint;
  v_issued_epoch bigint;
  v_now timestamptz;
  v_inviter_active boolean := false;
begin
  if target_invite_id is null
    or target_group_id is null
    or v_email = ''
    or v_supplied_nonce = ''
    or char_length(v_next_nonce) < 16
    or char_length(v_next_nonce) > 128
    or now_epoch is null
    or next_expires_epoch is null
    or now_epoch <= 0
    or next_expires_epoch <= now_epoch then
    return query select
      'invalid_token'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  perform 1
  from public.groups g
  where g.id = target_group_id
  for update;

  if not found then
    return query select
      'group_not_found'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  select *
  into v_invite
  from public.group_owner_invites i
  where i.id = target_invite_id
  for update;

  if not found then
    return query select
      'invalid_token'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  if v_invite.group_id <> target_group_id then
    return query select
      'group_mismatch'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  if v_invite.invited_email <> v_email then
    return query select
      'email_mismatch'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  if v_invite.revoked_at is not null then
    return query select
      'invite_revoked'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  if v_invite.consumed_at is not null then
    return query select
      'invite_consumed'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  if v_invite.active_nonce <> v_supplied_nonce then
    return query select
      'invite_superseded'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  v_now := to_timestamp(now_epoch);
  if v_now >= v_invite.renewal_expires_at then
    return query select
      'resend_window_expired'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  select (
    exists (
      select 1
      from public.profiles p
      where p.user_id = v_invite.inviter_user_id
        and p.admin = true
    )
    or exists (
      select 1
      from public.group_members gm
      where gm.group_id = target_group_id
        and gm.user_id = v_invite.inviter_user_id
        and gm.role::text = 'owner'
    )
  ) into v_inviter_active;

  if not v_inviter_active then
    return query select
      'inviter_inactive'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  v_orig_epoch := floor(extract(epoch from v_invite.original_issued_at))::bigint;
  v_issued_epoch := greatest(now_epoch, v_orig_epoch);
  if next_expires_epoch <= v_issued_epoch then
    return query select
      'invalid_token'::text,
      null::uuid,
      null::uuid,
      null::bigint,
      null::text,
      null::bigint,
      null::bigint;
    return;
  end if;

  update public.group_owner_invites i
  set
    active_nonce = v_next_nonce,
    issued_at = to_timestamp(v_issued_epoch),
    expires_at = to_timestamp(next_expires_epoch),
    renewal_count = i.renewal_count + 1,
    updated_at = v_now
  where i.id = v_invite.id
    and i.consumed_at is null
    and i.revoked_at is null;

  return query select
    'renewed'::text,
    v_invite.id,
    v_invite.inviter_user_id,
    v_orig_epoch,
    v_invite.active_nonce,
    floor(extract(epoch from v_invite.issued_at))::bigint,
    floor(extract(epoch from v_invite.expires_at))::bigint;
end;
$function$;

revoke all on function public.renew_group_owner_invite(uuid, uuid, text, text, text, bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.renew_group_owner_invite(uuid, uuid, text, text, text, bigint, bigint)
  to service_role;

-- Compensating rollback used when GoTrue OTP dispatch fails after rotating an
-- invite's renewal nonce, preserving the user's current confirmation token.
create or replace function public.rollback_group_owner_invite_renewal(
  target_invite_id uuid,
  expected_nonce text,
  restore_nonce text,
  restore_issued_epoch bigint,
  restore_expires_epoch bigint
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  updated_rows integer;
begin
  if target_invite_id is null
    or btrim(coalesce(expected_nonce, '')) = ''
    or btrim(coalesce(restore_nonce, '')) = ''
    or restore_issued_epoch is null
    or restore_expires_epoch is null
    or restore_expires_epoch <= restore_issued_epoch then
    return false;
  end if;

  update public.group_owner_invites i
  set
    active_nonce = btrim(restore_nonce),
    issued_at = to_timestamp(restore_issued_epoch),
    expires_at = to_timestamp(restore_expires_epoch),
    renewal_count = greatest(0, i.renewal_count - 1),
    updated_at = timezone('utc', now())
  where i.id = target_invite_id
    and i.active_nonce = btrim(expected_nonce)
    and i.consumed_at is null
    and i.revoked_at is null;

  get diagnostics updated_rows = row_count;
  return updated_rows = 1;
end;
$function$;

revoke all on function public.rollback_group_owner_invite_renewal(uuid, text, text, bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.rollback_group_owner_invite_renewal(uuid, text, text, bigint, bigint)
  to service_role;

-- Serialize co-owner invite consumption and group_members insertion in a single
-- database transaction. Guarantees single-use consumption and blocks duplicate,
-- concurrent, revoked, superseded, or post-removal replays.
create or replace function public.redeem_group_owner_invite(
  target_invite_id uuid,
  target_group_id uuid,
  redeemer_user_id uuid,
  redeemer_email text,
  supplied_nonce text,
  now_epoch bigint
)
returns table(status text, can_renew boolean)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_email text := lower(btrim(coalesce(redeemer_email, '')));
  v_nonce text := btrim(coalesce(supplied_nonce, ''));
  v_now timestamptz;
  v_invite public.group_owner_invites%rowtype;
  v_inviter_active boolean := false;
begin
  if target_invite_id is null
    or target_group_id is null
    or redeemer_user_id is null
    or v_email = ''
    or v_nonce = ''
    or now_epoch is null
    or now_epoch <= 0 then
    return query select 'invalid_token'::text, false;
    return;
  end if;

  perform 1
  from public.groups g
  where g.id = target_group_id
  for update;

  if not found then
    return query select 'group_not_found'::text, false;
    return;
  end if;

  select *
  into v_invite
  from public.group_owner_invites i
  where i.id = target_invite_id
  for update;

  if not found then
    return query select 'invalid_token'::text, false;
    return;
  end if;

  if v_invite.group_id <> target_group_id then
    return query select 'group_mismatch'::text, false;
    return;
  end if;

  if v_invite.invited_email <> v_email then
    return query select 'email_mismatch'::text, false;
    return;
  end if;

  if v_invite.revoked_at is not null then
    return query select 'invite_revoked'::text, false;
    return;
  end if;

  if v_invite.consumed_at is not null then
    return query select 'invite_consumed'::text, false;
    return;
  end if;

  if v_invite.active_nonce <> v_nonce then
    return query select 'invite_superseded'::text, false;
    return;
  end if;

  select (
    exists (
      select 1
      from public.profiles p
      where p.user_id = v_invite.inviter_user_id
        and p.admin = true
    )
    or exists (
      select 1
      from public.group_members gm
      where gm.group_id = target_group_id
        and gm.user_id = v_invite.inviter_user_id
        and gm.role::text = 'owner'
    )
  ) into v_inviter_active;

  if not v_inviter_active then
    return query select 'inviter_inactive'::text, false;
    return;
  end if;

  v_now := to_timestamp(now_epoch);
  if v_now >= v_invite.expires_at then
    if v_now < v_invite.renewal_expires_at then
      return query select 'invite_expired'::text, true;
    else
      return query select 'resend_window_expired'::text, false;
    end if;
    return;
  end if;

  update public.group_owner_invites i
  set
    consumed_at = v_now,
    consumed_by_user_id = redeemer_user_id,
    updated_at = v_now
  where i.id = v_invite.id
    and i.consumed_at is null
    and i.revoked_at is null;

  if not found then
    return query select 'invite_consumed'::text, false;
    return;
  end if;

  if not exists (
    select 1
    from public.group_members gm
    where gm.group_id = target_group_id
      and gm.user_id = redeemer_user_id
      and gm.role::text = 'owner'
  ) then
    insert into public.group_members (group_id, user_id, role)
    values (target_group_id, redeemer_user_id, 'owner')
    on conflict do nothing;

    if not exists (
      select 1
      from public.group_members gm
      where gm.group_id = target_group_id
        and gm.user_id = redeemer_user_id
        and gm.role::text = 'owner'
    ) then
      update public.group_members gm
      set role = 'owner'
      where gm.ctid = (
        select gm2.ctid
        from public.group_members gm2
        where gm2.group_id = target_group_id
          and gm2.user_id = redeemer_user_id
        limit 1
      );
    end if;

    if not exists (
      select 1
      from public.group_members gm
      where gm.group_id = target_group_id
        and gm.user_id = redeemer_user_id
        and gm.role::text = 'owner'
    ) then
      raise exception 'Failed to grant owner membership for user % in group %', redeemer_user_id, target_group_id;
    end if;
  end if;

  return query select 'redeemed'::text, false;
end;
$function$;

revoke all on function public.redeem_group_owner_invite(uuid, uuid, uuid, text, text, bigint)
  from public, anon, authenticated;
grant execute on function public.redeem_group_owner_invite(uuid, uuid, uuid, text, text, bigint)
  to service_role;

-- Explicitly revoke one or more pending co-owner invitations for a group.
create or replace function public.revoke_group_owner_invite(
  target_group_id uuid,
  actor_user_id uuid,
  target_invite_id uuid default null,
  target_invited_email text default null,
  revoke_reason text default 'revoked_by_manager'
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_email text := nullif(lower(btrim(coalesce(target_invited_email, ''))), '');
  v_reason text := coalesce(nullif(btrim(coalesce(revoke_reason, '')), ''), 'revoked_by_manager');
  v_now timestamptz := timezone('utc', now());
  v_count integer := 0;
begin
  if target_group_id is null or (target_invite_id is null and v_email is null) then
    return 0;
  end if;

  perform 1
  from public.groups g
  where g.id = target_group_id
  for update;

  if not found then
    return 0;
  end if;

  update public.group_owner_invites i
  set
    revoked_at = v_now,
    revoked_by_user_id = actor_user_id,
    revoked_reason = v_reason,
    updated_at = v_now
  where i.group_id = target_group_id
    and i.consumed_at is null
    and i.revoked_at is null
    and (
      (target_invite_id is not null and i.id = target_invite_id)
      or (v_email is not null and i.invited_email = v_email)
    );

  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

revoke all on function public.revoke_group_owner_invite(uuid, uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.revoke_group_owner_invite(uuid, uuid, uuid, text, text)
  to service_role;

-- Atomically remove a group owner and revoke any pending or consumed co-owner
-- invitations tied to that user (including pending invites addressed to their
-- email even if no owner row was present yet).
create or replace function public.remove_group_owner(
  target_group_id uuid,
  target_user_id uuid,
  actor_user_id uuid default null
)
returns table(removed boolean, revoked_invites integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_now timestamptz := timezone('utc', now());
  v_deleted integer := 0;
  v_revoked integer := 0;
  v_is_admin boolean := false;
  v_has_auth_email boolean := false;
  v_emails text[] := array[]::text[];
begin
  if target_group_id is null or target_user_id is null then
    return query select false, 0;
    return;
  end if;

  perform 1
  from public.groups g
  where g.id = target_group_id
  for update;

  if not found then
    return query select false, 0;
    return;
  end if;

  select exists (
    select 1
    from public.profiles p
    where p.user_id = target_user_id
      and p.admin = true
  ) into v_is_admin;

  select coalesce(array_agg(distinct lower(btrim(p.email))), array[]::text[])
  into v_emails
  from public.profiles p
  where p.user_id = target_user_id
    and p.email is not null
    and btrim(p.email) <> '';

  select exists (
    select 1
    from information_schema.columns c
    where c.table_schema = 'auth'
      and c.table_name = 'users'
      and c.column_name = 'email'
  ) into v_has_auth_email;

  if v_has_auth_email then
    execute
      'select coalesce(array_agg(distinct e), array[]::text[])
       from (
         select unnest($1::text[]) as e
         union
         select lower(btrim(u.email::text)) as e
         from auth.users u
         where u.id = $2
           and u.email is not null
           and btrim(u.email::text) <> ''''
       ) s
       where e is not null and e <> '''''
    into v_emails
    using v_emails, target_user_id;
  end if;

  update public.group_owner_invites i
  set
    revoked_at = v_now,
    revoked_by_user_id = actor_user_id,
    revoked_reason = case
      when i.inviter_user_id = target_user_id
        and i.consumed_at is null
        and i.consumed_by_user_id is distinct from target_user_id
        and not (cardinality(v_emails) > 0 and i.invited_email = any(v_emails))
      then 'inviter_removed'
      else 'owner_removed'
    end,
    updated_at = v_now
  where i.group_id = target_group_id
    and i.revoked_at is null
    and (
      i.consumed_by_user_id = target_user_id
      or (
        cardinality(v_emails) > 0
        and i.invited_email = any(v_emails)
      )
      or (
        i.consumed_at is null
        and not v_is_admin
        and i.inviter_user_id = target_user_id
      )
    );

  get diagnostics v_revoked = row_count;

  delete from public.group_members gm
  where gm.group_id = target_group_id
    and gm.user_id = target_user_id
    and gm.role::text = 'owner';

  get diagnostics v_deleted = row_count;
  return query select (v_deleted > 0), v_revoked;
end;
$function$;

revoke all on function public.remove_group_owner(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.remove_group_owner(uuid, uuid, uuid)
  to service_role;

-- Preflight & post-apply verification (read-only):
-- Run before and after applying 20261202173500_add_atomic_revocable_group_owner_invites.sql
-- on the production Supabase database (https://supabase.3fp.org):
--
-- select
--   max(version) as latest_applied_migration,
--   to_regclass('public.group_owner_invites') is not null as has_table,
--   to_regclass('public.group_owner_invites_pending_group_email_uidx') is not null as has_pending_uidx,
--   coalesce((
--     select c.relrowsecurity
--     from pg_class c
--     join pg_namespace n on n.oid = c.relnamespace
--     where n.nspname = 'public' and c.relname = 'group_owner_invites'
--   ), false) as rls_enabled,
--   exists (
--     select 1
--     from pg_trigger t
--     where t.tgrelid = 'public.group_members'::regclass
--       and t.tgname = 'group_members_revoke_owner_invites_trg'
--       and not t.tgisinternal
--   ) as has_owner_removal_trigger,
--   (
--     case when to_regclass('public.group_owner_invites') is null then null else (
--       not has_table_privilege('anon', 'public.group_owner_invites', 'SELECT')
--       and not has_table_privilege('authenticated', 'public.group_owner_invites', 'SELECT')
--       and has_table_privilege('service_role', 'public.group_owner_invites', 'SELECT')
--       and has_table_privilege('service_role', 'public.group_owner_invites', 'INSERT')
--       and has_table_privilege('service_role', 'public.group_owner_invites', 'UPDATE')
--     ) end
--   ) as service_role_only_table_grants,
--   (
--     select count(*)
--     from unnest(array[
--       'public.issue_group_owner_invite(uuid,text,uuid,text,bigint,bigint,bigint)',
--       'public.renew_group_owner_invite(uuid,uuid,text,text,text,bigint,bigint)',
--       'public.rollback_group_owner_invite_renewal(uuid,text,text,bigint,bigint)',
--       'public.redeem_group_owner_invite(uuid,uuid,uuid,text,text,bigint)',
--       'public.revoke_group_owner_invite(uuid,uuid,uuid,text,text)',
--       'public.remove_group_owner(uuid,uuid,uuid)'
--     ]) as sig
--     where to_regprocedure(sig) is not null
--       and not has_function_privilege('anon', to_regprocedure(sig), 'EXECUTE')
--       and not has_function_privilege('authenticated', to_regprocedure(sig), 'EXECUTE')
--       and has_function_privilege('service_role', to_regprocedure(sig), 'EXECUTE')
--   ) as verified_service_role_rpc_count
-- from supabase_migrations.schema_migrations;

