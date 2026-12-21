import { isSafeInternalPath } from '../security/navigation.js';

export const SAFETY_REPORT_FALLBACK_ID = '00000000-0000-4000-8000-000000003f90';
export const SAFE_PASSING_LAWS_FALLBACK_ID = '00000000-0000-4000-8000-000000003f91';
export const BIKE_MAP_ERRORS_FALLBACK_ID = '00000000-0000-4000-8000-000000003f92';

const SYNTHETIC_LEARN_CATALOG_FALLBACK_ID_PATTERN =
	/^00000000-0000-4000-8000-000000003f9[0-9a-f]$/i;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function isStaticLearnCatalogFallbackId(id) {
	const clean = safeTrim(id);
	return (
		clean === SAFETY_REPORT_FALLBACK_ID ||
		clean === SAFE_PASSING_LAWS_FALLBACK_ID ||
		clean === BIKE_MAP_ERRORS_FALLBACK_ID ||
		SYNTHETIC_LEARN_CATALOG_FALLBACK_ID_PATTERN.test(clean)
	);
}

const GENERIC_PLACEHOLDER_PATTERNS = [
	/^open the article to read the full guide/i,
	/is a practical guide for organizers and community members\.?$/i
];

export function isGenericLearnPlaceholder(text) {
	const normalized = safeTrim(text);
	if (!normalized) return true;
	return GENERIC_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized));
}

function isBoilerplateLine(text) {
	const normalized = safeTrim(text);
	if (!normalized) return true;
	if (/\b(click here|click for a canva|canva template|easy to edit canva)\b/i.test(normalized)) {
		return true;
	}
	if (/^!\[[^\]]*\]\([^)]+\)$/.test(normalized)) return true;
	if (/\.(png|jpe?g|gif|webp|svg|pdf)\b/i.test(normalized) && normalized.length < 90) {
		return true;
	}
	return false;
}

const WIKI_DIRECTIVE_PATTERN =
	/\{\s*\.(?:is-(?:info|warning|success|danger)|links-list)(?:\s+\.(?:is-(?:info|warning|success|danger)|links-list))*\s*\}/gi;

export function stripWikiDirectives(text) {
	return safeTrim(text).replace(WIKI_DIRECTIVE_PATTERN, ' ').replace(/\s+/g, ' ').trim();
}

export function stripMarkdown(text) {
	return safeTrim(text)
		.replace(WIKI_DIRECTIVE_PATTERN, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, ' ')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/(\*\*|__|\*|_|~~)/g, '')
		.replace(/^>\s?/gm, '')
		.replace(/^#+\s+/gm, '')
		.replace(/^\s*[-*+]\s+/gm, '')
		.replace(/^\s*\d+\.\s+/gm, '')
		.replace(/\r?\n+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function cleanMarkdownLines(markdown) {
	return safeTrim(markdown)
		.split(/\r?\n/)
		.filter((line) => !isBoilerplateLine(line))
		.join('\n');
}

function isUsefulSentence(text) {
	const normalized = stripMarkdown(text);
	if (!normalized || normalized.length < 30) return false;
	if (isBoilerplateLine(normalized)) return false;
	if (/\b(canva template)\b/i.test(normalized)) return false;
	return true;
}

function splitSentences(text) {
	return stripMarkdown(text)
		.split(/(?<=[.!?])\s+/)
		.map((sentence) => sentence.trim())
		.filter(Boolean);
}

function truncate(text, maxLength = 280) {
	const normalized = safeTrim(text);
	if (normalized.length <= maxLength) return normalized;
	const sliced = normalized.slice(0, maxLength - 1);
	const wordBoundary = sliced.lastIndexOf(' ');
	const compact =
		wordBoundary >= Math.floor(maxLength * 0.6) ? sliced.slice(0, wordBoundary) : sliced;
	return `${compact.trimEnd().replace(/[,:;·-]+$/, '')}…`;
}

function extractBullets(markdown) {
	return cleanMarkdownLines(markdown)
		.split(/\r?\n/)
		.map((line) => line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/)?.[1] || null)
		.filter(Boolean)
		.map((item) => truncate(stripMarkdown(item), 140))
		.filter((item) => item && !isBoilerplateLine(item));
}

/**
 * @param {unknown} value
 */
function normalizeComparableText(value) {
	return stripMarkdown(safeTrim(value))
		.toLowerCase()
		.replace(/…|\.{3}$/g, '')
		.replace(/[^\p{L}\p{N}\s]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * @param {string | null | undefined} markdown
 */
function extractRawMarkdownListItems(markdown) {
	const raw = safeTrim(markdown).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
	const items = [];
	for (const line of raw.split(/\r?\n/)) {
		const match = line.match(/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
		if (!match?.[1]) continue;
		const fullItem = normalizeComparableText(match[1]);
		if (fullItem) items.push(fullItem);
		const truncatedItem = normalizeComparableText(truncate(stripMarkdown(match[1]), 140));
		if (truncatedItem && truncatedItem !== fullItem) items.push(truncatedItem);
	}
	for (const bullet of extractBullets(raw)) {
		const normalizedBullet = normalizeComparableText(bullet);
		if (normalizedBullet) items.push(normalizedBullet);
	}
	return Array.from(new Set(items));
}

/**
 * @param {string} candidate
 * @param {string} reference
 * @param {number} [minPrefixLength]
 */
function isDuplicateLearnText(candidate, reference, minPrefixLength = 20) {
	if (!candidate || !reference) return false;
	if (candidate === reference) return true;
	const shorter = Math.min(candidate.length, reference.length);
	if (shorter >= minPrefixLength) {
		if (reference.startsWith(candidate) || candidate.startsWith(reference)) {
			return true;
		}
	}
	return false;
}

/**
 * Filters candidate key takeaways so only items that are distinct from both body list items
 * and the hero summary are shown on article pages. Does not mutate stored records.
 *
 * @param {{ keyTakeaways?: unknown, summary?: string | null, markdown?: string | null }} [options]
 * @returns {string[]}
 */
export function filterDistinctLearnTakeaways({
	keyTakeaways = [],
	summary = '',
	markdown = ''
} = {}) {
	if (!Array.isArray(keyTakeaways) || !keyTakeaways.length) return [];

	const normalizedSummary = normalizeComparableText(summary);
	const bodyListItems = extractRawMarkdownListItems(markdown);
	/** @type {Set<string>} */
	const seen = new Set();
	/** @type {string[]} */
	const distinct = [];

	for (const entry of keyTakeaways) {
		const displayText = safeTrim(entry);
		if (!displayText) continue;
		if (isGenericLearnPlaceholder(displayText) || isBoilerplateLine(displayText)) continue;

		const comparable = normalizeComparableText(displayText);
		if (!comparable || seen.has(comparable)) continue;

		if (normalizedSummary && isDuplicateLearnText(comparable, normalizedSummary, 24)) {
			continue;
		}

		if (bodyListItems.some((item) => isDuplicateLearnText(comparable, item, 20))) {
			continue;
		}

		seen.add(comparable);
		distinct.push(displayText);
	}

	return distinct;
}

/**
 * Selects only the shallowest (top-level) heading depth for an article outline and splits
 * entries at initialLimit so long outlines collapse cleanly behind an expand control.
 *
 * @param {Array<{ id: string, text: string, depth: number }>} [headings]
 * @param {{ initialLimit?: number }} [options]
 */
export function selectTopLevelLearnHeadings(headings = [], { initialLimit = 10 } = {}) {
	const validHeadings = Array.isArray(headings)
		? headings.filter(
				(heading) =>
					heading &&
					typeof heading.id === 'string' &&
					heading.id.trim() &&
					typeof heading.text === 'string' &&
					heading.text.trim() &&
					Number.isFinite(heading.depth)
			)
		: [];

	if (!validHeadings.length) {
		return {
			topDepth: null,
			allHeadings: [],
			initialHeadings: [],
			hiddenHeadings: [],
			hasOverflow: false
		};
	}

	const topDepth = Math.min(...validHeadings.map((heading) => heading.depth));
	const allHeadings = validHeadings.filter((heading) => heading.depth === topDepth);
	const safeLimit = Math.max(1, Math.trunc(Number(initialLimit) || 10));
	const initialHeadings = allHeadings.slice(0, safeLimit);
	const hiddenHeadings = allHeadings.slice(safeLimit);

	return {
		topDepth,
		allHeadings,
		initialHeadings,
		hiddenHeadings,
		hasOverflow: hiddenHeadings.length > 0
	};
}

/**
 * Groups category articles into General, known subcategories, and a visible fallback group
 * for legacy guides whose subcategory_slug does not match any subcategory in this category.
 *
 * @param {any[]} [articles]
 * @param {any[]} [subcategories]
 * @param {{ canEdit?: boolean }} [options]
 */
export function groupCategoryLearnArticles(
	articles = [],
	subcategories = [],
	{ canEdit = false } = {}
) {
	const safeArticles = Array.isArray(articles) ? articles : [];
	const safeSubcategories = Array.isArray(subcategories) ? subcategories : [];
	const knownSubcategorySlugs = new Set(
		safeSubcategories.map((sub) => safeTrim(sub?.slug)).filter(Boolean)
	);
	const unmatched = safeArticles.filter((article) => {
		const slug = safeTrim(article?.subcategory_slug);
		return Boolean(slug) && !knownSubcategorySlugs.has(slug);
	});
	const hasSubcategoryGroups = knownSubcategorySlugs.size > 0 || unmatched.length > 0;

	/** @type {Array<{ id: string, label: string, eyebrow: string, showHeader: boolean, subcategory: any | null, isFallback: boolean, articles: any[] }>} */
	const groups = [];

	const uncategorized = safeArticles.filter((article) => !safeTrim(article?.subcategory_slug));
	if (uncategorized.length > 0 || (canEdit && hasSubcategoryGroups)) {
		groups.push({
			id: 'uncategorized',
			label: 'General',
			eyebrow: 'Category',
			showHeader: hasSubcategoryGroups,
			subcategory: null,
			isFallback: false,
			articles: uncategorized
		});
	}

	for (const sub of safeSubcategories) {
		const slug = safeTrim(sub?.slug);
		if (!slug) continue;
		const subArticles = safeArticles.filter(
			(article) => safeTrim(article?.subcategory_slug) === slug
		);
		groups.push({
			id: slug,
			label: safeTrim(sub?.name) || slug,
			eyebrow: 'Subcategory',
			showHeader: true,
			subcategory: sub,
			isFallback: false,
			articles: subArticles
		});
	}

	if (unmatched.length > 0) {
		groups.push({
			id: 'other-guides',
			label: 'Other guides',
			eyebrow: 'Additional guides',
			showHeader: true,
			subcategory: null,
			isFallback: true,
			articles: unmatched
		});
	}

	return groups;
}

function extractParagraphs(markdown) {
	return cleanMarkdownLines(markdown)
		.split(/\r?\n\r?\n/)
		.map((block) => block.trim())
		.filter((block) => block && !/^#{1,6}\s+/.test(block))
		.map((block) => stripMarkdown(block))
		.filter((block) => isUsefulSentence(block));
}

function extractOpeningBodyText(markdown, maxLength = 260) {
	const lines = cleanMarkdownLines(markdown)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !/^#{1,6}\s+/.test(line) && !/^[-|:\s]+$/.test(line))
		.map((line) => stripMarkdown(line))
		.filter((line) => line && line.length >= 8 && !isBoilerplateLine(line));
	if (!lines.length) return '';
	return truncate(lines.slice(0, 4).join(' · '), maxLength);
}

export function estimateReadMinutes(markdown) {
	const words = stripMarkdown(markdown).split(/\s+/).filter(Boolean).length;
	return Math.max(1, Math.round(words / 220));
}

/**
 * @param {{ title?: string | null, summary?: string | null, markdown?: string | null }} [options]
 */
export function generateLearnReadingAid({ title = '', summary = '', markdown = '' } = {}) {
	const cleanSummary = truncate(stripMarkdown(summary), 260);
	const paragraphs = extractParagraphs(markdown);
	const bullets = extractBullets(markdown);
	const paragraphSentences = paragraphs.flatMap((paragraph) => splitSentences(paragraph));
	const bulletPreview = bullets
		.filter((item) => item.length >= 10)
		.slice(0, 3)
		.join(' · ');
	const openingText = extractOpeningBodyText(markdown, 260);

	const readerSummary =
		(cleanSummary && cleanSummary.length >= 20 && !isGenericLearnPlaceholder(cleanSummary)
			? cleanSummary
			: '') ||
		truncate(
			paragraphSentences.filter(isUsefulSentence).slice(0, 2).join(' ') ||
				paragraphs[0] ||
				bulletPreview ||
				openingText ||
				`${safeTrim(title) || 'This guide'} covers practical cycling safety and community organizing guidance.`,
			260
		);

	let keyTakeaways = bullets.slice(0, 4);

	if (!keyTakeaways.length) {
		keyTakeaways = paragraphSentences
			.filter(isUsefulSentence)
			.slice(0, 4)
			.map((sentence) => truncate(sentence, 140));
	}

	if (!keyTakeaways.length && readerSummary) {
		keyTakeaways = [readerSummary];
	}

	return {
		readerSummary,
		keyTakeaways: Array.from(new Set(keyTakeaways)).slice(0, 4),
		estimatedReadMinutes: estimateReadMinutes(markdown)
	};
}

export function resolveLearnCardHref(article, useSearchMatch) {
	return useSearchMatch && isSafeInternalPath(article.matched_href)
		? article.matched_href
		: `/learn/${article.slug}`;
}

export function buildLearnCardExcerpt(article = {}, maxLength = 220) {
	const directExcerpt = stripMarkdown(article?.card_excerpt || '');
	if (directExcerpt && !isGenericLearnPlaceholder(directExcerpt)) {
		return truncate(directExcerpt, maxLength);
	}

	const summary = stripMarkdown(article?.summary || '');
	const readerSummary = stripMarkdown(article?.reader_summary || article?.readerSummary || '');
	const hasValidSummary = Boolean(summary && !isGenericLearnPlaceholder(summary));
	const hasValidReaderSummary = Boolean(readerSummary && !isGenericLearnPlaceholder(readerSummary));

	if (hasValidSummary && summary.length >= 28) {
		return truncate(summary, maxLength);
	}

	if (hasValidSummary && hasValidReaderSummary) {
		if (readerSummary.toLowerCase().startsWith(summary.toLowerCase())) {
			return truncate(readerSummary, maxLength);
		}
		const cleanLead = summary.replace(/[.!?]+$/, '');
		return truncate(`${cleanLead} — ${readerSummary}`, maxLength);
	}

	if (hasValidReaderSummary) {
		return truncate(readerSummary, maxLength);
	}

	const takeawaysRaw = Array.isArray(article?.key_takeaways)
		? article.key_takeaways
		: Array.isArray(article?.keyTakeaways)
			? article.keyTakeaways
			: [];
	const takeaways = takeawaysRaw
		.map((item) => stripMarkdown(item))
		.filter((item) => item && !isGenericLearnPlaceholder(item) && !isBoilerplateLine(item));
	if (takeaways.length) {
		return truncate(takeaways.slice(0, 3).join(' · '), maxLength);
	}

	const bodyMarkdown = safeTrim(article?.body_markdown || article?.bodyMarkdown || '');
	if (bodyMarkdown) {
		const generated = generateLearnReadingAid({
			title: article?.title || '',
			summary: '',
			markdown: bodyMarkdown
		});
		if (generated.readerSummary && !isGenericLearnPlaceholder(generated.readerSummary)) {
			return truncate(generated.readerSummary, maxLength);
		}
		const opening = extractOpeningBodyText(bodyMarkdown, maxLength);
		if (opening) return opening;
	}

	const categoryLabel = stripMarkdown(article?.category_name || article?.category_slug || 'Learn');
	const titleLabel = stripMarkdown(article?.title || 'community cycling');
	return truncate(`${categoryLabel} resource covering ${titleLabel}.`, maxLength);
}
