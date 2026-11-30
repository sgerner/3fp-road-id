import { error, fail, redirect } from '@sveltejs/kit';
import safetyReport from '../content/safetyReport.json' with { type: 'json' };
import { normalizeUsStateCode } from '#lib/geo/usStates.js';
import {
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED,
	THREE_FEET_LAWS_NATIONAL_SOURCES,
	THREE_FEET_LAWS_SOURCE_FILE,
	computeSafePassingLawCounts,
	getSafePassingLawSources,
	getSafePassingLawStatusLabel,
	isDcJurisdiction
} from '#lib/laws/safePassingLaws.js';
import { sanitizeAltText } from '#lib/learn/altText.js';
import { extractMarkdownHeadings, renderLearnMarkdown } from '#lib/learn/markdown.js';
import {
	buildLearnCardExcerpt,
	estimateReadMinutes,
	filterDistinctLearnTakeaways,
	generateLearnReadingAid,
	isGenericLearnPlaceholder,
	stripWikiDirectives
} from '#lib/learn/readingAid.js';
import { canManageLearnAsset, isLearnAdminUser } from '#lib/server/learnAiCore.js';
import {
	buildDeterministicEmbedding,
	buildLearnArticleChunks,
	inferLearnArticleSearchSignals,
	syncLearnArticleChunks
} from '#lib/server/learnDiscovery.js';

function formatVectorLiteral(embedding = []) {
	const vector = Array.isArray(embedding) ? embedding : [];
	return `[${vector.map((value) => Number(value || 0).toFixed(6)).join(',')}]`;
}

const LEARN_EDITOR_MODES = ['wysiwyg', 'markdown'];
export const SAFETY_REPORT_SLUG = 'safer-cycling-better-messages';
export const SAFETY_REPORT_SOURCE_PATH = 'src/lib/content/safetyReport.json';
export const SAFETY_REPORT_CATEGORY_SLUG = 'education';
export const SAFETY_REPORT_CATEGORY_NAME = 'Education';
export const SAFETY_REPORT_FALLBACK_ID = '00000000-0000-4000-8000-000000003f90';

export const SAFE_PASSING_LAWS_SLUG = 'safe-passing-laws';
export const SAFE_PASSING_LAWS_SOURCE_PATH = 'src/lib/microsites/laws.js';
export const SAFE_PASSING_LAWS_CATEGORY_SLUG = 'education';
export const SAFE_PASSING_LAWS_CATEGORY_NAME = 'Education';
export const SAFE_PASSING_LAWS_FALLBACK_ID = '00000000-0000-4000-8000-000000003f91';

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {unknown} id
 * @returns {boolean}
 */
export function isProtectedLearnFallbackId(id) {
	const clean = safeTrim(id);
	return clean === SAFETY_REPORT_FALLBACK_ID || clean === SAFE_PASSING_LAWS_FALLBACK_ID;
}

/**
 * @param {unknown} slug
 * @returns {boolean}
 */
export function isProtectedLearnCatalogSlug(slug) {
	const clean = safeTrim(slug).toLowerCase();
	return clean === SAFETY_REPORT_SLUG || clean === SAFE_PASSING_LAWS_SLUG;
}

/**
 * @param {Record<string, any> | null | undefined} article
 * @returns {boolean}
 */
function isSafetyReportCatalogArticle(article) {
	if (!article || typeof article !== 'object') return false;
	if (safeTrim(article.slug).toLowerCase() === SAFETY_REPORT_SLUG) return true;
	return safeTrim(article.import_source_path) === SAFETY_REPORT_SOURCE_PATH;
}

/**
 * @param {Record<string, any> | null | undefined} article
 * @returns {boolean}
 */
function isSafePassingLawsCatalogArticle(article) {
	if (!article || typeof article !== 'object') return false;
	if (safeTrim(article.slug).toLowerCase() === SAFE_PASSING_LAWS_SLUG) return true;
	return safeTrim(article.import_source_path) === SAFE_PASSING_LAWS_SOURCE_PATH;
}

/**
 * @param {Record<string, any> | null | undefined} article
 * @returns {string}
 */
export function resolveProtectedLearnCatalogSlug(article) {
	if (!article || typeof article !== 'object') return '';
	if (isSafePassingLawsCatalogArticle(article)) return SAFE_PASSING_LAWS_SLUG;
	if (isSafetyReportCatalogArticle(article)) return SAFETY_REPORT_SLUG;
	return '';
}

/**
 * @param {Record<string, any> | null | undefined} article
 * @returns {boolean}
 */
export function isProtectedLearnCatalogArticle(article) {
	return Boolean(resolveProtectedLearnCatalogSlug(article));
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

/**
 * @param {unknown} slug
 */
export function redirectIfProtectedLearnSlug(slug) {
	const clean = safeTrim(slug).toLowerCase();
	if (clean === SAFETY_REPORT_SLUG) {
		throw redirect(303, `/learn/${SAFETY_REPORT_SLUG}`);
	}
	if (clean === SAFE_PASSING_LAWS_SLUG) {
		throw redirect(303, `/learn/${SAFE_PASSING_LAWS_SLUG}`);
	}
}

/**
 * @param {string} slug
 * @returns {string}
 */
function buildProtectedCatalogEditMessage(slug) {
	if (slug === SAFE_PASSING_LAWS_SLUG) {
		return 'State Safe-Passing Laws is managed from its authoritative dataset source and cannot be overwritten in the wiki editor.';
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
		throw error(
			403,
			buildProtectedCatalogEditMessage(resolveProtectedLearnCatalogSlug(existingArticle))
		);
	}
	if (articleId && !existingArticle && supabase) {
		const { data: current } = await supabase
			.from('learn_articles')
			.select('id, slug, import_source_path')
			.eq('id', articleId)
			.maybeSingle();
		if (current && isProtectedLearnCatalogArticle(current)) {
			throw error(403, buildProtectedCatalogEditMessage(resolveProtectedLearnCatalogSlug(current)));
		}
	}
	const normalizedRequested = requestedSlug ? slugifyLearn(requestedSlug) : '';
	if (normalizedRequested && isProtectedLearnCatalogSlug(normalizedRequested)) {
		throw error(403, buildProtectedCatalogEditMessage(normalizedRequested));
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

	const normalizedRequestedSlug = requestedSlug ? slugifyLearn(requestedSlug) : '';
	if (normalizedRequestedSlug && isProtectedLearnCatalogSlug(normalizedRequestedSlug)) {
		throw error(
			403,
			normalizedRequestedSlug === SAFE_PASSING_LAWS_SLUG
				? 'The State Safe-Passing Laws slug is reserved for the authoritative statute directory.'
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
		return {
			...lightweight,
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
					item.id && !isProtectedLearnFallbackId(item.id) && Number.isFinite(item.sort_order)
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

	const signals = inferLearnArticleSearchSignals({
		title,
		summary: `${summary} ${readerSummary}`,
		bodyMarkdown,
		categoryName: SAFETY_REPORT_CATEGORY_NAME,
		subcategoryName: ''
	});
	signals.content_type = 'safety';
	signals.tags = Array.from(
		new Set([
			'safety',
			'passing',
			'3-feet',
			'dooring',
			'helmet',
			'visibility',
			'bike-lane',
			'campaigns',
			...signals.tags
		])
	).slice(0, 16);

	const chunks = buildLearnArticleChunks({
		title,
		summary: `${summary} ${readerSummary}`,
		bodyMarkdown,
		categoryName: SAFETY_REPORT_CATEGORY_NAME,
		signals,
		maxChunkChars: 950
	});

	const timestamp = buildReportTimestamp(report?.meta);
	const record = {
		title,
		slug: SAFETY_REPORT_SLUG,
		summary,
		body_markdown: bodyMarkdown,
		editor_mode: 'markdown',
		category_slug: SAFETY_REPORT_CATEGORY_SLUG,
		category_name: SAFETY_REPORT_CATEGORY_NAME,
		subcategory_slug: null,
		subcategory_name: null,
		import_source_path: SAFETY_REPORT_SOURCE_PATH,
		cover_image_url: '/reports/safer-cycling-better-messages/figures/passing.webp',
		is_published: true,
		reader_summary: readerSummary,
		key_takeaways: keyTakeaways,
		tags: signals.tags,
		audience: signals.audience,
		difficulty_level: signals.difficulty_level,
		ride_type: signals.ride_type,
		geo_scope: signals.geo_scope,
		geo_city: signals.geo_city,
		geo_state: signals.geo_state,
		content_type: 'safety',
		is_evergreen: true,
		metadata_confidence: 0.95,
		article_embedding: signals.embedding_literal
	};

	const card = {
		id: SAFETY_REPORT_FALLBACK_ID,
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
		sort_order: 0,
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
		import_source_path: SAFETY_REPORT_SOURCE_PATH,
		is_published: true,
		created_at: timestamp,
		updated_at: timestamp,
		created_by_user_id: null,
		updated_by_user_id: null,
		last_revision_number: 1
	};

	const entry = {
		record,
		card,
		chunks: chunks.map((chunk, idx) => ({
			...chunk,
			id: `${SAFETY_REPORT_FALLBACK_ID}-chunk-${idx}`,
			article_id: SAFETY_REPORT_FALLBACK_ID
		})),
		signals
	};

	if (report === safetyReport) {
		cachedCatalogEntry = entry;
	}
	return entry;
}

let cachedSafePassingLawsEntry = null;

/**
 * Synthesize the authoritative State Safe-Passing Laws catalog record, card, and 51-jurisdiction chunks.
 *
 * @param {readonly import('#lib/laws/safePassingLaws.js').SafePassingLawEntry[]} [laws]
 */
export function buildSafePassingLawsCatalogEntry(laws = THREE_FEET_LAWS) {
	if (laws === THREE_FEET_LAWS && cachedSafePassingLawsEntry) {
		return cachedSafePassingLawsEntry;
	}

	const entries = Array.isArray(laws) ? laws : THREE_FEET_LAWS;
	const counts = computeSafePassingLawCounts(entries);
	const title = 'State Safe-Passing Laws';
	const nationalCitationsMarkdown = THREE_FEET_LAWS_NATIONAL_SOURCES.map(
		(source) => `[${source.label}](${source.url})`
	).join(', ');
	const dcEntry = entries.find((entry) => isDcJurisdiction(entry?.state));
	const dcHasSpecificRule = Boolean(dcEntry && dcEntry.status !== 'no-specific-law');
	const dcHasNoSpecificLaw = Boolean(dcEntry && dcEntry.status === 'no-specific-law');
	const totalJurisdictionsLabel = `${counts.all} U.S. ${counts.all === 1 ? 'jurisdiction' : 'jurisdictions'}`;
	const ruleJurisdictionsLabel = `${counts.rule} ${counts.rule === 1 ? 'jurisdiction' : 'jurisdictions'}${dcHasSpecificRule ? ' (including D.C.)' : ''}`;
	const noSpecificJurisdictionsLabel = `${counts.noSpecificLaw} ${counts.noSpecificLaw === 1 ? 'jurisdiction' : 'jurisdictions'}${dcHasNoSpecificLaw ? ' (including D.C.)' : ''}`;
	const summary = `State-by-state directory of bicycle safe-passing laws, minimum passing distances, and statute citations across all 50 U.S. states and Washington, D.C. (${counts.rule} specific passing rules and ${counts.noSpecificLaw} general-care standards as of ${THREE_FEET_LAWS_LAST_REVIEWED}; sources: official state statutes, DMV handbooks, NCSL, and League of American Bicyclists).`;
	const readerSummary = `Interactive legal reference (last reviewed ${THREE_FEET_LAWS_LAST_REVIEWED}) covering bicycle overtaking statutes across ${totalJurisdictionsLabel}: ${ruleJurisdictionsLabel} ${counts.rule === 1 ? 'establishes' : 'establish'} a specific minimum passing distance or lane-change requirement, while ${noSpecificJurisdictionsLabel} ${counts.noSpecificLaw === 1 ? 'relies' : 'rely'} on general safe-passing care, citing official state statutes, DMV handbooks, the NCSL Safely Passing Bicyclists Chart, and League of American Bicyclists State Bike Laws.`;
	const keyTakeaways = [
		`As of the ${THREE_FEET_LAWS_LAST_REVIEWED} directory review, ${counts.rule} of ${counts.all} U.S. jurisdictions define a specific minimum bicycle passing distance (such as 3 feet or 4 feet) or lane-change requirement.`,
		`As of ${THREE_FEET_LAWS_LAST_REVIEWED}, ${counts.noSpecificLaw} jurisdictions rely on general due-care overtaking rules without a fixed foot-based buffer.`,
		`Confirm current statutory language with each linked state legislature or DMV handbook source, the NCSL Safely Passing Bicyclists Chart (ncsl.org), and League of American Bicyclists State Bike Laws (bikeleague.org) (last reviewed ${THREE_FEET_LAWS_LAST_REVIEWED}).`
	];

	const overviewText = `${title} (last reviewed ${THREE_FEET_LAWS_LAST_REVIEWED}). ${summary} ${readerSummary} National reference trackers: ${nationalCitationsMarkdown}. Source dataset: ${THREE_FEET_LAWS_SOURCE_FILE}. Educational information only, not legal advice.`;
	/** @type {string[]} */
	const markdownBlocks = [`## Overview\n\n${overviewText}`];

	const overviewEmbeddingLiteral = formatVectorLiteral(
		buildDeterministicEmbedding(`Overview ${overviewText}`)
	);
	/** @type {Array<{ chunk_index: number, heading: string, chunk_text: string, tags: string[], embedding: string, embedding_literal: string }>} */
	const rawChunks = [
		{
			chunk_index: 0,
			heading: 'Overview',
			chunk_text: overviewText,
			tags: ['safety', 'passing', '3-feet', '4-feet', 'laws', 'statutes', 'state-laws', 'policy'],
			embedding: overviewEmbeddingLiteral,
			embedding_literal: overviewEmbeddingLiteral
		}
	];

	entries.forEach((law, idx) => {
		const stateCode = isDcJurisdiction(law.state) ? 'DC' : normalizeUsStateCode(law.state);
		const statusLabel = getSafePassingLawStatusLabel(law.status);
		const heading = `${law.state} (${law.distance})`;
		const jurisdictionLabel =
			stateCode === 'DC'
				? `${law.state} (Washington, D.C. / Washington DC)`
				: `${law.state}${stateCode ? ` (${stateCode})` : ''}`;
		const sourcesList = getSafePassingLawSources(law)
			.map((source) => `[${source.label}](${source.url})`)
			.join(', ');
		const chunkText = [
			`${jurisdictionLabel} — Passing rule: ${law.distance} (${statusLabel}).`,
			`Statute citation: ${law.statute}.`,
			law.passed ? `Listed as passed: ${law.passed}.` : '',
			law.summary,
			sourcesList ? `Official sources: ${sourcesList}.` : `Official reference: ${law.sourceLabel}.`,
			`Last reviewed: ${THREE_FEET_LAWS_LAST_REVIEWED}.`
		]
			.filter(Boolean)
			.join(' ');

		markdownBlocks.push(`## ${heading}\n\n${chunkText}`);

		const stateTags = [
			'safety',
			'passing',
			'laws',
			'statutes',
			'state-laws',
			law.state.toLowerCase().replace(/\s+/g, '-'),
			...(stateCode ? [stateCode.toLowerCase()] : []),
			...(law.status === 'no-specific-law' ? ['no-specific-law'] : ['3-feet', 'passing-rule'])
		];

		const chunkEmbeddingLiteral = formatVectorLiteral(
			buildDeterministicEmbedding(`${heading} ${chunkText}`)
		);
		rawChunks.push({
			chunk_index: idx + 1,
			heading,
			chunk_text: chunkText,
			tags: Array.from(new Set(stateTags)).slice(0, 12),
			embedding: chunkEmbeddingLiteral,
			embedding_literal: chunkEmbeddingLiteral
		});
	});

	const bodyMarkdown = markdownBlocks.join('\n\n');
	const signals = inferLearnArticleSearchSignals({
		title,
		summary: `${summary} ${readerSummary}`,
		bodyMarkdown,
		categoryName: SAFE_PASSING_LAWS_CATEGORY_NAME,
		subcategoryName: ''
	});
	signals.content_type = 'safety';
	signals.tags = Array.from(
		new Set([
			'safety',
			'passing',
			'3-feet',
			'4-feet',
			'laws',
			'statutes',
			'state-laws',
			'policy',
			'advocacy',
			...signals.tags
		])
	).slice(0, 16);

	const timestamp = '2026-11-01T00:00:00.000Z';
	const record = {
		title,
		slug: SAFE_PASSING_LAWS_SLUG,
		summary,
		body_markdown: bodyMarkdown,
		editor_mode: 'markdown',
		category_slug: SAFE_PASSING_LAWS_CATEGORY_SLUG,
		category_name: SAFE_PASSING_LAWS_CATEGORY_NAME,
		subcategory_slug: null,
		subcategory_name: null,
		import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH,
		cover_image_url: null,
		is_published: true,
		reader_summary: readerSummary,
		key_takeaways: keyTakeaways,
		tags: signals.tags,
		audience: signals.audience,
		difficulty_level: signals.difficulty_level,
		ride_type: signals.ride_type,
		geo_scope: 'national',
		geo_city: null,
		geo_state: null,
		content_type: 'safety',
		is_evergreen: true,
		metadata_confidence: 0.96,
		article_embedding: signals.embedding_literal
	};

	const card = {
		id: SAFE_PASSING_LAWS_FALLBACK_ID,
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
		sort_order: 1,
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
		import_source_path: SAFE_PASSING_LAWS_SOURCE_PATH,
		is_published: true,
		created_at: timestamp,
		updated_at: timestamp,
		created_by_user_id: null,
		updated_by_user_id: null,
		last_revision_number: 1
	};

	const entry = {
		record,
		card,
		chunks: rawChunks.map((chunk, idx) => ({
			...chunk,
			id: `${SAFE_PASSING_LAWS_FALLBACK_ID}-chunk-${idx}`,
			article_id: SAFE_PASSING_LAWS_FALLBACK_ID
		})),
		signals
	};

	if (laws === THREE_FEET_LAWS) {
		cachedSafePassingLawsEntry = entry;
	}
	return entry;
}

/**
 * Resolve an in-memory authoritative catalog entry by fallback ID or protected slug.
 *
 * @param {{ id?: string | null, slug?: string | null }} [lookup]
 */
export function resolveProtectedLearnCatalogFallback({ id = null, slug = null } = {}) {
	const cleanId = safeTrim(id);
	const cleanSlug = safeTrim(slug).toLowerCase();
	if (cleanId === SAFE_PASSING_LAWS_FALLBACK_ID || cleanSlug === SAFE_PASSING_LAWS_SLUG) {
		return buildSafePassingLawsCatalogEntry();
	}
	if (cleanId === SAFETY_REPORT_FALLBACK_ID || cleanSlug === SAFETY_REPORT_SLUG) {
		return buildSafetyReportCatalogEntry();
	}
	return null;
}

/**
 * Resolves the verified Learn article record and section chunks for `/api/learn/ai` `ask`,
 * falling back to synthesized protected catalog entries when zero DB migrations have run.
 *
 * @param {object} [options]
 * @param {Record<string, any> | null} [options.dbArticle]
 * @param {Array<Record<string, any>>} [options.dbChunks]
 * @param {{ record: Record<string, any>, card: Record<string, any>, chunks: Array<Record<string, any>> } | null} [options.catalogFallback]
 * @returns {{ article: Record<string, any> | null, chunks: Array<Record<string, any>> }}
 */
export function resolveLearnAiQuestionTarget({
	dbArticle = null,
	dbChunks = [],
	catalogFallback = null
} = {}) {
	const article =
		dbArticle ||
		(catalogFallback
			? {
					...catalogFallback.record,
					id: catalogFallback.card.id
				}
			: null);
	if (!article) {
		return { article: null, chunks: [] };
	}
	const chunks =
		Array.isArray(dbChunks) && dbChunks.length > 0
			? dbChunks
			: Array.isArray(catalogFallback?.chunks)
				? catalogFallback.chunks
				: [];
	return { article, chunks };
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeSafetyReportIntoCatalog(articles = [], { categorySlug = null } = {}) {
	const list = Array.isArray(articles) ? [...articles] : [];
	if (categorySlug && safeTrim(categorySlug).toLowerCase() !== SAFETY_REPORT_CATEGORY_SLUG) {
		return list;
	}
	const existingIndex = list.findIndex((item) => isSafetyReportCatalogArticle(item));
	const { card } = buildSafetyReportCatalogEntry();

	if (existingIndex >= 0) {
		const existing = list[existingIndex];
		list[existingIndex] = {
			...card,
			...existing,
			slug: SAFETY_REPORT_SLUG,
			content_type: 'safety',
			summary: existing.summary || card.summary,
			reader_summary: existing.reader_summary || card.reader_summary,
			key_takeaways:
				Array.isArray(existing.key_takeaways) && existing.key_takeaways.length
					? existing.key_takeaways
					: card.key_takeaways,
			card_excerpt: buildLearnCardExcerpt({
				...card,
				...existing,
				summary: existing.summary || card.summary,
				reader_summary: existing.reader_summary || card.reader_summary
			})
		};
		return list;
	}

	return [card, ...list];
}

/**
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeSafePassingLawsIntoCatalog(articles = [], { categorySlug = null } = {}) {
	const list = Array.isArray(articles) ? [...articles] : [];
	if (categorySlug && safeTrim(categorySlug).toLowerCase() !== SAFE_PASSING_LAWS_CATEGORY_SLUG) {
		return list;
	}
	const existingIndex = list.findIndex((item) => isSafePassingLawsCatalogArticle(item));
	const { card } = buildSafePassingLawsCatalogEntry();

	if (existingIndex >= 0) {
		const existing = list[existingIndex];
		list[existingIndex] = {
			...card,
			...existing,
			slug: SAFE_PASSING_LAWS_SLUG,
			content_type: 'safety',
			summary: existing.summary || card.summary,
			reader_summary: existing.reader_summary || card.reader_summary,
			key_takeaways:
				Array.isArray(existing.key_takeaways) && existing.key_takeaways.length
					? existing.key_takeaways
					: card.key_takeaways,
			card_excerpt: buildLearnCardExcerpt({
				...card,
				...existing,
				summary: existing.summary || card.summary,
				reader_summary: existing.reader_summary || card.reader_summary
			})
		};
		return list;
	}

	const reportIndex = list.findIndex((item) => isSafetyReportCatalogArticle(item));
	if (reportIndex >= 0) {
		list.splice(reportIndex + 1, 0, card);
		return list;
	}

	return [card, ...list];
}

/**
 * Merge all authoritative code-backed Learn entries (Safety Report + State Safe-Passing Laws) into browse/category lists.
 *
 * @param {any[]} [articles]
 * @param {{ categorySlug?: string | null }} [options]
 */
export function mergeProtectedLearnCatalogEntries(articles = [], { categorySlug = null } = {}) {
	const withReport = mergeSafetyReportIntoCatalog(articles, { categorySlug });
	return mergeSafePassingLawsIntoCatalog(withReport, { categorySlug });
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
	return adminProfile?.user_id || null;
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

/**
 * @param {any} supabase
 * @param {{ userId?: string | null }} [options]
 */
export async function syncSafePassingLawsToDatabase(supabase, { userId = null } = {}) {
	if (!supabase) return null;
	const authorUserId = await resolveLearnCatalogSyncUserId(supabase, userId);
	if (!authorUserId) {
		return null;
	}

	const { record, chunks } = buildSafePassingLawsCatalogEntry();

	await supabase.from('learn_categories').upsert(
		{
			slug: SAFE_PASSING_LAWS_CATEGORY_SLUG,
			name: SAFE_PASSING_LAWS_CATEGORY_NAME
		},
		{ onConflict: 'slug' }
	);

	const { data: existing, error: lookupError } = await supabase
		.from('learn_articles')
		.select('id, sort_order, subcategory_slug, created_by_user_id')
		.eq('slug', SAFE_PASSING_LAWS_SLUG)
		.maybeSingle();
	if (lookupError) throw lookupError;

	let articleId = existing?.id || null;
	if (articleId) {
		const { error: updateError } = await supabase
			.from('learn_articles')
			.update({
				...record,
				sort_order: existing.sort_order ?? 1,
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
 */
export async function buildLearnArticleView(
	article,
	{ revisions = [], comments = [], assets = [], profiles = new Map() } = {}
) {
	const headings = extractMarkdownHeadings(article?.body_markdown || '');
	const bodyHtml = await renderLearnMarkdown(article?.body_markdown || '', { headings });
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

	const matchingCoverAsset = article?.cover_image_url
		? (assets || []).find((asset) => asset?.public_url === article.cover_image_url)
		: null;
	const coverImageAlt =
		sanitizeAltText(matchingCoverAsset?.alt_text || '', {
			fileName: matchingCoverAsset?.file_name || '',
			imageUrl: article?.cover_image_url || ''
		}) || safeTrim(article?.title);

	return {
		...article,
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
			authorProfile: profiles.get(revision.created_by_user_id) ?? null
		})),
		comments: await Promise.all(
			(comments || []).map(async (comment) => ({
				...comment,
				authorProfile: profiles.get(comment.author_user_id) ?? null,
				bodyHtml: await renderLearnMarkdown(comment.body_markdown || '')
			}))
		),
		assets: (assets || []).map((asset) => ({
			...asset,
			uploadedByProfile: profiles.get(asset.uploaded_by_user_id) ?? null
		}))
	};
}
