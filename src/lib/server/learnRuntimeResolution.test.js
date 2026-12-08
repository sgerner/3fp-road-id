import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { parseDocument } from 'htmlparser2';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const INDEX_ROBOTS = 'index,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1';
const NOINDEX_ROBOTS = 'noindex,follow,max-image-preview:large,max-snippet:-1,max-video-preview:-1';

module.registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const SUPABASE_SERVICE_ROLE_KEY = "";'
			};
		}
		if (specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon-test-key"; export const PUBLIC_URL_BASE = "https://3fp.org";'
			};
		}
		if (!context.parentURL?.includes('/node_modules/') && specifier.startsWith('#lib/')) {
			const relTarget = path.join(repoRoot, 'src/lib', specifier.slice('#lib/'.length));
			const resolvedPath =
				fs.existsSync(relTarget) && fs.statSync(relTarget).isFile()
					? relTarget
					: fs.existsSync(`${relTarget}.js`)
						? `${relTarget}.js`
						: relTarget;
			return {
				shortCircuit: true,
				url: pathToFileURL(resolvedPath).href
			};
		}
		return nextResolve(specifier, context);
	}
});

const {
	buildLearnArticleView,
	listLearnAssetsForArticle,
	listLearnRecentAssets,
	listPublishedLearnArticles
} = await import('./learn.js');
const { filterLearnAttachmentAssets } = await import('../learn/altText.js');
const { isPlaceholderLearnArticle } = await import('./learnRecommendations.js');
const { searchLearnArticles } = await import('./learnSearch.js');
const { getAssistantTriggerSuffix, getContextualModeDefaults, tokenizeReportCitations } =
	await import('../ai/assistantHelpers.js');
const SAFETY_REPORT = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'src/lib/content/safetyReport.json'), 'utf8')
);
const learnSlugServer = await import('../../routes/learn/[slug]/+page.server.js');
const learnCategoryServer = await import('../../routes/learn/category/[slug]/+page.server.js');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;
/** @type {any} */
let ssrRender = null;
/** @type {any} */
let createRawSnippet = null;

/**
 * @param {string} url
 * @param {Record<string, any>} [pageData]
 */
function setCombinedRouteState(url, pageData = {}) {
	globalThis.__LEARN_COMBINED_TEST_URL = url;
	globalThis.__LEARN_COMBINED_TEST_DATA = pageData;
}

/**
 * @param {string} headHtml
 */
function parseHeadElements(headHtml) {
	const doc = parseDocument(headHtml);
	/** @type {Array<{ name: string, attribs: Record<string, string>, text: string }>} */
	const elements = [];

	/** @param {any} node */
	function visit(node) {
		if (!node) return;
		if (node.type === 'tag' || node.type === 'script') {
			const text = (node.children || [])
				.filter((/** @type {any} */ child) => child.type === 'text')
				.map((/** @type {any} */ child) => child.data || '')
				.join('');
			elements.push({
				name: node.name,
				attribs: { ...node.attribs },
				text
			});
			return;
		}
		for (const child of node.children || []) {
			visit(child);
		}
	}

	visit(doc);
	return elements;
}

/**
 * @param {Array<{ name: string, attribs: Record<string, string>, text: string }>} elements
 * @param {string} attrName
 * @param {string} attrValue
 */
function findMetaContent(elements, attrName, attrValue) {
	return elements.find((el) => el.name === 'meta' && el.attribs[attrName] === attrValue)?.attribs
		.content;
}

before(async () => {
	const virtualModules = {
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.__LEARN_COMBINED_TEST_URL ?? 'https://3fp.org/learn');
				},
				get data() {
					return globalThis.__LEARN_COMBINED_TEST_DATA ?? {};
				},
				state: {},
				params: {}
			};
		`,
		'$app/navigation': `
			export const goto = async () => {};
			export const refreshAll = async () => {};
			export const afterNavigate = () => {};
			export const replaceState = () => {};
		`,
		'$app/env': `
			export const browser = false;
			export const dev = false;
		`,
		'$app/env/public': `
			export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
			export const PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
			export const PUBLIC_TURNSTILE_SITE_KEY = '';
			export const PUBLIC_STRIPE_PUBLISHABLE_KEY = '';
			export const PUBLIC_URL_BASE = 'https://3fp.org';
		`,
		'$app/forms': `
			export const enhance = () => ({ destroy() {} });
		`
	};

	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vite-learn-combined-'));
	vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
		resolve: {
			alias: {
				'#lib': path.resolve(repoRoot, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'learn-combined-sveltekit-stubs',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		],
		server: { middlewareMode: true, hmr: false, ws: false }
	});

	({ render: ssrRender } = await vite.ssrLoadModule('svelte/server'));
	({ createRawSnippet } = await vite.ssrLoadModule('svelte'));
});

after(async () => {
	delete globalThis.__LEARN_COMBINED_TEST_URL;
	delete globalThis.__LEARN_COMBINED_TEST_DATA;
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

function createQueryChain(resolvedValue) {
	const chain = {
		select: () => chain,
		eq: () => chain,
		neq: () => chain,
		in: () => chain,
		lte: () => chain,
		gte: () => chain,
		ilike: () => chain,
		or: () => chain,
		textSearch: () => chain,
		order: () => chain,
		limit: () => chain,
		maybeSingle: async () => resolvedValue,
		then: (onFulfilled, onRejected) => Promise.resolve(resolvedValue).then(onFulfilled, onRejected)
	};
	return chain;
}

test('runtime Learn asset resolution drops null joins and blank public_url rows while deriving fallback filenames', async () => {
	const visibleCallerClient = {
		from(table) {
			assert.equal(table, 'learn_articles');
			return createQueryChain({ data: { id: 'art-asset-check' }, error: null });
		}
	};
	const mockServiceClient = {
		from(table) {
			assert.equal(table, 'learn_article_asset_links');
			return createQueryChain({
				data: [
					null,
					{
						id: 'link-null',
						usage_kind: 'attachment',
						sort_order: 0,
						created_at: '2026-03-03T00:00:00Z',
						asset: null
					},
					{
						id: 'link-empty-url',
						usage_kind: 'attachment',
						sort_order: 1,
						asset: {
							id: 'asset-1',
							file_name: 'worksheet.pdf',
							public_url: '   '
						}
					},
					{
						id: 'link-valid',
						usage_kind: 'attachment',
						sort_order: 2,
						created_at: '2026-03-04T00:00:00Z',
						asset: {
							id: 'asset-2',
							article_id: null,
							file_name: '',
							object_path: 'imports/complete-streets/Complete%20Streets%20Checklist.pdf',
							mime_type: 'application/pdf',
							public_url:
								'https://example.supabase.co/storage/v1/object/public/learn-media/checklist.pdf'
						}
					}
				],
				error: null
			});
		}
	};

	const resolved = await listLearnAssetsForArticle(visibleCallerClient, 'art-asset-check', {
		serviceSupabase: mockServiceClient
	});
	assert.equal(resolved.length, 1);
	const [normalized] = resolved;
	assert.equal(
		normalized.public_url,
		'https://example.supabase.co/storage/v1/object/public/learn-media/checklist.pdf'
	);
	assert.equal(normalized.file_name, 'Complete Streets Checklist.pdf');
	assert.equal(normalized.link_id, 'link-valid');
	assert.equal(normalized.usage_kind, 'attachment');
	assert.equal(normalized.sort_order, 2);

	const recentAssets = await listLearnRecentAssets({
		from(table) {
			assert.equal(table, 'learn_assets');
			return createQueryChain({
				data: [
					{ id: 'blank-url', file_name: 'ignored.pdf', public_url: '' },
					{
						id: 'recent-valid',
						file_name: '',
						object_path: 'uploads/council-briefing.pdf',
						public_url:
							'https://example.supabase.co/storage/v1/object/public/learn-media/council-briefing.pdf'
					}
				],
				error: null
			});
		}
	});
	assert.equal(recentAssets.length, 1);
	assert.equal(recentAssets[0].file_name, 'council-briefing.pdf');

	assert.deepEqual(
		filterLearnAttachmentAssets([
			{ id: 'bad-empty-url', usage_kind: 'attachment', file_name: 'bad.pdf', public_url: '' },
			{ id: 'bad-empty-both', usage_kind: 'attachment' },
			{
				id: 'embedded-img',
				usage_kind: 'embedded',
				file_name: 'map.png',
				public_url: 'https://example.org/map.png'
			},
			normalized
		]).map((item) => item.id),
		['asset-2']
	);
});

test('listLearnAssetsForArticle enforces caller article visibility before reading shared service-role asset links', async () => {
	let serviceCalled = false;
	const hiddenCallerClient = {
		from(table) {
			assert.equal(table, 'learn_articles');
			return createQueryChain({ data: null, error: null });
		}
	};

	const deniedResult = await listLearnAssetsForArticle(hiddenCallerClient, 'unpublished-article', {
		getServiceClient: () => {
			serviceCalled = true;
			throw new Error('Service client must not be invoked when caller cannot read article');
		}
	});
	assert.deepEqual(deniedResult, []);
	assert.equal(serviceCalled, false);

	const eighteenSharedRows = Array.from({ length: 18 }, (_, index) => ({
		id: `link-${index + 1}`,
		usage_kind: 'attachment',
		sort_order: index,
		created_at: '2026-03-05T00:00:00Z',
		asset: {
			id: `asset-${index + 1}`,
			article_id: null,
			file_name: `advocacy-resource-${index + 1}.pdf`,
			mime_type: 'application/pdf',
			public_url: `https://example.supabase.co/storage/v1/object/public/learn-media/advocacy-resource-${index + 1}.pdf`
		}
	}));

	const visibleCallerClient = {
		from(table) {
			assert.equal(table, 'learn_articles');
			return createQueryChain({ data: { id: 'complete-streets-id' }, error: null });
		}
	};

	let queriedTable = '';
	const mockServiceClient = {
		from(table) {
			queriedTable = table;
			return createQueryChain({
				data: [
					...eighteenSharedRows,
					{ id: 'dangling-link', usage_kind: 'attachment', sort_order: 99, asset: null }
				],
				error: null
			});
		}
	};

	const resolvedAssets = await listLearnAssetsForArticle(
		visibleCallerClient,
		'complete-streets-id',
		{
			getServiceClient: () => {
				serviceCalled = true;
				return mockServiceClient;
			}
		}
	);

	assert.equal(serviceCalled, true);
	assert.equal(queriedTable, 'learn_article_asset_links');
	assert.equal(resolvedAssets.length, 18);
	for (const asset of resolvedAssets) {
		assert.ok(asset.public_url.startsWith('https://'));
		assert.ok(asset.file_name.endsWith('.pdf'));
	}
});

test('placeholder guides like to-do are excluded from Learn directory, category listings, related cards, search, and anon article loads', async () => {
	const sampleRows = [
		{
			id: 'art-todo',
			title: 'To-Do',
			slug: 'to-do',
			summary: 'Placeholder checklist',
			category_slug: 'general',
			category_name: 'General',
			import_source_path: 'docs/3ftwiki/todo.md',
			is_published: true,
			updated_at: '2026-03-10T00:00:00Z'
		},
		{
			id: 'art-valid',
			title: 'Complete Streets Examples',
			slug: 'complete-streets-examples',
			summary: 'Model ordinances and worksheets.',
			category_slug: 'general',
			category_name: 'General',
			import_source_path: 'docs/3ftwiki/policies/complete-streets/examples.md',
			is_published: true,
			updated_at: '2026-03-09T00:00:00Z'
		}
	];

	assert.equal(isPlaceholderLearnArticle(sampleRows[0]), true);
	assert.equal(isPlaceholderLearnArticle(sampleRows[1]), false);

	const mockCatalogSupabase = {
		rpc: async () => ({ data: [], error: null }),
		from(table) {
			if (table === 'learn_articles') {
				return createQueryChain({ data: sampleRows, error: null });
			}
			if (table === 'learn_article_chunks') {
				return createQueryChain({ data: [], error: null });
			}
			return createQueryChain({ data: [], error: null });
		}
	};

	const published = await listPublishedLearnArticles(mockCatalogSupabase);
	assert.ok(!published.some((item) => item.slug === 'to-do'));
	assert.ok(published.some((item) => item.slug === 'complete-streets-examples'));

	const searchResult = await searchLearnArticles({
		supabase: mockCatalogSupabase,
		query: 'placeholder checklist ordinances'
	});
	assert.ok(!searchResult.articles.some((item) => item.slug === 'to-do'));

	// Category loader source & behavior check
	const categorySource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/category/[slug]/+page.server.js'),
		'utf8'
	);
	assert.ok(categorySource.includes('isPlaceholderLearnArticle'));
	assert.equal(typeof learnCategoryServer.load, 'function');

	// Mock Supabase REST fetch for route server load checks (redirect + anon 404)
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const reqUrl = String(input);
		if (reqUrl.includes('/rest/v1/learn_articles') && reqUrl.includes('slug=eq.to-do')) {
			return new Response(JSON.stringify(sampleRows[0]), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		if (reqUrl.includes('/rest/v1/learn_articles')) {
			return new Response(JSON.stringify(null), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		return new Response(JSON.stringify([]), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	};

	const emptyCookies = /** @type {any} */ ({ get: () => undefined });

	try {
		// Legacy election interview slug redirects to canonical guide slug
		await assert.rejects(
			() =>
				learnSlugServer.load(
					/** @type {any} */ ({
						params: { slug: 'hosting-a-candidate-podcast-or-video-interview' },
						url: new URL('https://3fp.org/learn/hosting-a-candidate-podcast-or-video-interview'),
						cookies: emptyCookies
					})
				),
			(/** @type {any} */ err) => {
				assert.equal(err?.status, 308);
				assert.equal(
					err?.location,
					'/learn/hosting-a-candidate-podcast-or-long-form-video-interview'
				);
				return true;
			}
		);

		// Anonymous request to /learn/to-do throws HTTP 404 when article row is placeholder
		await assert.rejects(
			() =>
				learnSlugServer.load(
					/** @type {any} */ ({
						params: { slug: 'to-do' },
						url: new URL('https://3fp.org/learn/to-do'),
						cookies: emptyCookies
					})
				),
			(/** @type {any} */ err) => {
				assert.equal(err?.status, 404);
				return true;
			}
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('tokenizeReportCitations turns inline [R##] tokens into safe template segments and SAFETY_REPORT maps all 19 multi-chapter studies', async () => {
	const validRecords = SAFETY_REPORT.sources.map((/** @type {any} */ src) => src.id || src.record);
	const segments = tokenizeReportCitations(
		'Passing signage worked best with road markings [R42] and enforcement [R15, R47], while [R999] and <img src=x onerror=alert(1)> stay plain text.',
		validRecords
	);

	const citations = segments.filter((seg) => seg.type === 'citation');
	assert.deepEqual(citations, [
		{ type: 'citation', record: 'R42', label: '[R42]', targetId: 'ref-R42' },
		{ type: 'citation', record: 'R15', label: '[R15]', targetId: 'ref-R15' },
		{ type: 'citation', record: 'R47', label: '[R47]', targetId: 'ref-R47' }
	]);
	const joinedText = segments
		.map((seg) => (seg.type === 'citation' ? seg.label : seg.value))
		.join('');
	assert.ok(joinedText.includes('[R999]'));
	assert.ok(joinedText.includes('<img src=x onerror=alert(1)>'));

	// Verify 19 multi-chapter studies in SAFETY_REPORT and R47's chapter membership
	const multiChapterStudies = SAFETY_REPORT.sources.filter((/** @type {any} */ src) => {
		const recordId = src.id || src.record;
		const chapters = SAFETY_REPORT.sections.filter(
			(/** @type {any} */ sec) => sec.id !== 'references' && sec.sourceIds?.includes(recordId)
		);
		return chapters.length > 1;
	});
	assert.equal(multiChapterStudies.length, 19);

	const r47Chapters = SAFETY_REPORT.sections
		.filter((/** @type {any} */ sec) => sec.id !== 'references' && sec.sourceIds?.includes('R47'))
		.map((/** @type {any} */ sec) => sec.id);
	assert.ok(r47Chapters.includes('chapter-3'));
	assert.ok(r47Chapters.includes('chapter-12'));

	// Verify GlobalAssistant.svelte renders safety-report citations via Svelte template nodes instead of @html
	const globalAssistantCitationSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/ai/GlobalAssistant.svelte'),
		'utf8'
	);
	const safetyReportBranch =
		globalAssistantCitationSource.match(
			/\{:else if entry\.role === 'assistant' && entry\.mode === 'safety-report'\}([\s\S]*?)\{:else\}/
		)?.[1] ?? '';
	assert.ok(safetyReportBranch.includes('getSafetyReportMessageSegments(entry)'));
	assert.ok(safetyReportBranch.includes('openTarget(segment.targetId, event)'));
	assert.ok(!safetyReportBranch.includes('{@html'));

	// Verify buildLearnArticleView strips Wiki.js directives from stored reader_summary and key_takeaways
	const directiveView = await buildLearnArticleView({
		id: '22222222-2222-4222-8222-222222222222',
		title: 'Directive Cleanup Check',
		slug: 'directive-cleanup-check',
		summary: 'Concise overview for coalition organizers.',
		reader_summary: 'Key guidance for coalition meetings {.is-info}',
		key_takeaways: ['Confirm council agenda deadlines early {.is-warning}'],
		body_markdown: '## Preparation\n\n> Agenda tip\n{.is-info}\n'
	});
	assert.equal(directiveView.readerSummary, 'Key guidance for coalition meetings');
	assert.deepEqual(directiveView.keyTakeaways, ['Confirm council agenda deadlines early']);
});

test('combined Learn/[slug], SafetyReport, and GlobalAssistant routes preserve revision-preview noindex, runtime asset/citation resolution, and accessible assistant triggers', async () => {
	assert.ok(vite && ssrRender && createRawSnippet, 'expected Vite SSR harness');

	const articleRow = {
		id: 'art-complete-streets',
		title: 'Complete Streets Examples',
		slug: 'complete-streets-examples',
		summary: 'Model Complete Streets policies, checklists, and council templates.',
		reader_summary: 'Practical Complete Streets reference {.is-info}',
		key_takeaways: ['Pair policy adoption with measurable implementation milestones {.is-warning}'],
		body_markdown: [
			'## Policy Templates',
			'',
			'> Coordinate early with public works and transit staff.',
			'{.is-info}',
			'',
			'- [Candidate Questionnaire](04-how-to-write-an-effective-candidate-questionnaire.md)',
			'{.links-list}'
		].join('\n'),
		editor_mode: 'markdown',
		category_slug: 'policies',
		category_name: 'Policies',
		cover_image_url: '/learn/complete-streets-cover.jpg',
		is_published: true,
		last_revision_number: 2,
		created_at: '2026-02-01T00:00:00Z',
		updated_at: '2026-03-01T00:00:00Z',
		created_by_user_id: 'author-1',
		updated_by_user_id: 'author-1'
	};

	const revisionRows = [
		{
			id: 'rev-2',
			article_id: articleRow.id,
			revision_number: 2,
			title: articleRow.title,
			summary: articleRow.summary,
			body_markdown: articleRow.body_markdown,
			editor_mode: 'markdown',
			category_slug: 'policies',
			category_name: 'Policies',
			cover_image_url: articleRow.cover_image_url,
			created_at: '2026-03-01T00:00:00Z',
			created_by_user_id: 'author-1'
		},
		{
			id: 'rev-1',
			article_id: articleRow.id,
			revision_number: 1,
			title: 'Complete Streets Examples (Initial Draft)',
			summary: 'Earlier draft summary for historical inspection.',
			body_markdown: '## Draft Notes\n\n> Historical note for reviewers.\n{.is-warning}\n',
			editor_mode: 'markdown',
			category_slug: 'policies',
			category_name: 'Policies',
			cover_image_url: articleRow.cover_image_url,
			created_at: '2026-02-10T00:00:00Z',
			created_by_user_id: 'author-1'
		}
	];

	const sharedAssetLinks = [
		{
			id: 'link-valid-pdf',
			usage_kind: 'attachment',
			sort_order: 0,
			created_at: '2026-02-15T00:00:00Z',
			asset: {
				id: 'asset-valid-pdf',
				article_id: null,
				file_name: '',
				object_path: 'imports/complete-streets/Complete%20Streets%20Ordinance%20Checklist.pdf',
				mime_type: 'application/pdf',
				public_url:
					'https://example.supabase.co/storage/v1/object/public/learn-media/ordinance-checklist.pdf',
				uploaded_by_user_id: 'author-1'
			}
		},
		{
			id: 'link-null-asset',
			usage_kind: 'attachment',
			sort_order: 1,
			created_at: '2026-02-15T00:00:00Z',
			asset: null
		},
		{
			id: 'link-blank-url',
			usage_kind: 'attachment',
			sort_order: 2,
			created_at: '2026-02-15T00:00:00Z',
			asset: {
				id: 'asset-blank-url',
				file_name: 'broken.pdf',
				mime_type: 'application/pdf',
				public_url: '   '
			}
		},
		{
			id: 'link-embedded-img',
			usage_kind: 'embedded',
			sort_order: 3,
			created_at: '2026-02-15T00:00:00Z',
			asset: {
				id: 'asset-embedded-img',
				file_name: 'diagram.png',
				mime_type: 'image/png',
				public_url: 'https://example.supabase.co/storage/v1/object/public/learn-media/diagram.png'
			}
		}
	];

	const relatedRows = [
		{
			id: 'art-todo',
			title: 'To-Do',
			slug: 'to-do',
			summary: 'Internal placeholder',
			category_name: 'Policies',
			updated_at: '2026-03-02T00:00:00Z'
		},
		{
			id: 'art-questionnaire',
			title: 'How to Write an Effective Candidate Questionnaire',
			slug: 'how-to-write-an-effective-candidate-questionnaire',
			summary: 'Step-by-step election questionnaire guide.',
			category_name: 'Policies',
			updated_at: '2026-02-28T00:00:00Z'
		}
	];

	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const reqUrl = String(input);
		if (reqUrl.includes('/rest/v1/learn_articles')) {
			if (reqUrl.includes('slug=eq.complete-streets-examples')) {
				return new Response(JSON.stringify(articleRow), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			if (reqUrl.includes(`id=eq.${articleRow.id}`)) {
				return new Response(JSON.stringify({ id: articleRow.id }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			if (reqUrl.includes(`id=neq.${articleRow.id}`)) {
				return new Response(JSON.stringify(relatedRows), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		}
		if (reqUrl.includes('/rest/v1/learn_article_revisions')) {
			return new Response(JSON.stringify(revisionRows), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		if (reqUrl.includes('/rest/v1/learn_article_asset_links')) {
			return new Response(JSON.stringify(sharedAssetLinks), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		if (reqUrl.includes('/rest/v1/public_profiles')) {
			return new Response(
				JSON.stringify([{ user_id: 'author-1', full_name: 'Alex Rivera', avatar_url: null }]),
				{
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				}
			);
		}
		return new Response(JSON.stringify([]), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	};

	const emptyCookies = /** @type {any} */ ({ get: () => undefined });

	try {
		const { default: LearnLayout } = await vite.ssrLoadModule('/src/routes/learn/+layout.svelte');
		const { default: LearnArticlePage } = await vite.ssrLoadModule(
			'/src/routes/learn/[slug]/+page.svelte'
		);
		const { default: SafetyReportPage } = await vite.ssrLoadModule(
			'/src/routes/learn/safer-cycling-better-messages/+page.svelte'
		);
		const { default: EvidenceExplorer } = await vite.ssrLoadModule(
			'/src/lib/components/safety-report/EvidenceExplorer.svelte'
		);
		const { default: GlobalAssistant } = await vite.ssrLoadModule(
			'/src/lib/components/ai/GlobalAssistant.svelte'
		);

		// 1. Published /learn/[slug] load + SSR render
		const publishedUrl = 'https://3fp.org/learn/complete-streets-examples';
		const publishedData = await learnSlugServer.load(
			/** @type {any} */ ({
				params: { slug: 'complete-streets-examples' },
				url: new URL(publishedUrl),
				cookies: emptyCookies
			})
		);
		assert.equal(publishedData.viewingRevision, null);
		assert.deepEqual(
			publishedData.relatedArticles.map((/** @type {any} */ item) => item.slug),
			['how-to-write-an-effective-candidate-questionnaire']
		);

		setCombinedRouteState(publishedUrl, publishedData);
		const publishedPage = ssrRender(LearnArticlePage, {
			props: { data: publishedData, form: null }
		});
		const publishedLayout = ssrRender(LearnLayout, {
			props: {
				children: createRawSnippet(() => ({ render: () => publishedPage.body }))
			}
		});
		const publishedAssistant = ssrRender(GlobalAssistant, {
			props: { pathname: '/learn/complete-streets-examples' }
		});

		const publishedHead = parseHeadElements(publishedPage.head);
		assert.equal(findMetaContent(publishedHead, 'name', 'robots'), INDEX_ROBOTS);
		assert.equal(
			publishedHead.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs
				.href,
			publishedUrl
		);
		assert.doesNotMatch(publishedLayout.body, /Ask about this article/);
		assert.doesNotMatch(publishedLayout.body, /Viewing revision/);
		assert.match(publishedLayout.body, /<blockquote data-callout="info">/);
		assert.match(
			publishedLayout.body,
			/href="\/learn\/how-to-write-an-effective-candidate-questionnaire"/
		);
		assert.doesNotMatch(publishedLayout.body, /\{\.(?:is-|links-list)/);
		assert.match(publishedLayout.body, /Complete Streets Ordinance Checklist\.pdf/);
		assert.doesNotMatch(publishedLayout.body, /broken\.pdf/);
		assert.doesNotMatch(publishedLayout.body, /diagram\.png/);
		assert.match(publishedAssistant.body, /, open 3FP assistant \(General discovery\)/);

		const learnArticleRouteSource = fs.readFileSync(
			path.join(repoRoot, 'src/routes/learn/[slug]/+page.svelte'),
			'utf8'
		);
		assert.match(learnArticleRouteSource, /if \(data\?\.viewingRevision\) return;/);
		assert.match(
			learnArticleRouteSource,
			/assistantContext\.register\(\(\) => \(\{\s*mode: 'learn-article'/
		);

		// 2. Revision-preview /learn/[slug]?revision=rev-1 preserves noindex, strips revision from canonical,
		// suppresses learn-article registration, shows layout revision banner, and keeps resolved attachments.
		const revisionUrl = 'https://3fp.org/learn/complete-streets-examples?revision=rev-1';
		const revisionData = await learnSlugServer.load(
			/** @type {any} */ ({
				params: { slug: 'complete-streets-examples' },
				url: new URL(revisionUrl),
				cookies: emptyCookies
			})
		);
		assert.ok(revisionData.viewingRevision);
		assert.equal(revisionData.viewingRevision.id, 'rev-1');
		assert.equal(revisionData.viewingRevision.revisionNumber, 1);

		setCombinedRouteState(revisionUrl, revisionData);
		const revisionPage = ssrRender(LearnArticlePage, {
			props: { data: revisionData, form: null }
		});
		const revisionLayout = ssrRender(LearnLayout, {
			props: {
				children: createRawSnippet(() => ({ render: () => revisionPage.body }))
			}
		});
		const revisionHead = parseHeadElements(revisionPage.head);
		assert.equal(findMetaContent(revisionHead, 'name', 'robots'), NOINDEX_ROBOTS);
		assert.equal(
			revisionHead.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
			publishedUrl
		);
		assert.match(revisionLayout.body, /Viewing revision 1/);
		assert.doesNotMatch(revisionLayout.body, /Ask about this article/);
		assert.match(revisionLayout.body, /<blockquote data-callout="warning">/);
		assert.doesNotMatch(revisionLayout.body, /\{\.is-warning\}/);
		assert.match(revisionLayout.body, /Complete Streets Ordinance Checklist\.pdf/);

		// 3. Unknown ?revision=unknown stays indexable with canonical stripped
		const unknownRevisionUrl = 'https://3fp.org/learn/complete-streets-examples?revision=unknown';
		const unknownRevisionData = await learnSlugServer.load(
			/** @type {any} */ ({
				params: { slug: 'complete-streets-examples' },
				url: new URL(unknownRevisionUrl),
				cookies: emptyCookies
			})
		);
		assert.equal(unknownRevisionData.viewingRevision, null);
		setCombinedRouteState(unknownRevisionUrl, unknownRevisionData);
		const unknownRevisionPage = ssrRender(LearnArticlePage, {
			props: { data: unknownRevisionData, form: null }
		});
		const unknownRevisionHead = parseHeadElements(unknownRevisionPage.head);
		assert.equal(findMetaContent(unknownRevisionHead, 'name', 'robots'), INDEX_ROBOTS);
		assert.equal(
			unknownRevisionHead.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')
				?.attribs.href,
			publishedUrl
		);

		// 4. Combined SafetyReport + EvidenceExplorer + GlobalAssistant triggerSuffix & citation controls
		const articleMeta = getContextualModeDefaults('learn-article', {
			articleTitle: articleRow.title
		});
		const reportMeta = getContextualModeDefaults('safety-report', { topic: 'Passing Laws' });
		assert.equal(articleMeta.buttonBadge, 'AI');
		assert.equal(articleMeta.tabLabel, 'This article');
		assert.equal(getAssistantTriggerSuffix(articleMeta), ', open 3FP assistant (This article)');
		assert.equal(reportMeta.buttonBadge, 'AI');
		assert.equal(reportMeta.tabLabel, 'Safety report');
		assert.equal(getAssistantTriggerSuffix(reportMeta), ', open 3FP assistant (Safety report)');

		setCombinedRouteState('https://3fp.org/learn/safer-cycling-better-messages', {
			report: SAFETY_REPORT
		});
		const reportRendered = ssrRender(SafetyReportPage, {
			props: { data: { report: SAFETY_REPORT } }
		});
		const reportHead = parseHeadElements(reportRendered.head);
		assert.equal(findMetaContent(reportHead, 'name', 'robots'), undefined);
		assert.equal(
			reportHead.find((el) => el.name === 'link' && el.attribs.rel === 'canonical')?.attribs.href,
			'https://3fp.org/learn/safer-cycling-better-messages'
		);

		assert.doesNotMatch(reportRendered.body, /href="#assistant"/);
		assert.doesNotMatch(reportRendered.body, /id="assistant"/);

		const validRecords = SAFETY_REPORT.sources.map(
			(/** @type {any} */ src) => src.id || src.record
		);
		const citationSegments = tokenizeReportCitations(
			'Passing signage worked best with road markings [R42] and enforcement [R15].',
			validRecords
		);
		const citationTargets = citationSegments
			.filter((segment) => segment.type === 'citation')
			.map((segment) => ({ label: segment.label, targetId: segment.targetId }));
		assert.deepEqual(citationTargets, [
			{ label: '[R42]', targetId: 'ref-R42' },
			{ label: '[R15]', targetId: 'ref-R15' }
		]);

		const explorerFromChapter12 = ssrRender(EvidenceExplorer, {
			props: {
				report: SAFETY_REPORT,
				originChapterId: 'chapter-12'
			}
		});
		assert.match(
			explorerFromChapter12.body,
			/Return to Chapter 12: Evaluate what the campaign is supposed to change →/
		);
		assert.match(explorerFromChapter12.body, /Cited in 3 chapters:/);
		assert.doesNotMatch(explorerFromChapter12.body, /Ask about R\d+/);

		const globalAssistantSource = fs.readFileSync(
			path.join(repoRoot, 'src/lib/components/ai/GlobalAssistant.svelte'),
			'utf8'
		);
		assert.ok(globalAssistantSource.includes('getAssistantTriggerSuffix(activeModeMeta)'));
		assert.ok(globalAssistantSource.includes('getSafetyReportMessageSegments(entry)'));
		assert.ok(globalAssistantSource.includes('openTarget(segment.targetId, event)'));
		assert.ok(!globalAssistantSource.includes('savedRecommendationKeys'));
		assert.ok(!globalAssistantSource.includes('toggleSavedArticleRecommendation'));
		assert.ok(globalAssistantSource.includes('function serializeMessagesForStorage(list)'));
		assert.ok(globalAssistantSource.includes('hideRecommendation(entry.id, recommendation)'));
		assert.ok(globalAssistantSource.includes("feedbackType: 'hide'"));
	} finally {
		globalThis.fetch = originalFetch;
	}
});
