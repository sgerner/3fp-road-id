import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import { build as buildVite, createServer } from 'vite';
import { buildModeRequestBody } from '../ai/assistantHelpers.js';
import { buildLearnCardExcerpt, generateLearnReadingAid } from '../learn/readingAid.js';
import {
	THREE_FEET_LAWS,
	applyLawDirectoryUrlState,
	filterAndRankThreeFeetLaws,
	parseLawDirectoryUrlState
} from '../microsites/laws.js';
import { buildThreeFeetPleaseSite } from '../microsites/threeFeetPlease.js';
import { runAssistantTurn } from './assistantCore.js';
import { dispatchContextualAssistantRequest } from './assistantDispatch.js';
import { rankLearnNavigationCandidates } from './learnAiCore.js';
import {
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFE_PASSING_LAWS_SLUG,
	SAFE_PASSING_LAWS_SOURCE_PATH,
	SAFETY_REPORT_SLUG,
	SAFETY_REPORT_SOURCE_PATH,
	assertEditableLearnArticle,
	buildSafePassingLawsCatalogEntry,
	isProtectedLearnCatalogSlug,
	isSafePassingLawsCatalogArticle,
	mergeSafePassingLawsIntoCatalog,
	mergeStaticLearnCatalogEntries,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	shouldSkipArticleFeedbackInsert,
	slugifyLearn
} from './learnCatalog.js';
import { buildLearnArticleChunks, inferLearnArticleSearchSignals } from './learnDiscovery.js';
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

function matchesPostgrestClause(row, clause) {
	const inMatch = clause.match(/^([a-z0-9_]+)\.in\.\(([^)]*)\)$/i);
	if (inMatch) {
		const [, col, listRaw] = inMatch;
		const allowed = listRaw
			.split(',')
			.map((value) => value.trim())
			.filter(Boolean);
		return allowed.includes(String(row?.[col] ?? ''));
	}
	const ilikeMatch = clause.match(/^([a-z0-9_]+)\.ilike\.(.+)$/i);
	if (ilikeMatch) {
		const [, col, rawPattern] = ilikeMatch;
		const cell = String(row?.[col] ?? '').toLowerCase();
		const clean = String(rawPattern || '')
			.replace(/^%+|%+$/g, '')
			.toLowerCase();
		const exact = !String(rawPattern || '').includes('%');
		if (!clean) return true;
		return exact ? cell === clean : cell.includes(clean);
	}
	const eqMatch = clause.match(/^([a-z0-9_]+)\.eq\.(.+)$/i);
	if (eqMatch) {
		const [, col, val] = eqMatch;
		return String(row?.[col] ?? '') === val;
	}
	return true;
}

/**
 * @param {{ articles?: any[], chunks?: any[] }} [options]
 */
function createFakeRecommendationSupabase({ articles = [], chunks = [] } = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {
		learn_articles: articles,
		learn_article_chunks: chunks,
		groups: [],
		activity_events: [],
		volunteer_events: [],
		profiles: []
	};

	return {
		auth: {
			async getUser() {
				return { data: { user: null }, error: null };
			}
		},
		from(table) {
			const sourceRows = tables[table] || [];
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {string[]} */
			const orGroups = [];
			/** @type {string | null} */
			let orderCol = null;
			let orderAsc = true;
			/** @type {number | null} */
			let limitCount = null;
			/** @type {[number, number] | null} */
			let rangeBounds = null;

			const evaluate = () => {
				let rows = sourceRows.map((row) => ({ ...row }));
				for (const filterFn of filters) {
					rows = rows.filter(filterFn);
				}
				for (const orExpr of orGroups) {
					const clauses = String(orExpr)
						.split(',')
						.map((entry) => entry.trim())
						.filter(Boolean);
					if (clauses.length > 0) {
						rows = rows.filter((row) =>
							clauses.some((clause) => matchesPostgrestClause(row, clause))
						);
					}
				}
				if (orderCol) {
					const col = orderCol;
					const dir = orderAsc ? 1 : -1;
					rows.sort((a, b) => String(a?.[col] ?? '').localeCompare(String(b?.[col] ?? '')) * dir);
				}
				if (rangeBounds) {
					const [fromIdx, toIdx] = rangeBounds;
					rows = rows.slice(fromIdx, toIdx + 1);
				}
				if (typeof limitCount === 'number' && Number.isFinite(limitCount)) {
					rows = rows.slice(0, limitCount);
				}
				return rows;
			};

			const builder = {
				select() {
					return builder;
				},
				eq(col, val) {
					if (String(col).includes('.')) return builder;
					filters.push((row) => row?.[col] === val);
					return builder;
				},
				neq(col, val) {
					filters.push((row) => row?.[col] !== val);
					return builder;
				},
				ilike(col, pattern) {
					const clean = String(pattern || '')
						.replace(/^%+|%+$/g, '')
						.toLowerCase();
					const exact = !String(pattern || '').includes('%');
					filters.push((row) => {
						const cell = String(row?.[col] ?? '').toLowerCase();
						return exact ? cell === clean : cell.includes(clean);
					});
					return builder;
				},
				in(col, values) {
					const allowed = new Set((values || []).map((value) => String(value)));
					filters.push((row) => allowed.has(String(row?.[col] ?? '')));
					return builder;
				},
				not() {
					return builder;
				},
				gte(col, val) {
					if (String(col).includes('.')) return builder;
					filters.push((row) => String(row?.[col] ?? '') >= String(val));
					return builder;
				},
				or(expr) {
					orGroups.push(expr);
					return builder;
				},
				order(col, /** @type {{ ascending?: boolean, referencedTable?: string }} */ options = {}) {
					if (options?.referencedTable) return builder;
					orderCol = col;
					orderAsc = options?.ascending !== false;
					return builder;
				},
				range(fromIdx, toIdx) {
					rangeBounds = [fromIdx, toIdx];
					return builder;
				},
				limit(count, /** @type {{ referencedTable?: string }} */ options = {}) {
					if (options?.referencedTable) return builder;
					limitCount = count;
					return builder;
				},
				maybeSingle() {
					const rows = evaluate();
					return Promise.resolve({ data: rows[0] || null, error: null });
				},
				then(onFulfilled, onRejected) {
					return Promise.resolve({ data: evaluate(), error: null }).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

/** @type {{ articles: any[], chunks: any[] } | null} */
let cachedWikiCorpus = null;

function loadRealWikiCorpusSupabase() {
	if (!cachedWikiCorpus) {
		const docsRoot = resolve(PROJECT_ROOT, 'docs/3ftwiki');
		/** @type {Record<string, string>} */
		const categoryNames = {
			community: 'Community',
			education: 'Education',
			general: 'General',
			outreach: 'Outreach',
			policies: 'Policies',
			stories: 'Stories',
			support: 'Support'
		};

		/**
		 * @param {string} dir
		 * @returns {string[]}
		 */
		function walkMarkdownDocs(dir) {
			/** @type {string[]} */
			const files = [];
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const fullPath = join(dir, entry.name);
				if (entry.isDirectory()) {
					files.push(...walkMarkdownDocs(fullPath));
				} else if (entry.name.endsWith('.md')) {
					files.push(fullPath);
				}
			}
			return files.sort();
		}

		/** @type {any[]} */
		const articles = [];
		/** @type {any[]} */
		const chunks = [];

		for (const fullPath of walkMarkdownDocs(docsRoot)) {
			const relPath = relative(docsRoot, fullPath).replace(/\\/g, '/');
			const raw = readFileSync(fullPath, 'utf8');
			/** @type {Record<string, string>} */
			const meta = {};
			let body = raw;
			if (raw.startsWith('---')) {
				const parts = raw.split(/^---\s*$/m);
				if (parts.length >= 3) {
					body = parts.slice(2).join('---\n').trim();
					for (const line of parts[1].split(/\r?\n/)) {
						const sep = line.indexOf(':');
						if (sep > 0) meta[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
					}
				}
			}
			const ext = extname(relPath);
			const title = meta.title || basename(relPath, ext);
			const summary = meta.description || null;
			const pathParts = relPath.split('/');
			const categorySlug = pathParts.length <= 1 ? 'general' : pathParts[0].toLowerCase();
			const categoryName = categoryNames[categorySlug] || categorySlug;
			const slug = slugifyLearn(title) || basename(relPath, ext).toLowerCase();
			const id = `wiki-${relPath.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
			const aid = generateLearnReadingAid({ title, summary: summary || '', markdown: body });
			const signals = inferLearnArticleSearchSignals({
				title,
				summary: summary || aid.readerSummary,
				bodyMarkdown: body,
				categoryName
			});
			const articleChunks = buildLearnArticleChunks({
				title,
				summary: summary || aid.readerSummary,
				bodyMarkdown: body,
				categoryName,
				signals
			}).map((chunk, idx) => ({
				id: `${id}-chunk-${idx}`,
				article_id: id,
				chunk_index: chunk.chunk_index,
				heading: chunk.heading,
				chunk_text: chunk.chunk_text,
				tags: chunk.tags,
				embedding: chunk.embedding_literal
			}));

			articles.push({
				id,
				slug,
				title,
				summary,
				body_markdown: body,
				reader_summary: aid.readerSummary,
				key_takeaways: aid.keyTakeaways,
				import_source_path: relPath,
				category_slug: categorySlug,
				category_name: categoryName,
				subcategory_name: '',
				tags: signals.tags,
				audience: signals.audience,
				difficulty_level: signals.difficulty_level,
				ride_type: signals.ride_type,
				geo_scope: signals.geo_scope,
				geo_city: signals.geo_city,
				geo_state: signals.geo_state,
				content_type: signals.content_type,
				is_evergreen: signals.is_evergreen,
				metadata_confidence: signals.metadata_confidence,
				updated_at: '2026-11-01T00:00:00.000Z',
				article_embedding: signals.embedding_literal,
				is_published: true
			});
			chunks.push(...articleChunks);
		}
		cachedWikiCorpus = { articles, chunks };
	}

	return createFakeRecommendationSupabase(cachedWikiCorpus);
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
			export let OPENAI_API_KEY = '';
			export function __setTestOpenAiKey(value) {
				OPENAI_API_KEY = value || '';
			}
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
					ilike() { return query; },
					in() { return query; },
					not() { return query; },
					gte() { return query; },
					or() { return query; },
					order() { return query; },
					range() { return query; },
					limit() { return query; },
					maybeSingle() { return Promise.resolve({ data: null, error: null }); },
					then(onFulfilled, onRejected) {
						return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
					}
				};
				return query;
			}
			const emptyClient = {
				auth: {
					getUser: () => Promise.resolve({ data: { user: null }, error: null })
				},
				from() { return createEmptyQuery(); }
			};
			export const createServiceSupabaseClient = () =>
				globalThis.__SAFE_PASSING_TEST_SUPABASE ?? emptyClient;
			export const createRequestSupabaseClient = () =>
				globalThis.__SAFE_PASSING_TEST_SUPABASE ?? emptyClient;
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
	delete globalThis.__SAFE_PASSING_TEST_SUPABASE;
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
			['safer-cycling-better-messages', 'safe-passing-laws', 'bike-map-errors']
		);
		assert.deepEqual(mergeStaticLearnCatalogEntries([], { categorySlug: 'mechanics' }), []);

		assert.equal(isSafePassingLawsCatalogArticle({ slug: '  SAFE-PASSING-LAWS  ' }), true);
		assert.equal(
			isSafePassingLawsCatalogArticle({
				slug: 'legacy-passing-slug',
				import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH
			}),
			true
		);
		assert.equal(isSafePassingLawsCatalogArticle(null), false);

		// Existing DB row with empty reading-aid fields falls back to static card defaults and enforces national/safety metadata
		const mergedWithSparseDbRow = mergeSafePassingLawsIntoCatalog([
			{
				id: 'db-laws-uuid-1',
				slug: 'legacy-passing-slug',
				import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH,
				title: 'State Safe-Passing Laws',
				summary: null,
				reader_summary: '',
				key_takeaways: [],
				card_excerpt: '',
				content_type: 'reference',
				geo_scope: 'state',
				geo_city: 'Phoenix',
				geo_state: 'AZ',
				sort_order: 4
			}
		]);
		assert.equal(mergedWithSparseDbRow.length, 1);
		assert.equal(mergedWithSparseDbRow[0].id, 'db-laws-uuid-1');
		assert.equal(mergedWithSparseDbRow[0].slug, SAFE_PASSING_LAWS_SLUG);
		assert.equal(mergedWithSparseDbRow[0].content_type, 'safety');
		assert.equal(mergedWithSparseDbRow[0].geo_scope, 'national');
		assert.equal(mergedWithSparseDbRow[0].geo_city, null);
		assert.equal(mergedWithSparseDbRow[0].geo_state, null);
		assert.equal(mergedWithSparseDbRow[0].summary, entry.card.summary);
		assert.equal(mergedWithSparseDbRow[0].reader_summary, entry.card.reader_summary);
		assert.deepEqual(mergedWithSparseDbRow[0].key_takeaways, entry.card.key_takeaways);
		assert.equal(mergedWithSparseDbRow[0].sort_order, 4);
		assert.ok(mergedWithSparseDbRow[0].card_excerpt.length > 20);

		// Existing DB row with custom takeaways and summary preserves custom overrides and recomputes card_excerpt
		const customTakeaways = [
			'Confirm state statute amendments before publishing campaign signage.',
			'Check whether municipal ordinances establish wider local passing buffers.'
		];
		const customSummary =
			'Updated statutory directory of US bicycle passing clearance laws and lane-change rules.';
		const mergedWithCustomDbRow = mergeSafePassingLawsIntoCatalog(
			[
				{
					id: 'other-guide-uuid',
					slug: 'group-ride-etiquette',
					title: 'Group Ride Etiquette'
				},
				{
					id: 'db-laws-uuid-2',
					slug: SAFE_PASSING_LAWS_SLUG,
					title: 'State Safe-Passing Laws',
					summary: customSummary,
					reader_summary: 'Custom reader summary for state overtaking statutes.',
					key_takeaways: customTakeaways,
					card_excerpt: ''
				}
			],
			{ categorySlug: 'education' }
		);
		assert.deepEqual(
			mergedWithCustomDbRow.map((item) => item.id),
			['other-guide-uuid', 'db-laws-uuid-2']
		);
		assert.equal(mergedWithCustomDbRow[1].summary, customSummary);
		assert.equal(
			mergedWithCustomDbRow[1].reader_summary,
			'Custom reader summary for state overtaking statutes.'
		);
		assert.deepEqual(mergedWithCustomDbRow[1].key_takeaways, customTakeaways);
		assert.equal(mergedWithCustomDbRow[1].card_excerpt, customSummary);

		// Fallback ordering inserts immediately after an existing safety report row, or at index 0 when absent
		const mergedAfterReport = mergeSafePassingLawsIntoCatalog([
			{ id: 'lead-guide', slug: 'crash-response', title: 'Crash Response' },
			{
				id: 'db-report-uuid',
				slug: SAFETY_REPORT_SLUG,
				import_source_path: SAFETY_REPORT_SOURCE_PATH,
				title: 'Safer Cycling, Better Messages'
			},
			{ id: 'trailing-guide', slug: 'night-riding', title: 'Night Riding' }
		]);
		assert.deepEqual(
			mergedAfterReport.map((item) => item.slug),
			['crash-response', SAFETY_REPORT_SLUG, SAFE_PASSING_LAWS_SLUG, 'night-riding']
		);
		assert.equal(mergedAfterReport[2].id, SAFE_PASSING_LAWS_FALLBACK_ID);

		const mergedWithoutReport = mergeSafePassingLawsIntoCatalog([
			{ id: 'lead-guide', slug: 'crash-response', title: 'Crash Response' }
		]);
		assert.deepEqual(
			mergedWithoutReport.map((item) => item.slug),
			[SAFE_PASSING_LAWS_SLUG, 'crash-response']
		);
		assert.deepEqual(
			mergeSafePassingLawsIntoCatalog(
				[{ id: 'mech-guide', slug: 'chain-care', title: 'Chain Care' }],
				{ categorySlug: 'mechanics' }
			).map((item) => item.slug),
			['chain-care']
		);
		assert.equal(
			mergeSafePassingLawsIntoCatalog(/** @type {any} */ (null), { categorySlug: 'education' })[0]
				.id,
			SAFE_PASSING_LAWS_FALLBACK_ID
		);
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

	test('assistant dispatch routes /learn/safe-passing-laws through learn-article mode while retaining #1 learn-library section deep-link ranking on /learn and /learn/category/education', async () => {
		assert.equal(shouldSkipArticleFeedbackInsert(SAFE_PASSING_LAWS_FALLBACK_ID), true);

		// Verify /learn/safe-passing-laws/+page.svelte registers learn-article mode with data.article for the docked header assistant
		const lawsPageSource = readRepoFile('src/routes/learn/safe-passing-laws/+page.svelte');
		assert.match(
			lawsPageSource,
			/import \{ getAssistantContext \} from '#lib\/ai\/assistantContext\.svelte\.js';/
		);
		assert.match(
			lawsPageSource,
			/assistantContext\.register\(\(\) => \(\{[\s\S]*mode:\s*'learn-article'[\s\S]*articleSlug:\s*data\?\.article\?\.slug \|\| 'safe-passing-laws'/
		);
		assert.doesNotMatch(lawsPageSource, /mode:\s*'learn-library'/);

		const corpusSupabase = loadRealWikiCorpusSupabase();
		const { POST: assistantRoutePost } = await ssrLoad('/src/routes/api/ai/assistant/+server.js');
		const { POST: safetyReportAskPost } = await ssrLoad(
			'/src/routes/api/learn/safety-report/ask/+server.js'
		);
		const privateEnvModule = await ssrLoad('$app/env/private');

		/**
		 * Builds a SvelteKit-compatible POST event for /api/ai/assistant.
		 * @param {Record<string, any>} body
		 * @param {string} [clientIp]
		 */
		const buildAssistantRouteEvent = (body, clientIp = '127.0.0.42') => {
			const encoded = JSON.stringify(body);
			return {
				url: new URL('https://3fp.org/api/ai/assistant'),
				cookies: { get: () => undefined },
				getClientAddress: () => clientIp,
				request: new Request('https://3fp.org/api/ai/assistant', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: encoded
				})
			};
		};

		// 1. /learn/safe-passing-laws (with or without ?state=UT#utah, and both auto/explicit learn-article mode)
		//    dispatches to learn-article mode with articleSlug: 'safe-passing-laws'.
		for (const lawsPathname of [
			'/learn/safe-passing-laws',
			'/learn/safe-passing-laws?state=UT#utah'
		]) {
			for (const modeOption of [undefined, 'learn-article']) {
				/** @type {any} */
				let forwardedLearnPayload = null;
				const dispatchPayload = {
					...(modeOption ? { mode: modeOption } : {}),
					pathname: lawsPathname,
					messages: [{ role: 'user', content: 'What passing clearance does Utah require?' }]
				};
				const delegated = await dispatchContextualAssistantRequest({
					event: buildAssistantRouteEvent(dispatchPayload, '127.0.0.43'),
					payload: dispatchPayload,
					byteLength: JSON.stringify(dispatchPayload).length,
					handlers: {
						learnAi: async (subEvent) => {
							forwardedLearnPayload = await subEvent.request.json();
							return new Response(
								JSON.stringify({
									answer:
										'Utah Code § 41-6a-706.5 prohibits operating a motor vehicle within three feet of a vulnerable user.',
									article: { slug: 'safe-passing-laws', title: 'State Safe-Passing Laws' }
								}),
								{ status: 200, headers: { 'content-type': 'application/json' } }
							);
						}
					}
				});
				assert.ok(
					delegated,
					`dispatches ${lawsPathname} (${modeOption || 'auto'}) to learn-article`
				);
				assert.equal(delegated.status, 200);
				assert.deepEqual(forwardedLearnPayload, {
					action: 'ask',
					question: 'What passing clearance does Utah require?',
					articleSlug: 'safe-passing-laws'
				});
				const delegatedBody = await delegated.json();
				assert.equal(delegatedBody.mode, 'learn-article');
				assert.equal(delegatedBody.article?.slug, 'safe-passing-laws');
				assert.match(delegatedBody.reply, /Utah Code § 41-6a-706\.5/);
			}
		}

		// Reserved non-article routes (/learn/new, /learn/category, /learn/safer-cycling-better-messages) still reject empty articleSlug
		const reservedNewPayload = {
			mode: 'learn-article',
			pathname: '/learn/new',
			messages: [{ role: 'user', content: 'Explain this' }]
		};
		const reservedNewRes = await dispatchContextualAssistantRequest({
			event: buildAssistantRouteEvent(reservedNewPayload, '127.0.0.44'),
			payload: reservedNewPayload,
			byteLength: JSON.stringify(reservedNewPayload).length,
			handlers: { learnAi: async () => new Response('{}', { status: 200 }) }
		});
		assert.ok(reservedNewRes);
		assert.equal(reservedNewRes.status, 400);
		assert.deepEqual(await reservedNewRes.json(), { error: 'Choose an article to ask about.' });

		/**
		 * Runs the real #181-integrated Learn retrieval + navigation ranking pipeline over the full 73-article wiki corpus + static catalog.
		 * @param {any} subEvent
		 */
		const realCorpusLearnNavigationHandler = async (subEvent) => {
			const body = await subEvent.request.json();
			assert.equal(body.action, 'navigate');
			const retrieval = await buildHybridArticleCandidates({
				supabase: corpusSupabase,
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

		// 2. Category discovery on /learn and /learn/category/education continues ranking /learn/safe-passing-laws #1 in learn-library mode with section deep links
		const learnRootPayload = {
			pathname: '/learn',
			messages: [{ role: 'user', content: 'What is the Utah 3 feet passing law?' }]
		};
		const learnRootDispatched = await dispatchContextualAssistantRequest({
			event: buildAssistantRouteEvent(learnRootPayload, '127.0.0.46'),
			payload: learnRootPayload,
			byteLength: JSON.stringify(learnRootPayload).length,
			handlers: { learnAi: realCorpusLearnNavigationHandler }
		});
		assert.ok(learnRootDispatched, 'dispatches /learn to learn-library');
		const learnRootBody = await learnRootDispatched.json();
		assert.equal(learnRootBody.mode, 'learn-library');
		assert.equal(
			learnRootBody.recommendations[0]?.url,
			'/learn/safe-passing-laws?state=UT#utah',
			`Expected /learn/safe-passing-laws?state=UT#utah ranked #1 on /learn, got: ${learnRootBody.recommendations.map((r) => r.url).join(', ')}`
		);
		assert.equal(learnRootBody.recommendations[0].articleId, null);
		assert.equal(learnRootBody.recommendations[0].id, 'safe-passing-laws');
		assert.match(learnRootBody.recommendations[0].subtitle, /Education · Utah \(UT\)/);
		assert.match(learnRootBody.recommendations[0].reason, /41-6a-706\.5/);
		assert.match(
			learnRootBody.recommendations[0].reason,
			/knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway/i
		);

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
					id: 'msg-co',
					mode: 'learn-library',
					role: 'user',
					content: 'What is the Colorado 3 feet bicycle passing law?'
				}
			]
		});
		assert.equal(learnLibraryEnvelope.mode, 'learn-library');
		assert.equal(learnLibraryEnvelope.categorySlug, 'education');
		assert.equal(learnLibraryEnvelope.categoryName, 'Education');

		const suggestedFromLearn = await dispatchContextualAssistantRequest({
			event: buildAssistantRouteEvent(learnLibraryEnvelope, '127.0.0.47'),
			payload: learnLibraryEnvelope,
			byteLength: JSON.stringify(learnLibraryEnvelope).length,
			handlers: { learnAi: realCorpusLearnNavigationHandler }
		});
		assert.ok(suggestedFromLearn);
		const suggestedBody = await suggestedFromLearn.json();
		assert.equal(suggestedBody.mode, 'learn-library');
		assert.equal(
			suggestedBody.recommendations[0]?.url,
			'/learn/safe-passing-laws?state=CO#colorado',
			`Expected /learn/safe-passing-laws?state=CO#colorado ranked #1 in Education scope, got: ${suggestedBody.recommendations.map((r) => r.url).join(', ')}`
		);
		assert.equal(suggestedBody.recommendations[0].articleId, null);
		assert.equal(suggestedBody.recommendations[0].id, 'safe-passing-laws');
		assert.match(suggestedBody.recommendations[0].subtitle, /Education · Colorado \(CO\)/);
		assert.match(suggestedBody.recommendations[0].reason, /42-4-1003\(1\)\(b\)/);
		assert.match(suggestedBody.recommendations[0].reason, /at least a three-foot separation/i);

		// 3. Full HTTP entry-point execution:
		//    (a) POST /api/ai/assistant on /learn/safe-passing-laws -> POST /api/learn/ai (action: 'ask', articleSlug: 'safe-passing-laws')
		//        grounds answers in the 51-jurisdiction statutory dataset for Utah & 4-foot states with HTTP 200;
		//    (b) POST /api/ai/assistant on /learn/category/education -> POST /api/learn/ai (action: 'navigate')
		//        ranks /learn/safe-passing-laws #1;
		//    (c) Upstream OpenAI failures on /api/learn/ai and /api/learn/safety-report/ask return HTTP 503 JSON (never 502)
		//        with cache-control: no-store and preserve report sections.
		const safePassingArticleEnvelope = buildModeRequestBody({
			mode: 'learn-article',
			pathname: '/learn/safe-passing-laws',
			pageConfig: {
				mode: 'learn-article',
				articleSlug: 'safe-passing-laws',
				articleTitle: 'State Safe-Passing Laws'
			},
			conversationMessages: [
				{
					id: 'msg-ut-pa',
					mode: 'learn-article',
					role: 'user',
					content:
						'What passing clearance does Utah require, and which states require at least 4 feet like Pennsylvania?'
				}
			]
		});
		const educationDiscoveryEnvelope = buildModeRequestBody({
			mode: 'learn-library',
			pathname: '/learn/category/education',
			pageConfig: {
				mode: 'learn-library',
				categorySlug: 'education',
				categoryName: 'Education'
			},
			conversationMessages: [
				{
					id: 'msg-nm',
					mode: 'learn-library',
					role: 'user',
					content: 'How does New Mexico handle overtaking a bicycle?'
				}
			]
		});

		const originalFetch = globalThis.fetch;
		/** @type {any[]} */
		const openAiRequests = [];
		let failUpstream = false;
		globalThis.fetch = /** @type {typeof fetch} */ (
			async (input, init) => {
				const url =
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
				if (url === 'https://api.openai.com/v1/responses') {
					if (failUpstream) {
						return new Response(JSON.stringify({ error: { message: 'Upstream outage' } }), {
							status: 500,
							headers: { 'content-type': 'application/json' }
						});
					}
					const parsed = JSON.parse(String(init?.body || '{}'));
					openAiRequests.push(parsed);
					const schemaName = parsed?.text?.format?.name;
					const outputText =
						schemaName === 'learn_navigation_intent'
							? JSON.stringify({
									search_query: 'New Mexico bicycle overtaking safe passing law 66-3-702 66-7-310'
								})
							: schemaName === 'learn_article_answer'
								? JSON.stringify({
										text: 'Utah Code § 41-6a-706.5 requires at least 3 feet of clearance, while states such as Pennsylvania (75 Pa.C.S. § 3303(a)(3)) require at least 4 feet.'
									})
								: JSON.stringify({
										text: 'Open State Safe-Passing Laws for New Mexico overtaking rules under §§ 66-7-310 and 66-3-702.'
									});
					return new Response(
						JSON.stringify({
							output: [{ type: 'message', content: [{ type: 'output_text', text: outputText }] }]
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return originalFetch(input, init);
			}
		);
		globalThis.__SAFE_PASSING_TEST_SUPABASE = corpusSupabase;
		privateEnvModule.__setTestOpenAiKey('test-safe-passing-route-key');
		try {
			const fullArticleResponse = await assistantRoutePost(
				buildAssistantRouteEvent(safePassingArticleEnvelope, '127.0.0.50')
			);
			assert.equal(fullArticleResponse.status, 200);
			const fullArticleBody = await fullArticleResponse.json();
			assert.equal(fullArticleBody.mode, 'learn-article');
			assert.deepEqual(fullArticleBody.article, {
				slug: 'safe-passing-laws',
				title: 'State Safe-Passing Laws'
			});
			assert.match(fullArticleBody.reply, /Utah Code § 41-6a-706\.5/);
			assert.match(fullArticleBody.reply, /Pennsylvania/);
			assert.equal(openAiRequests.length, 1);
			assert.equal(openAiRequests[0]?.text?.format?.name, 'learn_article_answer');
			assert.match(JSON.stringify(openAiRequests[0]?.input || ''), /Utah \(UT\)/);
			assert.match(JSON.stringify(openAiRequests[0]?.input || ''), /Pennsylvania \(PA\)/);

			openAiRequests.length = 0;
			const fullRouteLearnResponse = await assistantRoutePost(
				buildAssistantRouteEvent(educationDiscoveryEnvelope, '127.0.0.51')
			);
			assert.equal(fullRouteLearnResponse.status, 200);
			const fullRouteLearnBody = await fullRouteLearnResponse.json();
			assert.equal(fullRouteLearnBody.mode, 'learn-library');
			assert.equal(
				fullRouteLearnBody.recommendations[0]?.url,
				'/learn/safe-passing-laws?state=NM#new-mexico',
				`Expected full POST /api/ai/assistant -> /api/learn/ai path to rank /learn/safe-passing-laws?state=NM#new-mexico #1, got: ${fullRouteLearnBody.recommendations.map((r) => r.url).join(', ')}`
			);
			assert.equal(fullRouteLearnBody.recommendations[0].articleId, null);
			assert.equal(fullRouteLearnBody.recommendations[0].id, 'safe-passing-laws');
			assert.match(fullRouteLearnBody.recommendations[0].subtitle, /Education · New Mexico \(NM\)/);
			assert.match(fullRouteLearnBody.recommendations[0].reason, /66-3-702|66-7-310/);
			assert.equal(openAiRequests.length, 2);
			assert.deepEqual(openAiRequests[0].reasoning, { effort: 'low' });
			assert.deepEqual(openAiRequests[1].reasoning, { effort: 'low' });

			// Verify HTTP 503 JSON (with cache-control: no-store) when upstream AI fails on /api/learn/ai & /api/learn/safety-report/ask
			failUpstream = true;
			const failedArticleResponse = await assistantRoutePost(
				buildAssistantRouteEvent(safePassingArticleEnvelope, '127.0.0.52')
			);
			assert.equal(failedArticleResponse.status, 503);
			assert.equal(failedArticleResponse.headers.get('cache-control'), 'no-store');
			const failedArticleJson = await failedArticleResponse.json();
			assert.equal(
				failedArticleJson.error,
				'The AI request could not be completed. Please try again.'
			);

			const failedReportDirect = await safetyReportAskPost({
				url: new URL('https://3fp.org/api/learn/safety-report/ask'),
				cookies: { get: () => undefined },
				getClientAddress: () => '127.0.0.53',
				request: new Request('https://3fp.org/api/learn/safety-report/ask', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						origin: 'https://3fp.org'
					},
					body: JSON.stringify({
						question: 'What safe passing messages work best for drivers?',
						history: []
					})
				})
			});
			assert.equal(failedReportDirect.status, 503);
			assert.equal(failedReportDirect.headers.get('cache-control'), 'no-store');
			const failedReportJson = await failedReportDirect.json();
			assert.equal(
				failedReportJson.error,
				'The report assistant could not answer right now. Please try again.'
			);
			assert.ok(Array.isArray(failedReportJson.sections) && failedReportJson.sections.length > 0);
		} finally {
			privateEnvModule.__setTestOpenAiKey('');
			delete globalThis.__SAFE_PASSING_TEST_SUPABASE;
			globalThis.fetch = originalFetch;
		}

		// 4. Explicit Discover mode override on /learn/safe-passing-laws bypasses contextual Learn dispatch
		//    and executes POST /api/ai/assistant -> runAssistantTurn (#181 ranked guide retrieval) over the 73-article corpus.
		const discoverOverrideEnvelope = buildModeRequestBody({
			mode: 'discover',
			pathname: '/learn/safe-passing-laws',
			pageConfig: {
				mode: 'learn-article',
				articleSlug: 'safe-passing-laws',
				articleTitle: 'State Safe-Passing Laws'
			},
			conversationMessages: [
				{
					id: 'msg-discover',
					mode: 'discover',
					role: 'user',
					content: 'What are the 3 feet safe-passing laws by state in Utah and Colorado?'
				}
			]
		});
		const discoverDelegated = await dispatchContextualAssistantRequest({
			event: buildAssistantRouteEvent(discoverOverrideEnvelope, '127.0.0.49'),
			payload: discoverOverrideEnvelope,
			byteLength: JSON.stringify(discoverOverrideEnvelope).length,
			handlers: { learnAi: realCorpusLearnNavigationHandler }
		});
		assert.equal(discoverDelegated, null, 'explicit discover mode bypasses contextual dispatch');

		globalThis.__SAFE_PASSING_TEST_SUPABASE = corpusSupabase;
		try {
			const discoverRouteResponse = await assistantRoutePost(
				buildAssistantRouteEvent(discoverOverrideEnvelope, '127.0.0.50')
			);
			assert.equal(discoverRouteResponse.status, 200);
			const discoverRouteBody = await discoverRouteResponse.json();
			assert.equal(discoverRouteBody.mode, 'discover');
			assert.equal(
				discoverRouteBody.recommendations[0]?.url,
				'/learn/safe-passing-laws?state=UT#utah',
				`Expected POST /api/ai/assistant discover fallback to rank /learn/safe-passing-laws?state=UT#utah #1, got: ${discoverRouteBody.recommendations.map((r) => r.url).join(', ')}`
			);
			assert.equal(discoverRouteBody.recommendations[0].articleId, null);
			assert.equal(discoverRouteBody.recommendations[0].id, 'safe-passing-laws');
			assert.equal(discoverRouteBody.navigationTarget?.url, '/learn');
		} finally {
			delete globalThis.__SAFE_PASSING_TEST_SUPABASE;
		}

		// 5. Combined #181 runAssistantTurn search_guides tool loop ranks /learn/safe-passing-laws #1 on state passing-law queries,
		//    preserves policy co-retrieval with /learn/sarahs-law & /learn/safer-cycling-better-messages, and keeps /learn/crash-response top-2 on crash queries.
		/**
		 * @param {{ query: string, limit?: number }} toolArgs
		 */
		const runSearchGuidesTurn = (toolArgs) =>
			runAssistantTurn({
				supabase: corpusSupabase,
				messages: [{ role: 'user', content: toolArgs.query }],
				aiModelOverride: {
					model: { provider: 'openai', model: 'gpt-6-luna' },
					client: {
						async generateContent({ config }) {
							if (config?.tools) {
								return {
									text: '',
									toolCalls: [
										{
											id: 'call_guides_1',
											callId: 'call_guides_1',
											name: 'search_guides',
											args: toolArgs
										}
									]
								};
							}
							return {
								text: JSON.stringify({
									reply: 'Here are the matching Learn guides.',
									follow_up_question: null,
									learned_context: null
								}),
								toolCalls: []
							};
						}
					}
				}
			});

		const stateLawTurn = await runSearchGuidesTurn({
			query: 'What are the 3 feet safe-passing laws by state in Utah and Colorado?',
			limit: 5
		});
		assert.equal(
			stateLawTurn.recommendations[0]?.url,
			'/learn/safe-passing-laws?state=UT#utah',
			`Expected /learn/safe-passing-laws?state=UT#utah ranked #1 in #181 search_guides turn, got: ${stateLawTurn.recommendations.map((r) => r.url).join(', ')}`
		);
		assert.equal(stateLawTurn.recommendations[0].articleId, null);
		assert.equal(stateLawTurn.recommendations[0].id, 'safe-passing-laws');
		assert.equal(stateLawTurn.navigationTarget?.url, '/learn');

		const policyTurn = await runSearchGuidesTurn({
			query: "safe passing policy legislation like Sarah's Law",
			limit: 5
		});
		const policyUrls = policyTurn.recommendations.map((rec) => rec.url);
		assert.ok(policyUrls.includes('/learn/sarahs-law'));
		assert.ok(policyUrls.includes('/learn/safer-cycling-better-messages'));
		assert.ok(policyUrls.includes('/learn/safe-passing-laws'));
		assert.equal(
			policyTurn.recommendations.find((rec) => rec.url === '/learn/safe-passing-laws')?.articleId,
			null
		);

		const crashTurn = await runSearchGuidesTurn({
			query: 'What should I do after a bike crash?',
			limit: 4
		});
		assert.ok(
			crashTurn.recommendations
				.slice(0, 2)
				.map((rec) => rec.url)
				.includes('/learn/crash-response'),
			`Expected /learn/crash-response in top 2 on crash query, got: ${crashTurn.recommendations.map((r) => r.url).join(', ')}`
		);

		// 6. Hybrid chunk & statutory qualifier assertions on the full corpus
		const hybrid = await buildHybridArticleCandidates({
			supabase: corpusSupabase,
			queryText: 'What is the Utah 3 feet safe-passing law?',
			locationHint: 'Salt Lake City, UT'
		});
		const candidate = hybrid.candidates.find((entry) => entry.article.slug === 'safe-passing-laws');
		assert.ok(candidate, 'includes safe-passing-laws in hybrid AI/recommendation candidates');
		assert.equal(
			hybrid.candidates[0]?.article.slug,
			'safe-passing-laws',
			'ranks safe-passing-laws #1 in hybrid retrieval over the 73-article corpus'
		);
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
		assert.match(xml, /<loc>https:\/\/3fp\.org\/learn\/bike-map-errors<\/loc>/);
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

		const lawsSearchInputs = findElements(
			utahDoc,
			(el) => el.name === 'input' && el.attribs?.id === 'laws-search'
		);
		assert.equal(lawsSearchInputs.length, 1, 'keeps id="laws-search" on the <input> element');
		assert.match(
			lawsSearchInputs[0].attribs?.class || '',
			/(?:^|\s)scroll-mt-(?:\[calc\(var\(--app-header-height(?:,[^)]+)?\)\+5rem\)\]|40)(?=\s|$)/,
			'offsets #laws-search scroll margin so its label clears sticky .app-header'
		);

		const interactiveControls = [
			...lawsSearchInputs,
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

		// 7. Verify search label omits ZIP and 4ft+ (5) filter renders on both /learn/safe-passing-laws and /3feetplease/laws
		const searchLabel = findElements(
			utahDoc,
			(el) => el.name === 'label' && el.attribs?.for === 'laws-search'
		)[0];
		assert.ok(searchLabel, 'renders label[for="laws-search"]');
		assert.doesNotMatch(getElementText(searchLabel), /\bZIP\b/i);

		for (const filterUrl of [
			'https://3fp.org/learn/safe-passing-laws?filter=higher-standard',
			'https://3fp.org/learn/safe-passing-laws?filter=4ft%2B'
		]) {
			setTestUrl(filterUrl);
			const higherDoc = parseDocument(
				render(SafePassingLawsPage, { props: { data: basePageData } }).body
			);
			const fourFtBtn = findElements(
				higherDoc,
				(el) => el.name === 'button' && /4ft\+\s*\(5\)/i.test(getElementText(el))
			)[0];
			assert.ok(fourFtBtn, `renders 4ft+ (5) filter button for ${filterUrl}`);
			assert.equal(fourFtBtn.attribs?.['aria-pressed'], 'true');
			assert.match(fourFtBtn.attribs?.class || '', /\bmin-h-11\b/);
			assert.doesNotMatch(fourFtBtn.attribs?.class || '', /\brounded(?:-[a-z0-9[\]]+)?\b/);
			const higherDetails = findElements(
				higherDoc,
				(el) => el.name === 'details' && Boolean(el.attribs?.id)
			);
			assert.deepEqual(
				higherDetails.map((el) => el.attribs.id),
				['massachusetts', 'new-jersey', 'pennsylvania', 'south-dakota', 'vermont']
			);
		}

		setTestUrl('https://3fp.org/3feetplease/laws?filter=4ft%2B');
		const micrositeHigherDoc = parseDocument(
			render(MicrositePage, { props: { data: micrositeFixture } }).body
		);
		const micrositeFourFtBtn = findElements(
			micrositeHigherDoc,
			(el) => el.name === 'button' && /4ft\+\s*5/i.test(getElementText(el))
		)[0];
		assert.ok(micrositeFourFtBtn, 'renders 4ft+ 5 filter button on /3feetplease/laws');
		assert.equal(micrositeFourFtBtn.attribs?.['aria-pressed'], 'true');
		const micrositeHigherEntries = findElements(
			micrositeHigherDoc,
			(el) => el.name === 'details' && (el.attribs?.class || '').includes('law-entry')
		);
		assert.deepEqual(
			micrositeHigherEntries.map((el) => el.attribs.id),
			['massachusetts', 'new-jersey', 'pennsylvania', 'south-dakota', 'vermont']
		);

		// 8. Verify streamlined hero/summary/row chrome, zero 3FT Laws.xlsx occurrences, single bottom disclaimer, and CopyStatusButton
		setTestUrl('https://3fp.org/learn/safe-passing-laws');
		const fullBody = render(SafePassingLawsPage, { props: { data: basePageData } }).body;
		assert.equal(
			fullBody.includes('3FT Laws.xlsx'),
			false,
			'rendered HTML must not expose internal spreadsheet filename 3FT Laws.xlsx'
		);
		const fullDoc = parseDocument(fullBody);

		const heroHeader = findElements(fullDoc, (el) => el.name === 'header')[0];
		assert.ok(heroHeader, 'renders compact hero header');
		const heroText = getElementText(heroHeader);
		assert.doesNotMatch(heroText, /passing rules/i, 'omits duplicate passing-rule count badge');
		assert.doesNotMatch(heroText, /4ft\+ buffers/i, 'omits duplicate 4ft+ count badge');
		assert.equal(
			findElements(heroHeader, (el) => el.name === 'a' && el.attribs?.href === '#laws-search')
				.length,
			0,
			'omits redundant #laws-search jump link in hero'
		);
		assert.equal(
			findElements(
				heroHeader,
				(el) => el.name === 'a' && el.attribs?.href === '/learn/safer-cycling-better-messages'
			).length,
			1,
			'preserves Safety research link in hero'
		);

		const summaryBar = findElements(
			fullDoc,
			(el) => el.name === 'div' && el.attribs?.['aria-live'] === 'polite'
		)[0];
		assert.ok(summaryBar, 'renders polite live summary bar');
		const summaryBarText = getElementText(summaryBar).replace(/\s+/g, ' ').trim();
		assert.equal(summaryBarText, 'Showing 51 of 51 jurisdictions');

		const disclaimerMatches = fullBody.match(/not legal advice/gi) || [];
		assert.equal(
			disclaimerMatches.length,
			1,
			'displays educational legal-advice disclaimer exactly once'
		);
		const disclaimerSection = findElements(
			fullDoc,
			(el) => el.name === 'section' && el.attribs?.['aria-labelledby'] === 'laws-disclaimer-heading'
		)[0];
		assert.ok(disclaimerSection, 'renders bottom educational disclaimer section');
		const disclaimerText = getElementText(disclaimerSection).replace(/\s+/g, ' ').trim();
		assert.match(disclaimerText, /2022 state law reference/i);
		assert.doesNotMatch(disclaimerText, /3FT Laws\.xlsx/i);

		const paDetails = findElements(
			fullDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'pennsylvania'
		)[0];
		assert.ok(paDetails, 'renders Pennsylvania row');
		const paSummary = findElements(paDetails, (el) => el.name === 'summary')[0];
		const paSummaryText = getElementText(paSummary);
		assert.match(paSummaryText, /4 feet/i);
		assert.match(paSummaryText, /Higher or graduated standard/i);
		const paDl = findElements(paDetails, (el) => el.name === 'dl')[0];
		assert.ok(paDl, 'renders expanded metadata definition list');
		const paDtLabels = findElements(paDl, (el) => el.name === 'dt').map((el) =>
			getElementText(el).replace(/\s+/g, ' ').trim()
		);
		assert.deepEqual(paDtLabels, ['Statute / Regulation', 'Enacted']);
		const paDlText = getElementText(paDl);
		assert.match(paDlText, /2012/);
		assert.doesNotMatch(paDlText, /Minimum clearance|4 feet|Higher or graduated standard/i);
		const paCopyButtons = findElements(
			paDetails,
			(el) => el.name === 'button' && /Copy PA link/i.test(getElementText(el))
		);
		assert.equal(paCopyButtons.length, 1, 'renders Copy PA link button');
		assert.match(paCopyButtons[0].attribs?.class || '', /\bmin-h-11\b/);
		assert.equal(
			findElements(paDetails, (el) => el.name === 'a' && /Share PA link/i.test(getElementText(el)))
				.length,
			0,
			'removes Share PA link anchor'
		);

		const akDetails = findElements(
			fullDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'alaska'
		)[0];
		assert.ok(akDetails, 'renders Alaska row');
		const akDl = findElements(akDetails, (el) => el.name === 'dl')[0];
		const akDtLabels = findElements(akDl, (el) => el.name === 'dt').map((el) =>
			getElementText(el).replace(/\s+/g, ' ').trim()
		);
		assert.deepEqual(
			akDtLabels,
			['Statute / Regulation'],
			'omits Enacted and status fallback when law.passed is null'
		);
	});

	test('Streamlined hero omits #laws-search jump link, blank or cleared queries keep all 51 jurisdictions collapsed, and Copy link copies deep-link without filtering', async (t) => {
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

		/** @type {import('playwright').Browser | null} */
		let browser = null;
		try {
			browser = await chromium.launch({ headless: true, args: launchArgs });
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
				return;
			}
			browser = await chromium.launch({ headless: true, executablePath, args: launchArgs });
		}

		const clientCacheDir = mkdtempSync(join(tmpdir(), 'safe-passing-laws-client-vite-'));
		/** @type {http.Server | null} */
		let server = null;

		try {
			/** @type {Record<string, string>} */
			const browserVirtualModules = {
				'$app/state': `
					export const page = {
						get url() {
							return new URL(globalThis.__ROUTE_HREF || globalThis.location?.href || 'http://127.0.0.1/learn/safe-passing-laws');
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
				'virtual:safe-passing-laws-harness': `
					import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
					import '/src/app.css';
					import RootLayout from '/src/routes/+layout.svelte';
					import LearnLayout from '/src/routes/learn/+layout.svelte';
					import SafePassingLawsPage from '/src/routes/learn/safe-passing-laws/+page.svelte';
					import MicrositePage from '/src/routes/[siteSlug]/+page.svelte';

					let activeInstance = null;

					globalThis.__mountMicrositeLawsRoute = async ({ href, data }) => {
						const appTarget = document.getElementById('app');
						if (activeInstance) {
							unmount(activeInstance);
							activeInstance = null;
						}
						appTarget.innerHTML = '';
						window.scrollTo(0, 0);
						const resolvedUrl = new URL(href, window.location.origin);
						window.history.replaceState(null, '', resolvedUrl.pathname + resolvedUrl.search + resolvedUrl.hash);
						globalThis.__ROUTE_HREF = window.location.href;
						globalThis.__PAGE_DATA = data;

						flushSync(() => {
							activeInstance = mount(MicrositePage, {
								target: appTarget,
								props: { data }
							});
						});

						await tick();
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
					};

					globalThis.__mountLawsRoute = async ({ href, data }) => {
						const appTarget = document.getElementById('app');
						if (activeInstance) {
							unmount(activeInstance);
							activeInstance = null;
						}
						appTarget.innerHTML = '';
						window.scrollTo(0, 0);
						const resolvedUrl = new URL(href, window.location.origin);
						window.history.replaceState(null, '', resolvedUrl.pathname + resolvedUrl.search + resolvedUrl.hash);
						globalThis.__ROUTE_HREF = window.location.href;
						globalThis.__PAGE_DATA = data;

						const pageSnippet = createRawSnippet(() => ({
							render: () => '<div data-laws-leaf></div>',
							setup(target) {
								const leaf = mount(SafePassingLawsPage, { target, props: { data } });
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

					window.__LAWS_HARNESS_READY = true;
				`
			};

			const buildResult = await buildVite({
				root: PROJECT_ROOT,
				cacheDir: clientCacheDir,
				configFile: false,
				logLevel: 'error',
				resolve: {
					alias: {
						'#lib': resolve(PROJECT_ROOT, 'src/lib')
					}
				},
				plugins: [
					{
						name: 'safe-passing-laws-browser-virtuals',
						resolveId(id) {
							if (id in browserVirtualModules) return `\0${id}`;
							return null;
						},
						load(id) {
							if (id.startsWith('\0')) {
								const key = id.slice(1);
								if (key in browserVirtualModules) return browserVirtualModules[key];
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
						input: 'virtual:safe-passing-laws-harness',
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
						typeof item.source === 'string'
							? item.source
							: Buffer.from(item.source).toString('utf8');
				}
			}
			assert.ok(harnessJs && harnessCss, 'built client harness JS and CSS');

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

			server = http.createServer((req, res) => {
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
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				res.end(appHtml);
			});

			await new Promise((resolveListen) =>
				server?.listen(0, '127.0.0.1', () => resolveListen(undefined))
			);
			const addr = server.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			const origin = `http://127.0.0.1:${port}`;

			const pageFixtureData = {
				siteOrigin: 'https://3fp.org',
				visitorStateCode: 'CO',
				visitorLocationLabel: 'Denver, CO',
				article: {
					slug: 'safe-passing-laws',
					title: 'US State Safe-Passing Laws (3 Feet Law Directory)',
					category_slug: 'education',
					category_name: 'Education'
				},
				isProtectedCatalogArticle: true
			};

			const context = await browser.newContext({
				viewport: { width: 375, height: 667 },
				hasTouch: true,
				isMobile: true
			});
			try {
				await context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
				const page = await context.newPage();
				await page.goto(`${origin}/learn/safe-passing-laws`, { waitUntil: 'load' });
				await page.waitForFunction(
					() => Reflect.get(globalThis, '__LAWS_HARNESS_READY') === true,
					null,
					{ timeout: 30_000 }
				);

				// 1. Hero omits #laws-search jump link while #laws-search scroll margin still clears sticky .app-header (>= 77px) on 375x667 and 320x568
				for (const vp of [
					{ width: 375, height: 667 },
					{ width: 320, height: 568 }
				]) {
					await page.setViewportSize(vp);
					await page.evaluate(
						async (payload) => {
							const fn = Reflect.get(globalThis, '__mountLawsRoute');
							await fn(payload);
						},
						{ href: '/learn/safe-passing-laws', data: pageFixtureData }
					);

					assert.equal(
						await page.locator('a[href="#laws-search"]').count(),
						0,
						`Expected hero to omit #laws-search jump anchor at ${vp.width}x${vp.height}`
					);
					await page.evaluate(() => {
						document.getElementById('laws-search')?.scrollIntoView({ block: 'start' });
					});
					const bounds = await page.evaluate(() => {
						const header = document.querySelector('.app-header');
						const label = document.querySelector('label[for="laws-search"]');
						const input = document.getElementById('laws-search');
						if (!header || !label || !input) return null;
						const headerRect = header.getBoundingClientRect();
						const labelRect = label.getBoundingClientRect();
						const inputRect = input.getBoundingClientRect();
						return {
							headerBottom: headerRect.bottom,
							labelTop: labelRect.top,
							inputTop: inputRect.top
						};
					});
					assert.ok(bounds, 'found header, label[for="laws-search"], and #laws-search');
					assert.ok(
						bounds.labelTop >= bounds.headerBottom && bounds.labelTop >= 77,
						`Expected label[for="laws-search"] top (${bounds.labelTop}) >= headerBottom (${bounds.headerBottom}) and >= 77 at ${vp.width}x${vp.height}`
					);
					assert.ok(
						bounds.inputTop >= bounds.headerBottom && bounds.inputTop >= 77,
						`Expected #laws-search top (${bounds.inputTop}) >= headerBottom (${bounds.headerBottom}) and >= 77 at ${vp.width}x${vp.height}`
					);
				}

				// 2. Initial blank load and clearing "Virginia" keep all 51 rows collapsed ([])
				await page.setViewportSize({ width: 375, height: 667 });
				await page.evaluate(
					async (payload) => {
						const fn = Reflect.get(globalThis, '__mountLawsRoute');
						await fn(payload);
					},
					{ href: '/learn/safe-passing-laws', data: pageFixtureData }
				);
				const initialBlankState = await page.evaluate(() => {
					const nav = document.querySelector('nav[aria-label="Learn secondary navigation"]');
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						navText: (nav?.textContent || '').replace(/\s+/g, ' ').trim(),
						total: details.length,
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id)
					};
				});
				assert.doesNotMatch(initialBlankState.navText, /Create article|Edit article/i);
				assert.equal(initialBlankState.total, 51);
				assert.deepEqual(initialBlankState.openIds, []);

				await page.locator('#laws-search').fill('Virginia');
				const duringVirginia = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						total: details.length,
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id)
					};
				});
				assert.equal(duringVirginia.total, 2, 'Virginia matches Virginia and West Virginia');
				assert.deepEqual(duringVirginia.openIds, []);

				await page.locator('button[aria-label="Clear law search"]').click();
				const afterClearVirginia = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						total: details.length,
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id)
					};
				});
				assert.equal(afterClearVirginia.total, 51);
				assert.deepEqual(afterClearVirginia.openIds, []);

				// 3. Loading ?state=UT#utah opens ["utah"], then clicking Clear law search restores all 51 rows collapsed ([])
				await page.evaluate(
					async (payload) => {
						const fn = Reflect.get(globalThis, '__mountLawsRoute');
						await fn(payload);
					},
					{ href: '/learn/safe-passing-laws?state=UT#utah', data: pageFixtureData }
				);
				const initialUtah = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						total: details.length,
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id)
					};
				});
				assert.equal(initialUtah.total, 1);
				assert.deepEqual(initialUtah.openIds, ['utah']);

				await page.locator('button[aria-label="Clear law search"]').click();
				const afterClearUtah = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						total: details.length,
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id),
						pathnameAndSearch:
							window.location.pathname + window.location.search + window.location.hash
					};
				});
				assert.equal(afterClearUtah.total, 51);
				assert.deepEqual(afterClearUtah.openIds, []);
				assert.equal(afterClearUtah.pathnameAndSearch, '/learn/safe-passing-laws');

				// 4. Clicking 4ft+ (5) on /learn/safe-passing-laws filters to the 5 higher-standard states and syncs ?filter=higher-standard
				await page.locator('button', { hasText: /4ft\+\s*\(5\)/i }).click();
				const afterFourFtFilter = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					return {
						ids: details.map((el) => el.id),
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id),
						pathnameAndSearch:
							window.location.pathname + window.location.search + window.location.hash
					};
				});
				assert.deepEqual(afterFourFtFilter.ids, [
					'massachusetts',
					'new-jersey',
					'pennsylvania',
					'south-dakota',
					'vermont'
				]);
				assert.deepEqual(afterFourFtFilter.openIds, []);
				assert.equal(
					afterFourFtFilter.pathnameAndSearch,
					'/learn/safe-passing-laws?filter=higher-standard'
				);

				// 4b. Clicking Copy PA link copies canonical state deep-link, updates button & live status, handles clipboard errors, and keeps all 51 jurisdictions visible
				await page.evaluate(
					async (payload) => {
						const fn = Reflect.get(globalThis, '__mountLawsRoute');
						await fn(payload);
					},
					{ href: '/learn/safe-passing-laws', data: pageFixtureData }
				);
				await page.evaluate(() => {
					const copied = [];
					Reflect.set(globalThis, '__COPIED_TEXTS', copied);
					Reflect.set(globalThis, '__CLIPBOARD_FAIL', false);
					Object.defineProperty(navigator, 'clipboard', {
						configurable: true,
						value: {
							writeText: async (text) => {
								if (Reflect.get(globalThis, '__CLIPBOARD_FAIL')) {
									throw new Error('Clipboard permission denied');
								}
								copied.push(text);
							}
						}
					});
				});

				await page.locator('#pennsylvania > summary').click();
				const paCopyBtn = page.locator('#pennsylvania button[data-copy-state]');
				await paCopyBtn.click();

				const afterCopySuccess = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					const btn = document.querySelector('#pennsylvania button[data-copy-state]');
					const liveRegion = document.querySelector('#pennsylvania [role="status"]');
					const searchInput = /** @type {HTMLInputElement | null} */ (
						document.getElementById('laws-search')
					);
					return {
						copiedTexts: Reflect.get(globalThis, '__COPIED_TEXTS'),
						copyState: btn?.getAttribute('data-copy-state'),
						buttonText: (btn?.textContent || '').replace(/\s+/g, ' ').trim(),
						liveText: (liveRegion?.textContent || '').replace(/\s+/g, ' ').trim(),
						total: details.length,
						queryValue: searchInput?.value ?? '',
						searchParams: window.location.search
					};
				});
				assert.deepEqual(afterCopySuccess.copiedTexts, [
					'https://3fp.org/learn/safe-passing-laws?state=PA#pennsylvania'
				]);
				assert.equal(afterCopySuccess.copyState, 'copied');
				assert.match(afterCopySuccess.buttonText, /Copied!/i);
				assert.match(afterCopySuccess.liveText, /Pennsylvania/i);
				assert.equal(afterCopySuccess.total, 51);
				assert.equal(afterCopySuccess.queryValue, '');
				assert.equal(afterCopySuccess.searchParams, '');

				await page.evaluate(() => {
					Reflect.set(globalThis, '__CLIPBOARD_FAIL', true);
				});
				await paCopyBtn.click();

				const afterCopyError = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#laws-directory details[id]'));
					const btn = document.querySelector('#pennsylvania button[data-copy-state]');
					const liveRegion = document.querySelector('#pennsylvania [role="status"]');
					const searchInput = /** @type {HTMLInputElement | null} */ (
						document.getElementById('laws-search')
					);
					return {
						copyState: btn?.getAttribute('data-copy-state'),
						buttonText: (btn?.textContent || '').replace(/\s+/g, ' ').trim(),
						liveText: (liveRegion?.textContent || '').replace(/\s+/g, ' ').trim(),
						total: details.length,
						queryValue: searchInput?.value ?? '',
						searchParams: window.location.search
					};
				});
				assert.equal(afterCopyError.copyState, 'error');
				assert.match(afterCopyError.buttonText, /Copy failed/i);
				assert.match(afterCopyError.liveText, /Unable to copy Pennsylvania/i);
				assert.equal(afterCopyError.total, 51);
				assert.equal(afterCopyError.queryValue, '');
				assert.equal(afterCopyError.searchParams, '');

				// 4c. Mobile compact rows, sticky search + single-row filters at scrollY=1500, zero horizontal overflow, and zero rounded-* classes at 320x568 and 375x667
				for (const vp of [
					{ width: 320, height: 568 },
					{ width: 375, height: 667 }
				]) {
					await page.setViewportSize(vp);
					await page.evaluate(
						async (payload) => {
							const fn = Reflect.get(globalThis, '__mountLawsRoute');
							await fn(payload);
						},
						{ href: '/learn/safe-passing-laws', data: pageFixtureData }
					);

					const mobileMetrics = await page.evaluate(() => {
						const summaries = Array.from(
							document.querySelectorAll('#laws-directory details > summary')
						);
						const heights = summaries.map((el) => el.getBoundingClientRect().height);
						const avgHeight = heights.reduce((sum, h) => sum + h, 0) / heights.length;
						const alabamaHeight =
							document.querySelector('#alabama > summary')?.getBoundingClientRect().height || 0;

						const checkNoChevronOverlap = (slug) => {
							const summary = document.querySelector(`#${slug} > summary`);
							if (!summary) return { ok: false, reason: 'missing summary' };
							const children = Array.from(summary.children);
							const chevronEl = children[children.length - 1];
							const chevronRect = chevronEl.getBoundingClientRect();
							for (let i = 0; i < children.length - 1; i++) {
								const rect = children[i].getBoundingClientRect();
								if (rect.right > chevronRect.left + 1) {
									return {
										ok: false,
										reason: `child ${i} right (${rect.right}) > chevron left (${chevronRect.left})`
									};
								}
							}
							return { ok: true, height: summary.getBoundingClientRect().height };
						};

						const filterGroup = document.querySelector(
							'[role="group"][aria-label="Filter jurisdictions by rule status"]'
						);
						const filterButtons = filterGroup
							? Array.from(filterGroup.querySelectorAll('button')).map((btn) => {
									const r = btn.getBoundingClientRect();
									return { top: r.top, height: r.height };
								})
							: [];

						const lawsRoot = document.querySelector('[data-laws-leaf]');
						const roundedClasses = lawsRoot
							? Array.from(lawsRoot.querySelectorAll('*'))
									.map((el) => el.getAttribute('class') || '')
									.filter((cls) => /\brounded(?:-[a-z0-9[\]]+)?\b/.test(cls))
							: [];

						return {
							summaryCount: summaries.length,
							avgHeight,
							alabamaHeight,
							california: checkNoChevronOverlap('california'),
							dc: checkNoChevronOverlap('district-of-columbia'),
							filterButtons,
							scrollWidth: document.documentElement.scrollWidth,
							innerWidth: window.innerWidth,
							roundedClasses
						};
					});

					assert.equal(mobileMetrics.summaryCount, 51);
					assert.ok(
						mobileMetrics.avgHeight <= (vp.width <= 320 ? 115 : 100),
						`Expected compact average <summary> height at ${vp.width}x${vp.height}, got ${mobileMetrics.avgHeight.toFixed(1)}px`
					);
					assert.ok(
						mobileMetrics.alabamaHeight >= 56 && mobileMetrics.alabamaHeight <= 95,
						`Expected Alabama <summary> height between 56px and 95px at ${vp.width}x${vp.height}, got ${mobileMetrics.alabamaHeight.toFixed(1)}px`
					);
					assert.equal(
						mobileMetrics.california.ok,
						true,
						`California row should not overlap chevron at ${vp.width}x${vp.height}: ${mobileMetrics.california.reason || ''}`
					);
					assert.equal(
						mobileMetrics.dc.ok,
						true,
						`District of Columbia row should not overlap chevron at ${vp.width}x${vp.height}: ${mobileMetrics.dc.reason || ''}`
					);
					assert.ok(mobileMetrics.filterButtons.length >= 4);
					const firstBtnTop = mobileMetrics.filterButtons[0].top;
					for (const btn of mobileMetrics.filterButtons) {
						assert.ok(
							Math.abs(btn.top - firstBtnTop) <= 2,
							`Expected single-row category filters at ${vp.width}x${vp.height}, got tops ${firstBtnTop} vs ${btn.top}`
						);
						assert.ok(btn.height >= 44, `Expected >=44px touch target, got ${btn.height}px`);
					}
					assert.ok(
						mobileMetrics.scrollWidth <= mobileMetrics.innerWidth,
						`Expected zero horizontal overflow at ${vp.width}x${vp.height}, got scrollWidth=${mobileMetrics.scrollWidth} > innerWidth=${mobileMetrics.innerWidth}`
					);
					assert.deepEqual(
						mobileMetrics.roundedClasses,
						[],
						`Expected zero rounded-* classes in rendered page at ${vp.width}x${vp.height}`
					);

					// Scroll to scrollY=1500 and verify #laws-search and sticky bar stay visible below .app-header
					const scrolledMetrics = await page.evaluate(async () => {
						window.scrollTo(0, 1500);
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						const header = document.querySelector('.app-header');
						const input = document.getElementById('laws-search');
						const filterGroup = document.querySelector(
							'[role="group"][aria-label="Filter jurisdictions by rule status"]'
						);
						if (!header || !input || !filterGroup) return null;
						const headerRect = header.getBoundingClientRect();
						const inputRect = input.getBoundingClientRect();
						const filterRect = filterGroup.getBoundingClientRect();
						return {
							scrollY: window.scrollY,
							headerBottom: headerRect.bottom,
							inputTop: inputRect.top,
							inputBottom: inputRect.bottom,
							filterBottom: filterRect.bottom,
							scrollWidth: document.documentElement.scrollWidth,
							innerWidth: window.innerWidth
						};
					});
					assert.ok(scrolledMetrics, 'found sticky search elements after scrolling');
					assert.ok(
						scrolledMetrics.scrollY >= 1400,
						`Expected scrollY >= 1400, got ${scrolledMetrics.scrollY}`
					);
					assert.ok(
						scrolledMetrics.inputTop >= scrolledMetrics.headerBottom - 1 &&
							scrolledMetrics.inputBottom <= vp.height,
						`Expected #laws-search to stay visible below .app-header at scrollY=1500 (${vp.width}x${vp.height}): top=${scrolledMetrics.inputTop}, bottom=${scrolledMetrics.inputBottom}, headerBottom=${scrolledMetrics.headerBottom}`
					);
					assert.ok(
						scrolledMetrics.filterBottom <= vp.height,
						`Expected filter bar to remain within viewport at scrollY=1500 (${vp.width}x${vp.height})`
					);
					assert.ok(
						scrolledMetrics.scrollWidth <= scrolledMetrics.innerWidth,
						`Expected zero horizontal overflow at scrollY=1500 (${vp.width}x${vp.height})`
					);

					// Scroll back to top and click visitor quick-jump (#colorado); verify details#colorado clears both .app-header and sticky bar
					await page.evaluate(() => window.scrollTo(0, 0));
					await page.locator('a[href="#colorado"]').click();
					const jumpMetrics = await page.evaluate(async () => {
						await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						const colorado = document.getElementById('colorado');
						const stickyBar = document.getElementById('laws-search')?.closest('.sticky');
						if (!colorado || !stickyBar) return null;
						return {
							open: colorado.hasAttribute('open'),
							coloradoTop: colorado.getBoundingClientRect().top,
							stickyBottom: stickyBar.getBoundingClientRect().bottom
						};
					});
					assert.ok(jumpMetrics, 'found #colorado and sticky bar after visitor quick-jump');
					assert.equal(jumpMetrics.open, true, 'visitor quick-jump opens details#colorado');
					assert.ok(
						jumpMetrics.coloradoTop >= jumpMetrics.stickyBottom - 1,
						`Expected details#colorado top (${jumpMetrics.coloradoTop}) >= sticky bar bottom (${jumpMetrics.stickyBottom}) at ${vp.width}x${vp.height}`
					);
				}

				// 5. Microsite /3feetplease/laws supports 4ft+ filter and resets openLawSlugs on Clear law search and Show all states
				const micrositeConfig = buildThreeFeetPleaseSite({
					group: { slug: '3-feet-please', name: '3 Feet Please' }
				});
				const micrositeLawsPage = micrositeConfig.site_pages.find((p) => p.slug === 'laws');
				const micrositePageData = {
					site: {
						basePath: '/3feetplease',
						group: {
							id: '3fp-group',
							slug: '3-feet-please',
							name: '3 Feet Please',
							tagline: 'Cycling is freedom'
						},
						siteConfig: micrositeConfig,
						rides: [],
						volunteerEvents: [],
						newsPosts: [],
						assetBuckets: [],
						photoBucket: null,
						instagramPosts: [],
						storyParagraphs: [],
						taxonomy: { audiences: [], disciplines: [], skills: [] }
					},
					currentPage: micrositeLawsPage
				};

				await page.evaluate(
					async (payload) => {
						const fn = Reflect.get(globalThis, '__mountMicrositeLawsRoute');
						await fn(payload);
					},
					{ href: '/3feetplease/laws', data: micrositePageData }
				);

				await page.locator('.laws-directory-filters button', { hasText: /4ft\+/i }).click();
				const micrositeFourFtState = await page.evaluate(() => {
					const details = Array.from(document.querySelectorAll('#state-laws details.law-entry'));
					return {
						ids: details.map((el) => el.id),
						openIds: details.filter((el) => el.hasAttribute('open')).map((el) => el.id),
						pathnameAndSearch:
							window.location.pathname + window.location.search + window.location.hash
					};
				});
				assert.deepEqual(micrositeFourFtState.ids, [
					'massachusetts',
					'new-jersey',
					'pennsylvania',
					'south-dakota',
					'vermont'
				]);
				assert.deepEqual(micrositeFourFtState.openIds, ['massachusetts']);
				assert.equal(
					micrositeFourFtState.pathnameAndSearch,
					'/3feetplease/laws?filter=higher-standard'
				);

				// Search "Vermont" under 4ft+ filter (opens ["vermont"]), then click Clear law search -> resets openLawSlugs to ["massachusetts"]
				await page.locator('.laws-directory-search input').fill('Vermont');
				const micrositeVermontOpen = await page.evaluate(() =>
					Array.from(document.querySelectorAll('#state-laws details.law-entry[open]')).map(
						(el) => el.id
					)
				);
				assert.deepEqual(micrositeVermontOpen, ['vermont']);

				await page.locator('button[aria-label="Clear law search"]').click();
				const micrositeAfterClear = await page.evaluate(() => ({
					total: document.querySelectorAll('#state-laws details.law-entry').length,
					openIds: Array.from(document.querySelectorAll('#state-laws details.law-entry[open]')).map(
						(el) => el.id
					)
				}));
				assert.equal(micrositeAfterClear.total, 5);
				assert.deepEqual(micrositeAfterClear.openIds, ['massachusetts']);

				// Search non-matching "Utah negligently" -> empty state -> click "Show all states" -> resets filter to all (51) and openLawSlugs to ["alabama"]
				await page.locator('.laws-directory-search input').fill('Utah negligently');
				await page.locator('button', { hasText: /Show all states/i }).click();
				const micrositeAfterResetAll = await page.evaluate(() => ({
					total: document.querySelectorAll('#state-laws details.law-entry').length,
					openIds: Array.from(document.querySelectorAll('#state-laws details.law-entry[open]')).map(
						(el) => el.id
					),
					pathnameAndSearch:
						window.location.pathname + window.location.search + window.location.hash
				}));
				assert.equal(micrositeAfterResetAll.total, 51);
				assert.deepEqual(micrositeAfterResetAll.openIds, ['alabama']);
				assert.equal(micrositeAfterResetAll.pathnameAndSearch, '/3feetplease/laws');
			} finally {
				await context.close();
			}
		} finally {
			if (server) {
				await new Promise((resolveClose) => server?.close(() => resolveClose(undefined)));
			}
			await browser.close();
			rmSync(clientCacheDir, { recursive: true, force: true });
		}
	});
});
