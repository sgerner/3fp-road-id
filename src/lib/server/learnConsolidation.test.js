import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractMarkdownHeadings } from '#lib/learn/markdown.js';
import {
	filterDistinctLearnTakeaways,
	generateLearnReadingAid,
	groupCategoryLearnArticles,
	selectTopLevelLearnHeadings
} from '#lib/learn/readingAid.js';
import {
	buildLearnArticleView,
	normalizeLearnPayload,
	parseLearnAssetIdList,
	syncLearnArticleAssets
} from '#lib/server/learnCatalog.js';

function readWikiMarkdown(relativePath) {
	const fullPath = path.resolve(process.cwd(), 'docs/3ftwiki', relativePath);
	const raw = fs.readFileSync(fullPath, 'utf8');
	if (!raw.startsWith('---')) return { summary: '', bodyMarkdown: raw };
	const parts = raw.split(/^---\s*$/m);
	if (parts.length < 3) return { summary: '', bodyMarkdown: raw };
	let summary = '';
	for (const line of parts[1].split(/\r?\n/)) {
		const idx = line.indexOf(':');
		if (idx > 0 && line.slice(0, idx).trim() === 'description') {
			summary = line.slice(idx + 1).trim();
		}
	}
	return {
		summary,
		bodyMarkdown: parts.slice(2).join('---\n').trim()
	};
}

test('filterDistinctLearnTakeaways suppresses bullet-copied and summary-copied takeaways without mutating inputs', () => {
	const orientation = readWikiMarkdown('community/volunteer-orientation.md');
	const events = readWikiMarkdown('community/neighborhood-events.md');

	const orientationAid = generateLearnReadingAid({
		title: 'Volunteer Orientation',
		summary: orientation.summary,
		markdown: orientation.bodyMarkdown
	});
	const originalTakeaways = [...orientationAid.keyTakeaways];
	assert.ok(originalTakeaways.length > 0, 'Expected legacy reading aid to copy body bullets');

	const filteredOrientation = filterDistinctLearnTakeaways({
		keyTakeaways: orientationAid.keyTakeaways,
		summary: orientation.summary,
		markdown: orientation.bodyMarkdown
	});
	assert.deepEqual(filteredOrientation, []);
	assert.deepEqual(orientationAid.keyTakeaways, originalTakeaways);

	const eventsAid = generateLearnReadingAid({
		title: 'Neighborhood Events',
		summary: events.summary,
		markdown: events.bodyMarkdown
	});
	assert.deepEqual(
		filterDistinctLearnTakeaways({
			keyTakeaways: eventsAid.keyTakeaways,
			summary: events.summary,
			markdown: events.bodyMarkdown
		}),
		[]
	);

	const summaryEcho = filterDistinctLearnTakeaways({
		keyTakeaways: [
			'Organizers should assign a sweep rider and confirm route hazards before rollout.',
			'Confirm waivers and emergency contacts before rolling out',
			'Pair first-time marshals with an experienced intersection lead for the first two rides.'
		],
		summary: 'Organizers should assign a sweep rider and confirm route hazards before rollout.',
		markdown: '## Checklist\n\n- Confirm waivers and emergency contacts before rolling out\n'
	});
	assert.deepEqual(summaryEcho, [
		'Pair first-time marshals with an experienced intersection lead for the first two rides.'
	]);
});

test('selectTopLevelLearnHeadings keeps only shallowest heading depth and caps initial outline at 10 sections', () => {
	const orientation = readWikiMarkdown('community/volunteer-orientation.md');
	const orientationHeadings = extractMarkdownHeadings(orientation.bodyMarkdown);
	assert.ok(orientationHeadings.length > 30, 'Expected volunteer-orientation to have >30 headings');

	const outline = selectTopLevelLearnHeadings(orientationHeadings, { initialLimit: 10 });
	assert.equal(outline.topDepth, 1);
	assert.ok(outline.allHeadings.every((heading) => heading.depth === 1));
	assert.equal(outline.initialHeadings.length, 10);
	assert.equal(outline.hasOverflow, true);
	assert.equal(
		outline.initialHeadings.length + outline.hiddenHeadings.length,
		outline.allHeadings.length
	);

	const h2GuideHeadings = extractMarkdownHeadings(
		'## Route Prep\n\n### Turning Cue\n\n## Sweep Protocol\n\n### Regrouping\n'
	);
	const h2Outline = selectTopLevelLearnHeadings(h2GuideHeadings);
	assert.equal(h2Outline.topDepth, 2);
	assert.deepEqual(
		h2Outline.allHeadings.map((heading) => heading.text),
		['Route Prep', 'Sweep Protocol']
	);
	assert.equal(h2Outline.hasOverflow, false);
});

test('groupCategoryLearnArticles places legacy unmatched subcategory guides into visible Other guides fallback', () => {
	const subcategories = [
		{ slug: 'advocacy', name: 'Advocacy', category_slug: 'policies' },
		{ slug: 'elections', name: 'Elections', category_slug: 'policies' }
	];
	const articles = [
		{ id: '1', title: 'General Policy Guide', subcategory_slug: null },
		{ id: '2', title: 'Council Testimony', subcategory_slug: 'advocacy' },
		{ id: '3', title: 'Legacy Zoning Memo', subcategory_slug: 'legacy-unmatched-sub' }
	];

	const groups = groupCategoryLearnArticles(articles, subcategories, { canEdit: false });
	assert.deepEqual(
		groups.map((group) => ({
			id: group.id,
			label: group.label,
			isFallback: group.isFallback,
			count: group.articles.length
		})),
		[
			{ id: 'uncategorized', label: 'General', isFallback: false, count: 1 },
			{ id: 'advocacy', label: 'Advocacy', isFallback: false, count: 1 },
			{ id: 'elections', label: 'Elections', isFallback: false, count: 0 },
			{ id: 'other-guides', label: 'Other guides', isFallback: true, count: 1 }
		]
	);
	assert.equal(groups[0].showHeader, true);
	assert.equal(groups[3].articles[0].title, 'Legacy Zoning Memo');

	const generalOnlyGroups = groupCategoryLearnArticles(
		[{ id: '10', title: 'Welcome to 3 Feet Please', subcategory_slug: null }],
		[],
		{ canEdit: true }
	);
	assert.equal(generalOnlyGroups.length, 1);
	assert.equal(generalOnlyGroups[0].id, 'uncategorized');
	assert.equal(generalOnlyGroups[0].showHeader, false);

	const emptyZeroSubGroups = groupCategoryLearnArticles([], [], { canEdit: true });
	assert.deepEqual(emptyZeroSubGroups, []);
});

test('buildLearnArticleView skips unused HTML renders and filters duplicate takeaways dynamically', async () => {
	const storedTakeaways = ['Bring spare tubes and lights'];
	const articleInput = {
		id: '11111111-1111-4111-8111-111111111111',
		title: 'Night Ride Checklist',
		slug: 'night-ride-checklist',
		summary: 'Prepare riders for low-visibility evening group rides.',
		body_markdown: '## Gear\n\n- Bring spare tubes and lights\n- Check tire pressure\n',
		key_takeaways: storedTakeaways,
		created_by_user_id: 'user-1',
		updated_by_user_id: 'user-1'
	};

	const view = await buildLearnArticleView(articleInput, {
		revisions: [
			{
				id: 'rev-1',
				revision_number: 1,
				body_markdown: '## Old Gear\n\nOld text',
				created_by_user_id: 'user-1'
			}
		],
		comments: [
			{
				id: 'comment-1',
				body_markdown: 'Helpful **checklist**!',
				author_user_id: 'user-1'
			}
		],
		assets: []
	});

	assert.match(view.bodyHtml, /<h2 id="gear">Gear<\/h2>/);
	assert.equal('introHtml' in view, false);
	assert.equal('sections' in view, false);
	assert.equal('hasStructuredSections' in view, false);
	assert.equal('bodyHtml' in view.revisions[0], false);
	assert.match(view.comments[0].bodyHtml, /<strong>checklist<\/strong>/);
	assert.deepEqual(view.keyTakeaways, []);
	assert.deepEqual(articleInput.key_takeaways, ['Bring spare tubes and lights']);
});

test('normalizeLearnPayload validates category and subcategory pairs and resolves subcategory_name', () => {
	const categories = [
		{ slug: 'policies', name: 'Policies' },
		{ slug: 'community', name: 'Community' }
	];
	const subcategories = [
		{ slug: 'advocacy', name: 'Advocacy', category_slug: 'policies' },
		{ slug: 'events', name: 'Events', category_slug: 'community' }
	];

	const validForm = new FormData();
	validForm.set('title', 'Council Hearing Guide');
	validForm.set('summary', 'How to prepare concise public comments.');
	validForm.set('bodyMarkdown', '## Speaking Tips\n\nState your district and support position.');
	validForm.set('categoryName', 'policies');
	validForm.set('subcategorySlug', 'advocacy');

	const normalized = normalizeLearnPayload(validForm, { categories, subcategories });
	assert.equal(normalized.category_slug, 'policies');
	assert.equal(normalized.category_name, 'Policies');
	assert.equal(normalized.subcategory_slug, 'advocacy');
	assert.equal(normalized.subcategory_name, 'Advocacy');

	const mismatchedForm = new FormData();
	mismatchedForm.set('title', 'Council Hearing Guide');
	mismatchedForm.set('bodyMarkdown', '## Speaking Tips\n\nState your district.');
	mismatchedForm.set('categoryName', 'Policies');
	mismatchedForm.set('subcategorySlug', 'events');

	assert.throws(
		() => normalizeLearnPayload(mismatchedForm, { categories, subcategories }),
		/** @param {any} err */ (err) => {
			assert.equal(err?.status, 400);
			assert.match(err?.body?.message || '', /Selected subcategory does not belong/);
			return true;
		}
	);
});

test('syncLearnArticleAssets links uploaded and inline media to saved articles with accurate usage kinds', async () => {
	const pdfId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
	const imgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
	const coverId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
	const articleId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

	assert.deepEqual(parseLearnAssetIdList(JSON.stringify([pdfId, 'not-a-uuid', pdfId])), [pdfId]);

	const assetRecords = [
		{
			id: pdfId,
			public_url: 'https://cdn.example.org/storage/v1/object/public/learn-media/waiver.pdf',
			mime_type: 'application/pdf',
			article_id: null,
			uploaded_by_user_id: 'author-1'
		},
		{
			id: imgId,
			public_url: 'https://cdn.example.org/storage/v1/object/public/learn-media/diagram.png',
			mime_type: 'image/png',
			article_id: null,
			uploaded_by_user_id: 'author-1'
		},
		{
			id: coverId,
			public_url: 'https://cdn.example.org/storage/v1/object/public/learn-media/cover.jpg',
			mime_type: 'image/jpeg',
			article_id: null,
			uploaded_by_user_id: 'author-1'
		}
	];

	const updatedAssets = [];
	const upsertedLinks = [];

	const fakeSupabase = {
		from(table) {
			if (table === 'learn_assets') {
				return {
					select() {
						return {
							async in(column, values) {
								const set = new Set(values);
								return {
									data: assetRecords.filter((asset) => set.has(asset[column])),
									error: null
								};
							}
						};
					},
					update(patch) {
						return {
							async eq(_col, id) {
								updatedAssets.push({ id, patch });
								return { error: null };
							}
						};
					}
				};
			}
			if (table === 'learn_article_asset_links') {
				return {
					async upsert(payload, options) {
						upsertedLinks.push({ payload, options });
						return { error: null };
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	await syncLearnArticleAssets(fakeSupabase, {
		articleId,
		assetIds: JSON.stringify([pdfId, coverId]),
		bodyMarkdown:
			'![Diagram](https://cdn.example.org/storage/v1/object/public/learn-media/diagram.png)',
		coverImageUrl: 'https://cdn.example.org/storage/v1/object/public/learn-media/cover.jpg',
		user: { id: 'author-1' }
	});

	assert.deepEqual(
		updatedAssets.map((entry) => entry.id),
		[pdfId, coverId, imgId]
	);
	assert.deepEqual(
		upsertedLinks.map((entry) => ({
			asset_id: entry.payload.asset_id,
			usage_kind: entry.payload.usage_kind
		})),
		[
			{ asset_id: pdfId, usage_kind: 'attachment' },
			{ asset_id: coverId, usage_kind: 'cover' },
			{ asset_id: imgId, usage_kind: 'embedded' }
		]
	);
});
