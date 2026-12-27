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
import { extractMarkdownHeadings, renderLearnMarkdown } from '../learn/markdown.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

/** @type {import('playwright').Browser | null} */
let sharedBrowser = null;
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let sharedHarness = null;
/** @type {Record<string, any> | null} */
let policyAuditData = null;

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

before(async () => {
	const policyAuditMarkdown = readFileSync(
		resolve(ROOT_DIR, 'docs/3ftwiki/policies/complete-streets/policy-audit.md'),
		'utf8'
	)
		.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
		.trim();
	const headings = extractMarkdownHeadings(policyAuditMarkdown);
	const bodyHtml = await renderLearnMarkdown(policyAuditMarkdown, { headings });

	policyAuditData = {
		currentUser: null,
		canEdit: false,
		siteOrigin: 'https://3fp.org',
		article: {
			id: 'article-policy-audit-template',
			slug: 'policy-audit-template',
			title: 'Policy Audit Template',
			summary: 'Complete Streets policy audit scoring template.',
			category_name: 'Advocacy & Policy',
			category_slug: 'advocacy-policy',
			cover_image_url: null,
			last_revision_number: 1,
			updated_at: '2026-03-15T12:00:00Z',
			estimatedReadMinutes: 5,
			authorProfile: { full_name: '3 Feet Please' },
			keyTakeaways: [],
			headings,
			bodyHtml,
			assets: [],
			comments: [],
			revisions: []
		},
		relatedArticles: []
	};

	const clientCacheDir = mkdtempSync(join(tmpdir(), 'learn-table-a11y-vite-'));

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/learn/policy-audit-template');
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
		'virtual:learn-table-a11y-harness': `
			import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
			import '/src/app.css';
			import RootLayout from '/src/routes/+layout.svelte';
			import LearnLayout from '/src/routes/learn/+layout.svelte';
			import LearnArticlePage from '/src/routes/learn/[slug]/+page.svelte';
			import GroupNewsArchiveView from '/src/lib/components/groups/GroupNewsArchiveView.svelte';
			import ResponsiveTableScroll from '/src/lib/components/ui/ResponsiveTableScroll.svelte';

			let activeInstance = null;

			globalThis.__mountPolicyAudit = async ({ pathname, data }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';
				window.scrollTo(0, 0);
				window.history.replaceState(null, '', pathname);
				globalThis.__ROUTE_HREF = new URL(pathname, window.location.origin).href;
				globalThis.__PAGE_DATA = data;

				const pageSnippet = createRawSnippet(() => ({
					render: () => '<div data-learn-leaf></div>',
					setup(target) {
						const leaf = mount(LearnArticlePage, { target, props: { data, form: null } });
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
			};

			globalThis.__mountResponsiveScrollDemo = async ({ label }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';

				const tableSnippet = createRawSnippet(() => ({
					render: () => \`
						<table style="min-width: 720px; width: 100%; border-collapse: collapse;">
							<caption class="sr-only">Monthly performance</caption>
							<thead>
								<tr>
									<th scope="col">Month</th>
									<th scope="col">Income</th>
									<th scope="col">Expenses</th>
									<th scope="col">Net</th>
								</tr>
							</thead>
							<tbody>
								<tr>
									<th scope="row">January</th>
									<td>$1,200.00</td>
									<td>$400.00</td>
									<td>$800.00</td>
								</tr>
							</tbody>
						</table>
					\`
				}));

				flushSync(() => {
					activeInstance = mount(ResponsiveTableScroll, {
						target: appTarget,
						props: { label, children: tableSnippet }
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			globalThis.__mountGroupNewsArchiveDemo = async ({ post }) => {
				const appTarget = document.getElementById('app');
				if (activeInstance) {
					unmount(activeInstance);
					activeInstance = null;
				}
				appTarget.innerHTML = '';

				flushSync(() => {
					activeInstance = mount(GroupNewsArchiveView, {
						target: appTarget,
						props: {
							variant: 'group',
							posts: [post],
							openPost: post,
							initialOpenSlug: post.slug,
							totalCount: 1,
							page: 1,
							pageSize: 24,
							baseHref: '/groups/bike-tempe/news?'
						}
					});
				});

				await tick();
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			};

			window.__TABLE_A11Y_READY = true;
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
				name: 'learn-table-a11y-virtuals',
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
				input: 'virtual:learn-table-a11y-harness',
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

test('policy-audit-template exposes native table role, 4 scoped columnheaders, zero duplicate prefixes, and bounded mobile scroll at 1280x800, 375x667, and 320x568', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness || !policyAuditData) return;

	const viewports = [
		{ name: 'desktop', width: 1280, height: 800, expectOverflow: false },
		{ name: 'mobile-375', width: 375, height: 667, expectOverflow: true },
		{ name: 'mobile-320', width: 320, height: 568, expectOverflow: true }
	];

	for (const vp of viewports) {
		const context = await browser.newContext({
			viewport: { width: vp.width, height: vp.height }
		});
		const page = await context.newPage();

		try {
			await page.goto(`${sharedHarness.origin}/learn/policy-audit-template`, {
				waitUntil: 'domcontentloaded'
			});
			await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TABLE_A11Y_READY));
			await page.evaluate(
				async (payload) => {
					await /** @type {any} */ (window).__mountPolicyAudit(payload);
				},
				{ pathname: '/learn/policy-audit-template', data: policyAuditData }
			);

			const tables = page.getByRole('table');
			assert.equal(await tables.count(), 1, `expected 1 table role at ${vp.name}`);

			const columnHeaders = tables.first().getByRole('columnheader');
			assert.equal(await columnHeaders.count(), 4, `expected 4 columnheader roles at ${vp.name}`);
			assert.deepEqual(
				(await columnHeaders.allTextContents()).map((text) => text.trim()),
				[
					'Document Type',
					'Relevant Document Names (Example)',
					'Overall Relevance Score (Average)',
					'Summary of Relevance (Brief)'
				]
			);

			const metrics = await page.evaluate(() => {
				const wrap = document.querySelector('.learn-table-wrap');
				const scrollBox = document.querySelector('.learn-table-scroll');
				const cue = document.querySelector('.learn-table-cue');
				const table = document.querySelector('.learn-table-scroll > table');
				const ths = Array.from(table?.querySelectorAll('th') ?? []);
				const tds = Array.from(table?.querySelectorAll('td') ?? []);

				const pseudoBeforePrefixes = tds
					.map((td) => getComputedStyle(td, '::before').content)
					.filter((content) => content && content !== 'none' && content !== 'normal');

				return {
					docScrollWidth: document.documentElement.scrollWidth,
					innerWidth: window.innerWidth,
					tableDisplay: table ? getComputedStyle(table).display : null,
					hasDataStackable: Boolean(table?.hasAttribute('data-stackable')),
					dataLabelCount: tds.filter((td) => td.hasAttribute('data-label')).length,
					pseudoBeforePrefixCount: pseudoBeforePrefixes.length,
					thScopes: ths.map((th) => th.getAttribute('scope')),
					wrapOverflowing: wrap?.getAttribute('data-overflowing'),
					wrapCanScrollRight: wrap?.getAttribute('data-can-scroll-right'),
					scrollTabindex: scrollBox?.getAttribute('tabindex'),
					scrollRole: scrollBox?.getAttribute('role'),
					scrollAriaLabel: scrollBox?.getAttribute('aria-label'),
					scrollOverflowWidth: scrollBox ? scrollBox.scrollWidth - scrollBox.clientWidth : 0,
					cueAriaHidden: cue?.getAttribute('aria-hidden'),
					cueDisplay: cue ? getComputedStyle(cue).display : null
				};
			});

			assert.equal(metrics.tableDisplay, 'table', `expected display: table at ${vp.name}`);
			assert.equal(metrics.hasDataStackable, false, `expected no data-stackable at ${vp.name}`);
			assert.equal(metrics.dataLabelCount, 0, `expected 0 data-label cells at ${vp.name}`);
			assert.equal(
				metrics.pseudoBeforePrefixCount,
				0,
				`expected 0 ::before cell prefixes at ${vp.name}`
			);
			assert.deepEqual(metrics.thScopes, ['col', 'col', 'col', 'col']);
			assert.equal(metrics.cueAriaHidden, 'true');

			if (vp.expectOverflow) {
				assert.ok(
					metrics.docScrollWidth <= metrics.innerWidth,
					`page overflowed horizontally at ${vp.name}: scrollWidth=${metrics.docScrollWidth} > innerWidth=${metrics.innerWidth}`
				);
				assert.ok(
					metrics.scrollOverflowWidth > 1,
					`expected table scroll box to overflow horizontally at ${vp.name}`
				);
				assert.equal(metrics.wrapOverflowing, 'true');
				assert.equal(metrics.wrapCanScrollRight, 'true');
				assert.equal(metrics.scrollTabindex, '0');
				assert.equal(metrics.scrollRole, 'region');
				assert.ok(metrics.scrollAriaLabel && metrics.scrollAriaLabel.length > 0);
				assert.equal(metrics.cueDisplay, 'block');
			}

			if (process.env.CAPTURE_TABLE_SCREENSHOTS === '1' && vp.name !== 'mobile-320') {
				const wrapLocator = page.locator('.learn-table-wrap').first();
				await wrapLocator.scrollIntoViewIfNeeded();
				await page.screenshot({
					path: `/tmp/policy-audit-${vp.name}.png`,
					fullPage: false
				});
			}
		} finally {
			await context.close();
		}
	}
});

test('ResponsiveTableScroll exposes region semantics and cue only when overflowing', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness) return;

	const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
	const page = await context.newPage();

	try {
		await page.goto(`${sharedHarness.origin}/`, { waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TABLE_A11Y_READY));
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountResponsiveScrollDemo({
				label: 'Monthly performance summary'
			});
		});

		const overflowingState = await page.evaluate(() => {
			const wrap = document.querySelector('.responsive-table-wrap');
			const scrollBox = document.querySelector('.responsive-table-scroll');
			const cue = document.querySelector('.responsive-table-cue');
			return {
				overflowing: wrap?.getAttribute('data-overflowing'),
				canScrollRight: wrap?.getAttribute('data-can-scroll-right'),
				tabindex: scrollBox?.getAttribute('tabindex'),
				role: scrollBox?.getAttribute('role'),
				ariaLabel: scrollBox?.getAttribute('aria-label'),
				cueAriaHidden: cue?.getAttribute('aria-hidden')
			};
		});

		assert.equal(overflowingState.overflowing, 'true');
		assert.equal(overflowingState.canScrollRight, 'true');
		assert.equal(overflowingState.tabindex, '0');
		assert.equal(overflowingState.role, 'region');
		assert.equal(overflowingState.ariaLabel, 'Monthly performance summary');
		assert.equal(overflowingState.cueAriaHidden, 'true');

		await page.setViewportSize({ width: 1280, height: 800 });
		await page.waitForFunction(() => {
			const wrap = document.querySelector('.responsive-table-wrap');
			return wrap?.getAttribute('data-overflowing') === 'false';
		});

		const desktopState = await page.evaluate(() => {
			const scrollBox = document.querySelector('.responsive-table-scroll');
			return {
				tabindex: scrollBox?.getAttribute('tabindex'),
				role: scrollBox?.getAttribute('role'),
				ariaLabel: scrollBox?.getAttribute('aria-label')
			};
		});

		assert.equal(desktopState.tabindex, null);
		assert.equal(desktopState.role, null);
		assert.equal(desktopState.ariaLabel, null);
	} finally {
		await context.close();
	}
});

test('club and admin views expose scoped table headers with zero headerless tables', () => {
	const accountingSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/groups/[slug]/manage/accounting/+page.svelte'),
		'utf8'
	);
	assert.match(accountingSource, /<ResponsiveTableScroll label="Monthly performance summary">/);
	assert.match(accountingSource, /<th\s+scope="col"[^>]*>\s*Month\s*<\/th\s*>/);
	assert.match(accountingSource, /<th\s+scope="col"[^>]*>\s*Income\s*<\/th\s*>/);
	assert.match(accountingSource, /<th\s+scope="col"[^>]*>\s*Expenses\s*<\/th\s*>/);
	assert.match(accountingSource, /<th\s+scope="col"[^>]*>\s*Net\s*<\/th\s*>/);
	assert.match(accountingSource, /<th\s+scope="row"/);

	const signupSource = readFileSync(
		resolve(ROOT_DIR, 'src/lib/components/volunteer/manage/SignupManagement.svelte'),
		'utf8'
	);
	const rosterTableMatch = signupSource.match(
		/<div class="printable-roster-table">[\s\S]*?<table[\s\S]*?<\/table>/
	);
	assert.ok(rosterTableMatch, 'expected printable roster table');
	const rosterTable = rosterTableMatch[0];
	assert.match(rosterTable, /<caption class="sr-only">/);
	const rosterThMatches = rosterTable.match(/<th\b[^>]*>/g) ?? [];
	assert.equal(
		rosterThMatches.length,
		6,
		'expected 6 column headers in printable volunteer roster'
	);
	for (const thTag of rosterThMatches) {
		assert.match(thTag, /\bscope="col"/);
	}

	const ridesImportSource = readFileSync(
		resolve(ROOT_DIR, 'src/routes/admin/rides/import/+page.svelte'),
		'utf8'
	);
	assert.match(ridesImportSource, /<ResponsiveTableScroll label="Inserted rides">/);
	assert.match(ridesImportSource, /<th\s+scope="col"/);
});

test('overflowing .learn-prose pre and .news-prose pre/table expose keyboard scroll region semantics, focus-visible outlines, and desktop cleanup', async (t) => {
	const browser = await getSharedBrowserOrSkip(t);
	if (!browser || !sharedHarness || !policyAuditData) return;

	const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
	const page = await context.newPage();

	try {
		// 1. Learn article with an overflowing <pre> block (white-space: pre forces horizontal overflow)
		const preArticleData = {
			...policyAuditData,
			article: {
				...policyAuditData.article,
				slug: 'pre-overflow-demo',
				title: 'Pre Overflow Demo',
				bodyHtml: `
					<h2 id="sample-script">Sample Command</h2>
					<pre style="white-space: pre;"><code style="white-space: pre;">curl -sS https://3fp.org/api/v1/corridors/complete-streets-policy-audit-export --header "Accept: application/json" --output complete-streets-audit.json</code></pre>
				`
			}
		};

		await page.goto(`${sharedHarness.origin}/learn/pre-overflow-demo`, {
			waitUntil: 'domcontentloaded'
		});
		await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__TABLE_A11Y_READY));
		await page.evaluate(
			async (payload) => {
				await /** @type {any} */ (window).__mountPolicyAudit(payload);
			},
			{ pathname: '/learn/pre-overflow-demo', data: preArticleData }
		);

		await page.waitForFunction(() => {
			const pre = document.querySelector('.learn-prose pre');
			return pre?.getAttribute('data-overflowing') === 'true';
		});

		const learnPreState = await page.evaluate(() => {
			const pre = document.querySelector('.learn-prose pre');
			return {
				tabindex: pre?.getAttribute('tabindex'),
				role: pre?.getAttribute('role'),
				ariaLabel: pre?.getAttribute('aria-label'),
				overflowing: pre?.getAttribute('data-overflowing')
			};
		});
		assert.equal(learnPreState.tabindex, '0');
		assert.equal(learnPreState.role, 'region');
		assert.equal(learnPreState.ariaLabel, 'Scrollable code block: Sample Command');
		assert.equal(learnPreState.overflowing, 'true');

		// Keyboard focus + focus-visible outline + ArrowRight scrolling
		await page.locator('.learn-copy-btn').focus();
		await page.keyboard.press('Tab');
		const learnPreFocus = await page.evaluate(() => {
			const pre = document.querySelector('.learn-prose pre');
			const style = pre ? getComputedStyle(pre) : null;
			return {
				isActive: document.activeElement === pre,
				matchesFocusVisible: Boolean(pre?.matches(':focus-visible')),
				outlineStyle: style?.outlineStyle,
				outlineWidth: parseFloat(style?.outlineWidth || '0')
			};
		});
		assert.equal(learnPreFocus.isActive, true);
		assert.equal(learnPreFocus.matchesFocusVisible, true);
		assert.notEqual(learnPreFocus.outlineStyle, 'none');
		assert.ok(learnPreFocus.outlineWidth >= 2);
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(() => {
			const pre = document.querySelector('.learn-prose pre');
			return Boolean(pre && pre.scrollLeft > 0);
		});

		// 2. GroupNewsArchiveView .news-prose overflowing pre and table
		await page.setViewportSize({ width: 320, height: 568 });
		await page.evaluate(async () => {
			await /** @type {any} */ (window).__mountGroupNewsArchiveDemo({
				post: {
					id: 'news-1',
					slug: 'corridor-update',
					title: 'Corridor Update',
					summary: 'Latest corridor metrics and sample export.',
					published_at: '2026-03-15T12:00:00Z',
					bodyHtml: `
						<p>Wide code sample and data table:</p>
						<pre style="white-space: pre;">corridor_id=mill-ave-northbound-segment-04&amp;buffer_width_ft=5&amp;speed_limit_mph=25&amp;audit_status=verified</pre>
						<table style="display: block; width: 100%; overflow-x: auto;">
							<thead>
								<tr>
									<th style="min-width: 140px;">Corridor</th>
									<th style="min-width: 140px;">Protected Buffer</th>
									<th style="min-width: 140px;">Signal Timing</th>
									<th style="min-width: 140px;">Audit Status</th>
								</tr>
							</thead>
							<tbody>
								<tr>
									<td>Mill Ave</td>
									<td>5 ft</td>
									<td>Leading bike interval</td>
									<td>Verified</td>
								</tr>
							</tbody>
						</table>
					`
				}
			});
		});

		await page.waitForFunction(() => {
			const pre = document.querySelector('.news-prose pre');
			const table = document.querySelector('.news-prose table');
			return (
				pre?.getAttribute('data-overflowing') === 'true' &&
				table?.getAttribute('data-overflowing') === 'true'
			);
		});

		const newsState = await page.evaluate(() => {
			const pre = document.querySelector('.news-prose pre');
			const table = document.querySelector('.news-prose table');
			return {
				pre: {
					tabindex: pre?.getAttribute('tabindex'),
					role: pre?.getAttribute('role'),
					ariaLabel: pre?.getAttribute('aria-label')
				},
				table: {
					tabindex: table?.getAttribute('tabindex'),
					role: table?.getAttribute('role'),
					ariaLabel: table?.getAttribute('aria-label')
				}
			};
		});
		assert.equal(newsState.pre.tabindex, '0');
		assert.equal(newsState.pre.role, 'region');
		assert.match(newsState.pre.ariaLabel || '', /Scrollable code block.*Corridor Update/);
		assert.equal(newsState.table.tabindex, '0');
		assert.equal(newsState.table.role, 'region');
		assert.match(newsState.table.ariaLabel || '', /Scrollable table.*Corridor Update/);

		// Desktop viewport: fitting prose pre/table omit tabindex, role, aria-label
		await page.setViewportSize({ width: 1440, height: 800 });
		await page.waitForFunction(() => {
			const pre = document.querySelector('.news-prose pre');
			const table = document.querySelector('.news-prose table');
			return (
				pre?.getAttribute('data-overflowing') === 'false' &&
				table?.getAttribute('data-overflowing') === 'false'
			);
		});
		const desktopNewsState = await page.evaluate(() => {
			const pre = document.querySelector('.news-prose pre');
			const table = document.querySelector('.news-prose table');
			return {
				pre: {
					tabindex: pre?.getAttribute('tabindex'),
					role: pre?.getAttribute('role'),
					ariaLabel: pre?.getAttribute('aria-label')
				},
				table: {
					tabindex: table?.getAttribute('tabindex'),
					role: table?.getAttribute('role'),
					ariaLabel: table?.getAttribute('aria-label')
				}
			};
		});
		assert.deepEqual(desktopNewsState.pre, { tabindex: null, role: null, ariaLabel: null });
		assert.deepEqual(desktopNewsState.table, { tabindex: null, role: null, ariaLabel: null });
	} finally {
		await context.close();
	}
});
