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
			import VolunteerNewPage from '/src/routes/volunteer/new/+page.svelte';
			import VolunteerEventDetailPage from '/src/routes/volunteer/[slug]/+page.svelte';
			import CommunicationsStep from '/src/lib/components/volunteer/CommunicationsStep.svelte';

			const ROUTES = {
				'/ride': RidePage,
				'/groups': GroupsPage,
				'/learn/safe-passing-laws': SafePassingLawsPage,
				'/get-involved': GetInvolvedPage,
				'/volunteer/new': VolunteerNewPage,
				'/volunteer/spring-bike-valet': VolunteerEventDetailPage,
				'/volunteer/communications-step': CommunicationsStep
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data, form = null, componentProps = null }) => {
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

				const resolvedProps = componentProps
					? {
							...componentProps,
							...(pathname === '/volunteer/communications-step'
								? {
										onSendImmediateEmail: async (payload) => {
											const response = await fetch('/api/test/send-immediate-email', {
												method: 'POST',
												headers: { 'content-type': 'application/json' },
												body: JSON.stringify(payload)
											});
											const body = await response.json();
											if (!response.ok) {
												throw new Error(body?.error || 'Failed to send email');
											}
											return body;
										}
									}
								: {})
						}
					: form !== null
						? { data, form }
						: { data };

				activeInstance = mount(Component, {
					target: appTarget,
					props: resolvedProps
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
				node.offsetParent !== null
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

test('volunteer signup transfers focus to confirmation heading, updates LiveStatusRegion without duplicate status roles, and wires all five disclosure toggles and alert banners across volunteer flows', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(
		Date.now() + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();
	const longDescription =
		'Join our community bike valet team to welcome riders, tag bicycles securely, and keep the corral running smoothly throughout the festival. '.repeat(
			5
		);

	const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
	try {
		await page.route('**/api/**', async (route) => {
			const reqUrl = new URL(route.request().url());
			const method = route.request().method();
			if (reqUrl.pathname === '/api/v1/volunteer-signups' && method === 'POST') {
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							id: 'signup-1',
							event_id: 'ev-slug-1',
							opportunity_id: 'opp-1',
							volunteer_user_id: 'vol-1',
							volunteer_name: 'Alex Rider',
							volunteer_email: 'rider@example.org',
							status: 'approved'
						}
					})
				});
				return;
			}
			if (reqUrl.pathname === '/api/v1/volunteer-signup-shifts' && method === 'POST') {
				await route.fulfill({
					status: 201,
					contentType: 'application/json',
					body: JSON.stringify({
						data: {
							id: 'assign-1',
							signup_id: 'signup-1',
							shift_id: 'shift-1',
							status: 'approved'
						}
					})
				});
				return;
			}
			if (reqUrl.pathname.startsWith('/api/v1/volunteer-events') && method === 'GET') {
				const pastEvent = {
					id: 'ev-past-1',
					slug: 'fall-bike-valet',
					title: 'Fall Bike Valet',
					summary: 'Previous bike valet event',
					description: 'Full previous description',
					event_start: futureStart,
					event_end: futureEnd,
					timezone: 'America/Phoenix',
					location_name: 'Tempe Beach Park',
					event_type_slug: 'ride',
					status: 'published'
				};
				const isSingle =
					reqUrl.pathname !== '/api/v1/volunteer-events' ||
					reqUrl.searchParams.get('single') === 'true';
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						data: isSingle ? pastEvent : [pastEvent]
					})
				});
				return;
			}
			if (
				reqUrl.pathname === '/api/v1/volunteer-opportunities' ||
				reqUrl.pathname === '/api/v1/volunteer-opportunity-shifts' ||
				reqUrl.pathname === '/api/v1/volunteer-custom-questions' ||
				reqUrl.pathname === '/api/v1/volunteer-event-emails'
			) {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ data: [] })
				});
				return;
			}
			if (reqUrl.pathname === '/api/test/send-immediate-email' && method === 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ sentCount: 5, historyRecorded: true })
				});
				return;
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					ok: true,
					preferences: { volunteer_reminders: false, admin_messages: false }
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'networkidle' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__ROUTE_HARNESS_READY));

		// 1. /volunteer/[slug]: disclosures + signup focus transfer + LiveStatusRegion
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/spring-bike-valet',
					data
				});
			},
			{
				data: {
					user: {
						id: 'vol-1',
						email: 'rider@example.org',
						user_metadata: { full_name: 'Alex Rider' }
					},
					eventFinished: false,
					organizerEmail: 'organizer@example.org',
					hostGroup: null,
					event: {
						id: 'ev-slug-1',
						slug: 'spring-bike-valet',
						title: 'Spring Bike Valet',
						summary: 'Secure bike parking downtown.',
						description: longDescription,
						event_start: futureStart,
						event_end: futureEnd,
						timezone: 'America/Phoenix',
						location_name: 'Tempe Beach Park',
						contact_email: 'organizer@example.org',
						status: 'published'
					},
					opportunities: [
						{
							id: 'opp-1',
							event_id: 'ev-slug-1',
							title: 'Corral Greeter',
							description: longDescription,
							opportunity_type: 'coordination',
							shifts: [
								{
									id: 'shift-1',
									opportunity_id: 'opp-1',
									starts_at: futureStart,
									ends_at: futureEnd,
									timezone: 'America/Phoenix',
									capacity: 6
								}
							]
						}
					],
					customQuestions: [],
					eventSignups: [],
					userSignups: []
				}
			}
		);

		// Overview disclosure
		const overviewBtn = page.locator('button[aria-controls="volunteer-event-overview-details"]');
		assert.equal(await overviewBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await page.locator('#volunteer-event-overview-details').count(), 1);
		await overviewBtn.click();
		assert.equal(await overviewBtn.getAttribute('aria-expanded'), 'true');

		// Opportunity description disclosure
		const oppBtn = page.locator('button[aria-controls="opportunity-description-opp-1"]');
		assert.equal(await oppBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await page.locator('#opportunity-description-opp-1').count(), 1);
		await oppBtn.click();
		assert.equal(await oppBtn.getAttribute('aria-expanded'), 'true');

		// Have a question? disclosure (conditional aria-controls)
		const questionBtn = page.getByRole('button', { name: /Have a question\?/i });
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await questionBtn.getAttribute('aria-controls'), null);
		await questionBtn.click();
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(await questionBtn.getAttribute('aria-controls'), 'volunteer-question-panel');
		assert.equal(await page.locator('#volunteer-question-panel').count(), 1);
		await questionBtn.click();
		assert.equal(await questionBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await questionBtn.getAttribute('aria-controls'), null);

		// Select shift (single shift is auto-selected when only one exists) and submit signup
		const shiftButton = page.locator('button[aria-pressed]').first();
		if ((await shiftButton.getAttribute('aria-pressed')) !== 'true') {
			await shiftButton.click();
		}
		assert.equal(await shiftButton.getAttribute('aria-pressed'), 'true');

		const submitBtn = page.getByRole('button', { name: /Sign me up!/i });
		await submitBtn.click();

		await page.waitForSelector('#signup-success-heading');

		// Verify focus transferred to confirmation heading and no duplicate role="status" on visible confirmation section
		const signupFocusCheck = await page.evaluate(() => {
			const heading = document.getElementById('signup-success-heading');
			const section = heading?.closest('section');
			return {
				activeId: document.activeElement?.id ?? null,
				tabIndex: heading instanceof HTMLElement ? heading.tabIndex : null,
				sectionRole: section?.getAttribute('role') ?? null,
				headingRole: heading?.getAttribute('role') ?? null
			};
		});
		assert.equal(
			signupFocusCheck.activeId,
			'signup-success-heading',
			'Expected document.activeElement to move to #signup-success-heading after signup submission'
		);
		assert.equal(signupFocusCheck.tabIndex, -1);
		assert.equal(signupFocusCheck.sectionRole, null);
		assert.equal(signupFocusCheck.headingRole, null);

		// Verify pre-mounted LiveStatusRegion announces signup confirmation
		await page.waitForFunction(() => {
			const region = document.getElementById('volunteer-signup-live-status');
			return Boolean(region && region.textContent && region.textContent.trim().length > 0);
		});
		const signupLiveText = await page.locator('#volunteer-signup-live-status').textContent();
		assert.ok(signupLiveText && signupLiveText.trim().length > 0);

		// 2. /volunteer/new: Clone Event disclosure + cloneSearchError alert + cloneSuccess LiveStatusRegion
		await page.evaluate(
			async ({ data }) => {
				await /** @type {any} */ (window).__mountRoute({
					pathname: '/volunteer/new',
					data
				});
			},
			{
				data: {
					currentUser: { id: 'organizer-1', email: 'organizer@example.org' },
					hostGroups: [],
					ownerGroupIds: [],
					eventTypes: [{ slug: 'ride', event_type: 'Ride Support', description: 'Support rides' }],
					sponsorshipGroupId: null
				}
			}
		);

		const cloneToggleBtn = page.getByRole('button', { name: /Clone Event|Hide Clone/i });
		assert.equal(await cloneToggleBtn.getAttribute('aria-expanded'), 'false');
		assert.equal(await cloneToggleBtn.getAttribute('aria-controls'), null);
		await cloneToggleBtn.click();
		assert.equal(await cloneToggleBtn.getAttribute('aria-expanded'), 'true');
		assert.equal(
			await cloneToggleBtn.getAttribute('aria-controls'),
			'volunteer-clone-search-panel'
		);
		assert.equal(await page.locator('#volunteer-clone-search-panel').count(), 1);

		// Trigger cloneSearchError (1 char < 2 chars) and verify role="alert"
		await page.locator('#volunteer-clone-search-panel input[type="search"]').fill('a');
		await page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /^Search$/i })
			.click();
		const cloneAlert = page.locator('#volunteer-clone-search-panel p[role="alert"]');
		await cloneAlert.waitFor();
		assert.equal(await cloneAlert.count(), 1);
		assert.match((await cloneAlert.textContent()) || '', /at least two characters/i);

		// Search and clone event -> verify LiveStatusRegion updates and visible text has no role="status"
		await page.locator('#volunteer-clone-search-panel input[type="search"]').fill('Bike');
		await page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /^Search$/i })
			.click();
		const cloneResultBtn = page
			.locator('#volunteer-clone-search-panel')
			.getByRole('button', { name: /Use this event|Clone/i })
			.first();
		await cloneResultBtn.click();

		await page.waitForFunction(() => {
			const region = document.getElementById('volunteer-clone-live-status');
			return Boolean(
				region && region.textContent && /Copied details from/.test(region.textContent)
			);
		});
		const visibleCloneStatusRole = await page.evaluate(() => {
			const visible = Array.from(document.querySelectorAll('header p')).find((node) =>
				/Copied details from/.test(node.textContent || '')
			);
			return visible ? visible.getAttribute('role') : 'missing';
		});
		assert.equal(
			visibleCloneStatusRole,
			null,
			'Visible cloneSuccess text must not duplicate role="status"'
		);

		// 3. CommunicationsStep: merge-tag disclosure + feedback.error alert + feedback.success LiveStatusRegion
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountRoute({
				pathname: '/volunteer/communications-step',
				data: {},
				componentProps: {
					showImmediateEmailOption: true,
					showScheduledEmailsSection: false,
					showCustomQuestionsSection: false,
					showAiComposer: true,
					volunteerCounts: {
						total: 5,
						approved: 5,
						pending: 0,
						waitlisted: 0,
						checkedIn: 0,
						declined: 0
					},
					eventDetails: { title: 'Spring Bike Valet', timezone: 'America/Phoenix' },
					eventEmails: []
				}
			});
		});

		const firstMergeToggle = page.locator('button[aria-label^="Toggle preview for "]').first();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await firstMergeToggle.getAttribute('aria-controls'), null);
		await firstMergeToggle.click();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'true');
		const mergeControlsId = await firstMergeToggle.getAttribute('aria-controls');
		assert.ok(mergeControlsId && mergeControlsId.startsWith('merge-tag-preview-'));
		assert.equal(await page.locator(`#${mergeControlsId}`).count(), 1);
		await firstMergeToggle.click();
		assert.equal(await firstMergeToggle.getAttribute('aria-expanded'), 'false');
		assert.equal(await firstMergeToggle.getAttribute('aria-controls'), null);

		// Submit empty immediate email -> feedback.error exposes role="alert"
		await page.getByRole('button', { name: /Send email now/i }).click();
		const emailErrorAlert = page.locator('p[role="alert"]').first();
		assert.equal(await emailErrorAlert.count(), 1);
		assert.match((await emailErrorAlert.textContent()) || '', /Subject is required/i);

		// Fill subject and body -> send -> LiveStatusRegion announces success without visible role="status"
		await page.locator('#immediate-email-subject').fill('Shift meetup update');
		await page.locator('#immediate-email-body').fill('Meet at the north lawn tent at 8:30 AM.');
		await page.getByRole('button', { name: /Send email now/i }).click();

		await page.waitForFunction(() => {
			const region = document.querySelector('#app [role="status"][aria-live="polite"]');
			return Boolean(
				region && region.textContent && /Email sent to 5 volunteers\./.test(region.textContent)
			);
		});
		const visibleEmailSuccessRole = await page.evaluate(() => {
			const visible = Array.from(document.querySelectorAll('#app p')).find(
				(node) =>
					!node.classList.contains('sr-only') &&
					/Email sent to 5 volunteers\./.test(node.textContent || '')
			);
			return visible ? visible.getAttribute('role') : 'missing';
		});
		assert.equal(
			visibleEmailSuccessRole,
			null,
			'Visible feedback.success text must not duplicate role="status"'
		);
	} finally {
		await page.emulateMedia({ forcedColors: 'none' }).catch(() => {});
		await page.close();
	}
});
