import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite, createServer as createViteServer } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const MIN_TOUCH_TARGET_PX = 44;
const MIN_AA_CONTRAST = 4.5;

const SVG_RIDE_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#155e75"/><circle cx="160" cy="100" r="48" fill="#f6f8fc"/></svg>'
	);

/**
 * Builds deterministic current-month rides with >8 total rides (so pagination renders)
 * and >2 rides on day 15 (so `button.more` and the day modal render in Calendar view).
 */
function buildCurrentMonthRides() {
	const now = new Date();
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, '0');
	const group = {
		id: '11111111-2222-4333-8444-555555555555',
		slug: 'tempe-bicycle-action-group',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		zip_code: '85281'
	};

	const specs = [
		{
			day: '15',
			hour: '15:30',
			slug: 'tempe-coffee-spin',
			title: 'Tempe Coffee Spin With Extra Long Community Title',
			difficulty: 'Casual'
		},
		{
			day: '15',
			hour: '18:30',
			slug: 'canal-path-cruiser',
			title: 'Western Canal Path Cruiser Across Downtown Tempe',
			difficulty: 'Beginner'
		},
		{
			day: '15',
			hour: '21:30',
			slug: 'papago-sunset-loop',
			title: 'Papago Sunset Loop',
			difficulty: 'Intermediate'
		},
		{
			day: '15',
			hour: '23:00',
			slug: 'mill-ave-night-roll',
			title: 'Mill Avenue Night Roll',
			difficulty: 'Advanced'
		},
		{
			day: '16',
			hour: '16:00',
			slug: 'rio-salado-morning',
			title: 'Rio Salado Morning Spin',
			difficulty: 'Casual'
		},
		{
			day: '17',
			hour: '17:00',
			slug: 'mitchell-park-roll',
			title: 'Mitchell Park Neighborhood Roll',
			difficulty: 'Beginner'
		},
		{
			day: '18',
			hour: '18:00',
			slug: 'scottsdale-greenbelt',
			title: 'Scottsdale Greenbelt Tempo',
			difficulty: 'Intermediate'
		},
		{
			day: '19',
			hour: '16:30',
			slug: 'south-mountain-climb',
			title: 'South Mountain Summit Climb',
			difficulty: 'Advanced'
		},
		{
			day: '20',
			hour: '15:00',
			slug: 'kiwanis-family-loop',
			title: 'Kiwanis Park Family Loop',
			difficulty: 'Casual'
		},
		{
			day: '21',
			hour: '17:30',
			slug: 'mesa-canal-social',
			title: 'Mesa Canal Evening Social',
			difficulty: 'Beginner'
		}
	];

	return specs.map((spec, index) => ({
		id: `ride-touch-${index + 1}`,
		slug: spec.slug,
		title: spec.title,
		summary: `Community group ride #${index + 1} in Tempe, AZ.`,
		startLocationName: 'Tempe Beach Park',
		startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
		startLatitude: 33.4323,
		startLongitude: -111.9428,
		nextOccurrenceStart: `${year}-${month}-${spec.day}T${spec.hour}:00Z`,
		nextOccurrenceEnd: `${year}-${month}-${spec.day}T23:59:00Z`,
		timezone: 'America/Phoenix',
		imageUrls: [SVG_RIDE_IMAGE],
		difficultyLevels: [{ name: spec.difficulty }],
		group
	}));
}

function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		join(homedir(), '.cache/ms-playwright')
	].filter(Boolean);
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !existsSync(baseDir)) continue;
		try {
			const entries = readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell'));
				} else if (entry.startsWith('chromium-')) {
					paths.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function launchChromiumOrSkip(t) {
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
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright rendering test');
			return null;
		}
		return chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
	}
}

/**
 * Parses a CSS `rgb(...)` or `rgba(...)` color string into channel values.
 *
 * @param {string} raw
 * @returns {{ r: number, g: number, b: number, a: number }}
 */
function parseCssColor(raw) {
	const match = raw.match(
		/rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:(?:\s*,\s*|\s*\/\s*)([\d.]+))?\s*\)/i
	);
	if (!match) {
		throw new Error(`Unsupported CSS color format: ${raw}`);
	}
	return {
		r: Number(match[1]),
		g: Number(match[2]),
		b: Number(match[3]),
		a: match[4] === undefined ? 1 : Number(match[4])
	};
}

/**
 * Composites a foreground RGBA color over an opaque RGB background.
 *
 * @param {{ r: number, g: number, b: number, a: number }} fg
 * @param {{ r: number, g: number, b: number, a: number }} bg
 * @returns {{ r: number, g: number, b: number, a: number }}
 */
function compositeOver(fg, bg) {
	const alpha = Math.max(0, Math.min(1, fg.a));
	return {
		r: fg.r * alpha + bg.r * (1 - alpha),
		g: fg.g * alpha + bg.g * (1 - alpha),
		b: fg.b * alpha + bg.b * (1 - alpha),
		a: 1
	};
}

/**
 * Computes WCAG 2.1 relative luminance for an RGB color (0..255).
 *
 * @param {{ r: number, g: number, b: number }} rgb
 */
function relativeLuminance(rgb) {
	const toLinear = (/** @type {number} */ channel) => {
		const c = channel / 255;
		return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

/**
 * Computes WCAG 2.1 contrast ratio between two opaque RGB colors.
 *
 * @param {{ r: number, g: number, b: number }} a
 * @param {{ r: number, g: number, b: number }} b
 */
function contrastRatio(a, b) {
	const l1 = relativeLuminance(a);
	const l2 = relativeLuminance(b);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Measures all visible interactive controls on the page and checks horizontal overflow.
 *
 * @param {import('playwright').Page} page
 * @param {string} stateLabel
 */
async function assertAllVisibleInteractiveControlsMeet44Px(page, stateLabel) {
	const audit = await page.evaluate(() => {
		const controls = Array.from(document.querySelectorAll('button, a[href], input, select'));
		/** @type {Array<{ selector: string, text: string, width: number, height: number }>} */
		const visible = [];
		for (const el of controls) {
			if (!(el instanceof HTMLElement)) continue;
			if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
			const rect = el.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			const classes = el.className ? `.${String(el.className).trim().split(/\s+/).join('.')}` : '';
			visible.push({
				selector: `${el.tagName.toLowerCase()}${classes}`,
				text: (
					el.getAttribute('aria-label') ||
					el.textContent ||
					el.getAttribute('placeholder') ||
					''
				)
					.trim()
					.slice(0, 40),
				width: Number(rect.width.toFixed(2)),
				height: Number(rect.height.toFixed(2))
			});
		}
		return {
			scrollWidth: document.documentElement.scrollWidth,
			innerWidth: window.innerWidth,
			coarsePointer: window.matchMedia('(pointer: coarse)').matches,
			visible
		};
	});

	assert.equal(
		audit.coarsePointer,
		true,
		`[${stateLabel}] expected (pointer: coarse) media query to match`
	);
	assert.ok(
		audit.scrollWidth <= audit.innerWidth,
		`[${stateLabel}] horizontal overflow detected: scrollWidth=${audit.scrollWidth} > innerWidth=${audit.innerWidth}`
	);
	assert.ok(audit.visible.length > 0, `[${stateLabel}] expected visible interactive controls`);

	const failures = audit.visible.filter(
		(item) => item.width < MIN_TOUCH_TARGET_PX || item.height < MIN_TOUCH_TARGET_PX
	);
	assert.deepEqual(
		failures,
		[],
		`[${stateLabel}] interactive controls below ${MIN_TOUCH_TARGET_PX}px: ${JSON.stringify(failures)}`
	);
}

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;

/**
 * @param {{ skip: (msg?: string) => void }} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
	sharedBrowser = await launchChromiumOrSkip(t);
	return sharedBrowser;
}

/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

before(async () => {
	const rides = buildCurrentMonthRides();

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/ride/widget/frame');
				},
				get data() {
					return globalThis.__PAGE_DATA ?? {};
				},
				error: null
			};
			export const navigating = { to: null };
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/environment': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/navigation': `
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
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
		'virtual:noop-theme-loader': `
			export async function loadThemeStyles() {}
		`,
		'virtual:ride-widget-touch-entry': `
			import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';

			const pageData = window.__INITIAL_PAGE_DATA;
			globalThis.__PAGE_DATA = pageData;
			const appTarget = document.getElementById('app');

			const widgetLeaf = createRawSnippet(() => ({
				render: () => '<div data-standalone-widget-leaf></div>',
				setup(target) {
					const leaf = mount(RideWidgetFramePage, {
						target,
						props: { data: pageData }
					});
					return () => unmount(leaf);
				}
			}));

			flushSync(() => {
				mount(RootLayout, {
					target: appTarget,
					props: {
						data: {
							user: null,
							userProfile: null,
							claimedCodes: [],
							ownedGroups: [],
							isAdmin: false,
							canManageSms: false,
							turnstileEnabled: false,
							isMicrosite: false
						},
						children: widgetLeaf
					}
				});
			});
			window.__WIDGET_ROUTE_READY = true;
		`
	};

	const virtualPlugin = {
		name: 'ride-widget-touch-virtual-entries',
		resolveId(/** @type {string} */ id) {
			if (id === '#lib/themeLoader' || id.endsWith('/src/lib/themeLoader.js')) {
				return '\0virtual:noop-theme-loader';
			}
			if (id in virtualModules) return `\0${id}`;
			return null;
		},
		load(/** @type {string} */ id) {
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in virtualModules) return virtualModules[key];
			}
			return null;
		}
	};

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'ride-widget-touch-client-vite-'));
	const ssrCacheDir = mkdtempSync(join(tmpdir(), 'ride-widget-touch-ssr-vite-'));

	const ssrVite = await createViteServer({
		root: ROOT_DIR,
		cacheDir: ssrCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		optimizeDeps: { noDiscovery: true },
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [virtualPlugin],
		server: { middlewareMode: true, hmr: false, ws: false, watch: null }
	});

	/** @type {(args: { url: URL, fetch: typeof fetch }) => Promise<any>} */
	let loadRideWidgetFrame;
	try {
		const widgetServerMod = await ssrVite.ssrLoadModule(
			'/src/routes/ride/widget/frame/+page.server.js'
		);
		loadRideWidgetFrame = widgetServerMod.load;
	} finally {
		await ssrVite.close();
		rmSync(ssrCacheDir, { recursive: true, force: true });
	}

	let clientBuildResult;
	try {
		clientBuildResult = await buildVite({
			root: ROOT_DIR,
			cacheDir: clientCacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:ride-widget-touch-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});
	} finally {
		rmSync(clientCacheDir, { recursive: true, force: true });
	}

	const clientOutputs = Array.isArray(clientBuildResult)
		? clientBuildResult[0].output
		: 'output' in clientBuildResult
			? clientBuildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of clientOutputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	if (!harnessJs || !harnessCss) {
		throw new Error('Expected in-memory harness.js and harness.css build outputs');
	}
	clientBuildResult = null;

	/** @type {typeof fetch} */
	const localFetch = async (input) => {
		const parsed = new URL(String(input), 'http://127.0.0.1');
		if (parsed.pathname === '/api/rides') {
			return new Response(JSON.stringify({ data: rides }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
	};

	const server = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');

			if (url.pathname === '/__harness.js') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/javascript; charset=utf-8');
				res.end(harnessJs);
				return;
			}
			if (url.pathname === '/__harness.css') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/css; charset=utf-8');
				res.end(harnessCss);
				return;
			}
			if (url.pathname === '/api/rides') {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json; charset=utf-8');
				res.end(JSON.stringify({ data: rides }));
				return;
			}
			if (url.pathname === '/ride/widget/frame') {
				const loadedPageData = await loadRideWidgetFrame({ url, fetch: localFetch });
				const serialized = JSON.stringify(loadedPageData).replace(/</g, '\\u003c');
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(`<!doctype html>
<html lang="en" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>
		window.__INITIAL_PAGE_DATA = ${serialized};
	</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`);
				return;
			}

			res.statusCode = 404;
			res.end('Not found');
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err instanceof Error ? err.stack || err.message : err));
		}
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Expected TCP server address');
	}

	sharedHarness = {
		origin: `http://127.0.0.1:${address.port}`,
		async close() {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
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
 * Navigates to `/ride/widget/frame` with the given query string and waits for mount.
 *
 * @param {import('playwright').Page} page
 * @param {string} query
 */
async function openWidgetFrame(page, query) {
	if (!sharedHarness) throw new Error('Harness not initialized');
	await page.goto(`${sharedHarness.origin}/ride/widget/frame${query}`, {
		waitUntil: 'domcontentloaded'
	});
	await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__WIDGET_ROUTE_READY), {
		timeout: 15000
	});
}

test('coarse-pointer phone (390x844) and tablet (768x1024, 600x900 compact) meet 44px touch targets with zero overflow and no calendar clipping', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const viewports = [
		{
			name: 'phone-390x844',
			width: 390,
			height: 844,
			query: '?theme=light&filters=1&add=1',
			expectTable: false
		},
		{
			name: 'tablet-768x1024',
			width: 768,
			height: 1024,
			query: '?theme=light&filters=1&add=1',
			expectTable: true
		},
		{
			name: 'tablet-600x900-compact',
			width: 600,
			height: 900,
			query: '?theme=light&filters=1&add=1&density=compact',
			expectTable: true
		}
	];

	for (const vp of viewports) {
		const context = await browser.newContext({
			viewport: { width: vp.width, height: vp.height },
			hasTouch: true,
			isMobile: true
		});
		const page = await context.newPage();

		try {
			await openWidgetFrame(page, vp.query);

			// 1. Default list + pagination + header + legend chips + filters + footer
			await page.waitForSelector('.pagination button');
			await assertAllVisibleInteractiveControlsMeet44Px(page, `${vp.name}:list`);

			// 2. Search clear + custom date inputs
			const searchInput = page.locator('.field.search input');
			await searchInput.fill('Tempe');
			await page.waitForSelector('.search-clear');
			await page.locator('.widget-filters select').selectOption('custom');
			await page.waitForSelector('input[type="date"]');
			await assertAllVisibleInteractiveControlsMeet44Px(page, `${vp.name}:filters-active`);

			// Confirm .search-clear fits inside .search-input-wrap without clipping search input
			const searchWrapMetrics = await page.evaluate(() => {
				const wrap = document.querySelector('.search-input-wrap');
				const input = document.querySelector('.field.search input');
				const clear = document.querySelector('.search-clear');
				if (
					!(wrap instanceof HTMLElement) ||
					!(input instanceof HTMLElement) ||
					!(clear instanceof HTMLElement)
				) {
					return null;
				}
				const wrapRect = wrap.getBoundingClientRect();
				const inputRect = input.getBoundingClientRect();
				const clearRect = clear.getBoundingClientRect();
				return {
					wrapRight: wrapRect.right,
					clearRight: clearRect.right,
					clearLeft: clearRect.left,
					inputWidth: inputRect.width,
					inputRight: inputRect.right
				};
			});
			assert.ok(searchWrapMetrics, `[${vp.name}] expected search wrap metrics`);
			assert.ok(
				searchWrapMetrics.clearRight <= searchWrapMetrics.wrapRight + 1,
				`[${vp.name}] .search-clear overflows .search-input-wrap`
			);
			assert.ok(
				searchWrapMetrics.inputWidth >= 80 &&
					searchWrapMetrics.inputRight <= searchWrapMetrics.clearLeft + 1,
				`[${vp.name}] search input clipped by .search-clear: ${JSON.stringify(searchWrapMetrics)}`
			);

			// 3. Empty state (.empty-clear)
			await searchInput.fill('nonexistent-ride-query-xyz');
			await page.waitForSelector('.empty-clear');
			await assertAllVisibleInteractiveControlsMeet44Px(page, `${vp.name}:empty-state`);
			await page.locator('.empty-clear').click();
			await page.waitForSelector('.ride-card');

			// 4. Calendar view
			await page.getByRole('button', { name: 'Calendar' }).click();
			await page.waitForSelector('.calendar-wrap');
			await assertAllVisibleInteractiveControlsMeet44Px(page, `${vp.name}:calendar`);

			if (vp.expectTable) {
				await page.waitForSelector('table.calendar-table .more');
				const calendarMetrics = await page.evaluate(() => {
					const table = document.querySelector('table.calendar-table');
					const more = document.querySelector('table.calendar-table .more');
					const cellInner = more?.closest('.day-cell-inner');
					if (
						!(table instanceof HTMLElement) ||
						!(more instanceof HTMLElement) ||
						!(cellInner instanceof HTMLElement)
					) {
						return null;
					}
					const tableRect = table.getBoundingClientRect();
					const moreRect = more.getBoundingClientRect();
					const cellRect = cellInner.getBoundingClientRect();
					return {
						tableRight: tableRect.right,
						innerWidth: window.innerWidth,
						cellScrollHeight: cellInner.scrollHeight,
						cellClientHeight: cellInner.clientHeight,
						moreBottom: moreRect.bottom,
						cellBottom: cellRect.bottom
					};
				});
				assert.ok(calendarMetrics, `[${vp.name}] expected calendar table metrics`);
				assert.ok(
					calendarMetrics.tableRight <= calendarMetrics.innerWidth + 1,
					`[${vp.name}] calendar table overflows viewport: ${JSON.stringify(calendarMetrics)}`
				);
				assert.ok(
					calendarMetrics.cellScrollHeight <= calendarMetrics.cellClientHeight + 1 &&
						calendarMetrics.moreBottom <= calendarMetrics.cellBottom + 1,
					`[${vp.name}] calendar day cell clips rides or .more button: ${JSON.stringify(calendarMetrics)}`
				);

				// 5. Day modal (.modal-close and .modal-ride)
				await page.locator('table.calendar-table .more').first().click();
				await page.waitForSelector('dialog[open] .modal-close');
				await assertAllVisibleInteractiveControlsMeet44Px(page, `${vp.name}:day-modal`);
				await page.locator('dialog[open] .modal-close').click();
			} else {
				await page.waitForSelector('.calendar-agenda .day-rides a');
			}
		} finally {
			await context.close();
		}
	}
});

test('non-interactive span.legend-chip stays compact when filters=0 and desktop fine-pointer layout stays unchanged', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	// Coarse pointer with filters=0: non-interactive <span class="legend-chip"> stays compact (<44px)
	const coarseContext = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		isMobile: true
	});
	const coarsePage = await coarseContext.newPage();
	try {
		await openWidgetFrame(coarsePage, '?theme=light&filters=0&add=1');
		const spanChipHeight = await coarsePage.evaluate(() => {
			const chip = document.querySelector('span.legend-chip');
			return chip instanceof HTMLElement ? chip.getBoundingClientRect().height : 0;
		});
		assert.ok(
			spanChipHeight > 0 && spanChipHeight < MIN_TOUCH_TARGET_PX,
			`Expected non-interactive span.legend-chip to remain compact (<44px), got ${spanChipHeight}px`
		);
	} finally {
		await coarseContext.close();
	}

	// Desktop fine pointer: .day-cell-inner keeps fixed 128px height
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		hasTouch: false,
		isMobile: false
	});
	const finePage = await fineContext.newPage();
	try {
		await openWidgetFrame(finePage, '?theme=light&filters=1&add=1');
		await finePage.getByRole('button', { name: 'Calendar' }).click();
		await finePage.waitForSelector('table.calendar-table .day-cell-inner');
		const desktopMetrics = await finePage.evaluate(() => {
			const cell = document.querySelector('table.calendar-table .day-cell-inner');
			const chip = document.querySelector('button.legend-chip');
			return {
				coarsePointer: window.matchMedia('(pointer: coarse)').matches,
				cellHeight: cell instanceof HTMLElement ? cell.getBoundingClientRect().height : 0,
				chipHeight: chip instanceof HTMLElement ? chip.getBoundingClientRect().height : 0
			};
		});
		assert.equal(desktopMetrics.coarsePointer, false);
		assert.equal(Math.round(desktopMetrics.cellHeight), 128);
		assert.ok(
			desktopMetrics.chipHeight > 0 && desktopMetrics.chipHeight < MIN_TOUCH_TARGET_PX,
			`Expected desktop fine-pointer legend chip to stay compact (<44px), got ${desktopMetrics.chipHeight}px`
		);
	} finally {
		await fineContext.close();
	}
});

test('light and dark theme .legend-chip.active achieve >= 4.5:1 WCAG AA text contrast', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({
		viewport: { width: 768, height: 1024 }
	});
	const page = await context.newPage();

	try {
		for (const theme of ['light', 'dark']) {
			await openWidgetFrame(page, `?theme=${theme}&filters=1`);
			// Disable CSS transitions before reading computed colors to avoid animation flakes
			await page.addStyleTag({
				content:
					'*, *::before, *::after { transition: none !important; animation: none !important; }'
			});
			await page.waitForSelector('button.legend-chip.active');

			const colors = await page.evaluate(() => {
				const shell = document.querySelector('.ride-widget-shell');
				const chip = document.querySelector('button.legend-chip.active');
				if (!(shell instanceof HTMLElement) || !(chip instanceof HTMLElement)) return null;
				const shellStyle = getComputedStyle(shell);
				const chipStyle = getComputedStyle(chip);
				return {
					shellBg: shellStyle.backgroundColor,
					chipBg: chipStyle.backgroundColor,
					chipColor: chipStyle.color,
					accentToken: shellStyle.getPropertyValue('--widget-accent').trim()
				};
			});

			assert.ok(colors, `[${theme}] expected computed colors for .legend-chip.active`);
			const baseBg = parseCssColor(colors.shellBg);
			const chipBg = parseCssColor(colors.chipBg);
			const compositedBg = compositeOver(chipBg, baseBg);
			const textColor = parseCssColor(colors.chipColor);
			const ratio = contrastRatio(textColor, compositedBg);

			assert.ok(
				ratio >= MIN_AA_CONTRAST,
				`[${theme}] .legend-chip.active contrast ${ratio.toFixed(2)}:1 is below ${MIN_AA_CONTRAST}:1 (accent=${colors.accentToken}, text=${colors.chipColor}, bg=${colors.chipBg} over ${colors.shellBg})`
			);
			if (theme === 'light') {
				assert.equal(colors.accentToken, '#155e75');
			} else {
				assert.equal(colors.accentToken, '#22d3ee');
			}
		}
	} finally {
		await context.close();
	}
});
