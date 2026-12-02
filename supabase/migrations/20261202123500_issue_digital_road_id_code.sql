-- Atomically issue a digital `qr-` Road ID code for an authenticated rider
-- inside a serialized per-user transaction so concurrent requests cannot
-- exceed max_digital_codes.

create or replace function public.issue_digital_road_id_code(
  target_code text,
  owner_user_id uuid,
  seed_full_name text default null,
  seed_phone text default null,
  max_digital_codes integer default 5
)
returns table(status text, code text, profile_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_fn constant pg_catalog.regprocedure :=
    'public.issue_digital_road_id_code(text, uuid, text, text, integer)'::pg_catalog.regprocedure;
  v_ws constant text := E' \t\n\r\f\v';
  v_code text := lower(btrim(coalesce(target_code, ''), v_ws));
  v_cap integer := greatest(1, coalesce(max_digital_codes, 5));
  v_active_digital_count integer;
  v_profile_name text;
  v_profile_phone text;
begin
  -- Fail closed unless EXECUTE in pg_proc is revoked from PUBLIC, anon, and
  -- authenticated and granted to service_role.
  if exists (
       select 1
       from pg_catalog.pg_proc proc,
            pg_catalog.aclexplode(coalesce(proc.proacl, pg_catalog.acldefault('f', proc.proowner))) acl
       where proc.oid = v_fn
         and acl.grantee = 0
         and acl.privilege_type = 'EXECUTE'
     )
     or (
       pg_catalog.to_regrole('anon') is not null
       and pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE')
     )
     or (
       pg_catalog.to_regrole('authenticated') is not null
       and pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE')
     )
     or pg_catalog.to_regrole('service_role') is null
     or not pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE') then
    return query select 'misconfigured_acl'::text, null::text, null::uuid;
    return;
  end if;

  if owner_user_id is null
     or v_code = ''
     or v_code !~ '^qr-[23456789abcdefghijkmnpqrstuvwxyz]{16}$' then
    return query select 'invalid'::text, v_code, null::uuid;
    return;
  end if;

  -- Serialize concurrent digital QR issuance per rider for the duration of
  -- the transaction, even before a public.road_id_profiles row exists.
  perform pg_advisory_xact_lock(
    hashtext('issue_digital_road_id_code'),
    hashtext(owner_user_id::text)
  );

  perform 1
  from public.road_id_profiles rp
  where rp.user_id = owner_user_id
  for update;

  select count(*)::integer
  into v_active_digital_count
  from public.qr_codes q
  where q.profile_id = owner_user_id
    and lower(q.code) like 'qr-%';

  if v_active_digital_count >= v_cap then
    return query select 'limit_reached'::text, null::text, owner_user_id;
    return;
  end if;

  select
    case
      when position('@' in coalesce(p.full_name, '')) > 0 then null
      else nullif(btrim(p.full_name, v_ws), '')
    end,
    nullif(btrim(p.phone, v_ws), '')
  into v_profile_name, v_profile_phone
  from public.profiles p
  where p.user_id = owner_user_id;

  v_profile_name := coalesce(
    case
      when position('@' in coalesce(seed_full_name, '')) > 0 then null
      else nullif(btrim(seed_full_name, v_ws), '')
    end,
    v_profile_name
  );
  v_profile_phone := coalesce(nullif(btrim(seed_phone, v_ws), ''), v_profile_phone);

  insert into public.road_id_profiles (user_id, full_name, phone)
  values (owner_user_id, v_profile_name, v_profile_phone)
  on conflict (user_id) do update
  set
    full_name = case
      when public.road_id_profiles.full_name is null then excluded.full_name
      when position('@' in public.road_id_profiles.full_name) > 0 then coalesce(excluded.full_name, '')
      when btrim(public.road_id_profiles.full_name, v_ws) = '' then ''
      else public.road_id_profiles.full_name
    end,
    phone = case
      when public.road_id_profiles.phone is null then excluded.phone
      when btrim(public.road_id_profiles.phone, v_ws) = '' then ''
      else public.road_id_profiles.phone
    end;

  begin
    insert into public.qr_codes (code, profile_id)
    values (v_code, owner_user_id);
  exception
    when unique_violation then
      return query select 'code_conflict'::text, v_code, null::uuid;
      return;
  end;

  return query select 'issued'::text, v_code, owner_user_id;
end;
$function$;

revoke all on function public.issue_digital_road_id_code(text, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.issue_digital_road_id_code(text, uuid, text, text, integer)
  to service_role;
