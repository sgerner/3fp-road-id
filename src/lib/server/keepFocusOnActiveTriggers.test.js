import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium, firefox } from 'playwright';
import { build as buildVite } from 'vite';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {Promise<{ baseUrl: string, close: () => Promise<void> }> | null} */
let harnessPromise = null;
/** @type {import('playwright').Browser | null} */
let sharedChromium = null;
/** @type {import('playwright').Browser | null} */
let sharedFirefox = null;

/**
 * @param {any} t
 * @param {'chromium' | 'firefox'} browserKind
 * @returns {Promise<import('playwright').Browser | null>}
 */
async function getSharedBrowserOrSkip(t, browserKind) {
	if (browserKind === 'firefox') {
		if (sharedFirefox) return sharedFirefox;
		try {
			sharedFirefox = await firefox.launch({ headless: true });
			return sharedFirefox;
		} catch {
			/** @type {string[]} */
			const firefoxCandidates = [];
			for (const baseDir of [
				process.env.PLAYWRIGHT_BROWSERS_PATH,
				join(homedir(), '.cache/ms-playwright'),
				'/opt/ms-playwright'
			]) {
				if (!baseDir || !existsSync(baseDir)) continue;
				for (const entry of readdirSync(baseDir).sort().reverse()) {
					if (entry.startsWith('firefox-')) {
						firefoxCandidates.push(join(baseDir, entry, 'firefox/firefox'));
					}
				}
			}
			firefoxCandidates.push('/usr/bin/firefox');
			const executablePath = firefoxCandidates.find((candidate) => existsSync(candidate));
			if (!executablePath) {
				t.skip('No Firefox executable available for Playwright focus test');
				return null;
			}
			try {
				sharedFirefox = await firefox.launch({ headless: true, executablePath });
				return sharedFirefox;
			} catch {
				t.skip('Cached Firefox executable is incompatible with installed Playwright protocol');
				return null;
			}
		}
	}

	if (sharedChromium) return sharedChromium;
	const launchArgs = [
		'--no-sandbox',
		'--disable-gpu',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
		'--disable-webgl',
		'--disable-webgl2',
		'--host-resolver-rules=MAP *.tile.openstreetmap.org ~NOTFOUND'
	];
	try {
		sharedChromium = await chromium.launch({
			headless: true,
			args: launchArgs
		});
		return sharedChromium;
	} catch {
		const candidates = [
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright focus test');
			return null;
		}
		sharedChromium = await chromium.launch({
			headless: true,
			executablePath,
			args: launchArgs
		});
		return sharedChromium;
	}
}

async function getFocusHarness() {
	if (harnessPromise) return harnessPromise;
	harnessPromise = (async () => {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'virtual:KitState.svelte': `
				<script module>
					let currentUrl = $state(new URL(globalThis.location?.href ?? 'http://127.0.0.1/ride'));
					/** @type {any} */
					let currentNavigatingTo = $state(null);
					/** @type {Record<string, any>} */
					let currentPageData = $state({});

					export const page = {
						get url() {
							return currentUrl;
						},
						get data() {
							return currentPageData;
						}
					};

					export const navigating = {
						get to() {
							return currentNavigatingTo;
						}
					};

					/** @param {string | URL} nextUrl */
					export function __setCurrentUrl(nextUrl) {
						currentUrl = new URL(String(nextUrl), globalThis.location?.origin ?? 'http://127.0.0.1');
					}

					/** @param {Record<string, any>} nextData */
					export function __setCurrentPageData(nextData) {
						currentPageData = nextData ?? {};
					}

					/** @param {any} target */
					export function __setNavigatingTo(target) {
						currentNavigatingTo = target;
					}
				</script>
			`,
			'$app/state': `
				export { navigating, page } from 'virtual:KitState.svelte';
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
				export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
				export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
				export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
				export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
				export const PUBLIC_TURNSTILE_SITE_KEY = '';
				export const PUBLIC_URL_BASE = 'https://3fp.org';
			`,
			'$env/static/public': `
				export const PUBLIC_GOOGLE_MAPS_API_KEY = '';
				export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
				export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
				export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
				export const PUBLIC_TURNSTILE_SITE_KEY = '';
				export const PUBLIC_URL_BASE = 'https://3fp.org';
			`,
			'$app/navigation': `
				import { __setCurrentUrl, __setNavigatingTo } from 'virtual:KitState.svelte';

				const beforeCbs = new Set();
				const afterCbs = new Set();

				export function beforeNavigate(cb) {
					beforeCbs.add(cb);
				}

				export function afterNavigate(cb) {
					afterCbs.add(cb);
				}

				if (typeof window !== 'undefined') {
					window.__GOTO_CALLS = [];
					window.addEventListener('popstate', () => {
						const nav = { type: 'popstate', to: { url: new URL(window.location.href) } };
						for (const cb of beforeCbs) cb(nav);
						__setCurrentUrl(window.location.href);
						window.__SYNC_ROUTE_DATA?.(new URL(window.location.href));
						for (const cb of afterCbs) cb(nav);
					});
				}

				export async function goto(target, opts = {}) {
					const nextUrl = new URL(String(target), window.location.href);
					window.__GOTO_CALLS.push({
						target: \`\${nextUrl.pathname}\${nextUrl.search}\`,
						opts: { ...opts }
					});
					const nav = { type: 'goto', to: { url: nextUrl } };
					for (const cb of beforeCbs) cb(nav);
					await Promise.resolve();
					__setNavigatingTo({ url: nextUrl });
					if (window.__NAV_GATE) {
						await window.__NAV_GATE;
					}
					if (opts.replace) {
						history.replaceState(history.state, '', nextUrl);
					} else {
						history.pushState({}, '', nextUrl);
					}
					__setCurrentUrl(nextUrl);
					window.__SYNC_ROUTE_DATA?.(nextUrl);
					__setNavigatingTo(null);
					if (opts.reset !== false && document.activeElement instanceof HTMLElement) {
						document.body.focus?.();
					}
					for (const cb of afterCbs) cb(nav);
				}
			`,
			'virtual:GroupsShell.svelte': `
				<script>
					import GroupsPage from '/src/routes/groups/+page.svelte';
					import { parseGroupsUrlState } from '/src/lib/url/directoryUrlState.js';
					import { __setCurrentUrl } from 'virtual:KitState.svelte';

					const LIMIT = 24;
					const ALL_GROUPS = Array.from({ length: 60 }, (_, idx) => {
						const num = idx + 1;
						return {
							id: \`group-\${num}\`,
							slug: \`desert-peloton-\${num}\`,
							name: \`Desert Peloton Club \${String(num).padStart(2, '0')}\`,
							tagline: 'Weekly no-drop road and gravel rides across central Arizona.',
							city: 'Tempe',
							state_region: 'AZ',
							country: 'US',
							cover_photo_url: '',
							logo_url: '',
							latitude: 33.4255,
							longitude: -111.94
						};
					});

					function buildData(urlInput) {
						const urlObj = new URL(urlInput, window.location.origin);
						const parsed = parseGroupsUrlState(urlObj.searchParams);
						const totalPages = Math.max(1, Math.ceil(ALL_GROUPS.length / LIMIT));
						const clampedPage = Math.min(Math.max(1, parsed.page), totalPages);
						const offset = (clampedPage - 1) * LIMIT;
						__setCurrentUrl(urlObj);
						return {
							groups: ALL_GROUPS.slice(offset, offset + LIMIT),
							totalGroups: ALL_GROUPS.length,
							directoryTotalGroups: ALL_GROUPS.length,
							regionCount: 1,
							mapPoints: [],
							group_types: [{ id: 1, name: 'Cycling Club' }],
							skill_levels: [{ id: 1, name: 'Casual' }],
							audience_focuses: [{ id: 1, name: 'Beginners' }],
							riding_disciplines: [{ id: 1, name: 'Road' }],
							group_types_map: {},
							proximityActive: false,
							proximityLabel: '',
							filters: { ...parsed, page: clampedPage, limit: LIMIT }
						};
					}

					let data = $state(buildData(window.location.href));
					window.__SYNC_ROUTE_DATA = (nextUrl) => {
						data = buildData(nextUrl);
					};
				</script>

				<GroupsPage {data} />
			`,
			'virtual:RideShell.svelte': `
				<script>
					import RideLayout from '/src/routes/ride/+layout.svelte';
					import RidePage from '/src/routes/ride/+page.svelte';
					import { parseRideUrlState } from '/src/lib/url/directoryUrlState.js';
					import { __setCurrentPageData, __setCurrentUrl } from 'virtual:KitState.svelte';

					const LIMIT = 24;
					const DIFFICULTY_OPTIONS = ['Beginner', 'Casual', 'Challenging', 'Expert', 'Uncategorized'];
					const ALL_RIDES = Array.from({ length: 60 }, (_, idx) => {
						const num = idx + 1;
						const start = new Date(Date.UTC(2026, 11, (idx % 20) + 2, 15, 30, 0));
						const end = new Date(start.getTime() + 2 * 3600_000);
						return {
							id: \`ride-\${num}\`,
							slug: \`desert-ride-\${num}\`,
							title: \`Community Peloton \${String(num).padStart(2, '0')}\`,
							summary: 'Steady group ride welcoming local riders.',
							timezone: 'America/Phoenix',
							hostUserId: \`user-\${num}\`,
							hostGroupId: null,
							startLocationName: 'Tempe Beach Park',
							startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
							nextOccurrenceStart: start.toISOString(),
							nextOccurrenceEnd: end.toISOString(),
							recurrenceEnabled: false,
							group: null,
							imageUrls: [],
							rideDetails: {
								participant_visibility: 'public',
								estimated_distance_miles: 24,
								estimated_duration_minutes: 95,
								elevation_gain_feet: 420
							},
							difficultyLevels: [{ id: 1, name: 'Casual', slug: 'casual' }],
							ridingDisciplines: [{ id: 1, name: 'Road', slug: 'road' }]
						};
					});

					function buildData(urlInput) {
						const urlObj = new URL(urlInput, window.location.origin);
						const parsed = parseRideUrlState(urlObj.searchParams, {
							difficultyOptions: DIFFICULTY_OPTIONS
						});
						const totalPages = Math.max(1, Math.ceil(ALL_RIDES.length / LIMIT));
						const clampedPage = Math.min(Math.max(1, parsed.page), totalPages);
						const offset = (clampedPage - 1) * LIMIT;
						const nextData = {
							rides: ALL_RIDES.slice(offset, offset + LIMIT),
							calendarEvents: [],
							mapPoints: [],
							featuredRide: null,
							difficultyOptions: DIFFICULTY_OPTIONS,
							activeHostGroup: null,
							totalRides: ALL_RIDES.length,
							browsableRides: ALL_RIDES.length,
							resultsTruncated: false,
							totalRidesIsLowerBound: false,
							safetyCeiling: 2000,
							filters: {
								q: parsed.q,
								difficulty: parsed.difficulty,
								needsHost: parsed.needsHost,
								host_group_id: parsed.host_group_id,
								country: parsed.country,
								state_region: parsed.state_region,
								city: parsed.city,
								sort: parsed.sort || 'date',
								view: parsed.view,
								page: clampedPage,
								limit: LIMIT,
								month: '2026-12'
							},
							activeMonth: '2026-12',
							defaultMonth: '2026-12',
							proximityActive: false,
							proximityFallback: false,
							proximityLabel: '',
							proximitySource: null,
							visitorHasLocalScope: true,
							currentUser: null
						};
						__setCurrentUrl(urlObj);
						__setCurrentPageData(nextData);
						return nextData;
					}

					let data = $state(buildData(window.location.href));
					window.__SYNC_ROUTE_DATA = (nextUrl) => {
						data = buildData(nextUrl);
					};
				</script>

				<RideLayout>
					<RidePage {data} />
				</RideLayout>
			`,
			'virtual:WidgetFrameShell.svelte': `
				<script>
					import WidgetFramePage from '/src/routes/ride/widget/frame/+page.svelte';

					const WIDGET_RIDES = Array.from({ length: 18 }, (_, idx) => {
						const num = idx + 1;
						const start = new Date(Date.UTC(2026, 11, (idx % 20) + 2, 15, 30, 0));
						const end = new Date(start.getTime() + 2 * 3600_000);
						return {
							id: \`widget-ride-\${num}\`,
							slug: \`widget-ride-\${num}\`,
							title: \`Tempe Spin \${String(num).padStart(2, '0')}\`,
							summary: 'Neighborhood social ride.',
							timezone: 'America/Phoenix',
							startLocationName: 'Tempe Beach Park',
							startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ',
							startLatitude: 33.4255,
							startLongitude: -111.94,
							nextOccurrenceStart: start.toISOString(),
							nextOccurrenceEnd: end.toISOString(),
							imageUrls: [],
							difficultyLevels: [{ name: 'Casual' }],
							group: {
								id: 'g-1',
								slug: 'tempe-bicycle-action-group',
								name: 'Tempe Bicycle Action Group',
								city: 'Tempe',
								state_region: 'AZ'
							}
						};
					});

					const data = {
						config: {
							theme: 'dark',
							density: 'comfortable',
							defaultTab: 'list',
							difficultyColors: true,
							showUserFilters: true,
							showAddButton: true
						},
						rides: WIDGET_RIDES
					};
				</script>

				<WidgetFramePage {data} />
			`,
			'virtual:ArchiveShell.svelte': `
				<script>
					import GroupNewsArchiveView from '/src/lib/components/groups/GroupNewsArchiveView.svelte';
					import { __setCurrentUrl } from 'virtual:KitState.svelte';

					const PAGE_SIZE = 2;
					const ALL_POSTS = Array.from({ length: 6 }, (_, idx) => {
						const num = idx + 1;
						return {
							id: \`post_\${num}\`,
							slug: \`update-slug-\${num}\`,
							title: \`Corridor Update \${num}\`,
							preview_text: \`Summary preview for corridor update \${num}.\`,
							published_at: \`2026-10-0\${num}T12:00:00Z\`,
							updated_at: \`2026-10-0\${num}T12:00:00Z\`,
							created_at: \`2026-10-0\${num}T12:00:00Z\`,
							estimatedReadMinutes: 3,
							body_markdown: 'Detour details and map schedule.',
							bodyHtml: \`<p>Full detour notes for update \${num}. <a href="/routes/detour-\${num}">View detour map \${num}</a></p>\`,
							source_url: 'https://www.tempe.gov/bikeways',
							source_name: 'City of Tempe'
						};
					});

					function buildArchiveProps(urlInput) {
						const urlObj = new URL(urlInput, window.location.origin);
						const isMicrosite = urlObj.pathname.startsWith('/microsite-news');
						const rawPage = Math.max(1, Number(urlObj.searchParams.get('page')) || 1);
						const totalPages = Math.ceil(ALL_POSTS.length / PAGE_SIZE);
						const currentPage = Math.min(rawPage, totalPages);
						const openSlug = (urlObj.searchParams.get('open') || '').trim();
						const search = (urlObj.searchParams.get('q') || '').trim();
						const offset = (currentPage - 1) * PAGE_SIZE;
						const posts = ALL_POSTS.slice(offset, offset + PAGE_SIZE);
						const openPost = openSlug ? ALL_POSTS.find((p) => p.slug === openSlug) ?? null : null;
						__setCurrentUrl(urlObj);
						return {
							variant: isMicrosite ? 'microsite' : 'group',
							posts,
							openPost,
							initialOpenSlug: openSlug,
							page: currentPage,
							pageSize: PAGE_SIZE,
							totalCount: ALL_POSTS.length,
							search,
							baseHref: isMicrosite ? '?' : '/groups/tempe-bicycle-action-group/news',
							publisherName: 'Tempe Bicycle Action Group',
							preferServerReadMinutes: !isMicrosite,
							allowSourceLink: true,
							showEmptySearchReset: !isMicrosite
						};
					}

					let archiveProps = $state(buildArchiveProps(window.location.href));
					window.__SYNC_ROUTE_DATA = (nextUrl) => {
						archiveProps = buildArchiveProps(nextUrl);
					};
				</script>

				<div style="padding-top: 420px; padding-bottom: 900px;">
					<GroupNewsArchiveView {...archiveProps} />
				</div>
			`,
			'virtual:focus-harness-entry': `
				import { mount } from 'svelte';
				import '/src/app.css';
				import { observeFocusEviction } from '/src/lib/client/focusTarget.js';
				import ArchiveShell from 'virtual:ArchiveShell.svelte';
				import GroupsShell from 'virtual:GroupsShell.svelte';
				import RideShell from 'virtual:RideShell.svelte';
				import WidgetFrameShell from 'virtual:WidgetFrameShell.svelte';

				observeFocusEviction(document);

				const pathname = window.location.pathname;
				const ShellComponent = pathname.startsWith('/ride/widget/frame')
					? WidgetFrameShell
					: pathname.startsWith('/ride')
						? RideShell
						: pathname === '/groups'
							? GroupsShell
							: ArchiveShell;

				mount(ShellComponent, {
					target: document.getElementById('app')
				});
				window.__TEST_READY = true;
			`
		};

		const virtualPlugin = {
			name: 'keep-focus-test-virtual-entries',
			/** @param {string} id */
			resolveId(id) {
				if (id in virtualModules) return `\0${id}`;
				return null;
			},
			/** @param {string} id */
			load(id) {
				if (id.startsWith('\0')) {
					const key = id.slice(1);
					if (key in virtualModules) return virtualModules[key];
				}
				return null;
			}
		};

		const buildCacheDir = mkdtempSync(join(tmpdir(), 'vite-keep-focus-build-'));
		let buildResult;
		try {
			buildResult = await buildVite({
				root: ROOT_DIR,
				cacheDir: buildCacheDir,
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
						input: 'virtual:focus-harness-entry',
						output: {
							codeSplitting: false,
							entryFileNames: 'harness.js',
							assetFileNames: 'harness.[ext]'
						}
					}
				}
			});
		} finally {
			rmSync(buildCacheDir, { recursive: true, force: true });
		}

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
		if (!harnessJs || !harnessCss) {
			throw new Error('Expected in-memory harness.js and harness.css build outputs');
		}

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
			if (url.pathname.endsWith('.webp') || url.pathname.endsWith('.png')) {
				res.writeHead(200, { 'content-type': 'image/svg+xml' });
				res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
				return;
			}
			const isWidget = url.pathname.startsWith('/ride/widget/frame');
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	${
		isWidget
			? '<div id="app"></div>'
			: `<div class="min-h-dvh app-shell" style="--app-header-height: 64px">
		<header class="app-header" style="position:sticky;top:0;z-index:60;height:64px;background:#0a0a0a"></header>
		<main style="padding:1rem" id="app"></main>
	</div>`
	}
	<script type="module" src="/__harness.js"></script>
</body>
</html>`);
		});

		await new Promise((resolveListen) =>
			server.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP port for focus harness server');
		}

		return {
			baseUrl: `http://127.0.0.1:${address.port}`,
			async close() {
				await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			}
		};
	})();
	return harnessPromise;
}

after(async () => {
	if (sharedChromium) {
		await sharedChromium.close();
		sharedChromium = null;
	}
	if (sharedFirefox) {
		await sharedFirefox.close();
		sharedFirefox = null;
	}
	if (harnessPromise) {
		const harness = await harnessPromise;
		await harness.close();
		harnessPromise = null;
	}
});

for (const browserKind of /** @type {const} */ (['chromium', 'firefox'])) {
	test(`[${browserKind}] /ride and /groups pagination buttons keep focus during navigating.to and at page boundaries while skipping card scroll`, async (t) => {
		const browser = await getSharedBrowserOrSkip(t, browserKind);
		if (!browser) return;
		const harness = await getFocusHarness();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			const page = await context.newPage();

			for (const routeSpec of [
				{ path: '/ride', navLabel: 'Ride pages' },
				{ path: '/groups', navLabel: 'Group pages' }
			]) {
				await page.goto(`${harness.baseUrl}${routeSpec.path}`, { waitUntil: 'load' });
				await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

				const navSelector = `nav[aria-label="${routeSpec.navLabel}"]`;
				const prevSelector = `${navSelector} button:first-of-type`;
				const nextSelector = `${navSelector} button:last-of-type`;

				await page.evaluate((sel) => {
					/** @type {any} */ (window).__SCROLL_CALLS = [];
					const orig = Element.prototype.scrollIntoView;
					Element.prototype.scrollIntoView = function (arg) {
						/** @type {any} */ (window).__SCROLL_CALLS.push(arg ?? {});
						return orig.call(this, arg);
					};
					const nav = /** @type {HTMLElement} */ (document.querySelector(sel));
					window.scrollTo(0, Math.max(0, nav.offsetTop - 200));
				}, navSelector);

				// Boundary check on Page 1: Previous is aria-disabled="true", focusable, and ignores Enter
				await page.focus(prevSelector);
				const page1PrevState = await page.evaluate((sel) => {
					const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
					const style = getComputedStyle(btn);
					return {
						disabled: btn.disabled,
						ariaDisabled: btn.getAttribute('aria-disabled'),
						opacity: style.opacity,
						cursor: style.cursor,
						focused: document.activeElement === btn
					};
				}, prevSelector);
				assert.equal(page1PrevState.disabled, false);
				assert.equal(page1PrevState.ariaDisabled, 'true');
				assert.equal(page1PrevState.opacity, '0.4');
				assert.equal(page1PrevState.cursor, 'not-allowed');
				assert.equal(page1PrevState.focused, true);

				const gotoBeforeBoundaryPrev = await page.evaluate(
					() => /** @type {any} */ (window).__GOTO_CALLS.length
				);
				await page.keyboard.press('Enter');
				assert.equal(
					await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
					gotoBeforeBoundaryPrev
				);

				// Focus Next and press Enter while holding __NAV_GATE
				await page.evaluate(() => {
					/** @type {any} */ (window).__NAV_GATE = new Promise((resolveGate) => {
						/** @type {any} */ (window).__RELEASE_NAV_GATE = resolveGate;
					});
				});
				await page.focus(nextSelector);
				await page.keyboard.press('Enter');
				await page.waitForSelector(`${navSelector} [aria-current="page"] svg`);
				await page.waitForFunction(
					(sel) =>
						document.querySelector(sel) &&
						getComputedStyle(/** @type {Element} */ (document.querySelector(sel))).opacity ===
							'0.4',
					nextSelector
				);

				const duringNavState = await page.evaluate((sel) => {
					const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
					const style = getComputedStyle(btn);
					return {
						disabled: btn.disabled,
						ariaDisabled: btn.getAttribute('aria-disabled'),
						opacity: style.opacity,
						cursor: style.cursor,
						focused: document.activeElement === btn,
						gotoCount: /** @type {any} */ (window).__GOTO_CALLS.length
					};
				}, nextSelector);
				assert.equal(duringNavState.disabled, false);
				assert.equal(duringNavState.ariaDisabled, 'true');
				assert.equal(duringNavState.opacity, '0.4');
				assert.equal(duringNavState.cursor, 'not-allowed');
				assert.equal(
					duringNavState.focused,
					true,
					`expected document.activeElement to stay on Next during navigating.to on ${routeSpec.path}`
				);

				// Duplicate Enter while navigating.to !== null is ignored by guard
				await page.keyboard.press('Enter');
				assert.equal(
					await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
					duringNavState.gotoCount
				);

				await page.evaluate(() => {
					const release = /** @type {any} */ (window).__RELEASE_NAV_GATE;
					/** @type {any} */ (window).__NAV_GATE = null;
					release();
				});
				await page.waitForFunction(() => window.location.search === '?page=2');
				await page.waitForTimeout(30);

				const afterPage2State = await page.evaluate((sel) => {
					const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
					return {
						ariaDisabled: btn.getAttribute('aria-disabled'),
						focused: document.activeElement === btn,
						scrollCalls: /** @type {any} */ (window).__SCROLL_CALLS.length
					};
				}, nextSelector);
				assert.equal(afterPage2State.ariaDisabled, 'false');
				assert.equal(
					afterPage2State.focused,
					true,
					`expected document.activeElement to remain on Next after page 2 update on ${routeSpec.path}`
				);
				assert.equal(
					afterPage2State.scrollCalls,
					0,
					`expected card scroll to be skipped while focus stays inside ${routeSpec.navLabel}`
				);

				// Press Enter again to reach final page (Page 3 of 3): Next becomes aria-disabled="true" and retains focus
				await page.keyboard.press('Enter');
				await page.waitForFunction(() => window.location.search === '?page=3');
				await page.waitForFunction(
					(sel) =>
						document.querySelector(sel) &&
						getComputedStyle(/** @type {Element} */ (document.querySelector(sel))).opacity ===
							'0.4',
					nextSelector
				);

				const atEndBoundary = await page.evaluate((sel) => {
					const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
					const style = getComputedStyle(btn);
					return {
						disabled: btn.disabled,
						ariaDisabled: btn.getAttribute('aria-disabled'),
						opacity: style.opacity,
						cursor: style.cursor,
						focused: document.activeElement === btn
					};
				}, nextSelector);
				assert.equal(atEndBoundary.disabled, false);
				assert.equal(atEndBoundary.ariaDisabled, 'true');
				assert.equal(atEndBoundary.opacity, '0.4');
				assert.equal(atEndBoundary.cursor, 'not-allowed');
				assert.equal(
					atEndBoundary.focused,
					true,
					`expected Next button to keep focus at totalPages boundary on ${routeSpec.path}`
				);

				const gotoBeforeBoundaryNext = await page.evaluate(
					() => /** @type {any} */ (window).__GOTO_CALLS.length
				);
				await page.keyboard.press('Enter');
				assert.equal(
					await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
					gotoBeforeBoundaryNext
				);
			}
		} finally {
			await context.close();
		}
	});

	test(`[${browserKind}] /ride/widget/frame Previous and Next ride page buttons retain focus at boundaries with aria-disabled`, async (t) => {
		const browser = await getSharedBrowserOrSkip(t, browserKind);
		if (!browser) return;
		const harness = await getFocusHarness();
		const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
		try {
			const page = await context.newPage();
			await page.goto(`${harness.baseUrl}/ride/widget/frame`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			const prevSel = 'button[aria-label="Previous ride page"]';
			const nextSel = 'button[aria-label="Next ride page"]';

			await page.focus(prevSel);
			const initialPrev = await page.evaluate((sel) => {
				const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
				const style = getComputedStyle(btn);
				return {
					disabled: btn.disabled,
					ariaDisabled: btn.getAttribute('aria-disabled'),
					opacity: style.opacity,
					cursor: style.cursor,
					focused: document.activeElement === btn,
					pageLabel: document.querySelector('.pagination span')?.textContent?.trim()
				};
			}, prevSel);
			assert.equal(initialPrev.disabled, false);
			assert.equal(initialPrev.ariaDisabled, 'true');
			assert.equal(initialPrev.opacity, '0.4');
			assert.equal(initialPrev.cursor, 'not-allowed');
			assert.equal(initialPrev.focused, true);
			assert.equal(initialPrev.pageLabel, 'Page 1 of 3');

			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 1 of 3');

			// Advance to Page 3 of 3 via keyboard Enter on Next ride page
			await page.focus(nextSel);
			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 2 of 3');
			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 3 of 3');

			const endNext = await page.evaluate((sel) => {
				const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
				const style = getComputedStyle(btn);
				return {
					disabled: btn.disabled,
					ariaDisabled: btn.getAttribute('aria-disabled'),
					opacity: style.opacity,
					cursor: style.cursor,
					focused: document.activeElement === btn
				};
			}, nextSel);
			assert.equal(endNext.disabled, false);
			assert.equal(endNext.ariaDisabled, 'true');
			assert.equal(endNext.opacity, '0.4');
			assert.equal(endNext.cursor, 'not-allowed');
			assert.equal(
				endNext.focused,
				true,
				'expected Next ride page to keep focus at totalPages (WCAG G59)'
			);

			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 3 of 3');

			// Step back to Page 1 of 3 via keyboard Enter on Previous ride page
			await page.focus(prevSel);
			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 2 of 3');
			await page.keyboard.press('Enter');
			assert.equal(await page.textContent('.pagination span'), 'Page 1 of 3');

			const startPrev = await page.evaluate((sel) => {
				const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
				return {
					ariaDisabled: btn.getAttribute('aria-disabled'),
					focused: document.activeElement === btn
				};
			}, prevSel);
			assert.equal(startPrev.ariaDisabled, 'true');
			assert.equal(
				startPrev.focused,
				true,
				'expected Previous ride page to keep focus at page 1 (WCAG G59)'
			);
		} finally {
			await context.close();
		}
	});

	test(`[${browserKind}] GroupNewsArchiveView disclosures preserve scrollY and focus, expose aria-controls, and keep focus inside archive pagination at boundaries`, async (t) => {
		const browser = await getSharedBrowserOrSkip(t, browserKind);
		if (!browser) return;
		const harness = await getFocusHarness();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			const page = await context.newPage();

			// 1. Group variant: disclosure links preserve window.scrollY & focus, expose aria-controls, and place body links next in Tab order
			await page.goto(`${harness.baseUrl}/groups/tempe-bicycle-action-group/news`, {
				waitUntil: 'load'
			});
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			await page.evaluate(() => window.scrollTo(0, 320));
			const initialScrollY = await page.evaluate(() => Math.round(window.scrollY));
			assert.equal(initialScrollY, 320);

			const headingLinkSel = '#post-post_1 h2 a';
			const actionLinkSel = '#post-post_1 .shrink-0 a';

			await page.focus(headingLinkSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?open=update-slug-1');
			await page.waitForSelector('#news-post-body-post_1');

			const afterHeadingExpand = await page.evaluate(
				({ hSel, aSel }) => {
					const hLink = /** @type {HTMLElement} */ (document.querySelector(hSel));
					const aLink = /** @type {HTMLElement} */ (document.querySelector(aSel));
					const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
					const controlsWithAriaLabel = Array.from(document.querySelectorAll('a, button')).filter(
						(el) => el.hasAttribute('aria-label')
					);
					return {
						scrollY: Math.round(window.scrollY),
						headingFocused: document.activeElement === hLink,
						headingAriaControls: hLink.getAttribute('aria-controls'),
						actionAriaControls: aLink.getAttribute('aria-controls'),
						actionText: aLink.textContent?.trim(),
						lastGoto: calls[calls.length - 1],
						ariaLabelCount: controlsWithAriaLabel.length
					};
				},
				{ hSel: headingLinkSel, aSel: actionLinkSel }
			);
			assert.equal(afterHeadingExpand.scrollY, 320);
			assert.equal(afterHeadingExpand.headingFocused, true);
			assert.equal(afterHeadingExpand.headingAriaControls, 'news-post-body-post_1');
			assert.equal(afterHeadingExpand.actionAriaControls, 'news-post-body-post_1');
			assert.match(afterHeadingExpand.actionText ?? '', /^Close\b/);
			assert.deepEqual(afterHeadingExpand.lastGoto, {
				target: '/groups/tempe-bicycle-action-group/news?open=update-slug-1',
				opts: { replace: true, reset: false }
			});
			assert.equal(afterHeadingExpand.ariaLabelCount, 0);

			// Toggle Close then Read via the Read/Close link and verify Tab moves into #news-post-body-post_1 (WCAG F85)
			await page.focus(actionLinkSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '');
			assert.equal(await page.evaluate(() => Math.round(window.scrollY)), 320);
			assert.equal(
				await page.evaluate(
					(sel) => document.activeElement === document.querySelector(sel),
					actionLinkSel
				),
				true
			);

			await page.keyboard.press('Enter');
			await page.waitForSelector('#news-post-body-post_1');
			assert.equal(await page.evaluate(() => Math.round(window.scrollY)), 320);
			assert.equal(
				await page.evaluate(
					(sel) => document.activeElement === document.querySelector(sel),
					actionLinkSel
				),
				true
			);

			await page.keyboard.press('Tab');
			const tabIntoBody = await page.evaluate(() => {
				const bodyEl = document.getElementById('news-post-body-post_1');
				const active = document.activeElement;
				return {
					insideBody: Boolean(bodyEl && active && bodyEl.contains(active)),
					href: active instanceof HTMLAnchorElement ? active.getAttribute('href') : null
				};
			});
			assert.equal(
				tabIntoBody.insideBody,
				true,
				'expected Tab after Close trigger to enter #news-post-body-post_1 immediately (WCAG F85)'
			);
			assert.equal(tabIntoBody.href, 'https://www.tempe.gov/bikeways');

			// Group archive pagination: boundary unmounts keep focus inside <nav aria-label="Updates archive pages">
			const groupPage2Sel = 'nav[aria-label="Updates archive pages"] a:has-text("2")';
			await page.focus(groupPage2Sel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?page=2');

			const onGroupPage2 = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Updates archive pages"]');
				const active = document.activeElement;
				return {
					insideNav: Boolean(nav && active && nav.contains(active)),
					ariaCurrent: active?.getAttribute('aria-current'),
					text: active?.textContent?.trim()
				};
			});
			assert.equal(onGroupPage2.insideNav, true);
			assert.equal(onGroupPage2.ariaCurrent, 'page');
			assert.equal(onGroupPage2.text, 'Page2');

			// Activate Previous on page 2 -> Previous unmounts on page 1, focus moves to a[aria-current="page"] ("Page1")
			await page.focus('nav[aria-label="Updates archive pages"] a:has-text("Previous")');
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '');
			await page.waitForTimeout(20);

			const afterGroupPrevUnmount = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Updates archive pages"]');
				const active = document.activeElement;
				return {
					insideNav: Boolean(nav && active && nav.contains(active)),
					ariaCurrent: active?.getAttribute('aria-current'),
					text: active?.textContent?.trim()
				};
			});
			assert.equal(afterGroupPrevUnmount.insideNav, true);
			assert.equal(afterGroupPrevUnmount.ariaCurrent, 'page');
			assert.equal(afterGroupPrevUnmount.text, 'Page1');

			// Jump to page 2 and activate Older updates -> Older updates unmounts on page 3, focus moves to a[aria-current="page"] ("Page3")
			await page.click('nav[aria-label="Updates archive pages"] a:has-text("2")');
			await page.waitForFunction(() => window.location.search === '?page=2');
			await page.focus('nav[aria-label="Updates archive pages"] a:has-text("Older updates")');
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?page=3');
			await page.waitForTimeout(20);

			const afterGroupOlderUnmount = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Updates archive pages"]');
				const active = document.activeElement;
				return {
					insideNav: Boolean(nav && active && nav.contains(active)),
					ariaCurrent: active?.getAttribute('aria-current'),
					text: active?.textContent?.trim()
				};
			});
			assert.equal(afterGroupOlderUnmount.insideNav, true);
			assert.equal(afterGroupOlderUnmount.ariaCurrent, 'page');
			assert.equal(afterGroupOlderUnmount.text, 'Page3');

			// 2. Microsite variant: update card <button> uses aria-disabled while pendingSlug resolves and keeps focus; pagination boundary focuses sibling link
			await page.goto(`${harness.baseUrl}/microsite-news`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			await page.evaluate(() => {
				/** @type {any} */ (window).__NAV_GATE = new Promise((resolveGate) => {
					/** @type {any} */ (window).__RELEASE_NAV_GATE = resolveGate;
				});
			});

			const cardBtnSel = '#post-post_1 button';
			await page.focus(cardBtnSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(
				(sel) =>
					document.querySelector(sel)?.getAttribute('aria-disabled') === 'true' &&
					getComputedStyle(/** @type {Element} */ (document.querySelector(sel))).opacity === '0.4',
				cardBtnSel
			);

			const micrositePendingState = await page.evaluate((sel) => {
				const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
				const style = getComputedStyle(btn);
				return {
					disabled: btn.disabled,
					ariaDisabled: btn.getAttribute('aria-disabled'),
					opacity: style.opacity,
					cursor: style.cursor,
					focused: document.activeElement === btn,
					gotoCount: /** @type {any} */ (window).__GOTO_CALLS.length
				};
			}, cardBtnSel);
			assert.equal(micrositePendingState.disabled, false);
			assert.equal(micrositePendingState.ariaDisabled, 'true');
			assert.equal(micrositePendingState.opacity, '0.4');
			assert.equal(micrositePendingState.cursor, 'not-allowed');
			assert.equal(
				micrositePendingState.focused,
				true,
				'expected microsite card <button> to keep focus while pendingSlug resolves'
			);

			// Duplicate Enter while pendingSlug === post.slug is ignored by togglePost guard
			await page.keyboard.press('Enter');
			assert.equal(
				await page.evaluate(() => /** @type {any} */ (window).__GOTO_CALLS.length),
				micrositePendingState.gotoCount
			);

			await page.evaluate(() => {
				const release = /** @type {any} */ (window).__RELEASE_NAV_GATE;
				/** @type {any} */ (window).__NAV_GATE = null;
				release();
			});
			await page.waitForSelector('#microsite-post-body-post_1');
			await page.waitForFunction(
				(sel) => document.querySelector(sel)?.getAttribute('aria-disabled') === 'false',
				cardBtnSel
			);

			const micrositeResolvedState = await page.evaluate((sel) => {
				const btn = /** @type {HTMLButtonElement} */ (document.querySelector(sel));
				const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
				return {
					ariaDisabled: btn.getAttribute('aria-disabled'),
					ariaExpanded: btn.getAttribute('aria-expanded'),
					ariaControls: btn.getAttribute('aria-controls'),
					focused: document.activeElement === btn,
					lastGoto: calls[calls.length - 1]
				};
			}, cardBtnSel);
			assert.equal(micrositeResolvedState.ariaDisabled, 'false');
			assert.equal(micrositeResolvedState.ariaExpanded, 'true');
			assert.equal(micrositeResolvedState.ariaControls, 'microsite-post-body-post_1');
			assert.equal(micrositeResolvedState.focused, true);
			assert.deepEqual(micrositeResolvedState.lastGoto, {
				target: '/microsite-news?open=update-slug-1',
				opts: { replace: true, reset: false }
			});

			// Microsite archive pagination: Older updates stays focused on page 2, then moves to Previous on page 3 when Older updates unmounts
			const microOlderSel = 'nav[aria-label="Updates archive pages"] a:has-text("Older updates")';
			await page.focus(microOlderSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?page=2');
			await page.waitForTimeout(20);
			assert.equal(
				await page.evaluate(() => document.activeElement?.textContent?.trim()),
				'Older updates'
			);

			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?page=3');
			await page.waitForTimeout(20);
			const afterMicroOlderUnmount = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Updates archive pages"]');
				const active = document.activeElement;
				return {
					insideNav: Boolean(nav && active && nav.contains(active)),
					text: active?.textContent?.trim()
				};
			});
			assert.equal(afterMicroOlderUnmount.insideNav, true);
			assert.equal(afterMicroOlderUnmount.text, 'Previous');

			// Step back to page 2 then page 1 -> Previous unmounts on page 1, focus moves to Older updates
			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '?page=2');
			await page.waitForTimeout(20);
			assert.equal(
				await page.evaluate(() => document.activeElement?.textContent?.trim()),
				'Previous'
			);

			await page.keyboard.press('Enter');
			await page.waitForFunction(() => window.location.search === '');
			await page.waitForTimeout(20);
			const afterMicroPrevUnmount = await page.evaluate(() => {
				const nav = document.querySelector('nav[aria-label="Updates archive pages"]');
				const active = document.activeElement;
				return {
					insideNav: Boolean(nav && active && nav.contains(active)),
					text: active?.textContent?.trim()
				};
			});
			assert.equal(afterMicroPrevUnmount.insideNav, true);
			assert.equal(afterMicroPrevUnmount.text, 'Older updates');
		} finally {
			await context.close();
		}
	});

	test(`[${browserKind}] root focus eviction observer restores focus on /ride, /ride/widget/frame, list removals, disabled buttons, and open dialogs`, async (t) => {
		const browser = await getSharedBrowserOrSkip(t, browserKind);
		if (!browser) return;
		const harness = await getFocusHarness();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			const page = await context.newPage();

			// 1. /ride: Clear search unmounts -> focus restores to search input (not document.body)
			await page.goto(`${harness.baseUrl}/ride`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			const rideSearchInputSel = 'input[placeholder*="Search by title"]';
			await page.fill(rideSearchInputSel, 'Tempe');
			const rideClearSearchSel = 'button[aria-label="Clear search"]';
			await page.waitForSelector(rideClearSearchSel);
			await page.focus(rideClearSearchSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(
				() => !document.querySelector('button[aria-label="Clear search"]')
			);

			const afterRideClearSearch = await page.evaluate((sel) => {
				const input = document.querySelector(sel);
				return {
					activeTag: document.activeElement?.tagName,
					isBody: document.activeElement === document.body,
					isSearchInput: document.activeElement === input
				};
			}, rideSearchInputSel);
			assert.equal(afterRideClearSearch.isBody, false);
			assert.equal(
				afterRideClearSearch.isSearchInput,
				true,
				'expected /ride Clear search unmount to restore focus to paired search input'
			);

			// 2. /ride: Clear filters unmounts -> focus restores inside filter bar input/select
			await page.selectOption('select[aria-label="Country"]', 'US');
			const clearFiltersBtn = page.locator('button', { hasText: 'Clear filters' });
			await clearFiltersBtn.waitFor({ state: 'visible' });
			await clearFiltersBtn.focus();
			await page.keyboard.press('Enter');
			await clearFiltersBtn.waitFor({ state: 'detached' });

			const afterRideClearFilters = await page.evaluate(() => {
				const active = document.activeElement;
				return {
					isBody: active === document.body,
					tag: active?.tagName
				};
			});
			assert.equal(afterRideClearFilters.isBody, false);
			assert.ok(
				afterRideClearFilters.tag === 'INPUT' || afterRideClearFilters.tag === 'SELECT',
				`expected /ride Clear filters unmount to restore focus to input/select, got ${afterRideClearFilters.tag}`
			);

			// 3. /ride/widget/frame: Clear search unmounts -> focus restores to widget search input
			await page.goto(`${harness.baseUrl}/ride/widget/frame`, { waitUntil: 'load' });
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

			const widgetFilterToggle = page.locator('button', { hasText: 'Filter' }).first();
			if ((await widgetFilterToggle.count()) > 0) {
				await widgetFilterToggle.click();
			}
			const widgetSearchInputSel = '.search-input-wrap input';
			await page.waitForSelector(widgetSearchInputSel);
			await page.fill(widgetSearchInputSel, 'Tempe');
			const widgetClearSel = '.search-input-wrap button[aria-label="Clear search"]';
			await page.waitForSelector(widgetClearSel);
			await page.focus(widgetClearSel);
			await page.keyboard.press('Enter');
			await page.waitForFunction(
				() => !document.querySelector('.search-input-wrap button[aria-label="Clear search"]')
			);

			const afterWidgetClearSearch = await page.evaluate((sel) => {
				const input = document.querySelector(sel);
				return {
					isBody: document.activeElement === document.body,
					isSearchInput: document.activeElement === input
				};
			}, widgetSearchInputSel);
			assert.equal(afterWidgetClearSearch.isBody, false);
			assert.equal(
				afterWidgetClearSearch.isSearchInput,
				true,
				'expected /ride/widget/frame Clear search unmount to restore focus to widget search input'
			);

			// 4. Open <dialog> cart line removal + list same-index recovery + self-disabling button
			const dialogAndListResult = await page.evaluate(async () => {
				// Self-disabling "Add option" button next to draft input
				const draftWrap = document.createElement('div');
				const draftInput = document.createElement('input');
				draftInput.id = 'test-draft-input';
				const addBtn = document.createElement('button');
				addBtn.type = 'button';
				addBtn.textContent = 'Add option';
				addBtn.addEventListener('click', () => {
					addBtn.disabled = true;
				});
				draftWrap.append(draftInput, addBtn);
				document.body.appendChild(draftWrap);
				addBtn.focus();
				addBtn.click();
				await new Promise((resolveFrame) => requestAnimationFrame(resolveFrame));
				const focusedAfterDisable = document.activeElement?.id ?? null;
				draftWrap.remove();

				// Open <dialog> with 2 cart rows -> deleting row 1 focuses row 2 Remove; deleting row 2 stays inside dialog (Close cart)
				const dialog = document.createElement('dialog');
				dialog.id = 'test-mobile-cart-dialog';
				const closeBtn = document.createElement('button');
				closeBtn.id = 'test-close-cart';
				closeBtn.type = 'button';
				closeBtn.textContent = 'Close';
				closeBtn.setAttribute('aria-label', 'Close cart');
				const ul = document.createElement('ul');
				const li1 = document.createElement('li');
				const rm1 = document.createElement('button');
				rm1.id = 'test-remove-1';
				rm1.type = 'button';
				rm1.textContent = 'Remove';
				rm1.setAttribute('aria-label', 'Remove Jersey');
				rm1.addEventListener('click', () => li1.remove());
				li1.appendChild(rm1);

				const li2 = document.createElement('li');
				const rm2 = document.createElement('button');
				rm2.id = 'test-remove-2';
				rm2.type = 'button';
				rm2.textContent = 'Remove';
				rm2.setAttribute('aria-label', 'Remove Cap');
				rm2.addEventListener('click', () => {
					li2.remove();
					ul.remove();
				});
				li2.appendChild(rm2);

				ul.append(li1, li2);
				dialog.append(closeBtn, ul);
				document.body.appendChild(dialog);
				dialog.showModal();

				rm1.focus();
				rm1.click();
				await new Promise((resolveFrame) => requestAnimationFrame(resolveFrame));
				const focusedAfterFirstRemove = document.activeElement?.id ?? null;
				const insideDialogAfterFirst = dialog.contains(document.activeElement);

				rm2.click();
				await new Promise((resolveFrame) => requestAnimationFrame(resolveFrame));
				const focusedAfterLastRemove = document.activeElement?.id ?? null;
				const insideDialogAfterLast = dialog.contains(document.activeElement);

				dialog.close();
				dialog.remove();

				return {
					focusedAfterDisable,
					focusedAfterFirstRemove,
					insideDialogAfterFirst,
					focusedAfterLastRemove,
					insideDialogAfterLast
				};
			});

			assert.equal(dialogAndListResult.focusedAfterDisable, 'test-draft-input');
			assert.equal(dialogAndListResult.focusedAfterFirstRemove, 'test-remove-2');
			assert.equal(dialogAndListResult.insideDialogAfterFirst, true);
			assert.equal(dialogAndListResult.focusedAfterLastRemove, 'test-close-cart');
			assert.equal(dialogAndListResult.insideDialogAfterLast, true);
		} finally {
			await context.close();
		}
	});
}
