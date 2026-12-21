import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	buildLearnCardExcerpt,
	generateLearnReadingAid,
	isGenericLearnPlaceholder,
	resolveLearnCardHref
} from '#lib/learn/readingAid.js';
import * as learnCatalogModule from '#lib/server/learnCatalog.js';
import {
	applyCategoryOrderUpdate,
	assertEditableLearnArticle,
	buildSafePassingLawsCatalogEntry,
	buildSafetyReportCatalogEntry,
	enrichLearnArticleCards,
	ensureUniqueLearnSlug,
	isProtectedLearnCatalogArticle,
	isProtectedLearnCatalogSlug,
	isSafePassingLawsCatalogArticle,
	isSafetyReportCatalogArticle,
	mergeSafetyReportIntoCatalog,
	mergeStaticLearnCatalogEntries,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFE_PASSING_LAWS_SLUG,
	SAFE_PASSING_LAWS_SOURCE_PATH,
	SAFETY_REPORT_FALLBACK_ID,
	SAFETY_REPORT_SLUG,
	SAFETY_REPORT_SOURCE_PATH
} from '#lib/server/learnCatalog.js';
import { inferLearnArticleSearchSignals } from '#lib/server/learnDiscovery.js';

test('Learn cards only use safe section links from active search results', () => {
	const article = { slug: 'guide', matched_href: '/learn/guide?q=ride#safety' };
	assert.equal(resolveLearnCardHref(article, true), article.matched_href);
	assert.equal(resolveLearnCardHref(article, false), '/learn/guide');
	for (const matched_href of [
		undefined,
		'//example.org',
		'/%2Fexample.org',
		'https://example.org'
	]) {
		assert.equal(resolveLearnCardHref({ ...article, matched_href }, true), '/learn/guide');
	}
});

function walkWikiFiles(dir) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	const out = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkWikiFiles(fullPath));
		else if (entry.name.endsWith('.md') || entry.name.endsWith('.html')) out.push(fullPath);
	}
	return out.sort();
}

function parseRawWikiFile(filePath, docsRoot) {
	const raw = fs.readFileSync(filePath, 'utf8');
	const rel = path.relative(docsRoot, filePath).replace(/\\/g, '/');
	const parts = rel.split('/');
	const categoryName =
		parts.length > 1 ? parts[0].charAt(0).toUpperCase() + parts[0].slice(1) : 'General';
	const subcategoryName =
		parts.length > 2 ? parts[1].charAt(0).toUpperCase() + parts[1].slice(1) : '';

	let meta = {};
	let content = raw;
	if (raw.startsWith('---')) {
		const blocks = raw.split(/^---\s*$/m);
		if (blocks.length >= 3) {
			content = blocks.slice(2).join('---\n').trim();
			for (const line of blocks[1].split(/\r?\n/)) {
				const idx = line.indexOf(':');
				if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}
		}
	} else if (raw.includes('<!--')) {
		const comment = raw.match(/<!--([\s\S]*?)-->/);
		if (comment) {
			for (const line of comment[1].split(/\r?\n/)) {
				const idx = line.indexOf(':');
				if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}
			content = raw
				.replace(comment[0], '')
				.replace(/<[^>]+>/g, ' ')
				.trim();
		}
	}

	return {
		rel,
		title: meta.title || path.basename(filePath, path.extname(filePath)),
		summary: meta.description || null,
		bodyMarkdown: content,
		categoryName,
		subcategoryName
	};
}

test('all 73 wiki guides (including all 29 with summary = null) produce clear non-placeholder card excerpts', () => {
	const docsRoot = path.resolve('docs/3ftwiki');
	const files = walkWikiFiles(docsRoot).map((file) => parseRawWikiFile(file, docsRoot));
	assert.equal(files.length, 73);

	const missingSummaries = files.filter((doc) => !doc.summary);
	assert.equal(missingSummaries.length, 29);

	for (const doc of files) {
		const readingAid = generateLearnReadingAid({
			title: doc.title,
			summary: doc.summary || '',
			markdown: doc.bodyMarkdown
		});
		assert.equal(
			isGenericLearnPlaceholder(readingAid.readerSummary),
			false,
			`Expected non-placeholder readerSummary for ${doc.rel}`
		);

		// Simulate stored DB row where summary is null and only reader_summary / key_takeaways are projected
		const excerpt = buildLearnCardExcerpt({
			title: doc.title,
			summary: doc.summary,
			reader_summary: readingAid.readerSummary,
			key_takeaways: readingAid.keyTakeaways,
			category_name: doc.categoryName
		});
		assert.ok(excerpt.length >= 20, `Expected meaningful card excerpt for ${doc.rel}`);
		assert.equal(
			isGenericLearnPlaceholder(excerpt),
			false,
			`Expected zero placeholder copy on ${doc.rel}, got: ${excerpt}`
		);
		assert.ok(
			!/canva template/i.test(excerpt) || doc.rel === 'community/social-media.md',
			`Unexpected Canva boilerplate in excerpt for ${doc.rel}: ${excerpt}`
		);
	}
});

test('enrichLearnArticleCards fetches body_markdown only when reading aids are absent and strips heavy fields', async () => {
	let fetchedIds = [];
	const mockSupabase = {
		from(table) {
			assert.equal(table, 'learn_articles');
			return {
				select() {
					return this;
				},
				in(_col, ids) {
					fetchedIds = ids;
					return Promise.resolve({
						data: [
							{
								id: 'needs-body',
								body_markdown:
									'## Immediate Steps\n\nMove out of traffic if possible and check everyone for injuries before moving bikes.'
							}
						]
					});
				}
			};
		}
	};

	const cards = await enrichLearnArticleCards(mockSupabase, [
		{
			id: 'has-reader-aid',
			title: 'Crash Response',
			slug: 'crash-response',
			summary: null,
			reader_summary: 'Move out of traffic if possible and check for injuries.',
			key_takeaways: [],
			search_document: 'raw-tsvector'
		},
		{
			id: 'needs-body',
			title: 'Unindexed Guide',
			slug: 'unindexed-guide',
			summary: null,
			reader_summary: null,
			key_takeaways: []
		}
	]);

	assert.deepEqual(fetchedIds, ['needs-body']);
	assert.equal(cards.length, 2);
	for (const card of cards) {
		assert.equal('body_markdown' in card, false);
		assert.equal('search_document' in card, false);
		assert.equal(isGenericLearnPlaceholder(card.card_excerpt), false);
	}
	assert.match(cards[1].card_excerpt, /Move out of traffic if possible/);
});

test('safety classification marks Crash Response, Tips for Cyclists Safety, Emergency Protocols, and Safer Cycling as safety', () => {
	const docsRoot = path.resolve('docs/3ftwiki');
	const targetMap = new Map(
		walkWikiFiles(docsRoot)
			.map((file) => parseRawWikiFile(file, docsRoot))
			.map((doc) => [doc.rel, doc])
	);

	for (const relPath of [
		'education/crash-response.md',
		'education/ALERT.md',
		'community/safety.md'
	]) {
		const doc = targetMap.get(relPath);
		assert.ok(doc, `Missing expected wiki file ${relPath}`);
		const signals = inferLearnArticleSearchSignals({
			title: doc.title,
			summary: doc.summary || '',
			bodyMarkdown: doc.bodyMarkdown,
			categoryName: doc.categoryName,
			subcategoryName: doc.subcategoryName
		});
		assert.equal(
			signals.content_type,
			'safety',
			`Expected ${doc.title} (${relPath}) to classify as safety, got ${signals.content_type}`
		);
	}

	const reportEntry = buildSafetyReportCatalogEntry();
	assert.equal(reportEntry.record.content_type, 'safety');
	assert.equal(
		inferLearnArticleSearchSignals({
			title: 'Safer Cycling, Better Messages',
			summary: reportEntry.record.summary,
			bodyMarkdown: reportEntry.record.body_markdown,
			categoryName: 'Education'
		}).content_type,
		'safety'
	);

	// Genuine policy & toolkit articles still classify accurately
	assert.equal(
		inferLearnArticleSearchSignals({
			title: 'Policy Audit Template',
			summary: 'Audit Complete Streets ordinances and council resolutions',
			bodyMarkdown: 'Review municipal legislation and council ordinances.',
			categoryName: 'Policies'
		}).content_type,
		'policy'
	);
	assert.equal(
		inferLearnArticleSearchSignals({
			title: 'Social Media Graphic Templates',
			summary: 'Canva templates to design social media posts quickly',
			bodyMarkdown: 'Use this template and checklist to plan graphics.',
			categoryName: 'Community'
		}).content_type,
		'toolkit'
	);
});

test('Safer Cycling, Better Messages synchronizes cleanly and is protected from wiki editor overwrites', async () => {
	const entry = buildSafetyReportCatalogEntry();
	assert.equal(entry.record.slug, SAFETY_REPORT_SLUG);
	assert.equal(entry.record.import_source_path, SAFETY_REPORT_SOURCE_PATH);
	assert.ok(entry.chunks.length >= 15, 'Expected section chunks for all report chapters');
	assert.equal(isProtectedLearnCatalogSlug('safer-cycling-better-messages'), true);
	assert.equal(isProtectedLearnCatalogArticle(entry.card), true);

	// Deduplicates cleanly when already present in DB rows
	const mergedWithExisting = mergeSafetyReportIntoCatalog([
		{
			id: 'real-db-uuid',
			slug: SAFETY_REPORT_SLUG,
			title: 'Safer Cycling, Better Messages',
			summary: null,
			category_slug: 'education',
			category_name: 'Education',
			import_source_path: SAFETY_REPORT_SOURCE_PATH
		}
	]);
	assert.equal(mergedWithExisting.length, 1);
	assert.equal(mergedWithExisting[0].id, 'real-db-uuid');
	assert.equal(mergedWithExisting[0].content_type, 'safety');
	assert.equal(isGenericLearnPlaceholder(mergedWithExisting[0].card_excerpt), false);

	// Scoped category merge skips unrelated categories
	assert.equal(mergeSafetyReportIntoCatalog([], { categorySlug: 'outreach' }).length, 0);
	assert.equal(mergeSafetyReportIntoCatalog([], { categorySlug: 'education' }).length, 1);

	// Reserved slug cannot be claimed via normalizeLearnPayload
	const reservedForm = new FormData();
	reservedForm.set('title', 'Attempted Overwrite');
	reservedForm.set('slug', SAFETY_REPORT_SLUG);
	reservedForm.set('bodyMarkdown', 'Attempted overwrite body');
	assert.throws(
		() => normalizeLearnPayload(reservedForm),
		/** @param {any} err */ (err) => err?.status === 403
	);

	// Auto-slugging a new article with the same title avoids colliding with the protected slug
	const countSupabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return Promise.resolve({ count: 0, error: null });
				}
			};
		}
	};
	const generatedSlug = await ensureUniqueLearnSlug(
		countSupabase,
		'Safer Cycling, Better Messages'
	);
	assert.equal(generatedSlug, 'safer-cycling-better-messages-2');

	// assertEditableLearnArticle blocks updates to an existing protected report record
	await assert.rejects(
		assertEditableLearnArticle(countSupabase, {
			articleId: 'report-id',
			existingArticle: {
				id: 'report-id',
				slug: SAFETY_REPORT_SLUG,
				import_source_path: SAFETY_REPORT_SOURCE_PATH
			}
		}),
		/** @param {any} err */ (err) => err?.status === 403
	);

	// /learn/safer-cycling-better-messages/edit and /learn/safe-passing-laws/edit redirect to dedicated routes
	assert.throws(
		() => redirectIfProtectedLearnSlug(SAFETY_REPORT_SLUG),
		/** @param {any} redirectErr */ (redirectErr) =>
			redirectErr?.status === 303 && redirectErr?.location === `/learn/${SAFETY_REPORT_SLUG}`
	);
	assert.throws(
		() => redirectIfProtectedLearnSlug(SAFE_PASSING_LAWS_SLUG),
		/** @param {any} redirectErr */ (redirectErr) =>
			redirectErr?.status === 303 && redirectErr?.location === `/learn/${SAFE_PASSING_LAWS_SLUG}`
	);
	assert.equal(mergeStaticLearnCatalogEntries([], { categorySlug: 'education' }).length, 3);

	const lawsEntry = buildSafePassingLawsCatalogEntry();
	const expectedEntryKeys = ['record', 'card', 'chunks', 'signals'];
	const expectedRecordKeys = [
		'title',
		'slug',
		'summary',
		'body_markdown',
		'editor_mode',
		'category_slug',
		'category_name',
		'subcategory_slug',
		'subcategory_name',
		'import_source_path',
		'cover_image_url',
		'is_published',
		'reader_summary',
		'key_takeaways',
		'tags',
		'audience',
		'difficulty_level',
		'ride_type',
		'geo_scope',
		'geo_city',
		'geo_state',
		'content_type',
		'is_evergreen',
		'metadata_confidence',
		'article_embedding'
	];
	const expectedCardKeys = [
		'id',
		'title',
		'slug',
		'summary',
		'reader_summary',
		'key_takeaways',
		'card_excerpt',
		'category_slug',
		'category_name',
		'subcategory_slug',
		'subcategory_name',
		'sort_order',
		'cover_image_url',
		'content_type',
		'tags',
		'audience',
		'difficulty_level',
		'ride_type',
		'geo_scope',
		'geo_city',
		'geo_state',
		'is_evergreen',
		'metadata_confidence',
		'article_embedding',
		'import_source_path',
		'is_published',
		'created_at',
		'updated_at',
		'created_by_user_id',
		'updated_by_user_id',
		'last_revision_number'
	];
	const sharedRecordAndCardFields = [
		'title',
		'slug',
		'summary',
		'reader_summary',
		'key_takeaways',
		'category_slug',
		'category_name',
		'subcategory_slug',
		'subcategory_name',
		'cover_image_url',
		'content_type',
		'tags',
		'audience',
		'difficulty_level',
		'ride_type',
		'geo_scope',
		'geo_city',
		'geo_state',
		'is_evergreen',
		'metadata_confidence',
		'article_embedding',
		'import_source_path',
		'is_published'
	];

	for (const [staticEntry, fallbackId, sortOrder] of /** @type {const} */ ([
		[entry, SAFETY_REPORT_FALLBACK_ID, 0],
		[lawsEntry, SAFE_PASSING_LAWS_FALLBACK_ID, 1]
	])) {
		assert.deepEqual(Object.keys(staticEntry), expectedEntryKeys);
		assert.deepEqual(Object.keys(staticEntry.record), expectedRecordKeys);
		assert.deepEqual(Object.keys(staticEntry.card), expectedCardKeys);
		assert.equal(staticEntry.card.id, fallbackId);
		assert.equal(staticEntry.card.sort_order, sortOrder);
		assert.ok(staticEntry.record.tags.length <= 16);
		assert.equal(new Set(staticEntry.record.tags).size, staticEntry.record.tags.length);
		for (const field of sharedRecordAndCardFields) {
			assert.deepEqual(
				staticEntry.card[field],
				staticEntry.record[field],
				`Field parity: ${field}`
			);
		}
		staticEntry.chunks.forEach((chunk, idx) => {
			assert.equal(chunk.id, `${fallbackId}-chunk-${idx}`);
			assert.equal(chunk.article_id, fallbackId);
		});
	}

	assert.equal(entry.signals.geo_scope, 'metro');
	assert.equal(entry.record.geo_scope, 'global');
	assert.equal(lawsEntry.signals.geo_scope, 'national');
	assert.equal(lawsEntry.record.geo_scope, 'national');

	// Default builder calls reuse module-level caches, while custom inputs bypass caches cleanly
	assert.equal(buildSafetyReportCatalogEntry(), entry);
	assert.equal(buildSafePassingLawsCatalogEntry(), lawsEntry);
	const customReportEntry = buildSafetyReportCatalogEntry(
		/** @type {any} */ ({
			meta: { title: 'Custom Safety Report', updatedAt: '2026-12-01' },
			sections: [{ title: 'Overview', takeaways: ['Custom takeaway'], plainText: 'Custom body.' }]
		})
	);
	assert.notEqual(customReportEntry, entry);
	assert.equal(customReportEntry.record.title, 'Custom Safety Report');
	assert.equal(buildSafetyReportCatalogEntry(), entry);

	const customLawsEntry = buildSafePassingLawsCatalogEntry([]);
	assert.notEqual(customLawsEntry, lawsEntry);
	assert.equal(buildSafePassingLawsCatalogEntry(), lawsEntry);

	assert.equal(
		isSafetyReportCatalogArticle({ slug: 'other', import_source_path: SAFETY_REPORT_SOURCE_PATH }),
		true
	);
	assert.equal(
		isSafePassingLawsCatalogArticle({
			slug: 'other',
			import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH
		}),
		true
	);

	// Private helpers remain unexported; all 44 public symbols remain intact
	assert.equal(Object.keys(learnCatalogModule).length, 44);
	assert.equal('matchesStaticCatalogArticle' in learnCatalogModule, false);
	assert.equal('assembleStaticLearnCatalogEntry' in learnCatalogModule, false);
	assert.equal('mergeStaticCatalogEntryIntoList' in learnCatalogModule, false);
});

test('category updateOrder rejects reorder requests while a search filter is active or when partial', async () => {
	const searchActiveForm = new FormData();
	searchActiveForm.set('type', 'article');
	searchActiveForm.set('searchActive', 'true');
	searchActiveForm.set(
		'items',
		JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111', sort_order: 0 }])
	);

	/** @type {any} */
	const blockedBySearch = await applyCategoryOrderUpdate({
		supabase: {},
		categorySlug: 'education',
		formData: searchActiveForm
	});
	assert.equal(blockedBySearch.status, 400);
	assert.match(blockedBySearch.data.error, /Clear the active search filter/);

	// Even if searchActive flag were omitted, partial filtered lists are rejected against full category count
	const partialForm = new FormData();
	partialForm.set('type', 'article');
	partialForm.set(
		'items',
		JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111', sort_order: 0 }])
	);
	const mockSupabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				then(resolve) {
					resolve({ count: 14, error: null });
				}
			};
		}
	};
	/** @type {any} */
	const blockedPartial = await applyCategoryOrderUpdate({
		supabase: mockSupabase,
		categorySlug: 'education',
		formData: partialForm
	});
	assert.equal(blockedPartial.status, 400);
	assert.match(blockedPartial.data.error, /partial article order/);
});

test('recomputed Learn metadata clears false OR/CO state tags across all 73 wiki docs and classifies event-marketing-guide, ghost-bikes, and sarahs-law accurately', () => {
	const docsRoot = path.resolve('docs/3ftwiki');
	const docs = walkWikiFiles(docsRoot).map((file) => parseRawWikiFile(file, docsRoot));
	const byRel = new Map();

	for (const doc of docs) {
		const aid = generateLearnReadingAid({
			title: doc.title,
			summary: doc.summary || '',
			markdown: doc.bodyMarkdown
		});
		const signals = inferLearnArticleSearchSignals({
			title: doc.title,
			summary: doc.summary || aid.readerSummary,
			bodyMarkdown: doc.bodyMarkdown,
			categoryName: doc.categoryName,
			subcategoryName: doc.subcategoryName
		});
		byRel.set(doc.rel, signals);
		if (doc.rel === 'stories/tbag-winter-games.md') {
			assert.equal(signals.geo_scope, 'city');
			assert.equal(signals.geo_city, 'Tempe');
			assert.equal(signals.geo_state, 'AZ');
		} else {
			assert.equal(
				signals.geo_state,
				null,
				`Expected general wiki resource ${doc.rel} not to receive false geo_state (${signals.geo_state})`
			);
			assert.equal(
				signals.geo_city,
				null,
				`Expected general wiki resource ${doc.rel} not to receive false geo_city (${signals.geo_city})`
			);
		}
	}

	assert.deepEqual(
		{
			scope: byRel.get('outreach/storytelling.md')?.geo_scope,
			city: byRel.get('outreach/storytelling.md')?.geo_city,
			state: byRel.get('outreach/storytelling.md')?.geo_state
		},
		{ scope: 'metro', city: null, state: null }
	);
	assert.deepEqual(
		{
			scope: byRel.get('policies/complete-streets.md')?.geo_scope,
			city: byRel.get('policies/complete-streets.md')?.geo_city,
			state: byRel.get('policies/complete-streets.md')?.geo_state
		},
		{ scope: 'metro', city: null, state: null }
	);
	assert.equal(byRel.get('community/marketing-guide.md')?.content_type, 'guide');
	assert.equal(byRel.get('community/ghost-bikes.md')?.content_type, 'safety');
	assert.equal(byRel.get('policies/sarahs-law.md')?.content_type, 'policy');

	const reportEntry = buildSafetyReportCatalogEntry();
	assert.equal(reportEntry.record.geo_state, null);
	assert.equal(reportEntry.card.geo_state, null);
	assert.equal(reportEntry.record.geo_scope, 'global');
});

test('isStaticLearnCatalogFallbackId is shared from client-safe readingAid and excludes all synthetic static cards from category reordering', async () => {
	const readingAidModule = await import('../learn/readingAid.js');
	const learnCatalogModule = await import('./learnCatalog.js');
	const { reassignAndOrderLearnArticles } = await import('../ui/formControlHelpers.js');
	const fs = await import('node:fs');
	const path = await import('node:path');

	assert.equal(
		readingAidModule.isStaticLearnCatalogFallbackId,
		learnCatalogModule.isStaticLearnCatalogFallbackId
	);
	assert.equal(
		readingAidModule.SAFETY_REPORT_FALLBACK_ID,
		learnCatalogModule.SAFETY_REPORT_FALLBACK_ID
	);
	assert.equal(
		readingAidModule.SAFE_PASSING_LAWS_FALLBACK_ID,
		learnCatalogModule.SAFE_PASSING_LAWS_FALLBACK_ID
	);
	assert.equal(
		readingAidModule.isStaticLearnCatalogFallbackId('00000000-0000-4000-8000-000000003f90'),
		true
	);
	assert.equal(
		readingAidModule.isStaticLearnCatalogFallbackId('00000000-0000-4000-8000-000000003f91'),
		true
	);
	assert.equal(
		readingAidModule.isStaticLearnCatalogFallbackId('00000000-0000-4000-8000-000000003f9f'),
		true
	);
	assert.equal(
		readingAidModule.isStaticLearnCatalogFallbackId('22222222-2222-4222-8222-222222222222'),
		false
	);

	const dbGuideA = {
		id: '22222222-2222-4222-8222-222222222201',
		slug: 'classroom-bike-rodeo',
		title: 'Classroom Bike Rodeo',
		category_slug: 'education',
		category_name: 'Education',
		subcategory_slug: null,
		sort_order: 0
	};
	const dbGuideB = {
		id: '22222222-2222-4222-8222-222222222202',
		slug: 'driver-ed-talking-points',
		title: 'Driver Ed Talking Points',
		category_slug: 'education',
		category_name: 'Education',
		subcategory_slug: null,
		sort_order: 1
	};

	const mergedEducationArticles = learnCatalogModule.mergeStaticLearnCatalogEntries(
		[dbGuideA, dbGuideB],
		{ categorySlug: 'education' }
	);
	assert.deepEqual(
		mergedEducationArticles.map((article) => article.id),
		[
			'00000000-0000-4000-8000-000000003f90',
			'00000000-0000-4000-8000-000000003f91',
			'00000000-0000-4000-8000-000000003f92',
			dbGuideA.id,
			dbGuideB.id
		]
	);

	const fallbackArticles = mergedEducationArticles.filter((article) =>
		readingAidModule.isStaticLearnCatalogFallbackId(article.id)
	);
	const reorderableArticles = mergedEducationArticles.filter(
		(article) => !readingAidModule.isStaticLearnCatalogFallbackId(article.id)
	);
	assert.equal(fallbackArticles.length, 3);
	assert.deepEqual(
		reorderableArticles.map((article) => article.id),
		[dbGuideA.id, dbGuideB.id]
	);

	// Moving dbGuideB to position 0 omits both synthetic static cards from ?/updateOrder payload
	// and produces localArticles identical to reloaded mergeStaticLearnCatalogEntries output
	const moved = reassignAndOrderLearnArticles(reorderableArticles, [], {
		articleId: dbGuideB.id,
		targetIndex: 0
	});
	assert.equal(
		moved.payload.some((entry) => readingAidModule.isStaticLearnCatalogFallbackId(entry.id)),
		false
	);
	assert.deepEqual(
		moved.payload.map((entry) => ({ id: entry.id, sort_order: entry.sort_order })),
		[
			{ id: dbGuideB.id, sort_order: 0 },
			{ id: dbGuideA.id, sort_order: 1 }
		]
	);
	const localArticlesAfterMove = [...fallbackArticles, ...moved.articles];
	const reloadedServerArticles = learnCatalogModule.mergeStaticLearnCatalogEntries(moved.articles, {
		categorySlug: 'education'
	});
	assert.deepEqual(
		localArticlesAfterMove.map((article) => article.id),
		reloadedServerArticles.map((article) => article.id)
	);

	const repoRoot = path.resolve(import.meta.dirname, '../../..');
	const categoryPageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/learn/category/[slug]/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(categoryPageSource, /FALLBACK_REPORT_ID/);
	assert.match(categoryPageSource, /isStaticLearnCatalogFallbackId/);
	assert.match(
		categoryPageSource,
		/\{#if isReordering && !isStaticLearnCatalogFallbackId\(article\.id\)\}/
	);
});
