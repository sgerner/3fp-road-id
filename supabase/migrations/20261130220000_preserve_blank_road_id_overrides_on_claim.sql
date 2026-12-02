-- Preserve intentional blank ("") responder identity overrides and scrub
-- email-derived names atomically inside public.claim_road_id_code so bracelet
-- claims never expose inherited profile identity on interruption or require a
-- separate post-claim update that could overwrite concurrent edits.

create or replace function public.claim_road_id_code(
  target_code text,
  claimant_user_id uuid,
  seed_full_name text default null,
  seed_phone text default null
)
returns table(status text, code text, profile_id uuid)
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_ws constant text := E' \t\n\r\f\v';
  v_code text := btrim(coalesce(target_code, ''), v_ws);
  v_qr record;
  v_profile_name text;
  v_profile_phone text;
begin
  if claimant_user_id is null or v_code = '' or v_code !~ '^[A-Za-z0-9_-]{4,64}$' then
    return query select 'invalid'::text, v_code, null::uuid;
    return;
  end if;

  select q.code, q.profile_id
  into v_qr
  from public.qr_codes q
  where q.code = v_code
  for update;

  if not found then
    return query select 'not_found'::text, v_code, null::uuid;
    return;
  end if;

  if v_qr.profile_id is not null and v_qr.profile_id <> claimant_user_id then
    return query select 'conflict'::text, v_qr.code, null::uuid;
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
  where p.user_id = claimant_user_id;

  v_profile_name := coalesce(
    case
      when position('@' in coalesce(seed_full_name, '')) > 0 then null
      else nullif(btrim(seed_full_name, v_ws), '')
    end,
    v_profile_name
  );
  v_profile_phone := coalesce(nullif(btrim(seed_phone, v_ws), ''), v_profile_phone);

  insert into public.road_id_profiles (user_id, full_name, phone)
  values (claimant_user_id, v_profile_name, v_profile_phone)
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

  if v_qr.profile_id = claimant_user_id then
    return query select 'already_owned'::text, v_qr.code, claimant_user_id;
    return;
  end if;

  update public.qr_codes q
  set profile_id = claimant_user_id
  where q.code = v_qr.code
    and q.profile_id is null;

  return query select 'claimed'::text, v_qr.code, claimant_user_id;
end;
$function$;

revoke all on function public.claim_road_id_code(text, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_road_id_code(text, uuid, text, text)
  to service_role;
