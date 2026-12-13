import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import {
	buildUniqueMarkerLabels,
	clampCoordinate,
	formatClusterAriaLabel,
	formatCoordinate,
	isValidLatLng,
	parseCoordinate
} from '../map/leaflet.js';

const REPO_ROOT = process.cwd();

const TILE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <rect width="256" height="256" fill="#e6ecf2"/>
  <path d="M0 64h256M0 128h256M0 192h256M64 0v256M128 0v256M192 0v256" stroke="#cfd8e3" stroke-width="2"/>
  <path d="M0 128h256M128 0v256" stroke="#b8c6d6" stroke-width="4"/>
</svg>`;

const DIRECTORY_ITEMS_FIXTURE = [
	{
		id: 'tempe-lake-roll',
		lat: 33.4323,
		lng: -111.9426,
		title: 'Tempe Town Lake Sunset Roll',
		subtitle: 'Fri · 6:00 PM MST',
		meta: 'Tempe Beach Park · Tempe, AZ',
		badge: 'Casual',
		href: '/ride/tempe-lake-roll',
		ctaLabel: 'View ride'
	},
	{
		id: 'papago-sunset-spin',
		lat: 33.4352,
		lng: -111.9441,
		title: 'Papago Buttes Social Spin',
		subtitle: 'Sat · 5:30 PM MST',
		meta: 'Papago Park Ramada · Phoenix, AZ',
		badge: 'Social',
		href: '/ride/papago-sunset-spin',
		ctaLabel: 'View ride'
	},
	{
		id: 'tucson-loop-cruise',
		lat: 32.2194,
		lng: -110.9854,
		title: 'Tucson Rillito River Loop',
		subtitle: 'Sun · 9:00 AM MST',
		meta: 'Mercado San Agustin · Tucson, AZ',
		badge: 'No-Drop',
		href: '/ride/tucson-loop-cruise',
		ctaLabel: 'View ride'
	},
	{
		id: 'flagstaff-pines-roll',
		lat: 35.1983,
		lng: -111.6513,
		title: 'Flagstaff Urban Trail Roll',
		subtitle: 'Mon · 11:00 AM MST',
		meta: 'Wheeler Park · Flagstaff, AZ',
		badge: 'Trail',
		href: '/ride/flagstaff-pines-roll',
		ctaLabel: 'View ride'
	}
];

const WIDGET_DATA_FIXTURE = {
	config: {
		defaultTab: 'map',
		theme: 'dark',
		density: 'comfortable',
		showUserFilters: false,
		showAddButton: false,
		prefixCity: false,
		difficultyColors: true
	},
	rides: [
		{
			id: 'widget-tempe',
			slug: 'tempe-lake-roll',
			title: 'Tempe Town Lake Sunset Roll',
			summary: 'Evening loop around Tempe Town Lake.',
			timezone: 'America/Phoenix',
			nextOccurrenceStart: '2026-12-05T01:00:00Z',
			nextOccurrenceEnd: '2026-12-05T03:00:00Z',
			startLocationName: 'Tempe Beach Park',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
			startLatitude: 33.4323,
			startLongitude: -111.9426,
			difficulty: 'casual',
			group: { name: 'Tempe Bicycle Action Group', city: 'Tempe', state_region: 'AZ' }
		},
		{
			id: 'widget-papago',
			slug: 'papago-sunset-spin',
			title: 'Papago Buttes Social Spin',
			summary: 'Social spin past Papago red rocks.',
			timezone: 'America/Phoenix',
			nextOccurrenceStart: '2026-12-06T00:30:00Z',
			nextOccurrenceEnd: '2026-12-06T02:30:00Z',
			startLocationName: 'Papago Park Ramada',
			startLocationAddress: '625 N Galvin Pkwy, Phoenix, AZ',
			startLatitude: 33.4352,
			startLongitude: -111.9441,
			difficulty: 'casual',
			group: { name: 'Phoenix Spokes People', city: 'Phoenix', state_region: 'AZ' }
		},
		{
			id: 'widget-tucson',
			slug: 'tucson-loop-cruise',
			title: 'Tucson Rillito River Loop',
			summary: 'Car-free Loop morning ride.',
			timezone: 'America/Phoenix',
			nextOccurrenceStart: '2026-12-07T16:00:00Z',
			nextOccurrenceEnd: '2026-12-07T18:30:00Z',
			startLocationName: 'Mercado San Agustin',
			startLocationAddress: '100 S Avenida del Convento, Tucson, AZ',
			startLatitude: 32.2194,
			startLongitude: -110.9854,
			difficulty: 'beginner',
			group: { name: 'Tucson Loop Riders', city: 'Tucson', state_region: 'AZ' }
		}
	]
};

const NATIONWIDE_ITEMS_FIXTURE = [
	...DIRECTORY_ITEMS_FIXTURE,
	{
		id: 'seattle-burke-gilman',
		lat: 47.6553,
		lng: -122.3035,
		title: 'Seattle Burke-Gilman Breeze',
		subtitle: 'Tue · 6:00 PM PST',
		meta: 'Gas Works Park · Seattle, WA',
		href: '/ride/seattle-burke-gilman',
		ctaLabel: 'View ride'
	},
	{
		id: 'portland-waterfront-spin',
		lat: 45.5202,
		lng: -122.6708,
		title: 'Portland Eastbank Esplanade Spin',
		subtitle: 'Wed · 6:30 PM PST',
		meta: 'Vera Katz Statue · Portland, OR',
		href: '/ride/portland-waterfront-spin',
		ctaLabel: 'View ride'
	},
	{
		id: 'denver-cherry-creek',
		lat: 39.7487,
		lng: -105.0008,
		title: 'Denver Cherry Creek Cruise',
		subtitle: 'Thu · 6:00 PM MST',
		meta: 'Confluence Park · Denver, CO',
		href: '/ride/denver-cherry-creek',
		ctaLabel: 'View ride'
	},
	{
		id: 'chicago-lakefront-roll',
		lat: 41.8886,
		lng: -87.6188,
		title: 'Chicago Lakefront Dawn Patrol',
		subtitle: 'Fri · 6:30 AM CST',
		meta: 'Navy Pier Flyover · Chicago, IL',
		href: '/ride/chicago-lakefront-roll',
		ctaLabel: 'View ride'
	},
	{
		id: 'nyc-hudson-greenway',
		lat: 40.7421,
		lng: -74.0088,
		title: 'Hudson River Greenway Social',
		subtitle: 'Sat · 9:00 AM EST',
		meta: 'Pier 57 · New York, NY',
		href: '/ride/nyc-hudson-greenway',
		ctaLabel: 'View ride'
	},
	{
		id: 'nyc-prospect-loops',
		lat: 40.6602,
		lng: -73.969,
		title: 'Prospect Park Tempo Loops',
		subtitle: 'Sun · 7:30 AM EST',
		meta: 'Grand Army Plaza · Brooklyn, NY',
		href: '/ride/nyc-prospect-loops',
		ctaLabel: 'View ride'
	},
	{
		id: 'miami-rickenbacker-roll',
		lat: 25.7459,
		lng: -80.1867,
		title: 'Miami Rickenbacker Sunrise Roll',
		subtitle: 'Sun · 6:45 AM EST',
		meta: 'Hobie Island · Miami, FL',
		href: '/ride/miami-rickenbacker-roll',
		ctaLabel: 'View ride'
	}
];

/** @type {any} */
let sharedHarness = null;

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-gpu',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch (error) {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (executablePath) {
			return chromium.launch({
				headless: true,
				executablePath,
				args: launchArgs
			});
		}
		const message = error instanceof Error ? error.message : String(error ?? '');
		if (process.env.CI || !message.includes("Executable doesn't exist")) {
			throw error;
		}
		t.skip(
			'Playwright chromium-headless-shell is not installed; run `npx playwright install chromium --only-shell` before `npm test`'
		);
		return null;
	}
}

async function getSharedMapHarness() {
	if (sharedHarness) return sharedHarness;

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = false;
			export const building = false;
		`,
		'$app/env/public': `
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/');
				}
			};
		`,
		'virtual:DirectoryExplorerFixture.svelte': `
			<script>
				import DirectoryMapExplorer from '/src/lib/components/map/DirectoryMapExplorer.svelte';
				let { items = [] } = $props();
				let expanded = $state(false);
			</script>
			<div class="text-surface-50 -m-4 flex flex-col overflow-x-clip p-4">
				<div style="height: 260px; display: flex; align-items: flex-end; justify-content: space-between; padding-bottom: 12px;">
					<h1 style="margin: 0; font-size: 1.5rem;">Community Rides Map</h1>
					<button
						type="button"
						class="bg-primary-500 text-surface-950 inline-flex min-h-11 min-w-11 items-center justify-center px-4 py-2 text-xs font-black uppercase"
						onclick={() => (expanded = true)}
					>
						Expand Map
					</button>
				</div>
				<DirectoryMapExplorer
					regionLabel="Community rides map"
					{items}
					itemNounSingular="ride"
					itemNounPlural="rides"
					cluster={true}
					expandable={true}
					bind:expanded
					expandedTitle="Expanded cycling group locations map"
					footerHint="Select any marker to inspect ride details."
				/>
				<div style="height: 640px; padding-top: 24px;">
					<p>Additional directory listings below the map.</p>
				</div>
			</div>
		`,
		'virtual:directory-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import DirectoryExplorerFixture from 'virtual:DirectoryExplorerFixture.svelte';
			mount(DirectoryExplorerFixture, {
				target: document.getElementById('app'),
				props: { items: window.__FIXTURE_ITEMS }
			});
			window.__TEST_READY = true;
		`,
		'virtual:widget-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import WidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
			mount(WidgetFramePage, {
				target: document.getElementById('app'),
				props: { data: window.__WIDGET_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:PickerFixture.svelte': `
			<script>
				import CoordinatePinPicker from '/src/lib/components/map/CoordinatePinPicker.svelte';
				let lat = $state(33.4255);
				let lng = $state(-111.94);
			</script>
			<div style="height: 220px; display: flex; align-items: flex-end; padding-bottom: 12px;">
				<h1 style="margin: 0; font-size: 1.5rem;">Event Location Picker</h1>
			</div>
			<CoordinatePinPicker
				regionLabel="Event start coordinate picker"
				latitude={lat}
				longitude={lng}
				latitudeName="latitude"
				longitudeName="longitude"
				allowClear={true}
				onCoordinatesChange={(payload) => {
					lat = payload.latitude;
					lng = payload.longitude;
				}}
			/>
			<div style="height: 620px; padding-top: 24px;">
				<p>Additional form fields below the coordinate picker.</p>
			</div>
		`,
		'virtual:picker-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import PickerFixture from 'virtual:PickerFixture.svelte';
			mount(PickerFixture, {
				target: document.getElementById('app')
			});
			window.__TEST_READY = true;
		`
	};

	const server = http.createServer();
	const viteCacheDir = fs.mkdtempSync(path.join(tmpdir(), 'map-a11y-vite-'));

	const vite = await createViteServer({
		root: REPO_ROOT,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(REPO_ROOT, 'src/lib')
			}
		},
		optimizeDeps: {
			include: ['leaflet', 'leaflet.markercluster'],
			entries: [
				'src/lib/components/map/AccessibleMapShell.svelte',
				'src/lib/components/map/DirectoryMapExplorer.svelte',
				'src/lib/components/map/CoordinatePinPicker.svelte',
				'src/routes/ride/widget/frame/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'map-accessibility-test-virtual-entries',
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
		server: { middlewareMode: true, hmr: { server }, watch: null }
	});

	const serializedItems = JSON.stringify(DIRECTORY_ITEMS_FIXTURE).replace(/</g, '\\u003c');
	const serializedNationwideItems = JSON.stringify(NATIONWIDE_ITEMS_FIXTURE).replace(
		/</g,
		'\\u003c'
	);

	server.on('request', async (req, res) => {
		try {
			const url = new URL(req.url || '/', 'http://127.0.0.1');
			if (url.pathname === '/__test/directory-map') {
				const activeItemsJson =
					url.searchParams.get('dataset') === 'nationwide'
						? serializedNationwideItems
						: serializedItems;
				const rawHtml = `<!doctype html>
<html lang="en" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="app-shell" style="--app-header-height: 77px">
		<header class="app-header" style="position:sticky;top:0;z-index:60;height:77px;box-sizing:border-box;background:#111;color:#fff;display:flex;align-items:center;padding:0 1rem">
			<span>3 Feet Please</span>
		</header>
		<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
			<div id="app"></div>
		</main>
	</div>
	<script>window.__FIXTURE_ITEMS = ${activeItemsJson};</script>
	<script type="module" src="/@id/__x00__virtual:directory-harness"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			if (url.pathname === '/__test/widget-frame') {
				const themeParam = url.searchParams.get('theme');
				const widgetPayload =
					themeParam === 'light' || themeParam === 'dark'
						? {
								...WIDGET_DATA_FIXTURE,
								config: { ...WIDGET_DATA_FIXTURE.config, theme: themeParam }
							}
						: WIDGET_DATA_FIXTURE;
				const serializedWidget = JSON.stringify(widgetPayload).replace(/</g, '\\u003c');
				const rawHtml = `<!doctype html>
<html lang="en" class="${widgetPayload.config.theme === 'light' ? '' : 'dark'}">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script>window.__WIDGET_DATA = ${serializedWidget};</script>
	<script type="module" src="/@id/__x00__virtual:widget-harness"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			if (url.pathname === '/__test/coordinate-picker') {
				const rawHtml = `<!doctype html>
<html lang="en" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="app-shell" style="--app-header-height: 72px">
		<header class="app-header" style="position:sticky;top:0;z-index:60;height:72px;box-sizing:border-box;background:#111;color:#fff;display:flex;align-items:center;padding:0 1rem">
			<span>3 Feet Please</span>
		</header>
		<main id="main-content" tabindex="-1" class="min-w-0 overflow-x-clip p-4">
			<div id="app"></div>
		</main>
	</div>
	<script type="module" src="/@id/__x00__virtual:picker-harness"></script>
</body>
</html>`;
				const html = await vite.transformIndexHtml(url.pathname, rawHtml);
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(html);
				return;
			}

			vite.middlewares(req, res);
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
		vite,
		origin: `http://127.0.0.1:${address.port}`,
		async close() {
			await vite.close();
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			fs.rmSync(viteCacheDir, { recursive: true, force: true });
		}
	};

	return sharedHarness;
}

after(async () => {
	if (sharedHarness) {
		await sharedHarness.close();
		sharedHarness = null;
	}
});

/**
 * @param {any} t
 * @param {(context: any) => Promise<void>} fn
 */
async function withMobileTouchPage(t, fn) {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return false;
	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		isMobile: true,
		hasTouch: true,
		deviceScaleFactor: 1
	});
	try {
		await context.route('**/*.tile.openstreetmap.org/**', (route) =>
			route.fulfill({
				status: 200,
				contentType: 'image/svg+xml',
				body: TILE_SVG
			})
		);
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		await fn(context);
		return true;
	} finally {
		await context.close().catch(() => {});
		await browser.close().catch(() => {});
	}
}

/**
 * @param {any} context
 * @param {any} prevPage
 * @param {string} url
 * @param {any} vite
 */
async function gotoReadyFixture(context, prevPage, url, vite) {
	if (prevPage) {
		await prevPage.close().catch(() => {});
	}
	/** @type {any} */
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		const page = await context.newPage();
		let sawOutdatedOptimizeDep = false;
		/** @param {any} res */
		const onResponse = (res) => {
			if (res.status() === 504) sawOutdatedOptimizeDep = true;
		};
		page.on('response', onResponse);
		try {
			await page.goto(url, { waitUntil: 'load' });
			if (sawOutdatedOptimizeDep) {
				await vite?.waitForRequestsIdle?.();
				await page.close().catch(() => {});
				continue;
			}
			await page.waitForFunction(
				() => /** @type {any} */ (window).__TEST_READY === true,
				undefined,
				{ timeout: 30000 }
			);
			await page
				.locator('.leaflet-container')
				.first()
				.waitFor({ state: 'visible', timeout: 20000 });
			await page.waitForTimeout(250);
			page.off('response', onResponse);
			return page;
		} catch (err) {
			lastError = err;
			page.off('response', onResponse);
			await page.close().catch(() => {});
			await vite?.waitForRequestsIdle?.().catch?.(() => {});
		}
	}
	throw lastError;
}

/**
 * @param {any} page
 * @param {string} containerSelector
 * @param {{ deltaX?: number, deltaY?: number }} [opts]
 */
async function dispatchSingleFingerSwipe(
	page,
	containerSelector,
	{ deltaX = 0, deltaY = -160 } = {}
) {
	const cdp = await page.context().newCDPSession(page);
	try {
		const box = await page.locator(containerSelector).first().boundingBox();
		assert.ok(box, `Expected bounding box for ${containerSelector}`);
		const startX = Math.round(box.x + box.width * 0.55);
		const startY = Math.round(box.y + Math.min(box.height * 0.65, 210));
		const endX = Math.round(startX + deltaX);
		const endY = Math.round(startY + deltaY);
		const steps = 8;

		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchStart',
			touchPoints: [{ x: startX, y: startY, radiusX: 5, radiusY: 5, id: 1 }]
		});
		for (let i = 1; i <= steps; i++) {
			const x = Math.round(startX + (deltaX * i) / steps);
			const y = Math.round(startY + (deltaY * i) / steps);
			await cdp.send('Input.dispatchTouchEvent', {
				type: 'touchMove',
				touchPoints: [{ x, y, radiusX: 5, radiusY: 5, id: 1 }]
			});
			await page.waitForTimeout(16);
		}
		// Hold stationary briefly before release so event-loop timer jitter cannot trigger an uncontrolled compositor fling
		await page.waitForTimeout(80);
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchMove',
			touchPoints: [{ x: endX, y: endY, radiusX: 5, radiusY: 5, id: 1 }]
		});
		await page.waitForTimeout(32);
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchEnd',
			touchPoints: []
		});
		await page.waitForTimeout(140);
	} finally {
		await cdp.detach().catch(() => {});
	}
}

/**
 * @param {any} page
 * @param {string} containerSelector
 */
async function dispatchTwoFingerPanAndZoom(page, containerSelector) {
	const cdp = await page.context().newCDPSession(page);
	try {
		await page
			.waitForFunction(
				(/** @type {string} */ sel) => {
					const el = document.querySelector(sel);
					return Boolean(el && !el.querySelector('.leaflet-zoom-anim, .leaflet-cluster-anim'));
				},
				containerSelector,
				{ timeout: 2000 }
			)
			.catch(() => {});

		const target = await page.evaluate((/** @type {string} */ sel) => {
			const el = document.querySelector(sel);
			if (!el) return null;
			const r = el.getBoundingClientRect();
			const header = document.querySelector('.app-header');
			const headerBottom =
				header instanceof HTMLElement && window.getComputedStyle(header).position === 'sticky'
					? header.getBoundingClientRect().bottom
					: 0;
			const visTop = Math.max(r.top, headerBottom + 8, 8);
			const visBottom = Math.min(r.bottom, window.innerHeight - 8);
			const cx = Math.round(r.left + r.width / 2);
			const cy =
				visBottom > visTop + 60
					? Math.round(visTop + Math.min((visBottom - visTop) / 2, 180))
					: Math.round(r.top + Math.min(r.height / 2, 180));
			return { cx, cy, width: r.width, height: r.height };
		}, containerSelector);
		assert.ok(
			target && target.width > 0 && target.height > 0,
			`Expected bounding box for ${containerSelector}`
		);
		const { cx, cy } = target;

		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchStart',
			touchPoints: [
				{ x: cx - 35, y: cy, radiusX: 5, radiusY: 5, id: 1 },
				{ x: cx + 35, y: cy, radiusX: 5, radiusY: 5, id: 2 }
			]
		});
		for (let step = 1; step <= 6; step++) {
			const spread = 35 + step * 4;
			const panY = -step * 8;
			await cdp.send('Input.dispatchTouchEvent', {
				type: 'touchMove',
				touchPoints: [
					{ x: cx - spread, y: cy + panY, radiusX: 5, radiusY: 5, id: 1 },
					{ x: cx + spread, y: cy + panY, radiusX: 5, radiusY: 5, id: 2 }
				]
			});
			await page.waitForTimeout(20);
		}
		await page.waitForTimeout(32);
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchEnd',
			touchPoints: []
		});
		await page.waitForTimeout(300);
		await page
			.waitForFunction(
				(/** @type {string} */ sel) => {
					const el = document.querySelector(sel);
					return Boolean(el && !el.querySelector('.leaflet-zoom-anim, .leaflet-cluster-anim'));
				},
				containerSelector,
				{ timeout: 2000 }
			)
			.catch(() => {});
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
		);
	} finally {
		await cdp.detach().catch(() => {});
	}
}

/**
 * @param {any} page
 * @param {string} label
 * @param {string} [scopeSelector]
 */
async function assertCoarseControlTargets(page, label, scopeSelector = '.accessible-map-shell') {
	const metrics = await page.evaluate((/** @type {string} */ scopeSel) => {
		const root = document.querySelector(scopeSel);
		if (!root) return null;
		const zoomBtns = Array.from(root.querySelectorAll('.leaflet-bar a')).map((el) => {
			const r = el.getBoundingClientRect();
			return { width: r.width, height: r.height, top: r.top, bottom: r.bottom };
		});
		const attrLinks = Array.from(root.querySelectorAll('.leaflet-control-attribution a')).map(
			(el) => {
				const r = el.getBoundingClientRect();
				return { width: r.width, height: r.height };
			}
		);
		const pins = Array.from(root.querySelectorAll('.map-pin-btn')).map((el) => {
			const r = el.getBoundingClientRect();
			return { width: r.width, height: r.height };
		});
		const clusters = Array.from(root.querySelectorAll('.map-cluster-btn')).map((el) => {
			const r = el.getBoundingClientRect();
			return { width: r.width, height: r.height };
		});
		const panBtnEl = root.querySelector('.map-pan-toggle');
		const panBtn = panBtnEl
			? (() => {
					const r = panBtnEl.getBoundingClientRect();
					return {
						width: r.width,
						height: r.height,
						ariaPressed: panBtnEl.getAttribute('aria-pressed')
					};
				})()
			: null;
		return { zoomBtns, attrLinks, pins, clusters, panBtn };
	}, scopeSelector);

	assert.ok(metrics, `${label}: missing ${scopeSelector}`);
	assert.ok(metrics.zoomBtns.length >= 2, `${label}: expected >=2 zoom buttons`);
	for (const btn of metrics.zoomBtns) {
		assert.ok(
			btn.width >= 44 && btn.height >= 44,
			`${label}: zoom button ${btn.width}x${btn.height} < 44x44`
		);
	}
	const zoomGap = metrics.zoomBtns[1].top - metrics.zoomBtns[0].bottom;
	assert.ok(zoomGap >= 3.9, `${label}: zoom button gap ${zoomGap}px < 4px`);

	assert.ok(metrics.attrLinks.length >= 1, `${label}: expected >=1 attribution link`);
	for (const link of metrics.attrLinks) {
		assert.ok(
			link.width >= 24 && link.height >= 24,
			`${label}: attribution link ${link.width}x${link.height} < 24x24`
		);
	}
	for (const pin of metrics.pins) {
		assert.ok(
			pin.width >= 44 && pin.height >= 44,
			`${label}: pin ${pin.width}x${pin.height} < 44x44`
		);
	}
	for (const cluster of metrics.clusters) {
		assert.ok(
			cluster.width >= 44 && cluster.height >= 44,
			`${label}: cluster ${cluster.width}x${cluster.height} < 44x44`
		);
	}
	if (metrics.panBtn) {
		assert.ok(
			metrics.panBtn.width >= 44 && metrics.panBtn.height >= 44,
			`${label}: Pan map toggle ${metrics.panBtn.width}x${metrics.panBtn.height} < 44x44`
		);
	}
	return metrics;
}

/**
 * @param {string} dir
 * @param {string[]} [out]
 */
function collectSourceFiles(dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectSourceFiles(fullPath, out);
		} else if (/\.(svelte|js|ts)$/.test(entry.name)) {
			out.push(fullPath);
		}
	}
	return out;
}

test('parseCoordinate and isValidLatLng reject empty, null, boolean, and out-of-bounds values', () => {
	assert.equal(parseCoordinate(''), null);
	assert.equal(parseCoordinate('   '), null);
	assert.equal(parseCoordinate(null), null);
	assert.equal(parseCoordinate(undefined), null);
	assert.equal(parseCoordinate(false), null);
	assert.equal(parseCoordinate('33.4255'), 33.4255);
	assert.equal(parseCoordinate(-111.94), -111.94);

	assert.equal(isValidLatLng('', ''), false);
	assert.equal(isValidLatLng(null, null), false);
	assert.equal(isValidLatLng(0, 0), false);
	assert.equal(isValidLatLng('0', '0'), false);
	assert.equal(isValidLatLng(0, -78.4678), true);
	assert.equal(isValidLatLng(51.4779, 0), true);
	assert.equal(isValidLatLng(33.4255, -111.94), true);
	assert.equal(isValidLatLng(91, -111.94), false);
	assert.equal(isValidLatLng(33.4255, -181), false);

	assert.equal(clampCoordinate(95, -90, 90), 90);
	assert.equal(clampCoordinate(-195, -180, 180), -180);
	assert.equal(formatCoordinate('33.4255'), '33.425500');
	assert.equal(formatCoordinate(''), '');
});

test('formatClusterAriaLabel includes count, noun, and zoom action', () => {
	assert.equal(
		formatClusterAriaLabel(1, 'ride', 'rides'),
		'Cluster of 1 ride — activate to zoom in and expand'
	);
	assert.equal(
		formatClusterAriaLabel(12, 'group', 'groups'),
		'Cluster of 12 groups — activate to zoom in and expand'
	);
});

test('buildUniqueMarkerLabels produces descriptive and strictly unique marker labels', () => {
	const labels = buildUniqueMarkerLabels(
		[
			{
				id: 'a',
				title: 'Tuesday Social Roll',
				subtitle: 'Tue · 6:00 PM',
				meta: 'Tempe Beach Park'
			},
			{ id: 'b', title: 'Tuesday Social Roll', subtitle: 'Tue · 6:00 PM', meta: 'Papago Park' },
			{ id: 'c', title: 'Tuesday Social Roll', subtitle: 'Tue · 6:00 PM', meta: 'Tempe Beach Park' }
		],
		'ride'
	);

	const values = Array.from(labels.values());
	assert.equal(values.length, 3);
	assert.equal(new Set(values).size, 3);
	assert.match(labels.get('a'), /Tuesday Social Roll/);
	assert.match(labels.get('a'), /Tempe Beach Park/);
	assert.match(labels.get('b'), /Papago Park/);
});

test('all nine map surfaces use shared accessible Svelte 5 map components with zero direct Leaflet map/marker calls', () => {
	const expectedSurfaces = [
		['src/routes/ride/[slug]/+page.svelte', 'AccessibleMapShell'],
		['src/routes/volunteer/[slug]/+page.svelte', 'AccessibleMapShell'],
		['src/routes/groups/[slug]/+page.svelte', 'AccessibleMapShell'],
		['src/routes/ride/+page.svelte', 'DirectoryMapExplorer'],
		['src/routes/groups/+page.svelte', 'DirectoryMapExplorer'],
		['src/lib/components/volunteer/VolunteerEventsExplorer.svelte', 'DirectoryMapExplorer'],
		['src/routes/ride/widget/frame/+page.svelte', 'DirectoryMapExplorer'],
		['src/lib/components/volunteer/ScheduleStep.svelte', 'CoordinatePinPicker'],
		['src/routes/groups/[slug]/manage/presence/+page.svelte', 'CoordinatePinPicker']
	];

	for (const [relPath, componentName] of expectedSurfaces) {
		const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
		assert.match(
			source,
			new RegExp(`<${componentName}[\\s>]`),
			`${relPath} must render <${componentName}>`
		);
		assert.match(
			source,
			/(regionLabel|labelledBy)=/,
			`${relPath} must provide regionLabel or labelledBy`
		);
		assert.doesNotMatch(source, /\.bindPopup\s*\(/, `${relPath} must not use detached bindPopup()`);
	}

	const allowedDirs = [
		path.join(REPO_ROOT, 'src/lib/components/map'),
		path.join(REPO_ROOT, 'src/lib/map')
	];
	const allFiles = collectSourceFiles(path.join(REPO_ROOT, 'src')).filter(
		(filePath) =>
			!filePath.endsWith('.test.js') &&
			!allowedDirs.some((allowed) => filePath.startsWith(allowed + path.sep))
	);

	for (const filePath of allFiles) {
		const content = fs.readFileSync(filePath, 'utf8');
		const rel = path.relative(REPO_ROOT, filePath);
		assert.doesNotMatch(
			content,
			/\b(?:L|leafletModule)\.(?:map|marker|circleMarker|markerClusterGroup)\s*\(/,
			`${rel} must not contain direct Leaflet map/marker calls`
		);
	}
});

test('shared map components comply with Lane Lines square borders and accessible controls', () => {
	const mapComponentFiles = [
		'src/lib/components/map/AccessibleMapShell.svelte',
		'src/lib/components/map/DirectoryMapExplorer.svelte',
		'src/lib/components/map/CoordinatePinPicker.svelte',
		'src/lib/components/volunteer/ScheduleStep.svelte'
	];

	for (const relPath of mapComponentFiles) {
		const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
		assert.doesNotMatch(
			content,
			/\brounded(?:-[a-z0-9[\]]+)?\b/,
			`${relPath} must not use rounded-* classes`
		);
		assert.doesNotMatch(
			content,
			/\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/,
			`${relPath} must not use backdrop-blur classes`
		);
	}

	const groupEditSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/routes/groups/[slug]/manage/presence/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(
		groupEditSource,
		/name="latitude"[^>]*hidden/s,
		'presence/+page.svelte must not hide the latitude input'
	);
	assert.doesNotMatch(
		groupEditSource,
		/name="longitude"[^>]*hidden/s,
		'presence/+page.svelte must not hide the longitude input'
	);
});

test('mobile selection sheets, cooperative touch controls, 44px coarse targets, 24px attribution links, and 16px picker inputs are enforced', () => {
	const shellSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/lib/components/map/AccessibleMapShell.svelte'),
		'utf8'
	);
	assert.match(shellSource, /cooperativeGestures\s*=\s*true/);
	assert.match(shellSource, /leaflet-cooperative-touch/);
	assert.match(shellSource, /Pan map/);
	assert.match(shellSource, /aria-pressed=\{singleFingerPan\}/);
	assert.match(shellSource, /Use two fingers to move the map/);
	assert.match(shellSource, /prefers-reduced-motion:\s*reduce/);
	assert.match(
		shellSource,
		/\{@render afterCanvas\(\)\}[\s\S]*?id=\{fallbackSkipTargetId\}[^>]*data-map-skip-target/,
		'AccessibleMapShell must render the trailing skip target after afterCanvas'
	);

	const explorerSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/lib/components/map/DirectoryMapExplorer.svelte'),
		'utf8'
	);
	assert.match(explorerSource, /\[44,\s*44\]/);
	assert.match(explorerSource, /\[22,\s*22\]/);
	assert.match(explorerSource, /sticky bottom-0/);
	assert.match(explorerSource, /widget-map-inspector-anchored/);
	assert.match(explorerSource, /cooperativeGestures=\{modalNeedsScroll\}/);
	assert.match(explorerSource, /bind:this=\{modalBodyEl\}[^>]*overflow-y-auto/);
	assert.match(
		explorerSource,
		/shellClass="[^"]*min-h-\[160px\][^"]*shrink-0[^"]*overflow-hidden"/
	);
	assert.match(explorerSource, /removeOutsideVisibleBounds:\s*false/);
	assert.match(explorerSource, /function\s+focusInspectorPrimaryAction\(/);
	assert.match(explorerSource, /data-inspector-keyboard-hint/);
	assert.match(explorerSource, /panBy\s*\(/);
	assert.match(explorerSource, /prefers-reduced-motion:\s*reduce/);
	assert.match(explorerSource, /untrack\(\(\)\s*=>\s*selectedId\)/);
	assert.match(explorerSource, /function\s+clearSelection\(/);

	const leafletCss = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/map/leaflet.css'), 'utf8');
	assert.match(
		leafletCss,
		/\.accessible-map-shell\s*\{[\s\S]*?isolation:\s*isolate;\s*z-index:\s*0/
	);
	assert.match(leafletCss, /@media\s*\(pointer:\s*coarse\)/);
	assert.match(leafletCss, /\.accessible-map-shell\s+\.leaflet-bar[\s\S]*?gap:\s*4px/);
	assert.match(
		leafletCss,
		/min-width:\s*44px;\s*min-height:\s*44px;\s*width:\s*44px;\s*height:\s*44px/
	);
	assert.match(
		leafletCss,
		/\.accessible-map-shell\s+\.leaflet-control-attribution\s+a\s*\{[\s\S]*?min-width:\s*24px;\s*min-height:\s*24px/
	);
	assert.match(
		leafletCss,
		/\.accessible-map-shell\s+\.leaflet-container\.leaflet-cooperative-touch\s*\{[\s\S]*?touch-action:\s*pan-x\s+pan-y/
	);
	assert.match(leafletCss, /\.theme-light\s+\.accessible-map-shell\s+\.map-cluster-btn/);
	assert.match(leafletCss, /\.theme-dark\s+\.accessible-map-shell\s+\.map-cluster-btn/);

	const widgetFrameSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/routes/ride/widget/frame/+page.svelte'),
		'utf8'
	);
	assert.match(
		widgetFrameSource,
		/<DirectoryMapExplorer[\s\S]*?cluster=\{true\}/,
		'ride/widget/frame/+page.svelte must enable clustering on DirectoryMapExplorer'
	);
	assert.match(widgetFrameSource, /\.map-wrap\s*\{[^}]*overflow:\s*clip;/s);
	assert.doesNotMatch(widgetFrameSource, /\.map-wrap\s*\{[^}]*overflow:\s*hidden;/s);

	const pickerSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/lib/components/map/CoordinatePinPicker.svelte'),
		'utf8'
	);
	assert.doesNotMatch(
		pickerSource,
		/<input[\s\S]*?(?<![:\w-])text-sm\b/,
		'CoordinatePinPicker inputs must not use unprefixed sub-16px text-sm on mobile'
	);
	assert.match(pickerSource, /<input[\s\S]*?\btext-base\b/);
	assert.match(pickerSource, /bind:singleFingerPan/);

	for (const wrapperRel of [
		'src/routes/ride/+page.svelte',
		'src/routes/groups/+page.svelte',
		'src/routes/volunteer/+page.svelte'
	]) {
		const wrapperSource = fs.readFileSync(path.join(REPO_ROOT, wrapperRel), 'utf8');
		assert.match(
			wrapperSource,
			/-m-4[^\n"]*overflow-x-clip/,
			`${wrapperRel} root full-bleed wrapper must use overflow-x-clip so [data-map-inspector] stays viewport-sticky`
		);
		assert.doesNotMatch(
			wrapperSource,
			/-m-4[^\n"]*overflow-hidden/,
			`${wrapperRel} root full-bleed wrapper must not use overflow-hidden`
		);
	}

	const volunteerExplorerSource = fs.readFileSync(
		path.join(REPO_ROOT, 'src/lib/components/volunteer/VolunteerEventsExplorer.svelte'),
		'utf8'
	);
	assert.match(
		volunteerExplorerSource,
		/volunteer-hub-page[^\n"]*overflow-x-clip/,
		'src/lib/components/volunteer/VolunteerEventsExplorer.svelte root wrapper must use overflow-x-clip so [data-map-inspector] stays viewport-sticky'
	);
	assert.doesNotMatch(
		volunteerExplorerSource,
		/volunteer-hub-page[^\n"]*overflow-hidden/,
		'src/lib/components/volunteer/VolunteerEventsExplorer.svelte root wrapper must not use overflow-hidden'
	);

	assert.match(shellSource, /--map-top-obstruction/);
	assert.match(shellSource, /--map-bottom-obstruction/);
	assert.match(
		leafletCss,
		/\.accessible-map-shell\s+\.leaflet-top\s*\{[\s\S]*?var\(--map-top-obstruction,\s*0px\)/
	);
	assert.match(explorerSource, /pointer-coarse:hidden/);
	assert.match(
		explorerSource,
		/@media\s*\(pointer:\s*coarse\)[\s\S]*?\.widget-inspector-kbd-hint\s*\{\s*display:\s*none/
	);
	assert.match(explorerSource, /h-\[98dvh\][\s\S]*?sm:h-\[94dvh\]/);
	assert.match(
		explorerSource,
		/<span>Close\s*<span class="sr-only sm:not-sr-only">\s*Expanded Map<\/span><\/span>/
	);
});

test('Playwright 375x667 verifies coarse-pointer pan/zoom, one-finger Pan map toggle, inline/widget/modal selection-sheet tap targets, keyboard focus restoration, and CoordinatePinPicker 16px+/44px+ controls', async (t) => {
	const harness = await getSharedMapHarness();

	await withMobileTouchPage(t, async (context) => {
		let page = await gotoReadyFixture(
			context,
			null,
			`${harness.origin}/__test/directory-map`,
			harness.vite
		);

		await page.evaluate(() => {
			const shell = document.querySelector('.accessible-map-shell');
			if (shell) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + shell.getBoundingClientRect().top - 180),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(120);

		const controls = await assertCoarseControlTargets(page, 'DirectoryMapExplorer inline');
		assert.ok(controls.pins.length >= 2, 'Expected individual 44x44 map pin buttons');
		assert.ok(controls.clusters.length >= 1, 'Expected 44x44 cluster button');
		assert.ok(controls.panBtn, 'Expected >=44x44 Pan map toggle button on coarse pointer');
		assert.equal(controls.panBtn.ariaPressed, 'false');

		// 1. Cooperative single-finger vertical swipe scrolls page natively without panning map & displays two-finger hint
		const beforeSwipe = await page.evaluate(() => {
			const container = document.querySelector('.leaflet-container');
			const marker =
				document.querySelector('.map-cluster-btn') || document.querySelector('.map-pin-btn');
			const cr = container?.getBoundingClientRect();
			const mr = marker?.getBoundingClientRect();
			return {
				scrollY: window.scrollY,
				relY: cr && mr ? mr.y - cr.y : null
			};
		});
		await dispatchSingleFingerSwipe(page, '.leaflet-container', { deltaY: -150 });
		const afterSwipe = await page.evaluate(() => {
			const container = document.querySelector('.leaflet-container');
			const marker =
				document.querySelector('.map-cluster-btn') || document.querySelector('.map-pin-btn');
			const cr = container?.getBoundingClientRect();
			const mr = marker?.getBoundingClientRect();
			return {
				scrollY: window.scrollY,
				relY: cr && mr ? mr.y - cr.y : null,
				touchAction: container ? window.getComputedStyle(container).touchAction : '',
				hintText: document.querySelector('.map-gesture-hint')?.textContent?.trim() ?? ''
			};
		});
		assert.ok(
			afterSwipe.scrollY > beforeSwipe.scrollY,
			`Expected single-finger swipe to scroll page: before=${beforeSwipe.scrollY}, after=${afterSwipe.scrollY}`
		);
		assert.ok(
			beforeSwipe.relY !== null &&
				afterSwipe.relY !== null &&
				Math.abs(afterSwipe.relY - beforeSwipe.relY) <= 1,
			'Expected cooperative single-finger swipe not to pan markers inside the map canvas'
		);
		assert.match(afterSwipe.touchAction, /pan-x\s+pan-y|pan-y\s+pan-x/);
		assert.match(afterSwipe.hintText, /two fingers/i);

		// Re-align map shell clear of sticky header before testing two-finger multi-touch pan/zoom
		await page.evaluate(() => {
			const shell = document.querySelector('.accessible-map-shell');
			const header = document.querySelector('.app-header');
			const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
			if (shell) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + shell.getBoundingClientRect().top - (headerBottom + 8)),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(100);

		// 2. Two-finger multi-touch gesture pans/zooms map inside .leaflet-container, plus 44px zoom control tap
		const beforeTwoFinger = await page.evaluate(() => {
			const container = document.querySelector('.leaflet-container');
			const marker =
				document.querySelector('.map-cluster-btn') || document.querySelector('.map-pin-btn');
			const cr = container?.getBoundingClientRect();
			const mr = marker?.getBoundingClientRect();
			return cr && mr ? { relX: mr.x - cr.x, relY: mr.y - cr.y } : null;
		});
		await dispatchTwoFingerPanAndZoom(page, '.leaflet-container');
		const afterTwoFinger = await page.evaluate(() => {
			const container = document.querySelector('.leaflet-container');
			const marker =
				document.querySelector('.map-cluster-btn') || document.querySelector('.map-pin-btn');
			const cr = container?.getBoundingClientRect();
			const mr = marker?.getBoundingClientRect();
			return cr && mr ? { relX: mr.x - cr.x, relY: mr.y - cr.y } : null;
		});
		assert.ok(
			beforeTwoFinger &&
				afterTwoFinger &&
				Math.hypot(
					afterTwoFinger.relX - beforeTwoFinger.relX,
					afterTwoFinger.relY - beforeTwoFinger.relY
				) > 3,
			'Expected two-finger multi-touch gesture to pan/zoom map markers inside .leaflet-container'
		);
		await page.locator('.leaflet-control-zoom-out').first().tap();
		await page.waitForTimeout(250);

		// 3. One-finger Pan map toggle switches to direct single-finger map panning without scrolling page
		await page.evaluate(() => {
			const shell = document.querySelector('.accessible-map-shell');
			const header = document.querySelector('.app-header');
			const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
			if (shell) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + shell.getBoundingClientRect().top - (headerBottom + 8)),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(120);

		const panToggle = page.locator('.accessible-map-shell .map-pan-toggle').first();
		await panToggle.tap();
		await page.waitForTimeout(120);

		const toggleActiveState = await page.evaluate(() => {
			const btn = document.querySelector('.accessible-map-shell .map-pan-toggle');
			const container = document.querySelector('.accessible-map-shell .leaflet-container');
			const marker =
				document.querySelector('.map-pin-btn') || document.querySelector('.map-cluster-btn');
			const r = marker?.getBoundingClientRect();
			return {
				ariaPressed: btn?.getAttribute('aria-pressed') ?? '',
				hasCooperativeClass: container?.classList.contains('leaflet-cooperative-touch') ?? true,
				scrollY: window.scrollY,
				markerRect: r ? { x: r.x, y: r.y } : null
			};
		});
		assert.equal(toggleActiveState.ariaPressed, 'true');
		assert.equal(toggleActiveState.hasCooperativeClass, false);

		await dispatchSingleFingerSwipe(page, '.leaflet-container', { deltaX: -65, deltaY: -80 });
		const afterDirectPan = await page.evaluate(() => {
			const marker =
				document.querySelector('.map-pin-btn') || document.querySelector('.map-cluster-btn');
			const r = marker?.getBoundingClientRect();
			return {
				scrollY: window.scrollY,
				hintVisible: Boolean(document.querySelector('.map-gesture-hint')),
				markerRect: r ? { x: r.x, y: r.y } : null
			};
		});
		assert.equal(afterDirectPan.scrollY, toggleActiveState.scrollY);
		assert.equal(afterDirectPan.hintVisible, false);
		assert.ok(
			toggleActiveState.markerRect &&
				afterDirectPan.markerRect &&
				Math.hypot(
					afterDirectPan.markerRect.x - toggleActiveState.markerRect.x,
					afterDirectPan.markerRect.y - toggleActiveState.markerRect.y
				) > 25,
			'Expected single-finger drag with Pan map active to move map markers directly'
		);

		await dispatchSingleFingerSwipe(page, '.leaflet-container', { deltaX: 65, deltaY: 80 });
		await panToggle.tap();
		await page.waitForTimeout(120);
		assert.equal(await panToggle.getAttribute('aria-pressed'), 'false');

		// 4. Header obstruction offset/clamping & inline pin selection: sticky sheet stays 100% in 375x667, top controls stay below 77px .app-header, gesture hint clears sheet, & covered pin pans above sheet
		await page.evaluate(() => {
			const canvas = document.querySelector('.accessible-map-shell .leaflet-container');
			if (canvas) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + canvas.getBoundingClientRect().top - 20),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(100);

		const partiallyCoveredControls = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const pan = document.querySelector('.accessible-map-shell .map-pan-toggle');
			const zoomIn = document.querySelector('.accessible-map-shell .leaflet-control-zoom-in');
			const zoomOut = document.querySelector('.accessible-map-shell .leaflet-control-zoom-out');
			const hr = header?.getBoundingClientRect();
			const checkHit = (/** @type {Element | null} */ el) => {
				if (!el) return null;
				const r = el.getBoundingClientRect();
				const hit = document.elementFromPoint(
					Math.round(r.left + r.width / 2),
					Math.round(r.top + r.height / 2)
				);
				return {
					top: r.top,
					bottom: r.bottom,
					unobstructed: Boolean(hit && (hit === el || el.contains(hit)))
				};
			};
			return {
				headerBottom: hr?.bottom ?? 0,
				pan: checkHit(pan),
				zoomIn: checkHit(zoomIn),
				zoomOut: checkHit(zoomOut)
			};
		});
		assert.equal(partiallyCoveredControls.headerBottom, 77);
		assert.ok(
			partiallyCoveredControls.pan &&
				partiallyCoveredControls.pan.top >= partiallyCoveredControls.headerBottom - 0.5 &&
				partiallyCoveredControls.pan.unobstructed,
			`Expected Pan map below 77px .app-header when scrolled: ${JSON.stringify(partiallyCoveredControls)}`
		);
		assert.ok(
			partiallyCoveredControls.zoomIn &&
				partiallyCoveredControls.zoomIn.top >= partiallyCoveredControls.headerBottom - 0.5 &&
				partiallyCoveredControls.zoomIn.unobstructed &&
				partiallyCoveredControls.zoomOut &&
				partiallyCoveredControls.zoomOut.unobstructed,
			`Expected zoom +/- below 77px .app-header when scrolled: ${JSON.stringify(partiallyCoveredControls)}`
		);

		// Scroll nearly off screen and verify --map-top-obstruction clamps above .leaflet-control-attribution
		await page.evaluate(() => {
			const canvas = document.querySelector('.accessible-map-shell .leaflet-container');
			if (canvas) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + canvas.getBoundingClientRect().bottom - 110),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(100);
		const clampedControls = await page.evaluate(() => {
			const attr = document
				.querySelector('.accessible-map-shell .leaflet-control-attribution')
				?.getBoundingClientRect();
			const zoomOut = document
				.querySelector('.accessible-map-shell .leaflet-control-zoom-out')
				?.getBoundingClientRect();
			const pan = document
				.querySelector('.accessible-map-shell .map-pan-toggle')
				?.getBoundingClientRect();
			return {
				attrTop: attr?.top ?? 0,
				zoomOutBottom: zoomOut?.bottom ?? 0,
				panBottom: pan?.bottom ?? 0
			};
		});
		assert.ok(
			clampedControls.zoomOutBottom <= clampedControls.attrTop + 0.5 &&
				clampedControls.panBottom <= clampedControls.attrTop + 0.5,
			`Expected top controls to clamp above attribution links: ${JSON.stringify(clampedControls)}`
		);

		// Position canvas partially under .app-header (top = 20 < 77) and tap lowest visible pin
		await page.evaluate(() => {
			const canvas = document.querySelector('.accessible-map-shell .leaflet-container');
			if (canvas) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + canvas.getBoundingClientRect().top - 20),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(100);

		const lowestPinIdx = await page.evaluate(() => {
			const headerBottom =
				document.querySelector('.app-header')?.getBoundingClientRect().bottom ?? 0;
			const pins = Array.from(document.querySelectorAll('.map-pin-btn'));
			let bestIdx = 0;
			let bestTop = -Infinity;
			pins.forEach((pin, idx) => {
				const r = pin.getBoundingClientRect();
				if (r.top >= headerBottom + 8 && r.bottom <= window.innerHeight - 8 && r.top > bestTop) {
					bestTop = r.top;
					bestIdx = idx;
				}
			});
			return bestIdx;
		});
		await page.locator('.map-pin-btn').nth(lowestPinIdx).tap();
		await page.waitForTimeout(550);

		const inlineSheet = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const canvas = document.querySelector('.accessible-map-shell .leaflet-container');
			const panBtn = document.querySelector('.accessible-map-shell .map-pan-toggle');
			const zoomIn = document.querySelector('.accessible-map-shell .leaflet-control-zoom-in');
			const zoomOut = document.querySelector('.accessible-map-shell .leaflet-control-zoom-out');
			const viewLink = Array.from(document.querySelectorAll('.accessible-map-shell a')).find((a) =>
				/view ride/i.test(a.textContent || '')
			);
			const clearBtn = Array.from(document.querySelectorAll('.accessible-map-shell button')).find(
				(b) => /^clear$/i.test((b.textContent || '').trim())
			);
			const selectedPin = document.querySelector('.map-pin-btn.is-selected');
			const sheet = viewLink?.closest('[data-map-inspector]');
			const kbdHintEl = sheet?.querySelector('[data-inspector-keyboard-hint]');
			const hr = header?.getBoundingClientRect();
			const canvasR = canvas?.getBoundingClientRect();
			const vr = viewLink?.getBoundingClientRect();
			const cr = clearBtn?.getBoundingClientRect();
			const pr = selectedPin?.getBoundingClientRect();
			const sr = sheet?.getBoundingClientRect();
			const hitMatches = (/** @type {Element | null | undefined} */ el) => {
				if (!el) return false;
				const r = el.getBoundingClientRect();
				const hit = document.elementFromPoint(
					Math.round(r.left + r.width / 2),
					Math.round(r.top + r.height / 2)
				);
				return Boolean(hit && (hit === el || el.contains(hit)));
			};
			return {
				activeIsViewLink: document.activeElement === viewLink,
				headerBottom: hr?.bottom ?? 0,
				canvasTop: canvasR?.top ?? 0,
				sheetPosition: sheet ? window.getComputedStyle(sheet).position : '',
				kbdHintDisplay: kbdHintEl ? window.getComputedStyle(kbdHintEl).display : '',
				panUnobstructed: hitMatches(panBtn),
				zoomInUnobstructed: hitMatches(zoomIn),
				zoomOutUnobstructed: hitMatches(zoomOut),
				view: vr ? { top: vr.top, bottom: vr.bottom, width: vr.width, height: vr.height } : null,
				clear: cr ? { top: cr.top, bottom: cr.bottom, width: cr.width, height: cr.height } : null,
				pin: pr ? { top: pr.top, bottom: pr.bottom } : null,
				pinUnobstructed: hitMatches(selectedPin),
				sheet: sr ? { top: sr.top, bottom: sr.bottom } : null
			};
		});
		assert.equal(
			inlineSheet.activeIsViewLink,
			false,
			'Pointer tap must not steal focus onto the inspector CTA link'
		);
		assert.equal(inlineSheet.sheetPosition, 'sticky');
		assert.equal(
			inlineSheet.kbdHintDisplay,
			'none',
			'Coarse pointer must hide desktop [data-inspector-keyboard-hint]'
		);
		assert.ok(
			inlineSheet.canvasTop >= inlineSheet.headerBottom + 4,
			`Expected revealSelectionInline to restore header clearance: canvasTop=${inlineSheet.canvasTop}, headerBottom=${inlineSheet.headerBottom}`
		);
		assert.equal(inlineSheet.panUnobstructed, true, 'Expected Pan map unobstructed after pin tap');
		assert.equal(
			inlineSheet.zoomInUnobstructed,
			true,
			'Expected Zoom in unobstructed after pin tap'
		);
		assert.equal(
			inlineSheet.zoomOutUnobstructed,
			true,
			'Expected Zoom out unobstructed after pin tap'
		);
		assert.ok(
			inlineSheet.view &&
				inlineSheet.view.top >= 0 &&
				inlineSheet.view.bottom <= 667 &&
				inlineSheet.view.width >= 44 &&
				inlineSheet.view.height >= 44
		);
		assert.ok(
			inlineSheet.clear &&
				inlineSheet.clear.top >= 0 &&
				inlineSheet.clear.bottom <= 667 &&
				inlineSheet.clear.width >= 44 &&
				inlineSheet.clear.height >= 44
		);
		assert.ok(
			inlineSheet.pin && inlineSheet.sheet && inlineSheet.pin.bottom <= inlineSheet.sheet.top + 2,
			'Expected selected pin to pan above sticky selection sheet'
		);
		assert.equal(
			inlineSheet.pinUnobstructed,
			true,
			'Expected selected pin to remain unobstructed after pointer tap'
		);

		// Single-finger swipe while sticky sheet overlaps map offsets .map-gesture-hint above [data-map-inspector]
		await dispatchSingleFingerSwipe(page, '.accessible-map-shell .leaflet-container', {
			deltaY: 40
		});
		const hintAboveSheet = await page.evaluate(() => {
			const hint = document.querySelector('.accessible-map-shell .map-gesture-hint');
			const sheet = document.querySelector('.accessible-map-shell [data-map-inspector]');
			const hr = hint?.getBoundingClientRect();
			const sr = sheet?.getBoundingClientRect();
			return hr && sr ? { hintBottom: hr.bottom, sheetTop: sr.top } : null;
		});
		assert.ok(
			hintAboveSheet && hintAboveSheet.hintBottom <= hintAboveSheet.sheetTop + 0.5,
			`Expected .map-gesture-hint above sticky [data-map-inspector]: ${JSON.stringify(hintAboveSheet)}`
		);

		await page.locator('.accessible-map-shell button', { hasText: /\bclear\b/i }).tap();
		await page.waitForTimeout(150);

		// 5. Keyboard focus, skip link, trailing skip target, inline marker Escape bypass, direct CTA focus handoff (0 Tabs), 1-Tab Clear, Escape return, & cluster zoom preservation
		const skipLink = page.locator('.accessible-map-shell a.skip-map-controls').first();
		await skipLink.focus();
		const skipMetrics = await page.evaluate(() => {
			const el = document.activeElement;
			const r = el?.getBoundingClientRect();
			return { text: el?.textContent?.trim() ?? '', width: r?.width ?? 0, height: r?.height ?? 0 };
		});
		assert.equal(skipMetrics.text, 'Skip map controls');
		assert.ok(skipMetrics.width > 80 && skipMetrics.height >= 32);
		await page.keyboard.press('Enter');
		const skipTargetCheck = await page.evaluate(() => {
			const active = document.activeElement;
			const inspector = document.querySelector('.accessible-map-shell [data-map-inspector]');
			return {
				id: active?.id ?? '',
				afterInspector: Boolean(
					active &&
					inspector &&
					Boolean(active.compareDocumentPosition(inspector) & Node.DOCUMENT_POSITION_PRECEDING)
				)
			};
		});
		assert.match(skipTargetCheck.id, /-after-map$/);
		assert.equal(
			skipTargetCheck.afterInspector,
			true,
			'Trailing skip target must follow [data-map-inspector] at the end of AccessibleMapShell'
		);

		const mapGroup = page.locator('.accessible-map-shell .leaflet-container[role="group"]').first();
		await mapGroup.focus();
		const pinBeforeKeyPan = await page.evaluate(() => {
			const r = document.querySelector('.map-pin-btn')?.getBoundingClientRect();
			return r ? r.y : null;
		});
		await page.keyboard.press('ArrowDown');
		await page.waitForTimeout(220);
		const pinAfterKeyPan = await page.evaluate(() => {
			const r = document.querySelector('.map-pin-btn')?.getBoundingClientRect();
			return r ? r.y : null;
		});
		assert.ok(
			pinBeforeKeyPan !== null &&
				pinAfterKeyPan !== null &&
				Math.abs(pinAfterKeyPan - pinBeforeKeyPan) > 5,
			'Expected ArrowDown on focused map canvas to pan markers'
		);

		// Escape on unselected inline marker (.map-pin-btn and .map-cluster-btn) focuses trailing skip target
		const firstPin = page.locator('.accessible-map-shell .map-pin-btn').first();
		await firstPin.focus();
		await page.keyboard.press('Escape');
		const afterPinEscapeSkipId = await page.evaluate(() => document.activeElement?.id ?? '');
		assert.match(
			afterPinEscapeSkipId,
			/-after-map$/,
			'Expected Escape on unselected inline .map-pin-btn to focus trailing skip target'
		);

		const inlineClusterForBypass = page.locator('.accessible-map-shell .map-cluster-btn').first();
		await inlineClusterForBypass.focus();
		await page.keyboard.press('Escape');
		const afterClusterEscapeSkipId = await page.evaluate(() => document.activeElement?.id ?? '');
		assert.match(
			afterClusterEscapeSkipId,
			/-after-map$/,
			'Expected Escape on inline .map-cluster-btn to focus trailing skip target'
		);

		await firstPin.focus();
		const beforeKeySelect = await page.evaluate(() => {
			const el = document.activeElement;
			const cs = el ? window.getComputedStyle(el) : null;
			return {
				itemId: el instanceof HTMLElement ? (el.dataset.mapItemId ?? '') : '',
				ariaPressed: el?.getAttribute('aria-pressed') ?? '',
				ariaControls: el?.getAttribute('aria-controls') ?? '',
				outlineStyle: cs?.outlineStyle ?? 'none'
			};
		});
		assert.equal(beforeKeySelect.ariaPressed, 'false');
		assert.ok(beforeKeySelect.ariaControls.length > 0);
		assert.notEqual(beforeKeySelect.outlineStyle, 'none');

		await page.keyboard.press('Enter');
		await page.waitForTimeout(200);
		const afterKeySelect = await page.evaluate((/** @type {string} */ controlsId) => {
			const active = document.activeElement;
			const inspector = controlsId ? document.getElementById(controlsId) : null;
			const selectedPin = document.querySelector('.accessible-map-shell .map-pin-btn.is-selected');
			const pr = selectedPin?.getBoundingClientRect();
			const vr = active?.getBoundingClientRect();
			const sr = inspector?.getBoundingClientRect();
			const pinHit =
				pr &&
				document.elementFromPoint(
					Math.round(pr.left + pr.width / 2),
					Math.round(pr.top + pr.height / 2)
				);
			const viewHit =
				vr &&
				document.elementFromPoint(
					Math.round(vr.left + vr.width / 2),
					Math.round(vr.top + vr.height / 2)
				);
			return {
				activeTag: active?.tagName ?? '',
				activeText: (active?.textContent || '').trim(),
				activeInInspectorActions: Boolean(active?.closest('[data-inspector-actions]')),
				selectedAriaPressed: selectedPin?.getAttribute('aria-pressed') ?? '',
				heading: inspector?.querySelector('h3')?.textContent?.trim() ?? '',
				pinAboveSheet: Boolean(pr && sr && pr.bottom <= sr.top + 2),
				pinUnobstructed: Boolean(
					selectedPin && pinHit && (pinHit === selectedPin || selectedPin.contains(pinHit))
				),
				viewUnobstructed: Boolean(
					active && viewHit && (viewHit === active || active.contains(viewHit))
				)
			};
		}, beforeKeySelect.ariaControls);
		assert.equal(
			afterKeySelect.activeTag,
			'A',
			'Enter on .map-pin-btn must focus primary CTA link in 0 extra Tabs'
		);
		assert.match(afterKeySelect.activeText, /^view ride$/i);
		assert.equal(afterKeySelect.activeInInspectorActions, true);
		assert.equal(afterKeySelect.selectedAriaPressed, 'true');
		assert.ok(afterKeySelect.heading.length > 0);
		assert.equal(afterKeySelect.pinAboveSheet, true);
		assert.equal(afterKeySelect.pinUnobstructed, true);
		assert.equal(afterKeySelect.viewUnobstructed, true);

		// 1 Tab from focused CTA link focuses Clear
		await page.keyboard.press('Tab');
		const clearFocused = await page.evaluate(() => ({
			tag: document.activeElement?.tagName ?? '',
			text: (document.activeElement?.textContent || '').trim()
		}));
		assert.equal(clearFocused.tag, 'BUTTON');
		assert.equal(clearFocused.text, 'Clear');

		// Activating Clear restores focus to trigger .map-pin-btn
		await page.keyboard.press('Enter');
		await page.waitForTimeout(150);
		const restoredPinFocus = await page.evaluate(() => ({
			isPinBtn: document.activeElement?.classList.contains('map-pin-btn') ?? false,
			itemId:
				document.activeElement instanceof HTMLElement
					? (document.activeElement.dataset.mapItemId ?? '')
					: '',
			ariaPressed: document.activeElement?.getAttribute('aria-pressed') ?? ''
		}));
		assert.equal(restoredPinFocus.isPinBtn, true);
		assert.equal(restoredPinFocus.itemId, beforeKeySelect.itemId);
		assert.equal(restoredPinFocus.ariaPressed, 'false');

		// Space on .map-pin-btn also focuses CTA in 0 extra Tabs, and Escape inside inspector clears & restores focus to .map-pin-btn
		await page.keyboard.press('Space');
		await page.waitForTimeout(180);
		const afterSpaceInline = await page.evaluate(() => ({
			tag: document.activeElement?.tagName ?? '',
			text: (document.activeElement?.textContent || '').trim(),
			inActions: Boolean(document.activeElement?.closest('[data-inspector-actions]'))
		}));
		assert.equal(afterSpaceInline.tag, 'A');
		assert.match(afterSpaceInline.text, /^view ride$/i);
		assert.equal(afterSpaceInline.inActions, true);

		await page.keyboard.press('Escape');
		await page.waitForTimeout(150);
		const afterEscapeInline = await page.evaluate(() => ({
			isPinBtn: document.activeElement?.classList.contains('map-pin-btn') ?? false,
			itemId:
				document.activeElement instanceof HTMLElement
					? (document.activeElement.dataset.mapItemId ?? '')
					: '',
			ariaPressed: document.activeElement?.getAttribute('aria-pressed') ?? ''
		}));
		assert.equal(afterEscapeInline.isPinBtn, true);
		assert.equal(afterEscapeInline.itemId, beforeKeySelect.itemId);
		assert.equal(afterEscapeInline.ariaPressed, 'false');

		// Expanding a 44px cluster button zooms in, keeps all pins mounted in DOM, and selecting an unclustered pin preserves expanded zoom
		const clusterBtn = page.locator('.accessible-map-shell .map-cluster-btn').first();
		await clusterBtn.focus();
		await page.keyboard.press('Enter');
		await page.waitForTimeout(350);
		const pinsAfterClusterExpand = await page.locator('.accessible-map-shell .map-pin-btn').count();
		assert.ok(pinsAfterClusterExpand >= 4);
		await page
			.locator('.accessible-map-shell .map-pin-btn[data-map-item-id="tempe-lake-roll"]')
			.tap();
		await page.waitForTimeout(250);
		const pinsAfterSelect = await page.locator('.accessible-map-shell .map-pin-btn').count();
		assert.equal(
			pinsAfterSelect,
			pinsAfterClusterExpand,
			'Selecting an expanded pin must not reset zoom/cluster state'
		);
		await page.locator('.accessible-map-shell button', { hasText: /\bclear\b/i }).tap();
		await page.waitForTimeout(150);

		// 6. Expanded modal dialog: direct single-finger drag, pinned 44px footer actions, focus trap, & Escape focus restore
		const expandBtn = page.getByRole('button', { name: /expand map/i });
		await expandBtn.focus();
		await page.keyboard.press('Enter');

		const dialog = page.locator('[role="dialog"]');
		await dialog.waitFor({ state: 'visible' });
		await page.locator('[role="dialog"] .leaflet-container').waitFor({ state: 'visible' });
		await page.waitForTimeout(350);

		const initialModalFocus = await page.evaluate(() =>
			(document.activeElement?.textContent || '').trim()
		);
		assert.match(initialModalFocus, /Close Expanded Map/i);

		const modalMetrics375 = await page.evaluate(() => {
			const dlg = document.querySelector('[role="dialog"]');
			const heading = dlg?.querySelector('h2');
			const closeBtn = Array.from(dlg?.querySelectorAll('button') ?? []).find((b) =>
				/close expanded map/i.test(b.textContent || '')
			);
			const canvas = dlg?.querySelector('.leaflet-container');
			const kbdHintEl = dlg?.querySelector('[data-inspector-keyboard-hint]');
			const hr = heading?.getBoundingClientRect();
			const cr = closeBtn?.getBoundingClientRect();
			return {
				canvasHeight: canvas?.getBoundingClientRect().height ?? 0,
				kbdHintDisplay: kbdHintEl ? window.getComputedStyle(kbdHintEl).display : '',
				sameHeaderRow: Boolean(
					hr && cr && Math.abs((hr.top + hr.bottom) / 2 - (cr.top + cr.bottom) / 2) <= 12
				)
			};
		});
		assert.equal(modalMetrics375.sameHeaderRow, true, '375x667 modal header must stay on one row');
		assert.equal(modalMetrics375.kbdHintDisplay, 'none');
		assert.ok(
			modalMetrics375.canvasHeight > 380,
			`375x667 Expand Map canvas must exceed 380px, got ${modalMetrics375.canvasHeight}`
		);

		await assertCoarseControlTargets(
			page,
			'DirectoryMapExplorer modal',
			'[role="dialog"] .accessible-map-shell'
		);

		const modalMarkerBefore = await page.evaluate(() => {
			const marker =
				document.querySelector('[role="dialog"] .map-pin-btn') ||
				document.querySelector('[role="dialog"] .map-cluster-btn');
			const r = marker?.getBoundingClientRect();
			return r ? { x: r.x, y: r.y } : null;
		});
		await dispatchSingleFingerSwipe(page, '[role="dialog"] .leaflet-container', { deltaY: -80 });
		const modalMarkerAfter = await page.evaluate(() => {
			const marker =
				document.querySelector('[role="dialog"] .map-pin-btn') ||
				document.querySelector('[role="dialog"] .map-cluster-btn');
			const r = marker?.getBoundingClientRect();
			return r ? { x: r.x, y: r.y } : null;
		});
		assert.ok(
			modalMarkerBefore &&
				modalMarkerAfter &&
				Math.abs(modalMarkerAfter.y - modalMarkerBefore.y) > 20,
			'Expected modal map (cooperativeGestures=false) to pan directly on single-finger drag'
		);
		await dispatchSingleFingerSwipe(page, '[role="dialog"] .leaflet-container', { deltaY: 80 });

		const modalPinCenter = await page.evaluate(() => {
			const canvas = document.querySelector('[role="dialog"] .leaflet-container');
			const cr = canvas?.getBoundingClientRect();
			if (!cr) return null;
			const pins = Array.from(document.querySelectorAll('[role="dialog"] .map-pin-btn'));
			for (const pin of pins) {
				const r = pin.getBoundingClientRect();
				if (r.top >= cr.top + 8 && r.bottom <= cr.bottom - 8) {
					return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
				}
			}
			return null;
		});
		assert.ok(modalPinCenter, 'Expected visible pin inside modal map canvas');
		await page.touchscreen.tap(modalPinCenter.x, modalPinCenter.y);
		await page.waitForTimeout(350);

		const modalFooter = await page.evaluate(() => {
			const dlg = document.querySelector('[role="dialog"]');
			const closeR = Array.from(dlg?.querySelectorAll('button') ?? [])
				.find((b) => /close expanded map/i.test(b.textContent || ''))
				?.getBoundingClientRect();
			const viewR = Array.from(dlg?.querySelectorAll('a') ?? [])
				.find((a) => /view ride/i.test(a.textContent || ''))
				?.getBoundingClientRect();
			const clearR = Array.from(dlg?.querySelectorAll('button') ?? [])
				.find((b) => /^clear$/i.test((b.textContent || '').trim()))
				?.getBoundingClientRect();
			return {
				close: closeR
					? { width: closeR.width, height: closeR.height, bottom: closeR.bottom }
					: null,
				view: viewR ? { width: viewR.width, height: viewR.height, bottom: viewR.bottom } : null,
				clear: clearR ? { width: clearR.width, height: clearR.height, bottom: clearR.bottom } : null
			};
		});
		assert.ok(modalFooter.close && modalFooter.close.width >= 44 && modalFooter.close.height >= 44);
		assert.ok(
			modalFooter.view &&
				modalFooter.view.width >= 44 &&
				modalFooter.view.height >= 44 &&
				modalFooter.view.bottom <= 667
		);
		assert.ok(
			modalFooter.clear &&
				modalFooter.clear.width >= 44 &&
				modalFooter.clear.height >= 44 &&
				modalFooter.clear.bottom <= 667
		);

		// Simulate WebKit/Safari touch-tap focus behavior (blurring activeElement to document.body)
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
		});
		await page.keyboard.press('Tab');
		const trappedAfterBlur = await page.evaluate(() =>
			Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement))
		);
		assert.equal(
			trappedAfterBlur,
			true,
			'Tab must return focus inside dialog even from document.body'
		);

		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
		});
		// Clear modal selection via Clear button before testing Escape dismissal
		await page.locator('[role="dialog"] button', { hasText: /\bclear\b/i }).tap();
		await page.waitForTimeout(120);
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) {
				document.activeElement.blur();
			}
		});
		await page.keyboard.press('Escape');
		await page.waitForTimeout(180);
		assert.equal(await dialog.count(), 0);
		const restoredTrigger = await page.evaluate(() =>
			(document.activeElement?.textContent || '').trim()
		);
		assert.match(restoredTrigger, /Expand Map/i);

		// 6a. 320x568 phone regression: unobstructed Pan map & zoom hits on inline tap, single-row sheet actions, and >380px Expand Map modal
		await page.setViewportSize({ width: 320, height: 568 });
		await page.waitForTimeout(150);
		await page.evaluate(() => {
			const canvas = document.querySelector('.accessible-map-shell .leaflet-container');
			if (canvas) {
				window.scrollTo({
					top: Math.max(0, window.scrollY + canvas.getBoundingClientRect().top - 24),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(120);

		const pinIdx320 = await page.evaluate(() => {
			const headerBottom =
				document.querySelector('.app-header')?.getBoundingClientRect().bottom ?? 0;
			const pins = Array.from(document.querySelectorAll('.accessible-map-shell .map-pin-btn'));
			for (let i = pins.length - 1; i >= 0; i--) {
				const r = pins[i].getBoundingClientRect();
				if (r.top >= headerBottom + 8 && r.bottom <= window.innerHeight - 8) {
					return i;
				}
			}
			return 0;
		});
		await page.locator('.accessible-map-shell .map-pin-btn').nth(pinIdx320).tap();
		await page.waitForTimeout(550);

		const inline320 = await page.evaluate(() => {
			const header = document.querySelector('.app-header');
			const pan = document.querySelector('.accessible-map-shell .map-pan-toggle');
			const zoomIn = document.querySelector('.accessible-map-shell .leaflet-control-zoom-in');
			const zoomOut = document.querySelector('.accessible-map-shell .leaflet-control-zoom-out');
			const selectedPin = document.querySelector('.accessible-map-shell .map-pin-btn.is-selected');
			const sheet = document.querySelector('.accessible-map-shell [data-map-inspector]');
			const viewLink = sheet?.querySelector('[data-inspector-actions] a');
			const clearBtn = sheet?.querySelector('[data-inspector-actions] button');
			const kbdHint = sheet?.querySelector('[data-inspector-keyboard-hint]');
			const hitOk = (/** @type {Element | null | undefined} */ el) => {
				if (!el) return false;
				const r = el.getBoundingClientRect();
				const hit = document.elementFromPoint(
					Math.round(r.left + r.width / 2),
					Math.round(r.top + r.height / 2)
				);
				return Boolean(hit && (hit === el || el.contains(hit)));
			};
			const vr = viewLink?.getBoundingClientRect();
			const cr = clearBtn?.getBoundingClientRect();
			const sr = sheet?.getBoundingClientRect();
			const hr = header?.getBoundingClientRect();
			const panR = pan?.getBoundingClientRect();
			const ziR = zoomIn?.getBoundingClientRect();
			return {
				headerBottom: hr?.bottom ?? 0,
				panTop: panR?.top ?? 0,
				zoomInTop: ziR?.top ?? 0,
				panHit: hitOk(pan),
				zoomInHit: hitOk(zoomIn),
				zoomOutHit: hitOk(zoomOut),
				pinHit: hitOk(selectedPin),
				sheetPosition: sheet ? window.getComputedStyle(sheet).position : '',
				sheetBottom: sr?.bottom ?? 999,
				kbdHintDisplay: kbdHint ? window.getComputedStyle(kbdHint).display : '',
				singleRowActions: Boolean(vr && cr && Math.abs(vr.top - cr.top) <= 4)
			};
		});
		assert.equal(inline320.headerBottom, 77);
		assert.ok(inline320.panTop >= 76.5 && inline320.zoomInTop >= 76.5);
		assert.equal(inline320.panHit, true, '320x568: Pan map must remain unobstructed');
		assert.equal(inline320.zoomInHit, true, '320x568: Zoom in must remain unobstructed');
		assert.equal(inline320.zoomOutHit, true, '320x568: Zoom out must remain unobstructed');
		assert.equal(inline320.pinHit, true, '320x568: Selected pin must remain unobstructed');
		assert.equal(inline320.sheetPosition, 'sticky');
		assert.ok(inline320.sheetBottom <= 568.5);
		assert.equal(inline320.kbdHintDisplay, 'none');
		assert.equal(inline320.singleRowActions, true, '320x568: CTA and Clear must stay on one row');

		await page.locator('.accessible-map-shell button', { hasText: /\bclear\b/i }).tap();
		await page.waitForTimeout(150);

		await expandBtn.focus();
		await page.keyboard.press('Enter');
		await dialog.waitFor({ state: 'visible' });
		await page.locator('[role="dialog"] .leaflet-container').waitFor({ state: 'visible' });
		await page.waitForTimeout(300);

		const modalMetrics320 = await page.evaluate(() => {
			const dlg = document.querySelector('[role="dialog"]');
			const heading = dlg?.querySelector('h2');
			const closeBtn = Array.from(dlg?.querySelectorAll('button') ?? []).find((b) =>
				/close expanded map/i.test(b.textContent || '')
			);
			const canvas = dlg?.querySelector('.leaflet-container');
			const kbdHintEl = dlg?.querySelector('[data-inspector-keyboard-hint]');
			const hr = heading?.getBoundingClientRect();
			const cr = closeBtn?.getBoundingClientRect();
			return {
				canvasHeight: canvas?.getBoundingClientRect().height ?? 0,
				kbdHintDisplay: kbdHintEl ? window.getComputedStyle(kbdHintEl).display : '',
				sameHeaderRow: Boolean(
					hr && cr && Math.abs((hr.top + hr.bottom) / 2 - (cr.top + cr.bottom) / 2) <= 12
				)
			};
		});
		assert.equal(modalMetrics320.sameHeaderRow, true, '320x568 modal header must stay on one row');
		assert.equal(modalMetrics320.kbdHintDisplay, 'none');
		assert.ok(
			modalMetrics320.canvasHeight > 380,
			`320x568 Expand Map canvas must exceed 380px, got ${modalMetrics320.canvasHeight}`
		);
		await page.keyboard.press('Escape');
		await page.waitForTimeout(150);
		assert.equal(await dialog.count(), 0);

		// 6b. Short landscape (568x260) & zoomed reflow (320x256) modal regression:
		//     canvas stays within its >=160px slot, modal body scrolls cleanly, and footer View ride & Clear actions activate
		for (const shortVp of [
			{ width: 568, height: 260, label: 'short landscape 568x260' },
			{ width: 320, height: 256, label: 'zoomed reflow 320x256' }
		]) {
			await page.setViewportSize({ width: shortVp.width, height: shortVp.height });
			await page.waitForTimeout(150);

			await expandBtn.focus();
			await page.keyboard.press('Enter');
			await dialog.waitFor({ state: 'visible' });
			await page.locator('[role="dialog"] .leaflet-container').waitFor({ state: 'visible' });
			await page.waitForTimeout(300);

			const findUnobstructedModalPinPoint = () =>
				page.evaluate(() => {
					const dlg = document.querySelector('[role="dialog"]');
					const shell = dlg?.querySelector('.accessible-map-shell');
					const body = shell?.parentElement;
					const br = body?.getBoundingClientRect();
					const sr = shell?.getBoundingClientRect();
					if (!br || !sr) return null;
					const visibleTop = Math.max(br.top, sr.top);
					const visibleBottom = Math.min(br.bottom, sr.bottom);
					const pins = Array.from(dlg?.querySelectorAll('.map-pin-btn') ?? []);
					for (const pin of pins) {
						const r = pin.getBoundingClientRect();
						const cx = Math.round(r.left + r.width / 2);
						const cy = Math.round(r.top + r.height / 2);
						if (
							cy >= visibleTop + 4 &&
							cy <= visibleBottom - 4 &&
							cx >= sr.left + 4 &&
							cx <= sr.right - 4
						) {
							const hit = document.elementFromPoint(cx, cy);
							if (hit && (hit === pin || pin.contains(hit))) {
								return { x: cx, y: cy };
							}
						}
					}
					return null;
				});

			// If markers are clustered inside the 160px canvas at initial zoom, expand clusters or zoom in until an unobstructed pin renders
			let shortPinPoint = null;
			for (let attempt = 0; attempt < 6; attempt++) {
				await page
					.waitForFunction(
						() => !document.querySelector('[role="dialog"] .leaflet-cluster-anim'),
						undefined,
						{ timeout: 1500 }
					)
					.catch(() => {});
				shortPinPoint = await findUnobstructedModalPinPoint();
				if (shortPinPoint) break;
				const clusterPoint = await page.evaluate(() => {
					const dlg = document.querySelector('[role="dialog"]');
					const shell = dlg?.querySelector('.accessible-map-shell');
					const body = shell?.parentElement;
					if (!body || !shell) return null;
					const clusters = Array.from(dlg?.querySelectorAll('.map-cluster-btn') ?? []).filter(
						(el) => window.getComputedStyle(el).opacity !== '0'
					);
					for (const cl of clusters) {
						cl.scrollIntoView({ block: 'center' });
						const r = cl.getBoundingClientRect();
						const br = body.getBoundingClientRect();
						const cx = Math.round(r.left + r.width / 2);
						const cy = Math.round(r.top + r.height / 2);
						if (cy >= br.top + 2 && cy <= br.bottom - 2) {
							const hit = document.elementFromPoint(cx, cy);
							if (hit && (hit === cl || hit.contains(cl) || cl.contains(hit))) {
								return { x: cx, y: cy };
							}
						}
					}
					return null;
				});
				if (clusterPoint) {
					await page.touchscreen.tap(clusterPoint.x, clusterPoint.y);
				} else {
					const zoomInBtn = page.locator('[role="dialog"] .leaflet-control-zoom-in').first();
					if ((await zoomInBtn.count()) > 0) {
						await zoomInBtn.click();
					}
				}
				await page.waitForTimeout(450);
			}

			await page
				.waitForFunction(
					() => !document.querySelector('[role="dialog"] .leaflet-cluster-anim'),
					undefined,
					{ timeout: 1500 }
				)
				.catch(() => {});
			if (!shortPinPoint) {
				shortPinPoint = await findUnobstructedModalPinPoint();
			}
			if (shortPinPoint) {
				await page.touchscreen.tap(shortPinPoint.x, shortPinPoint.y);
			} else {
				const modalPin = page.locator('[role="dialog"] .map-pin-btn').first();
				await modalPin.focus();
				await page.keyboard.press('Enter');
			}
			await page
				.waitForFunction(
					() => Boolean(document.querySelector('[role="dialog"] [data-map-inspector] a')),
					undefined,
					{ timeout: 1500 }
				)
				.catch(() => {});
			await page.waitForTimeout(250);

			const shortLayout = await page.evaluate(() => {
				const dlg = document.querySelector('[role="dialog"]');
				const shell = dlg?.querySelector('.accessible-map-shell');
				const canvas = shell?.querySelector('.leaflet-container');
				const inspector = dlg?.querySelector('[data-map-inspector]');
				const body = shell?.parentElement;
				const viewLink = Array.from(dlg?.querySelectorAll('a') ?? []).find((a) =>
					/view ride/i.test(a.textContent || '')
				);
				const clearBtn = Array.from(dlg?.querySelectorAll('button') ?? []).find((b) =>
					/^clear$/i.test((b.textContent || '').trim())
				);
				const sr = shell?.getBoundingClientRect();
				const cr = canvas?.getBoundingClientRect();
				const ir = inspector?.getBoundingClientRect();
				const br = body?.getBoundingClientRect();
				const vr = viewLink?.getBoundingClientRect();
				const clr = clearBtn?.getBoundingClientRect();

				const viewHit =
					vr &&
					document.elementFromPoint(
						Math.round(vr.left + vr.width / 2),
						Math.round(vr.top + vr.height / 2)
					);
				const clearHit =
					clr &&
					document.elementFromPoint(
						Math.round(clr.left + clr.width / 2),
						Math.round(clr.top + clr.height / 2)
					);

				return {
					vh: window.innerHeight,
					overflowY: body ? window.getComputedStyle(body).overflowY : '',
					cooperativeActive: Boolean(canvas?.classList.contains('leaflet-cooperative-touch')),
					scrollHeight: body?.scrollHeight ?? 0,
					clientHeight: body?.clientHeight ?? 0,
					scrollTop: body?.scrollTop ?? 0,
					shellHeight: sr?.height ?? 0,
					canvasHeight: cr?.height ?? 0,
					canvasInSlot: Boolean(sr && cr && cr.bottom <= sr.bottom + 1 && cr.top >= sr.top - 1),
					canvasAboveFooter: Boolean(cr && ir && cr.bottom <= ir.top + 1),
					bodyRect: br ? { top: br.top, bottom: br.bottom } : null,
					view: vr
						? { left: vr.left, top: vr.top, bottom: vr.bottom, width: vr.width, height: vr.height }
						: null,
					clear: clr
						? {
								left: clr.left,
								top: clr.top,
								bottom: clr.bottom,
								width: clr.width,
								height: clr.height
							}
						: null,
					viewHitMatches: Boolean(
						viewLink && viewHit && (viewHit === viewLink || viewLink.contains(viewHit))
					),
					clearHitMatches: Boolean(
						clearBtn && clearHit && (clearHit === clearBtn || clearBtn.contains(clearHit))
					)
				};
			});

			assert.equal(
				shortLayout.overflowY,
				'auto',
				`${shortVp.label}: modal body must provide overflow-y: auto fallback`
			);
			assert.equal(
				shortLayout.cooperativeActive,
				true,
				`${shortVp.label}: overflowing modal map must enable cooperative touch scrolling`
			);
			assert.ok(
				shortLayout.scrollHeight > shortLayout.clientHeight,
				`${shortVp.label}: expected modal body scroll fallback to engage (${shortLayout.scrollHeight} > ${shortLayout.clientHeight})`
			);
			assert.ok(
				shortLayout.canvasHeight >= 160 && shortLayout.shellHeight >= 160,
				`${shortVp.label}: map canvas/shell must not shrink below 160px (got canvas=${shortLayout.canvasHeight}, shell=${shortLayout.shellHeight})`
			);
			assert.equal(
				shortLayout.canvasInSlot,
				true,
				`${shortVp.label}: canvas must stay inside its allocated shell slot`
			);
			assert.equal(
				shortLayout.canvasAboveFooter,
				true,
				`${shortVp.label}: canvas must not overlap modal footer`
			);
			assert.ok(
				shortLayout.view &&
					shortLayout.bodyRect &&
					shortLayout.view.top >= shortLayout.bodyRect.top - 1 &&
					shortLayout.view.bottom <= Math.min(shortLayout.vh, shortLayout.bodyRect.bottom + 1) &&
					shortLayout.view.width >= 44 &&
					shortLayout.view.height >= 44,
				`${shortVp.label}: View ride CTA must be reachable in viewport: ${JSON.stringify(shortLayout)}`
			);
			assert.ok(
				shortLayout.clear &&
					shortLayout.bodyRect &&
					shortLayout.clear.top >= shortLayout.bodyRect.top - 1 &&
					shortLayout.clear.bottom <= Math.min(shortLayout.vh, shortLayout.bodyRect.bottom + 1) &&
					shortLayout.clear.width >= 44 &&
					shortLayout.clear.height >= 44,
				`${shortVp.label}: Clear button must be reachable in viewport: ${JSON.stringify(shortLayout)}`
			);
			assert.equal(
				shortLayout.viewHitMatches,
				true,
				`${shortVp.label}: View ride target must not be obscured`
			);
			assert.equal(
				shortLayout.clearHitMatches,
				true,
				`${shortVp.label}: Clear target must not be obscured`
			);

			// Activate View ride CTA (intercepting navigation to verify real pointer activation)
			await page.evaluate(() => {
				/** @type {any} */ (window).__SHORT_VP_ACTIVATED_HREF = '';
				const viewLink = Array.from(document.querySelectorAll('[role="dialog"] a')).find((a) =>
					/view ride/i.test(a.textContent || '')
				);
				viewLink?.addEventListener(
					'click',
					(ev) => {
						ev.preventDefault();
						/** @type {any} */ (window).__SHORT_VP_ACTIVATED_HREF =
							viewLink.getAttribute('href') || '';
					},
					{ once: true }
				);
			});
			await page.touchscreen.tap(
				Math.round(shortLayout.view.left + shortLayout.view.width / 2),
				Math.round(shortLayout.view.top + shortLayout.view.height / 2)
			);
			const activatedHref = await page.evaluate(
				() => /** @type {any} */ (window).__SHORT_VP_ACTIVATED_HREF
			);
			assert.match(
				activatedHref,
				/^\/ride\//,
				`${shortVp.label}: tapping View ride footer action must activate ride link`
			);

			// Activate Clear footer action and verify selection clears & scroll resets to map
			await page.touchscreen.tap(
				Math.round(shortLayout.clear.left + shortLayout.clear.width / 2),
				Math.round(shortLayout.clear.top + shortLayout.clear.height / 2)
			);
			await page.waitForTimeout(180);

			const afterShortClear = await page.evaluate(() => {
				const dlg = document.querySelector('[role="dialog"]');
				const body = dlg?.querySelector('.accessible-map-shell')?.parentElement;
				return {
					selectedCount: dlg?.querySelectorAll('.map-pin-btn.is-selected').length ?? -1,
					scrollTop: body?.scrollTop ?? -1
				};
			});
			assert.equal(
				afterShortClear.selectedCount,
				0,
				`${shortVp.label}: Clear action must clear selected pin`
			);
			assert.equal(
				afterShortClear.scrollTop,
				0,
				`${shortVp.label}: Clear action must return modal body scrollTop to 0`
			);

			await page.keyboard.press('Escape');
			await page.waitForTimeout(150);
			assert.equal(await dialog.count(), 0);
		}

		await page.setViewportSize({ width: 375, height: 667 });
		await page.waitForTimeout(120);

		// 7. Standalone /ride/widget/frame at scrollY = 0 (outside .app-shell, overflow: clip, clustered markers in dark & light themes)
		page = await gotoReadyFixture(
			context,
			page,
			`${harness.origin}/__test/widget-frame?theme=dark`,
			harness.vite
		);
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.waitForTimeout(100);

		const widgetDarkControls = await assertCoarseControlTargets(
			page,
			'Standalone widget frame (dark)'
		);
		assert.ok(
			widgetDarkControls.clusters.length >= 1,
			'Expected clustered marker button in standalone /ride/widget/frame'
		);
		assert.ok(
			widgetDarkControls.pins.length >= 1,
			'Expected unclustered marker button in standalone /ride/widget/frame'
		);

		const darkClusterStyle = await page.evaluate(() => {
			const cl = document.querySelector('.map-cluster-btn');
			const cs = cl ? window.getComputedStyle(cl) : null;
			return cs
				? {
						backgroundColor: cs.backgroundColor,
						color: cs.color,
						borderRadius: cs.borderRadius
					}
				: null;
		});
		assert.ok(darkClusterStyle, 'Expected computed style for dark widget cluster button');
		assert.equal(darkClusterStyle.borderRadius, '0px');
		assert.notEqual(darkClusterStyle.backgroundColor, darkClusterStyle.color);

		const pinPoint = await page.evaluate(() => {
			const pins = Array.from(document.querySelectorAll('.map-pin-btn'));
			for (let i = pins.length - 1; i >= 0; i--) {
				const r = pins[i].getBoundingClientRect();
				if (r.top >= 10 && r.bottom <= window.innerHeight - 10) {
					return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
				}
			}
			return null;
		});
		assert.ok(pinPoint, 'Expected visible widget map pin');
		await page.touchscreen.tap(pinPoint.x, pinPoint.y);
		await page.waitForTimeout(350);

		const widgetSheet = await page.evaluate(() => {
			const ctaEl = document.querySelector('.widget-inspector-cta');
			const cta = ctaEl?.getBoundingClientRect();
			const clr = document.querySelector('.widget-inspector-clear')?.getBoundingClientRect();
			const kbdHint = document.querySelector('.widget-inspector-kbd-hint');
			return {
				scrollY: window.scrollY,
				activeIsCta: document.activeElement === ctaEl,
				kbdHintDisplay: kbdHint ? window.getComputedStyle(kbdHint).display : '',
				cta: cta
					? { top: cta.top, bottom: cta.bottom, width: cta.width, height: cta.height }
					: null,
				clear: clr
					? { top: clr.top, bottom: clr.bottom, width: clr.width, height: clr.height }
					: null
			};
		});
		assert.equal(widgetSheet.scrollY, 0);
		assert.equal(
			widgetSheet.activeIsCta,
			false,
			'Widget pointer tap must not steal focus onto .widget-inspector-cta'
		);
		assert.equal(
			widgetSheet.kbdHintDisplay,
			'none',
			'Widget must hide .widget-inspector-kbd-hint on coarse pointers'
		);
		assert.ok(
			widgetSheet.cta &&
				widgetSheet.cta.top >= 0 &&
				widgetSheet.cta.bottom <= 667 &&
				widgetSheet.cta.width >= 44 &&
				widgetSheet.cta.height >= 44
		);
		assert.ok(
			widgetSheet.clear &&
				widgetSheet.clear.top >= 0 &&
				widgetSheet.clear.bottom <= 667 &&
				widgetSheet.clear.width >= 44 &&
				widgetSheet.clear.height >= 44
		);

		// Clear tap selection, then verify widget keyboard Enter -> View ride (0 extra Tabs) -> Escape -> pin focus restore
		await page.locator('.widget-inspector-clear').tap();
		await page.waitForTimeout(150);

		const widgetPin = page.locator('.map-pin-btn').first();
		await widgetPin.focus();
		await page.keyboard.press('Enter');
		await page.waitForTimeout(180);
		const widgetAfterEnter = await page.evaluate(() => ({
			isCta: document.activeElement?.classList.contains('widget-inspector-cta') ?? false,
			text: (document.activeElement?.textContent || '').trim()
		}));
		assert.equal(
			widgetAfterEnter.isCta,
			true,
			'Enter on widget .map-pin-btn must focus .widget-inspector-cta in 0 extra Tabs'
		);
		assert.match(widgetAfterEnter.text, /^view ride$/i);

		await page.keyboard.press('Escape');
		await page.waitForTimeout(150);
		const widgetAfterEscape = await page.evaluate(() => ({
			isPin: document.activeElement?.classList.contains('map-pin-btn') ?? false,
			ariaPressed: document.activeElement?.getAttribute('aria-pressed') ?? ''
		}));
		assert.equal(widgetAfterEscape.isPin, true);
		assert.equal(widgetAfterEscape.ariaPressed, 'false');

		// Verify light theme widget cluster button styling & contrast
		page = await gotoReadyFixture(
			context,
			page,
			`${harness.origin}/__test/widget-frame?theme=light`,
			harness.vite
		);
		const lightClusterStyle = await page.evaluate(() => {
			const shell = document.querySelector('.ride-widget-shell');
			const cl = document.querySelector('.map-cluster-btn');
			const cs = cl ? window.getComputedStyle(cl) : null;
			return cs
				? {
						isLightShell: shell?.classList.contains('theme-light') ?? false,
						backgroundColor: cs.backgroundColor,
						color: cs.color,
						borderRadius: cs.borderRadius
					}
				: null;
		});
		assert.ok(lightClusterStyle, 'Expected computed style for light widget cluster button');
		assert.equal(lightClusterStyle.isLightShell, true);
		assert.equal(lightClusterStyle.borderRadius, '0px');
		assert.notEqual(lightClusterStyle.backgroundColor, darkClusterStyle.backgroundColor);
		assert.notEqual(lightClusterStyle.backgroundColor, lightClusterStyle.color);

		// 7b. Nationwide modal Tab traversal: zoomed-in pans never recycle markers or repeat Tab stops
		page = await gotoReadyFixture(
			context,
			page,
			`${harness.origin}/__test/directory-map?dataset=nationwide`,
			harness.vite
		);
		await page.getByRole('button', { name: /expand map/i }).tap();
		await page.locator('[role="dialog"] .leaflet-container').waitFor({ state: 'visible' });
		await page.waitForTimeout(250);
		// Zoom in several levels so nationwide clusters/pins extend well outside visible modal bounds
		const modalZoomIn = page.locator('[role="dialog"] .leaflet-control-zoom-in').first();
		for (let z = 0; z < 3; z++) {
			await modalZoomIn.click();
			await page.waitForTimeout(250);
		}
		await page
			.waitForFunction(
				() => !document.querySelector('[role="dialog"] .leaflet-cluster-anim'),
				undefined,
				{ timeout: 1500 }
			)
			.catch(() => {});

		const expectedModalMarkerCount = await page.evaluate(() => {
			const dlg = document.querySelector('[role="dialog"]');
			const markers = Array.from(
				dlg?.querySelectorAll('.map-pin-btn, .map-cluster-btn') ?? []
			).filter((el) => window.getComputedStyle(el).opacity !== '0');
			markers.forEach((el, idx) => {
				/** @type {HTMLElement} */ (el).dataset.tabAuditKey = `marker-${idx}`;
			});
			return markers.length;
		});
		assert.ok(
			expectedModalMarkerCount >= 6,
			`Expected >=6 nationwide modal markers/clusters, got ${expectedModalMarkerCount}`
		);

		await page.locator('[role="dialog"] button', { hasText: /close expanded map/i }).focus();
		/** @type {string[]} */
		const visitedMarkerKeys = [];
		let reachedZoomControlAfterMarkers = false;
		for (let step = 0; step < expectedModalMarkerCount + 10; step++) {
			await page.keyboard.press('Tab');
			const stepInfo = await page.evaluate(() => {
				const el = document.activeElement;
				if (!(el instanceof HTMLElement)) return { kind: 'none', key: '', connected: false };
				if (el.classList.contains('map-pin-btn') || el.classList.contains('map-cluster-btn')) {
					return {
						kind: 'marker',
						key: el.dataset.tabAuditKey || el.getAttribute('aria-label') || '',
						connected: el.isConnected
					};
				}
				if (el.classList.contains('leaflet-control-zoom-in')) {
					return { kind: 'zoom-in', key: '', connected: el.isConnected };
				}
				return { kind: 'other', key: '', connected: el.isConnected };
			});
			if (stepInfo.kind === 'marker') {
				assert.equal(stepInfo.connected, true, 'Focused modal marker must remain connected in DOM');
				visitedMarkerKeys.push(stepInfo.key);
			} else if (stepInfo.kind === 'zoom-in') {
				reachedZoomControlAfterMarkers = true;
				break;
			}
		}
		assert.equal(
			reachedZoomControlAfterMarkers,
			true,
			'Modal Tab traversal must exit markers onto zoom controls without looping'
		);
		assert.equal(
			visitedMarkerKeys.length,
			new Set(visitedMarkerKeys).size,
			`Modal Tab traversal must visit each marker at most once: ${JSON.stringify(visitedMarkerKeys)}`
		);
		assert.equal(visitedMarkerKeys.length, expectedModalMarkerCount);
		await page.keyboard.press('Escape');
		await page.waitForTimeout(150);

		// 8. CoordinatePinPicker: >=16px & >=44px inputs, >=44x44px buttons, Pan map toggle, & Shift+ArrowUp fine nudge
		page = await gotoReadyFixture(
			context,
			page,
			`${harness.origin}/__test/coordinate-picker`,
			harness.vite
		);

		await page.evaluate(() => {
			const shell = document.querySelector('.accessible-map-shell');
			const header = document.querySelector('.app-header');
			const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
			if (shell) {
				window.scrollTo({
					top: Math.max(
						0,
						window.scrollY + shell.getBoundingClientRect().top - (headerBottom + 12)
					),
					behavior: 'instant'
				});
			}
		});
		await page.waitForTimeout(120);

		await assertCoarseControlTargets(page, 'CoordinatePinPicker');

		const pickerMetrics = await page.evaluate(() => {
			const inputs = Array.from(document.querySelectorAll('input')).map((input) => {
				const r = input.getBoundingClientRect();
				const cs = window.getComputedStyle(input);
				return {
					type: input.getAttribute('type') || 'text',
					fontSize: parseFloat(cs.fontSize),
					height: r.height
				};
			});
			const buttons = Array.from(document.querySelectorAll('button'))
				.filter((btn) =>
					/(find|pan map|set pin at map center|clear pin)/i.test(btn.textContent || '')
				)
				.map((btn) => {
					const r = btn.getBoundingClientRect();
					return {
						text: (btn.textContent || '').trim(),
						width: r.width,
						height: r.height
					};
				});
			return { inputs, buttons, docScrollWidth: document.documentElement.scrollWidth };
		});
		assert.equal(pickerMetrics.docScrollWidth, 375);
		assert.equal(pickerMetrics.inputs.length, 3);
		for (const input of pickerMetrics.inputs) {
			assert.ok(input.fontSize >= 16, `Expected input font-size >= 16px, got ${input.fontSize}`);
			assert.ok(input.height >= 44, `Expected input height >= 44px, got ${input.height}`);
		}
		assert.equal(pickerMetrics.buttons.length, 4);
		for (const btn of pickerMetrics.buttons) {
			assert.ok(
				btn.width >= 44 && btn.height >= 44,
				`Expected picker button "${btn.text}" >= 44x44, got ${btn.width}x${btn.height}`
			);
		}

		const pickerPanToggle = page.locator('.accessible-map-shell .map-pan-toggle').first();
		await pickerPanToggle.tap();
		await page.waitForTimeout(120);
		assert.equal(await pickerPanToggle.getAttribute('aria-pressed'), 'true');

		const scrollBeforePickerPan = await page.evaluate(() => window.scrollY);
		await dispatchSingleFingerSwipe(page, '.accessible-map-shell .leaflet-container', {
			deltaY: -90
		});
		const scrollAfterPickerPan = await page.evaluate(() => window.scrollY);
		assert.equal(scrollAfterPickerPan, scrollBeforePickerPan);

		const setPinBtn = page.getByRole('button', { name: /set pin at map center/i });
		await setPinBtn.focus();
		await page.keyboard.press('Enter');
		await page.waitForTimeout(120);

		const latInput = page.locator('input[name="latitude"]');
		const latBeforeNudge = Number(await latInput.inputValue());
		await page.keyboard.press('Shift+ArrowUp');
		await page.waitForTimeout(120);
		const latAfterNudge = Number(await latInput.inputValue());
		assert.ok(
			Math.abs(latAfterNudge - (latBeforeNudge + 0.0001)) < 1e-6,
			`Expected Shift+ArrowUp to fine-nudge latitude by +0.0001: before=${latBeforeNudge}, after=${latAfterNudge}`
		);
	});
});

test('Playwright 320x256 keyboard regression keeps focused pin visible and unobstructed through modal footer reveal, Shift+Tab, and Clear', async (t) => {
	const harness = await getSharedMapHarness();
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	/**
	 * @param {any} kbPage
	 * @param {string} modeLabel
	 * @param {number} minPinSize
	 */
	const assertModalKeyboardPinVisibilityAt320x256 = async (kbPage, modeLabel, minPinSize) => {
		const kbExpandBtn = kbPage.getByRole('button', { name: /expand map/i });
		await kbExpandBtn.focus();
		await kbPage.keyboard.press('Enter');

		const kbDialog = kbPage.locator('[role="dialog"]');
		await kbDialog.waitFor({ state: 'visible' });
		await kbPage.locator('[role="dialog"] .leaflet-container').waitFor({ state: 'visible' });
		await kbPage.waitForTimeout(300);

		// Expand clusters via keyboard if initial 160px view grouped markers into clusters
		/** @type {any[]} */
		const clusterSteps = [];
		for (let attempt = 0; attempt < 6; attempt++) {
			await kbPage
				.waitForFunction(
					() => !document.querySelector('[role="dialog"] .leaflet-cluster-anim'),
					undefined,
					{ timeout: 1500 }
				)
				.catch(() => {});
			const stepSnapshot = await kbPage.evaluate(() => ({
				pins: Array.from(document.querySelectorAll('[role="dialog"] .map-pin-btn')).map((el) =>
					el.getAttribute('aria-label')
				),
				clusters: Array.from(document.querySelectorAll('[role="dialog"] .map-cluster-btn'))
					.filter((el) => window.getComputedStyle(el).opacity !== '0')
					.map((el) => el.getAttribute('aria-label'))
			}));
			clusterSteps.push({ attempt, ...stepSnapshot });
			if (stepSnapshot.pins.length > 0) break;
			const focusedActiveCluster = await kbPage.evaluate(() => {
				const clusters = Array.from(
					document.querySelectorAll('[role="dialog"] .map-cluster-btn')
				).filter((el) => el instanceof HTMLElement && window.getComputedStyle(el).opacity !== '0');
				const target = /** @type {HTMLElement | undefined} */ (clusters[0]);
				if (!target) return false;
				target.focus();
				return document.activeElement === target;
			});
			if (focusedActiveCluster) {
				await kbPage.keyboard.press('Enter');
				const focusStayedInDialog = await kbPage.evaluate(() =>
					Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement))
				);
				assert.equal(
					focusStayedInDialog,
					true,
					`${modeLabel}: cluster keyboard activation must keep focus inside role="dialog"`
				);
			} else {
				const zoomInLoc = kbPage.locator('[role="dialog"] .leaflet-control-zoom-in').first();
				await zoomInLoc.focus();
				await kbPage.keyboard.press('Enter');
			}
			await kbPage.waitForTimeout(600);
		}
		assert.ok(
			(await kbPage.locator('[role="dialog"] .map-pin-btn').count()) > 0,
			`${modeLabel}: expected >=1 unclustered .map-pin-btn inside 320x256 modal (steps=${JSON.stringify(clusterSteps)})`
		);

		// Reach a .map-pin-btn via real Tab key navigation inside the modal
		await kbPage.locator('[role="dialog"] button', { hasText: /close expanded map/i }).focus();
		let focusedPinId = '';
		for (let step = 0; step < 16; step++) {
			await kbPage.keyboard.press('Tab');
			const state = await kbPage.evaluate(() => {
				const el = document.activeElement;
				if (el instanceof HTMLElement && el.classList.contains('map-pin-btn')) {
					return {
						id: el.dataset.mapItemId || '',
						ariaPressed: el.getAttribute('aria-pressed') || '',
						focusVisible: el.matches(':focus-visible')
					};
				}
				return null;
			});
			if (state && state.id) {
				assert.equal(state.ariaPressed, 'false');
				assert.equal(state.focusVisible, true);
				focusedPinId = state.id;
				break;
			}
		}
		assert.ok(focusedPinId.length > 0, `${modeLabel}: expected Tab to focus a .map-pin-btn`);

		/**
		 * @param {string} phase
		 */
		const inspectFocusedModalPin = (phase) =>
			kbPage.evaluate((/** @type {string} */ currentPhase) => {
				const dlg = document.querySelector('[role="dialog"]');
				const shell = dlg?.querySelector('.accessible-map-shell');
				const canvas = shell?.querySelector('.leaflet-container');
				const body = shell?.parentElement;
				const inspector = dlg?.querySelector('[data-map-inspector]');
				const active = document.activeElement;
				const isPin = active instanceof HTMLElement && active.classList.contains('map-pin-btn');
				const pr = isPin ? active.getBoundingClientRect() : null;
				const cr = canvas?.getBoundingClientRect() ?? null;
				const br = body?.getBoundingClientRect() ?? null;
				const ir = inspector?.getBoundingClientRect() ?? null;
				const cx = pr ? Math.round(pr.left + pr.width / 2) : -1;
				const cy = pr ? Math.round(pr.top + pr.height / 2) : -1;
				const hitEl = pr && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null;
				const attrR =
					canvas?.querySelector('.leaflet-control-attribution')?.getBoundingClientRect() ?? null;
				return {
					phase: currentPhase,
					vw: window.innerWidth,
					vh: window.innerHeight,
					isPin,
					itemId: isPin ? active.dataset.mapItemId || '' : '',
					ariaPressed: isPin ? active.getAttribute('aria-pressed') || '' : '',
					focusVisible: isPin ? active.matches(':focus-visible') : false,
					outlineStyle: isPin ? window.getComputedStyle(active).outlineStyle : 'none',
					scrollTop: body?.scrollTop ?? -1,
					selectedCount: dlg?.querySelectorAll('.map-pin-btn.is-selected').length ?? -1,
					heading: inspector?.querySelector('h3')?.textContent?.trim() ?? '',
					pin: pr
						? {
								left: pr.left,
								right: pr.right,
								top: pr.top,
								bottom: pr.bottom,
								width: pr.width,
								height: pr.height
							}
						: null,
					canvas: cr ? { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom } : null,
					body: br ? { left: br.left, right: br.right, top: br.top, bottom: br.bottom } : null,
					inspector: ir ? { top: ir.top, bottom: ir.bottom } : null,
					attr: attrR
						? { left: attrR.left, right: attrR.right, top: attrR.top, bottom: attrR.bottom }
						: null,
					hit: hitEl ? `${hitEl.tagName}.${hitEl.className}` : null,
					unobstructedHit: Boolean(isPin && hitEl && (hitEl === active || active.contains(hitEl)))
				};
			}, phase);

		// Focused unselected modal pin must already be 100% visible & unobstructed on Tab
		const beforeEnterModalPin = await inspectFocusedModalPin('before-enter-pin');
		assert.equal(beforeEnterModalPin.isPin, true);
		assert.ok(
			beforeEnterModalPin.pin &&
				beforeEnterModalPin.canvas &&
				beforeEnterModalPin.body &&
				beforeEnterModalPin.pin.width >= minPinSize - 0.05 &&
				beforeEnterModalPin.pin.height >= minPinSize - 0.05 &&
				beforeEnterModalPin.pin.left >= Math.max(0, beforeEnterModalPin.canvas.left - 1) &&
				beforeEnterModalPin.pin.right <=
					Math.min(beforeEnterModalPin.vw, beforeEnterModalPin.canvas.right + 1) &&
				beforeEnterModalPin.pin.top >=
					Math.max(0, beforeEnterModalPin.body.top - 1, beforeEnterModalPin.canvas.top - 1) &&
				beforeEnterModalPin.pin.bottom <=
					Math.min(
						beforeEnterModalPin.vh,
						beforeEnterModalPin.body.bottom + 1,
						beforeEnterModalPin.canvas.bottom + 1
					),
			`${modeLabel}: focused modal pin must be 100% visible before Enter: ${JSON.stringify(beforeEnterModalPin)}`
		);
		assert.equal(beforeEnterModalPin.unobstructedHit, true);

		// Activate selection via Enter -> focus hands off directly to View ride CTA in 0 extra Tabs & scrolls unobstructed into modal body
		await kbPage.keyboard.press('Enter');
		await kbPage.waitForTimeout(180);

		const afterEnterSelect = await kbPage.evaluate(() => {
			const dlg = document.querySelector('[role="dialog"]');
			const shell = dlg?.querySelector('.accessible-map-shell');
			const body = shell?.parentElement;
			const inspector = dlg?.querySelector('[data-map-inspector]');
			const selectedPin = dlg?.querySelector('.map-pin-btn.is-selected');
			const active = document.activeElement;
			const r = active?.getBoundingClientRect() ?? null;
			const br = body?.getBoundingClientRect() ?? null;
			const cx = r ? Math.round(r.left + r.width / 2) : -1;
			const cy = r ? Math.round(r.top + r.height / 2) : -1;
			const hitEl = r && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null;
			return {
				tag: active?.tagName ?? '',
				text: (active?.textContent || '').trim(),
				inActions: Boolean(active?.closest('[data-inspector-actions]')),
				focusVisible: active instanceof HTMLElement ? active.matches(':focus-visible') : false,
				selectedItemId:
					selectedPin instanceof HTMLElement ? selectedPin.dataset.mapItemId || '' : '',
				selectedAriaPressed: selectedPin?.getAttribute('aria-pressed') || '',
				heading: inspector?.querySelector('h3')?.textContent?.trim() ?? '',
				kbdHint:
					inspector?.querySelector('[data-inspector-keyboard-hint]')?.textContent?.trim() ?? '',
				kbdHintDisplay: (() => {
					const el = inspector?.querySelector('[data-inspector-keyboard-hint]');
					return el ? window.getComputedStyle(el).display : '';
				})(),
				inBody: Boolean(
					r && br && r.top >= br.top - 2 && r.bottom <= Math.min(window.innerHeight, br.bottom + 2)
				),
				unobstructedHit: Boolean(active && hitEl && (hitEl === active || active.contains(hitEl)))
			};
		});
		assert.equal(
			afterEnterSelect.tag,
			'A',
			`${modeLabel}: Enter on .map-pin-btn must focus primary CTA link in 0 extra Tabs`
		);
		assert.match(afterEnterSelect.text, /^view ride$/i);
		assert.equal(afterEnterSelect.inActions, true);
		assert.equal(afterEnterSelect.focusVisible, true);
		assert.equal(afterEnterSelect.selectedItemId, focusedPinId);
		assert.equal(afterEnterSelect.selectedAriaPressed, 'true');
		assert.ok(afterEnterSelect.heading.length > 0, `${modeLabel}: footer must render item title`);
		assert.match(afterEnterSelect.kbdHint, /Enter[\s\S]*Escape/i);
		if (modeLabel.startsWith('coarse-pointer')) {
			assert.equal(afterEnterSelect.kbdHintDisplay, 'none');
		} else {
			assert.notEqual(afterEnterSelect.kbdHintDisplay, 'none');
		}
		assert.equal(
			afterEnterSelect.inBody,
			true,
			`${modeLabel}: focused View ride CTA must scroll into visible modal body`
		);
		assert.equal(
			afterEnterSelect.unobstructedHit,
			true,
			`${modeLabel}: focused View ride CTA must not be obscured at 320x256`
		);

		// Shift+Tab back into a .map-pin-btn while footer is open and verify pin scrolls back into unobstructed view
		let returnedToPin = false;
		for (let step = 0; step < 10; step++) {
			await kbPage.keyboard.press('Shift+Tab');
			const isPin = await kbPage.evaluate(() =>
				Boolean(document.activeElement?.classList.contains('map-pin-btn'))
			);
			if (isPin) {
				const afterShiftTabPin = await inspectFocusedModalPin('after-shift-tab-pin');
				assert.ok(
					afterShiftTabPin.pin &&
						afterShiftTabPin.canvas &&
						afterShiftTabPin.body &&
						afterShiftTabPin.pin.top >=
							Math.max(0, afterShiftTabPin.body.top - 1, afterShiftTabPin.canvas.top - 1) &&
						afterShiftTabPin.pin.bottom <=
							Math.min(
								afterShiftTabPin.vh,
								afterShiftTabPin.body.bottom + 1,
								afterShiftTabPin.canvas.bottom + 1
							),
					`${modeLabel}: Shift+Tab back to pin must scroll pin into visible modal body: ${JSON.stringify(afterShiftTabPin)}`
				);
				assert.equal(
					afterShiftTabPin.unobstructedHit,
					true,
					`${modeLabel}: Shift+Tab back to pin must keep pin unobstructed: ${JSON.stringify(afterShiftTabPin)}`
				);
				returnedToPin = true;
				break;
			}
		}
		assert.equal(returnedToPin, true, `${modeLabel}: expected Shift+Tab to return to a pin`);

		// Tab forward again to View ride -> 1 Tab to Clear
		let reReachedView = false;
		for (let step = 0; step < 14; step++) {
			await kbPage.keyboard.press('Tab');
			const txt = await kbPage.evaluate(() => (document.activeElement?.textContent || '').trim());
			if (/^view ride$/i.test(txt)) {
				reReachedView = true;
				break;
			}
		}
		assert.equal(reReachedView, true, `${modeLabel}: expected Tab to reach View ride again`);

		await kbPage.keyboard.press('Tab');
		const clearFocusState = await kbPage.evaluate(() => {
			const el = document.activeElement;
			const dlg = document.querySelector('[role="dialog"]');
			const body = dlg?.querySelector('.accessible-map-shell')?.parentElement;
			const r = el?.getBoundingClientRect();
			const br = body?.getBoundingClientRect();
			const cx = r ? Math.round(r.left + r.width / 2) : -1;
			const cy = r ? Math.round(r.top + r.height / 2) : -1;
			const hitEl = r && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null;
			return {
				tag: el?.tagName ?? '',
				text: (el?.textContent || '').trim(),
				inBody: Boolean(
					r && br && r.top >= br.top - 2 && r.bottom <= Math.min(window.innerHeight, br.bottom + 2)
				),
				unobstructedHit: Boolean(el && hitEl && (hitEl === el || el.contains(hitEl)))
			};
		});
		assert.equal(clearFocusState.tag, 'BUTTON');
		assert.equal(clearFocusState.text, 'Clear');
		assert.equal(
			clearFocusState.inBody,
			true,
			`${modeLabel}: focused Clear button must be visible inside modal body`
		);
		assert.equal(clearFocusState.unobstructedHit, true);

		// Activate Clear via Enter and verify restored pin focus stays 100% visible & unobstructed
		await kbPage.keyboard.press('Enter');
		await kbPage.waitForTimeout(180);

		const afterKeyboardClear = await inspectFocusedModalPin('after-keyboard-clear');
		assert.equal(afterKeyboardClear.selectedCount, 0);
		assert.equal(afterKeyboardClear.scrollTop, 0);
		assert.equal(
			afterKeyboardClear.isPin,
			true,
			`${modeLabel}: Clear must restore focus to .map-pin-btn`
		);
		assert.equal(afterKeyboardClear.itemId, focusedPinId);
		assert.equal(afterKeyboardClear.ariaPressed, 'false');
		assert.equal(afterKeyboardClear.focusVisible, true);
		assert.ok(
			afterKeyboardClear.pin &&
				afterKeyboardClear.canvas &&
				afterKeyboardClear.body &&
				afterKeyboardClear.pin.left >= Math.max(0, afterKeyboardClear.canvas.left - 1) &&
				afterKeyboardClear.pin.right <=
					Math.min(afterKeyboardClear.vw, afterKeyboardClear.canvas.right + 1) &&
				afterKeyboardClear.pin.top >=
					Math.max(0, afterKeyboardClear.body.top - 1, afterKeyboardClear.canvas.top - 1) &&
				afterKeyboardClear.pin.bottom <=
					Math.min(
						afterKeyboardClear.vh,
						afterKeyboardClear.body.bottom + 1,
						afterKeyboardClear.canvas.bottom + 1
					),
			`${modeLabel}: restored focused pin must stay 100% inside visible modal body & canvas after Clear: ${JSON.stringify(afterKeyboardClear)}`
		);
		assert.equal(
			afterKeyboardClear.unobstructedHit,
			true,
			`${modeLabel}: restored focused pin must not be obscured after Clear: ${JSON.stringify(afterKeyboardClear)}`
		);

		// Space selection focuses CTA immediately (0 extra Tabs), and Escape inside [data-map-inspector] clears selection & restores pin focus WITHOUT closing the modal dialog
		await kbPage.keyboard.press('Space');
		await kbPage.waitForTimeout(180);
		const afterSpaceSelect = await kbPage.evaluate(() => ({
			tag: document.activeElement?.tagName ?? '',
			text: (document.activeElement?.textContent || '').trim(),
			inInspector: Boolean(document.activeElement?.closest('[data-map-inspector]'))
		}));
		assert.equal(afterSpaceSelect.tag, 'A');
		assert.match(afterSpaceSelect.text, /^view ride$/i);
		assert.equal(afterSpaceSelect.inInspector, true);

		await kbPage.keyboard.press('Escape');
		await kbPage.waitForTimeout(180);
		assert.equal(
			await kbDialog.count(),
			1,
			`${modeLabel}: Escape inside [data-map-inspector] must not close expanded modal dialog first`
		);
		const afterInspectorEscape = await inspectFocusedModalPin('after-inspector-escape');
		assert.equal(afterInspectorEscape.isPin, true);
		assert.equal(afterInspectorEscape.itemId, focusedPinId);
		assert.equal(afterInspectorEscape.ariaPressed, 'false');
		assert.equal(afterInspectorEscape.scrollTop, 0);
		assert.equal(afterInspectorEscape.unobstructedHit, true);

		// Subsequent Escape on unselected modal pin closes the expanded modal dialog
		await kbPage.keyboard.press('Escape');
		await kbPage.waitForTimeout(150);
		assert.equal(await kbDialog.count(), 0);

		// Also verify inline map keyboard pin selection (0-Tab CTA focus), Clear/Escape focus restore, and Escape skip target at 320x256
		const inlinePinLoc = kbPage.locator('.accessible-map-shell .map-pin-btn').first();
		if ((await inlinePinLoc.count()) > 0) {
			await inlinePinLoc.focus();
			await kbPage.keyboard.press('Enter');
			await kbPage.waitForTimeout(180);

			const inlineSelected = await kbPage.evaluate(() => {
				const active = document.activeElement;
				const isCta =
					active instanceof HTMLAnchorElement &&
					Boolean(active.closest('[data-inspector-actions]'));
				const ar = isCta ? active.getBoundingClientRect() : null;
				const header = document.querySelector('.app-header');
				const headerBottom =
					header instanceof HTMLElement && window.getComputedStyle(header).position === 'sticky'
						? header.getBoundingClientRect().bottom
						: 0;
				const cx = ar ? Math.round(ar.left + ar.width / 2) : -1;
				const cy = ar ? Math.round(ar.top + ar.height / 2) : -1;
				const hitEl = ar && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null;
				return {
					vw: window.innerWidth,
					vh: window.innerHeight,
					headerBottom,
					isCta,
					text: (active?.textContent || '').trim(),
					cta: ar ? { left: ar.left, right: ar.right, top: ar.top, bottom: ar.bottom } : null,
					unobstructedHit: Boolean(isCta && hitEl && (hitEl === active || active.contains(hitEl)))
				};
			});
			assert.equal(
				inlineSelected.isCta,
				true,
				`${modeLabel}: inline Enter on .map-pin-btn must focus CTA in 0 extra Tabs`
			);
			assert.match(inlineSelected.text, /^view ride$/i);
			assert.ok(
				inlineSelected.cta &&
					inlineSelected.cta.top >= inlineSelected.headerBottom - 1 &&
					inlineSelected.cta.bottom <= inlineSelected.vh + 1,
				`${modeLabel}: inline focused CTA must stay in viewport at 320x256: ${JSON.stringify(inlineSelected)}`
			);
			assert.equal(
				inlineSelected.unobstructedHit,
				true,
				`${modeLabel}: inline focused CTA must not be obscured at 320x256: ${JSON.stringify(inlineSelected)}`
			);

			// 1 Tab reaches inline Clear
			await kbPage.keyboard.press('Tab');
			const inlineClearText = await kbPage.evaluate(() =>
				(document.activeElement?.textContent || '').trim()
			);
			assert.equal(
				inlineClearText,
				'Clear',
				`${modeLabel}: 1 Tab from CTA must focus inline Clear`
			);
			await kbPage.keyboard.press('Enter');
			await kbPage.waitForTimeout(180);

			const inlineRestored = await kbPage.evaluate(() => {
				const active = document.activeElement;
				const isPin = active instanceof HTMLElement && active.classList.contains('map-pin-btn');
				const pr = isPin ? active.getBoundingClientRect() : null;
				const header = document.querySelector('.app-header');
				const headerBottom =
					header instanceof HTMLElement && window.getComputedStyle(header).position === 'sticky'
						? header.getBoundingClientRect().bottom
						: 0;
				const cx = pr ? Math.round(pr.left + pr.width / 2) : -1;
				const cy = pr ? Math.round(pr.top + pr.height / 2) : -1;
				const hitEl = pr && cx >= 0 && cy >= 0 ? document.elementFromPoint(cx, cy) : null;
				return {
					vh: window.innerHeight,
					headerBottom,
					isPin,
					ariaPressed: isPin ? active.getAttribute('aria-pressed') : '',
					pin: pr ? { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom } : null,
					unobstructedHit: Boolean(isPin && hitEl && (hitEl === active || active.contains(hitEl)))
				};
			});
			assert.equal(inlineRestored.isPin, true);
			assert.equal(inlineRestored.ariaPressed, 'false');
			assert.ok(
				inlineRestored.pin &&
					inlineRestored.pin.top >= inlineRestored.headerBottom - 1 &&
					inlineRestored.pin.bottom <= inlineRestored.vh + 1,
				`${modeLabel}: restored inline focused pin must stay in viewport after Clear at 320x256: ${JSON.stringify(inlineRestored)}`
			);
			assert.equal(
				inlineRestored.unobstructedHit,
				true,
				`${modeLabel}: restored inline focused pin must not be obscured after Clear at 320x256: ${JSON.stringify(inlineRestored)}`
			);

			// Pressing Clear while the selection's animated pan is still in flight (at any point of its
			// 250ms ease-out) must not let that pan finish at a destination aimed at the old sticky sheet.
			for (const clearDelayMs of [0, 40, 80, 120, 160, 200]) {
				await kbPage.keyboard.press('Enter');
				await kbPage.waitForTimeout(clearDelayMs);
				await kbPage.keyboard.press('Tab');
				await kbPage.keyboard.press('Enter');
				await kbPage.waitForFunction(
					() =>
						!document.querySelector('.leaflet-pan-anim') &&
						document.activeElement?.classList.contains('map-pin-btn') &&
						document.activeElement.getAttribute('aria-pressed') === 'false'
				);
				const rapidClear = await kbPage.evaluate(() => {
					const active = document.activeElement;
					const pr = active instanceof HTMLElement ? active.getBoundingClientRect() : null;
					const hitEl = pr
						? document.elementFromPoint(
								Math.round(pr.left + pr.width / 2),
								Math.round(pr.top + pr.height / 2)
							)
						: null;
					return {
						pin: pr ? { top: pr.top, bottom: pr.bottom } : null,
						hit: hitEl ? `${hitEl.tagName}.${hitEl.className}` : null,
						unobstructedHit: Boolean(hitEl && active && active.contains(hitEl))
					};
				});
				assert.equal(
					rapidClear.unobstructedHit,
					true,
					`${modeLabel}: inline pin must stay unobstructed when Clear follows selection by ${clearDelayMs}ms: ${JSON.stringify(rapidClear)}`
				);
			}

			await kbPage.keyboard.press('Escape');
			const inlineSkipAfterClear = await kbPage.evaluate(() => document.activeElement?.id ?? '');
			assert.match(inlineSkipAfterClear, /-after-map$/);
		}
	};

	try {
		for (const mode of [
			{
				label: 'coarse-pointer 320x256 keyboard',
				isMobile: true,
				hasTouch: true,
				minPinSize: 44
			},
			{
				label: 'fine-pointer 320x256 zoomed-reflow keyboard',
				isMobile: false,
				hasTouch: false,
				minPinSize: 34
			}
		]) {
			const ctx = await browser.newContext({
				viewport: { width: 320, height: 256 },
				isMobile: mode.isMobile,
				hasTouch: mode.hasTouch,
				deviceScaleFactor: 1
			});
			try {
				await ctx.route('**/*.tile.openstreetmap.org/**', (route) =>
					route.fulfill({
						status: 200,
						contentType: 'image/svg+xml',
						body: TILE_SVG
					})
				);
				await ctx.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
				const kbPage = await gotoReadyFixture(
					ctx,
					null,
					`${harness.origin}/__test/directory-map`,
					harness.vite
				);
				await assertModalKeyboardPinVisibilityAt320x256(kbPage, mode.label, mode.minPinSize);
			} finally {
				await ctx.close().catch(() => {});
			}
		}
	} finally {
		await browser.close().catch(() => {});
	}
});
