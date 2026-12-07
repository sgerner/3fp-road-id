const US_STATE_OPTIONS_INTERNAL = [
	{ code: 'AL', name: 'Alabama' },
	{ code: 'AK', name: 'Alaska' },
	{ code: 'AZ', name: 'Arizona' },
	{ code: 'AR', name: 'Arkansas' },
	{ code: 'CA', name: 'California' },
	{ code: 'CO', name: 'Colorado' },
	{ code: 'CT', name: 'Connecticut' },
	{ code: 'DE', name: 'Delaware' },
	{ code: 'FL', name: 'Florida' },
	{ code: 'GA', name: 'Georgia' },
	{ code: 'HI', name: 'Hawaii' },
	{ code: 'ID', name: 'Idaho' },
	{ code: 'IL', name: 'Illinois' },
	{ code: 'IN', name: 'Indiana' },
	{ code: 'IA', name: 'Iowa' },
	{ code: 'KS', name: 'Kansas' },
	{ code: 'KY', name: 'Kentucky' },
	{ code: 'LA', name: 'Louisiana' },
	{ code: 'ME', name: 'Maine' },
	{ code: 'MD', name: 'Maryland' },
	{ code: 'MA', name: 'Massachusetts' },
	{ code: 'MI', name: 'Michigan' },
	{ code: 'MN', name: 'Minnesota' },
	{ code: 'MS', name: 'Mississippi' },
	{ code: 'MO', name: 'Missouri' },
	{ code: 'MT', name: 'Montana' },
	{ code: 'NE', name: 'Nebraska' },
	{ code: 'NV', name: 'Nevada' },
	{ code: 'NH', name: 'New Hampshire' },
	{ code: 'NJ', name: 'New Jersey' },
	{ code: 'NM', name: 'New Mexico' },
	{ code: 'NY', name: 'New York' },
	{ code: 'NC', name: 'North Carolina' },
	{ code: 'ND', name: 'North Dakota' },
	{ code: 'OH', name: 'Ohio' },
	{ code: 'OK', name: 'Oklahoma' },
	{ code: 'OR', name: 'Oregon' },
	{ code: 'PA', name: 'Pennsylvania' },
	{ code: 'RI', name: 'Rhode Island' },
	{ code: 'SC', name: 'South Carolina' },
	{ code: 'SD', name: 'South Dakota' },
	{ code: 'TN', name: 'Tennessee' },
	{ code: 'TX', name: 'Texas' },
	{ code: 'UT', name: 'Utah' },
	{ code: 'VT', name: 'Vermont' },
	{ code: 'VA', name: 'Virginia' },
	{ code: 'WA', name: 'Washington' },
	{ code: 'WV', name: 'West Virginia' },
	{ code: 'WI', name: 'Wisconsin' },
	{ code: 'WY', name: 'Wyoming' },
	{ code: 'DC', name: 'District of Columbia' },
	{ code: 'PR', name: 'Puerto Rico' }
];

export const US_STATE_OPTIONS = [...US_STATE_OPTIONS_INTERNAL];

/** @type {Record<string, string[]>} */
export const DIRECTORY_STATES_BY_COUNTRY = {
	US: US_STATE_OPTIONS.map((entry) => entry.code),
	CA: ['AB', 'BC', 'MB', 'NB', 'NL', 'NT', 'NS', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'],
	AU: ['ACT', 'NSW', 'NT', 'QLD', 'SA', 'TAS', 'VIC', 'WA']
};

const US_STATE_CODE_SET = new Set(US_STATE_OPTIONS.map((entry) => entry.code));
const US_STATE_NAME_BY_CODE = new Map(US_STATE_OPTIONS.map((entry) => [entry.code, entry.name]));
const US_STATE_CODE_BY_NAME = new Map(
	US_STATE_OPTIONS.map((entry) => [normalizeKey(entry.name), entry.code])
);

function normalizeKey(value) {
	return String(value ?? '')
		.trim()
		.toLowerCase()
		.replace(/[\s.-]+/g, ' ');
}

export function normalizeUsStateCode(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return '';

	const asCode = raw.toUpperCase().replace(/[^A-Z]/g, '');
	if (asCode.length === 2 && US_STATE_CODE_SET.has(asCode)) return asCode;

	const byName = US_STATE_CODE_BY_NAME.get(normalizeKey(raw));
	return byName || '';
}

/**
 * @param {unknown} query
 * @param {Array<{ code: string; name: string }>} [options]
 * @returns {Array<{ code: string; name: string }>}
 */
export function filterUsStateOptions(query, options = US_STATE_OPTIONS) {
	const list = Array.isArray(options) ? options : US_STATE_OPTIONS;
	const raw = String(query ?? '').trim();
	if (!raw) return [...list];

	const normalizedQuery = normalizeKey(raw);
	if (!normalizedQuery) return [...list];

	const labelPartsMatch = raw.match(/^([a-zA-Z]{1,2})\s*[-–—]\s*(.*)$/);
	const normalizedLabelQuery = labelPartsMatch
		? `${labelPartsMatch[1].toLowerCase()} - ${normalizeKey(labelPartsMatch[2])}`.trim()
		: '';

	/** @type {Array<{ entry: { code: string; name: string }; rank: number; index: number }>} */
	const matches = [];

	for (let index = 0; index < list.length; index += 1) {
		const entry = list[index];
		const codeLower = String(entry?.code ?? '').toLowerCase();
		const nameKey = normalizeKey(entry?.name);
		const labelKey = `${codeLower} - ${nameKey}`;
		const combinedKey = `${codeLower} ${nameKey}`;

		let rank = -1;
		if (codeLower === normalizedQuery) {
			rank = 0;
		} else if (
			nameKey === normalizedQuery ||
			labelKey === normalizedQuery ||
			combinedKey === normalizedQuery ||
			(normalizedLabelQuery && labelKey === normalizedLabelQuery)
		) {
			rank = 1;
		} else if (
			codeLower.startsWith(normalizedQuery) ||
			nameKey.startsWith(normalizedQuery) ||
			labelKey.startsWith(normalizedQuery) ||
			(normalizedLabelQuery && labelKey.startsWith(normalizedLabelQuery))
		) {
			rank = 2;
		} else if (nameKey.split(' ').some((word) => word.startsWith(normalizedQuery))) {
			rank = 3;
		} else if (
			combinedKey.includes(normalizedQuery) ||
			labelKey.includes(normalizedQuery) ||
			(normalizedLabelQuery && labelKey.includes(normalizedLabelQuery))
		) {
			rank = 4;
		}

		if (rank !== -1) {
			matches.push({ entry, rank, index });
		}
	}

	matches.sort((a, b) => a.rank - b.rank || a.index - b.index);
	return matches.map((item) => item.entry);
}

/**
 * @param {unknown} value
 * @param {{ commit?: boolean; highlightedCode?: unknown }} [options]
 * @returns {string}
 */
export function resolveUsStateCode(value, { commit = false, highlightedCode = '' } = {}) {
	const raw = String(value ?? '').trim();

	if (commit && highlightedCode) {
		const normalizedHighlight = normalizeUsStateCode(highlightedCode);
		if (normalizedHighlight) {
			if (!raw) return normalizedHighlight;
			const matchingCodes = filterUsStateOptions(raw).map((entry) => entry.code);
			if (matchingCodes.includes(normalizedHighlight)) {
				return normalizedHighlight;
			}
		}
	}

	if (!raw) return '';

	const exact = normalizeUsStateCode(raw);
	if (exact) {
		if (!commit && raw.length <= 2 && raw !== exact) {
			return '';
		}
		return exact;
	}

	const labelMatch = raw.match(/^([a-zA-Z]{2})\s*[-–—]\s*(.+)$/);
	if (labelMatch) {
		const codeFromLabel = normalizeUsStateCode(labelMatch[1]);
		const suffixCode = resolveUsStateCode(labelMatch[2], { commit });
		if (codeFromLabel && codeFromLabel === suffixCode) {
			return codeFromLabel;
		}
	}

	if (!commit) return '';

	const normalizedPrefix = normalizeKey(raw);
	if (normalizedPrefix.length < 2) return '';

	const prefixMatches = US_STATE_OPTIONS.filter((entry) =>
		normalizeKey(entry.name).startsWith(normalizedPrefix)
	);
	return prefixMatches.length === 1 ? prefixMatches[0].code : '';
}

export function getUsStateName(code) {
	const normalized = normalizeUsStateCode(code);
	return normalized ? US_STATE_NAME_BY_CODE.get(normalized) || '' : '';
}
