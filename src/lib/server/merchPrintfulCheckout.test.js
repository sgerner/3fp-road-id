import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

/** @type {any} */
let mockSupabaseClient = null;
/** @type {any} */
let mockStripeClient = null;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(specifier, context);
		}
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const PRINTFUL_CLIENT_ID = "pf-client-id";',
					'export const PRINTFUL_CLIENT_SECRET = "pf-client-secret";',
					'export const PRINTFUL_OAUTH_STATE_SECRET = "pf-state-secret";',
					'export const PRINTFUL_OAUTH_SCOPE = "";',
					'export const STRIPE_SECRET_KEY = "stripe-secret-placeholder";',
					'export const MERCH_GUEST_TOKEN_SECRET = "merch-guest-token-secret-placeholder";',
					'export const SUPABASE_SERVICE_ROLE_KEY = "service-role-key";'
				].join(' ')
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export const PUBLIC_URL_BASE = "https://3fp.org";',
					'export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "pub-test-placeholder";',
					'export const PUBLIC_SUPABASE_URL = "https://example.supabase.co";',
					'export const PUBLIC_SUPABASE_ANON_KEY = "anon-key";'
				].join(' ')
			};
		}
		if (specifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export function createServiceSupabaseClient() { return globalThis.__testMerchSupabase?.(); }'
			};
		}
		if (specifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export function getStripeClient() { return globalThis.__testMerchStripe?.(); }',
					'export function getStripePublishableKey() { return "pub-test-placeholder"; }',
					'export function resolvePublicBaseUrl() { return "https://3fp.org"; }'
				].join(' ')
			};
		}
		if (specifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export async function resolveVerifiedSession() { return { user: null }; }'
			};
		}
		if (specifier === '#lib/server/email') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export async function sendServerEmail() { return { ok: true }; }'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

/** @type {any} */ (globalThis).__testMerchSupabase = () => mockSupabaseClient;
/** @type {any} */ (globalThis).__testMerchStripe = () => mockStripeClient;

const { calculatePrintfulShippingRatesV2, refreshPrintfulAccessToken } =
	await import('./printful.js');
const { calculateMerchQuote } = await import('./merch.js');
const { POST: postQuote } = await import('../../routes/api/merch/quote/+server.js');
const { POST: postCreatePaymentIntent } =
	await import('../../routes/api/merch/create-payment-intent/+server.js');
const { POST: postUpdatePaymentIntent } =
	await import('../../routes/api/merch/update-payment-intent/+server.js');
const { POST: postCreateCheckoutSession } =
	await import('../../routes/api/merch/create-checkout-session/+server.js');

const originalFetch = globalThis.fetch;

/**
 * @param {Record<string, any[]>} [initialTables]
 */
function createMerchSupabaseMock(initialTables = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {
		merch_stores: [
			{
				id: 'store-main',
				slug: 'main',
				name: '3 Feet Please Merch',
				recipient_type: 'main',
				printful_store_id: 15281123,
				printful_sync_enabled: true
			}
		],
		merch_products: [
			{
				id: 'prod-jersey',
				store_id: 'store-main',
				name: '3FP Jersey',
				slug: '3fp-jersey',
				image_url: 'https://3fp.org/jersey.png',
				status: 'active'
			}
		],
		merch_product_variants: [
			{
				id: 'var-jersey-m',
				product_id: 'prod-jersey',
				name: 'Medium',
				sku: '3FP-J-M',
				option_values: { size: 'M' },
				partner_provider: 'printful',
				partner_variant_ref: JSON.stringify({
					product_id: '401',
					variant_id: '9001',
					catalog_variant_id: '4012'
				}),
				price_cents: 4500,
				is_active: true
			}
		],
		merch_partner_accounts: [
			{
				id: 'acct-pf-1',
				store_id: 'store-main',
				partner_provider: 'printful',
				access_token: 'stale-access-token',
				refresh_token: 'valid-refresh-token',
				access_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
				refresh_token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
				connected_at: '2026-03-12T04:03:07.265Z',
				last_error: null
			}
		],
		merch_tax_settings: [],
		merch_fulfillment_methods: [
			{
				id: 'method-manual-flat',
				store_id: 'store-main',
				name: 'Flat Rate USPS',
				method_type: 'shipping',
				base_fee_cents: 500,
				requires_address: true,
				rate_rule_mode: 'flat',
				is_active: true
			}
		],
		merch_shipping_rules: [],
		donation_accounts: [
			{
				id: 'main',
				stripe_account_id: 'acct_connected_123',
				charges_enabled: true
			}
		],
		merch_orders: [],
		merch_order_items: [],
		merch_guest_order_tokens: [],
		merch_refunds: [],
		...initialTables
	};

	let idSeq = 1;

	return {
		tables,
		/** @param {string} table */
		from(table) {
			/** @type {any[]} */
			const filters = [];
			/** @type {'select' | 'insert' | 'update' | 'upsert' | 'delete'} */
			let action = 'select';
			/** @type {any} */
			let writePayload = null;
			let conflictColumns = '';

			const getSource = () => {
				if (!Array.isArray(tables[table])) tables[table] = [];
				return tables[table];
			};

			/** @param {any} row */
			const matchesFilters = (row) =>
				filters.every((filter) => {
					if (filter.type === 'eq') return row?.[filter.column] === filter.value;
					if (filter.type === 'neq') return row?.[filter.column] !== filter.value;
					if (filter.type === 'in') return filter.values.includes(row?.[filter.column]);
					if (filter.type === 'is') return (row?.[filter.column] ?? null) === filter.value;
					return true;
				});

			const execute = () => {
				const rows = getSource();
				if (action === 'select') {
					return { data: rows.filter(matchesFilters), error: null };
				}
				if (action === 'insert') {
					const items = Array.isArray(writePayload) ? writePayload : [writePayload];
					const inserted = items.map((entry) => {
						const record = { id: entry?.id || `${table}-${idSeq++}`, ...entry };
						rows.push(record);
						return record;
					});
					return { data: inserted, error: null };
				}
				if (action === 'update') {
					const updated = [];
					for (const row of rows) {
						if (matchesFilters(row)) {
							Object.assign(row, writePayload);
							updated.push(row);
						}
					}
					return { data: updated, error: null };
				}
				if (action === 'upsert') {
					const cols = conflictColumns
						.split(',')
						.map((col) => col.trim())
						.filter(Boolean);
					const items = Array.isArray(writePayload) ? writePayload : [writePayload];
					const upserted = items.map((entry) => {
						const existing = cols.length
							? rows.find((row) => cols.every((col) => row?.[col] === entry?.[col]))
							: null;
						if (existing) {
							Object.assign(existing, entry);
							return existing;
						}
						const record = { id: entry?.id || `${table}-${idSeq++}`, ...entry };
						rows.push(record);
						return record;
					});
					return { data: upserted, error: null };
				}
				if (action === 'delete') {
					const kept = rows.filter((row) => !matchesFilters(row));
					tables[table] = kept;
					return { data: [], error: null };
				}
				return { data: [], error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				/** @param {any} payload */
				insert(payload) {
					action = 'insert';
					writePayload = payload;
					return builder;
				},
				/** @param {any} payload */
				update(payload) {
					action = 'update';
					writePayload = payload;
					return builder;
				},
				/**
				 * @param {any} payload
				 * @param {{ onConflict?: string }} [options]
				 */
				upsert(payload, options = {}) {
					action = 'upsert';
					writePayload = payload;
					conflictColumns = options.onConflict || '';
					return builder;
				},
				delete() {
					action = 'delete';
					return builder;
				},
				/**
				 * @param {string} column
				 * @param {any} value
				 */
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				/**
				 * @param {string} column
				 * @param {any} value
				 */
				neq(column, value) {
					filters.push({ type: 'neq', column, value });
					return builder;
				},
				/**
				 * @param {string} column
				 * @param {any[]} values
				 */
				in(column, values) {
					filters.push({ type: 'in', column, values });
					return builder;
				},
				/**
				 * @param {string} column
				 * @param {any} value
				 */
				is(column, value) {
					filters.push({ type: 'is', column, value });
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				async maybeSingle() {
					const res = execute();
					return { data: res.data?.[0] ?? null, error: res.error };
				},
				async single() {
					const res = execute();
					return { data: res.data?.[0] ?? null, error: res.error };
				},
				/**
				 * @param {any} onFulfilled
				 * @param {any} [onRejected]
				 */
				then(onFulfilled, onRejected) {
					return Promise.resolve(execute()).then(onFulfilled, onRejected);
				}
			};
			return builder;
		},
		/**
		 * @param {string} fnName
		 * @param {{ p_payload?: any }} [args]
		 */
		async rpc(fnName, args = {}) {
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
					return {
						data: {
							action: existing.payment_status === 'paid' ? 'already_paid' : 'existing',
							order: structuredClone(existing),
							items_count: existingItems.length
						},
						error: null
					};
				}
				const createdOrder = {
					id: `order-${idSeq++}`,
					status: 'pending',
					payment_status: 'unpaid',
					fulfillment_status: 'not_started',
					checkout_state: 'creating_intent',
					checkout_attempt_key: attemptKey,
					stripe_payment_intent_id: null,
					stripe_checkout_session_id: null,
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
						id: `item-${idSeq++}`,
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
				if (!order) return { data: null, error: { message: 'Order not found' } };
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
				if (guestToken?.token_hash) {
					tables.merch_guest_order_tokens.push({
						id: `mgt-${idSeq++}`,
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
				if (!order) return { data: null, error: { message: 'Order not found' } };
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
				return { data: { action: 'staged', order: structuredClone(order) }, error: null };
			}

			if (fnName === 'commit_merch_order_reprice') {
				const order = tables.merch_orders.find((row) => row.id === payload.order_id);
				if (!order) return { data: null, error: { message: 'Order not found' } };
				const staged = order.checkout_metadata?.pending_reprice || {};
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
				order.checkout_metadata = nextMeta;
				tables.merch_order_items = tables.merch_order_items.filter(
					(item) => item.order_id !== order.id
				);
				for (const item of staged.items || []) {
					tables.merch_order_items.push({
						id: `item-${idSeq++}`,
						order_id: order.id,
						created_at: nowIso,
						...structuredClone(item)
					});
				}
				const guestToken = payload.guest_token;
				if (guestToken?.token_hash) {
					tables.merch_guest_order_tokens.push({
						id: `mgt-${idSeq++}`,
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
				return { data: { claimed: true, attempts: 1 }, error: null };
			}

			return {
				data: null,
				error: { code: 'PGRST202', message: `Could not find function ${fnName}` }
			};
		}
	};
}

function createMockStripe() {
	/** @type {Map<string, any>} */
	const intents = new Map();
	let seq = 1;
	return {
		paymentIntents: {
			/** @param {any} params */
			async create(params) {
				const id = seq === 1 ? 'pi_test_123' : `pi_test_${122 + seq}`;
				seq += 1;
				const pi = {
					id,
					client_secret: `csecret_${id}`,
					amount: params.amount,
					currency: String(params.currency || 'usd').toLowerCase(),
					status: 'requires_payment_method',
					metadata: structuredClone(params.metadata || {})
				};
				intents.set(id, pi);
				return structuredClone(pi);
			},
			/** @param {string} id */
			async retrieve(id) {
				const existing = intents.get(id);
				if (existing) return structuredClone(existing);
				return {
					id,
					client_secret: `csecret_${id}`,
					amount: 5149,
					currency: 'usd',
					status: 'requires_payment_method',
					metadata: {}
				};
			},
			/**
			 * @param {string} id
			 * @param {any} params
			 */
			async update(id, params) {
				const existing = intents.get(id) || {
					id,
					client_secret: `csecret_${id}`,
					currency: 'usd',
					status: 'requires_payment_method',
					metadata: {}
				};
				if (params.amount !== undefined) existing.amount = params.amount;
				if (params.currency !== undefined)
					existing.currency = String(params.currency).toLowerCase();
				if (params.metadata !== undefined) {
					existing.metadata = { ...existing.metadata, ...structuredClone(params.metadata) };
				}
				intents.set(id, existing);
				return structuredClone(existing);
			},
			/** @param {string} id */
			async cancel(id) {
				const existing = intents.get(id);
				if (existing) existing.status = 'canceled';
				return { id, status: 'canceled' };
			}
		},
		checkout: {
			sessions: {
				async create() {
					return {
						id: 'cs_test_123',
						url: 'https://checkout.stripe.com/c/pay/cs_test_123'
					};
				}
			}
		}
	};
}

/**
 * @param {string} urlPath
 * @param {any} body
 * @param {string} [ip]
 * @returns {any}
 */
function makeEvent(urlPath, body, ip = '203.0.113.10') {
	return {
		request: new Request(`https://3fp.org${urlPath}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-forwarded-for': ip
			},
			body: JSON.stringify(body)
		}),
		url: new URL(`https://3fp.org${urlPath}`),
		cookies: { get: () => undefined },
		getClientAddress: () => ip
	};
}

beforeEach(() => {
	mockSupabaseClient = createMerchSupabaseMock();
	mockStripeClient = createMockStripe();
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

test('printful.js preserves upstream 4xx/5xx error JSON payloads on OAuth and v2 API failures', async () => {
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url.includes('/oauth/token')) {
			return new Response(
				JSON.stringify({
					error: 'invalid_grant',
					error_description: 'The refresh token has expired; reconnect Printful.'
				}),
				{ status: 400, headers: { 'Content-Type': 'application/json' } }
			);
		}
		return new Response(
			JSON.stringify({
				error: {
					reason: 'BadRequest',
					message: 'Recipient ZIP code 97201 does not match state WA.'
				}
			}),
			{ status: 400, headers: { 'Content-Type': 'application/json' } }
		);
	};

	await assert.rejects(
		() => refreshPrintfulAccessToken({ refreshToken: 'expired-refresh' }),
		/** @param {any} err */ (err) => {
			assert.equal(err.status, 400);
			assert.equal(err.message, 'The refresh token has expired; reconnect Printful.');
			return true;
		}
	);

	await assert.rejects(
		() =>
			calculatePrintfulShippingRatesV2({
				accessToken: 'tok-123',
				storeId: 15281123,
				recipient: { country_code: 'US', state_code: 'WA', zip: '97201' },
				orderItems: [{ source: 'catalog', catalog_variant_id: 4012, quantity: 1 }]
			}),
		/** @param {any} err */ (err) => {
			assert.equal(err.status, 400);
			assert.equal(err.message, 'Recipient ZIP code 97201 does not match state WA.');
			return true;
		}
	);
});

test('calculateMerchQuote retries Printful shipping rates once with a refreshed token on 401', async () => {
	const calls = [];
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		const headersObj = /** @type {Record<string, string> | undefined} */ (
			/** @type {any} */ (init?.headers)
		);
		calls.push({ url, auth: headersObj?.Authorization || null });
		if (url.endsWith('/v2/shipping-rates') && calls.length === 1) {
			return new Response(
				JSON.stringify({ error: { message: 'Invalid or expired OAuth access token.' } }),
				{ status: 401, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.endsWith('/oauth/token')) {
			return new Response(
				JSON.stringify({
					access_token: 'fresh-access-token',
					refresh_token: 'rotated-refresh-token',
					token_type: 'Bearer',
					scope: 'orders sync_products/read product_templates/read',
					expires_at: Math.floor(Date.now() / 1000) + 3600
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		return new Response(
			JSON.stringify({
				data: [
					{
						id: 'STANDARD',
						name: 'Flat Rate (Standard)',
						rate: '6.49',
						currency: 'USD',
						min_delivery_days: 4,
						max_delivery_days: 7
					}
				]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const result = await calculateMerchQuote({
		storeId: 'store-main',
		items: [{ variantId: 'var-jersey-m', quantity: 1 }],
		shippingAddress: {
			line1: '123 Main St',
			city: 'Portland',
			state: 'OR',
			postalCode: '97201',
			country: 'US'
		}
	});

	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(calls.length, 3);
	assert.equal(calls[0].auth, 'Bearer stale-access-token');
	assert.match(calls[1].url, /\/oauth\/token$/);
	assert.equal(calls[2].auth, 'Bearer fresh-access-token');
	assert.equal(result.quote.printfulShippingFeeCents, 649);
	assert.equal(result.quote.manualShippingFeeCents, 0);
	assert.equal(result.quote.totalCents, 4500 + 649);
	assert.ok(mockSupabaseClient.tables.merch_partner_accounts[0].refresh_token_expires_at);
});

test('/api/merch/quote returns HTTP 503 JSON without manual fallback rates when Printful fails', async () => {
	globalThis.fetch = async () =>
		new Response(
			JSON.stringify({
				error: { message: 'Printful shipping rate service is temporarily unavailable.' }
			}),
			{ status: 502, headers: { 'Content-Type': 'application/json' } }
		);

	const response = await postQuote(
		makeEvent(
			'/api/merch/quote',
			{
				storeSlug: 'main',
				items: [{ variantId: 'var-jersey-m', quantity: 1 }],
				shippingAddress: {
					line1: '123 Main St',
					city: 'Portland',
					state: 'OR',
					postalCode: '97201',
					country: 'US'
				}
			},
			'198.51.100.21'
		)
	);

	assert.equal(response.status, 503);
	const body = await response.json();
	assert.equal(body.ok, false);
	assert.equal(body.code, 'service_unavailable');
	assert.equal(body.retryable, true);
	assert.equal(body.error, 'Printful shipping rate service is temporarily unavailable.');
});

test('payment intent, update, and hosted checkout endpoints return HTTP 503 on Stripe errors and preserve 12-request rate limit', async () => {
	globalThis.fetch = async () =>
		new Response(
			JSON.stringify({
				data: [{ id: 'STANDARD', name: 'Standard Shipping', rate: '6.49', currency: 'USD' }]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);

	const basePayload = {
		storeSlug: 'main',
		items: [{ variantId: 'var-jersey-m', quantity: 1 }],
		printfulShippingOptionId: 'STANDARD',
		customer: { name: 'Jane Rider', email: 'jane@example.com', phone: '' },
		shippingAddress: {
			line1: '123 Main St',
			city: 'Portland',
			state: 'OR',
			postalCode: '97201',
			country: 'US'
		}
	};

	const quote1Res = await postQuote(makeEvent('/api/merch/quote', basePayload, '198.51.100.30'));
	assert.equal(quote1Res.status, 200);
	const { quote: quote1 } = await quote1Res.json();

	const checkoutPayload = {
		...basePayload,
		checkoutAttemptKey: 'attempt_pf_create_1',
		quoteToken: quote1.quoteToken,
		expectedQuoteVersion: quote1.quoteVersion,
		expectedTotalCents: quote1.totalCents,
		expectedCurrency: quote1.currency
	};

	const okCreate = await postCreatePaymentIntent(
		makeEvent('/api/merch/create-payment-intent', checkoutPayload, '198.51.100.31')
	);
	assert.equal(okCreate.status, 200);
	const created = await okCreate.json();
	assert.equal(created.paymentIntentId, 'pi_test_123');

	// Updating quantity from 1 to 2 updates PaymentIntent total cleanly
	const quote2Res = await postQuote(
		makeEvent(
			'/api/merch/quote',
			{ ...basePayload, items: [{ variantId: 'var-jersey-m', quantity: 2 }] },
			'198.51.100.30'
		)
	);
	const { quote: quote2 } = await quote2Res.json();

	const okUpdate = await postUpdatePaymentIntent(
		makeEvent(
			'/api/merch/update-payment-intent',
			{
				...basePayload,
				checkoutAttemptKey: 'attempt_pf_create_1',
				items: [{ variantId: 'var-jersey-m', quantity: 2 }],
				quoteToken: quote2.quoteToken,
				expectedQuoteVersion: quote2.quoteVersion,
				expectedTotalCents: quote2.totalCents,
				expectedCurrency: quote2.currency,
				paymentIntentId: created.paymentIntentId,
				clientSecret: created.clientSecret
			},
			'198.51.100.32'
		)
	);
	assert.equal(okUpdate.status, 200);
	const updated = await okUpdate.json();
	assert.equal(updated.amountCents, 9000 + 649);

	// Hosted checkout fallback session succeeds
	const okSession = await postCreateCheckoutSession(
		makeEvent(
			'/api/merch/create-checkout-session',
			{ ...checkoutPayload, checkoutAttemptKey: 'attempt_pf_session_1' },
			'198.51.100.33'
		)
	);
	assert.equal(okSession.status, 200);
	const sessionBody = await okSession.json();
	assert.equal(sessionBody.url, 'https://checkout.stripe.com/c/pay/cs_test_123');

	// Stripe upstream failures return HTTP 503 (never 502)
	mockStripeClient.paymentIntents.create = async () => {
		throw new Error('Stripe API connection error.');
	};
	const failedCreate = await postCreatePaymentIntent(
		makeEvent(
			'/api/merch/create-payment-intent',
			{ ...checkoutPayload, checkoutAttemptKey: 'attempt_pf_fail_1' },
			'198.51.100.34'
		)
	);
	assert.equal(failedCreate.status, 503);
	const failedBody = await failedCreate.json();
	assert.equal(failedBody.error, 'Stripe API connection error.');

	// Enforce 12-request limit per 10-minute window on create-payment-intent
	const rateLimitIp = '198.51.100.99';
	for (let i = 0; i < 12; i += 1) {
		const res = await postCreatePaymentIntent(
			makeEvent(
				'/api/merch/create-payment-intent',
				{ ...checkoutPayload, checkoutAttemptKey: `attempt_pf_rl_${i}` },
				rateLimitIp
			)
		);
		assert.notEqual(res.status, 429);
	}
	const thirteenth = await postCreatePaymentIntent(
		makeEvent(
			'/api/merch/create-payment-intent',
			{ ...checkoutPayload, checkoutAttemptKey: 'attempt_pf_rl_13' },
			rateLimitIp
		)
	);
	assert.equal(thirteenth.status, 429);
});

test('guardrails hold across security.js, printful.js, merch.js, and merch checkout page', () => {
	const securitySource = fs.readFileSync('src/lib/server/security.js', 'utf8');
	assert.match(securitySource, /allowErrorBody\s*=\s*false/);

	// allowErrorBody: true is only enabled in printful.js (twice)
	const printfulSource = fs.readFileSync('src/lib/server/printful.js', 'utf8');
	const allowMatches = printfulSource.match(/allowErrorBody:\s*true/g) ?? [];
	assert.equal(allowMatches.length, 2);
	assert.match(printfulSource, /\/sync-products\?limit=25/);
	assert.match(printfulSource, /\/sync-variants\?limit=50/);
	assert.doesNotMatch(printfulSource, /\/products\?limit=100/);

	const merchSource = fs.readFileSync('src/lib/server/merch.js', 'utf8');
	assert.match(
		merchSource,
		/refresh_token_expires_at:\s*tokenSet\?\.refreshTokenExpiresAt\s*\|\|\s*\(tokenSet\?\.refreshToken\s*\?\s*buildPrintfulRefreshExpiry\(\)\s*:\s*null\)/
	);

	const checkoutSource = fs.readFileSync('src/routes/merch/checkout/+page.svelte', 'utf8');
	assert.doesNotMatch(checkoutSource, /void preparePaymentElement\(\{\s*quiet:\s*true\s*\}\)/);
	assert.match(checkoutSource, /Continue to payment/);
	assert.match(checkoutSource, /Retry payment setup/);
	assert.match(checkoutSource, /\/api\/merch\/create-checkout-session/);
	assert.equal((checkoutSource.match(/Retry shipping rates/g) ?? []).length, 2);
	assert.match(checkoutSource, /borderRadius:\s*'0px'/);
	assert.doesNotMatch(checkoutSource, /\brounded-/);
});

const { createMerchCheckoutController } = await import('../merch/checkoutController.js');

const STALE_PREPARATION_MESSAGE =
	'Your checkout details changed while loading payment fields. Review your updated total and continue to payment.';
const STALE_SUBMISSION_MESSAGE =
	'Your checkout details changed while confirming payment. Review your updated total and submit again.';
const STALE_HOSTED_REDIRECT_MESSAGE =
	'Your checkout details changed before redirecting to Stripe Checkout. Review your updated total and try again.';

test('checkoutController normalizes US state codes and surfaces invalid state queries', () => {
	const baseInput = {
		canCheckout: true,
		cartItems: [{ variantId: 'var-jersey-m', partnerProvider: 'printful', quantity: 1 }],
		customerEmail: 'jane@example.com',
		printfulShippingOptionId: 'STANDARD',
		line1: '123 Main St',
		city: 'Portland',
		stateRegion: 'Oregon',
		stateInputValue: 'Oregon',
		postalCode: '97201'
	};
	let activeInput = { ...baseInput };
	const controller = createMerchCheckoutController({
		getInput: () => activeInput,
		getPaymentElementHost: () => null
	});
	try {
		assert.equal(controller.validateForm(), '');
		assert.equal(controller.captureSnapshot().payload.shippingAddress.state, 'OR');

		activeInput = {
			...baseInput,
			stateRegion: '',
			stateInputValue: 'Ontario'
		};
		assert.equal(controller.validateForm(), 'Select a valid United States state or territory.');

		activeInput = {
			...baseInput,
			stateRegion: '',
			stateInputValue: ''
		};
		assert.equal(controller.validateForm(), 'Complete the United States shipping address.');
	} finally {
		controller.destroy();
	}
});

/**
 * @template [T=any]
 */
function createDeferred() {
	/** @type {(value: T | PromiseLike<T>) => void} */
	let resolve = () => {};
	/** @type {(reason?: any) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * @param {Partial<Record<string, any>>} [overrides]
 */
function makeQuotePayload(overrides = {}) {
	return {
		subtotalCents: 4500,
		taxCents: 0,
		manualShippingFeeCents: 0,
		printfulShippingFeeCents: 649,
		fulfillmentFeeCents: 649,
		donationCents: 0,
		totalCents: 5149,
		currency: 'usd',
		requiresShippingAddress: true,
		shippingAddressReady: true,
		manual: { present: false, selectedMethod: null },
		printful: {
			present: true,
			addressReady: true,
			selectedOption: { id: 'STANDARD', name: 'Flat Rate (Standard)', amountCents: 649 },
			options: [{ id: 'STANDARD', name: 'Flat Rate (Standard)', amountCents: 649 }]
		},
		...overrides
	};
}

/**
 * @param {Record<string, any>} [options]
 */
function createControllerHarness(options = {}) {
	const input = {
		canCheckout: true,
		cartItems: [
			{
				variantId: 'var-jersey-m',
				productName: '3FP Jersey',
				variantName: 'Medium',
				partnerProvider: 'printful',
				priceCents: 4500,
				quantity: 1
			}
		],
		manualMethods: [],
		customerName: 'Jane Rider',
		customerEmail: 'jane@example.com',
		customerPhone: '+1 555 010 9999',
		donationAmount: 0,
		notes: 'Leave at porch',
		manualFulfillmentMethodId: '',
		printfulShippingOptionId: 'STANDARD',
		line1: '123 Main St',
		line2: '',
		city: 'Portland',
		stateRegion: 'OR',
		postalCode: '97201',
		country: 'US',
		...(options.initialInput || {})
	};

	/** @type {any} */
	let host = options.host !== undefined ? options.host : { id: 'payment-host' };
	/** @type {Record<string, any>} */
	let latestState = {};
	/** @type {string[]} */
	const navigatedUrls = [];
	/** @type {Array<{ url: string, body: any }>} */
	const requests = [];
	let mountedCount = 0;
	let destroyedCount = 0;
	let fetchUpdatesCount = 0;
	/** @type {any[]} */
	const confirmPaymentCalls = [];

	const defaultElementsInstance = {
		create() {
			return {
				mount() {
					mountedCount += 1;
				},
				destroy() {
					destroyedCount += 1;
				}
			};
		},
		async fetchUpdates() {
			fetchUpdatesCount += 1;
			if (options.onFetchUpdates) {
				return await options.onFetchUpdates(fetchUpdatesCount);
			}
			return {};
		}
	};

	const defaultStripeInstance = {
		elements() {
			return options.elementsFactory
				? options.elementsFactory({
						onMount: () => {
							mountedCount += 1;
						},
						onDestroy: () => {
							destroyedCount += 1;
						},
						onFetchUpdates: async () => {
							fetchUpdatesCount += 1;
							return options.onFetchUpdates ? await options.onFetchUpdates(fetchUpdatesCount) : {};
						}
					})
				: defaultElementsInstance;
		},
		/** @param {any} params */
		async confirmPayment(params) {
			confirmPaymentCalls.push(params);
			if (options.onConfirmPayment) {
				return await options.onConfirmPayment(params, confirmPaymentCalls.length);
			}
			return {};
		}
	};

	const cartStore = {
		/**
		 * @param {string} variantId
		 * @param {number} quantity
		 */
		setQuantity(variantId, quantity) {
			input.cartItems = input.cartItems.map((line) =>
				line.variantId === variantId ? { ...line, quantity } : line
			);
		},
		/** @param {string} variantId */
		remove(variantId) {
			input.cartItems = input.cartItems.filter((line) => line.variantId !== variantId);
		}
	};

	const controller = createMerchCheckoutController({
		getInput: () => input,
		getPaymentElementHost: () => host,
		onStateChange: (next) => {
			latestState = next;
		},
		setManualFulfillmentMethodId: (id) => {
			input.manualFulfillmentMethodId = id;
		},
		setPrintfulShippingOptionId: (id) => {
			input.printfulShippingOptionId = id;
		},
		cartStore,
		quoteDebounceMs: options.quoteDebounceMs ?? 15,
		fetchImpl: async (url, init) => {
			const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
			const record = { url: String(url), body: parsedBody };
			requests.push(record);
			if (options.onFetch) {
				return await options.onFetch(record, requests.length);
			}
			const qty = Number(parsedBody?.items?.[0]?.quantity || 1);
			const donationCents = Math.round(Number(parsedBody?.donationAmount || 0) * 100);
			const subtotalCents = qty * 4500;
			const computedTotalCents = subtotalCents + 649 + donationCents;
			if (record.url === '/api/merch/quote') {
				return new Response(
					JSON.stringify({
						ok: true,
						quote: makeQuotePayload({
							subtotalCents,
							donationCents,
							totalCents: computedTotalCents
						})
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/create-payment-intent') {
				return new Response(
					JSON.stringify({
						ok: true,
						paymentIntentId: `pi_${requests.length}`,
						clientSecret: `csecret_${requests.length}`,
						amountCents: computedTotalCents,
						currency: 'usd',
						publishableKey: 'pub-test-placeholder',
						connectedAccountId: 'acct_connected_123',
						returnUrl: 'https://3fp.org/merch/confirmation?token=mgt_mock'
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/update-payment-intent') {
				return new Response(
					JSON.stringify({ ok: true, amountCents: computedTotalCents, currency: 'usd' }),
					{
						status: 200,
						headers: { 'Content-Type': 'application/json' }
					}
				);
			}
			if (record.url === '/api/merch/create-checkout-session') {
				return new Response(
					JSON.stringify({
						ok: true,
						url: `https://checkout.stripe.com/c/pay/cs_${requests.length}`
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			throw new Error(`Unexpected URL ${record.url}`);
		},
		loadStripeImpl: async (...args) => {
			if (options.onLoadStripe) {
				const custom = await options.onLoadStripe(...args);
				if (custom !== undefined) return custom;
			}
			return defaultStripeInstance;
		},
		tickImpl: async () => {
			if (options.onTick) await options.onTick();
		},
		navigateImpl: (url) => {
			navigatedUrls.push(url);
		}
	});

	return {
		input,
		controller,
		getState: () => latestState,
		/** @param {any} nextHost */
		setHost: (nextHost) => {
			host = nextHost;
		},
		requests,
		navigatedUrls,
		getMountedCount: () => mountedCount,
		getDestroyedCount: () => destroyedCount,
		getFetchUpdatesCount: () => fetchUpdatesCount,
		confirmPaymentCalls,
		defaultStripeInstance
	};
}

test('checkout controller rejects edits during in-flight payment preparation across fetch, loadStripe, and tick and never charges stale details', async () => {
	// 1. Edit while loadStripe is in-flight (exact race between create-payment-intent payload and post-loadStripe signature)
	/** @type {ReturnType<typeof createDeferred> | null} */
	let stripeGate = createDeferred();
	const harness = createControllerHarness({
		onLoadStripe: async () => {
			if (stripeGate) {
				await stripeGate.promise;
			}
			return undefined;
		}
	});

	await harness.controller.refreshQuote();
	assert.equal(harness.controller.isDetailsComplete(), true);

	const firstPrepPromise = harness.controller.startCheckout();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(harness.getState().preparingPayment, true);
	const createCallsAfterFirstPrepStart = harness.requests.filter(
		(req) => req.url === '/api/merch/create-payment-intent'
	);
	assert.equal(createCallsAfterFirstPrepStart.length, 1);
	assert.equal(createCallsAfterFirstPrepStart[0].body.notes, 'Leave at porch');
	assert.equal(createCallsAfterFirstPrepStart[0].body.donationAmount, 0);

	// User edits notes and donation while Stripe.js is still loading
	harness.input.notes = 'Ring side bell';
	harness.input.donationAmount = 25;
	await harness.controller.refreshQuote();

	stripeGate.resolve(undefined);
	stripeGate = null;
	const firstPrepResult = await firstPrepPromise;

	assert.equal(firstPrepResult, false);
	assert.equal(harness.getMountedCount(), 0);
	assert.equal(harness.getState().paymentFormReady, false);
	assert.equal(harness.getState().paymentIntentId, '');
	assert.equal(harness.getState().preparedSignature, '');
	assert.equal(harness.getState().paymentSetupError, '');
	assert.equal(harness.getState().submitError, STALE_PREPARATION_MESSAGE);

	// Subsequent Continue to payment prepares with the updated details, then Pay confirms those updated details
	const secondPrepResult = await harness.controller.startCheckout();
	assert.equal(secondPrepResult, true);
	assert.equal(harness.getMountedCount(), 1);
	assert.equal(harness.getState().paymentFormReady, true);

	const createCalls = harness.requests.filter(
		(req) => req.url === '/api/merch/create-payment-intent'
	);
	assert.equal(createCalls.length, 2);
	assert.equal(createCalls[1].body.notes, 'Ring side bell');
	assert.equal(createCalls[1].body.donationAmount, 25);

	const confirmResult = await harness.controller.startCheckout();
	assert.equal(confirmResult, true);
	assert.equal(harness.confirmPaymentCalls.length, 1);

	// 2. Edit while create-payment-intent fetch is in-flight rejects before calling loadStripe
	const fetchGate = createDeferred();
	let loadStripeCalls = 0;
	const fetchRaceHarness = createControllerHarness({
		onFetch: async (record) => {
			if (record.url === '/api/merch/quote') {
				return new Response(JSON.stringify({ ok: true, quote: makeQuotePayload() }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			if (record.url === '/api/merch/create-payment-intent') {
				await fetchGate.promise;
				return new Response(
					JSON.stringify({
						ok: true,
						paymentIntentId: 'pi_fetch_race',
						clientSecret: 'csecret_fetch_race',
						amountCents: 5149,
						currency: 'usd',
						publishableKey: 'pub-test-placeholder',
						connectedAccountId: 'acct_connected_123',
						returnUrl: 'https://3fp.org/merch/confirmation?token=mgt_mock'
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			throw new Error(`Unexpected ${record.url}`);
		},
		onLoadStripe: async () => {
			loadStripeCalls += 1;
			return undefined;
		}
	});
	await fetchRaceHarness.controller.refreshQuote();
	const fetchRacePrep = fetchRaceHarness.controller.preparePaymentElement();
	await new Promise((resolve) => setTimeout(resolve, 0));
	fetchRaceHarness.input.customerEmail = 'updated@example.com';
	fetchGate.resolve(undefined);
	assert.equal(await fetchRacePrep, false);
	assert.equal(loadStripeCalls, 0);
	assert.equal(fetchRaceHarness.getMountedCount(), 0);
	assert.equal(fetchRaceHarness.getState().submitError, STALE_PREPARATION_MESSAGE);

	// 3. Edit while tick() is awaiting rejects before mounting PaymentElement
	const tickGate = createDeferred();
	const tickRaceHarness = createControllerHarness({
		onTick: async () => {
			await tickGate.promise;
		}
	});
	await tickRaceHarness.controller.refreshQuote();
	const tickRacePrep = tickRaceHarness.controller.preparePaymentElement();
	await new Promise((resolve) => setTimeout(resolve, 5));
	tickRaceHarness.input.notes = 'Edited during tick';
	tickGate.resolve(undefined);
	assert.equal(await tickRacePrep, false);
	assert.equal(tickRaceHarness.getMountedCount(), 0);
	assert.equal(tickRaceHarness.getState().paymentFormReady, false);
	assert.equal(tickRaceHarness.getState().submitError, STALE_PREPARATION_MESSAGE);
});

test('checkout controller rejects stale edits and intent teardown across update-payment-intent and elements.fetchUpdates', async () => {
	/** @type {ReturnType<typeof createDeferred> | null} */
	let fetchUpdatesGate = null;
	/** @type {any} */
	let nextFetchUpdatesResult = {};

	const harness = createControllerHarness({
		onFetchUpdates: async () => {
			if (fetchUpdatesGate) {
				await fetchUpdatesGate.promise;
			}
			return nextFetchUpdatesResult;
		}
	});

	await harness.controller.refreshQuote();
	assert.equal(await harness.controller.preparePaymentElement(), true);
	assert.equal(harness.getState().paymentFormReady, true);

	// Edit order details after setup so confirmation must sync via update-payment-intent + fetchUpdates
	harness.input.donationAmount = 25;
	await harness.controller.refreshQuote();

	// 1. Intervening edit while elements.fetchUpdates() is awaiting blocks confirmPayment
	fetchUpdatesGate = createDeferred();
	const submitDuringFetchUpdates = harness.controller.startCheckout();
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(harness.getState().submitting, true);
	assert.equal(harness.getFetchUpdatesCount(), 1);

	// Mutate checkout details while fetchUpdates is still unresolved
	harness.input.notes = 'Changed during fetchUpdates';
	fetchUpdatesGate.resolve({});
	fetchUpdatesGate = null;

	assert.equal(await submitDuringFetchUpdates, false);
	assert.equal(harness.confirmPaymentCalls.length, 0);
	assert.equal(harness.getState().preparedSignature, '');
	assert.equal(harness.getState().submitError, STALE_SUBMISSION_MESSAGE);
	assert.equal(harness.getState().submitting, false);

	// 2. If fetchUpdates returns a Stripe error, preparedSignature stays empty so retry re-syncs
	nextFetchUpdatesResult = { error: { message: 'Stripe Elements refresh failed.' } };
	assert.equal(await harness.controller.startCheckout(), false);
	assert.equal(harness.confirmPaymentCalls.length, 0);
	assert.equal(harness.getState().preparedSignature, '');
	assert.equal(harness.getState().submitError, 'Stripe Elements refresh failed.');

	// 3. Clean retry re-syncs latest details, runs fetchUpdates, and confirms payment once
	nextFetchUpdatesResult = {};
	assert.equal(await harness.controller.startCheckout(), true);
	const updateCalls = harness.requests.filter(
		(req) => req.url === '/api/merch/update-payment-intent'
	);
	assert.equal(updateCalls.length, 3);
	assert.equal(updateCalls[2].body.paymentIntentId, 'pi_2');
	assert.equal(updateCalls[2].body.donationAmount, 25);
	assert.equal(updateCalls[2].body.notes, 'Changed during fetchUpdates');
	assert.equal(harness.confirmPaymentCalls.length, 1);

	// 4. Intent teardown (e.g. cart emptied) mid-sync aborts cleanly without confirming stale intent
	harness.input.notes = 'Trigger another sync';
	fetchUpdatesGate = createDeferred();
	const submitBeforeTeardown = harness.controller.startCheckout();
	await new Promise((resolve) => setTimeout(resolve, 5));
	harness.input.cartItems = [];
	harness.controller.handleEmptyCart();
	fetchUpdatesGate.resolve({});
	fetchUpdatesGate = null;

	assert.equal(await submitBeforeTeardown, false);
	assert.equal(harness.confirmPaymentCalls.length, 1);
	assert.equal(harness.getState().paymentFormReady, false);
	assert.equal(harness.getState().submitting, false);
});

test('checkout controller acquires submit guard before sync and blocks overlapping submissions and mutations', async () => {
	const updateGate = createDeferred();
	const fetchUpdatesGate = createDeferred();
	const confirmGate = createDeferred();

	const harness = createControllerHarness({
		onFetch: async (record, index) => {
			if (record.url === '/api/merch/quote') {
				const qty = Number(record.body?.items?.[0]?.quantity || 1);
				return new Response(
					JSON.stringify({
						ok: true,
						quote: makeQuotePayload({
							subtotalCents: qty * 4500,
							totalCents: qty * 4500 + 649
						})
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/create-payment-intent') {
				return new Response(
					JSON.stringify({
						ok: true,
						paymentIntentId: `pi_guard_${index}`,
						clientSecret: `csecret_guard_${index}`,
						amountCents: 5149,
						currency: 'usd',
						publishableKey: 'pub-test-placeholder',
						connectedAccountId: 'acct_connected_123',
						returnUrl: 'https://3fp.org/merch/confirmation?token=mgt_mock'
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/update-payment-intent') {
				await updateGate.promise;
				return new Response(JSON.stringify({ ok: true, amountCents: 9649, currency: 'usd' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			throw new Error(`Unexpected ${record.url}`);
		},
		onFetchUpdates: async () => {
			await fetchUpdatesGate.promise;
			return {};
		},
		onConfirmPayment: async () => {
			await confirmGate.promise;
			return {};
		}
	});

	await harness.controller.refreshQuote();
	assert.equal(await harness.controller.preparePaymentElement(), true);

	// Change quantity from 1 -> 2 so startCheckout must run syncPaymentIntentDetails first
	harness.controller.setCartLineQuantity('var-jersey-m', 2);
	await harness.controller.refreshQuote();
	assert.equal(harness.getState().quote.totalCents, 9649);

	const firstSubmit = harness.controller.startCheckout();
	// submitting MUST already be true synchronously / before update-payment-intent resolves
	assert.equal(harness.getState().submitting, true);

	// Fire overlapping actions while update-payment-intent is in-flight
	assert.equal(await harness.controller.startCheckout(), false);
	assert.equal(await harness.controller.preparePaymentElement(), false);
	assert.equal(await harness.controller.startHostedCheckout(), false);
	assert.equal(await harness.controller.retryShippingRates(), false);
	harness.controller.setCartLineQuantity('var-jersey-m', 5);
	assert.equal(harness.input.cartItems[0].quantity, 2);

	updateGate.resolve(undefined);
	await new Promise((resolve) => setTimeout(resolve, 5));
	// Still submitting during elements.fetchUpdates()
	assert.equal(harness.getState().submitting, true);
	assert.equal(await harness.controller.startCheckout(), false);

	fetchUpdatesGate.resolve(undefined);
	await new Promise((resolve) => setTimeout(resolve, 5));
	// Still submitting during stripe.confirmPayment()
	assert.equal(harness.getState().submitting, true);
	assert.equal(await harness.controller.startCheckout(), false);

	confirmGate.resolve(undefined);
	assert.equal(await firstSubmit, true);
	assert.equal(harness.getState().submitting, false);

	assert.equal(
		harness.requests.filter((req) => req.url === '/api/merch/update-payment-intent').length,
		1
	);
	assert.equal(harness.getFetchUpdatesCount(), 1);
	assert.equal(harness.confirmPaymentCalls.length, 1);
});

test('checkout controller blocks hosted Stripe Checkout redirect when edits occur in-flight and redirects cleanly on retry', async () => {
	/** @type {ReturnType<typeof createDeferred> | null} */
	let sessionGate = createDeferred();

	const harness = createControllerHarness({
		onFetch: async (record, index) => {
			if (record.url === '/api/merch/quote') {
				const donationCents = Math.round(Number(record.body?.donationAmount || 0) * 100);
				return new Response(
					JSON.stringify({
						ok: true,
						quote: makeQuotePayload({
							donationCents,
							totalCents: 5149 + donationCents
						})
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/create-checkout-session') {
				if (sessionGate) {
					await sessionGate.promise;
				}
				return new Response(
					JSON.stringify({
						ok: true,
						url: `https://checkout.stripe.com/c/pay/cs_${index}`
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			throw new Error(`Unexpected ${record.url}`);
		}
	});

	await harness.controller.refreshQuote();
	const firstHosted = harness.controller.startHostedCheckout();
	assert.equal(harness.getState().startingHostedCheckout, true);

	// User edits donation and email while create-checkout-session is in-flight
	harness.input.customerEmail = 'new-rider@example.com';
	harness.input.donationAmount = 50;
	await harness.controller.refreshQuote();

	sessionGate.resolve(undefined);
	sessionGate = null;
	assert.equal(await firstHosted, false);
	assert.deepEqual(harness.navigatedUrls, []);
	assert.equal(harness.getState().startingHostedCheckout, false);
	assert.equal(harness.getState().submitError, STALE_HOSTED_REDIRECT_MESSAGE);

	// Retrying hosted checkout without intervening edits sends updated payload and redirects
	assert.equal(await harness.controller.startHostedCheckout(), true);
	const sessionCalls = harness.requests.filter(
		(req) => req.url === '/api/merch/create-checkout-session'
	);
	assert.equal(sessionCalls.length, 2);
	assert.equal(sessionCalls[1].body.customer.email, 'new-rider@example.com');
	assert.equal(sessionCalls[1].body.donationAmount, 50);
	assert.equal(harness.navigatedUrls.length, 1);
	assert.match(harness.navigatedUrls[0], /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_/);
});

test('provider timeouts, single Printful 401 refresh cap, and manual quote/payment retries recover cleanly', async () => {
	// 1. Upstream Printful timeout on shipping rates returns HTTP 503 retryable JSON without 401 token refresh or manual rate fallback
	const printfulCalls = [];
	let rateShouldTimeout = true;
	globalThis.fetch = async (input) => {
		const url = String(input);
		printfulCalls.push(url);
		if (url.endsWith('/v2/shipping-rates') && rateShouldTimeout) {
			const timeoutErr = new Error('The operation was aborted due to timeout');
			timeoutErr.name = 'TimeoutError';
			throw timeoutErr;
		}
		return new Response(
			JSON.stringify({
				data: [{ id: 'STANDARD', name: 'Flat Rate (Standard)', rate: '6.49', currency: 'USD' }]
			}),
			{ status: 200, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const quotePayload = {
		storeSlug: 'main',
		items: [{ variantId: 'var-jersey-m', quantity: 1 }],
		shippingAddress: {
			line1: '123 Main St',
			city: 'Portland',
			state: 'OR',
			postalCode: '97201',
			country: 'US'
		}
	};

	const timedOutQuoteRes = await postQuote(
		makeEvent('/api/merch/quote', quotePayload, '198.51.100.61')
	);
	assert.equal(timedOutQuoteRes.status, 503);
	const timedOutQuoteBody = await timedOutQuoteRes.json();
	assert.equal(timedOutQuoteBody.ok, false);
	assert.equal(timedOutQuoteBody.code, 'service_unavailable');
	assert.equal(timedOutQuoteBody.retryable, true);
	assert.match(timedOutQuoteBody.error, /timed out/i);
	// Must NOT trigger an OAuth refresh on a non-401 timeout
	assert.equal(printfulCalls.length, 1);

	// 2. Repeated Printful 401 stops after a SINGLE OAuth refresh (no infinite refresh loop)
	const repeated401Calls = [];
	globalThis.fetch = async (input) => {
		const url = String(input);
		repeated401Calls.push(url);
		if (url.endsWith('/oauth/token')) {
			return new Response(
				JSON.stringify({
					access_token: 'still-rejected-token',
					refresh_token: 'rotated-refresh-token',
					token_type: 'Bearer',
					expires_at: Math.floor(Date.now() / 1000) + 3600
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		return new Response(
			JSON.stringify({ error: { message: 'Invalid or expired OAuth access token.' } }),
			{ status: 401, headers: { 'Content-Type': 'application/json' } }
		);
	};

	const repeated401Result = await calculateMerchQuote({
		storeId: 'store-main',
		items: [{ variantId: 'var-jersey-m', quantity: 1 }],
		shippingAddress: quotePayload.shippingAddress
	});
	assert.equal(repeated401Result.ok, false);
	if (!repeated401Result.ok) {
		assert.equal(repeated401Result.status, 503);
		assert.equal(repeated401Result.retryable, true);
	}
	assert.equal(repeated401Calls.length, 3);
	assert.equal(repeated401Calls.filter((url) => url.endsWith('/oauth/token')).length, 1);

	// 3. End-to-end controller quote timeout -> Retry shipping rates -> payment setup timeout -> Retry payment setup -> sync timeout -> Retry submit
	let failNextQuote = true;
	let failNextCreateIntent = true;
	let failNextUpdateIntent = true;

	const harness = createControllerHarness({
		onFetch: async (record) => {
			if (record.url === '/api/merch/quote') {
				if (failNextQuote) {
					failNextQuote = false;
					return new Response(
						JSON.stringify({
							ok: false,
							code: 'service_unavailable',
							retryable: true,
							error: 'Printful request timed out. Please retry.'
						}),
						{ status: 503, headers: { 'Content-Type': 'application/json' } }
					);
				}
				const donationCents = Math.round(Number(record.body?.donationAmount || 0) * 100);
				return new Response(
					JSON.stringify({
						ok: true,
						quote: makeQuotePayload({
							donationCents,
							totalCents: 5149 + donationCents
						})
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/create-payment-intent') {
				if (failNextCreateIntent) {
					failNextCreateIntent = false;
					const abortErr = new Error('The operation was aborted.');
					abortErr.name = 'AbortError';
					throw abortErr;
				}
				return new Response(
					JSON.stringify({
						ok: true,
						paymentIntentId: 'pi_recovered',
						clientSecret: 'csecret_recovered',
						amountCents: 5149,
						currency: 'usd',
						publishableKey: 'pub-test-placeholder',
						connectedAccountId: 'acct_connected_123',
						returnUrl: 'https://3fp.org/merch/confirmation?token=mgt_mock'
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (record.url === '/api/merch/update-payment-intent') {
				if (failNextUpdateIntent) {
					failNextUpdateIntent = false;
					return new Response(
						JSON.stringify({
							ok: false,
							code: 'service_unavailable',
							retryable: true,
							error: 'Stripe payment update timed out.'
						}),
						{ status: 503, headers: { 'Content-Type': 'application/json' } }
					);
				}
				return new Response(JSON.stringify({ ok: true, amountCents: 6149, currency: 'usd' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			throw new Error(`Unexpected ${record.url}`);
		}
	});

	// Initial quote fails with 503 timeout -> retryShippingRates recovers
	await harness.controller.refreshQuote();
	assert.equal(harness.getState().quote, null);
	assert.equal(harness.getState().quoteError, 'Printful request timed out. Please retry.');
	assert.equal(harness.controller.isDetailsComplete(), false);

	assert.equal(await harness.controller.retryShippingRates(), true);
	assert.equal(harness.getState().quoteError, '');
	assert.equal(harness.getState().quote.totalCents, 5149);
	assert.equal(harness.controller.isDetailsComplete(), true);

	// Initial Continue to payment times out -> latches paymentSetupError with 0 background retries
	assert.equal(await harness.controller.startCheckout(), false);
	assert.equal(harness.getState().paymentFormReady, false);
	assert.equal(harness.getState().paymentSetupError, 'Request timed out. Please try again.');
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(
		harness.requests.filter((req) => req.url === '/api/merch/create-payment-intent').length,
		1
	);

	// Manual Retry payment setup recovers and mounts PaymentElement
	assert.equal(await harness.controller.startCheckout(), true);
	assert.equal(harness.getState().paymentFormReady, true);
	assert.equal(harness.getState().paymentSetupError, '');
	assert.equal(harness.getMountedCount(), 1);

	// Post-setup edit + first Pay submit hits 503 update timeout -> second Pay submit recovers and confirms
	harness.input.donationAmount = 10;
	await harness.controller.refreshQuote();
	assert.equal(await harness.controller.startCheckout(), false);
	assert.equal(harness.confirmPaymentCalls.length, 0);
	assert.equal(harness.getState().preparedSignature, '');
	assert.equal(harness.getState().submitError, 'Stripe payment update timed out.');

	assert.equal(await harness.controller.startCheckout(), true);
	assert.equal(harness.confirmPaymentCalls.length, 1);
});

const { GET: getLocationRegion } = await import('../../routes/api/location/region/+server.js');

test('/api/location/region resolves edge headers, falls back safely on direct/proxied IP lookups, and enforces per-IP rate limits', async () => {
	// 1. Proxied Cloudflare/Vercel region headers resolve immediately without upstream IP lookup
	let ipLookupCount = 0;
	/**
	 * @param {{
	 *   headers?: Record<string, string>;
	 *   getClientAddress?: () => string;
	 *   fetchImpl?: (url: any) => Promise<Response>;
	 * }} [opts]
	 * @returns {any}
	 */
	const makeRegionEvent = ({ headers = {}, getClientAddress, fetchImpl } = {}) => ({
		request: new Request('https://3fp.org/api/location/region', { headers }),
		fetch:
			fetchImpl ||
			(async () => {
				ipLookupCount += 1;
				return new Response(JSON.stringify({ country_code: 'US', region_code: 'WA' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}),
		getClientAddress: getClientAddress || (() => '198.51.100.70')
	});

	const cfRes = await getLocationRegion(
		makeRegionEvent({
			headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'or' },
			getClientAddress: () => '198.51.100.71'
		})
	);
	assert.equal(cfRes.status, 200);
	assert.deepEqual(await cfRes.json(), { stateCode: 'OR', source: 'request_header' });
	assert.equal(ipLookupCount, 0);

	// Non-US edge country header skips US state header match and falls back cleanly
	const nonUsRes = await getLocationRegion(
		makeRegionEvent({
			headers: { 'cf-ipcountry': 'CA', 'cf-region-code': 'ON' },
			getClientAddress: () => '198.51.100.72',
			fetchImpl: async () =>
				new Response(JSON.stringify({ country_code: 'CA', region_code: 'ON' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
		})
	);
	assert.equal(nonUsRes.status, 200);
	assert.deepEqual(await nonUsRes.json(), { stateCode: null, source: null });

	// 2. Direct IP lookup passes resolved client IP and degrades safely when getClientAddress throws
	/** @type {string[]} */
	const lookedUpUrls = [];
	const ipFallbackRes = await getLocationRegion(
		makeRegionEvent({
			getClientAddress: () => '198.51.100.73',
			fetchImpl: async (url) => {
				lookedUpUrls.push(String(url));
				return new Response(JSON.stringify({ country_code: 'US', region_code: 'AZ' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		})
	);
	assert.equal(ipFallbackRes.status, 200);
	assert.deepEqual(await ipFallbackRes.json(), { stateCode: 'AZ', source: 'ip_lookup' });
	assert.deepEqual(lookedUpUrls, ['https://ipapi.co/198.51.100.73/json/']);

	const throwingAddressRes = await getLocationRegion(
		makeRegionEvent({
			getClientAddress: () => {
				throw new Error('Address header absent on direct loopback probe');
			},
			fetchImpl: async () => new Response('upstream unavailable', { status: 503 })
		})
	);
	assert.equal(throwingAddressRes.status, 200);
	assert.deepEqual(await throwingAddressRes.json(), { stateCode: null, source: null });

	// 3. Enforces 30 requests / 10m per client IP while keeping other client IPs unaffected
	for (let i = 0; i < 30; i += 1) {
		const okRes = await getLocationRegion(
			makeRegionEvent({
				headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'OR' },
				getClientAddress: () => '198.51.100.74'
			})
		);
		assert.equal(okRes.status, 200);
	}
	const rateLimitedRes = await getLocationRegion(
		makeRegionEvent({
			headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'OR' },
			getClientAddress: () => '198.51.100.74'
		})
	);
	assert.equal(rateLimitedRes.status, 429);
	assert.equal(rateLimitedRes.headers.get('cache-control'), 'no-store');
	assert.ok(Number(rateLimitedRes.headers.get('retry-after')) >= 1);

	const otherIpRes = await getLocationRegion(
		makeRegionEvent({
			headers: { 'cf-ipcountry': 'US', 'cf-region-code': 'WA' },
			getClientAddress: () => '198.51.100.75'
		})
	);
	assert.equal(otherIpRes.status, 200);
	assert.deepEqual(await otherIpRes.json(), { stateCode: 'WA', source: 'request_header' });
});

const { forwardedAddress } = await import('@sveltejs/adapter-server/runtime');
const { handle: serverHandle } = await import('../../hooks.server.js');
const { GET: getHealth } = await import('../../routes/api/health/+server.js');

test('hooks.server.js + /api/health and /api/merch/create-payment-intent honor trusted ingress hop/IP extraction without breaking local health probes', async () => {
	mockSupabaseClient = createMerchSupabaseMock();
	mockStripeClient = createMockStripe();
	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url.endsWith('/v2/shipping-rates')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'STANDARD',
							name: 'Flat Rate (Standard)',
							rate: '5.99',
							currency: 'USD'
						}
					]
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		throw new Error(`Unexpected upstream URL: ${url}`);
	};

	// 1. Local http://127.0.0.1:3000/api/health probe WITHOUT X-Forwarded-For succeeds through hooks.server.js even when getClientAddress throws (ADDRESS_HEADER=x-forwarded-for, XFF_DEPTH=2)
	const localHealthUrl = new URL('http://127.0.0.1:3000/api/health');
	const localHealthEvent = /** @type {any} */ ({
		request: new Request(localHealthUrl.href),
		url: localHealthUrl,
		locals: {},
		route: { id: '/api/health' },
		cookies: { get: () => undefined },
		getClientAddress: () =>
			forwardedAddress({
				header: 'x-forwarded-for',
				value: undefined,
				depth: 2,
				envPrefix: ''
			})
	});
	assert.throws(() => localHealthEvent.getClientAddress());
	const localHealthRes = await serverHandle({
		event: localHealthEvent,
		resolve: async (ev) => getHealth(/** @type {any} */ (ev))
	});
	assert.equal(localHealthRes.status, 200);
	assert.equal(localHealthRes.headers.get('cache-control'), 'no-store');
	assert.equal((await localHealthRes.json()).ok, true);

	// 2. Public https://3fp.org/api/health behind Cloudflare -> Caddy succeeds with single permissions-policy and HSTS
	const publicHealthUrl = new URL('https://3fp.org/api/health');
	const publicHealthRes = await serverHandle({
		event: /** @type {any} */ ({
			request: new Request(publicHealthUrl.href, {
				headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.80, 172.18.0.5' }
			}),
			url: publicHealthUrl,
			locals: {},
			route: { id: '/api/health' },
			cookies: { get: () => undefined },
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: '203.0.113.99, 198.51.100.80, 172.18.0.5',
					depth: 2,
					envPrefix: ''
				})
		}),
		resolve: async (ev) => getHealth(/** @type {any} */ (ev))
	});
	assert.equal(publicHealthRes.status, 200);
	assert.ok(publicHealthRes.headers.get('strict-transport-security'));
	assert.ok(publicHealthRes.headers.get('permissions-policy'));

	// 3. /api/merch/create-payment-intent behind Cloudflare + Caddy (XFF_DEPTH=2) isolates per-visitor 12-req buckets and ignores spoofed leftmost XFF entries
	const hopQuoteRes = await postQuote(
		makeEvent(
			'/api/merch/quote',
			{
				storeSlug: 'main',
				items: [{ variantId: 'var-jersey-m', quantity: 1 }],
				printfulShippingOptionId: 'STANDARD',
				shippingAddress: {
					line1: '123 Main St',
					city: 'Portland',
					state: 'OR',
					postalCode: '97201',
					country: 'US'
				}
			},
			'198.51.100.80'
		)
	);
	assert.equal(hopQuoteRes.status, 200);
	const { quote: hopQuote } = await hopQuoteRes.json();

	let hopAttemptSeq = 1;
	/** @param {string} xffChain */
	const makeProxiedMerchEvent = (xffChain) => {
		const reqUrl = new URL('https://3fp.org/api/merch/create-payment-intent');
		const attemptKey = `attempt_hop_${hopAttemptSeq++}`;
		return /** @type {any} */ ({
			request: new Request(reqUrl.href, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-forwarded-for': xffChain
				},
				body: JSON.stringify({
					storeSlug: 'main',
					checkoutAttemptKey: attemptKey,
					items: [{ variantId: 'var-jersey-m', quantity: 1 }],
					printfulShippingOptionId: 'STANDARD',
					quoteToken: hopQuote.quoteToken,
					expectedQuoteVersion: hopQuote.quoteVersion,
					expectedTotalCents: hopQuote.totalCents,
					expectedCurrency: hopQuote.currency,
					customer: { name: 'Hop Tester', email: 'hop@example.com' },
					shippingAddress: {
						line1: '123 Main St',
						city: 'Portland',
						state: 'OR',
						postalCode: '97201',
						country: 'US'
					}
				})
			}),
			url: reqUrl,
			cookies: { get: () => undefined },
			getClientAddress: () =>
				forwardedAddress({
					header: 'x-forwarded-for',
					value: xffChain,
					depth: 2,
					envPrefix: ''
				})
		});
	};

	for (let i = 0; i < 12; i += 1) {
		const res = await postCreatePaymentIntent(
			makeProxiedMerchEvent(`203.0.113.${i + 1}, 198.51.100.81, 172.18.0.5`)
		);
		assert.equal(res.status, 200);
	}
	const visitor81Limited = await postCreatePaymentIntent(
		makeProxiedMerchEvent('203.0.113.250, 198.51.100.81, 172.18.0.5')
	);
	assert.equal(visitor81Limited.status, 429);

	const visitor82Allowed = await postCreatePaymentIntent(
		makeProxiedMerchEvent('198.51.100.82, 172.18.0.5')
	);
	assert.equal(visitor82Allowed.status, 200);

	// 4. Real HTTP socket server exercises direct (socket remoteAddress) vs proxied (XFF_DEPTH=1 & XFF_DEPTH=2) across /api/health and /api/location/region
	const httpMod = await import('node:http');
	/** @type {'direct' | 'xff_1' | 'xff_2'} */
	let ingressMode = 'direct';
	/** @type {string[]} */
	const regionIpLookups = [];

	const liveIngressServer = httpMod.createServer(async (req, res) => {
		const isHttpsProxy = Boolean(req.headers['x-forwarded-proto'] === 'https');
		const origin = isHttpsProxy ? 'https://3fp.org' : 'http://127.0.0.1:3000';
		const reqUrl = new URL(req.url || '/', origin);
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (Array.isArray(v)) headers.set(k, v.join(', '));
			else if (typeof v === 'string') headers.set(k, v);
		}
		const event = /** @type {any} */ ({
			request: new Request(reqUrl.href, { method: req.method || 'GET', headers }),
			url: reqUrl,
			locals: {},
			route: { id: reqUrl.pathname },
			cookies: { get: () => undefined },
			fetch: async (/** @type {any} */ lookupUrl) => {
				regionIpLookups.push(String(lookupUrl));
				return new Response(JSON.stringify({ country_code: 'US', region_code: 'CO' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			},
			getClientAddress: () => {
				if (ingressMode === 'direct') {
					return req.socket.remoteAddress || '127.0.0.1';
				}
				return forwardedAddress({
					header: 'x-forwarded-for',
					value:
						typeof req.headers['x-forwarded-for'] === 'string'
							? req.headers['x-forwarded-for']
							: undefined,
					depth: ingressMode === 'xff_1' ? 1 : 2,
					envPrefix: ''
				});
			}
		});

		const webRes = await serverHandle({
			event,
			resolve: async (ev) => {
				if (reqUrl.pathname === '/api/health') return getHealth(/** @type {any} */ (ev));
				if (reqUrl.pathname === '/api/location/region') {
					return getLocationRegion(/** @type {any} */ (ev));
				}
				return new Response('Not found', { status: 404 });
			}
		});

		/** @type {Record<string, string>} */
		const outHeaders = {};
		webRes.headers.forEach((value, key) => {
			outHeaders[key] = value;
		});
		res.writeHead(webRes.status, outHeaders);
		res.end(await webRes.text());
	});

	await new Promise((resolveListen) =>
		liveIngressServer.listen(0, '127.0.0.1', () => resolveListen(null))
	);
	const livePort = /** @type {import('node:net').AddressInfo} */ (liveIngressServer.address()).port;
	const liveBase = `http://127.0.0.1:${livePort}`;

	try {
		// Direct mode: ignores spoofed X-Forwarded-For and enforces 30-req region limit on direct socket IP
		ingressMode = 'direct';
		const directHealth = await originalFetch(`${liveBase}/api/health`);
		assert.equal(directHealth.status, 200);
		assert.equal((await directHealth.json()).ok, true);

		for (let i = 0; i < 30; i += 1) {
			const res = await originalFetch(`${liveBase}/api/location/region`, {
				headers: {
					'x-forwarded-for': `203.0.113.${i + 1}`,
					'cf-ipcountry': 'US',
					'cf-region-code': 'OR'
				}
			});
			assert.equal(res.status, 200);
		}
		const directSocketLimited = await originalFetch(`${liveBase}/api/location/region`, {
			headers: {
				'x-forwarded-for': '203.0.113.250',
				'cf-ipcountry': 'US',
				'cf-region-code': 'OR'
			}
		});
		assert.equal(directSocketLimited.status, 429);

		// Proxied XFF_DEPTH=1: extracts rightmost hop and resolves IP lookup when edge region headers are absent
		ingressMode = 'xff_1';
		regionIpLookups.length = 0;
		const xff1Region = await originalFetch(`${liveBase}/api/location/region`, {
			headers: {
				'x-forwarded-for': '203.0.113.77, 198.51.100.91',
				'x-forwarded-proto': 'https'
			}
		});
		assert.equal(xff1Region.status, 200);
		assert.deepEqual(await xff1Region.json(), { stateCode: 'CO', source: 'ip_lookup' });
		assert.deepEqual(regionIpLookups, ['https://ipapi.co/198.51.100.91/json/']);

		// Proxied XFF_DEPTH=2 (Cloudflare -> Caddy -> web): unproxied loopback /api/health & proxied /api/health both return 200
		ingressMode = 'xff_2';
		const loopbackHealthUnderProxy = await originalFetch(`${liveBase}/api/health`);
		assert.equal(loopbackHealthUnderProxy.status, 200);
		assert.equal((await loopbackHealthUnderProxy.json()).ok, true);

		const proxiedHealth = await originalFetch(`${liveBase}/api/health`, {
			headers: {
				'x-forwarded-for': '203.0.113.9, 198.51.100.92, 172.18.0.5',
				'x-forwarded-proto': 'https'
			}
		});
		assert.equal(proxiedHealth.status, 200);
		assert.ok(proxiedHealth.headers.get('strict-transport-security'));
		assert.ok(proxiedHealth.headers.get('permissions-policy'));

		// Under-hop / unproxied /api/location/region degrades gracefully (200) instead of throwing 500
		const underHopRegion = await originalFetch(`${liveBase}/api/location/region`, {
			headers: {
				'x-forwarded-for': '127.0.0.1',
				'cf-ipcountry': 'US',
				'cf-region-code': 'WA'
			}
		});
		assert.equal(underHopRegion.status, 200);
		assert.deepEqual(await underHopRegion.json(), { stateCode: 'WA', source: 'request_header' });
	} finally {
		await new Promise((resolveClose) => liveIngressServer.close(() => resolveClose(null)));
	}
});
