begin;

do $$
declare
	fn_sig text;
	fn_oid regprocedure;
	public_execute boolean;
begin
	if has_table_privilege('anon', 'public.group_owner_invites', 'SELECT')
		or has_table_privilege('authenticated', 'public.group_owner_invites', 'SELECT')
		or has_table_privilege('anon', 'public.group_owner_invites', 'INSERT')
		or has_table_privilege('authenticated', 'public.group_owner_invites', 'INSERT')
		or not has_table_privilege('service_role', 'public.group_owner_invites', 'SELECT')
		or not has_table_privilege('service_role', 'public.group_owner_invites', 'INSERT')
		or not has_table_privilege('service_role', 'public.group_owner_invites', 'UPDATE') then
		raise exception 'public.group_owner_invites table grants do not enforce service_role-only access';
	end if;

	foreach fn_sig in array array[
		'public.issue_group_owner_invite(uuid,text,uuid,text,bigint,bigint,bigint)',
		'public.renew_group_owner_invite(uuid,uuid,text,text,text,bigint,bigint)',
		'public.rollback_group_owner_invite_renewal(uuid,text,text,bigint,bigint)',
		'public.redeem_group_owner_invite(uuid,uuid,uuid,text,text,bigint)',
		'public.revoke_group_owner_invite(uuid,uuid,uuid,text,text)',
		'public.remove_group_owner(uuid,uuid,uuid)'
	] loop
		fn_oid := fn_sig::regprocedure;
		select exists (
			select 1
			from pg_proc proc,
				aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
			where proc.oid = fn_oid
				and acl.grantee = 0
				and acl.privilege_type = 'EXECUTE'
		)
		into public_execute;

		if public_execute
			or has_function_privilege('anon', fn_oid, 'EXECUTE')
			or has_function_privilege('authenticated', fn_oid, 'EXECUTE')
			or not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
			raise exception 'Function % does not enforce service_role-only EXECUTE grants', fn_sig;
		end if;
	end loop;
end $$;

insert into auth.users (id, email) values
	('00000000-0000-4000-8000-000000000901', 'owner-fixture@example.invalid'),
	('00000000-0000-4000-8000-000000000902', 'coowner-fixture@example.invalid'),
	('00000000-0000-4000-8000-000000000903', 'pending-fixture@example.invalid');

insert into public.profiles (user_id, email, admin) values
	('00000000-0000-4000-8000-000000000901', 'owner-fixture@example.invalid', false),
	('00000000-0000-4000-8000-000000000902', 'coowner-fixture@example.invalid', false),
	('00000000-0000-4000-8000-000000000903', 'pending-fixture@example.invalid', false)
on conflict (user_id) do update set email = excluded.email, admin = excluded.admin;

insert into public.groups (id, name, slug, microsite_slug, city, state_region, country) values
	(
		'00000000-0000-4000-8000-000000000911',
		'Invite Fixture Club',
		'invite-fixture-club',
		'invite-fixture-club',
		'Madison',
		'WI',
		'US'
	);

insert into public.group_members (group_id, user_id, role) values
	('00000000-0000-4000-8000-000000000911', '00000000-0000-4000-8000-000000000901', 'owner');

set local role service_role;

do $$
declare
	v_group constant uuid := '00000000-0000-4000-8000-000000000911';
	v_manager constant uuid := '00000000-0000-4000-8000-000000000901';
	v_coowner constant uuid := '00000000-0000-4000-8000-000000000902';
	v_pending constant uuid := '00000000-0000-4000-8000-000000000903';
	v_t0 constant bigint := 1795990000;
	v_invite_id uuid;
	v_pending_id uuid;
	v_status text;
	v_can_renew boolean;
	v_removed boolean;
	v_revoked_count integer;
	v_owner_rows integer;
begin
	select i.status, i.invite_id
	into v_status, v_invite_id
	from public.issue_group_owner_invite(
		v_group,
		'coowner-fixture@example.invalid',
		v_manager,
		'nonce_fixture_initial_0001',
		v_t0,
		v_t0 + 900,
		v_t0 + 86400
	) i;

	if v_status <> 'issued' or v_invite_id is null then
		raise exception 'Expected issue_group_owner_invite to return issued, got %', v_status;
	end if;

	select r.status, r.can_renew
	into v_status, v_can_renew
	from public.redeem_group_owner_invite(
		v_invite_id,
		v_group,
		v_coowner,
		'coowner-fixture@example.invalid',
		'nonce_fixture_initial_0001',
		v_t0 + 120
	) r;

	if v_status <> 'redeemed' or v_can_renew then
		raise exception 'Expected initial redemption to return redeemed/false, got %/%', v_status, v_can_renew;
	end if;

	select r.status, r.can_renew
	into v_status, v_can_renew
	from public.redeem_group_owner_invite(
		v_invite_id,
		v_group,
		v_coowner,
		'coowner-fixture@example.invalid',
		'nonce_fixture_initial_0001',
		v_t0 + 125
	) r;

	if v_status <> 'invite_consumed' or v_can_renew then
		raise exception 'Expected duplicate redemption to return invite_consumed/false, got %/%', v_status, v_can_renew;
	end if;

	select rn.status
	into v_status
	from public.renew_group_owner_invite(
		v_invite_id,
		v_group,
		'coowner-fixture@example.invalid',
		'nonce_fixture_initial_0001',
		'nonce_fixture_renew_00002',
		v_t0 + 1200,
		v_t0 + 2100
	) rn;

	if v_status <> 'invite_consumed' then
		raise exception 'Expected consumed invite renewal to return invite_consumed, got %', v_status;
	end if;

	select rm.removed, rm.revoked_invites
	into v_removed, v_revoked_count
	from public.remove_group_owner(v_group, v_coowner, v_manager) rm;

	if not v_removed or v_revoked_count < 1 then
		raise exception 'Expected remove_group_owner to remove owner and revoke consumed invite, got %/%', v_removed, v_revoked_count;
	end if;

	select r.status, r.can_renew
	into v_status, v_can_renew
	from public.redeem_group_owner_invite(
		v_invite_id,
		v_group,
		v_coowner,
		'coowner-fixture@example.invalid',
		'nonce_fixture_initial_0001',
		v_t0 + 300
	) r;

	if v_status <> 'invite_revoked' or v_can_renew then
		raise exception 'Expected post-removal redemption replay to return invite_revoked/false, got %/%', v_status, v_can_renew;
	end if;

	select rn.status
	into v_status
	from public.renew_group_owner_invite(
		v_invite_id,
		v_group,
		'coowner-fixture@example.invalid',
		'nonce_fixture_initial_0001',
		'nonce_fixture_renew_00003',
		v_t0 + 1800,
		v_t0 + 2700
	) rn;

	if v_status <> 'invite_revoked' then
		raise exception 'Expected post-removal <24h renewal to return invite_revoked, got %', v_status;
	end if;

	select count(*)
	into v_owner_rows
	from public.group_members gm
	where gm.group_id = v_group
		and gm.user_id = v_coowner
		and gm.role = 'owner';

	if v_owner_rows <> 0 then
		raise exception 'Removed co-owner regained ownership unexpectedly';
	end if;

	select i.status, i.invite_id
	into v_status, v_pending_id
	from public.issue_group_owner_invite(
		v_group,
		'pending-fixture@example.invalid',
		v_manager,
		'nonce_pending_initial_0001',
		v_t0 + 400,
		v_t0 + 1300,
		v_t0 + 86800
	) i;

	v_revoked_count := public.revoke_group_owner_invite(
		v_group,
		v_manager,
		v_pending_id,
		null,
		'revoked_by_manager'
	);

	if v_revoked_count <> 1 then
		raise exception 'Expected revoke_group_owner_invite to revoke 1 pending invite, got %', v_revoked_count;
	end if;

	select r.status
	into v_status
	from public.redeem_group_owner_invite(
		v_pending_id,
		v_group,
		v_pending,
		'pending-fixture@example.invalid',
		'nonce_pending_initial_0001',
		v_t0 + 450
	) r;

	if v_status <> 'invite_revoked' then
		raise exception 'Expected revoked pending invite redemption to return invite_revoked, got %', v_status;
	end if;
end $$;

rollback;
