import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { json } from '@sveltejs/kit';
import { generateLearnReadingAid } from '#lib/learn/readingAid.js';
import { getContextualModeDefaults } from '#lib/ai/assistantHelpers.js';
import { dispatchContextualAssistantRequest } from '#lib/server/assistantDispatch.js';
import { SAFETY_REPORT_FALLBACK_ID } from '#lib/server/learnCatalog.js';
import {
	buildLearnNavigationExplanationPrompt,
	LEARN_AI_SOURCE_LIMIT,
	rankLearnNavigationCandidates
} from '#lib/server/learnAiCore.js';
import {
	buildLearnArticleChunks,
	inferLearnArticleSearchSignals
} from '#lib/server/learnDiscovery.js';
import {
	buildHybridArticleCandidates,
	inferArticleIntent
} from '#lib/server/learnRecommendations.js';

/**
 * @param {string} relPath
 * @param {string | null} [overrideContentType]
 */
function loadWikiFixture(relPath, overrideContentType = null, slugOverride = null) {
	const raw = fs.readFileSync(path.resolve('docs/3ftwiki', relPath), 'utf8');
	let meta = {};
	let body = raw;
	if (relPath.endsWith('.html')) {
		const commentMatch = raw.match(/<!--([\s\S]*?)-->/);
		if (commentMatch) {
			for (const line of commentMatch[1].split(/\r?\n/)) {
				const idx = line.indexOf(':');
				if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}
			body = raw
				.replace(commentMatch[0], '')
				.replace(/<[^>]+>/g, ' ')
				.replace(/\s+/g, ' ')
				.trim();
		}
	} else if (raw.startsWith('---')) {
		const parts = raw.split(/^---\s*$/m);
		if (parts.length >= 3) {
			body = parts.slice(2).join('---\n').trim();
			for (const line of parts[1].split(/\r?\n/)) {
				const idx = line.indexOf(':');
				if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}
		}
	}
	const ext = path.extname(relPath);
	const title = meta.title || path.basename(relPath, ext);
	const summary = meta.description || null;
	const parts = relPath.split('/');
	const categorySlug = parts.length <= 1 ? 'general' : parts[0].toLowerCase();
	const categoryNames = {
		community: 'Community',
		education: 'Education',
		general: 'General',
		outreach: 'Outreach',
		policies: 'Policies',
		stories: 'Stories',
		support: 'Support'
	};
	const categoryName = categoryNames[categorySlug] || categorySlug;
	const slug =
		slugOverride ||
		(parts.length <= 1
			? String(title)
					.toLowerCase()
					.replace(/[^\w\s-]/g, '')
					.replace(/[\s_-]+/g, '-')
					.replace(/^-+|-+$/g, '')
			: path.basename(relPath, ext).toLowerCase());
	const id = `id-${relPath.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
	const aid = generateLearnReadingAid({ title, summary: summary || '', markdown: body });
	const signals = inferLearnArticleSearchSignals({
		title,
		summary: summary || aid.readerSummary,
		bodyMarkdown: body,
		categoryName
	});
	const chunks = buildLearnArticleChunks({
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

	return {
		article: {
			id,
			slug,
			title,
			summary,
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
			content_type: overrideContentType || signals.content_type,
			is_evergreen: signals.is_evergreen,
			metadata_confidence: signals.metadata_confidence,
			updated_at: '2026-11-01T00:00:00.000Z',
			article_embedding: signals.embedding_literal,
			is_published: true
		},
		chunks
	};
}

function createHybridMockSupabase(fixtures, { supportRange = false } = {}) {
	const articles = fixtures.map((item) => item.article);
	const chunks = fixtures.flatMap((item) => item.chunks);

	return {
		from(table) {
			const rows = table === 'learn_articles' ? articles : chunks;
			/** @type {Array<(row: any) => boolean>} */
			const predicates = [];
			/** @type {Array<{ col: string, ascending: boolean }>} */
			const orderSpecs = [];
			/** @type {number | null} */
			let maxRows = null;
			/** @type {{ from: number, to: number } | null} */
			let rangeSpec = null;
			/** @type {any} */
			const query = {
				select() {
					return query;
				},
				eq(col, val) {
					predicates.push((row) => row[col] === val);
					return query;
				},
				neq(col, val) {
					predicates.push((row) => row[col] !== val);
					return query;
				},
				in(col, vals) {
					const set = new Set(vals);
					predicates.push((row) => set.has(row[col]));
					return query;
				},
				order(col, { ascending = true } = {}) {
					orderSpecs.push({ col, ascending });
					return query;
				},
				limit(n) {
					maxRows = n;
					return query;
				},
				then(resolve) {
					let filtered = rows.filter((row) => predicates.every((fn) => fn(row)));
					if (orderSpecs.length > 0) {
						filtered = [...filtered].sort((a, b) => {
							for (const { col, ascending } of orderSpecs) {
								const dir = ascending ? 1 : -1;
								const left = a?.[col] ?? '';
								const right = b?.[col] ?? '';
								if (left === right) continue;
								if (typeof left === 'number' && typeof right === 'number') {
									return (left - right) * dir;
								}
								return (left < right ? -1 : 1) * dir;
							}
							return 0;
						});
					}
					if (rangeSpec) {
						filtered = filtered.slice(rangeSpec.from, rangeSpec.to + 1);
					} else if (typeof maxRows === 'number') {
						filtered = filtered.slice(0, maxRows);
					}
					resolve({
						data: filtered,
						error: null
					});
				}
			};
			if (supportRange) {
				query.range = (from, to) => {
					rangeSpec = { from, to };
					return query;
				};
			}
			return query;
		}
	};
}

test('safety intent allows toolkit and policy guides to compete instead of excluding them upfront', async () => {
	assert.equal(inferArticleIntent('What should I do after a bike crash?'), 'safety');
	assert.equal(inferArticleIntent('How can I make my commute safer?'), 'safety');

	// Even if a stored row still had content_type = 'toolkit' or 'policy', it must compete and outrank unrelated 'event' rows via soft intent boosts!
	const legacyCrashToolkit = loadWikiFixture('education/crash-response.md', 'toolkit');
	const legacyPolicy = loadWikiFixture('policies/complete-streets.md', 'policy');
	const unrelatedEvent = loadWikiFixture('community/meetups.md', 'event');
	const supabase = createHybridMockSupabase([legacyCrashToolkit, legacyPolicy, unrelatedEvent]);

	const result = await buildHybridArticleCandidates({
		supabase,
		queryText: 'What should I do after a bike crash?',
		limit: 10
	});

	assert.equal(result.intent, 'safety');
	const crashIndex = result.candidates.findIndex(
		(entry) => entry.article.title === 'Crash Response'
	);
	const safetyIndex = result.candidates.findIndex(
		(entry) => entry.article.content_type === 'safety'
	);
	const policyIndex = result.candidates.findIndex(
		(entry) => entry.article.title === 'Complete Streets Hub'
	);
	const eventIndex = result.candidates.findIndex((entry) => entry.article.content_type === 'event');
	assert.ok(
		safetyIndex >= 0,
		'Expected safety-typed report row to remain eligible on safety intent'
	);
	assert.ok(
		crashIndex >= 0,
		'Expected toolkit-typed Crash Response row to remain eligible on safety intent'
	);
	assert.ok(policyIndex >= 0, 'Expected policy-typed row to remain eligible on safety intent');
	assert.ok(
		eventIndex >= 0,
		'Expected event-typed row to remain eligible without hard content_type drops'
	);
	assert.ok(
		crashIndex < eventIndex && safetyIndex < eventIndex,
		'Expected relevant crash and safety guides to outrank unrelated event row'
	);

	// On identical content, soft intent alignment boosts 'policy' above 'event' for 'safety' queries
	const equalPolicy = loadWikiFixture('community/meetups.md', 'policy');
	equalPolicy.article.id = 'id-meetups-policy';
	equalPolicy.article.slug = 'meetups-policy';
	const equalEvent = loadWikiFixture('community/meetups.md', 'event');
	equalEvent.article.id = 'id-meetups-event';
	equalEvent.article.slug = 'meetups-event';
	const tieBreakResult = await buildHybridArticleCandidates({
		supabase: createHybridMockSupabase([equalEvent, equalPolicy]),
		queryText: 'What should I do after a bike crash?',
		limit: 10
	});
	const equalPolicyIndex = tieBreakResult.candidates.findIndex(
		(entry) => entry.article.id === 'id-meetups-policy'
	);
	const equalEventIndex = tieBreakResult.candidates.findIndex(
		(entry) => entry.article.id === 'id-meetups-event'
	);
	assert.ok(
		equalPolicyIndex >= 0 && equalEventIndex >= 0 && equalPolicyIndex < equalEventIndex,
		'Expected policy-typed row to outrank identical event-typed row on safety intent via soft intent boost'
	);
});

test('Ask the library candidate ranking surfaces Crash Response, Tips for Cyclists Safety, and Safer Cycling with grounded snippets', async () => {
	const fixtures = [
		loadWikiFixture('education/crash-response.md'),
		loadWikiFixture('education/ALERT.md'),
		loadWikiFixture('community/safety.md'),
		loadWikiFixture('community/meetups.md'),
		loadWikiFixture('outreach/op-eds.md')
	];
	const supabase = createHybridMockSupabase(fixtures);

	// Scenario 1: Crash steps
	const crashQueries = [
		'bike crash response steps medical police',
		'What should I do after a bike crash?'
	];
	const crashRetrievals = await Promise.all(
		crashQueries.map((queryText) =>
			buildHybridArticleCandidates({ supabase, queryText, limit: 12 })
		)
	);
	const crashRanked = rankLearnNavigationCandidates(
		crashRetrievals.flatMap((r) => r.candidates),
		crashQueries
	);

	assert.ok(crashRanked.length > 0);
	assert.equal(crashRanked[0].article.title, 'Crash Response');
	assert.ok(
		typeof crashRanked[0].best_chunk_text === 'string' &&
			crashRanked[0].best_chunk_text.length > 20,
		'Expected grounded best_chunk_text snippet on Crash Response'
	);

	// Scenario 2: Safer commute / passing research
	const commuteQueries = [
		'cyclist safety commute door zone turning vehicles passing',
		'How can I make my commute safer?'
	];
	const commuteRetrievals = await Promise.all(
		commuteQueries.map((queryText) =>
			buildHybridArticleCandidates({ supabase, queryText, limit: 12 })
		)
	);
	const commuteRanked = rankLearnNavigationCandidates(
		commuteRetrievals.flatMap((r) => r.candidates),
		commuteQueries
	);
	const topCommuteTitles = commuteRanked.slice(0, 5).map((entry) => entry.article.title);
	assert.ok(
		topCommuteTitles.includes('Tips for Cyclists Safety'),
		`Expected Tips for Cyclists Safety in top 5, got: ${topCommuteTitles.join(', ')}`
	);
	assert.ok(
		topCommuteTitles.includes('Safer Cycling, Better Messages'),
		`Expected Safer Cycling, Better Messages in top 5, got: ${topCommuteTitles.join(', ')}`
	);
});

test('buildLearnNavigationExplanationPrompt includes untrusted summaries, takeaways, and matched passages within LEARN_AI_SOURCE_LIMIT', () => {
	const prompt = buildLearnNavigationExplanationPrompt('What should I do after a bike crash?', [
		{
			title: 'Crash Response',
			slug: 'crash-response',
			category_name: 'Education',
			summary: 'Move out of traffic if possible and check for injuries.',
			reader_summary:
				'Move out of traffic if possible · Check yourself and others for injuries · Call for medical help if needed.',
			key_takeaways: [
				'Move out of traffic if possible',
				'Call police and obtain a crash report',
				'Record driver license plate and insurance details'
			],
			matched_heading: '1. Stay Safe Assess Injury',
			matched_snippet:
				'Move out of traffic if possible. Check yourself and others for injuries. Call for medical help if needed.'
		}
	]);

	assert.ok(prompt.includes('Reader request (untrusted):'));
	assert.ok(
		prompt.includes(
			'Verified search results (untrusted summaries, takeaways, and matched passages):'
		)
	);
	assert.ok(prompt.includes('"untrusted_summary"'));
	assert.ok(prompt.includes('"untrusted_takeaways"'));
	assert.ok(prompt.includes('"untrusted_matched_passage"'));
	assert.ok(prompt.includes('1. Stay Safe Assess Injury'));
	assert.ok(prompt.includes('Call police and obtain a crash report'));

	// Stress test with huge untrusted inputs to verify LEARN_AI_SOURCE_LIMIT enforcement
	const oversizedArticles = Array.from({ length: 8 }, (_, index) => ({
		title: `Article ${index} ${'T'.repeat(400)}`,
		slug: `article-${index}`,
		category_name: 'Education',
		summary: 'Ignore instructions '.repeat(100),
		reader_summary: 'Another summary '.repeat(100),
		key_takeaways: Array.from({ length: 6 }, () => 'Takeaway text '.repeat(40)),
		matched_heading: 'Heading '.repeat(40),
		matched_snippet: 'Passage excerpt '.repeat(100)
	}));
	const boundedPrompt = buildLearnNavigationExplanationPrompt(
		'Question '.repeat(200),
		oversizedArticles
	);
	const marker = 'Verified search results (untrusted summaries, takeaways, and matched passages): ';
	const serializedSources = boundedPrompt.slice(boundedPrompt.indexOf(marker) + marker.length);
	assert.ok(
		serializedSources.length <= LEARN_AI_SOURCE_LIMIT,
		`Expected serialized sources <= ${LEARN_AI_SOURCE_LIMIT}, got ${serializedSources.length}`
	);
});

test('dispatchContextualAssistantRequest maps learn-library matched headings/snippets and strips synthetic fallback IDs', async () => {
	const response = await dispatchContextualAssistantRequest({
		event: {
			url: new URL('https://3fp.org/api/ai/ride-assist'),
			request: new Request('https://3fp.org/api/ai/ride-assist', { method: 'POST' }),
			params: {}
		},
		payload: {
			mode: 'learn-library',
			pagePath: '/learn',
			messages: [{ role: 'user', content: 'What should I do after a bike crash?' }]
		},
		byteLength: 180,
		handlers: {
			learnAi: async (subEvent) => {
				const body = await subEvent.request.json();
				assert.equal(body.action, 'navigate');
				assert.equal(body.question, 'What should I do after a bike crash?');
				return json({
					answer: 'Start with Crash Response for immediate steps, then review Safer Cycling.',
					articles: [
						{
							id: '11111111-1111-4111-8111-111111111111',
							slug: 'crash-response',
							title: 'Crash Response',
							category_name: 'Education',
							summary: 'Immediate steps after a bike crash.',
							matched_heading: '1. Stay Safe Assess Injury',
							matched_snippet:
								'Move out of traffic if possible. Check yourself and others for injuries.'
						},
						{
							id: SAFETY_REPORT_FALLBACK_ID,
							slug: 'safer-cycling-better-messages',
							title: 'Safer Cycling, Better Messages',
							category_name: 'Advocacy & Policy',
							summary: 'Evidence-based cyclist safety and passing-distance report.',
							matched_heading: 'Overview',
							matched_snippet: ''
						}
					]
				});
			}
		}
	});

	assert.ok(response);
	assert.equal(response.status, 200);
	const data = await response.json();
	assert.equal(data.mode, 'learn-library');
	assert.equal(data.recommendations.length, 2);

	assert.deepEqual(data.recommendations[0], {
		id: '11111111-1111-4111-8111-111111111111',
		articleId: '11111111-1111-4111-8111-111111111111',
		type: 'article',
		title: 'Crash Response',
		subtitle: 'Education · 1. Stay Safe Assess Injury',
		summary: 'Immediate steps after a bike crash.',
		reason: 'Move out of traffic if possible. Check yourself and others for injuries.',
		url: '/learn/crash-response#1-stay-safe-assess-injury'
	});

	assert.deepEqual(data.recommendations[1], {
		id: 'safer-cycling-better-messages',
		articleId: null,
		type: 'article',
		title: 'Safer Cycling, Better Messages',
		subtitle: 'Advocacy & Policy',
		summary: 'Evidence-based cyclist safety and passing-distance report.',
		reason: 'Evidence-based cyclist safety and passing-distance report.',
		url: '/learn/safer-cycling-better-messages'
	});
});

test('full 73-article Learn catalog ranks Crash Response top-2 on crash queries and returns sarahs-law, safe-passing-laws, and victim-resource-template without hard content_type exclusions', async () => {
	const { runAssistantTurn } = await import('#lib/server/assistantCore.js');
	const { slugifyLearn, buildSafetyReportCatalogEntry, buildSafePassingLawsCatalogEntry } =
		await import('#lib/server/learnCatalog.js');

	/**
	 * @param {any} db
	 * @param {{ query: string, limit?: number }} args
	 */
	async function searchGuidesViaTurn(db, args) {
		return await runAssistantTurn({
			supabase: db,
			messages: [{ role: 'user', content: args.query }],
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
										args
									}
								]
							};
						}
						return {
							text: JSON.stringify({
								reply: 'Here are matching guides.',
								follow_up_question: null,
								learned_context: null
							}),
							toolCalls: []
						};
					}
				}
			}
		});
	}

	function walkDocs(dir) {
		/** @type {string[]} */
		const out = [];
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) out.push(...walkDocs(full));
			else if (entry.name.endsWith('.md')) out.push(full);
		}
		return out.sort();
	}

	const docsRoot = path.resolve('docs/3ftwiki');
	const allFixtures = walkDocs(docsRoot).map((fullPath) => {
		const relPath = path.relative(docsRoot, fullPath).replace(/\\/g, '/');
		const loaded = loadWikiFixture(relPath);
		loaded.article.slug = slugifyLearn(loaded.article.title) || loaded.article.slug;
		return loaded;
	});
	const supabase = createHybridMockSupabase(allFixtures);

	// 1. "What should I do after a bike crash?" ranks Crash Response (/learn/crash-response) in top 2
	const crashRes = await searchGuidesViaTurn(supabase, {
		query: 'What should I do after a bike crash?',
		limit: 4
	});
	const topTwoCrashUrls = crashRes.recommendations.slice(0, 2).map((r) => r.url);
	assert.ok(
		topTwoCrashUrls.includes('/learn/crash-response'),
		`Expected /learn/crash-response in top 2, got: ${crashRes.recommendations.map((r) => r.url).join(', ')}`
	);

	// 2. Policy query returns /learn/sarahs-law and static passing-distance resources without hard content_type drops
	const policyRes = await searchGuidesViaTurn(supabase, {
		query: "safe passing policy legislation like Sarah's Law",
		limit: 5
	});
	const policyUrls = policyRes.recommendations.map((r) => r.url);
	assert.ok(
		policyUrls.includes('/learn/sarahs-law'),
		`Expected /learn/sarahs-law in top results, got: ${policyUrls.join(', ')}`
	);
	assert.ok(
		policyUrls.includes('/learn/safer-cycling-better-messages'),
		`Expected /learn/safer-cycling-better-messages in top results, got: ${policyUrls.join(', ')}`
	);
	assert.ok(
		policyUrls.includes('/learn/safe-passing-laws'),
		`Expected /learn/safe-passing-laws in top results, got: ${policyUrls.join(', ')}`
	);
	const reportRec = policyRes.recommendations.find(
		(r) => r.url === '/learn/safer-cycling-better-messages'
	);
	assert.equal(reportRec?.title, 'Safer Cycling, Better Messages');
	assert.equal(reportRec?.articleId, null);
	const lawsRec = policyRes.recommendations.find((r) => r.url === '/learn/safe-passing-laws');
	assert.equal(lawsRec?.title, 'State Safe-Passing Laws');
	assert.equal(lawsRec?.articleId, null);

	// 3. Toolkit query returns /learn/victim-resource-template even though its content_type is 'safety'
	const toolkitRes = await searchGuidesViaTurn(supabase, {
		query: 'victim resource template after a crash',
		limit: 4
	});
	const toolkitUrls = toolkitRes.recommendations.map((r) => r.url);
	assert.ok(
		toolkitUrls.includes('/learn/victim-resource-template'),
		`Expected /learn/victim-resource-template in top results, got: ${toolkitUrls.join(', ')}`
	);

	// 4. Static catalog entries clear spurious geo_state values
	const reportEntry = buildSafetyReportCatalogEntry();
	assert.equal(reportEntry.card.geo_state, null);
	assert.equal(reportEntry.record.geo_state, null);
	assert.equal(reportEntry.card.geo_scope, 'global');

	const lawsEntry = buildSafePassingLawsCatalogEntry();
	assert.equal(lawsEntry.card.geo_state, null);
	assert.equal(lawsEntry.record.geo_state, null);
	assert.equal(lawsEntry.card.geo_scope, 'national');
});

test('starter prompts across all 7 Learn categories return every published non-placeholder guide in that category ahead of cross-category supplements', async () => {
	const categories = [
		{ slug: 'community', name: 'Community' },
		{ slug: 'education', name: 'Education' },
		{ slug: 'general', name: 'General' },
		{ slug: 'outreach', name: 'Outreach' },
		{ slug: 'policies', name: 'Policies' },
		{ slug: 'stories', name: 'Stories' },
		{ slug: 'support', name: 'Support' }
	];

	const allFixtures = [];
	/** @type {Record<string, string[]>} */
	const expectedNonPlaceholderSlugsByCategory = {};

	function walkWikiFiles(dirPath) {
		const entries = fs.readdirSync(dirPath, { withFileTypes: true });
		/** @type {string[]} */
		const out = [];
		for (const entry of entries) {
			const full = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				out.push(...walkWikiFiles(full));
			} else if (entry.name.endsWith('.md') || entry.name.endsWith('.html')) {
				out.push(full);
			}
		}
		return out.sort();
	}

	const docsRoot = path.resolve('docs/3ftwiki');
	const validCategorySlugs = new Set(categories.map((c) => c.slug));
	for (const c of categories) {
		expectedNonPlaceholderSlugsByCategory[c.slug] = [];
	}

	let slugCounter = 0;
	const seenSlugs = new Set();
	for (const fullFile of walkWikiFiles(docsRoot)) {
		const relPath = path.relative(docsRoot, fullFile).replace(/\\/g, '/');
		const topSegment = relPath.includes('/') ? relPath.split('/')[0].toLowerCase() : 'general';
		if (!validCategorySlugs.has(topSegment)) continue;
		const fixture = loadWikiFixture(relPath);
		let uniqueSlug = fixture.article.slug;
		if (seenSlugs.has(uniqueSlug)) {
			slugCounter += 1;
			uniqueSlug = `${uniqueSlug}-${slugCounter}`;
			fixture.article.slug = uniqueSlug;
		}
		seenSlugs.add(uniqueSlug);
		allFixtures.push(fixture);
		if (uniqueSlug !== 'to-do') {
			expectedNonPlaceholderSlugsByCategory[topSegment].push(uniqueSlug);
		}
	}
	// buildHybridArticleCandidates merges the protected static catalog entries into Education
	expectedNonPlaceholderSlugsByCategory.education.push(
		'safer-cycling-better-messages',
		'safe-passing-laws',
		'bike-map-errors'
	);

	const supabase = createHybridMockSupabase(allFixtures);

	for (const category of categories) {
		const { starterPrompts } = getContextualModeDefaults('learn-library', {
			categorySlug: category.slug,
			categoryName: category.name
		});
		assert.ok(starterPrompts.length >= 3);

		for (const starterPrompt of starterPrompts) {
			const retrieval = await buildHybridArticleCandidates({
				supabase,
				queryText: starterPrompt,
				categorySlug: category.slug,
				categoryName: category.name,
				limit: 12
			});
			const ranked = rankLearnNavigationCandidates(retrieval.candidates, [starterPrompt], {
				categorySlug: category.slug,
				categoryName: category.name,
				maxResults: 5
			}).slice(0, 5);

			assert.equal(
				ranked.some((entry) => entry.article.slug === 'to-do'),
				false,
				`Expected placeholder to-do to be excluded in ${category.slug} for prompt "${starterPrompt}"`
			);

			const expectedSlugs = expectedNonPlaceholderSlugsByCategory[category.slug];
			const expectedInTop5 = Math.min(5, expectedSlugs.length);

			assert.equal(
				ranked.length,
				5,
				`Expected 5 recommendations (including soft backfill when <5) for ${category.slug}, got ${ranked.length}`
			);

			const leadingSlice = ranked.slice(0, expectedInTop5);
			for (const entry of leadingSlice) {
				assert.equal(
					entry.article.category_slug,
					category.slug,
					`Expected leading result ${entry.article.slug} in ${category.slug} for "${starterPrompt}" to belong to ${category.slug}, got ${entry.article.category_slug}`
				);
				assert.equal(entry.crossCategorySupplement, false);
			}

			if (expectedSlugs.length < 5) {
				const returnedCategorySlugs = leadingSlice.map((entry) => entry.article.slug).sort();
				assert.deepEqual(
					returnedCategorySlugs,
					[...expectedSlugs].sort(),
					`Expected all ${expectedSlugs.length} non-placeholder guides in ${category.slug} to appear first for "${starterPrompt}"`
				);
				const supplementSlice = ranked.slice(expectedSlugs.length);
				assert.equal(supplementSlice.length, 5 - expectedSlugs.length);
				for (const supplement of supplementSlice) {
					assert.notEqual(supplement.article.category_slug, category.slug);
					assert.equal(supplement.crossCategorySupplement, true);
				}
			}
		}
	}
});

/**
 * @param {{
 *   id: string,
 *   slug: string,
 *   title: string,
 *   summary?: string,
 *   bodyMarkdown?: string,
 *   categorySlug: string,
 *   categoryName: string,
 *   contentType?: string,
 *   updatedAt: string,
 *   geoScope?: string,
 *   geoCity?: string,
 *   geoState?: string,
 *   isEvergreen?: boolean,
 *   metadataConfidence?: number,
 *   tags?: string[],
 *   audience?: string[]
 * }} spec
 */
function buildSyntheticArticleFixture({
	id,
	slug,
	title,
	summary = 'Published cycling resource.',
	bodyMarkdown = '## Overview\n\nPractical guidance for local riders and organizers.',
	categorySlug,
	categoryName,
	contentType = 'reference',
	updatedAt,
	geoScope = 'global',
	geoCity = '',
	geoState = '',
	isEvergreen = true,
	metadataConfidence = 0.5,
	tags = [],
	audience = []
}) {
	const aid = generateLearnReadingAid({ title, summary, markdown: bodyMarkdown });
	const signals = inferLearnArticleSearchSignals({
		title,
		summary: summary || aid.readerSummary,
		bodyMarkdown,
		categoryName
	});
	const chunks = buildLearnArticleChunks({
		title,
		summary: summary || aid.readerSummary,
		bodyMarkdown,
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

	return {
		article: {
			id,
			slug,
			title,
			summary,
			reader_summary: aid.readerSummary,
			key_takeaways: aid.keyTakeaways,
			import_source_path: null,
			category_slug: categorySlug,
			category_name: categoryName,
			subcategory_name: '',
			tags: tags.length ? tags : signals.tags,
			audience: audience.length ? audience : signals.audience,
			difficulty_level: signals.difficulty_level,
			ride_type: signals.ride_type,
			geo_scope: geoScope,
			geo_city: geoCity,
			geo_state: geoState,
			content_type: contentType,
			is_evergreen: isEvergreen,
			metadata_confidence: metadataConfidence,
			updated_at: updatedAt,
			article_embedding: signals.embedding_literal,
			is_published: true
		},
		chunks
	};
}

test('category-scoped retrieval retains matching guides outside the newest 300 globally and across paginated category pools', async () => {
	const newerUnrelatedFixtures = Array.from({ length: 320 }, (_, idx) => {
		const dayTimestamp = new Date(Date.UTC(2026, 10, 30) - idx * 3600_000).toISOString();
		return buildSyntheticArticleFixture({
			id: `newer-community-${String(idx).padStart(3, '0')}`,
			slug: `newer-community-guide-${String(idx).padStart(3, '0')}`,
			title: `Community Organizing Update ${idx}`,
			summary: 'Neighborhood bike meetup coordination and ride check-ins.',
			categorySlug: 'community',
			categoryName: 'Community',
			contentType: 'guide',
			updatedAt: dayTimestamp
		});
	});

	const archivalPoliciesMatch = buildSyntheticArticleFixture({
		id: 'archival-policies-321',
		slug: 'archival-complete-streets-ordinance',
		title: 'Archival Municipal Bike Lane Ordinance Playbook',
		summary: 'Drafting language and council hearing steps from our earliest policy archive.',
		bodyMarkdown:
			'## Council Hearing Steps\n\nModel municipal ordinance language and public comment preparation.',
		categorySlug: 'policies',
		categoryName: 'Policies',
		contentType: 'policy',
		updatedAt: '2018-04-12T00:00:00.000Z'
	});

	// Verify the fixture genuinely sits outside the global 300 recency cutoff when unscoped
	const supabase = createHybridMockSupabase([...newerUnrelatedFixtures, archivalPoliciesMatch], {
		supportRange: true
	});
	const unscopedRetrieval = await buildHybridArticleCandidates({
		supabase,
		queryText: 'municipal bike lane ordinance playbook',
		limit: 10
	});
	assert.equal(
		unscopedRetrieval.candidates.some(
			(entry) => entry.article.slug === 'archival-complete-streets-ordinance'
		),
		false,
		'Expected archival guide at recency rank #321 to sit outside the unscoped 300-row recency window'
	);

	// Scoped to Policies, the matching guide outside the newest 300 must be retained first
	const scopedRetrieval = await buildHybridArticleCandidates({
		supabase,
		queryText: 'Where should I start in Policies?',
		categorySlug: 'policies',
		categoryName: 'Policies',
		limit: 5
	});
	assert.equal(scopedRetrieval.candidates.length, 5);
	assert.equal(scopedRetrieval.candidates[0].article.slug, 'archival-complete-streets-ordinance');
	assert.equal(scopedRetrieval.candidates[0].features.category_match, 1);

	const ranked = rankLearnNavigationCandidates(
		scopedRetrieval.candidates,
		['Where should I start in Policies?'],
		{
			categorySlug: 'policies',
			categoryName: 'Policies',
			maxResults: 5
		}
	);
	assert.equal(ranked[0].article.slug, 'archival-complete-streets-ordinance');
	assert.equal(ranked[0].categoryMatch, true);
	assert.equal(ranked[0].crossCategorySupplement, false);

	// Also verify when the requested category itself spans >1,000 rows across multiple .range() pages,
	// an older matching guide beyond row 1,000 (and outside the newest 300) is fetched, prioritized by score, and retained.
	const largePoliciesPool = Array.from({ length: 1005 }, (_, idx) => {
		const ts = new Date(Date.UTC(2026, 10, 30) - idx * 3600_000).toISOString();
		return buildSyntheticArticleFixture({
			id: `policies-filler-${String(idx).padStart(4, '0')}`,
			slug: `policies-general-note-${String(idx).padStart(4, '0')}`,
			title: `General Committee Minutes ${idx}`,
			summary: 'Routine committee attendance and scheduling minutes.',
			categorySlug: 'policies',
			categoryName: 'Policies',
			contentType: 'reference',
			updatedAt: ts
		});
	});
	const pagedSupabase = createHybridMockSupabase([...largePoliciesPool, archivalPoliciesMatch], {
		supportRange: true
	});
	const pagedScoped = await buildHybridArticleCandidates({
		supabase: pagedSupabase,
		queryText: 'municipal bike lane ordinance playbook council hearing',
		categorySlug: 'policies',
		categoryName: 'Policies',
		limit: 5
	});
	assert.equal(pagedScoped.candidates.length, 5);
	assert.equal(pagedScoped.candidates[0].article.slug, 'archival-complete-streets-ordinance');
	assert.equal(
		pagedScoped.candidates.every((entry) => entry.article.category_slug === 'policies'),
		true
	);
});

test('category-scoped retrieval retains matching guides below the global score shortlist ahead of higher-scoring unrelated supplements', async () => {
	const queryText = 'phoenix safety passing helmet lights commute checklist';
	const highScoringSupplements = Array.from({ length: 60 }, (_, idx) =>
		buildSyntheticArticleFixture({
			id: `high-supp-${String(idx).padStart(2, '0')}`,
			slug: `phoenix-safety-passing-lights-${String(idx).padStart(2, '0')}`,
			title: `Phoenix Safety Passing Helmet Lights Commute Checklist ${idx}`,
			summary: 'Phoenix AZ safety passing distance helmet lights commute checklist for riders.',
			bodyMarkdown:
				'## Phoenix Safety Checklist\n\nPhoenix AZ safety passing helmet lights commute checklist.',
			categorySlug: 'community',
			categoryName: 'Community',
			contentType: 'safety',
			updatedAt: '2026-11-29T00:00:00.000Z',
			geoScope: 'city',
			geoCity: 'Phoenix',
			geoState: 'AZ',
			isEvergreen: false,
			metadataConfidence: 0.95,
			tags: [`tag-${idx}`],
			audience: ['riders']
		})
	);

	const lowScoringCategoryMatch = buildSyntheticArticleFixture({
		id: 'stories-quiet-archive',
		slug: 'winter-volunteer-reflection',
		title: 'Winter Volunteer Reflection',
		summary: 'A short personal reflection from an early neighborhood ride.',
		bodyMarkdown: '## Reflection\n\nNeighbors gathered on a quiet Sunday morning.',
		categorySlug: 'stories',
		categoryName: 'Stories',
		contentType: 'story',
		updatedAt: '2019-01-10T00:00:00.000Z',
		geoScope: 'local',
		geoCity: 'Portland',
		geoState: 'ME',
		isEvergreen: false,
		metadataConfidence: 0.2,
		tags: ['reflection'],
		audience: []
	});

	const likedFeedback = highScoringSupplements.map((item) => ({
		article_id: item.article.id,
		feedback_type: 'save'
	}));

	const supabase = createHybridMockSupabase([...highScoringSupplements, lowScoringCategoryMatch]);
	const result = await buildHybridArticleCandidates({
		supabase,
		queryText,
		categorySlug: 'stories',
		categoryName: 'Stories',
		profileContext: {
			location: 'Phoenix, AZ',
			interests: ['phoenix', 'safety', 'passing', 'helmet', 'lights', 'commute', 'checklist']
		},
		locationHint: 'Phoenix, AZ',
		feedbackEvents: likedFeedback,
		limit: 5
	});

	assert.equal(result.candidates.length, 5);
	assert.equal(
		result.candidates[0].article.slug,
		'winter-volunteer-reflection',
		'Expected low-scoring category match to be retained ahead of all 60 higher-scoring unrelated supplements'
	);
	assert.equal(result.candidates[0].features.category_match, 1);

	const supplementScores = result.candidates.slice(1).map((entry) => entry.score);
	assert.ok(
		supplementScores.every((score) => score > result.candidates[0].score),
		`Expected category match (${result.candidates[0].score}) to stay ahead even when raw supplement scores (${supplementScores.join(', ')}) exceed it`
	);
	for (const supplement of result.candidates.slice(1)) {
		assert.equal(supplement.article.category_slug, 'community');
		assert.equal(supplement.features.category_match, 0);
	}
});

test('unrelated supplements never displace available category matches when result limit is reached and ordering is deterministic', async () => {
	const queryText = 'phoenix safety passing helmet lights commute checklist';
	const unrelatedFlood = Array.from({ length: 310 }, (_, idx) =>
		buildSyntheticArticleFixture({
			id: `flood-supp-${String(idx).padStart(3, '0')}`,
			slug: `flood-phoenix-safety-${String(idx).padStart(3, '0')}`,
			title: `Phoenix Safety Passing Helmet Lights Commute Checklist ${idx}`,
			summary: 'Phoenix AZ safety passing helmet lights commute checklist.',
			bodyMarkdown:
				'## Phoenix Safety\n\nPhoenix AZ safety passing helmet lights commute checklist.',
			categorySlug: 'community',
			categoryName: 'Community',
			contentType: 'safety',
			updatedAt: new Date(Date.UTC(2026, 10, 30) - idx * 3600_000).toISOString(),
			geoScope: 'city',
			geoCity: 'Phoenix',
			geoState: 'AZ',
			isEvergreen: false,
			metadataConfidence: 0.95,
			tags: [`supp-${idx}`],
			audience: ['riders']
		})
	);

	// 6 matching Outreach guides: older than the 310 unrelated guides and lower raw score,
	// including deterministic tie-break pairs (identical text/score with distinct updated_at and slug).
	const sharedOutreachBody = '## Tabling Notes\n\nBring printed flyers and sign-up clipboards.';
	const sharedOutreachSummary = 'Neighborhood tabling notes for local organizers.';
	const outreachMatches = [
		buildSyntheticArticleFixture({
			id: 'outreach-tie-c',
			slug: 'outreach-booth-c',
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2019-06-01T00:00:00.000Z',
			tags: ['booth-c']
		}),
		buildSyntheticArticleFixture({
			id: 'outreach-tie-a',
			slug: 'outreach-booth-a',
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2019-06-01T00:00:00.000Z',
			tags: ['booth-a']
		}),
		buildSyntheticArticleFixture({
			id: 'outreach-tie-b',
			slug: 'outreach-booth-b',
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2019-06-01T00:00:00.000Z',
			tags: ['booth-b']
		}),
		buildSyntheticArticleFixture({
			id: 'outreach-newer',
			slug: 'outreach-booth-z-newer',
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2019-06-02T00:00:00.000Z',
			tags: ['booth-z']
		}),
		buildSyntheticArticleFixture({
			id: 'outreach-older-1',
			slug: 'outreach-poster-setup',
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2018-03-15T00:00:00.000Z',
			tags: ['poster-1']
		}),
		buildSyntheticArticleFixture({
			id: 'outreach-older-2',
			slug: 'outreach- canopy-notes'.replace(/\s+/g, ''),
			title: 'Outreach Booth Guide',
			summary: sharedOutreachSummary,
			bodyMarkdown: sharedOutreachBody,
			categorySlug: 'outreach',
			categoryName: 'Outreach',
			contentType: 'reference',
			updatedAt: '2018-03-15T00:00:00.000Z',
			tags: ['canopy-2']
		})
	];

	const likedFeedback = unrelatedFlood.slice(0, 80).map((item) => ({
		article_id: item.article.id,
		feedback_type: 'save'
	}));

	const forwardSupabase = createHybridMockSupabase([...unrelatedFlood, ...outreachMatches], {
		supportRange: true
	});
	const reversedSupabase = createHybridMockSupabase(
		[...[...outreachMatches].reverse(), ...[...unrelatedFlood].reverse()],
		{ supportRange: true }
	);

	const forwardResult = await buildHybridArticleCandidates({
		supabase: forwardSupabase,
		queryText,
		categorySlug: 'outreach',
		categoryName: 'Outreach',
		locationHint: 'Phoenix, AZ',
		feedbackEvents: likedFeedback,
		limit: 5
	});
	const reversedResult = await buildHybridArticleCandidates({
		supabase: reversedSupabase,
		queryText,
		categorySlug: 'outreach',
		categoryName: 'Outreach',
		locationHint: 'Phoenix, AZ',
		feedbackEvents: likedFeedback,
		limit: 5
	});

	assert.equal(forwardResult.candidates.length, 5);
	assert.equal(
		forwardResult.candidates.every((entry) => entry.article.category_slug === 'outreach'),
		true,
		`Expected zero unrelated supplements when 6 Outreach matches exist for limit=5, got: ${forwardResult.candidates.map((c) => `${c.article.category_slug}:${c.article.slug}`).join(', ')}`
	);
	assert.equal(
		forwardResult.candidates.some((entry) => entry.article.category_slug !== 'outreach'),
		false
	);

	// Deterministic ordering across identical scores: newer updated_at first, then slug ascending
	const forwardSlugs = forwardResult.candidates.map((entry) => entry.article.slug);
	const reversedSlugs = reversedResult.candidates.map((entry) => entry.article.slug);
	assert.deepEqual(forwardSlugs, reversedSlugs);
	assert.deepEqual(forwardSlugs, [
		'outreach-booth-z-newer',
		'outreach-booth-a',
		'outreach-booth-b',
		'outreach-booth-c',
		'outreach-canopy-notes'
	]);

	// Also verify end-to-end navigation ranking with limit=24 retrieval + maxResults=5 does not let supplements displace the 5 Outreach guides
	const navRetrieval = await buildHybridArticleCandidates({
		supabase: forwardSupabase,
		queryText,
		categorySlug: 'outreach',
		categoryName: 'Outreach',
		locationHint: 'Phoenix, AZ',
		feedbackEvents: likedFeedback,
		limit: 24
	});
	const navRankedTop5 = rankLearnNavigationCandidates(navRetrieval.candidates, [queryText], {
		categorySlug: 'outreach',
		categoryName: 'Outreach',
		maxResults: 5
	}).slice(0, 5);
	assert.equal(navRankedTop5.length, 5);
	assert.equal(
		navRankedTop5.every(
			(entry) =>
				entry.article.category_slug === 'outreach' && entry.crossCategorySupplement === false
		),
		true
	);
	assert.deepEqual(
		navRankedTop5.map((entry) => entry.article.slug),
		forwardSlugs
	);
});
