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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'route-focus-live-regions-vite-'));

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
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'@stripe/stripe-js': `
			export async function loadStripe() {
				return {
					elements() {
						return {
							create() {
								return {
									mount() {},
									unmount() {},
									destroy() {}
								};
							}
						};
					},
					async confirmPayment() {
						return { error: null };
					}
				};
			}
		`,
		'virtual:route-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RidePage from '/src/routes/ride/+page.svelte';
			import GroupsPage from '/src/routes/groups/+page.svelte';
			import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
			import GetInvolvedPage from '/src/routes/get-involved/+page.svelte';
			import MerchPage from '/src/routes/merch/+page.svelte';
			import MerchCheckoutPage from '/src/routes/merch/checkout/+page.svelte';
			import MerchOrdersPage from '/src/routes/merch/orders/+page.svelte';

			const ROUTES = {
				'/ride': RidePage,
				'/groups': GroupsPage,
				'/learn/safe-passing-laws': SafePassingLawsPage,
				'/get-involved': GetInvolvedPage,
				'/merch': MerchPage,
				'/merch/checkout': MerchCheckoutPage,
				'/merch/orders': MerchOrdersPage
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data, form = null }) => {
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
				globalThis.__PAGE_DATA = data;

				activeInstance = mount(Component, {
					target: appTarget,
					props: form !== null ? { data, form } : { data }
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
				name: 'route-focus-virtuals',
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
				input: 'virtual:route-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'route-focus-client.js',
					assetFileNames: 'route-focus-client.[ext]'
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
		<link rel="stylesheet" href="/route-focus-client.css" />
	</head>
	<body>
		<button id="test-focus-anchor" type="button" style="position:fixed;top:0;left:0;z-index:9999;">Focus anchor</button>
		<div id="app"></div>
		<script type="module" src="/route-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/route-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/route-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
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
 * Focus the element immediately preceding `selector` in DOM tab order and press Tab
 * so Chromium activates `:focus-visible` via keyboard navigation.
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 */
async function tabIntoControl(page, selector) {
	const positioned = await page.evaluate((sel) => {
		const target = document.querySelector(sel);
		if (!(target instanceof HTMLElement)) return false;
		const focusables = Array.from(
			document.querySelectorAll('button, input, textarea, select, a[href], [tabindex]')
		).filter(
			(node) =>
				node instanceof HTMLElement &&
				!node.hasAttribute('disabled') &&
				node.tabIndex >= 0 &&
				(node.offsetParent !== null || node.id === 'test-focus-anchor')
		);
		const idx = focusables.indexOf(target);
		if (idx <= 0) return false;
		const prev = focusables[idx - 1];
		if (!(prev instanceof HTMLElement)) return false;
		prev.focus();
		return true;
	}, selector);
	assert.equal(positioned, true, `Expected preceding focusable control before ${selector}`);
	await page.keyboard.press('Tab');
}

/**
 * Measure computed outline and border metrics for a focused control (and optional wrapper).
 *
 * @param {import('playwright').Page} page
 * @param {string} selector
 * @param {boolean} checkParentBorder
 */
async function readFocusMetrics(page, selector, checkParentBorder) {
	return page.evaluate(
		({ sel, inspectParent }) => {
			const el = document.querySelector(sel);
			if (!(el instanceof HTMLElement)) return null;
			const style = getComputedStyle(el);
			const parentEl = inspectParent ? el.parentElement : null;
			const parentStyle = parentEl instanceof HTMLElement ? getComputedStyle(parentEl) : null;
			return {
				isActive: document.activeElement === el,
				matchesFocusVisible: el.matches(':focus-visible'),
				outlineStyle: style.outlineStyle,
				outlineWidth: style.outlineWidth,
				outlineOffset: style.outlineOffset,
				borderTopColor: style.borderTopColor,
				parentBorderTopColor: parentStyle ? parentStyle.borderTopColor : null
			};
		},
		{ sel: selector, inspectParent: checkParentBorder }
	);
}

const RIDE_FIXTURE_DATA = {
	rides: [],
	totalRides: 0,
	page: 1,
	totalPages: 1,
	pageSize: 24,
	filters: {
		q: '',
		difficulty: 'all',
		needsHost: false,
		host_group_id: '',
		country: '',
		state_region: '',
		city: '',
		sort: '',
		view: 'list',
		page: 1
	},
	difficultyOptions: ['Beginner', 'Casual', 'Challenging', 'Expert'],
	hostGroups: [],
	defaultMonth: '2026-12',
	activeMonth: '2026-12',
	calendarRides: [],
	mapRides: [],
	user: null
};

const GROUPS_FIXTURE_DATA = {
	groups: [],
	totalGroups: 0,
	directoryTotalGroups: 0,
	regionCount: 0,
	filters: {
		q: '',
		country: '',
		state_region: '',
		sort: 'name',
		view: 'list',
		group_type_ids: [],
		riding_discipline_ids: [],
		audience_focus_ids: [],
		skill_level_ids: []
	},
	groupTypes: [],
	ridingDisciplines: [],
	audienceFocuses: [],
	skillLevels: [],
	mapGroups: [],
	user: null
};

const SAFE_PASSING_LAWS_FIXTURE_DATA = {
	article: {
		slug: 'safe-passing-laws',
		title: 'State Safe-Passing Laws'
	},
	siteOrigin: 'https://3fp.org',
	visitorStateCode: ''
};

const GET_INVOLVED_FIXTURE_DATA = {
	opportunities: [
		{
			id: 'opp-ambassador',
			title: 'Local Ambassador',
			description: 'Be a trusted connector for your local cycling community.'
		}
	],
	isAdmin: true,
	user: { id: 'admin-user-1' },
	turnstileEnabled: false,
	prefill: { fullName: '', email: '', phone: '' }
};

test('search bars on /learn/safe-passing-laws, /ride, and /groups retain 2px solid focus-visible outlines in standard and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const cases = [
			{
				pathname: '/learn/safe-passing-laws',
				selector: '#laws-search',
				data: SAFE_PASSING_LAWS_FIXTURE_DATA
			},
			{
				pathname: '/ride',
				selector: 'input[aria-label="Search rides"]',
				data: RIDE_FIXTURE_DATA
			},
			{
				pathname: '/groups',
				selector: 'input[aria-label="Search groups"]',
				data: GROUPS_FIXTURE_DATA
			}
		];

		for (const routeCase of cases) {
			await page.evaluate(
				async ({ pathname, data }) => {
					await /** @type {any} */ (window).__mountRoute({ pathname, data });
				},
				{ pathname: routeCase.pathname, data: routeCase.data }
			);

			for (const themeClass of ['dark', '']) {
				await page.evaluate((cls) => {
					document.documentElement.className = cls;
				}, themeClass);
				await page.emulateMedia({ forcedColors: 'none' });
				await page.locator('#test-focus-anchor').focus();

				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					const parent = el?.parentElement;
					return parent instanceof HTMLElement ? getComputedStyle(parent).borderTopColor : null;
				}, routeCase.selector);

				await tabIntoControl(page, routeCase.selector);
				const standardMetrics = await readFocusMetrics(page, routeCase.selector, true);
				assert.ok(standardMetrics, `Expected search input on ${routeCase.pathname}`);
				assert.equal(standardMetrics.isActive, true, `Expected Tab focus on ${routeCase.pathname}`);
				assert.equal(
					standardMetrics.matchesFocusVisible,
					true,
					`Expected :focus-visible on ${routeCase.pathname}`
				);
				assert.equal(
					standardMetrics.outlineStyle,
					'solid',
					`Expected solid outline on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.equal(
					standardMetrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.equal(
					standardMetrics.outlineOffset,
					'-2px',
					`Expected -2px outline-offset on ${routeCase.pathname} (${themeClass || 'light'})`
				);
				assert.notEqual(
					standardMetrics.parentBorderTopColor,
					unfocusedBorder,
					`Expected focus-within border transition on ${routeCase.pathname} (${themeClass || 'light'})`
				);
			}

			await page.emulateMedia({ forcedColors: 'active' });
			await tabIntoControl(page, routeCase.selector);
			const forcedMetrics = await readFocusMetrics(page, routeCase.selector, true);
			assert.ok(forcedMetrics, `Expected forced-colors metrics on ${routeCase.pathname}`);
			assert.equal(
				forcedMetrics.isActive,
				true,
				`Expected Tab focus in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors mode on ${routeCase.pathname}`
			);
			assert.equal(
				forcedMetrics.outlineOffset,
				'-2px',
				`Expected -2px outline-offset in forced-colors mode on ${routeCase.pathname}`
			);
		}
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/get-involved inputs retain 2px solid focus-visible outlines in standard and forced-colors modes and feedback banners expose live-region roles', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(
			async ({ data, form }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/get-involved',
					data,
					form
				});
			},
			{
				data: GET_INVOLVED_FIXTURE_DATA,
				form: {
					interestError: 'Please check your email address.',
					interestSuccess: 'Thanks! We received your interest and will follow up soon.',
					createOpportunityError: 'Title is required.',
					createOpportunitySuccess: 'Volunteer opportunity posted.'
				}
			}
		);

		const inputSelectors = ['#fullName', '#email', '#phone', '#message', '#title', '#description'];

		// 1. Standard mode (dark and light): 2px solid outline + preserved focus:border-primary-500 transition
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of inputSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus:border-primary-500 transition on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		// 2. Forced-colors mode: all 6 inputs retain a 2px solid outline
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of inputSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}

		await page.emulateMedia({ forcedColors: 'none' });

		// 3. Verify live-region ARIA roles on Express Interest and Admin feedback banners
		const bannerChecks = await page.evaluate(() => {
			/**
			 * @param {string} text
			 */
			const findBanner = (text) => {
				const el = Array.from(document.querySelectorAll('div')).find(
					(node) => node.textContent?.trim() === text
				);
				if (!(el instanceof HTMLElement)) return null;
				return {
					role: el.getAttribute('role'),
					ariaLive: el.getAttribute('aria-live')
				};
			};
			return {
				interestError: findBanner('Please check your email address.'),
				interestSuccess: findBanner('Thanks! We received your interest and will follow up soon.'),
				createOpportunityError: findBanner('Title is required.'),
				createOpportunitySuccess: findBanner('Volunteer opportunity posted.')
			};
		});

		assert.deepEqual(bannerChecks.interestError, {
			role: 'alert',
			ariaLive: null
		});
		assert.deepEqual(bannerChecks.interestSuccess, {
			role: 'status',
			ariaLive: 'polite'
		});
		assert.deepEqual(bannerChecks.createOpportunityError, {
			role: 'alert',
			ariaLive: null
		});
		assert.deepEqual(bannerChecks.createOpportunitySuccess, {
			role: 'status',
			ariaLive: 'polite'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

const MERCH_STOREFRONT_ERROR_FIXTURE_DATA = {
	products: [],
	loadError: 'Unable to load store items right now.',
	isAdmin: false,
	printfulFulfillmentAvailable: true,
	user: null
};

const MERCH_ORDERS_FIXTURE_DATA = {
	authRequired: true,
	user: null,
	orders: [],
	guestOrder: null,
	guestLookupError: '',
	error: ''
};

const MERCH_CHECKOUT_FIXTURE_DATA = {
	canCheckout: true,
	canceled: false,
	loadError: '',
	printfulFulfillmentAvailable: true,
	stripePublishableKey: 'pk_test_merch_accessibility',
	fulfillmentMethods: [
		{
			id: 'method-usps-ship',
			name: 'USPS Shipping',
			shipping_speed_label: '3-5 business days',
			description: 'Shipped via USPS.',
			requires_address: true
		}
	],
	user: null
};

const MERCH_CHECKOUT_CART_SEED = [
	{
		variantId: 'variant-sticker-pack',
		productName: '3FP Sticker Pack',
		productImageUrl: '',
		variantName: 'Standard',
		optionValues: {},
		partnerProvider: 'manual',
		priceCents: 1200,
		quantity: 1
	}
];

test('/merch exposes role="alert" on data.loadError and /merch/orders retains 2px solid focus-visible outlines', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. /merch storefront data.loadError banner exposes role="alert"
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/merch', data });
			},
			{ data: MERCH_STOREFRONT_ERROR_FIXTURE_DATA }
		);

		const loadErrorRole = await page.evaluate(() => {
			const el = Array.from(document.querySelectorAll('div')).find(
				(node) => node.textContent?.trim() === 'Unable to load store items right now.'
			);
			return el instanceof HTMLElement ? el.getAttribute('role') : null;
		});
		assert.equal(loadErrorRole, 'alert', 'Expected role="alert" on /merch data.loadError banner');

		// 2. /merch/orders lookup fields retain 2px solid focus-visible outlines
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/merch/orders',
					data,
					form: null
				});
			},
			{ data: MERCH_ORDERS_FIXTURE_DATA }
		);

		const orderSelectors = ['#lookup_order_number', '#lookup_email'];

		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of orderSelectors) {
				await page.locator('#test-focus-anchor').focus();
				const unfocusedBorder = await page.evaluate((sel) => {
					const el = document.querySelector(sel);
					return el instanceof HTMLElement ? getComputedStyle(el).borderTopColor : null;
				}, selector);

				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
				assert.notEqual(
					metrics.borderTopColor,
					unfocusedBorder,
					`Expected focus:border-primary-500 transition on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of orderSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('/merch/checkout retains 2px solid focus-visible outlines (including invalid fields) and announces quoteLoading and submitSuccess via LiveStatusRegion', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	let quoteDelayMs = 0;
	try {
		await page.route('**/api/merch/quote', async (route) => {
			if (quoteDelayMs > 0) {
				await new Promise((resolveDelay) => setTimeout(resolveDelay, quoteDelayMs));
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					quote: {
						quoteToken: 'qt_test_1',
						quoteVersion: 'qv_test_1',
						quoteExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
						currency: 'usd',
						subtotalCents: 1200,
						manualShippingCents: 500,
						printfulShippingCents: 0,
						shippingCents: 500,
						donationCents: 0,
						taxCents: 0,
						totalCents: 1700,
						manual: {
							selectedMethod: MERCH_CHECKOUT_FIXTURE_DATA.fulfillmentMethods[0]
						}
					}
				})
			});
		});

		await page.route('**/api/merch/create-payment-intent', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					paymentIntentId: 'pi_test_merch_a11y',
					clientSecret: 'pi_test_merch_a11y_secret',
					publishableKey: 'pk_test_merch_accessibility',
					connectedAccountId: 'acct_test_merch_a11y',
					returnUrl: 'http://127.0.0.1/merch/confirmation',
					amountCents: 1700,
					currency: 'usd',
					quoteVersion: 'qv_test_1',
					quoteExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
					quoteToken: 'qt_test_1'
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate((cartItems) => {
			window.localStorage.setItem('3fp_merch_cart_main', JSON.stringify(cartItems));
		}, MERCH_CHECKOUT_CART_SEED);

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/merch/checkout', data });
			},
			{ data: MERCH_CHECKOUT_FIXTURE_DATA }
		);

		await page.locator('#customer_name').waitFor({ state: 'visible' });

		// 1. Verify pre-mounted LiveStatusRegion exists before status transitions
		const initialLiveRegion = await page.evaluate(() => {
			const el = document.getElementById('merch-checkout-live-status');
			if (!(el instanceof HTMLElement)) return null;
			return {
				role: el.getAttribute('role'),
				ariaLive: el.getAttribute('aria-live'),
				ariaAtomic: el.getAttribute('aria-atomic'),
				text: el.textContent?.trim() ?? ''
			};
		});
		assert.deepEqual(initialLiveRegion, {
			role: 'status',
			ariaLive: 'polite',
			ariaAtomic: 'true',
			text: ''
		});

		// 2. Verify Combobox.Trigger classes have focus-visible outline and no outline-none
		const triggerClasses = await page.evaluate(() => {
			const el = document.querySelector('button[aria-label="Toggle state options"]');
			return el instanceof HTMLElement ? el.className : '';
		});
		assert.ok(
			triggerClasses.includes('focus-visible:outline-2') &&
				triggerClasses.includes('focus-visible:outline-offset-2') &&
				triggerClasses.includes('focus-visible:outline-primary-500'),
			`Expected focus-visible outline classes on Combobox.Trigger, got: ${triggerClasses}`
		);
		assert.ok(
			!triggerClasses.includes('focus:outline-none') &&
				!triggerClasses.includes('focus-visible:outline-none'),
			`Expected no outline-none classes on Combobox.Trigger, got: ${triggerClasses}`
		);

		const checkoutFieldSelectors = [
			'#customer_name',
			'#customer_email',
			'#customer_phone',
			'#manual_method',
			'#line1',
			'#line2',
			'#city',
			'#state',
			'#postal',
			'#donation',
			'#notes'
		];

		// 3. Standard mode (dark and light): all 11 checkout fields render 2px solid outline with 2px offset
		for (const themeClass of ['dark', '']) {
			await page.evaluate((cls) => {
				document.documentElement.className = cls;
			}, themeClass);
			await page.emulateMedia({ forcedColors: 'none' });

			for (const selector of checkoutFieldSelectors) {
				await page.locator('#test-focus-anchor').focus();
				await tabIntoControl(page, selector);
				const metrics = await readFocusMetrics(page, selector, false);
				assert.ok(metrics, `Expected ${selector} metrics`);
				assert.equal(metrics.isActive, true, `Expected Tab focus on ${selector}`);
				assert.equal(metrics.matchesFocusVisible, true, `Expected :focus-visible on ${selector}`);
				assert.equal(
					metrics.outlineStyle,
					'solid',
					`Expected solid outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineWidth,
					'2px',
					`Expected 2px outline on ${selector} (${themeClass || 'light'})`
				);
				assert.equal(
					metrics.outlineOffset,
					'2px',
					`Expected 2px outline-offset on ${selector} (${themeClass || 'light'})`
				);
			}
		}

		// 4. Forced-colors mode: all 11 checkout fields retain 2px solid outline with 2px offset
		await page.emulateMedia({ forcedColors: 'active' });
		for (const selector of checkoutFieldSelectors) {
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected forced-colors metrics for ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus in forced-colors on ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineStyle,
				'solid',
				`Expected solid outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineWidth,
				'2px',
				`Expected 2px outline in forced-colors on ${selector}`
			);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset in forced-colors on ${selector}`
			);
		}
		await page.emulateMedia({ forcedColors: 'none' });

		// 5. Invalid #state and #postal keep border-error-500! and still render 2px solid focus outline
		await page.locator('#state').fill('ZZ');
		await page.locator('#state').blur();
		await page.locator('#postal').fill('123');
		await page.locator('#postal').blur();

		for (const selector of ['#state', '#postal']) {
			const invalidClassCheck = await page.evaluate((sel) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				return {
					hasErrorBorder: el.className.includes('border-error-500!'),
					ariaInvalid: el.getAttribute('aria-invalid')
				};
			}, selector);
			assert.deepEqual(
				invalidClassCheck,
				{ hasErrorBorder: true, ariaInvalid: 'true' },
				`Expected invalid state and border-error-500! on ${selector}`
			);

			await page.locator('#test-focus-anchor').focus();
			await tabIntoControl(page, selector);
			const metrics = await readFocusMetrics(page, selector, false);
			assert.ok(metrics, `Expected invalid focus metrics on ${selector}`);
			assert.equal(metrics.isActive, true, `Expected Tab focus on invalid ${selector}`);
			assert.equal(
				metrics.matchesFocusVisible,
				true,
				`Expected :focus-visible on invalid ${selector}`
			);
			assert.equal(metrics.outlineStyle, 'solid', `Expected solid outline on invalid ${selector}`);
			assert.equal(metrics.outlineWidth, '2px', `Expected 2px outline on invalid ${selector}`);
			assert.equal(
				metrics.outlineOffset,
				'2px',
				`Expected 2px outline-offset on invalid ${selector}`
			);
		}

		// 6. LiveStatusRegion announces quoteLoading and submitSuccess while visual banners stay presentational
		await page.locator('#customer_name').fill('Jane Rider');
		await page.locator('#customer_email').fill('jane@example.com');
		await page.locator('#line1').fill('123 Main St');
		await page.locator('#city').fill('Portland');
		await page.locator('#state').fill('OR');
		await page.locator('#state').blur();
		await page.locator('#postal').fill('97201');
		await page.locator('#postal').blur();

		// Trigger a delayed quote refresh so quoteLoading stays active past the 300ms LiveStatusRegion debounce
		quoteDelayMs = 600;
		await page.locator('#donation').fill('5');

		await page.waitForFunction(
			() =>
				document.getElementById('merch-checkout-live-status')?.textContent?.trim() ===
				'Updating totals…',
			undefined,
			{ timeout: 5000 }
		);

		const loadingBannerSemantics = await page.evaluate(() => {
			const span = Array.from(document.querySelectorAll('span')).find(
				(node) => node.textContent?.trim() === 'Updating totals…'
			);
			const banner = span?.parentElement;
			const liveRegion = document.getElementById('merch-checkout-live-status');
			return {
				bannerRole: banner?.getAttribute('role') ?? null,
				bannerAriaLive: banner?.getAttribute('aria-live') ?? null,
				liveBusy: liveRegion?.getAttribute('aria-busy') ?? null
			};
		});
		assert.deepEqual(loadingBannerSemantics, {
			bannerRole: null,
			bannerAriaLive: null,
			liveBusy: 'true'
		});

		// Wait for quoteLoading to finish and live status to clear
		await page.waitForFunction(
			() =>
				document.getElementById('merch-checkout-live-status')?.textContent?.trim() === '' &&
				document.getElementById('merch-checkout-live-status')?.getAttribute('aria-busy') === null,
			undefined,
			{ timeout: 5000 }
		);

		quoteDelayMs = 0;

		// Submit checkout to load Stripe payment element and trigger submitSuccess
		const submitBtn = page
			.locator(
				'#merch-checkout-form button[type="submit"], button[form="merch-checkout-form"][type="submit"]'
			)
			.first();
		await submitBtn.click();

		try {
			await page.waitForFunction(
				() =>
					document.getElementById('merch-checkout-live-status')?.textContent?.trim() ===
					'Secure payment form loaded below.',
				undefined,
				{ timeout: 5000 }
			);
		} catch (error) {
			const debugState = await page.evaluate(() => ({
				liveText: document.getElementById('merch-checkout-live-status')?.textContent?.trim() ?? '',
				alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((el) =>
					el.textContent?.trim()
				),
				btnText: document
					.querySelector('button[form="merch-checkout-form"][type="submit"]')
					?.textContent?.trim()
			}));
			throw new Error(`submitSuccess not announced: ${JSON.stringify(debugState)}`, {
				cause: error
			});
		}

		const successBannerSemantics = await page.evaluate(() => {
			const span = Array.from(document.querySelectorAll('span')).find(
				(node) => node.textContent?.trim() === 'Secure payment form loaded below.'
			);
			const banner = span?.parentElement;
			return {
				bannerExists: Boolean(banner),
				bannerRole: banner?.getAttribute('role') ?? null,
				bannerAriaLive: banner?.getAttribute('aria-live') ?? null
			};
		});
		assert.deepEqual(successBannerSemantics, {
			bannerExists: true,
			bannerRole: null,
			bannerAriaLive: null
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});
