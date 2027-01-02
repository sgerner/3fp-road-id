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
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'learn-safety-focus-vite-'));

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
			export function enhance(form, submit) {
				const onSubmit = async (event) => {
					event.preventDefault();
					if (typeof submit !== 'function') return;
					const formData = new FormData(form);
					const action = new URL(form.getAttribute('action') || '', window.location.href);
					let cancelled = false;
					const callback = await submit({
						action,
						formData,
						formElement: form,
						controller: new AbortController(),
						submitter: event.submitter ?? null,
						cancel: () => {
							cancelled = true;
						}
					});
					if (cancelled || typeof callback !== 'function') return;
					const handler = globalThis.__ENHANCE_HANDLER;
					const response =
						typeof handler === 'function'
							? await handler({ form, formData, action: form.getAttribute('action') || '' })
							: { result: { type: 'success', status: 200, data: {} } };
					const result = response?.result ?? { type: 'success', status: 200, data: {} };
					const update = async (options) => {
						if (typeof response?.onUpdate === 'function') {
							await response.onUpdate(options);
						}
					};
					await callback({ result, update, formElement: form, formData, action });
				};
				form?.addEventListener('submit', onSubmit);
				return {
					destroy() {
						form?.removeEventListener('submit', onSubmit);
					}
				};
			}
		`,
		'virtual:learn-safety-focus-entry': `
			import { flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import safetyReport from '/src/lib/content/safetyReport.json';
			import LearnPage from '/src/routes/learn/+page.svelte';
			import LearnCategoryPage from '/src/routes/learn/category/[slug]/+page.svelte';
			import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
			import SaferCyclingReportPage from '/src/routes/learn/safer-cycling-better-messages/+page.svelte';
			import RoadIdPage from '/src/routes/roadid/[code]/+page.svelte';
			import DesignGallery from '/src/lib/components/safety-report/DesignGallery.svelte';
			import EvidenceExplorer from '/src/lib/components/safety-report/EvidenceExplorer.svelte';

			const ROUTES = {
				'/learn': LearnPage,
				'/learn/category/riding-basics': LearnCategoryPage,
				'/learn/safe-passing-laws': SafePassingLawsPage,
				'/learn/safer-cycling-better-messages': SaferCyclingReportPage,
				'/roadid/TEST-01': RoadIdPage,
				'/safety-report/design-gallery': DesignGallery,
				'/safety-report/evidence-explorer': EvidenceExplorer
			};

			let activeInstance = null;

			globalThis.__mountRoute = async ({ pathname, data = null, form = null, componentProps = null }) => {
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
				const resolvedData =
					pathname === '/learn/safer-cycling-better-messages' && !data
						? { report: safetyReport }
						: data;
				globalThis.__PAGE_DATA = resolvedData ?? {};

				const resolvedProps = componentProps ?? { data: resolvedData, form };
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
				name: 'learn-safety-focus-virtuals',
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
				input: 'virtual:learn-safety-focus-entry',
				output: {
					codeSplitting: false,
					entryFileNames: 'learn-safety-focus-client.js',
					assetFileNames: 'learn-safety-focus-client.[ext]'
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
		<link rel="stylesheet" href="/learn-safety-focus-client.css" />
	</head>
	<body>
		<div id="app" class="app-shell"></div>
		<script type="module" src="/learn-safety-focus-client.js"></script>
	</body>
</html>`;

	const server = createHttpServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/learn-safety-focus-client.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(jsChunk.code);
			return;
		}
		if (url.pathname === '/learn-safety-focus-client.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source));
			return;
		}
		if (url.pathname === '/api/learn/search') {
			const query = (url.searchParams.get('q') || '').trim();
			const articles = query.toLowerCase().includes('visibility')
				? [
						{
							id: 'art-1',
							slug: 'night-visibility-basics',
							title: 'Night Visibility Basics',
							summary: 'How front and rear bike lights improve night visibility.',
							category_name: 'Riding Basics',
							category_slug: 'riding-basics',
							subcategory_slug: 'lights-gear',
							updated_at: '2026-12-20T00:00:00.000Z'
						}
					]
				: [];
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(JSON.stringify({ query, articles }));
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

function buildLearnPageData() {
	return {
		featuredReport: {
			sourceCount: 68,
			stepCount: 7,
			templateCount: 11,
			quickPdfUrl: '/downloads/quick-guide.pdf',
			posters: []
		},
		initialQuery: '',
		initialSearchResults: null,
		articles: [
			{
				id: 'art-1',
				slug: 'night-visibility-basics',
				title: 'Night Visibility Basics',
				summary: 'Front and rear lighting essentials for dusk and night rides.',
				category_name: 'Riding Basics',
				category_slug: 'riding-basics',
				updated_at: '2026-12-20T00:00:00.000Z'
			},
			{
				id: 'art-2',
				slug: 'arizona-three-foot-law',
				title: 'Arizona Three-Foot Law',
				summary: 'What drivers and cyclists should know about safe passing.',
				category_name: 'Laws & Rights',
				category_slug: 'laws-and-rights',
				updated_at: '2026-12-18T00:00:00.000Z'
			}
		]
	};
}

function buildLearnCategoryPageData() {
	return {
		canEdit: false,
		initialQuery: '',
		initialSearchResults: null,
		initialSubcategory: 'all',
		category: {
			slug: 'riding-basics',
			name: 'Riding Basics',
			description: 'Practical guides for everyday riding.'
		},
		subcategories: [
			{ slug: 'lights-gear', name: 'Lights & Gear' },
			{ slug: 'group-etiquette', name: 'Group Etiquette' }
		],
		articles: [
			{
				id: 'art-1',
				slug: 'night-visibility-basics',
				title: 'Night Visibility Basics',
				summary: 'How front and rear bike lights improve night visibility.',
				category_name: 'Riding Basics',
				category_slug: 'riding-basics',
				subcategory_slug: 'lights-gear',
				updated_at: '2026-12-20T00:00:00.000Z'
			}
		]
	};
}

function buildSafePassingLawsData() {
	return {
		article: {
			slug: 'safe-passing-laws',
			title: 'State Safe-Passing Laws'
		},
		visitorStateCode: 'AZ',
		siteOrigin: 'https://3fp.org'
	};
}

function buildDesignGalleryProps() {
	return {
		report: {
			campaignGallery: [
				{
					id: 'item-1',
					assetId: 'give-space-poster',
					title: 'Give People Space Poster',
					campaign: '01-give-people-space',
					kind: 'poster',
					page: 1,
					imageUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
					pdfUrl: '/downloads/give-space.pdf',
					pdfBytes: 120000,
					dimensions: [8.5, 11]
				},
				{
					id: 'item-2',
					assetId: 'light-ride-card',
					title: 'Light The Ride Card',
					campaign: '05-light-the-ride',
					kind: 'card',
					page: 1,
					imageUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
					pdfUrl: '/downloads/light-ride.pdf',
					pdfBytes: 85000,
					dimensions: [4, 6]
				}
			]
		}
	};
}

function buildEvidenceExplorerProps() {
	return {
		report: {
			meta: {
				csvUrl: '/downloads/evidence-register.csv'
			},
			sections: [
				{
					id: 'ch-1',
					number: 1,
					title: '1. Lighting and Visibility',
					sourceIds: ['R42', 'R10']
				}
			],
			sources: [
				{
					id: 'R42',
					title: 'Permanent running lights on bicycles',
					authors: 'Madsen et al.',
					year: 2013,
					endpoint: 'Multi-party injury accidents and light wearing',
					finding: 'Reduced multi-party injury crashes.',
					limits: 'Volunteer cohort.',
					design: 'Randomized trial',
					sample: '3,845 cyclists',
					access: 'Open access',
					url: 'https://example.org/r42'
				},
				{
					id: 'R10',
					title: 'Safe passing awareness campaign evaluation',
					authors: 'Smith et al.',
					year: 2021,
					endpoint: 'Driver knowledge and attitude recall',
					finding: 'Higher recall of three-foot passing rule.',
					limits: 'Self-reported survey.',
					design: 'Pre-post survey',
					sample: '1,200 drivers',
					access: 'Open access',
					url: 'https://example.org/r10'
				}
			]
		}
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
			id: el?.id ?? null,
			ariaLabel: el?.getAttribute('aria-label') ?? null,
			text: (el?.textContent ?? '').replace(/\s+/g, ' ').trim(),
			isBody: el === document.body
		};
	});
}

test('Learn directory restores focus to search input when clicking toolbar Reset or empty-state Clear filters', async (t) => {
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
			pathname: '/learn',
			data: buildLearnPageData()
		});

		const searchInput = page.getByLabel('Search articles');

		// 1. Toolbar Reset button after typing search
		await searchInput.fill('visibility');
		const toolbarResetBtn = page.getByRole('button', { name: 'Reset', exact: true });
		await toolbarResetBtn.focus();
		await toolbarResetBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Reset');
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search articles');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Toolbar Reset button after selecting a category filter
		await page.getByRole('button', { name: 'Laws & Rights', exact: true }).click();
		const categoryResetBtn = page.getByRole('button', { name: 'Reset', exact: true });
		await categoryResetBtn.focus();
		await categoryResetBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after category filter Reset'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search articles');

		// 3. Empty-state Clear filters button
		await searchInput.fill('zzzz-nomatch-query');
		const clearFiltersBtn = page.getByRole('button', { name: 'Clear filters', exact: true });
		await clearFiltersBtn.waitFor({ state: 'visible' });
		await clearFiltersBtn.focus();
		await clearFiltersBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after empty-state Clear filters'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search articles');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('Learn category page restores focus on reset and empty-state buttons while keeping focus on surviving subcategory pills', async (t) => {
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
			pathname: '/learn/category/riding-basics',
			data: buildLearnCategoryPageData()
		});

		const searchInput = page.getByLabel('Search Riding Basics guides');

		// 1. Clicking a surviving subcategory pill keeps focus on that pill
		const groupEtiquettePill = page
			.locator('[aria-label="Filter by subcategory"]')
			.getByRole('button', { name: /Group Etiquette/i });
		await groupEtiquettePill.focus();
		await groupEtiquettePill.click();

		let active = await readActiveElementSummary(page);
		assert.equal(active.tagName, 'BUTTON');
		assert.match(active.text, /Group Etiquette/);

		// 2. Empty-state Clear subcategory filter button restores focus to search input
		const clearSubcategoryBtn = page.getByRole('button', {
			name: 'Clear subcategory filter',
			exact: true
		});
		await clearSubcategoryBtn.waitFor({ state: 'visible' });
		await clearSubcategoryBtn.focus();
		await clearSubcategoryBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear subcategory filter'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search Riding Basics guides');

		// 3. Empty-state "Show N matches across all Riding Basics" button restores focus to search input
		await groupEtiquettePill.click();
		await searchInput.fill('visibility');
		const showAllMatchesBtn = page.getByRole('button', {
			name: /Show 1 match across all Riding Basics/i
		});
		await showAllMatchesBtn.waitFor({ state: 'visible' });
		await showAllMatchesBtn.focus();
		await showAllMatchesBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Show matches across all'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search Riding Basics guides');

		// 4. Toolbar Reset button restores focus to search input
		const toolbarResetBtn = page.getByRole('button', { name: 'Reset', exact: true });
		await toolbarResetBtn.focus();
		await toolbarResetBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after toolbar Reset'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search Riding Basics guides');
		assert.equal(await searchInput.inputValue(), '');

		// 5. Empty-state Clear search button restores focus to search input
		await searchInput.fill('zzzz-nomatch-query');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear search', exact: true });
		await clearSearchBtn.waitFor({ state: 'visible' });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after empty-state Clear search'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.ariaLabel, 'Search Riding Basics guides');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('Safe-passing laws page restores focus to #laws-search on Clear law search, Show all 51, and empty-state reset', async (t) => {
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
			pathname: '/learn/safe-passing-laws',
			data: buildSafePassingLawsData()
		});

		const searchInput = page.locator('#laws-search');

		// 1. Inline Clear law search button
		await searchInput.fill('Utah');
		const clearSearchBtn = page.getByRole('button', { name: 'Clear law search', exact: true });
		await clearSearchBtn.focus();
		await clearSearchBtn.click();

		let active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after Clear law search'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'laws-search');
		assert.equal(await searchInput.inputValue(), '');

		// 2. Toolbar Show all 51 button
		await page.getByRole('button', { name: /4ft\+/i }).click();
		const showAll51Btn = page.getByRole('button', { name: 'Show all 51', exact: true });
		await showAll51Btn.focus();
		await showAll51Btn.click();

		active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body after Show all 51');
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'laws-search');

		// 3. Empty-state Show all 51 jurisdictions button
		await searchInput.fill('zzzz-nonexistent-jurisdiction');
		const emptyResetBtn = page.getByRole('button', {
			name: 'Show all 51 jurisdictions',
			exact: true
		});
		await emptyResetBtn.waitFor({ state: 'visible' });
		await emptyResetBtn.focus();
		await emptyResetBtn.click();

		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after empty-state Show all 51 jurisdictions'
		);
		assert.equal(active.tagName, 'INPUT');
		assert.equal(active.id, 'laws-search');
		assert.equal(await searchInput.inputValue(), '');
	} finally {
		await context.close();
	}
});

test('DesignGallery restores focus to Format select when clicking Reset filters', async (t) => {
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
			pathname: '/safety-report/design-gallery',
			componentProps: buildDesignGalleryProps()
		});

		const formatSelect = page.getByLabel('Format');
		await formatSelect.selectOption('poster');

		const resetBtn = page.getByRole('button', { name: 'Reset filters', exact: true });
		await resetBtn.focus();
		await resetBtn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after DesignGallery Reset filters'
		);
		assert.equal(active.tagName, 'SELECT');
		assert.equal(await formatSelect.inputValue(), 'All');
		assert.equal(
			await formatSelect.evaluate((el) => el === document.activeElement),
			true,
			'Format select should be the active element after Reset filters'
		);

		// Also verify Reset filters restores focus to Format select when triggered via Campaign filter
		const campaignSelect = page.getByLabel('Campaign');
		await campaignSelect.selectOption('05-light-the-ride');
		const campaignResetBtn = page.getByRole('button', { name: 'Reset filters', exact: true });
		await campaignResetBtn.focus();
		await campaignResetBtn.click();

		const activeAfterCampaignReset = await readActiveElementSummary(page);
		assert.equal(
			activeAfterCampaignReset.isBody,
			false,
			'Focus should not drop to document.body after Campaign Reset filters'
		);
		assert.equal(activeAfterCampaignReset.tagName, 'SELECT');
		assert.equal(await campaignSelect.inputValue(), 'All');
		assert.equal(
			await formatSelect.evaluate((el) => el === document.activeElement),
			true,
			'Format select should be the active element after Campaign Reset filters'
		);
	} finally {
		await context.close();
	}
});

test('EvidenceExplorer restores focus to #evidence-outcome select when clicking Show all 68', async (t) => {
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
			pathname: '/safety-report/evidence-explorer',
			componentProps: buildEvidenceExplorerProps()
		});

		const outcomeSelect = page.locator('#evidence-outcome');
		await outcomeSelect.selectOption('Injuries');

		const showAllBtn = page.getByRole('button', { name: 'Show all 68', exact: true });
		await showAllBtn.focus();
		await showAllBtn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after EvidenceExplorer Show all 68'
		);
		assert.equal(active.tagName, 'SELECT');
		assert.equal(active.id, 'evidence-outcome');
		assert.equal(await outcomeSelect.inputValue(), 'All');
	} finally {
		await context.close();
	}
});

test('Ride Tag Open Crash Response moves focus into the Crash Response panel while preserving tab-bar behavior', async (t) => {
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
			pathname: '/roadid/TEST-01',
			data: {
				code: 'TEST-01',
				lookupStatus: 'unavailable',
				user: null,
				qrData: null,
				turnstileEnabled: false
			}
		});

		const openCrashBtn = page.getByRole('button', { name: 'Open Crash Response', exact: true });
		await openCrashBtn.focus();
		await openCrashBtn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after clicking Open Crash Response'
		);
		const insideCrashPanel = await page.evaluate(() => {
			const el = document.activeElement;
			if (!el) return false;
			const tabpanel = el.closest('[role="tabpanel"]');
			return Boolean(
				tabpanel &&
				!tabpanel.hasAttribute('hidden') &&
				el.getAttribute('tabindex') === '-1' &&
				(tabpanel.textContent || '').includes('Stay Safe Assess Injury')
			);
		});
		assert.equal(
			insideCrashPanel,
			true,
			'Focus should land on the tabindex="-1" container inside the visible Crash Response panel'
		);

		// Direct tab-bar click keeps focus on the clicked tab trigger
		const responderTab = page.getByRole('tab', { name: 'Responder ID', exact: true });
		await responderTab.click();
		const activeAfterTabClick = await readActiveElementSummary(page);
		assert.equal(activeAfterTabClick.isBody, false);
		assert.equal(activeAfterTabClick.text, 'Responder ID');
	} finally {
		await context.close();
	}
});

test('Safer Cycling report Open Campaign Kit and Templates focuses #panel-campaign while preserving tab navigation', async (t) => {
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
			pathname: '/learn/safer-cycling-better-messages'
		});

		const openKitBtn = page.locator('#panel-read button.secondary-mode-link', {
			hasText: 'Open Campaign Kit and Templates'
		});
		await openKitBtn.focus();
		await openKitBtn.click();

		const active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body after clicking Open Campaign Kit and Templates'
		);
		assert.equal(active.id, 'panel-campaign');

		// Arrow-key tab navigation still focuses the destination tab button
		const campaignTab = page.locator('#tab-campaign');
		await campaignTab.focus();
		await page.keyboard.press('ArrowRight');

		const activeAfterArrow = await readActiveElementSummary(page);
		assert.equal(activeAfterArrow.id, 'tab-evidence');

		// Direct tab-bar click keeps focus on the clicked tab button
		const readTab = page.locator('#tab-read');
		await readTab.click();
		const activeAfterClick = await readActiveElementSummary(page);
		assert.equal(activeAfterClick.id, 'tab-read');
	} finally {
		await context.close();
	}
});

test('Learn category subcategory delete restores focus on cancel, failure, success, and disabled toggle fallback', async (t) => {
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
			pathname: '/learn/category/riding-basics',
			data: {
				...buildLearnCategoryPageData(),
				canEdit: true
			}
		});

		const reorderBtn = page.getByRole('button', { name: 'Reorder content', exact: true });
		await reorderBtn.click();

		const deleteEmptyBtn = page.getByRole('button', {
			name: 'Delete empty subcategory Group Etiquette',
			exact: true
		});
		await deleteEmptyBtn.waitFor({ state: 'visible' });

		// 1. Cancel / Escape restores focus to the original delete button
		await deleteEmptyBtn.focus();
		await deleteEmptyBtn.click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		await page.waitForFunction(
			() => document.activeElement && !document.activeElement.closest('dialog')
		);
		let active = await readActiveElementSummary(page);
		assert.equal(active.isBody, false, 'Focus should not drop to document.body on Escape');
		assert.equal(active.ariaLabel, 'Delete empty subcategory Group Etiquette');

		// 2. Failed deletion keeps reorder mode active and restores focus to the original delete button
		await page.evaluate(() => {
			/** @type {any} */ (globalThis).__ENHANCE_HANDLER = async () => ({
				result: { type: 'failure', status: 400, data: { error: 'Subcategory is not empty.' } }
			});
		});
		await deleteEmptyBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Delete subcategory', exact: true }).click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				document.activeElement &&
				!document.activeElement.closest('dialog')
		);
		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body when subcategory delete fails'
		);
		assert.equal(active.ariaLabel, 'Delete empty subcategory Group Etiquette');
		assert.equal(
			await deleteEmptyBtn.isVisible(),
			true,
			'Reorder mode should remain active when subcategory delete fails'
		);

		// 3. Successful deletion exits reorder mode and focuses the surviving Reorder content button
		await page.evaluate(() => {
			/** @type {any} */ (globalThis).__ENHANCE_HANDLER = async () => ({
				result: { type: 'success', status: 200, data: { deleted: true } }
			});
		});
		await deleteEmptyBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Delete subcategory', exact: true }).click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				document.activeElement &&
				!document.activeElement.closest('dialog')
		);
		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body when subcategory delete succeeds'
		);
		assert.equal(active.tagName, 'BUTTON');
		assert.equal(active.text, 'Reorder content');

		// 4. Successful deletion when Reorder content button is disabled falls back to category <h1>
		await reorderBtn.click();
		await deleteEmptyBtn.waitFor({ state: 'visible' });
		await page.evaluate(() => {
			/** @type {any} */ (globalThis).__ENHANCE_HANDLER = async () => ({
				result: { type: 'success', status: 200, data: { deleted: true } },
				onUpdate: async () => {
					const searchEl = document.querySelector(
						'input[aria-label="Search Riding Basics guides"]'
					);
					if (searchEl instanceof HTMLInputElement) {
						searchEl.value = 'visibility';
						searchEl.dispatchEvent(new Event('input', { bubbles: true }));
					}
				}
			});
		});
		await deleteEmptyBtn.click();
		await confirmDialog.waitFor({ state: 'visible' });
		await confirmDialog.getByRole('button', { name: 'Delete subcategory', exact: true }).click();
		await page.waitForFunction(
			() =>
				!document.querySelector('dialog.confirm-dialog[open]') &&
				document.activeElement instanceof HTMLElement &&
				!document.activeElement.closest('dialog') &&
				document.activeElement !== document.body
		);
		active = await readActiveElementSummary(page);
		assert.equal(
			active.isBody,
			false,
			'Focus should not drop to document.body when Reorder content button is disabled'
		);
		assert.equal(active.tagName, 'H1', `Expected H1 focus fallback, got ${JSON.stringify(active)}`);
		assert.equal(active.text, 'Riding Basics');
	} finally {
		await page.evaluate(() => {
			delete (/** @type {any} */ (globalThis).__ENHANCE_HANDLER);
		});
		await context.close();
	}
});
