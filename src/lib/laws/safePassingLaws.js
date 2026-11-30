import { getUsStateName, normalizeUsStateCode } from '#lib/geo/usStates.js';
import {
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED,
	THREE_FEET_LAWS_NATIONAL_SOURCES,
	THREE_FEET_LAWS_SOURCE_FILE,
	THREE_FEET_LAW_STATUS_LABELS
} from '#lib/microsites/laws.js';

/**
 * @typedef {Object} SafePassingLawSource
 * @property {string} label
 * @property {string} url
 */

/**
 * @typedef {Object} SafePassingLawEntry
 * @property {string} state
 * @property {string | number | null} passed
 * @property {number | null} ranking
 * @property {string} status
 * @property {string} distance
 * @property {string} statute
 * @property {string} summary
 * @property {string} sourceLabel
 * @property {string} sourceUrl
 * @property {readonly SafePassingLawSource[]} [additionalSources]
 */

/**
 * @typedef {'all' | 'rule' | 'no-specific-law'} SafePassingLawStatusFilter
 */

/**
 * @typedef {{ all: number, rule: number, noSpecificLaw: number, 'no-specific-law': number }} SafePassingLawCounts
 */

const QUERY_STOPWORDS = new Set([
	'a',
	'an',
	'and',
	'are',
	'about',
	'at',
	'by',
	'current',
	'do',
	'does',
	'for',
	'from',
	'have',
	'how',
	'in',
	'is',
	'it',
	'me',
	'my',
	'near',
	'around',
	'of',
	'on',
	'or',
	'show',
	'tell',
	'the',
	'their',
	'there',
	'to',
	'us',
	'what',
	'where',
	'which',
	'with'
]);

const DIRECTORY_WRAPPER_TOKENS = new Set([
	'bicycle',
	'bicycles',
	'bicyclist',
	'bicyclists',
	'bike',
	'bikes',
	'buffer',
	'buffers',
	'citation',
	'citations',
	'clearance',
	'code',
	'cyclist',
	'cyclists',
	'directory',
	'distance',
	'distances',
	'driver',
	'drivers',
	'jurisdiction',
	'jurisdictions',
	'law',
	'laws',
	'legal',
	'local',
	'lookup',
	'minimum',
	'motorist',
	'motorists',
	'overtake',
	'overtaking',
	'pass',
	'passing',
	'requirement',
	'requirements',
	'rider',
	'riders',
	'rule',
	'rules',
	'safe',
	'safer',
	'safety',
	'space',
	'state',
	'states',
	'statute',
	'statutes'
]);

/**
 * Normalize punctuation and collapse whitespace for fuzzy statute/state matching.
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeLawSearchText(value) {
	return String(value ?? '')
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Return true when a jurisdiction name or alias refers to Washington, D.C. / District of Columbia.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isDcJurisdiction(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return false;
	if (normalizeUsStateCode(raw) === 'DC') return true;
	return /^(?:washington\s*,?\s*d\.?\s*c\.?|d\.?\s*c\.?)$/i.test(raw);
}

/**
 * Normalize a status filter parameter from URL or UI state.
 *
 * @param {unknown} value
 * @returns {SafePassingLawStatusFilter}
 */
export function normalizeLawStatusFilter(value) {
	const clean = String(value ?? '')
		.trim()
		.toLowerCase();
	if (clean === 'rule' || clean === 'passing-rule' || clean === 'specific') {
		return 'rule';
	}
	if (clean === 'no-specific-law' || clean === 'none' || clean === 'no-specific-distance') {
		return 'no-specific-law';
	}
	return 'all';
}

/**
 * Return the human-readable status label for a jurisdiction entry.
 *
 * @param {string} status
 * @returns {string}
 */
export function getSafePassingLawStatusLabel(status) {
	const labels = /** @type {Record<string, string>} */ (THREE_FEET_LAW_STATUS_LABELS);
	return labels[status] || 'Reference entry';
}

/**
 * Return all official citation links (primary statute source + any additional official handbooks/guides) for a jurisdiction entry.
 *
 * @param {SafePassingLawEntry} law
 * @returns {SafePassingLawSource[]}
 */
export function getSafePassingLawSources(law) {
	/** @type {SafePassingLawSource[]} */
	const sources = [];
	if (law?.sourceLabel && law?.sourceUrl) {
		sources.push({ label: law.sourceLabel, url: law.sourceUrl });
	}
	if (Array.isArray(law?.additionalSources)) {
		for (const extra of law.additionalSources) {
			if (extra?.label && extra?.url) {
				sources.push({ label: extra.label, url: extra.url });
			}
		}
	}
	return sources;
}

/**
 * Compute total, specific-rule, and no-specific-law counts across entries.
 *
 * @param {readonly SafePassingLawEntry[]} [entries]
 * @returns {SafePassingLawCounts}
 */
export function computeSafePassingLawCounts(entries = THREE_FEET_LAWS) {
	const list = Array.isArray(entries) ? entries : THREE_FEET_LAWS;
	const noSpecificLaw = list.filter((law) => law.status === 'no-specific-law').length;
	const rule = list.length - noSpecificLaw;
	return {
		all: list.length,
		rule,
		noSpecificLaw,
		'no-specific-law': noSpecificLaw
	};
}

/**
 * Build expanded searchable aliases for a jurisdiction law entry.
 *
 * @param {SafePassingLawEntry} law
 * @returns {string}
 */
function buildLawSearchAliases(law) {
	const stateCode = isDcJurisdiction(law.state) ? 'DC' : normalizeUsStateCode(law.state);
	const statusLabel = getSafePassingLawStatusLabel(law.status);
	const combined = `${law.distance} ${law.summary}`.toLowerCase();
	/** @type {string[]} */
	const aliases = [statusLabel];
	if (stateCode) {
		aliases.push(stateCode.toLowerCase());
		if (stateCode === 'DC') {
			aliases.push('district of columbia', 'washington dc', 'washington d c', 'd c');
		}
	}
	if (/\b(?:3\s*feet|three\s*feet)\b/i.test(combined)) {
		aliases.push('3 feet', '3 foot', 'three feet', 'three foot', '3ft', '3 ft');
	}
	if (/\b(?:4\s*feet|four\s*feet)\b/i.test(combined)) {
		aliases.push('4 feet', '4 foot', 'four feet', 'four foot', '4ft', '4 ft');
	}
	if (/\b(?:5\s*feet|five\s*feet)\b/i.test(combined)) {
		aliases.push('5 feet', '5 foot', 'five feet', 'five foot', '5ft', '5 ft');
	}
	if (/\b(?:2\s*feet|two\s*feet)\b/i.test(combined)) {
		aliases.push('2 feet', '2 foot', 'two feet', 'two foot', '2ft', '2 ft');
	}
	if (law.status === 'no-specific-law') {
		aliases.push('no specific passing law', 'no specific distance', 'general care');
	}
	return aliases.join(' ');
}

/**
 * Extract explicit foot-distance constraint from a search query if present.
 *
 * @param {string} rawQuery
 * @returns {RegExp | null}
 */
function extractDistanceConstraint(rawQuery) {
	const text = String(rawQuery ?? '').toLowerCase();
	if (/\b(?:3|three)\s*(?:-\s*)?(?:foot|feet|ft)\b/.test(text)) {
		return /\b(?:3\s*feet|three\s*feet)\b/i;
	}
	if (/\b(?:4|four)\s*(?:-\s*)?(?:foot|feet|ft)\b/.test(text)) {
		return /\b(?:4\s*feet|four\s*feet)\b/i;
	}
	if (/\b(?:5|five)\s*(?:-\s*)?(?:foot|feet|ft)\b/.test(text)) {
		return /\b(?:5\s*feet|five\s*feet)\b/i;
	}
	if (/\b(?:2|two)\s*(?:-\s*)?(?:foot|feet|ft)\b/.test(text)) {
		return /\b(?:2\s*feet|two\s*feet)\b/i;
	}
	return null;
}

/**
 * Filter safe-passing law entries by status and query string.
 *
 * @param {readonly SafePassingLawEntry[]} [entries]
 * @param {{ query?: string, status?: string }} [options]
 * @returns {SafePassingLawEntry[]}
 */
export function filterSafePassingLaws(entries = THREE_FEET_LAWS, options = {}) {
	const list = Array.isArray(entries) ? entries : THREE_FEET_LAWS;
	const normalizedStatus = normalizeLawStatusFilter(options.status);
	const rawQuery = String(options.query ?? '').trim();
	const statusFiltered = list.filter((law) => {
		if (normalizedStatus === 'rule') return law.status !== 'no-specific-law';
		if (normalizedStatus === 'no-specific-law') return law.status === 'no-specific-law';
		return true;
	});

	if (!rawQuery) {
		return statusFiltered;
	}

	const rawLower = rawQuery.toLowerCase();
	const normalizedQuery = normalizeLawSearchText(rawQuery);
	if (!normalizedQuery) {
		return statusFiltered;
	}

	// Exact US state name, 2-letter abbreviation, or D.C. alias check (e.g. "Pennsylvania", "PA", "Virginia", "DC", "Washington, D.C.", "washington, d.c.")
	const directStateCode = isDcJurisdiction(rawQuery) ? 'DC' : normalizeUsStateCode(rawQuery);
	if (directStateCode) {
		if (directStateCode === 'DC') {
			return statusFiltered.filter((law) => isDcJurisdiction(law.state));
		}
		const targetStateName = getUsStateName(directStateCode).toLowerCase();
		return statusFiltered.filter((law) => law.state.toLowerCase() === targetStateName);
	}

	const distanceConstraint = extractDistanceConstraint(rawQuery);
	const queryWithCanonicalDc = rawQuery
		.replace(/\bwashington\s*,?\s*d\.?\s*c\.?(?=$|[^a-z0-9])/gi, ' district of columbia ')
		.replace(/(?:^|([^a-z0-9]))d\.\s*c\.?(?=$|[^a-z0-9])/gi, '$1 dc ');
	const queryWithoutDistancePhrase = normalizeLawSearchText(
		queryWithCanonicalDc.replace(
			/\b(?:2|two|3|three|4|four|5|five)\s*(?:-\s*)?(?:foot|feet|ft)\b/gi,
			' '
		)
	);
	const rawTokens = queryWithoutDistancePhrase.split(' ').filter(Boolean);
	const meaningfulTokens = rawTokens.filter((token) => !QUERY_STOPWORDS.has(token));
	const specificTokens = meaningfulTokens.filter((token) => !DIRECTORY_WRAPPER_TOKENS.has(token));
	const asksForNoSpecificLaw = /\bno\s+specific\b|\bwithout\s+(?:a\s+)?specific\b/.test(
		normalizedQuery
	);

	return statusFiltered.filter((law) => {
		const aliases = buildLawSearchAliases(law);
		const sourceLabels = getSafePassingLawSources(law)
			.map((source) => source.label)
			.join(' ');
		const rawHaystack = [
			law.state,
			law.distance,
			law.statute,
			law.summary,
			law.passed,
			sourceLabels,
			aliases
		]
			.filter(Boolean)
			.join(' ')
			.toLowerCase();

		if (rawHaystack.includes(rawLower)) {
			return true;
		}

		const normalizedHaystack = normalizeLawSearchText(rawHaystack);
		if (normalizedHaystack.includes(normalizedQuery)) {
			return true;
		}

		if (asksForNoSpecificLaw && law.status !== 'no-specific-law') {
			return false;
		}

		if (distanceConstraint && !distanceConstraint.test(`${law.distance} ${law.summary}`)) {
			return false;
		}

		if (specificTokens.length > 0) {
			return specificTokens.every((token) =>
				token === 'dc'
					? /(?:^|\s)dc(?:\s|$)/.test(normalizedHaystack)
					: normalizedHaystack.includes(token)
			);
		}

		if (distanceConstraint || asksForNoSpecificLaw || meaningfulTokens.length > 0) {
			return true;
		}

		return false;
	});
}

/**
 * Extract specific jurisdiction entries mentioned in a natural-language question.
 *
 * @param {string} text
 * @param {readonly SafePassingLawEntry[]} [entries]
 * @returns {SafePassingLawEntry[]}
 */
export function findMatchingSafePassingLaws(text, entries = THREE_FEET_LAWS) {
	const list = Array.isArray(entries) ? entries : THREE_FEET_LAWS;
	const raw = String(text ?? '').trim();
	if (!raw) return [];

	const normalized = normalizeLawSearchText(raw);
	/** @type {SafePassingLawEntry[]} */
	const matched = [];
	const seen = new Set();

	const hasDcMention =
		/\bdistrict\s+of\s+columbia\b/.test(normalized) ||
		/\bwashington\s+d\s*c\b/.test(normalized) ||
		/(?:^|[^a-z0-9])d\.\s*c\.?(?=$|[^a-z0-9])/i.test(raw) ||
		/\bdc\b/i.test(raw);
	if (hasDcMention) {
		const dcEntry = list.find((law) => isDcJurisdiction(law.state));
		if (dcEntry) {
			seen.add(dcEntry.state);
			matched.push(dcEntry);
		}
	}

	const sortedByLength = [...list].sort((a, b) => b.state.length - a.state.length);
	let remainingNormalized = normalized;
	if (hasDcMention) {
		remainingNormalized = remainingNormalized
			.replace(/\bwashington\s+d\s*c\b/g, ' ')
			.replace(/\bdistrict\s+of\s+columbia\b/g, ' ');
	}

	for (const law of sortedByLength) {
		if (seen.has(law.state)) continue;
		const stateNorm = normalizeLawSearchText(law.state);
		const pattern = new RegExp(`(?:^|\\s)${stateNorm}(?:\\s|$)`);
		if (pattern.test(remainingNormalized)) {
			seen.add(law.state);
			matched.push(law);
			remainingNormalized = remainingNormalized.replace(pattern, ' ');
		}
	}

	if (matched.length === 0) {
		const codeMatches = raw.matchAll(/(?:,\s*|\bin\s+)([A-Z]{2})\b/g);
		for (const match of codeMatches) {
			const code = normalizeUsStateCode(match[1]);
			const stateName = code ? getUsStateName(code) : '';
			const entry = stateName ? list.find((law) => law.state === stateName) : null;
			if (entry && !seen.has(entry.state)) {
				seen.add(entry.state);
				matched.push(entry);
			}
		}
	}

	return matched;
}

export {
	THREE_FEET_LAWS,
	THREE_FEET_LAWS_LAST_REVIEWED,
	THREE_FEET_LAWS_NATIONAL_SOURCES,
	THREE_FEET_LAWS_SOURCE_FILE,
	THREE_FEET_LAW_STATUS_LABELS
};
