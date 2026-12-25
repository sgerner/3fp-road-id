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

const SVG_PRODUCT_A =
	'data:image/svg+xml,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768" viewBox="0 0 768 768"><rect width="768" height="768" fill="#18181b"/><rect x="96" y="96" width="576" height="576" fill="#facc15"/><text x="384" y="420" font-family="system-ui,sans-serif" font-size="140" font-weight="900" text-anchor="middle" fill="#09090b">3FT</text></svg>'
	);

const SVG_PRODUCT_B =
	'data:image/svg+xml,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768" viewBox="0 0 768 768"><rect width="768" height="768" fill="#18181b"/><rect x="96" y="96" width="576" height="576" fill="#7c3aed"/><text x="384" y="420" font-family="system-ui,sans-serif" font-size="120" font-weight="900" text-anchor="middle" fill="#fafafa">RIDE</text></svg>'
	);

const MERCH_PRODUCTS_FIXTURE = [
	{
		id: 'prod-jersey-1',
		name: '3 Feet Please High-Visibility Reflective Cycling Jersey',
		description:
			'Full-zip breathable advocacy jersey with bold three-foot lane markings across back pockets.',
		image_url: SVG_PRODUCT_A,
		images: [SVG_PRODUCT_A, SVG_PRODUCT_B],
		default_partner: 'manual',
		variants: [
			{
				id: 'var-jersey-s',
				name: '3 Feet Please High-Visibility Reflective Cycling Jersey / S',
				price_cents: 6800,
				partner_provider: 'manual',
				option_values: { Size: 'S', Color: 'Hi-Vis Lemon' }
			},
			{
				id: 'var-jersey-m',
				name: '3 Feet Please High-Visibility Reflective Cycling Jersey / M',
				price_cents: 6800,
				partner_provider: 'manual',
				option_values: { Size: 'M', Color: 'Hi-Vis Lemon' }
			},
			{
				id: 'var-jersey-l',
				name: '3 Feet Please High-Visibility Reflective Cycling Jersey / L',
				price_cents: 6800,
				partner_provider: 'manual',
				option_values: { Size: 'L', Color: 'Hi-Vis Lemon' }
			}
		]
	},
	{
		id: 'prod-tee-2',
		name: 'Give People Space Heavyweight Cotton Ride Tee',
		description: 'Boxy street-weight tee printed with high-contrast 3FT passing marks.',
		image_url: SVG_PRODUCT_B,
		images: [SVG_PRODUCT_B, SVG_PRODUCT_A],
		default_partner: 'printful',
		variants: [
			{
				id: 'var-tee-m',
				name: 'Give People Space Heavyweight Cotton Ride Tee / M',
				price_cents: 3200,
				partner_provider: 'printful',
				option_values: { Size: 'M', Color: 'Deep Violet' }
			},
			{
				id: 'var-tee-l',
				name: 'Give People Space Heavyweight Cotton Ride Tee / L',
				price_cents: 3200,
				partner_provider: 'printful',
				option_values: { Size: 'L', Color: 'Deep Violet' }
			}
		]
	},
	{
		id: 'prod-cap-3',
		name: 'Lane Lines Five-Panel Cycling Cap',
		description: 'Lightweight reflective brim cap engineered to fit comfortably under any helmet.',
		image_url: SVG_PRODUCT_A,
		images: [SVG_PRODUCT_A],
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
	},
	{
		id: 'prod-bottle-4',
		name: '3FT Insulated Bidon Water Bottle',
		description: '24oz squeeze bottle keeping water cold on desert commutes and group rides.',
		image_url: SVG_PRODUCT_B,
		images: [SVG_PRODUCT_B],
		default_partner: 'manual',
		variants: [
			{
				id: 'var-bottle-24',
				name: '24 oz',
				price_cents: 2200,
				partner_provider: 'manual',
				option_values: { Volume: '24 oz' }
			}
		]
	}
];

const POPULATED_CART_FIXTURE = [
	{
		variantId: 'var-jersey-m',
		productName: '3 Feet Please High-Visibility Reflective Cycling Jersey',
		productImageUrl: SVG_PRODUCT_A,
		variantName: 'M / Hi-Vis Lemon',
		optionValues: { Size: 'M', Color: 'Hi-Vis Lemon' },
		partnerProvider: 'manual',
		priceCents: 6800,
		quantity: 1
	},
	{
		variantId: 'var-cap-os',
		productName: 'Lane Lines Five-Panel Cycling Cap',
		productImageUrl: SVG_PRODUCT_B,
		variantName: 'One Size',
		optionValues: { Fit: 'Adjustable' },
		partnerProvider: 'manual',
		priceCents: 2800,
		quantity: 2
	}
];

const MERCH_STORE_DATA = {
	isAdmin: true,
	canCheckout: true,
	printfulFulfillmentAvailable: true,
	store: {
		id: 'store-main',
		slug: 'main',
		name: '3 Feet Please Merch',
		printful_store_id: null,
		printful_sync_enabled: false
	},
	products: MERCH_PRODUCTS_FIXTURE
};

const CHECKOUT_PAGE_DATA = {
	isAdmin: true,
	canCheckout: true,
	canceled: false,
	printfulFulfillmentAvailable: true,
	stripePublishableKey: '',
	stripeConnectedAccountId: null,
	store: MERCH_STORE_DATA.store,
	prefill: {
		name: 'Alex Cyclist',
		email: 'alex@3fp.org',
		phone: '480-555-0199'
	}
};

const ORDERS_PAGE_DATA = {
	isAdmin: false,
	user: null,
	orders: [],
	guestOrder: null,
	guestLookupError: ''
};

const CONFIRMATION_PAGE_DATA = {
	isAdmin: false,
	ok: true,
	paid: false,
	orderStatusHref: '/merch/orders?token=test_opaque_token',
	order: {
		orderNumber: '3FP-20261206-0099',
		total: '$124.00',
		statusSummary: { label: 'Processing' },
		shippingDestination: { city: 'Tempe', state: 'AZ' }
	}
};

const MANAGE_PAGE_DATA = {
	isAdmin: true,
	tab: 'orders',
	section: '',
	status: 'paid',
	updated: '',
	printfulStatus: '',
	printfulReason: '',
	store: MERCH_STORE_DATA.store,
	taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
	fulfillmentMethods: [],
	products: MERCH_PRODUCTS_FIXTURE,
	orders: [],
	orderItemsByOrderId: new Map(),
	refundIdempotencyKeys: {},
	recoveredRefunds: {},
	printfulAccount: null,
	printfulStores: []
};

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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'merch-mobile-nav-cards-vite-'));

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
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/merch');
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
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:merch-mobile-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import { merchCart } from '#lib/merch/cart';
			import RootLayout from '/src/routes/+layout.svelte';
			import MerchLayout from '/src/routes/merch/+layout.svelte';
			import MerchStorePage from '/src/routes/merch/+page.svelte';
			import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';
			import MerchOrdersPage from '/src/routes/merch/orders/+page.svelte';
			import MerchConfirmationPage from '/src/routes/merch/confirmation/+page.svelte';
			import MerchManagePage from '/src/routes/merch/manage/+page.svelte';

			const ROUTES = {
				'/merch': MerchStorePage,
				'/merch/checkout': MerchCheckoutPage,
				'/merch/orders': MerchOrdersPage,
				'/merch/confirmation': MerchConfirmationPage,
				'/merch/manage': MerchManagePage
			};

			let activeInstance = null;

			globalThis.__mountMerchRoute = async ({ routeKey, pathname, data, cartItems = [] }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);

				if (Array.isArray(cartItems) && cartItems.length > 0) {
					window.localStorage.setItem('3fp_merch_cart_main', JSON.stringify(cartItems));
					merchCart.load();
				} else {
					merchCart.clear();
					window.localStorage.removeItem('3fp_merch_cart_main');
				}

				const resolvedData = { ...data };
				if (routeKey === '/merch/manage' && !(resolvedData.orderItemsByOrderId instanceof Map)) {
					resolvedData.orderItemsByOrderId = new Map();
				}

				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = resolvedData;
				globalThis.__notifyRouteChange?.();

				const RouteComponent = ROUTES[routeKey];
				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-merch-leaf></div>',
					setup(target) {
						const leaf = mount(RouteComponent, {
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
								user: resolvedData?.user ?? null,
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

			window.__MERCH_MOBILE_HARNESS_READY = true;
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
				name: 'merch-mobile-nav-cards-virtuals',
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
				input: 'virtual:merch-mobile-harness',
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
		if (req.method === 'POST' && url.pathname === '/api/merch/quote') {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify({
					ok: true,
					quote: {
						subtotalCents: 12400,
						shippingCents: 0,
						taxCents: 0,
						donationCents: 0,
						totalCents: 12400,
						manualOptions: [
							{
								id: 'pickup-1',
								name: 'Ride Start Pickup',
								feeCents: 0,
								requiresAddress: false
							}
						],
						printfulShippingOptions: [],
						selectedManualFulfillmentMethodId: 'pickup-1',
						selectedPrintfulShippingOptionId: null,
						requiresShippingAddress: false,
						quoteToken: 'qt_merch_mobile_test',
						quoteVersion: 'qv_merch_mobile_test',
						quoteExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString()
					}
				})
			);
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

test('Merch secondary navigation stays a single <= 68px row across storefront routes, supports disabled Checkout state, and hides on mobile /merch/manage', async (t) => {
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

		await page.goto(`${sharedHarness.origin}/merch`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_MOBILE_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		const storefrontScenarios = [
			{
				routeKey: '/merch',
				pathname: '/merch',
				data: MERCH_STORE_DATA,
				cartItems: [],
				expectDisabledCheckout: true
			},
			{
				routeKey: '/merch/checkout',
				pathname: '/merch/checkout',
				data: CHECKOUT_PAGE_DATA,
				cartItems: POPULATED_CART_FIXTURE,
				expectDisabledCheckout: false
			},
			{
				routeKey: '/merch/orders',
				pathname: '/merch/orders',
				data: ORDERS_PAGE_DATA,
				cartItems: [],
				expectDisabledCheckout: true
			},
			{
				routeKey: '/merch/confirmation',
				pathname: '/merch/confirmation',
				data: CONFIRMATION_PAGE_DATA,
				cartItems: [],
				expectDisabledCheckout: true
			}
		];

		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 360, height: 800 },
			{ width: 375, height: 667 },
			{ width: 390, height: 844 }
		]) {
			await page.setViewportSize(vp);

			for (const scenario of storefrontScenarios) {
				await page.evaluate(async (payload) => {
					const fn = Reflect.get(globalThis, '__mountMerchRoute');
					await fn(payload);
				}, scenario);

				const navMetrics = await page.evaluate(() => {
					const nav = document.querySelector('nav[aria-label="Merch secondary navigation"]');
					if (!(nav instanceof HTMLElement)) return null;
					const navRect = nav.getBoundingClientRect();
					const navStyle = getComputedStyle(nav);
					const items = Array.from(nav.querySelectorAll('a[href], span[role="link"]')).filter(
						(el) => el instanceof HTMLElement
					);
					const itemTops = items.map((el) => Math.round(el.getBoundingClientRect().top));
					const uniqueRowTops = Array.from(new Set(itemTops));
					const disabledCheckout = nav.querySelector('span[role="link"][aria-disabled="true"]');
					const enabledCheckout = nav.querySelector('a[href="/merch/checkout"]');
					return {
						display: navStyle.display,
						overflowX: navStyle.overflowX,
						height: navRect.height,
						rowCount: uniqueRowTops.length,
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						hasDisabledCheckout: Boolean(disabledCheckout),
						disabledClassName: disabledCheckout?.className || '',
						disabledText: (disabledCheckout?.textContent || '').trim(),
						hasEnabledCheckout: Boolean(enabledCheckout),
						enabledCurrent: enabledCheckout?.getAttribute('aria-current') || null
					};
				});

				assert.ok(
					navMetrics,
					`Expected Merch secondary navigation on ${scenario.pathname} at ${vp.width}x${vp.height}`
				);
				assert.notEqual(navMetrics.display, 'none');
				assert.equal(navMetrics.overflowX, 'auto');
				assert.equal(
					navMetrics.rowCount,
					1,
					`Expected 1 row in Merch secondary navigation on ${scenario.pathname} at ${vp.width}x${vp.height}, got ${navMetrics.rowCount}`
				);
				assert.ok(
					navMetrics.height <= 68,
					`Expected Merch secondary navigation <= 68px on ${scenario.pathname} at ${vp.width}x${vp.height}, got ${navMetrics.height}px`
				);
				assert.ok(
					navMetrics.docScrollWidth <= navMetrics.viewportWidth,
					`Expected zero horizontal overflow on ${scenario.pathname} at ${vp.width}x${vp.height}, got ${navMetrics.docScrollWidth} > ${navMetrics.viewportWidth}`
				);

				if (scenario.expectDisabledCheckout) {
					assert.equal(navMetrics.hasDisabledCheckout, true);
					assert.equal(navMetrics.hasEnabledCheckout, false);
					assert.equal(navMetrics.disabledText, 'Checkout');
					assert.match(navMetrics.disabledClassName, /\bborder-surface-500\b/);
					assert.match(navMetrics.disabledClassName, /\bborder-dashed\b/);
				} else {
					assert.equal(navMetrics.hasDisabledCheckout, false);
					assert.equal(navMetrics.hasEnabledCheckout, true);
					assert.equal(navMetrics.enabledCurrent, 'page');
				}
			}
		}

		if (saveScreenshots) {
			await page.setViewportSize({ width: 320, height: 568 });
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountMerchRoute');
					await fn(payload);
				},
				{
					routeKey: '/merch',
					pathname: '/merch',
					data: MERCH_STORE_DATA,
					cartItems: []
				}
			);
			await page.screenshot({ path: '/tmp/merch-mobile-hero-nav-320x568.png' });
		}

		// Verify /merch/manage hides SecondarySectionNav on mobile (< 768px) and shows it on desktop (>= 768px)
		await page.setViewportSize({ width: 375, height: 667 });
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountMerchRoute');
				await fn(payload);
			},
			{
				routeKey: '/merch/manage',
				pathname: '/merch/manage',
				data: MANAGE_PAGE_DATA,
				cartItems: []
			}
		);
		const mobileManageNavDisplay = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Merch secondary navigation"]');
			return nav ? getComputedStyle(nav).display : 'missing';
		});
		assert.equal(mobileManageNavDisplay, 'none');

		await page.setViewportSize({ width: 1280, height: 800 });
		const desktopManageNavDisplay = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Merch secondary navigation"]');
			return nav ? getComputedStyle(nav).display : 'missing';
		});
		assert.equal(desktopManageNavDisplay, 'flex');

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});

test('Merch product cards stay unclipped with single-line cart buttons from 320x568 through 1280x800, clear sticky header on anchor jumps, and lock scroll when gallery dialog opens', async (t) => {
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

		await page.goto(`${sharedHarness.origin}/merch`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_MOBILE_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		// 1. Card bounds, stacked narrow actions, 44px coarse targets, and single-line cart button from 320x568 through 1280x800
		for (const vp of [
			{ width: 320, height: 568, expectStacked: true, expectColumns: 1 },
			{ width: 360, height: 800, expectStacked: true, expectColumns: 1 },
			{ width: 375, height: 667, expectStacked: true, expectColumns: 1 },
			{ width: 640, height: 800, expectStacked: false, expectColumns: 1 },
			{ width: 768, height: 800, expectStacked: true, expectColumns: 2 },
			{ width: 1024, height: 800, expectStacked: true, expectColumns: 2 },
			{ width: 1280, height: 800, expectStacked: true, expectColumns: 2 }
		]) {
			await page.setViewportSize({ width: vp.width, height: vp.height });
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountMerchRoute');
					await fn(payload);
				},
				{
					routeKey: '/merch',
					pathname: '/merch',
					data: MERCH_STORE_DATA,
					cartItems: []
				}
			);

			const cardAudit = await page.evaluate(() => {
				const vw = window.innerWidth;
				const docScrollWidth = document.documentElement.scrollWidth;
				const articles = Array.from(document.querySelectorAll('#merch-catalog article'));
				const distinctCardLefts = Array.from(
					new Set(articles.map((card) => Math.round(card.getBoundingClientRect().left)))
				);

				const cards = articles.map((card) => {
					const cardRect = card.getBoundingClientRect();
					const decBtn = card.querySelector('button[aria-label="Decrease quantity"]');
					const incBtn = card.querySelector('button[aria-label="Increase quantity"]');
					const stepperEl = decBtn?.parentElement;
					const buttons = Array.from(card.querySelectorAll('button'));
					const cartBtn = buttons[buttons.length - 1];
					const labelSpan = cartBtn?.querySelector('span');
					const stepperRect = stepperEl?.getBoundingClientRect();
					const cartBtnRect = cartBtn?.getBoundingClientRect();
					const decRect = decBtn?.getBoundingClientRect();
					const incRect = incBtn?.getBoundingClientRect();
					const labelRect = labelSpan?.getBoundingClientRect();
					const labelStyle = labelSpan ? getComputedStyle(labelSpan) : null;
					const lineHeight = labelStyle ? Number.parseFloat(labelStyle.lineHeight) || 20 : 20;

					return {
						cardLeft: cardRect.left,
						cardRight: cardRect.right,
						cardWidth: cardRect.width,
						stepperTop: stepperRect?.top ?? 0,
						stepperBottom: stepperRect?.bottom ?? 0,
						cartBtnTop: cartBtnRect?.top ?? 0,
						cartBtnLeft: cartBtnRect?.left ?? 0,
						cartBtnRight: cartBtnRect?.right ?? 0,
						cartBtnHeight: cartBtnRect?.height ?? 0,
						cartBtnScrollWidth: cartBtn instanceof HTMLElement ? cartBtn.scrollWidth : 0,
						cartBtnClientWidth: cartBtn instanceof HTMLElement ? cartBtn.clientWidth : 0,
						decWidth: decRect?.width ?? 0,
						decHeight: decRect?.height ?? 0,
						incWidth: incRect?.width ?? 0,
						incHeight: incRect?.height ?? 0,
						labelText: (labelSpan?.textContent || '').trim(),
						labelHeight: labelRect?.height ?? 0,
						lineHeight
					};
				});

				return {
					vw,
					docScrollWidth,
					columnCount: distinctCardLefts.length,
					cards
				};
			});

			assert.equal(cardAudit.cards.length, 4);
			assert.equal(
				cardAudit.columnCount,
				vp.expectColumns,
				`Expected ${vp.expectColumns} card column(s) at ${vp.width}x${vp.height}, got ${cardAudit.columnCount}`
			);
			assert.ok(
				cardAudit.docScrollWidth <= cardAudit.vw,
				`Expected 0px document overflow at ${vp.width}x${vp.height}, got ${cardAudit.docScrollWidth} > ${cardAudit.vw}`
			);

			for (const card of cardAudit.cards) {
				assert.ok(
					card.cardLeft >= -0.5 && card.cardRight <= vp.width + 0.5,
					`Product card overflowed ${vp.width}px viewport: [${card.cardLeft}, ${card.cardRight}]`
				);
				assert.ok(
					card.cartBtnLeft >= card.cardLeft - 0.5 && card.cartBtnRight <= card.cardRight + 0.5,
					`Cart button overflowed card bounds at ${vp.width}px`
				);
				assert.ok(
					card.cartBtnScrollWidth <= card.cartBtnClientWidth + 1,
					`Cart button clipped horizontally at ${vp.width}px (${card.cartBtnScrollWidth} > ${card.cartBtnClientWidth})`
				);
				assert.ok(
					card.labelHeight <= card.lineHeight * 1.4,
					`Expected single-line cart button label "${card.labelText}" at ${vp.width}x${vp.height}, got height ${card.labelHeight}px (lineHeight ${card.lineHeight}px)`
				);
				assert.ok(card.decWidth >= 44 && card.decHeight >= 44, 'Decrease button must be >= 44x44');
				assert.ok(card.incWidth >= 44 && card.incHeight >= 44, 'Increase button must be >= 44x44');
				assert.ok(card.cartBtnHeight >= 44, 'Cart button height must be >= 44px');

				if (vp.expectStacked) {
					assert.ok(
						card.cartBtnTop >= card.stepperBottom - 1,
						`Expected stepper stacked above cart button at ${vp.width}x${vp.height} (cartBtnTop=${card.cartBtnTop}, stepperBottom=${card.stepperBottom})`
					);
				}
			}

			if (saveScreenshots && (vp.width === 320 || vp.width === 640 || vp.width === 1280)) {
				await page.evaluate(() => {
					const firstCard = document.querySelector('#merch-catalog article');
					if (!firstCard) return;
					const rect = firstCard.getBoundingClientRect();
					const targetY = window.scrollY + rect.bottom - window.innerHeight + 96;
					window.scrollTo(0, Math.max(0, targetY));
				});
				await page.screenshot({ path: `/tmp/merch-cards-${vp.width}x${vp.height}.png` });
			}
		}

		// 2. Tapping "Shop the Drop" aligns #merch-catalog at or below .app-header so "Official 3FP Gear" and "The Drop." remain visible
		await page.setViewportSize({ width: 375, height: 667 });
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountMerchRoute');
				await fn(payload);
			},
			{
				routeKey: '/merch',
				pathname: '/merch',
				data: MERCH_STORE_DATA,
				cartItems: []
			}
		);

		await page.locator('a[href="#merch-catalog"]').click();
		const catalogJump = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const catalog = document.getElementById('merch-catalog');
			const heading = document.getElementById('catalog-heading');
			const eyebrow = heading?.previousElementSibling;
			if (!header || !catalog || !heading || !eyebrow) return null;
			const headerRect = header.getBoundingClientRect();
			const catalogRect = catalog.getBoundingClientRect();
			const eyebrowRect = eyebrow.getBoundingClientRect();
			const headingRect = heading.getBoundingClientRect();
			return {
				headerBottom: headerRect.bottom,
				catalogTop: catalogRect.top,
				eyebrowText: (eyebrow.textContent || '').trim(),
				eyebrowTop: eyebrowRect.top,
				eyebrowBottom: eyebrowRect.bottom,
				headingText: (heading.textContent || '').trim(),
				headingTop: headingRect.top,
				headingBottom: headingRect.bottom,
				viewportHeight: window.innerHeight
			};
		});

		assert.ok(catalogJump);
		assert.equal(catalogJump.eyebrowText, 'Official 3FP Gear');
		assert.equal(catalogJump.headingText, 'The Drop.');
		assert.ok(
			catalogJump.catalogTop >= catalogJump.headerBottom - 1,
			`Expected #merch-catalog top (${catalogJump.catalogTop}) >= headerBottom (${catalogJump.headerBottom})`
		);
		assert.ok(
			catalogJump.eyebrowTop >= catalogJump.headerBottom - 1 &&
				catalogJump.headingBottom <= catalogJump.viewportHeight,
			'Expected Official 3FP Gear and The Drop. to remain 100% visible below .app-header'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-shop-the-drop-jump-375x667.png' });
		}

		// 3. Opening gallery <dialog id="merch-lightbox-dialog"> sets overflow: hidden on html, blocks wheel scroll, and restores scroll on close
		const scrollBeforeOpen = await page.evaluate(() => window.scrollY);
		assert.ok(scrollBeforeOpen > 0, 'Expected scrolled position before opening gallery dialog');

		await page.locator('#merch-catalog .cinema-slide').first().click();
		await page.locator('#merch-lightbox-dialog[open]').waitFor({ state: 'visible' });

		const openGalleryState = await page.evaluate(() => ({
			htmlOverflow: getComputedStyle(document.documentElement).overflow,
			htmlOverflowY: getComputedStyle(document.documentElement).overflowY,
			scrollY: window.scrollY
		}));
		assert.equal(openGalleryState.htmlOverflowY, 'hidden');
		assert.equal(openGalleryState.scrollY, scrollBeforeOpen);

		await page.mouse.wheel(0, 320);
		await page.evaluate(
			() =>
				new Promise((resolveFrame) =>
					requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
				)
		);
		const scrollDuringWheel = await page.evaluate(() => window.scrollY);
		assert.equal(
			scrollDuringWheel,
			scrollBeforeOpen,
			'Expected background window.scrollY to stay locked during wheel scroll while gallery dialog is open'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-gallery-lightbox-locked-375x667.png' });
		}

		await page.locator('#merch-lightbox-dialog button[aria-label="Close gallery"]').click();
		await page.locator('#merch-lightbox-dialog').waitFor({ state: 'detached' });

		const closedGalleryState = await page.evaluate(() => ({
			htmlOverflowY: getComputedStyle(document.documentElement).overflowY,
			scrollY: window.scrollY
		}));
		assert.notEqual(closedGalleryState.htmlOverflowY, 'hidden');
		assert.equal(closedGalleryState.scrollY, scrollBeforeOpen);

		await page.mouse.wheel(0, 180);
		await page.waitForFunction((prevY) => window.scrollY > prevY, scrollBeforeOpen, {
			timeout: 5_000
		});

		// 4. Tapping "View summary" on /merch/checkout aligns #checkout-summary at or below .app-header so "Summary & Payment" and "Your Order" remain visible
		await page.setViewportSize({ width: 375, height: 667 });
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountMerchRoute');
				await fn(payload);
			},
			{
				routeKey: '/merch/checkout',
				pathname: '/merch/checkout',
				data: CHECKOUT_PAGE_DATA,
				cartItems: POPULATED_CART_FIXTURE
			}
		);

		await page.locator('a[href="#checkout-summary"]').click();
		const summaryJump = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const summary = document.getElementById('checkout-summary');
			const heading = document.getElementById('order-summary-heading');
			const eyebrow = heading?.previousElementSibling;
			if (!header || !summary || !heading || !eyebrow) return null;
			const headerRect = header.getBoundingClientRect();
			const summaryRect = summary.getBoundingClientRect();
			const eyebrowRect = eyebrow.getBoundingClientRect();
			const headingRect = heading.getBoundingClientRect();
			return {
				headerBottom: headerRect.bottom,
				summaryTop: summaryRect.top,
				eyebrowText: (eyebrow.textContent || '').trim(),
				eyebrowTop: eyebrowRect.top,
				headingText: (heading.textContent || '').trim(),
				headingBottom: headingRect.bottom,
				viewportHeight: window.innerHeight
			};
		});

		assert.ok(summaryJump);
		assert.equal(summaryJump.eyebrowText, 'Summary & Payment');
		assert.equal(summaryJump.headingText, 'Your Order');
		assert.ok(
			summaryJump.summaryTop >= summaryJump.headerBottom - 1,
			`Expected #checkout-summary top (${summaryJump.summaryTop}) >= headerBottom (${summaryJump.headerBottom})`
		);
		assert.ok(
			summaryJump.eyebrowTop >= summaryJump.headerBottom - 1 &&
				summaryJump.headingBottom <= summaryJump.viewportHeight,
			'Expected Summary & Payment and Your Order to remain 100% visible below .app-header'
		);

		if (saveScreenshots) {
			await page.screenshot({ path: '/tmp/merch-checkout-summary-jump-375x667.png' });
		}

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

test('Merch lightbox and mobile cart dialogs manage scroll lock, backdrop bounds, thumbnail aria-pressed, and focus restoration', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		/** @type {string[]} */
		const pageErrors = [];
		page.on('pageerror', (err) => pageErrors.push(String(err)));

		await page.goto(`${sharedHarness.origin}/merch`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__MERCH_MOBILE_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountMerchRoute');
				await fn(payload);
			},
			{
				routeKey: '/merch',
				pathname: '/merch',
				data: MERCH_STORE_DATA,
				cartItems: POPULATED_CART_FIXTURE
			}
		);

		// 1. Lightbox: scroll lock, thumbnail aria-pressed, inside click stays open, backdrop/Escape/Close restore focus
		const firstSlide = page.locator('#merch-catalog .cinema-slide').first();
		await firstSlide.click();
		await page.locator('#merch-lightbox-dialog[open]').waitFor({ state: 'visible' });

		const lightboxOpenState = await page.evaluate(() => {
			const thumbs = Array.from(
				document.querySelectorAll('#merch-lightbox-dialog button[aria-label^="View image"]')
			);
			return {
				inlineOverflow: document.documentElement.style.overflow,
				thumbPressed: thumbs.map((btn) => btn.getAttribute('aria-pressed'))
			};
		});
		assert.equal(lightboxOpenState.inlineOverflow, 'hidden');
		assert.deepEqual(lightboxOpenState.thumbPressed, ['true', 'false']);

		await page.locator('#merch-lightbox-dialog button[aria-label="View image 2"]').click();
		const switchedThumbPressed = await page.evaluate(() =>
			Array.from(
				document.querySelectorAll('#merch-lightbox-dialog button[aria-label^="View image"]')
			).map((btn) => btn.getAttribute('aria-pressed'))
		);
		assert.deepEqual(switchedThumbPressed, ['false', 'true']);

		// In-bounds click on the dialog element itself must not dismiss the lightbox
		await page.evaluate(() => {
			const dialog = document.getElementById('merch-lightbox-dialog');
			if (!(dialog instanceof HTMLDialogElement)) throw new Error('Missing lightbox dialog');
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
			await page.locator('#merch-lightbox-dialog[open]').isVisible(),
			true,
			'Expected in-bounds click on #merch-lightbox-dialog to keep it open'
		);

		// Backdrop click outside bounding box dismisses lightbox, unlocks scroll, and restores focus
		await page.mouse.click(2, 2);
		await page.locator('#merch-lightbox-dialog').waitFor({ state: 'detached' });
		await waitForScrollRelease(page);
		const afterLightboxBackdrop = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement === document.querySelector('#merch-catalog .cinema-slide')
		}));
		assert.equal(afterLightboxBackdrop.inlineOverflow, '');
		assert.equal(afterLightboxBackdrop.focusedTrigger, true);

		// Escape key dismisses lightbox, unlocks scroll, and restores focus
		await firstSlide.click();
		await page.locator('#merch-lightbox-dialog[open]').waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await page.locator('#merch-lightbox-dialog').waitFor({ state: 'detached' });
		await waitForScrollRelease(page);
		const afterLightboxEscape = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement === document.querySelector('#merch-catalog .cinema-slide')
		}));
		assert.equal(afterLightboxEscape.inlineOverflow, '');
		assert.equal(afterLightboxEscape.focusedTrigger, true);

		// Close button dismisses lightbox, unlocks scroll, and restores focus
		await firstSlide.click();
		await page.locator('#merch-lightbox-dialog[open]').waitFor({ state: 'visible' });
		await page.locator('#merch-lightbox-dialog button[aria-label="Close gallery"]').click();
		await page.locator('#merch-lightbox-dialog').waitFor({ state: 'detached' });
		await waitForScrollRelease(page);
		const afterLightboxCloseBtn = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement === document.querySelector('#merch-catalog .cinema-slide')
		}));
		assert.equal(afterLightboxCloseBtn.inlineOverflow, '');
		assert.equal(afterLightboxCloseBtn.focusedTrigger, true);

		// 2. Mobile cart drawer: scroll lock, inside click stays open, backdrop/Escape/Close restore focus
		const cartTrigger = page.locator('button[aria-controls="mobile-cart-dialog"]');
		await cartTrigger.click();
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'visible' });

		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'hidden',
			'Expected #mobile-cart-dialog open to lock document scroll'
		);

		// In-bounds click on #mobile-cart-dialog must not dismiss it
		await page.evaluate(() => {
			const dialog = document.getElementById('mobile-cart-dialog');
			if (!(dialog instanceof HTMLDialogElement)) throw new Error('Missing mobile cart dialog');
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
			await page.locator('#mobile-cart-dialog[open]').isVisible(),
			true,
			'Expected in-bounds click on #mobile-cart-dialog to keep it open'
		);

		// Backdrop click above bottom sheet dismisses drawer, unlocks scroll, and restores focus
		await page.mouse.click(10, 10);
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterCartBackdrop = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement ===
				document.querySelector('button[aria-controls="mobile-cart-dialog"]')
		}));
		assert.equal(afterCartBackdrop.inlineOverflow, '');
		assert.equal(afterCartBackdrop.focusedTrigger, true);

		// Escape key dismisses mobile cart drawer, unlocks scroll, and restores focus
		await cartTrigger.click();
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterCartEscape = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement ===
				document.querySelector('button[aria-controls="mobile-cart-dialog"]')
		}));
		assert.equal(afterCartEscape.inlineOverflow, '');
		assert.equal(afterCartEscape.focusedTrigger, true);

		// Close button dismisses mobile cart drawer, unlocks scroll, and restores focus
		await cartTrigger.click();
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'visible' });
		await page.locator('#mobile-cart-dialog button[aria-label="Close cart"]').click();
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'hidden' });
		await waitForScrollRelease(page);
		const afterCartCloseBtn = await page.evaluate(() => ({
			inlineOverflow: document.documentElement.style.overflow,
			focusedTrigger:
				document.activeElement ===
				document.querySelector('button[aria-controls="mobile-cart-dialog"]')
		}));
		assert.equal(afterCartCloseBtn.inlineOverflow, '');
		assert.equal(afterCartCloseBtn.focusedTrigger, true);

		// 3. Unmounting while a merch dialog is open releases the document scroll lock via onDestroy
		await cartTrigger.click();
		await page.locator('#mobile-cart-dialog[open]').waitFor({ state: 'visible' });
		assert.equal(await page.evaluate(() => document.documentElement.style.overflow), 'hidden');
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountMerchRoute');
				await fn(payload);
			},
			{
				routeKey: '/merch/checkout',
				pathname: '/merch/checkout',
				data: CHECKOUT_PAGE_DATA,
				cartItems: POPULATED_CART_FIXTURE
			}
		);
		assert.equal(
			await page.evaluate(() => document.documentElement.style.overflow),
			'',
			'Expected onDestroy to release document scroll lock when unmounting with dialog open'
		);

		assert.deepEqual(pageErrors, []);
	} finally {
		await context.close();
	}
});
