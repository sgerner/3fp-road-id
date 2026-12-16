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
		'virtual:route-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RidePage from '/src/routes/ride/+page.svelte';
			import GroupsPage from '/src/routes/groups/+page.svelte';
			import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
			import GetInvolvedPage from '/src/routes/get-involved/+page.svelte';
			import GroupAssetsPage from '/src/routes/groups/[slug]/assets/+page.svelte';
			import GroupAssetShowcase from '/src/lib/components/groups/GroupAssetShowcase.svelte';
			import CoordinatePinPicker from '/src/lib/components/map/CoordinatePinPicker.svelte';
			import HostOrganizationSelector from '/src/lib/components/groups/HostOrganizationSelector.svelte';

			const ROUTES = {
				'/ride': RidePage,
				'/groups': GroupsPage,
				'/learn/safe-passing-laws': SafePassingLawsPage,
				'/get-involved': GetInvolvedPage,
				'/groups/tempe-bicycle-action-group/assets': GroupAssetsPage,
				'/__test/group-asset-showcase': GroupAssetShowcase,
				'/__test/coordinate-pin-picker': CoordinatePinPicker,
				'/__test/host-organization-selector': HostOrganizationSelector
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data = {}, form = null, props = null }) => {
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

				const componentProps = props !== null ? props : form !== null ? { data, form } : { data };
				activeInstance = mount(Component, {
					target: appTarget,
					props: componentProps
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
				node.getClientRects().length > 0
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

/**
 * Verify keyboard Tab focus metrics in dark, light, and forced-colors modes for a single control.
 *
 * @param {import('playwright').Page} page
 * @param {{
 *   selector: string,
 *   expectedOffset: string,
 *   wrapperSelector?: string | null,
 *   label: string
 * }} options
 */
async function assertControlFocusAcrossModes(
	page,
	{ selector, expectedOffset, wrapperSelector = null, label }
) {
	for (const themeClass of ['dark', '']) {
		await page.evaluate((cls) => {
			document.documentElement.className = cls;
		}, themeClass);
		await page.emulateMedia({ forcedColors: 'none' });
		await page.locator('#test-focus-anchor').focus();

		const unfocusedBorder = await page.evaluate(
			({ sel, wrapSel }) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				const borderTarget = wrapSel ? el.closest(wrapSel) : el;
				return borderTarget instanceof HTMLElement
					? getComputedStyle(borderTarget).borderTopColor
					: null;
			},
			{ sel: selector, wrapSel: wrapperSelector }
		);

		await tabIntoControl(page, selector);
		const metrics = await page.evaluate(
			({ sel, wrapSel }) => {
				const el = document.querySelector(sel);
				if (!(el instanceof HTMLElement)) return null;
				const style = getComputedStyle(el);
				const borderTarget = wrapSel ? el.closest(wrapSel) : el;
				const borderStyle =
					borderTarget instanceof HTMLElement ? getComputedStyle(borderTarget) : null;
				return {
					isActive: document.activeElement === el,
					matchesFocusVisible: el.matches(':focus-visible'),
					outlineStyle: style.outlineStyle,
					outlineWidth: style.outlineWidth,
					outlineOffset: style.outlineOffset,
					borderTopColor: borderStyle ? borderStyle.borderTopColor : null
				};
			},
			{ sel: selector, wrapSel: wrapperSelector }
		);

		const mode = themeClass || 'light';
		assert.ok(metrics, `Expected metrics for ${label} (${mode})`);
		assert.equal(metrics.isActive, true, `Expected Tab focus on ${label} (${mode})`);
		assert.equal(
			metrics.matchesFocusVisible,
			true,
			`Expected :focus-visible on ${label} (${mode})`
		);
		assert.equal(metrics.outlineStyle, 'solid', `Expected solid outline on ${label} (${mode})`);
		assert.equal(metrics.outlineWidth, '2px', `Expected 2px outline on ${label} (${mode})`);
		assert.equal(
			metrics.outlineOffset,
			expectedOffset,
			`Expected ${expectedOffset} outline-offset on ${label} (${mode})`
		);
		assert.notEqual(
			metrics.borderTopColor,
			unfocusedBorder,
			`Expected border transition on ${label} (${mode})`
		);
	}

	await page.emulateMedia({ forcedColors: 'active' });
	await tabIntoControl(page, selector);
	const forcedMetrics = await readFocusMetrics(page, selector, false);
	assert.ok(forcedMetrics, `Expected forced-colors metrics for ${label}`);
	assert.equal(forcedMetrics.isActive, true, `Expected Tab focus in forced-colors on ${label}`);
	assert.equal(
		forcedMetrics.matchesFocusVisible,
		true,
		`Expected :focus-visible in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineStyle,
		'solid',
		`Expected solid outline in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineWidth,
		'2px',
		`Expected 2px outline in forced-colors on ${label}`
	);
	assert.equal(
		forcedMetrics.outlineOffset,
		expectedOffset,
		`Expected ${expectedOffset} outline-offset in forced-colors on ${label}`
	);
	await page.emulateMedia({ forcedColors: 'none' });
}

test('secondary location filters on /ride and /groups retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// /ride with text-input State or region (country = '')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/ride', data });
			},
			{ data: RIDE_FIXTURE_DATA }
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="Country"]',
			expectedOffset: '2px',
			label: '/ride Country select'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/ride State or region input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="City"]',
			expectedOffset: '2px',
			label: '/ride City input'
		});

		// /ride with select-dropdown State or region (country = 'US')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/ride', data });
			},
			{
				data: {
					...RIDE_FIXTURE_DATA,
					filters: { ...RIDE_FIXTURE_DATA.filters, country: 'US' }
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/ride State or region select'
		});

		// /groups with text-input State or region (country = '')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/groups', data });
			},
			{ data: GROUPS_FIXTURE_DATA }
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="Country"]',
			expectedOffset: '2px',
			label: '/groups Country select'
		});
		await assertControlFocusAcrossModes(page, {
			selector: 'input[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/groups State or region input'
		});

		// /groups with select-dropdown State or region (country = 'US')
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({ pathname: '/groups', data });
			},
			{
				data: {
					...GROUPS_FIXTURE_DATA,
					filters: { ...GROUPS_FIXTURE_DATA.filters, country: 'US' }
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: 'select[aria-label="State or region"]',
			expectedOffset: '2px',
			label: '/groups State or region select'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('GroupAssetShowcase and /groups/[slug]/assets search inputs retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		const sampleBuckets = [
			{
				slug: 'photos',
				label: 'Photos',
				description: 'Group ride photography',
				assets: [
					{
						id: 'asset-1',
						title: 'Tempe Saturday Rollout',
						description: 'Morning ride photo',
						href: 'https://3fp.org/photo.jpg'
					}
				]
			}
		];

		await page.evaluate(
			async ({ props }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/__test/group-asset-showcase',
					props
				});
			},
			{
				props: {
					slug: 'tempe-bicycle-action-group',
					buckets: sampleBuckets
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: '#resource-search',
			expectedOffset: '-2px',
			wrapperSelector: 'div[class*="focus-within:border-primary-500"]',
			label: 'GroupAssetShowcase #resource-search'
		});

		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/groups/tempe-bicycle-action-group/assets',
					data
				});
			},
			{
				data: {
					group: {
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						logo_url: ''
					},
					buckets: sampleBuckets,
					active_bucket: 'all',
					q: ''
				}
			}
		);
		await assertControlFocusAcrossModes(page, {
			selector: '#group-asset-search',
			expectedOffset: '2px',
			label: '/groups/[slug]/assets #group-asset-search'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});

test('CoordinatePinPicker and HostOrganizationSelector controls retain 2px solid focus-visible outlines in dark, light, and forced-colors modes', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/coordinate-pin-picker',
				props: {
					regionLabel: 'Start location map',
					searchInputId: 'pin-picker-search',
					latitudeInputId: 'pin-picker-lat',
					longitudeInputId: 'pin-picker-lng'
				}
			});
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-search',
			expectedOffset: '-2px',
			label: 'CoordinatePinPicker search input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-lat',
			expectedOffset: '2px',
			label: 'CoordinatePinPicker Latitude input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#pin-picker-lng',
			expectedOffset: '2px',
			label: 'CoordinatePinPicker Longitude input'
		});

		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/__test/host-organization-selector',
				props: {
					inputId: 'host-org-search',
					hostGroups: [
						{
							id: 'grp-tbag',
							name: 'Tempe Bicycle Action Group',
							city: 'Tempe',
							state_region: 'AZ',
							isClaimed: true,
							canManage: false
						}
					],
					sponsorshipGroupId: 'grp-tbag'
				}
			});
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#host-org-search',
			expectedOffset: '-2px',
			wrapperSelector: 'div[class*="focus-within:border-primary-500"]',
			label: 'HostOrganizationSelector combobox input'
		});
		await assertControlFocusAcrossModes(page, {
			selector: '#host-org-search-sponsorship-note',
			expectedOffset: '2px',
			label: 'HostOrganizationSelector sponsorship note textarea'
		});
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});
