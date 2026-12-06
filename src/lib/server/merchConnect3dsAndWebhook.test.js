import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path, { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import Stripe from 'stripe';
import { createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const CONNECT_ACCOUNT_ID = 'acct_connect_3ds_main';
const PUBLISHABLE_PLACEHOLDER = 'pub-connect-placeholder';
const WEBHOOK_MAIN_SECRET = 'webhook-signing-main-placeholder';
const WEBHOOK_CONNECT_SECRET = 'webhook-signing-connect-placeholder';

/** @type {any} */
globalThis.__merchBrowserHarness = {
	serviceSupabase: null,
	requestSupabase: null,
	sessionUser: null,
	accessToken: null,
	/** @type {any[]} */
	sentEmails: [],
	failEmailAttemptsRemaining: 0,
	stripeClient: null,
	/** @type {typeof fetch | null} */
	fetchOverride: null
};

const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	if (url.includes('api.printful.com') && globalThis.__merchBrowserHarness.fetchOverride) {
		return globalThis.__merchBrowserHarness.fetchOverride(input, init);
	}
	return nativeFetch(input, init);
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(specifier, context);
		}
		const normalizedSpecifier = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const PUBLIC_URL_BASE = "https://3fp.org";',
					'export const PUBLIC_SUPABASE_URL = "https://example.supabase.co";',
					'export const PUBLIC_SUPABASE_ANON_KEY = "anon-placeholder";',
					`export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ${JSON.stringify(PUBLISHABLE_PLACEHOLDER)};`,
					'export const TURNSTILE_ENABLED = "false";',
					'export const SUPABASE_SERVICE_ROLE_KEY = "service-role-placeholder";',
					'export const STRIPE_SECRET_KEY = "stripe-secret-placeholder";',
					'export const STRIPE_CONNECT_STATE_SECRET = "connect-state-secret-placeholder";',
					'export const MERCH_GUEST_TOKEN_SECRET = "merch-guest-token-secret-placeholder";',
					`export const STRIPE_WEBHOOK_SECRET = ${JSON.stringify(WEBHOOK_MAIN_SECRET)};`,
					`export const STRIPE_CONNECT_WEBHOOK_SECRET = ${JSON.stringify(WEBHOOK_CONNECT_SECRET)};`,
					'export const PRINTFUL_CLIENT_ID = "printful-client-id";',
					'export const PRINTFUL_CLIENT_SECRET = "printful-client-secret";',
					'export const PRINTFUL_OAUTH_STATE_SECRET = "printful-oauth-state-secret";',
					'export const PRINTFUL_OAUTH_SCOPE = "";'
				].join('\n')
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__merchBrowserHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__merchBrowserHarness.serviceSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: globalThis.__merchBrowserHarness.accessToken, user: globalThis.__merchBrowserHarness.sessionUser, verified: Boolean(globalThis.__merchBrowserHarness.sessionUser) });'
			};
		}
		if (normalizedSpecifier === '#lib/server/email') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const sendServerEmail = async (payload, options = {}) => {',
					'  if (globalThis.__merchBrowserHarness.failEmailAttemptsRemaining > 0) {',
					'    globalThis.__merchBrowserHarness.failEmailAttemptsRemaining -= 1;',
					'    throw new Error("Simulated email transport outage");',
					'  }',
					'  globalThis.__merchBrowserHarness.sentEmails.push({ ...payload, idempotencyKey: options?.idempotencyKey || null });',
					'  return { ok: true, messageId: `msg-${globalThis.__merchBrowserHarness.sentEmails.length}` };',
					'};'
				].join('\n')
			};
		}
		if (normalizedSpecifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const getStripeClient = () => globalThis.__merchBrowserHarness.stripeClient;',
					`export const resolveStripePublishableKey = () => ${JSON.stringify(PUBLISHABLE_PLACEHOLDER)};`,
					`export const getStripePublishableKey = () => ${JSON.stringify(PUBLISHABLE_PLACEHOLDER)};`,
					'export const resolvePublicBaseUrl = (url) => url?.origin || "https://3fp.org";'
				].join(' ')
			};
		}
		if (normalizedSpecifier === '#lib/server/donations') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const finalizeDonationByPaymentIntentId = async () => ({ ok: false }); export const finalizeDonationBySessionId = async () => ({ ok: false });'
			};
		}
		if (normalizedSpecifier === '#lib/server/groupSiteDomains') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const finalizeDomainOrderByCheckoutSessionId = async () => ({ matched: false }); export const finalizeDomainOrderByPaymentIntentId = async () => ({ matched: false }); export const syncDomainPaymentMethodFromStripeEvent = async () => ({ matched: false, updated: 0 });'
			};
		}
		if (normalizedSpecifier === '#lib/server/memberships') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const handleMembershipStripeEvent = async () => ({ ok: true, matched: false });'
			};
		}
		if (normalizedSpecifier === '#lib/server/groupAccounting') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const handleStripeFinancialConnectionsRefreshWebhook = async () => ({ ok: true });'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve(ROOT_DIR, 'src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		if (specifier.startsWith('#lib/')) {
			return nextResolve(
				pathToFileURL(path.resolve(ROOT_DIR, 'src/lib', specifier.slice(5))).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const realStripeVerifier = new Stripe('stripe-secret-placeholder');

const {
	calculateMerchQuote,
	getMerchStoreBySlug,
	reconcileMerchStripeRefundEvent,
	refundMerchOrder
} = await import('./merch.js');
const { POST: quoteEndpointPost } = await import('../../routes/api/merch/quote/+server.js');
const { POST: createPaymentIntentPost } =
	await import('../../routes/api/merch/create-payment-intent/+server.js');
const { POST: updatePaymentIntentPost } =
	await import('../../routes/api/merch/update-payment-intent/+server.js');
const { POST: stripeWebhookPost } = await import('../../routes/api/stripe/webhook/+server.js');
const { load: loadCheckoutPage } = await import('../../routes/merch/checkout/+page.server.js');
const { load: loadConfirmationPage } =
	await import('../../routes/merch/confirmation/+page.server.js');

const SVG_PRODUCT_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#121417"/><rect x="48" y="48" width="504" height="504" fill="none" stroke="#f4ff00" stroke-width="12"/><text x="300" y="315" font-family="monospace" font-size="44" font-weight="900" fill="#f4ff00" text-anchor="middle">3FP SUPPLY</text></svg>'
	);

/**
 * @param {Record<string, any[]>} initialTables
 */
function createMockMerchSupabase(initialTables) {
	/** @type {Record<string, any[]>} */
	const tables = Object.fromEntries(
		Object.entries(initialTables).map(([name, rows]) => [
			name,
			rows.map((row) => structuredClone(row))
		])
	);
	if (!tables.merch_guest_order_tokens) tables.merch_guest_order_tokens = [];
	if (!tables.merch_refunds) tables.merch_refunds = [];
	if (!tables.email_delivery_idempotency) tables.email_delivery_idempotency = [];

	/** @type {Array<{ fn: string, error: any }>} */
	const rpcFailures = [];
	let autoIdCounter = 1;

	/**
	 * @param {string} table
	 */
	function createBuilder(table) {
		/** @type {Array<(row: any) => boolean>} */
		const filters = [];
		/** @type {{ column: string, ascending: boolean }[]} */
		const orders = [];
		let limitCount = Infinity;
		/** @type {'select' | 'update' | 'insert' | 'delete' | 'upsert'} */
		let mode = 'select';
		/** @type {any} */
		let mutationPayload = null;
		let upsertOnConflict = '';

		function getMatchingRows() {
			const source = tables[table] ?? [];
			let matched = source.filter((row) => filters.every((fn) => fn(row)));
			for (const order of orders.slice().reverse()) {
				matched = matched.slice().sort((left, right) => {
					const a = left?.[order.column] ?? '';
					const b = right?.[order.column] ?? '';
					if (a === b) return 0;
					const cmp = a < b ? -1 : 1;
					return order.ascending ? cmp : -cmp;
				});
			}
			if (Number.isFinite(limitCount)) {
				matched = matched.slice(0, limitCount);
			}
			return matched;
		}

		function execute() {
			const currentRows = tables[table] ?? [];
			if (mode === 'insert') {
				const toInsert = (Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload]).map(
					(entry) => ({
						id: entry.id || `${table}-${autoIdCounter++}`,
						created_at: entry.created_at || new Date().toISOString(),
						...structuredClone(entry)
					})
				);
				tables[table] = [...currentRows, ...toInsert];
				return { data: toInsert, error: null };
			}
			if (mode === 'upsert') {
				const items = Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload];
				const nextRows = [...currentRows];
				const conflictCols = upsertOnConflict
					.split(',')
					.map((c) => c.trim())
					.filter(Boolean);
				/** @type {any[]} */
				const upserted = [];
				for (const entry of items) {
					const existingIdx = nextRows.findIndex((row) => {
						if (conflictCols.length > 0) {
							return conflictCols.every(
								(col) => entry[col] !== undefined && row[col] === entry[col]
							);
						}
						return (
							(entry.id && row.id === entry.id) ||
							(entry.token_hash && row.token_hash === entry.token_hash) ||
							(entry.stripe_refund_id && row.stripe_refund_id === entry.stripe_refund_id) ||
							(entry.order_item_id &&
								row.order_item_id === entry.order_item_id &&
								row.partner_provider === entry.partner_provider)
						);
					});
					if (existingIdx >= 0) {
						nextRows[existingIdx] = { ...nextRows[existingIdx], ...structuredClone(entry) };
						upserted.push(nextRows[existingIdx]);
					} else {
						const created = {
							id: entry.id || `${table}-${autoIdCounter++}`,
							...structuredClone(entry)
						};
						nextRows.push(created);
						upserted.push(created);
					}
				}
				tables[table] = nextRows;
				return { data: upserted, error: null };
			}
			if (mode === 'update') {
				/** @type {any[]} */
				const updated = [];
				tables[table] = currentRows.map((row) => {
					if (!filters.every((fn) => fn(row))) return row;
					const next = { ...row, ...structuredClone(mutationPayload) };
					updated.push(next);
					return next;
				});
				return { data: updated, error: null };
			}
			if (mode === 'delete') {
				/** @type {any[]} */
				const removed = [];
				tables[table] = currentRows.filter((row) => {
					if (filters.every((fn) => fn(row))) {
						removed.push(row);
						return false;
					}
					return true;
				});
				return { data: removed, error: null };
			}
			return {
				data: getMatchingRows().map((row) => structuredClone(row)),
				error: null
			};
		}

		const builder = {
			select() {
				return builder;
			},
			/** @param {any} payload */
			insert(payload) {
				mode = 'insert';
				mutationPayload = payload;
				return builder;
			},
			/**
			 * @param {any} payload
			 * @param {{ onConflict?: string }} [opts]
			 */
			upsert(payload, opts = {}) {
				mode = 'upsert';
				mutationPayload = payload;
				upsertOnConflict = opts?.onConflict || '';
				return builder;
			},
			/** @param {any} payload */
			update(payload) {
				mode = 'update';
				mutationPayload = payload;
				return builder;
			},
			delete() {
				mode = 'delete';
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			eq(column, value) {
				filters.push((row) => row?.[column] === value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			neq(column, value) {
				filters.push((row) => row?.[column] !== value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any} value
			 */
			is(column, value) {
				filters.push((row) => (row?.[column] ?? null) === value);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {any[]} values
			 */
			in(column, values) {
				const allowed = new Set(values);
				filters.push((row) => allowed.has(row?.[column]));
				return builder;
			},
			/** @param {string} expr */
			or(expr) {
				const clauses = String(expr)
					.split(',')
					.map((part) => part.trim())
					.filter(Boolean);
				filters.push((row) =>
					clauses.some((clause) => {
						const [col, op, ...rest] = clause.split('.');
						const val = rest.join('.');
						if (op === 'eq') return String(row?.[col] ?? '') === val;
						return false;
					})
				);
				return builder;
			},
			/**
			 * @param {string} column
			 * @param {{ ascending?: boolean }} [opts]
			 */
			order(column, opts = {}) {
				orders.push({ column, ascending: opts.ascending !== false });
				return builder;
			},
			/** @param {number} count */
			limit(count) {
				limitCount = count;
				return builder;
			},
			async maybeSingle() {
				const result = execute();
				const rows = Array.isArray(result.data) ? result.data : [];
				return { data: rows[0] ?? null, error: null };
			},
			async single() {
				const result = execute();
				const rows = Array.isArray(result.data) ? result.data : [];
				if (!rows.length) return { data: null, error: { message: 'Row not found' } };
				return { data: rows[0], error: null };
			},
			/**
			 * @param {(value: any) => any} onFulfilled
			 * @param {(reason: any) => any} [onRejected]
			 */
			then(onFulfilled, onRejected) {
				return Promise.resolve(execute()).then(onFulfilled, onRejected);
			}
		};

		return builder;
	}

	/**
	 * @param {string} fnName
	 * @param {{ p_payload?: any }} [args]
	 */
	async function rpc(fnName, args = {}) {
		const failIdx = rpcFailures.findIndex((entry) => entry.fn === fnName || entry.fn === '*');
		if (failIdx >= 0) {
			const [injected] = rpcFailures.splice(failIdx, 1);
			return { data: null, error: injected.error };
		}

		const payload = args?.p_payload || {};
		const nowIso = new Date().toISOString();

		if (fnName === 'admit_merch_checkout_attempt') {
			const storeId = payload.store_id;
			const attemptKey = String(payload.checkout_attempt_key || '').trim();
			const idempKey = String(payload.stripe_idempotency_key || '').trim();
			const orderInput = payload.order || {};
			const itemsInput = Array.isArray(payload.items) ? payload.items : [];
			const existing = tables.merch_orders.find(
				(row) => row.store_id === storeId && row.checkout_attempt_key === attemptKey
			);
			if (existing) {
				const existingItems = tables.merch_order_items.filter(
					(item) => item.order_id === existing.id
				);
				if (
					existing.payment_status === 'paid' ||
					['paid', 'processing', 'fulfilled', 'refunded'].includes(existing.status)
				) {
					return {
						data: {
							action: 'already_paid',
							order: structuredClone(existing),
							items_count: existingItems.length
						},
						error: null
					};
				}
				return {
					data: {
						action: 'existing',
						order: structuredClone(existing),
						items_count: existingItems.length
					},
					error: null
				};
			}

			const createdOrder = {
				id: `order-${autoIdCounter++}`,
				status: 'pending',
				payment_status: 'unpaid',
				fulfillment_status: 'not_started',
				checkout_state: 'creating_intent',
				checkout_attempt_key: attemptKey,
				stripe_payment_intent_id: null,
				stripe_checkout_session_id: null,
				email_customer_sent_at: null,
				email_admin_sent_at: null,
				paid_at: null,
				created_at: nowIso,
				updated_at: nowIso,
				...structuredClone(orderInput),
				checkout_metadata: {
					...(orderInput.checkout_metadata || {}),
					stripe_idempotency_key: idempKey,
					admitted_at: nowIso
				}
			};
			tables.merch_orders.push(createdOrder);
			for (const item of itemsInput) {
				tables.merch_order_items.push({
					id: `merch_order_items-${autoIdCounter++}`,
					order_id: createdOrder.id,
					created_at: nowIso,
					...structuredClone(item)
				});
			}
			return {
				data: {
					action: 'created',
					order: structuredClone(createdOrder),
					items_count: itemsInput.length
				},
				error: null
			};
		}

		if (fnName === 'bind_merch_order_payment_reference') {
			const order = tables.merch_orders.find((row) => row.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			if (payload.stripe_payment_intent_id) {
				order.stripe_payment_intent_id = payload.stripe_payment_intent_id;
			}
			if (payload.stripe_checkout_session_id) {
				order.stripe_checkout_session_id = payload.stripe_checkout_session_id;
			}
			if (payload.stripe_connected_account_id) {
				order.stripe_connected_account_id = payload.stripe_connected_account_id;
			}
			if (order.payment_status !== 'paid') order.checkout_state = 'ready';
			order.updated_at = nowIso;

			const guestToken = payload.guest_token;
			if (guestToken?.token_hash && guestToken?.email_hash && guestToken?.expires_at) {
				tables.merch_guest_order_tokens.push({
					id: `mgt-row-${autoIdCounter++}`,
					token_hash: guestToken.token_hash,
					order_id: order.id,
					email_hash: guestToken.email_hash,
					expires_at: guestToken.expires_at,
					revoked_at: null,
					created_at: nowIso
				});
			}
			return { data: { ok: true, order: structuredClone(order) }, error: null };
		}

		if (fnName === 'stage_merch_order_reprice') {
			const order = tables.merch_orders.find((row) => row.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			order.checkout_state = 'repricing';
			order.checkout_metadata = {
				...(order.checkout_metadata || {}),
				pending_reprice: {
					reprice_idempotency_key: payload.reprice_idempotency_key,
					quote_version: payload.quote_version,
					quote_expires_at: payload.quote_expires_at,
					order_patch: structuredClone(payload.order_patch || {}),
					items: structuredClone(payload.items || []),
					staged_at: nowIso
				}
			};
			order.updated_at = nowIso;
			return { data: { action: 'staged', order: structuredClone(order) }, error: null };
		}

		if (fnName === 'commit_merch_order_reprice') {
			const order = tables.merch_orders.find((row) => row.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			const staged = order.checkout_metadata?.pending_reprice;
			if (!staged) return { data: null, error: { message: 'No staged reprice found' } };
			Object.assign(order, structuredClone(staged.order_patch || {}), {
				status: 'pending',
				payment_status: 'unpaid',
				checkout_state: 'ready',
				quote_version: staged.quote_version,
				quote_expires_at: staged.quote_expires_at,
				stripe_payment_intent_id:
					payload.stripe_payment_intent_id || order.stripe_payment_intent_id,
				updated_at: nowIso
			});
			const nextMeta = { ...(order.checkout_metadata || {}) };
			delete nextMeta.pending_reprice;
			nextMeta.last_committed_quote_version = staged.quote_version;
			if (staged.reprice_idempotency_key) {
				nextMeta.stripe_idempotency_key = staged.reprice_idempotency_key;
			}
			order.checkout_metadata = nextMeta;

			tables.merch_order_items = tables.merch_order_items.filter(
				(item) => item.order_id !== order.id
			);
			for (const item of staged.items || []) {
				tables.merch_order_items.push({
					id: `merch_order_items-${autoIdCounter++}`,
					order_id: order.id,
					created_at: nowIso,
					...structuredClone(item)
				});
			}

			const guestToken = payload.guest_token;
			if (guestToken?.token_hash && guestToken?.email_hash && guestToken?.expires_at) {
				tables.merch_guest_order_tokens.push({
					id: `mgt-row-${autoIdCounter++}`,
					token_hash: guestToken.token_hash,
					order_id: order.id,
					email_hash: guestToken.email_hash,
					expires_at: guestToken.expires_at,
					revoked_at: null,
					created_at: nowIso
				});
			}
			return { data: { action: 'committed', order: structuredClone(order) }, error: null };
		}

		if (fnName === 'claim_merch_order_side_effect') {
			const order = tables.merch_orders.find((row) => row.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			const effectKey = String(payload.effect_key || '').trim();
			const op = String(payload.operation || 'claim')
				.trim()
				.toLowerCase();
			const leaseSecs = Math.max(15, Math.min(900, Number(payload.lease_seconds || 120)));

			order.checkout_metadata = order.checkout_metadata || {};
			order.checkout_metadata.side_effects = order.checkout_metadata.side_effects || {};
			const existingEffect = order.checkout_metadata.side_effects[effectKey] || {};

			if (op === 'complete') {
				order.checkout_metadata.side_effects[effectKey] = {
					...existingEffect,
					status: 'completed',
					completed_at: nowIso,
					lease_until: null,
					last_error: null
				};
				if (effectKey === 'email_customer' && !order.email_customer_sent_at) {
					order.email_customer_sent_at = nowIso;
				}
				if (effectKey === 'email_admin' && !order.email_admin_sent_at) {
					order.email_admin_sent_at = nowIso;
				}
				return { data: { ok: true, status: 'completed' }, error: null };
			}

			if (op === 'release') {
				order.checkout_metadata.side_effects[effectKey] = {
					...existingEffect,
					status: 'failed',
					lease_until: null,
					failed_at: nowIso,
					last_error: payload.error_message || null
				};
				return { data: { ok: true, status: 'failed' }, error: null };
			}

			if (
				existingEffect.status === 'completed' ||
				(effectKey === 'email_customer' && order.email_customer_sent_at) ||
				(effectKey === 'email_admin' && order.email_admin_sent_at)
			) {
				return { data: { claimed: false, reason: 'already_completed' }, error: null };
			}

			const nextLeaseIso = new Date(Date.now() + leaseSecs * 1000).toISOString();
			const attempts = Number(existingEffect.attempts || 0) + 1;
			order.checkout_metadata.side_effects[effectKey] = {
				...existingEffect,
				status: 'in_progress',
				claimed_at: nowIso,
				lease_until: nextLeaseIso,
				attempts
			};
			return { data: { claimed: true, attempts, lease_until: nextLeaseIso }, error: null };
		}

		const params = /** @type {Record<string, any>} */ (args || {});
		const rpcNowIso =
			typeof params.p_now === 'string' && params.p_now.trim() ? params.p_now.trim() : nowIso;

		if (fnName === 'claim_merch_order_refund') {
			const orderId = String(params.p_order_id || '').trim();
			const order = tables.merch_orders.find((row) => row.id === orderId);
			if (!order) return { data: null, error: { message: 'Order not found.' } };
			const orderRefunds = tables.merch_refunds.filter((r) => r.order_id === orderId);
			const reservedCents = orderRefunds
				.filter((r) => r.status === 'succeeded' || r.status === 'pending')
				.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0);
			const remainingCents = Number(order.total_cents || 0) - reservedCents;
			const amountCents =
				params.p_requested_amount_cents === null || params.p_requested_amount_cents === undefined
					? remainingCents
					: Number(params.p_requested_amount_cents);
			if (amountCents <= 0 || amountCents > remainingCents) {
				return { data: null, error: { message: 'Refund amount exceeds remaining balance.' } };
			}
			const newId = `00000000-0000-4000-8000-${String(autoIdCounter++).padStart(12, '0')}`;
			const cleanKey = String(params.p_idempotency_key || '').trim() || null;
			const created = {
				id: newId,
				order_id: orderId,
				stripe_refund_id: null,
				amount_cents: amountCents,
				reason: params.p_reason || null,
				status: 'pending',
				idempotency_key: cleanKey || `merch-refund:${newId}`,
				caller_supplied_key: Boolean(cleanKey),
				request_fingerprint: String(params.p_request_fingerprint || ''),
				claimed_at: rpcNowIso,
				stripe_requested_at: null,
				completed_at: null,
				email_status: 'pending',
				email_claimed_at: null,
				email_sent_at: null,
				email_message_id: null,
				email_error: null,
				error_message: null,
				created_at: rpcNowIso,
				updated_at: rpcNowIso
			};
			tables.merch_refunds.push(created);
			return {
				data: {
					action: 'claimed',
					order: structuredClone(order),
					refund: structuredClone(created),
					fully_refunded: false
				},
				error: null
			};
		}

		if (fnName === 'mark_merch_refund_stripe_requested') {
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === params.p_order_id
			);
			if (!refund) return { data: null, error: { message: 'Refund claim not found.' } };
			refund.stripe_requested_at = refund.stripe_requested_at || rpcNowIso;
			refund.updated_at = rpcNowIso;
			return { data: structuredClone(refund), error: null };
		}

		if (fnName === 'finalize_merch_order_refund') {
			const order = tables.merch_orders.find((o) => o.id === params.p_order_id);
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === params.p_order_id
			);
			if (!order || !refund) return { data: null, error: { message: 'Refund claim not found.' } };
			refund.stripe_refund_id = params.p_stripe_refund_id || refund.stripe_refund_id || null;
			if (params.p_amount_cents) refund.amount_cents = Number(params.p_amount_cents);
			refund.status = refund.status === 'succeeded' ? 'succeeded' : params.p_status;
			refund.claimed_at = null;
			refund.completed_at =
				refund.status === 'succeeded' || refund.status === 'failed' ? rpcNowIso : null;
			refund.updated_at = rpcNowIso;
			const succeededCents = tables.merch_refunds
				.filter((r) => r.order_id === order.id && r.status === 'succeeded')
				.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0);
			const fullyRefunded =
				Number(order.total_cents) > 0 && succeededCents >= Number(order.total_cents);
			if (fullyRefunded) {
				order.status = 'refunded';
				order.payment_status = 'refunded';
				order.checkout_state = 'refunded';
			}
			order.updated_at = rpcNowIso;
			return {
				data: {
					order: structuredClone(order),
					refund: structuredClone(refund),
					refunded_total_cents: succeededCents,
					fully_refunded: fullyRefunded
				},
				error: null
			};
		}

		if (fnName === 'release_merch_order_refund_claim') {
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === params.p_order_id
			);
			if (refund) {
				refund.claimed_at = null;
				refund.updated_at = rpcNowIso;
			}
			return { data: refund ? structuredClone(refund) : null, error: null };
		}

		if (fnName === 'reconcile_merch_stripe_refund') {
			const cleanPi = String(params.p_payment_intent_id || '').trim() || null;
			const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
			const targetOrder = params.p_order_id
				? tables.merch_orders.find((o) => o.id === params.p_order_id)
				: cleanPi
					? tables.merch_orders.find((o) => o.stripe_payment_intent_id === cleanPi)
					: null;
			if (!targetOrder) return { data: { matched: false }, error: null };
			if (
				params.p_connected_account_id &&
				targetOrder.stripe_connected_account_id &&
				targetOrder.stripe_connected_account_id !== params.p_connected_account_id
			) {
				return {
					data: null,
					error: {
						message: 'Connected Stripe account mismatch for merch order refund reconciliation.'
					}
				};
			}
			const orderRefunds = tables.merch_refunds.filter((r) => r.order_id === targetOrder.id);
			let refund =
				orderRefunds.find((r) => r.stripe_refund_id === cleanStripeId) ||
				(params.p_merch_refund_id
					? orderRefunds.find((r) => r.id === params.p_merch_refund_id)
					: null) ||
				null;
			if (refund) {
				refund.stripe_refund_id = cleanStripeId || refund.stripe_refund_id;
				if (params.p_amount_cents) refund.amount_cents = Number(params.p_amount_cents);
				refund.status = refund.status === 'succeeded' ? 'succeeded' : params.p_status;
				refund.completed_at =
					refund.status === 'succeeded' || refund.status === 'failed'
						? refund.completed_at || rpcNowIso
						: null;
				refund.updated_at = rpcNowIso;
			} else {
				refund = {
					id:
						params.p_merch_refund_id ||
						`00000000-0000-4000-8000-${String(autoIdCounter++).padStart(12, '0')}`,
					order_id: targetOrder.id,
					stripe_refund_id: cleanStripeId,
					amount_cents: Number(params.p_amount_cents || 0),
					reason: params.p_reason || null,
					status: params.p_status,
					idempotency_key: params.p_idempotency_key || `stripe-webhook:${cleanStripeId}`,
					email_status: 'pending',
					email_sent_at: null,
					completed_at:
						params.p_status === 'succeeded' || params.p_status === 'failed' ? rpcNowIso : null,
					created_at: rpcNowIso,
					updated_at: rpcNowIso
				};
				tables.merch_refunds.push(refund);
			}
			const succeededCents = tables.merch_refunds
				.filter((r) => r.order_id === targetOrder.id && r.status === 'succeeded')
				.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0);
			const fullyRefunded =
				targetOrder.payment_status === 'refunded' ||
				(Number(targetOrder.total_cents) > 0 && succeededCents >= Number(targetOrder.total_cents));
			if (fullyRefunded) {
				targetOrder.status = 'refunded';
				targetOrder.payment_status = 'refunded';
				targetOrder.checkout_state = 'refunded';
				targetOrder.updated_at = rpcNowIso;
			}
			return {
				data: {
					matched: true,
					order: structuredClone(targetOrder),
					refund: structuredClone(refund),
					refunded_total_cents: succeededCents,
					fully_refunded: Boolean(fullyRefunded)
				},
				error: null
			};
		}

		if (fnName === 'claim_merch_refund_email') {
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === params.p_order_id
			);
			if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
			if (refund.email_sent_at || refund.email_status === 'sent') {
				return {
					data: { claimed: false, status: 'sent', refund: structuredClone(refund) },
					error: null
				};
			}
			refund.email_status = 'sending';
			refund.email_claimed_at = rpcNowIso;
			return {
				data: {
					claimed: true,
					status: 'sending',
					email_idempotency_key: `merch-refund-email:${refund.id}`,
					refund: structuredClone(refund)
				},
				error: null
			};
		}

		if (fnName === 'complete_merch_refund_email') {
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === params.p_order_id
			);
			if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
			refund.email_status = params.p_status === 'sent' ? 'sent' : 'failed';
			if (params.p_status === 'sent') refund.email_sent_at = rpcNowIso;
			return { data: structuredClone(refund), error: null };
		}

		return {
			data: null,
			error: { code: 'PGRST202', message: `Could not find function ${fnName}` }
		};
	}

	return {
		tables,
		/**
		 * @param {string} fnName
		 * @param {any} errorObj
		 */
		failNextRpc(fnName, errorObj) {
			rpcFailures.push({ fn: fnName, error: errorObj });
		},
		/** @param {string} table */
		from(table) {
			return createBuilder(table);
		},
		rpc
	};
}

function createMockConnectStripe() {
	/** @type {Map<string, any>} */
	const intents = new Map();
	/** @type {Map<string, string>} */
	const idempotencyMap = new Map();
	/** @type {any[]} */
	const calls = [];
	let seq = 1;

	return {
		intents,
		calls,
		paymentIntents: {
			/**
			 * @param {any} params
			 * @param {any} [opts]
			 */
			async create(params, opts = {}) {
				calls.push({ op: 'paymentIntents.create', params: structuredClone(params), opts });
				const scopedKey = opts?.idempotencyKey
					? `${opts?.stripeAccount || 'platform'}:${opts.idempotencyKey}`
					: '';
				if (scopedKey && idempotencyMap.has(scopedKey)) {
					const existingId = idempotencyMap.get(scopedKey) || '';
					return structuredClone(intents.get(existingId));
				}
				const n = seq++;
				const id = `intent_connect_3ds_${n}`;
				const pi = {
					id,
					object: 'payment_intent',
					amount: params.amount,
					amount_received: 0,
					currency: String(params.currency || 'usd').toLowerCase(),
					status: 'requires_payment_method',
					client_secret: `csecret_connect_3ds_${n}`,
					receipt_email: params.receipt_email || null,
					shipping: params.shipping ? structuredClone(params.shipping) : null,
					metadata: structuredClone(params.metadata || {}),
					stripeAccount: opts?.stripeAccount || null,
					latest_charge: null
				};
				intents.set(id, pi);
				if (scopedKey) idempotencyMap.set(scopedKey, id);
				return structuredClone(pi);
			},
			/**
			 * @param {string} id
			 * @param {any} params
			 * @param {any} [opts]
			 */
			async update(id, params, opts = {}) {
				calls.push({ op: 'paymentIntents.update', id, params: structuredClone(params), opts });
				const pi = intents.get(id);
				if (!pi) throw new Error(`No such payment_intent: ${id}`);
				if (pi.status === 'canceled') {
					throw new Error('This PaymentIntent cannot be updated because it has been canceled.');
				}
				if (params.amount !== undefined) pi.amount = params.amount;
				if (params.currency !== undefined) pi.currency = String(params.currency).toLowerCase();
				if (params.receipt_email !== undefined) pi.receipt_email = params.receipt_email;
				if (params.shipping !== undefined) pi.shipping = structuredClone(params.shipping);
				if (params.metadata !== undefined) {
					pi.metadata = { ...(pi.metadata || {}), ...structuredClone(params.metadata) };
				}
				return structuredClone(pi);
			},
			/**
			 * @param {string} id
			 * @param {any} [params]
			 * @param {any} [opts]
			 */
			async retrieve(id, params = {}, opts = {}) {
				const stripeAccount = opts?.stripeAccount || params?.stripeAccount || null;
				calls.push({ op: 'paymentIntents.retrieve', id, stripeAccount });
				const pi = intents.get(id);
				if (!pi) throw new Error(`No such payment_intent: ${id}`);
				return structuredClone(pi);
			},
			/**
			 * @param {string} id
			 * @param {any} [params]
			 * @param {any} [opts]
			 */
			async cancel(id, params = {}, opts = {}) {
				const stripeAccount = opts?.stripeAccount || params?.stripeAccount || null;
				calls.push({ op: 'paymentIntents.cancel', id, stripeAccount });
				const pi = intents.get(id);
				if (!pi) throw new Error(`No such payment_intent: ${id}`);
				pi.status = 'canceled';
				return structuredClone(pi);
			}
		},
		webhooks: {
			/**
			 * @param {string | Buffer} rawBody
			 * @param {string} signature
			 * @param {string} secret
			 */
			constructEvent(rawBody, signature, secret) {
				return realStripeVerifier.webhooks.constructEvent(rawBody, signature, secret);
			}
		}
	};
}

function buildBaseMerchTables({ variantPriceCents = 6500 } = {}) {
	return {
		merch_stores: [
			{
				id: 'store-main',
				slug: 'main',
				name: '3 Feet Please Supply',
				group_id: null,
				is_active: true,
				printful_enabled: true,
				printful_store_id: 7788
			}
		],
		donation_accounts: [
			{
				id: 'main',
				recipient_type: 'organization',
				group_id: null,
				stripe_account_id: CONNECT_ACCOUNT_ID,
				charges_enabled: true
			}
		],
		merch_partner_accounts: [
			{
				id: 'partner-pf-1',
				store_id: 'store-main',
				partner_provider: 'printful',
				access_token: 'pf-access-valid',
				refresh_token: 'pf-refresh-valid',
				access_token_expires_at: '2099-01-01T00:00:00.000Z',
				refresh_token_expires_at: '2099-06-01T00:00:00.000Z',
				connected_at: '2026-11-01T00:00:00.000Z',
				disconnected_at: null,
				last_error: null
			}
		],
		merch_tax_settings: [
			{
				store_id: 'store-main',
				mode: 'none',
				flat_rate_bps: 0,
				notes: null
			}
		],
		merch_fulfillment_methods: [
			{
				id: 'method-pickup',
				store_id: 'store-main',
				name: 'Tempe Ride Pickup',
				method_type: 'pickup',
				requires_address: false,
				base_fee_cents: 0,
				sort_order: 0,
				is_active: true
			}
		],
		merch_shipping_rules: [],
		merch_products: [
			{
				id: 'prod-jersey',
				store_id: 'store-main',
				slug: 'high-vis-peloton-jersey',
				name: 'High-Vis Peloton Jersey',
				description: 'Breathable jersey with 3FP reflective rear print.',
				image_url: SVG_PRODUCT_IMAGE,
				status: 'active',
				sort_order: 1,
				metadata: {},
				created_at: '2026-11-01T00:00:00.000Z'
			}
		],
		merch_product_variants: [
			{
				id: 'var-jersey-m',
				product_id: 'prod-jersey',
				name: 'High-Vis Peloton Jersey / M',
				sku: '3FP-JERSEY-M',
				option_values: { Size: 'M' },
				price_cents: variantPriceCents,
				cost_cents: 1450,
				partner_provider: 'printful',
				partner_variant_ref: JSON.stringify({
					version: 2,
					catalogVariantId: 4012,
					syncVariantId: 8801
				}),
				catalog_variant_id: 4012,
				is_active: true,
				sort_order: 1,
				created_at: '2026-11-01T00:00:00.000Z'
			}
		],
		merch_orders: [],
		merch_order_items: [],
		merch_dispatch_jobs: [],
		merch_guest_order_tokens: [],
		merch_refunds: []
	};
}

async function launchChromium() {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-software-rasterizer',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) return null;
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/**
 * @param {http.IncomingMessage} req
 */
async function readNodeRequestBody(req) {
	/** @type {Buffer[]} */
	const chunks = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

/**
 * @param {http.IncomingMessage} req
 * @param {string} origin
 */
async function toWebRequest(req, origin) {
	const url = new URL(req.url || '/', origin);
	const headers = new Headers();
	for (const [key, val] of Object.entries(req.headers)) {
		if (Array.isArray(val)) {
			for (const entry of val) headers.append(key, entry);
		} else if (typeof val === 'string') {
			headers.set(key, val);
		}
	}
	const method = (req.method || 'GET').toUpperCase();
	const body = method === 'GET' || method === 'HEAD' ? undefined : await readNodeRequestBody(req);
	return {
		url,
		request: new Request(url.toString(), {
			method,
			headers,
			body: body ? new Uint8Array(body) : undefined
		})
	};
}

/** @type {any} */
let sharedServer = null;

before(async () => {
	const virtualModules = {
		'$app/env': `
			export const browser = true;
			export const dev = true;
		`,
		'$app/env/public': `
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ${JSON.stringify(PUBLISHABLE_PLACEHOLDER)};
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = true;
			export const building = false;
			export const version = 'test';
		`,
		'$app/navigation': `
			export const goto = async (href) => {
				window.location.assign(String(href));
			};
			export const refreshAll = async () => {
				if (typeof window.__REFRESH_ROUTE_DATA === 'function') {
					await window.__REFRESH_ROUTE_DATA();
				}
			};
			export const invalidate = async () => {};
			export const invalidateAll = async () => {
				if (typeof window.__REFRESH_ROUTE_DATA === 'function') {
					await window.__REFRESH_ROUTE_DATA();
				}
			};
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
			export const replaceState = () => {};
			export const pushState = () => {};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
			export const applyAction = async () => {};
			export const deserialize = (x) => JSON.parse(x);
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				},
				get params() {
					return globalThis.__PAGE_PARAMS ?? {};
				},
				get data() {
					return globalThis.__ROUTE_STATE?.pageData ?? globalThis.__INITIAL_PAGE_DATA ?? {};
				},
				get route() {
					return { id: globalThis.__ROUTE_ID ?? '/' };
				}
			};
		`,
		'@stripe/stripe-js': `
			export async function loadStripe(publishableKey, options = {}) {
				window.__STRIPE_CALLS = window.__STRIPE_CALLS || {
					loadStripe: [],
					elementsInit: [],
					elementsUpdates: [],
					submits: 0,
					confirmCalls: []
				};
				window.__STRIPE_CALLS.loadStripe.push({
					publishableKey,
					stripeAccount: options?.stripeAccount || null
				});

				return {
					elements(initOpts = {}) {
						let currentAmount = initOpts?.amount ?? 0;
						let currentClientSecret = initOpts?.clientSecret || '';
						window.__STRIPE_CALLS.elementsInit.push({ ...initOpts });
						return {
							__getClientSecret() {
								return currentClientSecret;
							},
							create(type) {
								let mountedEl = null;
								return {
									mount(host) {
										const el = typeof host === 'string' ? document.querySelector(host) : host;
										if (!el) return;
										mountedEl = el;
										el.innerHTML = [
											'<div data-testid="mock-stripe-payment-element" style="border: 2px solid #27272a; background: #09090b; padding: 14px; color: #f8f5dd; font-family: inherit;">',
											'<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; font-size:11px; font-weight:800; letter-spacing:0.14em; text-transform:uppercase; color:#f4ff00;">',
											'<span>Stripe Connect Test Card</span>',
											'<span>3DS Capable</span>',
											'</div>',
											'<div style="display:grid; gap:8px;">',
											'<div style="border:1px solid #3f3f46; padding:10px 12px; font-size:14px; background:#121417;">4242 •••• •••• 3155 &nbsp;·&nbsp; 12 / 30 &nbsp;·&nbsp; CVC 315</div>',
											'</div>',
											'</div>'
										].join('');
									},
									destroy() {
										if (mountedEl) mountedEl.innerHTML = '';
									}
								};
							},
							async fetchUpdates() {
								window.__STRIPE_CALLS.fetchUpdates = (window.__STRIPE_CALLS.fetchUpdates || 0) + 1;
								return {};
							},
							async update(patch = {}) {
								if (patch?.amount !== undefined) {
									currentAmount = patch.amount;
								}
								window.__STRIPE_CALLS.elementsUpdates.push({ ...patch });
							},
							async submit() {
								window.__STRIPE_CALLS.submits += 1;
								return {};
							}
						};
					},
					async confirmPayment(confirmArgs = {}) {
						const resolvedClientSecret =
							confirmArgs?.clientSecret ||
							confirmArgs?.elements?.__getClientSecret?.() ||
							'';
						const record = {
							clientSecret: resolvedClientSecret,
							returnUrl: confirmArgs?.confirmParams?.return_url || '',
							redirect: confirmArgs?.redirect || 'always'
						};
						window.__STRIPE_CALLS.confirmCalls.push(record);
						const resp = await fetch('/__stripe_client/confirm', {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({
								stripeAccount: options?.stripeAccount || null,
								clientSecret: record.clientSecret,
								returnUrl: record.returnUrl
							})
						});
						const result = await resp.json();
						if (result?.error) {
							return { error: result.error };
						}
						if (result?.redirectUrl) {
							window.location.assign(result.redirectUrl);
							await new Promise((resolveRedirect) => setTimeout(resolveRedirect, 50));
							return {};
						}
						return { paymentIntent: result?.paymentIntent || null };
					}
				};
			}
		`,
		'virtual:merch-checkout-entry': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchLayout from '/src/routes/merch/+layout.svelte';
			import CheckoutPage from '/src/routes/merch/checkout/+page.svelte';

			const checkoutChildren = createRawSnippet(() => ({
				render: () => '<div id="merch-checkout-slot"></div>',
				setup(target) {
					mount(CheckoutPage, {
						target,
						props: { data: window.__INITIAL_PAGE_DATA }
					});
					return () => {};
				}
			}));

			const rootChildren = createRawSnippet(() => ({
				render: () => '<div id="merch-layout-slot"></div>',
				setup(target) {
					mount(MerchLayout, {
						target,
						props: { data: window.__INITIAL_PAGE_DATA, children: checkoutChildren }
					});
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: {
					data: { user: null, userProfile: null, ownedGroups: [], claimedCodes: [] },
					children: rootChildren
				}
			});
			window.__TEST_READY = true;
		`,
		'virtual:ConfirmationHost.svelte': `
			<script>
				import ConfirmationPage from '/src/routes/merch/confirmation/+page.svelte';
				let pageData = $state(window.__INITIAL_PAGE_DATA);
				window.__ROUTE_STATE = {
					get pageData() {
						return pageData;
					}
				};
				window.__REFRESH_ROUTE_DATA = async () => {
					const resp = await fetch('/__page_data/confirmation' + window.location.search, {
						headers: { accept: 'application/json' }
					});
					const nextData = await resp.json();
					pageData = nextData;
				};
			</script>
			<ConfirmationPage data={pageData} />
		`,
		'virtual:merch-confirmation-entry': `
			import { createRawSnippet, mount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchLayout from '/src/routes/merch/+layout.svelte';
			import ConfirmationHost from 'virtual:ConfirmationHost.svelte';

			const confirmChildren = createRawSnippet(() => ({
				render: () => '<div id="merch-confirm-slot"></div>',
				setup(target) {
					mount(ConfirmationHost, { target });
					return () => {};
				}
			}));

			const rootChildren = createRawSnippet(() => ({
				render: () => '<div id="merch-layout-slot"></div>',
				setup(target) {
					mount(MerchLayout, {
						target,
						props: { data: window.__INITIAL_PAGE_DATA, children: confirmChildren }
					});
					return () => {};
				}
			}));

			mount(RootLayout, {
				target: document.getElementById('app'),
				props: {
					data: { user: null, userProfile: null, ownedGroups: [], claimedCodes: [] },
					children: rootChildren
				}
			});
			window.__TEST_READY = true;
		`
	};

	const cacheParent = resolve(ROOT_DIR, '.cache');
	mkdirSync(cacheParent, { recursive: true });
	const viteCacheDir = mkdtempSync(resolve(cacheParent, 'vite-merch-3ds-'));

	/** @type {import('vite').ViteDevServer | null} */
	let vite = null;
	/** @type {((args: { stripeAccount: string | null, clientSecret: string, returnUrl: string }) => Promise<any>) | null} */
	let confirmHandler = null;
	let expireNextUpdateOnce = false;
	let clientIpSeq = 1;
	let currentClientIp = '203.0.113.10';

	/**
	 * @param {http.IncomingMessage} req
	 * @param {string} origin
	 */
	async function buildSvelteKitEvent(req, origin) {
		const { url, request } = await toWebRequest(req, origin);
		/** @type {Record<string, string>} */
		const responseHeaders = {};
		const fetchImpl =
			globalThis.__merchBrowserHarness.fetchOverride ||
			/** @type {typeof fetch} */ (
				async () =>
					new Response(JSON.stringify({ error: 'Unexpected external fetch' }), { status: 500 })
			);
		return {
			url,
			request,
			fetch: fetchImpl,
			cookies: {
				get: () => undefined,
				set: () => {},
				delete: () => {}
			},
			getClientAddress: () => currentClientIp,
			/** @param {Record<string, string>} nextHeaders */
			setHeaders(nextHeaders) {
				Object.assign(responseHeaders, nextHeaders);
			},
			responseHeaders
		};
	}

	const server = http.createServer(async (req, res) => {
		try {
			if (!vite) {
				res.statusCode = 503;
				res.end('Vite not ready');
				return;
			}
			const address = server.address();
			const port = address && typeof address === 'object' ? address.port : 80;
			const origin = `http://127.0.0.1:${port}`;
			const parsedUrl = new URL(req.url || '/', origin);

			if (req.method === 'POST' && parsedUrl.pathname === '/api/merch/quote') {
				const event = await buildSvelteKitEvent(req, origin);
				const webResp = await quoteEndpointPost(/** @type {any} */ (event));
				res.statusCode = webResp.status;
				webResp.headers.forEach((v, k) => res.setHeader(k, v));
				res.end(Buffer.from(await webResp.arrayBuffer()));
				return;
			}

			if (req.method === 'POST' && parsedUrl.pathname === '/api/merch/create-payment-intent') {
				const event = await buildSvelteKitEvent(req, origin);
				const webResp = await createPaymentIntentPost(/** @type {any} */ (event));
				res.statusCode = webResp.status;
				webResp.headers.forEach((v, k) => res.setHeader(k, v));
				res.end(Buffer.from(await webResp.arrayBuffer()));
				return;
			}

			if (req.method === 'POST' && parsedUrl.pathname === '/api/merch/update-payment-intent') {
				const event = await buildSvelteKitEvent(req, origin);
				if (expireNextUpdateOnce) {
					expireNextUpdateOnce = false;
					const origBody = await event.request.json();
					const store = await getMerchStoreBySlug(origBody.storeSlug || 'main');
					const expiredQuoteRes = await calculateMerchQuote({
						storeId: store.id,
						items: origBody.items ?? [],
						manualFulfillmentMethodId: origBody.manualFulfillmentMethodId || null,
						printfulShippingOptionId: origBody.printfulShippingOptionId || null,
						shippingAddress: origBody.shippingAddress || {},
						donationCents: Math.max(0, Math.round(Number(origBody.donationAmount || 0) * 100)),
						now: Date.now() - 25 * 60 * 1000,
						quoteTtlMs: 15 * 60 * 1000
					});
					const expiredToken = expiredQuoteRes.ok ? expiredQuoteRes.quote.quoteToken : '';
					event.request = new Request(event.url.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ ...origBody, quoteToken: expiredToken })
					});
				}
				const webResp = await updatePaymentIntentPost(/** @type {any} */ (event));
				res.statusCode = webResp.status;
				webResp.headers.forEach((v, k) => res.setHeader(k, v));
				res.end(Buffer.from(await webResp.arrayBuffer()));
				return;
			}

			if (req.method === 'POST' && parsedUrl.pathname === '/api/stripe/webhook') {
				const event = await buildSvelteKitEvent(req, origin);
				const webResp = await stripeWebhookPost(/** @type {any} */ (event));
				res.statusCode = webResp.status;
				webResp.headers.forEach((v, k) => res.setHeader(k, v));
				res.end(Buffer.from(await webResp.arrayBuffer()));
				return;
			}

			if (req.method === 'POST' && parsedUrl.pathname === '/__stripe_client/confirm') {
				const bodyBuf = await readNodeRequestBody(req);
				const payload = JSON.parse(bodyBuf.toString('utf8') || '{}');
				const result = confirmHandler
					? await confirmHandler(payload)
					: { error: { message: 'No confirmHandler configured' } };
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json; charset=utf-8');
				res.end(JSON.stringify(result));
				return;
			}

			if (req.method === 'GET' && parsedUrl.pathname === '/__page_data/confirmation') {
				const confirmReqUrl = new URL(`/merch/confirmation${parsedUrl.search}`, origin);
				const fakeReq = Object.assign(Object.create(req), {
					url: confirmReqUrl.pathname + confirmReqUrl.search
				});
				const event = await buildSvelteKitEvent(fakeReq, origin);
				const pageData = await loadConfirmationPage(/** @type {any} */ (event));
				res.statusCode = 200;
				for (const [k, v] of Object.entries(event.responseHeaders)) {
					res.setHeader(k, v);
				}
				res.setHeader('content-type', 'application/json; charset=utf-8');
				res.end(JSON.stringify(pageData));
				return;
			}

			if (
				req.method === 'GET' &&
				(parsedUrl.pathname === '/merch/checkout' || parsedUrl.pathname === '/merch/confirmation')
			) {
				const event = await buildSvelteKitEvent(req, origin);
				const isCheckout = parsedUrl.pathname === '/merch/checkout';
				const pageData = isCheckout
					? await loadCheckoutPage(/** @type {any} */ (event))
					: await loadConfirmationPage(/** @type {any} */ (event));
				const entry = isCheckout
					? 'virtual:merch-checkout-entry'
					: 'virtual:merch-confirmation-entry';
				const serialized = JSON.stringify(pageData).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" data-mode="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>
		window.__INITIAL_PAGE_DATA = ${serialized};
		window.__PAGE_PARAMS = {};
		window.__ROUTE_ID = ${JSON.stringify(parsedUrl.pathname)};
	</script>
	<script type="module" src="/@id/__x00__${entry}"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(parsedUrl.pathname, rawHtml);
				res.statusCode = 200;
				for (const [k, v] of Object.entries(event.responseHeaders)) {
					res.setHeader(k, v);
				}
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			vite.middlewares(req, res);
		} catch (err) {
			res.statusCode = 500;
			res.end(String(/** @type {any} */ (err)?.stack || err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	vite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: viteCacheDir,
		publicDir: resolve(ROOT_DIR, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		optimizeDeps: {
			exclude: ['@stripe/stripe-js'],
			entries: [
				'src/routes/+layout.svelte',
				'src/routes/merch/+layout.svelte',
				'src/routes/merch/checkout/+page.svelte',
				'src/routes/merch/confirmation/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'merch-connect-3ds-virtual-entries',
				enforce: 'pre',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: { middlewareMode: true, hmr: false, ws: { server }, watch: null }
	});

	/** @type {any} */
	let sharedBrowser = null;

	sharedServer = {
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		/** @param {((args: { stripeAccount: string | null, clientSecret: string, returnUrl: string }) => Promise<any>) | null} fn */
		setConfirmHandler(fn) {
			confirmHandler = fn;
		},
		armExpireNextUpdateOnce() {
			expireNextUpdateOnce = true;
		},
		rotateClientIp() {
			currentClientIp = `203.0.113.${20 + (clientIpSeq++ % 200)}`;
		},
		/** @param {any} t */
		async getBrowser(t) {
			if (!sharedBrowser) {
				sharedBrowser = await launchChromium();
			}
			if (!sharedBrowser) {
				t.skip('No Chromium or Chrome executable available for Playwright merch test');
				return null;
			}
			return sharedBrowser;
		},
		async close() {
			if (sharedBrowser) {
				await sharedBrowser.close().catch(() => {});
				sharedBrowser = null;
			}
			await vite.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(resolveClose));
			rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	globalThis.fetch = nativeFetch;
	if (sharedServer) {
		await sharedServer.close();
		sharedServer = null;
	}
});

/**
 * @param {any} context
 * @param {string} url
 * @param {any} vite
 */
async function gotoReadyPage(context, url, vite) {
	/** @type {any} */
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let saw504 = false;
		page.on('pageerror', (/** @type {any} */ err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (/** @type {any} */ res) => {
			if (res.status() === 504) saw504 = true;
		});
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			if (saw504) {
				await vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
				timeout: 30000
			});
			return { page, pageErrors };
		} catch (err) {
			lastError = err;
			await vite?.waitForRequestsIdle?.().catch?.(() => {});
			await page.close().catch(() => {});
		}
	}
	throw lastError;
}

/**
 * @param {any} page
 * @param {{ email?: string, name?: string, zip?: string }} [opts]
 */
async function fillUsCheckoutAddress(page, opts = {}) {
	const { email = 'rider@example.com', name = 'Alex Rider', zip = '85281' } = opts;
	await page.fill('#customer_name', name);
	await page.fill('#customer_email', email);
	await page.fill('#line1', '123 S Mill Ave');
	await page.fill('#city', 'Tempe');
	const stateInput = page.locator('#state');
	await stateInput.fill('AZ');
	await stateInput.blur();
	await page.fill('#postal', zip);
}

test('Browser checkout surfaces HTTP 503 shipping rate errors without silent fallback and recovers via Retry shipping rates', async (t) => {
	const browser = await sharedServer.getBrowser(t);
	if (!browser) return;

	sharedServer.rotateClientIp();
	const mockDb = createMockMerchSupabase(buildBaseMerchTables({ variantPriceCents: 6500 }));
	const mockStripe = createMockConnectStripe();
	globalThis.__merchBrowserHarness.serviceSupabase = mockDb;
	globalThis.__merchBrowserHarness.requestSupabase = mockDb;
	globalThis.__merchBrowserHarness.stripeClient = mockStripe;
	globalThis.__merchBrowserHarness.sentEmails = [];

	let printfulOutage = true;
	globalThis.__merchBrowserHarness.fetchOverride = async (input) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.includes('/v2/shipping-rates') || url.includes('/shipping/rates')) {
			if (printfulOutage) {
				return new Response(
					JSON.stringify({ error: { message: 'Printful rate service temporarily unavailable' } }),
					{ status: 503, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'STANDARD',
							name: 'Standard US Ground',
							rate: '5.25',
							currency: 'USD',
							min_delivery_days: 4,
							max_delivery_days: 7
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({}), { status: 200 });
	};
	sharedServer.setConfirmHandler(async () => ({
		error: { message: 'Should not confirm in shipping-outage test' }
	}));

	const context = await browser.newContext({ viewport: { width: 1366, height: 960 } });
	await context.addInitScript(
		({ cartItem }) => {
			localStorage.setItem('3fp_merch_cart_main', JSON.stringify([cartItem]));
		},
		{
			cartItem: {
				variantId: 'var-jersey-m',
				productId: 'prod-jersey',
				productSlug: 'high-vis-peloton-jersey',
				productName: 'High-Vis Peloton Jersey',
				variantName: 'High-Vis Peloton Jersey / M',
				priceCents: 6500,
				quantity: 1,
				partnerProvider: 'printful',
				imageUrl: SVG_PRODUCT_IMAGE
			}
		}
	);

	try {
		const { page, pageErrors } = await gotoReadyPage(
			context,
			`${sharedServer.origin}/merch/checkout`,
			sharedServer.vite
		);
		assert.deepEqual(pageErrors, []);
		assert.equal(mockDb.tables.merch_orders.length, 0, 'Page load must not create draft orders');

		await fillUsCheckoutAddress(page, { email: 'shipping-retry@example.com' });

		// Printful 503 surfaces Retry shipping rates without any fallback rate or premature PaymentIntent
		const retryRatesBtn = page
			.locator('#checkout-summary')
			.getByRole('button', { name: /Retry shipping rates/i });
		await retryRatesBtn.waitFor({ state: 'visible', timeout: 15000 });
		assert.equal(
			await page.getByRole('button', { name: /Continue to payment/i }).isDisabled(),
			true
		);
		assert.equal(mockDb.tables.merch_orders.length, 0);
		assert.equal(mockStripe.calls.length, 0);

		if (process.env.MERCH_CAPTURE_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/pr236-checkout-shipping-retry.png',
				fullPage: false
			});
		}

		// Live Printful rates recover -> Retry shipping rates loads Standard US Ground ($5.25 -> $70.25) and enables Continue to payment without auto-creating a PaymentIntent
		printfulOutage = false;
		await retryRatesBtn.click();
		await page
			.getByText('Standard US Ground')
			.first()
			.waitFor({ state: 'visible', timeout: 15000 });
		await page.locator('#checkout-summary').getByText('$70.25').waitFor({ state: 'visible' });
		assert.equal(
			await page.getByRole('button', { name: /Continue to payment/i }).isDisabled(),
			false
		);
		assert.equal(mockDb.tables.merch_orders.length, 0);
		assert.equal(mockStripe.calls.length, 0);

		// Provider fails again when quantity increases -> Retry shipping rates reappears and blocks payment setup
		printfulOutage = true;
		await page.getByRole('button', { name: /Increase quantity/i }).click();
		await retryRatesBtn.waitFor({ state: 'visible', timeout: 15000 });
		assert.equal(
			await page.getByRole('button', { name: /Continue to payment/i }).isDisabled(),
			true
		);
	} finally {
		await context.close();
	}
});

test('Browser checkout blocks stale or expired quotes after a card decline and recovers cleanly from failed reprice DB commits', async (t) => {
	const browser = await sharedServer.getBrowser(t);
	if (!browser) return;

	sharedServer.rotateClientIp();
	const mockDb = createMockMerchSupabase(buildBaseMerchTables({ variantPriceCents: 3000 }));
	const mockStripe = createMockConnectStripe();
	globalThis.__merchBrowserHarness.serviceSupabase = mockDb;
	globalThis.__merchBrowserHarness.requestSupabase = mockDb;
	globalThis.__merchBrowserHarness.stripeClient = mockStripe;
	globalThis.__merchBrowserHarness.sentEmails = [];

	let liveShippingRate = '5.25';
	globalThis.__merchBrowserHarness.fetchOverride = async (input) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url.includes('/v2/shipping-rates') || url.includes('/shipping/rates')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'STANDARD',
							name: 'Standard US Ground',
							rate: liveShippingRate,
							currency: 'USD',
							min_delivery_days: 3,
							max_delivery_days: 6
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(JSON.stringify({}), { status: 200 });
	};

	let declineNextConfirm = true;
	sharedServer.setConfirmHandler(async ({ clientSecret }) => {
		if (declineNextConfirm) {
			declineNextConfirm = false;
			return {
				error: {
					type: 'card_error',
					code: 'card_declined',
					message: 'Your card was declined.'
				}
			};
		}
		const matchedPi = Array.from(mockStripe.intents.values()).find(
			(entry) => entry.client_secret === clientSecret
		);
		assert.ok(matchedPi, 'Expected active Connect PaymentIntent for confirmPayment');
		assert.notEqual(matchedPi.status, 'canceled', 'Must never confirm a canceled PaymentIntent');
		return { paymentIntent: { id: matchedPi.id, status: 'succeeded' } };
	});

	const context = await browser.newContext({ viewport: { width: 1366, height: 960 } });
	await context.addInitScript(
		({ cartItem }) => {
			localStorage.setItem('3fp_merch_cart_main', JSON.stringify([cartItem]));
		},
		{
			cartItem: {
				variantId: 'var-jersey-m',
				productId: 'prod-jersey',
				productSlug: 'high-vis-peloton-jersey',
				productName: 'High-Vis Peloton Jersey',
				variantName: 'High-Vis Peloton Jersey / M',
				priceCents: 3000,
				quantity: 1,
				partnerProvider: 'printful',
				imageUrl: SVG_PRODUCT_IMAGE
			}
		}
	);

	try {
		const { page, pageErrors } = await gotoReadyPage(
			context,
			`${sharedServer.origin}/merch/checkout`,
			sharedServer.vite
		);
		assert.deepEqual(pageErrors, []);

		await fillUsCheckoutAddress(page, { email: 'decline-reprice@example.com' });
		await page.locator('#checkout-summary').getByText('$35.25').waitFor({ state: 'visible' });

		// 1. Continue to payment mounts Connect Elements ($35.25), then first Pay submit declines
		await page.getByRole('button', { name: /Continue to payment/i }).click();
		await page
			.getByRole('button', { name: /Pay \$35\.25 — Ride Loud/i })
			.waitFor({ state: 'visible' });
		await page.getByRole('button', { name: /Pay \$35\.25 — Ride Loud/i }).click();
		await page.waitForFunction(() =>
			(document.body.textContent || '').includes('Your card was declined.')
		);
		assert.equal(mockDb.tables.merch_orders.length, 1);
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 3525);
		const confirmCountAfterDecline = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS.confirmCalls.length
		);
		assert.equal(confirmCountAfterDecline, 1);

		// 2. While customer updates card, server catalog price increases $30.00 -> $34.00 and shipping $5.25 -> $6.50 ($40.50)
		mockDb.tables.merch_product_variants[0].price_cents = 3400;
		liveShippingRate = '6.50';

		await page.getByRole('button', { name: /Pay \$35\.25 — Ride Loud/i }).click();
		await page
			.getByRole('button', { name: /Pay \$40\.50 — Ride Loud/i })
			.waitFor({ state: 'visible' });
		// Confirm was NOT called with the stale $35.25 quote!
		const confirmCountAfterPriceChange = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS.confirmCalls.length
		);
		assert.equal(
			confirmCountAfterPriceChange,
			1,
			'Stale quote after decline must be rejected (409) before stripe.confirmPayment'
		);

		// 2b. Quote expires before confirmation -> server returns 409 quote_expired, refreshes quote, and blocks confirmPayment
		sharedServer.armExpireNextUpdateOnce();
		await page.getByRole('button', { name: /Pay \$40\.50 — Ride Loud/i }).click();
		await page.waitForFunction(() =>
			(document.body.textContent || '').toLowerCase().includes('expired')
		);
		const confirmCountAfterExpiry = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS.confirmCalls.length
		);
		assert.equal(
			confirmCountAfterExpiry,
			1,
			'Expired quote must be rejected (409 quote_expired) before stripe.confirmPayment'
		);

		// 3. Inject DB failure in commit_merch_order_reprice after Stripe update -> server cancels PI and blocks confirmPayment
		mockDb.failNextRpc('commit_merch_order_reprice', {
			code: '57014',
			message: 'Simulated statement timeout during commit_merch_order_reprice'
		});
		await page.getByRole('button', { name: /Pay \$40\.50 — Ride Loud/i }).click();
		await page.waitForFunction(() =>
			(document.body.textContent || '').includes(
				'Simulated statement timeout during commit_merch_order_reprice'
			)
		);
		const confirmCountAfterCommitFailure = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS.confirmCalls.length
		);
		assert.equal(
			confirmCountAfterCommitFailure,
			1,
			'Failed DB commit after Stripe reprice must cancel PI and block stripe.confirmPayment'
		);
		assert.equal(
			mockStripe.intents.get('intent_connect_3ds_1')?.status,
			'canceled',
			'First PaymentIntent must be canceled when DB commit fails after Stripe update'
		);

		// 4. Customer retries at $40.50 -> server rotates to replacement Connect PI (intent_connect_3ds_2, 4050 cents), commits DB atomically, and confirms!
		let confirmSucceeded = false;
		sharedServer.setConfirmHandler(async ({ clientSecret, returnUrl }) => {
			const matchedPi = Array.from(mockStripe.intents.values()).find(
				(entry) => entry.client_secret === clientSecret
			);
			assert.ok(matchedPi);
			assert.equal(matchedPi.id, 'intent_connect_3ds_2');
			assert.equal(matchedPi.amount, 4050);
			assert.equal(matchedPi.status, 'requires_payment_method');
			assert.ok(returnUrl.includes('token=mgt_'));
			confirmSucceeded = true;
			return {
				error: {
					type: 'validation_error',
					message: 'Intercepted verified $40.50 confirmation before redirect.'
				}
			};
		});
		await page.getByRole('button', { name: /Pay \$40\.50 — Ride Loud/i }).click();
		await page.waitForFunction(() =>
			(document.body.textContent || '').includes(
				'Intercepted verified $40.50 confirmation before redirect.'
			)
		);
		assert.equal(confirmSucceeded, true);
		assert.equal(mockDb.tables.merch_orders.length, 1, 'Must reuse same order row across retries');
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 4050);
		assert.equal(mockDb.tables.merch_orders[0].stripe_payment_intent_id, 'intent_connect_3ds_2');
		assert.equal(mockDb.tables.merch_order_items[0].unit_price_cents, 3400);
	} finally {
		await context.close();
	}
});

test('Stripe Connect test-mode 3DS redirect return + signed Connect webhook reconciliation completes guest checkout end-to-end', async (t) => {
	const browser = await sharedServer.getBrowser(t);
	if (!browser) return;

	sharedServer.rotateClientIp();
	const mockDb = createMockMerchSupabase(buildBaseMerchTables({ variantPriceCents: 6500 }));
	const mockStripe = createMockConnectStripe();
	globalThis.__merchBrowserHarness.serviceSupabase = mockDb;
	globalThis.__merchBrowserHarness.requestSupabase = mockDb;
	globalThis.__merchBrowserHarness.stripeClient = mockStripe;
	globalThis.__merchBrowserHarness.sentEmails = [];

	/** @type {any[]} */
	const printfulCreateCalls = [];
	/** @type {any[]} */
	const printfulConfirmCalls = [];
	let failNextPrintfulCreate = true;

	globalThis.__merchBrowserHarness.fetchOverride = async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const method = (init?.method || 'GET').toUpperCase();
		if (url.includes('/v2/shipping-rates') || url.includes('/shipping/rates')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'STANDARD',
							name: 'Standard US Ground',
							rate: '5.25',
							currency: 'USD',
							min_delivery_days: 4,
							max_delivery_days: 7
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (url.endsWith('/v2/orders') && method === 'POST') {
			if (failNextPrintfulCreate) {
				failNextPrintfulCreate = false;
				return new Response(
					JSON.stringify({ detail: 'Printful gateway timeout during draft creation' }),
					{ status: 502, headers: { 'content-type': 'application/json' } }
				);
			}
			const body = JSON.parse(String(init?.body || '{}'));
			printfulCreateCalls.push(body);
			return new Response(JSON.stringify({ data: { id: 980315, status: 'draft' } }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (url.endsWith('/v2/orders/980315/confirm') && method === 'POST') {
			printfulConfirmCalls.push({ url });
			return new Response(JSON.stringify({ data: { id: 980315, status: 'pending' } }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		return new Response(JSON.stringify({}), { status: 200 });
	};

	// Simulate Stripe Connect 3DS challenge completion redirecting back to return_url while PI is initially `processing`
	sharedServer.setConfirmHandler(async ({ stripeAccount, clientSecret, returnUrl }) => {
		assert.equal(stripeAccount, CONNECT_ACCOUNT_ID);
		const pi = Array.from(mockStripe.intents.values()).find(
			(entry) => entry.client_secret === clientSecret
		);
		assert.ok(pi, 'Expected Connect PaymentIntent on confirmPayment');
		pi.status = 'processing';

		const redirectTarget = new URL(returnUrl);
		redirectTarget.searchParams.set('payment_intent', pi.id);
		redirectTarget.searchParams.set('payment_intent_client_secret', pi.client_secret);
		redirectTarget.searchParams.set('redirect_status', 'succeeded');
		return { redirectUrl: redirectTarget.toString() };
	});

	const guestEmail = 'rider-3ds@example.com';
	const context = await browser.newContext({ viewport: { width: 1366, height: 960 } });
	await context.addInitScript(
		({ cartItem }) => {
			localStorage.setItem('3fp_merch_cart_main', JSON.stringify([cartItem]));
		},
		{
			cartItem: {
				variantId: 'var-jersey-m',
				productId: 'prod-jersey',
				productSlug: 'high-vis-peloton-jersey',
				productName: 'High-Vis Peloton Jersey',
				variantName: 'High-Vis Peloton Jersey / M',
				priceCents: 6500,
				quantity: 1,
				partnerProvider: 'printful',
				imageUrl: SVG_PRODUCT_IMAGE
			}
		}
	);

	try {
		const { page, pageErrors } = await gotoReadyPage(
			context,
			`${sharedServer.origin}/merch/checkout`,
			sharedServer.vite
		);
		assert.deepEqual(pageErrors, []);

		await fillUsCheckoutAddress(page, { email: guestEmail, name: 'Jordan 3DS Rider' });
		await page.fill('#donation', '5');

		// Wait for $65.00 + $5.25 + $5.00 = $75.25 quote, then click Continue to payment to mount Connect Elements
		await page.locator('#checkout-summary').getByText('$75.25').waitFor({ state: 'visible' });
		await page.getByRole('button', { name: /Continue to payment/i }).click();
		await page
			.getByRole('button', { name: /Pay \$75\.25 — Ride Loud/i })
			.waitFor({ state: 'visible' });
		const stripeInitCalls = await page.evaluate(
			() => /** @type {any} */ (window).__STRIPE_CALLS.loadStripe
		);
		assert.equal(stripeInitCalls.length, 1);
		assert.equal(stripeInitCalls[0].stripeAccount, CONNECT_ACCOUNT_ID);
		const attemptKeyBeforeSubmit = await page.evaluate(() =>
			sessionStorage.getItem('3fp_merch_checkout_attempt_main')
		);
		assert.match(attemptKeyBeforeSubmit || '', /^attempt_[A-Za-z0-9_-]{8,}$/);

		// Submit payment -> 3DS challenge redirect -> /merch/confirmation while PI is `processing`
		await Promise.all([
			page.waitForURL(/\/merch\/confirmation\?/, { timeout: 20000 }),
			page.getByRole('button', { name: /Pay \$75\.25 — Ride Loud/i }).click()
		]);
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY), null, {
			timeout: 20000
		});

		const returnUrlObj = new URL(page.url());
		const guestToken = returnUrlObj.searchParams.get('token') || '';
		const piId = returnUrlObj.searchParams.get('payment_intent') || '';
		assert.match(guestToken, /^mgt_[A-Za-z0-9_-]{32,}$/);
		assert.equal(piId, 'intent_connect_3ds_1');
		assert.equal(
			page.url().toLowerCase().includes(guestEmail),
			false,
			'Confirmation URL must not contain customer email'
		);
		const decodedTokenText = Buffer.from(guestToken.slice(4), 'base64url').toString('utf8');
		assert.equal(
			decodedTokenText.toLowerCase().includes('rider-3ds'),
			false,
			'Decoded opaque guest token bytes must not contain customer email'
		);

		// Initially renders processing state before async Connect webhook settles
		await page.waitForSelector('h1');
		const initialHeading = await page.locator('h1').textContent();
		assert.match(initialHeading || '', /Payment is still processing/i);

		// Connect account settles 3DS charge -> deliver signed Stripe Connect `payment_intent.succeeded` webhook
		const connectPi = mockStripe.intents.get(piId);
		assert.ok(connectPi);
		connectPi.status = 'succeeded';
		connectPi.amount_received = 7525;
		connectPi.latest_charge = 'ch_connect_3ds_1';

		const webhookEventPayload = JSON.stringify({
			id: 'evt_connect_3ds_succeeded_1',
			object: 'event',
			api_version: '2025-02-24.acacia',
			account: CONNECT_ACCOUNT_ID,
			type: 'payment_intent.succeeded',
			data: {
				object: structuredClone(connectPi)
			}
		});

		// Attempt 1: Printful returns 502 -> webhook MUST return HTTP 500 so Stripe retries!
		const sigAttempt1 = Stripe.webhooks.generateTestHeaderString({
			payload: webhookEventPayload,
			secret: WEBHOOK_CONNECT_SECRET
		});
		const webhookResp1 = await fetch(`${sharedServer.origin}/api/stripe/webhook`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': sigAttempt1
			},
			body: webhookEventPayload
		});
		assert.equal(
			webhookResp1.status,
			500,
			'Webhook must return 500 when Printful fulfillment side effect fails so Stripe retries'
		);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 7525);
		assert.equal(globalThis.__merchBrowserHarness.sentEmails.length, 1);
		assert.equal(globalThis.__merchBrowserHarness.sentEmails[0].to, guestEmail);
		assert.equal(printfulCreateCalls.length, 0);

		// Attempt 2 (Stripe retry): Printful succeeds -> webhook returns HTTP 200 with 1 Printful order and NO duplicate emails
		sharedServer.rotateClientIp();
		const sigAttempt2 = Stripe.webhooks.generateTestHeaderString({
			payload: webhookEventPayload,
			secret: WEBHOOK_CONNECT_SECRET
		});
		const webhookResp2 = await fetch(`${sharedServer.origin}/api/stripe/webhook`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': sigAttempt2
			},
			body: webhookEventPayload
		});
		assert.equal(webhookResp2.status, 200);
		assert.equal(globalThis.__merchBrowserHarness.sentEmails.length, 1);
		assert.equal(printfulCreateCalls.length, 1);
		assert.equal(printfulConfirmCalls.length, 1);
		assert.equal(mockDb.tables.merch_orders[0].fulfillment_status, 'queued');

		// Attempt 3 (duplicate replay): idempotent 200 with zero extra emails or Printful orders
		sharedServer.rotateClientIp();
		const sigAttempt3 = Stripe.webhooks.generateTestHeaderString({
			payload: webhookEventPayload,
			secret: WEBHOOK_CONNECT_SECRET
		});
		const webhookResp3 = await fetch(`${sharedServer.origin}/api/stripe/webhook`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': sigAttempt3
			},
			body: webhookEventPayload
		});
		assert.equal(webhookResp3.status, 200);
		assert.equal(globalThis.__merchBrowserHarness.sentEmails.length, 1);
		assert.equal(printfulCreateCalls.length, 1);
		assert.equal(printfulConfirmCalls.length, 1);

		// Click "Check order status" on /merch/confirmation -> transitions to "Order Confirmed", clears cart & attempt key, redacts PII
		await page.getByRole('button', { name: /Check order status/i }).click();
		await page.waitForFunction(() =>
			(document.querySelector('h1')?.textContent || '').includes('Order Confirmed')
		);
		const confirmedBodyText = await page.evaluate(() => document.body.textContent || '');
		assert.match(confirmedBodyText, /\$75\.25/);
		assert.match(confirmedBodyText, /Processing/i);
		assert.match(confirmedBodyText, /Destination:\s*Tempe,\s*AZ/i);
		assert.equal(
			confirmedBodyText.includes('123 S Mill Ave'),
			false,
			'Guest confirmation view must redact street address'
		);
		assert.equal(
			confirmedBodyText.toLowerCase().includes(guestEmail),
			false,
			'Guest confirmation view must redact customer email'
		);

		const storageAfterConfirm = await page.evaluate(() => ({
			cart: localStorage.getItem('3fp_merch_cart_main'),
			sessionAttemptKey: sessionStorage.getItem('3fp_merch_checkout_attempt_main'),
			localAttemptKey: localStorage.getItem('3fp_merch_checkout_attempt_main')
		}));
		assert.deepEqual(JSON.parse(storageAfterConfirm.cart || '[]'), []);
		assert.equal(storageAfterConfirm.sessionAttemptKey, null);
		assert.equal(storageAfterConfirm.localAttemptKey, null);

		const trackHref = await page
			.getByRole('link', { name: /Track Order Status/i })
			.getAttribute('href');
		assert.match(trackHref || '', /^\/merch\/orders\?token=mgt_/);

		if (process.env.MERCH_CAPTURE_SCREENSHOTS === '1') {
			await page.screenshot({
				path: '/tmp/pr236-confirmation-3ds-reconciled.png',
				fullPage: true
			});
		}

		// Bare `?payment_intent=...` without token or client_secret MUST be rejected (403) without order disclosure
		const expectedOrderNumber = mockDb.tables.merch_orders[0].order_number;
		await context.close();
		sharedServer.rotateClientIp();
		const unauthContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			const { page: unauthPage, pageErrors: unauthErrors } = await gotoReadyPage(
				unauthContext,
				`${sharedServer.origin}/merch/confirmation?payment_intent=${encodeURIComponent(piId)}`,
				sharedServer.vite
			);
			assert.deepEqual(unauthErrors, []);
			const unauthHeading = await unauthPage.locator('h1').textContent();
			assert.match(unauthHeading || '', /We could not confirm your order yet/i);
			const unauthBody = await unauthPage.evaluate(() => document.body.textContent || '');
			assert.equal(
				unauthBody.includes(expectedOrderNumber),
				false,
				'ID-only confirmation URL must never disclose order number'
			);
		} finally {
			await unauthContext.close();
		}
	} finally {
		await context.close().catch(() => {});
	}
});

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;

test(
	'PostgreSQL 17 verifies atomic merch checkout RPCs, pg_proc service_role ACLs, merch_guest_order_tokens RLS, and rollout readiness DB check',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const { inspectMerchDatabaseReadiness } =
			await import('../../../scripts/check-merch-rollout-readiness.mjs');
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `merch_checkout_rpc_guard_${process.pid}`;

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

		runSync(
			databaseUrl,
			readFileSync(resolve(ROOT_DIR, 'supabase/tests/bootstrap_roles.sql'), 'utf8')
		);
		runSync(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		try {
			runSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto;
				create extension if not exists "uuid-ossp" with schema extensions;
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create or replace function auth.uid() returns uuid language sql stable as $$
					select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
				$$;
				create table public.profiles (
					user_id uuid primary key,
					admin boolean not null default false
				);
				create table public.groups (
					id uuid primary key
				);
				create or replace function public.is_admin() returns boolean language sql stable as $$
					select coalesce((select admin from public.profiles where user_id = auth.uid()), false);
				$$;
				`
			);
			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20260305074105_create_merch_store_tables.sql'),
					'utf8'
				)
			);
			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20260308053629_create_merch_partner_accounts.sql'),
					'utf8'
				)
			);
			runSync(
				testDbUrl,
				`
				alter table public.merch_orders
					add column if not exists manual_shipping_method_id uuid references public.merch_fulfillment_methods(id) on delete set null,
					add column if not exists manual_shipping_snapshot jsonb not null default '{}'::jsonb,
					add column if not exists manual_shipping_fee_cents integer not null default 0 check (manual_shipping_fee_cents >= 0),
					add column if not exists printful_shipping_option_id text,
					add column if not exists printful_shipping_snapshot jsonb not null default '{}'::jsonb,
					add column if not exists printful_shipping_fee_cents integer not null default 0 check (printful_shipping_fee_cents >= 0),
					add column if not exists shipping_breakdown jsonb not null default '{}'::jsonb;
				`
			);

			// Before 20261202235000 + 20261202235100 are applied, inspectMerchDatabaseReadiness must report missing schema/RPCs
			const preMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(preMigrationCheck.ok, false);
			assert.ok(
				preMigrationCheck.errors.some((msg) => msg.includes('merch_guest_order_tokens')),
				'Expected pre-migration readiness check to report missing merch_guest_order_tokens'
			);

			runSync(
				testDbUrl,
				readFileSync(
					resolve(
						ROOT_DIR,
						'supabase/migrations/20261202235000_harden_merch_checkout_and_reconciliation.sql'
					),
					'utf8'
				)
			);

			// Partial rollout skew (checkout applied without durable refund migration) must still fail closed
			const partialMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(partialMigrationCheck.ok, false);
			assert.ok(
				partialMigrationCheck.errors.some((msg) => msg.includes('claim_merch_order_refund')),
				'Expected partial migration readiness check to report missing claim_merch_order_refund'
			);

			runSync(
				testDbUrl,
				readFileSync(
					resolve(ROOT_DIR, 'supabase/migrations/20261202235100_durable_merch_refund_claims.sql'),
					'utf8'
				)
			);

			// After both 20261202235000 and 20261202235100 are applied, inspectMerchDatabaseReadiness verifies table RLS, columns, trigger, and service_role-only pg_proc ACLs across all 13 functions
			const postMigrationCheck = inspectMerchDatabaseReadiness(testDbUrl);
			assert.equal(postMigrationCheck.ok, true, postMigrationCheck.errors.join('; '));

			runSync(
				testDbUrl,
				readFileSync(resolve(ROOT_DIR, 'supabase/tests/merch_checkout_integrity.sql'), 'utf8')
			);
		} finally {
			runSync(databaseUrl, `drop database if exists ${dbName} with (force)`);
		}
	}
);

test('wire-level Stripe SDK connected-account header forwarding across checkout, confirmation, webhook recovery, and durable refund pagination', async () => {
	/** @type {Array<{ method: string, pathname: string, search: string, stripeAccount: string, idempotencyKey: string, body: Record<string, string> }>} */
	const wireRequests = [];
	/** @type {Map<string, any>} */
	const wireIntents = new Map();
	/** @type {any[]} */
	const wireRefunds = [];
	let wireSeq = 1;

	const parseFormBody = (/** @type {string} */ raw) => {
		const out = /** @type {Record<string, string>} */ ({});
		for (const [k, v] of new URLSearchParams(raw)) {
			out[k] = v;
		}
		return out;
	};

	const wireServer = http.createServer((req, res) => {
		let rawBody = '';
		req.setEncoding('utf8');
		req.on('data', (chunk) => {
			rawBody += chunk;
		});
		req.on('end', () => {
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			const form = parseFormBody(rawBody);
			wireRequests.push({
				method: req.method || 'GET',
				pathname: reqUrl.pathname,
				search: reqUrl.search,
				stripeAccount: String(req.headers['stripe-account'] || ''),
				idempotencyKey: String(req.headers['idempotency-key'] || ''),
				body: form
			});
			res.setHeader('content-type', 'application/json');

			if (req.method === 'POST' && reqUrl.pathname === '/v1/payment_intents') {
				const id = `intent_wire_${wireSeq++}`;
				const pi = {
					id,
					object: 'payment_intent',
					amount: Number(form.amount || 0),
					amount_received: 0,
					currency: String(form.currency || 'usd').toLowerCase(),
					status: 'requires_payment_method',
					client_secret: `csecret_wire_${wireSeq}`,
					receipt_email: form.receipt_email || null,
					metadata: {
						context: form['metadata[context]'] || '',
						order_id: form['metadata[order_id]'] || '',
						order_number: form['metadata[order_number]'] || '',
						quote_version: form['metadata[quote_version]'] || '',
						checkout_attempt_key: form['metadata[checkout_attempt_key]'] || ''
					},
					latest_charge: null
				};
				wireIntents.set(id, pi);
				res.end(JSON.stringify(pi));
				return;
			}

			if (req.method === 'GET' && reqUrl.pathname.startsWith('/v1/payment_intents/')) {
				const id = decodeURIComponent(reqUrl.pathname.slice('/v1/payment_intents/'.length));
				const pi = wireIntents.get(id);
				if (!pi) {
					res.statusCode = 404;
					res.end(JSON.stringify({ error: { message: 'Not found' } }));
					return;
				}
				res.end(JSON.stringify(pi));
				return;
			}

			if (req.method === 'POST' && reqUrl.pathname === '/v1/refunds') {
				const refund = {
					id: `re_wire_${wireSeq++}`,
					object: 'refund',
					payment_intent: form.payment_intent || '',
					amount: Number(form.amount || 0),
					currency: 'usd',
					status: 'succeeded',
					reason: form.reason || null,
					metadata: {
						order_id: form['metadata[order_id]'] || '',
						order_number: form['metadata[order_number]'] || '',
						merch_refund_id: form['metadata[merch_refund_id]'] || '',
						idempotency_key: form['metadata[idempotency_key]'] || ''
					}
				};
				wireRefunds.push(refund);
				const pi = wireIntents.get(refund.payment_intent);
				if (pi) {
					const refundedSum = wireRefunds
						.filter((r) => r.payment_intent === pi.id && r.status === 'succeeded')
						.reduce((sum, r) => sum + Number(r.amount || 0), 0);
					pi.latest_charge = {
						id: `ch_wire_for_${pi.id}`,
						object: 'charge',
						payment_intent: pi.id,
						amount: pi.amount,
						amount_refunded: refundedSum,
						refunded: refundedSum >= pi.amount,
						refunds: { object: 'list', data: [refund], has_more: wireRefunds.length > 1 }
					};
				}
				res.end(JSON.stringify(refund));
				return;
			}

			if (req.method === 'GET' && reqUrl.pathname === '/v1/refunds') {
				const piId = reqUrl.searchParams.get('payment_intent') || '';
				const limit = Math.max(1, Number(reqUrl.searchParams.get('limit') || 100));
				const startingAfter = reqUrl.searchParams.get('starting_after') || '';
				const matching = wireRefunds.filter((r) => r.payment_intent === piId);
				let startIdx = 0;
				if (startingAfter) {
					const idx = matching.findIndex((r) => r.id === startingAfter);
					startIdx = idx >= 0 ? idx + 1 : matching.length;
				}
				const slice = matching.slice(startIdx, startIdx + limit);
				res.end(
					JSON.stringify({
						object: 'list',
						data: slice,
						has_more: startIdx + limit < matching.length
					})
				);
				return;
			}

			res.statusCode = 404;
			res.end(JSON.stringify({ error: { message: `Unhandled ${req.method} ${reqUrl.pathname}` } }));
		});
	});

	await new Promise((resolveListen) =>
		wireServer.listen(0, '127.0.0.1', () => resolveListen(null))
	);
	const addr = /** @type {{ port: number }} */ (wireServer.address());
	const wireStripeClient = new Stripe('stripe-sdk-wire-placeholder', {
		host: '127.0.0.1',
		port: addr.port,
		protocol: 'http',
		maxNetworkRetries: 0
	});

	const mockDb = createMockMerchSupabase(buildBaseMerchTables());
	globalThis.__merchBrowserHarness.serviceSupabase = mockDb;
	globalThis.__merchBrowserHarness.requestSupabase = mockDb;
	globalThis.__merchBrowserHarness.stripeClient = wireStripeClient;
	globalThis.__merchBrowserHarness.sentEmails = [];
	globalThis.__merchBrowserHarness.failEmailAttemptsRemaining = 0;
	globalThis.__merchBrowserHarness.fetchOverride = async (input) => {
		const url = String(input);
		if (url.includes('/v2/shipping-rates')) {
			return new Response(
				JSON.stringify({
					data: [{ id: 'STANDARD', name: 'Standard Shipping', rate: '6.95', currency: 'USD' }]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (url.endsWith('/v2/orders')) {
			return new Response(JSON.stringify({ data: { id: 991001, status: 'draft' } }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (url.endsWith('/v2/orders/991001/confirm')) {
			return new Response(JSON.stringify({ data: { id: 991001, status: 'pending' } }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		return new Response(JSON.stringify({}), { status: 200 });
	};

	try {
		// 1. Quote + create-payment-intent sends real HTTP POST /v1/payment_intents with Stripe-Account & Idempotency-Key headers
		const quoteRes = await quoteEndpointPost(
			/** @type {any} */ ({
				request: new Request('https://3fp.org/api/merch/quote', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						storeSlug: 'main',
						items: [{ variantId: 'var-jersey-m', quantity: 1 }],
						printfulShippingOptionId: 'STANDARD',
						shippingAddress: {
							name: 'Connect Wire Rider',
							line1: '100 Main St',
							city: 'Austin',
							state: 'TX',
							postalCode: '78701',
							country: 'US'
						}
					})
				}),
				getClientAddress: () => '198.51.100.77',
				fetch: globalThis.fetch
			})
		);
		assert.equal(quoteRes.status, 200);
		const { quote } = await quoteRes.json();

		const createPiRes = await createPaymentIntentPost(
			/** @type {any} */ ({
				request: new Request('https://3fp.org/api/merch/create-payment-intent', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						storeSlug: 'main',
						checkoutAttemptKey: 'attempt_wire_connect_1',
						items: [{ variantId: 'var-jersey-m', quantity: 1 }],
						printfulShippingOptionId: 'STANDARD',
						quoteToken: quote.quoteToken,
						expectedQuoteVersion: quote.quoteVersion,
						expectedTotalCents: quote.totalCents,
						expectedCurrency: quote.currency,
						customer: { name: 'Connect Wire Rider', email: 'wire-connect@example.com' },
						shippingAddress: {
							name: 'Connect Wire Rider',
							line1: '100 Main St',
							city: 'Austin',
							state: 'TX',
							postalCode: '78701',
							country: 'US'
						}
					})
				}),
				url: new URL('https://3fp.org/api/merch/create-payment-intent'),
				cookies: { get: () => undefined },
				getClientAddress: () => '198.51.100.77',
				fetch: globalThis.fetch
			})
		);
		assert.equal(createPiRes.status, 200);
		const createdPiBody = await createPiRes.json();
		assert.match(createdPiBody.returnUrl, /\/merch\/confirmation\?token=mgt_/);

		const createWireCall = wireRequests.find(
			(r) => r.method === 'POST' && r.pathname === '/v1/payment_intents'
		);
		assert.ok(createWireCall);
		assert.equal(createWireCall.stripeAccount, CONNECT_ACCOUNT_ID);
		assert.ok(createWireCall.idempotencyKey.length > 10);

		// 2. Simulate 3DS completion on connected account + transient email outage on first Connect webhook, recovered on second delivery
		const wirePi = wireIntents.get(createdPiBody.paymentIntentId);
		wirePi.status = 'succeeded';
		wirePi.amount_received = wirePi.amount;

		globalThis.__merchBrowserHarness.failEmailAttemptsRemaining = 1;
		const piSucceededPayload = JSON.stringify({
			id: 'evt_wire_pi_succeeded_1',
			object: 'event',
			api_version: '2025-02-24.acacia',
			account: CONNECT_ACCOUNT_ID,
			type: 'payment_intent.succeeded',
			data: { object: wirePi }
		});
		const piSucceededSig = Stripe.webhooks.generateTestHeaderString({
			payload: piSucceededPayload,
			secret: WEBHOOK_CONNECT_SECRET
		});
		const firstWebhookRes = await stripeWebhookPost(
			/** @type {any} */ ({
				request: new Request('https://3fp.org/api/stripe/webhook', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'stripe-signature': piSucceededSig },
					body: piSucceededPayload
				}),
				getClientAddress: () => '198.51.100.78',
				fetch: globalThis.fetch
			})
		);
		assert.equal(
			firstWebhookRes.status,
			500,
			'Transient receipt email outage triggers Stripe retry'
		);

		const retryWebhookRes = await stripeWebhookPost(
			/** @type {any} */ ({
				request: new Request('https://3fp.org/api/stripe/webhook', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'stripe-signature': piSucceededSig },
					body: piSucceededPayload
				}),
				getClientAddress: () => '198.51.100.78',
				fetch: globalThis.fetch
			})
		);
		assert.equal(retryWebhookRes.status, 200);

		const retrieveWireCall = wireRequests.find(
			(r) =>
				r.method === 'GET' && r.pathname === `/v1/payment_intents/${createdPiBody.paymentIntentId}`
		);
		assert.ok(retrieveWireCall);
		assert.equal(retrieveWireCall.stripeAccount, CONNECT_ACCOUNT_ID);

		// Verify /merch/confirmation?token=mgt_... resolves order summary with private, no-store
		const headersMap = new Map();
		const confirmData = await loadConfirmationPage(
			/** @type {any} */ ({
				request: new Request(createdPiBody.returnUrl),
				url: new URL(createdPiBody.returnUrl),
				cookies: { get: () => undefined },
				getClientAddress: () => '198.51.100.77',
				setHeaders: (/** @type {Record<string, string>} */ h) => {
					for (const [k, v] of Object.entries(h)) headersMap.set(k.toLowerCase(), v);
				},
				fetch: globalThis.fetch
			})
		);
		assert.equal(headersMap.get('cache-control'), 'private, no-store');
		assert.equal(confirmData.ok, true);
		assert.equal(confirmData.paid, true);
		assert.equal(confirmData.order?.paymentStatus, 'paid');

		// 3. Durable partial + remaining refunds over real Stripe SDK forward Stripe-Account & reconcile via durable result contract
		const orderId = mockDb.tables.merch_orders[0].id;
		await refundMerchOrder({
			orderId,
			amountDollars: 10,
			reason: 'Partial shipping credit',
			fetchImpl: globalThis.fetch
		});
		const partialDurable = await reconcileMerchStripeRefundEvent(
			{
				type: 'charge.refunded',
				account: CONNECT_ACCOUNT_ID,
				data: {
					object: {
						id: `ch_wire_for_${createdPiBody.paymentIntentId}`,
						object: 'charge',
						payment_intent: createdPiBody.paymentIntentId,
						refunds: { object: 'list', data: [], has_more: true }
					}
				}
			},
			{ fetchImpl: globalThis.fetch }
		);
		assert.equal(partialDurable.ok, true);
		assert.equal(partialDurable.matched, true);
		assert.equal(partialDurable.refunded, false);
		assert.equal(partialDurable.refundedAmountCents, 1000);
		assert.equal('order' in partialDurable, false);

		await refundMerchOrder({
			orderId,
			reason: 'Remaining balance refund',
			fetchImpl: globalThis.fetch
		});
		const fullDurable = await reconcileMerchStripeRefundEvent(
			{
				type: 'charge.refunded',
				account: CONNECT_ACCOUNT_ID,
				data: {
					object: {
						id: `ch_wire_for_${createdPiBody.paymentIntentId}`,
						object: 'charge',
						payment_intent: createdPiBody.paymentIntentId,
						refunds: { object: 'list', data: [], has_more: true }
					}
				}
			},
			{ fetchImpl: globalThis.fetch }
		);
		assert.equal(fullDurable.ok, true);
		assert.equal(fullDurable.refunded, true);
		assert.equal(fullDurable.refundedAmountCents, quote.totalCents);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'refunded');

		const refundCreateCalls = wireRequests.filter(
			(r) => r.method === 'POST' && r.pathname === '/v1/refunds'
		);
		const refundListCalls = wireRequests.filter(
			(r) => r.method === 'GET' && r.pathname === '/v1/refunds'
		);
		assert.equal(refundCreateCalls.length, 2);
		assert.ok(refundCreateCalls.every((c) => c.stripeAccount === CONNECT_ACCOUNT_ID));
		assert.ok(refundListCalls.length >= 2);
		assert.ok(refundListCalls.every((c) => c.stripeAccount === CONNECT_ACCOUNT_ID));
	} finally {
		globalThis.__merchBrowserHarness.fetchOverride = null;
		await new Promise((resolveClose) => wireServer.close(() => resolveClose(null)));
	}
});
