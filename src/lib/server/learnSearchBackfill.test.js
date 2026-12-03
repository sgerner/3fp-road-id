import test from 'node:test';
import assert from 'node:assert/strict';
import { inferLearnArticleSearchSignals } from './learnDiscovery.js';
import {
	buildLearnArticleBackfillUpdate,
	runLearnSearchIndexBackfill
} from './learnSearchBackfill.js';

const signals = {
	tags: ['new'],
	audience: 'riders',
	difficulty_level: 'beginner',
	ride_type: 'road',
	geo_scope: 'local',
	geo_city: 'Tempe',
	geo_state: 'AZ',
	content_type: 'guide',
	is_evergreen: true,
	metadata_confidence: 0.5,
	embedding_literal: '[0.1,0.2]'
};
const article = { reader_summary: 'Curated', key_takeaways: ['kept'] };
const readingAid = { readerSummary: 'Generated', keyTakeaways: ['generated'] };

test('index-only backfill writes only the embedding', () => {
	const update = buildLearnArticleBackfillUpdate({
		article,
		signals,
		readingAid,
		editorUserId: 'user-1',
		indexOnly: true
	});
	assert.deepEqual(update, { article_embedding: '[0.1,0.2]' });
});

test('full backfill keeps curated summaries and rewrites inferred metadata', () => {
	const update = buildLearnArticleBackfillUpdate({
		article,
		signals,
		readingAid,
		editorUserId: 'user-1'
	});
	assert.equal(update.reader_summary, 'Curated');
	assert.deepEqual(update.key_takeaways, ['kept']);
	assert.equal(update.content_type, 'guide');
	assert.equal(update.article_embedding, '[0.1,0.2]');
	assert.equal(update.updated_by_user_id, 'user-1');
});

test('runLearnSearchIndexBackfill without --index-only clears false OR/CO geo_state tags and fixes sarahs-law, ghost-bikes, and event-marketing-guide', async () => {
	const seededRows = [
		{
			id: 'art-1',
			slug: 'sarahs-law',
			title: "Sarah's Law",
			summary:
				'Model state safe-passing law requiring motorists to give cyclists at least 3 feet or change lanes.',
			reader_summary: 'Curated Sarah summary',
			key_takeaways: ['Require 3 feet or full lane change'],
			body_markdown:
				"# Sarah's Law\n\nNamed after a rider killed in a close-pass crash, this bill strengthens safe passing rules or penalties.",
			category_name: 'Advocacy & Policy',
			subcategory_name: 'Legislation',
			import_source_path: null,
			created_by_user_id: 'author-1',
			updated_by_user_id: 'author-1'
		},
		{
			id: 'art-2',
			slug: 'ghost-bikes',
			title: 'Ghost Bikes',
			summary:
				'Roadside memorials honoring cyclists killed in crashes and calling for safer streets.',
			reader_summary: null,
			key_takeaways: [],
			body_markdown:
				'# Ghost Bikes\n\nCommunities install white bicycles at crash sites or intersections co-organized with families.',
			category_name: 'Safety & Support',
			subcategory_name: 'Memorials',
			import_source_path: null,
			created_by_user_id: 'author-1',
			updated_by_user_id: null
		},
		{
			id: 'art-3',
			slug: 'event-marketing-guide',
			title: 'Event Marketing Guide',
			summary:
				'Step-by-step guide to promoting community rides, safety clinics, or advocacy events.',
			reader_summary: null,
			key_takeaways: [],
			body_markdown:
				'# Event Marketing Guide\n\nUse an email template or flyer checklist to promote your ride.',
			category_name: 'Organizing',
			subcategory_name: 'Events',
			import_source_path: null,
			created_by_user_id: 'author-1',
			updated_by_user_id: null
		},
		{
			id: 'art-4',
			slug: 'portland-bike-bus',
			title: 'Portland Bike Bus',
			summary: 'Neighborhood school ride in Portland, OR.',
			reader_summary: null,
			key_takeaways: [],
			body_markdown: '# Portland Bike Bus\n\nFamilies ride together to school in Portland, OR.',
			category_name: 'Community',
			subcategory_name: 'Youth',
			import_source_path: null,
			created_by_user_id: 'author-1',
			updated_by_user_id: null
		}
	];

	/** @type {Map<string, any>} */
	const articleUpdates = new Map();
	/** @type {any[]} */
	const safetyReportUpdates = [];
	let syncedChunkArticles = 0;

	const supabase = {
		from(table) {
			if (table === 'learn_articles') {
				return {
					select(columns) {
						if (columns.includes('body_markdown')) {
							return {
								order() {
									return {
										async range(from) {
											return {
												data: from === 0 ? seededRows : [],
												error: null
											};
										}
									};
								}
							};
						}
						return {
							eq(col, val) {
								return {
									async maybeSingle() {
										if (col === 'slug' && val === 'safer-cycling-better-messages') {
											return {
												data: {
													id: 'report-db-id',
													created_by_user_id: 'author-1'
												},
												error: null
											};
										}
										return { data: null, error: null };
									}
								};
							},
							not() {
								return {
									limit() {
										return {
											async maybeSingle() {
												return { data: { created_by_user_id: 'author-1' }, error: null };
											}
										};
									}
								};
							}
						};
					},
					update(payload) {
						return {
							async eq(col, val) {
								if (val === 'report-db-id' || val === 'safer-cycling-better-messages') {
									safetyReportUpdates.push(payload);
								} else if (col === 'id') {
									articleUpdates.set(val, payload);
								}
								return { error: null };
							}
						};
					}
				};
			}
			if (table === 'learn_article_chunks') {
				return {
					delete() {
						return {
							async eq() {
								return { error: null };
							}
						};
					},
					async insert() {
						syncedChunkArticles += 1;
						return { error: null };
					}
				};
			}
			if (table === 'learn_categories' || table === 'learn_subcategories') {
				return {
					upsert() {
						return Promise.resolve({ error: null });
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	const silentLogger = { log() {}, warn() {} };
	const result = await runLearnSearchIndexBackfill({
		supabase,
		indexOnly: false,
		pageSize: 10,
		logger: silentLogger
	});

	assert.equal(result.processed, 4);
	assert.ok(result.reportSync?.articleId === 'report-db-id');
	assert.ok(syncedChunkArticles >= 5);

	const sarahsLaw = articleUpdates.get('art-1');
	assert.equal(sarahsLaw.content_type, 'policy');
	assert.equal(sarahsLaw.geo_state, null);
	assert.equal(sarahsLaw.reader_summary, 'Curated Sarah summary');
	assert.deepEqual(sarahsLaw.key_takeaways, ['Require 3 feet or full lane change']);

	const ghostBikes = articleUpdates.get('art-2');
	assert.equal(ghostBikes.content_type, 'safety');
	assert.equal(ghostBikes.geo_state, null);

	const eventMarketing = articleUpdates.get('art-3');
	assert.equal(eventMarketing.content_type, 'guide');
	assert.equal(eventMarketing.geo_state, null);

	const portland = articleUpdates.get('art-4');
	assert.equal(portland.geo_state, 'OR');
	assert.equal(portland.geo_city, 'Portland');
	assert.equal(portland.geo_scope, 'city');

	assert.equal(safetyReportUpdates.length, 1);
	assert.equal(safetyReportUpdates[0].geo_state, null);
	assert.equal(safetyReportUpdates[0].geo_scope, 'global');
	assert.equal(safetyReportUpdates[0].content_type, 'safety');
});

test('inferLearnArticleSearchSignals ignores title-cased and lowercase statistical labels like "Odds Ratio, OR, was reported" while keeping real City, ST matches', () => {
	for (const prose of [
		'Odds Ratio, OR, was reported across all crash severity models.',
		'An Adjusted Odds Ratio, OR, was reported for protected bike lanes.',
		'The Odds Ratio, OR, was 1.4 in the multivariable regression.',
		'Odds ratio, OR, was reported alongside Relative Risk, RR.',
		'Standard Deviation, SD, was reported with Mean Difference, MD, across cohorts.'
	]) {
		const signals = inferLearnArticleSearchSignals({
			title: 'Cycling Safety Statistical Review',
			summary: prose,
			bodyMarkdown: `# Statistical Review\n\n${prose}`
		});
		assert.equal(signals.geo_state, null, `Expected null geo_state for: ${prose}`);
		assert.equal(signals.geo_city, null, `Expected null geo_city for: ${prose}`);
		assert.equal(signals.geo_scope, 'global', `Expected global geo_scope for: ${prose}`);
	}

	// Real City, ST (including with 5-digit ZIP) after statistical labels still resolves cleanly
	const mixedSignals = inferLearnArticleSearchSignals({
		title: 'Commuter Passing Distance Study',
		summary:
			'Odds Ratio (adjusted), OR, was 1.4 in a field study near 1120 SW 5th Ave, Portland, OR 97204.',
		bodyMarkdown: '# Study\n\nOdds Ratio, OR, was reported in Portland, OR 97204.'
	});
	assert.equal(mixedSignals.geo_scope, 'city');
	assert.equal(mixedSignals.geo_city, 'Portland');
	assert.equal(mixedSignals.geo_state, 'OR');
});

test('inferLearnArticleSearchSignals requires state-scope evidence and rejects general resources citing Washington Street or Missouri Livable Streets Advocacy Manual while preserving mixed-context Portland metadata', () => {
	const powerOfStories = inferLearnArticleSearchSignals({
		title: 'The Power of Stories',
		summary: 'Using the Power of Local Stories to Spark Meaningful Change',
		bodyMarkdown: [
			'# Introduction',
			'This guide provides practical strategies for using local stories in our city.',
			'# 4. Engage Traditional Media to Spread the Message',
			'- **Press release template:** "Family Demands Answers After Preventable Cycling Death on Washington Street" rather than "Cyclist Dies in Accident."'
		].join('\n'),
		categoryName: 'Outreach'
	});
	assert.equal(powerOfStories.geo_state, null);
	assert.equal(powerOfStories.geo_city, null);
	assert.equal(powerOfStories.geo_scope, 'metro');

	const completeStreetsHub = inferLearnArticleSearchSignals({
		title: 'Complete Streets Hub',
		summary:
			'Complete Streets policies ensure roadways are designed for everyone in your neighborhood.',
		bodyMarkdown: [
			"# Resident's Guide to Safer, Accessible Neighborhoods",
			'Assess your town or city using the audit template.',
			'# Guides & Tools',
			'> Check out the [Missouri Livable Streets Advocacy Manual](https://www.mocompletestreets.com/wp-content/uploads/2021/01/fa762-website-ready-advocacy-manual-3_4.pdf) for even more resources.',
			'# Resources',
			'- [Missouri Complete Streets](https://www.mocompletestreets.com/)'
		].join('\n'),
		categoryName: 'Policies'
	});
	assert.equal(completeStreetsHub.geo_state, null);
	assert.equal(completeStreetsHub.geo_city, null);
	assert.equal(completeStreetsHub.geo_scope, 'metro');

	const unlinkedManualInGeneralGuide = inferLearnArticleSearchSignals({
		title: 'Livable Streets Policy Guide',
		summary: 'How to pass a Complete Streets ordinance in your community.',
		bodyMarkdown:
			'# Guide\n\nCheck out the Missouri Livable Streets Advocacy Manual for sample worksheets for your city.',
		categoryName: 'Policies'
	});
	assert.equal(unlinkedManualInGeneralGuide.geo_state, null);
	assert.equal(unlinkedManualInGeneralGuide.geo_city, null);

	const mixedPortlandWithStreetAndManual = inferLearnArticleSearchSignals({
		title: 'Portland Protected Intersection Study',
		summary: 'Odds Ratio, OR, was 0.64 after curb reconstruction.',
		bodyMarkdown:
			'# Field Study\n\nCounts at SE Washington Street in Portland, OR 97204 cited methods from the [Missouri Livable Streets Advocacy Manual](https://www.mocompletestreets.com/manual.pdf).',
		categoryName: 'Education'
	});
	assert.equal(mixedPortlandWithStreetAndManual.geo_scope, 'city');
	assert.equal(mixedPortlandWithStreetAndManual.geo_city, 'Portland');
	assert.equal(mixedPortlandWithStreetAndManual.geo_state, 'OR');
});
