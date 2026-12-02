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
  v_raw_seed_name text := btrim(coalesce(seed_full_name, ''), v_ws);
  v_raw_seed_phone text := btrim(coalesce(seed_phone, ''), v_ws);
  v_seed_digits text;
  v_normalized_seed_phone text := null;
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

  if v_raw_seed_phone <> ''
     and char_length(v_raw_seed_phone) <= 64
     and v_raw_seed_phone ~ '^[+0-9().\-\s]+$'
     and position('+' in substr(v_raw_seed_phone, 2)) = 0 then
    v_seed_digits := regexp_replace(v_raw_seed_phone, '\D', '', 'g');
    if char_length(v_seed_digits) between 7 and 15 then
      if left(v_raw_seed_phone, 1) = '+' then
        if char_length(v_seed_digits) between 8 and 15 and left(v_seed_digits, 1) <> '0' then
          v_normalized_seed_phone := '+' || v_seed_digits;
        end if;
      elsif char_length(v_seed_digits) = 10 then
        v_normalized_seed_phone := '+1' || v_seed_digits;
      elsif char_length(v_seed_digits) = 11 and left(v_seed_digits, 1) = '1' then
        v_normalized_seed_phone := '+' || v_seed_digits;
      else
        v_normalized_seed_phone := v_raw_seed_phone;
      end if;
    end if;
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
      else nullif(left(btrim(p.full_name, v_ws), 200), '')
    end,
    case
      when p.phone is not null
        and btrim(p.phone, v_ws) <> ''
        and char_length(btrim(p.phone, v_ws)) <= 64
        and btrim(p.phone, v_ws) ~ '^[+0-9().\-\s]+$'
        and position('+' in substr(btrim(p.phone, v_ws), 2)) = 0
        and char_length(regexp_replace(p.phone, '\D', '', 'g')) between 7 and 15
        then btrim(p.phone, v_ws)
      else null
    end
  into v_profile_name, v_profile_phone
  from public.profiles p
  where p.user_id = owner_user_id;

  v_profile_name := coalesce(
    case
      when position('@' in v_raw_seed_name) > 0 then null
      else nullif(left(v_raw_seed_name, 200), '')
    end,
    v_profile_name
  );
  v_profile_phone := coalesce(v_normalized_seed_phone, v_profile_phone);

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
