import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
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
			join(homedir(), '.cache/ms-playwright'),
			'/opt/ms-playwright'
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

/**
 * @typedef {{
 *   tag: string,
 *   id: string,
 *   text: string,
 *   color: string,
 *   backgroundColor: string,
 *   contrastRatio: number
 * }} HeadingAuditEntry
 */

/**
 * @typedef {{
 *   isDark: boolean,
 *   colorScheme: string,
 *   tokens: {
 *     primary50: string,
 *     surface950: string
 *   },
 *   heroH1: HeadingAuditEntry | null,
 *   headings: HeadingAuditEntry[]
 * }} HeadingAuditReport
 */

/**
 * @param {import('playwright').Page} page
 * @param {string} containerSelector
 * @param {string} [heroSelector]
 * @returns {Promise<HeadingAuditReport>}
 */
async function auditHeadings(
	page,
	containerSelector,
	heroSelector = 'article header h1, header h1'
) {
	return page.evaluate(
		({ containerSel, heroSel }) => {
			const canvas = document.createElement('canvas');
			canvas.width = 1;
			canvas.height = 1;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) {
				throw new Error('Could not acquire 2d canvas context');
			}

			/**
			 * @param {string} cssColor
			 * @returns {[number, number, number, number]}
			 */
			const toRgba = (cssColor) => {
				ctx.clearRect(0, 0, 1, 1);
				ctx.fillStyle = 'rgba(0, 0, 0, 0)';
				ctx.fillStyle = cssColor;
				ctx.fillRect(0, 0, 1, 1);
				const data = ctx.getImageData(0, 0, 1, 1).data;
				return [data[0], data[1], data[2], data[3] / 255];
			};

			/**
			 * @param {number} channel
			 */
			const linearize = (channel) => {
				const s = channel / 255;
				return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
			};

			/**
			 * @param {[number, number, number, number]} fg
			 * @param {[number, number, number, number]} bg
			 */
			const contrastRatio = (fg, bg) => {
				const lumFg =
					0.2126 * linearize(fg[0]) + 0.7152 * linearize(fg[1]) + 0.0722 * linearize(fg[2]);
				const lumBg =
					0.2126 * linearize(bg[0]) + 0.7152 * linearize(bg[1]) + 0.0722 * linearize(bg[2]);
				const lighter = Math.max(lumFg, lumBg);
				const darker = Math.min(lumFg, lumBg);
				return (lighter + 0.05) / (darker + 0.05);
			};

			/**
			 * @param {Element} el
			 */
			const effectiveBackgroundColor = (el) => {
				/** @type {Element | null} */
				let current = el;
				while (current) {
					const bg = getComputedStyle(current).backgroundColor;
					if (bg && bg !== 'transparent' && toRgba(bg)[3] > 0.01) {
						return bg;
					}
					current = current.parentElement;
				}
				return getComputedStyle(document.documentElement).backgroundColor;
			};

			/**
			 * @param {string} varExpr
			 */
			const resolveColorVar = (varExpr) => {
				const probe = document.createElement('span');
				probe.style.color = varExpr;
				probe.style.position = 'absolute';
				probe.style.visibility = 'hidden';
				document.body.appendChild(probe);
				const computed = getComputedStyle(probe).color;
				probe.remove();
				return computed;
			};

			/**
			 * @param {Element} el
			 * @returns {HeadingAuditEntry}
			 */
			const measureHeading = (el) => {
				const color = getComputedStyle(el).color;
				const backgroundColor = effectiveBackgroundColor(el);
				return {
					tag: el.tagName.toLowerCase(),
					id: el.id || '',
					text: (el.textContent || '').trim(),
					color,
					backgroundColor,
					contrastRatio: contrastRatio(toRgba(color), toRgba(backgroundColor))
				};
			};

			const heroEl = document.querySelector(heroSel);
			const headings = Array.from(
				document.querySelectorAll(
					`${containerSel} h1, ${containerSel} h2, ${containerSel} h3, ${containerSel} h4, ${containerSel} h5, ${containerSel} h6`
				)
			).map(measureHeading);

			return {
				isDark: document.documentElement.classList.contains('dark'),
				colorScheme: getComputedStyle(document.documentElement).colorScheme,
				tokens: {
					primary50: resolveColorVar('var(--color-primary-50)'),
					surface950: resolveColorVar('var(--color-surface-950)')
				},
				heroH1: heroEl ? measureHeading(heroEl) : null,
				headings
			};
		},
		{ containerSel: containerSelector, heroSel: heroSelector }
	);
}

/**
 * @param {import('playwright').Page} page
 * @param {boolean} dark
 */
async function setColorMode(page, dark) {
	await page.evaluate(async (isDark) => {
		document.documentElement.classList.toggle('dark', isDark);
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	}, dark);
}

before(async () => {
	const clientCacheDir = mkdtempSync(join(tmpdir(), 'learn-heading-contrast-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/learn/contrast-guide');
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
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'virtual:learn-heading-contrast-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			import LearnArticlePage from '/src/routes/learn/[slug]/+page.svelte';
			import BikeMapErrorsPage from '/src/routes/learn/bike-map-errors/+page.svelte';

			let activeInstance = null;

			async function mountInsideLearnLayouts({ pathname, pageData, mountLeaf }) {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = pageData;

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-leaf></div>',
					setup(target) {
						const leaf = mountLeaf(target);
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
								user: null,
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
			}

			globalThis.__mountLearnArticle = async ({ pathname, data }) => {
				await mountInsideLearnLayouts({
					pathname,
					pageData: data,
					mountLeaf: (target) => mount(LearnArticlePage, { target, props: { data, form: null } })
				});
			};

			globalThis.__mountBikeMapErrors = async () => {
				await mountInsideLearnLayouts({
					pathname: '/learn/bike-map-errors',
					pageData: {},
					mountLeaf: (target) => mount(BikeMapErrorsPage, { target, props: {} })
				});
			};

			window.__HEADING_CONTRAST_READY = true;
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
				name: 'learn-heading-contrast-virtuals',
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
				input: 'virtual:learn-heading-contrast-harness',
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
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(appHtml);
	});

	await new Promise((resolveListen) => {
		server.listen(0, '127.0.0.1', () => resolveListen(undefined));
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;

	sharedHarness = {
		origin: `http://127.0.0.1:${port}`,
		close: async () => {
			server.closeAllConnections?.();
			await new Promise((resolveClose) => server.close(() => resolveClose(undefined)));
			rmSync(clientCacheDir, { recursive: true, force: true });
		}
	};
});

after(async () => {
	await sharedBrowser?.close();
	await sharedHarness?.close();
});

test('dynamic Learn article prose and comment headings keep primary-50 color and >4.5:1 contrast in light and dark modes', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const articleData = {
		currentUser: null,
		canEdit: false,
		siteOrigin: 'https://3fp.org',
		article: {
			id: 'article-heading-contrast',
			slug: 'tips-for-cyclists-safety',
			title: 'Tips for Cyclists Safety',
			summary: 'Practical visibility and lane-positioning tips for everyday riders.',
			category_name: 'Safety',
			category_slug: 'safety',
			cover_image_url: null,
			last_revision_number: 1,
			updated_at: '2026-12-20T12:00:00Z',
			estimatedReadMinutes: 4,
			authorProfile: { full_name: '3 Feet Please' },
			keyTakeaways: [],
			headings: [
				{ id: 'overview', level: 1, text: 'Overview' },
				{ id: 'visibility', level: 2, text: 'Be Visible' },
				{ id: 'lane-position', level: 3, text: 'Lane Position' },
				{ id: 'intersections', level: 4, text: 'Intersections' },
				{ id: 'night-riding', level: 5, text: 'Night Riding' },
				{ id: 'checklist', level: 6, text: 'Quick Checklist' }
			],
			bodyHtml: `
				<h1 id="overview">Overview</h1>
				<p>Every heading level inside a Learn guide must stay legible in light and dark modes.</p>
				<h2 id="visibility">Be Visible</h2>
				<p>Use front white and rear red lights after dusk.</p>
				<h3 id="lane-position">Lane Position</h3>
				<p>Ride outside the door zone.</p>
				<h4 id="intersections">Intersections</h4>
				<p>Make eye contact with turning drivers.</p>
				<h5 id="night-riding">Night Riding</h5>
				<p>Add reflective ankle bands or pedal reflectors.</p>
				<h6 id="checklist">Quick Checklist</h6>
				<p>Check tires, brakes, and lights before rolling out.</p>
			`,
			assets: [],
			comments: [
				{
					id: 'comment-1',
					created_at: '2026-12-20T13:00:00Z',
					authorProfile: { full_name: 'Local Rider' },
					bodyHtml: `
						<h1>Comment H1</h1>
						<h2>Comment H2</h2>
						<h3>Comment H3</h3>
						<h4>Comment H4</h4>
						<h5>Comment H5</h5>
						<h6>Comment H6</h6>
						<p>Great reminder about door-zone spacing.</p>
					`
				}
			],
			revisions: []
		},
		relatedArticles: []
	};

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/learn/tips-for-cyclists-safety`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__HEADING_CONTRAST_READY));
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountLearnArticle(payload);
			},
			{ pathname: '/learn/tips-for-cyclists-safety', data: articleData }
		);

		// Expand the Discussion accordion so comment headings are rendered and visible
		await page.locator('#discussion > summary').click();
		await page.waitForFunction(() => Boolean(document.querySelector('#discussion[open]')));

		const darkBody = await auditHeadings(page, '.learn-prose');
		const darkComments = await auditHeadings(page, '#discussion .prose-invert');

		assert.equal(darkBody.isDark, true);
		assert.equal(darkBody.headings.length, 6, 'expected h1..h6 in .learn-prose');
		assert.equal(darkComments.headings.length, 6, 'expected h1..h6 in comment .prose-invert');

		// Switch to light mode (html without .dark)
		await setColorMode(page, false);

		const lightBody = await auditHeadings(page, '.learn-prose');
		const lightComments = await auditHeadings(page, '#discussion .prose-invert');

		assert.equal(lightBody.isDark, false);
		assert.equal(lightBody.colorScheme, 'light');
		assert.ok(lightBody.heroH1, 'expected hero h1 on dynamic Learn article');
		assert.equal(lightBody.heroH1.color, lightBody.tokens.surface950);

		for (const [label, darkReport, lightReport] of /** @type {const} */ ([
			['.learn-prose', darkBody, lightBody],
			['#discussion .prose-invert', darkComments, lightComments]
		])) {
			assert.equal(lightReport.headings.length, 6, `expected 6 headings in ${label}`);
			for (let i = 0; i < lightReport.headings.length; i += 1) {
				const lightHeading = lightReport.headings[i];
				const darkHeading = darkReport.headings[i];
				assert.equal(
					lightHeading.color,
					lightReport.tokens.primary50,
					`expected ${label} ${lightHeading.tag} ("${lightHeading.text}") to compute to --color-primary-50 in light mode`
				);
				assert.equal(
					lightHeading.backgroundColor,
					lightReport.tokens.surface950,
					`expected ${label} ${lightHeading.tag} background to be --color-surface-950 in light mode`
				);
				assert.ok(
					lightHeading.contrastRatio >= 4.5,
					`expected ${label} ${lightHeading.tag} contrast >= 4.5 in light mode, got ${lightHeading.contrastRatio.toFixed(2)}`
				);
				assert.equal(
					darkHeading.color,
					darkReport.tokens.primary50,
					`expected ${label} ${darkHeading.tag} to keep --color-primary-50 in dark mode`
				);
				assert.ok(
					darkHeading.contrastRatio >= 4.5,
					`expected ${label} ${darkHeading.tag} contrast >= 4.5 in dark mode, got ${darkHeading.contrastRatio.toFixed(2)}`
				);
			}
		}
	} finally {
		await context.close();
	}
});

test('static /learn/bike-map-errors body headings keep primary-50 contrast in light and dark modes while hero h1 stays surface-950', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/learn/bike-map-errors`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__HEADING_CONTRAST_READY));
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountBikeMapErrors();
		});

		const search = page.getByRole('searchbox', { name: 'City or state' });
		await search.fill('Portland');
		const rows = page.locator('article .not-prose li');
		assert.deepEqual(await rows.locator('strong').allTextContents(), [
			'Portland, ME',
			'Portland, OR'
		]);
		await search.fill('OR');
		assert.ok((await rows.count()) > 0);
		assert.ok(
			(await rows.locator('strong').allTextContents()).every((name) => name.endsWith(', OR'))
		);
		await search.fill('Philadelphia, PA');
		assert.equal(await rows.locator('a[href="tel:311"]').count(), 1);
		await search.fill('No such city');
		assert.equal(await rows.count(), 0);
		await search.clear();
		const darkReport = await auditHeadings(page, 'article .prose');
		assert.equal(darkReport.isDark, true);
		assert.deepEqual(
			darkReport.headings.map((h) => h.id),
			['compare', 'contacts', 'city', 'report', 'clubs']
		);

		// Switch to light mode (html without .dark)
		await setColorMode(page, false);

		const lightReport = await auditHeadings(page, 'article .prose');
		assert.equal(lightReport.isDark, false);
		assert.equal(lightReport.colorScheme, 'light');
		assert.deepEqual(
			lightReport.headings.map((h) => h.id),
			['compare', 'contacts', 'city', 'report', 'clubs']
		);

		assert.ok(lightReport.heroH1, 'expected hero h1 on /learn/bike-map-errors');
		assert.ok(darkReport.heroH1, 'expected hero h1 in dark mode on /learn/bike-map-errors');
		assert.equal(
			lightReport.heroH1.color,
			lightReport.tokens.surface950,
			'expected hero h1 to stay --color-surface-950 in light mode'
		);
		assert.equal(
			darkReport.heroH1.color,
			darkReport.tokens.surface950,
			'expected hero h1 to stay --color-surface-950 in dark mode'
		);
		assert.ok(
			lightReport.heroH1.contrastRatio >= 4.5,
			`expected hero h1 contrast >= 4.5 in light mode, got ${lightReport.heroH1.contrastRatio.toFixed(2)}`
		);

		for (let i = 0; i < lightReport.headings.length; i += 1) {
			const lightHeading = lightReport.headings[i];
			const darkHeading = darkReport.headings[i];
			assert.equal(
				lightHeading.color,
				lightReport.tokens.primary50,
				`expected #${lightHeading.id} to compute to --color-primary-50 in light mode`
			);
			assert.equal(
				lightHeading.backgroundColor,
				lightReport.tokens.surface950,
				`expected #${lightHeading.id} background to be --color-surface-950 in light mode`
			);
			assert.ok(
				lightHeading.contrastRatio >= 4.5,
				`expected #${lightHeading.id} contrast >= 4.5 in light mode, got ${lightHeading.contrastRatio.toFixed(2)}`
			);
			assert.equal(
				darkHeading.color,
				darkReport.tokens.primary50,
				`expected #${darkHeading.id} to keep --color-primary-50 in dark mode`
			);
			assert.ok(
				darkHeading.contrastRatio >= 4.5,
				`expected #${darkHeading.id} contrast >= 4.5 in dark mode, got ${darkHeading.contrastRatio.toFixed(2)}`
			);
		}
	} finally {
		await context.close();
	}
});
