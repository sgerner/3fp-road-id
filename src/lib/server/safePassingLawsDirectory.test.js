import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import {
	assertEditableLearnArticle,
	buildSafePassingLawsCatalogEntry,
	isProtectedLearnCatalogSlug,
	mergeStaticLearnCatalogEntries,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFE_PASSING_LAWS_SLUG
} from './learnCatalog.js';
import {
	dispatchContextualAssistantRequest,
	inferLearnArticleSlug,
	resolveAssistantDispatch
} from './assistantDispatch.js';
import { buildHybridArticleCandidates } from './learnRecommendations.js';
import { handleLearnSearchRequest, searchLearnArticles } from './learnSearch.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '../../..');

function readRepoFile(relativePath) {
	return readFileSync(resolve(PROJECT_ROOT, relativePath), 'utf8');
}

function createFakeRecommendationSupabase({ articles = [], chunks = [] } = {}) {
	return {
		from(table) {
			if (table === 'learn_articles') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					neq() {
						return this;
					},
					order() {
						return this;
					},
					async limit() {
						return { data: articles, error: null };
					}
				};
			}
			if (table === 'learn_article_chunks') {
				return {
					select() {
						return this;
					},
					in() {
						return this;
					},
					async order() {
						return { data: chunks, error: null };
					}
				};
			}
			throw new Error(`Unexpected table: ${table}`);
		}
	};
}

async function launchChromiumOrSkip(t) {
	const launchArgs = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];
	try {
		return await chromium.launch({
			headless: true,
			args: launchArgs
		});
	} catch (error) {
		if (existsSync('/usr/bin/google-chrome')) {
			return await chromium.launch({
				executablePath: '/usr/bin/google-chrome',
				headless: true,
				args: launchArgs
			});
		}
		const message = error instanceof Error ? error.message : String(error ?? '');
		if (process.env.CI || !message.includes("Executable doesn't exist")) {
			throw error;
		}
		t.skip('Playwright chromium browser is not available');
		return null;
	}
}

let viteServer = null;
let httpServer = null;

before(async () => {
	process.env.PUBLIC_SUPABASE_URL =
		process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co';
	process.env.PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || 'ci-placeholder';

	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/learn/safe-passing-laws');
				},
				state: {}
			};
		`,
		'$app/navigation': `
			export const goto = async (url) => {
				if (typeof window !== 'undefined' && window.history?.replaceState) {
					const next = url instanceof URL ? url.toString() : String(url);
					window.history.replaceState(window.history.state, '', next);
				}
			};
		`,
		'$app/env': `
			export const browser = typeof window !== 'undefined';
			export const dev = true;
			export const building = false;
			export const version = 'test';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
			};
		`,
		'$app/env/private': `
			export const env = {};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
			};
		`,
		'$env/dynamic/private': `
			export const env = {};
		`,
		'virtual:safe-passing-laws-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
			mount(SafePassingLawsPage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`,
		'virtual:microsite-laws-harness': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MicrositePage from '/src/routes/[siteSlug]/+page.svelte';
			mount(MicrositePage, {
				target: document.getElementById('app'),
				props: { data: window.__FIXTURE_DATA }
			});
			window.__TEST_READY = true;
		`
	};

	const harnessHtmlByRoute = {
		'/learn/safe-passing-laws': `<!doctype html>
			<html lang="en" data-theme="3fp" data-color-mode="dark">
				<head>
					<meta charset="utf-8" />
					<meta name="viewport" content="width=device-width, initial-scale=1" />
					<link rel="icon" href="data:," />
				</head>
				<body class="bg-surface-950 text-surface-50">
					<div class="app-shell">
						<main id="main-content" tabindex="-1">
							<div id="app"></div>
						</main>
					</div>
					<script type="module" src="/@id/__x00__virtual:safe-passing-laws-harness"></script>
				</body>
			</html>`,
		'/3feetplease/laws': `<!doctype html>
			<html lang="en" data-theme="3fp">
				<head>
					<meta charset="utf-8" />
					<meta name="viewport" content="width=device-width, initial-scale=1" />
					<link rel="icon" href="data:," />
				</head>
				<body>
					<div id="app"></div>
					<script type="module" src="/@id/__x00__virtual:microsite-laws-harness"></script>
				</body>
			</html>`
	};

	httpServer = http.createServer(async (req, res) => {
		try {
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			const template = harnessHtmlByRoute[reqUrl.pathname];
			if (template) {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/html; charset=utf-8');
				res.end(template);
				return;
			}
			if (!viteServer) {
				res.statusCode = 503;
				res.end('Starting');
				return;
			}
			viteServer.middlewares(req, res, () => {
				res.statusCode = 404;
				res.end('Not found');
			});
		} catch (err) {
			res.statusCode = 500;
			res.end(String(err));
		}
	});

	await new Promise((resolveListen) => httpServer.listen(0, '127.0.0.1', resolveListen));

	viteServer = await createServer({
		root: PROJECT_ROOT,
		cacheDir: join(tmpdir(), `3fp-safe-passing-laws-vite-${process.pid}`),
		configFile: false,
		logLevel: 'error',
		appType: 'custom',
		resolve: {
			alias: {
				'#lib': resolve(PROJECT_ROOT, 'src/lib')
			}
		},
		optimizeDeps: {
			entries: [
				'src/routes/learn/safe-passing-laws/+page.svelte',
				'src/routes/[siteSlug]/+page.svelte'
			]
		},
		plugins: [
			{
				name: 'safe-passing-laws-test-harness',
				enforce: 'pre',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (!id.startsWith('\0')) return null;
					const key = id.slice(1);
					return virtualModules[key] ?? null;
				}
			},
			svelte({ configFile: false, preprocess: vitePreprocess() }),
			tailwindcss()
		],
		server: {
			middlewareMode: true,
			hmr: { server: httpServer }
		}
	});
});

after(async () => {
	if (httpServer) {
		await new Promise((resolveClose) => httpServer.close(resolveClose));
		httpServer = null;
	}
	if (viteServer) {
		await viteServer.close();
		viteServer = null;
	}
});

describe('Learn catalog, search, recommendations, and AI dispatch for safe-passing-laws', () => {
	test('reserves safe-passing-laws in learnCatalog and merges it into static catalog lists', async () => {
		assert.equal(isProtectedLearnCatalogSlug('safe-passing-laws'), true);
		assert.equal(isProtectedLearnCatalogSlug('SAFE-PASSING-LAWS'), true);

		assert.throws(
			() => redirectIfProtectedLearnSlug('safe-passing-laws'),
			/** @param {any} err */ (err) =>
				err?.status === 303 && err?.location === '/learn/safe-passing-laws'
		);

		await assert.rejects(
			() => assertEditableLearnArticle(null, { requestedSlug: 'safe-passing-laws' }),
			/** @param {any} err */ (err) => err?.status === 403
		);

		const formData = new FormData();
		formData.set('title', 'Custom Passing Laws');
		formData.set('bodyMarkdown', 'Attempted wiki overwrite');
		formData.set('slug', 'safe-passing-laws');
		assert.throws(
			() => normalizeLearnPayload(formData),
			/** @param {any} err */ (err) => err?.status === 403
		);

		const entry = buildSafePassingLawsCatalogEntry();
		assert.equal(entry.card.slug, SAFE_PASSING_LAWS_SLUG);
		assert.equal(entry.card.category_slug, 'education');
		assert.ok(entry.chunks.length >= 51, 'creates per-state search chunks');

		const merged = mergeStaticLearnCatalogEntries([], { categorySlug: 'education' });
		assert.deepEqual(
			merged.map((item) => item.slug),
			['safer-cycling-better-messages', 'safe-passing-laws']
		);
		assert.deepEqual(mergeStaticLearnCatalogEntries([], { categorySlug: 'mechanics' }), []);
	});

	test('GET /api/learn/search returns safe-passing-laws with matched state snippets without DB rows', async () => {
		const byStateEvent = {
			url: new URL('https://3fp.org/api/learn/search?q=3+feet+passing+laws+by+state'),
			cookies: {},
			getClientAddress: () => '127.0.0.10',
			request: new Request('https://3fp.org/api/learn/search?q=3+feet+passing+laws+by+state')
		};
		const byStateResponse = await handleLearnSearchRequest(byStateEvent, {
			getClient: async () => ({ user: null, supabase: null })
		});
		assert.equal(byStateResponse.status, 200);
		const byStatePayload = await byStateResponse.json();
		const byStateMatch = byStatePayload.articles.find(
			(article) => article.slug === 'safe-passing-laws'
		);
		assert.ok(byStateMatch, 'returns safe-passing-laws for "3 feet passing laws by state"');
		assert.ok(byStateMatch.matched_snippet.length > 20);

		const utahResult = await searchLearnArticles({
			supabase: null,
			query: 'Utah 3 feet law'
		});
		const utahMatch = utahResult.articles.find((article) => article.slug === 'safe-passing-laws');
		assert.ok(utahMatch, 'returns safe-passing-laws for "Utah 3 feet law"');
		assert.equal(utahMatch.matched_heading, 'Utah (UT)');
		assert.match(utahMatch.matched_snippet, /41-6a-706\.5/);
		assert.match(utahMatch.matched_snippet, /forbids operating a motor vehicle within three feet/i);
	});

	test('Learn recommendations and AI assistant dispatch index and reserve safe-passing-laws', async () => {
		assert.equal(inferLearnArticleSlug('/learn/safe-passing-laws'), '');
		assert.deepEqual(resolveAssistantDispatch({ pathname: '/learn/safe-passing-laws' }), {
			mode: 'learn-library',
			pathname: '/learn/safe-passing-laws'
		});

		const dispatched = await dispatchContextualAssistantRequest({
			event: {
				url: new URL('https://3fp.org/api/ai/assistant'),
				request: new Request('https://3fp.org/api/ai/assistant', { method: 'POST' })
			},
			payload: {
				pathname: '/learn/safe-passing-laws',
				messages: [{ role: 'user', content: 'What is the Utah 3 feet passing law?' }]
			},
			byteLength: 160,
			handlers: {
				learnAi: async () =>
					new Response(
						JSON.stringify({
							answer: 'Check State Safe-Passing Laws for Utah Code § 41-6a-706.5.',
							articles: [
								{
									id: SAFE_PASSING_LAWS_FALLBACK_ID,
									slug: 'safe-passing-laws',
									title: 'State Safe-Passing Laws',
									category_name: 'Education',
									matched_heading: 'Utah (UT)',
									matched_snippet:
										'Utah Code § 41-6a-706.5 forbids operating a motor vehicle within three feet of a moving bicycle.'
								}
							]
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					)
			}
		});
		assert.ok(dispatched);
		const dispatchedBody = await dispatched.json();
		assert.equal(dispatchedBody.mode, 'learn-library');
		assert.equal(dispatchedBody.recommendations[0].url, '/learn/safe-passing-laws');
		assert.equal(dispatchedBody.recommendations[0].articleId, null);
		assert.match(dispatchedBody.recommendations[0].subtitle, /Utah \(UT\)/);

		const hybrid = await buildHybridArticleCandidates({
			supabase: createFakeRecommendationSupabase(),
			queryText: 'What is the Utah 3 feet safe-passing law?',
			locationHint: 'Salt Lake City, UT'
		});
		const candidate = hybrid.candidates.find((entry) => entry.article.slug === 'safe-passing-laws');
		assert.ok(candidate, 'includes safe-passing-laws in hybrid AI/recommendation candidates');
		assert.equal(candidate.best_chunk_heading, 'Utah (UT)');
		assert.match(candidate.best_chunk_text, /41-6a-706\.5/);
	});
});

describe('Entry points, navigation restraint, server load, and sitemap', () => {
	test('links /learn/safe-passing-laws from / and /learn without adding top-level navigationItems', () => {
		const layoutSource = readRepoFile('src/routes/+layout.svelte');
		const navMatch = layoutSource.match(/const navigationItems = \[([\s\S]*?)\];/);
		assert.ok(navMatch, 'locates navigationItems in +layout.svelte');
		const navHrefs = [...navMatch[1].matchAll(/href:\s*'([^']+)'/g)].map((m) => m[1]);
		assert.deepEqual(navHrefs, [
			'/',
			'/ride',
			'/groups',
			'/volunteer',
			'/learn',
			'/get-involved',
			'/roadid',
			'/merch'
		]);
		assert.equal(navHrefs.includes('/learn/safe-passing-laws'), false);

		const homeSource = readRepoFile('src/routes/+page.svelte');
		assert.match(homeSource, /href="\/learn\/safe-passing-laws"/);

		const learnIndexSource = readRepoFile('src/routes/learn/+page.svelte');
		assert.match(learnIndexSource, /href="\/learn\/safe-passing-laws"/);

		const lawsPageSource = readRepoFile('src/routes/learn/safe-passing-laws/+page.svelte');
		assert.equal(
			/\brounded(?:-[a-z0-9[\]]+)?\b/.test(lawsPageSource),
			false,
			'/learn/safe-passing-laws uses strictly rectangular Lane Lines geometry (zero rounded-* classes)'
		);
	});

	test('/learn/safe-passing-laws/+page.server.js resolves US visitor state and sets private cache header', async () => {
		const { load } = await viteServer.ssrLoadModule(
			'/src/routes/learn/safe-passing-laws/+page.server.js'
		);

		const headers = {};
		const usData = await load({
			locals: {
				visitorLocation: {
					country: 'US',
					stateRegion: 'UT',
					city: 'Salt Lake City',
					label: 'Salt Lake City, UT'
				}
			},
			url: new URL('https://3fp.org/learn/safe-passing-laws'),
			setHeaders: (next) => Object.assign(headers, next)
		});
		assert.equal(usData.visitorStateCode, 'UT');
		assert.equal(usData.visitorLocationLabel, 'Salt Lake City, UT');
		assert.equal(headers['cache-control'], 'private, no-store');
		assert.equal(usData.article.slug, 'safe-passing-laws');
		assert.equal(usData.canEdit, false);

		const intlHeaders = {};
		const intlData = await load({
			locals: {
				visitorLocation: {
					country: 'AU',
					stateRegion: 'WA',
					city: 'Perth',
					label: 'Perth, WA'
				}
			},
			url: new URL('https://3fp.org/learn/safe-passing-laws'),
			setHeaders: (next) => Object.assign(intlHeaders, next)
		});
		assert.equal(intlData.visitorStateCode, '');
		assert.equal(intlHeaders['cache-control'], undefined);
	});

	test('GET /sitemap.xml includes both /learn/safe-passing-laws and /3feetplease/laws', async () => {
		const { GET } = await viteServer.ssrLoadModule('/src/routes/sitemap.xml/+server.js');
		const response = await GET({
			fetch: async () => new Response('[]', { status: 200 }),
			url: new URL('https://3fp.org/sitemap.xml')
		});
		assert.equal(response.status, 200);
		const xml = await response.text();
		assert.match(xml, /<loc>https:\/\/3fp\.org\/learn\/safe-passing-laws<\/loc>/);
		assert.match(xml, /<loc>https:\/\/3fp\.org\/3feetplease\/laws<\/loc>/);
	});
});

describe('Interactive browser behavior on /learn/safe-passing-laws and /3feetplease/laws', () => {
	test('supports URL state (?state=UT, #utah), postal-code lookup, visitor quick-jump, square styling, and 44px touch targets', async (t) => {
		const browser = await launchChromiumOrSkip(t);
		if (!browser) return;

		try {
			const address = httpServer.address();
			const baseUrl = `http://127.0.0.1:${address.port}`;

			// 1. Mobile coarse-pointer checks + ?state=UT URL state on /learn/safe-passing-laws
			const mobileContext = await browser.newContext({
				viewport: { width: 390, height: 844 },
				hasTouch: true,
				isMobile: true
			});
			const page = await mobileContext.newPage();
			const pageErrors = [];
			const consoleErrors = [];
			page.on('pageerror', (err) => pageErrors.push(err.message));
			page.on('console', (msg) => {
				if (msg.type() === 'error') consoleErrors.push(msg.text());
			});
			await page.addInitScript(() => {
				/** @type {any} */ (window).__FIXTURE_DATA = {
					visitorStateCode: 'CO',
					visitorLocationLabel: 'Denver, CO',
					siteOrigin: 'https://3fp.org',
					article: {
						slug: 'safe-passing-laws',
						title: 'State Safe-Passing Laws',
						category_slug: 'education',
						category_name: 'Education'
					},
					canEdit: false
				};
			});

			await page.goto(`${baseUrl}/learn/safe-passing-laws?state=UT`, {
				waitUntil: 'domcontentloaded'
			});
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true, null, {
				timeout: 15000
			});
			assert.deepEqual(pageErrors, [], `pageErrors: ${pageErrors.join('; ')}`);

			// Verify ?state=UT filters to Utah and opens its <details> panel with fixed statutory text
			const utahOpen = await page.locator('details#utah').evaluate((el) => el.hasAttribute('open'));
			assert.equal(utahOpen, true, '?state=UT opens details#utah');
			assert.equal(await page.locator('details[id]').count(), 1);
			const utahText = await page.locator('details#utah').innerText();
			assert.match(utahText, /Utah Code § 41-6a-706\.5/);
			assert.match(utahText, /forbids operating a motor vehicle within three feet/i);

			// Verify Lane Lines rectangular geometry (0px border-radius) & 44px touch targets
			const geometryCheck = await page.evaluate(() => {
				const elements = document.querySelectorAll('a, button, input, details, header, section');
				const rounded = [];
				for (const el of elements) {
					const radius = getComputedStyle(el).borderRadius;
					if (radius && radius !== '0px') {
						rounded.push(`${el.tagName}.${el.className}: ${radius}`);
					}
				}
				const interactive = document.querySelectorAll(
					'#laws-directory button, #laws-directory input, #laws-directory details[open] a'
				);
				const undersized = [];
				for (const el of interactive) {
					const rect = el.getBoundingClientRect();
					if (rect.width > 0 && rect.height > 0 && rect.height < 43.5) {
						undersized.push(`${el.tagName}: ${rect.height}`);
					}
				}
				return {
					rounded,
					undersized,
					horizontalOverflow:
						document.documentElement.scrollWidth > document.documentElement.clientWidth
				};
			});
			assert.deepEqual(geometryCheck.rounded, []);
			assert.deepEqual(geometryCheck.undersized, []);
			assert.equal(geometryCheck.horizontalOverflow, false);

			// Verify visitor quick-jump opens Colorado while keeping all 51 jurisdictions browsable
			await page.getByRole('link', { name: /Jump to Colorado \(CO\)/i }).click();
			assert.equal(await page.locator('details[id]').count(), 51);
			assert.equal(
				await page.locator('details#colorado').evaluate((el) => el.hasAttribute('open')),
				true
			);
			assert.match(page.url(), /#colorado$/);

			// Verify typing a 2-letter postal code ("AZ") isolates Arizona, opens its details, and updates URL
			const searchInput = page.locator('#laws-search');
			await searchInput.fill('AZ');
			assert.equal(await page.locator('details[id]').count(), 1);
			assert.equal(
				await page.locator('details#arizona').evaluate((el) => el.hasAttribute('open')),
				true
			);
			assert.match(page.url(), /\?state=AZ#arizona$/);

			// Verify #utah anchor navigation on /learn/safe-passing-laws#utah opens Utah while keeping 51 browsable
			await page.goto(`${baseUrl}/learn/safe-passing-laws#utah`, { waitUntil: 'networkidle' });
			await page.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
			assert.equal(await page.locator('details[id]').count(), 51);
			assert.equal(
				await page.locator('details#utah').evaluate((el) => el.hasAttribute('open')),
				true
			);

			await mobileContext.close();

			// 2. Verify /3feetplease/laws?state=UT#utah and postal-code filtering on microsite
			const micrositeContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const micrositePage = await micrositeContext.newPage();
			const siteConfig = buildThreeFeetPleaseSite({
				group: { slug: '3-feet-please', name: '3 Feet Please' }
			});
			const lawsSitePage = siteConfig.site_pages.find((p) => p.slug === 'laws');
			await micrositePage.addInitScript(
				({ config, currentPage }) => {
					/** @type {any} */ (window).__FIXTURE_DATA = {
						site: {
							basePath: '/3feetplease',
							group: {
								id: '3fp-group',
								slug: '3-feet-please',
								name: '3 Feet Please',
								tagline: 'Cycling is freedom'
							},
							siteConfig: config,
							rides: [],
							volunteerEvents: [],
							newsPosts: [],
							assetBuckets: [],
							photoBucket: null,
							instagramPosts: [],
							taxonomy: { audiences: [], disciplines: [], skills: [] }
						},
						currentPage
					};
				},
				{ config: siteConfig, currentPage: lawsSitePage }
			);

			await micrositePage.goto(`${baseUrl}/3feetplease/laws?state=UT#utah`, {
				waitUntil: 'networkidle'
			});
			await micrositePage.waitForFunction(() => /** @type {any} */ (window).__TEST_READY === true);
			assert.equal(await micrositePage.locator('details.law-entry').count(), 1);
			assert.equal(
				await micrositePage.locator('details#utah').evaluate((el) => el.hasAttribute('open')),
				true
			);

			const micrositeSearch = micrositePage.locator('.laws-directory-search input[type="search"]');
			await micrositeSearch.fill('IN');
			assert.equal(await micrositePage.locator('details.law-entry').count(), 1);
			assert.equal(
				await micrositePage.locator('details#indiana').evaluate((el) => el.hasAttribute('open')),
				true
			);

			await micrositeContext.close();
		} finally {
			await browser.close();
		}
	});
});
