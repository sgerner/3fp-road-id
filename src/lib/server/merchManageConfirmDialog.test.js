import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

function buildFixtureData(overrides = {}) {
	return {
		isAdmin: true,
		tab: 'settings',
		section: 'printful',
		status: 'paid',
		updated: '',
		printfulStatus: '',
		printfulReason: '',
		store: {
			id: 'store-main',
			slug: 'main',
			name: '3 Feet Please Merch',
			printful_store_id: '101',
			printful_sync_enabled: true,
			printful_last_synced_at: '2026-12-07T18:00:00Z',
			printful_last_sync_error: ''
		},
		taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
		fulfillmentMethods: [
			{
				id: 'method-shipping-1',
				name: 'Standard US Shipping',
				method_type: 'shipping',
				base_fee_cents: 650,
				shipping_speed_label: 'Standard (3-5 business days)',
				rate_rule_mode: 'subtotal',
				requires_address: true,
				is_active: true,
				description: 'Tracked USPS Ground Advantage shipping.',
				shipping_rules: [
					{
						id: 'rule-1',
						fulfillment_method_id: 'method-shipping-1',
						metric_type: 'subtotal',
						min_value: 0,
						max_value: 5000,
						rate_cents: 650
					},
					{
						id: 'rule-2',
						fulfillment_method_id: 'method-shipping-1',
						metric_type: 'subtotal',
						min_value: 5001,
						max_value: null,
						rate_cents: 0
					}
				]
			},
			{
				id: 'method-pickup-1',
				name: 'Phoenix Community Ride Pickup',
				method_type: 'pickup',
				base_fee_cents: 0,
				shipping_speed_label: '',
				rate_rule_mode: 'flat',
				requires_address: false,
				is_active: true,
				description: 'Pick up at the Saturday morning advocacy ride.',
				shipping_rules: []
			}
		],
		products: [
			{
				id: 'prod-jersey-1',
				name: 'Hi-Vis Cycling Jersey',
				description: 'Full-zip breathable advocacy jersey.',
				status: 'active',
				source_of_truth: 'local',
				default_partner: 'manual',
				variants: [
					{
						id: 'var-jersey-m',
						name: 'Medium / Lemon',
						price_cents: 6800,
						sku: '3FP-JRSY-M',
						partner_provider: 'manual',
						is_active: true,
						option_values: { size: 'M', color: 'Lemon' }
					},
					{
						id: 'var-jersey-l',
						name: 'Large / Lemon',
						price_cents: 6800,
						sku: '3FP-JRSY-L',
						partner_provider: 'manual',
						is_active: true,
						option_values: { size: 'L', color: 'Lemon' }
					}
				]
			},
			{
				id: 'prod-cap-2',
				name: 'Lane Lines Cycling Cap',
				description: 'Lightweight reflective under-helmet cap.',
				status: 'active',
				source_of_truth: 'printful',
				default_partner: 'printful',
				variants: [
					{
						id: 'var-cap-os',
						name: 'One Size / Asphalt',
						price_cents: 2800,
						sku: '3FP-CAP-OS',
						partner_provider: 'printful',
						is_active: true,
						option_values: { size: 'One Size', color: 'Asphalt' }
					}
				]
			}
		],
		orders: [
			{
				id: 'order-paid-1',
				order_number: '3FP-2026-0042',
				customer_email: 'cyclist@example.com',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'unfulfilled',
				total_cents: 6800,
				refunded_cents: 0,
				pending_refund_cents: 0,
				stripe_payment_intent_id: 'pi_test_0042',
				stripe_connected_account_id: 'acct_test_main',
				created_at: '2026-12-07T19:00:00Z',
				paid_at: '2026-12-07T19:01:00Z'
			}
		],
		orderItemsEntries: [
			[
				'order-paid-1',
				[
					{
						id: 'oi-1',
						quantity: 1,
						product_name: 'Hi-Vis Cycling Jersey',
						variant_name: 'Medium / Lemon'
					}
				]
			]
		],
		refundIdempotencyKeys: {
			'order-paid-1': 'idem-order-paid-1'
		},
		recoveredRefunds: {},
		printfulAccount: {
			connected_at: '2026-11-01T12:00:00Z',
			disconnected_at: null,
			last_refreshed_at: '2026-12-07T17:30:00Z',
			last_error: ''
		},
		printfulStores: [{ id: '101', name: '3 Feet Please Printful' }],
		...overrides
	};
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

/**
 * @param {import('node:test').TestContext} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		/** @type {string[]} */
		const candidates = [];
		const cacheDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			'/tmp/pw-browsers',
			join(homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
		];
		for (const baseDir of cacheDirs) {
			if (!baseDir || !existsSync(baseDir)) continue;
			for (const entry of readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find(
			(candidate) => Boolean(candidate) && existsSync(candidate)
		);
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'merch-manage-confirm-dialog-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			import { createSubscriber } from 'svelte/reactivity';
			let routeListeners = new Set();
			const subscribeRoute = createSubscriber((update) => {
				routeListeners.add(update);
				return () => routeListeners.delete(update);
			});
			globalThis.__notifyRouteChange = () => {
				for (const fn of routeListeners) fn();
			};
			export const page = {
				get url() {
					subscribeRoute();
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/merch/manage');
				},
				get data() {
					subscribeRoute();
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
		`,
		'$app/env': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = true;
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
				globalThis.__notifyRouteChange?.();
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
				globalThis.__notifyRouteChange?.();
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(formElement, submit = () => {}) {
				async function handleSubmit(event) {
					event.preventDefault();
					const actionAttr =
						event.submitter?.getAttribute('formaction') ||
						formElement.getAttribute('action') ||
						window.location.href;
					const action = new URL(actionAttr, window.location.href);
					const formData = new FormData(formElement);
					const controller = new AbortController();
					let cancelled = false;
					const cancel = () => {
						cancelled = true;
					};
					const callback = await submit({
						action,
						cancel,
						controller,
						formData,
						formElement,
						submitter: event.submitter ?? null
					});
					if (cancelled) return;

					const payload = Object.fromEntries(formData.entries());
					const actionName = action.search || action.pathname;
					globalThis.__POST_LOG.push({ action: actionName, payload });

					if (globalThis.__DEFER_NEXT_POST) {
						globalThis.__DEFER_NEXT_POST = false;
						await new Promise((resolve) => {
							globalThis.__RESOLVE_DEFERRED_POST = resolve;
						});
					}

					const result = await globalThis.__APPLY_MOCK_ACTION(actionName, payload);
					const update = async () => {
						await globalThis.__FLUSH_MOCK_DATA();
					};
					if (typeof callback === 'function') {
						await callback({ result, update, formElement, formData, action });
					} else {
						await update();
					}
				}
				formElement.addEventListener('submit', handleSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', handleSubmit);
					}
				};
			}
		`,
		'virtual:merch-manage-confirm-harness.svelte.js': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import MerchManagePage from '/src/routes/merch/manage/+page.svelte';

			let activeInstance = null;
			let reactiveProps = null;

			globalThis.__POST_LOG = [];
			globalThis.__DEFER_NEXT_POST = false;
			globalThis.__RESOLVE_DEFERRED_POST = null;

			globalThis.__FLUSH_MOCK_DATA = async () => {
				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			globalThis.__APPLY_MOCK_ACTION = async (actionName, payload) => {
				const data = reactiveProps.data;
				if (actionName === '?/disconnectPrintful') {
					data.printfulAccount = {
						...data.printfulAccount,
						disconnected_at: '2026-12-23T23:00:00Z'
					};
					data.store = {
						...data.store,
						printful_sync_enabled: false
					};
					reactiveProps.form = { success: true, printfulStatus: 'disconnected' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				if (actionName === '?/deleteFulfillment') {
					data.fulfillmentMethods = data.fulfillmentMethods.filter(
						(method) => method.id !== payload.method_id
					);
					reactiveProps.form = { success: true, updated: 'fulfillment' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				if (actionName === '?/deleteShippingRule') {
					data.fulfillmentMethods = data.fulfillmentMethods.map((method) => ({
						...method,
						shipping_rules: (method.shipping_rules || []).filter(
							(rule) => rule.id !== payload.rule_id
						)
					}));
					reactiveProps.form = { success: true, updated: 'fulfillment' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				if (actionName === '?/deleteProduct') {
					data.products = data.products.filter((product) => product.id !== payload.product_id);
					reactiveProps.form = { success: true, updated: 'products' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				if (actionName === '?/deleteVariant') {
					data.products = data.products.map((product) => ({
						...product,
						variants: (product.variants || []).filter(
							(variant) => variant.id !== payload.variant_id
						)
					}));
					reactiveProps.form = { success: true, updated: 'variants' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				if (actionName === '?/refundOrder') {
					const orderId = payload.order_id;
					const rawAmount = String(payload.amount_dollars || '').trim();
					data.orders = data.orders.map((order) => {
						if (order.id !== orderId) return order;
						const remaining = Math.max(
							0,
							Number(order.total_cents || 0) - Number(order.refunded_cents || 0)
						);
						const refundCents = rawAmount ? Math.round(Number(rawAmount) * 100) : remaining;
						const nextRefunded = Math.min(
							Number(order.total_cents || 0),
							Number(order.refunded_cents || 0) + refundCents
						);
						const fullyRefunded = nextRefunded >= Number(order.total_cents || 0);
						return {
							...order,
							refunded_cents: nextRefunded,
							pending_refund_cents: 0,
							payment_status: fullyRefunded ? 'refunded' : order.payment_status,
							status: fullyRefunded ? 'refunded' : order.status
						};
					});
					if (data.recoveredRefunds && data.recoveredRefunds[orderId]) {
						const nextRecovered = { ...data.recoveredRefunds };
						delete nextRecovered[orderId];
						data.recoveredRefunds = nextRecovered;
					}
					reactiveProps.form = { success: true, updated: 'refund' };
					return { type: 'success', status: 200, data: reactiveProps.form };
				}
				return { type: 'success', status: 200, data: { success: true } };
			};

			globalThis.__mountManagePage = async ({ pathname, data }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				globalThis.__POST_LOG = [];
				globalThis.__DEFER_NEXT_POST = false;
				globalThis.__RESOLVE_DEFERRED_POST = null;

				const resolvedData = $state({
					...data,
					orderItemsByOrderId: new Map(
						Array.isArray(data.orderItemsEntries) ? data.orderItemsEntries : []
					)
				});
				const nextProps = $state({ data: resolvedData, form: null });
				reactiveProps = nextProps;

				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = resolvedData;
				globalThis.__notifyRouteChange?.();

				flushSync(() => {
					activeInstance = mount(MerchManagePage, {
						target: appTarget,
						props: reactiveProps
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__MERCH_CONFIRM_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'merch-manage-confirm-virtuals',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) return virtualModules[key];
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() }),
			tailwindcss()
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:merch-manage-confirm-harness.svelte.js',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}

	const appHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

	const server = http.createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/__harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (url.pathname === '/__harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		async close() {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	if (sharedBrowser) {
		await sharedBrowser.close();
		sharedBrowser = null;
	}
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

/**
 * @param {import('playwright').Page} page
 */
async function getPostLog(page) {
	return page.evaluate(
		() =>
			/** @type {Array<{ action: string; payload: Record<string, string> }>} */ (
				Reflect.get(globalThis, '__POST_LOG')
			)
	);
}

/**
 * @param {import('playwright').Page} page
 */
async function assertCancelFocused(page, label) {
	await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Cancel', null, {
		timeout: 5_000
	});
	const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
	assert.equal(focusedText, 'Cancel', `${label}: expected initial focus on Cancel button`);
}

test('All six destructive merch admin actions gate behind ConfirmDialog with Cancel-first focus, dismissal paths, busy guards, stacked modal isolation, and surviving focus restoration', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/merch/manage?tab=settings&section=printful`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_CONFIRM_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		// =========================================================================
		// 1. SETTINGS: ?/disconnectPrintful (Cancel, Close icon, Escape, Backdrop, Busy guard, Confirm + Focus restore)
		// =========================================================================
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=settings&section=printful',
				data: buildFixtureData({ tab: 'settings', section: 'printful' })
			}
		);

		const disconnectBtn = page.locator('form[action="?/disconnectPrintful"] button[type="submit"]');
		await disconnectBtn.click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			0,
			'disconnectPrintful must not POST on initial click'
		);
		await assertCancelFocused(page, 'disconnectPrintful');

		const disconnectText = (await confirmDialog.textContent()) || '';
		assert.match(disconnectText, /Disconnect Printful\?/);
		assert.match(disconnectText, /OAuth tokens/i);
		assert.match(disconnectText, /pauses live Printful apparel checkout/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'disconnectPrintful dialog should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-confirm-disconnect-printful.png' });
		}

		// Dismiss via Cancel button -> zero POSTs, focus restored to Disconnect button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Disconnect',
			'Cancel should restore focus to Disconnect button'
		);

		// Dismiss via Escape -> zero POSTs, focus restored
		await disconnectBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Disconnect',
			'Escape should restore focus to Disconnect button'
		);

		// Dismiss via close icon -> zero POSTs, focus restored
		await disconnectBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);

		// Dismiss via backdrop click -> zero POSTs, focus restored
		await disconnectBtn.click();
		await confirmDialog.waitFor();
		await page.mouse.click(8, 8);
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);

		// Confirm with deferred response -> verify busy guard blocks Escape, backdrop, and duplicate submits
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_POST', true);
		});
		await disconnectBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Disconnect Printful' }).click();

		const busyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await busyBtn.waitFor();
		assert.equal(await busyBtn.isDisabled(), true);
		assert.match((await busyBtn.textContent()) || '', /Disconnecting…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);
		assert.equal(
			await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').isDisabled(),
			true
		);

		// Escape and backdrop clicks are ignored while in flight
		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'Dialog must remain open while submission is in flight'
		);

		// Resolve deferred POST -> dialog closes, Disconnect button removed, focus moves to surviving control
		await page.evaluate(() => {
			const resolvePost = Reflect.get(globalThis, '__RESOLVE_DEFERRED_POST');
			resolvePost?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterDisconnect = await getPostLog(page);
		assert.equal(postLogAfterDisconnect.length, 1);
		assert.equal(postLogAfterDisconnect[0].action, '?/disconnectPrintful');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterDisconnect = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			href: document.activeElement?.getAttribute('href') || ''
		}));
		assert.equal(focusAfterDisconnect.tag, 'A');
		assert.match(focusAfterDisconnect.href, /\/api\/merch\/partners\/printful\/start/);

		// =========================================================================
		// 2. SETTINGS: ?/deleteShippingRule & ?/deleteFulfillment
		// =========================================================================
		await page.locator('#settings-fulfillment-toggle').click();

		// 2a. ?/deleteShippingRule
		const firstRuleDeleteBtn = page
			.locator('form[action="?/deleteShippingRule"] button[type="submit"]')
			.first();
		await firstRuleDeleteBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			1,
			'deleteShippingRule must not POST on initial click'
		);
		await assertCancelFocused(page, 'deleteShippingRule');

		const ruleDialogText = (await confirmDialog.textContent()) || '';
		assert.match(ruleDialogText, /Delete shipping rule\?/);
		assert.match(ruleDialogText, /Standard US Shipping/);
		assert.match(ruleDialogText, /\$0\.00 - \$50\.00/);
		assert.match(ruleDialogText, /\$6\.50/);

		// Confirm shipping rule deletion -> rule removed, focus moves to surviving rule delete button
		await confirmDialog.locator('button', { hasText: 'Delete Rule' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 2);
		assert.equal((await getPostLog(page))[1].action, '?/deleteShippingRule');
		assert.equal((await getPostLog(page))[1].payload.rule_id, 'rule-1');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterRuleDelete = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			inRuleForm: Boolean(document.activeElement?.closest('form[action="?/deleteShippingRule"]'))
		}));
		assert.equal(focusAfterRuleDelete.tag, 'BUTTON');
		assert.equal(focusAfterRuleDelete.inRuleForm, true);

		// 2b. ?/deleteFulfillment
		const firstMethodDeleteBtn = page
			.locator('form[action="?/deleteFulfillment"] button[type="submit"]')
			.first();
		await firstMethodDeleteBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			2,
			'deleteFulfillment must not POST on initial click'
		);
		await assertCancelFocused(page, 'deleteFulfillment');

		const methodDialogText = (await confirmDialog.textContent()) || '';
		assert.match(methodDialogText, /Delete fulfillment method\?/);
		assert.match(methodDialogText, /Standard US Shipping/);
		assert.match(methodDialogText, /permanently deletes/i);

		await confirmDialog.locator('button', { hasText: 'Delete Method' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 3);
		assert.equal((await getPostLog(page))[2].action, '?/deleteFulfillment');
		assert.equal((await getPostLog(page))[2].payload.method_id, 'method-shipping-1');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterMethodDelete = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			isBody: document.activeElement === document.body
		}));
		assert.equal(focusAfterMethodDelete.isBody, false);
		assert.equal(focusAfterMethodDelete.tag, 'BUTTON');

		// =========================================================================
		// 3. CATALOG: Catalog card ?/deleteProduct + Stacked Modal ?/deleteVariant + Danger Zone ?/deleteProduct
		// =========================================================================
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=catalog',
				data: buildFixtureData({ tab: 'catalog', section: '' })
			}
		);

		// 3a. Open Product Editor modal for Hi-Vis Cycling Jersey (2 variants)
		await page.locator('[data-catalog-edit-btn]').first().click();
		const productDialog = page.locator('dialog[open]:not(.confirm-dialog)');
		await productDialog.waitFor();

		// 3b. Stacked modal: ?/deleteVariant inside productDialogEl
		const firstVariantDeleteBtn = productDialog.locator('[data-modal-delete-variant-btn]').first();
		await firstVariantDeleteBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			0,
			'deleteVariant must not POST on initial click'
		);
		await assertCancelFocused(page, 'deleteVariant');

		const variantDialogText = (await confirmDialog.textContent()) || '';
		assert.match(variantDialogText, /Delete variant\?/);
		assert.match(variantDialogText, /Hi-Vis Cycling Jersey/);
		assert.match(variantDialogText, /Medium \/ Lemon/);
		assert.match(variantDialogText, /\$68\.00/);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-confirm-stacked-delete-variant.png' });
		}

		// Pressing Escape closes ONLY ConfirmDialog, keeps productDialogEl open, restores focus inside modal
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await productDialog.count(),
			1,
			'Escape on stacked ConfirmDialog must keep productDialogEl open'
		);
		assert.equal((await getPostLog(page)).length, 0);
		assert.equal(
			await page.evaluate(
				() => document.activeElement?.hasAttribute('data-modal-delete-variant-btn') === true
			),
			true,
			'Escape on stacked ConfirmDialog must restore focus to Delete Variant button inside productDialogEl'
		);

		// Confirm ?/deleteVariant -> productDialogEl stays open, variant removed, focus moves to surviving control inside modal
		await firstVariantDeleteBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Delete Variant' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		assert.equal((await getPostLog(page)).length, 1);
		assert.equal((await getPostLog(page))[0].action, '?/deleteVariant');
		assert.equal((await getPostLog(page))[0].payload.variant_id, 'var-jersey-m');
		assert.equal(
			await productDialog.count(),
			1,
			'productDialogEl must remain open after deleting a variant'
		);

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterVariantDelete = await page.evaluate(() => ({
			inProductDialog: Boolean(
				document.activeElement?.closest('dialog[open]:not(.confirm-dialog)')
			),
			isBody: document.activeElement === document.body
		}));
		assert.equal(focusAfterVariantDelete.isBody, false);
		assert.equal(
			focusAfterVariantDelete.inProductDialog,
			true,
			'Focus after variant deletion must land on a surviving control inside productDialogEl'
		);

		// 3c. Stacked modal: Danger Zone ?/deleteProduct inside productDialogEl
		const dangerZoneDeleteBtn = productDialog.locator(
			'form[action="?/deleteProduct"] button[type="submit"]'
		);
		await dangerZoneDeleteBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			1,
			'Danger Zone deleteProduct must not POST on initial click'
		);
		await assertCancelFocused(page, 'modal deleteProduct');

		const modalProductDialogText = (await confirmDialog.textContent()) || '';
		assert.match(modalProductDialogText, /Delete product\?/);
		assert.match(modalProductDialogText, /Hi-Vis Cycling Jersey/);
		assert.match(modalProductDialogText, /1 variant/);

		// Cancel keeps productDialogEl open and restores focus to Danger Zone button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await productDialog.count(),
			1,
			'Cancel on Danger Zone ConfirmDialog must keep productDialogEl open'
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Delete Product'
		);

		// Confirm Danger Zone ?/deleteProduct -> closes both ConfirmDialog and productDialogEl, moves focus to surviving catalog control
		await dangerZoneDeleteBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.locator('button', { hasText: 'Delete Product' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		await productDialog.waitFor({ state: 'hidden' });

		assert.equal((await getPostLog(page)).length, 2);
		assert.equal((await getPostLog(page))[1].action, '?/deleteProduct');
		assert.equal((await getPostLog(page))[1].payload.product_id, 'prod-jersey-1');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterModalProductDelete = await page.evaluate(() => ({
			isEditBtn: document.activeElement?.hasAttribute('data-catalog-edit-btn') === true,
			isBody: document.activeElement === document.body
		}));
		assert.equal(focusAfterModalProductDelete.isBody, false);
		assert.equal(
			focusAfterModalProductDelete.isEditBtn,
			true,
			'Focus after modal product deletion should land on surviving catalog Edit button'
		);

		// 3d. Catalog card ?/deleteProduct (deleting the last remaining product!)
		const catalogDeleteBtn = page
			.locator('article form[action="?/deleteProduct"] button[type="submit"]')
			.first();
		await catalogDeleteBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			2,
			'Catalog deleteProduct must not POST on initial click'
		);
		await assertCancelFocused(page, 'catalog deleteProduct');

		const catalogDialogText = (await confirmDialog.textContent()) || '';
		assert.match(catalogDialogText, /Delete product\?/);
		assert.match(catalogDialogText, /Lane Lines Cycling Cap/);
		assert.match(catalogDialogText, /1 variant/);

		await confirmDialog.locator('button', { hasText: 'Delete Product' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		assert.equal((await getPostLog(page)).length, 3);
		assert.equal((await getPostLog(page))[2].action, '?/deleteProduct');
		assert.equal((await getPostLog(page))[2].payload.product_id, 'prod-cap-2');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterLastProductDelete = await page.evaluate(() => ({
			id: document.activeElement?.id || '',
			isBody: document.activeElement === document.body
		}));
		assert.equal(focusAfterLastProductDelete.isBody, false);
		assert.equal(
			focusAfterLastProductDelete.id,
			'create-product-toggle',
			'Focus after deleting the last product should land on the surviving Create Product toggle'
		);

		assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`);
	} finally {
		await context.close();
	}
});

test('Orders Danger Zone ?/refundOrder gates behind ConfirmDialog for click and Enter submits, blank full-balance, partial amounts, pending retries, dismissal, busy guards, and focus restoration', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
	try {
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/merch/manage?tab=orders`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_CONFIRM_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=orders',
				data: buildFixtureData({ tab: 'orders', section: '', status: 'paid' })
			}
		);

		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		const refundToggle = page.locator('#order-refund-toggle-order-paid-1');
		assert.equal(await refundToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(
			await refundToggle.getAttribute('aria-controls'),
			'order-refund-panel-order-paid-1'
		);

		// Expand Danger Zone refund panel
		await refundToggle.click();
		assert.equal(await refundToggle.getAttribute('aria-expanded'), 'true');
		const refundForm = page.locator('#order-refund-panel-order-paid-1');
		await refundForm.waitFor();

		const amountInput = refundForm.locator('input[name="amount_dollars"]');
		const reasonSelect = refundForm.locator('select[name="reason"]');
		const refundSubmitBtn = refundForm.locator('button[type="submit"]');

		// 1. Click submit with blank amount -> opens ConfirmDialog showing full remaining balance, zero POSTs
		await refundSubmitBtn.click();
		await confirmDialog.waitFor();
		assert.equal((await getPostLog(page)).length, 0, 'refundOrder must not POST on initial click');
		await assertCancelFocused(page, 'refundOrder full balance');

		const fullDialogText = (await confirmDialog.textContent()) || '';
		assert.match(fullDialogText, /Issue Stripe refund\?/);
		assert.match(fullDialogText, /3FP-2026-0042/);
		assert.match(fullDialogText, /cyclist@example\.com/);
		assert.match(fullDialogText, /\$68\.00 \(full remaining balance\)/);
		assert.match(fullDialogText, /Stripe refunds cannot be undone/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'refundOrder dialog should use danger tone'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-confirm-refund-full.png' });
		}

		// Dismiss via Cancel -> zero POSTs, focus restored to Refund button
		await confirmDialog.locator('button', { hasText: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Refund',
			'Cancel should restore focus to Refund button'
		);

		// Dismiss via Escape -> zero POSTs, focus restored to Refund button
		await refundSubmitBtn.click();
		await confirmDialog.waitFor();
		await page.keyboard.press('Escape');
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal((await getPostLog(page)).length, 0);
		assert.equal(
			await page.evaluate(() => document.activeElement?.textContent?.trim()),
			'Refund',
			'Escape should restore focus to Refund button'
		);

		// 2. Enter submit in amount_dollars with partial amount + reason -> opens ConfirmDialog with exact amount and reason
		await amountInput.fill('20.50');
		await reasonSelect.selectOption('requested_by_customer');
		await amountInput.focus();
		await page.keyboard.press('Enter');
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			0,
			'refundOrder must not POST on Enter key submit'
		);
		await assertCancelFocused(page, 'refundOrder partial Enter');

		const partialDialogText = (await confirmDialog.textContent()) || '';
		assert.match(partialDialogText, /Issue Stripe refund\?/);
		assert.match(partialDialogText, /3FP-2026-0042/);
		assert.match(partialDialogText, /cyclist@example\.com/);
		assert.match(partialDialogText, /\$20\.50/);
		assert.doesNotMatch(partialDialogText, /full remaining balance/);
		assert.match(partialDialogText, /Requested by customer/);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-confirm-refund-partial.png' });
		}

		// 3. In-flight busy guard + confirm partial refund -> closes panel, restores focus to order disclosure button
		await page.evaluate(() => {
			Reflect.set(globalThis, '__DEFER_NEXT_POST', true);
		});
		await confirmDialog.locator('button', { hasText: 'Issue Refund' }).click();

		const busyBtn = confirmDialog.locator('button[aria-busy="true"]');
		await busyBtn.waitFor();
		assert.equal(await busyBtn.isDisabled(), true);
		assert.match((await busyBtn.textContent()) || '', /Refunding…/);
		assert.equal(await confirmDialog.locator('button', { hasText: 'Cancel' }).isDisabled(), true);
		assert.equal(
			await confirmDialog.locator('button[aria-label="Close confirmation dialog"]').isDisabled(),
			true
		);

		// Escape and backdrop clicks are ignored while refund POST is in flight
		await page.keyboard.press('Escape');
		await page.mouse.click(8, 8);
		assert.equal(
			await confirmDialog.count(),
			1,
			'Refund ConfirmDialog must remain open while submission is in flight'
		);

		await page.evaluate(() => {
			const resolvePost = Reflect.get(globalThis, '__RESOLVE_DEFERRED_POST');
			resolvePost?.();
		});
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterPartial = await getPostLog(page);
		assert.equal(postLogAfterPartial.length, 1);
		assert.equal(postLogAfterPartial[0].action, '?/refundOrder');
		assert.equal(postLogAfterPartial[0].payload.order_id, 'order-paid-1');
		assert.equal(postLogAfterPartial[0].payload.amount_dollars, '20.50');
		assert.equal(postLogAfterPartial[0].payload.reason, 'requested_by_customer');

		assert.equal(await refundToggle.getAttribute('aria-expanded'), 'false');
		await page.waitForFunction(
			() => document.activeElement?.id === 'order-refund-toggle-order-paid-1',
			null,
			{ timeout: 5_000 }
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.id || ''),
			'order-refund-toggle-order-paid-1',
			'Focus after partial refund closes panel must fall back to order disclosure button'
		);

		// 4. Blank amount after partial refund displays updated remaining balance ($47.50) and confirms full refund
		await refundToggle.click();
		await refundForm.waitFor();
		await refundSubmitBtn.click();
		await confirmDialog.waitFor();

		const remainingDialogText = (await confirmDialog.textContent()) || '';
		assert.match(remainingDialogText, /\$47\.50 \(full remaining balance\)/);

		await confirmDialog.locator('button', { hasText: 'Issue Refund' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterFull = await getPostLog(page);
		assert.equal(postLogAfterFull.length, 2);
		assert.equal(postLogAfterFull[1].action, '?/refundOrder');
		assert.equal(postLogAfterFull[1].payload.amount_dollars, '');

		await page.waitForFunction(
			() => document.activeElement && document.activeElement !== document.body,
			null,
			{ timeout: 5_000 }
		);
		const focusAfterFullRefund = await page.evaluate(() => ({
			tag: document.activeElement?.tagName,
			isBody: document.activeElement === document.body
		}));
		assert.equal(focusAfterFullRefund.isBody, false);
		assert.equal(focusAfterFullRefund.tag, 'BUTTON');

		// 5. Pending retry state (recoveredRefund.pending) -> locked pending amount + Retry Refund label
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=orders',
				data: buildFixtureData({
					tab: 'orders',
					section: '',
					status: 'paid',
					recoveredRefunds: {
						'order-paid-1': {
							idempotencyKey: 'idem-pending-retry-1',
							amountCents: 2500,
							amountDollars: '25.00',
							reason: 'duplicate',
							pending: true,
							completed: false,
							status: 'pending'
						}
					}
				})
			}
		);

		const retryForm = page.locator('#order-refund-panel-order-paid-1');
		await retryForm.waitFor();
		const retrySubmitBtn = retryForm.locator('button[type="submit"]');
		assert.equal((await retrySubmitBtn.textContent())?.trim(), 'Retry Refund');

		await retrySubmitBtn.click();
		await confirmDialog.waitFor();
		assert.equal(
			(await getPostLog(page)).length,
			0,
			'Pending retry refundOrder must not POST on initial click'
		);
		await assertCancelFocused(page, 'refundOrder pending retry');

		const retryDialogText = (await confirmDialog.textContent()) || '';
		assert.match(retryDialogText, /Retry Stripe refund\?/);
		assert.match(retryDialogText, /3FP-2026-0042/);
		assert.match(retryDialogText, /\$25\.00 \(pending retry\)/);
		assert.match(retryDialogText, /Duplicate/);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-confirm-refund-retry.png' });
		}

		await confirmDialog.locator('button', { hasText: 'Retry Refund' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterRetry = await getPostLog(page);
		assert.equal(postLogAfterRetry.length, 1);
		assert.equal(postLogAfterRetry[0].action, '?/refundOrder');
		assert.equal(postLogAfterRetry[0].payload.idempotency_key, 'idem-pending-retry-1');
		assert.equal(postLogAfterRetry[0].payload.amount_dollars, '25.00');
		assert.equal(postLogAfterRetry[0].payload.reason, 'duplicate');

		await page.waitForFunction(
			() => document.activeElement?.id === 'order-refund-toggle-order-paid-1',
			null,
			{ timeout: 5_000 }
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.id || ''),
			'order-refund-toggle-order-paid-1',
			'Focus after pending retry refund closes panel must fall back to order disclosure button'
		);

		assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`);
	} finally {
		await context.close();
	}
});
