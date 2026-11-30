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
		if (specifier === '$env/dynamic/private' || specifier === '$env/static/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {};'
			};
		}
		if (
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public' ||
			specifier === '$app/env/private' ||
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

const { refundMerchOrder } = await import('./merch.js');

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'merch refund claim RPCs serialize concurrent partial refunds, enforce remaining refundable caps, recover timed-out claims, and restrict privileges in PostgreSQL',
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

				create table public.merch_orders (
					id uuid primary key default gen_random_uuid(),
					order_number text not null unique,
					store_id uuid not null references public.merch_stores(id) on delete restrict,
					customer_email text not null,
					total_cents integer not null default 0 check (total_cents >= 0),
					currency text not null default 'usd',
					status text not null default 'paid' check (
						status in ('pending', 'paid', 'processing', 'fulfilled', 'canceled', 'refunded', 'failed')
					),
					payment_status text not null default 'paid' check (
						payment_status in ('unpaid', 'paid', 'refunded', 'failed')
					),
					fulfillment_status text not null default 'not_started',
					stripe_payment_intent_id text,
					stripe_connected_account_id text,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now())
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
				alter table public.merch_refunds enable row level security;
				grant select, insert, update, delete on public.merch_orders, public.merch_refunds to service_role;

				${fs.readFileSync('supabase/migrations/20261130184500_durable_merch_refund_claims.sql', 'utf8')}

				insert into public.merch_stores (id, slug) values ('${storeId}', 'main');
				insert into public.merch_orders (
					id, order_number, store_id, customer_email, total_cents, status, payment_status,
					stripe_payment_intent_id, stripe_connected_account_id
				) values
					('${orderTimeoutId}', 'M-DB-201', '${storeId}', 'rider1@example.org', 3200, 'paid', 'paid', 'pi_db_201', 'acct_main'),
					('${orderOverRaceId}', 'M-DB-202', '${storeId}', 'rider2@example.org', 3200, 'paid', 'paid', 'pi_db_202', 'acct_main'),
					('${orderSplitRaceId}', 'M-DB-203', '${storeId}', 'rider3@example.org', 3200, 'fulfilled', 'paid', 'pi_db_203', 'acct_main'),
					('${orderKeylessRaceId}', 'M-DB-204', '${storeId}', 'rider4@example.org', 3200, 'paid', 'paid', 'pi_db_204', 'acct_main');
				`
			);

			// 1. Verify anon and authenticated cannot execute any of the refund RPCs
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

			// Active lease blocks duplicate concurrent retry before release/TTL
			assert.throws(
				() =>
					runSync(
						testDbUrl,
						`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
					),
				/already in progress/
			);

			// Release lease after simulated Stripe/DB timeout (recording Stripe refund id accepted prior to local timeout)
			runSync(
				testDbUrl,
				`set role service_role; select public.release_merch_order_refund_claim('${claim1.refund.id}'::uuid, '${orderTimeoutId}'::uuid, 're_db_1', 'Statement timeout');`
			);

			// Retry reclaims the exact same row and preserves stripe_refund_id + idempotency_key
			const reclaimed = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.claim_merch_order_refund('${orderTimeoutId}'::uuid, 1200, 'requested_by_customer', '1200:requested_by_customer', 'idem-1');`
				)
			);
			assert.equal(reclaimed.action, 'reclaimed');
			assert.equal(reclaimed.refund.id, claim1.refund.id);
			assert.equal(reclaimed.refund.stripe_refund_id, 're_db_1');

			// Finalize partial refund ($12 of $32)
			const finalized1 = JSON.parse(
				runSync(
					testDbUrl,
					`set role service_role; select public.finalize_merch_order_refund('${claim1.refund.id}'::uuid, '${orderTimeoutId}'::uuid, 're_db_1', 1200, 'succeeded');`
				)
			);
			assert.equal(finalized1.fully_refunded, false);
			assert.equal(finalized1.order.payment_status, 'paid');

			// Replay of idem-1 returns replayed without mutating state; mismatched amount rejects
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

			// 5. True parallel psql connections: concurrent valid split partial refunds ($20 + $12 = $32) serialize cleanly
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

			const finalSplitOrder = JSON.parse(
				runSync(
					testDbUrl,
					`select to_jsonb(o) from public.merch_orders o where o.id = '${orderSplitRaceId}'::uuid;`
				)
			);
			assert.equal(finalSplitOrder.status, 'refunded');
			assert.equal(finalSplitOrder.payment_status, 'refunded');

			// 6. End-to-end refundMerchOrder() through PostgreSQL 17 RPCs: timeout/replay + concurrent partial refunds
			const orderE2eId = '00000000-0000-0000-0000-000000000205';
			runSync(
				testDbUrl,
				`insert into public.merch_orders (
					id, order_number, store_id, customer_email, total_cents, status, payment_status,
					stripe_payment_intent_id, stripe_connected_account_id
				) values (
					'${orderE2eId}', 'M-DB-205', '${storeId}', 'rider5@example.org', 3000, 'paid', 'paid', 'pi_db_205', 'acct_main'
				);`
			);

			/** @param {any} value */
			const sqlLiteral = (value) => {
				if (value === null || value === undefined) return 'null';
				if (typeof value === 'number') return String(value);
				if (typeof value === 'boolean') return value ? 'true' : 'false';
				return `'${String(value).replace(/'/g, "''")}'`;
			};

			let failNextFinalizeRpc = false;
			const pgSupabase = {
				async rpc(/** @type {string} */ fnName, /** @type {Record<string, any>} */ params) {
					if (fnName === 'finalize_merch_order_refund' && failNextFinalizeRpc) {
						failNextFinalizeRpc = false;
						return {
							data: null,
							error: { message: 'canceling statement due to statement timeout' }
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
				},
				from() {
					return {
						update() {
							return {
								async eq() {
									return { data: null, error: null };
								}
							};
						}
					};
				}
			};

			/** @type {Map<string, { id: string, amount: number, status: string }>} */
			const stripeByIdem = new Map();
			/** @type {Map<string, { id: string, amount: number, status: string }>} */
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
							amount: payload.amount,
							status: 'succeeded'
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
					}
				}
			};

			// First $10 partial refund hits Stripe timeout -> retry replays same idempotencyKey -> succeeds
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

			// Second $20 partial refund succeeds on Stripe, then local finalize RPC times out -> retry uses retrieve() without creating a 3rd refund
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
		} finally {
			runSync(
				databaseUrl,
				`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid();`
			);
			runSync(databaseUrl, `drop database if exists ${dbName};`);
		}
	}
);
