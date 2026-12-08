import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { resolveLocalSupabaseApiStatus } from '../../../scripts/test-db.mjs';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const AWS_REGION = "us-east-2"; export const AWS_SES_REGION = "us-east-2"; export const AWS_ACCESS_KEY_ID = "test"; export const AWS_SECRET_ACCESS_KEY = "test"; export const SUPABASE_URL = process.env.SUPABASE_URL || ""; export const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";'
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = process.env.PUBLIC_SUPABASE_URL || ""; export const PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || "";'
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

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL || process.env.SUPABASE_DB_URL;

/** @param {string} connection @param {string} sql */
function runSync(connection, sql) {
	return execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
		input: sql,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe']
	}).trim();
}

/** @param {string} connection @param {string} sql */
function expectSqlFailure(connection, sql) {
	assert.throws(() => {
		execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
			input: sql,
			encoding: 'utf8',
			stdio: ['pipe', 'pipe', 'pipe']
		});
	});
}

/** @param {string} connection @param {string} sql */
function runConcurrentSql(connection, sql) {
	return /** @type {Promise<string>} */ (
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
}

test(
	'group_email_sending_domains RPCs serialize concurrent default changes per group and preserve prior state on update, upsert, delete, and fallback-promotion failures',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `group_email_senders_test_${process.pid}`;

		runSync(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		runSync(databaseUrl, `drop database if exists ${dbName} with (force);`);
		runSync(databaseUrl, `create database ${dbName};`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		const group1 = '10000000-0000-4000-8000-000000000101';
		const group2 = '10000000-0000-4000-8000-000000000102';
		const dom1 = '20000000-0000-4000-8000-000000000201';
		const dom2 = '20000000-0000-4000-8000-000000000202';
		const dom3 = '20000000-0000-4000-8000-000000000203';
		const domOtherGroup = '20000000-0000-4000-8000-000000000204';

		try {
			runSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto with schema extensions;
				create schema if not exists auth;
				create table auth.users (
					id uuid primary key,
					email text
				);
				grant usage on schema public, auth, extensions to anon, authenticated, service_role;

				create table public.groups (
					id uuid primary key,
					slug text unique not null,
					name text not null
				);

				create table public.group_membership_emails (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					campaign_name text not null,
					audience_filters jsonb not null default '{}'::jsonb,
					subject_template text not null,
					body_template text not null,
					status text not null default 'draft' check (
						status in ('draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed')
					),
					scheduled_at timestamptz,
					updated_at timestamptz not null default timezone('utc', now())
				);

				create table public.group_email_sending_domains (
					id uuid primary key default gen_random_uuid(),
					group_id uuid not null references public.groups(id) on delete cascade,
					domain text not null,
					verification_token text not null default encode(extensions.gen_random_bytes(16), 'hex'),
					mail_from_subdomain text not null,
					from_name text,
					from_local_part text not null default 'hello',
					reply_to_email text,
					is_default boolean not null default false,
					status text not null default 'pending_dns' check (
						status in ('pending_dns', 'pending_verification', 'verified', 'failed')
					),
					ses_identity_arn text,
					ses_verified_for_sending boolean not null default false,
					ses_dkim_status text,
					ses_mail_from_status text,
					dns_records jsonb not null default '[]'::jsonb,
					verification_details jsonb not null default '{}'::jsonb,
					error_text text,
					created_by uuid references auth.users(id) on delete set null,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now()),
					last_synced_at timestamptz,
					last_verified_at timestamptz,
					unique (group_id, domain)
				);

				create unique index group_email_sending_domains_default_idx
					on public.group_email_sending_domains (group_id)
					where is_default = true;

				create unique index group_email_sending_domains_domain_lower_uidx
					on public.group_email_sending_domains (lower(domain));

				create unique index group_email_sending_domains_verification_token_uidx
					on public.group_email_sending_domains (verification_token);

				grant all on public.groups, public.group_membership_emails, public.group_email_sending_domains to service_role;

				insert into public.groups (id, slug, name) values
					('${group1}', 'alpha-club', 'Alpha Club'),
					('${group2}', 'bravo-club', 'Bravo Club');

				insert into public.group_email_sending_domains (
					id, group_id, domain, verification_token, mail_from_subdomain, from_name, from_local_part,
					is_default, status, ses_verified_for_sending, updated_at
				) values
					('${dom1}', '${group1}', 'one.alpha.example', 'tok_one_111111111111111111111111', 'mail.one.alpha.example', 'Alpha One', 'hello', true, 'verified', true, '2026-12-01T00:00:00Z'),
					('${dom2}', '${group1}', 'two.alpha.example', 'tok_two_222222222222222222222222', 'mail.two.alpha.example', 'Alpha Two', 'rides', false, 'verified', true, '2026-12-02T00:00:00Z'),
					('${dom3}', '${group1}', 'three.alpha.example', 'tok_thr_333333333333333333333333', 'mail.three.alpha.example', 'Alpha Three', 'news', false, 'pending_dns', false, '2026-12-05T00:00:00Z'),
					('${domOtherGroup}', '${group2}', 'claimed.bravo.example', 'tok_brv_444444444444444444444444', 'mail.claimed.bravo.example', 'Bravo', 'hello', true, 'verified', true, '2026-12-01T00:00:00Z');

				${fs.readFileSync(
					'supabase/migrations/20261208150000_atomic_group_email_sender_mutations.sql',
					'utf8'
				)}
				`
			);

			// 1. Privilege checks: anon and authenticated cannot invoke sender mutation RPCs
			for (const clientRole of ['anon', 'authenticated']) {
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select public.update_group_email_sending_domain('${group1}', '${dom2}', false, null, false, null, false, null, true, true);`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select public.delete_group_email_sending_domain('${group1}', '${dom3}');`
				);
				expectSqlFailure(
					testDbUrl,
					`set role ${clientRole}; select public.upsert_group_email_sending_domain('${group1}', null, 'four.alpha.example', 'tok_four', 'mail.four.alpha.example');`
				);
			}

			// 2. Concurrent default changes serialize per group without unique_violation and end with exactly one default
			const [updateRace1, updateRace2] = await Promise.all([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 select public.update_group_email_sending_domain(
					   p_group_id => '${group1}',
					   p_domain_id => '${dom2}',
					   p_set_is_default => true,
					   p_is_default => true
					 ) ->> 'status';
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 select public.update_group_email_sending_domain(
					   p_group_id => '${group1}',
					   p_domain_id => '${dom3}',
					   p_set_is_default => true,
					   p_is_default => true
					 ) ->> 'status';
					 commit;`
				)
			]);
			assert.equal(updateRace1.split('\n').filter(Boolean)[0], 'updated');
			assert.equal(updateRace2.split('\n').filter(Boolean)[0], 'updated');

			const defaultsAfterUpdateRace = runSync(
				testDbUrl,
				`select id from public.group_email_sending_domains where group_id = '${group1}' and is_default = true;`
			);
			assert.equal(
				defaultsAfterUpdateRace,
				dom3,
				'second serialized transaction should leave exactly dom3 as default'
			);

			// 3. Concurrent upsert (new default) vs update (switch default back to dom1) also serialize cleanly
			const [upsertRace, switchBackRace] = await Promise.all([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 select public.upsert_group_email_sending_domain(
					   p_group_id => '${group1}',
					   p_domain => 'four.alpha.example',
					   p_verification_token => 'tok_four_55555555555555555555555',
					   p_mail_from_subdomain => 'mail.four.alpha.example',
					   p_from_name => 'Alpha Four',
					   p_is_default => true
					 ) ->> 'status';
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 select public.update_group_email_sending_domain(
					   p_group_id => '${group1}',
					   p_domain_id => '${dom1}',
					   p_set_is_default => true,
					   p_is_default => true
					 ) ->> 'status';
					 commit;`
				)
			]);
			assert.equal(upsertRace.split('\n').filter(Boolean)[0], 'saved');
			assert.equal(switchBackRace.split('\n').filter(Boolean)[0], 'updated');
			assert.equal(
				runSync(
					testDbUrl,
					`select id from public.group_email_sending_domains where group_id = '${group1}' and is_default = true;`
				),
				dom1
			);

			// Clean up four.alpha.example so remaining assertions have a clean 3-sender fixture
			runSync(
				testDbUrl,
				`delete from public.group_email_sending_domains where domain = 'four.alpha.example';`
			);

			// 4. Update failure on the target write rolls back clearing of the old default (preserves prior state)
			runSync(
				testDbUrl,
				`
				create or replace function public.test_fail_update_dom2()
				returns trigger
				language plpgsql
				as $$
				begin
					if new.id = '${dom2}' then
						raise exception 'simulated second-write update failure';
					end if;
					return new;
				end;
				$$;

				create trigger trg_test_fail_update_dom2
					before update on public.group_email_sending_domains
					for each row
					execute function public.test_fail_update_dom2();
				`
			);

			expectSqlFailure(
				testDbUrl,
				`set role service_role;
				 select public.update_group_email_sending_domain(
				   p_group_id => '${group1}',
				   p_domain_id => '${dom2}',
				   p_set_from_name => true,
				   p_from_name => 'Should Roll Back',
				   p_set_is_default => true,
				   p_is_default => true
				 );`
			);

			assert.equal(
				runSync(
					testDbUrl,
					`select id || ':' || is_default || ':' || coalesce(from_name, '')
					 from public.group_email_sending_domains
					 where group_id = '${group1}'
					 order by id;`
				),
				[`${dom1}:true:Alpha One`, `${dom2}:false:Alpha Two`, `${dom3}:false:Alpha Three`].join(
					'\n'
				),
				'failed default update must preserve prior default and row fields'
			);

			runSync(
				testDbUrl,
				`drop trigger trg_test_fail_update_dom2 on public.group_email_sending_domains;
				 drop function public.test_fail_update_dom2();`
			);

			// 5. Upsert failure (cross-group duplicate domain) rolls back clearing of prior default
			expectSqlFailure(
				testDbUrl,
				`set role service_role;
				 select public.upsert_group_email_sending_domain(
				   p_group_id => '${group1}',
				   p_domain => 'CLAIMED.bravo.example',
				   p_verification_token => 'tok_dup_666666666666666666666666',
				   p_mail_from_subdomain => 'mail.claimed.bravo.example',
				   p_is_default => true
				 );`
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select id from public.group_email_sending_domains where group_id = '${group1}' and is_default = true;`
				),
				dom1,
				'failed upsert must preserve prior default'
			);

			// 6. Deletion failure rolls back atomically and preserves prior state
			runSync(
				testDbUrl,
				`
				create or replace function public.test_fail_delete_dom1()
				returns trigger
				language plpgsql
				as $$
				begin
					if old.id = '${dom1}' then
						raise exception 'simulated delete failure';
					end if;
					return old;
				end;
				$$;

				create trigger trg_test_fail_delete_dom1
					before delete on public.group_email_sending_domains
					for each row
					execute function public.test_fail_delete_dom1();
				`
			);

			expectSqlFailure(
				testDbUrl,
				`set role service_role;
				 select public.delete_group_email_sending_domain('${group1}', '${dom1}');`
			);

			assert.equal(
				runSync(
					testDbUrl,
					`select id || ':' || is_default
					 from public.group_email_sending_domains
					 where group_id = '${group1}'
					 order by id;`
				),
				[`${dom1}:true`, `${dom2}:false`, `${dom3}:false`].join('\n'),
				'failed delete must preserve prior rows and default'
			);

			runSync(
				testDbUrl,
				`drop trigger trg_test_fail_delete_dom1 on public.group_email_sending_domains;
				 drop function public.test_fail_delete_dom1();`
			);

			// 7. Fallback promotion failure after deletion rolls back the deletion itself and preserves prior state
			runSync(
				testDbUrl,
				`
				create or replace function public.test_fail_promote_dom2()
				returns trigger
				language plpgsql
				as $$
				begin
					if new.id = '${dom2}' and new.is_default = true then
						raise exception 'simulated fallback promotion failure';
					end if;
					return new;
				end;
				$$;

				create trigger trg_test_fail_promote_dom2
					before update on public.group_email_sending_domains
					for each row
					execute function public.test_fail_promote_dom2();
				`
			);

			expectSqlFailure(
				testDbUrl,
				`set role service_role;
				 select public.delete_group_email_sending_domain('${group1}', '${dom1}');`
			);

			assert.equal(
				runSync(
					testDbUrl,
					`select id || ':' || is_default
					 from public.group_email_sending_domains
					 where group_id = '${group1}'
					 order by id;`
				),
				[`${dom1}:true`, `${dom2}:false`, `${dom3}:false`].join('\n'),
				'fallback promotion failure must roll back the deletion and keep dom1 as default'
			);

			runSync(
				testDbUrl,
				`drop trigger trg_test_fail_promote_dom2 on public.group_email_sending_domains;
				 drop function public.test_fail_promote_dom2();`
			);

			// 8. Blocking active campaign returns in_use without mutating state; once unblocked, deletion atomically promotes verified fallback (dom2 over newer unverified dom3)
			runSync(
				testDbUrl,
				`insert into public.group_membership_emails (group_id, campaign_name, audience_filters, subject_template, body_template, status)
				 values ('${group1}', 'Active Send', jsonb_build_object('sender_domain_id', '${dom1}'), 'Subj', '<p>Body</p>', 'sending');`
			);

			const blockedRes = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${dom1}')::text;`
				)
			);
			assert.equal(blockedRes.status, 'in_use');
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*) from public.group_email_sending_domains where group_id = '${group1}';`
				),
				'3'
			);

			runSync(
				testDbUrl,
				`update public.group_membership_emails set status = 'sent' where group_id = '${group1}';`
			);

			const deletedRes = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${dom1}')::text;`
				)
			);
			assert.equal(deletedRes.status, 'deleted');
			assert.equal(deletedRes.id, dom1);
			assert.equal(deletedRes.promoted_default_id, dom2);

			assert.equal(
				runSync(
					testDbUrl,
					`select id || ':' || is_default
					 from public.group_email_sending_domains
					 where group_id = '${group1}'
					 order by id;`
				),
				[`${dom2}:true`, `${dom3}:false`].join('\n')
			);

			// 9. Concurrent scheduling vs deleting the same domain coordinate on the shared advisory lock
			const domSchedA = '20000000-0000-4000-8000-000000000211';
			const domSchedB = '20000000-0000-4000-8000-000000000212';
			const campSchedA = '30000000-0000-4000-8000-000000000311';
			const campSchedB = '30000000-0000-4000-8000-000000000312';
			runSync(
				testDbUrl,
				`insert into public.group_email_sending_domains (
					id, group_id, domain, verification_token, mail_from_subdomain, from_name, from_local_part,
					is_default, status, ses_verified_for_sending, updated_at
				) values
					('${domSchedA}', '${group1}', 'sched-a.alpha.example', 'tok_scha_11111111111111111111111', 'mail.sched-a.alpha.example', 'Sched A', 'hello', false, 'verified', true, '2026-12-06T00:00:00Z'),
					('${domSchedB}', '${group1}', 'sched-b.alpha.example', 'tok_schb_22222222222222222222222', 'mail.sched-b.alpha.example', 'Sched B', 'hello', false, 'verified', true, '2026-12-06T00:00:00Z');

				insert into public.group_membership_emails (
					id, group_id, campaign_name, audience_filters, subject_template, body_template, status
				) values
					('${campSchedA}', '${group1}', 'Race Schedule A', jsonb_build_object('sender_domain_id', '${domSchedA}'), 'Subj A', '<p>Body A</p>', 'draft'),
					('${campSchedB}', '${group1}', 'Race Schedule B', jsonb_build_object('sender_domain_id', '${domSchedB}'), 'Subj B', '<p>Body B</p>', 'draft');`
			);

			// 9a. Schedule acquires lock first -> delete waits, sees committed scheduled campaign, returns in_use
			const [schedFirstRes, deleteSecondRes] = await Promise.all([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 update public.group_membership_emails
					 set status = 'scheduled',
					     scheduled_at = timezone('utc', now()) + interval '1 hour',
					     updated_at = timezone('utc', now())
					 where id = '${campSchedA}'
					   and group_id = '${group1}'
					   and status = 'draft'
					 returning status;
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${domSchedA}') ->> 'status';
					 commit;`
				)
			]);
			assert.equal(schedFirstRes.split('\n').filter(Boolean)[0], 'scheduled');
			assert.equal(deleteSecondRes.split('\n').filter(Boolean)[0], 'in_use');
			assert.equal(
				runSync(
					testDbUrl,
					`select status from public.group_membership_emails where id = '${campSchedA}';`
				),
				'scheduled'
			);
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*) from public.group_email_sending_domains where id = '${domSchedA}';`
				),
				'1',
				'domain referenced by concurrently scheduled campaign must remain intact'
			);

			// 9b. Delete acquires lock first -> schedule waits, sees deleted domain, fails and keeps campaign in draft
			const [deleteFirstRes, schedSecondOutcome] = await Promise.allSettled([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${domSchedB}') ->> 'status';
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 update public.group_membership_emails
					 set status = 'scheduled',
					     scheduled_at = timezone('utc', now()) + interval '1 hour',
					     updated_at = timezone('utc', now())
					 where id = '${campSchedB}'
					   and group_id = '${group1}'
					   and status = 'draft'
					 returning status;
					 commit;`
				)
			]);
			assert.equal(deleteFirstRes.status, 'fulfilled');
			assert.equal(deleteFirstRes.value.split('\n').filter(Boolean)[0], 'deleted');
			assert.equal(
				schedSecondOutcome.status,
				'rejected',
				'scheduling must fail when the domain was deleted concurrently'
			);
			assert.match(schedSecondOutcome.reason.message, /Selected sender domain/);
			assert.equal(
				runSync(
					testDbUrl,
					`select status from public.group_membership_emails where id = '${campSchedB}';`
				),
				'draft',
				'campaign whose sender was deleted concurrently must remain draft'
			);

			// 10. Concurrent transition to sending vs deleting the same domain coordinate on the shared advisory lock
			const domSendA = '20000000-0000-4000-8000-000000000221';
			const domSendB = '20000000-0000-4000-8000-000000000222';
			const campSendA = '30000000-0000-4000-8000-000000000321';
			const campSendB = '30000000-0000-4000-8000-000000000322';
			runSync(
				testDbUrl,
				`insert into public.group_email_sending_domains (
					id, group_id, domain, verification_token, mail_from_subdomain, from_name, from_local_part,
					is_default, status, ses_verified_for_sending, updated_at
				) values
					('${domSendA}', '${group1}', 'send-a.alpha.example', 'tok_snda_11111111111111111111111', 'mail.send-a.alpha.example', 'Send A', 'hello', false, 'verified', true, '2026-12-06T00:00:00Z'),
					('${domSendB}', '${group1}', 'send-b.alpha.example', 'tok_sndb_22222222222222222222222', 'mail.send-b.alpha.example', 'Send B', 'hello', false, 'verified', true, '2026-12-06T00:00:00Z');

				insert into public.group_membership_emails (
					id, group_id, campaign_name, audience_filters, subject_template, body_template, status
				) values
					('${campSendA}', '${group1}', 'Race Send A', jsonb_build_object('sender_domain_id', '${domSendA}'), 'Subj A', '<p>Body A</p>', 'draft'),
					('${campSendB}', '${group1}', 'Race Send B', jsonb_build_object('sender_domain_id', '${domSendB}'), 'Subj B', '<p>Body B</p>', 'draft');`
			);

			// 10a. Transition to sending acquires lock first -> delete waits and returns in_use
			const [sendFirstRes, deleteAfterSendRes] = await Promise.all([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 update public.group_membership_emails
					 set status = 'sending',
					     updated_at = timezone('utc', now())
					 where id = '${campSendA}'
					   and group_id = '${group1}'
					   and status = 'draft'
					 returning status;
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${domSendA}') ->> 'status';
					 commit;`
				)
			]);
			assert.equal(sendFirstRes.split('\n').filter(Boolean)[0], 'sending');
			assert.equal(deleteAfterSendRes.split('\n').filter(Boolean)[0], 'in_use');
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*) from public.group_email_sending_domains where id = '${domSendA}';`
				),
				'1'
			);

			// 10b. Delete acquires lock first -> transition to sending waits, fails, and keeps campaign in draft
			const [deleteBeforeSendRes, sendSecondOutcome] = await Promise.allSettled([
				runConcurrentSql(
					testDbUrl,
					`begin;
					 set local role service_role;
					 select public.delete_group_email_sending_domain('${group1}', '${domSendB}') ->> 'status';
					 select pg_sleep(0.25);
					 commit;`
				),
				runConcurrentSql(
					testDbUrl,
					`select pg_sleep(0.05);
					 begin;
					 set local role service_role;
					 update public.group_membership_emails
					 set status = 'sending',
					     updated_at = timezone('utc', now())
					 where id = '${campSendB}'
					   and group_id = '${group1}'
					   and status = 'draft'
					 returning status;
					 commit;`
				)
			]);
			assert.equal(deleteBeforeSendRes.status, 'fulfilled');
			assert.equal(deleteBeforeSendRes.value.split('\n').filter(Boolean)[0], 'deleted');
			assert.equal(
				sendSecondOutcome.status,
				'rejected',
				'transition to sending must fail when the domain was deleted concurrently'
			);
			assert.match(sendSecondOutcome.reason.message, /Selected sender domain/);
			assert.equal(
				runSync(
					testDbUrl,
					`select status from public.group_membership_emails where id = '${campSendB}';`
				),
				'draft'
			);

			// 11. Invariant: every active ('scheduled' or 'sending') campaign retains a valid verified sender
			assert.equal(
				runSync(
					testDbUrl,
					`select count(*)
					 from public.group_membership_emails e
					 where e.group_id = '${group1}'
					   and e.status in ('scheduled', 'sending')
					   and coalesce(e.audience_filters ->> 'source', '') <> 'group_update'
					   and not exists (
					     select 1
					     from public.group_email_sending_domains d
					     where d.group_id = e.group_id
					       and d.id::text = lower(btrim(coalesce(e.audience_filters ->> 'sender_domain_id', '')))
					       and d.ses_verified_for_sending = true
					   );`
				),
				'0',
				'every active campaign must retain a valid verified sender'
			);
		} finally {
			runSync(databaseUrl, `drop database if exists ${dbName} with (force);`);
		}
	}
);

test('updateGroupEmailSendingDomain and deleteGroupEmailSendingDomain execute end-to-end against local Supabase RPCs', async (t) => {
	const status = resolveLocalSupabaseApiStatus(t, { requireAnonKey: false });
	if (!status) return;

	const serviceSupabase = createClient(status.apiUrl, status.serviceRoleKey, {
		auth: { persistSession: false, autoRefreshToken: false }
	});
	const domainsMod = await import('./groupEmailDomains.js');

	const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
	const slug = `sender-atomic-e2e-${suffix}`;
	const { data: group, error: groupError } = await serviceSupabase
		.from('groups')
		.insert({
			name: `Sender Atomic E2E ${suffix}`,
			slug,
			microsite_slug: slug,
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			is_published: true
		})
		.select('id,slug,name')
		.single();
	assert.equal(groupError, null);
	assert.ok(group?.id);

	const requireManager = async () => ({
		ok: /** @type {const} */ (true),
		group,
		userId: '00000000-0000-4000-8000-000000000001',
		supabase: serviceSupabase,
		serviceSupabase
	});

	try {
		const { data: seeded, error: seedError } = await serviceSupabase
			.from('group_email_sending_domains')
			.insert([
				{
					group_id: group.id,
					domain: `one-${suffix}.example`,
					mail_from_subdomain: `mail.one-${suffix}.example`,
					from_name: 'One',
					from_local_part: 'hello',
					is_default: true,
					status: 'verified',
					ses_verified_for_sending: true
				},
				{
					group_id: group.id,
					domain: `two-${suffix}.example`,
					mail_from_subdomain: `mail.two-${suffix}.example`,
					from_name: 'Two',
					from_local_part: 'rides',
					is_default: false,
					status: 'verified',
					ses_verified_for_sending: true
				}
			])
			.select('*');
		assert.equal(seedError, null);
		assert.equal(seeded?.length, 2);

		const first = seeded.find((r) => r.domain === `one-${suffix}.example`);
		const second = seeded.find((r) => r.domain === `two-${suffix}.example`);
		assert.ok(first && second);

		// Concurrent default switches through the JS helper hit the serialized RPC
		const [res1, res2] = await Promise.all([
			domainsMod.updateGroupEmailSendingDomain({
				groupSlug: slug,
				domainId: second.id,
				payload: { is_default: true, from_name: 'Two Updated' },
				deps: { requireManager }
			}),
			domainsMod.updateGroupEmailSendingDomain({
				groupSlug: slug,
				domainId: first.id,
				payload: { is_default: true, from_name: 'One Updated' },
				deps: { requireManager }
			})
		]);
		assert.equal(res1.ok, true);
		assert.equal(res2.ok, true);

		const { data: afterSwitch, error: listError } = await serviceSupabase
			.from('group_email_sending_domains')
			.select('id,is_default')
			.eq('group_id', group.id);
		assert.equal(listError, null);
		assert.equal(
			(afterSwitch || []).filter((r) => r.is_default === true).length,
			1,
			'exactly one default sender must remain after concurrent updates'
		);

		const currentDefault = (afterSwitch || []).find((r) => r.is_default === true);
		assert.ok(currentDefault);
		const otherSender = (afterSwitch || []).find((r) => r.id !== currentDefault.id);
		assert.ok(otherSender);

		const deleteRes = await domainsMod.deleteGroupEmailSendingDomain({
			groupSlug: slug,
			domainId: currentDefault.id,
			deps: { requireManager }
		});
		assert.equal(deleteRes.ok, true);
		if (!deleteRes.ok || !('data' in deleteRes) || !deleteRes.data) {
			assert.fail('Expected deleteGroupEmailSendingDomain to return data');
		}
		assert.equal(deleteRes.data.deleted, true);
		assert.equal(deleteRes.data.promoted_default_id, otherSender.id);

		// Concurrent schedule vs delete on the remaining verified sender always preserves the active-sender invariant
		const { data: subscriber, error: subError } = await serviceSupabase
			.from('group_email_subscribers')
			.insert({
				group_id: group.id,
				email: `rider-${suffix}@example.org`,
				status: 'subscribed'
			})
			.select('id')
			.single();
		assert.equal(subError, null);
		assert.ok(subscriber?.id);

		const { data: raceCampaign, error: campError } = await serviceSupabase
			.from('group_membership_emails')
			.insert({
				group_id: group.id,
				campaign_name: 'Concurrent Schedule vs Delete',
				subject_template: 'Ride Notice',
				body_template: '<p>See you Saturday</p>',
				status: 'draft',
				audience_filters: {
					subscribers: true,
					sender_domain_id: otherSender.id
				}
			})
			.select('id')
			.single();
		assert.equal(campError, null);
		assert.ok(raceCampaign?.id);

		const futureIso = new Date(Date.now() + 600_000).toISOString();
		const [schedRaceRes, deleteRaceRes] = await Promise.all([
			serviceSupabase
				.from('group_membership_emails')
				.update({
					status: 'scheduled',
					scheduled_at: futureIso,
					updated_at: new Date().toISOString()
				})
				.eq('id', raceCampaign.id)
				.eq('group_id', group.id)
				.eq('status', 'draft')
				.select('*')
				.maybeSingle(),
			domainsMod.deleteGroupEmailSendingDomain({
				groupSlug: slug,
				domainId: otherSender.id,
				deps: { requireManager }
			})
		]);

		const schedSucceeded = !schedRaceRes.error && Boolean(schedRaceRes.data?.id);
		assert.notEqual(
			schedSucceeded && deleteRaceRes.ok,
			true,
			'concurrent schedule and delete on the same sender must never both succeed'
		);

		const [{ data: finalCamp }, { data: finalDomain }] = await Promise.all([
			serviceSupabase
				.from('group_membership_emails')
				.select('status')
				.eq('id', raceCampaign.id)
				.single(),
			serviceSupabase
				.from('group_email_sending_domains')
				.select('id,ses_verified_for_sending')
				.eq('id', otherSender.id)
				.maybeSingle()
		]);

		if (schedSucceeded) {
			assert.equal(deleteRaceRes.ok, false);
			assert.equal(deleteRaceRes.status, 409);
			assert.equal(finalCamp?.status, 'scheduled');
			assert.equal(finalDomain?.id, otherSender.id);
			assert.equal(finalDomain?.ses_verified_for_sending, true);
		} else {
			assert.ok(schedRaceRes.error, 'schedule must fail with DB error when sender was deleted');
			assert.equal(deleteRaceRes.ok, true);
			assert.equal(finalCamp?.status, 'draft');
			assert.equal(finalDomain, null);
		}
	} finally {
		await serviceSupabase.from('groups').delete().eq('id', group.id);
	}
});
