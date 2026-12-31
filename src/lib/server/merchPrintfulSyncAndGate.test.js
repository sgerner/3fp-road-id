import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';

/** @type {any} */
let mockSupabaseClient = null;
/** @type {any} */
let mockStripeClient = null;
/** @type {any[]} */
let sentEmails = [];
/** @type {any} */
let mockMainManagerAuth = { ok: true, userId: 'admin-user-1' };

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
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export function createServiceSupabaseClient() { return globalThis.__testPfGateSupabase?.(); }',
					'export function createRequestSupabaseClient() { return globalThis.__testPfGateSupabase?.(); }'
				].join(' ')
			};
		}
		if (specifier === '#lib/server/stripe' || specifier === '#lib/server/stripe.js') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export function getStripeClient() { return globalThis.__testPfGateStripe?.(); }',
					'export function getStripePublishableKey() { return "pub-test-placeholder"; }',
					'export function resolveStripePublishableKey() { return "pub-test-placeholder"; }',
					'export function resolvePublicBaseUrl() { return "https://3fp.org"; }'
				].join(' ')
			};
		}
		if (specifier === '#lib/server/session' || specifier === '#lib/server/session.js') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export async function resolveVerifiedSession() { return { accessToken: null, user: null }; }'
			};
		}
		if (specifier === '#lib/server/email' || specifier === '#lib/server/email.js') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export async function sendServerEmail(payload, opts) { return globalThis.__testPfGateSendEmail(payload, opts); }'
			};
		}
		if (specifier === '#lib/server/donations' || specifier === '#lib/server/donations.js') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export async function requireMainDonationManager() { return globalThis.__testPfGateMainManagerAuth(); }',
					'export async function requireGroupDonationManager() { return { ok: false }; }'
				].join(' ')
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

/** @type {any} */ (globalThis).__testPfGateSupabase = () => mockSupabaseClient;
/** @type {any} */ (globalThis).__testPfGateStripe = () => mockStripeClient;
/** @type {any} */ (globalThis).__testPfGateSendEmail = async (payload, opts) => {
	sentEmails.push({ payload, opts });
	return { ok: true, messageId: `msg-${sentEmails.length}` };
};
/** @type {any} */ (globalThis).__testPfGateMainManagerAuth = () => mockMainManagerAuth;

const { createPrintfulStateToken } = await import('./printful.js');
const { calculateMerchQuote, getMerchAdminDashboard, getPublicMerchCatalog } =
	await import('./merch.js');
const { POST: postCronSyncPrintful } =
	await import('../../routes/api/cron/merch-sync-printful/+server.js');
const { POST: postQuote } = await import('../../routes/api/merch/quote/+server.js');
const { POST: postCreatePaymentIntent } =
	await import('../../routes/api/merch/create-payment-intent/+server.js');
const { POST: postCreateCheckoutSession } =
	await import('../../routes/api/merch/create-checkout-session/+server.js');
const { GET: getPrintfulCallback } =
	await import('../../routes/api/merch/partners/printful/callback/+server.js');
const { createMerchCheckoutController } = await import('../merch/checkoutController.js');

const EXPECTED_PAUSED_CHECKOUT_MESSAGE =
	'Apparel print fulfillment is temporarily paused while our team reconnects our print partner. Your cart and address are saved on this device.';

const originalFetch = globalThis.fetch;

/**
 * @param {Record<string, any[]>} [initialTables]
 */
function createSupabaseMock(initialTables = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {
		profiles: [
			{ user_id: 'admin-user-1', email: 'admin@3fp.org', admin: true },
			{ user_id: 'admin-user-2', email: 'ops@3fp.org', admin: true },
			{ user_id: 'member-user-1', email: 'rider@3fp.org', admin: false }
		],
		merch_stores: [
			{
				id: 'store-main',
				slug: 'main',
				name: '3 Feet Please Merch',
				recipient_type: 'main',
				printful_store_id: 15281123,
				printful_sync_enabled: true,
				printful_last_synced_at: '2026-09-01T00:00:00.000Z',
				printful_last_sync_error: null
			}
		],
		merch_products: [
			{
				id: 'prod-tee',
				store_id: 'store-main',
				name: 'Give Me Four Tee',
				slug: 'give-me-four-tee-401',
				description: 'High-contrast street safety tee.',
				image_url: 'https://files.cdn.printful.com/stale-preview.png',
				status: 'active',
				default_partner: 'printful',
				source_of_truth: 'printful',
				external_provider: 'printful',
				external_product_id: '401',
				external_store_id: 15281123,
				metadata: {
					printful_images: ['https://files.cdn.printful.com/stale-preview.png']
				}
			},
			{
				id: 'prod-sticker',
				store_id: 'store-main',
				name: '3FP Reflective Sticker Pack',
				slug: '3fp-sticker-pack',
				description: 'In-house reflective vinyl stickers.',
				image_url: 'https://3fp.org/stickers.png',
				status: 'active',
				default_partner: 'manual',
				source_of_truth: 'local',
				external_provider: null,
				external_product_id: null,
				metadata: {}
			}
		],
		merch_product_variants: [
			{
				id: 'var-tee-xs',
				product_id: 'prod-tee',
				name: 'Give Me Four Tee / XS',
				sku: '3FP-TEE-XS',
				option_values: { size: 'XS' },
				partner_provider: 'printful',
				partner_variant_ref: JSON.stringify({
					product_id: '401',
					variant_id: '9001',
					catalog_variant_id: '4012'
				}),
				catalog_variant_id: 4012,
				external_variant_id: '9001',
				price_cents: 1550,
				cost_cents: 1125,
				is_active: true,
				sort_order: 1
			},
			{
				id: 'var-sticker-std',
				product_id: 'prod-sticker',
				name: 'Pack of 5',
				sku: '3FP-STK-5',
				option_values: {},
				partner_provider: 'manual',
				partner_variant_ref: null,
				price_cents: 800,
				is_active: true,
				sort_order: 1
			}
		],
		merch_partner_accounts: [
			{
				id: 'acct-pf-1',
				store_id: 'store-main',
				partner_provider: 'printful',
				access_token: 'valid-access-token',
				refresh_token: 'valid-refresh-token',
				access_token_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
				refresh_token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
				connected_at: '2026-09-01T00:00:00.000Z',
				disconnected_at: null,
				last_refreshed_at: '2026-09-01T00:00:00.000Z',
				last_error: null,
				metadata: {
					store_slug: 'main',
					recipient_type: 'main'
				}
			}
		],
		merch_tax_settings: [],
		merch_fulfillment_methods: [
			{
				id: 'method-manual-flat',
				store_id: 'store-main',
				name: 'USPS First Class Mail',
				method_type: 'shipping',
				base_fee_cents: 400,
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

	const cronSecrets = new Map([['merch_sync_printful', 'cron-secret-merch-sync-123']]);
	let idSeq = 1;

	return {
		tables,
		cronSecrets,
		async rpc(fnName, args = {}) {
			if (fnName === 'verify_internal_cron_secret') {
				const expected = cronSecrets.get(String(args.secret_name || ''));
				return {
					data: Boolean(expected && expected === String(args.provided_secret || '')),
					error: null
				};
			}
			return {
				data: null,
				error: { code: 'PGRST202', message: `Could not find function ${fnName}` }
			};
		},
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
					if (filter.type === 'not' && filter.operator === 'is') {
						return (row?.[filter.column] ?? null) !== filter.value;
					}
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
					tables[table] = rows.filter((row) => !matchesFilters(row));
					return { data: [], error: null };
				}
				return { data: [], error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				insert(payload) {
					action = 'insert';
					writePayload = payload;
					return builder;
				},
				update(payload) {
					action = 'update';
					writePayload = payload;
					return builder;
				},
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
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				neq(column, value) {
					filters.push({ type: 'neq', column, value });
					return builder;
				},
				in(column, values) {
					filters.push({ type: 'in', column, values });
					return builder;
				},
				is(column, value) {
					filters.push({ type: 'is', column, value });
					return builder;
				},
				not(column, operator, value) {
					filters.push({ type: 'not', column, operator, value });
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				range() {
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
				then(onFulfilled, onRejected) {
					return Promise.resolve(execute()).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

/**
 * @param {string} pathname
 * @param {any} body
 * @param {string} [ip]
 * @param {Record<string, string>} [extraHeaders]
 */
function makeJsonEvent(pathname, body, ip = '203.0.113.55', extraHeaders = {}) {
	return /** @type {any} */ ({
		request: new Request(`https://3fp.org${pathname}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...extraHeaders
			},
			body: body === undefined ? '' : JSON.stringify(body)
		}),
		fetch: globalThis.fetch,
		getClientAddress: () => ip,
		locals: {},
		cookies: { get: () => undefined, set: () => {}, delete: () => {} },
		url: new URL(`https://3fp.org${pathname}`)
	});
}

beforeEach(() => {
	mockSupabaseClient = createSupabaseMock();
	mockStripeClient = null;
	sentEmails = [];
	mockMainManagerAuth = { ok: true, userId: 'admin-user-1' };
	globalThis.fetch = originalFetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

test('/api/cron/merch-sync-printful rejects unauthorized requests with 401 and rotates tokens + refreshes variants/previews when authorized', async () => {
	let printfulCalls = 0;
	globalThis.fetch = async (input, init) => {
		printfulCalls += 1;
		const url = String(input);
		if (url.endsWith('/oauth/token')) {
			const params = new URLSearchParams(String(init?.body || ''));
			assert.equal(params.get('grant_type'), 'refresh_token');
			assert.equal(params.get('refresh_token'), 'valid-refresh-token');
			return new Response(
				JSON.stringify({
					access_token: 'rotated-access-token-99',
					refresh_token: 'rotated-refresh-token-99',
					token_type: 'Bearer',
					expires_at: Math.floor((Date.now() + 3600 * 1000) / 1000),
					refresh_token_expires_at: Math.floor((Date.now() + 90 * 24 * 3600 * 1000) / 1000)
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.includes('/v2/sync-products') && !url.includes('/sync-variants')) {
			assert.equal(
				new Headers(init?.headers).get('authorization'),
				'Bearer rotated-access-token-99'
			);
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 401,
							name: 'Give Me Four Tee',
							thumbnail_url: 'https://files.cdn.printful.com/fresh-hourly-preview.png'
						}
					],
					paging: { total: 1, offset: 0, limit: 25 }
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.includes('/v2/sync-products/401/sync-variants') || url.includes('/sync-variants')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 9001,
							name: 'Give Me Four Tee / XS',
							sku: '3FP-TEE-XS',
							retail_price: '16.50',
							catalog_variant_id: 4012,
							preview_url: 'https://files.cdn.printful.com/fresh-variant-preview.png',
							options: [{ id: 'size', value: 'XS' }]
						}
					],
					paging: { total: 1, offset: 0, limit: 50 }
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		throw new Error(`Unexpected fetch URL in cron test: ${url}`);
	};

	// 1. Missing secret -> 401
	const missingSecretRes = await postCronSyncPrintful(
		makeJsonEvent('/api/cron/merch-sync-printful', { trigger: 'cron' })
	);
	assert.equal(missingSecretRes.status, 401);
	assert.equal(printfulCalls, 0);

	// 2. Wrong secret -> 401
	const wrongSecretRes = await postCronSyncPrintful(
		makeJsonEvent('/api/cron/merch-sync-printful', { trigger: 'cron' }, '203.0.113.55', {
			'x-cron-secret': 'wrong-secret'
		})
	);
	assert.equal(wrongSecretRes.status, 401);
	assert.equal(printfulCalls, 0);

	// 3. Valid x-cron-secret -> 200, rotates tokens even when cached access_token wasn't expired, and updates variants + preview URLs
	const validRes = await postCronSyncPrintful(
		makeJsonEvent('/api/cron/merch-sync-printful', { trigger: 'cron' }, '203.0.113.55', {
			'x-cron-secret': 'cron-secret-merch-sync-123'
		})
	);
	assert.equal(validRes.status, 200);
	const validBody = await validRes.json();
	assert.equal(validBody.ok, true);
	assert.equal(validBody.syncedCount, 1);
	assert.equal(validBody.failedCount, 0);
	assert.equal(validBody.results[0].tokensRotated, true);
	assert.equal(validBody.results[0].variantCount, 1);

	const updatedAccount = mockSupabaseClient.tables.merch_partner_accounts[0];
	assert.equal(updatedAccount.access_token, 'rotated-access-token-99');
	assert.equal(updatedAccount.refresh_token, 'rotated-refresh-token-99');
	assert.equal(updatedAccount.last_error, null);

	const updatedProduct = mockSupabaseClient.tables.merch_products.find(
		(row) => row.id === 'prod-tee'
	);
	assert.equal(updatedProduct.image_url, 'https://files.cdn.printful.com/fresh-hourly-preview.png');
	assert.deepEqual(updatedProduct.metadata.printful_images, [
		'https://files.cdn.printful.com/fresh-hourly-preview.png',
		'https://files.cdn.printful.com/fresh-variant-preview.png'
	]);

	const updatedVariant = mockSupabaseClient.tables.merch_product_variants.find(
		(row) => row.external_variant_id === '9001'
	);
	assert.equal(updatedVariant.price_cents, 1650);
	assert.equal(sentEmails.length, 0);
});

test('SQL migration points merch-sync-printful-hourly to self-hosted /api/cron/merch-sync-printful with merch_sync_printful secret', () => {
	const migrationPath =
		'supabase/migrations/20261205080000_point_printful_sync_cron_to_app_route.sql';
	assert.equal(fs.existsSync(migrationPath), true);
	const sql = fs.readFileSync(migrationPath, 'utf8');
	assert.match(sql, /merch-sync-printful-hourly/);
	assert.match(sql, /17 \* \* \* \*/);
	assert.match(sql, /\/api\/cron\/merch-sync-printful/);
	assert.match(sql, /private\.app_settings\s+where\s+key\s*=\s*'site_origin'/i);
	assert.match(sql, /private\.cron_secrets\s+where\s+name\s*=\s*'merch_sync_printful'/i);
	assert.doesNotMatch(sql, /functions\/v1\/merch-sync-printful/);
});

test('expired Printful refresh token marks catalog unavailable, returns sanitized non-retryable 503 quote, deduplicates admin alert email, keeps manual variants purchasable, and blocks Printful payment creation', async () => {
	// Expire access token so token refresh runs and Printful rejects the expired 90-day refresh token
	mockSupabaseClient.tables.merch_partner_accounts[0].access_token_expires_at = new Date(
		Date.now() - 60_000
	).toISOString();

	globalThis.fetch = async (input) => {
		const url = String(input);
		if (url.endsWith('/oauth/token')) {
			return new Response(
				JSON.stringify({
					error: 'invalid_grant',
					error_description: 'Refresh token is not valid.'
				}),
				{ status: 400, headers: { 'Content-Type': 'application/json' } }
			);
		}
		throw new Error(`Unexpected Printful request when token is expired: ${url}`);
	};

	// Before first refresh failure, cached catalog check sees future refresh_token_expires_at -> true
	const initialCatalog = await getPublicMerchCatalog('main');
	assert.equal(initialCatalog.printfulFulfillmentAvailable, true);
	assert.equal('printfulAccount' in initialCatalog, false);
	assert.equal(JSON.stringify(initialCatalog).includes('valid-refresh-token'), false);

	// 1. Shopper requests a Printful quote -> HTTP 503, retryable: false, sanitized copy without OAuth terms
	const quotePayload = {
		storeSlug: 'main',
		items: [{ variantId: 'var-tee-xs', quantity: 1 }],
		shippingAddress: {
			line1: '123 NW Everett St',
			city: 'Portland',
			state: 'OR',
			postalCode: '97201',
			country: 'US'
		}
	};
	const quoteRes = await postQuote(makeJsonEvent('/api/merch/quote', quotePayload, '203.0.113.90'));
	assert.equal(quoteRes.status, 503);
	const quoteBody = await quoteRes.json();
	assert.equal(quoteBody.ok, false);
	assert.equal(quoteBody.retryable, false);
	assert.equal(quoteBody.error, EXPECTED_PAUSED_CHECKOUT_MESSAGE);
	assert.doesNotMatch(
		quoteBody.error,
		/oauth|refresh[_\s-]*token|access[_\s-]*token|invalid_grant|bearer/i
	);
	assert.equal(quoteBody.quote, null);

	// 2. Exactly one deduplicated alert email sent to store admins
	assert.equal(sentEmails.length, 1);
	assert.deepEqual(sentEmails[0].payload.to, ['admin@3fp.org', 'ops@3fp.org']);
	assert.match(sentEmails[0].payload.subject, /Reconnect Printful/i);
	assert.match(sentEmails[0].payload.text, /\/merch\/manage\?tab=settings&section=printful/);

	// 3. Repeated quote failures AND cron sync failures do NOT send duplicate admin alert emails
	const secondQuoteRes = await postQuote(
		makeJsonEvent('/api/merch/quote', quotePayload, '203.0.113.91')
	);
	assert.equal(secondQuoteRes.status, 503);
	const secondQuoteBody = await secondQuoteRes.json();
	assert.equal(secondQuoteBody.retryable, false);

	const cronRes = await postCronSyncPrintful(
		makeJsonEvent('/api/cron/merch-sync-printful', { trigger: 'cron' }, '203.0.113.92', {
			'x-cron-secret': 'cron-secret-merch-sync-123'
		})
	);
	assert.equal(cronRes.status, 502);
	const cronBody = await cronRes.json();
	assert.equal(cronBody.results[0].authReconnectRequired, true);
	assert.equal(sentEmails.length, 1);

	// 4. getPublicMerchCatalog now reports printfulFulfillmentAvailable: false while keeping canCheckout: true
	const pausedCatalog = await getPublicMerchCatalog('main');
	assert.equal(pausedCatalog.printfulFulfillmentAvailable, false);
	assert.equal(pausedCatalog.canCheckout, true);
	assert.equal(JSON.stringify(pausedCatalog).includes('refresh_token'), false);

	// 5. Payment Intent and Hosted Checkout Session reject Printful orders without charging or substituting fallback shipping
	let stripeCalled = false;
	mockStripeClient = {
		paymentIntents: {
			async create() {
				stripeCalled = true;
				throw new Error('Should not create PaymentIntent when Printful is unavailable');
			}
		},
		checkout: {
			sessions: {
				async create() {
					stripeCalled = true;
					throw new Error('Should not create Checkout Session when Printful is unavailable');
				}
			}
		}
	};
	const checkoutAttemptPayload = {
		...quotePayload,
		checkoutAttemptKey: 'attempt_paused_printful_01',
		customer: { name: 'Jane Smith', email: 'jane@example.com' }
	};
	const piRes = await postCreatePaymentIntent(
		makeJsonEvent('/api/merch/create-payment-intent', checkoutAttemptPayload, '203.0.113.93')
	);
	assert.equal(piRes.status, 503);
	const piBody = await piRes.json();
	assert.equal(piBody.retryable, false);
	assert.doesNotMatch(piBody.error, /oauth|refresh[_\s-]*token|invalid_grant/i);

	const csRes = await postCreateCheckoutSession(
		makeJsonEvent('/api/merch/create-checkout-session', checkoutAttemptPayload, '203.0.113.94')
	);
	assert.equal(csRes.status, 503);
	assert.equal(stripeCalled, false);

	// 6. Manual variants remain completely purchasable during a Printful pause
	const manualQuote = await calculateMerchQuote({
		storeId: 'store-main',
		items: [{ variantId: 'var-sticker-std', quantity: 2 }],
		manualFulfillmentMethodId: 'method-manual-flat',
		shippingAddress: quotePayload.shippingAddress,
		donationCents: 0
	});
	assert.equal(manualQuote.ok, true);
	assert.equal(manualQuote.quote.subtotalCents, 1600);
	assert.equal(manualQuote.quote.manualShippingFeeCents, 400);
	assert.equal(manualQuote.quote.totalCents, 2000);
});

test('Printful 502 and carrier timeouts keep retryable: true, while Printful OAuth reconnection clears errors, syncs previews immediately, and restores live US shipping quotes', async () => {
	// 1. Put store into expired Printful auth state with stale preview URL
	mockSupabaseClient.tables.merch_partner_accounts[0] = {
		...mockSupabaseClient.tables.merch_partner_accounts[0],
		access_token: 'expired-access',
		refresh_token: 'expired-refresh',
		access_token_expires_at: new Date(Date.now() - 3600_000).toISOString(),
		refresh_token_expires_at: new Date(Date.now() - 3600_000).toISOString(),
		last_error: 'Refresh token is not valid.',
		metadata: {
			store_slug: 'main',
			recipient_type: 'main',
			auth_reconnect_required: true,
			auth_alert_sent_at: '2026-12-01T00:00:00.000Z'
		}
	};
	mockSupabaseClient.tables.merch_stores[0].printful_last_sync_error =
		'Refresh token is not valid.';

	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (url.endsWith('/oauth/token')) {
			const params = new URLSearchParams(String(init?.body || ''));
			if (params.get('grant_type') === 'authorization_code') {
				assert.equal(params.get('code'), 'fresh-oauth-code-777');
				return new Response(
					JSON.stringify({
						access_token: 'reconnected-access-token',
						refresh_token: 'reconnected-refresh-token',
						token_type: 'Bearer',
						expires_at: Math.floor((Date.now() + 3600 * 1000) / 1000),
						refresh_token_expires_at: Math.floor((Date.now() + 90 * 24 * 3600 * 1000) / 1000)
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({ error: 'Refresh token is not valid.' }), {
				status: 400,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		if (url.endsWith('/v2/stores')) {
			return new Response(
				JSON.stringify({
					data: [{ id: 15281123, name: '3 Feet Please Printful', is_default: true }]
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.includes('/v2/sync-products') && !url.includes('/sync-variants')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 401,
							name: 'Give Me Four Tee',
							thumbnail_url: 'https://files.cdn.printful.com/reconnected-fresh-preview.png'
						}
					],
					paging: { total: 1, offset: 0, limit: 25 }
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.includes('/sync-variants')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 9001,
							name: 'Give Me Four Tee / XS',
							sku: '3FP-TEE-XS',
							retail_price: '15.50',
							catalog_variant_id: 4012,
							preview_url: 'https://files.cdn.printful.com/reconnected-variant-preview.png',
							options: [{ id: 'size', value: 'XS' }]
						}
					],
					paging: { total: 1, offset: 0, limit: 50 }
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		if (url.includes('/v2/shipping-rates')) {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'STANDARD',
							name: 'Standard US Shipping',
							rate: '5.49',
							currency: 'USD',
							min_delivery_days: 4,
							max_delivery_days: 7
						}
					]
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
		throw new Error(`Unexpected URL: ${url}`);
	};

	// Before reconnect, admin dashboard flags printfulReconnectRequired: true
	const brokenDashboard = await getMerchAdminDashboard('main');
	assert.equal(brokenDashboard.printfulReconnectRequired, true);

	// 2. Administrator completes Printful OAuth callback
	const stateToken = createPrintfulStateToken({ type: 'main', userId: 'admin-user-1' });
	const callbackUrl = new URL('https://3fp.org/api/merch/partners/printful/callback');
	callbackUrl.searchParams.set('code', 'fresh-oauth-code-777');
	callbackUrl.searchParams.set('state', stateToken);
	callbackUrl.searchParams.set('success', '1');

	await assert.rejects(
		async () => {
			await getPrintfulCallback(
				/** @type {any} */ ({
					url: callbackUrl,
					cookies: {}
				})
			);
		},
		/** @param {any} redirectSignal */
		(redirectSignal) => {
			assert.equal(redirectSignal?.status, 303);
			assert.equal(redirectSignal?.location, '/merch/manage?printful=connected');
			return true;
		}
	);

	// 3. Reconnection cleared last_error, printful_last_sync_error, and alert dedupe metadata, and refreshed preview URLs
	const reconnectedAccount = mockSupabaseClient.tables.merch_partner_accounts[0];
	assert.equal(reconnectedAccount.last_error, null);
	assert.equal(reconnectedAccount.metadata.auth_reconnect_required, undefined);
	assert.equal(reconnectedAccount.metadata.auth_alert_sent_at, undefined);
	assert.equal(mockSupabaseClient.tables.merch_stores[0].printful_last_sync_error, null);

	const refreshedTee = mockSupabaseClient.tables.merch_products.find(
		(row) => row.id === 'prod-tee'
	);
	assert.equal(
		refreshedTee.image_url,
		'https://files.cdn.printful.com/reconnected-fresh-preview.png'
	);

	const restoredCatalog = await getPublicMerchCatalog('main');
	assert.equal(restoredCatalog.printfulFulfillmentAvailable, true);

	const healthyDashboard = await getMerchAdminDashboard('main');
	assert.equal(healthyDashboard.printfulReconnectRequired, false);

	// 4. Live US shipping quotes immediately succeed
	const address = {
		line1: '123 NW Everett St',
		city: 'Portland',
		state: 'OR',
		postalCode: '97201',
		country: 'US'
	};
	const liveQuoteRes = await postQuote(
		makeJsonEvent(
			'/api/merch/quote',
			{
				storeSlug: 'main',
				items: [{ variantId: 'var-tee-xs', quantity: 1 }],
				shippingAddress: address
			},
			'203.0.113.95'
		)
	);
	assert.equal(liveQuoteRes.status, 200);
	const liveQuoteBody = await liveQuoteRes.json();
	assert.equal(liveQuoteBody.ok, true);
	assert.equal(liveQuoteBody.quote.printfulShippingFeeCents, 549);

	// 5. While OAuth is valid, an upstream Printful 502 returns HTTP 503 with retryable: true
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ error: { message: 'Upstream gateway error' } }), {
			status: 502,
			headers: { 'Content-Type': 'application/json' }
		});
	const gateway502Res = await postQuote(
		makeJsonEvent(
			'/api/merch/quote',
			{
				storeSlug: 'main',
				items: [{ variantId: 'var-tee-xs', quantity: 1 }],
				shippingAddress: address
			},
			'203.0.113.96'
		)
	);
	assert.equal(gateway502Res.status, 503);
	const gateway502Body = await gateway502Res.json();
	assert.equal(gateway502Body.retryable, true);
});

test('checkoutController tracks quoteRetryable across non-retryable and retryable quote errors and keeps manual items valid during Printful pause', async () => {
	// 1. validateForm blocks Printful items when printfulFulfillmentAvailable === false, but permits manual items
	const pausedPrintfulInput = {
		canCheckout: true,
		printfulFulfillmentAvailable: false,
		cartItems: [{ variantId: 'var-tee-xs', partnerProvider: 'printful', quantity: 1 }],
		customerEmail: 'jane@example.com',
		printfulShippingOptionId: 'STANDARD',
		line1: '123 NW Everett St',
		city: 'Portland',
		stateRegion: 'OR',
		stateInputValue: 'OR',
		postalCode: '97201'
	};

	const activeManualInput = {
		canCheckout: true,
		printfulFulfillmentAvailable: false,
		cartItems: [{ variantId: 'var-sticker-std', partnerProvider: 'manual', quantity: 2 }],
		manualMethods: [{ id: 'method-manual-flat', requires_address: true }],
		manualFulfillmentMethodId: 'method-manual-flat',
		customerEmail: 'jane@example.com',
		line1: '123 NW Everett St',
		city: 'Portland',
		stateRegion: 'OR',
		stateInputValue: 'OR',
		postalCode: '97201'
	};
	/** @type {Record<string, any>} */
	let validationInput = pausedPrintfulInput;
	const validationController = createMerchCheckoutController({
		getInput: () => validationInput,
		getPaymentElementHost: () => null
	});
	try {
		assert.equal(validationController.validateForm(), EXPECTED_PAUSED_CHECKOUT_MESSAGE);
		validationInput = activeManualInput;
		assert.equal(validationController.validateForm(), '');
	} finally {
		validationController.destroy();
	}

	// 2. Controller quoteRetryable transitions: false on non-retryable 503 -> true on retryable 503 -> true on 200
	/** @type {any} */
	let latestState = null;
	let quoteMode = 'auth_paused';
	const controller = createMerchCheckoutController({
		getInput: () => ({
			canCheckout: true,
			printfulFulfillmentAvailable: true,
			cartItems: [{ variantId: 'var-tee-xs', partnerProvider: 'printful', quantity: 1 }],
			customerEmail: 'jane@example.com',
			line1: '123 NW Everett St',
			city: 'Portland',
			stateRegion: 'OR',
			stateInputValue: 'OR',
			postalCode: '97201',
			country: 'US'
		}),
		getPaymentElementHost: () => null,
		onStateChange: (next) => {
			latestState = next;
		},
		fetchImpl: async () => {
			if (quoteMode === 'auth_paused') {
				return new Response(
					JSON.stringify({
						ok: false,
						code: 'printful_unavailable',
						retryable: false,
						error: EXPECTED_PAUSED_CHECKOUT_MESSAGE
					}),
					{ status: 503, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (quoteMode === 'carrier_timeout') {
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
			return new Response(
				JSON.stringify({
					ok: true,
					quote: {
						subtotalCents: 1550,
						printfulShippingFeeCents: 549,
						manualShippingFeeCents: 0,
						taxCents: 0,
						donationCents: 0,
						totalCents: 2099,
						currency: 'usd',
						shippingAddressReady: true,
						printful: {
							present: true,
							addressReady: true,
							selectedOption: { id: 'STANDARD', name: 'Standard Shipping', amountCents: 549 },
							options: [{ id: 'STANDARD', name: 'Standard Shipping', amountCents: 549 }]
						}
					}
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		}
	});

	await controller.refreshQuote();
	assert.equal(latestState.quoteError, EXPECTED_PAUSED_CHECKOUT_MESSAGE);
	assert.equal(latestState.quoteRetryable, false);

	quoteMode = 'carrier_timeout';
	await controller.retryShippingRates();
	assert.equal(latestState.quoteError, 'Printful request timed out. Please retry.');
	assert.equal(latestState.quoteRetryable, true);

	quoteMode = 'ok';
	await controller.retryShippingRates();
	assert.equal(latestState.quoteError, '');
	assert.equal(latestState.quoteRetryable, true);
	assert.equal(latestState.quote.totalCents, 2099);
	controller.destroy();
});

/** @param {any} t */
async function launchChromium(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-software-rasterizer',
		'--disable-dev-shm-usage'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available');
			return null;
		}
		return await chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

test('browser UI: /merch, /merch/checkout, and /merch/manage gate Printful pauses cleanly, hide Retry shipping rates when retryable is false, keep Retry shipping rates when retryable is true, preserve cart storage, and show admin reconnect banner', async (t) => {
	const browser = await launchChromium(t);
	if (!browser) return;

	const rootDir = path.resolve(import.meta.dirname, '../../..');
	const viteCacheDir = fs.mkdtempSync(path.join(tmpdir(), 'merch-pf-gate-ui-'));
	const server = http.createServer();

	let quoteResponsePayload = {
		status: 503,
		body: {
			ok: false,
			code: 'printful_unavailable',
			retryable: false,
			error: EXPECTED_PAUSED_CHECKOUT_MESSAGE
		}
	};

	const vite = await createViteServer({
		root: rootDir,
		cacheDir: viteCacheDir,
		publicDir: path.resolve(rootDir, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(rootDir, 'src/lib'),
				'$app/forms': 'virtual:app-forms',
				'$app/navigation': 'virtual:app-navigation'
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/merch/+page.svelte',
				'src/routes/merch/checkout/+page.svelte',
				'src/routes/merch/manage/+page.svelte'
			],
			include: ['svelte', '@skeletonlabs/skeleton-svelte'],
			exclude: ['@stripe/stripe-js']
		},
		plugins: [
			{
				name: 'merch-pf-gate-virtual-entries',
				resolveId(id) {
					if (
						id === 'virtual:app-forms' ||
						id === 'virtual:app-navigation' ||
						id === 'virtual:mount-merch' ||
						id === 'virtual:mount-checkout' ||
						id === 'virtual:mount-manage'
					) {
						return `\0${id}`;
					}
					return null;
				},
				load(id) {
					if (id === '\0virtual:app-forms') {
						return `export function enhance() { return { destroy() {} }; }`;
					}
					if (id === '\0virtual:app-navigation') {
						return `
							export async function goto() {}
							export function afterNavigate() {}
							export function beforeNavigate() {}
							export function onNavigate() {}
							export function replaceState() {}
							export function pushState() {}
							export async function invalidate() {}
							export async function invalidateAll() {}
							export async function refreshAll() {}
						`;
					}
					if (id === '\0virtual:mount-merch') {
						return `
							import { mount } from 'svelte';
							import '/src/app.css';
							import MerchPage from '/src/routes/merch/+page.svelte';
							mount(MerchPage, { target: document.getElementById('app'), props: { data: window.__PAGE_DATA } });
							window.__PAGE_MOUNTED = true;
						`;
					}
					if (id === '\0virtual:mount-checkout') {
						return `
							import { mount } from 'svelte';
							import '/src/app.css';
							import CheckoutPage from '/src/routes/merch/checkout/+page.svelte';
							mount(CheckoutPage, { target: document.getElementById('app'), props: { data: window.__PAGE_DATA } });
							window.__PAGE_MOUNTED = true;
						`;
					}
					if (id === '\0virtual:mount-manage') {
						return `
							import { mount } from 'svelte';
							import '/src/app.css';
							import ManagePage from '/src/routes/merch/manage/+page.svelte';
							mount(ManagePage, { target: document.getElementById('app'), props: { data: window.__PAGE_DATA, form: null } });
							window.__PAGE_MOUNTED = true;
						`;
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: {
			middlewareMode: true,
			hmr: { server },
			watch: null
		}
	});

	/** @type {Record<string, any>} */
	let currentPageData = {};

	server.on('request', async (req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (req.method === 'POST' && url.pathname === '/api/merch/quote') {
			res.statusCode = quoteResponsePayload.status;
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(quoteResponsePayload.body));
			return;
		}
		if (
			req.method === 'GET' &&
			(url.pathname === '/merch' ||
				url.pathname === '/merch/checkout' ||
				url.pathname === '/merch/manage')
		) {
			const virtualId =
				url.pathname === '/merch'
					? 'virtual:mount-merch'
					: url.pathname === '/merch/checkout'
						? 'virtual:mount-checkout'
						: 'virtual:mount-manage';
			const dataJson = JSON.stringify(currentPageData).replace(/</g, '\\u003c');
			const rawHtml = `<!doctype html><html lang="en" data-theme="3fp"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body class="bg-surface-950 text-surface-50"><div id="app"></div><script>window.__PAGE_DATA = ${dataJson};</script><script type="module" src="/@id/__x00__${virtualId}"></script></body></html>`;
			const html = await vite.transformIndexHtml(url.pathname, rawHtml);
			res.statusCode = 200;
			res.setHeader('content-type', 'text/html; charset=utf-8');
			res.end(html);
			return;
		}
		vite.middlewares(req, res, () => {
			res.statusCode = 404;
			res.end('Not found');
		});
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(null)));
	const addressInfo = /** @type {import('node:net').AddressInfo} */ (server.address());
	const baseUrl = `http://127.0.0.1:${addressInfo.port}`;

	t.after(async () => {
		await browser.close().catch(() => {});
		await vite.close().catch(() => {});
		await new Promise((resolve) => server.close(() => resolve(undefined)));
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	});

	const saveScreenshots = process.env.SAVE_VERIFICATION_SCREENSHOTS === '1';
	const context = await browser.newContext({ viewport: { width: 1440, height: 1024 } });
	await context.addInitScript(() => {
		window.localStorage.setItem(
			'3fp_merch_cart_main',
			JSON.stringify([
				{
					variantId: 'var-tee-xs',
					productName: 'Give Me Four Tee',
					productImageUrl: '',
					variantName: 'Give Me Four Tee / XS',
					optionValues: { size: 'XS' },
					partnerProvider: 'printful',
					priceCents: 1550,
					quantity: 1
				}
			])
		);
	});

	async function openMountedPage(pathname) {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const page = await context.newPage();
			let saw504 = false;
			page.on('response', (res) => {
				if (res.status() === 504) saw504 = true;
			});
			try {
				await page.goto(`${baseUrl}${pathname}`, { waitUntil: 'domcontentloaded' });
				if (saw504) {
					await vite.waitForRequestsIdle?.().catch(() => {});
					await page.close().catch(() => {});
					continue;
				}
				await page.waitForFunction(() => /** @type {any} */ (window).__PAGE_MOUNTED === true, {
					timeout: 20_000
				});
				return page;
			} catch (err) {
				await page.close().catch(() => {});
				if (attempt === 2) throw err;
			}
		}
		throw new Error(`Unable to mount ${pathname}`);
	}

	// 1. /merch/checkout when Printful refresh token expired (retryable: false)
	currentPageData = {
		canCheckout: true,
		printfulFulfillmentAvailable: true,
		canceled: false,
		loadError: '',
		user: null,
		fulfillmentMethods: []
	};
	const checkoutPausedPage = await openMountedPage('/merch/checkout');
	await checkoutPausedPage.waitForSelector('#customer_email', { timeout: 15_000 });
	await checkoutPausedPage.fill('#customer_name', 'Jane Smith');
	await checkoutPausedPage.fill('#customer_email', 'jane@example.com');
	await checkoutPausedPage.fill('#line1', '123 NW Everett St');
	await checkoutPausedPage.fill('#city', 'Portland');
	await checkoutPausedPage.fill('#state', 'Oregon');
	await checkoutPausedPage.locator('#state').dispatchEvent('blur');
	await checkoutPausedPage.fill('#postal', '97201');
	await checkoutPausedPage.locator('#postal').dispatchEvent('blur');

	await checkoutPausedPage
		.locator('#checkout-summary')
		.getByText(/Apparel checkout temporarily paused/i)
		.waitFor({ state: 'visible', timeout: 10_000 });

	if (saveScreenshots) {
		await checkoutPausedPage.screenshot({
			path: '/tmp/checkout-printful-paused.png',
			fullPage: true
		});
	}

	// Verify Retry shipping rates is hidden, Continue to payment is disabled, return links exist, cart is preserved, and zero OAuth text leaks
	assert.equal(
		await checkoutPausedPage.getByRole('button', { name: /Retry shipping rates/i }).count(),
		0
	);
	assert.equal(
		await checkoutPausedPage.getByRole('button', { name: /Continue to payment/i }).isDisabled(),
		true
	);
	assert.equal(
		await checkoutPausedPage
			.locator('#checkout-summary a[href="/merch"]')
			.filter({ hasText: /Browse the shop/i })
			.isVisible(),
		true
	);
	assert.equal(
		await checkoutPausedPage
			.locator('#checkout-summary a[href="/donate"]')
			.filter({ hasText: /Donate to street safety/i })
			.isVisible(),
		true
	);
	const bodyTextPaused = await checkoutPausedPage.locator('body').innerText();
	assert.doesNotMatch(bodyTextPaused, /oauth|refresh[_\s-]*token|invalid_grant/i);

	const storedCartDuringPause = await checkoutPausedPage.evaluate(() =>
		JSON.parse(window.localStorage.getItem('3fp_merch_cart_main') || '[]')
	);
	assert.equal(storedCartDuringPause.length, 1);
	assert.equal(storedCartDuringPause[0].variantId, 'var-tee-xs');
	await checkoutPausedPage.close();

	// 2. /merch/checkout when Printful has a transient carrier timeout (retryable: true) keeps Retry shipping rates active
	quoteResponsePayload = {
		status: 503,
		body: {
			ok: false,
			code: 'service_unavailable',
			retryable: true,
			error: 'Live Printful shipping rates are temporarily unavailable. Please retry in a moment.'
		}
	};
	const checkoutRetryPage = await openMountedPage('/merch/checkout');
	await checkoutRetryPage.waitForSelector('#customer_email', { timeout: 15_000 });
	await checkoutRetryPage.fill('#customer_name', 'Jane Smith');
	await checkoutRetryPage.fill('#customer_email', 'jane@example.com');
	await checkoutRetryPage.fill('#line1', '123 NW Everett St');
	await checkoutRetryPage.fill('#city', 'Portland');
	await checkoutRetryPage.fill('#state', 'Oregon');
	await checkoutRetryPage.locator('#state').dispatchEvent('blur');
	await checkoutRetryPage.fill('#postal', '97201');
	await checkoutRetryPage.locator('#postal').dispatchEvent('blur');

	const retryBtn = checkoutRetryPage
		.locator('#checkout-summary')
		.getByRole('button', { name: /Retry shipping rates/i });
	await retryBtn.waitFor({ state: 'visible', timeout: 10_000 });
	assert.equal(await retryBtn.isEnabled(), true);
	if (saveScreenshots) {
		await checkoutRetryPage.screenshot({
			path: '/tmp/checkout-printful-retryable.png',
			fullPage: false
		});
	}
	await checkoutRetryPage.close();

	// 3. /merch storefront during Printful pause shows pause banner, links to /donate, and preserves cart
	currentPageData = {
		loadError: '',
		isAdmin: false,
		canCheckout: true,
		printfulFulfillmentAvailable: false,
		store: { id: 'store-main', slug: 'main', printful_store_id: 15281123 },
		taxSettings: { mode: 'none', flat_rate_bps: 0 },
		fulfillmentMethods: [{ id: 'method-manual-flat', name: 'USPS First Class Mail' }],
		products: [
			{
				id: 'prod-tee',
				name: 'Give Me Four Tee',
				description: 'High-contrast street safety tee.',
				default_partner: 'printful',
				images: [],
				variants: [
					{
						id: 'var-tee-xs',
						name: 'Give Me Four Tee / XS',
						partner_provider: 'printful',
						price_cents: 1550,
						option_values: { size: 'XS' }
					}
				]
			},
			{
				id: 'prod-sticker',
				name: '3FP Reflective Sticker Pack',
				description: 'In-house reflective vinyl stickers.',
				default_partner: 'manual',
				images: [],
				variants: [
					{
						id: 'var-sticker-std',
						name: 'Pack of 5',
						partner_provider: 'manual',
						price_cents: 800,
						option_values: {}
					}
				]
			}
		]
	};
	const merchPausedPage = await openMountedPage('/merch');
	await merchPausedPage
		.getByText(/Apparel print fulfillment temporarily paused/i)
		.waitFor({ state: 'visible', timeout: 10_000 });
	assert.equal(
		await merchPausedPage
			.locator('a[href="/donate"]')
			.filter({ hasText: /Donate to street safety/i })
			.first()
			.isVisible(),
		true
	);
	if (saveScreenshots) {
		await merchPausedPage.screenshot({
			path: '/tmp/merch-storefront-paused.png',
			fullPage: false
		});
	}
	await merchPausedPage.close();

	// 4. /merch/manage shows immediate Printful Reconnection Required banner and CTA link
	currentPageData = {
		store: {
			id: 'store-main',
			slug: 'main',
			name: '3 Feet Please Merch',
			printful_store_id: 15281123,
			printful_sync_enabled: true,
			printful_last_synced_at: '2026-09-01T00:00:00.000Z',
			printful_last_sync_error: 'Refresh token is not valid.'
		},
		taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
		fulfillmentMethods: [],
		products: [],
		orders: [],
		orderItemsByOrderId: {},
		printfulAccount: {
			id: 'acct-pf-1',
			connected_at: '2026-09-01T00:00:00.000Z',
			disconnected_at: null,
			last_refreshed_at: '2026-09-01T00:00:00.000Z',
			refresh_token_expires_at: '2026-11-30T00:00:00.000Z',
			last_error: 'Refresh token is not valid.'
		},
		printfulReconnectRequired: true,
		printfulStores: [],
		refundIdempotencyKeys: {},
		recoveredRefunds: {},
		tab: 'settings',
		section: 'printful',
		status: 'paid',
		updated: '',
		printfulStatus: '',
		printfulReason: ''
	};
	const managePage = await openMountedPage('/merch/manage');
	await managePage
		.getByText('Printful Reconnection Required')
		.first()
		.waitFor({ state: 'visible', timeout: 10_000 });
	assert.equal(
		await managePage
			.locator('a[href="/api/merch/partners/printful/start?recipient=main"]')
			.first()
			.isVisible(),
		true
	);
	if (saveScreenshots) {
		await managePage.screenshot({
			path: '/tmp/merch-manage-reconnect.png',
			fullPage: false
		});
	}
	await managePage.close();
	await context.close();
});
