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

const LONG_UNBREAKABLE_EMAIL =
	'extremelylongadvocacyrideremailaddresswithoutspaces+merch2026@sub.communitycyclingcoalition.example.org';
const LONG_UNBREAKABLE_PRINTFUL_ERROR =
	'oauth_token_refresh_failed:https://api.printful.com/v2/oauth/token?error=invalid_grant&trace_id=9f8e7d6c5b4a3210fedcba9876543210';

const STORE_FIXTURE = {
	id: 'store-main',
	slug: 'main',
	name: '3 Feet Please Merch',
	printful_store_id: 'pf-store-1',
	printful_sync_enabled: true,
	printful_last_synced_at: '2026-12-07T18:00:00Z',
	printful_last_sync_error: LONG_UNBREAKABLE_PRINTFUL_ERROR
};

const PRINTFUL_ACCOUNT_FIXTURE = {
	connected_at: '2026-11-01T12:00:00Z',
	disconnected_at: null,
	last_refreshed_at: '2026-12-07T17:30:00Z',
	last_error: LONG_UNBREAKABLE_PRINTFUL_ERROR
};

const FULFILLMENT_METHODS_FIXTURE = [
	{
		id: 'method-shipping-1',
		name: 'Standard US Shipping',
		method_type: 'shipping',
		base_fee_cents: 650,
		shipping_speed_label: 'Standard (3-5 business days)',
		rate_rule_mode: 'flat',
		requires_address: true,
		is_active: true,
		description: 'Tracked USPS Ground Advantage shipping for jerseys and caps.',
		rate_rules: []
	}
];

const PRODUCTS_FIXTURE = [
	{
		id: 'prod-jersey-1',
		name: '3 Feet Please High-Visibility Reflective Cycling Jersey',
		description: 'Full-zip breathable advocacy jersey.',
		status: 'active',
		source_of_truth: 'local',
		default_partner: 'manual',
		variants: [
			{
				id: 'var-jersey-m',
				name: 'M / Hi-Vis Lemon',
				price_cents: 6800,
				partner_provider: 'manual',
				option_values: { Size: 'M', Color: 'Hi-Vis Lemon' }
			}
		]
	}
];

const ORDERS_FIXTURE = [
	{
		id: 'order-paid-1',
		order_number: '3FP-20261208-0041',
		created_at: '2026-12-08T01:15:00Z',
		paid_at: '2026-12-08T01:16:00Z',
		customer_email: LONG_UNBREAKABLE_EMAIL,
		status: 'paid',
		payment_status: 'paid',
		fulfillment_status: 'unfulfilled',
		total_cents: 6800,
		refunded_cents: 0,
		pending_refund_cents: 0,
		stripe_payment_intent_id: 'pi_test_3fp_0041',
		stripe_connected_account_id: 'acct_test_3fp_main'
	},
	{
		id: 'order-pending-refund-2',
		order_number: '3FP-20261208-0042',
		created_at: '2026-12-08T01:20:00Z',
		paid_at: '2026-12-08T01:21:00Z',
		customer_email: 'rider.pending.refund.long.address@3feetplease.example.org',
		status: 'paid',
		payment_status: 'paid',
		fulfillment_status: 'unfulfilled',
		total_cents: 9600,
		refunded_cents: 0,
		pending_refund_cents: 3200,
		stripe_payment_intent_id: 'pi_test_3fp_0042',
		stripe_connected_account_id: 'acct_test_3fp_main'
	}
];

const ORDER_ITEMS_FIXTURE = {
	'order-paid-1': [
		{
			id: 'item-1',
			quantity: 1,
			product_name: '3 Feet Please High-Visibility Reflective Cycling Jersey',
			variant_name: 'M / Hi-Vis Lemon'
		}
	],
	'order-pending-refund-2': [
		{
			id: 'item-2',
			quantity: 2,
			product_name: 'Lane Lines Five-Panel Cycling Cap',
			variant_name: 'One Size'
		}
	]
};

const RECOVERED_REFUNDS_FIXTURE = {
	'order-pending-refund-2': {
		pending: true,
		completed: false,
		status: 'pending',
		idempotencyKey: 'idem-pending-0042',
		amountCents: 3200,
		amountDollars: '32.00',
		reason: 'requested_by_customer',
		refundId: 're_pending_1234567890abcdefghijklmnopqrstuvwxyz',
		errorMessage: ''
	}
};

/**
 * @param {Record<string, any>} overrides
 */
function buildManageData(overrides = {}) {
	return {
		isAdmin: true,
		tab: 'orders',
		section: '',
		status: 'paid',
		updated: '',
		printfulStatus: '',
		printfulReason: '',
		store: STORE_FIXTURE,
		taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
		fulfillmentMethods: FULFILLMENT_METHODS_FIXTURE,
		products: PRODUCTS_FIXTURE,
		orders: ORDERS_FIXTURE,
		orderItemsEntries: Object.entries(ORDER_ITEMS_FIXTURE),
		refundIdempotencyKeys: {
			'order-paid-1': 'idem-paid-0041',
			'order-pending-refund-2': 'idem-pending-0042'
		},
		recoveredRefunds: RECOVERED_REFUNDS_FIXTURE,
		printfulAccount: PRINTFUL_ACCOUNT_FIXTURE,
		printfulStores: [{ id: 'pf-store-1', name: '3 Feet Please Printful' }],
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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'merch-manage-mobile-layout-vite-'));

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
			export function enhance(form, submit) {
				const onSubmit = async (event) => {
					const customHandler = globalThis.__ENHANCE_SUBMIT_HANDLER;
					if (typeof customHandler !== 'function') return;
					event.preventDefault();
					const formData = new FormData(form);
					let cancelled = false;
					const actionUrl = new URL(
						form.getAttribute('action') || window.location.href,
						window.location.origin
					);
					const callback =
						typeof submit === 'function'
							? await submit({
									action: actionUrl,
									formData,
									formElement: form,
									controller: new AbortController(),
									submitter: event.submitter || null,
									cancel() {
										cancelled = true;
									}
								})
							: null;
					if (cancelled) return;
					const outcome = await customHandler({
						action: form.getAttribute('action') || '',
						formData,
						formElement: form
					});
					if (typeof callback === 'function') {
						await callback({
							action: actionUrl,
							formData,
							formElement: form,
							result: outcome?.result ?? { type: 'success', status: 200, data: {} },
							update: async (opts) => {
								if (typeof outcome?.update === 'function') {
									await outcome.update(opts);
								}
							}
						});
					}
				};
				form.addEventListener('submit', onSubmit);
				return {
					destroy() {
						form.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:merch-manage-mobile-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import { createSubscriber } from 'svelte/reactivity';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchLayout from '/src/routes/merch/+layout.svelte';
			import MerchManagePage from '/src/routes/merch/manage/+page.svelte';

			let activeInstance = null;

			globalThis.__mountManagePage = async ({ pathname, data }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);

				let productListeners = new Set();
				const subscribeProducts = createSubscriber((update) => {
					productListeners.add(update);
					return () => productListeners.delete(update);
				});
				let currentProducts = Array.isArray(data.products) ? [...data.products] : [];
				globalThis.__setManageProducts = (nextProducts) => {
					currentProducts = Array.isArray(nextProducts) ? [...nextProducts] : [];
					for (const fn of productListeners) fn();
				};

				const resolvedData = {
					...data,
					get products() {
						subscribeProducts();
						return currentProducts;
					}
				};
				resolvedData.orderItemsByOrderId = new Map(
					Array.isArray(resolvedData.orderItemsEntries) ? resolvedData.orderItemsEntries : []
				);

				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = resolvedData;
				globalThis.__notifyRouteChange?.();

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-merch-leaf></div>',
					setup(target) {
						const leaf = mount(MerchManagePage, {
							target,
							props: { data: resolvedData, form: null }
						});
						return () => unmount(leaf);
					}
				}));

				const merchSnippet = createRawSnippet(() => ({
					render: () => '<div data-merch-slot></div>',
					setup(target) {
						const layout = mount(MerchLayout, {
							target,
							props: { data: resolvedData, children: pageSnippet }
						});
						return () => unmount(layout);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: { id: 'admin-1', email: 'admin@3fp.org' },
								userProfile: null,
								ownedGroups: [],
								claimedCodes: [],
								isMicrosite: false,
								turnstileEnabled: false
							},
							children: merchSnippet
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__MERCH_MANAGE_HARNESS_READY = true;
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
				name: 'merch-manage-mobile-layout-virtuals',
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
				input: 'virtual:merch-manage-mobile-harness',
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
		if (url.pathname.endsWith('.webp') || url.pathname.endsWith('.png')) {
			res.writeHead(200, { 'content-type': 'image/svg+xml' });
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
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

test('Merch manager Settings, Catalog, and Orders forms have zero horizontal overflow on 320px and 375px coarse-pointer phones while preserving desktop layouts', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;
	const saveScreenshots = process.env.SAVE_SCREENSHOTS === '1';

	const context = await browser.newContext({
		viewport: { width: 320, height: 568 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/merch/manage`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_MANAGE_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		const mobileViewports = [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		];

		for (const vp of mobileViewports) {
			await page.setViewportSize(vp);

			// 1. Settings tab: Printful status block + Fulfillment checkboxes
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountManagePage');
					await fn(payload);
				},
				{
					pathname: '/merch/manage?tab=settings&section=printful',
					data: buildManageData({ tab: 'settings', section: 'printful' })
				}
			);

			// Also open the Fulfillment accordion so both Printful and Fulfillment are expanded together
			await page.locator('button:has-text("03 Fulfillment")').click();

			const settingsMetrics = await page.evaluate(() => {
				const docScrollWidth = document.documentElement.scrollWidth;
				const viewportWidth = window.innerWidth;
				const requiresAddressInput = document.querySelector(
					'form[action="?/saveFulfillment"] input[name="requires_address"]'
				);
				const activeInput = document.querySelector(
					'form[action="?/saveFulfillment"] input[name="is_active"]'
				);
				const requiresLabel = requiresAddressInput?.closest('label');
				const activeLabel = activeInput?.closest('label');
				const printfulHeading = document.getElementById('settings-printful-heading');
				const printfulSection = printfulHeading?.closest('section');
				const printfulActionLink = printfulSection?.querySelector(
					'a[href*="/api/merch/partners/printful/start"]'
				);
				const overflowingControls = Array.from(
					document.querySelectorAll('.manage-page button, .manage-page input, .manage-page select')
				)
					.filter((el) => el instanceof HTMLElement && el.getBoundingClientRect().width > 0)
					.map((el) => ({
						text: (el.textContent || el.getAttribute('name') || el.tagName).trim().slice(0, 40),
						right: Math.round(el.getBoundingClientRect().right)
					}))
					.filter((entry) => entry.right > viewportWidth);
				return {
					docScrollWidth,
					viewportWidth,
					coarsePointer: window.matchMedia('(pointer: coarse)').matches,
					requiresTop: requiresLabel ? Math.round(requiresLabel.getBoundingClientRect().top) : null,
					activeTop: activeLabel ? Math.round(activeLabel.getBoundingClientRect().top) : null,
					requiresWidth: requiresLabel
						? Math.round(requiresLabel.getBoundingClientRect().width)
						: 0,
					printfulActionRight: printfulActionLink
						? Math.round(printfulActionLink.getBoundingClientRect().right)
						: null,
					overflowingControls
				};
			});

			assert.equal(
				settingsMetrics.coarsePointer,
				true,
				`Expected coarse pointer emulation at ${vp.width}x${vp.height}`
			);
			assert.ok(
				settingsMetrics.docScrollWidth <= settingsMetrics.viewportWidth,
				`Settings tab overflowed at ${vp.width}x${vp.height}: scrollWidth=${settingsMetrics.docScrollWidth} > viewport=${settingsMetrics.viewportWidth}`
			);
			assert.deepEqual(
				settingsMetrics.overflowingControls,
				[],
				`Settings controls overflowed viewport at ${vp.width}x${vp.height}`
			);
			assert.ok(
				settingsMetrics.printfulActionRight !== null &&
					settingsMetrics.printfulActionRight <= settingsMetrics.viewportWidth,
				`Printful action button clipped past viewport at ${vp.width}x${vp.height}: right=${settingsMetrics.printfulActionRight}`
			);
			assert.ok(
				settingsMetrics.requiresTop !== null &&
					settingsMetrics.activeTop !== null &&
					settingsMetrics.activeTop > settingsMetrics.requiresTop,
				`Fulfillment checkboxes should stack vertically at ${vp.width}x${vp.height}: requiresTop=${settingsMetrics.requiresTop}, activeTop=${settingsMetrics.activeTop}`
			);
			assert.ok(
				settingsMetrics.requiresWidth >= 150,
				`Expected full-width fulfillment checkbox label at ${vp.width}x${vp.height}, got ${settingsMetrics.requiresWidth}px`
			);

			if (saveScreenshots && vp.width === 320) {
				await page.evaluate(() => window.scrollTo(0, 0));
				await page.screenshot({ path: '/tmp/merch-manage-settings-320x568.png', fullPage: true });
			}

			// 2. Catalog tab: Create Product inline variants stacked in a single full-width column
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountManagePage');
					await fn(payload);
				},
				{
					pathname: '/merch/manage?tab=catalog',
					data: buildManageData({ tab: 'catalog', products: [] })
				}
			);

			const catalogMetrics = await page.evaluate(() => {
				const docScrollWidth = document.documentElement.scrollWidth;
				const viewportWidth = window.innerWidth;
				const variantInputs = [
					document.querySelector('input[name="variant_name"]'),
					document.querySelector('input[name="variant_size"]'),
					document.querySelector('input[name="variant_color"]'),
					document.querySelector('input[name="variant_sku"]'),
					document.querySelector('input[name="variant_price_dollars"]')
				];
				const removeBtn = document.querySelector('button[aria-label="Remove variant row 1"]');
				const rects = variantInputs.map((el) =>
					el instanceof HTMLElement
						? {
								top: Math.round(el.getBoundingClientRect().top),
								width: Math.round(el.getBoundingClientRect().width),
								right: Math.round(el.getBoundingClientRect().right),
								fontSize: Number.parseFloat(getComputedStyle(el).fontSize)
							}
						: null
				);
				const removeRect =
					removeBtn instanceof HTMLElement
						? {
								top: Math.round(removeBtn.getBoundingClientRect().top),
								right: Math.round(removeBtn.getBoundingClientRect().right)
							}
						: null;
				return { docScrollWidth, viewportWidth, rects, removeRect };
			});

			assert.ok(
				catalogMetrics.docScrollWidth <= catalogMetrics.viewportWidth,
				`Catalog tab overflowed at ${vp.width}x${vp.height}: scrollWidth=${catalogMetrics.docScrollWidth} > viewport=${catalogMetrics.viewportWidth}`
			);
			assert.equal(catalogMetrics.rects.filter(Boolean).length, 5);
			for (let i = 0; i < catalogMetrics.rects.length; i += 1) {
				const rect = catalogMetrics.rects[i];
				assert.ok(rect, `Missing variant input #${i}`);
				assert.ok(
					rect.width >= 150,
					`Expected full-width inline variant input #${i} at ${vp.width}x${vp.height}, got ${rect.width}px`
				);
				assert.ok(
					rect.right <= catalogMetrics.viewportWidth,
					`Inline variant input #${i} overflowed viewport at ${vp.width}x${vp.height}`
				);
				assert.ok(
					rect.fontSize >= 16,
					`Expected >=16px coarse-pointer input font-size on input #${i}, got ${rect.fontSize}px`
				);
				if (i > 0) {
					const prev = catalogMetrics.rects[i - 1];
					assert.ok(
						prev && rect.top > prev.top,
						`Expected inline variant input #${i} to stack below #${i - 1} at ${vp.width}x${vp.height}`
					);
				}
			}
			const priceRect = catalogMetrics.rects[4];
			assert.ok(
				catalogMetrics.removeRect && priceRect && catalogMetrics.removeRect.top > priceRect.top,
				`Expected Remove button below Price input at ${vp.width}x${vp.height}`
			);

			if (saveScreenshots && vp.width === 375) {
				await page.screenshot({ path: '/tmp/merch-manage-catalog-375x667.png', fullPage: true });
			}

			// 3. Orders tab: Long customer email wrapping + expanded Stripe refund controls (active & pending)
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountManagePage');
					await fn(payload);
				},
				{
					pathname: '/merch/manage?tab=orders&status=paid',
					data: buildManageData({ tab: 'orders', status: 'paid' })
				}
			);

			// Expand refund danger zone on the first order (second order is auto-expanded because refund is pending)
			await page.locator('button:has-text("Danger Zone · Issue Stripe Refund")').first().click();

			const ordersMetrics = await page.evaluate(() => {
				const docScrollWidth = document.documentElement.scrollWidth;
				const viewportWidth = window.innerWidth;
				const articles = Array.from(document.querySelectorAll('article'));
				const cards = articles.map((article) => {
					const cardRect = article.getBoundingClientRect();
					const amountInput = article.querySelector('input[name="amount_dollars"]');
					const reasonSelect = article.querySelector('select');
					return {
						cardRight: Math.round(cardRect.right),
						cardWidth: Math.round(cardRect.width),
						amountRight:
							amountInput instanceof HTMLElement
								? Math.round(amountInput.getBoundingClientRect().right)
								: null,
						amountWidth:
							amountInput instanceof HTMLElement
								? Math.round(amountInput.getBoundingClientRect().width)
								: 0,
						reasonRight:
							reasonSelect instanceof HTMLElement
								? Math.round(reasonSelect.getBoundingClientRect().right)
								: null,
						reasonWidth:
							reasonSelect instanceof HTMLElement
								? Math.round(reasonSelect.getBoundingClientRect().width)
								: 0,
						reasonDisabled: reasonSelect instanceof HTMLSelectElement ? reasonSelect.disabled : null
					};
				});
				return { docScrollWidth, viewportWidth, cards };
			});

			assert.ok(
				ordersMetrics.docScrollWidth <= ordersMetrics.viewportWidth,
				`Orders tab overflowed at ${vp.width}x${vp.height}: scrollWidth=${ordersMetrics.docScrollWidth} > viewport=${ordersMetrics.viewportWidth}`
			);
			assert.equal(ordersMetrics.cards.length, 2);
			for (const [idx, card] of ordersMetrics.cards.entries()) {
				assert.ok(
					card.cardRight <= ordersMetrics.viewportWidth,
					`Order card #${idx} overflowed viewport at ${vp.width}x${vp.height}: cardRight=${card.cardRight}`
				);
				assert.ok(
					card.amountRight !== null && card.amountRight <= card.cardRight,
					`Refund Amount input overflowed order card #${idx} at ${vp.width}x${vp.height}: amountRight=${card.amountRight} > cardRight=${card.cardRight}`
				);
				assert.ok(
					card.reasonRight !== null && card.reasonRight <= card.cardRight,
					`Refund Reason select overflowed order card #${idx} at ${vp.width}x${vp.height}: reasonRight=${card.reasonRight} > cardRight=${card.cardRight}`
				);
				assert.ok(
					Math.abs(card.amountWidth - card.reasonWidth) <= 2,
					`Expected refund Amount (${card.amountWidth}px) and Reason (${card.reasonWidth}px) to match full card width on order card #${idx} at ${vp.width}x${vp.height}`
				);
			}
			assert.equal(ordersMetrics.cards[0].reasonDisabled, false);
			assert.equal(ordersMetrics.cards[1].reasonDisabled, true);

			if (saveScreenshots && vp.width === 320) {
				await page.evaluate(() => window.scrollTo(0, 0));
				await page.screenshot({ path: '/tmp/merch-manage-orders-320x568.png', fullPage: true });
			}
		}

		// 4. Desktop sanity check (1280x800): verify multi-column layouts remain intact
		await page.setViewportSize({ width: 1280, height: 800 });

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=catalog',
				data: buildManageData({ tab: 'catalog', products: [] })
			}
		);
		const desktopCatalog = await page.evaluate(() => {
			const nameRect = document
				.querySelector('input[name="variant_name"]')
				?.getBoundingClientRect();
			const sizeRect = document
				.querySelector('input[name="variant_size"]')
				?.getBoundingClientRect();
			return {
				nameTop: nameRect ? Math.round(nameRect.top) : null,
				sizeTop: sizeRect ? Math.round(sizeRect.top) : null
			};
		});
		assert.equal(
			desktopCatalog.nameTop,
			desktopCatalog.sizeTop,
			'Expected inline variant inputs to share a single horizontal row on 1280px desktop'
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=settings&section=fulfillment',
				data: buildManageData({ tab: 'settings', section: 'fulfillment' })
			}
		);
		const desktopFulfillment = await page.evaluate(() => {
			const requiresLabel = document
				.querySelector('form[action="?/saveFulfillment"] input[name="requires_address"]')
				?.closest('label');
			const activeLabel = document
				.querySelector('form[action="?/saveFulfillment"] input[name="is_active"]')
				?.closest('label');
			return {
				requiresTop: requiresLabel ? Math.round(requiresLabel.getBoundingClientRect().top) : null,
				activeTop: activeLabel ? Math.round(activeLabel.getBoundingClientRect().top) : null
			};
		});
		assert.equal(
			desktopFulfillment.requiresTop,
			desktopFulfillment.activeTop,
			'Expected fulfillment checkboxes side-by-side on 1280px desktop'
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=orders&status=paid',
				data: buildManageData({ tab: 'orders', status: 'paid' })
			}
		);
		await page.locator('button:has-text("Danger Zone · Issue Stripe Refund")').first().click();
		const desktopRefund = await page.evaluate(() => {
			const amountRect = document
				.querySelector('input[name="amount_dollars"]')
				?.getBoundingClientRect();
			const reasonRect = document.querySelector('select[name="reason"]')?.getBoundingClientRect();
			return {
				amountWidth: amountRect ? Math.round(amountRect.width) : 0,
				reasonWidth: reasonRect ? Math.round(reasonRect.width) : 0,
				amountTop: amountRect ? Math.round(amountRect.top) : null,
				reasonTop: reasonRect ? Math.round(reasonRect.top) : null
			};
		});
		assert.equal(desktopRefund.amountTop, desktopRefund.reasonTop);
		assert.ok(
			desktopRefund.amountWidth <= 150,
			`Expected sm:w-36 (~144px), got ${desktopRefund.amountWidth}px`
		);
		assert.ok(
			desktopRefund.reasonWidth <= 216,
			`Expected sm:w-52 (~208px), got ${desktopRefund.reasonWidth}px`
		);

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});

/**
 * Native dialog closing removes `open` at once but fires `close` (which releases the
 * scroll lock) on a later frame, so a hidden dialog is not yet a released one.
 * @param {import('playwright').Page} page
 */
function waitForScrollRelease(page) {
	return page.waitForFunction(() => document.documentElement.style.overflow === '', null, {
		timeout: 10_000
	});
}

test('Merch manager product editor dialog locks scroll, dismisses on backdrop click, and restores focus on close and delete', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 }
	});

	try {
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/merch/manage?tab=catalog`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_MANAGE_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		const twoProducts = [
			...PRODUCTS_FIXTURE,
			{
				id: 'prod-cap-2',
				name: 'Lane Lines Five-Panel Cycling Cap',
				description: 'Lightweight reflective brim cap.',
				status: 'active',
				source_of_truth: 'local',
				default_partner: 'manual',
				variants: [
					{
						id: 'var-cap-os',
						name: 'One Size',
						price_cents: 2800,
						partner_provider: 'manual',
						option_values: { Fit: 'Adjustable' }
					}
				]
			}
		];

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=catalog',
				data: buildManageData({ tab: 'catalog', products: twoProducts })
			}
		);

		const firstEditBtn = page.locator('button[data-catalog-edit-product="prod-jersey-1"]');
		const productDialogLocator = page.locator('dialog:not(.confirm-dialog)');
		const confirmDialogLocator = page.locator('dialog.confirm-dialog[open]');

		// 1. Opening locks scroll; in-bounds click keeps dialog open; backdrop click closes & restores focus
		await firstEditBtn.click();
		await productDialogLocator.waitFor({ state: 'visible' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			if (!(dialog instanceof HTMLDialogElement)) throw new Error('Missing open product dialog');
			const rect = dialog.getBoundingClientRect();
			dialog.dispatchEvent(
				new MouseEvent('click', {
					bubbles: true,
					clientX: rect.left + rect.width / 2,
					clientY: rect.top + rect.height / 2
				})
			);
		});
		assert.equal(
			await productDialogLocator.isVisible(),
			true,
			'Expected in-bounds click on productDialogEl to keep it open'
		);

		await page.mouse.click(2, 2);
		await productDialogLocator.waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterBackdrop = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedEditId: document.activeElement?.getAttribute('data-catalog-edit-product') ?? null
		}));
		assert.equal(afterBackdrop.inlineOverflow, '');
		assert.equal(afterBackdrop.focusedEditId, 'prod-jersey-1');

		// 2. Escape key and Close button release scroll lock and restore focus to Edit button
		await firstEditBtn.click();
		await productDialogLocator.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await productDialogLocator.waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterEscape = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedEditId: document.activeElement?.getAttribute('data-catalog-edit-product') ?? null
		}));
		assert.equal(afterEscape.inlineOverflow, '');
		assert.equal(afterEscape.focusedEditId, 'prod-jersey-1');

		await firstEditBtn.click();
		await productDialogLocator.waitFor({ state: 'visible' });
		await productDialogLocator.locator('button[aria-label="Close product editor"]').click();
		await productDialogLocator.waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterCloseBtn = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedEditId: document.activeElement?.getAttribute('data-catalog-edit-product') ?? null
		}));
		assert.equal(afterCloseBtn.inlineOverflow, '');
		assert.equal(afterCloseBtn.focusedEditId, 'prod-jersey-1');

		// 3. Deleting a product from inside the modal falls back to the next product's Edit button
		await page.evaluate((initialProducts) => {
			let liveProducts = [...initialProducts];
			Reflect.set(
				globalThis,
				'__ENHANCE_SUBMIT_HANDLER',
				async (/** @type {{ action: string, formData: FormData }} */ { action, formData }) => {
					if (action === '?/deleteProduct') {
						const deletedId = String(formData.get('product_id') || '');
						return {
							result: { type: 'success', status: 200, data: { success: true } },
							update: async () => {
								liveProducts = liveProducts.filter((product) => product.id !== deletedId);
								const setProducts = Reflect.get(globalThis, '__setManageProducts');
								if (typeof setProducts === 'function') setProducts(liveProducts);
							}
						};
					}
					return { result: { type: 'success', status: 200, data: {} } };
				}
			);
		}, twoProducts);

		await firstEditBtn.click();
		await productDialogLocator.waitFor({ state: 'visible' });
		await productDialogLocator
			.locator('form[action="?/deleteProduct"] button[type="submit"]')
			.click();
		await confirmDialogLocator.waitFor({ state: 'visible' });
		await confirmDialogLocator.locator('button', { hasText: 'Delete Product' }).click();
		await confirmDialogLocator.waitFor({ state: 'hidden' });
		await productDialogLocator.waitFor({ state: 'hidden' });

		await waitForScrollRelease(page);
		const afterFirstDelete = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			activeTag: document.activeElement?.tagName ?? null,
			focusedEditId: document.activeElement?.getAttribute('data-catalog-edit-product') ?? null
		}));
		assert.equal(afterFirstDelete.inlineOverflow, '');
		assert.notEqual(afterFirstDelete.activeTag, 'BODY');
		assert.equal(afterFirstDelete.focusedEditId, 'prod-cap-2');

		// 4. Deleting the last remaining product falls back to the Create Product toggle button
		await page.locator('button[data-catalog-edit-product="prod-cap-2"]').click();
		await productDialogLocator.waitFor({ state: 'visible' });
		await productDialogLocator
			.locator('form[action="?/deleteProduct"] button[type="submit"]')
			.click();
		await confirmDialogLocator.waitFor({ state: 'visible' });
		await confirmDialogLocator.locator('button', { hasText: 'Delete Product' }).click();
		await confirmDialogLocator.waitFor({ state: 'hidden' });
		await productDialogLocator.waitFor({ state: 'hidden' });

		await waitForScrollRelease(page);
		const afterLastDelete = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			activeTag: document.activeElement?.tagName ?? null,
			focusedControls: document.activeElement?.getAttribute('aria-controls') ?? null
		}));
		assert.equal(afterLastDelete.inlineOverflow, '');
		assert.notEqual(afterLastDelete.activeTag, 'BODY');
		assert.equal(afterLastDelete.focusedControls, 'create-product-form');

		// 5. Unmounting while productDialogEl is open releases the document scroll lock via onDestroy
		await page.evaluate(
			async (payload) => {
				Reflect.set(globalThis, '__ENHANCE_SUBMIT_HANDLER', null);
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=catalog',
				data: buildManageData({ tab: 'catalog', products: PRODUCTS_FIXTURE })
			}
		);
		await page.locator('button[data-catalog-edit-product="prod-jersey-1"]').click();
		await productDialogLocator.waitFor({ state: 'visible' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountManagePage');
				await fn(payload);
			},
			{
				pathname: '/merch/manage?tab=orders&status=paid',
				data: buildManageData({ tab: 'orders', status: 'paid' })
			}
		);
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'',
			'Expected onDestroy to release document scroll lock when unmounting manage page with modal open'
		);

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});
