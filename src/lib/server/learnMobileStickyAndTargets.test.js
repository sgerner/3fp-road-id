import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { build as buildVite } from 'vite';
import { listWikiArchiveEditorAssets } from './wikiArchive.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

const SVG_COVER =
	'data:image/svg+xml,' +
	encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="768" height="432" viewBox="0 0 768 432"><rect width="768" height="432" fill="#18181b"/><rect width="384" height="216" fill="#facc15"/></svg>'
	);

const EIGHT_TOPICS = [
	['Advocacy & Policy', 'advocacy-policy'],
	['Bike Infrastructure', 'bike-infrastructure'],
	['Community Organizing', 'community-organizing'],
	['Crash Response', 'crash-response'],
	['Education', 'education'],
	['Group Rides', 'group-rides'],
	['Media & Messaging', 'media-messaging'],
	['Safety Skills', 'safety-skills']
];

const LEARN_ARTICLES_FIXTURE = Array.from({ length: 73 }, (_, index) => {
	const [catName, catSlug] = EIGHT_TOPICS[index % EIGHT_TOPICS.length];
	return {
		id: `learn-art-${index + 1}`,
		slug: `guide-${index + 1}`,
		title: `Field Guide ${String(index + 1).padStart(2, '0')}: Safe Passing & Corridor Action`,
		summary:
			'Practical community guidance for safer overtaking distances, group ride leadership, and local street design improvements.',
		category_name: catName,
		category_slug: catSlug,
		cover_image_url: index % 2 === 0 ? SVG_COVER : null,
		updated_at: '2026-03-15T12:00:00Z'
	};
});

const LEARN_INDEX_DATA = {
	currentUser: { id: 'user-1', email: 'editor@3fp.org' },
	featuredReport: {
		sourceCount: 52,
		stepCount: 7,
		templateCount: 26,
		quickPdfUrl: '/files/safer-cycling-one-page-guide.pdf',
		posters: [
			{
				id: '01-give-people-space-poster-v9-page-01',
				src: SVG_COVER,
				alt: 'Give people space campaign poster'
			},
			{
				id: '03-a-person-on-a-bike-poster-v9-page-01',
				src: SVG_COVER,
				alt: 'A person on a bike campaign poster'
			},
			{
				id: '05-light-the-ride-poster-v9-page-01',
				src: SVG_COVER,
				alt: 'Light the ride campaign poster'
			}
		]
	},
	articles: LEARN_ARTICLES_FIXTURE
};

const GHOST_BIKES_DATA = {
	currentUser: { id: 'user-1', email: 'editor@3fp.org' },
	canEdit: true,
	siteOrigin: 'https://3fp.org',
	article: {
		id: 'article-ghost-bikes',
		slug: 'ghost-bikes',
		title: 'Ghost Bikes & Roadside Memorial Stewardship',
		summary:
			'How cycling communities honor fallen riders, coordinate with families, and advocate for lasting corridor safety improvements.',
		category_name: 'Advocacy & Policy',
		category_slug: 'advocacy-policy',
		cover_image_url: SVG_COVER,
		coverImageAlt: 'Ghost bike memorial illustration',
		last_revision_number: 4,
		updated_at: '2026-03-15T12:00:00Z',
		estimatedReadMinutes: 6,
		authorProfile: { full_name: 'Tempe Street Safety Collective' },
		keyTakeaways: [
			'Always center the wishes and timeline of the rider’s family before installing or relocating a memorial.',
			'Pair memorial maintenance with documented corridor safety requests.'
		],
		headings: [
			{ id: 'family-first-coordination', text: 'Family-First Coordination', depth: 2 },
			{ id: 'installation-and-stewardship', text: 'Installation & Ongoing Stewardship', depth: 2 },
			{ id: 'corridor-safety-advocacy', text: 'Connecting Memorials to Corridor Safety', depth: 2 }
		],
		bodyHtml: `
			<h2 id="family-first-coordination">Family-First Coordination</h2>
			<p>Every roadside memorial starts with listening to the family.</p>
			<h2 id="installation-and-stewardship">Installation &amp; Ongoing Stewardship</h2>
			<p>Choose durable white finishes and keep curb ramps clear.</p>
			<h2 id="corridor-safety-advocacy">Connecting Memorials to Corridor Safety</h2>
			<p>Pair memorials with concrete corridor safety improvements.</p>
		`,
		assets: [],
		comments: [],
		revisions: [
			{
				id: 'rev-4',
				revision_number: 4,
				created_at: '2026-03-15T12:00:00Z',
				authorProfile: { full_name: 'Tempe Street Safety Collective' }
			}
		]
	},
	relatedArticles: [
		{
			id: 'rel-1',
			slug: 'safe-passing-ordinances',
			title: 'Drafting a Municipal Safe-Passing Ordinance',
			summary: 'Model statutory language and enforcement benchmarks for 3-foot passing buffers.'
		}
	]
};

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;

/**
 * @param {import('node:test').TestContext} t
 */
async function getSharedBrowserOrSkip(t) {
	if (sharedBrowser) return sharedBrowser;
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
		sharedBrowser = await chromium.launch({ headless: true, args: launchArgs });
		return sharedBrowser;
	} catch {
		/** @type {string[]} */
		const candidates = [];
		const cacheDirs = [
			process.env.PLAYWRIGHT_BROWSERS_PATH,
			join(homedir(), '.cache/ms-playwright')
		];
		for (const baseDir of cacheDirs) {
			if (!baseDir || !existsSync(baseDir)) continue;
			for (const entry of readdirSync(baseDir).sort().reverse()) {
				if (entry.startsWith('chromium_headless_shell-')) {
					candidates.push(
						join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					candidates.push(join(baseDir, entry, 'chrome-linux64/chrome'));
					candidates.push(join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		}
		candidates.push(
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		);
		const executablePath = candidates.find((candidate) => existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for Playwright test');
			return null;
		}
		sharedBrowser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		return sharedBrowser;
	}
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'learn-sticky-targets-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/learn');
				},
				get data() {
					return globalThis.__PAGE_DATA || {};
				},
				state: {},
				error: null
			};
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
			export function enhance(formElement, submit = () => {}) {
				async function handleSubmit(event) {
					event.preventDefault();
					const actionAttr =
						event.submitter?.getAttribute('formaction') ||
						formElement.getAttribute('action') ||
						window.location.href;
					const action = new URL(actionAttr, window.location.href);
					const formData = new FormData(formElement);
					const controller = new AbortController();
					let cancelled = false;
					const cancel = () => {
						cancelled = true;
					};
					const callback = await submit({
						action,
						cancel,
						controller,
						formData,
						formElement,
						submitter: event.submitter ?? null
					});
					if (cancelled) return;

					const payload = Object.fromEntries(formData.entries());
					const actionName = action.search || action.pathname;
					globalThis.__LEARN_POST_LOG = globalThis.__LEARN_POST_LOG || [];
					globalThis.__LEARN_POST_LOG.push({ action: actionName, payload });

					const result =
						typeof globalThis.__LEARN_MOCK_ACTION === 'function'
							? await globalThis.__LEARN_MOCK_ACTION(actionName, payload)
							: { type: 'success', status: 200, data: { success: true } };
					const update = async () => {
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
					};
					if (typeof callback === 'function') {
						await callback({ result, update, formElement, formData, action });
					} else {
						await update();
					}
				}
				formElement.addEventListener('submit', handleSubmit);
				return {
					destroy() {
						formElement.removeEventListener('submit', handleSubmit);
					}
				};
			}
		`,
		'virtual:learn-sticky-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			import LearnIndexPage from '/src/routes/learn/+page.svelte';
			import LearnCategoryPage from '/src/routes/learn/category/[slug]/+page.svelte';
			import LearnArticlePage from '/src/routes/learn/[slug]/+page.svelte';
			import LearnNewPage from '/src/routes/learn/new/+page.svelte';
			import LearnEditPage from '/src/routes/learn/[slug]/edit/+page.svelte';

			const ROUTES = {
				'/learn': LearnIndexPage,
				'/learn/category/[slug]': LearnCategoryPage,
				'/learn/ghost-bikes': LearnArticlePage,
				'/learn/new': LearnNewPage,
				'/learn/[slug]/edit': LearnEditPage
			};

			let activeInstance = null;
			globalThis.__LEARN_POST_LOG = [];
			globalThis.__LEARN_MOCK_ACTION = null;

			globalThis.__mountLearnRoute = async ({ routeKey, pathname, data, form = null }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				globalThis.__LEARN_POST_LOG = [];
				globalThis.__LEARN_MOCK_ACTION = null;
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data;

				const RouteComponent = ROUTES[routeKey];
				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-leaf></div>',
					setup(target) {
						const leaf = mount(RouteComponent, { target, props: { data, form } });
						return () => unmount(leaf);
					}
				}));

				const learnSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-slot></div>',
					setup(target) {
						const learn = mount(LearnLayout, { target, props: { children: pageSnippet } });
						return () => unmount(learn);
					}
				}));

				flushSync(() => {
					activeInstance = mount(RootLayout, {
						target: appTarget,
						props: {
							data: {
								user: data?.currentUser ?? null,
								userProfile: null,
								ownedGroups: [],
								claimedCodes: [],
								isMicrosite: false,
								turnstileEnabled: false
							},
							children: learnSnippet
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__LEARN_HARNESS_READY = true;
		`
	};

	const buildResult = await buildVite({
		root: ROOT_DIR,
		cacheDir: clientCacheDir,
		configFile: false,
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': resolve(ROOT_DIR, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'learn-sticky-targets-virtuals',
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
		build: {
			write: false,
			minify: false,
			cssCodeSplit: false,
			rollupOptions: {
				input: 'virtual:learn-sticky-harness',
				output: {
					codeSplitting: false,
					entryFileNames: 'harness.js',
					assetFileNames: 'harness.[ext]'
				}
			}
		}
	});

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

	const appHtml = `<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div id="app"></div>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`;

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
		if (url.pathname === '/api/learn/search') {
			res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
			res.end(
				JSON.stringify({
					query: url.searchParams.get('q') || '',
					articles: LEARN_ARTICLES_FIXTURE.slice(0, 6)
				})
			);
			return;
		}
		if (
			url.pathname.endsWith('.webp') ||
			url.pathname.endsWith('.png') ||
			url.pathname.endsWith('.jpg') ||
			url.pathname.endsWith('.jpeg') ||
			url.pathname.endsWith('.gif')
		) {
			res.writeHead(200, { 'content-type': 'image/svg+xml' });
			res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>');
			return;
		}
		if (url.pathname.startsWith('/api/learn/archive/')) {
			res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
			res.end('Archive preview fixture');
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) =>
		server.listen(0, '127.0.0.1', () => resolveListen(undefined))
	);
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: async () => {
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

test('Learn routes and header-docked assistant preserve Lane Lines square geometry (zero nonzero rounded-* classes) and progressive Show more', () => {
	for (const relPath of [
		'src/routes/learn/+page.svelte',
		'src/routes/learn/[slug]/+page.svelte',
		'src/lib/components/ai/LazyGlobalAssistant.svelte',
		'src/lib/components/ai/GlobalAssistant.svelte'
	]) {
		const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
		assert.equal(
			/\brounded(?!-none\b)(?:-[a-z0-9[\]]+)?\b/.test(source),
			false,
			`${relPath} introduces zero nonzero rounded-* classes`
		);
	}

	for (const relPath of [
		'src/routes/learn/new/+page.svelte',
		'src/routes/learn/[slug]/edit/+page.svelte',
		'src/lib/components/learn/LearnAuthoringForm.svelte',
		'src/lib/components/learn/LearnMediaUploader.svelte'
	]) {
		const source = readFileSync(resolve(ROOT_DIR, relPath), 'utf8');
		assert.equal(
			/\brounded(?:-[a-z0-9[\]]+)?\b/.test(source),
			false,
			`${relPath} introduces zero rounded-* classes`
		);
	}

	const learnIndexSource = readFileSync(resolve(ROOT_DIR, 'src/routes/learn/+page.svelte'), 'utf8');
	assert.match(learnIndexSource, /const pageSize = 12;/);
	assert.match(learnIndexSource, /function showMoreArticles\(\)\s*\{\s*visibleCount \+= pageSize;/);
});

test('/learn splits sticky #library search row from normal-flow topic filters (<30% sticky height on 320x568 and 375x667)', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await context.newPage();
		await page.goto(`${sharedHarness.origin}/learn`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		for (const vp of [
			{ width: 375, height: 667 },
			{ width: 320, height: 568 }
		]) {
			await page.setViewportSize(vp);
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountLearnRoute');
					await fn(payload);
				},
				{ routeKey: '/learn', pathname: '/learn', data: LEARN_INDEX_DATA }
			);

			// 1. Hero link to #library scrolls #library below sticky .app-header with topic filters visible underneath
			await page.locator('a[href="#library"]').click();
			const heroJumpMetrics = await page.evaluate(() => {
				const header = document.querySelector('.app-header');
				const library = document.getElementById('library');
				const topicGroup = document.querySelector('[aria-label="Topic filters"]');
				const subNav = document.querySelector('nav[aria-label="Learn secondary navigation"]');
				if (!header || !library || !topicGroup || !subNav) return null;
				const headerRect = header.getBoundingClientRect();
				const libraryRect = library.getBoundingClientRect();
				const topicRect = topicGroup.getBoundingClientRect();
				const subNavRect = subNav.getBoundingClientRect();
				return {
					insideLibrary: library.contains(topicGroup),
					headerBottom: headerRect.bottom,
					libraryTop: libraryRect.top,
					libraryBottom: libraryRect.bottom,
					topicTop: topicRect.top,
					subNavHeight: subNavRect.height,
					hasCreateLink: Boolean(subNav.querySelector('a[href="/learn/new"]')),
					viewportHeight: window.innerHeight
				};
			});
			assert.ok(heroJumpMetrics);
			assert.equal(heroJumpMetrics.insideLibrary, false, 'topic filters live outside #library');
			assert.equal(heroJumpMetrics.hasCreateLink, true, 'signed-in rail shows Create article');
			assert.ok(
				heroJumpMetrics.subNavHeight <= 68,
				`Expected single-row SecondarySectionNav <= 68px at ${vp.width}x${vp.height}, got ${heroJumpMetrics.subNavHeight}px`
			);
			assert.ok(
				heroJumpMetrics.libraryTop >= heroJumpMetrics.headerBottom - 1,
				`Expected #library top (${heroJumpMetrics.libraryTop}) >= headerBottom (${heroJumpMetrics.headerBottom}) at ${vp.width}x${vp.height}`
			);
			assert.ok(
				heroJumpMetrics.topicTop >= heroJumpMetrics.libraryBottom - 1 &&
					heroJumpMetrics.topicTop < heroJumpMetrics.viewportHeight,
				`Expected topic filters visible directly beneath #library at ${vp.width}x${vp.height}`
			);

			// 2. All 8 topic filter buttons (plus "All topics") are keyboard-focusable with zero adjacent icon links
			const topicControls = await page.evaluate(() => {
				const group = document.querySelector('[aria-label="Topic filters"]');
				const directorySection = document.querySelector(
					'section[aria-labelledby="library-heading"]'
				);
				if (!group || !directorySection) return null;
				const buttons = Array.from(group.querySelectorAll('button'));
				const links = Array.from(group.querySelectorAll('a[href^="/learn/category/"]'));
				const directoryCategoryLinks = Array.from(
					directorySection.querySelectorAll('a[href^="/learn/category/"]')
				);
				for (const el of buttons) {
					if (el instanceof HTMLElement) {
						el.focus({ preventScroll: true });
						if (document.activeElement !== el) {
							return { focusFailed: el.textContent || el.getAttribute('aria-label') || 'unknown' };
						}
					}
				}
				return {
					buttonCount: buttons.length,
					linkCount: links.length,
					directoryCategoryLinkCount: directoryCategoryLinks.length,
					focusFailed: null
				};
			});
			assert.deepEqual(topicControls, {
				buttonCount: 9, // "All topics" + 8 topic filter buttons
				linkCount: 0,
				directoryCategoryLinkCount: 0,
				focusFailed: null
			});

			// 3. Activate a topic filter, verify single contextual collection link, then scroll to y=2600 and check sticky height < 30%
			await page.locator('[aria-label="Topic filters"] button', { hasText: 'Education' }).click();
			const activeCollectionLinks = await page.evaluate(() =>
				Array.from(
					document.querySelectorAll(
						'section[aria-labelledby="library-heading"] a[href^="/learn/category/"]'
					)
				).map((el) => ({
					href: el.getAttribute('href'),
					text: (el.textContent || '').replace(/\s+/g, ' ').trim()
				}))
			);
			assert.deepEqual(activeCollectionLinks, [
				{ href: '/learn/category/education', text: 'Open Education collection' }
			]);
			await page
				.locator('[aria-label="Topic filters"] button', {
					hasText: 'All topics'
				})
				.click();
			await page.locator('button', { hasText: 'Show more articles' }).click();
			await page.locator('[aria-label="Topic filters"] button', { hasText: 'Education' }).click();

			// Reset back to All topics first to test y=2600 scroll on full list, then also verify with active Reset button
			await page.locator('#library button', { hasText: 'Reset' }).click();
			await page.locator('button', { hasText: 'Show more articles' }).click();
			await page.evaluate(() => window.scrollTo(0, 2600));

			const scrollMetrics = await page.evaluate(() => {
				const header = document.querySelector('.app-header');
				const library = document.getElementById('library');
				const topicGroup = document.querySelector('[aria-label="Topic filters"]');
				const topicBand = topicGroup?.parentElement;
				if (!header || !library || !topicGroup || !topicBand) return null;
				const headerRect = header.getBoundingClientRect();
				const libraryRect = library.getBoundingClientRect();
				const topicRect = topicGroup.getBoundingClientRect();
				return {
					scrollY: window.scrollY,
					headerPosition: window.getComputedStyle(header).position,
					libraryPosition: window.getComputedStyle(library).position,
					topicBandPosition: window.getComputedStyle(topicBand).position,
					libraryPinnedBelowHeader: Math.abs(libraryRect.top - headerRect.bottom) <= 1.5,
					combinedStickyBottom: libraryRect.bottom,
					combinedRatio: libraryRect.bottom / window.innerHeight,
					topicTop: topicRect.top
				};
			});
			assert.ok(scrollMetrics);
			assert.equal(scrollMetrics.scrollY, 2600);
			assert.equal(scrollMetrics.headerPosition, 'sticky');
			assert.equal(scrollMetrics.libraryPosition, 'sticky');
			assert.equal(scrollMetrics.topicBandPosition, 'static');
			assert.equal(scrollMetrics.libraryPinnedBelowHeader, true);
			assert.ok(
				scrollMetrics.combinedRatio < 0.3,
				`Expected combined sticky ratio < 0.30 at ${vp.width}x${vp.height}, got ${scrollMetrics.combinedRatio.toFixed(3)} (${scrollMetrics.combinedStickyBottom}px)`
			);
			assert.ok(
				scrollMetrics.topicTop < 0,
				`Expected normal-flow topic filters to scroll above viewport top at y=2600 (top=${scrollMetrics.topicTop})`
			);

			await page.evaluate(() => window.scrollTo(0, 3000));
			const topicBottomAt3000 = await page.evaluate(() => {
				const topicGroup = document.querySelector('[aria-label="Topic filters"]');
				return topicGroup ? topicGroup.getBoundingClientRect().bottom : 0;
			});
			assert.ok(
				topicBottomAt3000 < 0,
				`Expected normal-flow topic filters completely scrolled offscreen by y=3000 (bottom=${topicBottomAt3000})`
			);
		}

		// Verify signed-out visits hide Create article and Edit article buttons in SecondarySectionNav
		await page.setViewportSize({ width: 375, height: 667 });
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn',
				pathname: '/learn',
				data: { ...LEARN_INDEX_DATA, currentUser: null }
			}
		);
		const guestHubNavText = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Learn secondary navigation"]');
			return (nav?.textContent || '').replace(/\s+/g, ' ').trim();
		});
		assert.doesNotMatch(guestHubNavText, /Create article|Edit article/i);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn/ghost-bikes',
				pathname: '/learn/ghost-bikes',
				data: { ...GHOST_BIKES_DATA, currentUser: null, canEdit: false }
			}
		);
		const guestArticleNavText = await page.evaluate(() => {
			const nav = document.querySelector('nav[aria-label="Learn secondary navigation"]');
			return (nav?.textContent || '').replace(/\s+/g, ' ').trim();
		});
		assert.doesNotMatch(guestArticleNavText, /Create article|Edit article/i);

		// 4. With active filter + Reset button and simulated 300px virtual keyboard on 375x667 (375x367 visible viewport),
		//    matching article cards remain visible below #library.
		await page.setViewportSize({ width: 375, height: 367 });
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn', pathname: '/learn', data: LEARN_INDEX_DATA }
		);
		await page.locator('[aria-label="Topic filters"] button', { hasText: 'Education' }).click();
		await page.evaluate(() => {
			const cardsSection = document.querySelector('section[aria-labelledby="library-heading"]');
			if (cardsSection) {
				const rect = cardsSection.getBoundingClientRect();
				window.scrollBy(0, rect.top + 120);
			}
		});
		const keyboardMetrics = await page.evaluate(() => {
			const library = document.getElementById('library');
			const resetBtn = library?.querySelector('button');
			const firstVisibleCard = Array.from(
				document.querySelectorAll('section[aria-labelledby="library-heading"] a[href^="/learn/"]')
			).find((card) => {
				const r = card.getBoundingClientRect();
				return (
					r.bottom > (library?.getBoundingClientRect().bottom ?? 0) && r.top < window.innerHeight
				);
			});
			if (!library || !resetBtn) return null;
			const libRect = library.getBoundingClientRect();
			return {
				libraryBottom: libRect.bottom,
				remainingSpaceBelowSticky: window.innerHeight - libRect.bottom,
				hasResetButton: (resetBtn.textContent || '').trim() === 'Reset',
				hasVisibleCard: Boolean(firstVisibleCard)
			};
		});
		assert.ok(keyboardMetrics);
		assert.equal(keyboardMetrics.hasResetButton, true);
		assert.ok(
			keyboardMetrics.remainingSpaceBelowSticky >= 180,
			`Expected >=180px visible space below #library with 300px keyboard on 375x667, got ${keyboardMetrics.remainingSpaceBelowSticky}px`
		);
		assert.equal(keyboardMetrics.hasVisibleCard, true);
	} finally {
		await context.close();
	}
});

test('Header-docked assistant trigger, topic filters, mobile TOC links, and View category measure >= 44px under pointer: coarse across 320px-390px and stay compact on desktop', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	// Coarse pointer context (mobile touch)
	const coarseContext = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await coarseContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);

		for (const width of [320, 375, 390]) {
			await page.setViewportSize({ width, height: 667 });

			// Check header-docked assistant trigger & topic filter controls on /learn
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountLearnRoute');
					await fn(payload);
				},
				{ routeKey: '/learn', pathname: '/learn', data: LEARN_INDEX_DATA }
			);

			const learnIndexHeights = await page.evaluate(() => {
				const legacyNavigator = document.querySelector(
					'section[aria-labelledby="learn-navigator-title"]'
				);
				const headerAssistantButtons = Array.from(
					document.querySelectorAll('.app-header .assistant-lane-root button')
				);
				const topicControls = Array.from(
					document.querySelectorAll('[aria-label="Topic filters"] :is(button, a)')
				);
				return {
					hasLegacyNavigator: Boolean(legacyNavigator),
					items: [...headerAssistantButtons, ...topicControls].map((el) => ({
						label: (el.textContent || el.getAttribute('aria-label') || '').trim(),
						height: el.getBoundingClientRect().height
					}))
				};
			});
			assert.equal(learnIndexHeights.hasLegacyNavigator, false);
			assert.equal(learnIndexHeights.items.length, 10);
			for (const item of learnIndexHeights.items) {
				assert.ok(
					item.height >= 44 - 0.05,
					`Expected "${item.label}" on /learn at ${width}px (pointer: coarse) to be >= 44px, got ${item.height}px`
				);
			}

			// Check header-docked assistant trigger, #learn-toc-mobile-list links, and View category on /learn/ghost-bikes
			await page.evaluate(
				async (payload) => {
					const fn = Reflect.get(globalThis, '__mountLearnRoute');
					await fn(payload);
				},
				{ routeKey: '/learn/ghost-bikes', pathname: '/learn/ghost-bikes', data: GHOST_BIKES_DATA }
			);

			// Open mobile TOC accordion so links are visible and measurable
			await page.evaluate(() => {
				const mobileToc = document.querySelector('details.xl\\:hidden');
				if (mobileToc) mobileToc.setAttribute('open', '');
			});

			const articleControlHeights = await page.evaluate(() => {
				const legacyAssistant = document.querySelector(
					'section[aria-labelledby="article-assistant-title"]'
				);
				const headerAssistantButtons = Array.from(
					document.querySelectorAll('.app-header .assistant-lane-root button')
				);
				const mobileTocLinks = Array.from(document.querySelectorAll('#learn-toc-mobile-list a'));
				const viewCategoryLink = Array.from(
					document.querySelectorAll('section[aria-labelledby="related-heading"] a')
				).find((el) => (el.textContent || '').includes('View category'));
				const targets = [
					...headerAssistantButtons,
					...mobileTocLinks,
					...(viewCategoryLink ? [viewCategoryLink] : [])
				];
				return {
					hasLegacyAssistant: Boolean(legacyAssistant),
					items: targets.map((el) => ({
						label: (el.textContent || el.getAttribute('aria-label') || '').trim(),
						height: el.getBoundingClientRect().height
					}))
				};
			});
			assert.equal(articleControlHeights.hasLegacyAssistant, false);
			assert.equal(
				articleControlHeights.items.length,
				5,
				'measured header assistant trigger, TOC links, and View category'
			);
			for (const item of articleControlHeights.items) {
				assert.ok(
					item.height >= 44 - 0.05,
					`Expected "${item.label}" on /learn/ghost-bikes at ${width}px (pointer: coarse) to be >= 44px, got ${item.height}px`
				);
			}
		}
	} finally {
		await coarseContext.close();
	}

	// Fine pointer context (desktop mouse) preserves compact sizing (< 44px on View category & header assistant trigger)
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});

	try {
		await fineContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await fineContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/ghost-bikes`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/ghost-bikes', pathname: '/learn/ghost-bikes', data: GHOST_BIKES_DATA }
		);

		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), false);
		const desktopHeights = await page.evaluate(() => {
			const link = Array.from(
				document.querySelectorAll('section[aria-labelledby="related-heading"] a')
			).find((el) => (el.textContent || '').includes('View category'));
			const assistantBtn = document.querySelector('.app-header .assistant-lane-root button');
			return {
				viewCategory: link ? link.getBoundingClientRect().height : 0,
				assistantTrigger: assistantBtn ? assistantBtn.getBoundingClientRect().height : 0
			};
		});
		assert.ok(
			desktopHeights.viewCategory > 20 && desktopHeights.viewCategory < 44,
			`Expected View category to stay compact (< 44px) on fine pointer, got ${desktopHeights.viewCategory}px`
		);
		assert.ok(
			desktopHeights.assistantTrigger > 20 && desktopHeights.assistantTrigger < 44,
			`Expected header assistant trigger to stay compact (< 44px) on fine pointer, got ${desktopHeights.assistantTrigger}px`
		);
	} finally {
		await fineContext.close();
	}
});

test('/learn/new and /learn/[slug]/edit bound archive grids, collapse media by default, size coarse-pointer controls >= 44px, and pin #learn-authoring-action-bar across 320x568 and 375x667', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const archiveAssets = listWikiArchiveEditorAssets();
	assert.equal(archiveAssets.length, 44, 'Expected 44 docs/3ftwiki archive assets');
	assert.ok(
		archiveAssets.some(
			(asset) =>
				asset.fileName ===
				'item_26_-_approval_of_the_city_of_sacramento_complete_streets_policy_pdf-930_kb.pdf'
		),
		'Expected 83-char Sacramento Complete Streets PDF in archiveAssets'
	);

	const editorCategories = EIGHT_TOPICS.map(([name, slug]) => ({ name, slug }));
	const editorSubcategories = [
		{ slug: 'municipal-ordinances', name: 'Municipal Ordinances', category_slug: 'advocacy-policy' }
	];

	const learnNewData = {
		currentUser: { id: 'user-1', email: 'editor@3fp.org' },
		categories: editorCategories,
		subcategories: editorSubcategories,
		recentAssets: [],
		learnMediaAvailable: true,
		archiveAssets,
		initialValues: {
			title: '',
			slug: '',
			summary: '',
			bodyMarkdown: '',
			editorMode: 'wysiwyg',
			categoryName: 'Advocacy & Policy',
			subcategorySlug: '',
			coverImageUrl: '',
			coverImageAlt: '',
			linkedAssetIds: '[]'
		}
	};

	const learnEditData = {
		currentUser: { id: 'user-1', email: 'editor@3fp.org' },
		categories: editorCategories,
		subcategories: editorSubcategories,
		recentAssets: [],
		articleAssets: [],
		learnMediaAvailable: false,
		archiveAssets,
		article: {
			id: 'article-ghost-bikes',
			slug: 'ghost-bikes',
			title: 'Ghost Bikes & Roadside Memorial Stewardship',
			category_slug: 'advocacy-policy',
			category_name: 'Advocacy & Policy'
		},
		initialValues: {
			title: 'Ghost Bikes & Roadside Memorial Stewardship',
			slug: 'ghost-bikes',
			summary:
				'How cycling communities honor fallen riders, coordinate with families, and advocate for corridor safety.',
			bodyMarkdown:
				'## Family-First Coordination\n\nEvery roadside memorial starts with listening.',
			editorMode: 'wysiwyg',
			categoryName: 'Advocacy & Policy',
			subcategorySlug: 'municipal-ordinances',
			coverImageUrl: SVG_COVER,
			coverImageAlt: 'Ghost bike memorial illustration',
			linkedAssetIds: '[]'
		}
	};

	const coarseContext = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await coarseContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);

		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);

		for (const vp of [
			{ width: 320, height: 568 },
			{ width: 375, height: 667 }
		]) {
			await page.setViewportSize(vp);

			for (const scenario of [
				{
					routeKey: '/learn/new',
					pathname: '/learn/new',
					data: learnNewData,
					form: null,
					expectedMediaOpen: false,
					expectedUploadVisible: true,
					expectedCancelHref: '/learn'
				},
				{
					routeKey: '/learn/[slug]/edit',
					pathname: '/learn/ghost-bikes/edit',
					data: learnEditData,
					form: { error: 'Please resolve draft validation issues before saving.' },
					expectedMediaOpen: false,
					expectedUploadVisible: false,
					expectedCancelHref: '/learn/ghost-bikes'
				}
			]) {
				await page.evaluate(
					async (payload) => {
						const fn = Reflect.get(globalThis, '__mountLearnRoute');
						await fn(payload);
					},
					{
						routeKey: scenario.routeKey,
						pathname: scenario.pathname,
						data: scenario.data,
						form: scenario.form
					}
				);

				// Wait for ToastUI editor hydration so submit button transitions out of "Preparing editor…"
				await page.waitForFunction(
					() => {
						const submit = /** @type {HTMLButtonElement | null} */ (
							document.querySelector('#learn-authoring-action-bar button[type="submit"]')
						);
						return Boolean(submit && !submit.disabled);
					},
					null,
					{ timeout: 20_000 }
				);

				// 1. Verify initial collapsed media disclosure, zero horizontal overflow, and bottom-pinned #learn-authoring-action-bar
				const initialMetrics = await page.evaluate(() => {
					const header = document.querySelector('.app-header');
					const actionBar = document.getElementById('learn-authoring-action-bar');
					const detailsEls = Array.from(document.querySelectorAll('form details'));
					const mediaDetails =
						detailsEls.find((el) =>
							(el.querySelector('summary')?.textContent || '').match(
								/Photos, files, and attachments|Archive files & attachments/i
							)
						) ?? null;
					const mediaSummary = mediaDetails?.querySelector('summary') ?? null;
					const helperCopy = actionBar?.querySelector('p') ?? null;
					const submitBtn = actionBar?.querySelector('button[type="submit"]') ?? null;
					const cancelLink = actionBar?.querySelector('a') ?? null;
					const formAlert = document.querySelector('form > [role="alert"]');
					if (
						!header ||
						!actionBar ||
						!mediaDetails ||
						!mediaSummary ||
						!submitBtn ||
						!cancelLink
					) {
						return null;
					}
					const actionStyle = window.getComputedStyle(actionBar);
					const headerStyle = window.getComputedStyle(header);
					const actionRect = actionBar.getBoundingClientRect();
					const submitRect = submitBtn.getBoundingClientRect();
					const cancelRect = cancelLink.getBoundingClientRect();
					const summaryRect = mediaSummary.getBoundingClientRect();

					// Check rounded classes inside authoring form
					const formEl = document.querySelector('form');
					const roundedNodes = formEl
						? Array.from(formEl.querySelectorAll('*'))
								.filter((el) => !el.closest('.toastui-editor-defaultUI'))
								.filter((el) => /\brounded(?:-[a-z0-9[\]]+)?\b/.test(String(el.className || '')))
								.map((el) => `${el.tagName.toLowerCase()}.${String(el.className)}`)
						: [];

					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						viewportHeight: window.innerHeight,
						mediaOpen: /** @type {HTMLDetailsElement} */ (mediaDetails).open,
						mediaSummaryText: (mediaSummary.textContent || '').replace(/\s+/g, ' ').trim(),
						mediaSummaryHeight: summaryRect.height,
						mediaSummaryWidth: summaryRect.width,
						actionPosition: actionStyle.position,
						actionZIndex: Number(actionStyle.zIndex),
						headerZIndex: Number(headerStyle.zIndex),
						actionBorderRadius: actionStyle.borderRadius,
						actionBottomDelta: Math.abs(actionRect.bottom - window.innerHeight),
						actionHeight: actionRect.height,
						helperDisplay: helperCopy ? window.getComputedStyle(helperCopy).display : null,
						submitHeight: submitRect.height,
						submitWidth: submitRect.width,
						cancelHeight: cancelRect.height,
						cancelWidth: cancelRect.width,
						cancelHref: cancelLink.getAttribute('href'),
						alertPrecedesActionBar: formAlert
							? Boolean(
									formAlert.compareDocumentPosition(actionBar) & Node.DOCUMENT_POSITION_FOLLOWING
								)
							: null,
						roundedNodes
					};
				});

				assert.ok(initialMetrics, `Expected authoring form metrics on ${scenario.pathname}`);
				assert.ok(
					initialMetrics.docScrollWidth <= initialMetrics.viewportWidth,
					`Expected zero horizontal overflow on ${scenario.pathname} at ${vp.width}x${vp.height}, got scrollWidth=${initialMetrics.docScrollWidth}`
				);
				assert.equal(initialMetrics.mediaOpen, scenario.expectedMediaOpen);
				assert.match(initialMetrics.mediaSummaryText, /\(44 files\)/);
				assert.ok(
					initialMetrics.mediaSummaryHeight >= 44 - 0.05 &&
						initialMetrics.mediaSummaryWidth >= 44 - 0.05
				);
				assert.equal(initialMetrics.actionPosition, 'sticky');
				assert.equal(initialMetrics.actionZIndex, 20);
				assert.ok(initialMetrics.actionZIndex < initialMetrics.headerZIndex);
				assert.equal(initialMetrics.actionBorderRadius, '0px');
				assert.ok(
					initialMetrics.actionBottomDelta <= 1.5,
					`Expected #learn-authoring-action-bar pinned to bottom on ${scenario.pathname} at ${vp.width}x${vp.height}, delta=${initialMetrics.actionBottomDelta}`
				);
				assert.equal(initialMetrics.helperDisplay, 'none');
				assert.ok(
					initialMetrics.submitHeight >= 44 - 0.05 && initialMetrics.submitWidth >= 44 - 0.05,
					`Expected submit button >= 44x44px, got ${initialMetrics.submitWidth}x${initialMetrics.submitHeight}`
				);
				assert.ok(
					initialMetrics.cancelHeight >= 44 - 0.05 && initialMetrics.cancelWidth >= 44 - 0.05,
					`Expected Cancel link >= 44x44px, got ${initialMetrics.cancelWidth}x${initialMetrics.cancelHeight}`
				);
				assert.equal(initialMetrics.cancelHref, scenario.expectedCancelHref);
				assert.deepEqual(initialMetrics.roundedNodes, []);
				if (scenario.form?.error) {
					assert.equal(
						initialMetrics.alertPrecedesActionBar,
						true,
						'Expected form error alert to precede #learn-authoring-action-bar in DOM'
					);
					const bottomClearance = await page.evaluate(() => {
						window.scrollTo(0, document.documentElement.scrollHeight);
						const formAlert = document.querySelector('form > [role="alert"]');
						const actionBar = document.getElementById('learn-authoring-action-bar');
						if (!formAlert || !actionBar) return false;
						const alertBottom = formAlert.getBoundingClientRect().bottom;
						const actionTop = actionBar.getBoundingClientRect().top;
						window.scrollTo(0, 0);
						return alertBottom <= actionTop + 1;
					});
					assert.equal(
						bottomClearance,
						true,
						'Expected form error alert to render visibly above #learn-authoring-action-bar without overlap'
					);
				}

				if (process.env.LEARN_AUTHORING_SCREENSHOT_DIR && vp.width === 375) {
					await page.evaluate(() => window.scrollTo(0, 0));
					const slug = scenario.routeKey === '/learn/new' ? 'learn-new' : 'learn-edit';
					await page.screenshot({
						path: resolve(
							process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
							`${slug}-collapsed-sticky-${vp.width}x${vp.height}.png`
						)
					});
				}

				// 2. Expand media <details> disclosure and verify 12 paged cards, h-28 mobile preview frames, 44px touch targets, and zero overflow
				await page
					.locator('form details summary', {
						hasText: /Photos, files, and attachments|Archive files & attachments/i
					})
					.click();

				if (
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR &&
					vp.width === 375 &&
					scenario.routeKey === '/learn/new'
				) {
					await page
						.locator('form details summary', { hasText: /Photos, files, and attachments/i })
						.scrollIntoViewIfNeeded();
					await page.screenshot({
						path: resolve(
							process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
							`learn-new-media-expanded-${vp.width}x${vp.height}.png`
						)
					});
				}

				const expandedMetrics = await page.evaluate(() => {
					const detailsEls = Array.from(document.querySelectorAll('form details'));
					const mediaDetails =
						detailsEls.find((el) =>
							(el.querySelector('summary')?.textContent || '').match(
								/Photos, files, and attachments|Archive files & attachments/i
							)
						) ?? null;
					const uploader = mediaDetails?.querySelector('section') ?? null;
					const actionBar = document.getElementById('learn-authoring-action-bar');
					if (!mediaDetails || !uploader || !actionBar) return null;

					const cardFrames = Array.from(uploader.querySelectorAll('.grid > div > div:first-child'));
					const controls = Array.from(
						uploader.querySelectorAll(
							'label[for], input[type="search"], input[type="text"]:not(:disabled), button, a[href]'
						)
					).filter((el) => {
						if (el.tagName === 'LABEL') {
							const forId = el.getAttribute('for') || '';
							if (forId.startsWith('card-alt-input-')) return false;
						}
						const style = window.getComputedStyle(el);
						return style.display !== 'none' && style.visibility !== 'hidden';
					});
					const decorativeLabels = Array.from(uploader.querySelectorAll('label')).filter((el) =>
						Boolean(el.querySelector('input[type="checkbox"]'))
					);

					const uploaderStyle = window.getComputedStyle(uploader);
					const repeatedHeading = Array.from(uploader.querySelectorAll('p')).some((el) =>
						/^(Photos, files, and attachments|Archive files & attachments)$/i.test(
							(el.textContent || '').trim()
						)
					);
					const allTargets = [...controls, ...decorativeLabels];
					return {
						mediaOpen: /** @type {HTMLDetailsElement} */ (mediaDetails).open,
						uploaderBorderTopWidth: uploaderStyle.borderTopWidth,
						repeatedHeading,
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						actionBottomDelta: Math.abs(
							actionBar.getBoundingClientRect().bottom - window.innerHeight
						),
						cardCount: cardFrames.length,
						frameHeights: cardFrames.map((el) => Math.round(el.getBoundingClientRect().height)),
						hasUploadTrigger: Boolean(uploader.querySelector('input[type="file"]')),
						undersized: allTargets
							.map((el) => {
								const rect = el.getBoundingClientRect();
								return {
									label: (
										el.textContent ||
										el.getAttribute('aria-label') ||
										el.getAttribute('placeholder') ||
										el.tagName
									)
										.replace(/\s+/g, ' ')
										.trim()
										.slice(0, 60),
									width: rect.width,
									height: rect.height
								};
							})
							.filter((item) => item.height < 44 - 0.05 || item.width < 44 - 0.05)
					};
				});

				assert.ok(expandedMetrics);
				assert.equal(expandedMetrics.mediaOpen, true);
				assert.equal(
					expandedMetrics.uploaderBorderTopWidth,
					'0px',
					'Expected embedded LearnMediaUploader to render without a nested border'
				);
				assert.equal(
					expandedMetrics.repeatedHeading,
					false,
					'Expected embedded LearnMediaUploader to omit repeated media heading'
				);
				assert.equal(expandedMetrics.hasUploadTrigger, scenario.expectedUploadVisible);
				assert.equal(expandedMetrics.cardCount, 12);
				assert.ok(
					expandedMetrics.frameHeights.every((h) => Math.abs(h - 112) <= 2),
					`Expected h-28 (112px) card preview frames on mobile, got ${JSON.stringify(expandedMetrics.frameHeights)}`
				);
				assert.ok(
					expandedMetrics.docScrollWidth <= expandedMetrics.viewportWidth,
					`Expected zero horizontal overflow with expanded archive cards on ${scenario.pathname} at ${vp.width}x${vp.height}, got scrollWidth=${expandedMetrics.docScrollWidth}`
				);
				assert.ok(
					expandedMetrics.actionBottomDelta <= 1.5,
					`Expected #learn-authoring-action-bar to stay pinned while media is expanded, delta=${expandedMetrics.actionBottomDelta}`
				);
				assert.deepEqual(
					expandedMetrics.undersized,
					[],
					`Expected all LearnMediaUploader controls >= 44x44px on ${scenario.pathname} at ${vp.width}x${vp.height}: ${JSON.stringify(expandedMetrics.undersized)}`
				);

				// 3. Filter to Images to verify compact image cards (no embedded alt-text forms) & image preview dialog
				await page.locator('form details section button', { hasText: 'Images' }).first().click();

				const imageFilterMetrics = await page.evaluate(() => {
					const detailsEls = Array.from(document.querySelectorAll('form details'));
					const mediaDetails =
						detailsEls.find((el) =>
							(el.querySelector('summary')?.textContent || '').match(
								/Photos, files, and attachments|Archive files & attachments/i
							)
						) ?? null;
					const uploader = mediaDetails?.querySelector('section') ?? null;
					if (!uploader) return null;
					const altInputs = Array.from(uploader.querySelectorAll('input[id^="card-alt-input-"]'));
					const draftBtns = Array.from(uploader.querySelectorAll('button')).filter((btn) =>
						(btn.textContent || '').includes('Draft with AI')
					);
					const checkboxes = Array.from(uploader.querySelectorAll('input[type="checkbox"]'));
					const cardButtons = Array.from(uploader.querySelectorAll('.grid button'));
					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						altInputCount: altInputs.length,
						draftBtnCount: draftBtns.length,
						checkboxCount: checkboxes.length,
						undersized: cardButtons
							.map((el) => {
								const rect = el.getBoundingClientRect();
								return {
									label: (el.textContent || el.getAttribute('id') || '')
										.replace(/\s+/g, ' ')
										.trim(),
									width: rect.width,
									height: rect.height
								};
							})
							.filter((item) => item.height < 44 - 0.05 || item.width < 44 - 0.05)
					};
				});
				assert.ok(imageFilterMetrics);
				assert.equal(imageFilterMetrics.altInputCount, 0);
				assert.equal(imageFilterMetrics.draftBtnCount, 0);
				assert.equal(imageFilterMetrics.checkboxCount, 0);
				assert.ok(imageFilterMetrics.docScrollWidth <= imageFilterMetrics.viewportWidth);
				assert.deepEqual(imageFilterMetrics.undersized, []);

				// Open image preview dialog and verify dialog controls (including Insert & Draft with AI) >= 44x44px and dialog width fits viewport
				await page
					.getByRole('button', { name: /^Preview\s*,/i })
					.first()
					.click();
				await page.waitForSelector('dialog[open]');

				const imageDialogMetrics = await page.evaluate(() => {
					const dialog = /** @type {HTMLDialogElement | null} */ (
						document.querySelector('dialog[open]')
					);
					if (!dialog) return null;
					const rect = dialog.getBoundingClientRect();
					const controls = [
						...Array.from(dialog.querySelectorAll('button, a[href], input[type="text"]')),
						...Array.from(dialog.querySelectorAll('label')).filter((el) =>
							Boolean(el.querySelector('input[type="checkbox"]'))
						)
					];
					const hasInsertBtn = Array.from(dialog.querySelectorAll('button')).some((btn) =>
						(btn.textContent || '').trim().startsWith('Insert')
					);
					const hasDraftBtn = Array.from(dialog.querySelectorAll('button')).some((btn) =>
						(btn.textContent || '').trim().startsWith('Draft with AI')
					);
					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						dialogWidth: rect.width,
						dialogRight: rect.right,
						dialogLeft: rect.left,
						hasInsertBtn,
						hasDraftBtn,
						undersized: controls
							.map((el) => {
								const r = el.getBoundingClientRect();
								return {
									label: (
										el.textContent ||
										el.getAttribute('aria-label') ||
										el.getAttribute('id') ||
										''
									)
										.replace(/\s+/g, ' ')
										.trim(),
									width: r.width,
									height: r.height
								};
							})
							.filter((item) => item.height < 44 - 0.05 || item.width < 44 - 0.05)
					};
				});
				assert.ok(imageDialogMetrics);
				assert.equal(imageDialogMetrics.hasInsertBtn, true);
				assert.equal(imageDialogMetrics.hasDraftBtn, true);
				assert.ok(imageDialogMetrics.docScrollWidth <= imageDialogMetrics.viewportWidth);
				assert.ok(
					imageDialogMetrics.dialogWidth <= imageDialogMetrics.viewportWidth - 28 &&
						imageDialogMetrics.dialogLeft >= 0 &&
						imageDialogMetrics.dialogRight <= imageDialogMetrics.viewportWidth,
					`Expected image preview dialog within ${vp.width}px viewport, got width=${imageDialogMetrics.dialogWidth}`
				);
				assert.deepEqual(imageDialogMetrics.undersized, []);
				await page.getByRole('button', { name: 'Close media preview' }).click();

				// 4. Search for the 83-character Sacramento Complete Streets PDF, verify card + preview dialog wrap cleanly without overflow
				await page.locator('form details section button', { hasText: 'All files' }).first().click();
				await page
					.getByPlaceholder('Search files, alt text, types, or paths')
					.fill('item_26_-_approval_of_the_city_of_sacramento');

				if (
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR &&
					vp.width === 375 &&
					scenario.routeKey === '/learn/new'
				) {
					await page
						.getByPlaceholder('Search files, alt text, types, or paths')
						.scrollIntoViewIfNeeded();
					await page.screenshot({
						path: resolve(
							process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
							`learn-new-media-expanded-${vp.width}x${vp.height}.png`
						)
					});
				}

				await page
					.getByRole('button', {
						name: /Preview\s*,\s*item_26_-_approval_of_the_city_of_sacramento_complete_streets_policy_pdf-930_kb\.pdf/i
					})
					.click();
				await page.waitForSelector('dialog[open]');

				const pdfDialogMetrics = await page.evaluate(() => {
					const dialog = /** @type {HTMLDialogElement | null} */ (
						document.querySelector('dialog[open]')
					);
					if (!dialog) return null;
					const rect = dialog.getBoundingClientRect();
					return {
						docScrollWidth: document.documentElement.scrollWidth,
						viewportWidth: window.innerWidth,
						dialogWidth: rect.width,
						dialogScrollWidth: dialog.scrollWidth,
						borderRadius: window.getComputedStyle(dialog).borderRadius
					};
				});
				assert.ok(pdfDialogMetrics);
				assert.equal(pdfDialogMetrics.borderRadius, '0px');
				assert.ok(
					pdfDialogMetrics.docScrollWidth <= pdfDialogMetrics.viewportWidth,
					`Expected zero document overflow with 83-char Sacramento PDF preview open at ${vp.width}x${vp.height}, got ${pdfDialogMetrics.docScrollWidth}`
				);
				assert.ok(
					pdfDialogMetrics.dialogWidth <= pdfDialogMetrics.viewportWidth - 28 &&
						pdfDialogMetrics.dialogScrollWidth <= Math.ceil(pdfDialogMetrics.dialogWidth) + 1,
					`Expected 83-char PDF preview dialog (${pdfDialogMetrics.dialogWidth}px, scrollWidth=${pdfDialogMetrics.dialogScrollWidth}px) bounded within ${vp.width}px viewport`
				);
				if (
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR &&
					vp.width === 375 &&
					scenario.routeKey === '/learn/new'
				) {
					await page.screenshot({
						path: resolve(
							process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
							`learn-new-pdf-preview-dialog-${vp.width}x${vp.height}.png`
						)
					});
				}
				await page.getByRole('button', { name: 'Close media preview' }).click();
			}
		}

		// Verify extraUploadedAssets.length > 0 opens media <details> automatically
		await page.setViewportSize({ width: 375, height: 667 });
		await page.route('**/api/learn/assets', async (route) => {
			if (route.request().method() === 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						files: [
							{
								id: 'uploaded-asset-1',
								url: SVG_COVER,
								fileName: 'fresh_corridor_diagram_with_unbroken_long_identifier_2026_v2.png',
								mimeType: 'image/png',
								altText: 'Protected bike lane buffer diagram'
							}
						],
						aiAltSummary: { generated: 1, unavailable: 0 }
					})
				});
				return;
			}
			await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
		});

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: learnNewData }
		);

		await page
			.locator('input[type="file"]')
			.last()
			.setInputFiles({
				name: 'fresh.png',
				mimeType: 'image/png',
				buffer: Buffer.from('fake-png')
			});

		await page.waitForFunction(() => {
			const detailsEls = Array.from(document.querySelectorAll('form details'));
			const mediaDetails = detailsEls.find((el) =>
				(el.querySelector('summary')?.textContent || '').includes('Photos, files, and attachments')
			);
			return Boolean(mediaDetails && /** @type {HTMLDetailsElement} */ (mediaDetails).open);
		});

		const postUploadOverflow = await page.evaluate(() => ({
			docScrollWidth: document.documentElement.scrollWidth,
			viewportWidth: window.innerWidth
		}));
		assert.ok(postUploadOverflow.docScrollWidth <= postUploadOverflow.viewportWidth);
	} finally {
		await coarseContext.close();
	}

	// Verify desktop fine-pointer preserves sm:h-44 preview frames, visible helper copy, and compact controls
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});
	try {
		await fineContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await fineContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: learnNewData }
		);
		await page
			.locator('form details summary', { hasText: /Photos, files, and attachments/i })
			.click();
		await page.locator('form details section button', { hasText: 'Images' }).first().click();

		await page
			.getByRole('button', { name: /^Preview\s*,/i })
			.first()
			.click();
		await page.waitForSelector('dialog[open]');

		const desktopAuthoring = await page.evaluate(() => {
			const actionBar = document.getElementById('learn-authoring-action-bar');
			const helperCopy = actionBar?.querySelector('p') ?? null;
			const detailsEls = Array.from(document.querySelectorAll('form details'));
			const mediaDetails =
				detailsEls.find((el) =>
					(el.querySelector('summary')?.textContent || '').includes(
						'Photos, files, and attachments'
					)
				) ?? null;
			const firstFrame = mediaDetails?.querySelector('.grid > div > div:first-child') ?? null;
			const dialog = document.querySelector('dialog[open]');
			const draftBtn = Array.from(dialog?.querySelectorAll('button') ?? []).find((btn) =>
				(btn.textContent || '').includes('Draft with AI')
			);
			return {
				helperDisplay: helperCopy ? window.getComputedStyle(helperCopy).display : null,
				frameHeight: firstFrame ? Math.round(firstFrame.getBoundingClientRect().height) : 0,
				draftBtnHeight: draftBtn ? draftBtn.getBoundingClientRect().height : 0
			};
		});
		assert.equal(desktopAuthoring.helperDisplay, 'block');
		assert.ok(
			Math.abs(desktopAuthoring.frameHeight - 176) <= 2,
			`Expected sm:h-44 (176px) preview frame on desktop, got ${desktopAuthoring.frameHeight}px`
		);
		assert.ok(
			desktopAuthoring.draftBtnHeight > 20 && desktopAuthoring.draftBtnHeight < 44,
			`Expected Draft with AI button to stay compact (< 44px) on fine pointer, got ${desktopAuthoring.draftBtnHeight}px`
		);
		await page.getByRole('button', { name: 'Close media preview' }).click();

		// Clicking Insert on an image without alt text opens the preview dialog and focuses dialog-alt-input-*
		const missingAltData = {
			...learnNewData,
			initialValues: {
				...learnNewData.initialValues,
				bodyMarkdown:
					'Protected bike lane guidance.\n\n![corridor-photo.jpg](https://3fp.org/files/corridor-photo.jpg)'
			},
			archiveAssets: [
				{
					id: 'img-needs-alt',
					url: SVG_COVER,
					fileName: 'bike-lane-sign.png',
					mimeType: 'image/png',
					altText: '',
					sizeBytes: 420_000,
					createdAt: '2026-04-01T12:00:00Z'
				},
				{
					id: 'img-ready',
					url: SVG_COVER,
					fileName: 'protected-lane-dusk.jpg',
					mimeType: 'image/jpeg',
					altText: 'Protected bike lane at dusk with bollards.',
					sizeBytes: 1_400_000,
					createdAt: '2026-04-02T12:00:00Z'
				},
				{
					id: 'img-decorative',
					url: SVG_COVER,
					fileName: 'divider-pattern.png',
					mimeType: 'image/png',
					altText: '',
					isDecorative: true,
					sizeBytes: 24_000,
					createdAt: '2026-04-03T12:00:00Z'
				}
			]
		};

		await page.route('**/api/learn/assets', async (route) => {
			await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
		});
		await page.route('**/api/learn/ai', async (route) => {
			const payload = route.request().postDataJSON?.() ?? {};
			if (payload.action === 'audit_alt') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						totalImages: 1,
						proposals: [
							{
								index: 0,
								imageUrl: 'https://3fp.org/files/corridor-photo.jpg',
								currentAlt: 'corridor-photo.jpg',
								proposedAlt: 'Protected bike lane separated by reflective bollards at dusk',
								isDecorative: false,
								isSoleLinkContent: false,
								isCanvaLink: false,
								status: 'filename'
							}
						]
					})
				});
				return;
			}
			await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
		});

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: missingAltData }
		);

		// Expand media details and verify compact status lines on image cards
		await page
			.locator('form details summary', { hasText: /Photos, files, and attachments/i })
			.click();
		const statusLines = await page.evaluate(() => {
			const uploader = document.querySelector('form details section');
			return Array.from(uploader?.querySelectorAll('.grid p') ?? []).map((p) =>
				(p.textContent || '').trim()
			);
		});
		assert.ok(statusLines.includes('Alt text needed'));
		assert.ok(statusLines.includes('Protected bike lane at dusk with bollards.'));
		assert.ok(statusLines.includes('Decorative image'));

		// Clicking Insert on an image needing alt text opens the preview dialog and focuses dialog-alt-input-img-needs-alt
		await page
			.getByRole('button', { name: /^Insert\s*,\s*bike-lane-sign\.png into article$/i })
			.click();
		await page.waitForSelector('dialog[open]');
		const missingAltDialogState = await page.evaluate(() => ({
			activeId: document.activeElement?.id || '',
			alertText: document.querySelector('dialog[open] [role="alert"]')?.textContent?.trim() || ''
		}));
		assert.equal(missingAltDialogState.activeId, 'dialog-alt-input-img-needs-alt');
		assert.match(
			missingAltDialogState.alertText,
			/Add descriptive alt text for bike-lane-sign\.png/i
		);

		// Enter alt text and insert from the preview dialog footer -> closes dialog
		await page
			.locator('#dialog-alt-input-img-needs-alt')
			.fill('Bike lane directional sign on steel post');
		await page
			.locator('dialog[open]')
			.getByRole('button', { name: /^Insert\s*,\s*bike-lane-sign\.png into article$/i })
			.click();
		await page.waitForFunction(() => !document.querySelector('dialog[open]'));

		// Run Audit image alt text, apply updates, verify inline Undo draft and GlobalAssistant sync
		await page.getByRole('button', { name: 'Audit image alt text' }).click();
		await page.getByRole('button', { name: 'Apply alt text updates' }).click();
		await page.waitForSelector('button:has-text("Undo draft")');
		const inlineStatusText = await page.evaluate(
			() =>
				document.querySelector('[role="status"]')?.textContent?.replace(/\s+/g, ' ').trim() || ''
		);
		assert.match(inlineStatusText, /Updated alt text on 1 image\(s\)\./);
		assert.doesNotMatch(inlineStatusText, /Use Undo draft in the assistant/i);

		if (process.env.LEARN_AUTHORING_SCREENSHOT_DIR) {
			await page.getByRole('button', { name: 'Undo draft' }).scrollIntoViewIfNeeded();
			await page.screenshot({
				path: resolve(
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
					'learn-new-inline-undo-desktop.png'
				)
			});
			const mediaDetailsOpen = await page.evaluate(() => {
				const detailsEls = Array.from(document.querySelectorAll('form details'));
				const mediaDetails = detailsEls.find((el) =>
					(el.querySelector('summary')?.textContent || '').includes(
						'Photos, files, and attachments'
					)
				);
				return Boolean(mediaDetails && /** @type {HTMLDetailsElement} */ (mediaDetails).open);
			});
			if (!mediaDetailsOpen) {
				await page
					.locator('form details summary', { hasText: /Photos, files, and attachments/i })
					.click();
			}
			await page
				.locator('form details summary', { hasText: /Photos, files, and attachments/i })
				.scrollIntoViewIfNeeded();
			await page.screenshot({
				path: resolve(
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
					'learn-new-compact-cards-desktop.png'
				)
			});
			const previewBtn = page.getByRole('button', {
				name: /^Preview\s*,\s*protected-lane-dusk\.jpg$/i
			});
			await previewBtn.scrollIntoViewIfNeeded();
			await previewBtn.click();
			await page.waitForSelector('dialog[open]');
			await page.screenshot({
				path: resolve(
					process.env.LEARN_AUTHORING_SCREENSHOT_DIR,
					'learn-new-preview-dialog-desktop.png'
				)
			});
			await page.getByRole('button', { name: 'Close media preview' }).click();
			await page.waitForFunction(() => !document.querySelector('dialog[open]'));
		}

		// Opening GlobalAssistant on /learn/new omits the Writing action toggle group and mirrors Undo draft
		await page.getByRole('button', { name: /^Writing assistant$/i }).click();
		await page.waitForSelector('.assistant-lane-dialog');
		const newArticleAssistantState = await page.evaluate(() => ({
			hasWritingActionGroup: Boolean(
				document.querySelector('.assistant-lane-dialog [role="group"][aria-label="Writing action"]')
			),
			hasPreviewTakeaways: Array.from(
				document.querySelectorAll('.assistant-lane-dialog button')
			).some((b) => (b.textContent || '').trim() === 'Preview takeaways'),
			hasDrawerUndoDraft: Array.from(
				document.querySelectorAll('.assistant-lane-dialog button')
			).some((b) => (b.textContent || '').trim() === 'Undo draft')
		}));
		assert.equal(newArticleAssistantState.hasWritingActionGroup, false);
		assert.equal(newArticleAssistantState.hasPreviewTakeaways, true);
		assert.equal(newArticleAssistantState.hasDrawerUndoDraft, true);
		await page.getByRole('button', { name: 'Close assistant' }).click();
		await page.waitForFunction(() => !document.querySelector('.assistant-lane-dialog'));

		// Click inline Undo draft -> restores prior markdown and clears Undo draft in both inline panel and drawer
		await page.getByRole('button', { name: 'Undo draft' }).click();
		await page.waitForFunction(
			() =>
				!Array.from(document.querySelectorAll('button')).some(
					(b) => (b.textContent || '').trim() === 'Undo draft'
				)
		);
		await page.getByRole('button', { name: /^Writing assistant$/i }).click();
		await page.waitForSelector('.assistant-lane-dialog');
		const postUndoDrawerHasUndo = await page.evaluate(() =>
			Array.from(document.querySelectorAll('.assistant-lane-dialog button')).some(
				(b) => (b.textContent || '').trim() === 'Undo draft'
			)
		);
		assert.equal(postUndoDrawerHasUndo, false);
		await page.getByRole('button', { name: 'Close assistant' }).click();
		await page.waitForFunction(() => !document.querySelector('.assistant-lane-dialog'));

		// Opening GlobalAssistant on /learn/[slug]/edit shows both Draft and Saved Q&A in Writing action group
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/[slug]/edit', pathname: '/learn/ghost-bikes/edit', data: learnEditData }
		);
		await page.getByRole('button', { name: /^Writing assistant$/i }).click();
		await page.waitForSelector('.assistant-lane-dialog');
		const editArticleAssistantState = await page.evaluate(() => {
			const group = document.querySelector(
				'.assistant-lane-dialog [role="group"][aria-label="Writing action"]'
			);
			const labels = Array.from(group?.querySelectorAll('button') ?? []).map((b) =>
				(b.textContent || '').trim()
			);
			return { hasGroup: Boolean(group), labels };
		});
		assert.equal(editArticleAssistantState.hasGroup, true);
		assert.deepEqual(editArticleAssistantState.labels, ['Draft', 'Saved Q&A']);
		await page.getByRole('button', { name: 'Close assistant' }).click();
	} finally {
		await fineContext.close();
	}
});

test('Empty subcategory deletion gates behind ConfirmDialog and Delete + LearnEditor mode toggles reach 44px on coarse pointers', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const categoryData = {
		currentUser: { id: 'user-1', email: 'editor@3fp.org' },
		canEdit: true,
		category: {
			slug: 'advocacy-policy',
			name: 'Advocacy & Policy',
			description: 'Local ordinances, corridor campaigns, and policy templates.'
		},
		subcategories: [
			{
				slug: 'municipal-ordinances',
				name: 'Municipal Ordinances',
				category_slug: 'advocacy-policy',
				sort_order: 0
			},
			{
				slug: 'draft-templates',
				name: 'Draft Templates',
				category_slug: 'advocacy-policy',
				sort_order: 1
			}
		],
		articles: [
			{
				id: 'learn-art-1',
				slug: 'safe-passing-ordinance',
				title: 'Drafting a Municipal Safe-Passing Ordinance',
				summary: 'Model statutory language for 3-foot passing buffers.',
				category_slug: 'advocacy-policy',
				category_name: 'Advocacy & Policy',
				subcategory_slug: 'municipal-ordinances',
				subcategory_name: 'Municipal Ordinances',
				sort_order: 0,
				updated_at: '2026-03-15T12:00:00Z'
			}
		],
		initialQuery: '',
		initialSubcategory: 'all',
		initialSearchResults: null
	};

	const editorData = {
		currentUser: { id: 'user-1', email: 'editor@3fp.org' },
		categories: EIGHT_TOPICS.map(([name, slug]) => ({ name, slug })),
		subcategories: categoryData.subcategories,
		recentAssets: [],
		learnMediaAvailable: true,
		archiveAssets: [],
		initialValues: {
			title: '',
			slug: '',
			summary: '',
			bodyMarkdown: 'Initial body text.',
			editorMode: 'wysiwyg',
			categoryName: 'Advocacy & Policy',
			subcategorySlug: '',
			coverImageUrl: '',
			coverImageAlt: '',
			linkedAssetIds: '[]'
		}
	};

	const coarseContext = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});

	try {
		await coarseContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await coarseContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/category/advocacy-policy`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn/category/[slug]',
				pathname: '/learn/category/advocacy-policy',
				data: categoryData
			}
		);

		// Enter reorder mode so the empty subcategory Delete button renders
		await page.getByRole('button', { name: 'Reorder content' }).click();
		const deleteBtn = page.getByRole('button', {
			name: 'Delete empty subcategory Draft Templates'
		});
		await deleteBtn.waitFor();

		// 1. Delete button reaches >= 44x44px under coarse pointer
		const coarseDeleteRect = await deleteBtn.evaluate((el) => {
			const r = el.getBoundingClientRect();
			return { width: r.width, height: r.height };
		});
		assert.ok(
			coarseDeleteRect.height >= 44 - 0.05 && coarseDeleteRect.width >= 44 - 0.05,
			`Expected empty subcategory Delete button >= 44x44px under pointer: coarse, got ${coarseDeleteRect.width}x${coarseDeleteRect.height}`
		);

		// 2. Clicking Delete opens ConfirmDialog without submitting ?/deleteSubcategory
		await deleteBtn.click();
		const confirmDialog = page.locator('dialog.confirm-dialog[open]');
		await confirmDialog.waitFor();
		assert.equal(
			await page.evaluate(() => (Reflect.get(globalThis, '__LEARN_POST_LOG') || []).length),
			0,
			'Clicking Delete must not submit ?/deleteSubcategory before confirmation'
		);

		const dialogText = (await confirmDialog.textContent()) || '';
		assert.match(dialogText, /Draft Templates/);
		assert.match(dialogText, /permanently deletes/i);
		assert.equal(
			await confirmDialog.locator('.confirm-dialog__warning--danger').count(),
			1,
			'Delete confirmation dialog should use danger tone'
		);
		await page.waitForFunction(
			() => document.activeElement?.textContent?.trim() === 'Cancel',
			null,
			{ timeout: 5_000 }
		);

		if (process.env.LEARN_CONFIRM_SCREENSHOT_DIR) {
			await page.screenshot({
				path: resolve(
					process.env.LEARN_CONFIRM_SCREENSHOT_DIR,
					'subcategory-delete-confirm-mobile.png'
				)
			});
		}

		// 3. Canceling closes ConfirmDialog without submitting and restores focus to Delete button
		await confirmDialog.getByRole('button', { name: 'Cancel' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => (Reflect.get(globalThis, '__LEARN_POST_LOG') || []).length),
			0
		);
		assert.equal(
			await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
			'Delete empty subcategory Draft Templates',
			'Canceling ConfirmDialog should restore focus to the Delete button'
		);

		// 4. Exiting reorder mode (via search filter) while ConfirmDialog is open clears pending state
		await deleteBtn.click();
		await confirmDialog.waitFor();
		await page.evaluate(() => {
			const searchInput = /** @type {HTMLInputElement | null} */ (
				document.querySelector('input[type="search"]')
			);
			if (searchInput) {
				searchInput.value = 'passing';
				searchInput.dispatchEvent(new Event('input', { bubbles: true }));
			}
		});
		await confirmDialog.waitFor({ state: 'hidden' });
		assert.equal(
			await page.evaluate(() => (Reflect.get(globalThis, '__LEARN_POST_LOG') || []).length),
			0,
			'Exiting reorder mode while dialog is open must not submit stale slug'
		);

		// Clear search and re-enter reorder mode
		await page.getByRole('button', { name: 'Reset' }).click();
		await page.getByRole('button', { name: 'Reorder content' }).click();
		await deleteBtn.waitFor();

		// 5. 400 error from ?/deleteSubcategory clears pending state and surfaces the server error message
		await page.evaluate(() => {
			Reflect.set(globalThis, '__LEARN_MOCK_ACTION', async () => ({
				type: 'failure',
				status: 400,
				data: { error: 'Cannot delete a subcategory that still has articles.' }
			}));
		});
		await deleteBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Delete subcategory' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfter400 = await page.evaluate(
			() =>
				/** @type {Array<{ action: string; payload: Record<string, string> }>} */ (
					Reflect.get(globalThis, '__LEARN_POST_LOG')
				)
		);
		assert.equal(postLogAfter400.length, 1);
		assert.equal(postLogAfter400[0].action, '?/deleteSubcategory');
		assert.equal(postLogAfter400[0].payload.slug, 'draft-templates');
		const alertText = await page.evaluate(
			() =>
				document.querySelector('header [role="alert"]')?.textContent?.replace(/\s+/g, ' ').trim() ||
				''
		);
		assert.equal(alertText, 'Cannot delete a subcategory that still has articles.');

		// 6. Confirming a valid deletion submits ?/deleteSubcategory and exits reorder mode
		await page.evaluate(() => {
			Reflect.set(globalThis, '__LEARN_MOCK_ACTION', async () => ({
				type: 'success',
				status: 200,
				data: { success: true }
			}));
		});
		await deleteBtn.click();
		await confirmDialog.waitFor();
		await confirmDialog.getByRole('button', { name: 'Delete subcategory' }).click();
		await confirmDialog.waitFor({ state: 'hidden' });

		const postLogAfterConfirm = await page.evaluate(
			() =>
				/** @type {Array<{ action: string; payload: Record<string, string> }>} */ (
					Reflect.get(globalThis, '__LEARN_POST_LOG')
				)
		);
		assert.equal(postLogAfterConfirm.length, 2);
		assert.equal(postLogAfterConfirm[1].action, '?/deleteSubcategory');
		assert.equal(postLogAfterConfirm[1].payload.slug, 'draft-templates');
		assert.equal(
			await page.getByRole('button', { name: 'Reorder content' }).getAttribute('aria-pressed'),
			'false'
		);

		// 7. LearnEditor Rich text and Markdown mode toggles reach >= 44x44px under coarse pointer
		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: editorData }
		);
		await page.waitForSelector('[role="group"][aria-label="Editor format"] button');
		const coarseModeToggleMetrics = await page.evaluate(() => {
			const group = document.querySelector('[role="group"][aria-label="Editor format"]');
			return Array.from(group?.querySelectorAll('button') ?? []).map((el) => {
				const r = el.getBoundingClientRect();
				return {
					label: (el.textContent || '').trim(),
					pressed: el.getAttribute('aria-pressed'),
					width: r.width,
					height: r.height
				};
			});
		});
		assert.equal(coarseModeToggleMetrics.length, 2);
		for (const btn of coarseModeToggleMetrics) {
			assert.ok(
				btn.height >= 44 - 0.05 && btn.width >= 44 - 0.05,
				`Expected LearnEditor "${btn.label}" toggle >= 44x44px under pointer: coarse, got ${btn.width}x${btn.height}`
			);
		}
		assert.deepEqual(
			coarseModeToggleMetrics.map((b) => [b.label, b.pressed]),
			[
				['Rich text', 'true'],
				['Markdown', 'false']
			]
		);

		// Verify Toast UI toolbar buttons reach >= 44x44px under coarse pointer with clean icon clipping
		await page.waitForSelector('.learn-editor .toastui-editor-toolbar button');
		const coarseToolbarMetrics = await page.evaluate(() => {
			const toolbar = document.querySelector('.learn-editor .toastui-editor-defaultUI-toolbar');
			const toolbarRect = toolbar ? toolbar.getBoundingClientRect() : null;
			const buttons = Array.from(
				document.querySelectorAll('.learn-editor .toastui-editor-defaultUI-toolbar button')
			)
				.filter((el) => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				})
				.map((el) => {
					const r = el.getBoundingClientRect();
					const style = window.getComputedStyle(el);
					return {
						className: String(el.className || ''),
						isIcon: el.classList.contains('toastui-editor-toolbar-icons'),
						width: r.width,
						height: r.height,
						top: r.top,
						bottom: r.bottom,
						borderRadius: style.borderRadius,
						backgroundClip: style.backgroundClip,
						backgroundOrigin: style.backgroundOrigin
					};
				});
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				toolbarTop: toolbarRect ? toolbarRect.top : null,
				toolbarBottom: toolbarRect ? toolbarRect.bottom : null,
				buttons
			};
		});
		assert.ok(
			coarseToolbarMetrics.buttons.length > 0,
			'Expected visible Toast UI primary toolbar buttons under pointer: coarse'
		);
		assert.ok(
			coarseToolbarMetrics.docScrollWidth <= coarseToolbarMetrics.viewportWidth,
			`Expected zero horizontal overflow with coarse-pointer toolbar, got scrollWidth=${coarseToolbarMetrics.docScrollWidth} > ${coarseToolbarMetrics.viewportWidth}`
		);
		for (const btn of coarseToolbarMetrics.buttons) {
			assert.ok(
				btn.width >= 44 - 0.05 && btn.height >= 44 - 0.05,
				`Expected coarse-pointer toolbar button "${btn.className}" >= 44x44px, got ${btn.width}x${btn.height}`
			);
			assert.equal(btn.borderRadius, '0px');
			if (btn.isIcon) {
				assert.equal(btn.backgroundClip, 'content-box');
				assert.equal(btn.backgroundOrigin, 'content-box');
			}
			if (coarseToolbarMetrics.toolbarTop !== null && coarseToolbarMetrics.toolbarBottom !== null) {
				assert.ok(
					btn.top >= coarseToolbarMetrics.toolbarTop - 1 &&
						btn.bottom <= coarseToolbarMetrics.toolbarBottom + 1,
					`Expected toolbar button "${btn.className}" not to clip outside .toastui-editor-defaultUI-toolbar`
				);
			}
		}

		// Open overflow dropdown toolbar (button.more) if present and verify dropdown buttons >= 44x44px
		const moreButton = page.locator('.learn-editor .toastui-editor-toolbar button.more');
		if ((await moreButton.count()) > 0 && (await moreButton.first().isVisible())) {
			await moreButton.first().click();
			await page.waitForSelector('.learn-editor .toastui-editor-dropdown-toolbar button');
			const dropdownMetrics = await page.evaluate(() => {
				const dropdown = document.querySelector('.learn-editor .toastui-editor-dropdown-toolbar');
				const buttons = Array.from(
					document.querySelectorAll('.learn-editor .toastui-editor-dropdown-toolbar button')
				)
					.filter((el) => {
						const r = el.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					})
					.map((el) => {
						const r = el.getBoundingClientRect();
						const style = window.getComputedStyle(el);
						return {
							className: String(el.className || ''),
							isIcon: el.classList.contains('toastui-editor-toolbar-icons'),
							width: r.width,
							height: r.height,
							borderRadius: style.borderRadius,
							backgroundClip: style.backgroundClip,
							backgroundOrigin: style.backgroundOrigin
						};
					});
				return {
					docScrollWidth: document.documentElement.scrollWidth,
					viewportWidth: window.innerWidth,
					dropdownBorderRadius: dropdown ? window.getComputedStyle(dropdown).borderRadius : null,
					buttons
				};
			});
			assert.ok(
				dropdownMetrics.buttons.length > 0,
				'Expected visible Toast UI dropdown toolbar buttons when More is opened'
			);
			assert.ok(
				dropdownMetrics.docScrollWidth <= dropdownMetrics.viewportWidth,
				`Expected zero horizontal overflow with dropdown toolbar open, got scrollWidth=${dropdownMetrics.docScrollWidth} > ${dropdownMetrics.viewportWidth}`
			);
			assert.equal(dropdownMetrics.dropdownBorderRadius, '0px');
			for (const btn of dropdownMetrics.buttons) {
				assert.ok(
					btn.width >= 44 - 0.05 && btn.height >= 44 - 0.05,
					`Expected coarse-pointer dropdown toolbar button "${btn.className}" >= 44x44px, got ${btn.width}x${btn.height}`
				);
				assert.equal(btn.borderRadius, '0px');
				if (btn.isIcon) {
					assert.equal(btn.backgroundClip, 'content-box');
					assert.equal(btn.backgroundOrigin, 'content-box');
				}
			}
		}

		if (process.env.LEARN_CONFIRM_SCREENSHOT_DIR) {
			await page.evaluate(() => {
				document
					.querySelector('.learn-editor-shell')
					?.scrollIntoView({ block: 'center', behavior: 'instant' });
			});
			await page.screenshot({
				path: resolve(
					process.env.LEARN_CONFIRM_SCREENSHOT_DIR,
					'learn-editor-mode-toggles-mobile.png'
				)
			});
		}
	} finally {
		await coarseContext.close();
	}

	// Desktop fine pointer preserves compact sizing (< 44px) for Delete button, LearnEditor mode toggles, and toolbar buttons
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});

	try {
		await fineContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await fineContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/category/advocacy-policy`, {
			waitUntil: 'load'
		});
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), false);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn/category/[slug]',
				pathname: '/learn/category/advocacy-policy',
				data: categoryData
			}
		);
		await page.getByRole('button', { name: 'Reorder content' }).click();
		const desktopDeleteHeight = await page
			.getByRole('button', { name: 'Delete empty subcategory Draft Templates' })
			.evaluate((el) => el.getBoundingClientRect().height);
		assert.ok(
			desktopDeleteHeight >= 35 && desktopDeleteHeight < 44,
			`Expected Delete button to keep compact 36px height on desktop fine pointer, got ${desktopDeleteHeight}px`
		);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: editorData }
		);
		await page.waitForSelector('[role="group"][aria-label="Editor format"] button');
		const desktopModeHeights = await page.evaluate(() =>
			Array.from(
				document.querySelectorAll('[role="group"][aria-label="Editor format"] button')
			).map((el) => ({
				label: (el.textContent || '').trim(),
				height: el.getBoundingClientRect().height
			}))
		);
		assert.equal(desktopModeHeights.length, 2);
		for (const btn of desktopModeHeights) {
			assert.ok(
				btn.height > 20 && btn.height < 44,
				`Expected LearnEditor "${btn.label}" toggle to stay compact (< 44px) on desktop fine pointer, got ${btn.height}px`
			);
		}

		await page.waitForSelector('.learn-editor .toastui-editor-toolbar button');
		const desktopToolbarButtons = await page.evaluate(() =>
			Array.from(document.querySelectorAll('.learn-editor .toastui-editor-toolbar button'))
				.filter((el) => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				})
				.map((el) => {
					const r = el.getBoundingClientRect();
					return {
						className: String(el.className || ''),
						width: r.width,
						height: r.height,
						borderRadius: window.getComputedStyle(el).borderRadius
					};
				})
		);
		assert.ok(
			desktopToolbarButtons.length > 0,
			'Expected visible Toast UI toolbar buttons on desktop fine pointer'
		);
		for (const btn of desktopToolbarButtons) {
			assert.ok(
				btn.width >= 32 - 0.05 && btn.width < 44 && btn.height >= 32 - 0.05 && btn.height < 44,
				`Expected desktop fine-pointer toolbar button "${btn.className}" to stay compact (32px, < 44px), got ${btn.width}x${btn.height}`
			);
			assert.equal(btn.borderRadius, '0px');
		}

		if (process.env.LEARN_CONFIRM_SCREENSHOT_DIR) {
			await page.evaluate(() => {
				document
					.querySelector('.learn-editor-shell')
					?.scrollIntoView({ block: 'center', behavior: 'instant' });
			});
			await page.screenshot({
				path: resolve(process.env.LEARN_CONFIRM_SCREENSHOT_DIR, 'learn-editor-toolbar-desktop.png')
			});
		}
	} finally {
		await fineContext.close();
	}
});

test('LearnWritingAssistant alt-text audit checkboxes and xl: TOC sidebar controls reach 44px on coarse pointers and stay compact on fine pointers', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const editorData = {
		currentUser: { id: 'user-1', email: 'editor@3fp.org' },
		categories: EIGHT_TOPICS.map(([name, slug]) => ({ name, slug })),
		subcategories: [
			{
				slug: 'municipal-ordinances',
				name: 'Municipal Ordinances',
				category_slug: 'advocacy-policy',
				sort_order: 0
			}
		],
		recentAssets: [],
		learnMediaAvailable: true,
		archiveAssets: [],
		initialValues: {
			title: 'Corridor Safety Photo Audit',
			slug: 'corridor-safety-photo-audit',
			summary: 'Auditing photo alt text for accessibility.',
			bodyMarkdown:
				'Protected bike lane guidance.\n\n![corridor_photo_2026_sacramento_complete_streets_policy_draft_v2.jpg](https://3fp.org/files/corridor-photo.jpg)',
			editorMode: 'wysiwyg',
			categoryName: 'Advocacy & Policy',
			subcategorySlug: 'municipal-ordinances',
			coverImageUrl: '',
			coverImageAlt: '',
			linkedAssetIds: '[]'
		}
	};

	const longTocHeadings = [
		{ id: 'overview', text: 'Overview', depth: 2 },
		{ id: 'family-coordination', text: 'Family Coordination', depth: 2 },
		{
			id: 'corridor-engineering-and-long-section-heading',
			text: 'Corridor Engineering Standards and Multi-Line Section Heading Verification',
			depth: 2
		},
		{ id: 'permitting', text: 'Permitting', depth: 2 },
		{ id: 'stewardship', text: 'Stewardship', depth: 2 },
		{ id: 'media-outreach', text: 'Media Outreach', depth: 2 },
		{ id: 'city-council', text: 'City Council', depth: 2 },
		{ id: 'budget-requests', text: 'Budget Requests', depth: 2 },
		{ id: 'volunteer-roles', text: 'Volunteer Roles', depth: 2 },
		{ id: 'maintenance', text: 'Maintenance', depth: 2 },
		{ id: 'annual-remembrance', text: 'Annual Remembrance', depth: 2 },
		{ id: 'appendix', text: 'Appendix', depth: 2 }
	];

	const longTocArticleData = {
		...GHOST_BIKES_DATA,
		article: {
			...GHOST_BIKES_DATA.article,
			headings: longTocHeadings,
			bodyHtml: longTocHeadings
				.map(
					(h) =>
						`<h2 id="${h.id}">${h.text}</h2><p>Guidance and field notes for ${h.text.toLowerCase()}.</p>`
				)
				.join('\n')
		}
	};

	const mockAuditAi = async (/** @type {import('playwright').Route} */ route) => {
		const payload = route.request().postDataJSON?.() ?? {};
		if (payload.action === 'audit_alt') {
			await route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({
					totalImages: 1,
					proposals: [
						{
							index: 0,
							imageUrl: 'https://3fp.org/files/corridor-photo.jpg',
							currentAlt: 'corridor_photo_2026_sacramento_complete_streets_policy_draft_v2.jpg',
							proposedAlt: 'Protected bike lane separated by reflective bollards at dusk',
							isDecorative: false,
							isSoleLinkContent: false,
							isCanvaLink: false,
							sectionHeading: 'Corridor Safety',
							status: 'filename'
						}
					]
				})
			});
			return;
		}
		await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
	};

	// 1. Coarse pointer (mobile 375x667) for /learn/new audit checkboxes
	const coarseMobileContext = await browser.newContext({
		viewport: { width: 375, height: 667 },
		hasTouch: true,
		isMobile: true
	});
	try {
		await coarseMobileContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) =>
			route.abort()
		);
		const page = await coarseMobileContext.newPage();
		await page.route('**/api/learn/ai', mockAuditAi);
		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: editorData }
		);

		await page.getByRole('button', { name: 'Audit image alt text' }).click();
		await page.getByRole('button', { name: 'Apply alt text updates' }).waitFor();

		const coarseCheckboxMetrics = await page.evaluate(() => {
			const labels = Array.from(document.querySelectorAll('label')).filter((el) => {
				const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
				return text.startsWith('Current alt:') || text.startsWith('Decorative image');
			});
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				labels: labels.map((el) => {
					const r = el.getBoundingClientRect();
					const card = el.closest('.border.p-3');
					const cardRect = card ? card.getBoundingClientRect() : null;
					const codeEl = el.querySelector('code');
					const codeRect = codeEl ? codeEl.getBoundingClientRect() : null;
					return {
						text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
						width: r.width,
						height: r.height,
						right: r.right,
						cardRight: cardRect ? cardRect.right : null,
						codeRight: codeRect ? codeRect.right : null
					};
				})
			};
		});
		assert.equal(coarseCheckboxMetrics.labels.length, 2);
		assert.ok(
			coarseCheckboxMetrics.docScrollWidth <= coarseCheckboxMetrics.viewportWidth,
			`Expected zero horizontal overflow for coarse-pointer audit checkboxes, got ${coarseCheckboxMetrics.docScrollWidth} > ${coarseCheckboxMetrics.viewportWidth}`
		);
		for (const item of coarseCheckboxMetrics.labels) {
			assert.ok(
				item.height >= 44 - 0.05 && item.width >= 44 - 0.05,
				`Expected audit checkbox label "${item.text}" >= 44x44px under pointer: coarse, got ${item.width}x${item.height}`
			);
			if (item.cardRight !== null) {
				assert.ok(
					item.right <= item.cardRight + 1,
					`Expected audit checkbox label "${item.text}" not to overflow its card (right=${item.right} > cardRight=${item.cardRight})`
				);
			}
			if (item.cardRight !== null && item.codeRight !== null) {
				assert.ok(
					item.codeRight <= item.cardRight + 1,
					`Expected code inside "${item.text}" not to overflow its card (codeRight=${item.codeRight} > cardRight=${item.cardRight})`
				);
			}
		}

		if (process.env.LEARN_TARGETS_SCREENSHOT_DIR) {
			await page.evaluate(() => {
				const label = Array.from(document.querySelectorAll('label')).find((el) =>
					(el.textContent || '').includes('Current alt:')
				);
				label?.closest('.border.p-3')?.scrollIntoView({ block: 'center', behavior: 'instant' });
			});
			await page.screenshot({
				path: resolve(process.env.LEARN_TARGETS_SCREENSHOT_DIR, 'learn-audit-checkboxes-coarse.png')
			});
		}
	} finally {
		await coarseMobileContext.close();
	}

	// 2. Coarse pointer at xl: width (1280x800 touch tablet) for /learn/[slug] sidebar TOC
	const coarseTabletContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: true,
		isMobile: true
	});
	try {
		await coarseTabletContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) =>
			route.abort()
		);
		const page = await coarseTabletContext.newPage();
		await page.goto(`${sharedHarness.origin}/learn/ghost-bikes`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn/ghost-bikes',
				pathname: '/learn/ghost-bikes',
				data: longTocArticleData
			}
		);

		const coarseTocMetrics = await page.evaluate(() => {
			const links = Array.from(
				document.querySelectorAll('#learn-toc-desktop-list a.toc-sidebar-link')
			);
			const expandBtn = document.querySelector('button[aria-controls="learn-toc-desktop-list"]');
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				links: links.map((el) => {
					const r = el.getBoundingClientRect();
					const style = window.getComputedStyle(el);
					return {
						text: (el.textContent || '').trim(),
						width: r.width,
						height: r.height,
						display: style.display
					};
				}),
				expandBtn: expandBtn
					? {
							text: (expandBtn.textContent || '').trim(),
							width: expandBtn.getBoundingClientRect().width,
							height: expandBtn.getBoundingClientRect().height
						}
					: null
			};
		});
		assert.equal(coarseTocMetrics.links.length, 10);
		assert.ok(coarseTocMetrics.expandBtn, 'Expected xl: sidebar TOC expand button');
		assert.ok(
			coarseTocMetrics.docScrollWidth <= coarseTocMetrics.viewportWidth,
			`Expected zero horizontal overflow on coarse xl: TOC sidebar, got ${coarseTocMetrics.docScrollWidth} > ${coarseTocMetrics.viewportWidth}`
		);
		for (const link of coarseTocMetrics.links) {
			assert.equal(link.display, 'flex');
			assert.ok(
				link.height >= 44 - 0.05,
				`Expected .toc-sidebar-link "${link.text}" >= 44px under pointer: coarse, got ${link.height}px`
			);
		}
		assert.ok(
			coarseTocMetrics.expandBtn.height >= 44 - 0.05,
			`Expected sidebar TOC expand button >= 44px under pointer: coarse, got ${coarseTocMetrics.expandBtn.height}px`
		);

		await page.locator('button[aria-controls="learn-toc-desktop-list"]').click();
		const expandedCoarseToc = await page.evaluate(() => {
			const links = Array.from(
				document.querySelectorAll('#learn-toc-desktop-list a.toc-sidebar-link')
			);
			const expandBtn = document.querySelector('button[aria-controls="learn-toc-desktop-list"]');
			return {
				count: links.length,
				minHeight: Math.min(...links.map((el) => el.getBoundingClientRect().height)),
				expandText: (expandBtn?.textContent || '').trim(),
				expandHeight: expandBtn ? expandBtn.getBoundingClientRect().height : 0
			};
		});
		assert.equal(expandedCoarseToc.count, 12);
		assert.ok(expandedCoarseToc.minHeight >= 44 - 0.05);
		assert.equal(expandedCoarseToc.expandText, 'Show fewer sections');
		assert.ok(expandedCoarseToc.expandHeight >= 44 - 0.05);

		if (process.env.LEARN_TARGETS_SCREENSHOT_DIR) {
			await page.locator('#learn-toc-heading').scrollIntoViewIfNeeded();
			await page.screenshot({
				path: resolve(process.env.LEARN_TARGETS_SCREENSHOT_DIR, 'learn-toc-sidebar-coarse.png')
			});
		}
	} finally {
		await coarseTabletContext.close();
	}

	// 3. Fine pointer (desktop 1280x800 mouse) preserves compact (< 44px) sizing
	const fineContext = await browser.newContext({
		viewport: { width: 1280, height: 800 },
		hasTouch: false,
		isMobile: false
	});
	try {
		await fineContext.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
		const page = await fineContext.newPage();
		await page.route('**/api/learn/ai', mockAuditAi);
		await page.goto(`${sharedHarness.origin}/learn/new`, { waitUntil: 'load' });
		await page.waitForFunction(
			() => Reflect.get(globalThis, '__LEARN_HARNESS_READY') === true,
			null,
			{ timeout: 30_000 }
		);
		assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), false);

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{ routeKey: '/learn/new', pathname: '/learn/new', data: editorData }
		);

		await page.getByRole('button', { name: 'Audit image alt text' }).click();
		await page.getByRole('button', { name: 'Apply alt text updates' }).waitFor();

		const fineCheckboxMetrics = await page.evaluate(() => {
			const labels = Array.from(document.querySelectorAll('label')).filter((el) => {
				const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
				return text.startsWith('Current alt:') || text.startsWith('Decorative image');
			});
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				labels: labels.map((el) => ({
					text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
					height: el.getBoundingClientRect().height
				}))
			};
		});
		assert.equal(fineCheckboxMetrics.labels.length, 2);
		assert.ok(fineCheckboxMetrics.docScrollWidth <= fineCheckboxMetrics.viewportWidth);
		for (const item of fineCheckboxMetrics.labels) {
			assert.ok(
				item.height > 12 && item.height < 44,
				`Expected audit checkbox label "${item.text}" to stay compact (< 44px) under fine pointer, got ${item.height}px`
			);
		}

		await page.evaluate(
			async (payload) => {
				const fn = Reflect.get(globalThis, '__mountLearnRoute');
				await fn(payload);
			},
			{
				routeKey: '/learn/ghost-bikes',
				pathname: '/learn/ghost-bikes',
				data: longTocArticleData
			}
		);

		const fineTocMetrics = await page.evaluate(() => {
			const links = Array.from(
				document.querySelectorAll('#learn-toc-desktop-list a.toc-sidebar-link')
			);
			const expandBtn = document.querySelector('button[aria-controls="learn-toc-desktop-list"]');
			return {
				docScrollWidth: document.documentElement.scrollWidth,
				viewportWidth: window.innerWidth,
				singleLineLinks: links
					.filter(
						(el) =>
							(el.textContent || '').trim() === 'Overview' ||
							(el.textContent || '').trim() === 'Permitting'
					)
					.map((el) => ({
						text: (el.textContent || '').trim(),
						height: el.getBoundingClientRect().height,
						display: window.getComputedStyle(el).display
					})),
				expandBtnHeight: expandBtn ? expandBtn.getBoundingClientRect().height : 0
			};
		});
		assert.equal(fineTocMetrics.singleLineLinks.length, 2);
		assert.ok(fineTocMetrics.docScrollWidth <= fineTocMetrics.viewportWidth);
		for (const link of fineTocMetrics.singleLineLinks) {
			assert.equal(link.display, 'block');
			assert.ok(
				link.height > 20 && link.height < 44,
				`Expected single-line .toc-sidebar-link "${link.text}" to stay compact (< 44px) under fine pointer, got ${link.height}px`
			);
		}
		assert.ok(
			fineTocMetrics.expandBtnHeight > 20 && fineTocMetrics.expandBtnHeight < 44,
			`Expected sidebar TOC expand button to stay compact (< 44px) under fine pointer, got ${fineTocMetrics.expandBtnHeight}px`
		);

		if (process.env.LEARN_TARGETS_SCREENSHOT_DIR) {
			await page.locator('#learn-toc-heading').scrollIntoViewIfNeeded();
			await page.screenshot({
				path: resolve(process.env.LEARN_TARGETS_SCREENSHOT_DIR, 'learn-toc-sidebar-fine.png')
			});
		}
	} finally {
		await fineContext.close();
	}
});
