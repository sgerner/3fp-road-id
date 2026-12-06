import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import Stripe from 'stripe';

/** @type {any} */
globalThis.__merchTestHarness = {
	serviceSupabase: null,
	requestSupabase: null,
	sessionUser: null,
	accessToken: null,
	/** @type {any[]} */
	sentEmails: [],
	failEmailAttemptsRemaining: 0,
	stripeClient: null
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
					'export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "pub-placeholder";',
					'export const TURNSTILE_ENABLED = "false";',
					'export const SUPABASE_SERVICE_ROLE_KEY = "service-role-placeholder";',
					'export const STRIPE_SECRET_KEY = "stripe-secret-placeholder";',
					'export let STRIPE_CONNECT_STATE_SECRET = "connect-state-secret-placeholder";',
					'export let MERCH_GUEST_TOKEN_SECRET = "merch-guest-token-secret-placeholder";',
					'export let STRIPE_WEBHOOK_SECRET = "webhook-signing-main-placeholder";',
					'export let STRIPE_CONNECT_WEBHOOK_SECRET = "webhook-signing-connect-placeholder";',
					'export const PRINTFUL_CLIENT_ID = "printful-client-id";',
					'export const PRINTFUL_CLIENT_SECRET = "printful-client-secret";',
					'export const PRINTFUL_OAUTH_STATE_SECRET = "printful-oauth-state-secret";',
					'export const PRINTFUL_OAUTH_SCOPE = "";',
					'globalThis.__setMerchEnvSecrets = (patch = {}) => {',
					'  if ("MERCH_GUEST_TOKEN_SECRET" in patch) MERCH_GUEST_TOKEN_SECRET = patch.MERCH_GUEST_TOKEN_SECRET;',
					'  if ("STRIPE_CONNECT_STATE_SECRET" in patch) STRIPE_CONNECT_STATE_SECRET = patch.STRIPE_CONNECT_STATE_SECRET;',
					'  if ("STRIPE_WEBHOOK_SECRET" in patch) STRIPE_WEBHOOK_SECRET = patch.STRIPE_WEBHOOK_SECRET;',
					'  if ("STRIPE_CONNECT_WEBHOOK_SECRET" in patch) STRIPE_CONNECT_WEBHOOK_SECRET = patch.STRIPE_CONNECT_WEBHOOK_SECRET;',
					'};'
				].join('\n')
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__merchTestHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__merchTestHarness.serviceSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: globalThis.__merchTestHarness.accessToken, user: globalThis.__merchTestHarness.sessionUser, verified: Boolean(globalThis.__merchTestHarness.sessionUser) });'
			};
		}
		if (normalizedSpecifier === '#lib/server/email') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const sendServerEmail = async (payload, options = {}) => {',
					'  if (globalThis.__merchTestHarness.failEmailAttemptsRemaining > 0) {',
					'    globalThis.__merchTestHarness.failEmailAttemptsRemaining -= 1;',
					'    throw new Error("Simulated email transport outage");',
					'  }',
					'  globalThis.__merchTestHarness.sentEmails.push({ ...payload, idempotencyKey: options?.idempotencyKey || null });',
					'  return { ok: true, messageId: `msg-${globalThis.__merchTestHarness.sentEmails.length}` };',
					'};'
				].join('\n')
			};
		}
		if (normalizedSpecifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const getStripeClient = () => globalThis.__merchTestHarness.stripeClient;',
					'export const resolveStripePublishableKey = () => "pub-placeholder";',
					'export const getStripePublishableKey = () => "pub-placeholder";',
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
		if (specifier.endsWith('.svelte')) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export default {};'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		if (specifier.startsWith('#lib/')) {
			return nextResolve(pathToFileURL(path.resolve('src/lib', specifier.slice(5))).href, context);
		}
		return nextResolve(specifier, context);
	}
});

const realStripeVerifier = new Stripe('stripe-secret-placeholder');

const { readResponseBuffer } = await import('./security.js');
const {
	DEFAULT_PRINTFUL_OAUTH_SCOPES,
	buildPrintfulAuthorizeUrl,
	printfulFetchV2,
	refreshPrintfulAccessToken
} = await import('./printful.js');
const { summarizeMerchOrderStatus } = await import('../merch/status.js');
const {
	authorizeAndLoadMerchConfirmation,
	calculateMerchQuote,
	createMerchCheckoutSession,
	createMerchPaymentIntent,
	finalizeMerchOrderByPaymentIntentId,
	finalizeMerchOrderBySessionId,
	getMerchAdminDashboard,
	getPublicMerchCatalog,
	listMerchOrdersForUser,
	lookupGuestMerchOrder,
	reconcileMerchStripeRefundEvent,
	refundMerchOrder,
	updateMerchPaymentIntent
} = await import('./merch.js');
const { POST: quoteEndpointPost } = await import('../../routes/api/merch/quote/+server.js');
const { POST: createCheckoutSessionPost } =
	await import('../../routes/api/merch/create-checkout-session/+server.js');
const { POST: createPaymentIntentPost } =
	await import('../../routes/api/merch/create-payment-intent/+server.js');
const { POST: updatePaymentIntentPost } =
	await import('../../routes/api/merch/update-payment-intent/+server.js');
const { POST: stripeWebhookPost } = await import('../../routes/api/stripe/webhook/+server.js');
const { load: loadCheckoutPage } = await import('../../routes/merch/checkout/+page.server.js');
const { load: loadConfirmationPage } =
	await import('../../routes/merch/confirmation/+page.server.js');
const { load: loadOrdersPage, actions: ordersActions } =
	await import('../../routes/merch/orders/+page.server.js');

/**
 * Builds an in-memory PostgREST + RPC mock Supabase client for merch tables,
 * faithfully modeling the transactional semantics of the 20261202235000 and 20261202235100 migrations.
 *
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
	/** @type {Array<{ table: string, mode: string, error: any }>} */
	const fromFailures = [];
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
		/** @type {string} */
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
			const injectedIdx = fromFailures.findIndex(
				(entry) => entry.table === table && (entry.mode === mode || entry.mode === '*')
			);
			if (injectedIdx >= 0) {
				const [injected] = fromFailures.splice(injectedIdx, 1);
				return { data: null, error: injected.error };
			}

			const currentRows = tables[table] ?? [];
			if (mode === 'insert') {
				const toInsert = (Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload]).map(
					(entry) => ({
						id: entry.id || `${table}-${autoIdCounter++}`,
						created_at: entry.created_at || '2026-12-01T12:00:00.000Z',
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
							(entry.store_id &&
								entry.partner_provider &&
								!entry.order_item_id &&
								row.store_id === entry.store_id &&
								row.partner_provider === entry.partner_provider) ||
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
				if (result.error) return { data: null, error: result.error };
				const rows = Array.isArray(result.data) ? result.data : [];
				return { data: rows[0] ?? null, error: null };
			},
			async single() {
				const result = execute();
				if (result.error) return { data: null, error: result.error };
				const rows = Array.isArray(result.data) ? result.data : [];
				if (!rows.length) {
					return { data: null, error: { message: 'Row not found' } };
				}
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
			if (!storeId || !attemptKey || !itemsInput.length) {
				return { data: null, error: { message: 'Invalid admit_merch_checkout_attempt payload' } };
			}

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
				if (existingItems.length === 0) {
					for (const item of itemsInput) {
						tables.merch_order_items.push({
							id: `merch_order_items-${autoIdCounter++}`,
							order_id: existing.id,
							created_at: nowIso,
							...structuredClone(item)
						});
					}
				}
				if (!existing.checkout_metadata?.stripe_idempotency_key && idempKey) {
					existing.checkout_metadata = {
						...(existing.checkout_metadata || {}),
						stripe_idempotency_key: idempKey
					};
				}
				const repairedCount = tables.merch_order_items.filter(
					(item) => item.order_id === existing.id
				).length;
				return {
					data: {
						action: 'existing',
						order: structuredClone(existing),
						items_count: repairedCount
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
			if (order.payment_status !== 'paid') {
				order.checkout_state = 'ready';
			}
			order.updated_at = nowIso;

			const guestToken = payload.guest_token;
			if (guestToken?.token_hash && guestToken?.email_hash && guestToken?.expires_at) {
				const existingToken = tables.merch_guest_order_tokens.find(
					(t) => t.token_hash === guestToken.token_hash
				);
				if (existingToken) {
					existingToken.email_hash = guestToken.email_hash;
					existingToken.expires_at = guestToken.expires_at;
					existingToken.revoked_at = null;
				} else {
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
			}
			return { data: { ok: true, order: structuredClone(order) }, error: null };
		}

		if (fnName === 'stage_merch_order_reprice') {
			const order = tables.merch_orders.find((row) => row.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			if (
				order.payment_status === 'paid' ||
				['paid', 'processing', 'fulfilled', 'refunded'].includes(order.status)
			) {
				return {
					data: { action: 'already_paid', order: structuredClone(order) },
					error: null
				};
			}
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
			if (
				order.payment_status === 'paid' ||
				['paid', 'processing', 'fulfilled', 'refunded'].includes(order.status)
			) {
				return {
					data: { action: 'already_paid', order: structuredClone(order) },
					error: null
				};
			}
			const staged = order.checkout_metadata?.pending_reprice;
			if (!staged) {
				if (
					order.checkout_state === 'ready' &&
					(!payload.expected_quote_version ||
						order.quote_version === payload.expected_quote_version)
				) {
					return {
						data: { action: 'already_committed', order: structuredClone(order) },
						error: null
					};
				}
				return { data: null, error: { message: 'No staged reprice found' } };
			}
			if (
				payload.expected_quote_version &&
				staged.quote_version !== payload.expected_quote_version
			) {
				return { data: null, error: { message: 'Staged quote_version mismatch' } };
			}
			const patch = staged.order_patch || {};
			Object.assign(order, structuredClone(patch), {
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
				if (payload.revoke_other_email_tokens !== false) {
					for (const tokenRow of tables.merch_guest_order_tokens) {
						if (
							tokenRow.order_id === order.id &&
							!tokenRow.revoked_at &&
							tokenRow.email_hash !== guestToken.email_hash
						) {
							tokenRow.revoked_at = nowIso;
						}
					}
				}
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

			const leaseUntilMs = existingEffect.lease_until
				? Date.parse(existingEffect.lease_until)
				: NaN;
			if (
				existingEffect.status === 'in_progress' &&
				Number.isFinite(leaseUntilMs) &&
				leaseUntilMs > Date.now()
			) {
				return {
					data: {
						claimed: false,
						reason: 'lease_active',
						lease_until: existingEffect.lease_until
					},
					error: null
				};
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
			return {
				data: { claimed: true, attempts, lease_until: nextLeaseIso },
				error: null
			};
		}

		const params = /** @type {Record<string, any>} */ (args || {});
		const rpcNowIso =
			typeof params.p_now === 'string' && params.p_now.trim() ? params.p_now.trim() : nowIso;

		if (fnName === 'claim_merch_order_refund') {
			const orderId = String(params.p_order_id || '').trim();
			if (!orderId) return { data: null, error: { message: 'Order id is required.' } };
			const order = tables.merch_orders.find((row) => row.id === orderId);
			if (!order) return { data: null, error: { message: 'Order not found.' } };
			if (
				!String(order.stripe_payment_intent_id || '').trim() ||
				!String(order.stripe_connected_account_id || '').trim()
			) {
				return { data: null, error: { message: 'Order is missing Stripe payment details.' } };
			}

			const cleanKey = String(params.p_idempotency_key || '').trim() || null;
			const cleanReason = String(params.p_reason || '').trim() || null;
			const reqAmount =
				params.p_requested_amount_cents === null || params.p_requested_amount_cents === undefined
					? null
					: Number(params.p_requested_amount_cents);
			const fingerprint =
				String(params.p_request_fingerprint || '').trim() ||
				`${reqAmount === null ? 'full' : String(reqAmount)}:${cleanReason || ''}`;
			const ttlSeconds = Math.max(1, Number(params.p_claim_ttl_seconds || 120));
			const leaseCutoffMs = Date.parse(rpcNowIso) - ttlSeconds * 1000;

			const orderRefunds = tables.merch_refunds.filter((r) => r.order_id === orderId);
			const succeededCents = orderRefunds
				.filter((r) => r.status === 'succeeded')
				.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0);
			const fullyRefundedNow =
				Number(order.total_cents || 0) > 0 && succeededCents >= Number(order.total_cents || 0);

			if (cleanKey) {
				const existing = orderRefunds.find((r) => r.idempotency_key === cleanKey);
				if (existing) {
					if (existing.request_fingerprint && existing.request_fingerprint !== fingerprint) {
						return {
							data: null,
							error: {
								message: 'Idempotency key was already used with different refund parameters.'
							}
						};
					}
					if (
						existing.completed_at &&
						(existing.status === 'succeeded' || existing.status === 'failed')
					) {
						if (existing.status === 'failed') {
							return {
								data: null,
								error: {
									message:
										existing.error_message ||
										'Previous refund attempt for this idempotency key failed.'
								}
							};
						}
						return {
							data: {
								action: 'replayed',
								order: structuredClone(order),
								refund: structuredClone(existing),
								fully_refunded: fullyRefundedNow
							},
							error: null
						};
					}
					const claimedMs = existing.claimed_at ? Date.parse(existing.claimed_at) : NaN;
					if (Number.isFinite(claimedMs) && claimedMs > leaseCutoffMs) {
						return {
							data: null,
							error: { message: 'Refund request is already in progress for this order.' }
						};
					}
					existing.claimed_at = rpcNowIso;
					existing.updated_at = rpcNowIso;
					return {
						data: {
							action: 'reclaimed',
							order: structuredClone(order),
							refund: structuredClone(existing),
							fully_refunded: fullyRefundedNow
						},
						error: null
					};
				}
			} else {
				const activeAny = orderRefunds.some((r) => {
					if (r.completed_at || !r.idempotency_key || !r.claimed_at) return false;
					return Date.parse(r.claimed_at) > leaseCutoffMs;
				});
				if (activeAny) {
					return {
						data: null,
						error: { message: 'Another refund is already in progress for this order.' }
					};
				}
				const reclaimCandidate = orderRefunds.find((r) => {
					if (r.completed_at || r.caller_supplied_key || !r.idempotency_key) return false;
					const cMs = r.claimed_at ? Date.parse(r.claimed_at) : NaN;
					return !Number.isFinite(cMs) || cMs <= leaseCutoffMs;
				});
				if (reclaimCandidate) {
					if (reclaimCandidate.request_fingerprint === fingerprint) {
						reclaimCandidate.claimed_at = rpcNowIso;
						reclaimCandidate.updated_at = rpcNowIso;
						return {
							data: {
								action: 'reclaimed',
								order: structuredClone(order),
								refund: structuredClone(reclaimCandidate),
								fully_refunded: fullyRefundedNow
							},
							error: null
						};
					}
					return {
						data: null,
						error: {
							message:
								'A previous refund attempt on this order did not finish reconciling; retry that refund first.'
						}
					};
				}
			}

			if (String(order.payment_status || '').toLowerCase() !== 'paid') {
				return { data: null, error: { message: 'Only paid orders can be refunded.' } };
			}

			const reservedCents = orderRefunds
				.filter((r) => r.status === 'succeeded' || r.status === 'pending')
				.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0);
			const hasUnfinalized = orderRefunds.some((r) => !r.completed_at || r.status === 'pending');
			const remainingCents = Number(order.total_cents || 0) - reservedCents;
			if (remainingCents <= 0) {
				return {
					data: null,
					error: {
						message: hasUnfinalized
							? 'Another refund is already in progress for this order.'
							: 'Order has already been fully refunded.'
					}
				};
			}

			let amountCents = 0;
			if (reqAmount === null) {
				if (hasUnfinalized) {
					return {
						data: null,
						error: { message: 'Another refund is already in progress for this order.' }
					};
				}
				amountCents = remainingCents;
			} else {
				if (reqAmount <= 0) {
					return { data: null, error: { message: 'Refund amount is invalid.' } };
				}
				if (reqAmount > remainingCents) {
					return {
						data: null,
						error: {
							message: `Refund amount exceeds remaining refundable balance ($${(remainingCents / 100).toFixed(2)}).`
						}
					};
				}
				amountCents = reqAmount;
			}

			const newId = `00000000-0000-4000-8000-${String(autoIdCounter++).padStart(12, '0')}`;
			const effectiveKey = cleanKey || `merch-refund:${newId}`;
			const created = {
				id: newId,
				order_id: orderId,
				stripe_refund_id: null,
				amount_cents: amountCents,
				reason: cleanReason,
				status: 'pending',
				created_by_user_id: params.p_created_by_user_id || null,
				idempotency_key: effectiveKey,
				caller_supplied_key: Boolean(cleanKey),
				request_fingerprint: fingerprint,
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
			const orderId = String(params.p_order_id || '').trim();
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === orderId
			);
			if (!refund) return { data: null, error: { message: 'Refund claim not found.' } };
			refund.stripe_requested_at = refund.stripe_requested_at || rpcNowIso;
			refund.updated_at = rpcNowIso;
			return { data: structuredClone(refund), error: null };
		}

		if (fnName === 'finalize_merch_order_refund') {
			const orderId = String(params.p_order_id || '').trim();
			const order = tables.merch_orders.find((o) => o.id === orderId);
			if (!order) return { data: null, error: { message: 'Order not found.' } };
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === orderId
			);
			if (!refund) return { data: null, error: { message: 'Refund claim not found.' } };

			let nextStatus = params.p_status;
			if (refund.status === 'succeeded') {
				nextStatus = 'succeeded';
			} else if (
				refund.status === 'failed' &&
				refund.completed_at &&
				params.p_status === 'pending'
			) {
				nextStatus = 'failed';
			}

			const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
			refund.stripe_refund_id = cleanStripeId || refund.stripe_refund_id || null;
			if (params.p_amount_cents && Number(params.p_amount_cents) > 0) {
				refund.amount_cents = Number(params.p_amount_cents);
			}
			refund.status = nextStatus;
			refund.error_message =
				nextStatus === 'failed'
					? String(params.p_error_message || '').trim() || refund.error_message || null
					: null;
			refund.claimed_at = null;
			if (refund.stripe_refund_id) {
				refund.stripe_requested_at = refund.stripe_requested_at || rpcNowIso;
			}
			refund.completed_at =
				nextStatus === 'succeeded' || nextStatus === 'failed'
					? refund.completed_at || rpcNowIso
					: null;
			refund.updated_at = rpcNowIso;

			const succeededCents = tables.merch_refunds
				.filter((r) => r.order_id === orderId && r.status === 'succeeded')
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
			const orderId = String(params.p_order_id || '').trim();
			const refund = tables.merch_refunds.find(
				(r) => r.id === params.p_refund_id && r.order_id === orderId
			);
			if (!refund) return { data: null, error: null };
			if (refund.completed_at && (refund.status === 'succeeded' || refund.status === 'failed')) {
				return { data: structuredClone(refund), error: null };
			}
			const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
			if (cleanStripeId) {
				refund.stripe_refund_id = cleanStripeId;
				refund.stripe_requested_at = refund.stripe_requested_at || rpcNowIso;
			}
			if (params.p_error_message) {
				refund.error_message = String(params.p_error_message).trim();
			}
			refund.claimed_at = null;
			refund.updated_at = rpcNowIso;
			return { data: structuredClone(refund), error: null };
		}

		if (fnName === 'reconcile_merch_stripe_refund') {
			const cleanPi = String(params.p_payment_intent_id || '').trim() || null;
			const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
			const targetOrder = params.p_order_id
				? tables.merch_orders.find((o) => o.id === params.p_order_id)
				: cleanPi
					? tables.merch_orders.find((o) => o.stripe_payment_intent_id === cleanPi)
					: null;
			if (!targetOrder) {
				return { data: { matched: false }, error: null };
			}
			if (
				cleanPi &&
				targetOrder.stripe_payment_intent_id &&
				targetOrder.stripe_payment_intent_id !== cleanPi
			) {
				return { data: { matched: false }, error: null };
			}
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
				(params.p_idempotency_key
					? orderRefunds.find((r) => r.idempotency_key === params.p_idempotency_key)
					: null) ||
				null;

			if (refund) {
				let nextStatus = params.p_status;
				if (refund.status === 'succeeded') {
					nextStatus = 'succeeded';
				} else if (
					refund.status === 'failed' &&
					refund.completed_at &&
					params.p_status === 'pending'
				) {
					nextStatus = 'failed';
				}
				refund.stripe_refund_id = cleanStripeId || refund.stripe_refund_id;
				if (params.p_amount_cents && Number(params.p_amount_cents) > 0) {
					refund.amount_cents = Number(params.p_amount_cents);
				}
				if (params.p_reason) refund.reason = params.p_reason;
				refund.status = nextStatus;
				refund.error_message =
					nextStatus === 'failed'
						? String(params.p_error_message || '').trim() || refund.error_message || null
						: null;
				refund.claimed_at = null;
				refund.stripe_requested_at = refund.stripe_requested_at || rpcNowIso;
				refund.completed_at =
					nextStatus === 'succeeded' || nextStatus === 'failed'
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
					caller_supplied_key: false,
					request_fingerprint: `${Number(params.p_amount_cents || 0)}:${params.p_reason || ''}`,
					claimed_at: null,
					stripe_requested_at: rpcNowIso,
					completed_at:
						params.p_status === 'succeeded' || params.p_status === 'failed' ? rpcNowIso : null,
					email_status: 'pending',
					email_claimed_at: null,
					email_sent_at: null,
					email_message_id: null,
					email_error: null,
					error_message: params.p_status === 'failed' ? params.p_error_message || null : null,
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
				targetOrder.status === 'refunded' ||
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
			const refundId = String(params.p_refund_id || '').trim();
			const orderId = String(params.p_order_id || '').trim();
			const refund = tables.merch_refunds.find((r) => r.id === refundId && r.order_id === orderId);
			if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
			if (refund.status !== 'succeeded') {
				return {
					data: {
						claimed: false,
						status: refund.email_status || 'pending',
						refund: structuredClone(refund)
					},
					error: null
				};
			}
			if (refund.email_sent_at || refund.email_status === 'sent') {
				return {
					data: { claimed: false, status: 'sent', refund: structuredClone(refund) },
					error: null
				};
			}
			const emailKey = `merch-refund-email:${refundId}`;
			const ledgerEntry = tables.email_delivery_idempotency.find(
				(entry) => entry.idempotency_key === emailKey
			);
			if (ledgerEntry) {
				refund.email_status = 'sent';
				refund.email_sent_at = refund.email_sent_at || ledgerEntry.sent_at || rpcNowIso;
				refund.email_message_id = refund.email_message_id || ledgerEntry.message_id || null;
				refund.email_claimed_at = null;
				refund.email_error = null;
				refund.updated_at = rpcNowIso;
				return {
					data: {
						claimed: false,
						status: 'sent',
						recovered_from_ledger: true,
						refund: structuredClone(refund)
					},
					error: null
				};
			}
			const ttlSeconds = Math.max(1, Number(params.p_claim_ttl_seconds || 120));
			const leaseCutoffMs = Date.parse(rpcNowIso) - ttlSeconds * 1000;
			const claimedMs = refund.email_claimed_at ? Date.parse(refund.email_claimed_at) : NaN;
			if (
				refund.email_status === 'sending' &&
				Number.isFinite(claimedMs) &&
				claimedMs > leaseCutoffMs
			) {
				return {
					data: { claimed: false, status: 'sending', refund: structuredClone(refund) },
					error: null
				};
			}
			refund.email_status = 'sending';
			refund.email_claimed_at = rpcNowIso;
			refund.updated_at = rpcNowIso;
			return {
				data: {
					claimed: true,
					status: 'sending',
					email_idempotency_key: emailKey,
					refund: structuredClone(refund)
				},
				error: null
			};
		}

		if (fnName === 'complete_merch_refund_email') {
			const refundId = String(params.p_refund_id || '').trim();
			const orderId = String(params.p_order_id || '').trim();
			const refund = tables.merch_refunds.find((r) => r.id === refundId && r.order_id === orderId);
			if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
			if (params.p_status === 'sent') {
				refund.email_status = 'sent';
				refund.email_sent_at = refund.email_sent_at || rpcNowIso;
				refund.email_message_id = params.p_message_id || refund.email_message_id || null;
				refund.email_claimed_at = null;
				refund.email_error = null;
				const emailKey = `merch-refund-email:${refundId}`;
				if (!tables.email_delivery_idempotency.some((e) => e.idempotency_key === emailKey)) {
					tables.email_delivery_idempotency.push({
						idempotency_key: emailKey,
						context: 'merch-refund-customer',
						message_id: refund.email_message_id,
						sent_at: refund.email_sent_at,
						created_at: rpcNowIso
					});
				}
			} else {
				refund.email_status = 'failed';
				refund.email_claimed_at = null;
				refund.email_error = params.p_error_message || null;
			}
			refund.updated_at = rpcNowIso;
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
		/**
		 * @param {string} table
		 * @param {string} mode
		 * @param {any} errorObj
		 */
		failNextFrom(table, mode, errorObj) {
			fromFailures.push({ table, mode, error: errorObj });
		},
		/** @param {string} table */
		from(table) {
			return createBuilder(table);
		},
		rpc
	};
}

/**
 * Stateful Stripe Connect mock supporting idempotency keys, concurrent `idempotency_key_in_use`
 * simulation, `paymentIntents.{create,retrieve,update,cancel}`, `refunds.create`, and real
 * `webhooks.constructEvent` verification.
 */
function createStatefulStripeMock() {
	/** @type {Map<string, any>} */
	const intents = new Map();
	/** @type {Map<string, Promise<any>>} */
	const inflightIdempotency = new Map();
	/** @type {Map<string, { paramsJson: string, intentId: string }>} */
	const completedIdempotency = new Map();
	/** @type {any[]} */
	const calls = [];
	let seq = 1;
	let simulateConcurrentInUseOnce = false;
	let createLatencyMs = 0;

	return {
		intents,
		calls,
		enableConcurrentInUseOnce() {
			simulateConcurrentInUseOnce = true;
		},
		/** @param {number} ms */
		setCreateLatencyMs(ms) {
			createLatencyMs = ms;
		},
		webhooks: realStripeVerifier.webhooks,
		paymentIntents: {
			/**
			 * @param {any} params
			 * @param {any} [opts]
			 */
			async create(params, opts = {}) {
				const idempKey = `${opts?.stripeAccount || 'platform'}:${opts?.idempotencyKey || ''}`;
				calls.push({
					op: 'create',
					params: structuredClone(params),
					opts: structuredClone(opts)
				});

				const canonicalParams = JSON.stringify({
					amount: params.amount,
					currency: params.currency,
					receipt_email: params.receipt_email
				});

				if (opts?.idempotencyKey && completedIdempotency.has(idempKey)) {
					const prev = completedIdempotency.get(idempKey);
					if (prev && prev.paramsJson !== canonicalParams) {
						const mismatchErr = /** @type {any} */ (
							new Error('Keys for idempotent requests can only be used with the same parameters.')
						);
						mismatchErr.statusCode = 400;
						mismatchErr.code = 'idempotency_error';
						throw mismatchErr;
					}
					if (prev) {
						return structuredClone(intents.get(prev.intentId));
					}
				}

				if (opts?.idempotencyKey && inflightIdempotency.has(idempKey)) {
					if (simulateConcurrentInUseOnce) {
						simulateConcurrentInUseOnce = false;
						const inUseErr = /** @type {any} */ (
							new Error(
								'There is currently another in-progress request using this Idempotency Key.'
							)
						);
						inUseErr.statusCode = 409;
						inUseErr.code = 'idempotency_key_in_use';
						throw inUseErr;
					}
					const resolved = await inflightIdempotency.get(idempKey);
					return structuredClone(resolved);
				}

				const createPromise = (async () => {
					if (createLatencyMs > 0) {
						await new Promise((resolve) => setTimeout(resolve, createLatencyMs));
					}
					const id = `intent_mock_${seq++}`;
					const created = {
						id,
						object: 'payment_intent',
						amount: params.amount,
						amount_received: 0,
						currency: params.currency || 'usd',
						status: 'requires_payment_method',
						client_secret: `csecret_${id}_tok`,
						receipt_email: params.receipt_email || null,
						description: params.description || null,
						metadata: structuredClone(params.metadata || {}),
						latest_charge: null,
						stripeAccount: opts?.stripeAccount || null
					};
					intents.set(id, created);
					if (opts?.idempotencyKey) {
						completedIdempotency.set(idempKey, {
							paramsJson: canonicalParams,
							intentId: id
						});
					}
					return created;
				})();

				if (opts?.idempotencyKey) {
					inflightIdempotency.set(idempKey, createPromise);
				}
				try {
					const created = await createPromise;
					return structuredClone(created);
				} finally {
					if (opts?.idempotencyKey) {
						inflightIdempotency.delete(idempKey);
					}
				}
			},
			/**
			 * @param {string} id
			 * @param {any} [_params]
			 * @param {any} [opts]
			 */
			async retrieve(id, _params = {}, opts = {}) {
				calls.push({ op: 'retrieve', id, opts: structuredClone(opts) });
				const found = intents.get(id);
				if (!found) {
					const err = /** @type {any} */ (new Error(`No such payment_intent: ${id}`));
					err.statusCode = 404;
					throw err;
				}
				return structuredClone(found);
			},
			/**
			 * @param {string} id
			 * @param {any} params
			 * @param {any} [opts]
			 */
			async update(id, params, opts = {}) {
				calls.push({
					op: 'update',
					id,
					params: structuredClone(params),
					opts: structuredClone(opts)
				});
				const found = intents.get(id);
				if (!found) {
					const err = /** @type {any} */ (new Error(`No such payment_intent: ${id}`));
					err.statusCode = 404;
					throw err;
				}
				if (params.amount !== undefined) found.amount = params.amount;
				if (params.receipt_email !== undefined) found.receipt_email = params.receipt_email;
				if (params.description !== undefined) found.description = params.description;
				if (params.metadata !== undefined) {
					found.metadata = { ...found.metadata, ...structuredClone(params.metadata) };
				}
				return structuredClone(found);
			},
			/**
			 * @param {string} id
			 * @param {any} [_params]
			 * @param {any} [opts]
			 */
			async cancel(id, _params = {}, opts = {}) {
				calls.push({ op: 'cancel', id, opts: structuredClone(opts) });
				const found = intents.get(id);
				if (!found) {
					const err = /** @type {any} */ (new Error(`No such payment_intent: ${id}`));
					err.statusCode = 404;
					throw err;
				}
				found.status = 'canceled';
				return structuredClone(found);
			}
		},
		refunds: {
			/**
			 * @param {any} params
			 * @param {any} [opts]
			 */
			async create(params, opts = {}) {
				calls.push({
					op: 'refund',
					params: structuredClone(params),
					opts: structuredClone(opts)
				});
				const found = intents.get(params.payment_intent);
				const refundAmount = params.amount || found?.amount || 0;
				const refundObj = {
					id: `re_mock_${seq++}`,
					amount: refundAmount,
					status: 'succeeded',
					reason: params.reason || null
				};
				if (found) {
					const prevRefunds = found.latest_charge?.refunds?.data || [];
					const nextRefunds = [...prevRefunds, refundObj];
					const totalRefunded = nextRefunds.reduce(
						(sum, entry) => sum + Number(entry.amount || 0),
						0
					);
					found.latest_charge = {
						id: found.latest_charge?.id || `ch_for_${found.id}`,
						payment_intent: found.id,
						amount: found.amount,
						amount_refunded: totalRefunded,
						refunded: totalRefunded >= found.amount,
						refunds: { object: 'list', data: nextRefunds, has_more: false }
					};
				}
				return refundObj;
			},
			/**
			 * @param {any} [params]
			 * @param {any} [opts]
			 */
			async list(params = {}, opts = {}) {
				calls.push({
					op: 'refunds.list',
					params: structuredClone(params),
					opts: structuredClone(opts)
				});
				const found = params?.payment_intent ? intents.get(params.payment_intent) : null;
				const allRefunds = Array.isArray(found?.latest_charge?.refunds?.data)
					? found.latest_charge.refunds.data
					: [];
				const limit = Math.max(1, Number(params?.limit || 100));
				let startIdx = 0;
				if (params?.starting_after) {
					const idx = allRefunds.findIndex((r) => r.id === params.starting_after);
					startIdx = idx >= 0 ? idx + 1 : allRefunds.length;
				}
				const slice = allRefunds.slice(startIdx, startIdx + limit);
				return {
					object: 'list',
					data: structuredClone(slice),
					has_more: startIdx + limit < allRefunds.length
				};
			}
		}
	};
}

/**
 * @returns {Record<string, any[]>}
 */
function createFixtureTables() {
	return {
		merch_stores: [
			{
				id: 'store-main',
				slug: 'main',
				name: '3 Feet Please Merch',
				group_id: null,
				is_active: true,
				printful_enabled: true,
				printful_store_id: 7788
			}
		],
		merch_partner_accounts: [
			{
				id: 'partner-pf-1',
				store_id: 'store-main',
				partner_provider: 'printful',
				access_token: 'pf-access-initial',
				refresh_token: 'pf-refresh-initial',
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
				mode: 'flat_rate',
				flat_rate_bps: 500,
				notes: '5% test tax'
			}
		],
		merch_fulfillment_methods: [],
		merch_shipping_rules: [],
		donation_accounts: [
			{
				id: 'main',
				recipient_type: 'organization',
				group_id: null,
				stripe_account_id: 'acct_main_connected',
				charges_enabled: true
			}
		],
		merch_products: [
			{
				id: 'prod-jersey',
				store_id: 'store-main',
				slug: '3fp-jersey',
				name: '3FP High-Vis Jersey',
				description: 'High-visibility jersey',
				image_url: 'https://3fp.org/jersey.png',
				status: 'active',
				sort_order: 1,
				metadata: {
					badge: 'Limited Drop',
					printful_product: { id: 991122, external_id: 'internal-sync-blob' },
					printful_image_details: [{ id: 'raw-printful-img' }]
				},
				created_at: '2026-11-01T00:00:00.000Z'
			}
		],
		merch_product_variants: [
			{
				id: 'var-jersey-m',
				product_id: 'prod-jersey',
				name: 'Medium',
				sku: '3FP-JERSEY-M',
				option_values: { size: 'M' },
				price_cents: 3200,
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
		merch_refunds: [],
		profiles: [{ user_id: 'admin-1', email: 'admin@3fp.org', admin: true }]
	};
}

const VALID_US_SHIPPING_ADDRESS = {
	line1: '123 Main St',
	city: 'Portland',
	state: 'OR',
	postalCode: '97201',
	country: 'US'
};

/**
 * @param {string} ip
 * @param {string} urlString
 * @param {RequestInit} [init]
 */
function buildRequestEvent(ip, urlString, init = {}) {
	const url = new URL(urlString);
	/** @type {Record<string, string>} */
	const headersOut = {};
	return /** @type {any} */ ({
		url,
		request: new Request(urlString, init),
		cookies: {
			get: () => undefined,
			set: () => {},
			delete: () => {}
		},
		fetch: globalThis.fetch,
		getClientAddress: () => ip,
		setHeaders(next) {
			Object.assign(headersOut, next);
		},
		_headersOut: headersOut
	});
}

/**
 * @param {string} ip
 * @param {any} eventPayload
 * @param {string} [signingSecret]
 */
function buildSignedWebhookEvent(
	ip,
	eventPayload,
	signingSecret = 'webhook-signing-connect-placeholder'
) {
	const rawPayload = JSON.stringify(eventPayload);
	const signature = Stripe.webhooks.generateTestHeaderString({
		payload: rawPayload,
		secret: signingSecret
	});
	return buildRequestEvent(ip, 'https://3fp.org/api/stripe/webhook', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'stripe-signature': signature
		},
		body: rawPayload
	});
}

test('merch checkout session requires a caller-supplied idempotency key', async () => {
	const response = await createCheckoutSessionPost(
		buildRequestEvent('198.51.100.80', 'https://3fp.org/api/merch/create-checkout-session', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ items: [] })
		})
	);

	assert.equal(response.status, 400);
	assert.deepEqual(await response.json(), {
		ok: false,
		code: 'invalid_checkout_attempt_key',
		retryable: false,
		error: 'A valid checkoutAttemptKey is required.',
		quote: null
	});

	const helperResult = await createMerchCheckoutSession({
		requestUrl: new URL('https://3fp.org/api/merch/create-checkout-session'),
		checkoutAttemptKey: 'a'.repeat(161),
		items: [],
		manualFulfillmentMethodId: null,
		printfulShippingOptionId: null,
		donationAmount: null,
		customer: null,
		shippingAddress: null,
		notes: '',
		customerUserId: null
	});
	assert.equal(helperResult.ok, false);
	if (!helperResult.ok) {
		assert.equal(helperResult.code, 'invalid_checkout_attempt_key');
	}
});

test('readResponseBuffer returns null by default on non-OK responses and reads error bodies only when opted in', async () => {
	const errorPayload = JSON.stringify({
		error: { message: 'Missing shipping_rates OAuth scope.' }
	});

	const defaultResult = await readResponseBuffer(
		new Response(errorPayload, {
			status: 403,
			headers: { 'content-type': 'application/json' }
		}),
		64 * 1024
	);
	assert.equal(defaultResult, null);

	const optInResult = await readResponseBuffer(
		new Response(errorPayload, {
			status: 403,
			headers: { 'content-type': 'application/json' }
		}),
		64 * 1024,
		{ allowErrorResponses: true }
	);
	assert.ok(optInResult);
	assert.match(optInResult.toString('utf8'), /Missing shipping_rates OAuth scope/);
});

test('Printful OAuth includes shipping_rates scope and preserves upstream v2 & OAuth error details', async () => {
	assert.ok(DEFAULT_PRINTFUL_OAUTH_SCOPES.includes('shipping_rates'));
	const authorizeUrl = new URL(
		buildPrintfulAuthorizeUrl({
			redirectUrl: 'https://3fp.org/api/merch/partners/printful/callback',
			state: 'signed-oauth-state'
		})
	);
	const requestedScopes = (authorizeUrl.searchParams.get('scope') || '').split(/\s+/);
	assert.ok(requestedScopes.includes('shipping_rates'));
	assert.ok(requestedScopes.includes('orders'));

	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes('oauth/token')) {
				return new Response(
					JSON.stringify({ error_description: 'Refresh token has been revoked by store owner.' }),
					{ status: 400, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(
				JSON.stringify({
					detail: 'Access token is missing required scope: shipping_rates'
				}),
				{ status: 403, headers: { 'content-type': 'application/json' } }
			);
		};

		await assert.rejects(
			() => refreshPrintfulAccessToken({ refreshToken: 'expired-refresh' }),
			/** @param {any} err */ (err) => {
				assert.equal(err.status, 400);
				assert.match(err.message, /Refresh token has been revoked by store owner/);
				return true;
			}
		);

		await assert.rejects(
			() =>
				printfulFetchV2('/shipping-rates', {
					accessToken: 'bad-token',
					method: 'POST',
					storeId: 7788,
					body: {}
				}),
			/** @param {any} err */ (err) => {
				assert.equal(err.status, 403);
				assert.match(err.message, /Access token is missing required scope: shipping_rates/);
				return true;
			}
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('Finding 2: validates live and fallback Printful shipping rates, rejects invalid/non-USD/expired rates, prevents silent substitution, and requires explicit fallback acceptance', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	globalThis.__merchTestHarness.serviceSupabase = mockDb;

	const nowMs = Date.parse('2026-12-01T12:00:00.000Z');
	const originalFetch = globalThis.fetch;
	/** @type {string[]} */
	const printfulCalls = [];
	try {
		// Quote-level rate validator checks: malformed, <= 0, non-USD, expired, and reserved fallback IDs are rejected
		const invalidRates = [
			null,
			{ id: 'US_STANDARD_FALLBACK', name: 'Reserved Fallback', rate: '5.99', currency: 'USD' },
			{ id: 'FREE', name: 'Zero Rate', rate: '0.00', currency: 'USD' },
			{ id: 'NEG', name: 'Negative Rate', rate: '-4.50', currency: 'USD' },
			{ id: 'BAD_STR', name: 'Malformed Rate', rate: 'abc', currency: 'USD' },
			{ id: 'EUR_RATE', name: 'Euro Rate', rate: '6.50', currency: 'EUR' },
			{ id: 'NO_CURR', name: 'Missing Currency', rate: '6.50' },
			{
				id: 'EXPIRED_RATE',
				name: 'Expired Carrier Quote',
				rate: '6.50',
				currency: 'USD',
				expires_at: '2026-12-01T11:59:59.000Z'
			}
		];
		globalThis.fetch = async () =>
			new Response(JSON.stringify({ data: invalidRates }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		const allInvalidQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			now: nowMs
		});
		assert.equal(allInvalidQuote.ok, false);
		if (!allInvalidQuote.ok) {
			assert.equal(allInvalidQuote.status, 503);
			assert.match(allInvalidQuote.error, /no valid USD shipping rates/i);
		}

		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					data: [
						...invalidRates,
						{
							id: 'PRINTFUL_FAST',
							name: 'Flat Rate (Standard)',
							rate: '6.50',
							currency: 'usd',
							min_delivery_days: 3,
							max_delivery_days: 6,
							expires_at: '2026-12-01T12:30:00.000Z'
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		const validFilteredQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			now: nowMs
		});
		assert.equal(validFilteredQuote.ok, true);
		if (validFilteredQuote.ok) {
			assert.equal(validFilteredQuote.quote.printful.options.length, 1);
			assert.equal(validFilteredQuote.quote.printful.options[0]?.amountCents, 650);
			assert.equal(validFilteredQuote.quote.printful.options[0]?.currency, 'USD');
			assert.equal(validFilteredQuote.quote.shippingAddressReady, true);
		}

		const zipPlusFourQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			shippingAddress: { ...VALID_US_SHIPPING_ADDRESS, postalCode: '97201-1234' },
			now: nowMs
		});
		assert.equal(zipPlusFourQuote.ok, true);
		if (zipPlusFourQuote.ok) {
			assert.equal(zipPlusFourQuote.quote.shippingAddressReady, true);
		}

		globalThis.fetch = async (input) => {
			printfulCalls.push(String(input));
			throw new Error('Printful must not be called for partial ZIP codes');
		};

		// 1-digit ZIP via POST /api/merch/quote -> zero Printful calls, HTTP 200 JSON with totals intact (extra JSON fields ignored)
		const partialZipEvent = buildRequestEvent('203.0.113.10', 'https://3fp.org/api/merch/quote', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storeSlug: 'main',
				items: [{ variantId: 'var-jersey-m', quantity: 2 }],
				shippingAddress: {
					line1: '123 Main St',
					city: 'Portland',
					state: 'OR',
					postalCode: '9',
					country: 'US'
				},
				donationAmount: 10,
				acceptFallbackShipping: true,
				acceptedFallbackAmountCents: 599
			})
		});
		const partialResponse = await quoteEndpointPost(partialZipEvent);
		assert.equal(partialResponse.status, 200);
		const partialBody = await partialResponse.json();
		assert.equal(partialBody.ok, true);
		assert.equal(printfulCalls.length, 0);
		assert.equal(partialBody.quote.shippingAddressReady, false);
		assert.equal(partialBody.quote.checkoutReady, false);
		assert.equal(partialBody.quote.quoteToken, null);
		assert.equal(partialBody.quote.totalCents, 7720);

		const invalidStateQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			shippingAddress: {
				line1: '123 Main St',
				city: 'Portland',
				state: 'ZZ',
				postalCode: '97201',
				country: 'US'
			},
			now: nowMs
		});
		assert.equal(invalidStateQuote.ok, true);
		if (invalidStateQuote.ok) {
			assert.equal(invalidStateQuote.quote.shippingAddressReady, false);
		}
		assert.equal(printfulCalls.length, 0);

		// Token refresh retry + filtering out non-USD/zero/expired rates while keeping valid USD option
		let rateAttempt = 0;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.includes('oauth/token')) {
				return new Response(
					JSON.stringify({
						access_token: 'pf-access-refreshed',
						refresh_token: 'pf-refresh-next',
						expires_at: Math.floor(Date.now() / 1000) + 3600
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			rateAttempt += 1;
			if (rateAttempt === 1) {
				return new Response(JSON.stringify({ detail: 'Expired token' }), {
					status: 401,
					headers: { 'content-type': 'application/json' }
				});
			}
			assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer pf-access-refreshed');
			return new Response(
				JSON.stringify({
					data: [
						{ id: 'BAD_EUR', name: 'EUR Express', rate: '5.00', currency: 'EUR' },
						{ id: 'BAD_ZERO', name: 'Zero Promo', rate: '0.00', currency: 'USD' },
						{
							id: 'BAD_EXP',
							name: 'Expired Rate',
							rate: '4.50',
							currency: 'USD',
							expires_at: '2020-01-01T00:00:00.000Z'
						},
						{
							id: 'PRINTFUL_FAST',
							name: 'Flat Rate (Standard)',
							rate: '6.50',
							currency: 'USD',
							min_delivery_days: 4,
							max_delivery_days: 7
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		const refreshedQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: null,
			shippingAddress: {
				line1: '123 Main St',
				city: 'Portland',
				state: 'Oregon',
				postalCode: '97201',
				country: 'US'
			},
			donationCents: 0
		});
		assert.equal(refreshedQuote.ok, true);
		if (refreshedQuote.ok) {
			assert.equal(refreshedQuote.quote.printful.options.length, 1);
			assert.equal(refreshedQuote.quote.printful.options[0].id, 'PRINTFUL_FAST');
			assert.equal(refreshedQuote.quote.printfulShippingFeeCents, 650);
			assert.equal(refreshedQuote.quote.checkoutReady, true);
			assert.ok(refreshedQuote.quote.quoteToken);
		}
		assert.equal(rateAttempt, 2);

		// Missing/expired selected rate NEVER silently substitutes PRINTFUL_FAST
		const staleLiveSelection = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'EXPRESS_OVERNIGHT_EXPIRED',
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 0
		});
		assert.equal(staleLiveSelection.ok, false);
		if (!staleLiveSelection.ok) {
			assert.equal(staleLiveSelection.status, 409);
			assert.equal(staleLiveSelection.code, 'shipping_option_unavailable');
			assert.equal(staleLiveSelection.quote.printful.selectedOption, null);
			assert.equal(staleLiveSelection.quote.checkoutReady, false);
		}

		// Provider returns ONLY invalid non-USD rates -> fails closed with HTTP 503 service_unavailable (no silent fallback)
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					data: [{ id: 'CAD_ONLY', name: 'Canada Post', rate: '9.00', currency: 'CAD' }]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);

		const allInvalidRatesQuote = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: null,
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 0
		});
		assert.equal(allInvalidRatesQuote.ok, false);
		if (!allInvalidRatesQuote.ok) {
			assert.equal(allInvalidRatesQuote.status, 503);
			assert.equal(allInvalidRatesQuote.code, 'service_unavailable');
			assert.equal(allInvalidRatesQuote.retryable, true);
			assert.match(allInvalidRatesQuote.error, /No valid USD shipping rates/i);
		}

		// Provider failure (HTTP 500) with previously selected live rate -> HTTP 503 service_unavailable (no silent fallback)
		globalThis.fetch = async () =>
			new Response(JSON.stringify({ detail: 'Upstream Printful carrier outage' }), {
				status: 500,
				headers: { 'content-type': 'application/json' }
			});

		const liveToOutageFailure = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 2 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 500
		});
		assert.equal(liveToOutageFailure.ok, false);
		if (!liveToOutageFailure.ok) {
			assert.equal(liveToOutageFailure.status, 503);
			assert.equal(liveToOutageFailure.code, 'service_unavailable');
			assert.equal(liveToOutageFailure.retryable, true);
		}

		// Checkout submission during Printful shipping outage -> HTTP 503 service_unavailable with zero Stripe calls and zero draft orders
		const stripeMock = createStatefulStripeMock();
		globalThis.__merchTestHarness.stripeClient = stripeMock;

		const outageCreateRes = await createPaymentIntentPost(
			buildRequestEvent('203.0.113.11', 'https://3fp.org/api/merch/create-payment-intent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					checkoutAttemptKey: 'attempt_outage_gate_1',
					items: [{ variantId: 'var-jersey-m', quantity: 2 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					donationAmount: 5,
					customer: { name: 'Rider', email: 'rider@example.com' },
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(outageCreateRes.status, 503);
		const outageCreateBody = await outageCreateRes.json();
		assert.equal(outageCreateBody.ok, false);
		assert.equal(outageCreateBody.code, 'service_unavailable');
		assert.equal(outageCreateBody.retryable, true);
		assert.equal(stripeMock.calls.length, 0);
		assert.equal(mockDb.tables.merch_orders.length, 0);

		// Live carrier rates recover -> reserved US_STANDARD_FALLBACK ID or stale selection is rejected with 409 shipping_option_unavailable
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					data: [
						{
							id: 'PRINTFUL_FAST',
							name: 'Flat Rate (Standard)',
							rate: '6.50',
							currency: 'USD'
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);

		const recoveredQuoteRes = await quoteEndpointPost(
			buildRequestEvent('203.0.113.11', 'https://3fp.org/api/merch/quote', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					items: [{ variantId: 'var-jersey-m', quantity: 2 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					shippingAddress: VALID_US_SHIPPING_ADDRESS,
					donationAmount: 5
				})
			})
		);
		assert.equal(recoveredQuoteRes.status, 200);
		const recoveredQuoteBody = await recoveredQuoteRes.json();
		assert.equal(recoveredQuoteBody.quote.printful.selectedOption.id, 'PRINTFUL_FAST');
		assert.ok(recoveredQuoteBody.quote.quoteToken);

		const reservedFallbackIdSubmission = await createMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: 'attempt_reserved_fallback_reject',
			items: [{ variantId: 'var-jersey-m', quantity: 2 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'US_STANDARD_FALLBACK',
			quoteToken: recoveredQuoteBody.quote.quoteToken,
			expectedQuoteVersion: recoveredQuoteBody.quote.quoteVersion,
			expectedTotalCents: recoveredQuoteBody.quote.totalCents,
			donationAmount: 5,
			customer: { name: 'Rider', email: 'rider@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			customerUserId: null
		});
		assert.equal(reservedFallbackIdSubmission.ok, false);
		if (!reservedFallbackIdSubmission.ok) {
			assert.equal(reservedFallbackIdSubmission.status, 409);
			assert.equal(reservedFallbackIdSubmission.code, 'shipping_option_unavailable');
			assert.equal(reservedFallbackIdSubmission.quote.printful.selectedOption, null);
			assert.equal(reservedFallbackIdSubmission.quote.printful.options[0].id, 'PRINTFUL_FAST');
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('Finding 1: binds PaymentIntent to quoteVersion & expiry, blocks stale prices/rates after decline or expiry, and cancels Stripe intent if DB reprice commit fails', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	const stripeMock = createStatefulStripeMock();
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.stripeClient = stripeMock;

	let liveShippingRateDollars = '6.50';
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					data: [
						{
							id: 'PRINTFUL_FAST',
							name: 'Flat Rate (Standard)',
							rate: liveShippingRateDollars,
							currency: 'USD'
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);

		const baseNow = 1_765_000_000_000;
		const initialQuoteRes = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 0,
			now: baseNow,
			quoteTtlMs: 60_000
		});
		assert.equal(initialQuoteRes.ok, true);
		if (!initialQuoteRes.ok) return;
		const initialQuote = initialQuoteRes.quote;
		assert.equal(initialQuote.totalCents, 4010); // 3200 + 160 tax + 650 shipping
		assert.match(String(initialQuote.quoteToken), /^mqt_/);

		// Expired quote is rejected with 409 quote_expired before creating any PaymentIntent
		const expiredCreate = await createMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: 'attempt_expired_quote_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: initialQuote.quoteToken,
			expectedQuoteVersion: initialQuote.quoteVersion,
			expectedTotalCents: initialQuote.totalCents,
			donationAmount: 0,
			customer: { name: 'Alex Rider', email: 'alex@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			customerUserId: null,
			now: baseNow + 120_000
		});
		assert.equal(expiredCreate.ok, false);
		if (!expiredCreate.ok) {
			assert.equal(expiredCreate.status, 409);
			assert.equal(expiredCreate.code, 'quote_expired');
			assert.ok(expiredCreate.quote?.quoteToken);
		}
		assert.equal(stripeMock.calls.length, 0);

		// Valid current quote creates PaymentIntent bound to quoteVersion + quoteExpiresAt
		const created = await createMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: 'attempt_decline_reprice_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: initialQuote.quoteToken,
			expectedQuoteVersion: initialQuote.quoteVersion,
			expectedTotalCents: initialQuote.totalCents,
			donationAmount: 0,
			customer: { name: 'Alex Rider', email: 'alex@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			customerUserId: null,
			now: baseNow + 5_000
		});
		assert.equal(created.ok, true);
		if (!created.ok) return;
		assert.equal(created.amountCents, 4010);
		assert.equal(created.quoteVersion, initialQuote.quoteVersion);
		const firstPi = stripeMock.intents.get(created.paymentIntentId);
		assert.equal(firstPi.metadata.quote_version, initialQuote.quoteVersion);

		// Simulate card decline on Stripe, then catalog price AND Printful shipping rate both change!
		firstPi.last_payment_error = { code: 'card_declined', message: 'Your card was declined.' };
		mockDb.tables.merch_product_variants[0].price_cents = 3600; // $36.00 (+$4.00, tax 180)
		liveShippingRateDollars = '8.50'; // $8.50 (+$2.00) -> new total = 3600 + 180 + 850 = 4630

		// Re-submitting with stale quote after decline returns 409 quote_changed + fresh quote
		const staleAfterDecline = await updateMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/update-payment-intent'),
			paymentIntentId: created.paymentIntentId,
			clientSecret: created.clientSecret,
			checkoutAttemptKey: 'attempt_decline_reprice_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: initialQuote.quoteToken,
			expectedQuoteVersion: initialQuote.quoteVersion,
			expectedTotalCents: initialQuote.totalCents,
			donationAmount: 0,
			customer: { name: 'Alex Rider', email: 'alex@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			now: baseNow + 15_000
		});
		assert.equal(staleAfterDecline.ok, false);
		if (staleAfterDecline.ok) return;
		assert.equal(staleAfterDecline.status, 409);
		assert.equal(staleAfterDecline.code, 'quote_changed');
		assert.equal(staleAfterDecline.quote.totalCents, 4630);
		assert.notEqual(staleAfterDecline.quote.quoteVersion, initialQuote.quoteVersion);

		// Inject a DB failure on commit_merch_order_reprice AFTER Stripe paymentIntents.update succeeds!
		const refreshedQuote = staleAfterDecline.quote;
		mockDb.failNextRpc('commit_merch_order_reprice', {
			message: 'Simulated transient serialization failure during commit_merch_order_reprice'
		});

		const failedCommitUpdate = await updateMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/update-payment-intent'),
			paymentIntentId: created.paymentIntentId,
			clientSecret: created.clientSecret,
			checkoutAttemptKey: 'attempt_decline_reprice_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: refreshedQuote.quoteToken,
			expectedQuoteVersion: refreshedQuote.quoteVersion,
			expectedTotalCents: refreshedQuote.totalCents,
			donationAmount: 0,
			customer: { name: 'Alex Rider', email: 'alex-updated@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: 'Updated card',
			now: baseNow + 20_000
		});
		assert.equal(failedCommitUpdate.ok, false);
		if (!failedCommitUpdate.ok) {
			assert.equal(failedCommitUpdate.status, 500);
		}
		// PaymentIntent MUST have been canceled so it cannot be confirmed against stale DB rows!
		assert.equal(stripeMock.intents.get(created.paymentIntentId).status, 'canceled');
		// Original merch_order_items remain intact (never left empty!)
		assert.equal(mockDb.tables.merch_order_items.length, 1);
		assert.equal(mockDb.tables.merch_order_items[0].unit_price_cents, 3200);

		// Retrying updateMerchPaymentIntent recovers cleanly by creating a replacement PaymentIntent and committing atomically
		const recoveredUpdate = await updateMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/update-payment-intent'),
			paymentIntentId: created.paymentIntentId,
			clientSecret: created.clientSecret,
			checkoutAttemptKey: 'attempt_decline_reprice_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: refreshedQuote.quoteToken,
			expectedQuoteVersion: refreshedQuote.quoteVersion,
			expectedTotalCents: refreshedQuote.totalCents,
			donationAmount: 0,
			customer: { name: 'Alex Rider', email: 'alex-updated@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: 'Updated card',
			now: baseNow + 22_000
		});
		assert.equal(recoveredUpdate.ok, true);
		if (!recoveredUpdate.ok) return;
		assert.notEqual(recoveredUpdate.paymentIntentId, created.paymentIntentId);
		assert.equal(recoveredUpdate.amountCents, 4630);
		assert.equal(recoveredUpdate.quoteVersion, refreshedQuote.quoteVersion);

		// Order + items are atomically updated, and the old guest token for alex@example.com is revoked!
		assert.equal(mockDb.tables.merch_orders.length, 1);
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 4630);
		assert.equal(mockDb.tables.merch_orders[0].checkout_state, 'ready');
		assert.equal(
			mockDb.tables.merch_orders[0].stripe_payment_intent_id,
			recoveredUpdate.paymentIntentId
		);
		assert.equal(mockDb.tables.merch_order_items.length, 1);
		assert.equal(mockDb.tables.merch_order_items[0].unit_price_cents, 3600);
		const revokedOldTokenLookup = await lookupGuestMerchOrder({
			token: created.guestOrderToken,
			now: baseNow + 25_000
		});
		assert.equal(
			revokedOldTokenLookup.ok,
			false,
			'guest token bound to prior customer email must be revoked after email change'
		);
		assert.equal(revokedOldTokenLookup.status, 404);
		const verifiedNewTokenLookup = await lookupGuestMerchOrder({
			token: recoveredUpdate.guestOrderToken,
			now: baseNow + 25_000
		});
		assert.equal(verifiedNewTokenLookup.ok, true);
		if (verifiedNewTokenLookup.ok) {
			assert.equal(verifiedNewTokenLookup.order?.id, mockDb.tables.merch_orders[0].id);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('Finding 3: makes PaymentIntent creation and order writes idempotent across lost responses, concurrent submits, and post-Stripe DB failures', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	const stripeMock = createStatefulStripeMock();
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.stripeClient = stripeMock;

	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({
					data: [
						{
							id: 'PRINTFUL_FAST',
							name: 'Flat Rate (Standard)',
							rate: '6.50',
							currency: 'USD'
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);

		const nowMs = 1_765_100_000_000;
		const quoteRes = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 2 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 500,
			now: nowMs
		});
		assert.equal(quoteRes.ok, true);
		if (!quoteRes.ok) return;
		const quote = quoteRes.quote;

		const buildAttemptParams = (attemptKey) => ({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: attemptKey,
			items: [{ variantId: 'var-jersey-m', quantity: 2 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: quote.quoteToken,
			expectedQuoteVersion: quote.quoteVersion,
			expectedTotalCents: quote.totalCents,
			donationAmount: 5,
			customer: { name: 'Sam Cyclist', email: 'sam@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: 'Ring bell',
			customerUserId: null,
			now: nowMs + 1000
		});

		// Case A: Lost Stripe response / post-Stripe DB bind failure -> retry recovers exact same order & Stripe PI
		mockDb.failNextRpc('bind_merch_order_payment_reference', {
			message: 'Simulated connection drop before binding stripe_payment_intent_id'
		});
		const failedBindAttempt = await createMerchPaymentIntent(
			buildAttemptParams('attempt_lost_response_1')
		);
		assert.equal(failedBindAttempt.ok, false);
		assert.equal(mockDb.tables.merch_orders.length, 1);
		assert.equal(mockDb.tables.merch_orders[0].stripe_payment_intent_id, null);
		assert.equal(mockDb.tables.merch_order_items.length, 1);
		assert.equal(stripeMock.intents.size, 1);

		const recoveredAttempt = await createMerchPaymentIntent(
			buildAttemptParams('attempt_lost_response_1')
		);
		assert.equal(recoveredAttempt.ok, true);
		if (!recoveredAttempt.ok) return;
		assert.equal(mockDb.tables.merch_orders.length, 1);
		assert.equal(mockDb.tables.merch_order_items.length, 1);
		assert.equal(mockDb.tables.merch_order_items[0].quantity, 2);
		assert.equal(stripeMock.intents.size, 1, 'must reuse idempotent Stripe PaymentIntent');
		assert.equal(
			mockDb.tables.merch_orders[0].stripe_payment_intent_id,
			recoveredAttempt.paymentIntentId
		);

		// Case B: Concurrent submits with same checkoutAttemptKey (including Stripe 409 idempotency_key_in_use retry)
		stripeMock.setCreateLatencyMs(25);
		stripeMock.enableConcurrentInUseOnce();
		const [concurrentA, concurrentB] = await Promise.all([
			createMerchPaymentIntent(buildAttemptParams('attempt_concurrent_submit_2')),
			createMerchPaymentIntent(buildAttemptParams('attempt_concurrent_submit_2'))
		]);
		stripeMock.setCreateLatencyMs(0);

		assert.equal(concurrentA.ok, true);
		assert.equal(concurrentB.ok, true);
		if (concurrentA.ok && concurrentB.ok) {
			assert.equal(concurrentA.paymentIntentId, concurrentB.paymentIntentId);
			assert.equal(concurrentA.orderNumber, concurrentB.orderNumber);
		}
		const concurrentOrders = mockDb.tables.merch_orders.filter(
			(o) => o.checkout_attempt_key === 'attempt_concurrent_submit_2'
		);
		assert.equal(concurrentOrders.length, 1);
		const concurrentItems = mockDb.tables.merch_order_items.filter(
			(i) => i.order_id === concurrentOrders[0].id
		);
		assert.equal(concurrentItems.length, 1);
		assert.equal(stripeMock.intents.size, 2);

		// Case C: Missing migration RPC fails closed with 503 instead of unguarded non-atomic writes
		mockDb.failNextRpc('admit_merch_checkout_attempt', {
			code: 'PGRST202',
			message: 'Could not find the function public.admit_merch_checkout_attempt in the schema cache'
		});
		const migrationPending = await createMerchPaymentIntent(
			buildAttemptParams('attempt_migration_skew_3')
		);
		assert.equal(migrationPending.ok, false);
		if (!migrationPending.ok) {
			assert.equal(migrationPending.status, 503);
			assert.equal(migrationPending.code, 'migration_pending');
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('Finding 4: reconciles paid state, amount/currency mismatches, failed side effects (HTTP 500 retry), out-of-order events, and refunds safely', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	const stripeMock = createStatefulStripeMock();
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.stripeClient = stripeMock;
	globalThis.__merchTestHarness.sentEmails = [];
	globalThis.__merchTestHarness.failEmailAttemptsRemaining = 0;

	let printfulOrderCreateCalls = 0;
	let printfulOrderConfirmCalls = 0;
	let failNextPrintfulConfirm = false;

	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes('/shipping-rates')) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: 'PRINTFUL_FAST',
								name: 'Flat Rate (Standard)',
								rate: '6.50',
								currency: 'USD'
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/v2/orders')) {
				printfulOrderCreateCalls += 1;
				return new Response(JSON.stringify({ data: { id: 556677 } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/v2/orders/556677/confirm')) {
				printfulOrderConfirmCalls += 1;
				if (failNextPrintfulConfirm) {
					failNextPrintfulConfirm = false;
					return new Response(JSON.stringify({ detail: 'Upstream Printful confirm timeout' }), {
						status: 503,
						headers: { 'content-type': 'application/json' }
					});
				}
				return new Response(JSON.stringify({ data: { id: 556677, status: 'pending' } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response('{}', { status: 200 });
		};

		const nowMs = 1_765_200_000_000;
		const quoteRes = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			donationCents: 0,
			now: nowMs
		});
		assert.equal(quoteRes.ok, true);
		if (!quoteRes.ok) return;
		const quote = quoteRes.quote;

		const created = await createMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: 'attempt_reconcile_suite_1',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: quote.quoteToken,
			expectedQuoteVersion: quote.quoteVersion,
			expectedTotalCents: quote.totalCents,
			donationAmount: 0,
			customer: { name: 'Jordan Lane', email: 'jordan@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			customerUserId: null,
			now: nowMs + 1000
		});
		assert.equal(created.ok, true);
		if (!created.ok) return;

		const pi = stripeMock.intents.get(created.paymentIntentId);
		const orderId = mockDb.tables.merch_orders[0].id;

		// 1) Amount mismatch (e.g. underpaid / tampered PI) preserves total_cents & blocks paid state + side effects
		pi.status = 'succeeded';
		pi.amount = 1000;
		pi.amount_received = 1000;
		const mismatchRes = await finalizeMerchOrderByPaymentIntentId(created.paymentIntentId);
		assert.equal(mismatchRes.ok, false);
		if (!mismatchRes.ok) {
			assert.equal(mismatchRes.status, 409);
			assert.equal(mismatchRes.code, 'amount_mismatch');
		}
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 4010);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'unpaid');
		assert.ok(mockDb.tables.merch_orders[0].checkout_metadata?.reconciliation_mismatch);
		assert.equal(globalThis.__merchTestHarness.sentEmails.length, 0);
		assert.equal(printfulOrderCreateCalls, 0);

		// Restore valid succeeded amount (4010 USD)
		pi.amount = 4010;
		pi.amount_received = 4010;
		pi.currency = 'usd';
		pi.latest_charge = { id: 'ch_reconcile_1', amount: 4010, amount_refunded: 0, refunded: false };

		// 2) Webhook DB failure when marking order paid -> returns HTTP 500 so Stripe retries
		mockDb.failNextFrom('merch_orders', 'update', {
			message: 'Simulated Postgres write outage during webhook paid transition'
		});
		const dbFailWebhook = await stripeWebhookPost(
			buildSignedWebhookEvent('198.51.100.10', {
				id: 'evt_merch_pi_db_fail_1',
				object: 'event',
				type: 'payment_intent.succeeded',
				account: 'acct_main_connected',
				data: { object: { id: created.paymentIntentId, metadata: pi.metadata } }
			})
		);
		assert.equal(dbFailWebhook.status, 500);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'unpaid');

		// 3) Webhook partial side-effect failure (customer email fails + Printful /confirm fails after draft 556677 created)
		// -> marks order paid, persists draft external_reference 556677, and returns HTTP 500 so Stripe retries!
		globalThis.__merchTestHarness.failEmailAttemptsRemaining = 1;
		failNextPrintfulConfirm = true;

		const sideEffectFailWebhook = await stripeWebhookPost(
			buildSignedWebhookEvent('198.51.100.11', {
				id: 'evt_merch_pi_side_effect_fail_2',
				object: 'event',
				type: 'payment_intent.succeeded',
				account: 'acct_main_connected',
				data: { object: { id: created.paymentIntentId, metadata: pi.metadata } }
			})
		);
		assert.equal(
			sideEffectFailWebhook.status,
			500,
			'webhook must return 500 when receipt email or Printful confirmation fails'
		);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
		assert.equal(printfulOrderCreateCalls, 1);
		assert.equal(printfulOrderConfirmCalls, 1);
		assert.equal(mockDb.tables.merch_dispatch_jobs[0].external_reference, '556677');
		assert.equal(mockDb.tables.merch_dispatch_jobs[0].status, 'failed');
		// Admin email succeeded once during the first attempt; customer email failed and released lease
		assert.equal(
			globalThis.__merchTestHarness.sentEmails.filter(
				/** @param {any} m */ (m) => m.to === 'jordan@example.com'
			).length,
			0
		);
		assert.equal(globalThis.__merchTestHarness.sentEmails.length, 1);

		// 4) Stripe retries the webhook -> confirms EXISTING Printful draft 556677 (no duplicate /v2/orders!),
		// sends the 1 missing customer receipt (no duplicate admin email!), and returns HTTP 200!
		const retryWebhook = await stripeWebhookPost(
			buildSignedWebhookEvent('198.51.100.12', {
				id: 'evt_merch_pi_retry_3',
				object: 'event',
				type: 'payment_intent.succeeded',
				account: 'acct_main_connected',
				data: { object: { id: created.paymentIntentId, metadata: pi.metadata } }
			})
		);
		assert.equal(retryWebhook.status, 200);
		assert.equal(
			printfulOrderCreateCalls,
			1,
			'Printful draft must NOT be created a second time on retry'
		);
		assert.equal(printfulOrderConfirmCalls, 2);
		assert.equal(mockDb.tables.merch_dispatch_jobs[0].status, 'sent');
		assert.equal(
			globalThis.__merchTestHarness.sentEmails.filter(
				/** @param {any} m */ (m) => m.to === 'jordan@example.com'
			).length,
			1
		);
		assert.equal(
			globalThis.__merchTestHarness.sentEmails.length,
			2,
			'exactly 1 customer receipt + 1 admin notification total'
		);

		// 5) Replayed payment_intent.succeeded & out-of-order payment_intent.payment_failed/canceled
		const replayWebhook = await stripeWebhookPost(
			buildSignedWebhookEvent('198.51.100.13', {
				id: 'evt_merch_pi_replay_4',
				object: 'event',
				type: 'payment_intent.succeeded',
				account: 'acct_main_connected',
				data: { object: { id: created.paymentIntentId, metadata: pi.metadata } }
			})
		);
		assert.equal(replayWebhook.status, 200);
		assert.equal(globalThis.__merchTestHarness.sentEmails.length, 2);
		assert.equal(printfulOrderCreateCalls, 1);
		assert.equal(printfulOrderConfirmCalls, 2);

		// Out-of-order late failure/cancel state on Stripe must NOT downgrade an already-paid order
		pi.status = 'canceled';
		const outOfOrderCancel = await finalizeMerchOrderByPaymentIntentId(created.paymentIntentId);
		assert.equal(outOfOrderCancel.ok, true);
		if (outOfOrderCancel.ok) {
			assert.equal(outOfOrderCancel.paid, true);
			assert.equal(outOfOrderCancel.ignoredOutOfOrder, true);
		}
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
		pi.status = 'succeeded';

		// 6) Refund reconciliation via charge.refunded webhook + refundMerchOrder
		pi.latest_charge = {
			id: 'ch_reconcile_1',
			payment_intent: created.paymentIntentId,
			amount: 4010,
			amount_refunded: 4010,
			refunded: true,
			metadata: { context: 'merch_order', order_id: orderId },
			refunds: {
				data: [
					{
						id: 're_webhook_full_1',
						amount: 4010,
						status: 'succeeded',
						reason: 'requested_by_customer'
					}
				]
			}
		};
		const refundWebhook = await stripeWebhookPost(
			buildSignedWebhookEvent('198.51.100.14', {
				id: 'evt_merch_charge_refunded_5',
				object: 'event',
				type: 'charge.refunded',
				account: 'acct_main_connected',
				data: { object: pi.latest_charge }
			})
		);
		assert.equal(refundWebhook.status, 200);
		assert.equal(mockDb.tables.merch_orders[0].payment_status, 'refunded');
		assert.equal(mockDb.tables.merch_orders[0].status, 'refunded');
		assert.equal(mockDb.tables.merch_orders[0].total_cents, 4010, 'total_cents stays immutable');
		assert.equal(mockDb.tables.merch_refunds.length, 1);
		assert.equal(mockDb.tables.merch_refunds[0].amount_cents, 4010);

		// Late payment_intent.succeeded replay AFTER full refund stays refunded and does not re-dispatch
		const lateSucceededAfterRefund = await finalizeMerchOrderByPaymentIntentId(
			created.paymentIntentId
		);
		assert.equal(lateSucceededAfterRefund.ok, true);
		if (lateSucceededAfterRefund.ok) {
			assert.equal(lateSucceededAfterRefund.paid, false);
			assert.equal(lateSucceededAfterRefund.refunded, true);
		}
		assert.equal(printfulOrderCreateCalls, 1);

		// Also verify Checkout Session amount mismatch & Admin refundMerchOrder helper
		mockDb.tables.merch_orders.push({
			id: 'order-session-mismatch',
			order_number: '3FP-SESS-99',
			store_id: 'store-main',
			customer_email: 'sess@example.com',
			subtotal_cents: 3200,
			tax_cents: 160,
			fulfillment_fee_cents: 650,
			donation_cents: 0,
			total_cents: 4010,
			currency: 'usd',
			status: 'pending',
			payment_status: 'unpaid',
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_checkout_session_id: 'cs_mismatch_99',
			quote_version: 'mqv1_expected'
		});
		mockDb.tables.merch_order_items.push({
			id: 'item-session-mismatch',
			order_id: 'order-session-mismatch',
			product_name: '3FP High-Vis Jersey',
			variant_name: 'Medium',
			quantity: 1,
			unit_price_cents: 3200,
			line_total_cents: 3200
		});
		/** @type {any} */ (stripeMock).checkout = {
			sessions: {
				async retrieve() {
					return {
						id: 'cs_mismatch_99',
						payment_status: 'paid',
						amount_total: 2500,
						currency: 'usd',
						payment_intent: 'intent_cs_99',
						metadata: { quote_version: 'mqv1_expected' }
					};
				}
			}
		};
		const sessionMismatch = await finalizeMerchOrderBySessionId('cs_mismatch_99');
		assert.equal(sessionMismatch.ok, false);
		if (!sessionMismatch.ok) {
			assert.equal(sessionMismatch.code, 'amount_mismatch');
		}

		// Admin partial refund tracking via refundMerchOrder + reconcileMerchStripeRefundEvent
		const partialOrderPi = await stripeMock.paymentIntents.create(
			{ amount: 4010, currency: 'usd' },
			{ stripeAccount: 'acct_main_connected' }
		);
		mockDb.tables.merch_orders.push({
			id: 'order-partial-refund',
			order_number: '3FP-REF-200',
			store_id: 'store-main',
			customer_email: 'partial@example.com',
			subtotal_cents: 3200,
			tax_cents: 160,
			fulfillment_fee_cents: 650,
			donation_cents: 0,
			total_cents: 4010,
			currency: 'usd',
			status: 'processing',
			payment_status: 'paid',
			checkout_state: 'paid',
			fulfillment_status: 'queued',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: partialOrderPi.id
		});
		await refundMerchOrder({
			orderId: 'order-partial-refund',
			amountDollars: 10,
			reason: 'Shipping delay credit'
		});
		const partialReconcile = await reconcileMerchStripeRefundEvent({
			type: 'charge.refunded',
			account: 'acct_main_connected',
			data: {
				object: {
					id: `ch_for_${partialOrderPi.id}`,
					object: 'charge',
					payment_intent: partialOrderPi.id,
					refunds: { object: 'list', data: [], has_more: true }
				}
			}
		});
		assert.equal(partialReconcile.ok, true);
		assert.equal(partialReconcile.matched, true);
		assert.equal(partialReconcile.paid, false);
		assert.equal(partialReconcile.refunded, false);
		assert.equal(partialReconcile.refundedAmountCents, 1000);
		assert.equal(partialReconcile.sideEffectsComplete, true);
		assert.equal(partialReconcile.retryable, false);
		assert.equal(partialReconcile.status, 200);
		assert.equal('order' in partialReconcile, false);
		assert.equal(partialReconcile.results.length, 1);
		assert.equal(partialReconcile.results[0].matched, true);
		assert.equal(partialReconcile.results[0].fullyRefunded, false);
		assert.equal(partialReconcile.results[0].refundedTotalCents, 1000);
		assert.equal(
			mockDb.tables.merch_orders.find((row) => row.id === 'order-partial-refund')?.payment_status,
			'paid'
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('getPublicMerchCatalog strips metadata.printful_product while getMerchAdminDashboard retains it', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	globalThis.__merchTestHarness.serviceSupabase = mockDb;

	const publicCatalog = await getPublicMerchCatalog('main');
	assert.equal(publicCatalog.products.length, 1);
	assert.equal(publicCatalog.products[0].metadata.badge, 'Limited Drop');
	assert.equal('printful_product' in publicCatalog.products[0].metadata, false);
	assert.equal('printful_image_details' in publicCatalog.products[0].metadata, false);
	assert.equal('partner_variant_ref' in publicCatalog.products[0].variants[0], false);
	assert.equal('cost_cents' in publicCatalog.products[0].variants[0], false);

	const adminDashboard = await getMerchAdminDashboard('main');
	assert.equal(adminDashboard.products.length, 1);
	assert.deepEqual(adminDashboard.products[0].metadata.printful_product, {
		id: 991122,
		external_id: 'internal-sync-blob'
	});
});

test('listMerchOrdersForUser omits unpaid drafts and summarizeMerchOrderStatus emits single readable labels', async () => {
	const tables = createFixtureTables();
	tables.merch_orders = [
		{
			id: 'order-unpaid',
			order_number: '3FP-UNPAID-1',
			store_id: 'store-main',
			customer_user_id: 'user-1',
			customer_email: 'rider@example.com',
			status: 'pending',
			payment_status: 'unpaid',
			fulfillment_status: 'not_started',
			total_cents: 3200,
			currency: 'usd',
			created_at: '2026-12-01T10:00:00.000Z'
		},
		{
			id: 'order-paid',
			order_number: '3FP-PAID-2',
			store_id: 'store-main',
			customer_user_id: 'user-1',
			customer_email: 'rider@example.com',
			status: 'processing',
			payment_status: 'paid',
			fulfillment_status: 'in_progress',
			total_cents: 3999,
			currency: 'usd',
			created_at: '2026-12-01T11:00:00.000Z'
		}
	];
	tables.merch_order_items = [
		{
			id: 'item-paid-1',
			order_id: 'order-paid',
			product_name: '3FP High-Vis Jersey',
			variant_name: 'Medium',
			quantity: 1,
			line_total_cents: 3200
		}
	];
	globalThis.__merchTestHarness.serviceSupabase = createMockMerchSupabase(tables);

	const userOrders = await listMerchOrdersForUser({
		userId: 'user-1',
		userEmail: 'rider@example.com',
		isAdmin: false
	});
	assert.equal(userOrders.orders.length, 1);
	assert.equal(userOrders.orders[0].order_number, '3FP-PAID-2');

	assert.deepEqual(summarizeMerchOrderStatus(userOrders.orders[0]), {
		code: 'in_fulfillment',
		label: 'In fulfillment',
		tone: 'warning'
	});
	assert.deepEqual(
		summarizeMerchOrderStatus({
			status: 'fulfilled',
			payment_status: 'paid',
			fulfillment_status: 'fulfilled'
		}),
		{
			code: 'fulfilled',
			label: 'Fulfilled',
			tone: 'success'
		}
	);
});

test('Finding 5: enforces confirmation authorization, opaque hashed guest tokens with zero URL email leakage, uniform lookup misses, and rate limits', async () => {
	const tables = createFixtureTables();
	tables.merch_orders = [
		{
			id: 'order-guest-1',
			order_number: '3FP-GUEST-100',
			store_id: 'store-main',
			customer_user_id: null,
			customer_email: 'guest@example.com',
			customer_name: 'Casey Cyclist',
			customer_phone: '+1 503 555 0199',
			shipping_address: {
				line1: '742 Evergreen Terrace',
				line2: 'Apt 4B',
				city: 'Portland',
				state: 'OR',
				postal_code: '97201',
				country: 'US'
			},
			notes: 'Leave by side gate',
			subtotal_cents: 3200,
			tax_cents: 160,
			fulfillment_fee_cents: 599,
			donation_cents: 500,
			total_cents: 4459,
			currency: 'usd',
			status: 'pending',
			payment_status: 'unpaid',
			checkout_state: 'ready',
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: 'intent_guest_100',
			stripe_checkout_session_id: 'cs_guest_100',
			quote_version: 'mqv1_guest_100',
			printful_shipping_option_id: 'US_STANDARD_FALLBACK',
			printful_shipping_snapshot: {
				id: 'US_STANDARD_FALLBACK',
				name: 'Standard US Shipping (Estimated)',
				amountCents: 599,
				isFallback: true
			},
			printful_shipping_fee_cents: 599,
			shipping_breakdown: {
				printful: {
					optionId: 'US_STANDARD_FALLBACK',
					optionName: 'Standard US Shipping (Estimated)',
					feeCents: 599,
					isFallback: true
				}
			},
			created_at: '2026-12-01T11:30:00.000Z'
		}
	];
	tables.merch_order_items = [
		{
			id: 'item-guest-1',
			order_id: 'order-guest-1',
			product_id: 'prod-jersey',
			variant_id: 'var-jersey-m',
			product_name: '3FP High-Vis Jersey',
			variant_name: 'Medium',
			quantity: 1,
			unit_price_cents: 3200,
			line_total_cents: 3200,
			partner_provider: 'printful',
			partner_variant_ref: JSON.stringify({ version: 2, catalogVariantId: 4012 })
		}
	];

	const mockDb = createMockMerchSupabase(tables);
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.requestSupabase = mockDb;
	globalThis.__merchTestHarness.sentEmails = [];
	globalThis.__merchTestHarness.sessionUser = null;
	globalThis.__merchTestHarness.accessToken = null;
	globalThis.__merchTestHarness.stripeClient = {
		paymentIntents: {
			async retrieve() {
				return {
					id: 'intent_guest_100',
					status: 'succeeded',
					amount: 4459,
					amount_received: 4459,
					currency: 'usd',
					client_secret: 'csecret_guest_100_verified',
					latest_charge: { id: 'ch_guest_100', amount: 4459, amount_refunded: 0, refunded: false },
					metadata: {
						order_id: 'order-guest-1',
						order_number: '3FP-GUEST-100',
						quote_version: 'mqv1_guest_100'
					}
				};
			}
		},
		checkout: {
			sessions: {
				async retrieve() {
					return {
						id: 'cs_guest_100',
						payment_status: 'paid',
						amount_total: 4459,
						currency: 'usd',
						payment_intent: 'intent_guest_100',
						metadata: { quote_version: 'mqv1_guest_100' }
					};
				}
			}
		}
	};

	// Confirmation REJECTS bare payment_intent ID, bare session_id, wrong client_secret, and wrong user session
	const barePiConfirmation = await loadConfirmationPage(
		buildRequestEvent(
			'203.0.113.40',
			'https://3fp.org/merch/confirmation?payment_intent=intent_guest_100'
		)
	);
	assert.equal(barePiConfirmation.ok, false);
	assert.equal(barePiConfirmation.status, 403);
	assert.equal('order' in barePiConfirmation, false);

	const bareSessionConfirmation = await loadConfirmationPage(
		buildRequestEvent('203.0.113.41', 'https://3fp.org/merch/confirmation?session_id=cs_guest_100')
	);
	assert.equal(bareSessionConfirmation.ok, false);
	assert.equal(bareSessionConfirmation.status, 403);

	const wrongSecretConfirmation = await loadConfirmationPage(
		buildRequestEvent(
			'203.0.113.42',
			'https://3fp.org/merch/confirmation?payment_intent=intent_guest_100&payment_intent_client_secret=csecret_wrong'
		)
	);
	assert.equal(wrongSecretConfirmation.ok, false);
	assert.equal(wrongSecretConfirmation.status, 403);

	globalThis.__merchTestHarness.sessionUser = {
		id: 'intruder-user',
		email: 'intruder@example.com'
	};
	globalThis.__merchTestHarness.accessToken = 'tok-intruder';
	const wrongUserConfirmation = await loadConfirmationPage(
		buildRequestEvent(
			'203.0.113.43',
			'https://3fp.org/merch/confirmation?payment_intent=intent_guest_100'
		)
	);
	assert.equal(wrongUserConfirmation.ok, false);
	assert.equal(wrongUserConfirmation.status, 403);
	globalThis.__merchTestHarness.sessionUser = null;
	globalThis.__merchTestHarness.accessToken = null;

	// Finalizing payment omits fallback shipping code in Printful order payload & emails opaque status link with ZERO email in URL
	const originalFetch = globalThis.fetch;
	/** @type {any} */
	let capturedPrintfulOrderBody = null;
	try {
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith('/v2/shipping-rates')) {
				return new Response(
					JSON.stringify({
						data: [{ id: 'PRINTFUL_FAST', name: 'Flat Rate', rate: '6.50', currency: 'USD' }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/v2/orders')) {
				capturedPrintfulOrderBody = JSON.parse(String(init?.body || '{}'));
				return new Response(JSON.stringify({ data: { id: 556677 } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/v2/orders/556677/confirm')) {
				return new Response(JSON.stringify({ data: { id: 556677, status: 'pending' } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response('{}', { status: 200 });
		};

		// Also verify quoteToken from calculateMerchQuote never embeds customer email
		const quoteResForPrivacy = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS
		});
		assert.equal(quoteResForPrivacy.ok, true);
		if (quoteResForPrivacy.ok) {
			const sampleQuoteToken = String(quoteResForPrivacy.quote.quoteToken || '');
			assert.match(sampleQuoteToken, /^mqt_/);
			assert.doesNotMatch(
				Buffer.from(sampleQuoteToken.slice(4).split('.')[0], 'base64url').toString('utf8'),
				/guest@example\.com/
			);
		}

		const finalized = await finalizeMerchOrderByPaymentIntentId(
			'intent_guest_100',
			globalThis.fetch
		);
		assert.equal(finalized.ok, true);
		if (finalized.ok) {
			assert.equal(finalized.paid, true);
		}
		assert.equal('shipping' in capturedPrintfulOrderBody, false);
		const customerReceipt = globalThis.__merchTestHarness.sentEmails.find(
			/** @param {any} msg */ (msg) => msg.to === 'guest@example.com'
		);
		assert.ok(customerReceipt);
		assert.match(customerReceipt.html, /\/merch\/orders\?token=mgt_/);
		assert.match(customerReceipt.text, /\/merch\/orders\?token=mgt_/);
		const extractedUrlMatch = String(customerReceipt.text).match(
			/https:\/\/3fp\.org\/merch\/orders\?token=([^\s]+)/
		);
		assert.ok(extractedUrlMatch?.[1]);
		const receiptToken = decodeURIComponent(extractedUrlMatch[1]);
		assert.doesNotMatch(receiptToken.toLowerCase(), /guest|example\.com/);
		assert.doesNotMatch(
			Buffer.from(receiptToken.slice(4), 'base64url').toString('utf8').toLowerCase(),
			/guest|example\.com/
		);
	} finally {
		globalThis.fetch = originalFetch;
	}

	// Opaque random token issuance via lookupGuestMerchOrder, hashed DB storage, sanitization, tampering, and expiry checks
	const initialGuestLookup = await lookupGuestMerchOrder({
		orderNumber: '3FP-GUEST-100',
		email: 'guest@example.com',
		now: 1_700_000_000_000
	});
	assert.equal(initialGuestLookup.ok, true);
	if (!initialGuestLookup.ok) return;
	const validToken = initialGuestLookup.guestToken;
	assert.match(validToken, /^mgt_[A-Za-z0-9_-]{43}$/);

	// Verify ZERO email or order number in raw token or base64url-decoded payload!
	const decodedTokenBytes = Buffer.from(validToken.slice(4), 'base64url').toString('utf8');
	assert.doesNotMatch(validToken.toLowerCase(), /guest|example\.com|3fp-guest/);
	assert.doesNotMatch(decodedTokenBytes.toLowerCase(), /guest|example\.com|3fp-guest/);
	assert.ok(mockDb.tables.merch_guest_order_tokens.length >= 1);
	for (const tokenRow of mockDb.tables.merch_guest_order_tokens) {
		assert.equal('token' in tokenRow, false);
		assert.equal('email' in tokenRow, false);
		assert.doesNotMatch(JSON.stringify(tokenRow), /guest@example\.com/);
		assert.doesNotMatch(JSON.stringify(tokenRow), new RegExp(validToken));
	}

	const verifiedLookup = await lookupGuestMerchOrder({
		token: validToken,
		now: 1_700_000_100_000
	});
	assert.equal(verifiedLookup.ok, true);
	if (verifiedLookup.ok) {
		assert.equal(verifiedLookup.order?.orderNumber, '3FP-GUEST-100');
		assert.equal(verifiedLookup.order?.id, 'order-guest-1');
	}
	const tamperedLookup = await lookupGuestMerchOrder({
		token: `${validToken}x`,
		now: 1_700_000_100_000
	});
	assert.equal(tamperedLookup.ok, false);
	assert.equal(tamperedLookup.status, 404);
	const expiredWindowMs = 1_700_000_000_000 + 91 * 24 * 60 * 60 * 1000;
	const expiredLookup = await lookupGuestMerchOrder({
		token: validToken,
		now: expiredWindowMs
	});
	assert.equal(expiredLookup.ok, false);
	assert.equal(expiredLookup.status, 404);

	// Sanitization omits street, postal code, phone, email, and notes
	const sanitized = initialGuestLookup.order;
	assert.ok(sanitized);
	const serializedSanitized = JSON.stringify(sanitized);
	assert.doesNotMatch(serializedSanitized, /742 Evergreen Terrace/);
	assert.doesNotMatch(serializedSanitized, /Apt 4B/);
	assert.doesNotMatch(serializedSanitized, /97201/);
	assert.doesNotMatch(serializedSanitized, /503 555 0199/);
	assert.doesNotMatch(serializedSanitized, /guest@example\.com/);
	assert.doesNotMatch(serializedSanitized, /Leave by side gate/);
	assert.deepEqual(sanitized.shippingDestination, {
		city: 'Portland',
		state: 'OR',
		country: 'US'
	});

	const expiredTokenConfirmation = await authorizeAndLoadMerchConfirmation({
		token: validToken,
		now: expiredWindowMs
	});
	assert.equal(expiredTokenConfirmation.ok, false);
	assert.equal(expiredTokenConfirmation.status, 403);

	// Missing merch_guest_order_tokens relation during deploy skew (42P01 / PGRST205) fails closed with 503 (never 404 or 403)
	mockDb.failNextFrom('merch_guest_order_tokens', 'select', {
		code: '42P01',
		message: 'relation "public.merch_guest_order_tokens" does not exist'
	});
	const skewLookup = await lookupGuestMerchOrder({
		token: validToken,
		now: 1_700_000_100_000
	});
	assert.equal(skewLookup.ok, false);
	assert.equal(skewLookup.status, 503);

	mockDb.failNextFrom('merch_guest_order_tokens', 'select', {
		code: 'PGRST205',
		message: 'Could not find the table public.merch_guest_order_tokens in the schema cache'
	});
	const skewConfirmation = await authorizeAndLoadMerchConfirmation({
		token: validToken,
		now: 1_700_000_100_000
	});
	assert.equal(skewConfirmation.ok, false);
	assert.equal(skewConfirmation.status, 503);

	// Missing signing secret fails closed (503) instead of forging or accepting unsigned tokens
	/** @type {any} */ (globalThis).__setMerchEnvSecrets({
		MERCH_GUEST_TOKEN_SECRET: '',
		STRIPE_CONNECT_STATE_SECRET: ''
	});
	try {
		const noSecretConfirmation = await authorizeAndLoadMerchConfirmation({
			token: validToken,
			now: 1_700_000_100_000
		});
		assert.equal(noSecretConfirmation.ok, false);
		assert.equal(noSecretConfirmation.status, 503);

		const noSecretLookup = await lookupGuestMerchOrder({ token: validToken });
		assert.equal(noSecretLookup.ok, false);
		assert.equal(noSecretLookup.status, 503);
	} finally {
		/** @type {any} */ (globalThis).__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: 'merch-guest-token-secret-placeholder',
			STRIPE_CONNECT_STATE_SECRET: 'connect-state-secret-placeholder'
		});
	}

	// Authorized confirmation via: (a) opaque guest token, (b) verified payment_intent_client_secret, (c) matching user/admin session
	const freshLookup = await lookupGuestMerchOrder({
		orderNumber: '3FP-GUEST-100',
		email: 'guest@example.com'
	});
	assert.equal(freshLookup.ok, true);
	if (!freshLookup.ok) return;
	const freshToken = freshLookup.guestToken;
	const confirmationEvent = buildRequestEvent(
		'203.0.113.50',
		`https://3fp.org/merch/confirmation?token=${encodeURIComponent(freshToken)}`
	);
	const confirmationData = await loadConfirmationPage(confirmationEvent);
	assert.equal(confirmationEvent._headersOut['cache-control'], 'private, no-store');
	assert.equal(confirmationEvent._headersOut['referrer-policy'], 'no-referrer');
	assert.equal(confirmationData.ok, true);
	assert.equal(confirmationData.paid, true);
	assert.match(String(confirmationData.orderStatusHref), /^\/merch\/orders\?token=mgt_/);
	assert.doesNotMatch(
		JSON.stringify(confirmationData),
		/742 Evergreen Terrace|503 555 0199|guest@example\.com/
	);

	const secretAuthorizedData = await loadConfirmationPage(
		buildRequestEvent(
			'203.0.113.55',
			'https://3fp.org/merch/confirmation?payment_intent=intent_guest_100&payment_intent_client_secret=csecret_guest_100_verified'
		)
	);
	assert.equal(secretAuthorizedData.ok, true);
	assert.equal(secretAuthorizedData.paid, true);

	globalThis.__merchTestHarness.sessionUser = { id: 'admin-1', email: 'admin@3fp.org' };
	globalThis.__merchTestHarness.accessToken = 'tok-admin';
	const adminAuthorizedData = await loadConfirmationPage(
		buildRequestEvent('203.0.113.56', 'https://3fp.org/merch/confirmation?session_id=cs_guest_100')
	);
	assert.equal(adminAuthorizedData.ok, true);
	assert.equal(adminAuthorizedData.paid, true);
	globalThis.__merchTestHarness.sessionUser = null;
	globalThis.__merchTestHarness.accessToken = null;

	// Guest order history page load with opaque token works without account sign-in
	const ordersTokenEvent = buildRequestEvent(
		'203.0.113.51',
		`https://3fp.org/merch/orders?token=${encodeURIComponent(freshToken)}`
	);
	const ordersTokenData = await loadOrdersPage(ordersTokenEvent);
	assert.equal(ordersTokenData.authRequired, true);
	assert.equal(ordersTokenData.guestOrder?.orderNumber, '3FP-GUEST-100');
	assert.doesNotMatch(JSON.stringify(ordersTokenData.guestOrder), /742 Evergreen Terrace/);

	// Guest POST ?/lookup action succeeds with matching order number + email
	const lookupForm = new URLSearchParams({
		order_number: '3fp-guest-100',
		email: 'GUEST@example.com'
	});
	const lookupEvent = buildRequestEvent('203.0.113.52', 'https://3fp.org/merch/orders?/lookup', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: lookupForm.toString()
	});
	const lookupActionResult = await ordersActions.lookup(lookupEvent);
	assert.equal(/** @type {any} */ (lookupActionResult).lookupSuccess, true);
	assert.equal(/** @type {any} */ (lookupActionResult).guestOrder.orderNumber, '3FP-GUEST-100');

	// Uniform lookup misses across nonexistent order vs wrong email vs unpaid draft
	const missNonexistent = await lookupGuestMerchOrder({
		orderNumber: '3FP-DOES-NOT-EXIST',
		email: 'guest@example.com'
	});
	const missWrongEmail = await lookupGuestMerchOrder({
		orderNumber: '3FP-GUEST-100',
		email: 'someone-else@example.com'
	});
	mockDb.tables.merch_orders.push({
		id: 'order-unpaid-draft',
		order_number: '3FP-DRAFT-404',
		store_id: 'store-main',
		customer_email: 'guest@example.com',
		payment_status: 'unpaid',
		status: 'pending',
		total_cents: 3200
	});
	const missUnpaidDraft = await lookupGuestMerchOrder({
		orderNumber: '3FP-DRAFT-404',
		email: 'guest@example.com'
	});
	assert.equal(missNonexistent.ok, false);
	assert.equal(missWrongEmail.ok, false);
	assert.equal(missUnpaidDraft.ok, false);
	if (!missNonexistent.ok && !missWrongEmail.ok && !missUnpaidDraft.ok) {
		assert.equal(missNonexistent.status, 404);
		assert.equal(missWrongEmail.status, 404);
		assert.equal(missUnpaidDraft.status, 404);
		assert.equal(missNonexistent.error, missWrongEmail.error);
		assert.equal(missWrongEmail.error, missUnpaidDraft.error);
	}

	// Rate limiting blocks excessive guest order lookups by IP and by target order_number
	let rateLimitedFailure = null;
	for (let i = 0; i < 12; i += 1) {
		const repeatedEvent = buildRequestEvent(
			'203.0.113.99',
			'https://3fp.org/merch/orders?/lookup',
			{
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: lookupForm.toString()
			}
		);
		const res = await ordersActions.lookup(repeatedEvent);
		if (/** @type {any} */ (res)?.status === 429) {
			rateLimitedFailure = res;
			break;
		}
	}
	assert.ok(rateLimitedFailure, 'expected guest order lookup action to enforce 429 rate limit');

	let targetOrderRateLimited = null;
	for (let i = 0; i < 10; i += 1) {
		const rotatingIpEvent = buildRequestEvent(
			`203.0.114.${10 + i}`,
			'https://3fp.org/merch/orders?/lookup',
			{
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					order_number: '3FP-TARGET-BRUTE',
					email: `guess${i}@example.com`
				}).toString()
			}
		);
		const res = await ordersActions.lookup(rotatingIpEvent);
		if (/** @type {any} */ (res)?.status === 429) {
			targetOrderRateLimited = res;
			break;
		}
	}
	assert.ok(
		targetOrderRateLimited,
		'expected guest order lookup action to enforce per-order-number 429 rate limit'
	);

	// Checkout server load exposes publishableKey and connectedAccountId for deferred Elements
	const checkoutEvent = buildRequestEvent('203.0.113.60', 'https://3fp.org/merch/checkout');
	const checkoutData = await loadCheckoutPage(checkoutEvent);
	assert.equal(checkoutData.canCheckout, true);
	assert.equal(checkoutData.publishableKey, 'pub-placeholder');
	assert.equal(checkoutData.connectedAccountId, 'acct_main_connected');
});

test('merch storefront, layout, checkout, confirmation, and orders templates enforce deferred Elements, quote binding, and UI guardrails', () => {
	const checkoutSource = fs.readFileSync(
		new URL('../../routes/merch/checkout/+page.svelte', import.meta.url),
		'utf8'
	);
	const controllerSource = fs.readFileSync(
		new URL('../merch/checkoutController.js', import.meta.url),
		'utf8'
	);
	const merchLayoutSource = fs.readFileSync(
		new URL('../../routes/merch/+layout.svelte', import.meta.url),
		'utf8'
	);
	const merchPageSource = fs.readFileSync(
		new URL('../../routes/merch/+page.svelte', import.meta.url),
		'utf8'
	);
	const confirmationSource = fs.readFileSync(
		new URL('../../routes/merch/confirmation/+page.svelte', import.meta.url),
		'utf8'
	);
	const ordersSource = fs.readFileSync(
		new URL('../../routes/merch/orders/+page.svelte', import.meta.url),
		'utf8'
	);

	// Unified PR #136 + PR #236 checkout controller & deferred Stripe Elements with 0px square borders
	assert.match(checkoutSource, /createMerchCheckoutController/);
	assert.match(checkoutSource, /Continue to payment/);
	assert.match(checkoutSource, /Retry shipping rates/);
	assert.match(checkoutSource, /Retry payment setup/);
	assert.match(checkoutSource, /borderRadius:\s*'0px'/);
	assert.doesNotMatch(checkoutSource, /\brounded-/);
	assert.doesNotMatch(
		checkoutSource,
		/import\s*\{\s*loadStripe\s*\}\s*from\s*'@stripe\/stripe-js'/
	);
	assert.match(checkoutSource, /await\s+import\('@stripe\/stripe-js'\)/);

	// Durable quote binding, attempt key persistence, and authoritative amount verification in controller
	assert.match(controllerSource, /quoteVersion/);
	assert.match(controllerSource, /quoteExpiresAt/);
	assert.match(controllerSource, /checkoutAttemptKey/);
	assert.match(controllerSource, /verifyAuthoritativePaymentPayload/);
	assert.match(controllerSource, /elements\.fetchUpdates/);

	// Order Notes preserved, Combobox US state autocomplete preserved
	assert.match(checkoutSource, /id="notes"/);
	assert.match(checkoutSource, /autocomplete="(?:shipping\s+)?address-level1"/);

	// Merch layout disables empty-cart Checkout link
	assert.match(merchLayoutSource, /disabled:\s*cartItemCount\s*<=\s*0/);
	assert.match(merchLayoutSource, /aria-disabled="true"/);

	// Merch storefront keeps exactly one #merch-catalog button in hero
	const catalogHrefMatches = merchPageSource.match(/href="#merch-catalog"/g) ?? [];
	assert.equal(catalogHrefMatches.length, 1);

	// Confirmation keeps manual refresh button and uses signed orderStatusHref
	assert.match(confirmationSource, /Check order status/);
	assert.match(confirmationSource, /href=\{orderStatusHref\}/);

	// Orders route renders guest lookup form alongside optional login and one status tag per order
	assert.match(ordersSource, /action="\?\/lookup"/);
	assert.match(ordersSource, /open-login/);
	assert.match(ordersSource, /data-order-status-tag/);
	assert.doesNotMatch(ordersSource, /\{order\.paymentStatus\}/);
});

test('rollout readiness, guest-token secret precedence/503 fail-closed, and Stripe Connect webhook replay recovery across secret & 20261202235000/20261202235100 migration skew', async () => {
	const {
		evaluateMerchSecretReadiness,
		inspectMerchMigrationFiles,
		runMerchRolloutReadinessCheck
	} = await import('../../../scripts/check-merch-rollout-readiness.mjs');
	const {
		REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS,
		auditStripeWebhookSubscriptions,
		listAllStripeWebhookEndpoints
	} = await import('../../../scripts/check-stripe-webhook-subscriptions.mjs');
	const {
		STRIPE_MERCH_REFUND_WEBHOOK_EVENTS,
		authorizeAndLoadMerchConfirmation,
		lookupGuestMerchOrder
	} = await import('./merch.js');
	const { POST: createCheckoutSessionPost } =
		await import('../../routes/api/merch/create-checkout-session/+server.js');
	const { POST: stripeWebhookPost } = await import('../../routes/api/stripe/webhook/+server.js');

	// 1. Rollout readiness script verifies coordinated migrations 20261202235000 + 20261202235100 & blocks missing secrets without leaking raw values
	const migrationReport = inspectMerchMigrationFiles();
	assert.equal(migrationReport.ok, true);
	assert.equal(
		migrationReport.targetFile,
		'20261202235000_harden_merch_checkout_and_reconciliation.sql'
	);
	assert.deepEqual(migrationReport.targetFiles, [
		'20261202235000_harden_merch_checkout_and_reconciliation.sql',
		'20261202235100_durable_merch_refund_claims.sql'
	]);
	assert.equal(migrationReport.targetPresent, true);
	assert.equal(migrationReport.refundMigrationPresent, true);
	assert.equal(migrationReport.retiredAbsent, true);

	// 1B. Stripe refund webhook subscription audit verifies platform + Connect coverage across paginated endpoints
	assert.deepEqual(REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS, STRIPE_MERCH_REFUND_WEBHOOK_EVENTS);
	const pagedEndpoints = await listAllStripeWebhookEndpoints({
		webhookEndpoints: {
			async list({ starting_after }) {
				if (!starting_after) {
					return {
						data: [
							{
								id: 'we_platform_1',
								url: 'https://3fp.org/api/stripe/webhook/',
								status: 'enabled',
								application: null,
								enabled_events: [
									...REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS,
									'payment_intent.succeeded'
								]
							}
						],
						has_more: true
					};
				}
				return {
					data: [
						{
							id: 'we_connect_1',
							url: 'https://3fp.org/api/stripe/webhook',
							status: 'enabled',
							application: 'ca_3fp_connect',
							enabled_events: ['refund.created', 'charge.refunded']
						}
					],
					has_more: false
				};
			}
		}
	});
	assert.equal(pagedEndpoints.length, 2);
	const incompleteWebhookAudit = auditStripeWebhookSubscriptions({ endpoints: pagedEndpoints });
	assert.equal(incompleteWebhookAudit.ok, false);
	assert.equal(incompleteWebhookAudit.platformCovered, true);
	assert.equal(incompleteWebhookAudit.connectCovered, false);
	assert.match(incompleteWebhookAudit.issues.join(' '), /refund\.updated/);

	const completeWebhookAudit = auditStripeWebhookSubscriptions({
		endpoints: [
			pagedEndpoints[0],
			{
				...pagedEndpoints[1],
				enabled_events: [...REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS]
			}
		]
	});
	assert.equal(completeWebhookAudit.ok, true);
	assert.equal(completeWebhookAudit.platformCovered, true);
	assert.equal(completeWebhookAudit.connectCovered, true);

	const blockedReadiness = runMerchRolloutReadinessCheck({
		baseEnv: {
			MERCH_GUEST_TOKEN_SECRET: '',
			STRIPE_CONNECT_STATE_SECRET: '',
			STRIPE_SECRET_KEY: 'stripe-secret-placeholder',
			STRIPE_CONNECT_WEBHOOK_SECRET: 'webhook-signing-connect-placeholder'
		}
	});
	assert.equal(blockedReadiness.ok, false);
	assert.equal(blockedReadiness.secrets.guestSigningSecret.configured, false);
	assert.match(blockedReadiness.errors.join(' '), /MERCH_GUEST_TOKEN_SECRET/);

	const fallbackReadiness = evaluateMerchSecretReadiness({
		MERCH_GUEST_TOKEN_SECRET: '',
		STRIPE_CONNECT_STATE_SECRET: 'fallback-connect-secret-at-least-32-chars-long',
		STRIPE_SECRET_KEY: 'stripe-secret-placeholder',
		STRIPE_CONNECT_WEBHOOK_SECRET: 'webhook-signing-connect-placeholder'
	});
	assert.equal(fallbackReadiness.ok, true);
	assert.equal(fallbackReadiness.guestSigningSecret.source, 'STRIPE_CONNECT_STATE_SECRET');
	assert.equal(fallbackReadiness.warnings.length, 1);

	const dedicatedSecretCandidate = 'dedicated-merch-guest-secret-32chars-minimum-value';
	const readyReport = runMerchRolloutReadinessCheck({
		baseEnv: {
			MERCH_GUEST_TOKEN_SECRET: dedicatedSecretCandidate,
			STRIPE_CONNECT_STATE_SECRET: 'fallback-connect-secret-at-least-32-chars-long',
			STRIPE_SECRET_KEY: 'stripe-secret-placeholder',
			STRIPE_WEBHOOK_SECRET: 'webhook-signing-main-placeholder',
			STRIPE_CONNECT_WEBHOOK_SECRET: 'webhook-signing-connect-placeholder',
			PUBLIC_URL_BASE: 'https://3fp.org'
		}
	});
	assert.equal(readyReport.ok, true);
	assert.equal(readyReport.secrets.guestSigningSecret.source, 'MERCH_GUEST_TOKEN_SECRET');
	assert.equal(readyReport.warnings.length, 0);
	assert.equal(
		JSON.stringify(readyReport).includes(dedicatedSecretCandidate),
		false,
		'Readiness report must never include raw secret values'
	);

	// 2. Runtime endpoints fail closed with HTTP 503 signing_secret_missing when both secrets are absent, and honor fallback/precedence
	const mockDb = createMockMerchSupabase(createFixtureTables());
	const stripeMock = createStatefulStripeMock();
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.requestSupabase = mockDb;
	globalThis.__merchTestHarness.stripeClient = stripeMock;
	globalThis.__merchTestHarness.sentEmails = [];

	const originalFetch = globalThis.fetch;
	/** @type {any[]} */
	const printfulOrdersCreated = [];
	/** @type {any[]} */
	const printfulOrdersConfirmed = [];

	try {
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			const method = (init?.method || 'GET').toUpperCase();
			if (url.endsWith('/v2/shipping-rates')) {
				return new Response(
					JSON.stringify({
						data: [{ id: 'PRINTFUL_FAST', name: 'Flat Rate', rate: '6.50', currency: 'USD' }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/v2/orders') && method === 'POST') {
				const parsed = JSON.parse(String(init?.body || '{}'));
				printfulOrdersCreated.push(parsed);
				return new Response(JSON.stringify({ data: { id: 771122, status: 'draft' } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/v2/orders/771122/confirm') && method === 'POST') {
				printfulOrdersConfirmed.push(url);
				return new Response(JSON.stringify({ data: { id: 771122, status: 'pending' } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({}), { status: 200 });
		};

		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: '',
			STRIPE_CONNECT_STATE_SECRET: ''
		});

		const missingQuoteRes = await quoteEndpointPost(
			buildRequestEvent('203.0.113.201', 'https://3fp.org/api/merch/quote', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(missingQuoteRes.status, 503);
		const missingQuoteBody = await missingQuoteRes.json();
		assert.equal(missingQuoteBody.code, 'signing_secret_missing');
		assert.equal(missingQuoteBody.retryable, true);

		const missingCreatePiRes = await createPaymentIntentPost(
			buildRequestEvent('203.0.113.202', 'https://3fp.org/api/merch/create-payment-intent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					checkoutAttemptKey: 'attempt_secret_missing_pi',
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					customer: { name: 'Rider', email: 'rider@example.com' },
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(missingCreatePiRes.status, 503);
		assert.equal((await missingCreatePiRes.json()).code, 'signing_secret_missing');

		const missingSessionRes = await createCheckoutSessionPost(
			buildRequestEvent('203.0.113.203', 'https://3fp.org/api/merch/create-checkout-session', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					checkoutAttemptKey: 'attempt_secret_missing_cs',
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					customer: { name: 'Rider', email: 'rider@example.com' },
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(missingSessionRes.status, 503);
		assert.equal((await missingSessionRes.json()).code, 'signing_secret_missing');

		const missingConfirm = await authorizeAndLoadMerchConfirmation({
			token: 'mgt_unverifiable_without_secret'
		});
		assert.equal(missingConfirm.ok, false);
		assert.equal(missingConfirm.status, 503);
		assert.equal(missingConfirm.code, 'signing_secret_missing');

		const missingLookup = await lookupGuestMerchOrder({
			storeSlug: 'main',
			orderNumber: 'M-TEST-1',
			email: 'rider@example.com'
		});
		assert.equal(missingLookup.ok, false);
		assert.equal(missingLookup.status, 503);

		// Fallback to STRIPE_CONNECT_STATE_SECRET works, and MERCH_GUEST_TOKEN_SECRET takes precedence when both exist
		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: '',
			STRIPE_CONNECT_STATE_SECRET: 'connect-state-secret-placeholder'
		});
		const fallbackSecretQuoteRes = await calculateMerchQuote({
			storeId: 'store-main',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			printfulShippingOptionId: 'PRINTFUL_FAST',
			shippingAddress: VALID_US_SHIPPING_ADDRESS
		});
		assert.equal(fallbackSecretQuoteRes.ok, true);
		if (!fallbackSecretQuoteRes.ok) return;
		assert.match(String(fallbackSecretQuoteRes.quote.quoteToken), /^mqt_/);

		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: 'merch-guest-token-secret-placeholder',
			STRIPE_CONNECT_STATE_SECRET: 'connect-state-secret-placeholder'
		});
		const mismatchedSecretPiRes = await createMerchPaymentIntent({
			requestUrl: new URL('https://3fp.org/api/merch/create-payment-intent'),
			storeSlug: 'main',
			checkoutAttemptKey: 'attempt_secret_precedence_check',
			items: [{ variantId: 'var-jersey-m', quantity: 1 }],
			manualFulfillmentMethodId: null,
			printfulShippingOptionId: 'PRINTFUL_FAST',
			quoteToken: fallbackSecretQuoteRes.quote.quoteToken,
			expectedQuoteVersion: fallbackSecretQuoteRes.quote.quoteVersion,
			expectedTotalCents: fallbackSecretQuoteRes.quote.totalCents,
			donationAmount: 0,
			customer: { name: 'Rider', email: 'rider@example.com' },
			shippingAddress: VALID_US_SHIPPING_ADDRESS,
			notes: '',
			customerUserId: null
		});
		assert.equal(mismatchedSecretPiRes.ok, false);
		if (!mismatchedSecretPiRes.ok) {
			assert.equal(mismatchedSecretPiRes.status, 409);
			assert.equal(mismatchedSecretPiRes.code, 'quote_invalid');
		}

		// 3. Stripe Connect test-mode checkout + webhook replay recovery across secret skew and 20261202235000/20261202235100 migration skew
		const readyQuoteRes = await quoteEndpointPost(
			buildRequestEvent('203.0.113.204', 'https://3fp.org/api/merch/quote', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(readyQuoteRes.status, 200);
		const { quote: activeQuote } = await readyQuoteRes.json();

		const createdPiRes = await createPaymentIntentPost(
			buildRequestEvent('203.0.113.205', 'https://3fp.org/api/merch/create-payment-intent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					storeSlug: 'main',
					checkoutAttemptKey: 'attempt_rollout_recovery_1',
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'PRINTFUL_FAST',
					quoteToken: activeQuote.quoteToken,
					expectedQuoteVersion: activeQuote.quoteVersion,
					expectedTotalCents: activeQuote.totalCents,
					expectedCurrency: activeQuote.currency,
					customer: { name: 'Rollout Rider', email: 'rollout-rider@example.com' },
					shippingAddress: VALID_US_SHIPPING_ADDRESS
				})
			})
		);
		assert.equal(createdPiRes.status, 200);
		const createdPiBody = await createdPiRes.json();
		const piRecord = stripeMock.intents.get(createdPiBody.paymentIntentId);
		assert.ok(piRecord);
		piRecord.status = 'succeeded';
		piRecord.amount_received = activeQuote.totalCents;

		const connectEventPayload = JSON.stringify({
			id: 'evt_rollout_recovery_1',
			object: 'event',
			api_version: '2025-02-24.acacia',
			account: 'acct_main_connected',
			type: 'payment_intent.succeeded',
			data: { object: structuredClone(piRecord) }
		});

		// Skew A: Webhook arrives on an instance missing both secrets -> returns HTTP 500, sends 0 untokenized customer receipts
		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: '',
			STRIPE_CONNECT_STATE_SECRET: ''
		});
		const sigSkewSecret = Stripe.webhooks.generateTestHeaderString({
			payload: connectEventPayload,
			secret: 'webhook-signing-connect-placeholder'
		});
		const skewSecretRes = await stripeWebhookPost(
			buildRequestEvent('203.0.113.206', 'https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': sigSkewSecret
				},
				body: connectEventPayload
			})
		);
		assert.equal(skewSecretRes.status, 500);
		assert.equal(
			globalThis.__merchTestHarness.sentEmails.filter((e) => e.to === 'rollout-rider@example.com')
				.length,
			0,
			'Must never send an untokenized customer receipt email when guest-token secret is missing'
		);

		// Skew B: Secret is provisioned, but merch_guest_order_tokens table is not migrated yet (PGRST205) -> returns HTTP 500
		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: 'merch-guest-token-secret-placeholder',
			STRIPE_CONNECT_STATE_SECRET: 'connect-state-secret-placeholder'
		});
		mockDb.failNextFrom('merch_guest_order_tokens', 'insert', {
			code: 'PGRST205',
			message: "Could not find the table 'public.merch_guest_order_tokens' in the schema cache"
		});
		const sigSkewMigration = Stripe.webhooks.generateTestHeaderString({
			payload: connectEventPayload,
			secret: 'webhook-signing-connect-placeholder'
		});
		const skewMigrationRes = await stripeWebhookPost(
			buildRequestEvent('203.0.113.207', 'https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': sigSkewMigration
				},
				body: connectEventPayload
			})
		);
		assert.equal(skewMigrationRes.status, 500);
		assert.equal(
			globalThis.__merchTestHarness.sentEmails.filter((e) => e.to === 'rollout-rider@example.com')
				.length,
			0
		);
		assert.equal(
			printfulOrdersCreated.length,
			1,
			'Printful order must not duplicate across webhook retries'
		);

		// Rollout complete: Stripe replays webhook -> HTTP 200, sends 1 tokenized mgt_ receipt email, 1 Printful order total
		const sigRecovered = Stripe.webhooks.generateTestHeaderString({
			payload: connectEventPayload,
			secret: 'webhook-signing-connect-placeholder'
		});
		const recoveredWebhookRes = await stripeWebhookPost(
			buildRequestEvent('203.0.113.208', 'https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': sigRecovered
				},
				body: connectEventPayload
			})
		);
		assert.equal(recoveredWebhookRes.status, 200);
		const customerEmails = globalThis.__merchTestHarness.sentEmails.filter(
			(e) => e.to === 'rollout-rider@example.com'
		);
		assert.equal(customerEmails.length, 1);
		assert.match(customerEmails[0].html, /\/merch\/orders\?token=mgt_[A-Za-z0-9_-]{32,}/);
		assert.equal(
			customerEmails[0].html.includes('email='),
			false,
			'Customer receipt link must use opaque mgt_ token without email query params'
		);
		assert.equal(printfulOrdersCreated.length, 1);
		assert.equal(printfulOrdersConfirmed.length, 1);
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.__setMerchEnvSecrets({
			MERCH_GUEST_TOKEN_SECRET: 'merch-guest-token-secret-placeholder',
			STRIPE_CONNECT_STATE_SECRET: 'connect-state-secret-placeholder',
			STRIPE_WEBHOOK_SECRET: 'webhook-signing-main-placeholder',
			STRIPE_CONNECT_WEBHOOK_SECRET: 'webhook-signing-connect-placeholder'
		});
	}
});

test('PR #184 coordination: multi-page listCompleteStripeRefunds, monotonic refund state, durable refund claim RPCs, and Stripe refund webhooks', async () => {
	const { refundMerchOrder, reconcileMerchStripeRefundEvent, finalizeMerchOrderByPaymentIntentId } =
		await import('./merch.js');
	const { POST: stripeWebhookPost } = await import('../../routes/api/stripe/webhook/+server.js');

	const tables = createFixtureTables();
	tables.merch_orders = [
		{
			id: 'order-refund-184',
			order_number: 'M-REFUND-184',
			store_id: 'store-main',
			customer_email: 'refund-rider@example.com',
			customer_name: 'Refund Rider',
			subtotal_cents: 12000,
			tax_cents: 0,
			fulfillment_fee_cents: 500,
			donation_cents: 0,
			total_cents: 12500,
			currency: 'usd',
			status: 'fulfilled',
			payment_status: 'paid',
			fulfillment_status: 'fulfilled',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: 'intent_refund_184',
			paid_at: '2026-12-01T15:00:00.000Z',
			created_at: '2026-12-01T14:55:00.000Z'
		}
	];

	const mockDb = createMockMerchSupabase(tables);
	/** @type {any[]} */
	let simulatedStripeRefunds = [];
	let forceStalledPagination = false;
	/** @type {any[]} */
	const listCalls = [];
	/** @type {any[]} */
	const createRefundCalls = [];

	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.requestSupabase = mockDb;
	globalThis.__merchTestHarness.stripeClient = {
		refunds: {
			/**
			 * @param {any} params
			 * @param {any} opts
			 */
			async list(params = {}, opts = {}) {
				listCalls.push({ params, opts });
				if (forceStalledPagination) {
					return {
						data: [{ id: 're_stalled_1', amount: 100, status: 'succeeded', currency: 'usd' }],
						has_more: true
					};
				}
				const limit = Number(params.limit || 100);
				let startIdx = 0;
				if (params.starting_after) {
					const found = simulatedStripeRefunds.findIndex((r) => r.id === params.starting_after);
					startIdx = found >= 0 ? found + 1 : simulatedStripeRefunds.length;
				}
				const slice = simulatedStripeRefunds.slice(startIdx, startIdx + limit);
				return {
					data: structuredClone(slice),
					has_more: startIdx + limit < simulatedStripeRefunds.length
				};
			},
			/**
			 * @param {any} params
			 * @param {any} opts
			 */
			async create(params = {}, opts = {}) {
				createRefundCalls.push({ params, opts });
				const created = {
					id: `re_admin_${createRefundCalls.length}`,
					payment_intent: params.payment_intent,
					amount: params.amount,
					currency: 'usd',
					status: 'succeeded',
					reason: params.reason || null
				};
				simulatedStripeRefunds.push(created);
				return structuredClone(created);
			}
		},
		webhooks: {
			/**
			 * @param {string | Buffer} rawBody
			 * @param {string} signature
			 * @param {string} secret
			 */
			constructEvent(rawBody, signature, secret) {
				const verifier = new Stripe('stripe-secret-placeholder');
				return verifier.webhooks.constructEvent(rawBody, signature, secret);
			}
		}
	};

	// 1. 101 partial refunds ($101.00 < $125.00) across 2 pages -> paginates starting_after, keeps order payment_status='paid' & status='fulfilled'
	simulatedStripeRefunds = Array.from({ length: 101 }, (_, idx) => ({
		id: `re_page_${idx + 1}`,
		payment_intent: 'intent_refund_184',
		amount: 100,
		currency: 'usd',
		status: 'succeeded'
	}));

	const sendRefundWebhook = async (
		/** @type {string} */ eventType,
		/** @type {any} */ dataObject
	) => {
		const payload = JSON.stringify({
			id: `evt_${eventType.replace(/\./g, '_')}_${Date.now()}`,
			object: 'event',
			api_version: '2025-02-24.acacia',
			account: 'acct_main_connected',
			type: eventType,
			data: { object: dataObject }
		});
		const sig = Stripe.webhooks.generateTestHeaderString({
			payload,
			secret: 'webhook-signing-connect-placeholder'
		});
		return stripeWebhookPost(
			buildRequestEvent('203.0.113.210', 'https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': sig
				},
				body: payload
			})
		);
	};

	const partialRes = await sendRefundWebhook('refund.created', simulatedStripeRefunds[100]);
	assert.equal(partialRes.status, 200);
	assert.equal(listCalls.length, 2, 'Expected 2 paginated Stripe refunds.list calls for 101 rows');
	assert.equal(listCalls[1].params.starting_after, 're_page_100');
	assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
	assert.equal(mockDb.tables.merch_orders[0].status, 'fulfilled');
	assert.equal(mockDb.tables.merch_refunds.length, 101);

	// 2. Stalled pagination fails closed with HTTP 500 on webhook so Stripe retries without corrupting order state
	forceStalledPagination = true;
	listCalls.length = 0;
	const stalledChargeRes = await sendRefundWebhook('charge.refunded', {
		id: 'ch_refund_184_stalled',
		object: 'charge',
		payment_intent: 'intent_refund_184',
		amount: 12500,
		amount_refunded: 12500,
		refunded: true,
		refunds: { object: 'list', data: [simulatedStripeRefunds[0]], has_more: true }
	});
	assert.equal(stalledChargeRes.status, 500);
	assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
	assert.equal(mockDb.tables.merch_orders[0].status, 'fulfilled');
	assert.equal(mockDb.tables.merch_refunds.length, 101);

	const stalledSiblingRes = await sendRefundWebhook('refund.updated', {
		id: 're_stalled_failed_attempt',
		payment_intent: 'intent_refund_184',
		amount: 400,
		currency: 'usd',
		status: 'failed',
		failure_reason: 'temporary_decline'
	});
	assert.equal(stalledSiblingRes.status, 500);
	assert.equal(mockDb.tables.merch_orders[0].payment_status, 'paid');
	forceStalledPagination = false;

	// 3. Remaining $24.00 refunded via admin refundMerchOrder (using #184 durable claim RPCs) + charge.refunded webhook transitions order to refunded monotonically
	const adminRefund = await refundMerchOrder({
		orderId: 'order-refund-184',
		amountDollars: 24,
		reason: 'Remaining balance adjustment',
		createdByUserId: '00000000-0000-4000-8000-000000000099'
	});
	assert.equal(adminRefund.refundId, 're_admin_1');
	assert.equal(mockDb.tables.merch_orders[0].payment_status, 'refunded');
	assert.equal(mockDb.tables.merch_orders[0].status, 'refunded');

	// Subsequent charge.refunded / refund.failed webhooks preserve monotonic refunded state
	const chargeRefundedRes = await sendRefundWebhook('charge.refunded', {
		id: 'ch_refund_184',
		object: 'charge',
		payment_intent: 'intent_refund_184',
		amount: 12500,
		amount_refunded: 12500,
		refunded: true
	});
	assert.equal(chargeRefundedRes.status, 200);
	assert.equal(mockDb.tables.merch_orders[0].payment_status, 'refunded');
	assert.equal(mockDb.tables.merch_orders[0].status, 'refunded');

	// 4. Direct reconciliation and PaymentIntent callers (reconcileMerchStripeRefundEvent + finalizeMerchOrderByPaymentIntentId)
	// route through #184's durable MerchRefundReconciliationResult contract and propagate side-effect retry + 503 fail-closed
	const invalidEventRes = await reconcileMerchStripeRefundEvent(null);
	assert.equal(invalidEventRes.ok, false);
	assert.equal(invalidEventRes.matched, false);
	assert.equal(invalidEventRes.status, 400);
	assert.equal('order' in invalidEventRes, false);

	const unmatchedPiRes = await reconcileMerchStripeRefundEvent({
		type: 'refund.updated',
		account: 'acct_main_connected',
		data: {
			object: {
				id: 're_unknown_404',
				object: 'refund',
				payment_intent: 'intent_unknown_404',
				amount: 500,
				status: 'succeeded'
			}
		}
	});
	assert.equal(unmatchedPiRes.ok, true);
	assert.equal(unmatchedPiRes.matched, false);
	assert.equal(unmatchedPiRes.status, 200);
	assert.equal('order' in unmatchedPiRes, false);

	mockDb.tables.merch_orders.push({
		id: 'order-pi-caller-184',
		order_number: 'M-PI-CALLER-184',
		store_id: 'store-main',
		customer_email: 'pi-caller@example.com',
		customer_name: 'PI Caller',
		subtotal_cents: 3200,
		tax_cents: 0,
		fulfillment_fee_cents: 500,
		donation_cents: 0,
		total_cents: 3700,
		currency: 'usd',
		status: 'paid',
		payment_status: 'paid',
		checkout_state: 'paid',
		fulfillment_status: 'not_started',
		stripe_connected_account_id: 'acct_main_connected',
		stripe_payment_intent_id: 'intent_pi_caller_184',
		quote_version: 'mqv1_pi_caller_184'
	});
	mockDb.tables.merch_order_items.push({
		id: 'item-pi-caller-184',
		order_id: 'order-pi-caller-184',
		product_name: '3FP High-Vis Jersey',
		variant_name: 'Medium',
		quantity: 1,
		unit_price_cents: 3200,
		line_total_cents: 3200
	});
	simulatedStripeRefunds = [
		{
			id: 're_pi_caller_1',
			payment_intent: 'intent_pi_caller_184',
			amount: 1700,
			currency: 'usd',
			status: 'succeeded'
		},
		{
			id: 're_pi_caller_2',
			payment_intent: 'intent_pi_caller_184',
			amount: 2000,
			currency: 'usd',
			status: 'succeeded'
		}
	];
	/** @type {any} */ (globalThis.__merchTestHarness.stripeClient).paymentIntents = {
		async retrieve() {
			return {
				id: 'intent_pi_caller_184',
				object: 'payment_intent',
				status: 'succeeded',
				amount: 3700,
				amount_received: 3700,
				currency: 'usd',
				metadata: { order_id: 'order-pi-caller-184', quote_version: 'mqv1_pi_caller_184' },
				latest_charge: {
					id: 'ch_pi_caller_184',
					object: 'charge',
					payment_intent: 'intent_pi_caller_184',
					amount: 3700,
					amount_refunded: 3700,
					refunded: true,
					refunds: { object: 'list', data: [simulatedStripeRefunds[0]], has_more: true }
				}
			};
		}
	};

	// Missing durable refund RPC fails closed with 503 MERCH_REFUND_COORDINATION_UNAVAILABLE (no direct PostgREST fallback)
	mockDb.failNextRpc('reconcile_merch_stripe_refund', {
		code: 'PGRST202',
		message: 'Could not find the function public.reconcile_merch_stripe_refund in the schema cache'
	});
	await assert.rejects(
		() => finalizeMerchOrderByPaymentIntentId('intent_pi_caller_184', globalThis.fetch),
		(/** @type {any} */ err) =>
			err?.status === 503 && err?.code === 'MERCH_REFUND_COORDINATION_UNAVAILABLE'
	);

	mockDb.failNextRpc('claim_merch_order_refund', {
		code: 'PGRST202',
		message: 'Could not find the function public.claim_merch_order_refund in the schema cache'
	});
	await assert.rejects(
		() => refundMerchOrder({ orderId: 'order-pi-caller-184', amountDollars: 5 }),
		(/** @type {any} */ err) =>
			err?.status === 503 && err?.code === 'MERCH_REFUND_COORDINATION_UNAVAILABLE'
	);

	// Transient customer refund email outage propagates sideEffectsComplete=false & retryable=true through finalizeMerchOrderByPaymentIntentId
	globalThis.__merchTestHarness.sentEmails = [];
	globalThis.__merchTestHarness.failEmailAttemptsRemaining = 1;
	const firstPiFinalize = await finalizeMerchOrderByPaymentIntentId(
		'intent_pi_caller_184',
		globalThis.fetch
	);
	assert.equal(firstPiFinalize.ok, true);
	if (firstPiFinalize.ok) {
		assert.equal(firstPiFinalize.paid, false);
		assert.equal(firstPiFinalize.refunded, true);
		assert.equal(firstPiFinalize.sideEffectsComplete, false);
		assert.equal(firstPiFinalize.retryable, true);
		assert.match(String(firstPiFinalize.sideEffectError || ''), /Simulated email transport outage/);
		assert.equal(firstPiFinalize.order.payment_status, 'refunded');
		assert.equal(firstPiFinalize.order.status, 'refunded');
	}
	assert.equal(globalThis.__merchTestHarness.sentEmails.length, 1);

	// Retry completes the remaining failed refund email idempotently without re-sending the first
	const secondPiFinalize = await finalizeMerchOrderByPaymentIntentId(
		'intent_pi_caller_184',
		globalThis.fetch
	);
	assert.equal(secondPiFinalize.ok, true);
	if (secondPiFinalize.ok) {
		assert.equal(secondPiFinalize.paid, false);
		assert.equal(secondPiFinalize.refunded, true);
		assert.equal(secondPiFinalize.sideEffectsComplete, true);
		assert.equal(secondPiFinalize.retryable, false);
		assert.equal(secondPiFinalize.order.payment_status, 'refunded');
	}
	assert.equal(globalThis.__merchTestHarness.sentEmails.length, 2);
});

test('consolidated confirmation & settlement helpers preserve 503 guards across all 4 branches, 409 vs 500 statuses, migration_pending lookups, receipt_email backfill, and fallback dispatchJobs', async () => {
	const tables = createFixtureTables();
	tables.merch_orders = [
		{
			id: 'order-parity-pi-1',
			order_number: 'M-PARITY-PI-1',
			store_id: 'store-main',
			customer_user_id: null,
			customer_email: 'guest-pi-parity@example.com',
			customer_name: 'PI Guest',
			subtotal_cents: 3200,
			tax_cents: 0,
			fulfillment_fee_cents: 0,
			donation_cents: 0,
			total_cents: 3200,
			currency: 'usd',
			status: 'pending',
			payment_status: 'unpaid',
			checkout_state: 'ready',
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: 'intent_parity_1',
			stripe_checkout_session_id: null,
			quote_version: 'mqv1_parity_1'
		},
		{
			id: 'order-parity-cs-2',
			order_number: 'M-PARITY-CS-2',
			store_id: 'store-main',
			customer_user_id: 'user-cs-parity-2',
			customer_email: 'guest-cs-parity@example.com',
			customer_name: 'Session Guest',
			subtotal_cents: 3200,
			tax_cents: 0,
			fulfillment_fee_cents: 0,
			donation_cents: 0,
			total_cents: 3200,
			currency: 'usd',
			status: 'pending',
			payment_status: 'unpaid',
			checkout_state: 'ready',
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: null,
			stripe_checkout_session_id: 'cs_parity_2',
			quote_version: 'mqv1_parity_2'
		},
		{
			id: 'order-parity-backfill-3',
			order_number: 'M-PARITY-BACKFILL-3',
			store_id: 'store-main',
			customer_user_id: null,
			customer_email: '',
			customer_name: 'Receipt Email Guest',
			subtotal_cents: 3200,
			tax_cents: 0,
			fulfillment_fee_cents: 0,
			donation_cents: 0,
			total_cents: 3200,
			currency: 'usd',
			status: 'pending',
			payment_status: 'unpaid',
			checkout_state: 'ready',
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: 'intent_parity_backfill_3',
			stripe_checkout_session_id: null,
			quote_version: 'mqv1_parity_3'
		}
	];
	tables.merch_order_items = [
		'order-parity-pi-1',
		'order-parity-cs-2',
		'order-parity-backfill-3'
	].map((orderId, idx) => ({
		id: `item-parity-${idx + 1}`,
		order_id: orderId,
		product_name: '3FP High-Vis Jersey',
		variant_name: 'Medium',
		quantity: 1,
		unit_price_cents: 3200,
		line_total_cents: 3200
	}));
	tables.merch_dispatch_jobs = [
		{
			id: 'dispatch-job-pi-1',
			order_id: 'order-parity-pi-1',
			partner_provider: 'manual',
			status: 'queued',
			created_at: '2026-12-01T12:00:00.000Z'
		},
		{
			id: 'dispatch-job-cs-2',
			order_id: 'order-parity-cs-2',
			partner_provider: 'manual',
			status: 'queued',
			created_at: '2026-12-01T12:01:00.000Z'
		}
	];

	const mockDb = createMockMerchSupabase(tables);
	globalThis.__merchTestHarness.serviceSupabase = mockDb;
	globalThis.__merchTestHarness.requestSupabase = mockDb;
	globalThis.__merchTestHarness.sentEmails = [];

	/** @type {'refunded' | 'mismatch' | 'stripe_down' | 'processing_or_open'} */
	let stripeMode = 'refunded';
	globalThis.__merchTestHarness.stripeClient = {
		paymentIntents: {
			async retrieve(/** @type {string} */ piId) {
				if (stripeMode === 'stripe_down' && piId !== 'intent_client_secret_check') {
					throw new Error('Simulated Stripe API outage');
				}
				if (piId === 'intent_parity_backfill_3') {
					return {
						id: piId,
						status: 'succeeded',
						amount: 3200,
						amount_received: 3200,
						currency: 'usd',
						client_secret: 'csecret_backfill_3',
						receipt_email: '  Backfilled.Guest@Example.COM ',
						metadata: { order_id: 'order-parity-backfill-3', quote_version: 'mqv1_parity_3' },
						latest_charge: { id: 'ch_bf_3', amount: 3200, amount_refunded: 0, refunded: false }
					};
				}
				if (stripeMode === 'processing_or_open') {
					return {
						id: piId,
						status: 'processing',
						amount: 3200,
						amount_received: 0,
						currency: 'usd',
						client_secret: 'csecret_parity_1',
						metadata: { order_id: 'order-parity-pi-1', quote_version: 'mqv1_parity_1' }
					};
				}
				if (stripeMode === 'mismatch') {
					return {
						id: piId,
						status: 'succeeded',
						amount: 3200,
						amount_received: 2100,
						currency: 'usd',
						client_secret: 'csecret_parity_1',
						metadata: { order_id: 'order-parity-pi-1', quote_version: 'mqv1_parity_1' }
					};
				}
				return {
					id: piId,
					status: 'succeeded',
					amount: 3200,
					amount_received: 3200,
					currency: 'usd',
					client_secret: 'csecret_parity_1',
					metadata: { order_id: 'order-parity-pi-1', quote_version: 'mqv1_parity_1' },
					latest_charge: {
						id: 'ch_parity_1',
						object: 'charge',
						payment_intent: piId,
						amount: 3200,
						amount_refunded: 3200,
						refunded: true,
						refunds: {
							object: 'list',
							has_more: false,
							data: [{ id: 're_parity_pi_1', amount: 3200, status: 'succeeded' }]
						}
					}
				};
			}
		},
		checkout: {
			sessions: {
				async retrieve(/** @type {string} */ sessionId) {
					if (stripeMode === 'stripe_down') {
						throw new Error('Simulated Stripe session outage');
					}
					if (stripeMode === 'processing_or_open') {
						return {
							id: sessionId,
							status: 'open',
							payment_status: 'unpaid',
							amount_total: 3200,
							currency: 'usd',
							payment_intent: 'intent_from_cs_2'
						};
					}
					if (stripeMode === 'mismatch') {
						return {
							id: sessionId,
							status: 'complete',
							payment_status: 'paid',
							amount_total: 1800,
							currency: 'usd',
							payment_intent: 'intent_from_cs_2',
							metadata: { quote_version: 'mqv1_parity_2' }
						};
					}
					return {
						id: sessionId,
						status: 'complete',
						payment_status: 'paid',
						amount_total: 3200,
						currency: 'usd',
						metadata: { quote_version: 'mqv1_parity_2' },
						payment_intent: {
							id: 'intent_from_cs_2',
							latest_charge: {
								id: 'ch_parity_2',
								object: 'charge',
								payment_intent: 'intent_from_cs_2',
								amount: 3200,
								amount_refunded: 3200,
								refunded: true,
								refunds: {
									object: 'list',
									has_more: false,
									data: [{ id: 're_parity_cs_2', amount: 3200, status: 'succeeded' }]
								}
							}
						}
					};
				}
			}
		}
	};

	// Mint opaque guest tokens for the unsettled PI and Session orders by temporarily marking paid for lookupGuestMerchOrder, then resetting to pending/unpaid.
	mockDb.tables.merch_orders[0].payment_status = 'paid';
	mockDb.tables.merch_orders[1].payment_status = 'paid';
	const piTokenLookup = await lookupGuestMerchOrder({
		orderNumber: 'M-PARITY-PI-1',
		email: 'guest-pi-parity@example.com'
	});
	const csTokenLookup = await lookupGuestMerchOrder({
		orderNumber: 'M-PARITY-CS-2',
		email: 'guest-cs-parity@example.com'
	});
	assert.equal(piTokenLookup.ok && csTokenLookup.ok, true);
	if (!piTokenLookup.ok || !csTokenLookup.ok) return;
	mockDb.tables.merch_orders[0].payment_status = 'unpaid';
	mockDb.tables.merch_orders[1].payment_status = 'unpaid';

	// 1. All 4 confirmation finalizer call sites map thrown 503 errors to { ok: false, status: 503, code: 'MERCH_REFUND_COORDINATION_UNAVAILABLE' }.
	for (const runBranch of [
		() => authorizeAndLoadMerchConfirmation({ token: piTokenLookup.guestToken }),
		() => authorizeAndLoadMerchConfirmation({ token: csTokenLookup.guestToken }),
		() =>
			authorizeAndLoadMerchConfirmation({
				paymentIntentId: 'intent_parity_1',
				user: { id: 'admin-parity', email: 'admin@3fp.org' },
				isAdmin: true
			}),
		() =>
			authorizeAndLoadMerchConfirmation({
				sessionId: 'cs_parity_2',
				user: { id: 'user-cs-parity-2', email: 'guest-cs-parity@example.com' }
			})
	]) {
		mockDb.failNextRpc('reconcile_merch_stripe_refund', {
			code: 'PGRST202',
			message:
				'Could not find the function public.reconcile_merch_stripe_refund in the schema cache'
		});
		const res = await runBranch();
		assert.equal(res.ok, false);
		assert.equal(res.status, 503);
		assert.equal(res.code, 'MERCH_REFUND_COORDINATION_UNAVAILABLE');
		assert.equal(res.orderStatusHref, '/merch/orders');
	}
	// Reset stripe_payment_intent_id bound during guest/direct session test so cs_parity_2 stays session-routed on guest token branch!
	mockDb.tables.merch_orders[1].stripe_payment_intent_id = null;

	// 2. loadMerchConfirmationOrderByColumn maps schema skew to 503 migration_pending and generic DB errors to 500 database_error for both PI and Session.
	for (const params of [{ paymentIntentId: 'intent_parity_1' }, { sessionId: 'cs_parity_2' }]) {
		mockDb.failNextFrom('merch_orders', 'select', {
			code: '42P01',
			message: 'relation "public.merch_orders" does not exist'
		});
		const skewRes = await authorizeAndLoadMerchConfirmation(params);
		assert.equal(skewRes.ok, false);
		assert.equal(skewRes.status, 503);
		assert.equal(skewRes.code, 'migration_pending');

		mockDb.failNextFrom('merch_orders', 'select', {
			code: 'XX000',
			message: 'internal postgres error'
		});
		const dbErrRes = await authorizeAndLoadMerchConfirmation(params);
		assert.equal(dbErrRes.ok, false);
		assert.equal(dbErrRes.status, 500);
		assert.equal(dbErrRes.code, 'database_error');
	}

	// 3. Guest token halts with 409 + code on non-retryable mismatch, but falls back to unsettled order on retryable 503; direct branches return failure status without code.
	stripeMode = 'stripe_down';
	const guestRetryablePi = await authorizeAndLoadMerchConfirmation({
		token: piTokenLookup.guestToken
	});
	const guestRetryableCs = await authorizeAndLoadMerchConfirmation({
		token: csTokenLookup.guestToken
	});
	assert.equal(guestRetryablePi.ok, true);
	assert.equal(guestRetryablePi.paid, false);
	assert.equal(guestRetryableCs.ok, true);
	assert.equal(guestRetryableCs.paid, false);

	const directFailSession = await authorizeAndLoadMerchConfirmation({
		sessionId: 'cs_parity_2',
		user: { id: 'user-cs-parity-2', email: 'guest-cs-parity@example.com' }
	});
	assert.equal(directFailSession.ok, false);
	assert.equal(directFailSession.status, 503);
	assert.equal('code' in directFailSession, false);

	stripeMode = 'mismatch';
	const guestMismatchPi = await authorizeAndLoadMerchConfirmation({
		token: piTokenLookup.guestToken
	});
	const guestMismatchCs = await authorizeAndLoadMerchConfirmation({
		token: csTokenLookup.guestToken
	});
	assert.equal(guestMismatchPi.ok, false);
	assert.equal(guestMismatchPi.status, 409);
	assert.equal(guestMismatchPi.code, 'amount_mismatch');
	assert.equal(guestMismatchCs.ok, false);
	assert.equal(guestMismatchCs.status, 409);
	assert.equal(guestMismatchCs.code, 'amount_mismatch');

	const directMismatchPi = await authorizeAndLoadMerchConfirmation({
		paymentIntentId: 'intent_parity_1',
		paymentIntentClientSecret: 'csecret_parity_1'
	});
	assert.equal(directMismatchPi.ok, false);
	assert.equal(directMismatchPi.status, 409);
	assert.equal('code' in directMismatchPi, false);

	// 4. Fallback dispatchJobs (Session=[] vs PI=loaded) and receipt_email backfill enabling guest status token issuance on confirmation.
	stripeMode = 'processing_or_open';
	const csFallback = await finalizeMerchOrderBySessionId('cs_parity_2');
	const piFallback = await finalizeMerchOrderByPaymentIntentId('intent_parity_1');
	assert.equal(csFallback.ok && piFallback.ok, true);
	if (csFallback.ok && piFallback.ok) {
		assert.deepEqual(csFallback.dispatchJobs, []);
		assert.equal(piFallback.dispatchJobs.length, 1);
		assert.equal(piFallback.dispatchJobs[0].id, 'dispatch-job-pi-1');
	}

	stripeMode = 'refunded';
	const backfilledConfirm = await authorizeAndLoadMerchConfirmation({
		paymentIntentId: 'intent_parity_backfill_3',
		paymentIntentClientSecret: 'csecret_backfill_3'
	});
	assert.equal(backfilledConfirm.ok, true);
	assert.equal(backfilledConfirm.paid, true);
	assert.equal(mockDb.tables.merch_orders[2].customer_email, 'backfilled.guest@example.com');
	assert.match(String(backfilledConfirm.orderStatusHref), /^\/merch\/orders\?token=mgt_/);
});
