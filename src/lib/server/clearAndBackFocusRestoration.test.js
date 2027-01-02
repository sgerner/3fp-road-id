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
import { syncSiteConfigWithCoreGroup } from '../groups/presenceStudio.js';
import { buildDefaultGroupSiteConfig } from '../microsites/config.js';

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
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder-anon-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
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
			export async function applyAction() {}
			export function deserialize() {
				return {};
			}
		`,
		'@stripe/stripe-js': `
			export async function loadStripe() {
				return {
					elements() {
						return {
							create() {
								return {
									on() {},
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
		'virtual:site-block-editor-host.svelte': `
			<script>
				import { untrack } from 'svelte';
				import GroupSiteBlockEditor from '/src/lib/components/groups/GroupSiteBlockEditor.svelte';
				let {
					blocks: initialBlocks = [],
					config = {},
					group = {},
					page = null,
					withEditCore = true
				} = $props();
				let blocks = $state(untrack(() => structuredClone(initialBlocks)));
			</script>
			<GroupSiteBlockEditor
				{blocks}
				{config}
				{group}
				{page}
				oneditcore={withEditCore ? () => {} : null}
				onchange={(next) => {
					blocks = next;
				}}
			/>
		`,
		'virtual:clear-back-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import AdminGroupsHealthPage from '/src/routes/admin/groups/health/+page.svelte';
			import VolunteerEventsExplorer from '/src/lib/components/volunteer/VolunteerEventsExplorer.svelte';
			import AdminWorkspacePage from '/src/routes/admin/workspace/+page.svelte';
			import GroupsDirectoryPage from '/src/routes/groups/+page.svelte';
			import NewGroupPage from '/src/routes/groups/new/+page.svelte';
			import PresenceStudioPage from '/src/routes/groups/[slug]/manage/presence/+page.svelte';
			import AccountingPage from '/src/routes/groups/[slug]/manage/accounting/+page.svelte';
			import RidePage from '/src/routes/ride/+page.svelte';
			import RideWidgetPage from '/src/routes/ride/widget/+page.svelte';
			import RideWidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';
			import GroupSocialManager from '/src/lib/components/groups/GroupSocialManager.svelte';
			import GroupSponsorshipQueue from '/src/lib/components/groups/GroupSponsorshipQueue.svelte';
			import GroupEmailCanvas from '/src/lib/components/groups/GroupEmailCanvas.svelte';
			import SiteBlockEditorHost from 'virtual:site-block-editor-host.svelte';
			import DomainPurchasePanel from '/src/lib/components/groups/DomainPurchasePanel.svelte';

			const ROUTES = {
				'/admin/groups/health': AdminGroupsHealthPage,
				'/volunteer': VolunteerEventsExplorer,
				'/admin/workspace': AdminWorkspacePage,
				'/groups': GroupsDirectoryPage,
				'/groups/new': NewGroupPage,
				'/groups/hidden-spokes/manage/presence': PresenceStudioPage,
				'/groups/tempe-bicycle-action-group/manage/accounting': AccountingPage,
				'/ride': RidePage,
				'/ride/widget': RideWidgetPage,
				'/ride/widget/frame': RideWidgetFramePage,
				'/components/group-social-manager': GroupSocialManager,
				'/components/group-sponsorship-queue': GroupSponsorshipQueue,
				'/components/group-email-canvas': GroupEmailCanvas,
				'/components/group-site-block-editor': SiteBlockEditorHost,
				'/components/domain-purchase-panel': DomainPurchasePanel
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({
				pathname,
				search = '',
				data = null,
				form = null,
				componentProps = null
			}) => {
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
				const nextPath = pathname + (search || '');
				window.history.replaceState(null, '', nextPath);
				globalThis.__ROUTE_HREF = new URL(nextPath, window.location.origin).href;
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
					if (id === 'virtual:site-block-editor-host.svelte') return id;
					return id in virtualModules ? `\0${id}` : null;
				},
				load(id) {
					if (id === 'virtual:site-block-editor-host.svelte') {
						return virtualModules[id];
					}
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
			dataPart: el?.getAttribute('data-part') ?? null,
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

const SVG_LOGO_DATA_URL =
	'data:image/svg+xml;utf8,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#d7ff1f"/><rect x="24" y="24" width="80" height="80" fill="#0d0d11"/></svg>'
	);

/**
 * @param {{ empty?: boolean; q?: string }} [options]
 */
function buildGroupsDirectoryData(options = {}) {
	const { empty = false, q = '' } = options;
	const groups = empty
		? []
		: [
				{
					id: 'grp-1',
					slug: 'tempe-bicycle-action-group',
					name: 'Tempe Bicycle Action Group',
					tagline: 'Advocacy and social rides across Tempe.',
					city: 'Tempe',
					state_region: 'AZ',
					country: 'US',
					cover_photo_url: '',
					logo_url: '',
					latitude: 33.4255,
					longitude: -111.94
				}
			];
	return {
		groups,
		totalGroups: groups.length,
		directoryTotalGroups: 12,
		regionCount: 2,
		mapPoints: [],
		group_types: [
			{ id: 1, name: 'Cycling Club' },
			{ id: 2, name: 'Advocacy Organization' }
		],
		skill_levels: [{ id: 1, name: 'Casual' }],
		audience_focuses: [{ id: 1, name: 'Beginners' }],
		riding_disciplines: [{ id: 1, name: 'Road' }],
		group_types_map: {},
		proximityActive: false,
		proximityLabel: '',
		filters: {
			q,
			country: '',
			state_region: '',
			group_type_ids: [],
			skill_level_ids: [],
			audience_focus_ids: [],
			riding_discipline_ids: [],
			sort: 'name',
			view: 'list',
			page: 1,
			limit: 24
		}
	};
}

function buildNewGroupData() {
	return {
		groupsNavUser: { id: 'owner-1', email: 'owner@mesavelo.example.org' },
		group_types: [{ id: 1, name: 'Riding Club' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Road' }],
		skill_levels: [{ id: 1, name: 'Intermediate' }]
	};
}

/**
 * @param {'profile' | 'quick'} initialView
 */
function buildPresenceStudioData(initialView) {
	const group = {
		id: 'group-hidden-spokes',
		slug: 'hidden-spokes',
		microsite_slug: 'hiddenspokes',
		name: 'Hidden Spokes Collective',
		tagline: 'Neighborhood night rides preparing for spring launch.',
		description: 'Casual Tuesday evening loops through downtown Flagstaff.',
		city: 'Flagstaff',
		state_region: 'AZ',
		country: 'US',
		zip_code: '86001',
		latitude: 35.1983,
		longitude: -111.6513,
		logo_url: SVG_LOGO_DATA_URL,
		cover_photo_url: '',
		website_url: '',
		public_contact_email: 'hello@hiddenspokes.example.org',
		public_phone_number: '',
		preferred_contact_method_instructions: '',
		how_to_join_instructions: 'Roll up 10 minutes before rollout.',
		membership_info: '',
		activity_frequency: 'Weekly on Tuesdays',
		typical_activity_day_time: 'Tuesdays at 6:30 PM',
		preferred_cta_kind: 'strava',
		preferred_cta_label: '',
		preferred_cta_url: '',
		is_published: false,
		social_links: {}
	};
	const defaultSiteConfig = buildDefaultGroupSiteConfig(group);
	const siteConfig = syncSiteConfigWithCoreGroup(
		{
			...defaultSiteConfig,
			sponsor_items: []
		},
		group
	);
	return {
		group,
		can_edit: true,
		can_manage_group: true,
		can_manage_social: true,
		pending_sponsorship_count: 0,
		is_admin: false,
		sponsorship_requests: [],
		group_types: [{ id: 1, name: 'Riding Club' }],
		audience_focuses: [{ id: 1, name: 'All Riders' }],
		riding_disciplines: [{ id: 1, name: 'Road' }],
		skill_levels: [{ id: 1, name: 'Casual' }],
		selected: {
			group_type_ids: [1],
			audience_focus_ids: [1],
			riding_discipline_ids: [1],
			skill_level_ids: [1]
		},
		owners: [{ user_id: 'owner-1', email: 'owner@hiddenspokes.example.org' }],
		pending_invites: [],
		owner_invite_ttl_minutes: 60,
		currentUserId: 'owner-1',
		saved: false,
		republished: false,
		initialView,
		stripe_return: { status: '', reason: '' },
		domain_return: null,
		stripe_billing_guard: { canDeleteOrDisconnect: true, blockingReasons: [] },
		siteConfig,
		micrositeSlug: 'hiddenspokes',
		micrositeUrl: 'https://3fp.org/hiddenspokes',
		recommendedSiteTemplateId: 'community',
		domains: [],
		domainOrders: [],
		customDomainIngressEnabled: false
	};
}

function buildAccountingData() {
	return {
		group: {
			id: 'group-1',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group'
		},
		settings: {
			currency: 'usd',
			public_visibility: {}
		},
		accounts: [
			{
				id: 'acct-checking',
				code: '1000',
				name: 'Operating Checking',
				kind: 'asset',
				display_group: 'Operating Cash',
				normal_side: 'debit',
				is_archived: false
			},
			{
				id: 'acct-donations',
				code: '4000',
				name: 'Member Donations',
				kind: 'income',
				display_group: 'Community Support',
				normal_side: 'credit',
				is_archived: false
			}
		],
		entries: [],
		feed_items: [],
		provider_accounts: [],
		connections: [],
		receipts: [],
		audit_events: [],
		reconciliations: [],
		budgets: [],
		donations: [],
		memberships: [],
		posting_request_ids: { journal: 'req-journal-1' },
		report_filter_active: false
	};
}

test('groups directory restores focus on Clear search, active chips, and Clear filters while keeping facet toggles focused', async (t) => {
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
			pathname: '/groups',
			data: buildGroupsDirectoryData()
		});

		const searchInput = page.getByLabel('Search groups');

		// 1. Clear search button
		await searchInput.fill('Tempe');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear search' });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Clear search');
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Facet tab panel toggles stay focused in place
		const facetPanel = page.locator('#groups-facet-panel-type');
		const cyclingClubToggle = facetPanel.getByRole('button', { name: 'Cycling Club', exact: true });
		const advocacyToggle = facetPanel.getByRole('button', {
			name: 'Advocacy Organization',
			exact: true
		});
		await cyclingClubToggle.focus();
		await cyclingClubToggle.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Cycling Club');

		await advocacyToggle.click();

		// 3. Active category chips move focus to adjacent surviving chip, then search input
		const activeChipsGroup = page.locator('[aria-label="Active category filters"]');
		const firstChip = activeChipsGroup.getByRole('button', { name: /Type: Cycling Club/i });
		await firstChip.focus();
		await firstChip.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing first active chip'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Type: Advocacy Organization/i);

		const remainingChip = activeChipsGroup.getByRole('button', {
			name: /Type: Advocacy Organization/i
		});
		await remainingChip.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing last active chip'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');

		// 4. Toolbar Clear (N) button
		await cyclingClubToggle.click();
		const toolbarClearBtn = page.getByRole('button', { name: /^Clear \(1\)$/ });
		await toolbarClearBtn.focus();
		await toolbarClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after toolbar Clear (1)'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');

		// 5. Empty-state Clear filters button
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/groups',
			data: buildGroupsDirectoryData({ empty: true, q: 'no-such-group' })
		});
		const emptyClearBtn = page.getByRole('button', { name: 'Clear filters', exact: true });
		await emptyClearBtn.focus();
		await emptyClearBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search groups');
	} finally {
		await context.close();
	}
});

test('groups/new restores focus when removing social link rows', async (t) => {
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
			pathname: '/groups/new',
			data: buildNewGroupData(),
			form: null
		});

		// Default rows are Instagram and Facebook
		const removeInstagramBtn = page.getByRole('button', { name: 'Remove Instagram link' });
		await removeInstagramBtn.focus();
		await removeInstagramBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing first social link row'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Facebook link');

		// Remove the last remaining row -> focus moves to + Add Social Link
		const removeFacebookBtn = page.getByRole('button', { name: 'Remove Facebook link' });
		await removeFacebookBtn.focus();
		await removeFacebookBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing last social link row'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /\+ Add Social Link/i);
	} finally {
		await context.close();
	}
});

test('manage/presence restores focus when removing logo and FAQ questions', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	try {
		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);

		// 1. Remove logo -> focuses remounted FileUpload.Dropzone
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/groups/hidden-spokes/manage/presence',
			data: buildPresenceStudioData('profile'),
			form: null
		});

		const removeLogoBtn = page.getByRole('button', { name: 'Remove logo', exact: true });
		await removeLogoBtn.focus();
		await removeLogoBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Remove logo');
		assert.equal(active.dataPart, 'dropzone');
		assert.equal(active.ariaLabel, 'Select logo file or drag here');

		// 2. Remove FAQ questions -> focuses surviving FAQ input, then Add question button
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/groups/hidden-spokes/manage/presence',
			data: buildPresenceStudioData('quick'),
			form: null
		});

		const addQuestionBtn = page.getByRole('button', { name: /Add question/i });
		await addQuestionBtn.click();
		await addQuestionBtn.click();

		const removeQuestion1Btn = page.getByRole('button', { name: 'Remove question 1', exact: true });
		await removeQuestion1Btn.focus();
		await removeQuestion1Btn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing first FAQ question'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'FAQ question 1');

		const removeLastQuestionBtn = page.getByRole('button', {
			name: 'Remove question 1',
			exact: true
		});
		await removeLastQuestionBtn.focus();
		await removeLastQuestionBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after removing last FAQ question'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Add question/i);
	} finally {
		await context.close();
	}
});

test('manage/accounting restores focus to surviving journal line account select when removing a journal line', async (t) => {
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
			pathname: '/groups/tempe-bicycle-action-group/manage/accounting',
			search: '?tab=advanced',
			data: buildAccountingData(),
			form: null
		});

		const addLineBtn = page.getByRole('button', { name: '+ Add Line', exact: true });
		await addLineBtn.click();

		const removeLine3Btn = page.getByRole('button', {
			name: 'Remove journal line 3',
			exact: true
		});
		await removeLine3Btn.focus();
		await removeLine3Btn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Remove journal line'
		);
		assert.equal(active.tagName, 'SELECT');
		assert.equal(active.id, 'journal-line-account-2');
	} finally {
		await context.close();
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

test('GroupSocialManager restores focus on media removal, generated image removal, and AI conversation reset', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	let aiGenerationCount = 0;
	try {
		await page.route('**/api/groups/test-club/social', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						accounts: [
							{
								id: 'acct-fb',
								platform: 'facebook',
								status: 'active',
								account_name: 'Test Club FB',
								username: 'testclub'
							}
						],
						posts: [],
						pendingConnections: []
					}
				})
			});
		});
		await page.route('**/api/groups/test-club/social/posts**', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: [
						{
							id: 'post-draft-1',
							status: 'draft',
							post_target: 'page',
							platforms: ['facebook'],
							caption: 'Draft ride announcement',
							media: [
								{ url: 'https://example.org/media-1.jpg', file_name: 'media-1.jpg' },
								{ url: 'https://example.org/media-2.jpg', file_name: 'media-2.jpg' }
							]
						}
					]
				})
			});
		});
		await page.route('**/api/groups/test-club/social/comments**', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [], total: 0 })
			});
		});
		await page.route('**/api/groups/test-club/social/library**', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ data: [] })
			});
		});
		await page.route('**/api/groups/test-club/social/ai-caption', async (route) => {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						caption: 'Draft ride announcement',
						ai_prompt: 'Morning ride poster'
					}
				})
			});
		});
		await page.route('**/api/ai/generate-image', async (route) => {
			aiGenerationCount += 1;
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					url: `https://example.org/ai-gen-${aiGenerationCount}.png`,
					file_name: `ai-gen-${aiGenerationCount}.png`,
					storage_path: `ai-gen-${aiGenerationCount}.png`
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-social-manager',
			componentProps: {
				slug: 'test-club',
				canManageSocial: true,
				group: {
					id: 'grp-test',
					slug: 'test-club',
					name: 'Test Club',
					city: 'Tempe',
					state_region: 'AZ'
				}
			}
		});

		// Switch to Upcoming view and open the draft post in the composer modal
		const upcomingBtn = page.getByRole('button', { name: 'Upcoming', exact: true });
		await upcomingBtn.waitFor({ state: 'visible' });
		await upcomingBtn.click();
		const editDraftBtn = page.getByRole('button', { name: 'Edit/Reschedule' }).first();
		await editDraftBtn.waitFor({ state: 'visible' });
		await editDraftBtn.click();

		const mediaRemoveButtons = page.locator('button.media-thumb__remove');
		await mediaRemoveButtons.nth(1).waitFor({ state: 'visible' });

		// 1. Removing the last of 2 media items focuses the surviving sibling remove button
		await mediaRemoveButtons.nth(1).focus();
		await mediaRemoveButtons.nth(1).click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after removing sibling media'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove');

		// 2. Removing the final media item focuses the media upload dropzone trigger
		await mediaRemoveButtons.first().focus();
		await mediaRemoveButtons.first().click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to body after removing last media');
		assert.equal(active.tagName, 'BUTTON');
		const focusedKey = await page.evaluate(
			() => document.activeElement?.getAttribute('data-focus-key') || ''
		);
		assert.equal(focusedKey, 'composer-media-upload');

		// 3. Open AI Assistant, generate 2 images, then remove generated images & clear conversation
		const aiSummary = page.locator('summary', { hasText: /AI/i }).first();
		if (await aiSummary.isVisible()) {
			const detailsOpen = await aiSummary.evaluate((el) => Boolean(el.closest('details')?.open));
			if (!detailsOpen) await aiSummary.click();
		}

		const aiPrompt = page.locator('textarea.ai-draft-panel__textarea');
		await aiPrompt.waitFor({ state: 'visible' });
		const sendBtn = page.getByRole('button', { name: 'Send message', exact: true });

		await aiPrompt.fill('First cycling poster');
		await sendBtn.click();
		await page
			.locator('button.ai-generated-history__icon-btn')
			.first()
			.waitFor({ state: 'visible' });

		await aiPrompt.fill('Second cycling poster');
		await sendBtn.click();
		await page
			.locator('button.ai-generated-history__icon-btn')
			.nth(1)
			.waitFor({ state: 'visible' });

		// Removing 2nd generated image focuses the surviving 1st remove button
		const genRemoveBtns = page.locator('button.ai-generated-history__icon-btn');
		await genRemoveBtns.nth(1).focus();
		await genRemoveBtns.nth(1).click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after removing sibling generated image'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Remove image');

		// Removing the last generated image focuses aiPromptTextareaEl
		await genRemoveBtns.first().focus();
		await genRemoveBtns.first().click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after removing last generated image'
		);
		assert.equal(active.tagName, 'TEXTAREA');

		// Clearing AI conversation focuses aiPromptTextareaEl
		const clearAiBtn = page.locator('button.ai-draft-panel__clear-btn');
		await clearAiBtn.focus();
		await clearAiBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after clearing AI conversation'
		);
		assert.equal(active.tagName, 'TEXTAREA');
	} finally {
		await context.close();
	}
});

test('GroupSponsorshipQueue restores focus after deciding requests and does not steal focus during async fetch', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	let delayDecisionMs = 0;
	try {
		await page.route('**/api/groups/test-club/sponsorship-requests/*', async (route) => {
			if (delayDecisionMs > 0) {
				await new Promise((r) => setTimeout(r, delayDecisionMs));
			}
			const reqBody = route.request().postDataJSON();
			const url = route.request().url();
			const id = url.split('/').pop() || '';
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					data: {
						id,
						eventTitle: `Event ${id}`,
						eventType: 'ride',
						status: reqBody.action === 'approve' ? 'approved' : 'declined',
						decisionNote: reqBody.decisionNote || '',
						reviewedAt: '2027-01-01T12:00:00.000Z'
					}
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-sponsorship-queue',
			componentProps: {
				groupSlug: 'test-club',
				groupName: 'Test Club',
				initialRequests: [
					{
						id: 'req-1',
						status: 'pending',
						eventType: 'ride',
						eventStatus: 'published',
						eventTitle: 'Canal Loop Ride',
						requesterName: 'Alex'
					},
					{
						id: 'req-2',
						status: 'pending',
						eventType: 'volunteer',
						eventStatus: 'published',
						eventTitle: 'Bike Valet',
						requesterName: 'Sam'
					},
					{
						id: 'req-3',
						status: 'pending',
						eventType: 'ride',
						eventStatus: 'published',
						eventTitle: 'Sunset Roll',
						requesterName: 'Jordan'
					}
				]
			}
		});

		// 1. Approving first request focuses surviving Approve button at same index (req-2)
		const approveReq1 = page.locator('button[data-sponsorship-approve="req-1"]');
		await approveReq1.focus();
		await approveReq1.click();
		await page.locator('button[data-sponsorship-approve="req-1"]').waitFor({ state: 'detached' });

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to body after approving req-1');
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('data-sponsorship-approve')),
			'req-2'
		);

		// 2. User focusing an external control during an async decline must NOT have focus stolen
		await page.evaluate(() => {
			const btn = document.createElement('button');
			btn.id = 'external-focus-target';
			btn.type = 'button';
			btn.textContent = 'External control';
			document.getElementById('app')?.prepend(btn);
		});
		delayDecisionMs = 150;
		await page.getByRole('button', { name: 'Decline', exact: true }).nth(1).click();
		const confirmDeclineBtn = page.getByRole('button', { name: 'Confirm decline', exact: true });
		await confirmDeclineBtn.focus();
		await confirmDeclineBtn.click();
		await page.locator('#external-focus-target').focus();
		await page.locator('button[data-sponsorship-approve="req-3"]').waitFor({ state: 'detached' });
		await page.waitForTimeout(50);

		active = await readActiveElementSummary(page);
		assert.equal(
			active.id,
			'external-focus-target',
			'Focus should not be stolen from external control focused during async request'
		);

		// 3. Approving the last pending request focuses #sponsorship-requests-heading
		delayDecisionMs = 0;
		const approveReq2 = page.locator('button[data-sponsorship-approve="req-2"]');
		await approveReq2.focus();
		await approveReq2.click();
		await page.locator('button[data-sponsorship-approve="req-2"]').waitFor({ state: 'detached' });

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to body after deciding last request');
		assert.equal(active.id, 'sponsorship-requests-heading');
	} finally {
		await context.close();
	}
});

test('GroupEmailCanvas restores focus to surviving palette or toolbar button when deleting the last block', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	// 1. Desktop viewport (xl >= 1280px): focuses surviving desktop palette button
	const desktopContext = await browser.newContext({ viewport: { width: 1536, height: 900 } });
	const desktopPage = await desktopContext.newPage();
	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-email-canvas',
			componentProps: {
				blocks: [{ id: 'blk-only', type: 'heading', text: 'Only heading' }],
				groupName: 'Test Club'
			}
		});

		await desktopPage.locator('[data-email-block-id="blk-only"]').click();
		const removeBtn = desktopPage.getByRole('button', { name: 'Remove', exact: true });
		await removeBtn.waitFor({ state: 'visible' });
		await removeBtn.focus();
		await removeBtn.click();

		const active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after deleting last email block on desktop'
		);
		assert.equal(active.tagName, 'BUTTON');
		const isPaletteBlock = await desktopPage.evaluate(() =>
			Boolean(document.activeElement?.hasAttribute('data-email-palette-block'))
		);
		assert.equal(isPaletteBlock, true, 'Expected focus on a surviving desktop palette button');
	} finally {
		await desktopContext.close();
	}

	// 2. Narrow viewport with externalMobilePaletteTrigger=true: falls back to Undo button
	const mobileContext = await browser.newContext({ viewport: { width: 1024, height: 800 } });
	const mobilePage = await mobileContext.newPage();
	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-email-canvas',
			componentProps: {
				blocks: [{ id: 'blk-only', type: 'heading', text: 'Only heading' }],
				externalMobilePaletteTrigger: true,
				groupName: 'Test Club'
			}
		});

		await mobilePage.locator('[data-email-block-id="blk-only"]').click();
		const removeBtn = mobilePage.getByRole('button', { name: 'Remove', exact: true });
		await removeBtn.waitFor({ state: 'visible' });
		await removeBtn.focus();
		await removeBtn.click();

		const active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after deleting last email block when palette is hidden'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.ariaLabel, 'Undo last edit');
	} finally {
		await mobileContext.close();
	}
});

test('GroupSiteBlockEditor restores focus when deleting the last non-hero block on desktop and mobile', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const baseBlocks = [
		{ id: 'site-hero', type: 'hero', title: 'Test Club' },
		{ id: 'site-story-1', type: 'story', title: 'Our Story', eyebrow: 'About' }
	];
	const baseGroup = { id: 'grp-1', slug: 'test-club', name: 'Test Club' };

	// 1. Desktop (2xl) with oneditcore -> focuses Edit Core Profile
	const desktopContext = await browser.newContext({ viewport: { width: 1600, height: 900 } });
	const desktopPage = await desktopContext.newPage();
	try {
		await desktopPage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await desktopPage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-site-block-editor',
			componentProps: {
				blocks: baseBlocks,
				group: baseGroup,
				page: { id: 'home', is_home: true, title: 'Home' },
				withEditCore: true
			}
		});

		await desktopPage.locator('[data-editor-block-id="site-story-1"] button').click();
		const removeBtn = desktopPage
			.locator('aside[aria-label="Section settings"]')
			.getByRole('button', {
				name: 'Remove',
				exact: true
			});
		await removeBtn.focus();
		await removeBtn.click();

		let active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after deleting last non-hero block on desktop'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Edit Core Profile');

		// 2. Desktop (2xl) without oneditcore -> falls back to tabindex="-1" inspector heading
		await desktopPage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-site-block-editor',
			componentProps: {
				blocks: baseBlocks,
				group: baseGroup,
				page: { id: 'about', is_home: false, title: 'About' },
				withEditCore: false
			}
		});

		await desktopPage.locator('[data-editor-block-id="site-story-1"] button').click();
		const removeBtnNoCore = desktopPage
			.locator('aside[aria-label="Section settings"]')
			.getByRole('button', { name: 'Remove', exact: true });
		await removeBtnNoCore.focus();
		await removeBtnNoCore.click();

		active = await readActiveElementSummary(desktopPage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body when Edit Core Profile is absent'
		);
		const isInspectorHeading = await desktopPage.evaluate(() =>
			Boolean(document.activeElement?.hasAttribute('data-site-inspector-heading'))
		);
		assert.equal(isInspectorHeading, true, 'Expected focus on tabindex="-1" inspector heading');
	} finally {
		await desktopContext.close();
	}

	// 3. Mobile inspector dialog -> focuses mobileInspectorCloseButton ("Done")
	const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const mobilePage = await mobileContext.newPage();
	try {
		await mobilePage.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await mobilePage.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await mobilePage.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/group-site-block-editor',
			componentProps: {
				blocks: baseBlocks,
				group: baseGroup,
				page: { id: 'home', is_home: true, title: 'Home' },
				withEditCore: true
			}
		});

		await mobilePage.locator('[data-editor-block-id="site-story-1"] button').click();
		const mobileRemoveBtn = mobilePage
			.locator('#site-section-settings')
			.getByRole('button', { name: 'Remove', exact: true });
		await mobileRemoveBtn.waitFor({ state: 'visible' });
		await mobileRemoveBtn.focus();
		await mobileRemoveBtn.click();

		const active = await readActiveElementSummary(mobilePage);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after deleting last non-hero block in mobile inspector'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Done');
	} finally {
		await mobileContext.close();
	}
});

test('DomainPurchasePanel restores focus across checkout steps without stealing focus during async prepare', async (t) => {
	const browser = await getBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	let delayPaymentMs = 0;
	try {
		await page.route('**/api/groups/test-club/domains/create-payment-intent', async (route) => {
			if (delayPaymentMs > 0) {
				await new Promise((r) => setTimeout(r, delayPaymentMs));
			}
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					clientSecret: 'pi_test_secret_123',
					publishableKey: 'pk_test_123',
					connectedAccountId: 'acct_123',
					paymentIntentId: 'pi_123',
					returnUrl: 'https://3fp.org/groups/test-club/manage/presence'
				})
			});
		});

		await page.goto(sharedHarness.origin, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() =>
			Boolean(/** @type {any} */ (globalThis).__ROUTE_HARNESS_READY)
		);
		await page.evaluate((payload) => /** @type {any} */ (globalThis).__mountRoute(payload), {
			pathname: '/components/domain-purchase-panel',
			componentProps: {
				groupSlug: 'test-club',
				initialSelectedQuote: {
					domain: 'testclub.org',
					available: true,
					pricing: {
						purchase: {
							totalCents: 1800
						}
					}
				},
				defaultContact: {
					firstName: 'Alex',
					lastName: 'Rider',
					email: 'alex@testclub.org',
					phone: '+1 480 555 0199',
					address1: '123 Mill Ave',
					city: 'Tempe',
					state: 'AZ',
					zip: '85281',
					country: 'US'
				}
			}
		});

		// 1. Continue to payment moves focus to payment step header (not document.body)
		const continueBtn = page.getByRole('button', { name: /Continue to payment/i });
		await continueBtn.focus();
		await continueBtn.click();
		await page.locator('[data-checkout-step="02"]').waitFor({ state: 'visible' });

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after switching to payment step'
		);
		assert.match(active.text, /02\s+Card payment/i);

		// 2. Edit contact moves focus back to first-name input
		const editContactBtn = page.getByRole('button', { name: /Edit contact/i });
		await editContactBtn.focus();
		await editContactBtn.click();
		await page.locator('[data-checkout-step="01"]').waitFor({ state: 'visible' });

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to body after returning to contact step'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.match(active.id || '', /-first-name$/);

		// 3. Focusing an external control during async Continue to payment must NOT steal focus
		await page.evaluate(() => {
			const btn = document.createElement('button');
			btn.id = 'domain-external-focus';
			btn.type = 'button';
			btn.textContent = 'External control';
			document.getElementById('app')?.prepend(btn);
		});
		delayPaymentMs = 150;
		const continueAgainBtn = page.getByRole('button', { name: /Continue to payment/i });
		await continueAgainBtn.focus();
		await continueAgainBtn.click();
		await page.locator('#domain-external-focus').focus();
		await page.locator('[data-checkout-step="02"]').waitFor({ state: 'visible' });
		await page.waitForTimeout(50);

		active = await readActiveElementSummary(page);
		assert.equal(
			active.id,
			'domain-external-focus',
			'Focus should not be stolen from external control during async payment preparation'
		);
	} finally {
		await context.close();
	}
});
