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

/** @type {ReadonlyArray<readonly [number, number, string]>} */
const US_ZIP_PREFIX_RANGES = [
	[5, 5, 'NY'],
	[10, 27, 'MA'],
	[28, 29, 'RI'],
	[30, 38, 'NH'],
	[39, 49, 'ME'],
	[50, 54, 'VT'],
	[55, 55, 'MA'],
	[56, 59, 'VT'],
	[60, 69, 'CT'],
	[70, 89, 'NJ'],
	[100, 149, 'NY'],
	[150, 196, 'PA'],
	[197, 199, 'DE'],
	[200, 200, 'DC'],
	[201, 201, 'VA'],
	[202, 205, 'DC'],
	[206, 212, 'MD'],
	[214, 219, 'MD'],
	[220, 246, 'VA'],
	[247, 268, 'WV'],
	[270, 289, 'NC'],
	[290, 299, 'SC'],
	[300, 319, 'GA'],
	[320, 339, 'FL'],
	[341, 342, 'FL'],
	[344, 344, 'FL'],
	[346, 347, 'FL'],
	[349, 349, 'FL'],
	[350, 352, 'AL'],
	[354, 369, 'AL'],
	[370, 385, 'TN'],
	[386, 397, 'MS'],
	[398, 399, 'GA'],
	[400, 418, 'KY'],
	[420, 427, 'KY'],
	[430, 459, 'OH'],
	[460, 479, 'IN'],
	[480, 499, 'MI'],
	[500, 516, 'IA'],
	[520, 528, 'IA'],
	[530, 532, 'WI'],
	[534, 535, 'WI'],
	[537, 549, 'WI'],
	[550, 551, 'MN'],
	[553, 567, 'MN'],
	[569, 569, 'DC'],
	[570, 577, 'SD'],
	[580, 588, 'ND'],
	[590, 599, 'MT'],
	[600, 620, 'IL'],
	[622, 629, 'IL'],
	[630, 631, 'MO'],
	[633, 641, 'MO'],
	[644, 658, 'MO'],
	[660, 662, 'KS'],
	[664, 679, 'KS'],
	[680, 681, 'NE'],
	[683, 693, 'NE'],
	[700, 701, 'LA'],
	[703, 708, 'LA'],
	[710, 714, 'LA'],
	[716, 729, 'AR'],
	[730, 731, 'OK'],
	[733, 733, 'TX'],
	[734, 741, 'OK'],
	[743, 749, 'OK'],
	[750, 770, 'TX'],
	[772, 799, 'TX'],
	[800, 816, 'CO'],
	[820, 831, 'WY'],
	[832, 838, 'ID'],
	[840, 847, 'UT'],
	[850, 853, 'AZ'],
	[855, 857, 'AZ'],
	[859, 860, 'AZ'],
	[863, 865, 'AZ'],
	[870, 875, 'NM'],
	[877, 884, 'NM'],
	[885, 885, 'TX'],
	[889, 891, 'NV'],
	[893, 895, 'NV'],
	[897, 898, 'NV'],
	[900, 908, 'CA'],
	[910, 928, 'CA'],
	[930, 961, 'CA'],
	[967, 968, 'HI'],
	[970, 979, 'OR'],
	[980, 986, 'WA'],
	[988, 994, 'WA'],
	[995, 999, 'AK']
];

/** @type {Map<string, string>} */
const US_STATE_CODE_BY_ZIP_PREFIX = (() => {
	/** @type {Map<string, string>} */
	const map = new Map();
	for (const [start, end, stateCode] of US_ZIP_PREFIX_RANGES) {
		for (let prefix = start; prefix <= end; prefix += 1) {
			map.set(String(prefix).padStart(3, '0'), stateCode);
		}
	}
	return map;
})();

/**
 * Resolves a 5-digit US ZIP code (or ZIP+4) to a 50-state or D.C. code,
 * ignoring unassigned, military (APO/FPO/DPO), and territorial prefixes.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function resolveUsStateCodeFromZip(value) {
	const raw = String(value ?? '').trim();
	const match = raw.match(/^(\d{5})(?:-\d{4})?$/);
	if (!match) return '';
	const zip5 = match[1];
	if (zip5 === '96799') return '';
	return US_STATE_CODE_BY_ZIP_PREFIX.get(zip5.slice(0, 3)) || '';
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
