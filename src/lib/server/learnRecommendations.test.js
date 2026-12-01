import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { json } from '@sveltejs/kit';
import { generateLearnReadingAid } from '#lib/learn/readingAid.js';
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
function loadWikiFixture(relPath, overrideContentType = null) {
	const raw = fs.readFileSync(path.resolve('docs/3ftwiki', relPath), 'utf8');
	let meta = {};
	let body = raw;
	if (raw.startsWith('---')) {
		const parts = raw.split(/^---\s*$/m);
		if (parts.length >= 3) {
			body = parts.slice(2).join('---\n').trim();
			for (const line of parts[1].split(/\r?\n/)) {
				const idx = line.indexOf(':');
				if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
			}
		}
	}
	const title = meta.title || path.basename(relPath, '.md');
	const summary = meta.description || null;
	const categoryName = relPath.split('/')[0];
	const aid = generateLearnReadingAid({ title, summary: summary || '', markdown: body });
	const signals = inferLearnArticleSearchSignals({
		title,
		summary: summary || aid.readerSummary,
		bodyMarkdown: body,
		categoryName
	});
	const id = `id-${path.basename(relPath, '.md').toLowerCase()}`;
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
			slug: path.basename(relPath, '.md').toLowerCase(),
			title,
			summary,
			reader_summary: aid.readerSummary,
			key_takeaways: aid.keyTakeaways,
			import_source_path: relPath,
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

function createHybridMockSupabase(fixtures) {
	const articles = fixtures.map((item) => item.article);
	const chunks = fixtures.flatMap((item) => item.chunks);

	return {
		from(table) {
			const rows = table === 'learn_articles' ? articles : chunks;
			const predicates = [];
			let maxRows = rows.length;
			const query = {
				select() {
					return query;
				},
				eq(col, val) {
					predicates.push((row) => row[col] === val);
					return query;
				},
				in(col, vals) {
					const set = new Set(vals);
					predicates.push((row) => set.has(row[col]));
					return query;
				},
				order() {
					return query;
				},
				limit(n) {
					maxRows = n;
					return query;
				},
				then(resolve) {
					resolve({
						data: rows.filter((row) => predicates.every((fn) => fn(row))).slice(0, maxRows),
						error: null
					});
				}
			};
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
		url: '/learn/crash-response'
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

test('full 73-article Learn catalog ranks Crash Response top-2 on crash queries and returns sarahs-law and victim-resource-template without hard content_type exclusions', async () => {
	const { searchGuidesSql } = await import('#lib/server/assistantCore.js');
	const { slugifyLearn, buildSafetyReportCatalogEntry } =
		await import('#lib/server/learnCatalog.js');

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
	const crashRes = await searchGuidesSql(supabase, {
		query: 'What should I do after a bike crash?',
		limit: 4
	});
	const topTwoCrashUrls = crashRes.recommendations.slice(0, 2).map((r) => r.url);
	assert.ok(
		topTwoCrashUrls.includes('/learn/crash-response'),
		`Expected /learn/crash-response in top 2, got: ${crashRes.recommendations.map((r) => r.url).join(', ')}`
	);

	// 2. Policy query returns /learn/sarahs-law and Safer Cycling without hard content_type drops
	const policyRes = await searchGuidesSql(supabase, {
		query: "safe passing policy legislation like Sarah's Law",
		limit: 4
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
	const reportRec = policyRes.recommendations.find(
		(r) => r.url === '/learn/safer-cycling-better-messages'
	);
	assert.equal(reportRec?.title, 'Safer Cycling, Better Messages');
	assert.equal(reportRec?.articleId, null);

	// 3. Toolkit query returns /learn/victim-resource-template even though its content_type is 'safety'
	const toolkitRes = await searchGuidesSql(supabase, {
		query: 'victim resource template after a crash',
		limit: 4
	});
	const toolkitUrls = toolkitRes.recommendations.map((r) => r.url);
	assert.ok(
		toolkitUrls.includes('/learn/victim-resource-template'),
		`Expected /learn/victim-resource-template in top results, got: ${toolkitUrls.join(', ')}`
	);

	// 4. Safer Cycling, Better Messages clears geo_state: 'OR'
	const reportEntry = buildSafetyReportCatalogEntry();
	assert.equal(reportEntry.card.geo_state, null);
	assert.equal(reportEntry.record.geo_state, null);
	assert.equal(reportEntry.card.geo_scope, 'global');
});
