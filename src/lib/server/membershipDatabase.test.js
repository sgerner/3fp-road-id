import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { executeUnifiedProgramAndTiersSave } from './membershipProgramAndContacts.js';

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

const ALLOWED_TABLES = new Set([
	'group_membership_programs',
	'group_membership_tiers',
	'group_membership_form_fields',
	'group_membership_applications',
	'group_membership_application_answers',
	'group_membership_tier_change_requests',
	'group_membership_payment_transitions',
	'group_memberships'
]);

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

/**
 * @param {string} identifier
 */
function quoteIdent(identifier) {
	assert.match(identifier, IDENTIFIER_PATTERN, `Unsafe SQL identifier: ${identifier}`);
	return `"${identifier}"`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function sqlLiteral(value) {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') {
		assert.ok(Number.isFinite(value), `Non-finite SQL number: ${value}`);
		return String(value);
	}
	if (Array.isArray(value) || typeof value === 'object') {
		const json = JSON.stringify(value).replaceAll("'", "''");
		return `'${json}'::jsonb`;
	}
	const escaped = String(value).replaceAll("'", "''");
	return `'${escaped}'`;
}

/**
 * @param {Array<Record<string, any>>} filters
 */
function buildWhereClause(filters) {
	if (!filters.length) return '';
	const clauses = filters.map((filter) => {
		const col = quoteIdent(filter.key);
		if (filter.type === 'eq') {
			return filter.value === null ? `${col} is null` : `${col} = ${sqlLiteral(filter.value)}`;
		}
		if (filter.type === 'neq') {
			return filter.value === null
				? `${col} is not null`
				: `${col} is distinct from ${sqlLiteral(filter.value)}`;
		}
		if (filter.type === 'in') {
			const values = Array.isArray(filter.values) ? filter.values : [];
			if (!values.length) return 'false';
			return `${col} in (${values.map((entry) => sqlLiteral(entry)).join(', ')})`;
		}
		throw new Error(`Unsupported filter type: ${filter.type}`);
	});
	return `where ${clauses.join(' and ')}`;
}

/**
 * Builds a Supabase-compatible client executing real SQL statements against an isolated
 * PostgreSQL 17 database so both pre-migration compensation (`rollbackUnifiedSaveMutations`)
 * and post-migration transactional RPC (`save_group_membership_program_bundle`) are verified
 * against real PostgreSQL constraints, foreign keys, partial unique indexes, and role grants.
 *
 * @param {string} connectionUrl
 */
function createPostgresSupabaseAdapter(connectionUrl) {
	/** @type {((op: { tableName: string; action: 'select' | 'insert' | 'update' | 'delete' }) => { code?: string; message: string } | null) | null} */
	let faultInjector = null;

	/**
	 * @param {string} sql
	 */
	function execJsonRows(sql) {
		try {
			const raw = execFileSync(
				'psql',
				[connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'],
				{
					input: sql,
					encoding: 'utf8',
					stdio: ['pipe', 'pipe', 'pipe']
				}
			).trim();
			const parsed = raw ? JSON.parse(raw) : [];
			return { data: Array.isArray(parsed) ? parsed : [], error: null };
		} catch (/** @type {any} */ err) {
			const stderr = String(err?.stderr || err?.message || '').trim();
			let code = 'XX000';
			if (/does not exist/i.test(stderr) && /function/i.test(stderr)) code = '42883';
			else if (/does not exist/i.test(stderr) && /relation/i.test(stderr)) code = '42P01';
			else if (/violates foreign key constraint/i.test(stderr)) code = '23503';
			else if (/violates unique constraint/i.test(stderr)) code = '23505';
			else if (/violates check constraint/i.test(stderr)) code = '23514';
			else if (/Membership program not found/i.test(stderr)) code = 'P0002';
			const detailMatch = stderr.match(/DETAIL:\s*(.+)/i);
			const errorMatch = stderr.match(/ERROR:\s*(.+)/i);
			return {
				data: null,
				error: {
					code,
					message: errorMatch ? errorMatch[1].trim() : stderr,
					details: detailMatch ? detailMatch[1].trim() : ''
				}
			};
		}
	}

	return {
		/**
		 * @param {((op: { tableName: string; action: 'select' | 'insert' | 'update' | 'delete' }) => { code?: string; message: string } | null) | null} fn
		 */
		setFaultInjector(fn) {
			faultInjector = fn;
		},

		/**
		 * @param {string} fnName
		 * @param {Record<string, any>} args
		 */
		async rpc(fnName, args = {}) {
			assert.match(fnName, IDENTIFIER_PATTERN);
			const sql = `
				with call_res as (
					select public.${quoteIdent(fnName)}(
						${sqlLiteral(args.p_program_id)}::uuid,
						${sqlLiteral(args.p_mutation_plan)}::jsonb,
						${sqlLiteral(args.p_now)}::timestamptz
					) as payload
				)
				select coalesce(jsonb_agg(payload), '[]'::jsonb)::text from call_res;
			`;
			const res = execJsonRows(sql);
			if (res.error) return res;
			return { data: res.data?.[0] ?? null, error: null };
		},

		/**
		 * @param {string} tableName
		 */
		from(tableName) {
			assert.ok(ALLOWED_TABLES.has(tableName), `Unexpected table: ${tableName}`);
			/** @type {Array<Record<string, any>>} */
			const filters = [];
			/** @type {Record<string, any> | null} */
			let pendingUpdate = null;
			/** @type {Array<Record<string, any>> | null} */
			let pendingInserts = null;
			let pendingDelete = false;

			const execute = () => {
				const action = pendingInserts
					? 'insert'
					: pendingDelete
						? 'delete'
						: pendingUpdate
							? 'update'
							: 'select';

				if (faultInjector) {
					const injected = faultInjector({ tableName, action });
					if (injected) return { data: null, error: injected };
				}

				const fqTable = `public.${quoteIdent(tableName)}`;
				if (pendingInserts) {
					const allCols = Array.from(new Set(pendingInserts.flatMap((item) => Object.keys(item))));
					const colList = allCols.map((col) => quoteIdent(col)).join(', ');
					const valuesList = pendingInserts
						.map(
							(item) =>
								`(${allCols
									.map((col) => (col in item ? sqlLiteral(item[col]) : 'default'))
									.join(', ')})`
						)
						.join(', ');
					return execJsonRows(`
						with mutated as (
							insert into ${fqTable} (${colList})
							values ${valuesList}
							returning *
						)
						select coalesce(jsonb_agg(to_jsonb(mutated)), '[]'::jsonb)::text from mutated;
					`);
				}

				const whereSql = buildWhereClause(filters);
				if (pendingDelete) {
					return execJsonRows(`
						with mutated as (
							delete from ${fqTable}
							${whereSql}
							returning *
						)
						select coalesce(jsonb_agg(to_jsonb(mutated)), '[]'::jsonb)::text from mutated;
					`);
				}

				if (pendingUpdate) {
					const entries = Object.entries(pendingUpdate);
					const setSql = entries
						.map(([col, val]) => `${quoteIdent(col)} = ${sqlLiteral(val)}`)
						.join(', ');
					return execJsonRows(`
						with mutated as (
							update ${fqTable}
							set ${setSql}
							${whereSql}
							returning *
						)
						select coalesce(jsonb_agg(to_jsonb(mutated)), '[]'::jsonb)::text from mutated;
					`);
				}

				return execJsonRows(`
					select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text
					from (select * from ${fqTable} ${whereSql}) t;
				`);
			};

			const builder = {
				select() {
					return builder;
				},
				/** @param {Record<string, any> | Array<Record<string, any>>} payload */
				insert(payload) {
					pendingInserts = Array.isArray(payload)
						? payload.map((item) => ({ ...item }))
						: [{ ...payload }];
					return builder;
				},
				/** @param {Record<string, any>} values */
				update(values) {
					pendingUpdate = { ...values };
					return builder;
				},
				delete() {
					pendingDelete = true;
					return builder;
				},
				/**
				 * @param {string} key
				 * @param {unknown} value
				 */
				eq(key, value) {
					filters.push({ type: 'eq', key, value });
					return builder;
				},
				/**
				 * @param {string} key
				 * @param {unknown} value
				 */
				neq(key, value) {
					filters.push({ type: 'neq', key, value });
					return builder;
				},
				/**
				 * @param {string} key
				 * @param {unknown[]} values
				 */
				in(key, values) {
					filters.push({ type: 'in', key, values });
					return builder;
				},
				async maybeSingle() {
					const { data, error } = execute();
					return { data: data?.[0] ?? null, error };
				},
				async single() {
					const { data, error } = execute();
					if (error) return { data: null, error };
					if (!data || !data.length) {
						return {
							data: null,
							error: { code: 'PGRST116', message: `No ${tableName} row matched` }
						};
					}
					return { data: data[0], error: null };
				},
				/**
				 * @param {(value: any) => any} resolve
				 * @param {(reason?: any) => any} [reject]
				 */
				then(resolve, reject) {
					return Promise.resolve(execute()).then(resolve, reject);
				}
			};

			return builder;
		}
	};
}

test(
	'membership atomic save migration and pre-migration compensation preserve default/tier/form state and historical answers across mid-save failure and retry in PostgreSQL 17',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `membership_atomic_save_test_${process.pid}`;

		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const runSql = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const queryJson = (connection, sql) => JSON.parse(runSql(connection, sql));

		runSql(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		runSql(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		const userId = '00000000-0000-4000-8000-000000009201';
		const groupId = '00000000-0000-4000-8000-000000009202';
		const programId = '00000000-0000-4000-8000-000000009203';
		const oldDefaultTierId = '00000000-0000-4000-8000-000000009204';
		const keepTierId = '00000000-0000-4000-8000-000000009205';
		const unusedTierId = '00000000-0000-4000-8000-000000009206';
		const answeredFieldId = '00000000-0000-4000-8000-000000009207';
		const keepFieldId = '00000000-0000-4000-8000-000000009208';
		const unusedFieldId = '00000000-0000-4000-8000-000000009209';
		const appId = '00000000-0000-4000-8000-000000009210';
		const answerId = '00000000-0000-4000-8000-000000009211';

		try {
			// Stage 1: Boot the pre-20261202072700 membership schema in isolated PostgreSQL 17
			// (where group_membership_application_answers.field_id is still ON DELETE CASCADE and
			// save_group_membership_program_bundle does not yet exist).
			runSql(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists "uuid-ossp" with schema extensions;
				create extension if not exists pgcrypto with schema extensions;
				create schema if not exists auth;
				grant usage on schema public, auth, extensions to anon, authenticated, service_role;

				create table auth.users (
					id uuid primary key,
					email text,
					raw_user_meta_data jsonb default '{}'::jsonb,
					created_at timestamptz default now(),
					updated_at timestamptz default now()
				);

				create or replace function auth.uid() returns uuid language sql stable as $$
					select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
				$$;
				grant execute on function auth.uid() to anon, authenticated, service_role;

				create table public.profiles (
					user_id uuid primary key references auth.users(id) on delete cascade,
					email text,
					full_name text,
					admin boolean not null default false
				);

				create table public.groups (
					id uuid primary key default extensions.uuid_generate_v4(),
					slug text unique not null,
					name text not null,
					city text,
					state_region text,
					country text default 'US',
					is_published boolean not null default true
				);

				create table public.group_members (
					group_id uuid not null references public.groups(id) on delete cascade,
					user_id uuid not null references auth.users(id) on delete cascade,
					role text not null,
					primary key (group_id, user_id)
				);

				create table public.group_accounting_public_reports (
					id uuid primary key default extensions.uuid_generate_v4(),
					group_id uuid not null references public.groups(id) on delete cascade
				);

				${fs.readFileSync('supabase/migrations/20260317183716_create_group_membership_module.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20260321214442_membership_tier_monthly_annual_consolidation.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20260321215527_membership_contribution_mode_paid_donation.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20260322012009_add_membership_contribution_snapshot_fields.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20260322210737_add_membership_tier_stripe_catalog_fields.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20261118180000_restrict_server_managed_workflow_writes.sql', 'utf8')}
				${fs.readFileSync('supabase/migrations/20261126000000_add_membership_scoped_contact_fields.sql', 'utf8')}

				grant all on all tables in schema public to service_role;
				`
			);

			runSql(
				testDbUrl,
				`
				insert into auth.users (id, email) values ('${userId}', 'pg-comp@example.org');
				insert into public.groups (id, slug, name, city, state_region, country)
				values ('${groupId}', 'pg-comp-club', 'PG Compensation Club', 'Tempe', 'AZ', 'US');

				insert into public.group_membership_programs (
					id, group_id, enabled, access_mode, contribution_mode, cta_label,
					policy_markdown, policy_version, created_at, updated_at
				) values (
					'${programId}', '${groupId}', true, 'public', 'donation', 'Follow',
					'Pre-migration policy v1', 1, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'
				);

				insert into public.group_membership_tiers (
					id, program_id, name, description, amount_cents, monthly_amount_cents, annual_amount_cents,
					currency, billing_type, interval_unit, interval_count, is_default, is_active, sort_order,
					allow_custom_amount, min_amount_cents, created_at, updated_at
				) values
					('${oldDefaultTierId}', '${programId}', 'Legacy Default', 'Referenced by application', 0, null, null, 'usd', 'one_time', null, null, true, true, 0, false, null, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
					('${keepTierId}', '${programId}', 'Supporter', 'Existing monthly', 500, 500, 5000, 'usd', 'recurring', 'month', 1, false, true, 1, false, null, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
					('${unusedTierId}', '${programId}', 'Unused Tier', 'Unreferenced tier', 2000, 2000, null, 'usd', 'recurring', 'month', 1, false, true, 2, false, null, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');

				update public.group_membership_programs
				set default_tier_id = '${oldDefaultTierId}'
				where id = '${programId}';

				insert into public.group_membership_form_fields (
					id, program_id, field_type, label, help_text, required, options_json, sort_order, active, created_at, updated_at
				) values
					('${answeredFieldId}', '${programId}', 'text', 'Why do you ride?', 'Answered prompt', true, '[]'::jsonb, 0, true, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
					('${keepFieldId}', '${programId}', 'select', 'Group Pace', null, false, '["Casual","Tempo"]'::jsonb, 10, true, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
					('${unusedFieldId}', '${programId}', 'checkbox', 'Temporary Question', null, false, '[]'::jsonb, 20, true, '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z');

				insert into public.group_membership_applications (
					id, group_id, user_id, status, selected_tier_id, policy_version_accepted
				) values (
					'${appId}', '${groupId}', '${userId}', 'submitted', '${oldDefaultTierId}', 1
				);

				insert into public.group_membership_application_answers (
					id, application_id, field_id, value_json
				) values (
					'${answerId}', '${appId}', '${answeredFieldId}', '"Protected bike lanes on Rural Rd"'::jsonb
				);
				`
			);

			const pgAdapter = createPostgresSupabaseAdapter(testDbUrl);
			const readBundleState = () =>
				queryJson(
					testDbUrl,
					`
					select jsonb_build_object(
						'program', (select to_jsonb(p) from public.group_membership_programs p where p.id = '${programId}'),
						'tiers', coalesce((select jsonb_agg(to_jsonb(t) order by t.sort_order, t.name) from public.group_membership_tiers t where t.program_id = '${programId}'), '[]'::jsonb),
						'fields', coalesce((select jsonb_agg(to_jsonb(f) order by f.sort_order, f.label) from public.group_membership_form_fields f where f.program_id = '${programId}'), '[]'::jsonb),
						'application', (select to_jsonb(a) from public.group_membership_applications a where a.id = '${appId}'),
						'answers', coalesce((select jsonb_agg(to_jsonb(ans)) from public.group_membership_application_answers ans where ans.application_id = '${appId}'), '[]'::jsonb)
					)::text;
					`
				);

			const initialState = readBundleState();
			const savePayload = {
				enabled: true,
				access_mode: 'private_request',
				contribution_mode: 'donation',
				cta_label: 'Join Tempe Club',
				policy_markdown: 'Updated policy v2',
				default_tier_id: 'draft-neighbor',
				deleted_tier_ids: [oldDefaultTierId, unusedTierId],
				tiers: [
					{
						id: 'draft-neighbor',
						name: 'Neighbor',
						description: 'Free one-time default tier',
						billing_type: 'one_time',
						amount_cents: 0,
						monthly_amount_cents: null,
						annual_amount_cents: null,
						is_default: true,
						is_active: true,
						sort_order: 0
					},
					{
						id: keepTierId,
						name: 'Supporter Plus',
						description: 'Updated monthly tier',
						monthly_amount_cents: 1000,
						annual_amount_cents: 10000,
						is_active: true,
						sort_order: 1
					}
				],
				deleted_field_ids: [answeredFieldId, unusedFieldId],
				form_fields: [
					{
						id: keepFieldId,
						field_type: 'select',
						label: 'Preferred Ride Pace',
						required: true,
						active: true,
						options_json: ['Casual', 'Tempo', 'Fast'],
						sort_order: 10
					},
					{
						id: 'draft-emergency',
						field_type: 'text',
						label: 'Emergency Contact Phone',
						required: true,
						active: true,
						sort_order: 0
					}
				]
			};

			// Stage 1A: Pre-migration mid-save failure in PostgreSQL (RPC returns 42883 -> compensation fallback runs;
			// fault injected on final form-field insert AFTER tier soft-delete, tier hard-delete, tier update,
			// draft tier insert, field soft-delete, field hard-delete, and field update committed in PostgreSQL).
			let failOnceOnFieldInsert = true;
			pgAdapter.setFaultInjector(({ tableName, action }) => {
				if (
					failOnceOnFieldInsert &&
					tableName === 'group_membership_form_fields' &&
					action === 'insert'
				) {
					failOnceOnFieldInsert = false;
					return { code: 'XX000', message: 'Injected PostgreSQL mid-save failure' };
				}
				return null;
			});

			let prematureAuditCount = 0;
			const failedPreMigrationSave = await executeUnifiedProgramAndTiersSave({
				serviceSupabase: pgAdapter,
				before: initialState.program,
				existingTiers: initialState.tiers,
				existingFields: initialState.fields,
				now: '2026-11-30T10:00:00.000Z',
				payload: savePayload,
				onTierCreated: () => {
					prematureAuditCount += 1;
				},
				onTierUpdated: () => {
					prematureAuditCount += 1;
				},
				onTierDeleted: () => {
					prematureAuditCount += 1;
				},
				onFieldCreated: () => {
					prematureAuditCount += 1;
				},
				onFieldUpdated: () => {
					prematureAuditCount += 1;
				},
				onFieldDeleted: () => {
					prematureAuditCount += 1;
				}
			});

			assert.equal(failedPreMigrationSave.ok, false);
			assert.equal(failedPreMigrationSave.rolledBack, true);
			assert.equal(prematureAuditCount, 0);

			const afterCompensatingRollback = readBundleState();
			assert.equal(afterCompensatingRollback.program.default_tier_id, oldDefaultTierId);
			assert.equal(afterCompensatingRollback.program.policy_markdown, 'Pre-migration policy v1');
			assert.equal(afterCompensatingRollback.program.policy_version, 1);
			assert.equal(afterCompensatingRollback.program.access_mode, 'public');
			assert.equal(afterCompensatingRollback.tiers.length, 3);
			assert.deepEqual(
				afterCompensatingRollback.tiers.map((t) => ({
					id: t.id,
					name: t.name,
					is_default: t.is_default,
					is_active: t.is_active,
					monthly_amount_cents: t.monthly_amount_cents
				})),
				[
					{
						id: oldDefaultTierId,
						name: 'Legacy Default',
						is_default: true,
						is_active: true,
						monthly_amount_cents: null
					},
					{
						id: keepTierId,
						name: 'Supporter',
						is_default: false,
						is_active: true,
						monthly_amount_cents: 500
					},
					{
						id: unusedTierId,
						name: 'Unused Tier',
						is_default: false,
						is_active: true,
						monthly_amount_cents: 2000
					}
				]
			);
			assert.equal(afterCompensatingRollback.application.selected_tier_id, oldDefaultTierId);
			assert.equal(afterCompensatingRollback.fields.length, 3);
			assert.deepEqual(
				afterCompensatingRollback.fields.map((f) => ({
					id: f.id,
					label: f.label,
					active: f.active,
					required: f.required
				})),
				[
					{ id: answeredFieldId, label: 'Why do you ride?', active: true, required: true },
					{ id: keepFieldId, label: 'Group Pace', active: true, required: false },
					{ id: unusedFieldId, label: 'Temporary Question', active: true, required: false }
				]
			);
			assert.equal(afterCompensatingRollback.answers.length, 1);
			assert.equal(
				afterCompensatingRollback.answers[0].value_json,
				'Protected bike lanes on Rural Rd'
			);

			// Stage 1B: Retry in pre-migration compensation mode succeeds cleanly with zero duplicate tiers,
			// preserved application selected_tier_id, soft-deactivated answered question, and retained answers.
			const retriedPreMigrationSave = await executeUnifiedProgramAndTiersSave({
				serviceSupabase: pgAdapter,
				before: afterCompensatingRollback.program,
				existingTiers: afterCompensatingRollback.tiers,
				existingFields: afterCompensatingRollback.fields,
				now: '2026-11-30T10:02:00.000Z',
				payload: savePayload
			});
			assert.equal(retriedPreMigrationSave.ok, true);

			const afterPreMigrationRetry = readBundleState();
			const neighborTiersPreMig = afterPreMigrationRetry.tiers.filter((t) => t.name === 'Neighbor');
			assert.equal(neighborTiersPreMig.length, 1);
			assert.equal(neighborTiersPreMig[0].is_default, true);
			assert.equal(afterPreMigrationRetry.program.default_tier_id, neighborTiersPreMig[0].id);
			assert.equal(afterPreMigrationRetry.application.selected_tier_id, oldDefaultTierId);
			const softDeactivatedOldTier = afterPreMigrationRetry.tiers.find(
				(t) => t.id === oldDefaultTierId
			);
			assert.ok(softDeactivatedOldTier);
			assert.equal(softDeactivatedOldTier.is_active, false);
			assert.equal(softDeactivatedOldTier.is_default, false);
			assert.equal(
				afterPreMigrationRetry.tiers.some((t) => t.id === unusedTierId),
				false
			);
			const softDeactivatedField = afterPreMigrationRetry.fields.find(
				(f) => f.id === answeredFieldId
			);
			assert.ok(softDeactivatedField);
			assert.equal(softDeactivatedField.active, false);
			assert.equal(softDeactivatedField.required, false);
			assert.equal(
				afterPreMigrationRetry.fields.some((f) => f.id === unusedFieldId),
				false
			);
			assert.equal(afterPreMigrationRetry.answers.length, 1);
			assert.equal(
				afterPreMigrationRetry.answers[0].value_json,
				'Protected bike lanes on Rural Rd'
			);

			// Stage 2: Apply 20261202061000_serialize_membership_billing_replacements.sql and
			// 20261202072700_atomic_membership_program_save_and_answer_retention.sql onto the
			// populated PostgreSQL 17 database, execute the SQL transactional suite, and verify
			// executeUnifiedProgramAndTiersSave through the live PostgreSQL RPC.
			runSql(
				testDbUrl,
				fs.readFileSync(
					'supabase/migrations/20261202061000_serialize_membership_billing_replacements.sql',
					'utf8'
				)
			);
			runSql(
				testDbUrl,
				fs.readFileSync(
					'supabase/migrations/20261202072700_atomic_membership_program_save_and_answer_retention.sql',
					'utf8'
				)
			);
			runSql(
				testDbUrl,
				fs.readFileSync('supabase/tests/membership_atomic_save_and_answers.sql', 'utf8')
			);

			// Verify executeUnifiedProgramAndTiersSave executes via the live PostgreSQL RPC (not fallback):
			// if fallback were invoked, this table-level fault injector would fail the save.
			pgAdapter.setFaultInjector(({ tableName, action }) => {
				if (action !== 'select') {
					return {
						code: 'XX000',
						message: `Unexpected non-RPC table write to ${tableName} when RPC is deployed`
					};
				}
				return null;
			});

			const postMigBefore = readBundleState();
			const liveMemberId = '00000000-0000-4000-8000-000000009299';
			const extraUnusedTierId = '00000000-0000-4000-8000-000000009298';
			const extraUnusedFieldId = '00000000-0000-4000-8000-000000009297';
			const secondAnsweredFieldId = '00000000-0000-4000-8000-000000009296';
			const secondAnswerId = '00000000-0000-4000-8000-000000009295';

			runSql(
				testDbUrl,
				`
				insert into public.group_membership_tiers (
					id, program_id, name, description, amount_cents, billing_type, is_default, is_active, sort_order
				) values (
					'${extraUnusedTierId}', '${programId}', 'Ephemeral Tier', 'To be hard-deleted via RPC', 0, 'one_time', false, true, 9
				);
				insert into public.group_membership_form_fields (
					id, program_id, field_type, label, required, options_json, sort_order, active
				) values
					('${extraUnusedFieldId}', '${programId}', 'text', 'Ephemeral Field', false, '[]'::jsonb, 30, true),
					('${secondAnsweredFieldId}', '${programId}', 'text', 'Route Preference', true, '[]'::jsonb, 40, true);
				insert into public.group_membership_application_answers (
					id, application_id, field_id, value_json
				) values (
					'${secondAnswerId}', '${appId}', '${secondAnsweredFieldId}', '"Canal paths and neighborhood greenways"'::jsonb
				);
				insert into public.group_memberships (
					id, group_id, user_id, tier_id, status, source, contribution_amount_cents
				) values (
					'${liveMemberId}', '${groupId}', '${userId}', '${keepTierId}', 'active', 'online', 1000
				);
				`
			);

			// Re-enable SELECTs only on pgAdapter so any non-RPC table mutation would fail immediately.
			const seededRpcState = readBundleState();
			const activeNeighborBefore = seededRpcState.tiers.find((t) => t.name === 'Neighbor');
			assert.ok(activeNeighborBefore);
			runSql(
				testDbUrl,
				`
				insert into public.group_membership_applications (
					id, group_id, user_id, status, selected_tier_id, policy_version_accepted
				) values (
					'00000000-0000-4000-8000-000000009294', '${groupId}', '${userId}', 'submitted', '${activeNeighborBefore.id}', 2
				);
				`
			);

			// Force a mid-RPC PostgreSQL check violation inside save_group_membership_program_bundle
			// by adding a temporary CHECK constraint on policy_markdown, verifying executeUnifiedProgramAndTiersSave
			// aborts atomically with 400 (without invoking fallback) and preserves all state for clean retry.
			runSql(
				testDbUrl,
				`
				delete from public.group_memberships where id = '${liveMemberId}';
				alter table public.group_membership_programs
					add constraint temp_reject_poison_policy_chk
					check (policy_markdown is distinct from 'POISON_POLICY_ABORT');
				`
			);

			const preRpcFailState = readBundleState();
			let rpcFailAudits = 0;
			const failedRpcSave = await executeUnifiedProgramAndTiersSave({
				serviceSupabase: pgAdapter,
				before: preRpcFailState.program,
				existingTiers: preRpcFailState.tiers,
				existingFields: preRpcFailState.fields,
				now: '2026-11-30T10:08:00.000Z',
				payload: {
					enabled: true,
					access_mode: 'public',
					contribution_mode: 'donation',
					cta_label: 'Join Now',
					policy_markdown: 'POISON_POLICY_ABORT',
					default_tier_id: 'draft-pwyw',
					deleted_tier_ids: [activeNeighborBefore.id, extraUnusedTierId],
					tiers: [
						{
							id: keepTierId,
							name: 'Advocate Monthly',
							description: 'Updated via RPC',
							monthly_amount_cents: 1500,
							annual_amount_cents: 15000,
							is_active: true,
							is_default: false,
							sort_order: 1
						},
						{
							id: 'draft-pwyw',
							name: 'Pay What You Want',
							description: 'Custom amount default',
							allow_custom_amount: true,
							min_amount_cents: 300,
							monthly_amount_cents: 0,
							annual_amount_cents: 0,
							is_default: true,
							is_active: true,
							sort_order: 0
						}
					],
					deleted_field_ids: [secondAnsweredFieldId, extraUnusedFieldId],
					form_fields: [
						{
							id: keepFieldId,
							field_type: 'select',
							label: 'Updated Ride Pace',
							required: true,
							active: true,
							options_json: ['Casual', 'Tempo', 'Race'],
							sort_order: 10
						},
						{
							id: 'draft-rpc-field',
							field_type: 'text',
							label: 'Bike Model',
							required: false,
							active: true,
							sort_order: 20
						}
					]
				},
				onTierCreated: () => {
					rpcFailAudits += 1;
				},
				onFieldCreated: () => {
					rpcFailAudits += 1;
				}
			});

			assert.equal(failedRpcSave.ok, false);
			assert.equal(failedRpcSave.status, 400);
			assert.equal(rpcFailAudits, 0);

			const afterRpcAbortState = readBundleState();
			assert.equal(afterRpcAbortState.program.default_tier_id, activeNeighborBefore.id);
			assert.equal(afterRpcAbortState.program.policy_markdown, 'Updated policy v2');
			assert.equal(afterRpcAbortState.program.policy_version, 2);
			assert.equal(
				afterRpcAbortState.tiers.some((t) => t.name === 'Pay What You Want'),
				false
			);
			assert.equal(
				afterRpcAbortState.tiers.find((t) => t.id === activeNeighborBefore.id)?.is_default,
				true
			);
			assert.equal(
				afterRpcAbortState.tiers.some((t) => t.id === extraUnusedTierId),
				true
			);
			assert.equal(
				afterRpcAbortState.fields.find((f) => f.id === secondAnsweredFieldId)?.active,
				true
			);
			assert.equal(
				afterRpcAbortState.fields.some((f) => f.id === extraUnusedFieldId),
				true
			);

			runSql(
				testDbUrl,
				`alter table public.group_membership_programs drop constraint temp_reject_poison_policy_chk;`
			);

			// Retry via live PostgreSQL RPC succeeds cleanly with zero duplicates and full answer/tier retention.
			const postMigSave = await executeUnifiedProgramAndTiersSave({
				serviceSupabase: pgAdapter,
				before: afterRpcAbortState.program,
				existingTiers: afterRpcAbortState.tiers,
				existingFields: afterRpcAbortState.fields,
				now: '2026-11-30T10:10:00.000Z',
				payload: {
					enabled: true,
					access_mode: 'public',
					contribution_mode: 'donation',
					cta_label: 'Join Now',
					policy_markdown: 'Post-migration RPC policy v3',
					default_tier_id: 'draft-pwyw',
					deleted_tier_ids: [activeNeighborBefore.id, extraUnusedTierId],
					tiers: [
						{
							id: keepTierId,
							name: 'Advocate Monthly',
							description: 'Updated via RPC',
							monthly_amount_cents: 1500,
							annual_amount_cents: 15000,
							is_active: true,
							is_default: false,
							sort_order: 1
						},
						{
							id: 'draft-pwyw',
							name: 'Pay What You Want',
							description: 'Custom amount default',
							allow_custom_amount: true,
							min_amount_cents: 300,
							monthly_amount_cents: 0,
							annual_amount_cents: 0,
							is_default: true,
							is_active: true,
							sort_order: 0
						}
					],
					deleted_field_ids: [secondAnsweredFieldId, extraUnusedFieldId],
					form_fields: [
						{
							id: keepFieldId,
							field_type: 'select',
							label: 'Updated Ride Pace',
							required: true,
							active: true,
							options_json: ['Casual', 'Tempo', 'Race'],
							sort_order: 10
						},
						{
							id: 'draft-rpc-field',
							field_type: 'text',
							label: 'Bike Model',
							required: false,
							active: true,
							sort_order: 20
						}
					]
				}
			});
			assert.equal(postMigSave.ok, true);

			const postMigAfter = readBundleState();
			const pwywTiers = postMigAfter.tiers.filter((t) => t.name === 'Pay What You Want');
			assert.equal(pwywTiers.length, 1);
			assert.equal(pwywTiers[0].is_default, true);
			assert.equal(pwywTiers[0].min_amount_cents, 300);
			assert.equal(postMigAfter.program.default_tier_id, pwywTiers[0].id);
			assert.equal(postMigAfter.program.policy_version, 3);
			assert.equal(
				postMigAfter.tiers.find((t) => t.id === activeNeighborBefore.id)?.is_active,
				false
			);
			assert.equal(
				postMigAfter.tiers.some((t) => t.id === extraUnusedTierId),
				false
			);
			const retiredRouteField = postMigAfter.fields.find((f) => f.id === secondAnsweredFieldId);
			assert.ok(retiredRouteField);
			assert.equal(retiredRouteField.active, false);
			assert.equal(retiredRouteField.required, false);
			assert.equal(retiredRouteField.label, 'Route Preference');
			assert.equal(
				postMigAfter.fields.some((f) => f.id === extraUnusedFieldId),
				false
			);
			assert.equal(postMigAfter.answers.length, 2);
			assert.equal(postMigAfter.application.selected_tier_id, oldDefaultTierId);

			// Verify documented rollback SQL cleanly reverts the function and constraint.
			runSql(
				testDbUrl,
				`
				drop function if exists public.save_group_membership_program_bundle(uuid, jsonb, timestamptz);
				alter table public.group_membership_application_answers
					drop constraint if exists group_membership_application_answers_field_id_fkey,
					add constraint group_membership_application_answers_field_id_fkey
						foreign key (field_id) references public.group_membership_form_fields(id) on delete cascade not valid;
				alter table public.group_membership_application_answers
					validate constraint group_membership_application_answers_field_id_fkey;
				`
			);
		} finally {
			runSql(databaseUrl, `drop database if exists ${dbName} with (force)`);
		}
	}
);
