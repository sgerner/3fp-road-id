import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export let OWNER_INVITE_SECRET = process.env.OWNER_INVITE_SECRET || ""; export let SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "local-test-service-secret"; export let SUPABASE_URL = process.env.SUPABASE_URL || ""; export let OWNER_INVITE_TTL_SECONDS = process.env.OWNER_INVITE_TTL_SECONDS || ""; export function __syncEnv() { OWNER_INVITE_SECRET = process.env.OWNER_INVITE_SECRET || ""; SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "local-test-service-secret"; SUPABASE_URL = process.env.SUPABASE_URL || ""; OWNER_INVITE_TTL_SECONDS = process.env.OWNER_INVITE_TTL_SECONDS || ""; }'
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org";'
			};
		}
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const dev = false; export const browser = false; export const building = false;'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const candidate = path.resolve('src/lib', `${specifier.slice('#lib/'.length)}.js`);
			if (fs.existsSync(candidate)) {
				return {
					shortCircuit: true,
					url: pathToFileURL(candidate).href
				};
			}
		}
		return nextResolve(specifier, context);
	}
});

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'group_owner_invites RPCs enforce service_role-only RLS, single-use consumption, concurrent FOR UPDATE serialization, explicit revocation, and owner-removal replay blocking',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `group_owner_invites_test_${process.pid}`;

		/** @param {string} connection @param {string} sql */
		const runSync = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		/** @param {string} connection @param {string} sql */
		const expectSqlFailure = (connection, sql) => {
			assert.throws(() => {
				execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
					input: sql,
					encoding: 'utf8',
					stdio: ['pipe', 'pipe', 'pipe']
				});
			});
		};

		/** @param {string} connection @param {string} sql */
		const runConcurrentSql = (connection, sql) =>
			/** @type {Promise<string>} */ (
				new Promise((resolve, reject) => {
					const child = execFile(
						'psql',
						[connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
						{ encoding: 'utf8' },
						(err, stdout, stderr) => {
							if (err) reject(new Error(stderr || err.message));
							else resolve(stdout.trim());
						}
					);
					child.stdin?.end(sql);
				})
			);

		runSync(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		runSync(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		const group1 = '10000000-0000-0000-0000-000000000001';
		const managerUser = '00000000-0000-0000-0000-0000000000a1';
		const userB = '00000000-0000-0000-0000-0000000000b2';
		const userC = '00000000-0000-0000-0000-0000000000c3';
		const userD = '00000000-0000-0000-0000-0000000000d4';
		const userOutsider = '00000000-0000-0000-0000-0000000000e5';
		const t0 = 1_795_990_000;

		try {
			runSync(
				testDbUrl,
				`
				create extension if not exists pgcrypto;
				create schema if not exists auth;
				create table auth.users (
					id uuid primary key,
					email text
				);
				create or replace function auth.uid() returns uuid language sql stable as $$
					select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
				$$;
				grant usage on schema public, auth to anon, authenticated, service_role;

				create type public.group_member_role as enum ('owner', 'member');

				create table public.profiles (
					user_id uuid primary key references auth.users(id) on delete cascade,
					email text,
					admin boolean not null default false
				);

				create table public.groups (
					id uuid primary key,
					slug text unique not null,
					name text not null
				);

				create table public.group_members (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					user_id uuid not null references auth.users(id) on delete cascade,
					role public.group_member_role not null,
					unique (group_id, user_id, role)
				);

				grant select on public.groups, public.profiles, public.group_members to anon, authenticated;
				grant all on public.groups, public.profiles, public.group_members, auth.users to service_role;

				insert into auth.users (id, email) values
					('${managerUser}', 'owner@madisonbikes.org'),
					('${userB}', 'coowner@madisonbikes.org'),
					('${userC}', 'concurrent@madisonbikes.org'),
					('${userD}', 'tempowner@madisonbikes.org'),
					('${userOutsider}', 'outsider@madisonbikes.org');

				insert into public.profiles (user_id, email, admin) values
					('${managerUser}', 'owner@madisonbikes.org', false),
					('${userB}', 'coowner@madisonbikes.org', false),
					('${userC}', 'concurrent@madisonbikes.org', false),
					('${userD}', 'tempowner@madisonbikes.org', false),
					('${userOutsider}', 'outsider@madisonbikes.org', false);

				insert into public.groups (id, slug, name) values
					('${group1}', 'madison-bikes-inc-madison-wi', 'Madison Bikes');

				insert into public.group_members (group_id, user_id, role) values
					('${group1}', '${managerUser}', 'owner');

				${fs.readFileSync(
					'supabase/migrations/20261202173500_add_atomic_revocable_group_owner_invites.sql',
					'utf8'
				)}
				`
			);

			// 0. Pre-cutover backwards compatibility (schema applied before 3fp-web deploy):
			// authenticated RLS INSERT/DELETE on public.group_members (used by pre-cutover main)
			// fires group_members_revoke_owner_invites_trg cleanly without privilege errors.
			runSync(
				testDbUrl,
				`
				alter table public.group_members enable row level security;
				grant insert, delete on public.group_members to authenticated;
				create policy group_members_test_owner_manage on public.group_members
					for all to authenticated
					using (true)
					with check (true);
				set local role authenticated;
				select set_config('request.jwt.claim.sub', '${managerUser}', true);
				insert into public.group_members (group_id, user_id, role)
					values ('${group1}', '${userOutsider}', 'owner');
				delete from public.group_members
					where group_id = '${group1}' and user_id = '${userOutsider}' and role = 'owner';
				`
			);
			const preCutoverOutsiderCount = runSync(
				testDbUrl,
				`select count(*) from public.group_members where group_id = '${group1}' and user_id = '${userOutsider}';`
			);
			assert.equal(preCutoverOutsiderCount, '0');

			// 1. Privilege & RLS checks: anon and authenticated cannot access table or RPCs
			for (const clientRole of ['anon', 'authenticated']) {
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select count(*) from public.group_owner_invites;`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select * from public.issue_group_owner_invite('${group1}', 'coowner@madisonbikes.org', '${managerUser}', 'nonce_0123456789abcdef', ${t0}, ${t0 + 900}, ${t0 + 86400});`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select * from public.redeem_group_owner_invite(gen_random_uuid(), '${group1}', '${userB}', 'coowner@madisonbikes.org', 'nonce_0123456789abcdef', ${t0 + 60});`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select * from public.renew_group_owner_invite(gen_random_uuid(), '${group1}', 'coowner@madisonbikes.org', 'nonce_0123456789abcdef', 'nonce_fedcba9876543210', ${t0 + 60}, ${t0 + 960});`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select * from public.revoke_group_owner_invite('${group1}', '${managerUser}', null, 'coowner@madisonbikes.org', 'test');`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select * from public.remove_group_owner('${group1}', '${userB}', '${managerUser}');`
				);
			}

			// 2. Single-use atomic redemption (including existing member -> owner) + sequential duplicate replay + consumed renewal rejection
			runSync(
				testDbUrl,
				`insert into public.group_members (group_id, user_id, role) values ('${group1}', '${userB}', 'member');`
			);
			const nonceB1 = 'nonce_userb_initial_123456';
			const issuedB = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || invite_id || '|' || orig_iat
				 from public.issue_group_owner_invite('${group1}', 'CoOwner@MadisonBikes.org', '${managerUser}', '${nonceB1}', ${t0}, ${t0 + 900}, ${t0 + 86400});`
			);
			const [issuedBStatus, inviteIdB, issuedBOrigIat] = issuedB.split('|');
			assert.equal(issuedBStatus, 'issued');
			assert.ok(inviteIdB);
			assert.equal(Number(issuedBOrigIat), t0);

			const firstRedeemB = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || can_renew
				 from public.redeem_group_owner_invite('${inviteIdB}', '${group1}', '${userB}', 'coowner@madisonbikes.org', '${nonceB1}', ${t0 + 120});`
			);
			assert.equal(firstRedeemB, 'redeemed|false');

			const memberCountAfterFirst = runSync(
				testDbUrl,
				`select count(*) from public.group_members where group_id = '${group1}' and user_id = '${userB}' and role = 'owner';`
			);
			assert.equal(memberCountAfterFirst, '1');

			// Duplicate sequential replay of the consumed token fails with invite_consumed
			const duplicateRedeemB = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || can_renew
				 from public.redeem_group_owner_invite('${inviteIdB}', '${group1}', '${userB}', 'coowner@madisonbikes.org', '${nonceB1}', ${t0 + 125});`
			);
			assert.equal(duplicateRedeemB, 'invite_consumed|false');

			// Attempting to renew a consumed invite within 24h fails with invite_consumed
			const renewConsumedBeforeRemoval = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.renew_group_owner_invite('${inviteIdB}', '${group1}', 'coowner@madisonbikes.org', '${nonceB1}', 'nonce_userb_renew_attempt_1', ${t0 + 1200}, ${t0 + 2100});`
			);
			assert.equal(renewConsumedBeforeRemoval, 'invite_consumed');

			// 3. Owner removal (via remove_group_owner RPC) revokes consumed invite and blocks both direct replay and <24h renewal
			const removedB = runSync(
				testDbUrl,
				`set role service_role;
				 select removed || '|' || revoked_invites
				 from public.remove_group_owner('${group1}', '${userB}', '${managerUser}');`
			);
			assert.equal(removedB, 'true|1');

			const inviteBAfterRemoval = runSync(
				testDbUrl,
				`select (revoked_at is not null) || '|' || coalesce(revoked_reason, '') || '|' || coalesce(revoked_by_user_id::text, '')
				 from public.group_owner_invites where id = '${inviteIdB}';`
			);
			assert.equal(inviteBAfterRemoval, `true|owner_removed|${managerUser}`);

			// Replay of removed owner's token within initial 15m TTL fails with invite_revoked and does NOT re-add owner
			const replayAfterRemovalB = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || can_renew
				 from public.redeem_group_owner_invite('${inviteIdB}', '${group1}', '${userB}', 'coowner@madisonbikes.org', '${nonceB1}', ${t0 + 300});`
			);
			assert.equal(replayAfterRemovalB, 'invite_revoked|false');

			// Renewal of removed owner's invite within 24h fails with invite_revoked
			const renewAfterRemovalB = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.renew_group_owner_invite('${inviteIdB}', '${group1}', 'coowner@madisonbikes.org', '${nonceB1}', 'nonce_userb_renew_attempt_2', ${t0 + 3600}, ${t0 + 4500});`
			);
			assert.equal(renewAfterRemovalB, 'invite_revoked');

			const ownerCountAfterRemovalReplay = runSync(
				testDbUrl,
				`select count(*) from public.group_members where group_id = '${group1}' and user_id = '${userB}' and role = 'owner';`
			);
			assert.equal(ownerCountAfterRemovalReplay, '0');

			const memberRoleStillIntact = runSync(
				testDbUrl,
				`select count(*) from public.group_members where group_id = '${group1}' and user_id = '${userB}' and role = 'member';`
			);
			assert.equal(memberRoleStillIntact, '1');

			// 4. Concurrent redemption race serializes via FOR UPDATE (only one caller wins, the other gets invite_consumed)
			const nonceC = 'nonce_userc_concurrent_race_1';
			const issuedC = runSync(
				testDbUrl,
				`set role service_role;
				 select invite_id
				 from public.issue_group_owner_invite('${group1}', 'concurrent@madisonbikes.org', '${managerUser}', '${nonceC}', ${t0}, ${t0 + 900}, ${t0 + 86400});`
			);
			assert.ok(issuedC);

			const [race1, race2] = await Promise.all([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 select status || '|' || can_renew
					 from public.redeem_group_owner_invite('${issuedC}', '${group1}', '${userC}', 'concurrent@madisonbikes.org', '${nonceC}', ${t0 + 60});
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 select status || '|' || can_renew
					 from public.redeem_group_owner_invite('${issuedC}', '${group1}', '${userC}', 'concurrent@madisonbikes.org', '${nonceC}', ${t0 + 60});
					 commit;`
				)
			]);

			const raceOutcomes = [
				race1.split('\n').filter(Boolean)[0],
				race2.split('\n').filter(Boolean)[0]
			].sort();
			assert.deepEqual(raceOutcomes, ['invite_consumed|false', 'redeemed|false']);

			const memberCountC = runSync(
				testDbUrl,
				`select count(*) from public.group_members where group_id = '${group1}' and user_id = '${userC}' and role = 'owner';`
			);
			assert.equal(memberCountC, '1');

			// Direct SQL deletion from group_members also fires trigger to revoke consumed invite
			runSync(
				testDbUrl,
				`delete from public.group_members where group_id = '${group1}' and user_id = '${userC}';`
			);
			const triggerRevokedStatusC = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.renew_group_owner_invite('${issuedC}', '${group1}', 'concurrent@madisonbikes.org', '${nonceC}', 'nonce_userc_after_delete_1', ${t0 + 1800}, ${t0 + 2700});`
			);
			assert.equal(triggerRevokedStatusC, 'invite_revoked');

			// 5. Removing a non-admin co-owner also revokes unconsumed invites issued by that removed owner
			runSync(
				testDbUrl,
				`insert into public.group_members (group_id, user_id, role) values ('${group1}', '${userD}', 'owner');`
			);
			const nonceOutsider = 'nonce_outsider_from_userd_1';
			const outsiderInviteId = runSync(
				testDbUrl,
				`set role service_role;
				 select invite_id
				 from public.issue_group_owner_invite('${group1}', 'outsider@madisonbikes.org', '${userD}', '${nonceOutsider}', ${t0}, ${t0 + 900}, ${t0 + 86400});`
			);
			const removedD = runSync(
				testDbUrl,
				`set role service_role; select removed || '|' || revoked_invites from public.remove_group_owner('${group1}', '${userD}', null);`
			);
			assert.equal(removedD, 'true|1');
			const outsiderRedeemAfterInviterRemoved = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || can_renew
				 from public.redeem_group_owner_invite('${outsiderInviteId}', '${group1}', '${userOutsider}', 'outsider@madisonbikes.org', '${nonceOutsider}', ${t0 + 100});`
			);
			assert.equal(outsiderRedeemAfterInviterRemoved, 'invite_revoked|false');

			// 6. Superseding, nonce rotation, rollback on failed OTP dispatch, and explicit manager revocation
			const nonceSup1 = 'nonce_supersede_first_12345';
			const firstSupId = runSync(
				testDbUrl,
				`set role service_role;
				 select invite_id
				 from public.issue_group_owner_invite('${group1}', 'outsider@madisonbikes.org', '${managerUser}', '${nonceSup1}', ${t0 + 200}, ${t0 + 1100}, ${t0 + 86600});`
			);
			const nonceSup2 = 'nonce_supersede_second_1234';
			const secondSupId = runSync(
				testDbUrl,
				`set role service_role;
				 select invite_id
				 from public.issue_group_owner_invite('${group1}', 'outsider@madisonbikes.org', '${managerUser}', '${nonceSup2}', ${t0 + 300}, ${t0 + 1200}, ${t0 + 86700});`
			);
			assert.notEqual(firstSupId, secondSupId);

			const supersededFirstRedeem = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.redeem_group_owner_invite('${firstSupId}', '${group1}', '${userOutsider}', 'outsider@madisonbikes.org', '${nonceSup1}', ${t0 + 350});`
			);
			assert.equal(supersededFirstRedeem, 'invite_revoked');

			// Renew secondSupId -> rotates nonceSup2 to nonceSup3
			const nonceSup3 = 'nonce_supersede_renewed_123';
			const renewedSup = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || prev_nonce
				 from public.renew_group_owner_invite('${secondSupId}', '${group1}', 'outsider@madisonbikes.org', '${nonceSup2}', '${nonceSup3}', ${t0 + 1300}, ${t0 + 2200});`
			);
			assert.equal(renewedSup, `renewed|${nonceSup2}`);

			// Old nonceSup2 is now superseded
			const staleNonceRedeem = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.redeem_group_owner_invite('${secondSupId}', '${group1}', '${userOutsider}', 'outsider@madisonbikes.org', '${nonceSup2}', ${t0 + 1350});`
			);
			assert.equal(staleNonceRedeem, 'invite_superseded');

			// Rollback restores nonceSup2 when OTP delivery fails
			const rolledBack = runSync(
				testDbUrl,
				`set role service_role;
				 select public.rollback_group_owner_invite_renewal('${secondSupId}', '${nonceSup3}', '${nonceSup2}', ${t0 + 300}, ${t0 + 1200});`
			);
			assert.equal(rolledBack, 't');

			// Explicit manager revocation blocks both redeem and renew
			const revokedCount = runSync(
				testDbUrl,
				`set role service_role;
				 select public.revoke_group_owner_invite('${group1}', '${managerUser}', '${secondSupId}', null, 'revoked_by_manager');`
			);
			assert.equal(revokedCount, '1');

			const redeemExplicitlyRevoked = runSync(
				testDbUrl,
				`set role service_role;
				 select status || '|' || can_renew
				 from public.redeem_group_owner_invite('${secondSupId}', '${group1}', '${userOutsider}', 'outsider@madisonbikes.org', '${nonceSup2}', ${t0 + 400});`
			);
			assert.equal(redeemExplicitlyRevoked, 'invite_revoked|false');

			const renewExplicitlyRevoked = runSync(
				testDbUrl,
				`set role service_role;
				 select status
				 from public.renew_group_owner_invite('${secondSupId}', '${group1}', 'outsider@madisonbikes.org', '${nonceSup2}', 'nonce_after_explicit_revoke', ${t0 + 1400}, ${t0 + 2300});`
			);
			assert.equal(renewExplicitlyRevoked, 'invite_revoked');
		} finally {
			runSync(databaseUrl, `drop database if exists ${dbName} with (force);`);
		}
	}
);

test(
	'live local Supabase PostgREST + GoTrue + PostgreSQL 17 enforces end-to-end HMAC/TTL parity, single-use OTP invite redemption, concurrent serialization, removal replay blocking, and explicit revocation',
	{ skip: !databaseUrl },
	async (t) => {
		if (!databaseUrl) return;
		const localWorkdir = path.resolve('.cache/supabase-local');
		if (!fs.existsSync(path.join(localWorkdir, 'supabase', 'config.toml'))) {
			t.skip('Local Supabase workdir not initialized');
			return;
		}

		let statusEnv = '';
		try {
			statusEnv = execFileSync(
				'npx',
				['supabase', '--workdir', localWorkdir, 'status', '-o', 'env'],
				{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
			);
		} catch {
			t.skip('Local Supabase stack is not running');
			return;
		}

		/** @type {Record<string, string>} */
		const envMap = {};
		for (const line of statusEnv.split('\n')) {
			const match = line.match(/^([A-Z0-9_]+)="?([^"]*)"?$/);
			if (match) envMap[match[1]] = match[2];
		}
		const apiUrl = envMap.API_URL;
		const anonKey = envMap.ANON_KEY;
		const serviceRoleKey = envMap.SERVICE_ROLE_KEY;
		if (!apiUrl || !anonKey || !serviceRoleKey) {
			t.skip('Local Supabase API_URL / ANON_KEY / SERVICE_ROLE_KEY unavailable');
			return;
		}

		const privateEnv = /** @type {any} */ (await import('$app/env/private'));
		const invites = await import('./groupOwnerInvites.js');

		// Verify runtime HMAC-key & TTL parity (default 900s / SUPABASE_SERVICE_ROLE_KEY fallback vs OWNER_INVITE_SECRET + OWNER_INVITE_TTL_SECONDS=3600 override)
		const prevSecret = process.env.OWNER_INVITE_SECRET;
		const prevSvcKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
		const prevTtl = process.env.OWNER_INVITE_TTL_SECONDS;

		const serviceSupabase = createClient(apiUrl, serviceRoleKey, {
			auth: { persistSession: false, autoRefreshToken: false }
		});
		const anonSupabase = createClient(apiUrl, anonKey, {
			auth: { persistSession: false, autoRefreshToken: false }
		});

		const runId = randomUUID().slice(0, 8);
		const groupSlug = `live-smoke-club-${runId}`;
		const managerEmail = `manager-${runId}@example.com`;
		const coownerEmail = `coowner-${runId}@example.com`;
		const raceEmail = `race-${runId}@example.com`;
		const pendingEmail = `pending-${runId}@example.com`;
		/** @type {string[]} */
		const createdUserIds = [];
		/** @type {string | null} */
		let createdGroupId = null;

		try {
			delete process.env.OWNER_INVITE_SECRET;
			process.env.SUPABASE_SERVICE_ROLE_KEY = serviceRoleKey;
			delete process.env.OWNER_INVITE_TTL_SECONDS;
			privateEnv.__syncEnv();

			assert.equal(invites.resolveOwnerInviteTtlSeconds(), 900);
			assert.equal(invites.resolveOwnerInviteTtlMinutes(), 15);

			// Client roles cannot query group_owner_invites or invoke atomic RPCs over PostgREST
			const anonTableProbe = await anonSupabase.from('group_owner_invites').select('id').limit(1);
			assert.ok(
				anonTableProbe.error,
				'anon PostgREST read on group_owner_invites must be rejected'
			);

			const createVerifiedUser = async (/** @type {string} */ email) => {
				const { data, error } = await serviceSupabase.auth.admin.createUser({
					email,
					email_confirm: true
				});
				assert.equal(error, null, `Failed to create GoTrue user ${email}: ${error?.message}`);
				assert.ok(data?.user?.id);
				createdUserIds.push(data.user.id);
				await serviceSupabase
					.from('profiles')
					.upsert({ user_id: data.user.id, email, admin: false }, { onConflict: 'user_id' });
				return data.user;
			};

			const managerUser = await createVerifiedUser(managerEmail);
			const coownerUser = await createVerifiedUser(coownerEmail);
			const raceUser = await createVerifiedUser(raceEmail);
			const pendingUser = await createVerifiedUser(pendingEmail);

			const { data: createdGroupRows, error: createGrpErr } = await serviceSupabase.rpc(
				'create_group_with_owner',
				{
					group_data: {
						slug: groupSlug,
						name: `Live Smoke Club ${runId}`,
						city: 'Madison',
						state_region: 'WI',
						country: 'US'
					},
					owner_user_id: managerUser.id
				}
			);
			assert.equal(createGrpErr, null, createGrpErr?.message ?? '');
			const createdGroup = Array.isArray(createdGroupRows) ? createdGroupRows[0] : createdGroupRows;
			createdGroupId = String(createdGroup.id);

			const groupObj = {
				id: createdGroupId,
				slug: groupSlug,
				name: `Live Smoke Club ${runId}`
			};

			// 1. Mint durable 15m invite via PostgREST + verify real GoTrue magic-link OTP verification
			const minted = await invites.authorizeOwnerInviteLogin({
				cookies: {},
				ownerSlug: groupSlug,
				suppliedOwnerInvite: '',
				email: coownerEmail,
				requireManagerImpl: async () => ({
					ok: true,
					group: groupObj,
					userId: managerUser.id,
					serviceSupabase
				}),
				getServiceSupabase: () => serviceSupabase
			});
			assert.equal(minted.ok, true);
			assert.equal(minted.inviteTtlMinutes, 15);
			assert.ok(minted.inviteId);

			const { data: linkData, error: linkErr } = await serviceSupabase.auth.admin.generateLink({
				type: 'magiclink',
				email: coownerEmail
			});
			assert.equal(linkErr, null, linkErr?.message ?? '');
			const hashedToken = linkData?.properties?.hashed_token;
			assert.ok(hashedToken, 'Expected GoTrue hashed_token');

			const { data: otpVerified, error: otpErr } = await anonSupabase.auth.verifyOtp({
				token_hash: hashedToken,
				type: 'email'
			});
			assert.equal(otpErr, null, otpErr?.message ?? '');
			assert.equal(otpVerified?.user?.id, coownerUser.id);
			assert.equal(otpVerified?.user?.email?.toLowerCase(), coownerEmail);

			// 2. Redeem invite atomically over PostgREST -> HTTP 200 equivalent + single owner row
			const firstRedeem = await invites.redeemGroupOwnerInvite({
				serviceSupabase,
				group: groupObj,
				user: { id: coownerUser.id, email: coownerEmail },
				inviteToken: minted.ownerInviteToken
			});
			assert.equal(firstRedeem.ok, true);
			assert.equal(firstRedeem.status, 200);

			// 3. Duplicate replay -> HTTP 403 invite_consumed (canRenew: false)
			const dupRedeem = await invites.redeemGroupOwnerInvite({
				serviceSupabase,
				group: groupObj,
				user: { id: coownerUser.id, email: coownerEmail },
				inviteToken: minted.ownerInviteToken
			});
			assert.equal(dupRedeem.ok, false);
			assert.equal(dupRedeem.status, 403);
			assert.equal(dupRedeem.body.code, 'invite_consumed');
			assert.equal(dupRedeem.body.canRenew, false);

			// 4. Consumed invite cannot be renewed within 24h -> HTTP 403 invite_consumed
			const consumedRenew = await invites.authorizeOwnerInviteLogin({
				cookies: {},
				ownerSlug: groupSlug,
				suppliedOwnerInvite: minted.ownerInviteToken,
				email: coownerEmail,
				requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Auth required' }),
				getServiceSupabase: () => serviceSupabase
			});
			assert.equal(consumedRenew.ok, false);
			assert.equal(consumedRenew.status, 403);
			assert.equal(consumedRenew.code, 'invite_consumed');

			// 5. Remove co-owner via atomic RPC -> revokes consumed invite and blocks both direct replay and <24h renewal
			const { data: remData, error: remErr } = await serviceSupabase.rpc('remove_group_owner', {
				target_group_id: createdGroupId,
				target_user_id: coownerUser.id,
				actor_user_id: managerUser.id
			});
			assert.equal(remErr, null, remErr?.message ?? '');
			const remRow = Array.isArray(remData) ? remData[0] : remData;
			assert.equal(remRow.removed, true);
			assert.equal(remRow.revoked_invites, 1);

			const replayAfterRemoval = await invites.redeemGroupOwnerInvite({
				serviceSupabase,
				group: groupObj,
				user: { id: coownerUser.id, email: coownerEmail },
				inviteToken: minted.ownerInviteToken
			});
			assert.equal(replayAfterRemoval.ok, false);
			assert.equal(replayAfterRemoval.status, 403);
			assert.equal(replayAfterRemoval.body.code, 'invite_revoked');

			const renewAfterRemoval = await invites.authorizeOwnerInviteLogin({
				cookies: {},
				ownerSlug: groupSlug,
				suppliedOwnerInvite: minted.ownerInviteToken,
				email: coownerEmail,
				requireManagerImpl: async () => ({ ok: false, status: 401, error: 'Auth required' }),
				getServiceSupabase: () => serviceSupabase
			});
			assert.equal(renewAfterRemoval.ok, false);
			assert.equal(renewAfterRemoval.status, 403);
			assert.equal(renewAfterRemoval.code, 'invite_revoked');

			const { data: postRemovalOwners } = await serviceSupabase
				.from('group_members')
				.select('user_id')
				.eq('group_id', createdGroupId)
				.eq('user_id', coownerUser.id)
				.eq('role', 'owner');
			assert.equal((postRemovalOwners || []).length, 0);

			// 6. Runtime override parity (OWNER_INVITE_SECRET + OWNER_INVITE_TTL_SECONDS=3600) + concurrent PostgREST redemption serialization
			process.env.OWNER_INVITE_SECRET = `dedicated-hmac-${runId}-secret`;
			process.env.OWNER_INVITE_TTL_SECONDS = '3600';
			privateEnv.__syncEnv();

			assert.equal(invites.resolveOwnerInviteTtlSeconds(), 3600);
			assert.equal(invites.resolveOwnerInviteTtlMinutes(), 60);

			const raceMinted = await invites.authorizeOwnerInviteLogin({
				cookies: {},
				ownerSlug: groupSlug,
				suppliedOwnerInvite: '',
				email: raceEmail,
				requireManagerImpl: async () => ({
					ok: true,
					group: groupObj,
					userId: managerUser.id,
					serviceSupabase
				}),
				getServiceSupabase: () => serviceSupabase
			});
			assert.equal(raceMinted.ok, true);
			assert.equal(raceMinted.inviteTtlMinutes, 60);

			// Mismatched secret fails closed immediately
			const wrongSecretAttempt = await invites.redeemGroupOwnerInvite({
				serviceSupabase,
				group: groupObj,
				user: { id: raceUser.id, email: raceEmail },
				inviteToken: raceMinted.ownerInviteToken,
				secretOverride: serviceRoleKey
			});
			assert.equal(wrongSecretAttempt.ok, false);
			assert.equal(wrongSecretAttempt.status, 403);
			assert.equal(wrongSecretAttempt.body.code, 'invalid_token');

			const [concurrentA, concurrentB] = await Promise.all([
				invites.redeemGroupOwnerInvite({
					serviceSupabase,
					group: groupObj,
					user: { id: raceUser.id, email: raceEmail },
					inviteToken: raceMinted.ownerInviteToken
				}),
				invites.redeemGroupOwnerInvite({
					serviceSupabase,
					group: groupObj,
					user: { id: raceUser.id, email: raceEmail },
					inviteToken: raceMinted.ownerInviteToken
				})
			]);
			const concurrentStatuses = [concurrentA.status, concurrentB.status].sort((a, b) => a - b);
			assert.deepEqual(concurrentStatuses, [200, 403]);
			const concurrentLoser = concurrentA.status === 403 ? concurrentA : concurrentB;
			assert.equal(concurrentLoser.body.code, 'invite_consumed');

			// 7. Explicit pending revocation via PostgREST RPC
			const pendingMinted = await invites.authorizeOwnerInviteLogin({
				cookies: {},
				ownerSlug: groupSlug,
				suppliedOwnerInvite: '',
				email: pendingEmail,
				requireManagerImpl: async () => ({
					ok: true,
					group: groupObj,
					userId: managerUser.id,
					serviceSupabase
				}),
				getServiceSupabase: () => serviceSupabase
			});
			assert.equal(pendingMinted.ok, true);
			assert.ok(pendingMinted.ownerInviteToken);

			const { data: revokedCount, error: revErr } = await serviceSupabase.rpc(
				'revoke_group_owner_invite',
				{
					target_group_id: createdGroupId,
					actor_user_id: managerUser.id,
					target_invite_id: pendingMinted.inviteId,
					target_invited_email: null,
					revoke_reason: 'revoked_by_manager'
				}
			);
			assert.equal(revErr, null, revErr?.message ?? '');
			assert.equal(revokedCount, 1);

			const redeemRevoked = await invites.redeemGroupOwnerInvite({
				serviceSupabase,
				group: groupObj,
				user: { id: pendingUser.id, email: pendingEmail },
				inviteToken: pendingMinted.ownerInviteToken
			});
			assert.equal(redeemRevoked.ok, false);
			assert.equal(redeemRevoked.status, 403);
			assert.equal(redeemRevoked.body.code, 'invite_revoked');
		} finally {
			if (prevSecret === undefined) delete process.env.OWNER_INVITE_SECRET;
			else process.env.OWNER_INVITE_SECRET = prevSecret;
			if (prevSvcKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
			else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvcKey;
			if (prevTtl === undefined) delete process.env.OWNER_INVITE_TTL_SECONDS;
			else process.env.OWNER_INVITE_TTL_SECONDS = prevTtl;
			privateEnv.__syncEnv();

			if (createdGroupId) {
				await serviceSupabase.from('groups').delete().eq('id', createdGroupId);
			}
			for (const uid of createdUserIds) {
				await serviceSupabase.auth.admin.deleteUser(uid);
			}
		}
	}
);
