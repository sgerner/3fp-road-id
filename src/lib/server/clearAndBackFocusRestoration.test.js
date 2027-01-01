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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'clear-back-focus-vite-'));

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
		'virtual:clear-back-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import AdminGroupsHealthPage from '/src/routes/admin/groups/health/+page.svelte';
			import VolunteerEventsExplorer from '/src/lib/components/volunteer/VolunteerEventsExplorer.svelte';
			import AdminWorkspacePage from '/src/routes/admin/workspace/+page.svelte';
			import RidePage from '/src/routes/ride/+page.svelte';
			import RideWidgetPage from '/src/routes/ride/widget/+page.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';

			const ROUTES = {
				'/admin/groups/health': AdminGroupsHealthPage,
				'/volunteer': VolunteerEventsExplorer,
				'/admin/workspace': AdminWorkspacePage,
				'/ride': RidePage,
				'/ride/widget': RideWidgetPage,
				'/ride/widget/frame': RideWidgetFramePage
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data = null, form = null, componentProps = null }) => {
				const routePath = pathname.split('?')[0];
				const Component = ROUTES[routePath];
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

				const resolvedProps = componentProps ?? { data, form };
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
				name: 'clear-back-focus-virtuals',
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
				input: 'virtual:clear-back-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'clear-back-focus-client.js',
					assetFileNames: 'clear-back-focus-client.[ext]'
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
		<link rel="stylesheet" href="/clear-back-focus-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/clear-back-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		if (req.url === '/clear-back-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (req.url === '/clear-back-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		if (req.url?.startsWith('/ride/widget/frame')) {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end('<!doctype html><html lang="en"><body></body></html>');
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

function buildGroupsHealthData() {
	return {
		windowDays: 30,
		healthData: {
			generated_at: '2026-12-30T18:00:00.000Z',
			totals: {
				claimed_groups: 2,
				healthy: 1,
				watch: 1,
				critical: 0,
				inactive: 0
			},
			warnings: [],
			groups: [
				{
					group: {
						id: 'grp-1',
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						city: 'Tempe',
						state_region: 'AZ'
					},
					health: {
						status: 'healthy',
						score: 92,
						reasons: ['Active rides scheduled']
					},
					activity: {
						rides_upcoming: 4,
						volunteer_events_upcoming: 2,
						news_published_total: 3
					},
					social: {
						accounts_active: 1,
						accounts_connected: 1,
						posts_failed_in_window: 0
					},
					monetization: {
						donations_connected: true
					},
					microsite: {
						config_published: true
					},
					membership: {
						program_enabled: true,
						active_members: 42,
						pending_applications: 0
					},
					signals: {
						last_activity_at: '2026-12-29T12:00:00.000Z',
						days_since_last_activity: 1
					}
				},
				{
					group: {
						id: 'grp-2',
						slug: 'phoenix-spokes-people',
						name: 'Phoenix Spokes People',
						city: 'Phoenix',
						state_region: 'AZ'
					},
					health: {
						status: 'watch',
						score: 65,
						reasons: ['No recent news posts']
					},
					activity: {
						rides_upcoming: 1,
						volunteer_events_upcoming: 0,
						news_published_total: 0
					},
					social: {
						accounts_active: 0,
						accounts_connected: 1,
						posts_failed_in_window: 0
					},
					monetization: {
						donations_connected: false
					},
					microsite: {
						config_published: false
					},
					membership: {
						program_enabled: false,
						active_members: 0,
						pending_applications: 0
					},
					signals: {
						last_activity_at: '2026-12-10T12:00:00.000Z',
						days_since_last_activity: 20
					}
				}
			]
		}
	};
}

function buildVolunteerExplorerProps() {
	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + (7 * 24 + 2) * 60 * 60 * 1000).toISOString();
	return {
		eventsData: [
			{
				id: 'evt-1',
				slug: 'tempe-bike-valet',
				title: 'Tempe Community Bike Valet',
				summary: 'Help park bikes at the farmers market.',
				description: 'Friendly bike valet shift near Mill Ave.',
				event_start: futureStart,
				event_end: futureEnd,
				timezone: 'America/Phoenix',
				location_name: 'Tempe Town Lake',
				location_address: 'Tempe, AZ',
				host_group_id: 'grp-1',
				event_type_slug: 'valet'
			}
		],
		hostGroupsData: [
			{
				id: 'grp-1',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US',
				is_published: true
			}
		],
		eventTypesData: [
			{
				slug: 'valet',
				event_type: 'Bike Valet'
			}
		],
		hostOrgsData: [],
		opportunitiesData: []
	};
}

function buildAdminWorkspaceData() {
	return {
		configured: true,
		search: '',
		nextPageToken: null,
		loadError: null,
		orgUnitsError: null,
		orgUnits: [{ orgUnitPath: '/', description: 'Root organization' }],
		users: [
			{
				id: 'usr-1',
				primaryEmail: 'alex@3fp.org',
				name: { givenName: 'Alex', familyName: 'Rivera' },
				orgUnitPath: '/',
				suspended: false,
				aliases: []
			},
			{
				id: 'usr-2',
				primaryEmail: 'morgan@3fp.org',
				name: { givenName: 'Morgan', familyName: 'Lee' },
				orgUnitPath: '/',
				suspended: false,
				aliases: []
			}
		]
	};
}

/**
 * @param {import('playwright').Page} page
 */
async function readActiveElementSummary(page) {
	return page.evaluate(() => {
		const el = document.activeElement;
		return {
			tagName: el?.tagName ?? null,
			id: el?.id || null,
			ariaLabel: el?.getAttribute('aria-label') ?? null,
			text: (el?.textContent ?? '').replace(/\s+/g, ' ').trim(),
			isBody: el === document.body
		};
	});
}

test('admin groups health restores focus to search input when clearing search or filters', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/admin/groups/health',
			data: buildGroupsHealthData()
		});

		const searchInput = page.getByLabel('Search groups');

		// 1. Clear group search button (inside search box)
		await searchInput.fill('Tempe');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear group search' });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear group search'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Active filters bar Clear Filters button
		await page.getByRole('button', { name: /Watch/i }).click();
		const clearFiltersBtn = page.getByRole('button', { name: 'Clear Filters', exact: true });
		await clearFiltersBtn.focus();
		await clearFiltersBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear Filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');

		// 3. Empty-state Clear All Filters button
		await searchInput.fill('no-such-group-xyz');
		const clearAllBtn = page.getByRole('button', { name: 'Clear All Filters', exact: true });
		await clearAllBtn.focus();
		await clearAllBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear All Filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('VolunteerEventsExplorer restores focus to search input when clearing filters from toolbar or empty state', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/volunteer',
			componentProps: buildVolunteerExplorerProps()
		});

		const searchInput = page.getByLabel('Search volunteer opportunities');

		// 1. Filter toolbar Clear filters button
		await searchInput.fill('Tempe');
		const toolbarClearBtn = page
			.locator('section[aria-label="Filter volunteer opportunities"]')
			.getByRole('button', { name: 'Clear filters' });
		await toolbarClearBtn.focus();
		await toolbarClearBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after toolbar Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search volunteer opportunities');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Empty-state Clear filters button
		await searchInput.fill('zzzz-nonexistent-event');
		await searchInput.press('Enter');
		const emptyStateClearBtn = page
			.locator('#volunteer-directory')
			.getByRole('button', { name: 'Clear filters' });
		await emptyStateClearBtn.focus();
		await emptyStateClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search volunteer opportunities');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('admin workspace restores focus on Create User Back/Cancel and User Detail Back including fallback', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	// Desktop Cancel flow
	const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const desktopPage = await desktopContext.newPage();
	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/admin/workspace',
			data: buildAdminWorkspaceData()
		});

		await desktopPage.getByRole('button', { name: 'Create User' }).click();
		const cancelBtn = desktopPage.getByRole('button', { name: 'Cancel', exact: true });
		await cancelBtn.focus();
		await cancelBtn.click();

		const active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after desktop Cancel'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Create User/);
	} finally {
		await desktopContext.close();
	}

	// Mobile Back and Cancel flows
	const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const mobilePage = await mobileContext.newPage();
	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/admin/workspace',
			data: buildAdminWorkspaceData()
		});

		// 1. Mobile Create User -> Back
		await mobilePage.getByRole('button', { name: 'Create User' }).click();
		const createBackBtn = mobilePage.getByRole('button', { name: 'Back' });
		await createBackBtn.focus();
		await createBackBtn.click();

		let active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Create User Back'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Create User/);

		// 2. Mobile Create User -> Cancel
		await mobilePage.getByRole('button', { name: 'Create User' }).click();
		const mobileCancelBtn = mobilePage.getByRole('button', { name: 'Cancel', exact: true });
		await mobileCancelBtn.focus();
		await mobileCancelBtn.click();

		active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after mobile Create User Cancel'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Create User/);

		// 3. Mobile User Detail -> Back restores focus to clicked user row
		const alexRowBtn = mobilePage.getByRole('button', { name: /Alex Rivera/ });
		await alexRowBtn.click();
		const detailBackBtn = mobilePage.getByRole('button', { name: 'Back' });
		await detailBackBtn.focus();
		await detailBackBtn.click();

		active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after User Detail Back'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Alex Rivera/);

		// 4. Mobile User Detail -> Back falls back to Search users input if row is disconnected
		await alexRowBtn.click();
		await mobilePage.evaluate(() => {
			const buttons = Array.from(
				document.querySelectorAll('section[aria-labelledby="workspace-users-heading"] li button')
			);
			const alexButton = buttons.find((button) => button.textContent?.includes('Alex Rivera'));
			alexButton?.remove();
		});
		const detailBackFallbackBtn = mobilePage.getByRole('button', { name: 'Back' });
		await detailBackFallbackBtn.focus();
		await detailBackFallbackBtn.click();

		active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should fall back instead of dropping to document.body'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search users');
	} finally {
		await mobileContext.close();
	}
});

/**
 * @param {Record<string, any>} [overrides]
 */
function buildRideDirectoryData(overrides = {}) {
	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + (7 * 24 + 2) * 60 * 60 * 1000).toISOString();
	const defaultRides = [
		{
			id: 'ride-1',
			slug: 'tempe-sunrise-spin',
			title: 'Tempe Sunrise Spin',
			summary: 'Friendly morning group ride around Tempe Town Lake.',
			nextOccurrenceStart: futureStart,
			nextOccurrenceEnd: futureEnd,
			timezone: 'America/Phoenix',
			startLocationName: 'Tempe Town Lake',
			startLocationAddress: 'Tempe, AZ',
			difficultyLevels: ['Casual'],
			group: {
				id: 'grp-1',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ'
			}
		}
	];
	const rides = overrides.rides ?? defaultRides;
	return {
		difficultyOptions: ['Beginner', 'Casual', 'Challenging', 'Expert'],
		defaultMonth: '2027-01',
		activeMonth: '2027-01',
		rides,
		calendarEvents: overrides.calendarEvents ?? [],
		mapPoints: [],
		totalRides: overrides.totalRides ?? rides.length,
		browsableRides: overrides.browsableRides ?? rides.length,
		resultsTruncated: false,
		totalRidesIsLowerBound: false,
		safetyCeiling: 2000,
		visitorHasLocalScope: false,
		proximityActive: false,
		proximityFallback: false,
		activeHostGroup: overrides.activeHostGroup ?? null,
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
			page: 1,
			limit: 24,
			...(overrides.filters ?? {})
		}
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function buildRideWidgetData(overrides = {}) {
	const organizations = overrides.organizations ?? [
		{
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state: 'AZ',
			rideCount: 3
		},
		{
			slug: 'phoenix-spokes-people',
			name: 'Phoenix Spokes People',
			city: 'Phoenix',
			state: 'AZ',
			rideCount: 1
		}
	];
	return {
		origin: 'https://3fp.org',
		organizations,
		activeOrganizations:
			overrides.activeOrganizations ??
			organizations.filter((org) => Number(org.rideCount ?? 0) > 0),
		preselectedOrganization: overrides.preselectedOrganization ?? null,
		legacyWidRetired: false
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function buildRideWidgetFrameData(overrides = {}) {
	const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(Date.now() + (7 * 24 + 2) * 60 * 60 * 1000).toISOString();
	return {
		config: {
			defaultTab: 'list',
			theme: 'dark',
			density: 'comfortable',
			showUserFilters: true,
			showAddButton: false,
			prefixCity: false,
			difficultyColors: true,
			iframeHeight: 680,
			organizationSlug: '',
			location: '',
			near: '',
			radiusMiles: null,
			latitude: null,
			longitude: null,
			excludeRideSlugs: [],
			...(overrides.config ?? {})
		},
		rides: overrides.rides ?? [
			{
				id: 'ride-1',
				slug: 'tempe-sunrise-spin',
				title: 'Tempe Sunrise Spin',
				summary: 'Friendly morning group ride.',
				nextOccurrenceStart: futureStart,
				nextOccurrenceEnd: futureEnd,
				timezone: 'America/Phoenix',
				startLocationName: 'Tempe Town Lake',
				startLocationAddress: 'Tempe, AZ',
				difficultyLevels: ['Casual'],
				group: {
					id: 'grp-1',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state_region: 'AZ'
				}
			}
		]
	};
}

test('/ride restores focus to search input after every clear action', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await desktopContext.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride',
			data: buildRideDirectoryData({
				filters: { host_group_id: 'grp-1' },
				activeHostGroup: {
					id: 'grp-1',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group'
				}
			})
		});

		const searchInput = page.getByLabel('Search rides');

		// 1. Inline Clear search button
		await searchInput.fill('Tempe');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear search', exact: true });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Clear search');
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search rides');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Active club filter bar Remove club button
		const removeClubBtn = page.getByRole('button', { name: /Remove club/i });
		await removeClubBtn.focus();
		await removeClubBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Remove club');
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search rides');

		// 3. Discovery toolbar Clear filters button
		await page.getByRole('button', { name: 'Beginner', exact: true }).click();
		const toolbarClearBtn = page
			.locator('section[aria-label="Search and filter rides"]')
			.getByRole('button', { name: 'Clear filters' });
		await toolbarClearBtn.focus();
		await toolbarClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after toolbar Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search rides');

		// 4. List empty-state Clear filters button
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride',
			data: buildRideDirectoryData({
				rides: [],
				totalRides: 0,
				browsableRides: 0,
				filters: { q: 'no-such-ride' }
			})
		});
		const emptyListClearBtn = page
			.locator('#ride-list')
			.getByRole('button', { name: 'Clear filters' });
		await emptyListClearBtn.focus();
		await emptyListClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after list empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search rides');
	} finally {
		await desktopContext.close();
	}

	// 5. Mobile calendar empty-state Clear filters button
	const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const mobilePage = await mobileContext.newPage();
	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride',
			data: buildRideDirectoryData({
				rides: [],
				calendarEvents: [],
				totalRides: 0,
				browsableRides: 0,
				filters: { q: 'no-such-ride', view: 'calendar' }
			})
		});
		const mobileCalendarClearBtn = mobilePage
			.locator('#ride-list')
			.getByRole('button', { name: 'Clear filters' });
		await mobileCalendarClearBtn.focus();
		await mobileCalendarClearBtn.click();

		const active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after mobile calendar empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search rides');
	} finally {
		await mobileContext.close();
	}
});

test('/ride/widget restores focus to Organization combobox or fallback when clearing organization', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		// 1. Standard clear restores focus to SearchableSelect combobox input
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride/widget?org=tempe-bicycle-action-group',
			data: buildRideWidgetData()
		});
		const clearOrgBtn = page.getByRole('button', { name: 'Clear organization' });
		await clearOrgBtn.focus();
		await clearOrgBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear organization'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Organization');

		// 2. Fallback to All clubs button when SearchableSelect unmounts under Active hosts (0)
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride/widget?org=tempe-bicycle-action-group',
			data: buildRideWidgetData({
				organizations: [
					{
						slug: 'tempe-bicycle-action-group',
						name: 'Tempe Bicycle Action Group',
						city: 'Tempe',
						state: 'AZ',
						rideCount: 0
					}
				],
				activeOrganizations: []
			})
		});
		await page.getByRole('button', { name: /Active hosts \(0\)/ }).click();
		const clearOrgActiveBtn = page.getByRole('button', { name: 'Clear organization' });
		await clearOrgActiveBtn.focus();
		await clearOrgActiveBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should fall back to All clubs button when SearchableSelect unmounts'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /All clubs/);

		// 3. Fallback to #widget-location-input when organizations list is empty
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride/widget?org=tempe-bicycle-action-group',
			data: buildRideWidgetData({
				organizations: [],
				activeOrganizations: [],
				preselectedOrganization: {
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					city: 'Tempe',
					state: 'AZ',
					rideCount: 0
				}
			})
		});
		const clearOrgEmptyBtn = page.getByRole('button', { name: 'Clear organization' });
		await clearOrgEmptyBtn.focus();
		await clearOrgEmptyBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should fall back to #widget-location-input when no club controls remain'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'widget-location-input');
	} finally {
		await context.close();
	}
});

test('/ride/widget/frame restores focus to search input after Clear search and empty-state Clear filters', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/ride/widget/frame',
			data: buildRideWidgetFrameData()
		});

		const searchInput = page.locator('#widget-ride-search');

		// 1. Inline Clear search button
		await searchInput.fill('Tempe');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear search', exact: true });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after widget Clear search'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'widget-ride-search');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Empty-state Clear filters button
		await searchInput.fill('zzzz-nonexistent-ride');
		const emptyClearBtn = page.getByRole('button', { name: 'Clear filters', exact: true });
		await emptyClearBtn.focus();
		await emptyClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after widget empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'widget-ride-search');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});
