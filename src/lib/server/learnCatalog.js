import { safeTrim } from '#lib/server/text.js';
import { error, fail, redirect } from '@sveltejs/kit';
import safetyReport from '../content/safetyReport.json' with { type: 'json' };
import { sanitizeAltText } from '#lib/learn/altText.js';
import { extractMarkdownHeadings, renderLearnMarkdown } from '#lib/learn/markdown.js';
import { resolveLearnAssetArchiveUrl, rewriteLearnWikiArchiveUrl } from '#lib/learn/wikiArchive.js';
import {
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED,
	THREE_FEET_LAW_STATUS_LABELS
} from '#lib/microsites/laws.js';
import {
	BIKE_MAP_ERRORS_FALLBACK_ID,
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFETY_REPORT_FALLBACK_ID,
	buildLearnCardExcerpt,
	estimateReadMinutes,
	filterDistinctLearnTakeaways,
	generateLearnReadingAid,
	isGenericLearnPlaceholder,
	isStaticLearnCatalogFallbackId,
	stripWikiDirectives
} from '#lib/learn/readingAid.js';
import { canManageLearnAsset, isLearnAdminUser } from '#lib/server/learnAiCore.js';
import {
	buildLearnArticleChunks,
	inferLearnArticleSearchSignals,
	syncLearnArticleChunks
} from '#lib/server/learnDiscovery.js';
import {
	isLearnMediaBucketAvailable,
	sanitizeLearnCoverImageUrl
} from '#lib/server/learnMediaStorage.js';

const LEARN_EDITOR_MODES = ['wysiwyg', 'markdown'];
export const SAFETY_REPORT_SLUG = 'safer-cycling-better-messages';
export const SAFETY_REPORT_SOURCE_PATH = 'src/lib/content/safetyReport.json';
export const SAFETY_REPORT_CATEGORY_SLUG = 'education';
export const SAFETY_REPORT_CATEGORY_NAME = 'Education';

export const SAFE_PASSING_LAWS_SLUG = 'safe-passing-laws';
export const SAFE_PASSING_LAWS_SOURCE_PATH = 'src/lib/microsites/laws.js';
export const SAFE_PASSING_LAWS_CATEGORY_SLUG = 'education';
export const SAFE_PASSING_LAWS_CATEGORY_NAME = 'Education';

export const BIKE_MAP_ERRORS_SLUG = 'bike-map-errors';
export const BIKE_MAP_ERRORS_SOURCE_PATH = 'src/routes/learn/bike-map-errors/+page.svelte';
export const BIKE_MAP_ERRORS_CATEGORY_SLUG = 'education';
export const BIKE_MAP_ERRORS_CATEGORY_NAME = 'Education';

export {
	BIKE_MAP_ERRORS_FALLBACK_ID,
	SAFE_PASSING_LAWS_FALLBACK_ID,
	SAFETY_REPORT_FALLBACK_ID,
	isStaticLearnCatalogFallbackId
};

/**
 * Returns true when an article feedback event targets a synthetic static Learn catalog
 * fallback UUID (such as Safer Cycling, Better Messages or State Safe-Passing Laws)
 * and must not be inserted into learn_article_feedback_events.
 * @param {unknown} articleId
 */
export function shouldSkipArticleFeedbackInsert(articleId) {
	const trimmed = safeTrim(articleId);
	return !trimmed || isStaticLearnCatalogFallbackId(trimmed);
}

/**
 * @param {any} article
 * @param {string} expectedSlug
 * @param {string} expectedSourcePath
 */
function matchesStaticCatalogArticle(article, expectedSlug, expectedSourcePath) {
	if (!article || typeof article !== 'object') return false;
	if (safeTrim(article.slug).toLowerCase() === expectedSlug) return true;
	return safeTrim(article.import_source_path) === expectedSourcePath;
}

export function isSafetyReportCatalogArticle(article) {
	return matchesStaticCatalogArticle(article, SAFETY_REPORT_SLUG, SAFETY_REPORT_SOURCE_PATH);
}

export function isSafePassingLawsCatalogArticle(article) {
	return matchesStaticCatalogArticle(
		article,
		SAFE_PASSING_LAWS_SLUG,
		SAFE_PASSING_LAWS_SOURCE_PATH
	);
}

export function isBikeMapErrorsCatalogArticle(article) {
	return matchesStaticCatalogArticle(article, BIKE_MAP_ERRORS_SLUG, BIKE_MAP_ERRORS_SOURCE_PATH);
}

export function isProtectedLearnCatalogSlug(slug) {
	const clean = safeTrim(slug).toLowerCase();
	return (
		clean === SAFETY_REPORT_SLUG ||
		clean === SAFE_PASSING_LAWS_SLUG ||
		clean === BIKE_MAP_ERRORS_SLUG
	);
}

export function isProtectedLearnCatalogArticle(article) {
	return (
		isSafetyReportCatalogArticle(article) ||
		isSafePassingLawsCatalogArticle(article) ||
		isBikeMapErrorsCatalogArticle(article)
	);
}

export function slugifyLearn(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function normalizeLearnCategory(categoryName) {
	const label = safeTrim(categoryName) || 'General';
	return {
		name: label,
		slug: slugifyLearn(label) || 'general'
	};
}

export function redirectIfProtectedLearnSlug(slug) {
	const clean = safeTrim(slug).toLowerCase();
	if (clean === SAFETY_REPORT_SLUG) {
		throw redirect(303, `/learn/${SAFETY_REPORT_SLUG}`);
	}
	if (clean === SAFE_PASSING_LAWS_SLUG) {
		throw redirect(303, `/learn/${SAFE_PASSING_LAWS_SLUG}`);
	}
	if (clean === BIKE_MAP_ERRORS_SLUG) {
		throw redirect(303, `/learn/${BIKE_MAP_ERRORS_SLUG}`);
	}
}

export function getProtectedArticleErrorMessage(slugOrArticle) {
	const slug =
		typeof slugOrArticle === 'string'
			? safeTrim(slugOrArticle).toLowerCase()
			: isSafePassingLawsCatalogArticle(slugOrArticle)
				? SAFE_PASSING_LAWS_SLUG
				: isBikeMapErrorsCatalogArticle(slugOrArticle)
					? BIKE_MAP_ERRORS_SLUG
					: SAFETY_REPORT_SLUG;
	if (slug === SAFE_PASSING_LAWS_SLUG) {
		return 'State Safe-Passing Laws is managed from its authoritative statutory dataset and cannot be overwritten in the wiki editor.';
	}
	if (slug === BIKE_MAP_ERRORS_SLUG) {
		return 'How to spot and report bike map errors is managed from its dedicated interactive guide route and cannot be overwritten in the wiki editor.';
	}
	return 'Safer Cycling, Better Messages is managed from its authoritative report source and cannot be overwritten in the wiki editor.';
}

/**
 * @param {any} supabase
 * @param {{ articleId?: string | null, existingArticle?: Record<string, any> | null, requestedSlug?: string }} [options]
 */
export async function assertEditableLearnArticle(
	supabase,
	{ articleId = null, existingArticle = null, requestedSlug = '' } = {}
) {
	if (existingArticle && isProtectedLearnCatalogArticle(existingArticle)) {
		throw error(403, getProtectedArticleErrorMessage(existingArticle));
	}
	if (articleId && !existingArticle && supabase) {
		const { data: current } = await supabase
			.from('learn_articles')
			.select('id, slug, import_source_path')
			.eq('id', articleId)
			.maybeSingle();
		if (current && isProtectedLearnCatalogArticle(current)) {
			throw error(403, getProtectedArticleErrorMessage(current));
		}
	}
	if (requestedSlug && isProtectedLearnCatalogSlug(slugifyLearn(requestedSlug))) {
		throw error(403, getProtectedArticleErrorMessage(slugifyLearn(requestedSlug)));
	}
}

/**
 * @param {any} supabase
 * @param {string} source
 * @param {string | null} [excludeId]
 */
export async function ensureUniqueLearnSlug(supabase, source, excludeId = null) {
	const base = slugifyLearn(source) || 'article';
	let attempt = 0;
	let candidate = base;

	while (attempt < 50) {
		if (isProtectedLearnCatalogSlug(candidate)) {
			attempt += 1;
			candidate = `${base}-${attempt + 1}`;
			continue;
		}
		let query = supabase
			.from('learn_articles')
			.select('id', { count: 'exact', head: true })
			.eq('slug', candidate);
		if (excludeId) query = query.neq('id', excludeId);
		const { count, error: queryError } = await query;
		if (queryError) throw queryError;
		if (!count) return candidate;
		attempt += 1;
		candidate = `${base}-${attempt + 1}`;
	}

	return `${base}-${Date.now()}`;
}

/**
 * @param {FormData} formData
 * @param {{ categories?: Array<{ slug?: string, name?: string }> | null, subcategories?: Array<{ slug?: string, name?: string, category_slug?: string }> | null }} [options]
 */
export function normalizeLearnPayload(formData, { categories = null, subcategories = null } = {}) {
	const title = safeTrim(formData.get('title'));
	const summary = safeTrim(formData.get('summary')) || null;
	const bodyMarkdown = safeTrim(formData.get('bodyMarkdown'));
	const requestedSlug = safeTrim(formData.get('slug'));
	const editorMode = safeTrim(formData.get('editorMode')) || 'wysiwyg';
	let category = normalizeLearnCategory(formData.get('categoryName'));
	const subcategorySlug = safeTrim(formData.get('subcategorySlug')) || null;
	let subcategoryName = null;
	const coverImageUrl = safeTrim(formData.get('coverImageUrl')) || null;

	if (!title) {
		throw error(400, 'Title is required.');
	}

	if (!bodyMarkdown) {
		throw error(400, 'Article content is required.');
	}

	if (!LEARN_EDITOR_MODES.includes(editorMode)) {
		throw error(400, 'Invalid editor mode.');
	}

	if (requestedSlug && isProtectedLearnCatalogSlug(slugifyLearn(requestedSlug))) {
		const normalizedRequested = slugifyLearn(requestedSlug);
		throw error(
			403,
			normalizedRequested === SAFE_PASSING_LAWS_SLUG
				? 'The State Safe-Passing Laws slug is reserved for the authoritative statutory directory.'
				: normalizedRequested === BIKE_MAP_ERRORS_SLUG
					? 'The Bike Map Errors guide slug is reserved for the dedicated interactive guide.'
					: 'The Safer Cycling, Better Messages slug is reserved for the authoritative research report.'
		);
	}

	if (Array.isArray(categories) && categories.length > 0) {
		const matchedCategory = categories.find(
			(item) =>
				safeTrim(item?.slug).toLowerCase() === category.slug.toLowerCase() ||
				safeTrim(item?.name).toLowerCase() === category.name.toLowerCase()
		);
		if (matchedCategory?.slug && matchedCategory?.name) {
			category = {
				slug: safeTrim(matchedCategory.slug),
				name: safeTrim(matchedCategory.name)
			};
		}
	}

	if (subcategorySlug && Array.isArray(subcategories)) {
		const matchedSubcategory = subcategories.find(
			(item) => safeTrim(item?.slug) === subcategorySlug
		);
		if (!matchedSubcategory || safeTrim(matchedSubcategory.category_slug) !== category.slug) {
			throw error(400, 'Selected subcategory does not belong to the chosen category.');
		}
		subcategoryName = safeTrim(matchedSubcategory.name) || null;
	}

	return {
		title,
		summary,
		body_markdown: bodyMarkdown,
		slug: requestedSlug,
		editor_mode: editorMode,
		category_slug: category.slug,
		category_name: category.name,
		subcategory_slug: subcategorySlug,
		...(subcategoryName !== null || Array.isArray(subcategories)
			? { subcategory_name: subcategoryName }
			: {}),
		cover_image_url: coverImageUrl
	};
}

export async function enrichLearnArticleCards(supabase, rows = []) {
	const items = Array.isArray(rows) ? rows : [];
	if (!items.length) return [];

	const missingBodyIds = items
		.filter((item) => {
			if (!item?.id) return false;
			const hasSummary = item.summary && !isGenericLearnPlaceholder(item.summary);
			const hasReaderSummary =
				item.reader_summary && !isGenericLearnPlaceholder(item.reader_summary);
			const hasTakeaways = Array.isArray(item.key_takeaways) && item.key_takeaways.length > 0;
			return !hasSummary && !hasReaderSummary && !hasTakeaways && !item.body_markdown;
		})
		.map((item) => item.id);

	const bodyMap = new Map();
	if (supabase && missingBodyIds.length > 0) {
		const { data: bodyRows } = await supabase
			.from('learn_articles')
			.select('id, body_markdown')
			.in('id', missingBodyIds);
		for (const row of bodyRows || []) {
			if (row?.id && row?.body_markdown) {
				bodyMap.set(row.id, row.body_markdown);
			}
		}
	}

	const learnMediaAvailable = await isLearnMediaBucketAvailable({ supabase });

	return items.map((item) => {
		const fallbackBody = item.body_markdown || bodyMap.get(item.id) || '';
		const card_excerpt = buildLearnCardExcerpt({
			...item,
			body_markdown: fallbackBody
		});
		const {
			body_markdown: _bodyMarkdown,
			search_document: _searchDocument,
			article_embedding: _embedding,
			...lightweight
		} = item;
		const rewrittenCover = sanitizeLearnCoverImageUrl(lightweight.cover_image_url, {
			learnMediaAvailable
		});
		return {
			...lightweight,
			cover_image_url: rewrittenCover,
			card_excerpt
		};
	});
}

export function normalizeCategoryOrderItemList(type, value) {
	if (!Array.isArray(value)) return [];
	if (type === 'subcategory') {
		return value
			.map((item) => ({
				id: String(item?.id || '').trim(),
				sort_order: Number.parseInt(String(item?.sort_order), 10)
			}))
			.filter((item) => item.id && Number.isFinite(item.sort_order));
	}
	if (type === 'article') {
		return value
			.map((item) => ({
				id: String(item?.id || '').trim(),
				sort_order: Number.parseInt(String(item?.sort_order), 10),
				subcategory_slug: item?.subcategory_slug ? String(item.subcategory_slug).trim() : null
			}))
			.filter(
				(item) =>
					item.id && !isStaticLearnCatalogFallbackId(item.id) && Number.isFinite(item.sort_order)
			);
	}
	return [];
}

export async function applyCategoryOrderUpdate({ supabase, categorySlug, formData }) {
	const searchActive = String(formData.get('searchActive') || '').trim() === 'true';
	if (searchActive) {
		return fail(400, {
			error: 'Clear the active search filter before reordering category content.'
		});
	}

	const type = formData.get('type');
	const itemsStr = formData.get('items');
	try {
		if (type !== 'subcategory' && type !== 'article') {
			return fail(400, { error: 'Invalid order update type' });
		}

		const parsedItems = JSON.parse(String(itemsStr || '[]'));
		const normalizedItems = normalizeCategoryOrderItemList(type, parsedItems);

		if (type === 'article') {
			const { count, error: countError } = await supabase
				.from('learn_articles')
				.select('id', { count: 'exact', head: true })
				.eq('category_slug', categorySlug)
				.eq('is_published', true);
			if (countError) return fail(500, { error: countError.message });
			if (typeof count === 'number' && normalizedItems.length < count) {
				return fail(400, {
					error: 'Cannot save a partial article order while a filter is active.'
				});
			}
		}

		const { error: updateError } = await supabase.rpc('learn_apply_order_updates', {
			p_type: type,
			p_items: normalizedItems
		});
		if (updateError) return fail(400, { error: updateError.message });
	} catch {
		return fail(400, { error: 'Invalid order data' });
	}
	return { success: true };
}

function buildReportMarkdown(report) {
	const sections = Array.isArray(report?.sections) ? report.sections : [];
	const blocks = [];

	for (const section of sections) {
		const heading = safeTrim(section?.title) || 'Section';
		const takeaways = Array.isArray(section?.takeaways)
			? section.takeaways.map((item) => safeTrim(item)).filter(Boolean)
			: [];
		const plainText = safeTrim(section?.plainText);
		const lines = [`## ${heading}`];
		if (takeaways.length) {
			for (const takeaway of takeaways) {
				lines.push(`- ${takeaway}`);
			}
		}
		if (plainText) {
			lines.push('', plainText);
		}
		blocks.push(lines.join('\n'));
	}

	const quickSteps = Array.isArray(report?.quickGuide?.steps) ? report.quickGuide.steps : [];
	if (quickSteps.length) {
		const stepLines = ['## Quick Campaign Guide'];
		for (const step of quickSteps) {
			const title = safeTrim(step?.title || step?.heading);
			const summary = safeTrim(step?.body || step?.description || step?.summary);
			if (title || summary) {
				stepLines.push(`- ${[title, summary].filter(Boolean).join(': ')}`);
			}
		}
		if (stepLines.length > 1) blocks.push(stepLines.join('\n'));
	}

	return blocks.join('\n\n').trim();
}

function buildReportTimestamp(meta = {}) {
	const rawDate = safeTrim(meta.updatedAt || meta.publishedAt || '2026-11-01');
	if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
		return `${rawDate}T00:00:00.000Z`;
	}
	const parsed = new Date(rawDate);
	return Number.isNaN(parsed.getTime()) ? '2026-11-01T00:00:00.000Z' : parsed.toISOString();
}

/**
 * @param {{
 *   fallbackId: string,
 *   title: string,
 *   slug: string,
 *   summary: string,
 *   readerSummary: string,
 *   bodyMarkdown: string,
 *   keyTakeaways: string[],
 *   categorySlug: string,
 *   categoryName: string,
 *   importSourcePath: string,
 *   coverImageUrl?: string | null,
 *   sortOrder?: number,
 *   geoScope: string,
 *   signalsGeoScope?: string | null,
 *   seedTags?: string[],
 *   maxChunkChars: number,
 *   timestamp: string
 * }} options
 */
function assembleStaticLearnCatalogEntry({
	fallbackId,
	title,
	slug,
	summary,
	readerSummary,
	bodyMarkdown,
	keyTakeaways,
	categorySlug,
	categoryName,
	importSourcePath,
	coverImageUrl = null,
	sortOrder = 0,
	geoScope,
	signalsGeoScope = null,
	seedTags = [],
	maxChunkChars,
	timestamp
}) {
	const combinedSummary = `${summary} ${readerSummary}`;
	const signals = inferLearnArticleSearchSignals({
		title,
		summary: combinedSummary,
		bodyMarkdown,
		categoryName,
		subcategoryName: ''
	});
	signals.content_type = 'safety';
	if (signalsGeoScope) {
		signals.geo_scope = signalsGeoScope;
	}
	signals.tags = Array.from(new Set([...seedTags, ...signals.tags])).slice(0, 16);

	const chunks = buildLearnArticleChunks({
		title,
		summary: combinedSummary,
		bodyMarkdown,
		categoryName,
		signals,
		maxChunkChars
	});

	const record = {
		title,
		slug,
		summary,
		body_markdown: bodyMarkdown,
		editor_mode: 'markdown',
		category_slug: categorySlug,
		category_name: categoryName,
		subcategory_slug: null,
		subcategory_name: null,
		import_source_path: importSourcePath,
		cover_image_url: coverImageUrl,
		is_published: true,
		reader_summary: readerSummary,
		key_takeaways: keyTakeaways,
		tags: signals.tags,
		audience: signals.audience,
		difficulty_level: signals.difficulty_level,
		ride_type: signals.ride_type,
		geo_scope: geoScope,
		geo_city: null,
		geo_state: null,
		content_type: 'safety',
		is_evergreen: true,
		metadata_confidence: 0.95,
		article_embedding: signals.embedding_literal
	};

	const card = {
		id: fallbackId,
		title: record.title,
		slug: record.slug,
		summary: record.summary,
		reader_summary: record.reader_summary,
		key_takeaways: record.key_takeaways,
		card_excerpt: buildLearnCardExcerpt(record),
		category_slug: record.category_slug,
		category_name: record.category_name,
		subcategory_slug: null,
		subcategory_name: null,
		sort_order: sortOrder,
		cover_image_url: record.cover_image_url,
		content_type: 'safety',
		tags: record.tags,
		audience: record.audience,
		difficulty_level: record.difficulty_level,
		ride_type: record.ride_type,
		geo_scope: record.geo_scope,
		geo_city: record.geo_city,
		geo_state: record.geo_state,
		is_evergreen: true,
		metadata_confidence: record.metadata_confidence,
		article_embedding: record.article_embedding,
		import_source_path: importSourcePath,
		is_published: true,
		created_at: timestamp,
		updated_at: timestamp,
		created_by_user_id: null,
		updated_by_user_id: null,
		last_revision_number: 1
	};

	return {
		record,
		card,
		chunks: chunks.map((chunk, idx) => ({
			...chunk,
			id: `${fallbackId}-chunk-${idx}`,
			article_id: fallbackId
		})),
		signals
	};
}

/**
 * @param {any} articles
 * @param {{
 *   categorySlug?: string | null,
 *   targetCategorySlug: string,
 *   matchesArticle: (article: any) => boolean,
 *   buildEntry: () => { card: Record<string, any> },
 *   matchesInsertAfter?: ((article: any) => boolean) | null
 * }} options
 */
function mergeStaticCatalogEntryIntoList(
	articles,
	{ categorySlug = null, targetCategorySlug, matchesArticle, buildEntry, matchesInsertAfter = null }
) {
	const list = Array.isArray(articles) ? [...articles] : [];
	if (categorySlug && safeTrim(categorySlug).toLowerCase() !== targetCategorySlug) {
		return list;
	}
	const existingIndex = list.findIndex((item) => matchesArticle(item));
	const { card } = buildEntry();

	if (existingIndex >= 0) {
		const existing = list[existingIndex];
		const summary = existing.summary || card.summary;
		const reader_summary = existing.reader_summary || card.reader_summary;
		const key_takeaways =
			Array.isArray(existing.key_takeaways) && existing.key_takeaways.length
				? existing.key_takeaways
				: card.key_takeaways;
		list[existingIndex] = {
			...card,
			...existing,
			slug: card.slug,
			content_type: card.content_type,
			geo_scope: card.geo_scope,
			geo_city: card.geo_city,
			geo_state: card.geo_state,
			summary,
			reader_summary,
			key_takeaways,
			card_excerpt: buildLearnCardExcerpt({
				...card,
				...existing,
				summary,
				reader_summary
			})
		};
		return list;
	}

	if (typeof matchesInsertAfter === 'function') {
		const anchorIndex = list.findIndex((item) => matchesInsertAfter(item));
		if (anchorIndex >= 0) {
			list.splice(anchorIndex + 1, 0, card);
			return list;
		}
	}

	return [card, ...list];
}

let cachedCatalogEntry = null;

export function buildSafetyReportCatalogEntry(report = safetyReport) {
	if (report === safetyReport && cachedCatalogEntry) {
		return cachedCatalogEntry;
	}

	const title = safeTrim(report?.meta?.title) || 'Safer Cycling, Better Messages';
	const summary =
		'Targeted research review on road-safety messages, safe passing distance, dooring and turning checks, rider education, visibility, helmets, and campaign evaluation.';
	const bodyMarkdown = buildReportMarkdown(report);
	const executiveTakeaways = Array.isArray(report?.sections?.[0]?.takeaways)
		? report.sections[0].takeaways.map((item) => safeTrim(item)).filter(Boolean)
		: [];
	const readingAid = generateLearnReadingAid({
		title,
		summary,
		markdown: bodyMarkdown
	});
	const keyTakeaways = (
		executiveTakeaways.length ? executiveTakeaways : readingAid.keyTakeaways
	).slice(0, 5);
	const readerSummary =
		'Evidence review translating cycling safety studies into practical actions on safe passing (3 feet / minimum passing distance), dooring and turning conflicts, rider skills, helmets and lights, and campaign evaluation — while keeping safer street design first.';

	const entry = assembleStaticLearnCatalogEntry({
		fallbackId: SAFETY_REPORT_FALLBACK_ID,
		title,
		slug: SAFETY_REPORT_SLUG,
		summary,
		readerSummary,
		bodyMarkdown,
		keyTakeaways,
		categorySlug: SAFETY_REPORT_CATEGORY_SLUG,
		categoryName: SAFETY_REPORT_CATEGORY_NAME,
		importSourcePath: SAFETY_REPORT_SOURCE_PATH,
		coverImageUrl: '/reports/safer-cycling-better-messages/figures/passing.webp',
		sortOrder: 0,
		geoScope: 'global',
		signalsGeoScope: null,
		seedTags: [
			'safety',
			'passing',
			'3-feet',
			'dooring',
			'helmet',
			'visibility',
			'bike-lane',
			'campaigns'
		],
		maxChunkChars: 950,
		timestamp: buildReportTimestamp(report?.meta)
	});

	if (report === safetyReport) {
		cachedCatalogEntry = entry;
	}
	return entry;
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeSafetyReportIntoCatalog(articles = [], { categorySlug = null } = {}) {
	return mergeStaticCatalogEntryIntoList(articles, {
		categorySlug,
		targetCategorySlug: SAFETY_REPORT_CATEGORY_SLUG,
		matchesArticle: isSafetyReportCatalogArticle,
		buildEntry: buildSafetyReportCatalogEntry
	});
}

function buildSafePassingLawsMarkdown(laws = THREE_FEET_LAWS) {
	const blocks = [
		[
			'## Overview',
			`State-by-state 3 feet and safe-passing laws directory covering all 50 US states and the District of Columbia (${laws.length} jurisdictions), reviewed against the ${THREE_FEET_LAWS_LAST_REVIEWED} 3FT Laws reference and official statutory citations.`,
			'Search by state name, 2-letter postal code, passing distance, or statute to verify minimum overtaking clearance rules (3 feet, 4 feet, speed-graduated standards, lane-change requirements, and general safe-distance laws). Always confirm the current statutory text on the linked official legislature or regulatory site; this educational directory is not legal advice.'
		].join('\n\n')
	];

	for (const law of laws) {
		const statusLabel = THREE_FEET_LAW_STATUS_LABELS[law.status] || 'Passing rule';
		const enactedNote = law.passed ? `, ${law.passed}` : '';
		const lines = [
			`## ${law.state} (${law.stateCode})`,
			`${law.state} (${law.stateCode}) — ${law.distance} (${statusLabel}${enactedNote}; ${law.statute}). ${law.summary} Safe-passing laws source: ${law.sourceUrl}`
		];
		blocks.push(lines.join('\n'));
	}

	return blocks.join('\n\n').trim();
}

let cachedSafePassingLawsEntry = null;

export function buildSafePassingLawsCatalogEntry(laws = THREE_FEET_LAWS) {
	if (laws === THREE_FEET_LAWS && cachedSafePassingLawsEntry) {
		return cachedSafePassingLawsEntry;
	}

	const title = 'State Safe-Passing Laws';
	const summary =
		'Interactive directory of bicycle safe-passing laws across all 50 US states and the District of Columbia, with passing distances, plain-language rules, postal-code lookup, and verified statutory links.';
	const readerSummary =
		'Compare minimum bicycle passing distances by state — including 3-foot, 4-foot, lane-change, speed-graduated, and general safe-distance rules — with direct links to each jurisdiction’s traffic statute or code.';
	const bodyMarkdown = buildSafePassingLawsMarkdown(laws);
	const ruleCount = laws.filter((law) => law.status !== 'no-specific-law').length;
	const noSpecificCount = laws.filter((law) => law.status === 'no-specific-law').length;
	const keyTakeaways = [
		`${ruleCount} of ${laws.length} US jurisdictions establish a specific, higher, or flexible bicycle passing-clearance rule.`,
		`${noSpecificCount} states rely on general safe-distance overtaking laws without a fixed statewide footage minimum.`,
		'Higher and graduated standards include 4-foot rules (MA, NJ, PA, VT), speed-scaled buffers (NH, SD), and lane-change mandates (CA, DE, GA, IL, KY, NJ, NV, OK, VA, WA).',
		'Always verify current legislative text via the linked official code before relying on a summary for advocacy, enforcement, or legal decisions.'
	];

	const entry = assembleStaticLearnCatalogEntry({
		fallbackId: SAFE_PASSING_LAWS_FALLBACK_ID,
		title,
		slug: SAFE_PASSING_LAWS_SLUG,
		summary,
		readerSummary,
		bodyMarkdown,
		keyTakeaways,
		categorySlug: SAFE_PASSING_LAWS_CATEGORY_SLUG,
		categoryName: SAFE_PASSING_LAWS_CATEGORY_NAME,
		importSourcePath: SAFE_PASSING_LAWS_SOURCE_PATH,
		coverImageUrl: null,
		sortOrder: 1,
		geoScope: 'national',
		signalsGeoScope: 'national',
		seedTags: [
			'safety',
			'passing',
			'passing-laws',
			'safe-passing',
			'3-feet',
			'4-feet',
			'state-laws',
			'statutes',
			'advocacy',
			'policy'
		],
		maxChunkChars: 1600,
		timestamp: '2026-11-01T00:00:00.000Z'
	});

	if (laws === THREE_FEET_LAWS) {
		cachedSafePassingLawsEntry = entry;
	}
	return entry;
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeSafePassingLawsIntoCatalog(articles = [], { categorySlug = null } = {}) {
	return mergeStaticCatalogEntryIntoList(articles, {
		categorySlug,
		targetCategorySlug: SAFE_PASSING_LAWS_CATEGORY_SLUG,
		matchesArticle: isSafePassingLawsCatalogArticle,
		buildEntry: buildSafePassingLawsCatalogEntry,
		matchesInsertAfter: isSafetyReportCatalogArticle
	});
}

function buildBikeMapErrorsMarkdown() {
	return [
		[
			'## Spot the change',
			'First check the map key. A line can mark a suggested route even where riders share a lane with drivers. If the key promises a bike lane, compare one direction at a time.',
			'- Missing lane: the map stops at Pine while the painted lane continues to Elm. Ask the map publisher to extend the line one block.',
			'- Wrong lane type: the map shows a barrier past Pine, but on the street only paint separates riders from traffic. Ask the publisher to change the lane type between Pine and Elm.',
			'- Temporary closure: the lane continues past Pine, but construction blocks the next block. Check the road agency detour notice, report a temporary closure with posted dates, and keep the permanent lane on the map.',
			'Before you report, get clear of traffic. Wait until you are stopped somewhere safe to use your phone, and check local closures and NHTSA bicycle route planning advice before your next ride.'
		].join('\n\n'),
		[
			'## Where to report',
			'Send the report to whoever controls the problem. A map editor can redraw a line, but only the crew responsible for the street can clear broken glass.',
			'- Missing path or wrong lane type: use the map publisher feedback tool. On OpenStreetMap, place a public note at the change and describe what you saw without personal details.',
			'- Wrong road or one-way restriction: on desktop Google Maps, open Menu -> Edit the map -> Add or fix a road where available and select the affected stretch.',
			'- Bad turn on a club ride: send the organizer the route link and turn number so they can check the cue sheet and update the shared route before the next ride.',
			'- Debris, damage or blocked lane: contact the road or trail manager, local public works, or 311 for nonemergency city repairs.'
		].join('\n\n'),
		[
			'## Find city contacts',
			'Search by city or state for local street repair and public works contacts. Include the nearest address, direction of travel and repair needed. Save your request number.',
			'## Write a report',
			'Include where (drop a pin, name both cross streets and your direction), when (date observed and whether it is temporary or uncertain), and what changed (describe markings, signs or barriers and what the map shows instead).',
			'Use the copyable report template: "On [date], traveling [direction] on [street] from [cross street] to [cross street] in [city], I saw [markings, signs or barrier]. [Map name and link] shows [difference]. Please [specific correction]." Save the report link so you can follow up later.'
		].join('\n\n'),
		[
			'## When only the club map is wrong',
			'Compare the club route with the original map. Send both links to the organizer if only the club copy has a gap. Zuch Huang demonstrated how an import can lose features. In Philadelphia’s Bike Network, four adjoining pieces of 13th Street share just two street segment IDs (440295 and 440234). Keeping only one row per segment ID drops the shared and separated sections while leaving only painted pieces.',
			'Keep each feature object ID within the export, compare feature counts before and after import, trace a familiar route to check every change in lane type, and log each discrepancy with a pin, date, and person responsible.'
		].join('\n\n')
	].join('\n\n');
}

let cachedBikeMapErrorsEntry = null;

export function buildBikeMapErrorsCatalogEntry() {
	if (cachedBikeMapErrorsEntry) {
		return cachedBikeMapErrorsEntry;
	}

	const title = 'How to spot and report bike map errors';
	const summary =
		'Check missing bike lanes, paths and wrong directions. Compare the map with the street, find who can fix it and copy a report.';
	const readerSummary =
		'Practical guide to spotting missing bike lanes, wrong lane types, and temporary closures, routing fixes to OpenStreetMap, Google Maps, road agencies (311), or club ride organizers, and finding city contacts and reporting gaps in club maps.';
	const bodyMarkdown = buildBikeMapErrorsMarkdown();
	const keyTakeaways = [
		'Compare the map key against the street one direction at a time to distinguish missing lanes, wrong lane types, and temporary construction closures.',
		'Send each fix to the right owner: OpenStreetMap notes or Google Maps road edits for map data, ride organizers for club cue sheets, and local public works or 311 for debris and blocked lanes.',
		'Write actionable reports with both cross streets, travel direction, observation date, physical markings or barriers, and the exact correction needed.',
		'Preserve per-feature object IDs when importing city bike network datasets (such as Philadelphia’s 13th Street segments) so deduplication does not create gaps.'
	];

	const entry = assembleStaticLearnCatalogEntry({
		fallbackId: BIKE_MAP_ERRORS_FALLBACK_ID,
		title,
		slug: BIKE_MAP_ERRORS_SLUG,
		summary,
		readerSummary,
		bodyMarkdown,
		keyTakeaways,
		categorySlug: BIKE_MAP_ERRORS_CATEGORY_SLUG,
		categoryName: BIKE_MAP_ERRORS_CATEGORY_NAME,
		importSourcePath: BIKE_MAP_ERRORS_SOURCE_PATH,
		coverImageUrl: null,
		sortOrder: 2,
		geoScope: 'global',
		signalsGeoScope: null,
		seedTags: [
			'safety',
			'bike-map',
			'bike-lane',
			'infrastructure',
			'openstreetmap',
			'google-maps',
			'navigation',
			'club-maps',
			'reporting',
			'advocacy'
		],
		maxChunkChars: 950,
		timestamp: '2026-12-21T12:00:00.000Z'
	});

	cachedBikeMapErrorsEntry = entry;
	return entry;
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeBikeMapErrorsIntoCatalog(articles = [], { categorySlug = null } = {}) {
	return mergeStaticCatalogEntryIntoList(articles, {
		categorySlug,
		targetCategorySlug: BIKE_MAP_ERRORS_CATEGORY_SLUG,
		matchesArticle: isBikeMapErrorsCatalogArticle,
		buildEntry: buildBikeMapErrorsCatalogEntry,
		matchesInsertAfter: isSafePassingLawsCatalogArticle
	});
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeStaticLearnCatalogEntries(articles = [], options = {}) {
	const withReport = mergeSafetyReportIntoCatalog(articles, options);
	const withLaws = mergeSafePassingLawsIntoCatalog(withReport, options);
	return mergeBikeMapErrorsIntoCatalog(withLaws, options);
}

/**
 * Resolves a static Learn catalog entry by fallback ID or protected slug.
 *
 * @param {{ id?: string | null, slug?: string | null }} [lookup]
 */
export function resolveStaticLearnCatalogEntryBySlugOrId({ id = '', slug = '' } = {}) {
	const cleanId = safeTrim(id);
	const cleanSlug = safeTrim(slug).toLowerCase();
	if (cleanId === SAFE_PASSING_LAWS_FALLBACK_ID || cleanSlug === SAFE_PASSING_LAWS_SLUG) {
		return buildSafePassingLawsCatalogEntry();
	}
	if (cleanId === BIKE_MAP_ERRORS_FALLBACK_ID || cleanSlug === BIKE_MAP_ERRORS_SLUG) {
		return buildBikeMapErrorsCatalogEntry();
	}
	if (cleanId === SAFETY_REPORT_FALLBACK_ID || cleanSlug === SAFETY_REPORT_SLUG) {
		return buildSafetyReportCatalogEntry();
	}
	return null;
}

/**
 * @param {any} supabase
 * @param {string | null} [preferredUserId]
 */
export async function resolveLearnCatalogSyncUserId(supabase, preferredUserId = null) {
	if (preferredUserId) return preferredUserId;
	if (!supabase) return null;

	const { data: existingArticle } = await supabase
		.from('learn_articles')
		.select('created_by_user_id, updated_by_user_id')
		.limit(1)
		.maybeSingle();
	if (existingArticle?.updated_by_user_id || existingArticle?.created_by_user_id) {
		return existingArticle.updated_by_user_id || existingArticle.created_by_user_id;
	}

	const { data: adminProfile } = await supabase
		.from('profiles')
		.select('user_id')
		.eq('admin', true)
		.limit(1)
		.maybeSingle();
	if (adminProfile?.user_id) {
		return adminProfile.user_id;
	}

	const { data: anyProfile } = await supabase
		.from('profiles')
		.select('user_id')
		.limit(1)
		.maybeSingle();
	return anyProfile?.user_id || null;
}

/**
 * @param {any} supabase
 * @param {{ userId?: string | null }} [options]
 */
export async function syncSafetyReportToDatabase(supabase, { userId = null } = {}) {
	if (!supabase) return null;
	const authorUserId = await resolveLearnCatalogSyncUserId(supabase, userId);
	if (!authorUserId) {
		return null;
	}

	const { record, chunks } = buildSafetyReportCatalogEntry();

	await supabase.from('learn_categories').upsert(
		{
			slug: SAFETY_REPORT_CATEGORY_SLUG,
			name: SAFETY_REPORT_CATEGORY_NAME
		},
		{ onConflict: 'slug' }
	);

	const { data: existing, error: lookupError } = await supabase
		.from('learn_articles')
		.select('id, sort_order, subcategory_slug, created_by_user_id')
		.eq('slug', SAFETY_REPORT_SLUG)
		.maybeSingle();
	if (lookupError) throw lookupError;

	let articleId = existing?.id || null;
	if (articleId) {
		const { error: updateError } = await supabase
			.from('learn_articles')
			.update({
				...record,
				sort_order: existing.sort_order ?? 0,
				subcategory_slug: existing.subcategory_slug ?? null,
				updated_by_user_id: authorUserId
			})
			.eq('id', articleId);
		if (updateError) throw updateError;
	} else {
		const { data: inserted, error: insertError } = await supabase
			.from('learn_articles')
			.insert({
				...record,
				created_by_user_id: authorUserId,
				updated_by_user_id: authorUserId
			})
			.select('id')
			.single();
		if (insertError) throw insertError;
		articleId = inserted.id;
	}

	await syncLearnArticleChunks(supabase, {
		articleId,
		chunks,
		userId: authorUserId
	});

	return { articleId, chunkCount: chunks.length };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * @param {unknown} rawValue
 * @returns {string[]}
 */
export function parseLearnAssetIdList(rawValue) {
	if (Array.isArray(rawValue)) {
		return Array.from(
			new Set(rawValue.map((entry) => safeTrim(entry)).filter((entry) => UUID_PATTERN.test(entry)))
		);
	}
	const text = safeTrim(rawValue);
	if (!text) return [];
	try {
		const parsed = JSON.parse(text);
		if (Array.isArray(parsed)) {
			return parseLearnAssetIdList(parsed);
		}
	} catch {
		// Fall back to comma-separated list if not JSON.
	}
	return Array.from(
		new Set(
			text
				.split(',')
				.map((entry) => safeTrim(entry))
				.filter((entry) => UUID_PATTERN.test(entry))
		)
	);
}

/**
 * @param {string | null | undefined} markdown
 * @returns {string[]}
 */
function extractLearnMediaUrlsFromMarkdown(markdown) {
	const raw = safeTrim(markdown);
	if (!raw) return [];
	const matches = raw.match(/https?:\/\/[^\s)"'<>]+\/learn-media\/[^\s)"'<>]+/gi) ?? [];
	return Array.from(new Set(matches.map((url) => safeTrim(url)).filter(Boolean)));
}

/**
 * Links assets uploaded during authoring or referenced in body markdown to a saved Learn article.
 *
 * @param {any} supabase
 * @param {object} [options]
 * @param {string} [options.articleId]
 * @param {string[] | string} [options.assetIds]
 * @param {string} [options.bodyMarkdown]
 * @param {string} [options.coverImageUrl]
 * @param {any} [options.user]
 */
export async function syncLearnArticleAssets(
	supabase,
	{ articleId = '', assetIds = [], bodyMarkdown = '', coverImageUrl = '', user = null } = {}
) {
	if (!supabase || !articleId || !user?.id) return;

	const requestedIds = parseLearnAssetIdList(assetIds);
	const referencedUrls = extractLearnMediaUrlsFromMarkdown(bodyMarkdown);
	if (!requestedIds.length && !referencedUrls.length) return;

	try {
		/** @type {any[]} */
		const matchedAssets = [];
		if (requestedIds.length > 0) {
			const { data: byIds } = await supabase
				.from('learn_assets')
				.select('id, public_url, mime_type, article_id, uploaded_by_user_id')
				.in('id', requestedIds);
			if (Array.isArray(byIds)) matchedAssets.push(...byIds);
		}
		if (referencedUrls.length > 0) {
			const { data: byUrls } = await supabase
				.from('learn_assets')
				.select('id, public_url, mime_type, article_id, uploaded_by_user_id')
				.in('public_url', referencedUrls);
			if (Array.isArray(byUrls)) matchedAssets.push(...byUrls);
		}

		const uniqueAssets = Array.from(
			new Map(matchedAssets.filter((asset) => asset?.id).map((asset) => [asset.id, asset])).values()
		);
		if (!uniqueAssets.length) return;

		const cleanCoverUrl = safeTrim(coverImageUrl);
		const needsAdminCheck = uniqueAssets.some(
			(asset) => !asset.article_id && asset.uploaded_by_user_id !== user.id
		);
		const isAdmin = needsAdminCheck ? await isLearnAdminUser(supabase, user.id) : false;

		for (const asset of uniqueAssets) {
			if (!asset.article_id && canManageLearnAsset(asset, user, { isAdmin })) {
				await supabase.from('learn_assets').update({ article_id: articleId }).eq('id', asset.id);
			}

			const publicUrl = safeTrim(asset.public_url);
			const mimeType = safeTrim(asset.mime_type);
			const usageKind =
				cleanCoverUrl && publicUrl === cleanCoverUrl
					? 'cover'
					: mimeType.startsWith('image/')
						? 'embedded'
						: 'attachment';

			await supabase.from('learn_article_asset_links').upsert(
				{
					article_id: articleId,
					asset_id: asset.id,
					created_by_user_id: user.id,
					usage_kind: usageKind
				},
				{ onConflict: 'article_id,asset_id' }
			);
		}
	} catch {
		// Non-fatal asset link sync.
	}
}

/**
 * @param {any} article
 * @param {object} [options]
 * @param {any[]} [options.revisions]
 * @param {any[]} [options.comments]
 * @param {any[]} [options.assets]
 * @param {Map<any, any>} [options.profiles]
 * @param {any} [options.supabase]
 */
export async function buildLearnArticleView(
	article,
	{ revisions = [], comments = [], assets = [], profiles = new Map(), supabase = null } = {}
) {
	const headings = extractMarkdownHeadings(article?.body_markdown || '');
	const [bodyHtml, learnMediaAvailable] = await Promise.all([
		renderLearnMarkdown(article?.body_markdown || '', { headings }),
		isLearnMediaBucketAvailable({ supabase })
	]);
	const readingAid = generateLearnReadingAid({
		title: article?.title,
		summary: article?.summary,
		markdown: article?.body_markdown
	});
	const keyTakeaways = filterDistinctLearnTakeaways({
		keyTakeaways: Array.isArray(article?.key_takeaways)
			? article.key_takeaways.map((item) => stripWikiDirectives(item)).filter(Boolean)
			: [],
		summary: article?.summary || '',
		markdown: article?.body_markdown || ''
	});

	const rawCoverImageUrl = safeTrim(article?.cover_image_url);
	const normalizedAssets = (assets || []).map((asset) => {
		const archiveUrl = resolveLearnAssetArchiveUrl(asset);
		return {
			...asset,
			public_url: archiveUrl || asset?.public_url || null,
			uploadedByProfile: profiles.get(asset.uploaded_by_user_id) ?? null
		};
	});
	const rewrittenCoverFromUrl = rawCoverImageUrl
		? rewriteLearnWikiArchiveUrl(rawCoverImageUrl)
		: null;
	const matchingCoverAsset = rawCoverImageUrl
		? (assets || []).find((asset, idx) => {
				const normalizedUrl = normalizedAssets[idx]?.public_url;
				return (
					asset?.public_url === rawCoverImageUrl ||
					(rewrittenCoverFromUrl && normalizedUrl === rewrittenCoverFromUrl)
				);
			})
		: null;
	const resolvedCoverImageUrl = sanitizeLearnCoverImageUrl(rawCoverImageUrl, {
		matchingCoverAsset,
		learnMediaAvailable
	});
	const coverImageAlt =
		sanitizeAltText(matchingCoverAsset?.alt_text || '', {
			fileName: matchingCoverAsset?.file_name || '',
			imageUrl: resolvedCoverImageUrl || rawCoverImageUrl
		}) || safeTrim(article?.title);

	return {
		...article,
		cover_image_url: resolvedCoverImageUrl,
		coverImageAlt,
		bodyHtml,
		headings,
		readerSummary: stripWikiDirectives(article?.reader_summary || readingAid.readerSummary),
		keyTakeaways,
		estimatedReadMinutes: estimateReadMinutes(article?.body_markdown || ''),
		authorProfile: profiles.get(article?.created_by_user_id) ?? null,
		editorProfile: profiles.get(article?.updated_by_user_id) ?? null,
		revisions: (revisions || []).map((revision) => ({
			...revision,
			cover_image_url: sanitizeLearnCoverImageUrl(revision?.cover_image_url, {
				learnMediaAvailable
			}),
			authorProfile: profiles.get(revision.created_by_user_id) ?? null
		})),
		comments: await Promise.all(
			(comments || []).map(async (comment) => ({
				...comment,
				authorProfile: profiles.get(comment.author_user_id) ?? null,
				bodyHtml: await renderLearnMarkdown(comment.body_markdown || '')
			}))
		),
		assets: normalizedAssets
	};
}
