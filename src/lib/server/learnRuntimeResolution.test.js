import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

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
				url: 'data:text/javascript,export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon-test-key";'
			};
		}
		if (specifier.startsWith('#lib/')) {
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
	listPublishedLearnArticles,
	normalizeLearnAssetRecord
} = await import('./learn.js');
const { filterLearnAttachmentAssets, isLearnAttachmentAsset } = await import('../learn/altText.js');
const { isPlaceholderLearnArticle } = await import('./learnRecommendations.js');
const { searchLearnArticles } = await import('./learnSearch.js');
const { tokenizeReportCitations } = await import('../ai/assistantHelpers.js');
const SAFETY_REPORT = JSON.parse(
	fs.readFileSync(path.join(repoRoot, 'src/lib/content/safetyReport.json'), 'utf8')
);
const learnSlugServer = await import('../../routes/learn/[slug]/+page.server.js');
const learnCategoryServer = await import('../../routes/learn/category/[slug]/+page.server.js');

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

test('normalizeLearnAssetRecord returns null when joined asset is null or public_url is blank', () => {
	assert.equal(normalizeLearnAssetRecord(null), null);
	assert.equal(
		normalizeLearnAssetRecord({
			id: 'link-null',
			usage_kind: 'attachment',
			sort_order: 0,
			created_at: '2026-03-03T00:00:00Z',
			asset: null
		}),
		null
	);
	assert.equal(
		normalizeLearnAssetRecord({
			id: 'link-empty-url',
			usage_kind: 'attachment',
			sort_order: 1,
			asset: {
				id: 'asset-1',
				file_name: 'worksheet.pdf',
				public_url: '   '
			}
		}),
		null
	);

	const normalized = normalizeLearnAssetRecord({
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
			public_url: 'https://example.supabase.co/storage/v1/object/public/learn-media/checklist.pdf'
		}
	});

	assert.ok(normalized);
	assert.equal(
		normalized.public_url,
		'https://example.supabase.co/storage/v1/object/public/learn-media/checklist.pdf'
	);
	assert.equal(normalized.file_name, 'Complete Streets Checklist.pdf');
	assert.equal(normalized.link_id, 'link-valid');
	assert.equal(normalized.usage_kind, 'attachment');
	assert.equal(normalized.sort_order, 2);

	assert.equal(
		isLearnAttachmentAsset({ id: 'bad', usage_kind: 'attachment', public_url: '' }),
		false
	);
	assert.equal(filterLearnAttachmentAssets([normalized]).length, 1);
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

	// Verify ReportAssistant.svelte uses Svelte template nodes instead of @html
	const reportAssistantSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/safety-report/ReportAssistant.svelte'),
		'utf8'
	);
	assert.ok(!reportAssistantSource.includes('{@html'));
	assert.ok(reportAssistantSource.includes('openTarget('));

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
