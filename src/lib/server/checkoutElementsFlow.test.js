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
				url: 'data:text/javascript,export function createServiceSupabaseClient() { return globalThis.__testMerchElementsSupabase?.(); }'
			};
		}
		if (specifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url: [
					'data:text/javascript,',
					'export function getStripeClient() { return globalThis.__testMerchElementsStripe?.(); }',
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

/** @type {any} */ (globalThis).__testMerchElementsSupabase = () => mockSupabaseClient;
/** @type {any} */ (globalThis).__testMerchElementsStripe = () => mockStripeClient;

const { POST: postQuote } = await import('../../routes/api/merch/quote/+server.js');
const { POST: postCreatePaymentIntent } =
	await import('../../routes/api/merch/create-payment-intent/+server.js');
const { POST: postUpdatePaymentIntent } =
	await import('../../routes/api/merch/update-payment-intent/+server.js');
const { POST: postCreateCheckoutSession } =
	await import('../../routes/api/merch/create-checkout-session/+server.js');
const STALE_PREPARATION_MESSAGE =
	'Your checkout details changed while loading payment fields. Review your updated total and continue to payment.';
const STALE_SUBMISSION_MESSAGE =
	'Your checkout details changed while confirming payment. Review your updated total and submit again.';
const STALE_HOSTED_REDIRECT_MESSAGE =
	'Your checkout details changed before redirecting to Stripe Checkout. Review your updated total and try again.';

const originalFetch = globalThis.fetch;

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

function createMerchSupabaseMock() {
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
		merch_fulfillment_methods: [],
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
		merch_refunds: []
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
					tables[table] = rows.filter((row) => !matchesFilters(row));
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

beforeEach(() => {
	mockSupabaseClient = createMerchSupabaseMock();
	mockStripeClient = null;
	globalThis.fetch = originalFetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

/** @param {any} t */
async function launchChromiumForCheckout(t) {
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
			t.skip('No Chromium or Chrome executable available for Playwright checkout test');
			return null;
		}
		return await chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/**
 * @param {import('playwright').BrowserContext} context
 * @param {string} url
 * @param {import('vite').ViteDevServer} vite
 */
async function gotoCheckoutPage(context, url, vite) {
	/** @type {unknown} */
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		let sawOutdatedOptimizeDep = false;
		page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
		page.on('response', (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		});
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded' });
			if (sawOutdatedOptimizeDep) {
				await vite.waitForRequestsIdle?.().catch(() => {});
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(() => /** @type {any} */ (window).__CHECKOUT_MOUNTED === true, {
				timeout: 20_000
			});
			return { page, pageErrors };
		} catch (err) {
			lastError = err;
			await vite.waitForRequestsIdle?.().catch(() => {});
			await page.close().catch(() => {});
		}
	}
	throw lastError;
}

const INTEGRATED_STRIPE_JS_SOURCE = `
window.Stripe = function(publishableKey, options) {
	window.__stripeInitCalls = window.__stripeInitCalls || [];
	window.__stripeInitCalls.push({ publishableKey, options });
	return {
		_registerWrapper() {},
		elements(elOpts) {
			window.__lastStripeAppearance = elOpts && elOpts.appearance;
			return {
				create() {
					let mountedHost = null;
					return {
						mount(host) {
							mountedHost = host;
							window.__stripeMountCount = (window.__stripeMountCount || 0) + 1;
							if (host) {
								host.innerHTML = '<div data-testid="integrated-stripe-payment-element" style="padding:12px;border:2px solid #3f3f46;background:#09090b;color:#f8f5dd;">MOCK CARD ELEMENT</div>';
							}
						},
						destroy() {
							window.__stripeDestroyCount = (window.__stripeDestroyCount || 0) + 1;
							if (mountedHost) mountedHost.innerHTML = '';
						}
					};
				},
				async fetchUpdates() {
					window.__stripeFetchUpdatesCount = (window.__stripeFetchUpdatesCount || 0) + 1;
					if (typeof window.__onStripeFetchUpdates === 'function') {
						return await window.__onStripeFetchUpdates(window.__stripeFetchUpdatesCount);
					}
					return {};
				}
			};
		},
		async confirmPayment(params) {
			window.__stripeConfirmCalls = window.__stripeConfirmCalls || [];
			window.__stripeConfirmCalls.push({
				returnUrl: params && params.confirmParams && params.confirmParams.return_url
			});
			if (typeof window.__onStripeConfirmPayment === 'function') {
				return await window.__onStripeConfirmPayment(window.__stripeConfirmCalls.length);
			}
			return {};
		}
	};
};
window.Stripe.version = 'endive';
`;

test('integrated /merch/checkout Svelte + Stripe Elements flow handles edits across Stripe.js/intent/fetchUpdates, overlapping submits, hosted redirects, and provider timeout/401 retries', async (t) => {
	const browser = await launchChromiumForCheckout(t);
	if (!browser) return;

	const rootDir = path.resolve(import.meta.dirname, '../../..');
	const viteCacheDir = fs.mkdtempSync(path.join(tmpdir(), 'merch-checkout-e2e-'));
	const server = http.createServer();

	/** @type {Record<string, () => Promise<Response | null>>} */
	const routeHooks = {};
	/** @type {Array<{ pathname: string, body: any }>} */
	const apiCalls = [];
	/** @type {string[]} */
	const hostedRedirectUrls = [];
	/** @type {ReturnType<typeof createDeferred> | null} */
	let stripeScriptGate = null;
	let clientIpForServer = '198.51.100.120';

	const virtualEntryId = 'virtual:merch-checkout-harness';
	const checkoutDataJson = JSON.stringify({
		canCheckout: true,
		canceled: false,
		loadError: '',
		user: null,
		fulfillmentMethods: []
	}).replace(/</g, '\\u003c');

	const vite = await createViteServer({
		root: rootDir,
		cacheDir: viteCacheDir,
		publicDir: path.resolve(rootDir, 'static'),
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(rootDir, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: ['src/routes/merch/checkout/+page.svelte'],
			include: ['svelte', '@skeletonlabs/skeleton-svelte'],
			exclude: ['@stripe/stripe-js']
		},
		plugins: [
			{
				name: 'merch-checkout-virtual-entry',
				resolveId(id) {
					if (id === virtualEntryId) return `\0${virtualEntryId}`;
					return null;
				},
				load(id) {
					if (id === `\0${virtualEntryId}`) {
						return `
							import { mount } from 'svelte';
							import '/src/app.css';
							import CheckoutPage from '/src/routes/merch/checkout/+page.svelte';
							mount(CheckoutPage, {
								target: document.getElementById('app'),
								props: { data: window.__CHECKOUT_DATA }
							});
							window.__CHECKOUT_MOUNTED = true;
						`;
					}
					return null;
				},
				transform(code, id) {
					if (id.includes('@stripe/stripe-js')) {
						return code
							.replace(
								"var ORIGIN = 'https://js.stripe.com';",
								"var ORIGIN = window.location.origin + '/__test/stripe-cdn';"
							)
							.replaceAll(
								'https:\\/\\/js\\.stripe\\.com',
								'https?:\\/\\/[^/]+\\/__test\\/stripe-cdn'
							);
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	/** @type {Record<string, (event: any) => Response | Promise<Response>>} */
	const apiHandlers = {
		'/api/merch/quote': postQuote,
		'/api/merch/create-payment-intent': postCreatePaymentIntent,
		'/api/merch/update-payment-intent': postUpdatePaymentIntent,
		'/api/merch/create-checkout-session': postCreateCheckoutSession
	};

	server.on('request', async (req, res) => {
		try {
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			if (reqUrl.pathname === '/__test/merch-checkout') {
				const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body class="bg-surface-950 text-surface-50">
	<main id="app"></main>
	<script>window.__CHECKOUT_DATA = ${checkoutDataJson};</script>
	<script type="module" src="/@id/__x00__${virtualEntryId}"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(reqUrl.pathname, rawHtml);
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(html);
				return;
			}

			if (reqUrl.pathname.startsWith('/__test/stripe-cdn/')) {
				if (stripeScriptGate) {
					await stripeScriptGate.promise;
				}
				if (res.writableEnded || res.destroyed) return;
				res.writeHead(200, {
					'Content-Type': 'application/javascript; charset=utf-8',
					'Cache-Control': 'no-store'
				});
				res.end(INTEGRATED_STRIPE_JS_SOURCE);
				return;
			}

			if (reqUrl.pathname.startsWith('/__test/hosted-stripe-checkout/')) {
				hostedRedirectUrls.push(`${baseUrl}${reqUrl.pathname}${reqUrl.search}`);
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end(
					'<!doctype html><title>Stripe Hosted Checkout</title><h1>Hosted Checkout Ready</h1>'
				);
				return;
			}

			const apiHandler = apiHandlers[reqUrl.pathname];
			if (apiHandler && req.method === 'POST') {
				const chunks = [];
				for await (const chunk of req) chunks.push(Buffer.from(chunk));
				const rawBody = Buffer.concat(chunks).toString('utf8');
				let parsedBody = null;
				try {
					parsedBody = rawBody ? JSON.parse(rawBody) : null;
				} catch {
					parsedBody = null;
				}
				apiCalls.push({ pathname: reqUrl.pathname, body: parsedBody });

				let response = null;
				if (routeHooks[reqUrl.pathname]) {
					response = await routeHooks[reqUrl.pathname]();
				}
				if (!response) {
					const webRequest = new Request(`https://3fp.org${reqUrl.pathname}`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: rawBody
					});
					response = await apiHandler({
						request: webRequest,
						url: new URL(`https://3fp.org${reqUrl.pathname}`),
						cookies: { get: () => undefined },
						getClientAddress: () => clientIpForServer
					});
				}
				const responseText = await response.text();
				/** @type {Record<string, string>} */
				const outHeaders = {};
				response.headers.forEach((value, key) => {
					outHeaders[key] = value;
				});
				res.writeHead(response.status, outHeaders);
				res.end(responseText);
				return;
			}

			vite.middlewares(req, res, () => {
				res.writeHead(404);
				res.end('Not found');
			});
		} catch (err) {
			const errObj = /** @type {any} */ (err);
			res.writeHead(500, { 'Content-Type': 'text/plain' });
			res.end(String(errObj?.stack || errObj));
		}
	});

	await new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(null)));
	await vite.warmupRequest('/src/routes/merch/checkout/+page.svelte').catch(() => {});
	await vite.waitForRequestsIdle?.().catch(() => {});
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const baseUrl = `http://127.0.0.1:${address.port}`;

	const cartSeed = [
		{
			variantId: 'var-jersey-m',
			productName: '3FP Jersey',
			productImageUrl: '',
			variantName: 'Medium',
			optionValues: { size: 'M' },
			partnerProvider: 'printful',
			priceCents: 4500,
			quantity: 1
		}
	];

	let intentCounter = 0;
	let sessionCounter = 0;
	/** @type {Map<string, any>} */
	const liveIntents = new Map();
	/** @type {Map<string, any>} */
	const liveSessions = new Map();
	mockStripeClient = {
		paymentIntents: {
			/** @param {any} params */
			async create(params) {
				intentCounter += 1;
				const id = `pi_live_${intentCounter}`;
				const pi = {
					id,
					client_secret: `csecret_live_${intentCounter}`,
					amount: params.amount,
					currency: String(params.currency || 'usd').toLowerCase(),
					status: 'requires_payment_method',
					metadata: structuredClone(params.metadata || {})
				};
				liveIntents.set(id, pi);
				return structuredClone(pi);
			},
			/** @param {string} id */
			async retrieve(id) {
				const existing = liveIntents.get(id);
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
				const existing = liveIntents.get(id) || {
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
				liveIntents.set(id, existing);
				return structuredClone(existing);
			},
			/** @param {string} id */
			async cancel(id) {
				const existing = liveIntents.get(id);
				if (existing) existing.status = 'canceled';
				return { id, status: 'canceled' };
			}
		},
		checkout: {
			sessions: {
				async create() {
					sessionCounter += 1;
					const session = {
						id: `cs_live_${sessionCounter}`,
						url: `${baseUrl}/__test/hosted-stripe-checkout/c/pay/cs_live_${sessionCounter}`
					};
					liveSessions.set(session.id, session);
					return structuredClone(session);
				},
				/** @param {string} id */
				async retrieve(id) {
					return liveSessions.get(id) || null;
				}
			}
		}
	};

	try {
		// Upstream Printful mock:
		// 1st shipping-rates with full address -> TimeoutError (503, 0 OAuth refreshes)
		// 2nd shipping-rates (Retry #1) -> 401 -> /oauth/token refresh #1 -> 401 again (caps at 1 refresh -> 503)
		// 3rd shipping-rates (Retry #2) -> 401 -> /oauth/token refresh #2 -> 200 ($6.49)
		/** @type {string[]} */
		const printfulUpstreamCalls = [];
		let oauthRefreshCount = 0;
		let shippingRateAttempt = 0;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith('http://127.0.0.1:')) {
				return originalFetch(input, init);
			}
			printfulUpstreamCalls.push(url);
			if (url.endsWith('/oauth/token')) {
				oauthRefreshCount += 1;
				return new Response(
					JSON.stringify({
						access_token:
							oauthRefreshCount === 1 ? 'still-rejected-pf-token' : 'fresh-browser-pf-token',
						refresh_token: `rotated-browser-pf-refresh-${oauthRefreshCount}`,
						token_type: 'Bearer',
						expires_at: Math.floor(Date.now() / 1000) + 3600
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
			if (url.endsWith('/v2/shipping-rates')) {
				shippingRateAttempt += 1;
				if (shippingRateAttempt === 1) {
					const timeoutErr = new Error('The operation was aborted due to timeout');
					timeoutErr.name = 'TimeoutError';
					throw timeoutErr;
				}
				if (shippingRateAttempt === 2 || shippingRateAttempt === 3 || shippingRateAttempt === 4) {
					return new Response(
						JSON.stringify({ error: { message: 'Invalid or expired OAuth access token.' } }),
						{ status: 401, headers: { 'Content-Type': 'application/json' } }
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
			}
			throw new Error(`Unexpected upstream URL: ${url}`);
		};

		// --- CONTEXT 1: Timeout + 401 refresh cap/recovery, Stripe.js load edit race, create-intent edit race, fetchUpdates edit race, update 503 recovery, and overlapping submits ---
		const context1 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context1.addInitScript(
			([key, value]) => window.localStorage.setItem(key, value),
			['3fp_merch_cart_main', JSON.stringify(cartSeed)]
		);

		stripeScriptGate = createDeferred();

		const { page: page1, pageErrors: page1Errors } = await gotoCheckoutPage(
			context1,
			`${baseUrl}/__test/merch-checkout`,
			vite
		);
		await page1.waitForSelector('#customer_email', { timeout: 15_000 });

		// Fill contact + shipping address including #state Combobox ("Oregon" -> "OR")
		await page1.fill('#customer_name', 'Jane Rider');
		await page1.fill('#line1', '123 Main St');
		await page1.fill('#city', 'Portland');
		await page1.fill('#state', 'Oregon');
		await page1.locator('#state').dispatchEvent('blur');
		await page1.fill('#postal', '97201');
		await page1.fill('#customer_email', 'jane@example.com');

		// 1st full-address quote hits Printful TimeoutError -> HTTP 503 with Retry shipping rates, 0 OAuth refreshes, 0 create-payment-intent calls
		await page1
			.locator('#checkout-summary')
			.getByRole('button', { name: /Retry shipping rates/i })
			.waitFor({ state: 'visible', timeout: 10_000 });
		assert.equal(
			printfulUpstreamCalls.filter((u) => u.endsWith('/oauth/token')).length,
			0,
			'TimeoutError must not trigger a Printful OAuth token refresh'
		);
		assert.equal(
			apiCalls.filter((c) => c.pathname === '/api/merch/create-payment-intent').length,
			0,
			'Typing checkout details must fire zero create-payment-intent requests'
		);

		// Verify mobile top summary bar also exposes Retry shipping rates with >=44px coarse target class
		await page1.setViewportSize({ width: 390, height: 844 });
		const mobileRetryBtn = page1.getByRole('button', { name: /Retry shipping rates/i }).first();
		await mobileRetryBtn.waitFor({ state: 'visible' });

		// Retry #1 (clicked from mobile banner) hits Printful 401 -> refreshes token once -> still 401 -> caps at 1 refresh and surfaces preserved 401 error as 503
		await mobileRetryBtn.click();
		await page1.setViewportSize({ width: 1280, height: 900 });
		await page1
			.locator('#checkout-summary')
			.getByText(/Invalid or expired OAuth access token/i)
			.waitFor({ state: 'visible' });
		assert.equal(
			printfulUpstreamCalls.filter((u) => u.endsWith('/oauth/token')).length,
			1,
			'Repeated Printful 401 on a single request must cap OAuth refreshes at 1'
		);

		// Retry #2 hits Printful 401 -> refreshes token once -> succeeds with $6.49 shipping & $51.49 total
		await page1
			.locator('#checkout-summary')
			.getByRole('button', { name: /Retry shipping rates/i })
			.click();
		await page1.getByText('Flat Rate (Standard)').first().waitFor({ state: 'visible' });
		assert.equal(printfulUpstreamCalls.filter((u) => u.endsWith('/oauth/token')).length, 2);
		await page1.getByRole('button', { name: /Continue to payment/i }).waitFor({ state: 'visible' });
		assert.equal(
			apiCalls.filter((c) => c.pathname === '/api/merch/create-payment-intent').length,
			0
		);

		// Scenario A: Edit during Stripe.js script loading (create-payment-intent finishes, loadStripe awaits https://js.stripe.com/endive/stripe.js)
		const firstCreateIntentResPromise = page1.waitForResponse(
			(res) => res.url().includes('/api/merch/create-payment-intent') && res.status() === 200
		);
		await page1.getByRole('button', { name: /Continue to payment/i }).click();
		await page1
			.getByRole('button', { name: /Setting up secure payment/i })
			.waitFor({ state: 'visible' });
		await firstCreateIntentResPromise;
		await page1.evaluate(() => new Promise((r) => setTimeout(r, 25)));
		assert.equal(
			apiCalls.filter((c) => c.pathname === '/api/merch/create-payment-intent')[0].body
				.donationAmount,
			0
		);

		// User edits notes and selects $25 donation while loadStripe() is suspended awaiting Stripe.js
		await page1.fill('#notes', 'Ring bell twice');
		await page1.getByRole('button', { name: '$25', exact: true }).click();
		await page1.locator('#checkout-summary').getByText('$76.49').waitFor({ state: 'visible' });

		stripeScriptGate.resolve(undefined);
		stripeScriptGate = null;

		await page1.getByText(STALE_PREPARATION_MESSAGE).waitFor({ state: 'visible' });
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeInitCalls || []).length;
			}),
			1
		);
		assert.equal(
			await page1.locator('[data-testid="integrated-stripe-payment-element"]').count(),
			0
		);
		assert.equal(
			await page1.evaluate(() => /** @type {any} */ (window).__stripeMountCount || 0),
			0
		);

		// Scenario B: Edit while /api/merch/create-payment-intent is in-flight
		const createIntentStarted = createDeferred();
		const createIntentRelease = createDeferred();
		routeHooks['/api/merch/create-payment-intent'] = async () => {
			createIntentStarted.resolve(undefined);
			await createIntentRelease.promise;
			return null;
		};

		await page1.getByRole('button', { name: /Continue to payment/i }).click();
		await createIntentStarted.promise;
		await page1.fill('#notes', 'Leave inside gate');
		delete routeHooks['/api/merch/create-payment-intent'];
		createIntentRelease.resolve(undefined);

		await page1.getByText(STALE_PREPARATION_MESSAGE).waitFor({ state: 'visible' });
		assert.equal(
			await page1.locator('[data-testid="integrated-stripe-payment-element"]').count(),
			0
		);

		// Provider 503 timeout on create-payment-intent latches Retry payment setup + hosted fallback, and Retry payment setup mounts inline Payment Element
		routeHooks['/api/merch/create-payment-intent'] = async () =>
			new Response(
				JSON.stringify({
					ok: false,
					code: 'service_unavailable',
					retryable: true,
					error: 'Payment setup timed out talking to Printful.'
				}),
				{ status: 503, headers: { 'Content-Type': 'application/json' } }
			);
		await page1.getByRole('button', { name: /Continue to payment/i }).click();
		await page1.getByRole('button', { name: /Retry payment setup/i }).waitFor({ state: 'visible' });
		await page1
			.getByRole('button', { name: /Continue with Stripe Checkout/i })
			.waitFor({ state: 'visible' });
		delete routeHooks['/api/merch/create-payment-intent'];

		// Clean Retry payment setup mounts inline Stripe Payment Element with sharp 0px corners
		await page1.getByRole('button', { name: /Retry payment setup/i }).click();
		await page1
			.locator('[data-testid="integrated-stripe-payment-element"]')
			.waitFor({ state: 'visible' });
		const appearanceVars = await page1.evaluate(
			() => /** @type {any} */ (window).__lastStripeAppearance?.variables
		);
		assert.equal(appearanceVars?.borderRadius, '0px');
		assert.equal(appearanceVars?.colorBackground, '#09090b');

		// Increase cart quantity from 1 -> 2 ($121.49 total with $25 donation + $6.49 shipping)
		await page1.getByRole('button', { name: /Increase quantity for 3FP Jersey/i }).click();
		await page1
			.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i })
			.waitFor({ state: 'visible' });

		// Scenario C0: Edit while /api/merch/update-payment-intent is in-flight aborts before elements.fetchUpdates() and stripe.confirmPayment() redirect
		const updateRaceStarted = createDeferred();
		const updateRaceRelease = createDeferred();
		routeHooks['/api/merch/update-payment-intent'] = async () => {
			updateRaceStarted.resolve(undefined);
			await updateRaceRelease.promise;
			return null;
		};
		await page1.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i }).click();
		await updateRaceStarted.promise;
		await page1.fill('#notes', 'Edited during update-payment-intent');
		delete routeHooks['/api/merch/update-payment-intent'];
		updateRaceRelease.resolve(undefined);

		await page1.getByText(STALE_SUBMISSION_MESSAGE).waitFor({ state: 'visible' });
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return win.__stripeFetchUpdatesCount || 0;
			}),
			0
		);
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeConfirmCalls || []).length;
			}),
			0
		);

		// Scenario C: Edit during elements.fetchUpdates() aborts before stripe.confirmPayment()
		await page1.evaluate(() => {
			/** @type {any} */ (window).__onStripeFetchUpdates = () =>
				new Promise((resolveFetchUpdates) => {
					/** @type {any} */ (window).__resolveFetchUpdates = resolveFetchUpdates;
				});
		});

		await page1.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i }).click();
		await page1.waitForFunction(
			() => typeof (/** @type {any} */ (window).__resolveFetchUpdates) === 'function'
		);
		await page1.fill('#notes', 'Edited during fetchUpdates');
		await page1.evaluate(() => {
			const resolveFn = /** @type {any} */ (window).__resolveFetchUpdates;
			delete (/** @type {any} */ (window).__resolveFetchUpdates);
			delete (/** @type {any} */ (window).__onStripeFetchUpdates);
			resolveFn({});
		});

		await page1.getByText(STALE_SUBMISSION_MESSAGE).waitFor({ state: 'visible' });
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeConfirmCalls || []).length;
			}),
			0
		);

		// Scenario C2: elements.fetchUpdates() returning { error } aborts before stripe.confirmPayment() and keeps signature dirty
		await page1.evaluate(() => {
			/** @type {any} */ (window).__onStripeFetchUpdates = async () => ({
				error: { message: 'Stripe Elements failed to refresh intent.' }
			});
		});
		await page1.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i }).click();
		await page1
			.getByText('Stripe Elements failed to refresh intent.')
			.waitFor({ state: 'visible' });
		await page1.evaluate(() => {
			delete (/** @type {any} */ (window).__onStripeFetchUpdates);
		});
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeConfirmCalls || []).length;
			}),
			0
		);

		// Transient 503 timeout on update-payment-intent surfaces inline error without calling fetchUpdates/confirmPayment
		routeHooks['/api/merch/update-payment-intent'] = async () =>
			new Response(
				JSON.stringify({
					ok: false,
					code: 'service_unavailable',
					retryable: true,
					error: 'Updating payment total timed out. Please retry.'
				}),
				{ status: 503, headers: { 'Content-Type': 'application/json' } }
			);
		await page1.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i }).click();
		await page1
			.getByText('Updating payment total timed out. Please retry.')
			.waitFor({ state: 'visible' });
		delete routeHooks['/api/merch/update-payment-intent'];
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeConfirmCalls || []).length;
			}),
			0
		);

		// Scenario D: Overlapping submits blocked across update-payment-intent, elements.fetchUpdates(), and stripe.confirmPayment()
		const updateStarted = createDeferred();
		const updateRelease = createDeferred();
		routeHooks['/api/merch/update-payment-intent'] = async () => {
			updateStarted.resolve(undefined);
			await updateRelease.promise;
			return null;
		};
		await page1.evaluate(() => {
			/** @type {any} */ (window).__onStripeFetchUpdates = () =>
				new Promise((resolveFetchUpdates) => {
					/** @type {any} */ (window).__resolveOverlapFetchUpdates = resolveFetchUpdates;
				});
			/** @type {any} */ (window).__onStripeConfirmPayment = () =>
				new Promise((resolveConfirm) => {
					/** @type {any} */ (window).__resolveOverlapConfirm = resolveConfirm;
				});
		});

		const updateCountBeforeOverlap = apiCalls.filter(
			(c) => c.pathname === '/api/merch/update-payment-intent'
		).length;

		await page1.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i }).click();
		await updateStarted.promise;

		// Submit button and cart controls are disabled while update-payment-intent is in-flight
		assert.equal(
			await page1.getByRole('button', { name: /Confirming your order/i }).isDisabled(),
			true
		);
		assert.equal(
			await page1.getByRole('button', { name: /Increase quantity for 3FP Jersey/i }).isDisabled(),
			true
		);
		// Dispatch overlapping submit event programmatically while update-payment-intent is pending
		await page1.evaluate(() => {
			document
				.getElementById('merch-checkout-form')
				?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		});

		delete routeHooks['/api/merch/update-payment-intent'];
		updateRelease.resolve(undefined);

		// Wait until elements.fetchUpdates() is active and fire another overlapping submit
		await page1.waitForFunction(
			() => typeof (/** @type {any} */ (window).__resolveOverlapFetchUpdates) === 'function'
		);
		await page1.evaluate(() => {
			document
				.getElementById('merch-checkout-form')
				?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
			const fn = /** @type {any} */ (window).__resolveOverlapFetchUpdates;
			delete (/** @type {any} */ (window).__resolveOverlapFetchUpdates);
			delete (/** @type {any} */ (window).__onStripeFetchUpdates);
			fn({});
		});

		// Wait until stripe.confirmPayment() is active and fire another overlapping submit
		await page1.waitForFunction(
			() => typeof (/** @type {any} */ (window).__resolveOverlapConfirm) === 'function'
		);
		await page1.evaluate(() => {
			document
				.getElementById('merch-checkout-form')
				?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
			const fn = /** @type {any} */ (window).__resolveOverlapConfirm;
			delete (/** @type {any} */ (window).__resolveOverlapConfirm);
			delete (/** @type {any} */ (window).__onStripeConfirmPayment);
			fn({});
		});

		await page1
			.getByRole('button', { name: /Pay \$121\.49 — Ride Loud/i })
			.waitFor({ state: 'visible' });

		const overlapUpdateCalls = apiCalls
			.filter((c) => c.pathname === '/api/merch/update-payment-intent')
			.slice(updateCountBeforeOverlap);
		assert.equal(overlapUpdateCalls.length, 1);
		assert.equal(overlapUpdateCalls[0].body.items[0].quantity, 2);
		assert.equal(overlapUpdateCalls[0].body.donationAmount, 25);
		assert.equal(overlapUpdateCalls[0].body.notes, 'Edited during fetchUpdates');
		assert.equal(
			await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return (win.__stripeConfirmCalls || []).length;
			}),
			1
		);
		assert.match(
			(await page1.evaluate(() => {
				const win = /** @type {any} */ (window);
				return win.__stripeConfirmCalls?.[0]?.returnUrl;
			})) || '',
			/^https:\/\/3fp\.org\/merch\/confirmation\?token=mgt_/
		);
		assert.deepEqual(page1Errors, []);
		await page1.close();
		await context1.close();

		// --- CONTEXT 2: Payment setup 503 latch + Edits before hosted Stripe Checkout redirect ---
		clientIpForServer = '198.51.100.121';
		const context2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
		await context2.addInitScript(
			([key, value]) => window.localStorage.setItem(key, value),
			['3fp_merch_cart_main', JSON.stringify(cartSeed)]
		);

		const { page: page2, pageErrors: page2Errors } = await gotoCheckoutPage(
			context2,
			`${baseUrl}/__test/merch-checkout`,
			vite
		);
		await page2.waitForSelector('#customer_email', { timeout: 15_000 });

		await page2.fill('#customer_name', 'Jane Rider');
		await page2.fill('#line1', '123 Main St');
		await page2.fill('#city', 'Portland');
		await page2.fill('#state', 'OR');
		await page2.locator('#state').dispatchEvent('blur');
		await page2.fill('#postal', '97201');
		await page2.fill('#customer_email', 'jane@example.com');
		await page2.getByText('Flat Rate (Standard)').first().waitFor({ state: 'visible' });

		// Fail create-payment-intent with HTTP 503 -> latches Retry payment setup + Continue with Stripe Checkout without background retries
		routeHooks['/api/merch/create-payment-intent'] = async () =>
			new Response(
				JSON.stringify({
					ok: false,
					code: 'service_unavailable',
					retryable: true,
					error: 'Stripe payment setup timed out. Please retry.'
				}),
				{ status: 503, headers: { 'Content-Type': 'application/json' } }
			);

		const createCallsBeforeLatch = apiCalls.filter(
			(c) => c.pathname === '/api/merch/create-payment-intent'
		).length;
		await page2.getByRole('button', { name: /Continue to payment/i }).click();
		await page2.getByRole('button', { name: /Retry payment setup/i }).waitFor({ state: 'visible' });
		await page2
			.getByRole('button', { name: /Continue with Stripe Checkout/i })
			.waitFor({ state: 'visible' });
		await page2.waitForTimeout(200);
		assert.equal(
			apiCalls.filter((c) => c.pathname === '/api/merch/create-payment-intent').length -
				createCallsBeforeLatch,
			1,
			'Failed setup must latch without background retry storm'
		);
		delete routeHooks['/api/merch/create-payment-intent'];

		// Scenario E: Edit checkout details while /api/merch/create-checkout-session is in-flight -> blocks redirect
		const sessionStarted = createDeferred();
		const sessionRelease = createDeferred();
		routeHooks['/api/merch/create-checkout-session'] = async () => {
			sessionStarted.resolve(undefined);
			await sessionRelease.promise;
			return null;
		};

		await page2.getByRole('button', { name: /Continue with Stripe Checkout/i }).click();
		await sessionStarted.promise;
		await page2.fill('#customer_email', 'updated-rider@example.com');
		await page2.getByRole('button', { name: '$50', exact: true }).click();
		await page2.locator('#checkout-summary').getByText('$101.49').waitFor({ state: 'visible' });

		delete routeHooks['/api/merch/create-checkout-session'];
		sessionRelease.resolve(undefined);

		await page2.getByText(STALE_HOSTED_REDIRECT_MESSAGE).waitFor({ state: 'visible' });
		assert.deepEqual(hostedRedirectUrls, []);

		// Retry hosted checkout with settled updated details -> redirects cleanly with updated payload
		const lastSessionCount = apiCalls.filter(
			(c) => c.pathname === '/api/merch/create-checkout-session'
		).length;
		// Ensure mockStripeClient returns a fresh session URL when create-checkout-session reuses/creates session
		await page2.getByRole('button', { name: /Continue with Stripe Checkout/i }).click();
		await page2.waitForURL(`${baseUrl}/__test/hosted-stripe-checkout/c/pay/**`);
		assert.equal(hostedRedirectUrls.length, 1);
		const sessionCalls = apiCalls.filter(
			(c) => c.pathname === '/api/merch/create-checkout-session'
		);
		assert.equal(sessionCalls.length, lastSessionCount + 1);
		assert.equal(sessionCalls.at(-1)?.body?.customer?.email, 'updated-rider@example.com');
		assert.equal(sessionCalls.at(-1)?.body?.donationAmount, 50);
		assert.deepEqual(page2Errors, []);

		await page2.close();
		await context2.close();
	} finally {
		await browser.close().catch(() => {});
		await new Promise((resolveClose) => server.close(() => resolveClose(null)));
		await vite.close().catch(() => {});
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
	}
});
