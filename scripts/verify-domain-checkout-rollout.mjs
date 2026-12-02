import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Stripe from 'stripe';

export const DOMAIN_ADMISSION_MIGRATION_FILE =
	'20261202220000_admit_group_site_domain_checkout.sql';

const PREFLIGHT_READ_ONLY_SQL = `
BEGIN TRANSACTION READ ONLY;
WITH ranked_open AS (
	SELECT
		o.id,
		o.stripe_payment_intent_id,
		o.stripe_checkout_session_id,
		coalesce(
			(o.price_snapshot->'legacy_duplicate_reconciliation'->>'stripe_pointer_cancelled')::boolean,
			false
		) AS stripe_pointer_cancelled,
		row_number() OVER (
			PARTITION BY o.group_id, lower(trim(o.requested_domain))
			ORDER BY
				CASE
					WHEN o.stripe_payment_intent_id IS NOT NULL OR o.stripe_checkout_session_id IS NOT NULL
						THEN 0
					ELSE 1
				END,
				o.updated_at DESC NULLS LAST,
				o.created_at DESC NULLS LAST,
				o.id DESC
		) AS rn,
		(
			EXISTS (
				SELECT 1
				FROM public.group_site_domains d
				WHERE lower(trim(d.domain)) = lower(trim(o.requested_domain))
			)
			OR EXISTS (
				SELECT 1
				FROM public.group_site_domain_orders paid_row
				WHERE lower(trim(paid_row.requested_domain)) = lower(trim(o.requested_domain))
					AND (
						paid_row.status IN ('paid', 'registering', 'registered')
						OR (
							paid_row.status = 'failed'
							AND paid_row.paid_at IS NOT NULL
							AND (
								paid_row.group_id = o.group_id
								OR paid_row.vercel_order_id IS NOT NULL
								OR paid_row.price_snapshot->'registrar_reconcile_required' = 'true'::jsonb
							)
						)
					)
			)
		) AS has_blocking_domain_state
	FROM public.group_site_domain_orders o
	WHERE o.status IN ('quoted', 'checkout_pending')
		AND o.paid_at IS NULL
)
SELECT json_build_object(
	'open_unpaid_orders', (SELECT count(*)::int FROM ranked_open),
	'demotable_rows', (
		SELECT count(*)::int
		FROM ranked_open
		WHERE rn > 1 OR has_blocking_domain_state
	),
	'unreconciled_stripe_pointers', (
		SELECT count(*)::int
		FROM ranked_open
		WHERE (rn > 1 OR has_blocking_domain_state)
			AND (stripe_payment_intent_id IS NOT NULL OR stripe_checkout_session_id IS NOT NULL)
			AND stripe_pointer_cancelled IS DISTINCT FROM true
	)
)::text;
ROLLBACK;
`;

let hooksInstalled = false;

/**
 * Installs Node ESM hooks so `src/lib/server/groupSiteDomains.js` can be imported directly
 * from CLI runs outside SvelteKit/Vite.
 *
 * @param {string} repoRoot
 */
export function ensureDomainRolloutModuleHooks(repoRoot) {
	if (hooksInstalled) return;
	hooksInstalled = true;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (context.parentURL?.includes('/node_modules/')) {
				return nextResolve(specifier, context);
			}
			if (
				specifier === '$app/env/private' ||
				specifier === '$app/env/public' ||
				specifier === '$env/dynamic/private' ||
				specifier === '$env/dynamic/public'
			) {
				return {
					shortCircuit: true,
					url:
						'data:text/javascript,' +
						encodeURIComponent(
							'export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://ci-placeholder.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "ci-placeholder"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "publishable-placeholder"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const env = {};'
						)
				};
			}
			if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
				const basePath = path.resolve(repoRoot, 'src/lib', specifier.slice(5));
				const candidates = [`${basePath}.js`, `${basePath}.ts`];
				const targetPath =
					candidates.find((candidate) => fs.existsSync(candidate)) || `${basePath}.js`;
				return nextResolve(pathToFileURL(targetPath).href, context);
			}
			return nextResolve(specifier, context);
		}
	});
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * Redacts connection strings, tokens, and Stripe secrets from error messages before logging.
 *
 * @param {unknown} rawMessage
 * @returns {string}
 */
export function redactSensitiveText(rawMessage) {
	const text = cleanText(rawMessage);
	if (!text) return '';
	return text
		.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://<redacted>')
		.replace(/\b([sr]k_(?:live|test)_)[a-z0-9_]+/gi, '$1<redacted>')
		.replace(/\b(pk_(?:live|test)_)[a-z0-9_]+/gi, '$1<redacted>')
		.replace(/\b(whsec_)[a-z0-9_]+/gi, '$1<redacted>')
		.replace(/\b(pi_[a-z0-9]+_secret_)[a-z0-9_]+/gi, '$1<redacted>')
		.replace(/\b(ca_)[a-z0-9_]+/gi, '$1<redacted>');
}

/**
 * @param {string} id
 * @returns {string | null}
 */
function redactProviderId(id) {
	const trimmed = cleanText(id);
	if (!trimmed) return null;
	const underscoreIndex = trimmed.indexOf('_');
	if (underscoreIndex > 0 && trimmed.length > underscoreIndex + 5) {
		return `${trimmed.slice(0, underscoreIndex + 1)}…${trimmed.slice(-4)}`;
	}
	return trimmed.length > 6 ? `${trimmed.slice(0, 2)}…${trimmed.slice(-2)}` : '<redacted>';
}

/**
 * @param {string} connectionUrl
 * @param {string} sql
 * @returns {string}
 */
function runPsqlSync(connectionUrl, sql) {
	return execFileSync('psql', [connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-Atq'], {
		input: sql,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe']
	}).trim();
}

/**
 * @param {string} connectionUrl
 * @param {string} sql
 * @returns {Promise<string>}
 */
function runPsqlAsync(connectionUrl, sql) {
	return new Promise((resolve, reject) => {
		const child = spawn('psql', [connectionUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-Atq'], {
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) resolve(stdout.trim());
			else reject(new Error(redactSensitiveText(stderr) || `psql exited with code ${code}`));
		});
		child.stdin.end(sql);
	});
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function pgSqlLiteral(value) {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Minimal local PostgreSQL PostgREST-compatible adapter for isolated recovery verification.
 *
 * @param {string} connectionUrl
 * @param {{ onBeforeMutation?: (info: { tableName: string, mode: string, payload: any }) => Error | null | undefined }} [adapterOptions]
 */
function createLocalPostgresAdapter(connectionUrl, adapterOptions = {}) {
	return {
		async rpc(/** @type {string} */ fnName, /** @type {Record<string, any>} */ args = {}) {
			if (!/^[a-z0-9_]+$/.test(fnName)) {
				return { data: null, error: new Error('Invalid RPC identifier.') };
			}
			const payloadJson = JSON.stringify(args.p_payload ?? {});
			if (payloadJson.includes('$pgjson$')) {
				return { data: null, error: new Error('Invalid RPC payload delimiter.') };
			}
			try {
				const rawJson = await runPsqlAsync(
					connectionUrl,
					`SELECT (public.${fnName}($pgjson$${payloadJson}$pgjson$::jsonb))::text;`
				);
				return { data: rawJson ? JSON.parse(rawJson) : null, error: null };
			} catch (err) {
				return {
					data: null,
					error: err instanceof Error ? err : new Error(String(err))
				};
			}
		},
		from(/** @type {string} */ tableName) {
			if (!/^[a-z0-9_]+$/.test(tableName)) {
				throw new Error(`Invalid table name: ${tableName}`);
			}
			/** @type {Array<{ type: string, column: string, operator?: string, value: any }>} */
			const filters = [];
			/** @type {{ column: string, ascending: boolean } | null} */
			let orderSpec = null;
			/** @type {number | null} */
			let limitCount = null;
			/** @type {{ from: number, to: number } | null} */
			let rangeSpec = null;
			/** @type {'select' | 'insert' | 'update' | 'upsert' | 'delete'} */
			let mode = 'select';
			/** @type {any} */
			let mutationPayload = null;
			let upsertConflictKey = 'id';
			/** @type {Promise<{ rows: any[], error: Error | null }> | null} */
			let pendingExecution = null;

			const buildWhereClause = (/** @type {string} */ alias) => {
				if (!filters.length) return '';
				const parts = filters.map((filter) => {
					if (!/^[a-z0-9_]+$/.test(filter.column)) {
						throw new Error(`Invalid column filter: ${filter.column}`);
					}
					const colRef = `${alias}.${filter.column}`;
					if (filter.type === 'eq') return `${colRef} = ${pgSqlLiteral(filter.value)}`;
					if (filter.type === 'ilike') return `${colRef} ILIKE ${pgSqlLiteral(filter.value)}`;
					if (filter.type === 'is') {
						if (filter.value === null) return `${colRef} IS NULL`;
						return `${colRef} IS ${filter.value ? 'TRUE' : 'FALSE'}`;
					}
					if (filter.type === 'not') {
						if (filter.operator === 'is' && filter.value === null) {
							return `${colRef} IS NOT NULL`;
						}
						if (filter.operator === 'eq') {
							return `${colRef} IS DISTINCT FROM ${pgSqlLiteral(filter.value)}`;
						}
					}
					if (filter.type === 'in') {
						const list = Array.isArray(filter.value) ? filter.value : [];
						if (!list.length) return 'FALSE';
						return `${colRef} IN (${list.map((entry) => pgSqlLiteral(entry)).join(', ')})`;
					}
					if (filter.type === 'lte') return `${colRef} <= ${pgSqlLiteral(filter.value)}`;
					return 'TRUE';
				});
				return `WHERE ${parts.join(' AND ')}`;
			};

			const execute = async () => {
				if (mode !== 'select' && typeof adapterOptions.onBeforeMutation === 'function') {
					const maybeErr = adapterOptions.onBeforeMutation({
						tableName,
						mode,
						payload: mutationPayload
					});
					if (maybeErr) return { rows: [], error: maybeErr };
				}
				try {
					let sql = '';
					if (mode === 'select') {
						const whereSql = buildWhereClause('t');
						const orderSql = orderSpec
							? `ORDER BY t.${orderSpec.column} ${orderSpec.ascending ? 'ASC' : 'DESC'}`
							: '';
						const limitSql =
							rangeSpec !== null
								? `LIMIT ${Math.max(0, Number(rangeSpec.to) - Number(rangeSpec.from) + 1)} OFFSET ${Math.max(0, Number(rangeSpec.from))}`
								: limitCount !== null
									? `LIMIT ${Number(limitCount)}`
									: '';
						sql = `
							WITH selected AS (
								SELECT t.* FROM public.${tableName} AS t
								${whereSql}
								${orderSql}
								${limitSql}
							)
							SELECT coalesce(json_agg(row_to_json(selected)), '[]'::json)::text FROM selected;
						`;
					} else if (mode === 'insert' || mode === 'upsert') {
						const items = (
							Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload]
						).map((item) =>
							Object.fromEntries(Object.entries(item || {}).filter(([, val]) => val !== undefined))
						);
						const columns = Array.from(new Set(items.flatMap((item) => Object.keys(item))));
						for (const col of columns) {
							if (!/^[a-z0-9_]+$/.test(col)) throw new Error(`Invalid column: ${col}`);
						}
						const jsonText = JSON.stringify(items);
						if (jsonText.includes('$pgjson$')) throw new Error('Invalid JSON payload delimiter.');
						const colList = columns.join(', ');
						const conflictCols = upsertConflictKey
							.split(',')
							.map((part) => part.trim())
							.filter(Boolean);
						for (const col of conflictCols) {
							if (!/^[a-z0-9_]+$/.test(col)) throw new Error(`Invalid conflict col: ${col}`);
						}
						const conflictSql =
							mode === 'upsert'
								? `ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${columns
										.map((col) => `${col} = EXCLUDED.${col}`)
										.join(', ')}`
								: '';
						sql = `
							WITH src AS (
								SELECT * FROM jsonb_populate_recordset(NULL::public.${tableName}, $pgjson$${jsonText}$pgjson$::jsonb)
							),
							mutated AS (
								INSERT INTO public.${tableName} (${colList})
								SELECT ${colList} FROM src
								${conflictSql}
								RETURNING *
							)
							SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
						`;
					} else if (mode === 'update') {
						const cleanObj = Object.fromEntries(
							Object.entries(mutationPayload || {}).filter(([, val]) => val !== undefined)
						);
						const columns = Object.keys(cleanObj);
						for (const col of columns) {
							if (!/^[a-z0-9_]+$/.test(col)) throw new Error(`Invalid column: ${col}`);
						}
						const jsonText = JSON.stringify(cleanObj);
						if (jsonText.includes('$pgjson$')) throw new Error('Invalid JSON payload delimiter.');
						const setSql = columns.map((col) => `${col} = src.${col}`).join(', ');
						const whereSql = buildWhereClause('t');
						sql = `
							WITH src AS (
								SELECT * FROM jsonb_populate_record(NULL::public.${tableName}, $pgjson$${jsonText}$pgjson$::jsonb)
							),
							mutated AS (
								UPDATE public.${tableName} AS t
								SET ${setSql}
								FROM src
								${whereSql}
								RETURNING t.*
							)
							SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
						`;
					} else if (mode === 'delete') {
						const whereSql = buildWhereClause('t');
						sql = `
							WITH mutated AS (
								DELETE FROM public.${tableName} AS t
								${whereSql}
								RETURNING t.*
							)
							SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
						`;
					}

					const rawJson = await runPsqlAsync(connectionUrl, sql);
					/** @type {any[]} */
					const rows = rawJson ? JSON.parse(rawJson) : [];
					return { rows, error: null };
				} catch (err) {
					return {
						rows: [],
						error: err instanceof Error ? err : new Error(String(err))
					};
				}
			};

			const ensureExecuted = () => {
				if (!pendingExecution) pendingExecution = execute();
				return pendingExecution;
			};

			const builder = {
				select() {
					return builder;
				},
				insert(/** @type {any} */ payload) {
					mode = 'insert';
					mutationPayload = payload;
					return builder;
				},
				update(/** @type {any} */ payload) {
					mode = 'update';
					mutationPayload = payload;
					return builder;
				},
				upsert(/** @type {any} */ payload, /** @type {{ onConflict?: string }} */ opts = {}) {
					mode = 'upsert';
					mutationPayload = payload;
					upsertConflictKey = opts.onConflict || 'id';
					return builder;
				},
				delete() {
					mode = 'delete';
					return builder;
				},
				eq(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				ilike(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push({ type: 'ilike', column, value });
					return builder;
				},
				is(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push({ type: 'is', column, value });
					return builder;
				},
				not(
					/** @type {string} */ column,
					/** @type {string} */ operator,
					/** @type {any} */ value
				) {
					filters.push({ type: 'not', column, operator, value });
					return builder;
				},
				in(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push({ type: 'in', column, value });
					return builder;
				},
				lte(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push({ type: 'lte', column, value });
					return builder;
				},
				order(/** @type {string} */ column, /** @type {{ ascending?: boolean }} */ opts = {}) {
					if (!/^[a-z0-9_]+$/.test(column)) throw new Error(`Invalid order col: ${column}`);
					orderSpec = { column, ascending: opts.ascending !== false };
					return builder;
				},
				limit(/** @type {number} */ count) {
					limitCount = count;
					return builder;
				},
				range(/** @type {number} */ from, /** @type {number} */ to) {
					rangeSpec = { from, to };
					return builder;
				},
				async maybeSingle() {
					const { rows, error } = await ensureExecuted();
					if (error) return { data: null, error };
					return { data: rows[0] ?? null, error: null };
				},
				async single() {
					const { rows, error } = await ensureExecuted();
					if (error) return { data: null, error };
					if (!rows[0]) return { data: null, error: new Error('Row not found.') };
					return { data: rows[0], error: null };
				},
				then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
					return ensureExecuted()
						.then(({ rows, error }) => ({
							data: error ? null : rows,
							error
						}))
						.then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

/**
 * Wraps a Stripe SDK client so test-only base-sandbox runs can strip `{ stripeAccount }` when
 * the platform sandbox does not have Connect enabled, while strictly tracking every call.
 *
 * @param {any} rawStripe
 * @param {{ stripStripeAccountHeader?: boolean }} [options]
 */
function createInstrumentedStripeClient(rawStripe, { stripStripeAccountHeader = false } = {}) {
	/** @type {Array<{ method: string, hasStripeAccountHeader: boolean }>} */
	const calls = [];

	/**
	 * @param {string} label
	 * @param {any} fn
	 * @param {number} optionsArgIndex
	 */
	const wrapMethod = (label, fn, optionsArgIndex) => {
		return async (/** @type {any[]} */ ...args) => {
			const rawOpts = args[optionsArgIndex];
			const hasHeader = Boolean(
				rawOpts && typeof rawOpts === 'object' && cleanText(rawOpts.stripeAccount)
			);
			calls.push({ method: label, hasStripeAccountHeader: hasHeader && !stripStripeAccountHeader });
			if (stripStripeAccountHeader && rawOpts && typeof rawOpts === 'object') {
				const nextOpts = { ...rawOpts };
				delete nextOpts.stripeAccount;
				args[optionsArgIndex] = nextOpts;
			}
			const result = await fn(...args);
			if (
				result &&
				typeof result === 'object' &&
				'livemode' in result &&
				result.livemode === true
			) {
				throw new Error(`Refusing live-mode Stripe object returned by ${label}.`);
			}
			return result;
		};
	};

	return {
		calls,
		client: {
			customers: {
				create: wrapMethod(
					'customers.create',
					rawStripe.customers.create.bind(rawStripe.customers),
					1
				),
				update: wrapMethod(
					'customers.update',
					rawStripe.customers.update.bind(rawStripe.customers),
					2
				)
			},
			paymentIntents: {
				create: wrapMethod(
					'paymentIntents.create',
					rawStripe.paymentIntents.create.bind(rawStripe.paymentIntents),
					1
				),
				update: wrapMethod(
					'paymentIntents.update',
					rawStripe.paymentIntents.update.bind(rawStripe.paymentIntents),
					2
				),
				retrieve: wrapMethod(
					'paymentIntents.retrieve',
					rawStripe.paymentIntents.retrieve.bind(rawStripe.paymentIntents),
					2
				),
				cancel: wrapMethod(
					'paymentIntents.cancel',
					rawStripe.paymentIntents.cancel.bind(rawStripe.paymentIntents),
					2
				),
				confirm: wrapMethod(
					'paymentIntents.confirm',
					rawStripe.paymentIntents.confirm.bind(rawStripe.paymentIntents),
					2
				)
			},
			refunds: {
				list: wrapMethod('refunds.list', rawStripe.refunds.list.bind(rawStripe.refunds), 1),
				create: wrapMethod('refunds.create', rawStripe.refunds.create.bind(rawStripe.refunds), 1)
			}
		}
	};
}

/**
 * Runs the read-only `ranked_open` preflight selection against `databaseUrl` immediately
 * before applying migration `20261202220000_admit_group_site_domain_checkout.sql`.
 *
 * @param {{ databaseUrl: string }} options
 */
export function runDomainMigrationPreflight({ databaseUrl }) {
	const trimmedUrl = cleanText(databaseUrl);
	if (!trimmedUrl) {
		throw new Error('DATABASE_URL is required for --preflight.');
	}
	const rawOutput = runPsqlSync(trimmedUrl, PREFLIGHT_READ_ONLY_SQL);
	const lines = rawOutput
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.startsWith('{') && line.endsWith('}'));
	const jsonLine = lines[lines.length - 1] || '';
	if (!jsonLine) {
		throw new Error('Read-only preflight query did not return a JSON summary.');
	}
	const parsed = JSON.parse(jsonLine);
	const openUnpaidOrders = Number(parsed.open_unpaid_orders) || 0;
	const demotableRows = Number(parsed.demotable_rows) || 0;
	const unreconciledPointers = Number(parsed.unreconciled_stripe_pointers) || 0;
	return {
		ok: unreconciledPointers === 0,
		mode: 'preflight',
		migration: DOMAIN_ADMISSION_MIGRATION_FILE,
		read_only_transaction: true,
		open_unpaid_orders: openUnpaidOrders,
		demotable_rows: demotableRows,
		unreconciled_stripe_pointers: unreconciledPointers,
		ready_to_apply: unreconciledPointers === 0
	};
}

/**
 * Executes non-destructive test-mode domain checkout recovery & refund verification against
 * an ephemeral localhost PostgreSQL database, real `Stripe` SDK, and optional read-only `@vercel/sdk`.
 *
 * @param {{
 *   localDatabaseUrl: string,
 *   stripeSecretKey?: string,
 *   stripeAccountId?: string,
 *   stripeClient?: any,
 *   vercelApiToken?: string,
 *   probeDomain?: string,
 *   allowBaseSandbox?: boolean,
 *   repoRoot?: string
 * }} options
 */
export async function runDomainTestModeRecoveryVerification({
	localDatabaseUrl,
	stripeSecretKey = '',
	stripeAccountId = '',
	stripeClient = null,
	vercelApiToken = '',
	probeDomain = '',
	allowBaseSandbox = false,
	repoRoot = process.cwd()
}) {
	const trimmedDbUrl = cleanText(localDatabaseUrl);
	if (!trimmedDbUrl) {
		throw new Error(
			'ACCOUNTING_TEST_DATABASE_URL (localhost PostgreSQL) is required for --verify-recovery.'
		);
	}
	let parsedDbUrl;
	try {
		parsedDbUrl = new URL(trimmedDbUrl);
	} catch {
		throw new Error('Invalid local PostgreSQL URL provided to --verify-recovery.');
	}
	if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname)) {
		throw new Error(
			`Refusing to run --verify-recovery against non-local PostgreSQL host "${parsedDbUrl.hostname}".`
		);
	}

	const key = cleanText(stripeSecretKey);
	if (/^[sr]k_live_/i.test(key)) {
		throw new Error('Refusing live Stripe API key in --verify-recovery (test-mode keys only).');
	}
	if (!stripeClient) {
		if (!key || !/^[sr]k_test_/i.test(key)) {
			throw new Error(
				'A test-mode STRIPE_SECRET_KEY is required for --verify-recovery when talking to Stripe.'
			);
		}
	}

	ensureDomainRolloutModuleHooks(repoRoot);
	const domainModuleUrl = pathToFileURL(
		path.resolve(repoRoot, 'src/lib/server/groupSiteDomains.js')
	).href;
	const vercelModuleUrl = pathToFileURL(
		path.resolve(repoRoot, 'src/lib/server/vercelDomains.js')
	).href;
	const {
		DOMAIN_REGISTRATION_CLAIM_LEASE_MS,
		createDomainPaymentIntentForGroup,
		finalizeDomainOrderByPaymentIntentId,
		recoverOrRefundDomainOrder,
		recoverStaleDomainOrders
	} = await import(domainModuleUrl);
	const { getDomainPriceQuote, getVercelDomain, getVercelDomainAvailability } = await import(
		vercelModuleUrl
	);

	const rawStripe =
		stripeClient ||
		new Stripe(key, {
			maxNetworkRetries: 1
		});

	const selfAccount = await rawStripe.accounts.retrieve();
	const selfAccountId = cleanText(selfAccount?.id);
	if (!selfAccountId) {
		throw new Error('Unable to retrieve authenticated Stripe sandbox account.');
	}

	let targetStripeAccountId = cleanText(stripeAccountId);
	/** @type {'connected_account' | 'platform_self_stripe_account_header' | 'platform_direct_no_connect_header'} */
	let stripeAccountScope = 'platform_self_stripe_account_header';
	/** @type {string | null} */
	let connectHeaderRejectionCode = null;

	if (targetStripeAccountId) {
		stripeAccountScope =
			targetStripeAccountId !== selfAccountId
				? 'connected_account'
				: 'platform_self_stripe_account_header';
	} else if (typeof rawStripe.accounts?.list === 'function') {
		try {
			const listed = await rawStripe.accounts.list({ limit: 10 });
			const connectedCandidate = (Array.isArray(listed?.data) ? listed.data : []).find(
				(/** @type {any} */ acct) =>
					cleanText(acct?.id) &&
					cleanText(acct?.id) !== selfAccountId &&
					acct?.charges_enabled === true
			);
			if (connectedCandidate?.id) {
				targetStripeAccountId = cleanText(connectedCandidate.id);
				stripeAccountScope = 'connected_account';
			}
		} catch {
			// Standard/non-Connect sandboxes may reject accounts.list; fall through to selfAccount probe.
		}
	}
	if (!targetStripeAccountId) {
		targetStripeAccountId = selfAccountId;
		stripeAccountScope = 'platform_self_stripe_account_header';
	}

	let stripStripeAccountHeader = false;
	if (stripeAccountScope === 'platform_self_stripe_account_header') {
		try {
			const probeCustomer = await rawStripe.customers.create(
				{ description: '3fp-domain-connect-header-probe' },
				{ stripeAccount: targetStripeAccountId }
			);
			if (probeCustomer?.livemode === true) {
				throw new Error('Refusing live-mode Stripe customer in --verify-recovery.');
			}
		} catch (probeErr) {
			if (/live-mode/i.test(cleanText(probeErr?.message))) throw probeErr;
			connectHeaderRejectionCode =
				cleanText(probeErr?.code || probeErr?.raw?.code || probeErr?.type) ||
				'stripe_account_header_rejected';
			stripStripeAccountHeader = true;
			stripeAccountScope = 'platform_direct_no_connect_header';
		}
	}

	const instrumented = createInstrumentedStripeClient(rawStripe, { stripStripeAccountHeader });

	/** @type {Record<string, any>} */
	let vercelReadOnlyProbe = {
		configured: Boolean(cleanText(vercelApiToken)),
		executed: false
	};
	if (cleanText(vercelApiToken)) {
		const safeProbeDomain =
			cleanText(probeDomain).toLowerCase() ||
			`3fp-rollout-probe-${crypto.randomBytes(4).toString('hex')}.org`;
		const prevToken = process.env.VERCEL_API_TOKEN;
		process.env.VERCEL_API_TOKEN = cleanText(vercelApiToken);
		try {
			const [existingDomain, availability, priceQuote] = await Promise.all([
				getVercelDomain(safeProbeDomain),
				getVercelDomainAvailability(safeProbeDomain),
				getDomainPriceQuote(safeProbeDomain, 1)
			]);
			vercelReadOnlyProbe = {
				configured: true,
				executed: true,
				existing_domain_found: Boolean(existingDomain),
				available: Boolean(availability?.available),
				quoted_years: Number(priceQuote?.years) || 1,
				quoted_purchase_cents_positive: Number(priceQuote?.purchasePriceCents) > 0,
				buy_called: false
			};
		} finally {
			if (prevToken === undefined) delete process.env.VERCEL_API_TOKEN;
			else process.env.VERCEL_API_TOKEN = prevToken;
		}
	}

	const randSuffix = crypto.randomBytes(3).toString('hex');
	const dbName = `domain_checkout_verify_${process.pid}_${randSuffix}`;
	const groupId = '00000000-0000-4000-8000-000000000951';
	const userId = '00000000-0000-4000-8000-000000000952';
	const group = { id: groupId, slug: 'rollout-verify', name: 'Rollout Verify Club' };
	const contactInformation = {
		firstName: 'Maya',
		lastName: 'Lin',
		email: 'maya@example.org',
		phone: '+16025550119',
		address1: '100 Central Ave',
		city: 'Phoenix',
		state: 'AZ',
		zip: '85004',
		country: 'US'
	};

	runPsqlSync(
		trimmedDbUrl,
		fs.readFileSync(path.resolve(repoRoot, 'supabase/tests/bootstrap_roles.sql'), 'utf8')
	);
	runPsqlSync(trimmedDbUrl, `CREATE DATABASE ${dbName};`);
	const isolatedUrlObj = new URL(trimmedDbUrl);
	isolatedUrlObj.pathname = `/${dbName}`;
	const isolatedDbUrl = isolatedUrlObj.toString();

	try {
		const baselineLines = fs
			.readFileSync(path.resolve(repoRoot, 'supabase/tests/baseline_pre_2025_schema.sql'), 'utf8')
			.split('\n');
		const domainSchemaStart = baselineLines.findIndex((line) =>
			line.startsWith('create table if not exists public.group_site_domains (')
		);
		if (domainSchemaStart < 0) {
			throw new Error(
				'Unable to locate group_site_domains schema in baseline_pre_2025_schema.sql.'
			);
		}
		const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
		const admissionMigrationSql = fs.readFileSync(
			path.resolve(repoRoot, 'supabase/migrations', DOMAIN_ADMISSION_MIGRATION_FILE),
			'utf8'
		);

		runPsqlSync(
			isolatedDbUrl,
			`
			CREATE SCHEMA IF NOT EXISTS extensions;
			CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
			CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
			CREATE SCHEMA IF NOT EXISTS auth;
			CREATE TABLE auth.users (id uuid PRIMARY KEY);
			CREATE TABLE public.groups (
				id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
				name text NOT NULL,
				slug text NOT NULL UNIQUE,
				created_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
				updated_at timestamptz NOT NULL DEFAULT timezone('utc', now())
			);
			CREATE TABLE public.donation_accounts (
				id text PRIMARY KEY,
				stripe_account_id text,
				charges_enabled boolean NOT NULL DEFAULT false
			);
			${domainDdl}
			${admissionMigrationSql}
			INSERT INTO auth.users (id) VALUES ('${userId}');
			INSERT INTO public.groups (id, name, slug) VALUES ('${groupId}', 'Rollout Verify Club', 'rollout-verify');
			INSERT INTO public.donation_accounts (id, stripe_account_id, charges_enabled)
				VALUES ('main', ${pgSqlLiteral(targetStripeAccountId)}, true);
			`
		);

		let failRegistrarIdSaveOnce = false;
		const pgSupabase = createLocalPostgresAdapter(isolatedDbUrl, {
			onBeforeMutation({ tableName, mode, payload }) {
				if (
					failRegistrarIdSaveOnce &&
					tableName === 'group_site_domain_orders' &&
					mode === 'update' &&
					payload &&
					typeof payload === 'object' &&
					'vercel_order_id' in payload &&
					payload.status === undefined
				) {
					failRegistrarIdSaveOnce = false;
					return new Error('simulated post-purchase interruption before saving vercel_order_id');
				}
				return null;
			}
		});

		/** @type {Record<string, any>} */
		const simulatedBoughtDomains = {};
		let simulatedBuyCalls = 0;

		const sharedDeps = {
			getStripeClient: () => instrumented.client,
			resolvePublicBaseUrl: () => 'https://3fp.org',
			getDomainPriceQuote: async () => ({
				years: 1,
				purchasePriceCents: 1200,
				renewalPriceCents: 1200
			}),
			buyDomainWithVercel: async (/** @type {{ domain: string }} */ { domain }) => {
				simulatedBuyCalls += 1;
				const boughtMs = Date.now();
				simulatedBoughtDomains[domain] = {
					id: `dom_${simulatedBuyCalls}`,
					name: domain,
					boughtAt: boughtMs,
					expiresAt: boughtMs + 365 * 24 * 60 * 60 * 1000,
					renew: true,
					verified: true
				};
				return { orderId: `vord-sim-${simulatedBuyCalls}` };
			},
			getVercelDomainOrder: async () => null,
			getVercelDomain: async (/** @type {string} */ domain) =>
				simulatedBoughtDomains[domain] || null,
			getVercelDomainAvailability: async (/** @type {string} */ domain) => ({
				available: domain.startsWith('crash-reconcile-') && !simulatedBoughtDomains[domain]
			}),
			addDomainToMicrositeProject: async (/** @type {string} */ domain) => ({
				name: domain,
				projectId: 'prj_sim_verify',
				verified: true,
				verification: [],
				dnsRecords: []
			}),
			getMicrositeProjectDomain: async (/** @type {string} */ domain) => ({
				name: domain,
				projectId: 'prj_sim_verify',
				verified: true,
				verification: [],
				dnsRecords: []
			}),
			getDomainConfigForProject: async () => ({ misconfigured: false }),
			autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
			sendEmail: async () => ({ ok: true })
		};

		const confirmOptions = stripStripeAccountHeader ? {} : { stripeAccount: targetStripeAccountId };

		// Scenario A: Paid PaymentIntent -> unpurchased unavailable domain -> connected-account refund settlement.
		const refundDomain = `refund-verify-${randSuffix}.bike`;
		const createdRefundPi = await createDomainPaymentIntentForGroup({
			serviceSupabase: pgSupabase,
			group,
			userId,
			payload: { domain: refundDomain, contactInformation },
			url: new URL('https://3fp.org/api/groups/rollout-verify/domains/create-payment-intent'),
			deps: sharedDeps
		});
		if (!createdRefundPi.ok) {
			throw new Error(`Refund scenario PaymentIntent admission failed: ${createdRefundPi.error}`);
		}

		const confirmedRefundPi = await instrumented.client.paymentIntents.confirm(
			createdRefundPi.paymentIntentId,
			{
				payment_method: 'pm_card_visa',
				return_url:
					'https://3fp.org/groups/rollout-verify/manage/presence?view=address&domain_payment=return'
			},
			confirmOptions
		);
		if (cleanText(confirmedRefundPi?.status) !== 'succeeded') {
			throw new Error(
				`Expected test PaymentIntent to succeed with pm_card_visa (got ${confirmedRefundPi?.status}).`
			);
		}

		const staleBeforeIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		runPsqlSync(
			isolatedDbUrl,
			`UPDATE public.group_site_domain_orders SET status = 'registering', paid_at = '${staleBeforeIso}', updated_at = '${staleBeforeIso}' WHERE id = '${createdRefundPi.order.id}';`
		);

		const refundRecovery = await recoverOrRefundDomainOrder({
			serviceSupabase: pgSupabase,
			groupId,
			orderId: createdRefundPi.order.id,
			mode: 'auto',
			deps: sharedDeps
		});
		if (!refundRecovery.ok || refundRecovery.action !== 'refunded') {
			throw new Error(
				`Expected unavailable unpurchased order to settle refund (got ${JSON.stringify({
					ok: refundRecovery.ok,
					action: refundRecovery.action
				})}).`
			);
		}

		// Scenario B: Paid PaymentIntent -> crash after registrar purchase before saving vercel_order_id -> stale-claim recovery without double-buying.
		const crashDomain = `crash-reconcile-${randSuffix}.bike`;
		const createdCrashPi = await createDomainPaymentIntentForGroup({
			serviceSupabase: pgSupabase,
			group,
			userId,
			payload: { domain: crashDomain, contactInformation },
			url: new URL('https://3fp.org/api/groups/rollout-verify/domains/create-payment-intent'),
			deps: sharedDeps
		});
		if (!createdCrashPi.ok) {
			throw new Error(`Crash scenario PaymentIntent admission failed: ${createdCrashPi.error}`);
		}

		const confirmedCrashPi = await instrumented.client.paymentIntents.confirm(
			createdCrashPi.paymentIntentId,
			{
				payment_method: 'pm_card_visa',
				return_url:
					'https://3fp.org/groups/rollout-verify/manage/presence?view=address&domain_payment=return'
			},
			confirmOptions
		);
		if (cleanText(confirmedCrashPi?.status) !== 'succeeded') {
			throw new Error(
				`Expected crash scenario PaymentIntent to succeed (got ${confirmedCrashPi?.status}).`
			);
		}

		failRegistrarIdSaveOnce = true;
		const tCrash = new Date();
		let caughtSaveFailure = false;
		try {
			await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: createdCrashPi.paymentIntentId,
				deps: { ...sharedDeps, now: tCrash }
			});
		} catch (err) {
			caughtSaveFailure = err?.code === 'REGISTRAR_ORDER_ID_SAVE_FAILED';
			if (!caughtSaveFailure) throw err;
		}
		if (!caughtSaveFailure) {
			throw new Error('Expected REGISTRAR_ORDER_ID_SAVE_FAILED on simulated post-purchase crash.');
		}

		const tAfterLease = new Date(tCrash.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 5_000);
		const sweepOutcome = await recoverStaleDomainOrders({
			serviceSupabase: pgSupabase,
			limit: 5,
			deps: { ...sharedDeps, now: tAfterLease }
		});
		if (sweepOutcome.recovered !== 1 || simulatedBuyCalls !== 1) {
			throw new Error(
				`Expected stale-lease sweep to recover without repurchasing (recovered=${sweepOutcome.recovered}, buyCalls=${simulatedBuyCalls}).`
			);
		}

		// Clean up the Scenario B test charge on Stripe so zero unrefunded test charges remain.
		const cleanupRefund = await instrumented.client.refunds.create(
			{
				payment_intent: createdCrashPi.paymentIntentId,
				reason: 'requested_by_customer'
			},
			confirmOptions
		);

		const preflightAfterTest = runDomainMigrationPreflight({ databaseUrl: isolatedDbUrl });
		const connectRecoveryGateSatisfied =
			stripeAccountScope === 'connected_account' &&
			instrumented.calls.length > 0 &&
			instrumented.calls.every((call) => call.hasStripeAccountHeader);

		return {
			ok: connectRecoveryGateSatisfied || Boolean(allowBaseSandbox),
			mode: 'verify-recovery',
			migration: DOMAIN_ADMISSION_MIGRATION_FILE,
			connect_recovery_gate_satisfied: connectRecoveryGateSatisfied,
			allow_base_sandbox: Boolean(allowBaseSandbox),
			stripe: {
				livemode: false,
				platform_account_redacted: redactProviderId(selfAccountId),
				target_account_redacted: redactProviderId(targetStripeAccountId),
				stripe_account_scope: stripeAccountScope,
				cross_account_connect_verified: connectRecoveryGateSatisfied,
				connect_header_rejection_code: connectHeaderRejectionCode,
				stripe_account_header_sent_on_all_calls:
					instrumented.calls.length > 0 &&
					instrumented.calls.every((call) => call.hasStripeAccountHeader),
				connect_oauth_note: connectRecoveryGateSatisfied
					? null
					: '3FP uses Standard OAuth Connect (/api/donations/connect/start -> connect.stripe.com/oauth/authorize), not stripe.accounts.create. Link a second test sandbox via OAuth or pass --stripe-account <acct_...> to set connect_recovery_gate_satisfied=true (or pass --allow-base-sandbox for base-sandbox-only smoke checks).'
			},
			scenarios: {
				unpurchased_refund_recovery: {
					action: refundRecovery.action,
					final_order_status: refundRecovery.order?.status || null,
					refund_settled: refundRecovery.order?.status === 'refunded'
				},
				post_purchase_crash_reconciliation: {
					registrar_buy_calls: simulatedBuyCalls,
					recovered_count: sweepOutcome.recovered,
					duplicate_buy_prevented: simulatedBuyCalls === 1,
					test_charge_cleaned_up: cleanText(cleanupRefund?.status) === 'succeeded'
				},
				post_run_preflight_recheck: {
					unreconciled_stripe_pointers: preflightAfterTest.unreconciled_stripe_pointers,
					ready_to_apply: preflightAfterTest.ready_to_apply
				}
			},
			vercel_read_only_probe: vercelReadOnlyProbe
		};
	} finally {
		runPsqlSync(trimmedDbUrl, `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE);`);
	}
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseVerifyRolloutArgs(argv, env = process.env) {
	/** @type {'preflight' | 'verify-recovery' | ''} */
	let mode = '';
	let databaseUrlEnv = 'DATABASE_URL';
	let localDatabaseUrl =
		cleanText(env.ACCOUNTING_TEST_DATABASE_URL || env.SUPABASE_DB_URL) ||
		'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
	let stripeAccountId = cleanText(env.STRIPE_TEST_CONNECTED_ACCOUNT_ID);
	let probeDomain = '';
	let allowBaseSandbox = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--preflight') {
			mode = 'preflight';
			continue;
		}
		if (arg === '--verify-recovery') {
			mode = 'verify-recovery';
			continue;
		}
		if (arg === '--allow-base-sandbox') {
			allowBaseSandbox = true;
			continue;
		}
		if (arg === '--database-url-env' && argv[i + 1]) {
			databaseUrlEnv = cleanText(argv[++i]);
			continue;
		}
		if (arg === '--local-db-url' && argv[i + 1]) {
			localDatabaseUrl = cleanText(argv[++i]);
			continue;
		}
		if (arg === '--stripe-account' && argv[i + 1]) {
			stripeAccountId = cleanText(argv[++i]);
			continue;
		}
		if (arg === '--probe-domain' && argv[i + 1]) {
			probeDomain = cleanText(argv[++i]);
			continue;
		}
		throw new Error(
			`Unknown or incomplete argument "${arg}". Supported flags: --preflight [--database-url-env VAR] | --verify-recovery [--local-db-url URL] [--stripe-account acct_...] [--probe-domain example.org] [--allow-base-sandbox]`
		);
	}

	if (!mode) {
		throw new Error(
			'Specify either --preflight (read-only production/staging check before applying 20261202220000) or --verify-recovery (test-mode Stripe/Vercel recovery verification).'
		);
	}

	return {
		mode,
		databaseUrl: cleanText(env[databaseUrlEnv]),
		localDatabaseUrl,
		stripeSecretKey: cleanText(env.STRIPE_SECRET_KEY),
		stripeAccountId,
		vercelApiToken: cleanText(env.VERCEL_API_TOKEN),
		probeDomain,
		allowBaseSandbox
	};
}

/**
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   stdout?: (line: string) => void,
 *   stderr?: (line: string) => void,
 *   repoRoot?: string
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runVerifyRolloutCli(argv, options = {}) {
	const writeStdout = options.stdout ?? ((line) => console.log(line));
	const writeStderr = options.stderr ?? ((line) => console.error(line));
	const env = options.env ?? process.env;

	try {
		const parsed = parseVerifyRolloutArgs(argv, env);
		if (parsed.mode === 'preflight') {
			const report = runDomainMigrationPreflight({ databaseUrl: parsed.databaseUrl });
			writeStdout(JSON.stringify(report, null, 2));
			return report.ok ? 0 : 1;
		}
		const report = await runDomainTestModeRecoveryVerification({
			localDatabaseUrl: parsed.localDatabaseUrl,
			stripeSecretKey: parsed.stripeSecretKey,
			stripeAccountId: parsed.stripeAccountId,
			vercelApiToken: parsed.vercelApiToken,
			probeDomain: parsed.probeDomain,
			allowBaseSandbox: parsed.allowBaseSandbox,
			repoRoot: options.repoRoot
		});
		writeStdout(JSON.stringify(report, null, 2));
		return report.ok ? 0 : 1;
	} catch (err) {
		writeStderr(
			JSON.stringify(
				{
					ok: false,
					error: redactSensitiveText(err instanceof Error ? err.message : String(err))
				},
				null,
				2
			)
		);
		return 1;
	}
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	runVerifyRolloutCli(process.argv.slice(2), { repoRoot }).then((code) => {
		process.exitCode = code;
	});
}
