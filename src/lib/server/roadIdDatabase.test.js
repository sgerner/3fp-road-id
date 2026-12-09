import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { promisify } from 'node:util';
import {
	isDigitalRoadIdIssuanceAvailable,
	issueDigitalRoadIdCodeForUser,
	lookupRoadIdCode
} from './roadId.js';

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'Ride Tag claim RPC atomically creates emergency profiles, serializes concurrent claims, preserves overrides, and enforces RLS',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `road_id_claim_test_${process.pid}`;

		const runSync = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const runAsync = async (connection, sql) => {
			const { stdout } = await execFileAsync(
				'psql',
				[connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
				{
					encoding: 'utf8',
					maxBuffer: 1024 * 1024
				}
			);
			return stdout.trim();
		};

		runSync(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		runSync(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		const userA = '00000000-0000-0000-0000-0000000000a1';
		const userB = '00000000-0000-0000-0000-0000000000b2';
		const userC = '00000000-0000-0000-0000-0000000000c3';
		const userD = '00000000-0000-0000-0000-0000000000d4';
		const userDeleted = '00000000-0000-0000-0000-0000000000e5';

		/** @param {string} val */
		const sqlLiteral = (val) => `'${String(val).replaceAll("'", "''")}'`;

		/**
		 * Minimal PostgreSQL-backed serviceSupabase adapter executing queries and RPCs
		 * directly against `conn` under `service_role` via `psql`.
		 * @param {string} conn
		 */
		const createPostgresServiceSupabase = (conn) => ({
			async rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args = {}) {
				if (fn !== 'issue_digital_road_id_code') {
					return { data: null, error: { code: 'PGRST202', message: `Unsupported RPC ${fn}` } };
				}
				const targetSql =
					args.target_code === null || args.target_code === undefined
						? 'null::text'
						: sqlLiteral(String(args.target_code));
				const ownerSql = args.owner_user_id
					? `${sqlLiteral(args.owner_user_id)}::uuid`
					: 'null::uuid';
				const nameSql = args.seed_full_name ? sqlLiteral(args.seed_full_name) : 'null::text';
				const phoneSql = args.seed_phone ? sqlLiteral(args.seed_phone) : 'null::text';
				const capSql =
					args.max_digital_codes !== undefined && args.max_digital_codes !== null
						? `${Math.trunc(Number(args.max_digital_codes))}::integer`
						: '5::integer';
				try {
					const raw = runSync(
						conn,
						`
						begin;
						set local role service_role;
						select coalesce(json_agg(row_to_json(r)), '[]'::json)::text
						from public.issue_digital_road_id_code(${targetSql}, ${ownerSql}, ${nameSql}, ${phoneSql}, ${capSql}) r;
						commit;
						`
					);
					const jsonLine = raw
						.split('\n')
						.map((line) => line.trim())
						.find((line) => line.startsWith('['));
					return { data: jsonLine ? JSON.parse(jsonLine) : [], error: null };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					const code = /does not exist/i.test(message)
						? '42883'
						: /permission denied/i.test(message)
							? '42501'
							: 'XX000';
					return { data: null, error: { code, message } };
				}
			},
			from(/** @type {string} */ table) {
				/** @type {Record<string, string>} */
				const filters = {};
				const builder = {
					select() {
						return builder;
					},
					eq(/** @type {string} */ col, /** @type {any} */ val) {
						filters[col] = String(val ?? '');
						return builder;
					},
					order() {
						return builder;
					},
					async single() {
						if (table !== 'qr_codes') {
							return {
								data: null,
								error: { code: 'PGRST116', message: 'Unsupported single query' }
							};
						}
						const raw = runSync(
							conn,
							`
							begin;
							set local role service_role;
							select coalesce(
								(
									select row_to_json(row_payload)::text
									from (
										select
											q.code,
											q.profile_id,
											case
												when rp.user_id is null then null
												else json_build_object(
													'user_id', rp.user_id,
													'full_name', rp.full_name,
													'phone', rp.phone,
													'blood_type', rp.blood_type,
													'allergies', rp.allergies,
													'medication', rp.medication,
													'emergency_contacts', coalesce(
														(
															select json_agg(
																json_build_object(
																	'id', ec.id,
																	'contact_name', ec.contact_name,
																	'contact_phone', ec.contact_phone,
																	'contact_relationship', ec.contact_relationship
																)
																order by ec.id asc
															)
															from public.emergency_contacts ec
															where ec.profile_id = rp.user_id
														),
														'[]'::json
													)
												)
											end as profile
										from public.qr_codes q
										left join public.road_id_profiles rp on rp.user_id = q.profile_id
										where q.code = ${sqlLiteral(filters.code ?? '')}
									) row_payload
								),
								''
							);
							commit;
							`
						);
						const jsonLine = raw
							.split('\n')
							.map((line) => line.trim())
							.find((line) => line.startsWith('{'));
						if (!jsonLine) {
							return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
						}
						return { data: JSON.parse(jsonLine), error: null };
					},
					async maybeSingle() {
						if (table === 'profiles') {
							const raw = runSync(
								conn,
								`
								begin;
								set local role service_role;
								select coalesce(
									(
										select row_to_json(p)::text
										from (
											select full_name, phone, emergency_contact_name, emergency_contact_phone
											from public.profiles
											where user_id = ${sqlLiteral(filters.user_id ?? '')}::uuid
										) p
									),
									''
								);
								commit;
								`
							);
							const jsonLine = raw
								.split('\n')
								.map((line) => line.trim())
								.find((line) => line.startsWith('{'));
							return { data: jsonLine ? JSON.parse(jsonLine) : null, error: null };
						}
						if (table === 'road_id_profiles') {
							const raw = runSync(
								conn,
								`
								begin;
								set local role service_role;
								select coalesce(
									(
										select row_to_json(rp)::text
										from public.road_id_profiles rp
										where rp.user_id = ${sqlLiteral(filters.user_id ?? '')}::uuid
									),
									''
								);
								commit;
								`
							);
							const jsonLine = raw
								.split('\n')
								.map((line) => line.trim())
								.find((line) => line.startsWith('{'));
							return { data: jsonLine ? JSON.parse(jsonLine) : null, error: null };
						}
						return { data: null, error: null };
					},
					then(/** @type {any} */ resolve, /** @type {any} */ reject) {
						const execList = async () => {
							if (table === 'qr_codes') {
								const raw = runSync(
									conn,
									`
									begin;
									set local role service_role;
									select coalesce(
										(
											select json_agg(row_to_json(q) order by q.created_at asc, q.code asc)::text
											from (
												select code, profile_id, created_at
												from public.qr_codes
												where profile_id = ${sqlLiteral(filters.profile_id ?? '')}::uuid
											) q
										),
										'[]'
									);
									commit;
									`
								);
								const jsonLine = raw
									.split('\n')
									.map((line) => line.trim())
									.find((line) => line.startsWith('['));
								return { data: jsonLine ? JSON.parse(jsonLine) : [], error: null };
							}
							return { data: [], error: null };
						};
						return execList().then(resolve, reject);
					}
				};
				return builder;
			}
		});

		const assertRoadIdRpcPrivileges = (/** @type {string} */ conn) => {
			for (const signature of [
				'public.issue_digital_road_id_code(text, uuid, text, text, integer)',
				'public.claim_road_id_code(text, uuid, text, text)',
				'public.unlink_road_id_code(text, uuid)'
			]) {
				const meta = runSync(
					conn,
					`
					select
						proc.prosecdef::text || '|' ||
						coalesce(('search_path=public, pg_temp' = any(proc.proconfig))::text, 'false') || '|' ||
						exists (
							select 1
							from aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
							where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
						)::text || '|' ||
						has_function_privilege('anon', proc.oid, 'EXECUTE')::text || '|' ||
						has_function_privilege('authenticated', proc.oid, 'EXECUTE')::text || '|' ||
						has_function_privilege('service_role', proc.oid, 'EXECUTE')::text
					from pg_proc proc
					where proc.oid = '${signature}'::regprocedure;
					`
				);
				assert.equal(
					meta,
					'true|true|false|false|false|true',
					`Expected ${signature} to be SECURITY DEFINER with hardened search_path and service_role-only EXECUTE`
				);
			}
		};

		const migratedIssueRpcExists = runSync(
			databaseUrl,
			`select (to_regprocedure('public.issue_digital_road_id_code(text, uuid, text, text, integer)') is not null)::text;`
		);
		if (migratedIssueRpcExists === 't' || migratedIssueRpcExists === 'true') {
			assertRoadIdRpcPrivileges(databaseUrl);
		}

		try {
			runSync(
				testDbUrl,
				`
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create or replace function auth.uid() returns uuid language sql stable as $$
					select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
				$$;
				grant usage on schema public, auth to anon, authenticated, service_role;

				create table public.profiles (
					user_id uuid primary key references auth.users(id) on delete cascade,
					full_name text,
					phone text,
					emergency_contact_name text,
					emergency_contact_phone text
				);

				create table public.road_id_profiles (
					user_id uuid primary key references auth.users(id) on delete cascade,
					full_name text,
					phone text,
					blood_type text,
					allergies text,
					medication text,
					created_at timestamptz default now()
				);

				create table public.qr_codes (
					code text primary key,
					profile_id uuid references auth.users(id) on delete set null,
					created_at timestamptz default now(),
					constraint qr_codes_road_id_profile_fk
						foreign key (profile_id) references public.road_id_profiles(user_id) on delete set null
				);

				create table public.scan_logs (
					id uuid primary key default gen_random_uuid(),
					qr_code text not null references public.qr_codes(code) on delete cascade,
					scanned_at timestamptz default now()
				);

				create table public.emergency_contacts (
					id bigserial primary key,
					profile_id uuid not null references public.road_id_profiles(user_id) on delete cascade,
					contact_name text not null,
					contact_phone text not null,
					contact_relationship text,
					created_at timestamptz default now()
				);

				alter table public.road_id_profiles enable row level security;
				alter table public.emergency_contacts enable row level security;
				alter table public.qr_codes enable row level security;

				-- Start from the legacy {public} policies (20260610014550) and the revoked
				-- table/sequence privileges (20260915130000 + 20260915131500) before running
				-- the Ride Tag migrations under test.
				create policy road_id_profiles_select on public.road_id_profiles
					for select using (auth.uid() = user_id);
				create policy road_id_profiles_insert on public.road_id_profiles
					for insert with check (auth.uid() = user_id);
				create policy road_id_profiles_update on public.road_id_profiles
					for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
				create policy road_id_profiles_delete on public.road_id_profiles
					for delete using (auth.uid() = user_id);

				create policy emergency_contacts_select on public.emergency_contacts
					for select using (
						exists (
							select 1 from public.road_id_profiles rp
							where rp.user_id = profile_id and rp.user_id = auth.uid()
						)
					);
				create policy emergency_contacts_insert on public.emergency_contacts
					for insert with check (
						exists (
							select 1 from public.road_id_profiles rp
							where rp.user_id = profile_id and rp.user_id = auth.uid()
						)
					);
				create policy emergency_contacts_update on public.emergency_contacts
					for update using (
						exists (
							select 1 from public.road_id_profiles rp
							where rp.user_id = profile_id and rp.user_id = auth.uid()
						)
					) with check (
						exists (
							select 1 from public.road_id_profiles rp
							where rp.user_id = profile_id and rp.user_id = auth.uid()
						)
					);
				create policy emergency_contacts_delete on public.emergency_contacts
					for delete using (
						exists (
							select 1 from public.road_id_profiles rp
							where rp.user_id = profile_id and rp.user_id = auth.uid()
						)
					);
				create policy qr_codes_select on public.qr_codes
					for select using (profile_id = auth.uid());

				revoke insert, update, delete, truncate, references, trigger
					on table public.road_id_profiles, public.emergency_contacts, public.qr_codes
					from anon, authenticated, public;
				revoke all on all sequences in schema public from anon, authenticated, public;
				grant all on public.road_id_profiles, public.emergency_contacts, public.qr_codes, public.scan_logs, public.profiles to service_role;

				insert into auth.users (id) values ('${userA}'), ('${userB}'), ('${userC}'), ('${userD}'), ('${userDeleted}');
				insert into public.profiles (user_id, full_name, phone, emergency_contact_name, emergency_contact_phone) values
					('${userA}', 'Maya Chen', '+14805550101', 'Alex Chen', '+14805550190'),
					('${userB}', 'Jordan Diaz', '+16025550102', null, null),
					('${userC}', 'Elena Vance', '+14805550177', 'Marco Vance', '+14805550199'),
					('${userD}', 'Kai Lin', '+14805550188', null, null),
					('${userDeleted}', 'Retired Rider', '+14805550195', null, null);
				insert into public.qr_codes (code) values
					('BAND0001'),
					('RACECODE'),
					('SPARE002'),
					('BAND0003'),
					('QR_BAND_1'),
					('3feetpls'),
					('SpareBand99'),
					('BAND_ORPHAN');

				${fs.readFileSync('supabase/migrations/20261121200000_unify_road_id_profile_claims.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20261124033000_grant_authenticated_road_id_writes.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20261130220000_preserve_blank_road_id_overrides_on_claim.sql', 'utf8')}
				`
			);

			const pgServiceSupabase = createPostgresServiceSupabase(testDbUrl);

			// Before 20261202213000_issue_digital_road_id_code.sql is deployed, the readiness gate
			// reports false and issuance fails closed with HTTP 503 and zero table writes.
			assert.equal(await isDigitalRoadIdIssuanceAvailable(pgServiceSupabase), false);
			const preMigrationIssuance = await issueDigitalRoadIdCodeForUser({
				serviceSupabase: pgServiceSupabase,
				userId: userC
			});
			assert.equal(preMigrationIssuance.ok, false);
			assert.equal(preMigrationIssuance.status, 503);
			assert.equal(
				runSync(
					testDbUrl,
					`select (select count(*) from public.road_id_profiles where user_id = '${userC}') || '|' || (select count(*) from public.qr_codes where profile_id = '${userC}');`
				),
				'0|0'
			);

			runSync(
				testDbUrl,
				fs.readFileSync('supabase/migrations/20261202213000_issue_digital_road_id_code.sql', 'utf8')
			);

			assertRoadIdRpcPrivileges(testDbUrl);
			assert.equal(await isDigitalRoadIdIssuanceAvailable(pgServiceSupabase), true);
			assert.equal(
				runSync(
					testDbUrl,
					`select (select count(*) from public.road_id_profiles where user_id = '${userC}') || '|' || (select count(*) from public.qr_codes where profile_id = '${userC}');`
				),
				'0|0'
			);

			// If EXECUTE leaks to authenticated, anon, or PUBLIC in pg_proc, both the readiness gate
			// and issuance endpoint fail closed with HTTP 503 and zero table writes until revoked.
			for (const leakedRole of ['authenticated', 'anon', 'public']) {
				runSync(
					testDbUrl,
					`grant execute on function public.issue_digital_road_id_code(text, uuid, text, text, integer) to ${leakedRole};`
				);
				assert.equal(
					await isDigitalRoadIdIssuanceAvailable(pgServiceSupabase),
					false,
					`Expected readiness gate to fail closed when ${leakedRole} holds EXECUTE`
				);
				const leakedIssuance = await issueDigitalRoadIdCodeForUser({
					serviceSupabase: pgServiceSupabase,
					userId: userC
				});
				assert.equal(leakedIssuance.ok, false);
				assert.equal(leakedIssuance.status, 503);
				runSync(
					testDbUrl,
					`revoke all on function public.issue_digital_road_id_code(text, uuid, text, text, integer) from public, anon, authenticated; grant execute on function public.issue_digital_road_id_code(text, uuid, text, text, integer) to service_role;`
				);
			}
			assertRoadIdRpcPrivileges(testDbUrl);
			assert.equal(await isDigitalRoadIdIssuanceAvailable(pgServiceSupabase), true);
			assert.equal(
				runSync(
					testDbUrl,
					`select (select count(*) from public.road_id_profiles where user_id = '${userC}') || '|' || (select count(*) from public.qr_codes where profile_id = '${userC}');`
				),
				'0|0'
			);

			// 1. Atomic claim seeds road_id_profiles from profiles and binds qr_codes in one transaction
			const firstClaim = runSync(
				testDbUrl,
				`set role service_role; select status || ':' || code || ':' || profile_id from public.claim_road_id_code('BAND0001', '${userA}');`
			);
			assert.equal(firstClaim, `claimed:BAND0001:${userA}`);

			const seededProfile = runSync(
				testDbUrl,
				`select full_name || '|' || phone from public.road_id_profiles where user_id = '${userA}';`
			);
			assert.equal(seededProfile, 'Maya Chen|+14805550101');

			// Idempotent retry by same owner returns already_owned
			const retrySameOwner = runSync(
				testDbUrl,
				`set role service_role; select status from public.claim_road_id_code('BAND0001', '${userA}');`
			);
			assert.equal(retrySameOwner, 'already_owned');

			// 2. Concurrent claims for the same unclaimed code serialize via FOR UPDATE
			const runConcurrentSql = (/** @type {string} */ sql) =>
				/** @type {Promise<string>} */ (
					new Promise((resolve, reject) => {
						const child = execFile(
							'psql',
							[testDbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
							{ encoding: 'utf8' },
							(err, stdout, stderr) => {
								if (err) reject(new Error(stderr || err.message));
								else resolve(stdout.trim());
							}
						);
						child.stdin?.end(sql);
					})
				);

			const waitForQrCodeRowLockSql = `do $$ declare i int := 0; begin while i < 400 and not exists (select 1 from pg_locks where relation = 'public.qr_codes'::regclass and mode = 'RowExclusiveLock' and granted) loop perform pg_sleep(0.005); i := i + 1; end loop; end $$;`;

			const [res1, res2] = await Promise.all([
				runConcurrentSql(
					`begin; set local role service_role; select status from public.claim_road_id_code('RACECODE', '${userA}'); select pg_sleep(0.25); commit;`
				),
				runConcurrentSql(
					`${waitForQrCodeRowLockSql} begin; set local role service_role; select status from public.claim_road_id_code('RACECODE', '${userB}'); commit;`
				)
			]);

			const outcomes = [
				res1.split('\n').filter(Boolean)[0],
				res2.split('\n').filter(Boolean)[0]
			].sort();
			assert.deepEqual(outcomes, ['claimed', 'conflict']);

			const raceWinner = runSync(
				testDbUrl,
				`select profile_id from public.qr_codes where code = 'RACECODE';`
			);
			assert.equal(raceWinner, userA);
			void runAsync;

			// 3. Emergency overrides are preserved when claiming additional bracelets
			runSync(
				testDbUrl,
				`update public.road_id_profiles set full_name = 'Maya L. Chen', phone = '+14805559999' where user_id = '${userA}';`
			);
			const spareClaim = runSync(
				testDbUrl,
				`set role service_role; select status from public.claim_road_id_code('SPARE002', '${userA}');`
			);
			assert.equal(spareClaim, 'claimed');

			const preservedOverrides = runSync(
				testDbUrl,
				`select full_name || '|' || phone from public.road_id_profiles where user_id = '${userA}';`
			);
			assert.equal(preservedOverrides, 'Maya L. Chen|+14805559999');

			// 3b. Intentional blank overrides ("") and partial blank overrides are preserved atomically inside
			//     claim_road_id_code even when public.profiles and seed_* hold nonempty identity values,
			//     email-derived names are scrubbed, and concurrent edits are never overwritten.
			runSync(
				testDbUrl,
				`insert into public.qr_codes (code) values ('BLANK001'), ('PARTNAME1'), ('PARTPHON1'), ('EMAIL001'), ('CONC0001');`
			);
			runSync(
				testDbUrl,
				`update public.road_id_profiles set full_name = '', phone = '' where user_id = '${userA}';`
			);
			const fullBlankClaim = runSync(
				testDbUrl,
				`set role service_role; select status from public.claim_road_id_code('BLANK001', '${userA}', 'Maya Seed', '+14805550000');`
			);
			assert.equal(fullBlankClaim, 'claimed');
			const afterFullBlank = runSync(
				testDbUrl,
				`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') from public.road_id_profiles where user_id = '${userA}';`
			);
			assert.equal(afterFullBlank, '|');

			// Partial blank override A: full_name = '' (intentional blank), phone = null (unset -> inherits)
			runSync(
				testDbUrl,
				`update public.road_id_profiles set full_name = '', phone = null where user_id = '${userA}';`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`set role service_role; select status from public.claim_road_id_code('PARTNAME1', '${userA}', 'Maya Seed', null);`
				),
				'claimed'
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') from public.road_id_profiles where user_id = '${userA}';`
				),
				'|+14805550101'
			);

			// Partial blank override B: full_name = null (unset -> inherits), phone = '' (intentional blank)
			runSync(
				testDbUrl,
				`update public.road_id_profiles set full_name = null, phone = '' where user_id = '${userA}';`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`set role service_role; select status from public.claim_road_id_code('PARTPHON1', '${userA}', null, '+14805550000');`
				),
				'claimed'
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') from public.road_id_profiles where user_id = '${userA}';`
				),
				'Maya Chen|'
			);

			// Email-derived names in profiles / seed_full_name / legacy road_id_profiles are scrubbed
			runSync(
				testDbUrl,
				`update public.profiles set full_name = 'maya@3fp.org' where user_id = '${userA}';
				 update public.road_id_profiles set full_name = 'legacy@3fp.org', phone = '' where user_id = '${userA}';`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`set role service_role; select status from public.claim_road_id_code('EMAIL001', '${userA}', 'seed@3fp.org', '+14805550000');`
				),
				'claimed'
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') from public.road_id_profiles where user_id = '${userA}';`
				),
				'|'
			);
			runSync(
				testDbUrl,
				`update public.profiles set full_name = 'Maya Chen' where user_id = '${userA}';`
			);

			const waitForRoadIdRowLockSql = `do $$ declare i int := 0; begin while i < 400 and not exists (select 1 from pg_locks where relation = 'public.road_id_profiles'::regclass and mode = 'RowExclusiveLock' and granted) loop perform pg_sleep(0.005); i := i + 1; end loop; end $$;`;

			// Concurrent edit racing with claim_road_id_code serializes on road_id_profiles without clobbering the edit
			runSync(
				testDbUrl,
				`update public.road_id_profiles set full_name = '', phone = '' where user_id = '${userA}';`
			);
			await Promise.all([
				runConcurrentSql(
					`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userA}', true); update public.road_id_profiles set full_name = 'Maya Concurrent', phone = '+14805557777' where user_id = '${userA}'; select pg_sleep(0.15); commit;`
				),
				runConcurrentSql(
					`${waitForRoadIdRowLockSql} begin; set local role service_role; select status from public.claim_road_id_code('CONC0001', '${userA}', 'Maya Chen', '+14805550101'); commit;`
				)
			]);
			assert.equal(
				runSync(
					testDbUrl,
					`select full_name || '|' || phone from public.road_id_profiles where user_id = '${userA}';`
				),
				'Maya Concurrent|+14805557777'
			);

			// Concurrent clear ("") racing with claim_road_id_code and authenticated CAS reconciliation
			// (ON CONFLICT DO NOTHING + WHERE full_name IS NULL / phone IS NULL) never overwrites ""
			runSync(testDbUrl, `insert into public.qr_codes (code) values ('CONCCLR1');`);
			await Promise.all([
				runConcurrentSql(
					`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userA}', true); update public.road_id_profiles set full_name = '', phone = '' where user_id = '${userA}'; select pg_sleep(0.15); commit;`
				),
				runConcurrentSql(
					`${waitForRoadIdRowLockSql} begin; set local role service_role; select status from public.claim_road_id_code('CONCCLR1', '${userA}', 'Maya Chen', '+14805550101'); commit;`
				)
			]);
			runSync(
				testDbUrl,
				`
				begin;
				set local role authenticated;
				select set_config('request.jwt.claim.sub', '${userA}', true);
				insert into public.road_id_profiles (user_id, full_name, phone)
				values ('${userA}', 'Maya Chen', '+14805550101')
				on conflict (user_id) do nothing;
				update public.road_id_profiles set full_name = 'Maya Chen' where user_id = '${userA}' and full_name is null;
				update public.road_id_profiles set phone = '+14805550101' where user_id = '${userA}' and phone is null;
				commit;
				`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') from public.road_id_profiles where user_id = '${userA}';`
				),
				'|'
			);

			runSync(
				testDbUrl,
				`set role service_role;
				 select public.unlink_road_id_code('BLANK001', '${userA}');
				 select public.unlink_road_id_code('PARTNAME1', '${userA}');
				 select public.unlink_road_id_code('PARTPHON1', '${userA}');
				 select public.unlink_road_id_code('EMAIL001', '${userA}');
				 select public.unlink_road_id_code('CONC0001', '${userA}');
				 select public.unlink_road_id_code('CONCCLR1', '${userA}');
				 update public.road_id_profiles set full_name = 'Maya L. Chen', phone = '+14805559999' where user_id = '${userA}';`
			);

			// 4. Unlinking works only for the owner and keeps road_id_profiles + other codes intact
			const wrongUnlink = runSync(
				testDbUrl,
				`set role service_role; select public.unlink_road_id_code('BAND0001', '${userB}');`
			);
			assert.equal(wrongUnlink, 'f');

			const ownerUnlink = runSync(
				testDbUrl,
				`set role service_role; select public.unlink_road_id_code('BAND0001', '${userA}');`
			);
			assert.equal(ownerUnlink, 't');

			const remainingCodes = runSync(
				testDbUrl,
				`select string_agg(code, ',' order by code) from public.qr_codes where profile_id = '${userA}';`
			);
			assert.equal(remainingCodes, 'RACECODE,SPARE002');

			// 5. Authenticated role cannot call service-role RPCs or mutate qr_codes directly,
			//    and RLS scopes qr_codes SELECT to the owner.
			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role authenticated; select public.claim_road_id_code('BAND0001', '${userB}');`
					),
				/permission denied/i
			);
			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role authenticated; update public.qr_codes set profile_id = '${userB}' where code = 'BAND0001';`
					),
				/permission denied/i
			);

			const visibleToA = runSync(
				testDbUrl,
				`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userA}', true); select count(*) from public.qr_codes; commit;`
			);
			assert.equal(visibleToA.split('\n').at(-1), '2');

			const visibleToB = runSync(
				testDbUrl,
				`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userB}', true); select count(*) from public.qr_codes; commit;`
			);
			assert.equal(visibleToB.split('\n').at(-1), '0');

			// 6. Authenticated role has full owner-scoped CRUD on road_id_profiles and emergency_contacts
			//    (including sequence usage for zero-bracelet riders), while cross-user writes and anon fail.
			const unscopedPolicies = runSync(
				testDbUrl,
				`select coalesce(string_agg(policyname, ',' order by policyname), '') from pg_policies where schemaname = 'public' and tablename in ('road_id_profiles', 'emergency_contacts', 'qr_codes') and not ('authenticated' = any (roles) and cardinality(roles) = 1);`
			);
			assert.equal(unscopedPolicies, '');

			const userBCrud = runSync(
				testDbUrl,
				`
				begin;
				set local role authenticated;
				select set_config('request.jwt.claim.sub', '${userB}', true);
				insert into public.road_id_profiles (user_id, full_name, phone, blood_type, allergies, medication)
				values ('${userB}', 'Jordan Diaz', '+16025550102', 'O+', 'Latex', 'Aspirin')
				on conflict (user_id) do update
				set blood_type = excluded.blood_type,
				    allergies = excluded.allergies,
				    medication = excluded.medication;
				insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
				values ('${userB}', 'Sam Diaz', '+16025550199', 'Spouse');
				update public.emergency_contacts
				set contact_phone = '+16025550188'
				where profile_id = '${userB}';
				select blood_type || '|' || (select contact_name || ':' || contact_phone from public.emergency_contacts where profile_id = '${userB}')
				from public.road_id_profiles
				where user_id = '${userB}';
				commit;
				`
			);
			assert.equal(userBCrud.split('\n').at(-1), 'O+|Sam Diaz:+16025550188');

			// Column-scoped authenticated upsert omitting full_name/phone and claim_road_id_code on
			// legacy whitespace-only overrides preserve responder overrides without clobbering
			runSync(
				testDbUrl,
				`
				insert into public.qr_codes (code) values ('WSPACE01');
				begin;
				set local role authenticated;
				select set_config('request.jwt.claim.sub', '${userB}', true);
				update public.road_id_profiles set full_name = '   ', phone = '  \t ' where user_id = '${userB}';
				insert into public.road_id_profiles (user_id, blood_type)
				values ('${userB}', 'AB+')
				on conflict (user_id) do update
				set blood_type = excluded.blood_type;
				commit;
				`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`set role service_role; select status from public.claim_road_id_code('WSPACE01', '${userB}', 'Jordan Seed', '+16025550102');`
				),
				'claimed'
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select coalesce(full_name, '<NULL>') || '|' || coalesce(phone, '<NULL>') || '|' || coalesce(blood_type, '') from public.road_id_profiles where user_id = '${userB}';`
				),
				'||AB+'
			);
			runSync(
				testDbUrl,
				`set role service_role; select public.unlink_road_id_code('WSPACE01', '${userB}');`
			);

			// User A cannot see or insert contacts for User B
			const crossUserVisible = runSync(
				testDbUrl,
				`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userA}', true); select count(*) from public.emergency_contacts where profile_id = '${userB}'; commit;`
			);
			assert.equal(crossUserVisible.split('\n').at(-1), '0');

			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userA}', true); insert into public.emergency_contacts (profile_id, contact_name, contact_phone) values ('${userB}', 'Intruder', '+14805550000'); commit;`
					),
				/row-level security/i
			);

			const userBDeleted = runSync(
				testDbUrl,
				`begin; set local role authenticated; select set_config('request.jwt.claim.sub', '${userB}', true); delete from public.emergency_contacts where profile_id = '${userB}'; select count(*) from public.emergency_contacts where profile_id = '${userB}'; commit;`
			);
			assert.equal(userBDeleted.split('\n').at(-1), '0');

			assert.throws(
				() => runSync(testDbUrl, `set role anon; select count(*) from public.road_id_profiles;`),
				/permission denied/i
			);
			assert.throws(
				() => runSync(testDbUrl, `set role anon; select count(*) from public.emergency_contacts;`),
				/permission denied/i
			);
			assert.throws(
				() => runSync(testDbUrl, `set role anon; select count(*) from public.qr_codes;`),
				/permission denied/i
			);

			// 7. Transactional digital QR issuance RPC enforces 16-char base32 format,
			//    initializes road_id_profiles, ignores physical wristbands for the 5-code cap,
			//    serializes concurrent transactions, and restricts execution to service_role.
			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role authenticated; select * from public.issue_digital_road_id_code('qr-23456789abcdefgh', '${userC}');`
					),
				/permission denied/i
			);
			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role anon; select * from public.issue_digital_road_id_code('qr-23456789abcdefgh', '${userC}');`
					),
				/permission denied/i
			);

			const invalidShortDigital = runSync(
				testDbUrl,
				`set role service_role; select status from public.issue_digital_road_id_code('qr-23456789', '${userC}');`
			);
			assert.equal(invalidShortDigital, 'invalid');

			const invalidAlphabetDigital = runSync(
				testDbUrl,
				`set role service_role; select status from public.issue_digital_road_id_code('qr-0123456789abcdef', '${userC}');`
			);
			assert.equal(invalidAlphabetDigital, 'invalid');

			// Physical wristbands (including underscore-separated QR_BAND_1) claimed by userC
			// do not consume digital QR capacity.
			const userCBand = runSync(
				testDbUrl,
				`set role service_role; select status from public.claim_road_id_code('BAND0003', '${userC}');`
			);
			assert.equal(userCBand, 'claimed');
			const userCUnderscoreBand = runSync(
				testDbUrl,
				`set role service_role; select status from public.claim_road_id_code('QR_BAND_1', '${userC}');`
			);
			assert.equal(userCUnderscoreBand, 'claimed');

			// Seed two pre-existing legacy qr- rows (8-char lowercase and mixed-case) with scan_logs
			// to verify legacy qr- rows count toward the 5-code digital cap and cascade cleanly on delete.
			runSync(
				testDbUrl,
				`
				set role service_role;
				insert into public.qr_codes (code, profile_id) values
					('qr-legacy88', '${userC}'),
					('QR-LEGACY99', '${userC}');
				insert into public.scan_logs (qr_code) values ('qr-legacy88'), ('QR-LEGACY99');
				`
			);

			// Issue 2 modern 80-bit digital codes (including uppercase normalization) -> 2 legacy + 2 modern = 4 of 5 used
			const normalizedUpperIssued = runSync(
				testDbUrl,
				`set role service_role; select status || ':' || code from public.issue_digital_road_id_code('  QR-23456789ABCDEFGH  ', '${userC}');`
			);
			assert.equal(normalizedUpperIssued, 'issued:qr-23456789abcdefgh');

			const secondModernIssued = runSync(
				testDbUrl,
				`set role service_role; select status || ':' || code from public.issue_digital_road_id_code('qr-3456789abcdefghj', '${userC}');`
			);
			assert.equal(secondModernIssued, 'issued:qr-3456789abcdefghj');

			const duplicateCandidate = runSync(
				testDbUrl,
				`set role service_role; select status from public.issue_digital_road_id_code('qr-23456789abcdefgh', '${userC}');`
			);
			assert.equal(duplicateCandidate, 'code_conflict');

			// Deleting one legacy qr- row permanently removes its scan_logs and frees capacity (back to 3 of 5 used)
			const deletedLegacy = runSync(
				testDbUrl,
				`
				set role service_role;
				delete from public.qr_codes where code = 'qr-legacy88' and profile_id = '${userC}';
				select (select count(*) from public.scan_logs where qr_code = 'qr-legacy88') || '|' ||
				       (select count(*) from public.qr_codes where profile_id = '${userC}' and lower(code) like 'qr-%');
				`
			);
			assert.equal(deletedLegacy.split('\n').at(-1), '0|3');

			// Race 4 concurrent transactions when 2 digital slots remain (1 legacy QR-LEGACY99 + 2 modern = 3 of 5 used)
			const raceCandidates = [
				'qr-56789abcdefghjkm',
				'qr-6789abcdefghjkmn',
				'qr-789abcdefghjkmnp',
				'qr-89abcdefghjkmnpq'
			];
			const concurrentIssueOutputs = await Promise.all(
				raceCandidates.map((candidate, idx) =>
					runConcurrentSql(
						idx < 2
							? `begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userC}'); select pg_sleep(0.2); commit;`
							: `select pg_sleep(0.04); begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userC}'); commit;`
					)
				)
			);
			const concurrentStatuses = concurrentIssueOutputs
				.map((out) => out.split('\n').filter(Boolean)[0])
				.sort();
			assert.deepEqual(concurrentStatuses, ['issued', 'issued', 'limit_reached', 'limit_reached']);

			const totalUserCDigital = runSync(
				testDbUrl,
				`select count(*) from public.qr_codes where profile_id = '${userC}' and lower(code) like 'qr-%';`
			);
			assert.equal(totalUserCDigital, '5');

			const totalUserCAllCodes = runSync(
				testDbUrl,
				`select count(*) from public.qr_codes where profile_id = '${userC}';`
			);
			assert.equal(totalUserCAllCodes, '7');

			// Also verify the exact 4 -> 5 single-slot active-code cap boundary under 6 concurrent psql sessions
			runSync(
				testDbUrl,
				`set role service_role; delete from public.qr_codes where code = 'qr-3456789abcdefghj' and profile_id = '${userC}';`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*) from public.qr_codes where profile_id = '${userC}' and lower(code) like 'qr-%';`
				),
				'4'
			);

			const fifthSlotCandidates = [
				'qr-a23456789bcdefgh',
				'qr-b23456789cdefghj',
				'qr-c23456789defghjk',
				'qr-d23456789efghjkm',
				'qr-e23456789fghjkmn',
				'qr-f23456789ghjkmnp'
			];
			const fifthSlotOutputs = await Promise.all(
				fifthSlotCandidates.map((candidate, idx) =>
					runConcurrentSql(
						idx === 0
							? `begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userC}'); select pg_sleep(0.2); commit;`
							: `select pg_sleep(0.03); begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userC}'); commit;`
					)
				)
			);
			const fifthSlotStatuses = fifthSlotOutputs
				.map((out) => out.split('\n').filter(Boolean)[0])
				.sort();
			assert.deepEqual(fifthSlotStatuses, [
				'issued',
				'limit_reached',
				'limit_reached',
				'limit_reached',
				'limit_reached',
				'limit_reached'
			]);
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*) from public.qr_codes where profile_id = '${userC}' and lower(code) like 'qr-%';`
				),
				'5'
			);

			// 8. Zero-profile rider (userD has no road_id_profiles row yet) racing 4 concurrent
			//    transactions against max_digital_codes = 2 serializes via pg_advisory_xact_lock
			//    without profile upsert races or cap overflow.
			const zeroProfileCandidates = [
				'qr-abcdefghjkmnpqrs',
				'qr-bcdefghjkmnpqrst',
				'qr-cdefghjkmnpqrstu',
				'qr-defghjkmnpqrstuv'
			];
			const zeroProfileOutputs = await Promise.all(
				zeroProfileCandidates.map((candidate, idx) =>
					runConcurrentSql(
						idx < 2
							? `begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userD}', null, null, 2); select pg_sleep(0.2); commit;`
							: `select pg_sleep(0.04); begin; set local role service_role; select status from public.issue_digital_road_id_code('${candidate}', '${userD}', null, null, 2); commit;`
					)
				)
			);
			const zeroProfileStatuses = zeroProfileOutputs
				.map((out) => out.split('\n').filter(Boolean)[0])
				.sort();
			assert.deepEqual(zeroProfileStatuses, ['issued', 'issued', 'limit_reached', 'limit_reached']);

			const userDState = runSync(
				testDbUrl,
				`
				select full_name || '|' || phone || '|' || (
					select count(*) from public.qr_codes where profile_id = '${userD}'
				)
				from public.road_id_profiles
				where user_id = '${userD}';
				`
			);
			assert.equal(userDState, 'Kai Lin|+14805550188|2');

			// 9. Concurrent cross-rider candidate collision returns ['code_conflict', 'issued'] cleanly
			const [collisionA, collisionB] = await Promise.all([
				runConcurrentSql(
					`begin; set local role service_role; select status from public.issue_digital_road_id_code('qr-9abcdefghjkmnpqr', '${userA}'); select pg_sleep(0.15); commit;`
				),
				runConcurrentSql(
					`select pg_sleep(0.03); begin; set local role service_role; select status from public.issue_digital_road_id_code('qr-9abcdefghjkmnpqr', '${userB}'); commit;`
				)
			]);
			const collisionOutcomes = [
				collisionA.split('\n').filter(Boolean)[0],
				collisionB.split('\n').filter(Boolean)[0]
			].sort();
			assert.deepEqual(collisionOutcomes, ['code_conflict', 'issued']);

			// 10. PostgreSQL legacy-code & digital-code responder lookup verification:
			//     covers claimed legacy wristbands (3feetpls, SpareBand99, BAND0003, QR_BAND_1),
			//     unclaimed legacy wristbands (BAND0001), claimed pre-80-bit legacy qr- codes
			//     (qr-01legacy, QR-LEGACY99), case-shifted digital qr- scans, deleted qr- codes,
			//     and ON DELETE SET NULL orphaned rows.
			runSync(
				testDbUrl,
				`
				set role service_role;
				select * from public.claim_road_id_code('3feetpls', '${userA}');
				select * from public.claim_road_id_code('SpareBand99', '${userA}');
				update public.road_id_profiles
				set blood_type = 'O+', allergies = 'Penicillin', medication = 'Albuterol'
				where user_id = '${userC}';
				insert into public.emergency_contacts (profile_id, contact_name, contact_phone, contact_relationship)
				values ('${userC}', 'Marco Vance', '+14805550199', 'Partner');
				insert into public.qr_codes (code, profile_id)
				values ('qr-01legacy', '${userC}');

				select * from public.claim_road_id_code('BAND_ORPHAN', '${userDeleted}');
				select * from public.issue_digital_road_id_code('qr-g23456789hjkmnpq', '${userDeleted}');
				`
			);
			runSync(testDbUrl, `delete from auth.users where id = '${userDeleted}';`);

			// Unclaimed physical wristband returns 200 with profile: null so claim UI renders
			const unclaimedBandLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'BAND0001'
			});
			assert.deepEqual(unclaimedBandLookup, {
				ok: true,
				status: 200,
				code: 'BAND0001',
				profile: null
			});

			// Claimed legacy wristbands (lowercase 3feetpls + mixed-case SpareBand99) resolve responder card
			// including fallback emergency contact from public.profiles while redacting user_id/profile_id
			const legacy3fpLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: '3feetpls',
				viewerUserId: userA
			});
			assert.equal(legacy3fpLookup.ok, true);
			assert.equal(legacy3fpLookup.status, 200);
			assert.equal(legacy3fpLookup.profile?.full_name, 'Maya L. Chen');
			assert.equal(legacy3fpLookup.profile?.is_owner, true);
			assert.equal('user_id' in (legacy3fpLookup.profile || {}), false);
			assert.equal(legacy3fpLookup.profile?.emergency_contacts[0]?.contact_name, 'Alex Chen');

			const mixedBandLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'SpareBand99'
			});
			assert.equal(mixedBandLookup.ok, true);
			assert.equal(mixedBandLookup.status, 200);
			assert.equal(mixedBandLookup.profile?.full_name, 'Maya L. Chen');
			assert.equal(mixedBandLookup.profile?.is_owner, false);

			// Physical wristband lookup remains case-sensitive
			const wrongCaseBandLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'spareband99'
			});
			assert.equal(wrongCaseBandLookup.ok, false);
			assert.equal(wrongCaseBandLookup.status, 404);

			// Claimed underscore legacy wristband (QR_BAND_1) and pre-80-bit legacy qr- codes
			// (qr-01legacy and QR-LEGACY99) resolve full medical & emergency contact details
			for (const legacyCode of ['BAND0003', 'QR_BAND_1', 'qr-01legacy', 'QR-LEGACY99']) {
				const res = await lookupRoadIdCode({
					serviceSupabase: pgServiceSupabase,
					rawCode: legacyCode
				});
				assert.equal(res.ok, true, `Expected ${legacyCode} lookup to succeed`);
				assert.equal(res.status, 200);
				assert.equal(res.code, legacyCode);
				assert.equal(res.profile?.full_name, 'Elena Vance');
				assert.equal(res.profile?.blood_type, 'O+');
				assert.equal(res.profile?.allergies, 'Penicillin');
				assert.equal(res.profile?.medication, 'Albuterol');
				assert.equal(res.profile?.emergency_contacts[0]?.contact_name, 'Marco Vance');
			}

			// Uppercase scan of a lowercase-issued 80-bit digital qr- code resolves cleanly
			const uppercaseDigitalScan = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'QR-23456789ABCDEFGH',
				viewerUserId: userC
			});
			assert.equal(uppercaseDigitalScan.ok, true);
			assert.equal(uppercaseDigitalScan.status, 200);
			assert.equal(uppercaseDigitalScan.code, 'qr-23456789abcdefgh');
			assert.equal(uppercaseDigitalScan.profile?.full_name, 'Elena Vance');
			assert.equal(uppercaseDigitalScan.profile?.is_owner, true);

			// Deleted digital qr- code (qr-legacy88) and ON DELETE SET NULL orphaned digital qr- code
			// return HTTP 404, whereas ON DELETE SET NULL physical wristband returns profile: null
			const deletedLegacyLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'qr-legacy88'
			});
			assert.equal(deletedLegacyLookup.ok, false);
			assert.equal(deletedLegacyLookup.status, 404);

			const orphanedDigitalLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'qr-g23456789hjkmnpq'
			});
			assert.equal(orphanedDigitalLookup.ok, false);
			assert.equal(orphanedDigitalLookup.status, 404);

			const orphanedWristbandLookup = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: 'BAND_ORPHAN'
			});
			assert.deepEqual(orphanedWristbandLookup, {
				ok: true,
				status: 200,
				code: 'BAND_ORPHAN',
				profile: null
			});

			// 11. Digital issuance RPC + lookupRoadIdCode preserve intentional blank ("") responder overrides,
			//     expose explicit override flags, scrub email-derived names, and handle legacy nonconforming
			//     telephone numbers under #197's validate_road_id_profile_formats trigger.
			runSync(
				testDbUrl,
				`
				create or replace function public.validate_road_id_profile_formats()
				returns trigger
				language plpgsql
				security definer
				set search_path = public, pg_temp
				as $fn$
				declare
					v_ws constant text := E' \\t\\n\\r\\f\\v';
				begin
					if tg_op = 'INSERT' or new.phone is distinct from old.phone then
						if new.phone is not null
							and btrim(new.phone, v_ws) <> ''
							and not (
								char_length(new.phone) <= 64
								and new.phone ~ '^[+0-9().\\-\\s]+$'
								and position('+' in substr(btrim(new.phone, v_ws), 2)) = 0
								and char_length(regexp_replace(new.phone, '\\D', '', 'g')) between 7 and 15
							) then
							raise exception 'new row for relation "road_id_profiles" violates check constraint "road_id_profiles_phone_format_check"'
								using errcode = '23514';
						end if;
					end if;
					return new;
				end;
				$fn$;
				drop trigger if exists validate_road_id_profile_formats on public.road_id_profiles;
				create trigger validate_road_id_profile_formats
					before insert or update on public.road_id_profiles
					for each row execute function public.validate_road_id_profile_formats();

				update public.profiles set full_name = 'Maya Chen', phone = '+14805550101' where user_id = '${userA}';
				update public.road_id_profiles set full_name = '', phone = '' where user_id = '${userA}';
				`
			);
			const blankOverrideIssued = await issueDigitalRoadIdCodeForUser({
				serviceSupabase: pgServiceSupabase,
				userId: userA,
				seedFullName: 'Maya Seed',
				seedPhone: '+14805550000'
			});
			assert.equal(blankOverrideIssued.ok, true);
			assert.equal(blankOverrideIssued.status, 201);
			assert.equal(blankOverrideIssued.profile?.full_name, '');
			assert.equal(blankOverrideIssued.profile?.phone, '');
			assert.equal(blankOverrideIssued.profile?.has_explicit_name, true);
			assert.equal(blankOverrideIssued.profile?.has_explicit_phone, true);

			const blankOverrideScan = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: blankOverrideIssued.code
			});
			assert.equal(blankOverrideScan.ok, true);
			assert.equal(blankOverrideScan.profile?.full_name, '');
			assert.equal(blankOverrideScan.profile?.phone, '');

			runSync(
				testDbUrl,
				`
				update public.profiles set full_name = 'maya@3fp.org' where user_id = '${userA}';
				update public.road_id_profiles set full_name = 'legacy@3fp.org', phone = '   ' where user_id = '${userA}';
				`
			);
			const emailScrubbedIssued = await issueDigitalRoadIdCodeForUser({
				serviceSupabase: pgServiceSupabase,
				userId: userA,
				seedFullName: 'seed@3fp.org',
				seedPhone: '+14805550000'
			});
			assert.equal(emailScrubbedIssued.ok, true);
			assert.equal(emailScrubbedIssued.profile?.full_name, '');
			assert.equal(emailScrubbedIssued.profile?.phone, '');
			assert.equal(emailScrubbedIssued.profile?.has_explicit_name, true);
			assert.equal(emailScrubbedIssued.profile?.has_explicit_phone, true);

			const userLegacyPhone = '00000000-0000-0000-0000-0000000000f6';
			runSync(
				testDbUrl,
				`
				insert into auth.users (id) values ('${userLegacyPhone}');
				insert into public.profiles (user_id, full_name, phone, emergency_contact_name, emergency_contact_phone)
				values ('${userLegacyPhone}', 'legacy-rider@3fp.org', '480-555-0199 ext 7', 'Legacy Contact', 'ext 911');
				`
			);
			const legacyPhoneIssued = await issueDigitalRoadIdCodeForUser({
				serviceSupabase: pgServiceSupabase,
				userId: userLegacyPhone,
				seedFullName: 'legacy-rider@3fp.org',
				seedPhone: '480-555-0199 ext 7'
			});
			assert.equal(legacyPhoneIssued.ok, true);
			assert.equal(legacyPhoneIssued.status, 201);
			assert.equal(legacyPhoneIssued.profile?.full_name, '');
			assert.equal(legacyPhoneIssued.profile?.phone, '');
			assert.equal(legacyPhoneIssued.profile?.has_explicit_name, false);
			assert.equal(legacyPhoneIssued.profile?.has_explicit_phone, false);

			const legacyPhoneScan = await lookupRoadIdCode({
				serviceSupabase: pgServiceSupabase,
				rawCode: legacyPhoneIssued.code
			});
			assert.equal(legacyPhoneScan.ok, true);
			assert.equal(legacyPhoneScan.profile?.full_name, '');
			assert.equal(legacyPhoneScan.profile?.phone, '480-555-0199 ext 7');
		} finally {
			runSync(databaseUrl, `drop database if exists ${dbName} with (force)`);
		}
	}
);
