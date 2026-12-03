import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$env/dynamic/private' ||
			specifier === '$env/static/private' ||
			specifier === '$app/env/private'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = { EMAIL_API_SECRET: "test-pg-email-secret" }; export const EMAIL_API_SECRET = "test-pg-email-secret"; export const SUPABASE_SERVICE_ROLE_KEY = "test-pg-service-role";'
			};
		}
		if (
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public' ||
			specifier === '$app/env/public'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_TURNSTILE_SITE_KEY = "";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const basePath = path.resolve(repoRoot, 'src/lib', specifier.slice(5));
			const candidate = fs.existsSync(`${basePath}.js`) ? `${basePath}.js` : `${basePath}.ts`;
			return nextResolve(pathToFileURL(candidate).href, context);
		}
		if (
			specifier.startsWith('.') &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file://') &&
			!context.parentURL.includes('/node_modules/')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			const basePath = path.resolve(parentDir, specifier);
			if (fs.existsSync(`${basePath}.js`)) {
				return nextResolve(pathToFileURL(`${basePath}.js`).href, context);
			}
			if (fs.existsSync(`${basePath}.ts`)) {
				return nextResolve(pathToFileURL(`${basePath}.ts`).href, context);
			}
		}
		return nextResolve(specifier, context);
	}
});

const {
	STRIPE_REFUND_IDEMPOTENCY_SAFE_WINDOW_MS,
	reconcileMerchRefundByPaymentIntentId,
	reconcileMerchStripeRefundEvent,
	refundMerchOrder
} = await import('./merch.js');

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'merch refund PostgreSQL 17 RPCs, ACLs, monotonic trigger, pending-to-webhook reconciliation, >24h key expiry recovery, and crash-safe email coordination',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `merch_refund_claim_test_${process.pid}`;

		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const runSync = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const runAsync = async (connection, sql) => {
			const { stdout } = await execFileAsync(
				'psql',
				[connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q', '-c', sql],
				{
					encoding: 'utf8',
					maxBuffer: 1024 * 1024
				}
			);
			return stdout.trim();
		};

		runSync(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		runSync(databaseUrl, `drop database if exists ${dbName};`);
		runSync(databaseUrl, `create database ${dbName};`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		const storeId = '00000000-0000-0000-0000-000000000101';
		const orderTimeoutId = '00000000-0000-0000-0000-000000000201';
		const orderOverRaceId = '00000000-0000-0000-0000-000000000202';
		const orderSplitRaceId = '00000000-0000-0000-0000-000000000203';
		const orderKeylessRaceId = '00000000-0000-0000-0000-000000000204';
		const orderE2eId = '00000000-0000-0000-0000-000000000205';
		const orderWebhookId = '00000000-0000-0000-0000-000000000206';
		const orderExpiryId = '00000000-0000-0000-0000-000000000207';
		const orderEmailCrashId = '00000000-0000-0000-0000-000000000208';

		try {
			runSync(
				testDbUrl,
				`
				create schema if not exists auth;
				create schema if not exists extensions;
				create extension if not exists "pgcrypto" with schema extensions;
				create or replace function extensions.uuid_generate_v4() returns uuid language sql as $$
					select gen_random_uuid();
				$$;
				create table auth.users (id uuid primary key);
				grant usage on schema public, auth, extensions to anon, authenticated, service_role;

				create table public.merch_stores (
					id uuid primary key default gen_random_uuid(),
					slug text not null unique
				);

				create table public.merch_fulfillment_methods (
					id uuid primary key default gen_random_uuid(),
					store_id uuid not null references public.merch_stores(id) on delete cascade
				);

				create table public.merch_products (
					id uuid primary key default gen_random_uuid(),
					store_id uuid not null references public.merch_stores(id) on delete cascade,
					name text not null default 'Test Item'
				);

				create table public.merch_product_variants (
					id uuid primary key default gen_random_uuid(),
					product_id uuid not null references public.merch_products(id) on delete cascade,
					name text not null default 'Standard'
				);

				create table public.merch_orders (
					id uuid primary key default gen_random_uuid(),
					order_number text not null unique,
					store_id uuid not null references public.merch_stores(id) on delete restrict,
					customer_user_id uuid,
					customer_email text not null,
					customer_name text,
					customer_phone text,
					fulfillment_method_id uuid references public.merch_fulfillment_methods(id) on delete set null,
					fulfillment_snapshot jsonb not null default '{}'::jsonb,
					shipping_address jsonb not null default '{}'::jsonb,
					notes text,
					donation_cents integer not null default 0 check (donation_cents >= 0),
					subtotal_cents integer not null default 0 check (subtotal_cents >= 0),
					tax_cents integer not null default 0 check (tax_cents >= 0),
					fulfillment_fee_cents integer not null default 0 check (fulfillment_fee_cents >= 0),
					manual_shipping_method_id uuid references public.merch_fulfillment_methods(id) on delete set null,
					manual_shipping_snapshot jsonb not null default '{}'::jsonb,
					manual_shipping_fee_cents integer not null default 0 check (manual_shipping_fee_cents >= 0),
					printful_shipping_option_id text,
					printful_shipping_snapshot jsonb not null default '{}'::jsonb,
					printful_shipping_fee_cents integer not null default 0 check (printful_shipping_fee_cents >= 0),
					shipping_breakdown jsonb not null default '{}'::jsonb,
					total_cents integer not null default 0 check (total_cents >= 0),
					currency text not null default 'usd',
					status text not null default 'paid' check (
						status in ('pending', 'paid', 'processing', 'fulfilled', 'canceled', 'refunded', 'failed')
					),
					payment_status text not null default 'paid' check (
						payment_status in ('unpaid', 'paid', 'refunded', 'failed')
					),
					fulfillment_status text not null default 'not_started',
					email_customer_sent_at timestamptz,
					email_admin_sent_at timestamptz,
					paid_at timestamptz,
					stripe_checkout_session_id text,
					stripe_payment_intent_id text,
					stripe_connected_account_id text,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now())
				);

				create table public.merch_order_items (
					id uuid primary key default gen_random_uuid(),
					order_id uuid not null references public.merch_orders(id) on delete cascade,
					product_id uuid references public.merch_products(id) on delete set null,
					variant_id uuid references public.merch_product_variants(id) on delete set null,
					product_name text not null,
					variant_name text not null,
					sku text,
					quantity integer not null check (quantity > 0),
					unit_price_cents integer not null check (unit_price_cents >= 0),
					line_total_cents integer not null check (line_total_cents >= 0),
					partner_provider text not null default 'manual',
					partner_variant_ref text,
					option_values jsonb not null default '{}'::jsonb,
					created_at timestamptz not null default timezone('utc', now())
				);

				create table public.merch_dispatch_jobs (
					id uuid primary key default gen_random_uuid(),
					order_id uuid not null references public.merch_orders(id) on delete cascade,
					order_item_id uuid not null references public.merch_order_items(id) on delete cascade,
					partner_provider text not null default 'manual',
					status text not null default 'queued',
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now()),
					unique (order_item_id, partner_provider)
				);

				create table public.merch_refunds (
					id uuid primary key default gen_random_uuid(),
					order_id uuid not null references public.merch_orders(id) on delete cascade,
					stripe_refund_id text unique,
					amount_cents integer not null check (amount_cents > 0),
					reason text,
					status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
					created_by_user_id uuid references auth.users(id) on delete set null,
					created_at timestamptz not null default timezone('utc', now())
				);

				alter table public.merch_orders enable row level security;
				alter table public.merch_order_items enable row level security;
				alter table public.merch_dispatch_jobs enable row level security;
				alter table public.merch_refunds enable row level security;
				grant select, insert, update, delete on public.merch_orders, public.merch_order_items, public.merch_dispatch_jobs, public.merch_refunds to service_role;

				${fs.readFileSync('supabase/migrations/20261202235000_harden_merch_checkout_and_reconciliation.sql', 'utf8')}
				`
			);

			// 0. Before 20261202235100_durable_merch_refund_claims.sql is applied, refundMerchOrder fails closed with HTTP 503
			await assert.rejects(
				async () =>
					refundMerchOrder({
						orderId: orderTimeoutId,
						supabase: {
							async rpc(/** @type {string} */ fnName) {
								try {
									await runAsync(
										testDbUrl,
										`set role service_role; select public.${fnName}('${orderTimeoutId}'::uuid, 1000, 'duplicate', '1000:duplicate', 'pre-mig');`
									);
									return { data: null, error: null };
								} catch (err) {
									return {
										data: null,
										error: {
											code: '42883',
											message: String(/** @type {any} */ (err)?.stderr || 'function does not exist')
										}
									};
								}
							}
						}
					}),
				(/** @type {any} */ err) =>
					err?.status === 503 && err?.code === 'MERCH_REFUND_COORDINATION_UNAVAILABLE'
			);

			runSync(
				testDbUrl,
				`
				${fs.readFileSync('supabase/migrations/20261202235100_durable_merch_refund_claims.sql', 'utf8')}

				insert into public.merch_stores (id, slug) values ('${storeId}', 'main');
				insert into public.merch_orders (
					id, order_number, store_id, customer_email, total_cents, status, payment_status, checkout_state,
					paid_at, stripe_payment_intent_id, stripe_connected_account_id
				) values
					('${orderTimeoutId}', 'M-DB-201', '${storeId}', 'rider1@example.org', 3200, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_201', 'acct_main'),
					('${orderOverRaceId}', 'M-DB-202', '${storeId}', 'rider2@example.org', 3200, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_202', 'acct_main'),
					('${orderSplitRaceId}', 'M-DB-203', '${storeId}', 'rider3@example.org', 3200, 'fulfilled', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_203', 'acct_main'),
					('${orderKeylessRaceId}', 'M-DB-204', '${storeId}', 'rider4@example.org', 3200, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_204', 'acct_main'),
					('${orderE2eId}', 'M-DB-205', '${storeId}', 'rider5@example.org', 3000, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_205', 'acct_main'),
					('${orderWebhookId}', 'M-DB-206', '${storeId}', 'rider6@example.org', 3200, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_206', 'acct_main'),
					('${orderExpiryId}', 'M-DB-207', '${storeId}', 'rider7@example.org', 2400, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_207', 'acct_main'),
					('${orderEmailCrashId}', 'M-DB-208', '${storeId}', 'rider8@example.org', 1800, 'paid', 'paid', 'paid', '2026-11-29T01:00:00Z', 'pi_db_208', 'acct_main');
				`
			);

			// 1. Verify pg_proc ACLs, SECURITY DEFINER, and table privileges across all 8 functions and email_delivery_idempotency
			runSync(
				testDbUrl,
				`
				do $$
				declare
					fn_sig text;
					fn_oid regprocedure;
					has_public_exec boolean;
					fn_list text[] := array[
						'public.guard_merch_orders_monotonic_state()',
						'public.claim_merch_order_refund(uuid,integer,text,text,text,uuid,integer,timestamptz)',
						'public.mark_merch_refund_stripe_requested(uuid,uuid,timestamptz)',
						'public.finalize_merch_order_refund(uuid,uuid,text,integer,text,text,timestamptz)',
						'public.release_merch_order_refund_claim(uuid,uuid,text,text,timestamptz)',
						'public.reconcile_merch_stripe_refund(text,text,uuid,uuid,text,text,integer,text,text,text,timestamptz)',
						'public.claim_merch_refund_email(uuid,uuid,integer,timestamptz)',
						'public.complete_merch_refund_email(uuid,uuid,text,text,text,timestamptz)'
					];
				begin
					foreach fn_sig in array fn_list loop
						fn_oid := fn_sig::regprocedure;
						select exists (
							select 1
							from pg_proc proc,
								aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
							where proc.oid = fn_oid
								and acl.grantee = 0
								and acl.privilege_type = 'EXECUTE'
						) into has_public_exec;

						if has_public_exec then
							raise exception 'PUBLIC retains EXECUTE on %', fn_sig;
						end if;
						if has_function_privilege('anon', fn_oid, 'EXECUTE') then
							raise exception 'anon retains EXECUTE on %', fn_sig;
						end if;
						if has_function_privilege('authenticated', fn_oid, 'EXECUTE') then
							raise exception 'authenticated retains EXECUTE on %', fn_sig;
						end if;
						if not has_function_privilege('service_role', fn_oid, 'EXECUTE') then
							raise exception 'service_role lacks EXECUTE on %', fn_sig;
						end if;
					end loop;

					if has_table_privilege('anon', 'public.email_delivery_idempotency', 'SELECT')
						or has_table_privilege('authenticated', 'public.email_delivery_idempotency', 'SELECT') then
						raise exception 'anon/authenticated should not have SELECT on email_delivery_idempotency';
					end if;
					if not has_table_privilege('service_role', 'public.email_delivery_idempotency', 'INSERT') then
						raise exception 'service_role lacks INSERT on email_delivery_idempotency';
					end if;
				end $$;
				`
			);

			for (const role of ['anon', 'authenticated']) {
				assert.throws(
					() =>
						runSync(
							testDbUrl,
							`set role ${role}; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1000, 'duplicate', '1000:duplicate', 'k-denied');`
						),
					/permission denied for function claim_merch_order_refund/
				);
			}

			// 2. Timeout -> release -> reclaim -> finalize -> replay & parameter mismatch check
			const claim1 = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
				)
			);
			assert.equal(claim1.action, 'claimed');
			assert.equal(claim1.refund.amount_cents, 1200);
			assert.equal(claim1.refund.idempotency_key, 'idem-1');

			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
					),
				/already in progress/
			);

			runSync(
				testDbUrl,
				`set role service_role; select public.release_merch_order_refund_claim('${claim1.refund.id}'::uuid, '${orderTimeoutId}'::uuid, 're_db_1', 'Statement timeout');`
			);

			const reclaimed = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
				)
			);
			assert.equal(reclaimed.action, 'reclaimed');
			assert.equal(reclaimed.refund.id, claim1.refund.id);
			assert.equal(reclaimed.refund.stripe_refund_id, 're_db_1');

			const finalized1 = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.finalize_merch_order_refund('${claim1.refund.id}'::uuid, '${orderTimeoutId}'::uuid, 're_db_1', 1200, 'succeeded');`
				)
			);
			assert.equal(finalized1.fully_refunded, false);
			assert.equal(finalized1.order.payment_status, 'paid');

			const replayed1 = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
				)
			);
			assert.equal(replayed1.action, 'replayed');
			assert.equal(replayed1.refund.stripe_refund_id, 're_db_1');

			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1500, 'requested_by_customer', '1500:requested_by_customer', 'idem-1');`
					),
				/different refund parameters/
			);

			// 3. True parallel psql connections: concurrent over-limit partial refunds ($20 + $20 on $32 order)
			const overRace = await Promise.allSettled([
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderOverRaceId}'::uuid, 2000, 'duplicate', '2000:duplicate', 'over-1');`
				),
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderOverRaceId}'::uuid, 2000, 'duplicate', '2000:duplicate', 'over-2');`
				)
			]);
			assert.equal(overRace.filter((r) => r.status === 'fulfilled').length, 1);
			assert.equal(overRace.filter((r) => r.status === 'rejected').length, 1);
			assert.match(
				String(/** @type {any} */ (overRace.find((r) => r.status === 'rejected'))?.reason?.stderr),
				/exceeds remaining refundable balance \(\$12\.00\)/
			);

			// 4. True parallel psql connections: concurrent keyless partial refunds ($10 + $10) -> 1 winner, 1 blocked
			const keylessRace = await Promise.allSettled([
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderKeylessRaceId}'::uuid, 1000, 'duplicate', '1000:duplicate', null);`
				),
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderKeylessRaceId}'::uuid, 1000, 'duplicate', '1000:duplicate', null);`
				)
			]);
			assert.equal(keylessRace.filter((r) => r.status === 'fulfilled').length, 1);
			assert.equal(keylessRace.filter((r) => r.status === 'rejected').length, 1);

			// 5. True parallel psql connections: concurrent valid split partial refunds ($20 + $12 = $32) + monotonic order trigger check
			const [splitClaimRawA, splitClaimRawB] = await Promise.all([
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderSplitRaceId}'::uuid, 2000, null, '2000:', 'split-a');`
				),
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderSplitRaceId}'::uuid, 1200, null, '1200:', 'split-b');`
				)
			]);
			const splitClaimA = JSON.parse(splitClaimRawA.split('\n').pop() || '{}');
			const splitClaimB = JSON.parse(splitClaimRawB.split('\n').pop() || '{}');

			await Promise.all([
				runAsync(
					testDbUrl,
					`set role service_role; select public.finalize_merch_order_refund('${splitClaimA.refund.id}'::uuid, '${orderSplitRaceId}'::uuid, 're_split_a', 2000, 'succeeded');`
				),
				runAsync(
					testDbUrl,
					`set role service_role; select public.finalize_merch_order_refund('${splitClaimB.refund.id}'::uuid, '${orderSplitRaceId}'::uuid, 're_split_b', 1200, 'succeeded');`
				)
			]);

			// Direct SQL payment replay attempting to overwrite `refunded` with `paid` is blocked by `guard_merch_orders_monotonic_state` trigger!
			const afterPaymentReplay = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					update public.merch_orders
					set status = 'paid', payment_status = 'paid', paid_at = '2026-12-01T12:00:00Z'
					where id = '${orderSplitRaceId}'::uuid
					returning to_jsonb(merch_orders.*);`
				)
			);
			assert.equal(afterPaymentReplay.status, 'refunded');
			assert.equal(afterPaymentReplay.payment_status, 'refunded');
			assert.equal(afterPaymentReplay.paid_at.startsWith('2026-11-29T01:00:00'), true);

			// 6. PostgreSQL 17 RPC adapter for end-to-end JS -> PostgreSQL workflow tests
			/** @param {any} value */
			const sqlLiteral = (value) => {
				if (value === null || value === undefined) return 'null';
				if (typeof value === 'number') return String(value);
				if (typeof value === 'boolean') return value ? 'true' : 'false';
				return `'${String(value).replace(/'/g, "''")}'`;
			};

			let failNextFinalizeRpc = false;
			let failNextCompleteEmailRpc = false;
			const pgSupabase = {
				async rpc(/** @type {string} */ fnName, /** @type {Record<string, any>} */ params) {
					if (fnName === 'finalize_merch_order_refund' && failNextFinalizeRpc) {
						failNextFinalizeRpc = false;
						return {
							data: null,
							error: { message: 'canceling statement due to statement timeout' }
						};
					}
					if (fnName === 'complete_merch_refund_email' && failNextCompleteEmailRpc) {
						failNextCompleteEmailRpc = false;
						return {
							data: null,
							error: { message: 'connection terminated before email persistence' }
						};
					}

					let callSql = '';
					if (fnName === 'claim_merch_order_refund') {
						callSql = `set role service_role; select public.claim_merch_order_refund(
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_requested_amount_cents)}::integer,
							${sqlLiteral(params.p_reason)}::text,
							${sqlLiteral(params.p_request_fingerprint)}::text,
							${sqlLiteral(params.p_idempotency_key)}::text,
							${sqlLiteral(params.p_created_by_user_id)}::uuid,
							${sqlLiteral(params.p_claim_ttl_seconds)}::integer,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'mark_merch_refund_stripe_requested') {
						callSql = `set role service_role; select public.mark_merch_refund_stripe_requested(
							${sqlLiteral(params.p_refund_id)}::uuid,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'finalize_merch_order_refund') {
						callSql = `set role service_role; select public.finalize_merch_order_refund(
							${sqlLiteral(params.p_refund_id)}::uuid,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_stripe_refund_id)}::text,
							${sqlLiteral(params.p_amount_cents)}::integer,
							${sqlLiteral(params.p_status)}::text,
							${sqlLiteral(params.p_error_message)}::text,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'release_merch_order_refund_claim') {
						callSql = `set role service_role; select public.release_merch_order_refund_claim(
							${sqlLiteral(params.p_refund_id)}::uuid,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_stripe_refund_id)}::text,
							${sqlLiteral(params.p_error_message)}::text,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'reconcile_merch_stripe_refund') {
						callSql = `set role service_role; select public.reconcile_merch_stripe_refund(
							${sqlLiteral(params.p_payment_intent_id)}::text,
							${sqlLiteral(params.p_stripe_refund_id)}::text,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_merch_refund_id)}::uuid,
							${sqlLiteral(params.p_idempotency_key)}::text,
							${sqlLiteral(params.p_connected_account_id)}::text,
							${sqlLiteral(params.p_amount_cents)}::integer,
							${sqlLiteral(params.p_reason)}::text,
							${sqlLiteral(params.p_status)}::text,
							${sqlLiteral(params.p_error_message)}::text,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'claim_merch_refund_email') {
						callSql = `set role service_role; select public.claim_merch_refund_email(
							${sqlLiteral(params.p_refund_id)}::uuid,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_claim_ttl_seconds)}::integer,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else if (fnName === 'complete_merch_refund_email') {
						callSql = `set role service_role; select public.complete_merch_refund_email(
							${sqlLiteral(params.p_refund_id)}::uuid,
							${sqlLiteral(params.p_order_id)}::uuid,
							${sqlLiteral(params.p_status)}::text,
							${sqlLiteral(params.p_message_id)}::text,
							${sqlLiteral(params.p_error_message)}::text,
							${sqlLiteral(params.p_now)}::timestamptz
						);`;
					} else {
						throw new Error(`Unexpected RPC: ${fnName}`);
					}
					try {
						const raw = await runAsync(testDbUrl, callSql);
						const line = raw.split('\n').pop() || 'null';
						return { data: JSON.parse(line), error: null };
					} catch (err) {
						const stderr = String(
							/** @type {any} */ (err)?.stderr || /** @type {any} */ (err)?.message || ''
						);
						const cleaned = stderr.replace(/^ERROR:\s*/m, '').trim();
						return { data: null, error: { message: cleaned || 'RPC failed' } };
					}
				}
			};

			/** @type {Map<string, { id: string, payment_intent: string, amount: number, status: string, metadata: any }>} */
			const stripeByIdem = new Map();
			/** @type {Map<string, { id: string, payment_intent: string, amount: number, status: string, metadata: any }>} */
			const stripeById = new Map();
			let dropStripeOnce = true;
			let retrieveCount = 0;

			const stripeClient = {
				refunds: {
					async create(/** @type {any} */ payload, /** @type {any} */ options) {
						const prior = stripeByIdem.get(options.idempotencyKey);
						if (prior) return prior;
						const created = {
							id: `re_pg_${stripeById.size + 1}`,
							payment_intent: payload.payment_intent,
							amount: payload.amount,
							status: payload.payment_intent === 'pi_db_206' ? 'pending' : 'succeeded',
							metadata: payload.metadata
						};
						stripeByIdem.set(options.idempotencyKey, created);
						stripeById.set(created.id, created);
						if (dropStripeOnce) {
							dropStripeOnce = false;
							throw new Error('Stripe network socket hang up');
						}
						return created;
					},
					async retrieve(/** @type {string} */ refundId) {
						retrieveCount += 1;
						const found = stripeById.get(refundId);
						if (!found) throw new Error('Stripe refund not found');
						return found;
					},
					async list(/** @type {any} */ params) {
						return {
							data: [...stripeById.values()].filter(
								(r) => r.payment_intent === params.payment_intent
							),
							has_more: false
						};
					}
				}
			};

			// 6A. Same-key timeout + retrieve recovery in PostgreSQL 17
			await assert.rejects(
				async () =>
					refundMerchOrder({
						orderId: orderE2eId,
						amountDollars: '10.00',
						reason: 'requested_by_customer',
						idempotencyKey: 'pg-e2e-1',
						supabase: pgSupabase,
						stripeClient
					}),
				/Stripe network socket hang up/
			);
			assert.equal(stripeById.size, 1);

			const pgRecovered1 = await refundMerchOrder({
				orderId: orderE2eId,
				amountDollars: '10.00',
				reason: 'requested_by_customer',
				idempotencyKey: 'pg-e2e-1',
				supabase: pgSupabase,
				stripeClient
			});
			assert.equal(stripeById.size, 1);
			assert.equal(pgRecovered1.refundId, 're_pg_1');
			assert.equal(pgRecovered1.fullyRefunded, false);

			failNextFinalizeRpc = true;
			await assert.rejects(
				async () =>
					refundMerchOrder({
						orderId: orderE2eId,
						amountDollars: '20.00',
						reason: 'duplicate',
						idempotencyKey: 'pg-e2e-2',
						supabase: pgSupabase,
						stripeClient
					}),
				/statement timeout/
			);
			assert.equal(stripeById.size, 2);

			const pgRecovered2 = await refundMerchOrder({
				orderId: orderE2eId,
				amountDollars: '20.00',
				reason: 'duplicate',
				idempotencyKey: 'pg-e2e-2',
				supabase: pgSupabase,
				stripeClient
			});
			assert.equal(stripeById.size, 2);
			assert.equal(retrieveCount, 1);
			assert.equal(pgRecovered2.refundId, 're_pg_2');
			assert.equal(pgRecovered2.fullyRefunded, true);

			// 6B. Pending refund in PostgreSQL 17 (`completed_at = null`) + out-of-order webhook reconciliation
			const pendingPg = await refundMerchOrder({
				orderId: orderWebhookId,
				idempotencyKey: 'pg-pending-206',
				supabase: pgSupabase,
				stripeClient
			});
			assert.equal(pendingPg.pending, true);
			assert.equal(pendingPg.fullyRefunded, false);
			const dbPendingCheck = JSON.parse(
				runSync(
					testDbUrl,
					`select jsonb_build_object(
						'completed_at', r.completed_at,
						'refund_status', r.status,
						'order_status', o.status
					) from public.merch_refunds r join public.merch_orders o on o.id = r.order_id where o.id = '${orderWebhookId}'::uuid;`
				)
			);
			assert.equal(dbPendingCheck.completed_at, null);
			assert.equal(dbPendingCheck.refund_status, 'pending');
			assert.equal(dbPendingCheck.order_status, 'paid');

			// Reconcile `succeeded` webhook followed by out-of-order late `pending` webhook
			const storedPending = stripeById.get(pendingPg.refundId);
			if (storedPending) storedPending.status = 'succeeded';
			const reconciledSucceeded = await reconcileMerchStripeRefundEvent(
				{
					type: 'refund.updated',
					account: 'acct_main',
					data: {
						object: {
							id: pendingPg.refundId,
							object: 'refund',
							payment_intent: 'pi_db_206',
							amount: 3200,
							status: 'succeeded',
							metadata: { order_id: orderWebhookId, merch_refund_id: pendingPg.merchRefundId }
						}
					}
				},
				{ supabase: pgSupabase, stripeClient }
			);
			assert.equal(reconciledSucceeded.ok, true);
			const reconciledOutOfOrder = await reconcileMerchStripeRefundEvent(
				{
					type: 'refund.created',
					account: 'acct_main',
					data: {
						object: {
							id: pendingPg.refundId,
							object: 'refund',
							payment_intent: 'pi_db_206',
							amount: 3200,
							status: 'pending',
							metadata: { order_id: orderWebhookId, merch_refund_id: pendingPg.merchRefundId }
						}
					}
				},
				{ supabase: pgSupabase, stripeClient }
			);
			assert.equal(reconciledOutOfOrder.ok, true);

			const dbReconciledCheck = JSON.parse(
				runSync(
					testDbUrl,
					`select jsonb_build_object(
						'completed_at', r.completed_at,
						'refund_status', r.status,
						'order_status', o.status,
						'payment_status', o.payment_status
					) from public.merch_refunds r join public.merch_orders o on o.id = r.order_id where o.id = '${orderWebhookId}'::uuid;`
				)
			);
			assert.ok(dbReconciledCheck.completed_at);
			assert.equal(dbReconciledCheck.refund_status, 'succeeded');
			assert.equal(dbReconciledCheck.order_status, 'refunded');
			assert.equal(dbReconciledCheck.payment_status, 'refunded');

			// 6C. >24h Stripe key expiry recovery in PostgreSQL 17 without calling refunds.create a 2nd time
			let expiryCreateCount = 0;
			const expiryStripe = {
				refunds: {
					async create(/** @type {any} */ payload) {
						expiryCreateCount += 1;
						const created = {
							id: `re_pg_exp_${expiryCreateCount}`,
							payment_intent: payload.payment_intent,
							amount: payload.amount,
							status: 'succeeded',
							metadata: payload.metadata
						};
						stripeById.set(created.id, created);
						if (expiryCreateCount === 1) {
							throw new Error('Lost Stripe response at t0');
						}
						return created;
					},
					async list(/** @type {any} */ params) {
						return {
							data: [...stripeById.values()].filter(
								(r) => r.payment_intent === params.payment_intent
							),
							has_more: false
						};
					}
				}
			};
			const t0 = new Date('2026-11-29T00:00:00.000Z');
			const t25h = new Date(t0.getTime() + STRIPE_REFUND_IDEMPOTENCY_SAFE_WINDOW_MS + 7_200_000);
			await assert.rejects(
				async () =>
					refundMerchOrder({
						orderId: orderExpiryId,
						idempotencyKey: 'pg-exp-207',
						supabase: pgSupabase,
						stripeClient: expiryStripe,
						now: t0
					}),
				/Lost Stripe response at t0/
			);
			const pgExpiryRecovered = await refundMerchOrder({
				orderId: orderExpiryId,
				idempotencyKey: 'pg-exp-207',
				supabase: pgSupabase,
				stripeClient: expiryStripe,
				now: t25h
			});
			assert.equal(expiryCreateCount, 1, 'Expected zero duplicate refunds.create calls after 25h');
			assert.equal(pgExpiryRecovered.refundId, 're_pg_exp_1');
			assert.equal(pgExpiryRecovered.fullyRefunded, true);

			// 6D. Crash-after-delivery email recovery & parallel psql email lease race in PostgreSQL 17
			let pgEmailSendCount = 0;
			/** @type {typeof fetch} */
			const pgEmailFetch = async (_input, init) => {
				const headers = new Headers(init?.headers);
				const idemKey = (headers.get('Idempotency-Key') || '').trim();
				pgEmailSendCount += 1;
				const msgId = `pg-ses-${pgEmailSendCount}`;
				if (idemKey) {
					await runAsync(
						testDbUrl,
						`set role service_role;
						insert into public.email_delivery_idempotency (idempotency_key, context, message_id)
						values (${sqlLiteral(idemKey)}, 'merch-refund-customer', ${sqlLiteral(msgId)})
						on conflict (idempotency_key) do nothing;`
					);
				}
				return new Response(JSON.stringify({ message: 'Accepted', messageId: msgId }), {
					status: 202,
					headers: { 'content-type': 'application/json' }
				});
			};

			failNextCompleteEmailRpc = true;
			const crashEmailRefund = await refundMerchOrder({
				orderId: orderEmailCrashId,
				idempotencyKey: 'pg-email-208',
				fetchImpl: pgEmailFetch,
				supabase: pgSupabase,
				stripeClient
			});
			assert.equal(pgEmailSendCount, 1);

			// Parallel psql sessions racing on `claim_merch_refund_email` after crash both heal from `email_delivery_idempotency` without granting a 2nd send lease!
			const [emailRaceA, emailRaceB] = await Promise.all([
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_refund_email('${crashEmailRefund.merchRefundId}'::uuid, '${orderEmailCrashId}'::uuid);`
				),
				runAsync(
					testDbUrl,
					`set role service_role; select public.claim_merch_refund_email('${crashEmailRefund.merchRefundId}'::uuid, '${orderEmailCrashId}'::uuid);`
				)
			]);
			const parsedRaceA = JSON.parse(emailRaceA.split('\n').pop() || '{}');
			const parsedRaceB = JSON.parse(emailRaceB.split('\n').pop() || '{}');
			assert.equal(parsedRaceA.claimed, false);
			assert.equal(parsedRaceB.claimed, false);
			assert.equal(parsedRaceA.status, 'sent');
			assert.equal(parsedRaceB.status, 'sent');
			assert.equal(
				Boolean(parsedRaceA.recovered_from_ledger || parsedRaceB.recovered_from_ledger),
				true
			);

			// 7. Coordinated 20261202235000 + 20261202235100 schema/trigger composition in PostgreSQL 17:
			//    - `checkout_state` column on `merch_orders` syncs `checkout_state = 'refunded'` automatically on refund
			//      and preserves `checkout_state = 'refunded'` against late payment replay.
			//    - `admit_merch_checkout_attempt` re-admits unbound unpaid `canceled` drafts to `status = 'pending'`, `checkout_state = 'admitted'`,
			//      while bound `canceled` orders stay `status = 'canceled'` and `checkout_state = 'canceled'`.
			//    - `reconcileMerchRefundByPaymentIntentId` reconciles paginated Stripe refunds through `reconcile_merch_stripe_refund`.
			const orderCanceledUnboundId = '00000000-0000-0000-0000-000000000209';
			const orderCanceledBoundId = '00000000-0000-0000-0000-000000000210';
			const orderCheckoutStateRefundId = '00000000-0000-0000-0000-000000000211';

			runSync(
				testDbUrl,
				`
				insert into public.merch_orders (
					id, order_number, store_id, checkout_attempt_key, customer_email, subtotal_cents, total_cents, status, payment_status, checkout_state,
					paid_at, stripe_payment_intent_id, stripe_connected_account_id
				) values
					('${orderCanceledUnboundId}', 'M-DB-209', '${storeId}', 'attempt-canceled-unbound-209', 'rider9@example.org', 2200, 2200, 'canceled', 'unpaid', 'canceled', null, null, 'acct_main'),
					('${orderCanceledBoundId}', 'M-DB-210', '${storeId}', 'attempt-canceled-bound-210', 'rider10@example.org', 2200, 2200, 'canceled', 'unpaid', 'canceled', null, 'pi_db_210', 'acct_main'),
					('${orderCheckoutStateRefundId}', 'M-DB-211', '${storeId}', 'attempt-paid-211', 'rider11@example.org', 3000, 3000, 'paid', 'paid', 'paid', '2026-12-01T01:00:00Z', 'pi_db_211', 'acct_main');

				insert into public.merch_order_items (
					order_id, product_name, variant_name, quantity, unit_price_cents, line_total_cents
				) values
					('${orderCanceledUnboundId}', 'Jersey', 'Medium', 1, 2200, 2200);
				`
			);

			const readmittedUnbound = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					select public.admit_merch_checkout_attempt(
						jsonb_build_object(
							'store_id', '${storeId}',
							'checkout_attempt_key', 'attempt-canceled-unbound-209',
							'stripe_idempotency_key', 'merch-pi:attempt-canceled-unbound-209:qv2',
							'order', jsonb_build_object(
								'order_number', 'M-DB-209',
								'customer_email', 'rider9@example.org',
								'subtotal_cents', 2200,
								'total_cents', 2200,
								'currency', 'usd',
								'quote_version', 'qv2'
							),
							'items', jsonb_build_array(
								jsonb_build_object(
									'product_name', 'Jersey',
									'variant_name', 'Medium',
									'quantity', 1,
									'unit_price_cents', 2200,
									'line_total_cents', 2200
								)
							)
						)
					);`
				)
			);
			assert.equal(readmittedUnbound.action, 'readmitted');
			assert.equal(readmittedUnbound.order.status, 'pending');
			assert.equal(readmittedUnbound.order.checkout_state, 'admitted');

			const blockedBoundCancel = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					update public.merch_orders
					set status = 'pending', payment_status = 'unpaid', checkout_state = 'ready'
					where id = '${orderCanceledBoundId}'::uuid
					returning to_jsonb(merch_orders.*);`
				)
			);
			assert.equal(blockedBoundCancel.status, 'canceled');
			assert.equal(blockedBoundCancel.checkout_state, 'canceled');

			const pgPiAdapter = {
				...pgSupabase,
				from(/** @type {string} */ table) {
					assert.equal(table, 'merch_orders');
					return {
						select() {
							return {
								eq(/** @type {string} */ col, /** @type {string} */ val) {
									assert.equal(col, 'stripe_payment_intent_id');
									return {
										async maybeSingle() {
											const raw = await runAsync(
												testDbUrl,
												`set role service_role; select to_jsonb(merch_orders.*) from public.merch_orders where stripe_payment_intent_id = ${sqlLiteral(val)} limit 1;`
											);
											const line = raw.split('\n').pop() || '';
											return { data: line ? JSON.parse(line) : null, error: null };
										}
									};
								}
							};
						}
					};
				}
			};

			const piReconcileRes = await reconcileMerchRefundByPaymentIntentId('pi_db_211', {
				supabase: pgPiAdapter,
				stripeClient: {
					refunds: {
						async list(/** @type {any} */ params) {
							if (!params.starting_after) {
								return {
									data: [
										{
											id: 're_db_211_a',
											object: 'refund',
											payment_intent: 'pi_db_211',
											amount: 1800,
											status: 'succeeded',
											metadata: { order_id: orderCheckoutStateRefundId }
										}
									],
									has_more: true
								};
							}
							return {
								data: [
									{
										id: 're_db_211_b',
										object: 'refund',
										payment_intent: 'pi_db_211',
										amount: 1200,
										status: 'succeeded',
										metadata: { order_id: orderCheckoutStateRefundId }
									}
								],
								has_more: false
							};
						}
					}
				}
			});
			assert.equal(piReconcileRes.ok, true);
			assert.equal(piReconcileRes.refunded, true);
			assert.equal(piReconcileRes.refundedAmountCents, 3000);

			const afterCheckoutReplay = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role;
					update public.merch_orders
					set status = 'paid', payment_status = 'paid', checkout_state = 'paid'
					where id = '${orderCheckoutStateRefundId}'::uuid
					returning to_jsonb(merch_orders.*);`
				)
			);
			assert.equal(afterCheckoutReplay.status, 'refunded');
			assert.equal(afterCheckoutReplay.payment_status, 'refunded');
			assert.equal(afterCheckoutReplay.checkout_state, 'refunded');
		} finally {
			runSync(
				databaseUrl,
				`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid();`
			);
			runSync(databaseUrl, `drop database if exists ${dbName};`);
		}
	}
);

test(
	'full Supabase migration replay records 20261202235000 and 20261202235100 strictly after 20261202213000 with service_role-only grants',
	{ skip: !databaseUrl },
	() => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));

		/** @param {string} sql */
		const runSync = (sql) =>
			execFileSync('psql', [databaseUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const hasLedger = runSync(
			`select to_regclass('supabase_migrations.schema_migrations') is not null;`
		);
		if (hasLedger !== 't') return;

		const ledgerSnapshot = JSON.parse(
			runSync(`
				select jsonb_build_object(
					'has_20261202202000', exists (
						select 1 from supabase_migrations.schema_migrations where version = '20261202202000'
					),
					'has_20261202213000', exists (
						select 1 from supabase_migrations.schema_migrations where version = '20261202213000'
					),
					'has_20261202235000', exists (
						select 1 from supabase_migrations.schema_migrations where version = '20261202235000'
					),
					'has_20261202235100', exists (
						select 1 from supabase_migrations.schema_migrations where version = '20261202235100'
					),
					'has_superseded', exists (
						select 1 from supabase_migrations.schema_migrations
						where version in (
							'20261201190000',
							'20261202083000',
							'20261202160000',
							'20261202173000',
							'20261130184500',
							'20261202071500',
							'20261202173818'
						)
					),
					'max_prior_version', (
						select max(version) from supabase_migrations.schema_migrations
						where version < '20261202235000'
					),
					'monotonic_trigger_exists', exists (
						select 1 from pg_trigger
						where tgrelid = 'public.merch_orders'::regclass
							and tgname = 'merch_orders_monotonic_state_guard'
							and not tgisinternal
					)
				);
			`)
		);

		assert.equal(ledgerSnapshot.has_20261202202000, true);
		assert.equal(ledgerSnapshot.has_20261202213000, true);
		assert.equal(ledgerSnapshot.has_20261202235000, true);
		assert.equal(ledgerSnapshot.has_20261202235100, true);
		assert.equal(ledgerSnapshot.has_superseded, false);
		assert.ok(
			ledgerSnapshot.max_prior_version >= '20261202213000' &&
				'20261202235000' > ledgerSnapshot.max_prior_version,
			`Expected 20261202235000 > max prior version (${ledgerSnapshot.max_prior_version})`
		);
		assert.equal(ledgerSnapshot.monotonic_trigger_exists, true);
	}
);
