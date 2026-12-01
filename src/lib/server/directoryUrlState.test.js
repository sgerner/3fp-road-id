import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import {
	applyGroupsUrlState,
	applyLearnUrlState,
	applyRideUrlState,
	applyVolunteerUrlState,
	buildRideApiSearchParams,
	countAdvancedGroupFilters,
	countOverflowGroupTypes,
	formatMonthParam,
	hasServerRideFilterParams,
	mapGroupPointWithBadge,
	parseGroupsUrlState,
	parseLearnUrlState,
	parseMonthParam,
	parseRideUrlState,
	parseVolunteerUrlState,
	resolveGroupMapBadge
} from '#lib/url/directoryUrlState.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {any} */
let groupsHarnessPromise = null;

/**
 * @param {any} t
 */
async function launchChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-dev-shm-usage',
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

async function getGroupsHarness() {
	if (groupsHarnessPromise) return groupsHarnessPromise;
	groupsHarnessPromise = (async () => {
		/** @type {Record<string, string>} */
		const virtualModules = {
			'virtual:KitState.svelte': `
				<script module>
					let currentUrl = $state(new URL(globalThis.location?.href ?? 'http://127.0.0.1/groups'));
					/** @type {any} */
					let currentNavigatingTo = $state(null);

					export const page = {
						get url() {
							return currentUrl;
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
			'$app/env/public': `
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
						window.__SYNC_GROUPS_DATA?.(new URL(window.location.href));
						for (const cb of afterCbs) cb(nav);
					});
				}

				export async function goto(target, opts = {}) {
					const nextUrl = new URL(String(target), window.location.href);
					window.__GOTO_CALLS.push({
						target: \`\${nextUrl.pathname}\${nextUrl.search}\`,
						opts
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
					window.__SYNC_GROUPS_DATA?.(nextUrl);
					__setNavigatingTo(null);
					for (const cb of afterCbs) cb(nav);
				}
			`,
			'virtual:GroupsHarnessShell.svelte': `
				<script>
					import GroupsPage from '/src/routes/groups/+page.svelte';
					import { parseGroupsUrlState } from '/src/lib/url/directoryUrlState.js';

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

					const GROUP_TYPES = [
						{ id: 1, name: 'Cycling Club' },
						{ id: 2, name: 'Advocacy Organization' },
						{ id: 3, name: 'Social Group' }
					];

					function buildDataForUrl(urlInput) {
						const parsed = parseGroupsUrlState(new URL(urlInput).searchParams);
						const filtered = ALL_GROUPS.filter((g) => {
							if (parsed.country && g.country !== parsed.country) return false;
							if (parsed.state_region && g.state_region !== parsed.state_region) return false;
							if (parsed.q && !g.name.toLowerCase().includes(parsed.q.toLowerCase())) return false;
							return true;
						});
						const offset = (parsed.page - 1) * LIMIT;
						return {
							groups: filtered.slice(offset, offset + LIMIT),
							totalGroups: filtered.length,
							directoryTotalGroups: ALL_GROUPS.length,
							regionCount: 1,
							mapPoints: [],
							group_types: GROUP_TYPES,
							skill_levels: [{ id: 1, name: 'Casual' }],
							audience_focuses: [{ id: 1, name: 'Beginners' }],
							riding_disciplines: [{ id: 1, name: 'Road' }],
							group_types_map: {},
							proximityActive: false,
							proximityLabel: '',
							filters: {
								...parsed,
								limit: LIMIT
							}
						};
					}

					let data = $state(buildDataForUrl(window.location.href));
					window.__SYNC_GROUPS_DATA = (nextUrl) => {
						data = buildDataForUrl(nextUrl);
					};
				</script>

				<GroupsPage {data} />
			`,
			'virtual:groups-page-entry': `
				import { mount } from 'svelte';
				import '/src/app.css';
				import GroupsHarnessShell from 'virtual:GroupsHarnessShell.svelte';

				mount(GroupsHarnessShell, {
					target: document.getElementById('app')
				});
				window.__TEST_READY = true;
			`
		};

		/** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
		let handleRequest = (_req, res) => {
			res.statusCode = 503;
			res.end('Starting');
		};
		const server = http.createServer((req, res) => handleRequest(req, res));
		await new Promise((resolveListen) =>
			server.listen(0, '127.0.0.1', () => resolveListen(undefined))
		);
		const address = server.address();
		if (!address || typeof address === 'string') {
			throw new Error('Expected TCP server address');
		}

		const tempCacheDir = mkdtempSync(join(tmpdir(), 'vite-groups-directory-layout-'));
		const vite = await createViteServer({
			root: ROOT_DIR,
			cacheDir: tempCacheDir,
			configFile: false,
			appType: 'custom',
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': resolve(ROOT_DIR, 'src/lib')
				}
			},
			optimizeDeps: {
				entries: ['src/routes/groups/+page.svelte']
			},
			plugins: [
				{
					name: 'groups-directory-test-virtual-entries',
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

		handleRequest = async (req, res) => {
			try {
				const url = new URL(req.url || '/', 'http://127.0.0.1');
				if (url.pathname === '/groups') {
					const rawHtml = `<!doctype html>
<html lang="en" data-theme="3fp" class="dark">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
</head>
<body style="margin:0">
	<div class="min-h-dvh app-shell" style="--app-header-height: 64px">
		<header style="position:sticky;top:0;z-index:60;height:64px;background:#0a0a0a"></header>
		<main style="padding:1rem" id="app"></main>
	</div>
	<script type="module" src="/@id/__x00__virtual:groups-page-entry"></script>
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
				res.end(err instanceof Error ? err.stack : String(err));
			}
		};

		return {
			baseUrl: `http://127.0.0.1:${address.port}`,
			async close() {
				await vite.close();
				await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
				rmSync(tempCacheDir, { recursive: true, force: true });
			}
		};
	})();
	return groupsHarnessPromise;
}

after(async () => {
	if (groupsHarnessPromise) {
		const harness = await groupsHarnessPromise;
		await harness.close();
	}
});

test('parseRideUrlState and applyRideUrlState round-trip state and omit defaults', () => {
	const defaultMonth = parseMonthParam('2026-11');
	const customMonth = parseMonthParam('2027-02');

	const cleanUrl = applyRideUrlState('https://3fp.org/ride?q=gravel&view=calendar&page=2', {
		q: '',
		difficulty: 'all',
		needsHost: false,
		view: 'list',
		page: 1,
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(cleanUrl.toString(), 'https://3fp.org/ride');

	const activeUrl = applyRideUrlState('https://3fp.org/ride?auth=required', {
		q: '  century  ',
		difficulty: 'Challenging',
		needsHost: true,
		view: 'calendar',
		page: 3,
		monthDate: customMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(
		activeUrl.toString(),
		'https://3fp.org/ride?auth=required&q=century&difficulty=Challenging&needsHost=1&view=calendar&page=3&month=2027-02'
	);

	const parsed = parseRideUrlState(activeUrl.searchParams, {
		difficultyOptions: ['Beginner', 'Casual', 'Challenging']
	});
	assert.equal(parsed.q, 'century');
	assert.equal(parsed.difficulty, 'Challenging');
	assert.equal(parsed.needsHost, true);
	assert.equal(parsed.view, 'calendar');
	assert.equal(parsed.page, 3);
	assert.equal(parsed.month, '2027-02');
	assert.equal(formatMonthParam(parsed.monthDate), '2027-02');
});

test('buildRideApiSearchParams forwards filter params while ignoring UI-only params', () => {
	const uiOnly = new URLSearchParams('view=map&page=4&month=2027-03&auth=required');
	assert.equal(hasServerRideFilterParams(uiOnly), false);
	assert.equal(buildRideApiSearchParams(uiOnly).toString(), '');

	const withFilters = new URLSearchParams(
		'q=desert+loop&difficulty=Casual&needsHost=1&view=calendar&page=2'
	);
	assert.equal(hasServerRideFilterParams(withFilters), true);
	assert.equal(
		buildRideApiSearchParams(withFilters).toString(),
		'search=desert+loop&difficulty=Casual&needs_host=1'
	);
});

test('applyVolunteerUrlState preserves group paths and reserved params on update and clear', () => {
	const base =
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted';
	const defaultMonth = parseMonthParam('2026-11');
	const nextMonth = parseMonthParam('2026-12');

	const filtered = applyVolunteerUrlState(base, {
		search: 'trail cleanup',
		location: 'Tempe, AZ',
		hostGroupId: '42',
		eventType: 'stewardship',
		view: 'calendar',
		monthDate: nextMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: true
	});
	assert.equal(filtered.pathname, '/volunteer/groups/tempe-bicycle-action-group');
	assert.equal(filtered.searchParams.get('auth'), 'required');
	assert.equal(filtered.searchParams.get('returnTo'), '/volunteer/hosted');

	const restored = parseVolunteerUrlState(filtered.searchParams);
	assert.deepEqual(
		{
			search: restored.search,
			location: restored.location,
			hostGroupId: restored.hostGroupId,
			eventType: restored.eventType,
			view: restored.view,
			month: restored.month
		},
		{
			search: 'trail cleanup',
			location: 'Tempe, AZ',
			hostGroupId: '42',
			eventType: 'stewardship',
			view: 'calendar',
			month: '2026-12'
		}
	);

	const cleared = applyVolunteerUrlState(filtered, {
		search: '',
		location: '',
		hostGroupId: '',
		eventType: '',
		view: 'list',
		monthDate: defaultMonth,
		defaultMonthDate: defaultMonth,
		monthTouched: false
	});
	assert.equal(
		cleared.toString(),
		'https://3fp.org/volunteer/groups/tempe-bicycle-action-group?auth=required&returnTo=%2Fvolunteer%2Fhosted'
	);
});

test('parseLearnUrlState and applyLearnUrlState sync q, category, and visibleCount while preserving auth=required', () => {
	const base = 'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew';
	const expanded = applyLearnUrlState(base, {
		search: 'commute',
		category: 'Safety',
		visibleCount: 36,
		pageSize: 12
	});
	assert.equal(
		expanded.toString(),
		'https://3fp.org/learn?auth=required&returnTo=%2Flearn%2Fnew&q=commute&category=Safety&page=3'
	);

	const restored = parseLearnUrlState(expanded.searchParams, {
		pageSize: 12,
		categoryPairs: [['Safety', 'safety']]
	});
	assert.deepEqual(restored, {
		search: 'commute',
		category: 'Safety',
		page: 3,
		visibleCount: 36
	});

	const cleared = applyLearnUrlState(expanded, {
		search: '',
		category: 'all',
		visibleCount: 12,
		pageSize: 12
	});
	assert.equal(cleared.toString(), base);
});

test('parseGroupsUrlState and applyGroupsUrlState round-trip filters, view=map, sort, and page while preserving auth and returnTo', () => {
	const base = 'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew';

	const filtered = applyGroupsUrlState(base, {
		q: '  gravel club  ',
		country: 'us',
		state_region: 'AZ',
		group_type_ids: [1, 7, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	assert.equal(
		filtered.toString(),
		'https://3fp.org/groups?auth=required&returnTo=%2Fgroups%2Fnew&q=gravel+club&country=US&state_region=AZ&sort=name&group_type_ids=1&group_type_ids=7&skill_level_ids=2&audience_focus_ids=3&audience_focus_ids=4&riding_discipline_ids=5&view=map&page=2'
	);

	const restored = parseGroupsUrlState(filtered.searchParams);
	assert.deepEqual(restored, {
		q: 'gravel club',
		country: 'US',
		state_region: 'AZ',
		group_type_ids: [1, 7],
		skill_level_ids: [2],
		audience_focus_ids: [3, 4],
		riding_discipline_ids: [5],
		sort: 'name',
		view: 'map',
		page: 2
	});

	const unsupportedView = applyGroupsUrlState(filtered, {
		q: '',
		country: '',
		state_region: '',
		group_type_ids: [],
		skill_level_ids: [],
		audience_focus_ids: [],
		riding_discipline_ids: [],
		sort: '',
		view: 'calendar',
		page: 1
	});
	assert.equal(unsupportedView.toString(), base);
	assert.equal(parseGroupsUrlState('view=calendar&page=0').view, 'list');
	assert.equal(parseGroupsUrlState('view=calendar&page=0').page, 1);
});

test('/groups mobile 375x667 renders 16px+ filter inputs, keeps single-row <nav aria-label="Group pages">, pushes paging history, and scrolls cards below sticky header', async (t) => {
	const browser = await launchChromiumOrSkip(t);
	if (!browser) return;

	try {
		const harness = await getGroupsHarness();
		const context = await browser.newContext({
			viewport: { width: 375, height: 667 },
			isMobile: true,
			hasTouch: true
		});
		const page = await context.newPage();

		await page.goto(`${harness.baseUrl}/groups`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));

		// 1. Mobile 375x667 filter inputs render at >= 16px without horizontal overflow across themes
		const mobileTypography = await page.evaluate(() => {
			const searchInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="Search groups"]')
			);
			const countrySelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="Country"]')
			);
			const regionInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="State or region"]')
			);
			const threeFpSizes = {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize),
				regionInput: parseFloat(getComputedStyle(regionInput).fontSize),
				scrollWidth: document.documentElement.scrollWidth
			};

			document.documentElement.dataset.theme = 'cerberus';
			const unscaledSizes = {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize),
				regionInput: parseFloat(getComputedStyle(regionInput).fontSize)
			};
			document.documentElement.dataset.theme = '3fp';

			return { threeFpSizes, unscaledSizes };
		});

		assert.ok(
			mobileTypography.threeFpSizes.search >= 16,
			`expected Search input >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.search}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.country >= 16,
			`expected Country select >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.country}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.regionInput >= 16,
			`expected State/Region input >= 16px on 3fp mobile, got ${mobileTypography.threeFpSizes.regionInput}px`
		);
		assert.ok(
			mobileTypography.threeFpSizes.scrollWidth <= 375,
			`expected zero horizontal overflow at 375px, got scrollWidth=${mobileTypography.threeFpSizes.scrollWidth}`
		);
		assert.ok(mobileTypography.unscaledSizes.search >= 16);
		assert.ok(mobileTypography.unscaledSizes.country >= 16);
		assert.ok(mobileTypography.unscaledSizes.regionInput >= 16);

		// Selecting Country="US" swaps region control to <select> (>= 16px) and replaces URL in place
		const initialHistoryLength = await page.evaluate(() => window.history.length);
		await page.selectOption('select[aria-label="Country"]', 'US');
		await page.waitForFunction(
			() => new URL(window.location.href).searchParams.get('country') === 'US'
		);
		const regionSelectMetrics = await page.evaluate(() => {
			const regionSelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="State or region"]')
			);
			const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
			return {
				fontSize: parseFloat(getComputedStyle(regionSelect).fontSize),
				scrollWidth: document.documentElement.scrollWidth,
				historyLength: window.history.length,
				lastGoto: calls[calls.length - 1]
			};
		});
		assert.ok(regionSelectMetrics.fontSize >= 16);
		assert.ok(regionSelectMetrics.scrollWidth <= 375);
		assert.equal(regionSelectMetrics.historyLength, initialHistoryLength);
		assert.deepEqual(regionSelectMetrics.lastGoto, {
			target: '/groups?country=US',
			opts: { replace: true, reset: false }
		});

		// Reset country back to "" and verify duplicate Enter on unchanged URL skips goto
		await page.selectOption('select[aria-label="Country"]', '');
		await page.waitForFunction(() => !new URL(window.location.href).searchParams.has('country'));
		const gotoCountBeforeNoop = await page.evaluate(
			() => /** @type {any} */ (window).__GOTO_CALLS.length
		);
		await page.focus('input[aria-label="Search groups"]');
		await page.keyboard.press('Enter');
		const gotoCountAfterNoop = await page.evaluate(
			() => /** @type {any} */ (window).__GOTO_CALLS.length
		);
		assert.equal(gotoCountAfterNoop, gotoCountBeforeNoop);

		// 2. Single-row <nav aria-label="Group pages"> alignment on 375x667 (idle and navigating)
		const idlePaginationLayout = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Group pages"]');
			if (!nav) return null;
			const prev = /** @type {HTMLElement} */ (nav.querySelector('button:first-of-type'));
			const status = /** @type {HTMLElement} */ (nav.querySelector('[aria-current="page"]'));
			const next = /** @type {HTMLElement} */ (nav.querySelector('button:last-of-type'));
			const prevRect = prev.getBoundingClientRect();
			const statusRect = status.getBoundingClientRect();
			const nextRect = next.getBoundingClientRect();
			return {
				prevTop: prevRect.top,
				statusTop: statusRect.top,
				nextTop: nextRect.top,
				prevHeight: prevRect.height,
				statusHeight: statusRect.height,
				nextHeight: nextRect.height,
				barLeft: prevRect.left,
				barRight: nextRect.right,
				statusText: status.textContent?.replace(/\s+/g, ' ').trim(),
				prevDisabled: /** @type {HTMLButtonElement} */ (prev).disabled,
				nextDisabled: /** @type {HTMLButtonElement} */ (next).disabled
			};
		});
		assert.ok(idlePaginationLayout, 'expected <nav aria-label="Group pages"> to exist');
		assert.equal(idlePaginationLayout.statusText, 'Page 1 of 3');
		assert.equal(idlePaginationLayout.prevDisabled, true);
		assert.equal(idlePaginationLayout.nextDisabled, false);
		assert.ok(Math.abs(idlePaginationLayout.prevTop - idlePaginationLayout.statusTop) <= 1);
		assert.ok(Math.abs(idlePaginationLayout.prevTop - idlePaginationLayout.nextTop) <= 1);
		assert.ok(idlePaginationLayout.prevHeight >= 44);
		assert.ok(idlePaginationLayout.statusHeight >= 44);
		assert.ok(idlePaginationLayout.nextHeight >= 44);
		assert.ok(idlePaginationLayout.barLeft >= 23, `barLeft=${idlePaginationLayout.barLeft}`);
		assert.ok(idlePaginationLayout.barRight <= 352, `barRight=${idlePaginationLayout.barRight}`);

		// 3. Paging pushes history, keeps single-row bar during loading spinner, and scrolls cards below sticky header
		await page.evaluate(() => {
			const orig = Element.prototype.scrollIntoView;
			/** @type {any} */ (window).__SCROLL_CALLS = [];
			Element.prototype.scrollIntoView = function (arg) {
				const opts = typeof arg === 'object' && arg ? arg : {};
				/** @type {any} */ (window).__SCROLL_CALLS.push({
					behavior: opts.behavior,
					block: opts.block
				});
				orig.call(this, { behavior: 'instant', block: opts.block || 'start' });
			};

			const nav = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"]')
			);
			window.scrollTo(0, nav.offsetTop - 200);

			/** @type {any} */ (window).__NAV_GATE = new Promise((resolveGate) => {
				/** @type {any} */ (window).__RELEASE_NAV_GATE = resolveGate;
			});
		});

		const scrollBeforePageTurn = await page.evaluate(() => window.scrollY);
		assert.ok(scrollBeforePageTurn > 1000, `expected deep scrollY, got ${scrollBeforePageTurn}`);

		await page.click('nav[aria-label="Group pages"] button:has-text("Next")');
		await page.waitForSelector('nav[aria-label="Group pages"] [aria-current="page"] svg');

		const loadingPaginationLayout = await page.evaluate(() => {
			const nav = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"]')
			);
			const prevRect = /** @type {HTMLElement} */ (
				nav.querySelector('button:first-of-type')
			).getBoundingClientRect();
			const statusRect = /** @type {HTMLElement} */ (
				nav.querySelector('[aria-current="page"]')
			).getBoundingClientRect();
			const nextRect = /** @type {HTMLElement} */ (
				nav.querySelector('button:last-of-type')
			).getBoundingClientRect();
			return {
				sameRow:
					Math.abs(prevRect.top - statusRect.top) <= 1 &&
					Math.abs(prevRect.top - nextRect.top) <= 1,
				barRight: nextRect.right,
				scrollWidth: document.documentElement.scrollWidth,
				scrollCallsWhileLoading: /** @type {any} */ (window).__SCROLL_CALLS.length
			};
		});
		assert.equal(loadingPaginationLayout.sameRow, true);
		assert.ok(loadingPaginationLayout.barRight <= 352);
		assert.ok(loadingPaginationLayout.scrollWidth <= 375);
		assert.equal(loadingPaginationLayout.scrollCallsWhileLoading, 0);

		await page.evaluate(() => {
			const release = /** @type {any} */ (window).__RELEASE_NAV_GATE;
			/** @type {any} */ (window).__NAV_GATE = null;
			release();
		});

		await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length === 1);

		const page2Metrics = await page.evaluate(() => {
			const calls = /** @type {any[]} */ (/** @type {any} */ (window).__GOTO_CALLS);
			const scrollCalls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
			const status = /** @type {HTMLElement} */ (
				document.querySelector('nav[aria-label="Group pages"] [aria-current="page"]')
			);
			const firstHeading = document.querySelector('#group-list h3')?.textContent?.trim();
			const cardsWrapper = /** @type {HTMLElement} */ (
				document.querySelector('#group-list .scroll-mt-\\[var\\(--app-header-height\\)\\]') ||
					document.querySelectorAll('#group-list > div')[1]
			);
			return {
				href: window.location.pathname + window.location.search,
				historyLength: window.history.length,
				lastGoto: calls[calls.length - 1],
				lastScroll: scrollCalls[scrollCalls.length - 1],
				statusText: status.textContent?.replace(/\s+/g, ' ').trim(),
				firstHeading,
				cardsTop: cardsWrapper.getBoundingClientRect().top
			};
		});

		assert.equal(page2Metrics.href, '/groups?page=2');
		assert.equal(page2Metrics.historyLength, initialHistoryLength + 1);
		assert.deepEqual(page2Metrics.lastGoto, {
			target: '/groups?page=2',
			opts: { replace: false, reset: false }
		});
		assert.deepEqual(page2Metrics.lastScroll, { behavior: 'smooth', block: 'start' });
		assert.equal(page2Metrics.statusText, 'Page 2 of 3');
		assert.equal(page2Metrics.firstHeading, 'Desert Peloton Club 25');
		assert.ok(
			Math.abs(page2Metrics.cardsTop - 64) <= 2,
			`expected groupCardsEl top near 64px header height, got ${page2Metrics.cardsTop}`
		);

		// Advance to Page 3, then verify Browser Back (popstate) restores Page 2 without scrolling
		await page.click('nav[aria-label="Group pages"] button:has-text("Next")');
		await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length === 2);
		const page3State = await page.evaluate(() => ({
			href: window.location.pathname + window.location.search,
			historyLength: window.history.length,
			nextDisabled: /** @type {HTMLButtonElement} */ (
				document.querySelector('nav[aria-label="Group pages"] button:last-of-type')
			).disabled
		}));
		assert.equal(page3State.href, '/groups?page=3');
		assert.equal(page3State.historyLength, initialHistoryLength + 2);
		assert.equal(page3State.nextDisabled, true);

		await page.goBack();
		await page.waitForFunction(
			() =>
				window.location.search === '?page=2' &&
				document
					.querySelector('nav[aria-label="Group pages"] [aria-current="page"]')
					?.textContent?.includes('Page 2 of 3')
		);
		await page.waitForTimeout(40);
		const afterBackScrollCount = await page.evaluate(
			() => /** @type {any} */ (window).__SCROLL_CALLS.length
		);
		assert.equal(
			afterBackScrollCount,
			2,
			'expected popstate Back navigation not to call scrollToGroupCards()'
		);

		// 4. Reduced motion switches scrollToGroupCards() to instant behavior
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.click('nav[aria-label="Group pages"] button:has-text("Previous")');
		await page.waitForFunction(() => /** @type {any} */ (window).__SCROLL_CALLS.length === 3);
		const reducedMotionScroll = await page.evaluate(() => {
			const scrollCalls = /** @type {any[]} */ (/** @type {any} */ (window).__SCROLL_CALLS);
			return {
				href: window.location.pathname + window.location.search,
				lastScroll: scrollCalls[scrollCalls.length - 1]
			};
		});
		assert.equal(reducedMotionScroll.href, '/groups');
		assert.deepEqual(reducedMotionScroll.lastScroll, {
			behavior: 'instant',
			block: 'start'
		});

		// 5. Out-of-range ?page=9 clamps to totalPages (3) on Previous, and sm: viewport restores compact toolbar text
		await page.goto(`${harness.baseUrl}/groups?page=9`, { waitUntil: 'load' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TEST_READY));
		await page.click('nav[aria-label="Group pages"] button:has-text("Previous")');
		await page.waitForFunction(() => window.location.search === '?page=3');
		assert.equal(
			await page.textContent('nav[aria-label="Group pages"] [aria-current="page"]'),
			' Page 3 of 3'
		);

		await page.setViewportSize({ width: 1024, height: 768 });
		const desktopTypography = await page.evaluate(() => {
			const searchInput = /** @type {HTMLElement} */ (
				document.querySelector('input[aria-label="Search groups"]')
			);
			const countrySelect = /** @type {HTMLElement} */ (
				document.querySelector('select[aria-label="Country"]')
			);
			return {
				search: parseFloat(getComputedStyle(searchInput).fontSize),
				country: parseFloat(getComputedStyle(countrySelect).fontSize)
			};
		});
		assert.ok(desktopTypography.search < 16 && desktopTypography.search > 14);
		assert.ok(desktopTypography.country < 14 && desktopTypography.country > 12);

		await context.close();
	} finally {
		await browser.close();
	}
});

test('countOverflowGroupTypes and countAdvancedGroupFilters count selected group_types.slice(6) chips accurately', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 2, name: 'Bicycle Co-op' },
		{ id: 3, name: 'Collegiate Team' },
		{ id: 4, name: 'Community Ride' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 6, name: 'Mountain Bike Chapter' },
		{ id: 7, name: 'Racing Team' },
		{ id: 8, name: 'Social Group' }
	];

	assert.equal(countOverflowGroupTypes(groupTypes, [1, 5]), 0);
	assert.equal(countOverflowGroupTypes(groupTypes, [7]), 1);
	assert.equal(countOverflowGroupTypes(groupTypes, [2, 7, 8]), 2);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [1, 3],
			skill_level_ids: [],
			audience_focus_ids: [],
			riding_discipline_ids: []
		}),
		0
	);

	assert.equal(
		countAdvancedGroupFilters({
			groupTypes,
			group_type_ids: [2, 7],
			skill_level_ids: [1],
			audience_focus_ids: [4],
			riding_discipline_ids: [2, 5]
		}),
		5
	);
});

test('mapGroupPointWithBadge and resolveGroupMapBadge populate badge from embedded group_x_group_types', () => {
	const groupTypes = [
		{ id: 1, name: 'Advocacy Organization' },
		{ id: 5, name: 'Cycling Club' },
		{ id: 7, name: 'Racing Team' }
	];

	const embeddedPoint = {
		id: 'group-101',
		slug: 'desert-flyers',
		name: 'Desert Flyers',
		latitude: 33.4255,
		longitude: -111.94,
		city: 'Tempe',
		state_region: 'AZ',
		country: 'US',
		group_x_group_types: [{ group_type_id: 99 }, { group_type_id: 5 }, { group_type_id: 7 }]
	};

	const mapped = mapGroupPointWithBadge(embeddedPoint, groupTypes);
	assert.equal(mapped.badge, 'Cycling Club');
	assert.equal('group_x_group_types' in mapped, false);
	assert.equal(mapped.slug, 'desert-flyers');

	const fallbackPoint = {
		id: 'group-202',
		slug: 'canyon-riders',
		name: 'Canyon Riders',
		latitude: 35.1983,
		longitude: -111.6513
	};
	assert.equal(
		resolveGroupMapBadge(fallbackPoint, groupTypes, { 'group-202': ['Advocacy Organization'] }),
		'Advocacy Organization'
	);
	assert.equal(resolveGroupMapBadge(fallbackPoint, groupTypes, {}), '');
});
