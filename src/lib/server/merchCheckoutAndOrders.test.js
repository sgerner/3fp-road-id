import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

/** @type {any} */
globalThis.__merchTestHarness = {
	serviceSupabase: null,
	requestSupabase: null,
	sessionUser: null,
	accessToken: null,
	sentEmails: [],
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
					'export const STRIPE_CONNECT_STATE_SECRET = "connect-state-secret-placeholder";',
					'export const PRINTFUL_CLIENT_ID = "printful-client-id";',
					'export const PRINTFUL_CLIENT_SECRET = "printful-client-secret";',
					'export const PRINTFUL_OAUTH_STATE_SECRET = "printful-oauth-state-secret";',
					'export const PRINTFUL_OAUTH_SCOPE = "";'
				].join(' ')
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
				url: 'data:text/javascript,export const sendServerEmail = async (payload) => { globalThis.__merchTestHarness.sentEmails.push(payload); return { ok: true }; };'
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

const { readResponseBuffer } = await import('./security.js');
const {
	DEFAULT_PRINTFUL_OAUTH_SCOPES,
	buildPrintfulAuthorizeUrl,
	printfulFetchV2,
	refreshPrintfulAccessToken
} = await import('./printful.js');
const { summarizeMerchOrderStatus } = await import('../merch/status.js');
const {
	calculateMerchQuote,
	createMerchGuestOrderToken,
	finalizeMerchOrderByPaymentIntentId,
	getMerchAdminDashboard,
	getPublicMerchCatalog,
	isValidUsPostalCode,
	listMerchOrdersForUser,
	lookupGuestMerchOrder,
	sanitizeGuestMerchOrder,
	validateUsShippingAddress,
	verifyMerchGuestOrderToken
} = await import('./merch.js');
const { POST: quoteEndpointPost } = await import('../../routes/api/merch/quote/+server.js');
const { load: loadCheckoutPage } = await import('../../routes/merch/checkout/+page.server.js');
const { load: loadConfirmationPage } =
	await import('../../routes/merch/confirmation/+page.server.js');
const { load: loadOrdersPage, actions: ordersActions } =
	await import('../../routes/merch/orders/+page.server.js');

/**
 * Builds an in-memory PostgREST-like mock Supabase client for merch tables.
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
					(entry, idx) => ({
						id: entry.id || `${table}-${currentRows.length + idx + 1}`,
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
				/** @type {any[]} */
				const upserted = [];
				for (const entry of items) {
					const existingIdx = nextRows.findIndex(
						(row) =>
							(entry.id && row.id === entry.id) ||
							(entry.store_id &&
								entry.partner_provider &&
								!entry.order_item_id &&
								row.store_id === entry.store_id &&
								row.partner_provider === entry.partner_provider) ||
							(entry.order_item_id &&
								row.order_item_id === entry.order_item_id &&
								row.partner_provider === entry.partner_provider)
					);
					if (existingIdx >= 0) {
						nextRows[existingIdx] = { ...nextRows[existingIdx], ...structuredClone(entry) };
						upserted.push(nextRows[existingIdx]);
					} else {
						const created = {
							id: entry.id || `${table}-${nextRows.length + 1}`,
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
			/**
			 * @param {any} payload
			 */
			insert(payload) {
				mode = 'insert';
				mutationPayload = payload;
				return builder;
			},
			/**
			 * @param {any} payload
			 */
			upsert(payload) {
				mode = 'upsert';
				mutationPayload = payload;
				return builder;
			},
			/**
			 * @param {any} payload
			 */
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
			/**
			 * @param {string} expr
			 */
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
			/**
			 * @param {number} count
			 */
			limit(count) {
				limitCount = count;
				return builder;
			},
			async maybeSingle() {
				const result = execute();
				const rows = Array.isArray(result.data) ? result.data : [];
				return { data: rows[0] ?? null, error: result.error };
			},
			async single() {
				const result = execute();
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

	return {
		tables,
		/**
		 * @param {string} table
		 */
		from(table) {
			return createBuilder(table);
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
		profiles: [{ user_id: 'admin-1', email: 'admin@3fp.org', admin: true }]
	};
}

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

test('1-digit ZIP makes zero Printful calls while 5-digit US ZIP retries after token refresh or returns fallback shipping without HTTP 502', async () => {
	const mockDb = createMockMerchSupabase(createFixtureTables());
	globalThis.__merchTestHarness.serviceSupabase = mockDb;

	const originalFetch = globalThis.fetch;
	/** @type {string[]} */
	const printfulCalls = [];
	try {
		globalThis.fetch = async (input) => {
			printfulCalls.push(String(input));
			throw new Error('Printful must not be called for partial ZIP codes');
		};

		// 1-digit ZIP via POST /api/merch/quote -> zero Printful calls, HTTP 200 JSON with totals intact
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
				donationAmount: 10
			})
		});
		const partialResponse = await quoteEndpointPost(partialZipEvent);
		assert.equal(partialResponse.status, 200);
		const partialBody = await partialResponse.json();
		assert.equal(partialBody.ok, true);
		assert.equal(printfulCalls.length, 0);
		assert.equal(partialBody.quote.shippingAddressReady, false);
		assert.equal(partialBody.quote.subtotalCents, 6400);
		assert.equal(partialBody.quote.taxCents, 320);
		assert.equal(partialBody.quote.donationCents, 1000);
		assert.equal(partialBody.quote.totalCents, 7720);

		// Invalid state or partial ZIP validation helpers
		assert.equal(isValidUsPostalCode('9'), false);
		assert.equal(isValidUsPostalCode('97201'), true);
		assert.equal(isValidUsPostalCode('97201-1234'), true);
		assert.equal(
			validateUsShippingAddress({
				line1: '123 Main St',
				city: 'Portland',
				state: 'ZZ',
				postal_code: '97201',
				country: 'US'
			}),
			false
		);

		// 5-digit US ZIP when Printful returns 401 once, refreshes token, and succeeds on retry
		printfulCalls.length = 0;
		let rateAttempt = 0;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			printfulCalls.push(url);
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
			const authHeader = new Headers(init?.headers).get('Authorization');
			assert.equal(authHeader, 'Bearer pf-access-refreshed');
			return new Response(
				JSON.stringify({
					data: [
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
			assert.equal(refreshedQuote.quote.shippingAddressReady, true);
			assert.equal(refreshedQuote.quote.printful.usingFallbackRates, false);
			assert.equal(refreshedQuote.quote.printfulShippingFeeCents, 650);
			assert.equal(refreshedQuote.quote.rateWarning, null);
		}
		assert.equal(rateAttempt, 2);

		// 5-digit US ZIP when Printful fails with 500/403 -> returns HTTP 200 with structured US fallback rate (never 502)
		globalThis.fetch = async () =>
			new Response(JSON.stringify({ detail: 'Upstream Printful carrier outage' }), {
				status: 500,
				headers: { 'content-type': 'application/json' }
			});

		const fallbackEvent = buildRequestEvent('203.0.113.11', 'https://3fp.org/api/merch/quote', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				storeSlug: 'main',
				items: [{ variantId: 'var-jersey-m', quantity: 2 }],
				shippingAddress: {
					line1: '123 Main St',
					city: 'Portland',
					state: 'OR',
					postalCode: '97201',
					country: 'US'
				},
				donationAmount: 5
			})
		});
		const fallbackResponse = await quoteEndpointPost(fallbackEvent);
		assert.equal(fallbackResponse.status, 200);
		const fallbackPayload = await fallbackResponse.json();
		assert.equal(fallbackPayload.ok, true);
		assert.equal(fallbackPayload.quote.printful.usingFallbackRates, true);
		assert.equal(fallbackPayload.quote.printful.selectedOption.id, 'STANDARD');
		assert.equal(fallbackPayload.quote.printful.selectedOption.isFallback, true);
		assert.equal(fallbackPayload.quote.printfulShippingFeeCents, 799);
		assert.match(
			fallbackPayload.quote.rateWarning,
			/Live carrier rates are temporarily unavailable/
		);
		assert.equal(fallbackPayload.quote.subtotalCents, 6400);
		assert.equal(fallbackPayload.quote.taxCents, 320);
		assert.equal(fallbackPayload.quote.donationCents, 500);
		assert.equal(fallbackPayload.quote.totalCents, 8019);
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

test('HMAC guest tokens, PII sanitization, receipt email links, confirmation, and guest order lookup rate limiting work end-to-end', async () => {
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
			fulfillment_status: 'not_started',
			stripe_connected_account_id: 'acct_main_connected',
			stripe_payment_intent_id: 'intent_guest_100',
			printful_shipping_option_id: 'STANDARD',
			printful_shipping_snapshot: {
				id: 'STANDARD',
				name: 'Standard US Shipping (Estimated)',
				amountCents: 599,
				isFallback: true
			},
			printful_shipping_fee_cents: 599,
			shipping_breakdown: {
				printful: {
					optionId: 'STANDARD',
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
					currency: 'usd',
					latest_charge: 'ch_guest_100',
					metadata: {
						order_id: 'order-guest-1',
						order_number: '3FP-GUEST-100'
					}
				};
			}
		}
	};

	// Token signing, tampering, and expiry checks
	const validToken = createMerchGuestOrderToken({
		orderNumber: '3FP-GUEST-100',
		email: 'guest@example.com',
		now: 1_700_000_000_000,
		ttlMs: 3_600_000
	});
	const verified = verifyMerchGuestOrderToken(validToken, { now: 1_700_000_100_000 });
	assert.equal(verified?.orderNumber, '3FP-GUEST-100');
	assert.equal(verified?.email, 'guest@example.com');
	assert.equal(
		verifyMerchGuestOrderToken(`${validToken}tampered`, { now: 1_700_000_100_000 }),
		null
	);
	assert.equal(verifyMerchGuestOrderToken(validToken, { now: 1_700_004_000_000 }), null);

	// Sanitization omits street, postal code, phone, email, and notes
	const sanitized = sanitizeGuestMerchOrder(tables.merch_orders[0], tables.merch_order_items);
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

	// Finalizing payment omits fallback shipping code in Printful order payload & emails signed status link
	const originalFetch = globalThis.fetch;
	/** @type {any} */
	let capturedPrintfulOrderBody = null;
	try {
		globalThis.fetch = async (input, init) => {
			const url = String(input);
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

		const finalized = await finalizeMerchOrderByPaymentIntentId(
			'intent_guest_100',
			globalThis.fetch
		);
		assert.equal(finalized.ok, true);
		assert.equal(finalized.paid, true);
		assert.equal('shipping' in capturedPrintfulOrderBody, false);
		assert.ok(globalThis.__merchTestHarness.sentEmails.length >= 1);
		const customerReceipt = globalThis.__merchTestHarness.sentEmails.find(
			/** @param {any} msg */ (msg) => msg.to === 'guest@example.com'
		);
		assert.ok(customerReceipt);
		assert.match(customerReceipt.html, /\/merch\/orders\?token=/);
		assert.match(customerReceipt.text, /\/merch\/orders\?token=/);
	} finally {
		globalThis.fetch = originalFetch;
	}

	// Confirmation page load works for guests via token without signing in and strips PII
	const freshToken = createMerchGuestOrderToken({
		orderNumber: '3FP-GUEST-100',
		email: 'guest@example.com'
	});
	const confirmationEvent = buildRequestEvent(
		'203.0.113.50',
		`https://3fp.org/merch/confirmation?token=${encodeURIComponent(freshToken)}`
	);
	const confirmationData = await loadConfirmationPage(confirmationEvent);
	assert.equal(confirmationEvent._headersOut['cache-control'], 'private, no-store');
	assert.equal(confirmationEvent._headersOut['referrer-policy'], 'no-referrer');
	assert.equal(confirmationData.ok, true);
	assert.equal(confirmationData.paid, true);
	assert.match(String(confirmationData.orderStatusHref), /^\/merch\/orders\?token=/);
	assert.doesNotMatch(JSON.stringify(confirmationData), /742 Evergreen Terrace|503 555 0199/);

	// Guest order history page load with signed token works without account sign-in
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

	// Lookup omits unpaid drafts for manual lookup
	const unpaidLookup = await lookupGuestMerchOrder({
		orderNumber: '3FP-DOES-NOT-EXIST',
		email: 'guest@example.com'
	});
	assert.equal(unpaidLookup.ok, false);

	// Rate limiting blocks excessive guest order lookups from the same IP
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

	// Checkout server load exposes publishableKey and connectedAccountId for deferred Elements
	const checkoutEvent = buildRequestEvent('203.0.113.60', 'https://3fp.org/merch/checkout');
	const checkoutData = await loadCheckoutPage(checkoutEvent);
	assert.equal(checkoutData.canCheckout, true);
	assert.equal(checkoutData.publishableKey, 'pub-placeholder');
	assert.equal(checkoutData.connectedAccountId, 'acct_main_connected');
});

test('merch storefront, layout, checkout, confirmation, and orders templates enforce deferred Elements and UI guardrails', () => {
	const checkoutSource = fs.readFileSync(
		new URL('../../routes/merch/checkout/+page.svelte', import.meta.url),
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

	// Deferred Stripe Elements with 0px square borders & background sync
	assert.match(checkoutSource, /createElementsAmountSync/);
	assert.match(checkoutSource, /mode:\s*'payment'/);
	assert.match(checkoutSource, /borderRadius:\s*'0px'/);
	assert.doesNotMatch(
		checkoutSource,
		/import\s*\{\s*loadStripe\s*\}\s*from\s*'@stripe\/stripe-js'/
	);
	assert.match(checkoutSource, /await\s+import\('@stripe\/stripe-js'\)/);

	// Card validation via elements.submit() runs BEFORE creating or updating an order / PaymentIntent
	const ensureSyncIdx = checkoutSource.indexOf('elementsAmountSync.ensureSynced(');
	const elementsSubmitIdx = checkoutSource.indexOf('await elements.submit()');
	const createIntentCallIdx = checkoutSource.indexOf('await createPaymentIntentForSubmission()');
	assert.ok(ensureSyncIdx > 0, 'expected elementsAmountSync.ensureSynced call');
	assert.ok(elementsSubmitIdx > ensureSyncIdx, 'expected elements.submit() after ensureSynced');
	assert.ok(
		createIntentCallIdx > elementsSubmitIdx,
		'expected createPaymentIntentForSubmission() only after elements.submit() succeeds'
	);

	// Order Notes preserved, rate warning shows Retry live rates, quote not cleared to null on error
	assert.match(checkoutSource, /id="notes"/);
	assert.match(checkoutSource, /Retry live rates/);
	assert.doesNotMatch(checkoutSource, /catch[\s\S]{0,160}quote\s*=\s*null/);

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
