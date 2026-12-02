import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer } from 'vite';
import { buildModeRequestBody } from '../ai/assistantHelpers.js';
import { buildLearnCardExcerpt } from '../learn/readingAid.js';
import {
	THREE_FEET_LAWS,
	applyLawDirectoryUrlState,
	filterAndRankThreeFeetLaws,
	parseLawDirectoryUrlState
} from '../microsites/laws.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';
import { dispatchContextualAssistantRequest } from './assistantDispatch.js';
import { rankLearnNavigationCandidates } from './learnAiCore.js';
import {
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFE_PASSING_LAWS_SLUG,
	assertEditableLearnArticle,
	buildSafePassingLawsCatalogEntry,
	isProtectedLearnCatalogSlug,
	mergeStaticLearnCatalogEntries,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	shouldSkipArticleFeedbackInsert
} from './learnCatalog.js';
import { buildHybridArticleCandidates } from './learnRecommendations.js';
import {
	extractMatchedSnippet,
	handleLearnSearchRequest,
	searchLearnArticles
} from './learnSearch.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '../../..');
const SAFE_PASSING_LAWS_VITE_CACHE_DIR = resolve(
	PROJECT_ROOT,
	'node_modules/.vite-safe-passing-laws-test'
);

function readRepoFile(relativePath) {
	return readFileSync(resolve(PROJECT_ROOT, relativePath), 'utf8');
}

function setTestUrl(url) {
	globalThis.__SAFE_PASSING_TEST_URL = url;
}

function findElements(node, predicate, acc = []) {
	if (!node) return acc;
	if ((node.type === 'tag' || node.type === 'script') && predicate(node)) {
		acc.push(node);
	}
	for (const child of node.children || []) {
		findElements(child, predicate, acc);
	}
	return acc;
}

function getElementText(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (node.type === 'tag' || node.type === 'script') {
		if (node.attribs?.['aria-hidden'] === 'true') return '';
		return (node.children || []).map(getElementText).join('');
	}
	return '';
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
					ilike() {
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

/** @type {import('vite').ViteDevServer | null} */
let viteServer = null;
/** @type {any} */
let render = null;

/**
 * @param {string} moduleId
 */
function ssrLoad(moduleId) {
	assert.ok(viteServer, 'expected Vite SSR server to be initialized');
	return viteServer.ssrLoadModule(moduleId);
}

before(async () => {
	process.env.PUBLIC_SUPABASE_URL =
		process.env.PUBLIC_SUPABASE_URL || 'https://ci-placeholder.supabase.co';
	process.env.PUBLIC_SUPABASE_ANON_KEY = process.env.PUBLIC_SUPABASE_ANON_KEY || 'ci-placeholder';

	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__SAFE_PASSING_TEST_URL ?? 'https://3fp.org/learn/safe-passing-laws');
				},
				state: {},
				params: {}
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const afterNavigate = () => {};
			export const beforeNavigate = () => {};
			export const replaceState = () => {};
		`,
		'$app/env': `
			export const browser = false;
			export const dev = false;
			export const building = false;
			export const version = 'test';
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
				PUBLIC_URL_BASE: 'https://3fp.org'
			};
		`,
		'$app/env/private': `
			export const env = {};
		`,
		'$env/static/public': `
			export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$env/dynamic/public': `
			export const env = {
				PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
				PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder',
				PUBLIC_URL_BASE: 'https://3fp.org'
			};
		`,
		'$env/dynamic/private': `
			export const env = {};
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
		`,
		'#lib/server/supabaseClient': `
			function createEmptyQuery() {
				const query = {
					select() { return query; },
					eq() { return query; },
					neq() { return query; },
					in() { return query; },
					not() { return query; },
					order() { return query; },
					limit() { return Promise.resolve({ data: [], error: null }); },
					maybeSingle() { return Promise.resolve({ data: null, error: null }); },
					then(onFulfilled, onRejected) {
						return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
					}
				};
				return query;
			}
			const emptyClient = { from() { return createEmptyQuery(); } };
			export const createServiceSupabaseClient = () => emptyClient;
			export const createRequestSupabaseClient = () => emptyClient;
		`
	};

	viteServer = await createServer({
		root: PROJECT_ROOT,
		cacheDir: SAFE_PASSING_LAWS_VITE_CACHE_DIR,
		configFile: false,
		logLevel: 'error',
		appType: 'custom',
		resolve: {
			alias: {
				'#lib': resolve(PROJECT_ROOT, 'src/lib')
			}
		},
		optimizeDeps: {
			noDiscovery: true
		},
		plugins: [
			{
				name: 'safe-passing-laws-ssr-stubs',
				enforce: 'pre',
				resolveId(id) {
					const normalizedId = id.endsWith('.js') ? id.slice(0, -3) : id;
					if (id in virtualModules) return `\0${id}`;
					if (
						normalizedId === '#lib/server/supabaseClient' ||
						normalizedId.endsWith('/src/lib/server/supabaseClient')
					) {
						return '\0#lib/server/supabaseClient';
					}
					return null;
				},
				load(id) {
					if (!id.startsWith('\0')) return null;
					const key = id.slice(1);
					return virtualModules[key] ?? null;
				}
			},
			svelte({ configFile: false, preprocess: vitePreprocess() })
		],
		server: {
			middlewareMode: true,
			hmr: false,
			ws: false,
			watch: null
		}
	});

	const svelteServer = await viteServer.ssrLoadModule('svelte/server');
	render = svelteServer.render;
});

after(async () => {
	delete globalThis.__SAFE_PASSING_TEST_URL;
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
		assert.match(
			utahMatch.matched_snippet,
			/knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
		);
		assert.doesNotMatch(
			utahMatch.matched_snippet,
			/forbids operating a motor vehicle within three feet|requiring drivers to leave at least three feet/i
		);

		const coloradoResult = await searchLearnArticles({
			supabase: null,
			query: 'Colorado 3 feet law'
		});
		const coloradoMatch = coloradoResult.articles.find(
			(article) => article.slug === 'safe-passing-laws'
		);
		assert.ok(coloradoMatch, 'returns safe-passing-laws for "Colorado 3 feet law"');
		assert.equal(coloradoMatch.matched_heading, 'Colorado (CO)');
		assert.match(coloradoMatch.matched_snippet, /42-4-1003\(1\)\(b\)/);
		assert.match(coloradoMatch.matched_snippet, /at least a three-foot separation/i);
		assert.doesNotMatch(coloradoMatch.matched_snippet, /safe clearance/i);

		const newMexicoResult = await searchLearnArticles({
			supabase: null,
			query: 'New Mexico bicycle passing law'
		});
		const newMexicoMatch = newMexicoResult.articles.find(
			(article) => article.slug === 'safe-passing-laws'
		);
		assert.ok(newMexicoMatch, 'returns safe-passing-laws for "New Mexico bicycle passing law"');
		assert.equal(newMexicoMatch.matched_heading, 'New Mexico (NM)');
		assert.match(newMexicoMatch.matched_snippet, /66-3-702/);
		assert.match(newMexicoMatch.matched_snippet, /riding a bicycle upon a roadway/i);

		const newMexicoOvertakingResult = await searchLearnArticles({
			supabase: null,
			query: 'New Mexico overtaking distance'
		});
		const newMexicoOvertakingMatch = newMexicoOvertakingResult.articles.find(
			(article) => article.slug === 'safe-passing-laws'
		);
		assert.ok(
			newMexicoOvertakingMatch,
			'returns safe-passing-laws for "New Mexico overtaking distance"'
		);
		assert.equal(newMexicoOvertakingMatch.matched_heading, 'New Mexico (NM)');
		assert.match(newMexicoOvertakingMatch.matched_snippet, /66-7-310/);

		const newMexicoCatalogChunk = buildSafePassingLawsCatalogEntry().chunks.find(
			(chunk) => chunk.heading === 'New Mexico (NM)'
		);
		assert.ok(newMexicoCatalogChunk, 'indexes full New Mexico (NM) catalog chunk');
		assert.match(newMexicoCatalogChunk.chunk_text, /66-7-310\(A\)/);
		assert.match(newMexicoCatalogChunk.chunk_text, /66-1-4\.19\(B\)/);
		assert.match(newMexicoCatalogChunk.chunk_text, /66-3-702/);
	});

	test('current assistant path suggests /learn/safe-passing-laws through Learn navigation and retains Learn scope on the directory route', async () => {
		assert.equal(shouldSkipArticleFeedbackInsert(SAFE_PASSING_LAWS_FALLBACK_ID), true);

		// Verify /learn/safe-passing-laws/+page.svelte registers learn-library (Education) scope in assistantContext
		const lawsPageSource = readRepoFile('src/routes/learn/safe-passing-laws/+page.svelte');
		assert.match(
			lawsPageSource,
			/assistantContext\.register\(\(\)\s*=>\s*\(\{\s*mode:\s*'learn-library',\s*categorySlug:\s*data\?\.article\?\.category_slug\s*\|\|\s*'education',\s*categoryName:\s*data\?\.article\?\.category_name\s*\|\|\s*'Education'\s*\}\)\)/
		);

		/**
		 * Runs the real Learn retrieval + navigation ranking pipeline used by /api/learn/ai (action: 'navigate').
		 * @param {any} subEvent
		 */
		const realLearnNavigationHandler = async (subEvent) => {
			const body = await subEvent.request.json();
			assert.equal(body.action, 'navigate');
			const retrieval = await buildHybridArticleCandidates({
				supabase: createFakeRecommendationSupabase(),
				queryText: body.question,
				categorySlug: body.categorySlug || '',
				categoryName: body.categoryName || '',
				limit: 24
			});
			const ranked = rankLearnNavigationCandidates(retrieval.candidates, [body.question], {
				categorySlug: body.categorySlug || '',
				categoryName: body.categoryName || ''
			});
			const articles = ranked.slice(0, 5).map((entry) => {
				const cardExcerpt = buildLearnCardExcerpt(entry.article, 240);
				const snippet = entry.best_chunk_text
					? extractMatchedSnippet({
							query: body.question,
							heading: entry.best_chunk_heading || '',
							text: entry.best_chunk_text,
							fallbackExcerpt: cardExcerpt,
							maxLength: 240
						})
					: { matched_heading: entry.best_chunk_heading || null, matched_snippet: '' };
				return {
					id: entry.article.id,
					slug: entry.article.slug,
					title: entry.article.title,
					summary: entry.article.summary || cardExcerpt,
					category_slug: entry.article.category_slug,
					category_name: entry.article.category_name,
					...(entry.crossCategorySupplement ? { cross_category_supplement: true } : {}),
					...(snippet.matched_heading ? { matched_heading: snippet.matched_heading } : {}),
					...(snippet.matched_snippet ? { matched_snippet: snippet.matched_snippet } : {})
				};
			});
			return new Response(
				JSON.stringify({
					answer: 'Open State Safe-Passing Laws for state-by-state statutory passing rules.',
					articles
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		// 1. From /learn (or /learn/category/education), buildModeRequestBody + dispatchContextualAssistantRequest suggests /learn/safe-passing-laws
		const learnLibraryEnvelope = buildModeRequestBody({
			mode: 'learn-library',
			pathname: '/learn/category/education',
			pageConfig: {
				mode: 'learn-library',
				categorySlug: 'education',
				categoryName: 'Education'
			},
			conversationMessages: [
				{
					id: 'msg-1',
					mode: 'learn-library',
					role: 'user',
					content: 'What is the Utah 3 feet safe-passing law?'
				}
			]
		});
		assert.equal(learnLibraryEnvelope.mode, 'learn-library');
		assert.equal(learnLibraryEnvelope.categorySlug, 'education');
		assert.equal(learnLibraryEnvelope.categoryName, 'Education');

		const suggestedFromLearn = await dispatchContextualAssistantRequest({
			event: {
				url: new URL('https://3fp.org/api/ai/assistant'),
				request: new Request('https://3fp.org/api/ai/assistant', { method: 'POST' })
			},
			payload: learnLibraryEnvelope,
			byteLength: JSON.stringify(learnLibraryEnvelope).length,
			handlers: { learnAi: realLearnNavigationHandler }
		});
		assert.ok(suggestedFromLearn);
		const suggestedBody = await suggestedFromLearn.json();
		assert.equal(suggestedBody.mode, 'learn-library');
		const directoryRec = suggestedBody.recommendations.find(
			(rec) => rec.url === '/learn/safe-passing-laws'
		);
		assert.ok(
			directoryRec,
			`Expected /learn/safe-passing-laws to be suggested through current assistant path, got: ${suggestedBody.recommendations.map((r) => r.url).join(', ')}`
		);
		assert.equal(directoryRec.articleId, null);
		assert.equal(directoryRec.id, 'safe-passing-laws');
		assert.match(directoryRec.subtitle, /Education · Utah \(UT\)/);

		// 2. On /learn/safe-passing-laws itself, both registered pageConfig envelope AND bare pathname inference retain Learn scope ('learn-library') instead of 'learn-article' or 'discover'
		const directoryPageEnvelope = buildModeRequestBody({
			mode: 'learn-library',
			pathname: '/learn/safe-passing-laws',
			pageConfig: {
				mode: 'learn-library',
				categorySlug: 'education',
				categoryName: 'Education'
			},
			conversationMessages: [
				{
					id: 'msg-2',
					mode: 'learn-library',
					role: 'user',
					content: 'How does New Mexico handle overtaking a bicycle?'
				}
			]
		});
		let forwardedDirectoryBody = null;
		const retainedLearnScope = await dispatchContextualAssistantRequest({
			event: {
				url: new URL('https://3fp.org/api/ai/assistant'),
				request: new Request('https://3fp.org/api/ai/assistant', { method: 'POST' })
			},
			payload: {
				pathname: directoryPageEnvelope.pathname,
				categorySlug: directoryPageEnvelope.categorySlug,
				categoryName: directoryPageEnvelope.categoryName,
				messages: directoryPageEnvelope.messages
			},
			byteLength: JSON.stringify(directoryPageEnvelope).length,
			handlers: {
				learnAi: async (subEvent) => {
					const cloneReq = subEvent.request.clone();
					forwardedDirectoryBody = await cloneReq.json();
					return realLearnNavigationHandler(subEvent);
				}
			}
		});
		assert.ok(retainedLearnScope, 'retains Learn dispatch on /learn/safe-passing-laws');
		assert.deepEqual(forwardedDirectoryBody, {
			action: 'navigate',
			question: 'How does New Mexico handle overtaking a bicycle?',
			categorySlug: 'education',
			categoryName: 'Education'
		});
		const retainedBody = await retainedLearnScope.json();
		assert.equal(retainedBody.mode, 'learn-library');
		const nmRec = retainedBody.recommendations.find(
			(rec) => rec.url === '/learn/safe-passing-laws'
		);
		assert.ok(nmRec, 'suggests /learn/safe-passing-laws for New Mexico bicycle overtaking query');
		assert.equal(nmRec.articleId, null);
		assert.match(nmRec.subtitle, /Education · New Mexico \(NM\)/);
		assert.match(nmRec.reason, /66-3-702|66-7-310/);

		const hybrid = await buildHybridArticleCandidates({
			supabase: createFakeRecommendationSupabase(),
			queryText: 'What is the Utah 3 feet safe-passing law?',
			locationHint: 'Salt Lake City, UT'
		});
		const candidate = hybrid.candidates.find((entry) => entry.article.slug === 'safe-passing-laws');
		assert.ok(candidate, 'includes safe-passing-laws in hybrid AI/recommendation candidates');
		assert.equal(candidate.best_chunk_heading, 'Utah (UT)');
		assert.ok(typeof candidate.best_chunk_text === 'string');
		assert.match(candidate.best_chunk_text, /41-6a-706\.5/);
		assert.match(
			candidate.best_chunk_text,
			/knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
		);
		const utahCatalogChunk = buildSafePassingLawsCatalogEntry().chunks.find(
			(chunk) => chunk.heading === 'Utah (UT)'
		);
		assert.ok(utahCatalogChunk, 'indexes full Utah (UT) catalog chunk');
		assert.match(utahCatalogChunk.chunk_text, /manual wheelchair/i);
		assert.match(
			utahCatalogChunk.chunk_text,
			/farm tractor or implement of husbandry without an enclosed shell/i
		);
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
		const { load } = await ssrLoad('/src/routes/learn/safe-passing-laws/+page.server.js');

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
		assert.equal(usData.isProtectedCatalogArticle, true);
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
		const { GET } = await ssrLoad('/src/routes/sitemap.xml/+server.js');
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

describe('SSR rendering, URL state sync, landmarks, and touch targets on /learn/safe-passing-laws and /3feetplease/laws', () => {
	test('renders URL state (?state=UT, #utah), postal-code lookup, visitor quick-jump, square styling, landmarks, and 44px touch targets', async () => {
		const { default: SafePassingLawsPage } = await ssrLoad(
			'/src/routes/learn/safe-passing-laws/+page.svelte'
		);
		const { default: MicrositePage } = await ssrLoad('/src/routes/[siteSlug]/+page.svelte');

		const basePageData = {
			visitorStateCode: 'CO',
			visitorLocationLabel: 'Denver, CO',
			siteOrigin: 'https://3fp.org',
			article: {
				slug: 'safe-passing-laws',
				title: 'State Safe-Passing Laws',
				category_slug: 'education',
				category_name: 'Education'
			},
			isProtectedCatalogArticle: true,
			canEdit: false
		};

		// 1. ?state=UT filters to Utah, opens details#utah with updated statutory text, and strips ?state from canonical URL
		setTestUrl('https://3fp.org/learn/safe-passing-laws?state=UT');
		const utahRender = render(SafePassingLawsPage, { props: { data: basePageData } });
		const utahDoc = parseDocument(utahRender.body);
		const utahHeadDoc = parseDocument(utahRender.head);

		const canonicalLink = findElements(
			utahHeadDoc,
			(el) => el.name === 'link' && el.attribs?.rel === 'canonical'
		)[0];
		assert.equal(canonicalLink?.attribs?.href, 'https://3fp.org/learn/safe-passing-laws');

		const jsonLdScript = findElements(
			utahHeadDoc,
			(el) => el.name === 'script' && el.attribs?.type === 'application/ld+json'
		)[0];
		assert.ok(jsonLdScript, 'renders JSON-LD structured data');
		const jsonLd = JSON.parse(getElementText(jsonLdScript));
		assert.equal(Array.isArray(jsonLd['@graph']), true);
		assert.equal(
			jsonLd['@graph'].some((item) => item['@type'] === 'CollectionPage'),
			true
		);

		const utahDetails = findElements(
			utahDoc,
			(el) => el.name === 'details' && Boolean(el.attribs?.id)
		);
		assert.equal(utahDetails.length, 1);
		assert.equal(utahDetails[0].attribs.id, 'utah');
		assert.equal(
			Object.hasOwn(utahDetails[0].attribs, 'open'),
			true,
			'?state=UT opens details#utah'
		);
		const utahBodyText = getElementText(utahDetails[0]);
		assert.match(utahBodyText, /Utah Code § 41-6a-706\.5/);
		assert.match(
			utahBodyText,
			/knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
		);
		assert.match(utahBodyText, /farm tractor or implement of husbandry without an enclosed shell/i);
		assert.match(utahBodyText, /manual wheelchair/i);
		assert.doesNotMatch(
			utahBodyText,
			/forbids operating a motor vehicle within three feet|requiring drivers to leave at least three feet/i
		);

		// Verify US visitor quick-jump link is rendered and targets #colorado
		const quickJumpLinks = findElements(
			utahDoc,
			(el) => el.name === 'a' && el.attribs?.href === '#colorado'
		);
		assert.equal(quickJumpLinks.length, 1);
		assert.match(getElementText(quickJumpLinks[0]), /Jump to Colorado \(CO\)/i);

		// Verify rectangular Lane Lines geometry (zero rounded-* classes), accessible landmarks, no nested interactive controls inside <summary>, and 44px touch-target classes
		const allElements = findElements(utahDoc, () => true);
		const roundedElements = allElements.filter((el) =>
			/\brounded(?:-[a-z0-9[\]]+)?\b/.test(el.attribs?.class || '')
		);
		assert.deepEqual(roundedElements, [], 'zero rounded-* classes in rendered DOM');

		const sections = findElements(utahDoc, (el) => el.name === 'section');
		assert.ok(sections.length >= 2, 'renders labeled section landmarks');
		const sectionNames = sections.map((section) => {
			const labelId = section.attribs?.['aria-labelledby'];
			assert.ok(labelId, 'every <section> has aria-labelledby');
			const heading = findElements(utahDoc, (el) => el.attribs?.id === labelId)[0];
			assert.ok(heading, `aria-labelledby target #${labelId} exists`);
			return getElementText(heading).replace(/\s+/g, ' ').trim();
		});
		assert.equal(new Set(sectionNames).size, sectionNames.length, 'unique section landmark names');

		const summaries = findElements(utahDoc, (el) => el.name === 'summary');
		for (const summary of summaries) {
			const nestedInteractive = findElements(summary, (el) =>
				['a', 'button', 'input', 'select', 'textarea'].includes(el.name)
			);
			assert.deepEqual(nestedInteractive, [], 'no nested interactive controls inside <summary>');
		}

		const interactiveControls = [
			...findElements(utahDoc, (el) => el.name === 'input' && el.attribs?.id === 'laws-search'),
			...findElements(utahDoc, (el) => el.name === 'button'),
			...quickJumpLinks,
			...findElements(utahDetails[0], (el) => el.name === 'a')
		];
		assert.ok(interactiveControls.length >= 5);
		for (const control of interactiveControls) {
			const cls = control.attribs?.class || '';
			assert.match(
				cls,
				/\b(?:pointer-coarse:)?min-h-11\b/,
				`expected 44px touch target class on <${control.name}> (${cls})`
			);
		}

		// 2. #utah anchor navigation keeps all 51 jurisdictions browsable while opening details#utah; empty visitorStateCode omits quick-jump
		setTestUrl('https://3fp.org/learn/safe-passing-laws#utah');
		const hashRender = render(SafePassingLawsPage, {
			props: { data: { ...basePageData, visitorStateCode: '', visitorLocationLabel: '' } }
		});
		const hashDoc = parseDocument(hashRender.body);
		const allHashDetails = findElements(
			hashDoc,
			(el) => el.name === 'details' && Boolean(el.attribs?.id)
		);
		assert.equal(allHashDetails.length, 51);
		const openHashDetails = allHashDetails.filter((el) => Object.hasOwn(el.attribs, 'open'));
		assert.deepEqual(
			openHashDetails.map((el) => el.attribs.id),
			['utah']
		);
		assert.equal(
			findElements(hashDoc, (el) => el.name === 'a' && el.attribs?.href === '#colorado').length,
			0
		);

		// 3. Verify postal-code lookup and URL synchronization helpers ("AZ" -> ?state=AZ#arizona, "IN" -> ?state=IN#indiana, #colorado quick-jump)
		const azMatches = filterAndRankThreeFeetLaws(THREE_FEET_LAWS, { query: 'AZ', filter: 'all' });
		assert.equal(azMatches.length, 1);
		assert.equal(azMatches[0].slug, 'arizona');
		const azUrl = applyLawDirectoryUrlState('https://3fp.org/learn/safe-passing-laws', {
			query: 'AZ',
			filter: 'all',
			expandedSlug: azMatches[0].slug
		});
		assert.equal(azUrl.toString(), 'https://3fp.org/learn/safe-passing-laws?state=AZ#arizona');
		const azParsed = parseLawDirectoryUrlState(azUrl.searchParams, azUrl.hash, THREE_FEET_LAWS);
		assert.equal(azParsed.expandedSlug, 'arizona');

		const coloradoJumpParsed = parseLawDirectoryUrlState('', '#colorado', THREE_FEET_LAWS);
		assert.equal(coloradoJumpParsed.query, '');
		assert.equal(coloradoJumpParsed.expandedSlug, 'colorado');
		assert.equal(
			filterAndRankThreeFeetLaws(THREE_FEET_LAWS, {
				query: coloradoJumpParsed.query,
				filter: coloradoJumpParsed.filter
			}).length,
			51
		);

		// 4. Verify /3feetplease/laws?state=UT#utah and ?state=IN#indiana on MicrositePage
		const siteConfig = buildThreeFeetPleaseSite({
			group: { slug: '3-feet-please', name: '3 Feet Please' }
		});
		const lawsSitePage = siteConfig.site_pages.find((p) => p.slug === 'laws');
		const micrositeFixture = {
			site: {
				basePath: '/3feetplease',
				group: {
					id: '3fp-group',
					slug: '3-feet-please',
					name: '3 Feet Please',
					tagline: 'Cycling is freedom'
				},
				siteConfig,
				rides: [],
				volunteerEvents: [],
				newsPosts: [],
				assetBuckets: [],
				photoBucket: null,
				instagramPosts: [],
				taxonomy: { audiences: [], disciplines: [], skills: [] }
			},
			currentPage: lawsSitePage
		};

		setTestUrl('https://3fp.org/3feetplease/laws?state=UT#utah');
		const micrositeUtahDoc = parseDocument(
			render(MicrositePage, { props: { data: micrositeFixture } }).body
		);
		const micrositeUtahEntries = findElements(
			micrositeUtahDoc,
			(el) => el.name === 'details' && (el.attribs?.class || '').includes('law-entry')
		);
		assert.equal(micrositeUtahEntries.length, 1);
		assert.equal(micrositeUtahEntries[0].attribs.id, 'utah');
		assert.equal(Object.hasOwn(micrositeUtahEntries[0].attribs, 'open'), true);
		assert.match(
			getElementText(micrositeUtahEntries[0]),
			/knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
		);

		setTestUrl('https://3fp.org/3feetplease/laws?state=IN#indiana');
		const micrositeIndianaDoc = parseDocument(
			render(MicrositePage, { props: { data: micrositeFixture } }).body
		);
		const micrositeIndianaEntries = findElements(
			micrositeIndianaDoc,
			(el) => el.name === 'details' && (el.attribs?.class || '').includes('law-entry')
		);
		assert.equal(micrositeIndianaEntries.length, 1);
		assert.equal(micrositeIndianaEntries[0].attribs.id, 'indiana');
		assert.equal(Object.hasOwn(micrositeIndianaEntries[0].attribs, 'open'), true);

		// 5. Verify Colorado C.R.S. § 42-4-1003(1)(b) primary-source rendering on both /learn/safe-passing-laws?state=CO and /3feetplease/laws?state=CO#colorado
		setTestUrl('https://3fp.org/learn/safe-passing-laws?state=CO');
		const coloradoDoc = parseDocument(
			render(SafePassingLawsPage, { props: { data: basePageData } }).body
		);
		const coloradoDetails = findElements(
			coloradoDoc,
			(el) => el.name === 'details' && Boolean(el.attribs?.id)
		);
		assert.equal(coloradoDetails.length, 1);
		assert.equal(coloradoDetails[0].attribs.id, 'colorado');
		assert.equal(Object.hasOwn(coloradoDetails[0].attribs, 'open'), true);
		const coloradoText = getElementText(coloradoDetails[0]);
		assert.match(coloradoText, /Colorado Revised Statutes § 42-4-1003\(1\)\(b\)/);
		assert.match(coloradoText, /at least a three-foot separation/i);
		assert.match(
			coloradoText,
			/one-way roadway with two or more marked traffic lanes when the bicyclist rides on the left-hand side of the road \(§ 42-4-1004\(1\.5\)\)/i
		);
		assert.match(
			coloradoText,
			/moving in the same direction and in the same lane[\s\S]*without interfering with, impeding, or endangering oncoming or other traffic lawfully using the highway \(§ 42-4-1005\(4\)\(d\)\)/i
		);
		assert.doesNotMatch(coloradoText, /Safe clearance/i);
		assert.doesNotMatch(coloradoText, /passing on the right where permitted/i);
		const coloradoSourceLink = findElements(
			coloradoDetails[0],
			(el) =>
				el.name === 'a' &&
				el.attribs?.href ===
					'https://content.leg.colorado.gov/sites/default/files/images/olls/crs2024-title-42.pdf#page=525'
		);
		assert.equal(coloradoSourceLink.length, 1);

		setTestUrl('https://3fp.org/3feetplease/laws?state=CO#colorado');
		const micrositeColoradoDoc = parseDocument(
			render(MicrositePage, { props: { data: micrositeFixture } }).body
		);
		const micrositeColoradoEntries = findElements(
			micrositeColoradoDoc,
			(el) => el.name === 'details' && (el.attribs?.class || '').includes('law-entry')
		);
		assert.equal(micrositeColoradoEntries.length, 1);
		assert.equal(micrositeColoradoEntries[0].attribs.id, 'colorado');
		assert.equal(Object.hasOwn(micrositeColoradoEntries[0].attribs, 'open'), true);
		const micrositeColoradoText = getElementText(micrositeColoradoEntries[0]);
		assert.match(micrositeColoradoText, /Colorado Revised Statutes § 42-4-1003\(1\)\(b\)/);
		assert.match(
			micrositeColoradoText,
			/one-way roadway with two or more marked traffic lanes when the bicyclist rides on the left-hand side of the road/i
		);
		assert.doesNotMatch(micrositeColoradoText, /passing on the right where permitted/i);

		// 6. Verify New Mexico §§ 66-7-310, 66-3-702 summary and direct official link rendering on both /learn/safe-passing-laws?state=NM and /3feetplease/laws?state=NM#new-mexico
		setTestUrl('https://3fp.org/learn/safe-passing-laws?state=NM');
		const newMexicoDoc = parseDocument(
			render(SafePassingLawsPage, { props: { data: basePageData } }).body
		);
		const newMexicoDetails = findElements(
			newMexicoDoc,
			(el) => el.name === 'details' && Boolean(el.attribs?.id)
		);
		assert.equal(newMexicoDetails.length, 1);
		assert.equal(newMexicoDetails[0].attribs.id, 'new-mexico');
		assert.equal(Object.hasOwn(newMexicoDetails[0].attribs, 'open'), true);
		const newMexicoText = getElementText(newMexicoDetails[0]);
		assert.match(newMexicoText, /New Mexico Statutes §§ 66-7-310, 66-3-702/);
		assert.match(newMexicoText, /66-1-4\.19\(B\)/);
		assert.match(newMexicoText, /66-3-702/);
		assert.match(newMexicoText, /66-7-310\(A\)/);
		const newMexicoSourceLink = findElements(
			newMexicoDetails[0],
			(el) =>
				el.name === 'a' &&
				el.attribs?.href === 'https://nmonesource.com/nmos/nmsa/en/item/4422/index.do#!b/66-7-310'
		);
		assert.equal(newMexicoSourceLink.length, 1);

		setTestUrl('https://3fp.org/3feetplease/laws?state=NM#new-mexico');
		const micrositeNewMexicoDoc = parseDocument(
			render(MicrositePage, { props: { data: micrositeFixture } }).body
		);
		const micrositeNewMexicoEntries = findElements(
			micrositeNewMexicoDoc,
			(el) => el.name === 'details' && (el.attribs?.class || '').includes('law-entry')
		);
		assert.equal(micrositeNewMexicoEntries.length, 1);
		assert.match(
			getElementText(micrositeNewMexicoEntries[0]),
			/New Mexico Statutes §§ 66-7-310, 66-3-702/
		);
		assert.match(
			getElementText(micrositeNewMexicoEntries[0]),
			/66-7-310\(A\)[\s\S]*riding a bicycle upon a roadway/i
		);
		const micrositeNewMexicoLink = findElements(
			micrositeNewMexicoDoc,
			(el) =>
				el.name === 'a' &&
				el.attribs?.href === 'https://nmonesource.com/nmos/nmsa/en/item/4422/index.do#!b/66-7-310'
		);
		assert.equal(micrositeNewMexicoLink.length, 1);
	});
});
