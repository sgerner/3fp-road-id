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

const SVG_RIDE_IMAGE =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#0e7490"/><circle cx="160" cy="100" r="48" fill="#f6f8fc"/></svg>'
	);

const SVG_COVER =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600"><rect width="1200" height="600" fill="#0b2533"/><circle cx="260" cy="260" r="120" fill="#2d9b91"/></svg>'
	);

const SVG_LOGO =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="24" fill="#2d9b91"/><circle cx="64" cy="64" r="36" fill="#f7f9f6"/></svg>'
	);

/**
 * Builds deterministic rides anchored in the middle of the current month so live Calendar view
 * always renders a day cell with >2 rides (`button.more`) without month-boundary flakiness.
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

	return [
		{
			id: 'ride-day15-morning',
			slug: 'tempe-coffee-spin',
			title: 'Tempe Coffee Spin',
			summary: 'Relaxed morning spin to kick off the day.',
			startLocationName: 'Tempe Beach Park',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
			startLatitude: 33.4323,
			startLongitude: -111.9428,
			nextOccurrenceStart: `${year}-${month}-15T15:30:00Z`,
			nextOccurrenceEnd: `${year}-${month}-15T17:00:00Z`,
			timezone: 'America/Phoenix',
			imageUrls: [SVG_RIDE_IMAGE],
			difficultyLevels: [{ name: 'Casual' }],
			group
		},
		{
			id: 'ride-day15-midday',
			slug: 'canal-path-cruiser',
			title: 'Western Canal Path Cruiser',
			summary: 'Car-light canal cruise across Tempe.',
			startLocationName: 'Kiwanis Park',
			startLocationAddress: '6111 S All America Way, Tempe, AZ',
			startLatitude: 33.3774,
			startLongitude: -111.9367,
			nextOccurrenceStart: `${year}-${month}-15T18:30:00Z`,
			nextOccurrenceEnd: `${year}-${month}-15T20:00:00Z`,
			timezone: 'America/Phoenix',
			imageUrls: [SVG_RIDE_IMAGE],
			difficultyLevels: [{ name: 'Beginner' }],
			group
		},
		{
			id: 'ride-day15-evening',
			slug: 'papago-sunset-loop',
			title: 'Papago Sunset Loop',
			summary: 'Golden-hour Desert Botanical and Papago loop.',
			startLocationName: 'Papago Park',
			startLocationAddress: '625 N Galvin Pkwy, Phoenix, AZ',
			startLatitude: 33.4555,
			startLongitude: -111.9487,
			nextOccurrenceStart: `${year}-${month}-15T23:30:00Z`,
			nextOccurrenceEnd: `${year}-${month}-16T01:00:00Z`,
			timezone: 'America/Phoenix',
			imageUrls: [SVG_RIDE_IMAGE],
			difficultyLevels: [{ name: 'Intermediate' }],
			group
		},
		{
			id: 'ride-day18-roll',
			slug: 'mitchell-park-neighborhood-roll',
			title: 'Mitchell Park Neighborhood Roll',
			summary: 'Evening neighborhood safe-streets ride.',
			startLocationName: 'Mitchell Park',
			startLocationAddress: '900 S Mitchell Dr, Tempe, AZ',
			startLatitude: 33.4189,
			startLongitude: -111.9482,
			nextOccurrenceStart: `${year}-${month}-18T19:00:00Z`,
			nextOccurrenceEnd: `${year}-${month}-18T20:30:00Z`,
			timezone: 'America/Phoenix',
			imageUrls: [SVG_RIDE_IMAGE],
			difficultyLevels: [{ name: 'Casual' }],
			group
		},
		{
			id: 'ride-day21-social',
			slug: 'rio-salado-friday-social',
			title: 'Rio Salado Path Social',
			summary: 'All-ages river path social ride.',
			startLocationName: 'Tempe Center for the Arts',
			startLocationAddress: '700 W Rio Salado Pkwy, Tempe, AZ',
			startLatitude: 33.4328,
			startLongitude: -111.9499,
			nextOccurrenceStart: `${year}-${month}-21T18:00:00Z`,
			nextOccurrenceEnd: `${year}-${month}-21T19:30:00Z`,
			timezone: 'America/Phoenix',
			imageUrls: [SVG_RIDE_IMAGE],
			difficultyLevels: [{ name: 'Family' }],
			group
		}
	];
}

function buildBiketempeCalendarData(
	rides,
	{ buildTempeBicycleActionGroupSite, groupSitePageBySlug, buildMicrositeThemeStyle }
) {
	const group = {
		id: '11111111-2222-4333-8444-555555555555',
		slug: 'tempe-bicycle-action-group',
		microsite_slug: 'biketempe',
		name: 'Tempe Bicycle Action Group',
		city: 'Tempe',
		state_region: 'AZ',
		zip_code: '85281',
		latitude: 33.4255,
		longitude: -111.94,
		cover_photo_url: SVG_COVER,
		logo_url: SVG_LOGO,
		activity_frequency: 'Weekly community rides and monthly advocacy meetings',
		typical_activity_day_time: 'Tuesdays & Saturdays',
		audience_focus: 'Everyday riders, commuters, and families',
		primary_discipline: 'Urban & Social',
		typical_skill_level: 'All paces welcome',
		website_url: 'https://biketempe.org',
		public_contact_email: 'hello@biketempe.org'
	};

	const siteConfig = {
		...buildTempeBicycleActionGroupSite(group),
		ride_widget_enabled: true,
		ride_widget_host_scope: 'group_only',
		ride_widget_config: {
			theme: 'light',
			density: 'comfortable',
			defaultTab: 'list',
			difficultyColors: true,
			showUserFilters: true,
			showAddButton: true
		}
	};
	const currentPage = groupSitePageBySlug(siteConfig.site_pages, 'calendar');
	if (!currentPage) {
		throw new Error('Expected calendar page on Tempe Bicycle Action Group microsite config');
	}
	const theme = buildMicrositeThemeStyle({ siteConfig, group });

	return {
		isMicrosite: true,
		site: {
			group,
			siteConfig,
			theme,
			basePath: '/biketempe',
			announcementIsActive: false,
			taxonomy: {
				audiences: ['Everyday riders'],
				disciplines: ['Urban & Commuter'],
				skills: ['All paces welcome']
			},
			rides,
			widgetRides: rides,
			volunteerEvents: [],
			newsPosts: [],
			instagramPosts: [],
			photoBucket: null,
			assetBuckets: [],
			contactLinks: [{ key: 'email', label: 'Email', href: 'mailto:hello@biketempe.org' }],
			storyParagraphs: ['Advocating for safe, connected everyday cycling across Tempe.'],
			actions: [{ label: 'Join', href: '/biketempe/join', external: false }]
		},
		currentPage
	};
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
		'virtual:ride-widget-harness-entry': `
			import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
			import MicrositeLayout from '/src/routes/[siteSlug]/+layout.svelte';
			import MicrositeSubpage from '/src/routes/[siteSlug]/[pageSlug]/+page.svelte';

			const mode = window.__HARNESS_MODE;
			const pageData = window.__INITIAL_PAGE_DATA;
			globalThis.__PAGE_DATA = pageData;

			const appTarget = document.getElementById('app');

			if (mode === 'standalone') {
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
			} else if (mode === 'embedded') {
				const subpageLeaf = createRawSnippet(() => ({
					render: () => '<div data-microsite-subpage-leaf></div>',
					setup(target) {
						const leaf = mount(MicrositeSubpage, {
							target,
							props: { data: pageData }
						});
						return () => unmount(leaf);
					}
				}));

				const micrositeSlot = createRawSnippet(() => ({
					render: () => '<div data-microsite-layout-slot></div>',
					setup(target) {
						const layout = mount(MicrositeLayout, {
							target,
							props: {
								data: pageData,
								children: subpageLeaf
							}
						});
						return () => unmount(layout);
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
								isMicrosite: true
							},
							children: micrositeSlot
						}
					});
				});
				window.__MICROSITE_ROUTE_READY = true;
			}
		`
	};

	const virtualPlugin = {
		name: 'ride-widget-modal-virtual-entries',
		resolveId(id) {
			if (id === '#lib/themeLoader' || id.endsWith('/src/lib/themeLoader.js')) {
				return '\0virtual:noop-theme-loader';
			}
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
	};

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'ride-widget-modal-client-vite-'));
	const ssrCacheDir = mkdtempSync(join(tmpdir(), 'ride-widget-modal-ssr-vite-'));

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

	let loadRideWidgetFrame;
	let buildTempeBicycleActionGroupSite;
	let groupSitePageBySlug;
	let buildMicrositeThemeStyle;
	try {
		const [widgetServerMod, tempeSiteMod, micrositePagesMod, micrositeThemeMod] = await Promise.all(
			[
				ssrVite.ssrLoadModule('/src/routes/ride/widget/frame/+page.server.js'),
				ssrVite.ssrLoadModule('/src/lib/microsites/tempeBicycleActionGroup.js'),
				ssrVite.ssrLoadModule('/src/lib/microsites/pages.js'),
				ssrVite.ssrLoadModule('/src/lib/microsites/theme.js')
			]
		);
		loadRideWidgetFrame = widgetServerMod.load;
		buildTempeBicycleActionGroupSite = tempeSiteMod.buildTempeBicycleActionGroupSite;
		groupSitePageBySlug = micrositePagesMod.groupSitePageBySlug;
		buildMicrositeThemeStyle = micrositeThemeMod.buildMicrositeThemeStyle;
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
					input: 'virtual:ride-widget-harness-entry',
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

	const biketempeCalendarData = buildBiketempeCalendarData(rides, {
		buildTempeBicycleActionGroupSite,
		groupSitePageBySlug,
		buildMicrositeThemeStyle
	});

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
			if (url.pathname.startsWith('/api/groups/')) {
				res.statusCode = 200;
				res.setHeader('content-type', 'application/json; charset=utf-8');
				res.end(JSON.stringify({ data: { instagramPosts: [] } }));
				return;
			}
			if (
				url.pathname === '/3fp-64.webp' ||
				url.pathname === '/3fp.png' ||
				url.pathname === '/logo.png' ||
				url.pathname === '/images/default-ride.webp'
			) {
				res.statusCode = 200;
				res.setHeader('content-type', 'image/svg+xml');
				res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
				return;
			}

			if (url.pathname === '/ride/widget/frame') {
				const loadedPageData = await loadRideWidgetFrame({ url, fetch: localFetch });
				const serialized = JSON.stringify(loadedPageData).replace(/</g, '\\u003c');
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(`<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>
		window.__HARNESS_MODE = 'standalone';
		window.__INITIAL_PAGE_DATA = ${serialized};
	</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`);
				return;
			}

			if (url.pathname === '/biketempe/calendar') {
				const serialized = JSON.stringify(biketempeCalendarData).replace(/</g, '\\u003c');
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
		window.__HARNESS_MODE = 'embedded';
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
			res.end(String(err?.stack || err));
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
 * Inspects the active element inside a standalone page or child widget Frame and verifies
 * viewport visibility (and parent fixed-header clearance when embedded).
 *
 * @param {import('playwright').Page | import('playwright').Frame} targetFrame
 * @param {import('playwright').Page} rootPage
 * @param {boolean} isEmbedded
 */
async function inspectWidgetFocusState(targetFrame, rootPage, isEmbedded) {
	const frameState = await targetFrame.evaluate(() => {
		const active = document.activeElement;
		const dialogOpen = Boolean(document.querySelector('dialog[open]'));
		const anyDialog = document.querySelector('dialog');
		const dialogDisplay = anyDialog ? getComputedStyle(anyDialog).display : 'none';
		const calendarTable = document.querySelector('.calendar-table');
		const calendarAgenda = document.querySelector('.calendar-agenda');
		const moreBtn = document.querySelector('.calendar-table button.more');
		const mainEl = document.getElementById('main-content');
		if (!active || !(active instanceof HTMLElement)) {
			return {
				hasActive: false,
				dialogOpen,
				dialogDisplay
			};
		}
		const rect = active.getBoundingClientRect();
		const style = getComputedStyle(active);
		return {
			hasActive: true,
			dialogOpen,
			dialogDisplay,
			calendarTableDisplay: calendarTable ? getComputedStyle(calendarTable).display : '',
			calendarAgendaDisplay: calendarAgenda ? getComputedStyle(calendarAgenda).display : '',
			moreTriggerRects: moreBtn ? moreBtn.getClientRects().length : 0,
			tagName: active.tagName,
			id: active.id || '',
			className: active.className || '',
			role: active.getAttribute('role') || '',
			ariaLabel: active.getAttribute('aria-label') || '',
			text: (active.textContent || '').trim().slice(0, 60),
			inMain: Boolean(mainEl?.contains(active)),
			isVisible: active.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
			matchesFocusVisible: active.matches(':focus-visible'),
			outlineStyle: style.outlineStyle,
			outlineWidth: parseFloat(style.outlineWidth || '0'),
			rect: {
				top: rect.top,
				bottom: rect.bottom,
				left: rect.left,
				right: rect.right,
				width: rect.width,
				height: rect.height
			},
			viewportWidth: window.innerWidth,
			viewportHeight: window.innerHeight
		};
	});

	if (!isEmbedded || !frameState.hasActive || !frameState.rect) {
		return {
			...frameState,
			parentActiveIsIframe: false,
			navBottom: 0,
			absTop: 0,
			absBottom: 0,
			outerHeight: 0,
			parentClear: true,
			parentInView: true
		};
	}

	const parentMetrics = await rootPage.evaluate((innerRect) => {
		const iframe = document.querySelector('iframe.rides-widget-iframe');
		const nav = document.querySelector('.microsite-nav-shell');
		if (!iframe) {
			throw new Error('Expected iframe.rides-widget-iframe in parent document');
		}
		const fRect = iframe.getBoundingClientRect();
		const frameScale =
			iframe.clientWidth > 0 && fRect.width > 0 ? fRect.width / iframe.clientWidth : 1;
		const navRect =
			nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null;
		const navBottom = navRect ? navRect.bottom : 0;
		const absTop = fRect.top + Math.max(0, innerRect.top) * frameScale;
		const absBottom = fRect.top + Math.min(fRect.height, innerRect.bottom * frameScale);
		return {
			parentActiveIsIframe: document.activeElement === iframe,
			navBottom,
			absTop,
			absBottom,
			outerHeight: window.innerHeight,
			parentClear: absTop >= navBottom - 1,
			parentInView: absTop < window.innerHeight - 16 && absBottom > navBottom + 8
		};
	}, frameState.rect);

	return {
		...frameState,
		...parentMetrics
	};
}

/**
 * Mounts either standalone `/ride/widget/frame` or embedded `/biketempe/calendar` once
 * so scenarios reuse a single renderer tab per route.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {string[]} pageErrors
 * @param {boolean} isEmbedded
 */
async function mountWidgetTestPage(context, pageErrors, isEmbedded) {
	const page = await context.newPage();
	let sawOutdatedOptimizeDep = false;
	page.on('pageerror', (err) => {
		const message = String(err?.stack || err);
		if (message.includes('Failed to fetch dynamically imported module')) {
			sawOutdatedOptimizeDep = true;
			return;
		}
		pageErrors.push(message);
	});
	page.on('response', (res) => {
		if (res.status() === 504) {
			sawOutdatedOptimizeDep = true;
		}
	});

	await page.setViewportSize({ width: 960, height: 680 });
	const targetUrl = isEmbedded
		? `${sharedHarness?.origin}/biketempe/calendar`
		: `${sharedHarness?.origin}/ride/widget/frame?filters=1`;

	for (let attempt = 0; attempt < 3; attempt += 1) {
		sawOutdatedOptimizeDep = false;
		await page.goto(targetUrl, { waitUntil: 'load' });
		if (!sawOutdatedOptimizeDep) break;
	}
	if (isEmbedded) {
		await page.waitForFunction(
			() => /** @type {any} */ (window).__MICROSITE_ROUTE_READY === true,
			null,
			{ timeout: 30_000 }
		);
		await page.locator('#rides-widget').scrollIntoViewIfNeeded();
		const handle = await page.locator('iframe.rides-widget-iframe').elementHandle();
		assert.ok(handle, 'Expected iframe.rides-widget-iframe element handle');
		const widgetFrame = await handle.contentFrame();
		assert.ok(widgetFrame, 'Expected contentFrame for iframe.rides-widget-iframe');
		await widgetFrame.waitForFunction(
			() => /** @type {any} */ (window).__WIDGET_ROUTE_READY === true,
			null,
			{ timeout: 30_000 }
		);
		return { page, widgetFrame };
	}

	await page.waitForFunction(
		() => /** @type {any} */ (window).__WIDGET_ROUTE_READY === true,
		null,
		{ timeout: 30_000 }
	);
	return { page, widgetFrame: page };
}

/**
 * Resets zoom, font-size, and desktop viewport before starting a scenario on a mounted page.
 *
 * @param {import('playwright').Page} page
 * @param {import('playwright').Page | import('playwright').Frame} widgetFrame
 * @param {boolean} isEmbedded
 */
async function resetScenarioViewport(page, widgetFrame, isEmbedded, width = 960, height = 680) {
	await page.evaluate(() => {
		document.documentElement.style.zoom = '';
	});
	await widgetFrame.evaluate(() => {
		document.documentElement.style.fontSize = '';
		const cal = document.querySelector('.calendar-wrap');
		if (cal instanceof HTMLElement) cal.style.display = '';
	});
	await page.setViewportSize({ width, height });
	if (isEmbedded) {
		await page.locator('#rides-widget').scrollIntoViewIfNeeded();
	}
}

/**
 * Runs a single open-day-modal -> hide-trigger (resize or zoom) -> dismiss (Escape or Close)
 * -> Tab regression check on either standalone `/ride/widget/frame` or embedded `/biketempe/calendar`.
 *
 * @param {{
 *   page: import('playwright').Page,
 *   widgetFrame: import('playwright').Page | import('playwright').Frame,
 *   isEmbedded: boolean,
 *   hideMode: 'resize' | 'css-zoom' | 'font-zoom',
 *   dismissMode: 'escape' | 'close-keyboard' | 'close-click'
 * }} params
 */
async function runModalHiddenTriggerScenario({
	page,
	widgetFrame,
	isEmbedded,
	hideMode,
	dismissMode
}) {
	await resetScenarioViewport(page, widgetFrame, isEmbedded, 960, 680);

	// Switch widget to Calendar view and open day modal from the +1 more day button
	const calendarTabBtn = widgetFrame.locator('.widget-tabs button', { hasText: 'Calendar' });
	await calendarTabBtn.click();
	const dayMoreBtn = widgetFrame.locator('.calendar-table button.more').first();
	await dayMoreBtn.waitFor({ state: 'visible', timeout: 10_000 });
	await dayMoreBtn.focus();
	await dayMoreBtn.press('Enter');

	const closeBtn = widgetFrame.locator('dialog[open] button.modal-close');
	await closeBtn.waitFor({ state: 'visible', timeout: 10_000 });
	const closeFocusedOnOpen = await widgetFrame.evaluate(
		() => document.activeElement?.classList.contains('modal-close') === true
	);
	assert.equal(closeFocusedOnOpen, true, 'Expected day modal Close button focused on open');

	// Hide the day trigger via narrow+short resize (<600px) or zoom at a short viewport height
	if (hideMode === 'resize') {
		await page.setViewportSize({ width: 320, height: 256 });
	} else if (hideMode === 'css-zoom') {
		// 960x512 at 200% zoom = 480x256 effective CSS viewport (narrow <600px and 256px short)
		await page.setViewportSize({ width: 960, height: 512 });
		await page.evaluate(() => {
			document.documentElement.style.zoom = '2';
		});
	} else {
		await page.setViewportSize({ width: 960, height: 320 });
		await widgetFrame.evaluate(() => {
			document.documentElement.style.fontSize = '200%';
		});
	}

	if (isEmbedded) {
		await page.evaluate(() => {
			const iframe = document.querySelector('iframe.rides-widget-iframe');
			if (iframe) {
				iframe.scrollIntoView({ block: 'center', behavior: 'instant' });
			}
		});
	}

	// Confirm the day button trigger is now hidden while the modal is still open
	await widgetFrame.waitForFunction(() => {
		const tbl = document.querySelector('.calendar-table');
		const btn = document.querySelector('.calendar-table button.more');
		return (
			Boolean(tbl && getComputedStyle(tbl).display === 'none') &&
			(!btn || btn.getClientRects().length === 0)
		);
	});

	// Dismiss via Escape or Close
	if (dismissMode === 'escape') {
		await page.keyboard.press('Escape');
	} else if (dismissMode === 'close-keyboard') {
		await closeBtn.focus();
		await closeBtn.press('Enter');
	} else if (isEmbedded) {
		const clickPoint = await widgetFrame.evaluate(() => {
			const btn = document.querySelector('dialog[open] button.modal-close');
			if (!btn) return null;
			const r = btn.getBoundingClientRect();
			return {
				top: r.top,
				cx: r.left + r.width / 2,
				cy: r.top + r.height / 2
			};
		});
		assert.ok(clickPoint, 'Expected modal-close button rect inside embedded widget');
		const parentPoint = await page.evaluate((pt) => {
			const iframe = document.querySelector('iframe.rides-widget-iframe');
			const nav = document.querySelector('.microsite-nav-shell');
			if (!iframe) throw new Error('Missing iframe.rides-widget-iframe');
			let fRect = iframe.getBoundingClientRect();
			const frameScale =
				iframe.clientWidth > 0 && fRect.width > 0 ? fRect.width / iframe.clientWidth : 1;
			const navBottom = nav ? nav.getBoundingClientRect().bottom : 0;
			const desiredTop = navBottom + 20;
			const currentCloseTop = fRect.top + pt.top * frameScale;
			window.scrollBy({ top: currentCloseTop - desiredTop, behavior: 'instant' });
			fRect = iframe.getBoundingClientRect();
			const absX = fRect.left + pt.cx * frameScale;
			const absY = fRect.top + pt.cy * frameScale;
			const hit = document.elementFromPoint(absX, absY);
			return {
				absX,
				absY,
				hitIsIframe: hit === iframe
			};
		}, clickPoint);
		assert.equal(
			parentPoint.hitIsIframe,
			true,
			'Expected modal Close button inside iframe to be unoccluded by parent microsite nav'
		);
		await page.mouse.click(parentPoint.absX, parentPoint.absY);
	} else {
		await closeBtn.click();
	}

	// Wait for modal to close and focus to transfer to the visible Calendar view fallback
	await widgetFrame.waitForFunction(() => {
		const openDialog = document.querySelector('dialog[open]');
		const active = document.activeElement;
		return (
			!openDialog &&
			active instanceof HTMLElement &&
			active !== document.body &&
			!active.classList.contains('more') &&
			active.classList.contains('calendar-wrap')
		);
	});

	const afterClose = await inspectWidgetFocusState(widgetFrame, page, isEmbedded);
	const contextLabel = `${isEmbedded ? 'embedded' : 'standalone'} / ${hideMode} / ${dismissMode}`;

	assert.equal(afterClose.dialogOpen, false, `Expected dialog closed (${contextLabel})`);
	assert.equal(
		afterClose.dialogDisplay,
		'none',
		`Expected closed dialog display:none immediately (${contextLabel})`
	);
	assert.equal(
		afterClose.calendarTableDisplay,
		'none',
		`Expected .calendar-table hidden (${contextLabel})`
	);
	assert.equal(
		afterClose.calendarAgendaDisplay,
		'block',
		`Expected .calendar-agenda visible (${contextLabel})`
	);
	assert.equal(
		afterClose.moreTriggerRects,
		0,
		`Expected hidden trigger to have 0 rects (${contextLabel})`
	);
	assert.equal(
		afterClose.inMain,
		true,
		`Expected fallback inside main#main-content (${contextLabel})`
	);
	assert.equal(
		afterClose.role,
		'region',
		`Expected Calendar view region fallback (${contextLabel})`
	);
	assert.equal(
		afterClose.isVisible,
		true,
		`Expected fallback checkVisibility() === true (${contextLabel})`
	);
	assert.ok(
		afterClose.rect.width > 0 && afterClose.rect.height > 0,
		`Expected non-zero fallback rect (${contextLabel})`
	);
	assert.ok(
		afterClose.rect.top >= 0 && afterClose.rect.top < afterClose.viewportHeight - 20,
		`Expected fallback top (${afterClose.rect.top}px) visible in short viewport (${afterClose.viewportHeight}px) (${contextLabel})`
	);
	if (isEmbedded) {
		assert.equal(
			afterClose.parentActiveIsIframe,
			true,
			`Expected parent document.activeElement to remain iframe (${contextLabel})`
		);
		assert.equal(
			afterClose.parentClear,
			true,
			`Expected fallback (${afterClose.absTop}px) clear of fixed .microsite-nav-shell (${afterClose.navBottom}px) (${contextLabel})`
		);
		assert.equal(
			afterClose.parentInView,
			true,
			`Expected fallback visible within short parent viewport (${afterClose.outerHeight}px) (${contextLabel})`
		);
	}
	if (dismissMode !== 'close-click') {
		assert.equal(
			afterClose.matchesFocusVisible,
			true,
			`Expected :focus-visible on fallback after keyboard ${dismissMode} (${contextLabel})`
		);
		assert.equal(afterClose.outlineStyle, 'solid', `Expected solid focus ring (${contextLabel})`);
		assert.ok(afterClose.outlineWidth >= 2, `Expected >=2px focus ring (${contextLabel})`);
	}

	// Next Tab must move predictably into Calendar controls ("Previous month") and remain visible
	await page.keyboard.press('Tab');
	const afterTab = await inspectWidgetFocusState(widgetFrame, page, isEmbedded);

	assert.equal(
		afterTab.inMain,
		true,
		`Expected next Tab inside main#main-content (${contextLabel})`
	);
	assert.equal(
		afterTab.tagName,
		'BUTTON',
		`Expected next Tab on Calendar nav button (${contextLabel})`
	);
	assert.equal(
		afterTab.ariaLabel,
		'Previous month',
		`Expected next Tab to land on "Previous month" button (${contextLabel})`
	);
	assert.equal(afterTab.isVisible, true, `Expected next Tab button visible (${contextLabel})`);
	assert.equal(
		afterTab.matchesFocusVisible,
		true,
		`Expected :focus-visible on next Tab control (${contextLabel})`
	);
	assert.equal(
		afterTab.outlineStyle,
		'solid',
		`Expected solid outline on next Tab (${contextLabel})`
	);
	assert.ok(
		afterTab.rect.left >= -0.5 &&
			afterTab.rect.right <= afterTab.viewportWidth + 1 &&
			afterTab.rect.top >= -0.5 &&
			afterTab.rect.bottom <= afterTab.viewportHeight + 1,
		`Expected next Tab control fully inside widget viewport (${JSON.stringify(afterTab.rect)} vs ${afterTab.viewportWidth}x${afterTab.viewportHeight}) (${contextLabel})`
	);
	if (isEmbedded) {
		assert.equal(
			afterTab.parentClear,
			true,
			`Expected next Tab control (${afterTab.absTop}px) clear of .microsite-nav-shell (${afterTab.navBottom}px) (${contextLabel})`
		);
		assert.equal(
			afterTab.parentInView,
			true,
			`Expected next Tab control inside short parent viewport (${afterTab.outerHeight}px) (${contextLabel})`
		);
	}
}

test('standalone /ride/widget/frame restores focus to visible Calendar view or #main-content on Escape and Close after narrow+short resize or zoom, and preserves desktop trigger focus when visible', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 960, height: 680 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	/** @type {string[]} */
	const pageErrors = [];

	try {
		const { page, widgetFrame } = await mountWidgetTestPage(context, pageErrors, false);

		// 1. Narrow + short viewport resize (<600px at 320x256): Escape, Close (keyboard), Close (pointer)
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: false,
				hideMode: 'resize',
				dismissMode
			});
		}

		// 2. Zoom at short viewport (200% CSS zoom and 200% text zoom): Escape and Close
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: false,
				hideMode: 'css-zoom',
				dismissMode
			});
		}
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: false,
				hideMode: 'font-zoom',
				dismissMode
			});
		}

		// 3. Desktop visible trigger restoration at short height + #main-content fallback if Calendar region is hidden
		await resetScenarioViewport(page, widgetFrame, false, 800, 300);
		await page.locator('.widget-tabs button', { hasText: 'Calendar' }).click();
		const dayMoreBtn = page.locator('.calendar-table button.more').first();
		await dayMoreBtn.waitFor({ state: 'visible' });

		for (const method of ['escape', 'close']) {
			await dayMoreBtn.focus();
			await dayMoreBtn.press('Enter');
			const closeBtn = page.locator('dialog[open] button.modal-close');
			await closeBtn.waitFor({ state: 'visible' });
			if (method === 'escape') {
				await page.keyboard.press('Escape');
			} else {
				await closeBtn.click();
			}
			await page.waitForFunction(
				() =>
					!document.querySelector('dialog[open]') &&
					document.activeElement?.classList.contains('more') === true
			);
			const restoredState = await inspectWidgetFocusState(page, page, false);
			assert.equal(restoredState.isVisible, true);
			assert.ok(
				restoredState.rect.top >= -0.5 &&
					restoredState.rect.bottom <= restoredState.viewportHeight + 1,
				`Expected visible button.more restored inside short 800x300 viewport (${method})`
			);
		}

		// Verify #main-content fallback if Calendar region itself is hidden when modal closes
		await dayMoreBtn.focus();
		await dayMoreBtn.press('Enter');
		await page.locator('dialog[open] button.modal-close').waitFor({ state: 'visible' });
		await page.evaluate(() => {
			const dialog = document.querySelector('dialog[open]');
			const close = dialog?.querySelector('button.modal-close');
			const trigger = document.querySelector('.calendar-table button.more');
			if (!(close instanceof HTMLButtonElement) || !(trigger instanceof HTMLButtonElement)) {
				throw new Error('Missing Calendar dialog controls');
			}
			return new Promise((resolve) => {
				dialog?.addEventListener('close', () => resolve(undefined), { once: true });
				close.click();
				trigger.click();
			});
		});
		await page.locator('dialog[open] button.modal-close').waitFor({ state: 'visible' });
		await page.setViewportSize({ width: 320, height: 256 });
		await page.evaluate(() => {
			const cal = document.querySelector('.calendar-wrap');
			if (cal instanceof HTMLElement) cal.style.display = 'none';
		});
		await page.keyboard.press('Escape');
		await page.waitForFunction(
			() => !document.querySelector('dialog[open]') && document.activeElement?.id === 'main-content'
		);
		const mainFallbackState = await inspectWidgetFocusState(page, page, false);
		assert.equal(mainFallbackState.id, 'main-content');
		assert.equal(mainFallbackState.tagName, 'MAIN');

		assert.deepEqual(
			pageErrors,
			[],
			`Unexpected standalone widget errors:\n${pageErrors.join('\n')}`
		);
	} finally {
		await context.close();
	}
});

test('embedded /biketempe/calendar iframe restores focus to visible Calendar view clear of fixed microsite nav on Escape and Close after narrow+short resize or zoom', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser) return;

	const context = await browser.newContext({ viewport: { width: 960, height: 680 } });
	await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
	/** @type {string[]} */
	const pageErrors = [];

	try {
		const { page, widgetFrame } = await mountWidgetTestPage(context, pageErrors, true);

		// 1. Narrow + short viewport resize (<600px at 320x256): Escape, Close (keyboard), Close (pointer)
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: true,
				hideMode: 'resize',
				dismissMode
			});
		}

		// 2. Zoom at short viewport (200% CSS zoom and 200% text zoom): Escape and Close
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: true,
				hideMode: 'css-zoom',
				dismissMode
			});
		}
		for (const dismissMode of /** @type {const} */ (['escape', 'close-keyboard', 'close-click'])) {
			await runModalHiddenTriggerScenario({
				page,
				widgetFrame,
				isEmbedded: true,
				hideMode: 'font-zoom',
				dismissMode
			});
		}

		assert.deepEqual(
			pageErrors,
			[],
			`Unexpected embedded widget errors:\n${pageErrors.join('\n')}`
		);
	} finally {
		await context.close();
	}
});
