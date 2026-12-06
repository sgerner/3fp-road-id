import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer } from 'vite';
import safetyReport from '../content/safetyReport.json' with { type: 'json' };
import { normalizeAssistantHref } from '../ai/assistantMessage.js';
import { extractMarkdownHeadings, renderLearnMarkdown } from '../learn/markdown.js';
import { generateLearnReadingAid } from '../learn/readingAid.js';
import {
	resolveLearnSectionHref,
	resolveMarkdownSectionId,
	resolveSafePassingLawSectionHref,
	resolveSafetyReportSectionHref
} from '../learn/sectionTargets.js';
import { THREE_FEET_LAWS, parseLawDirectoryUrlState } from '../microsites/laws.js';
import { isSafeInternalPath } from '../security/navigation.js';
import { runAssistantTurn } from './assistantCore.js';
import { dispatchContextualAssistantRequest } from './assistantDispatch.js';
import { slugifyLearn } from './learnCatalog.js';
import { buildLearnArticleChunks, inferLearnArticleSearchSignals } from './learnDiscovery.js';
import { handleLearnSearchRequest, searchLearnArticles } from './learnSearch.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '../../..');
const SECTION_TARGETS_VITE_CACHE_DIR = resolve(
	PROJECT_ROOT,
	'node_modules/.vite-learn-section-targets-test'
);

function setTestUrl(url) {
	globalThis.__LEARN_SECTION_TARGETS_TEST_URL = url;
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

function getFullElementText(node) {
	if (!node) return '';
	if (node.type === 'text') return node.data || '';
	if (node.type === 'tag' || node.type === 'script') {
		return (node.children || []).map(getFullElementText).join('');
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
 * @param {{ articles?: any[], chunks?: any[], categories?: any[], subcategories?: any[] }} [options]
 */
function createFakeCorpusSupabase({
	articles = [],
	chunks = [],
	categories = [],
	subcategories = []
} = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {
		learn_articles: articles,
		learn_article_chunks: chunks,
		learn_categories: categories,
		learn_subcategories: subcategories,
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
					rows.sort(
						(a, b) =>
							String(a?.[col] ?? '').localeCompare(String(b?.[col] ?? ''), undefined, {
								numeric: true
							}) * dir
					);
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
				textSearch(col, webQuery) {
					const cleanTerms = String(webQuery || '')
						.replace(/\bOR\b/gi, ' ')
						.replace(/[^a-z0-9\s-]/gi, ' ')
						.toLowerCase()
						.split(/\s+/)
						.filter((token) => token.length >= 2);
					if (cleanTerms.length > 0) {
						filters.push((row) => {
							const hay = String(
								row?.search_text ||
									`${row?.title || ''} ${row?.summary || ''} ${row?.body_markdown || ''} ${row?.heading || ''} ${row?.chunk_text || ''}`
							).toLowerCase();
							return cleanTerms.some((term) => hay.includes(term));
						});
					}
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
				lte(col, val) {
					if (String(col).includes('.')) return builder;
					filters.push((row) => Number(row?.[col] ?? 0) <= Number(val));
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

/** @type {{ articles: any[], chunks: any[], categories: any[], subcategories: any[] } | null} */
let cachedCorpus = null;

/**
 * @returns {{ articles: any[], chunks: any[], categories: any[], subcategories: any[] }}
 */
function loadWikiCorpus() {
	if (!cachedCorpus) {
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
		/** @type {Record<string, string>} */
		const subcategoryNames = {
			'complete-streets': 'Complete Streets',
			elections: 'Elections'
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
			const subcategorySlug = pathParts.length >= 3 ? pathParts[1].toLowerCase() : null;
			const subcategoryName = subcategorySlug
				? subcategoryNames[subcategorySlug] || subcategorySlug
				: null;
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
				embedding: chunk.embedding_literal,
				search_text: `${chunk.heading} ${chunk.chunk_text}`.toLowerCase()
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
				subcategory_slug: subcategorySlug,
				subcategory_name: subcategoryName,
				sort_order: articles.length,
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
				is_published: true,
				search_text: [title, summary, categoryName, subcategoryName, body, aid.readerSummary]
					.filter(Boolean)
					.join(' ')
					.toLowerCase()
			});
			chunks.push(...articleChunks);
		}

		const subcategories = [
			{
				category_slug: 'policies',
				slug: 'complete-streets',
				name: 'Complete Streets',
				sort_order: 1
			},
			{
				category_slug: 'policies',
				slug: 'elections',
				name: 'Elections',
				sort_order: 2
			}
		];

		const categories = [
			{
				slug: 'policies',
				name: 'Policies',
				description: 'Advocacy, ordinances, and legislative toolkits.',
				sort_order: 1
			},
			{
				slug: 'education',
				name: 'Education',
				description: 'Rider skills, passing laws, and safety research.',
				sort_order: 2
			}
		];

		cachedCorpus = { articles, chunks, categories, subcategories };
	}
	return cachedCorpus;
}

/** @type {import('vite').ViteDevServer | null} */
let viteServer = null;
/** @type {any} */
let render = null;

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
					return new URL(globalThis.__LEARN_SECTION_TARGETS_TEST_URL ?? 'https://3fp.org/learn');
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
					textSearch() { return query; },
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
				globalThis.__LEARN_SECTION_TARGETS_SUPABASE ?? emptyClient;
			export const createRequestSupabaseClient = () =>
				globalThis.__LEARN_SECTION_TARGETS_SUPABASE ?? emptyClient;
		`
	};

	viteServer = await createServer({
		root: PROJECT_ROOT,
		cacheDir: SECTION_TARGETS_VITE_CACHE_DIR,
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
				name: 'learn-section-targets-ssr-stubs',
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
	delete globalThis.__LEARN_SECTION_TARGETS_TEST_URL;
	delete globalThis.__LEARN_SECTION_TARGETS_SUPABASE;
	if (viteServer) {
		await viteServer.close();
		viteServer = null;
	}
});

describe('sectionTargets runtime helper and safety validation', () => {
	test('resolves all 51 safe-passing-laws state headings into ?state=<stateCode>#<slug> URLs', () => {
		assert.equal(THREE_FEET_LAWS.length, 51);
		for (const law of THREE_FEET_LAWS) {
			const heading = `${law.state} (${law.stateCode})`;
			const href = resolveLearnSectionHref({ slug: 'safe-passing-laws' }, heading);
			assert.equal(href, `/learn/safe-passing-laws?state=${law.stateCode}#${law.slug}`);
			assert.equal(isSafeInternalPath(href), true);

			const url = new URL(href, 'https://3fp.org');
			const parsed = parseLawDirectoryUrlState(url.searchParams, url.hash, THREE_FEET_LAWS);
			assert.equal(parsed.stateCode, law.stateCode);
			assert.equal(parsed.expandedSlug, law.slug);
			assert.equal(parsed.scrollTargetSlug, law.slug);
		}

		assert.equal(
			resolveSafePassingLawSectionHref('Pennsylvania (PA)'),
			'/learn/safe-passing-laws?state=PA#pennsylvania'
		);
		assert.equal(resolveSafePassingLawSectionHref('Overview'), '/learn/safe-passing-laws');
		assert.equal(
			resolveSafePassingLawSectionHref('Unknown Jurisdiction'),
			'/learn/safe-passing-laws'
		);
	});

	test('resolves safer-cycling-better-messages chapters and Quick Campaign Guide to #section.id and #start', () => {
		for (const section of safetyReport.sections) {
			const href = resolveLearnSectionHref(
				{ slug: 'safer-cycling-better-messages' },
				section.title
			);
			assert.equal(href, `/learn/safer-cycling-better-messages#${section.id}`);
			assert.equal(isSafeInternalPath(href), true);
		}

		assert.equal(
			resolveSafetyReportSectionHref('5. Doors, junctions and large vehicles'),
			'/learn/safer-cycling-better-messages#chapter-5'
		);
		assert.equal(
			resolveSafetyReportSectionHref('Quick Campaign Guide'),
			'/learn/safer-cycling-better-messages#start'
		);
		assert.equal(
			resolveSafetyReportSectionHref('Overview'),
			'/learn/safer-cycling-better-messages'
		);
	});

	test('slugifies markdown guide headings with markdown.js rules, omits Overview, and enforces isSafeInternalPath', async () => {
		const insuranceRaw = readFileSync(
			resolve(PROJECT_ROOT, 'docs/3ftwiki/community/insurance.md'),
			'utf8'
		)
			.split(/^---\s*$/m)
			.slice(2)
			.join('---\n')
			.trim();
		const insuranceHtml = await renderLearnMarkdown(insuranceRaw);
		assert.match(insuranceHtml, /id="liability-waivers"/);

		assert.equal(
			resolveLearnSectionHref(
				{ slug: 'navigating-insurance', body_markdown: insuranceRaw },
				'Liability Waivers'
			),
			'/learn/navigating-insurance#liability-waivers'
		);
		assert.equal(
			resolveLearnSectionHref({ slug: 'navigating-insurance' }, 'Liability Waivers'),
			'/learn/navigating-insurance#liability-waivers'
		);
		assert.equal(
			resolveLearnSectionHref({ slug: 'navigating-insurance' }, 'Overview'),
			'/learn/navigating-insurance'
		);
		assert.equal(
			resolveMarkdownSectionId({}, '**Directors & Officers (D&O)**'),
			'directors-officers-do'
		);

		// Placeholder and unsafe slug rejection
		assert.equal(resolveLearnSectionHref({ slug: 'to-do' }, 'Section'), '');
		assert.equal(resolveLearnSectionHref({ slug: '' }, 'Section'), '');

		// normalizeAssistantHref preserves query and hash while stripping trailing pathname slashes
		assert.equal(
			normalizeAssistantHref('/learn/safe-passing-laws/?state=PA#pennsylvania'),
			'/learn/safe-passing-laws?state=PA#pennsylvania'
		);
		assert.equal(
			normalizeAssistantHref('/learn/navigating-insurance/#liability-waivers'),
			'/learn/navigating-insurance#liability-waivers'
		);
		assert.equal(
			normalizeAssistantHref('https://3fp.org/learn/safe-passing-laws/?state=PA#pennsylvania'),
			'/learn/safe-passing-laws?state=PA#pennsylvania'
		);
		assert.equal(normalizeAssistantHref('//evil.example/learn/navigating-insurance'), '');
		assert.equal(normalizeAssistantHref('javascript:alert(1)'), '');
		assert.equal(normalizeAssistantHref('/learn/to-do#section'), '');
		assert.equal(isSafeInternalPath('https://evil.example/learn/navigating-insurance'), false);
	});
});

describe('Search and AI assistant section-anchor emission', () => {
	test('searchLearnArticles and GET /api/learn/search emit matched_href for Pennsylvania, dutch reach, and waiver', async () => {
		const corpus = loadWikiCorpus();
		const supabase = createFakeCorpusSupabase(corpus);

		const paRes = await searchLearnArticles({ supabase, query: 'Pennsylvania' });
		const paLaw = paRes.articles.find((article) => article.slug === 'safe-passing-laws');
		assert.ok(paLaw, 'expected State Safe-Passing Laws for Pennsylvania');
		assert.equal(paLaw.matched_heading, 'Pennsylvania (PA)');
		assert.equal(paLaw.matched_href, '/learn/safe-passing-laws?state=PA#pennsylvania');

		const dutchRes = await searchLearnArticles({ supabase, query: 'dutch reach' });
		const dutchReport = dutchRes.articles.find(
			(article) => article.slug === 'safer-cycling-better-messages'
		);
		assert.ok(dutchReport, 'expected Safer Cycling, Better Messages for dutch reach');
		assert.equal(dutchReport.matched_heading, '5. Doors, junctions and large vehicles');
		assert.equal(dutchReport.matched_href, '/learn/safer-cycling-better-messages#chapter-5');

		const waiverEvent = {
			url: new URL('https://3fp.org/api/learn/search?q=waiver'),
			cookies: {},
			getClientAddress: () => '127.0.0.88',
			request: new Request('https://3fp.org/api/learn/search?q=waiver')
		};
		const waiverResponse = await handleLearnSearchRequest(waiverEvent, {
			getClient: async () => ({ user: null, supabase })
		});
		assert.equal(waiverResponse.status, 200);
		const waiverPayload = await waiverResponse.json();
		const insuranceMatch = waiverPayload.articles.find(
			(article) => article.slug === 'navigating-insurance'
		);
		assert.ok(insuranceMatch, 'expected Navigating Insurance for waiver');
		assert.equal(insuranceMatch.matched_heading, 'Liability Waivers');
		assert.equal(insuranceMatch.matched_href, '/learn/navigating-insurance#liability-waivers');
	});

	test('POST /api/ai/assistant includes section query and hash targets in learn-library and discover modes', async () => {
		const corpus = loadWikiCorpus();
		const supabase = createFakeCorpusSupabase(corpus);
		const { POST: assistantRoutePost } = await ssrLoad('/src/routes/api/ai/assistant/+server.js');
		const privateEnvModule = await ssrLoad('$app/env/private');

		const originalFetch = globalThis.fetch;
		globalThis.fetch = /** @type {typeof fetch} */ (
			async (input, init) => {
				const url =
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
				if (url === 'https://api.openai.com/v1/responses') {
					const parsed = JSON.parse(String(init?.body || '{}'));
					const schemaName = parsed?.text?.format?.name;
					const promptText = JSON.stringify(parsed?.input || '');
					let searchQuery = 'Pennsylvania safe passing law';
					if (/dutch reach/i.test(promptText)) {
						searchQuery = 'dutch reach';
					} else if (/liability waiver/i.test(promptText)) {
						searchQuery = 'liability waiver';
					}
					const outputText =
						schemaName === 'learn_navigation_intent'
							? JSON.stringify({ search_query: searchQuery })
							: JSON.stringify({ text: 'Open the matching section directly.' });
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

		globalThis.__LEARN_SECTION_TARGETS_SUPABASE = supabase;
		privateEnvModule.__setTestOpenAiKey('test-section-targets-key');
		try {
			for (const testCase of [
				{
					question: 'What is the Pennsylvania safe passing law?',
					expectedUrl: '/learn/safe-passing-laws?state=PA#pennsylvania'
				},
				{
					question: 'Where does the report cover the Dutch Reach?',
					expectedUrl: '/learn/safer-cycling-better-messages#chapter-5'
				},
				{
					question: 'Do we need a liability waiver for a group ride?',
					expectedUrl: '/learn/navigating-insurance#liability-waivers'
				}
			]) {
				const learnLibBody = {
					mode: 'learn-library',
					pathname: '/learn',
					messages: [{ role: 'user', content: testCase.question }]
				};
				const learnLibRes = await assistantRoutePost({
					url: new URL('https://3fp.org/api/ai/assistant'),
					cookies: { get: () => undefined },
					getClientAddress: () => '127.0.0.91',
					request: new Request('https://3fp.org/api/ai/assistant', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(learnLibBody)
					})
				});
				assert.equal(learnLibRes.status, 200);
				const learnLibJson = await learnLibRes.json();
				assert.equal(learnLibJson.mode, 'learn-library');
				assert.ok(
					learnLibJson.recommendations.some((rec) => rec.url === testCase.expectedUrl),
					`Expected ${testCase.expectedUrl} in learn-library recommendations, got: ${learnLibJson.recommendations.map((r) => r.url).join(', ')}`
				);
			}

			// Discover mode via runAssistantTurn (search_guides tool)
			for (const discoverCase of [
				{
					query: 'Pennsylvania safe passing law',
					expectedUrl: '/learn/safe-passing-laws?state=PA#pennsylvania'
				},
				{
					query: 'dutch reach',
					expectedUrl: '/learn/safer-cycling-better-messages#chapter-5'
				},
				{
					query: 'liability waiver',
					expectedUrl: '/learn/navigating-insurance#liability-waivers'
				}
			]) {
				const turn = await runAssistantTurn({
					supabase,
					messages: [{ role: 'user', content: discoverCase.query }],
					aiModelOverride: {
						model: { provider: 'openai', model: 'gpt-6-luna' },
						client: {
							async generateContent({ config }) {
								if (config?.tools) {
									return {
										text: '',
										toolCalls: [
											{
												id: 'call_1',
												callId: 'call_1',
												name: 'search_guides',
												args: { query: discoverCase.query, limit: 4 }
											}
										]
									};
								}
								return {
									text: JSON.stringify({
										reply: 'Matching section found.',
										follow_up_question: null,
										learned_context: null
									}),
									toolCalls: []
								};
							}
						}
					}
				});
				assert.ok(
					turn.recommendations.some((rec) => rec.url === discoverCase.expectedUrl),
					`Expected ${discoverCase.expectedUrl} in discover recommendations, got: ${turn.recommendations.map((r) => r.url).join(', ')}`
				);
			}
		} finally {
			privateEnvModule.__setTestOpenAiKey('');
			delete globalThis.__LEARN_SECTION_TARGETS_SUPABASE;
			globalThis.fetch = originalFetch;
		}
	});
});

describe('SSR card bindings, target disclosures, and faceted category search', () => {
	test('Learn hub cards bind to matched_href on active search, guard unsafe hrefs, and target routes expand Pennsylvania and Chapter 5', async () => {
		const corpus = loadWikiCorpus();
		const supabase = createFakeCorpusSupabase(corpus);
		const LearnHubPage = (await ssrLoad('/src/routes/learn/+page.svelte')).default;
		const SafePassingLawsPage = (await ssrLoad('/src/routes/learn/safe-passing-laws/+page.svelte'))
			.default;
		const { load: loadSafePassingLaws } = await ssrLoad(
			'/src/routes/learn/safe-passing-laws/+page.server.js'
		);

		const [paSearch, dutchSearch, waiverSearch] = await Promise.all([
			searchLearnArticles({ supabase, query: 'Pennsylvania' }),
			searchLearnArticles({ supabase, query: 'dutch reach' }),
			searchLearnArticles({ supabase, query: 'waiver' })
		]);

		setTestUrl('https://3fp.org/learn?q=Pennsylvania');
		const hubHtml = render(LearnHubPage, {
			props: {
				data: {
					canEdit: false,
					articles: [],
					categories: [],
					subcategories: [],
					featuredReport: {
						sourceCount: 19,
						stepCount: 7,
						templateCount: 9,
						quickPdfUrl: '/safety-report-quick.pdf',
						posters: []
					},
					initialQuery: 'Pennsylvania',
					initialCategory: 'all',
					initialSearchResults: [
						...paSearch.articles.filter((a) => a.slug === 'safe-passing-laws'),
						...dutchSearch.articles.filter((a) => a.slug === 'safer-cycling-better-messages'),
						...waiverSearch.articles.filter((a) => a.slug === 'navigating-insurance'),
						{
							id: 'unsafe-card',
							slug: 'crash-response',
							title: 'Crash Response',
							category_slug: 'education',
							category_name: 'Education',
							matched_heading: 'External',
							matched_href: 'https://evil.example/phish',
							matched_snippet: 'Fallback test'
						}
					]
				}
			}
		}).body;

		const hubDoc = parseDocument(hubHtml);
		const anchors = findElements(hubDoc, (el) => el.name === 'a');
		const hrefs = anchors.map((el) => el.attribs?.href).filter(Boolean);
		assert.ok(hrefs.includes('/learn/safe-passing-laws?state=PA#pennsylvania'));
		assert.ok(hrefs.includes('/learn/safer-cycling-better-messages#chapter-5'));
		assert.ok(hrefs.includes('/learn/navigating-insurance#liability-waivers'));
		assert.ok(hrefs.includes('/learn/crash-response'));
		assert.equal(
			hrefs.some((href) => href.includes('evil.example')),
			false,
			'never renders unsafe external matched_href'
		);

		// Verify /learn/safe-passing-laws?state=PA#pennsylvania expands Pennsylvania instead of Alabama
		setTestUrl('https://3fp.org/learn/safe-passing-laws?state=PA#pennsylvania');
		const lawsData = await loadSafePassingLaws({
			url: new URL('https://3fp.org/learn/safe-passing-laws?state=PA#pennsylvania'),
			locals: { visitorLocation: null },
			setHeaders: () => {}
		});
		const lawsHtml = render(SafePassingLawsPage, { props: { data: lawsData } }).body;
		const lawsDoc = parseDocument(lawsHtml);
		const paDetails = findElements(
			lawsDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'pennsylvania'
		)[0];
		const alDetails = findElements(
			lawsDoc,
			(el) => el.name === 'details' && el.attribs?.id === 'alabama'
		)[0];
		assert.ok(paDetails, 'renders Pennsylvania details disclosure');
		assert.equal(Object.hasOwn(paDetails.attribs, 'open'), true);
		assert.equal(Boolean(alDetails && Object.hasOwn(alDetails.attribs, 'open')), false);

		// Verify prose hash realignment wiring in /learn/[slug]/+page.svelte
		const articlePageSource = readFileSync(
			resolve(PROJECT_ROOT, 'src/routes/learn/[slug]/+page.svelte'),
			'utf8'
		);
		assert.match(articlePageSource, /enhanceLearnProse\(proseEl\)/);
		assert.match(articlePageSource, /realignHashScrollTarget\(\)/);
	});

	test('/learn/category/[slug] syncs ?subcategory=, facets counts, keeps General mounted at 0, and renders recovery buttons', async () => {
		const corpus = loadWikiCorpus();
		const supabase = createFakeCorpusSupabase(corpus);
		globalThis.__LEARN_SECTION_TARGETS_SUPABASE = supabase;

		try {
			const { load: loadCategoryPage } = await ssrLoad(
				'/src/routes/learn/category/[slug]/+page.server.js'
			);
			const CategoryPage = (await ssrLoad('/src/routes/learn/category/[slug]/+page.svelte'))
				.default;

			// 1. Searching "tucson" under "Elections" on /learn/category/policies
			const tucsonUrl = new URL(
				'https://3fp.org/learn/category/policies?subcategory=elections&q=tucson'
			);
			setTestUrl(tucsonUrl.toString());
			const tucsonData = await loadCategoryPage({
				params: { slug: 'policies' },
				url: tucsonUrl,
				cookies: { get: () => undefined }
			});
			assert.equal(tucsonData.initialSubcategory, 'elections');
			assert.equal(tucsonData.initialQuery, 'tucson');
			assert.equal(tucsonData.initialSearchResults?.length, 1);

			const tucsonHtml = render(CategoryPage, { props: { data: tucsonData } }).body;
			const tucsonDoc = parseDocument(tucsonHtml);

			assert.match(tucsonHtml, /0 results in Elections/i);
			assert.match(tucsonHtml, /1 match across all Policies/i);

			const buttons = findElements(tucsonDoc, (el) => el.name === 'button');
			const buttonTexts = buttons.map((btn) => getFullElementText(btn).replace(/\s+/g, ' ').trim());

			assert.ok(
				buttonTexts.some((text) => /Show 1 match across all Policies/i.test(text)),
				`Expected "Show 1 match across all Policies" button, got: ${buttonTexts.join(' | ')}`
			);
			assert.ok(
				buttonTexts.some((text) => /^Clear subcategory filter$/i.test(text)),
				`Expected "Clear subcategory filter" button, got: ${buttonTexts.join(' | ')}`
			);

			// Verify faceted counts on All, General, Complete Streets, Elections buttons and rectangular styling
			const navGroup = findElements(
				tucsonDoc,
				(el) => el.attribs?.['aria-label'] === 'Filter by subcategory'
			)[0];
			assert.ok(navGroup, 'renders subcategory filter group');
			const filterButtons = findElements(navGroup, (el) => el.name === 'button');
			const filterLabels = filterButtons.map((btn) => ({
				text: getFullElementText(btn).replace(/\s+/g, ' ').trim(),
				pressed: btn.attribs?.['aria-pressed'],
				className: btn.attribs?.class || ''
			}));
			assert.deepEqual(
				filterLabels.map((item) => ({ text: item.text, pressed: item.pressed })),
				[
					{ text: 'All 1', pressed: 'false' },
					{ text: 'General 0', pressed: 'false' },
					{ text: 'Complete Streets 1', pressed: 'false' },
					{ text: 'Elections 0', pressed: 'true' }
				]
			);
			for (const item of filterLabels) {
				assert.match(item.className, /pointer-coarse:min-h-11/);
				assert.equal(/\brounded(?:-[a-z0-9[\]]+)?\b/.test(item.className), false);
			}

			// 2. Searching "candidate" with "General" active (?subcategory=general alias -> uncategorized)
			const candidateUrl = new URL(
				'https://3fp.org/learn/category/policies?subcategory=general&q=candidate'
			);
			setTestUrl(candidateUrl.toString());
			const candidateData = await loadCategoryPage({
				params: { slug: 'policies' },
				url: candidateUrl,
				cookies: { get: () => undefined }
			});
			assert.equal(candidateData.initialSubcategory, 'uncategorized');

			// Also test with canEdit: true to ensure manual reorder remains disabled during search
			const candidateHtml = render(CategoryPage, {
				props: { data: { ...candidateData, canEdit: true } }
			}).body;
			const candidateDoc = parseDocument(candidateHtml);
			const candidateNav = findElements(
				candidateDoc,
				(el) => el.attribs?.['aria-label'] === 'Filter by subcategory'
			)[0];
			const candidateFilterButtons = findElements(candidateNav, (el) => el.name === 'button');
			const generalBtn = candidateFilterButtons.find((btn) =>
				/^General\b/.test(getFullElementText(btn).replace(/\s+/g, ' ').trim())
			);
			assert.ok(generalBtn, 'keeps General filter button mounted when search count is 0');
			assert.equal(getFullElementText(generalBtn).replace(/\s+/g, ' ').trim(), 'General 0');
			assert.equal(generalBtn.attribs?.['aria-pressed'], 'true');
			assert.equal('disabled' in (generalBtn.attribs || {}), false);

			const reorderBtn = findElements(candidateDoc, (el) => el.name === 'button').find((btn) =>
				/Clear search to reorder|Reorder content/i.test(
					getElementText(btn).replace(/\s+/g, ' ').trim()
				)
			);
			assert.ok(reorderBtn, 'renders reorder control in disabled state');
			assert.equal('disabled' in (reorderBtn.attribs || {}), true);
			assert.equal(reorderBtn.attribs?.['aria-disabled'], 'true');

			// Verify Policies (with subcategories) renders subcategory count badge and numbered section headings on unfiltered view
			const policiesAllUrl = new URL('https://3fp.org/learn/category/policies');
			setTestUrl(policiesAllUrl.toString());
			const policiesAllData = await loadCategoryPage({
				params: { slug: 'policies' },
				url: policiesAllUrl,
				cookies: { get: () => undefined }
			});
			const policiesAllHtml = render(CategoryPage, { props: { data: policiesAllData } }).body;
			assert.match(policiesAllHtml, /02\s+subcategories/i);
			assert.match(policiesAllHtml, /id="category-group-/);

			// 3. Zero-subcategory category (/learn/category/general) hides Subcategories: 00, empty violet bands, duplicate search labels, and duplicate General group heading for both guests and editors
			for (const canEditFlag of [false, true]) {
				setTestUrl('https://3fp.org/learn/category/general');
				const generalHtml = render(CategoryPage, {
					props: {
						data: {
							currentUser: canEditFlag ? { id: 'editor-1' } : null,
							canEdit: canEditFlag,
							category: {
								slug: 'general',
								name: 'General',
								description:
									'Guides, references, and community-edited resources for this topic area.'
							},
							subcategories: [],
							articles: [
								{
									id: 'gen-1',
									slug: 'welcome-to-3fp',
									title: 'Welcome to 3 Feet Please',
									summary: 'Introduction to the shared field guide.',
									category_slug: 'general',
									category_name: 'General',
									subcategory_slug: null
								}
							],
							initialQuery: '',
							initialSubcategory: 'all',
							initialSearchResults: null
						}
					}
				}).body;
				const generalDoc = parseDocument(generalHtml);
				assert.doesNotMatch(generalHtml, /\b00\s*subcategories\b|Subcategories\s*00/i);
				assert.doesNotMatch(generalHtml, /Search this category/i);
				assert.equal(
					findElements(generalDoc, (el) => (el.attribs?.class || '').includes('bg-secondary-500'))
						.length,
					0,
					`Expected zero bg-secondary-500 bands on /learn/category/general (canEdit=${canEditFlag})`
				);
				const generalH2s = findElements(generalDoc, (el) => el.name === 'h2').map((h2) =>
					getElementText(h2).replace(/\s+/g, ' ').trim()
				);
				assert.equal(
					generalH2s.includes('General'),
					false,
					`Expected no duplicate General h2 section heading (canEdit=${canEditFlag}), got ${generalH2s.join(', ')}`
				);
			}
		} finally {
			delete globalThis.__LEARN_SECTION_TARGETS_SUPABASE;
		}
	});
});
