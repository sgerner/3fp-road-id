import safetyReport from '#lib/content/safetyReport.json' with { type: 'json' };
import { extractMarkdownHeadings } from '#lib/learn/markdown.js';
import {
	THREE_FEET_LAWS,
	parseLawDirectoryUrlState,
	resolveLawJurisdiction
} from '#lib/microsites/laws.js';
import { isSafeInternalPath } from '#lib/security/navigation.js';

const SAFETY_REPORT_SLUG = 'safer-cycling-better-messages';
const SAFETY_REPORT_SOURCE_PATH = 'src/lib/content/safetyReport.json';
const SAFE_PASSING_LAWS_SLUG = 'safe-passing-laws';
const SAFE_PASSING_LAWS_SOURCE_PATH = 'src/lib/microsites/laws.js';

const PLACEHOLDER_LEARN_SLUG_PATTERN = /^(?:to-?do|todo|tbd|coming-soon|placeholder)$/i;

const REPORT_SECTIONS = Array.isArray(safetyReport?.sections) ? safetyReport.sections : [];

/** @type {Map<string, string>} */
const REPORT_HEADING_ID_MAP = (() => {
	const map = new Map();
	for (const section of REPORT_SECTIONS) {
		const id = safeTrim(section?.id);
		const title = safeTrim(section?.title);
		if (!id) continue;
		map.set(normalizeHeadingKey(id), id);
		if (title) {
			map.set(normalizeHeadingKey(title), id);
			const unnumbered = title.replace(/^\d+\.\s*/, '').trim();
			if (unnumbered) {
				map.set(normalizeHeadingKey(unnumbered), id);
			}
		}
		if (Number.isFinite(section?.number)) {
			map.set(`chapter ${section.number}`, id);
			map.set(`chapter-${section.number}`, id);
		}
	}
	map.set('quick campaign guide', 'start');
	map.set('one page guide', 'start');
	map.set('one-page guide', 'start');
	map.set('start', 'start');
	return map;
})();

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function stripInlineMarkdownHeading(text) {
	return safeTrim(text)
		.replace(/\s+#+\s*$/, '')
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/(\*\*|__|\*|_|~~)/g, '')
		.trim();
}

function normalizeHeadingKey(value) {
	return stripInlineMarkdownHeading(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function isGenericOverviewHeading(heading) {
	const clean = stripInlineMarkdownHeading(heading).toLowerCase();
	return !clean || clean === 'overview' || clean === 'section';
}

function isSafePassingLawsTarget(article, slug) {
	if (slug.toLowerCase() === SAFE_PASSING_LAWS_SLUG) return true;
	return safeTrim(article?.import_source_path) === SAFE_PASSING_LAWS_SOURCE_PATH;
}

function isSafetyReportTarget(article, slug) {
	if (slug.toLowerCase() === SAFETY_REPORT_SLUG) return true;
	return safeTrim(article?.import_source_path) === SAFETY_REPORT_SOURCE_PATH;
}

/**
 * Resolves a matched heading for `safe-passing-laws` (e.g. `Pennsylvania (PA)`)
 * using `resolveLawJurisdiction` and `parseLawDirectoryUrlState`.
 *
 * @param {string} matchedHeading
 * @param {readonly Record<string, any>[]} [laws]
 * @returns {string}
 */
export function resolveSafePassingLawSectionHref(matchedHeading, laws = THREE_FEET_LAWS) {
	const baseHref = `/learn/${SAFE_PASSING_LAWS_SLUG}`;
	if (isGenericOverviewHeading(matchedHeading)) return baseHref;

	const clean = stripInlineMarkdownHeading(matchedHeading);
	const codeSuffixMatch = clean.match(/\(([A-Za-z]{2})\)\s*$/);
	const withoutCodeSuffix = clean.replace(/\s*\([A-Za-z]{2}\)\s*$/, '').trim();

	const jurisdiction =
		(withoutCodeSuffix ? resolveLawJurisdiction(withoutCodeSuffix, laws) : null) ||
		(codeSuffixMatch ? resolveLawJurisdiction(codeSuffixMatch[1], laws) : null) ||
		resolveLawJurisdiction(clean, laws);

	if (!jurisdiction) return baseHref;

	const parsed = parseLawDirectoryUrlState(
		new URLSearchParams({ state: jurisdiction.stateCode }),
		`#${jurisdiction.slug}`,
		laws
	);
	const stateCode = safeTrim(parsed.stateCode || jurisdiction.stateCode);
	const slug = safeTrim(parsed.expandedSlug || jurisdiction.slug);
	if (!stateCode || !slug) return baseHref;

	const candidate = `${baseHref}?state=${encodeURIComponent(stateCode)}#${encodeURIComponent(slug)}`;
	return isSafeInternalPath(candidate) ? candidate : baseHref;
}

/**
 * Resolves a matched heading for `safer-cycling-better-messages` to `#<section.id>`
 * or `#start` compatible with `resolveTarget` in the interactive report route.
 *
 * @param {string} matchedHeading
 * @returns {string}
 */
export function resolveSafetyReportSectionHref(matchedHeading) {
	const baseHref = `/learn/${SAFETY_REPORT_SLUG}`;
	if (isGenericOverviewHeading(matchedHeading)) return baseHref;

	const clean = stripInlineMarkdownHeading(matchedHeading).replace(/^#+/, '').trim();
	if (!clean) return baseHref;

	const directId =
		REPORT_HEADING_ID_MAP.get(clean.toLowerCase()) ||
		REPORT_HEADING_ID_MAP.get(normalizeHeadingKey(clean));

	if (directId) {
		const candidate = `${baseHref}#${encodeURIComponent(directId)}`;
		return isSafeInternalPath(candidate) ? candidate : baseHref;
	}

	const chapterPrefixMatch = clean.match(/^(\d+)\.\s+/);
	if (chapterPrefixMatch) {
		const byNumber = REPORT_SECTIONS.find(
			(section) => Number(section?.number) === Number(chapterPrefixMatch[1])
		);
		if (byNumber?.id) {
			const candidate = `${baseHref}#${encodeURIComponent(String(byNumber.id))}`;
			return isSafeInternalPath(candidate) ? candidate : baseHref;
		}
	}

	return baseHref;
}

/**
 * Resolves a markdown guide heading into its rendered heading `id`, omitting generic
 * `Overview` hashes and matching `extractMarkdownHeadings` / `slugifyHeading` rules.
 *
 * @param {Record<string, any> | null | undefined} article
 * @param {string} matchedHeading
 * @returns {string}
 */
export function resolveMarkdownSectionId(article, matchedHeading) {
	if (isGenericOverviewHeading(matchedHeading)) return '';

	const cleanHeading = stripInlineMarkdownHeading(matchedHeading);
	if (!cleanHeading) return '';

	const bodyMarkdown = safeTrim(article?.body_markdown ?? article?.bodyMarkdown);
	if (bodyMarkdown) {
		const headings = extractMarkdownHeadings(bodyMarkdown);
		const exact = headings.find((entry) => entry.text.toLowerCase() === cleanHeading.toLowerCase());
		if (exact?.id && exact.id.toLowerCase() !== 'overview') {
			return exact.id;
		}
	}

	const singleLineHeading = cleanHeading.replace(/[\r\n]+/g, ' ').trim();
	const extracted = singleLineHeading ? extractMarkdownHeadings(`## ${singleLineHeading}`) : [];
	const slug = extracted[0]?.id || '';
	if (!slug || slug === 'overview') return '';
	return slug;
}

/**
 * Maps a Learn article (or slug string) and optional `matched_heading` to a validated
 * safe internal path (`/learn/<slug>`, `/learn/<slug>#<id>`, or
 * `/learn/safe-passing-laws?state=<code>#<slug>`).
 *
 * @param {Record<string, any> | string | null | undefined} articleOrSlug
 * @param {string | null | undefined} [matchedHeading]
 * @returns {string}
 */
export function resolveLearnSectionHref(articleOrSlug, matchedHeading = '') {
	const article =
		articleOrSlug && typeof articleOrSlug === 'object' ? articleOrSlug : { slug: articleOrSlug };
	const rawSlug = safeTrim(article?.slug);
	const isSafePassing = isSafePassingLawsTarget(article, rawSlug);
	const isSafetyReport = isSafetyReportTarget(article, rawSlug);

	const canonicalSlug = isSafePassing
		? SAFE_PASSING_LAWS_SLUG
		: isSafetyReport
			? SAFETY_REPORT_SLUG
			: rawSlug;

	if (!canonicalSlug || PLACEHOLDER_LEARN_SLUG_PATTERN.test(canonicalSlug)) {
		return '';
	}

	const baseHref = `/learn/${encodeURIComponent(canonicalSlug)}`;
	if (!isSafeInternalPath(baseHref)) {
		return '';
	}

	const heading = safeTrim(matchedHeading ?? article?.matched_heading);
	if (!heading || isGenericOverviewHeading(heading)) {
		return baseHref;
	}

	let candidate = baseHref;
	if (isSafePassing) {
		candidate = resolveSafePassingLawSectionHref(heading);
	} else if (isSafetyReport) {
		candidate = resolveSafetyReportSectionHref(heading);
	} else {
		const sectionId = resolveMarkdownSectionId(article, heading);
		if (sectionId) {
			candidate = `${baseHref}#${encodeURIComponent(sectionId)}`;
		}
	}

	if (isSafeInternalPath(candidate)) {
		return candidate;
	}
	return baseHref;
}
