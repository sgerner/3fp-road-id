import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { json } from '@sveltejs/kit';
import {
	computeSafePassingLawCounts,
	filterSafePassingLaws,
	findMatchingSafePassingLaws,
	getSafePassingLawSources,
	isDcJurisdiction,
	normalizeLawStatusFilter
} from '#lib/laws/safePassingLaws.js';
import { generateLearnReadingAid, isGenericLearnPlaceholder } from '#lib/learn/readingAid.js';
import {
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED,
	THREE_FEET_LAWS_NATIONAL_SOURCES
} from '#lib/microsites/laws.js';
import {
	ASSISTANT_ROUTES,
	ASSISTANT_TOOLS,
	extractLocationFromSingleText,
	matchesUsStateInText,
	parseLocationInput,
	runAssistantTurn,
	searchGuidesSql
} from '#lib/server/assistantCore.js';
import {
	dispatchContextualAssistantRequest,
	inferLearnArticleSlug,
	resolveAssistantDispatch
} from '#lib/server/assistantDispatch.js';
import {
	buildLearnArticleQuestionPrompt,
	buildLearnNavigationExplanationPrompt,
	buildLearnQuestionContext,
	rankLearnNavigationCandidates
} from '#lib/server/learnAiCore.js';
import {
	applyCategoryOrderUpdate,
	assertEditableLearnArticle,
	buildSafePassingLawsCatalogEntry,
	buildSafetyReportCatalogEntry,
	ensureUniqueLearnSlug,
	isProtectedLearnCatalogArticle,
	isProtectedLearnCatalogSlug,
	isProtectedLearnFallbackId,
	mergeProtectedLearnCatalogEntries,
	mergeSafePassingLawsIntoCatalog,
	normalizeLearnPayload,
	redirectIfProtectedLearnSlug,
	resolveLearnAiQuestionTarget,
	resolveProtectedLearnCatalogFallback,
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFE_PASSING_LAWS_SLUG,
	SAFE_PASSING_LAWS_SOURCE_PATH,
	SAFETY_REPORT_SLUG
} from '#lib/server/learnCatalog.js';
import {
	buildLearnArticleChunks,
	inferLearnArticleSearchSignals
} from '#lib/server/learnDiscovery.js';
import { buildHybridArticleCandidates } from '#lib/server/learnRecommendations.js';
import {
	extractMatchedSnippet,
	handleLearnSearchRequest,
	searchLearnArticles
} from '#lib/server/learnSearch.js';
import { addCommonPublicEntries, buildSitemapXml } from '#lib/server/sitemapCore.js';
import { load as loadSafePassingLawsPage } from '../../routes/learn/safe-passing-laws/+page.js';

function walkWikiFiles(dir) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	const out = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkWikiFiles(fullPath));
		else if (entry.name.endsWith('.md') || entry.name.endsWith('.html')) out.push(fullPath);
	}
	return out;
}

function stemEnglish(word) {
	if (!word || /^\d+$/.test(word)) return word;
	if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
	if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
	if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
	if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
	return word;
}

function matchesSimulatedPostgresWebsearch(searchText, webQuery) {
	if (!webQuery || !searchText) return false;
	const docNorm = searchText
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, ' ')
		.replace(/\s+/g, ' ');
	const docStems = new Set(
		docNorm
			.split(/[\s-]+/)
			.filter(Boolean)
			.flatMap((token) => [token, stemEnglish(token)])
	);

	const orParts = webQuery.split(/\s+OR\s+/i).filter(Boolean);
	return orParts.some((clause) => {
		const phrases = [];
		const remainder = clause.replace(/"([^"]+)"/g, (_, phrase) => {
			phrases.push(phrase.toLowerCase().trim());
			return ' ';
		});
		const words = remainder
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, ' ')
			.split(/\s+/)
			.filter((w) => w.length >= 2 || /^\d+$/.test(w));

		const phrasesMatch = phrases.every((phrase) => {
			const cleanPhrase = phrase
				.replace(/[^a-z0-9\s-]/g, ' ')
				.replace(/\s+/g, ' ')
				.trim();
			if (docNorm.includes(cleanPhrase)) return true;
			return cleanPhrase
				.split(/[\s-]+/)
				.filter(Boolean)
				.every((token) => docStems.has(token) || docStems.has(stemEnglish(token)));
		});
		if (!phrasesMatch) return false;

		return words.every((word) => {
			if (word.includes('-')) {
				return word
					.split('-')
					.filter(Boolean)
					.every((part) => docStems.has(part) || docStems.has(stemEnglish(part)));
			}
			return docStems.has(word) || docStems.has(stemEnglish(word));
		});
	});
}

function computeZeroMigrationWikiFixture() {
	const docsRoot = path.resolve('docs/3ftwiki');
	const parsedDocs = walkWikiFiles(docsRoot).map((filePath) => {
		const raw = fs.readFileSync(filePath, 'utf8');
		const rel = path.relative(docsRoot, filePath).replace(/\\/g, '/');
		const parts = rel.split('/');
		const categorySlug = parts.length > 1 ? parts[0].toLowerCase() : 'general';
		const categoryName =
			categorySlug.charAt(0).toUpperCase() + categorySlug.slice(1).replace(/-/g, ' ');

		/** @type {Record<string, string>} */
		const meta = {};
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

		const title = meta.title || path.basename(filePath, path.extname(filePath));
		const summary = meta.description || null;
		const slug = path
			.basename(filePath, path.extname(filePath))
			.toLowerCase()
			.replace(/[^\w\s-]/g, '')
			.replace(/[\s_-]+/g, '-');
		const aid = generateLearnReadingAid({ title, summary: summary || '', markdown: content });
		const signals = inferLearnArticleSearchSignals({
			title,
			summary: summary || aid.readerSummary,
			bodyMarkdown: content,
			categoryName
		});
		const id = `wiki-${rel.replace(/[^a-z0-9]/gi, '-').toLowerCase()}`;
		const chunks = buildLearnArticleChunks({
			title,
			summary: summary || aid.readerSummary,
			bodyMarkdown: content,
			categoryName,
			signals
		}).map((chunk, idx) => ({
			...chunk,
			id: `${id}-chunk-${idx}`,
			article_id: id,
			embedding: chunk.embedding_literal,
			search_text:
				`${chunk.heading} ${chunk.chunk_text} ${(chunk.tags || []).join(' ')}`.toLowerCase()
		}));

		return {
			article: {
				id,
				title,
				slug,
				summary,
				reader_summary: aid.readerSummary,
				key_takeaways: aid.keyTakeaways,
				body_markdown: content,
				category_slug: categorySlug,
				category_name: categoryName,
				subcategory_slug: null,
				subcategory_name: null,
				content_type: signals.content_type,
				tags: signals.tags,
				audience: signals.audience,
				difficulty_level: signals.difficulty_level,
				ride_type: signals.ride_type,
				geo_scope: signals.geo_scope,
				geo_city: signals.geo_city,
				geo_state: signals.geo_state,
				is_evergreen: signals.is_evergreen,
				metadata_confidence: signals.metadata_confidence,
				article_embedding: signals.embedding_literal,
				import_source_path: rel,
				is_published: true,
				updated_at: '2026-11-20T00:00:00Z',
				search_text: [
					title,
					summary,
					categoryName,
					content,
					aid.readerSummary,
					...(aid.keyTakeaways || []),
					...(signals.tags || []),
					signals.content_type
				]
					.filter(Boolean)
					.join(' ')
					.toLowerCase()
			},
			chunks
		};
	});

	// Intentionally include ZERO database rows for `safe-passing-laws` so tests verify zero-migration synthesis!
	const reportEntry = buildSafetyReportCatalogEntry();
	const allArticles = [
		...parsedDocs.map((item) => item.article),
		{
			...reportEntry.card,
			id: 'db-safer-cycling-report-id',
			search_text: [
				reportEntry.record.title,
				reportEntry.record.summary,
				reportEntry.record.reader_summary,
				...(reportEntry.record.key_takeaways || []),
				reportEntry.record.body_markdown
			]
				.filter(Boolean)
				.join(' ')
				.toLowerCase()
		}
	];
	const allChunks = [
		...parsedDocs.flatMap((item) => item.chunks),
		...reportEntry.chunks.map((chunk) => ({
			...chunk,
			article_id: 'db-safer-cycling-report-id',
			embedding: chunk.embedding_literal,
			search_text:
				`${chunk.heading} ${chunk.chunk_text} ${(chunk.tags || []).join(' ')}`.toLowerCase()
		}))
	];

	return { allArticles, allChunks };
}

/** @type {ReturnType<typeof computeZeroMigrationWikiFixture> | null} */
let cachedZeroMigrationFixture = null;

function buildZeroMigrationWikiFixture() {
	if (!cachedZeroMigrationFixture) {
		cachedZeroMigrationFixture = computeZeroMigrationWikiFixture();
	}
	return cachedZeroMigrationFixture;
}

function createZeroMigrationWikiMockSupabase() {
	const { allArticles, allChunks } = buildZeroMigrationWikiFixture();

	function createQueryBuilder(table) {
		const source =
			table === 'learn_articles' ? allArticles : table === 'learn_article_chunks' ? allChunks : [];
		/** @type {Array<(row: any) => boolean>} */
		const filters = [];
		let rowLimit = source.length;

		const builder = {
			select() {
				return builder;
			},
			eq(column, value) {
				filters.push((row) => row[column] === value);
				return builder;
			},
			neq(column, value) {
				filters.push((row) => row[column] !== value);
				return builder;
			},
			is(column, value) {
				filters.push((row) => (row[column] ?? null) === value);
				return builder;
			},
			in(column, values) {
				const set = new Set(values);
				filters.push((row) => set.has(row[column]));
				return builder;
			},
			lte(column, value) {
				filters.push((row) => Number(row[column] ?? 0) <= value);
				return builder;
			},
			gte(column, value) {
				filters.push((row) => String(row[column] ?? '') >= String(value));
				return builder;
			},
			or() {
				return builder;
			},
			textSearch(_column, webQuery) {
				filters.push((row) => matchesSimulatedPostgresWebsearch(row.search_text, webQuery));
				return builder;
			},
			order() {
				return builder;
			},
			limit(n) {
				rowLimit = n;
				return builder;
			},
			maybeSingle() {
				const matched = source.filter((row) => filters.every((fn) => fn(row)));
				return Promise.resolve({ data: matched[0] || null, error: null });
			},
			then(resolve, reject) {
				try {
					const matched = source.filter((row) => filters.every((fn) => fn(row))).slice(0, rowLimit);
					resolve({ data: matched, error: null });
				} catch (err) {
					reject?.(err);
				}
			}
		};
		return builder;
	}

	return {
		from(table) {
			return createQueryBuilder(table);
		}
	};
}

test('shared safePassingLaws helpers and /learn/safe-passing-laws +page.js load preserve all 51 jurisdictions and URL query filters', () => {
	const counts = computeSafePassingLawCounts(THREE_FEET_LAWS);
	assert.deepEqual(counts, {
		all: 51,
		rule: 42,
		noSpecificLaw: 9,
		'no-specific-law': 9
	});
	assert.equal(normalizeLawStatusFilter('specific'), 'rule');
	assert.equal(normalizeLawStatusFilter('rule'), 'rule');
	assert.equal(normalizeLawStatusFilter('no-specific-law'), 'no-specific-law');
	assert.equal(normalizeLawStatusFilter('unknown'), 'all');

	// Generic directory phrases keep all 51 jurisdictions visible
	assert.equal(filterSafePassingLaws(THREE_FEET_LAWS, { query: 'state laws' }).length, 51);
	assert.equal(filterSafePassingLaws(THREE_FEET_LAWS, { query: 'safe passing laws' }).length, 51);

	// State names, 2-letter postal codes, statutes, and distances filter accurately
	const paByName = filterSafePassingLaws(THREE_FEET_LAWS, { query: 'Pennsylvania' });
	assert.equal(paByName.length, 1);
	assert.equal(paByName[0].state, 'Pennsylvania');

	const paByCode = filterSafePassingLaws(THREE_FEET_LAWS, { query: 'PA' });
	assert.equal(paByCode.length, 1);
	assert.equal(paByCode[0].state, 'Pennsylvania');

	for (const dcQuery of [
		'DC',
		'dc',
		'D.C.',
		'd.c.',
		'Washington, D.C.',
		'washington, d.c.',
		'Washington D.C.',
		'washington d.c.',
		'Washington DC',
		'washington dc',
		'what is the safe passing law in washington, d.c.?',
		'What is the safe passing law in washington, d.c.?',
		'd.c. bike passing law',
		'dc bike passing law'
	]) {
		const dcFiltered = filterSafePassingLaws(THREE_FEET_LAWS, { query: dcQuery });
		assert.deepEqual(
			dcFiltered.map((law) => law.state),
			['District of Columbia'],
			`Expected filterSafePassingLaws("${dcQuery}") to match District of Columbia only`
		);
	}
	assert.equal(isDcJurisdiction('washington, d.c.'), true);
	assert.equal(isDcJurisdiction('washington dc'), true);
	assert.equal(isDcJurisdiction('d.c.'), true);
	assert.equal(isDcJurisdiction('dc'), true);
	assert.equal(isDcJurisdiction('Washington'), false);

	// Regression: case-insensitive Washington, D.C. / lowercase d.c. / dc in findMatchingSafePassingLaws matches District of Columbia ONLY and never Washington State
	for (const dcPrompt of [
		'Washington DC',
		'washington dc',
		'Washington, D.C.',
		'washington, d.c.',
		'Washington D.C.',
		'washington d.c.',
		'd.c.',
		'dc',
		'What is the bicycle passing law in Washington DC?',
		'what is the safe passing law in washington, d.c.?',
		'What is the bicycle passing law in washington, d.c.?',
		'What is the bicycle passing law in washington dc?',
		'What is the bicycle passing law in d.c.?',
		'What is the bicycle passing law in dc?',
		'dc bike passing law'
	]) {
		const matchedDc = findMatchingSafePassingLaws(dcPrompt);
		assert.deepEqual(
			matchedDc.map((law) => law.state),
			['District of Columbia'],
			`Expected findMatchingSafePassingLaws("${dcPrompt}") to match District of Columbia only`
		);
	}
	const matchedWashingtonState = findMatchingSafePassingLaws(
		'What is the bicycle passing law in Washington?'
	);
	assert.deepEqual(
		matchedWashingtonState.map((law) => law.state),
		['Washington']
	);

	// California entry reflects official DMV Driver's Handbook lane-change + 3-foot + do-not-pass rule and cites both statute and DMV handbook
	const californiaLaw = THREE_FEET_LAWS.find((law) => law.state === 'California');
	assert.ok(californiaLaw, 'Expected California entry in THREE_FEET_LAWS');
	assert.match(californiaLaw.summary, /change to another lane/i);
	assert.match(californiaLaw.summary, /at least three feet/i);
	assert.match(californiaLaw.summary, /do not pass/i);
	assert.doesNotMatch(californiaLaw.summary, /pass with less/i);
	const californiaSources = getSafePassingLawSources(californiaLaw);
	assert.equal(californiaSources.length, 2);
	assert.equal(californiaSources[0].label, 'California Vehicle Code 21760');
	assert.equal(californiaSources[1].label, 'California DMV Driver’s Handbook');
	assert.equal(
		californiaSources[1].url,
		'https://www.dmv.ca.gov/portal/handbook/california-driver-handbook/laws-and-rules-of-the-road-cont1/'
	);
	assert.equal(
		filterSafePassingLaws(THREE_FEET_LAWS, { query: 'California DMV Driver’s Handbook' })[0]?.state,
		'California'
	);
	assert.ok(THREE_FEET_LAWS_NATIONAL_SOURCES.length >= 2);

	const paByStatute = filterSafePassingLaws(THREE_FEET_LAWS, { query: '75 Pa.C.S. § 3303(a)(3)' });
	assert.equal(paByStatute.length, 1);
	assert.equal(paByStatute[0].state, 'Pennsylvania');

	const threeFootStates = filterSafePassingLaws(THREE_FEET_LAWS, { query: '3 foot law' });
	assert.ok(threeFootStates.length >= 30);
	assert.ok(threeFootStates.some((law) => law.state === 'Arizona'));

	const generalStates = filterSafePassingLaws(THREE_FEET_LAWS, { status: 'no-specific-law' });
	assert.equal(generalStates.length, 9);

	// Dedicated route +page.js load reads ?q= and ?status= and disables wiki editing
	const loaded = loadSafePassingLawsPage({
		url: new URL('https://3fp.org/learn/safe-passing-laws?q=Pennsylvania&status=rule')
	});
	assert.equal(loaded.canEdit, false);
	assert.equal(loaded.isProtectedCatalogArticle, true);
	assert.equal(loaded.article.slug, SAFE_PASSING_LAWS_SLUG);
	assert.equal(loaded.article.category_slug, 'education');
	assert.equal(loaded.article.category_name, 'Education');
	assert.equal(loaded.initialQuery, 'Pennsylvania');
	assert.equal(loaded.initialStatus, 'rule');
	assert.equal(THREE_FEET_LAWS_LAST_REVIEWED, '2022');
});

test('buildSafePassingLawsCatalogEntry synthesizes 52 chunks and guards safe-passing-laws from wiki edits and category reorders', async () => {
	const entry = buildSafePassingLawsCatalogEntry();
	assert.equal(entry.record.slug, SAFE_PASSING_LAWS_SLUG);
	assert.equal(entry.record.import_source_path, SAFE_PASSING_LAWS_SOURCE_PATH);
	assert.equal(entry.record.category_slug, 'education');
	assert.equal(entry.chunks.length, 52, 'Expected 1 Overview chunk + 51 jurisdiction chunks');
	assert.match(entry.record.summary, /as of 2022/i);
	assert.match(entry.record.summary, /NCSL/i);
	assert.equal(entry.record.reader_summary, entry.card.reader_summary);
	assert.match(entry.record.reader_summary, /\b51 U\.S\. jurisdictions\b/);
	assert.match(entry.record.reader_summary, /\b42 jurisdictions \(including D\.C\.\) establish\b/);
	assert.match(entry.record.reader_summary, /\b9 jurisdictions rely\b/);
	assert.doesNotMatch(entry.record.reader_summary, /\b(?:51|42|9)\s+(?:U\.S\.\s+)?states\b/i);
	assert.doesNotMatch(entry.record.summary, /\b(?:51|42|9)\s+(?:U\.S\.\s+)?states\b/i);
	assert.doesNotMatch(entry.chunks[0].chunk_text, /\b(?:51|42|9)\s+(?:U\.S\.\s+)?states\b/i);
	for (const takeaway of entry.record.key_takeaways) {
		assert.doesNotMatch(takeaway, /\b(?:51|42|9)\s+(?:U\.S\.\s+)?states\b/i);
	}

	const sampleJurisdictions = THREE_FEET_LAWS.filter((law) =>
		['California', 'District of Columbia', 'Alaska'].includes(law.state)
	);
	const sampleEntry = buildSafePassingLawsCatalogEntry(sampleJurisdictions);
	assert.match(sampleEntry.record.reader_summary, /\b3 U\.S\. jurisdictions\b/);
	assert.match(
		sampleEntry.record.reader_summary,
		/\b2 jurisdictions \(including D\.C\.\) establish\b/
	);
	assert.match(sampleEntry.record.reader_summary, /\b1 jurisdiction relies\b/);
	assert.doesNotMatch(sampleEntry.record.reader_summary, /\b(?:3|2|1)\s+(?:U\.S\.\s+)?states\b/i);

	const lowercaseDcEntry = buildSafePassingLawsCatalogEntry(
		sampleJurisdictions.map((law) =>
			law.state === 'District of Columbia' ? { ...law, state: 'washington, d.c.' } : law
		)
	);
	assert.match(
		lowercaseDcEntry.record.reader_summary,
		/\b2 jurisdictions \(including D\.C\.\) establish\b/
	);

	assert.match(
		entry.chunks[0].chunk_text,
		/https:\/\/www\.ncsl\.org\/transportation\/safely-passing-bicyclists-chart/
	);
	const caChunk = entry.chunks.find((chunk) => chunk.heading.startsWith('California ('));
	assert.ok(caChunk, 'Expected California chunk in synthesized catalog entry');
	assert.match(caChunk.chunk_text, /California Vehicle Code 21760/);
	assert.match(
		caChunk.chunk_text,
		/https:\/\/www\.dmv\.ca\.gov\/portal\/handbook\/california-driver-handbook\/laws-and-rules-of-the-road-cont1\//
	);
	assert.match(caChunk.chunk_text, /Last reviewed: 2022/);
	assert.equal(isGenericLearnPlaceholder(entry.card.card_excerpt), false);
	assert.equal(isProtectedLearnCatalogSlug(SAFE_PASSING_LAWS_SLUG), true);
	assert.equal(isProtectedLearnCatalogArticle(entry.card), true);
	assert.equal(isProtectedLearnFallbackId(SAFE_PASSING_LAWS_FALLBACK_ID), true);

	const fallbackBySlug = resolveProtectedLearnCatalogFallback({ slug: SAFE_PASSING_LAWS_SLUG });
	assert.ok(fallbackBySlug);
	assert.equal(fallbackBySlug.card.slug, SAFE_PASSING_LAWS_SLUG);

	// Merges both protected catalog entries into Education and skips unrelated categories
	const educationMerged = mergeProtectedLearnCatalogEntries([], { categorySlug: 'education' });
	assert.deepEqual(
		educationMerged.map((item) => item.slug).sort(),
		[SAFE_PASSING_LAWS_SLUG, SAFETY_REPORT_SLUG].sort()
	);
	assert.equal(mergeSafePassingLawsIntoCatalog([], { categorySlug: 'outreach' }).length, 0);

	// Deduplicates cleanly when synced in DB
	const deduped = mergeSafePassingLawsIntoCatalog([
		{
			id: 'db-uuid-laws',
			slug: SAFE_PASSING_LAWS_SLUG,
			title: 'State Safe-Passing Laws',
			summary: null,
			category_slug: 'education',
			category_name: 'Education',
			import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH
		}
	]);
	assert.equal(deduped.length, 1);
	assert.equal(deduped[0].id, 'db-uuid-laws');
	assert.equal(isGenericLearnPlaceholder(deduped[0].card_excerpt), false);

	// Blocks reserved slug in normalizeLearnPayload
	const formData = new FormData();
	formData.set('title', 'Custom Laws');
	formData.set('slug', SAFE_PASSING_LAWS_SLUG);
	formData.set('bodyMarkdown', 'Attempted overwrite');
	assert.throws(
		() => normalizeLearnPayload(formData),
		/** @param {any} err */ (err) => err?.status === 403
	);

	// Avoids slug collision when creating a new guide titled "Safe Passing Laws"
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
	assert.equal(
		await ensureUniqueLearnSlug(countSupabase, 'Safe Passing Laws'),
		'safe-passing-laws-2'
	);

	// Blocks assertEditableLearnArticle and redirects /learn/safe-passing-laws/edit
	await assert.rejects(
		assertEditableLearnArticle(countSupabase, {
			articleId: SAFE_PASSING_LAWS_FALLBACK_ID,
			existingArticle: {
				id: SAFE_PASSING_LAWS_FALLBACK_ID,
				slug: SAFE_PASSING_LAWS_SLUG,
				import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH
			}
		}),
		/** @param {any} err */ (err) => err?.status === 403
	);
	assert.throws(
		() => redirectIfProtectedLearnSlug(SAFE_PASSING_LAWS_SLUG),
		/** @param {any} err */ (err) =>
			err?.status === 303 && err?.location === `/learn/${SAFE_PASSING_LAWS_SLUG}`
	);

	// Rejects synthetic fallback ID in category order updates
	const reorderForm = new FormData();
	reorderForm.set('type', 'article');
	reorderForm.set('items', JSON.stringify([{ id: SAFE_PASSING_LAWS_FALLBACK_ID, sort_order: 0 }]));
	/** @type {any} */
	const reorderResult = await applyCategoryOrderUpdate({
		supabase: countSupabase,
		categorySlug: 'education',
		formData: reorderForm
	});
	assert.equal(reorderResult.status, 400);
});

test('Learn search matches all 51 jurisdiction names, all 51 statute citations, and passing-law queries with zero DB migrations', async () => {
	const supabase = createZeroMigrationWikiMockSupabase();

	for (const law of THREE_FEET_LAWS) {
		const byState = await searchLearnArticles({ supabase, query: law.state, limit: 5 });
		assert.ok(
			byState.articles.length > 0,
			`Expected Learn search results for state "${law.state}"`
		);
		assert.equal(
			byState.articles[0].slug,
			SAFE_PASSING_LAWS_SLUG,
			`Expected safe-passing-laws ranked #1 for state "${law.state}", got "${byState.articles[0]?.slug}"`
		);
		assert.ok(
			byState.articles[0].matched_snippet.toLowerCase().includes(law.state.toLowerCase()),
			`Expected matched_snippet for "${law.state}" to mention the state, got: ${byState.articles[0].matched_snippet}`
		);

		const byStatute = await searchLearnArticles({ supabase, query: law.statute, limit: 5 });
		assert.ok(
			byStatute.articles.length > 0,
			`Expected Learn search results for statute "${law.statute}" (${law.state})`
		);
		assert.equal(
			byStatute.articles[0].slug,
			SAFE_PASSING_LAWS_SLUG,
			`Expected safe-passing-laws ranked #1 for statute "${law.statute}" (${law.state}), got "${byStatute.articles[0]?.slug}"`
		);
		const combinedMatchContext =
			`${byStatute.articles[0].matched_heading || ''} ${byStatute.articles[0].matched_snippet || ''}`.toLowerCase();
		assert.ok(
			combinedMatchContext.includes(law.state.toLowerCase()),
			`Expected matched heading/snippet for statute "${law.statute}" to identify ${law.state}, got: ${combinedMatchContext}`
		);
	}

	for (const dcSearchQuery of [
		'Washington DC',
		'washington dc',
		'Washington, D.C.',
		'washington, d.c.',
		'washington d.c.',
		'what is the safe passing law in washington, d.c.?',
		'What is the safe passing law in washington d.c.?',
		'd.c.',
		'dc'
	]) {
		const dcSearch = await searchLearnArticles({ supabase, query: dcSearchQuery, limit: 5 });
		assert.equal(dcSearch.articles[0]?.slug, SAFE_PASSING_LAWS_SLUG);
		assert.match(
			dcSearch.articles[0]?.matched_heading || '',
			/^District of Columbia\b/,
			`Expected District of Columbia heading for Learn search "${dcSearchQuery}"`
		);
	}

	for (const passingQuery of ['state laws', '3 foot law', 'safe passing laws']) {
		const res = await searchLearnArticles({ supabase, query: passingQuery, limit: 5 });
		assert.equal(
			res.articles[0]?.slug,
			SAFE_PASSING_LAWS_SLUG,
			`Expected safe-passing-laws ranked #1 for "${passingQuery}"`
		);

		const eduRes = await searchLearnArticles({
			supabase,
			query: passingQuery,
			categorySlug: 'education',
			limit: 5
		});
		assert.equal(eduRes.articles[0]?.slug, SAFE_PASSING_LAWS_SLUG);
	}

	// Verify /api/learn/search HTTP handler directly
	const apiResponse = await handleLearnSearchRequest(
		{
			url: new URL('https://3fp.org/api/learn/search?q=state+laws&limit=5'),
			cookies: { get: () => undefined },
			getClientAddress: () => '203.0.113.199'
		},
		{ getClient: async () => ({ user: null, supabase }) }
	);
	assert.equal(apiResponse.status, 200);
	const apiPayload = await apiResponse.json();
	assert.equal(apiPayload.articles[0]?.slug, SAFE_PASSING_LAWS_SLUG);
});

test('AI assistant recommends /learn/safe-passing-laws with accurate state details across discover, learn-library, and learn-article modes', async () => {
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (
				specifier === '$env/dynamic/private' ||
				specifier === '$env/dynamic/public' ||
				specifier === '$app/env/private' ||
				specifier === '$app/env/public'
			) {
				return {
					shortCircuit: true,
					url: 'data:text/javascript,export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role";'
				};
			}
			if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
				return nextResolve(
					pathToFileURL(path.join(repoRoot, 'src/lib', `${specifier.slice(5)}.js`)).href,
					context
				);
			}
			return nextResolve(specifier, context);
		}
	});
	const { answerLearnArticleQuestion, navigateLearnArticles } =
		await import('#lib/server/learnAi.js');
	const supabase = createZeroMigrationWikiMockSupabase();

	// 1. Route registration & reserved slug checks
	assert.equal(ASSISTANT_ROUTES.safe_passing_laws.url, '/learn/safe-passing-laws');
	const selectRouteEnum =
		ASSISTANT_TOOLS[0]?.functionDeclarations?.[0]?.parameters?.properties?.route_key?.enum ?? [];
	assert.ok(selectRouteEnum.includes('safe_passing_laws'));
	assert.equal(inferLearnArticleSlug('/learn/safe-passing-laws'), '');

	const autoDispatch = resolveAssistantDispatch({ pathname: '/learn/safe-passing-laws' });
	assert.equal(autoDispatch.mode, 'learn-article');
	assert.equal(autoDispatch.articleSlug, SAFE_PASSING_LAWS_SLUG);

	// 2. Discover mode: deterministic turn & SQL guide retrieval cite Pennsylvania's 4-foot rule and link to /learn/safe-passing-laws
	const discoverTurn = await runAssistantTurn({
		supabase,
		messages: [{ role: 'user', content: 'What is the bicycle passing law in Pennsylvania?' }],
		aiModelOverride: null,
		now: new Date('2026-11-28T00:00:00Z')
	});
	assert.equal(discoverTurn.navigationTarget?.url, '/learn/safe-passing-laws');
	assert.equal(discoverTurn.recommendations[0]?.url, '/learn/safe-passing-laws');
	assert.equal(discoverTurn.recommendations[0]?.articleId, null);
	assert.match(discoverTurn.recommendations[0]?.reason || '', /Pennsylvania.*4 feet/i);
	assert.match(discoverTurn.reply, /Pennsylvania/);
	assert.match(discoverTurn.reply, /4 feet/);
	assert.match(discoverTurn.reply, /Pennsylvania Consolidated Statutes Title 75, § 3303/);
	assert.match(discoverTurn.reply, /last reviewed 2022/i);
	assert.match(discoverTurn.reply, /https:\/\/codes\.findlaw\.com\/pa\//);
	assert.match(discoverTurn.reply, /\/learn\/safe-passing-laws/);

	// Discover mode: California turn cites both CVC 21760 and California DMV Driver's Handbook plus 2022 review date
	const californiaTurn = await runAssistantTurn({
		supabase,
		messages: [{ role: 'user', content: 'What is the bicycle passing law in California?' }],
		aiModelOverride: null,
		now: new Date('2026-11-28T00:00:00Z')
	});
	assert.match(californiaTurn.reply, /change to another lane/i);
	assert.match(californiaTurn.reply, /do not pass/i);
	assert.match(californiaTurn.reply, /California Vehicle Code 21760/);
	assert.match(
		californiaTurn.reply,
		/https:\/\/www\.dmv\.ca\.gov\/portal\/handbook\/california-driver-handbook\/laws-and-rules-of-the-road-cont1\//
	);
	assert.match(californiaTurn.reply, /last reviewed 2022/i);

	// Assistant location helpers: lowercase and punctuated washington d.c. resolves to DC only and never WA
	for (const rawDcLocation of ['washington d.c.', 'washington, d.c.', 'washington dc', 'd.c.']) {
		const lowercaseQuestion = `what is the safe passing law in ${rawDcLocation}?`;
		const extractedDc = extractLocationFromSingleText(lowercaseQuestion);
		assert.equal(extractedDc?.stateCode, 'DC');
		assert.notEqual(extractedDc?.stateCode, 'WA');
		assert.equal(matchesUsStateInText(lowercaseQuestion, 'DC'), true);
		assert.equal(matchesUsStateInText(lowercaseQuestion, 'WA'), false);
	}
	assert.equal(parseLocationInput({ city: 'washington d.c.' })?.stateCode, 'DC');
	assert.equal(parseLocationInput({ city: 'washington', state: 'd.c.' })?.stateCode, 'DC');
	assert.equal(parseLocationInput({ raw: 'washington, d.c.' })?.stateCode, 'DC');
	assert.equal(parseLocationInput({ raw: 'washington d.c.' })?.stateCode, 'DC');

	// Discover mode: uppercase and all-lowercase Washington, D.C. / washington, d.c. / washington d.c. / d.c. / dc turns cite District of Columbia ONLY and never Washington State
	for (const dcQuestion of [
		'what is the safe passing law in washington, d.c.?',
		'what is the safe passing law in washington d.c.?',
		'what is the safe passing law in washington dc?',
		'What is the safe passing law in Washington DC?',
		'What is the safe passing law in washington, d.c.?',
		'What is the safe passing law in washington d.c.?',
		'What is the safe passing law in washington dc?',
		'What is the safe passing law in d.c.?',
		'What is the safe passing law in dc?',
		'dc bike passing law'
	]) {
		const dcTurn = await runAssistantTurn({
			supabase,
			messages: [{ role: 'user', content: dcQuestion }],
			aiModelOverride: null,
			now: new Date('2026-11-28T00:00:00Z')
		});
		assert.equal(dcTurn.navigationTarget?.url, '/learn/safe-passing-laws');
		assert.equal(dcTurn.recommendations[0]?.url, '/learn/safe-passing-laws');
		assert.equal(
			dcTurn.recommendations[0]?.subtitle,
			'Education · District of Columbia (3 feet)',
			`Expected District of Columbia recommendation subtitle for "${dcQuestion}"`
		);
		assert.match(dcTurn.recommendations[0]?.reason || '', /District of Columbia.*18-2202\.10/);
		assert.doesNotMatch(
			dcTurn.recommendations[0]?.reason || '',
			/Washington Revised Code 46\.61\.110|Washington State|\bWashington\s*\(WA\)/i
		);
		assert.match(dcTurn.reply, /District of Columbia/);
		assert.match(dcTurn.reply, /D\.C\. Code 18-2202\.10/);
		assert.doesNotMatch(
			dcTurn.reply,
			/Washington Revised Code 46\.61\.110|Washington State|\*\*Washington\*\*|app\.leg\.wa\.gov/i
		);
		assert.notEqual(dcTurn.context?.locationHint, 'Washington');
	}

	// Tool-augmented discover turn: lowercase "what is the safe passing law in washington, d.c.?" calling search_guides identifies D.C. without citing Washington State
	const toolAugmentedDcTurn = await runAssistantTurn({
		supabase,
		messages: [{ role: 'user', content: 'what is the safe passing law in washington, d.c.?' }],
		aiModelOverride: {
			model: { provider: 'openai', model: 'gpt-6-luna' },
			client: {
				async generateContent({ contents, config }) {
					if (config.tools) {
						return {
							text: '',
							toolCalls: [
								{
									id: 'call_dc_guides',
									callId: 'call_dc_guides',
									name: 'search_guides',
									args: {
										query: 'what is the safe passing law in washington, d.c.?',
										city: 'washington',
										state: 'd.c.',
										limit: 4
									}
								}
							]
						};
					}
					const serialized = JSON.stringify(contents);
					assert.match(serialized, /District of Columbia/);
					assert.match(serialized, /18-2202\.10/);
					assert.doesNotMatch(serialized, /Washington Revised Code 46\.61\.110/);
					return {
						text: JSON.stringify({
							reply: '',
							follow_up_question: null,
							learned_context: {
								location: 'washington, d.c.',
								interests: [],
								recommendation_focus: []
							}
						}),
						toolCalls: []
					};
				}
			}
		},
		now: new Date('2026-11-28T00:00:00Z')
	});
	assert.equal(toolAugmentedDcTurn.navigationTarget?.url, '/learn/safe-passing-laws');
	assert.equal(
		toolAugmentedDcTurn.recommendations[0]?.subtitle,
		'Education · District of Columbia (3 feet)'
	);
	assert.match(toolAugmentedDcTurn.reply, /District of Columbia/);
	assert.match(toolAugmentedDcTurn.reply, /D\.C\. Code 18-2202\.10/);
	assert.doesNotMatch(
		toolAugmentedDcTurn.reply,
		/Washington Revised Code 46\.61\.110|Washington State|\*\*Washington\*\*|app\.leg\.wa\.gov/i
	);
	assert.equal(toolAugmentedDcTurn.context?.locationHint, 'Washington, DC');

	// Discover mode: general overview fallback includes 42/9 counts, clear 2022 review date, and official national source links
	const overviewTurn = await runAssistantTurn({
		supabase,
		messages: [{ role: 'user', content: 'What are the state bicycle safe-passing laws?' }],
		aiModelOverride: null,
		now: new Date('2026-11-28T00:00:00Z')
	});
	assert.equal(overviewTurn.navigationTarget?.url, '/learn/safe-passing-laws');
	assert.match(overviewTurn.reply, /42 of 51/);
	assert.match(overviewTurn.reply, /last reviewed 2022/i);
	assert.match(
		overviewTurn.reply,
		/https:\/\/www\.ncsl\.org\/transportation\/safely-passing-bicyclists-chart/
	);
	assert.match(overviewTurn.reply, /https:\/\/bikeleague\.org\/bike-laws\/state-bike-laws\//);
	assert.match(overviewTurn.reply, /\/learn\/safe-passing-laws/);

	const guideSearch = await searchGuidesSql(supabase, {
		query: 'Arizona 3 foot passing statute',
		state: 'AZ',
		limit: 3
	});
	assert.equal(guideSearch.recommendations[0]?.url, '/learn/safe-passing-laws');
	assert.equal(guideSearch.recommendations[0]?.articleId, null);
	assert.match(guideSearch.recommendations[0]?.reason || '', /Arizona.*3 feet.*28-735/i);

	// 3. Learn-library mode: hybrid candidate retrieval + assistantDispatch strips synthetic fallback ID and surfaces state snippet
	const libraryCandidates = await buildHybridArticleCandidates({
		supabase,
		queryText: 'What is the passing law in Pennsylvania?',
		limit: 10
	});
	const rankedNav = rankLearnNavigationCandidates(libraryCandidates.candidates, [
		'Pennsylvania bicycle passing law statute',
		'What is the passing law in Pennsylvania?'
	]);
	assert.equal(rankedNav[0]?.article.slug, SAFE_PASSING_LAWS_SLUG);
	const navSnippet = extractMatchedSnippet({
		query: 'Pennsylvania bicycle passing law',
		heading: rankedNav[0].best_chunk_heading || '',
		text: rankedNav[0].best_chunk_text || '',
		fallbackExcerpt: rankedNav[0].article.summary || '',
		maxLength: 240
	});
	const explanationPrompt = buildLearnNavigationExplanationPrompt(
		'What is the passing law in Pennsylvania?',
		[
			{
				...rankedNav[0].article,
				matched_heading: navSnippet.matched_heading,
				matched_snippet: navSnippet.matched_snippet
			}
		]
	);
	assert.match(explanationPrompt, /Pennsylvania \(PA\) — Passing rule: 4 feet/);
	assert.match(explanationPrompt, /Pennsylvania Consolidated Statutes Title 75, § 3303/);

	for (const lowercaseDcLibraryQuery of [
		'what is the safe passing law in washington, d.c.?',
		'What is the safe passing law in washington d.c.?',
		'What is the safe passing law in washington, d.c.?'
	]) {
		const lowercaseDcCandidates = await buildHybridArticleCandidates({
			supabase,
			queryText: lowercaseDcLibraryQuery,
			locationHint: 'washington d.c.',
			limit: 10
		});
		const rankedLowercaseDcNav = rankLearnNavigationCandidates(lowercaseDcCandidates.candidates, [
			lowercaseDcLibraryQuery
		]);
		assert.equal(rankedLowercaseDcNav[0]?.article.slug, SAFE_PASSING_LAWS_SLUG);
		assert.equal(rankedLowercaseDcNav[0]?.best_chunk_heading, 'District of Columbia (3 feet)');

		const navigatedDc = await navigateLearnArticles({
			supabase,
			question: lowercaseDcLibraryQuery,
			generateJsonImpl: async (_prompt, _schema, schemaName) => {
				if (schemaName === 'learn_navigation_intent') {
					return { search_query: 'washington d.c. safe passing law' };
				}
				return {
					text: 'State Safe-Passing Laws covers District of Columbia (D.C. Code 18-2202.10, 3 feet).'
				};
			}
		});
		assert.equal(navigatedDc.articles[0]?.slug, SAFE_PASSING_LAWS_SLUG);
		assert.equal(navigatedDc.articles[0]?.matched_heading, 'District of Columbia (3 feet)');
		assert.doesNotMatch(
			navigatedDc.articles[0]?.matched_snippet || '',
			/Washington Revised Code 46\.61\.110/
		);
	}

	const libraryDispatchRes = /** @type {Response} */ (
		await dispatchContextualAssistantRequest({
			event: {
				url: new URL('https://3fp.org/api/ai/assistant'),
				request: new Request('https://3fp.org/api/ai/assistant', { method: 'POST' }),
				params: {}
			},
			payload: {
				mode: 'learn-library',
				pathname: '/learn',
				messages: [{ role: 'user', content: 'What is the passing law in Pennsylvania?' }]
			},
			byteLength: 200,
			handlers: {
				learnAi: async () =>
					json({
						answer:
							'Pennsylvania requires motorists to pass cyclists with at least 4 feet of clearance (75 Pa.C.S. § 3303(a)(3)).',
						articles: [
							{
								id: SAFE_PASSING_LAWS_FALLBACK_ID,
								slug: SAFE_PASSING_LAWS_SLUG,
								title: 'State Safe-Passing Laws',
								category_name: 'Education',
								summary: rankedNav[0].article.summary,
								matched_heading: navSnippet.matched_heading,
								matched_snippet: navSnippet.matched_snippet
							}
						]
					})
			}
		})
	);
	assert.equal(libraryDispatchRes.status, 200);
	const libraryData = await libraryDispatchRes.json();
	assert.equal(libraryData.mode, 'learn-library');
	assert.equal(libraryData.recommendations[0].url, '/learn/safe-passing-laws');
	assert.equal(libraryData.recommendations[0].id, 'safe-passing-laws');
	assert.equal(libraryData.recommendations[0].articleId, null);
	assert.equal(libraryData.recommendations[0].subtitle, 'Education · Pennsylvania (4 feet)');
	assert.match(libraryData.recommendations[0].reason, /Pennsylvania \(PA\) — Passing rule: 4 feet/);

	// 4. Learn-article mode: /api/learn/ai fallback grounds state-specific questions when DB has zero rows for safe-passing-laws
	const fallback = resolveProtectedLearnCatalogFallback({ slug: SAFE_PASSING_LAWS_SLUG });
	const resolvedTarget = resolveLearnAiQuestionTarget({
		dbArticle: null,
		dbChunks: [],
		catalogFallback: fallback
	});
	assert.ok(resolvedTarget.article);
	assert.equal(resolvedTarget.article.slug, SAFE_PASSING_LAWS_SLUG);
	assert.equal(resolvedTarget.chunks.length, 52);

	const wyomingContext = buildLearnQuestionContext(
		resolvedTarget.article,
		resolvedTarget.chunks,
		'What is the passing law in Wyoming?'
	);
	const articlePrompt = buildLearnArticleQuestionPrompt('What is the passing law in Wyoming?', {
		...resolvedTarget.article,
		body_markdown: wyomingContext.text,
		source_excerpt_truncated: wyomingContext.truncated
	});
	assert.match(articlePrompt, /Wyoming/);
	assert.match(articlePrompt, /Wyoming Statutes 31-5-203/);
	assert.equal(
		findMatchingSafePassingLaws('What is the passing law in Wyoming?')[0]?.state,
		'Wyoming'
	);

	for (const lowercaseDcArticleQuestion of [
		'what is the safe passing law in washington, d.c.?',
		'What is the safe passing law in washington d.c.?',
		'What is the safe passing law in washington, d.c.?',
		'What is the safe passing law in d.c.?',
		'What is the safe passing law in dc?'
	]) {
		const dcArticleContext = buildLearnQuestionContext(
			resolvedTarget.article,
			resolvedTarget.chunks,
			lowercaseDcArticleQuestion
		);
		assert.match(
			dcArticleContext.text,
			/^\[Section: District of Columbia \(3 feet\)\]/,
			`Expected District of Columbia section ranked first for "${lowercaseDcArticleQuestion}"`
		);
		assert.match(dcArticleContext.text, /D\.C\. Code 18-2202\.10/);
	}

	const dcArticleAnswer = await answerLearnArticleQuestion({
		question: 'What is the safe passing law in washington d.c.?',
		article: {
			...resolvedTarget.article,
			body_markdown: buildLearnQuestionContext(
				resolvedTarget.article,
				resolvedTarget.chunks,
				'What is the safe passing law in washington d.c.?'
			).text,
			source_excerpt_truncated: true
		},
		generateJsonImpl: async (prompt) => {
			assert.match(prompt, /\[Section: District of Columbia \(3 feet\)\]/);
			return {
				text: 'In the District of Columbia (D.C. Code 18-2202.10), motorists must allow at least 3 feet when passing a bicyclist (last reviewed 2022).'
			};
		}
	});
	assert.match(dcArticleAnswer, /District of Columbia/);
	assert.doesNotMatch(dcArticleAnswer, /Washington Revised Code 46\.61\.110/);
});

test('public XML sitemap includes both /learn/safe-passing-laws and /3feetplease/laws', () => {
	const entryMap = new Map();
	addCommonPublicEntries(entryMap, 'https://3fp.org');
	const xml = buildSitemapXml(Array.from(entryMap.values()));

	assert.match(xml, /<loc>https:\/\/3fp\.org\/learn\/safe-passing-laws<\/loc>/);
	assert.match(xml, /<loc>https:\/\/3fp\.org\/3feetplease\/laws<\/loc>/);
});
