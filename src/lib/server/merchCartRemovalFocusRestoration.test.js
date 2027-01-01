import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const CART_STORAGE_KEY = '3fp_merch_cart_main';

const SVG_PRODUCT_A =
	'data:image/svg+xml,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#18181b"/><rect x="32" y="32" width="192" height="192" fill="#facc15"/></svg>'
	);

const SVG_PRODUCT_B =
	'data:image/svg+xml,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#18181b"/><rect x="32" y="32" width="192" height="192" fill="#7c3aed"/></svg>'
	);

const THREE_ITEM_CART_FIXTURE = [
	{
		variantId: 'var-jersey-m',
		productName: '3 Feet Please Cycling Jersey',
		productImageUrl: SVG_PRODUCT_A,
		variantName: 'M / Hi-Vis Lemon',
		optionValues: { Size: 'M' },
		partnerProvider: 'manual',
		priceCents: 6800,
		quantity: 1
	},
	{
		variantId: 'var-tee-l',
		productName: 'Give People Space Ride Tee',
		productImageUrl: SVG_PRODUCT_B,
		variantName: 'L / Deep Violet',
		optionValues: { Size: 'L' },
		partnerProvider: 'manual',
		priceCents: 3200,
		quantity: 1
	},
	{
		variantId: 'var-cap-os',
		productName: 'Lane Lines Cycling Cap',
		productImageUrl: SVG_PRODUCT_A,
		variantName: 'One Size',
		optionValues: { Fit: 'Adjustable' },
		partnerProvider: 'manual',
		priceCents: 2800,
		quantity: 2
	}
];

const MERCH_PAGE_DATA = {
	isAdmin: false,
	canCheckout: true,
	printfulFulfillmentAvailable: true,
	store: {
		id: 'store-main',
		slug: 'main',
		name: '3 Feet Please Merch',
		printful_store_id: null,
		printful_sync_enabled: false
	},
	products: [
		{
			id: 'prod-jersey-1',
			name: '3 Feet Please Cycling Jersey',
			description: 'Breathable advocacy jersey.',
			image_url: SVG_PRODUCT_A,
			images: [SVG_PRODUCT_A],
			default_partner: 'manual',
			variants: [
				{
					id: 'var-jersey-m',
					name: '3 Feet Please Cycling Jersey / M',
					price_cents: 6800,
					partner_provider: 'manual',
					option_values: { Size: 'M' }
				}
			]
		},
		{
			id: 'prod-tee-2',
			name: 'Give People Space Ride Tee',
			description: 'Heavyweight street tee.',
			image_url: SVG_PRODUCT_B,
			images: [SVG_PRODUCT_B],
			default_partner: 'manual',
			variants: [
				{
					id: 'var-tee-l',
					name: 'Give People Space Ride Tee / L',
					price_cents: 3200,
					partner_provider: 'manual',
					option_values: { Size: 'L' }
				}
			]
		},
		{
			id: 'prod-cap-3',
			name: 'Lane Lines Cycling Cap',
			description: 'Reflective brim cap.',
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
		}
	]
};

const CHECKOUT_PAGE_DATA = {
	isAdmin: false,
	canCheckout: true,
	canceled: false,
	loadError: '',
	printfulFulfillmentAvailable: true,
	stripePublishableKey: '',
	stripeConnectedAccountId: null,
	store: MERCH_PAGE_DATA.store,
	taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
	fulfillmentMethods: [
		{
			id: 'pickup-local',
			name: 'Local Pickup',
			description: 'Pick up at a group ride.',
			base_fee_cents: 0,
			requires_address: false
		}
	],
	prefill: {
		name: 'Alex Cyclist',
		email: 'alex@3fp.org',
		phone: '480-555-0199'
	}
};

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

function findCachedChromiumExecutables() {
	/** @type {string[]} */
	const paths = [];
	const baseDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH || '',
		join(homedir(), '.cache/ms-playwright'),
		'/opt/ms-playwright'
	].filter(Boolean);
	for (const baseDir of baseDirs) {
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir).sort().reverse()) {
			if (entry.startsWith('chromium_headless_shell-')) {
				paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
			} else if (entry.startsWith('chromium-')) {
				paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
				paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
			}
		}
	}
	return paths;
}

/**
 * @param {import('node:test').TestContext} t
 */
async function getBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	const args = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage'
	];
	try {
		sharedBrowser = await chromium.launch({ headless: true, args });
		return sharedBrowser;
	} catch {
		const executablePath = [
			...findCachedChromiumExecutables(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		].find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'merch-cart-removal-focus-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/');
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
			export const navigating = { to: null };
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
		'$env/dynamic/public': `
			export const env = {};
		`,
		'$app/navigation': `
			export async function goto(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState(url) {
				const next = url instanceof URL ? url.toString() : String(url);
				window.history.replaceState(window.history.state, '', next);
				globalThis.__ROUTE_HREF = window.location.href;
			}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export async function preloadData() {}
			export async function preloadCode() {}
		`,
		'$app/forms': `
			export function enhance(form) {
				const onSubmit = (event) => event.preventDefault();
				form?.addEventListener('submit', onSubmit);
				return {
					destroy() {
						form?.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:merch-cart-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import { merchCart } from '#lib/merch/cart';
			import MerchPage from '/src/routes/merch/+page.svelte';
			import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';

			const ROUTES = {
				'/merch': MerchPage,
				'/merch/checkout': MerchCheckoutPage
			};

			let activeInstance = null;

			globalThis.__merchCart = merchCart;
			globalThis.__mountRoute = async ({ pathname, data = null }) => {
				const Component = ROUTES[pathname];
				if (!Component) throw new Error('Unknown route: ' + pathname);
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data ?? {};

				activeInstance = mount(Component, {
					target: appTarget,
					props: { data }
				});
				flushSync();
				await tick();
			};
			globalThis.__ROUTE_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		publicDir: false,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: { '#lib': resolve(ROOT_DIR, 'src/lib') }
		},
		plugins: [
			{
				name: 'merch-cart-focus-virtuals',
				enforce: 'pre',
				resolveId(id) {
					return id in virtualModules ? `\0${id}` : null;
				},
				load(id) {
					return id.startsWith('\0') && id.slice(1) in virtualModules
						? virtualModules[id.slice(1)]
						: null;
				}
			},
			tailwindcss(),
			svelte({ configFile: false, preprocess: vitePreprocess() })
		],
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:merch-cart-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'merch-cart-focus-client.js',
					assetFileNames: 'merch-cart-focus-client.[ext]'
				}
			}
		}
	});

	const outputs = Array.isArray(buildResult)
		? buildResult.flatMap((entry) => ('output' in entry ? entry.output : []))
		: 'output' in buildResult
			? buildResult.output
			: [];
	const jsChunk = outputs.find((item) => item.type === 'chunk');
	const cssAsset = outputs.find(
		(item) =>
			item.type === 'asset' && typeof item.fileName === 'string' && item.fileName.endsWith('.css')
	);
	assert.ok(jsChunk, 'Expected compiled JS chunk');
	assert.ok(cssAsset && cssAsset.type === 'asset', 'Expected compiled CSS asset');

	const html = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
	<head>
		<meta charset="utf-8" />
		<link rel="stylesheet" href="/merch-cart-focus-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/merch-cart-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/merch-cart-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/merch-cart-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		if (req.url === '/api/merch/quote' && req.method === 'POST') {
			let body = '';
			req.on('data', (chunk) => {
				body += chunk;
			});
			req.on('end', () => {
				let subtotalCents = 0;
				try {
					const parsed = JSON.parse(body || '{}');
					const items = Array.isArray(parsed.items) ? parsed.items : [];
					for (const item of items) {
						const fixture = THREE_ITEM_CART_FIXTURE.find((f) => f.variantId === item.variantId);
						subtotalCents +=
							(fixture?.priceCents ?? 2500) * Math.max(1, Number(item.quantity || 1));
					}
				} catch {
					subtotalCents = 0;
				}
				res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
				res.end(
					JSON.stringify({
						subtotalCents,
						manualShippingFeeCents: 0,
						printfulShippingFeeCents: 0,
						taxCents: 0,
						donationCents: 0,
						totalCents: subtotalCents,
						shippingAddressReady: false,
						printful: { addressReady: false, options: [] }
					})
				);
			});
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(html);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object', 'Expected HTTP server address');

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		close: async () => {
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
 * @param {import('playwright').Browser} browser
 * @param {{ width: number, height: number }} viewport
 * @param {{ pathname: string, data: any, cartItems?: any[] }} options
 */
async function openMountedRoute(browser, viewport, { pathname, data, cartItems = [] }) {
	const context = await browser.newContext({ viewport });
	const page = await context.newPage();
	await page.addInitScript(
		({ key, items }) => {
			window.localStorage.setItem(key, JSON.stringify(items));
		},
		{ key: CART_STORAGE_KEY, items: cartItems }
	);
	await page.goto(`${sharedHarness.origin}${pathname}`, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => globalThis.__ROUTE_HARNESS_READY === true);
	await page.evaluate(
		async ({ routePath, routeData }) => {
			await globalThis.__mountRoute({ pathname: routePath, data: routeData });
		},
		{ routePath: pathname, routeData: data }
	);
	return { context, page };
}

test('desktop merch sidebar restores focus across mid-list, last-item, and empty-cart removals', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;

	const { context, page } = await openMountedRoute(
		browser,
		{ width: 1280, height: 900 },
		{
			pathname: '/merch',
			data: MERCH_PAGE_DATA,
			cartItems: THREE_ITEM_CART_FIXTURE
		}
	);

	try {
		const desktopCart = page.locator('section[aria-label="Shopping cart and impact"]');
		await desktopCart.locator('button[data-cart-remove]').nth(1).waitFor({ state: 'visible' });

		// 1. Mid-list removal (index 1 of 3) -> focus moves to surviving Remove button at index 1 (Cap)
		const midRemoveBtn = desktopCart.locator('button[data-cart-remove]').nth(1);
		await midRemoveBtn.focus();
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') === 'Remove Lane Lines Cycling Cap' &&
				document.activeElement?.closest('section[aria-label="Shopping cart and impact"]') !== null
		);

		// 2. Last-item removal (index 1 of 2) -> focus moves to previous surviving Remove button (Jersey)
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') ===
					'Remove 3 Feet Please Cycling Jersey' &&
				document.activeElement?.closest('section[aria-label="Shopping cart and impact"]') !== null
		);

		// 3. Empty-cart removal (index 0 of 1) -> focus moves to desktop Cart heading with tabindex="-1"
		await page.keyboard.press('Enter');

		const emptyFocus = await page.evaluate(() => ({
			tagName: document.activeElement?.tagName,
			tabIndex: document.activeElement?.getAttribute('tabindex'),
			text: document.activeElement?.textContent?.trim(),
			inDesktopCart: Boolean(
				document.activeElement?.closest('section[aria-label="Shopping cart and impact"]')
			)
		}));
		assert.deepEqual(emptyFocus, {
			tagName: 'H2',
			tabIndex: '-1',
			text: 'Cart',
			inDesktopCart: true
		});
	} finally {
		await context.close();
	}
});

test('mobile cart dialog restores focus across mid-list, last-item, and empty-cart removals without escaping modal', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;

	const { context, page } = await openMountedRoute(
		browser,
		{ width: 390, height: 844 },
		{
			pathname: '/merch',
			data: MERCH_PAGE_DATA,
			cartItems: THREE_ITEM_CART_FIXTURE
		}
	);

	try {
		await page.locator('button[aria-controls="mobile-cart-dialog"]').click();
		const dialog = page.locator('#mobile-cart-dialog');
		await dialog.waitFor({ state: 'visible' });

		// 1. Mid-list removal (index 1 of 3) -> focuses next Remove button inside #mobile-cart-dialog
		await dialog.locator('button[data-cart-remove]').nth(1).focus();
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') === 'Remove Lane Lines Cycling Cap' &&
				document.activeElement?.closest('#mobile-cart-dialog') !== null
		);

		// 2. Last-item removal (index 1 of 2) -> focuses surviving Remove button at index 0 inside #mobile-cart-dialog
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') ===
					'Remove 3 Feet Please Cycling Jersey' &&
				document.activeElement?.closest('#mobile-cart-dialog') !== null
		);

		// 3. Empty-cart removal (index 0 of 1) -> focuses Close cart button inside #mobile-cart-dialog
		await page.keyboard.press('Enter');

		const emptyDialogFocus = await page.evaluate(() => {
			const modal = /** @type {HTMLDialogElement | null} */ (
				document.getElementById('mobile-cart-dialog')
			);
			return {
				dialogOpen: Boolean(modal?.open),
				tagName: document.activeElement?.tagName,
				ariaLabel: document.activeElement?.getAttribute('aria-label'),
				inModal: Boolean(document.activeElement?.closest('#mobile-cart-dialog'))
			};
		});
		assert.deepEqual(emptyDialogFocus, {
			dialogOpen: true,
			tagName: 'BUTTON',
			ariaLabel: 'Close cart',
			inModal: true
		});
	} finally {
		await context.close();
	}
});

test('checkout summary restores focus across mid-list, last-item, and empty-cart removals', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;

	const { context, page } = await openMountedRoute(
		browser,
		{ width: 1280, height: 900 },
		{
			pathname: '/merch/checkout',
			data: CHECKOUT_PAGE_DATA,
			cartItems: THREE_ITEM_CART_FIXTURE
		}
	);

	try {
		const summary = page.locator('#checkout-summary');
		await summary.locator('button[data-cart-remove]').nth(1).waitFor({ state: 'visible' });

		// 1. Mid-list removal (index 1 of 3) -> focuses surviving Remove button at index 1 (Cap)
		await summary.locator('button[data-cart-remove]').nth(1).focus();
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') === 'Remove Lane Lines Cycling Cap' &&
				document.activeElement?.closest('#checkout-summary') !== null
		);

		// 2. Last-item removal (index 1 of 2) -> focuses surviving Remove button at index 0 (Jersey)
		await page.keyboard.press('Enter');

		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute('aria-label') ===
					'Remove 3 Feet Please Cycling Jersey' &&
				document.activeElement?.closest('#checkout-summary') !== null
		);

		// 3. Empty-cart removal (index 0 of 1) -> focuses Browse the shop link
		await page.keyboard.press('Enter');

		const emptyCheckoutFocus = await page.evaluate(() => ({
			tagName: document.activeElement?.tagName,
			href: document.activeElement?.getAttribute('href'),
			text: document.activeElement?.textContent?.trim(),
			summaryPresent: Boolean(document.getElementById('checkout-summary'))
		}));
		assert.deepEqual(emptyCheckoutFocus, {
			tagName: 'A',
			href: '/merch',
			text: 'Browse the shop',
			summaryPresent: false
		});
	} finally {
		await context.close();
	}
});

test('programmatic cart removal does not steal focus when active element is outside cart surface', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser) return;

	const { context, page } = await openMountedRoute(
		browser,
		{ width: 1280, height: 900 },
		{
			pathname: '/merch/checkout',
			data: CHECKOUT_PAGE_DATA,
			cartItems: THREE_ITEM_CART_FIXTURE
		}
	);

	try {
		await page.locator('#checkout-summary button[data-cart-remove]').first().waitFor({
			state: 'visible'
		});
		const notesInput = page.locator('#notes');
		await notesInput.focus();

		await page.evaluate(() => {
			globalThis.__merchCart.remove('var-tee-l');
		});
		await page.waitForFunction(
			() => document.querySelectorAll('#checkout-summary button[data-cart-remove]').length === 2
		);

		const activeIdAfterStoreRemove = await page.evaluate(() => document.activeElement?.id || '');
		assert.equal(activeIdAfterStoreRemove, 'notes');

		// Dispatching a synthetic click without moving focus into #checkout-summary must also not steal focus
		await page.evaluate(() => {
			const firstRemove = document.querySelector('#checkout-summary button[data-cart-remove]');
			firstRemove?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		});
		await page.waitForFunction(
			() => document.querySelectorAll('#checkout-summary button[data-cart-remove]').length === 1
		);

		const activeIdAfterSyntheticClick = await page.evaluate(() => document.activeElement?.id || '');
		assert.equal(activeIdAfterSyntheticClick, 'notes');
	} finally {
		await context.close();
	}
});
