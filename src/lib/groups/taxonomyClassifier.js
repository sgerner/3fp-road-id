/**
 * Shared taxonomy classifier, alias normalizer, hybrid PostgREST query translator,
 * and runtime fallback tag/badge resolver covering all 27 canonical group taxonomy options.
 */

/** @internal */
export const TAXONOMY_FACET_KEYS = /** @type {const} */ ([
	'group_types',
	'riding_disciplines',
	'audience_focuses',
	'skill_levels'
]);

/**
 * @typedef {'group_types' | 'riding_disciplines' | 'audience_focuses' | 'skill_levels'} TaxonomyFacetKey
 */

/**
 * @typedef {{
 *   column: 'name' | 'tagline' | 'description' | 'skill_levels_description';
 *   pattern: string;
 * }} TaxonomyIlikeClause
 */

/**
 * @typedef {{
 *   facet: TaxonomyFacetKey;
 *   name: string;
 *   slug: string;
 *   isDefaultSocialType?: boolean;
 *   aliases: string[];
 *   searchDocumentTerms: string[];
 *   ilikeClauses?: TaxonomyIlikeClause[];
 * }} CanonicalTaxonomyDefinition
 */

/** @type {Record<TaxonomyFacetKey, CanonicalTaxonomyDefinition[]>} */
export const CANONICAL_TAXONOMY_DEFINITIONS = {
	group_types: [
		{
			facet: 'group_types',
			name: 'Racing',
			slug: 'racing',
			aliases: [
				'team',
				'race team',
				'racing team',
				'cycling team',
				'velo team',
				'competitive',
				'competitive cycling',
				'race'
			],
			searchDocumentTerms: [
				'racing',
				'race team',
				'racing team',
				'cycling team',
				'criterium',
				'time trial',
				'road race',
				'cyclocross race',
				'velodrome'
			]
		},
		{
			facet: 'group_types',
			name: 'Advocacy',
			slug: 'advocacy',
			aliases: [
				'advocacy organization',
				'bicycle advocacy',
				'bike advocacy',
				'coalition',
				'bicycle coalition',
				'bike coalition',
				'alliance',
				'safe streets',
				'nonprofit advocacy'
			],
			searchDocumentTerms: [
				'advocacy',
				'advocate',
				'advocates',
				'coalition',
				'safe streets',
				'complete streets',
				'bike lanes',
				'bicycle friendly',
				'vision zero',
				'legislation',
				'infrastructure'
			],
			ilikeClauses: [{ column: 'name', pattern: 'coalition' }]
		},
		{
			facet: 'group_types',
			name: 'Bike Mechanic',
			slug: 'bike-mechanic',
			aliases: [
				'mechanic',
				'mechanics',
				'bike kitchen',
				'bicycle kitchen',
				'bike co-op',
				'bike coop',
				'bicycle co-op',
				'bicycle coop',
				'community bike shop',
				'bike collective',
				'bicycle collective',
				'repair',
				'bike repair',
				'diy bike',
				'wrenching'
			],
			searchDocumentTerms: [
				'bike mechanic',
				'bike mechanics',
				'bike kitchen',
				'bicycle kitchen',
				'bike coop',
				'bike co op',
				'bicycle coop',
				'bicycle co op',
				'bike collective',
				'bicycle collective',
				'community bike shop',
				'bike repair',
				'bicycle repair',
				'repair workshop',
				'open shop',
				'refurbish'
			]
		},
		{
			facet: 'group_types',
			name: 'Touring',
			slug: 'touring',
			aliases: [
				'randonneuring',
				'randonneurs',
				'randonneur',
				'bikepacking',
				'audax',
				'brevet',
				'long distance',
				'long-distance',
				'expedition'
			],
			searchDocumentTerms: [
				'touring',
				'bikepacking',
				'randonneuring',
				'randonneur',
				'randonneurs',
				'brevet',
				'brevets',
				'audax',
				'overnight ride',
				'multi day'
			]
		},
		{
			facet: 'group_types',
			name: 'Social',
			slug: 'social',
			isDefaultSocialType: true,
			aliases: [
				'club',
				'cycling club',
				'bike club',
				'bicycle club',
				'social group',
				'social ride',
				'social rides',
				'community',
				'community ride',
				'casual',
				'group ride',
				'recreational'
			],
			searchDocumentTerms: [
				'social',
				'social ride',
				'social rides',
				'casual ride',
				'casual rides',
				'community ride',
				'community rides',
				'coffee ride',
				'party pace',
				'pub ride',
				'brewery ride'
			]
		}
	],
	riding_disciplines: [
		{
			facet: 'riding_disciplines',
			name: 'Road Cycling',
			slug: 'road-cycling',
			aliases: [
				'road',
				'road bike',
				'road bikes',
				'road riding',
				'road ride',
				'paved',
				'tarmac',
				'paceline'
			],
			searchDocumentTerms: [
				'road cycling',
				'road bike',
				'road bikes',
				'road ride',
				'road rides',
				'road riding',
				'paceline',
				'peloton',
				'century ride',
				'criterium'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'Mountain Biking (MTB)',
			slug: 'mountain-biking',
			aliases: [
				'mtb',
				'mountain',
				'mountain bike',
				'mountain bikes',
				'mountain biking',
				'singletrack',
				'single-track',
				'trail',
				'trail riding',
				'off-road',
				'off road',
				'enduro',
				'downhill',
				'xc',
				'cross-country mtb'
			],
			searchDocumentTerms: [
				'mountain biking',
				'mountain bike',
				'mountain bikes',
				'mountain biker',
				'mountain bikers',
				'mtb',
				'singletrack',
				'single track',
				'trail riding',
				'trail stewardship',
				'nemba',
				'imba',
				'sorba',
				'jorba',
				'vmba',
				'cambr',
				'fatbike',
				'fat bike',
				'enduro'
			],
			ilikeClauses: [
				{ column: 'name', pattern: 'mtb' },
				{ column: 'tagline', pattern: 'mtb' }
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'Gravel Riding',
			slug: 'gravel-riding',
			aliases: [
				'gravel',
				'gravel bike',
				'gravel cycling',
				'mixed surface',
				'mixed-surface',
				'all-road',
				'all road',
				'unpaved',
				'dirt road'
			],
			searchDocumentTerms: [
				'gravel',
				'mixed surface',
				'all road',
				'dirt road',
				'dirt roads',
				'unpaved',
				'fire road',
				'fire roads'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'BMX',
			slug: 'bmx',
			aliases: ['bmx racing', 'freestyle bmx', 'pump track', 'dirt jump', 'dirt jumps'],
			searchDocumentTerms: ['bmx', 'pump track', 'dirt jump', 'dirt jumps', 'skatepark']
		},
		{
			facet: 'riding_disciplines',
			name: 'Cyclocross',
			slug: 'cyclocross',
			aliases: ['cx', 'cyclo-cross', 'cross race', 'cross racing'],
			searchDocumentTerms: [
				'cyclocross',
				'cyclo cross',
				'cross race',
				'cross racing',
				'cx race',
				'cx series'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'Commuting',
			slug: 'commuting',
			aliases: [
				'commuter',
				'commuters',
				'commute',
				'bike commute',
				'bike commuting',
				'utility',
				'utility cycling',
				'transportation',
				'active transportation',
				'bike to work'
			],
			searchDocumentTerms: [
				'commuting',
				'commuter',
				'commuters',
				'commute',
				'bike to work',
				'bike to school',
				'everyday riding',
				'active transportation',
				'utility cycling',
				'cargo bike'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'Bike Touring',
			slug: 'bike-touring',
			aliases: [
				'touring',
				'bicycle touring',
				'bikepacking',
				'randonneuring',
				'overnight',
				'credit card touring'
			],
			searchDocumentTerms: [
				'bike touring',
				'bicycle touring',
				'bikepacking',
				'touring',
				'randonneuring',
				'randonneur',
				'randonneurs',
				'brevet',
				'multi day'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'E-bike',
			slug: 'e-bike',
			aliases: [
				'ebike',
				'ebikes',
				'e-bikes',
				'e bike',
				'electric bike',
				'electric bikes',
				'electric bicycle',
				'pedal assist'
			],
			searchDocumentTerms: [
				'e bike',
				'e bikes',
				'ebike',
				'ebikes',
				'electric bike',
				'electric bikes',
				'electric bicycle',
				'pedal assist'
			]
		},
		{
			facet: 'riding_disciplines',
			name: 'Family/Kid-Friendly',
			slug: 'family-kid-friendly',
			aliases: [
				'family',
				'families',
				'family friendly',
				'family-friendly',
				'kid friendly',
				'kid-friendly',
				'kids',
				'children',
				'bike bus'
			],
			searchDocumentTerms: [
				'family',
				'families',
				'kid',
				'kids',
				'children',
				'parents',
				'stroller',
				'cargo bike',
				'bike bus',
				'all ages'
			],
			ilikeClauses: [{ column: 'description', pattern: 'family/kid' }]
		},
		{
			facet: 'riding_disciplines',
			name: 'Track Cycling',
			slug: 'track-cycling',
			aliases: ['track', 'velodrome', 'track racing', 'fixed gear track', 'keirin'],
			searchDocumentTerms: ['track cycling', 'track racing', 'velodrome', 'keirin']
		},
		{
			facet: 'riding_disciplines',
			name: 'Adaptive Cycling',
			slug: 'adaptive-cycling',
			aliases: [
				'adaptive',
				'handcycle',
				'handcycling',
				'paracycling',
				'para-cycling',
				'para cycling',
				'recumbent'
			],
			searchDocumentTerms: [
				'adaptive',
				'handcycle',
				'handcycles',
				'handcycling',
				'paracycling',
				'para cycling',
				'disability',
				'disabilities'
			]
		}
	],
	audience_focuses: [
		{
			facet: 'audience_focuses',
			name: 'Open to All',
			slug: 'open-to-all',
			aliases: [
				'all riders',
				'everyone',
				'everyone welcome',
				'all welcome',
				'all are welcome',
				'inclusive',
				'open to everyone'
			],
			searchDocumentTerms: [
				'open to all',
				'everyone is welcome',
				'everyone welcome',
				'all are welcome',
				'all riders welcome',
				'all cyclists',
				'inclusive',
				'welcoming'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'open to all' },
				{ column: 'skill_levels_description', pattern: 'everyone' }
			]
		},
		{
			facet: 'audience_focuses',
			name: 'Women-Only',
			slug: 'women-only',
			aliases: [
				'women',
				'womens',
				"women's",
				'woman',
				'women only',
				'femme',
				'femmes',
				'female',
				'ladies',
				'wtfnb',
				'ftwn-b',
				'ftwnb',
				'women/trans/femme',
				'non-men'
			],
			searchDocumentTerms: [
				'women',
				'womens',
				'woman',
				'femme',
				'femmes',
				'female',
				'ladies',
				'wtfnb',
				'ftwnb',
				'wtfb',
				'sisterhood'
			]
		},
		{
			facet: 'audience_focuses',
			name: 'LGBTQ+',
			slug: 'lgbtq-plus',
			aliases: [
				'lgbtq',
				'lgbtqia',
				'lgbtqia+',
				'lgbt',
				'queer',
				'pride',
				'trans',
				'non-binary',
				'nonbinary'
			],
			searchDocumentTerms: [
				'lgbtq',
				'lgbtqia',
				'lgbt',
				'queer',
				'pride',
				'trans',
				'transgender',
				'non binary',
				'nonbinary',
				'two spirit'
			],
			ilikeClauses: [
				{ column: 'description', pattern: 'lgbtq' },
				{ column: 'tagline', pattern: 'lgbtq' }
			]
		},
		{
			facet: 'audience_focuses',
			name: 'Youth',
			slug: 'youth',
			aliases: [
				'kids',
				'kid',
				'teen',
				'teens',
				'teenagers',
				'junior',
				'juniors',
				'nica',
				'student',
				'students',
				'high school',
				'middle school',
				'scholastic'
			],
			searchDocumentTerms: [
				'youth',
				'youths',
				'junior',
				'juniors',
				'teen',
				'teens',
				'student',
				'students',
				'high school',
				'middle school',
				'nica',
				'scholastic',
				'after school'
			]
		},
		{
			facet: 'audience_focuses',
			name: 'Seniors',
			slug: 'seniors',
			aliases: [
				'senior',
				'older adults',
				'older riders',
				'retirees',
				'retired',
				'50+',
				'55+',
				'60+',
				'aging'
			],
			searchDocumentTerms: [
				'senior',
				'seniors',
				'retiree',
				'retirees',
				'retired',
				'older adults',
				'older riders',
				'55 plus',
				'60 plus'
			]
		},
		{
			facet: 'audience_focuses',
			name: 'Beginner Friendly',
			slug: 'beginner-friendly',
			aliases: [
				'beginners',
				'beginner',
				'beginner-friendly',
				'new riders',
				'new rider',
				'newcomer',
				'newcomers',
				'novice',
				'novices',
				'learn to ride',
				'first ride'
			],
			searchDocumentTerms: [
				'beginner',
				'beginners',
				'novice',
				'novices',
				'new rider',
				'new riders',
				'first time',
				'first ride',
				'learn to ride',
				'casual pace',
				'easy pace'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'beginner' },
				{ column: 'skill_levels_description', pattern: 'novice' },
				{ column: 'skill_levels_description', pattern: 'new rider' },
				{ column: 'skill_levels_description', pattern: 'casual' }
			]
		},
		{
			facet: 'audience_focuses',
			name: 'No-Drop Rides',
			slug: 'no-drop-rides',
			aliases: [
				'no-drop',
				'no drop',
				'no drop ride',
				'no-drop ride',
				'nobody left behind',
				'no rider left behind',
				'regroup',
				'sweeper'
			],
			searchDocumentTerms: [
				'no drop',
				'nobody left behind',
				'no rider left behind',
				'no one left behind',
				'regroup',
				'sweeper'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'no-drop' },
				{ column: 'skill_levels_description', pattern: 'no drop' }
			]
		}
	],
	skill_levels: [
		{
			facet: 'skill_levels',
			name: 'Beginner',
			slug: 'beginner',
			aliases: [
				'beginners',
				'beginner friendly',
				'novice',
				'novices',
				'casual',
				'easy',
				'entry level',
				'entry-level',
				'new rider',
				'new riders',
				'd pace',
				'relaxed'
			],
			searchDocumentTerms: [
				'beginner',
				'beginners',
				'novice',
				'novices',
				'new rider',
				'new riders',
				'casual pace',
				'easy pace',
				'relaxed pace',
				'party pace',
				'learn to ride'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'beginner' },
				{ column: 'skill_levels_description', pattern: 'novice' },
				{ column: 'skill_levels_description', pattern: 'casual' },
				{ column: 'skill_levels_description', pattern: 'easy' },
				{ column: 'skill_levels_description', pattern: 'relaxed' },
				{ column: 'skill_levels_description', pattern: 'new rider' }
			]
		},
		{
			facet: 'skill_levels',
			name: 'Intermediate',
			slug: 'intermediate',
			aliases: [
				'moderate',
				'moderate pace',
				'b pace',
				'c pace',
				'steady',
				'conversational',
				'conversational pace',
				'fitness'
			],
			searchDocumentTerms: [
				'intermediate',
				'moderate pace',
				'steady pace',
				'b pace',
				'c pace',
				'conversational pace'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'intermediate' },
				{ column: 'skill_levels_description', pattern: 'moderate' },
				{ column: 'skill_levels_description', pattern: 'b pace' },
				{ column: 'skill_levels_description', pattern: 'c pace' },
				{ column: 'skill_levels_description', pattern: 'steady' }
			]
		},
		{
			facet: 'skill_levels',
			name: 'Advanced',
			slug: 'advanced',
			aliases: [
				'experienced',
				'fast',
				'fast pace',
				'a pace',
				'race pace',
				'drop ride',
				'competitive',
				'spirited',
				'expert'
			],
			searchDocumentTerms: [
				'advanced',
				'experienced riders',
				'fast pace',
				'a pace',
				'race pace',
				'drop ride',
				'drop rides',
				'competitive pace',
				'spirited pace'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'advanced' },
				{ column: 'skill_levels_description', pattern: 'experienced' },
				{ column: 'skill_levels_description', pattern: 'fast' },
				{ column: 'skill_levels_description', pattern: 'a pace' },
				{ column: 'skill_levels_description', pattern: 'race pace' },
				{ column: 'skill_levels_description', pattern: 'competitive' }
			]
		},
		{
			facet: 'skill_levels',
			name: 'All Levels',
			slug: 'all-levels',
			aliases: [
				'all skill levels',
				'all abilities',
				'all paces',
				'every level',
				'every skill level',
				'any skill level',
				'any level',
				'mixed levels',
				'all riders'
			],
			searchDocumentTerms: [
				'all levels',
				'all skill levels',
				'all abilities',
				'all paces',
				'every skill level',
				'any skill level',
				'all riders'
			],
			ilikeClauses: [
				{ column: 'skill_levels_description', pattern: 'all levels' },
				{ column: 'skill_levels_description', pattern: 'all skill' },
				{ column: 'skill_levels_description', pattern: 'all abilit' },
				{ column: 'skill_levels_description', pattern: 'all pace' },
				{ column: 'skill_levels_description', pattern: 'every level' },
				{ column: 'skill_levels_description', pattern: 'varying' }
			]
		}
	]
};

const SEARCH_DOCUMENT_COLUMNS = /** @type {const} */ ([
	'name',
	'tagline',
	'description',
	'membership_info',
	'service_area_description',
	'city',
	'state_region',
	'country',
	'zip_code',
	'specific_meeting_point_address'
]);

/**
 * @param {unknown} value
 */
function safeTrim(value) {
	return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

/**
 * @param {unknown} value
 */
function normalizeLookupKey(value) {
	return safeTrim(value)
		.toLowerCase()
		.replace(/['’]/g, '')
		.replace(/\+/g, ' plus ')
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

/** @type {Record<TaxonomyFacetKey, Map<string, CanonicalTaxonomyDefinition>>} */
const DEFINITION_LOOKUP_BY_FACET = {
	group_types: new Map(),
	riding_disciplines: new Map(),
	audience_focuses: new Map(),
	skill_levels: new Map()
};

for (const facet of TAXONOMY_FACET_KEYS) {
	const map = DEFINITION_LOOKUP_BY_FACET[facet];
	for (const def of CANONICAL_TAXONOMY_DEFINITIONS[facet]) {
		map.set(def.name.toLowerCase(), def);
		map.set(normalizeLookupKey(def.name), def);
		map.set(def.slug.toLowerCase(), def);
		map.set(normalizeLookupKey(def.slug), def);
		for (const alias of def.aliases) {
			const rawKey = alias.trim().toLowerCase();
			const normKey = normalizeLookupKey(alias);
			if (rawKey && !map.has(rawKey)) map.set(rawKey, def);
			if (normKey && !map.has(normKey)) map.set(normKey, def);
		}
	}
}

/**
 * Finds the canonical definition for a facet option name, slug, or alias.
 *
 * @param {TaxonomyFacetKey} facet
 * @param {unknown} rawValue
 * @param {{ strictCanonicalOnly?: boolean }} [options]
 * @returns {CanonicalTaxonomyDefinition | null}
 */
function findCanonicalTaxonomyDefinition(facet, rawValue, { strictCanonicalOnly = false } = {}) {
	const map = DEFINITION_LOOKUP_BY_FACET[facet];
	if (!map) return null;
	const trimmed = safeTrim(rawValue);
	if (!trimmed) return null;

	if (strictCanonicalOnly) {
		const lower = trimmed.toLowerCase();
		const norm = normalizeLookupKey(trimmed);
		for (const def of CANONICAL_TAXONOMY_DEFINITIONS[facet]) {
			if (
				def.name.toLowerCase() === lower ||
				def.slug.toLowerCase() === lower ||
				normalizeLookupKey(def.name) === norm ||
				normalizeLookupKey(def.slug) === norm
			) {
				return def;
			}
		}
		return null;
	}

	return map.get(trimmed.toLowerCase()) || map.get(normalizeLookupKey(trimmed)) || null;
}

/**
 * Normalizes a single raw category label or alias to its canonical option name.
 *
 * @internal
 * @param {TaxonomyFacetKey} facet
 * @param {unknown} rawLabel
 * @returns {string | null}
 */
export function normalizeTaxonomyCategoryName(facet, rawLabel) {
	const def = findCanonicalTaxonomyDefinition(facet, rawLabel);
	return def ? def.name : null;
}

/**
 * Normalizes an array of category labels/aliases to deduplicated canonical names.
 * When `catalogRows` is supplied, returns names matching `catalogRows` casing.
 *
 * @param {TaxonomyFacetKey} facet
 * @param {unknown[]} [rawLabels]
 * @param {Array<{ id?: number | string | null; name?: string | null }>} [catalogRows]
 * @returns {string[]}
 */
export function normalizeTaxonomyCategoryList(facet, rawLabels = [], catalogRows = []) {
	if (!Array.isArray(rawLabels)) return [];

	/** @type {Map<string, string>} */
	const catalogByLower = new Map();
	/** @type {Map<string, string>} */
	const catalogByNorm = new Map();
	for (const row of catalogRows || []) {
		const name = safeTrim(row?.name);
		if (!name) continue;
		catalogByLower.set(name.toLowerCase(), name);
		catalogByNorm.set(normalizeLookupKey(name), name);
	}

	/** @type {string[]} */
	const result = [];
	const seen = new Set();

	for (const item of rawLabels) {
		const trimmed = safeTrim(item);
		if (!trimmed) continue;

		const canonical = normalizeTaxonomyCategoryName(facet, trimmed);
		let resolved = canonical;
		if (catalogByLower.size > 0) {
			if (canonical) {
				resolved =
					catalogByLower.get(canonical.toLowerCase()) ||
					catalogByNorm.get(normalizeLookupKey(canonical)) ||
					null;
			} else {
				resolved =
					catalogByLower.get(trimmed.toLowerCase()) ||
					catalogByNorm.get(normalizeLookupKey(trimmed)) ||
					null;
			}
		}
		if (!resolved) continue;
		const key = resolved.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(resolved);
	}

	return result;
}

/**
 * Resolves normalized category names/aliases to sorted numeric catalog IDs.
 *
 * @param {TaxonomyFacetKey} facet
 * @param {unknown[]} [rawLabels]
 * @param {Array<{ id: number | string; name?: string | null }>} [catalogRows]
 * @returns {number[]}
 */
export function resolveTaxonomyCategoryIds(facet, rawLabels = [], catalogRows = []) {
	if (!Array.isArray(rawLabels) || !Array.isArray(catalogRows) || !catalogRows.length) {
		return [];
	}

	/** @type {Map<string, number>} */
	const idByName = new Map();
	for (const row of catalogRows) {
		const id = Number(row?.id);
		const name = safeTrim(row?.name);
		if (!Number.isFinite(id) || id <= 0 || !name) continue;
		idByName.set(name.toLowerCase(), id);
		idByName.set(normalizeLookupKey(name), id);
	}

	/** @type {Set<number>} */
	const ids = new Set();
	for (const raw of rawLabels) {
		const trimmed = safeTrim(raw);
		if (!trimmed) continue;
		const canonical = normalizeTaxonomyCategoryName(facet, trimmed);
		const target = canonical || trimmed;
		const matchedId =
			idByName.get(target.toLowerCase()) ?? idByName.get(normalizeLookupKey(target));
		if (matchedId !== undefined) {
			ids.add(matchedId);
		}
	}

	return Array.from(ids).sort((a, b) => a - b);
}

/**
 * Normalizes a 4-facet category object (e.g. from AI enrichment) to canonical names.
 *
 * @param {Record<string, any> | null | undefined} categories
 */
export function normalizeEnrichedCategories(categories = {}) {
	const src = categories && typeof categories === 'object' ? categories : {};
	return {
		group_types: normalizeTaxonomyCategoryList('group_types', src.group_types || []),
		audience_focuses: normalizeTaxonomyCategoryList('audience_focuses', src.audience_focuses || []),
		riding_disciplines: normalizeTaxonomyCategoryList(
			'riding_disciplines',
			src.riding_disciplines || []
		),
		skill_levels: normalizeTaxonomyCategoryList('skill_levels', src.skill_levels || [])
	};
}

/**
 * Builds the concatenated search document text mirroring PostgreSQL `groups_build_search_document`.
 *
 * @param {Record<string, any> | null | undefined} groupRow
 * @returns {string}
 */
function buildGroupSearchDocumentText(groupRow) {
	if (!groupRow || typeof groupRow !== 'object') return '';
	return SEARCH_DOCUMENT_COLUMNS.map((col) => safeTrim(groupRow[col])).join(' ');
}

/**
 * Tokenizes text into sequential position sets matching PostgreSQL `to_tsvector('simple', text)`
 * for ASCII alphanumeric and hyphen/slash tokens so in-memory hybrid counts have parity with
 * `search_document.wfts(simple)`.
 *
 * @param {string} rawText
 * @returns {Map<string, Set<number>>}
 */
function buildSimpleTsVectorPositions(rawText) {
	/** @type {Map<string, Set<number>>} */
	const positionsByToken = new Map();
	const lower = safeTrim(rawText).toLowerCase();
	if (!lower) return positionsByToken;

	const addTokenAt = (/** @type {string} */ token, /** @type {number} */ pos) => {
		if (!token) return;
		let bucket = positionsByToken.get(token);
		if (!bucket) {
			bucket = new Set();
			positionsByToken.set(token, bucket);
		}
		bucket.add(pos);
	};

	// Match contiguous word/hyphen/slash runs the way PostgreSQL's default parser groups lexemes:
	// - `a/b` stays a single file/path token (`a/b`) without emitting standalone `a` or `b`.
	// - `a-b` emits compound `a-b` at pos p, followed by subwords `a` at p+1, `b` at p+2.
	// - plain `[a-z0-9]+` emits at pos p.
	const runs =
		lower.match(/[\p{L}\p{N}\u200b-\u200d\ufeff]+(?:[-/][\p{L}\p{N}\u200b-\u200d\ufeff]+)*/gu) ||
		[];
	let position = 0;

	for (const run of runs) {
		if (run.includes('/')) {
			position += 1;
			addTokenAt(run, position);
			continue;
		}
		if (run.includes('-')) {
			const parts = run.split('-').filter(Boolean);
			// PostgreSQL emits the hyphenated compound only when parts are pure alpha or mixed;
			// subwords always follow sequentially in order.
			position += 1;
			addTokenAt(run, position);
			for (const part of parts) {
				position += 1;
				addTokenAt(part, position);
			}
			continue;
		}
		position += 1;
		addTokenAt(run, position);
	}

	return positionsByToken;
}

/** @type {Map<string, string[]>} Terms come from the fixed definitions and option names. */
const queryTermWords = new Map();

/**
 * Evaluates whether a single term or space-separated phrase matches a `simple` tsvector position map.
 *
 * @param {Map<string, Set<number>>} positionsByToken
 * @param {string} termOrPhrase
 * @returns {boolean}
 */
function matchesSimpleTsQueryTerm(positionsByToken, termOrPhrase) {
	let words = queryTermWords.get(termOrPhrase);
	if (!words) {
		words = safeTrim(termOrPhrase).toLowerCase().split(/\s+/).filter(Boolean);
		queryTermWords.set(termOrPhrase, words);
	}
	if (!words.length) return false;

	const firstPositions = positionsByToken.get(words[0]);
	if (!firstPositions || firstPositions.size === 0) return false;
	if (words.length === 1) return true;

	for (const startPos of firstPositions) {
		let allMatch = true;
		for (let i = 1; i < words.length; i += 1) {
			const nextPositions = positionsByToken.get(words[i]);
			if (!nextPositions || !nextPositions.has(startPos + i)) {
				allMatch = false;
				break;
			}
		}
		if (allMatch) return true;
	}
	return false;
}

/**
 * Evaluates whether a group row matches a taxonomy definition via text (`search_document` + `ilike` clauses).
 *
 * @param {Record<string, any> | null | undefined} groupRow
 * @param {CanonicalTaxonomyDefinition} definition
 * @param {Map<string, Set<number>> | null} [precomputedTsPositions]
 * @returns {boolean}
 */
function matchesTaxonomyDefinitionText(groupRow, definition, precomputedTsPositions = null) {
	if (!groupRow || typeof groupRow !== 'object' || !definition) return false;

	const positions =
		precomputedTsPositions || buildSimpleTsVectorPositions(buildGroupSearchDocumentText(groupRow));

	for (const term of definition.searchDocumentTerms || []) {
		if (matchesSimpleTsQueryTerm(positions, term)) {
			return true;
		}
	}

	for (const clause of definition.ilikeClauses || []) {
		const colVal = safeTrim(groupRow[clause.column]).toLowerCase();
		if (colVal && colVal.includes(clause.pattern.toLowerCase())) {
			return true;
		}
	}

	return false;
}

/**
 * Checks whether a group_types option row represents the default `Social` type.
 *
 * @param {{ id?: number | string | null; name?: string | null } | string | null | undefined} optionOrName
 * @returns {boolean}
 */
function isSocialGroupTypeOption(optionOrName) {
	const name =
		typeof optionOrName === 'string' ? safeTrim(optionOrName) : safeTrim(optionOrName?.name);
	return name.toLowerCase() === 'social';
}

/**
 * Partitions selected `group_type_ids` into `Social` IDs (handled via `!inner` join)
 * and sparse specific type rows (handled via hybrid `.or(...)` predicates).
 *
 * @param {number[]} selectedTypeIds
 * @param {Array<{ id: number | string; name?: string | null }>} [groupTypeRows]
 */
export function partitionGroupTypeSelections(selectedTypeIds = [], groupTypeRows = []) {
	/** @type {Map<number, { id: number; name: string }>} */
	const byId = new Map();
	for (const row of groupTypeRows || []) {
		const id = Number(row?.id);
		const name = safeTrim(row?.name);
		if (Number.isFinite(id) && id > 0 && name) {
			byId.set(id, { id, name });
		}
	}

	/** @type {number[]} */
	const socialTypeIds = [];
	/** @type {Array<{ id: number; name: string }>} */
	const sparseTypeOptions = [];

	for (const rawId of selectedTypeIds || []) {
		const id = Number(rawId);
		if (!Number.isFinite(id) || id <= 0) continue;
		const row = byId.get(id);
		if (!row) {
			sparseTypeOptions.push({ id, name: '' });
			continue;
		}
		if (isSocialGroupTypeOption(row)) {
			socialTypeIds.push(id);
		} else {
			sparseTypeOptions.push(row);
		}
	}

	return {
		socialTypeIds,
		sparseTypeOptions
	};
}

/**
 * Formats a `websearch_to_tsquery('simple', ...)` disjunction string for a set of terms/phrases.
 *
 * @param {string[]} terms
 * @returns {string}
 */
function formatWebsearchDisjunction(terms = []) {
	/** @type {string[]} */
	const parts = [];
	const seen = new Set();

	for (const raw of terms) {
		const cleaned = safeTrim(raw)
			.toLowerCase()
			.replace(/[^a-z0-9\s]+/g, ' ')
			.replace(/\s+/g, ' ')
			.trim();
		if (!cleaned || seen.has(cleaned)) continue;
		seen.add(cleaned);
		parts.push(cleaned.includes(' ') ? `"${cleaned}"` : cleaned);
	}

	return parts.join(' OR ');
}

/**
 * Escapes a PostgREST double-quoted value inside `.or(...)`.
 *
 * @param {string} value
 * @returns {string}
 */
function quotePostgrestFilterValue(value) {
	return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Builds a PostgREST `.or(...)` predicate string combining explicit `group_x_*` group IDs,
 * `search_document.wfts(simple)` queries, and `ilike` column clauses (such as `skill_levels_description`).
 *
 * @param {TaxonomyFacetKey} facet
 * @param {Array<{ id: number | string; name?: string | null }>} selectedOptionRows
 * @param {string[]} [explicitGroupIds]
 * @returns {string}
 */
export function buildFacetHybridOrClause(facet, selectedOptionRows = [], explicitGroupIds = []) {
	/** @type {string[]} */
	const orClauses = [];

	const cleanIds = Array.from(
		new Set(
			(explicitGroupIds || [])
				.map((id) => safeTrim(id))
				.filter((id) => /^[0-9a-fA-F-]{8,64}$/.test(id))
		)
	);
	if (cleanIds.length > 0 && cleanIds.length <= 200) {
		orClauses.push(`id.in.(${cleanIds.join(',')})`);
	}

	/** @type {string[]} */
	const searchTerms = [];
	/** @type {TaxonomyIlikeClause[]} */
	const ilikeClauses = [];

	for (const row of selectedOptionRows || []) {
		const def = findCanonicalTaxonomyDefinition(facet, row?.name, { strictCanonicalOnly: true });
		if (def) {
			searchTerms.push(...def.searchDocumentTerms);
			if (def.ilikeClauses?.length) {
				ilikeClauses.push(...def.ilikeClauses);
			}
		} else {
			const fallbackTerm = safeTrim(row?.name);
			if (fallbackTerm) {
				searchTerms.push(fallbackTerm);
			}
		}
	}

	const websearchQuery = formatWebsearchDisjunction(searchTerms);
	if (websearchQuery) {
		orClauses.push(`search_document.wfts(simple).${quotePostgrestFilterValue(websearchQuery)}`);
	}

	const seenIlike = new Set();
	for (const item of ilikeClauses) {
		const sanitizedPattern = safeTrim(item.pattern)
			.replace(/[,()*"]/g, '')
			.trim();
		if (!sanitizedPattern) continue;
		const clause = `${item.column}.ilike.*${sanitizedPattern}*`;
		if (seenIlike.has(clause)) continue;
		seenIlike.add(clause);
		orClauses.push(clause);
	}

	return orClauses.join(',');
}

/**
 * Evaluates whether a group row matches a specific facet option under the exact hybrid filter rules
 * used by `/groups/+page.server.js`.
 *
 * @param {Record<string, any>} groupRow
 * @param {TaxonomyFacetKey} facet
 * @param {{ id: number | string; name?: string | null }} optionRow
 * @param {Set<string>} [explicitGroupIdsForOption]
 * @param {Map<string, Set<number>> | null} [precomputedTsPositions]
 * @param {CanonicalTaxonomyDefinition | null} [def]
 * @returns {boolean}
 */
function matchesHybridTaxonomyOption(
	groupRow,
	facet,
	optionRow,
	explicitGroupIdsForOption = new Set(),
	precomputedTsPositions = null,
	def = findCanonicalTaxonomyDefinition(facet, optionRow?.name, { strictCanonicalOnly: true })
) {
	if (!groupRow || typeof groupRow !== 'object') return false;
	const groupId = safeTrim(groupRow.id);

	// `Social` in `group_types` uses the `group_x_group_types!inner` join in PostgREST,
	// so its count matches explicit `Social` membership directly.
	if (facet === 'group_types' && isSocialGroupTypeOption(optionRow)) {
		return Boolean(groupId && explicitGroupIdsForOption.has(groupId));
	}

	if (groupId && explicitGroupIdsForOption.has(groupId)) {
		return true;
	}

	if (def) {
		return matchesTaxonomyDefinitionText(groupRow, def, precomputedTsPositions);
	}

	const fallbackTerm = safeTrim(optionRow?.name);
	if (!fallbackTerm) return false;
	const positions =
		precomputedTsPositions || buildSimpleTsVectorPositions(buildGroupSearchDocumentText(groupRow));
	return matchesSimpleTsQueryTerm(positions, normalizeLookupKey(fallbackTerm));
}

/**
 * Computes hybrid match counts across all 4 facets for a list of groups and explicit join rows.
 *
 * @param {{
 *   groups: Array<Record<string, any>>;
 *   facets: {
 *     group_types?: Array<{ id: number | string; name?: string | null }>;
 *     riding_disciplines?: Array<{ id: number | string; name?: string | null }>;
 *     audience_focuses?: Array<{ id: number | string; name?: string | null }>;
 *     skill_levels?: Array<{ id: number | string; name?: string | null }>;
 *   };
 *   explicitLinks?: {
 *     group_types?: Array<{ group_id: string; group_type_id: number | string }>;
 *     riding_disciplines?: Array<{ group_id: string; riding_discipline_id: number | string }>;
 *     audience_focuses?: Array<{ group_id: string; audience_focus_id: number | string }>;
 *     skill_levels?: Array<{ group_id: string; skill_level_id: number | string }>;
 *   };
 * }} params
 */
export function computeHybridFacetCounts({ groups = [], facets = {}, explicitLinks = {} }) {
	/**
	 * @param {Array<Record<string, any>> | undefined} rows
	 * @param {string} idCol
	 */
	const buildExplicitMap = (rows, idCol) => {
		/** @type {Map<number, Set<string>>} */
		const map = new Map();
		for (const row of rows || []) {
			const optionId = Number(row?.[idCol]);
			const groupId = safeTrim(row?.group_id);
			if (!Number.isFinite(optionId) || optionId <= 0 || !groupId) continue;
			let set = map.get(optionId);
			if (!set) {
				set = new Set();
				map.set(optionId, set);
			}
			set.add(groupId);
		}
		return map;
	};

	const explicitByFacet = {
		group_types: buildExplicitMap(explicitLinks.group_types, 'group_type_id'),
		riding_disciplines: buildExplicitMap(explicitLinks.riding_disciplines, 'riding_discipline_id'),
		audience_focuses: buildExplicitMap(explicitLinks.audience_focuses, 'audience_focus_id'),
		skill_levels: buildExplicitMap(explicitLinks.skill_levels, 'skill_level_id')
	};

	/** @type {Record<TaxonomyFacetKey, Record<number, number>>} */
	const counts = {
		group_types: {},
		riding_disciplines: {},
		audience_focuses: {},
		skill_levels: {}
	};

	for (const facet of TAXONOMY_FACET_KEYS) {
		for (const option of facets[facet] || []) {
			const id = Number(option?.id);
			if (Number.isFinite(id) && id > 0) {
				counts[facet][id] = 0;
			}
		}
	}

	const preparedGroups = (groups || []).map((group) => ({
		group,
		positions: buildSimpleTsVectorPositions(buildGroupSearchDocumentText(group))
	}));

	for (const facet of TAXONOMY_FACET_KEYS) {
		const facetOptions = facets[facet] || [];
		const explicitMap = explicitByFacet[facet];
		for (const option of facetOptions) {
			const optionId = Number(option?.id);
			if (!Number.isFinite(optionId) || optionId <= 0) continue;
			const explicitSet = explicitMap.get(optionId) || new Set();
			const def = findCanonicalTaxonomyDefinition(facet, option.name, {
				strictCanonicalOnly: true
			});
			let matchCount = 0;
			for (const entry of preparedGroups) {
				if (
					matchesHybridTaxonomyOption(entry.group, facet, option, explicitSet, entry.positions, def)
				) {
					matchCount += 1;
				}
			}
			counts[facet][optionId] = matchCount;
		}
	}

	return counts;
}

/**
 * Infers canonical taxonomy names across all 4 facets from a group object or plain text string.
 *
 * @param {Record<string, any> | string | null | undefined} groupOrText
 */
export function inferTaxonomyFromGroupText(groupOrText) {
	const groupRow =
		typeof groupOrText === 'string'
			? {
					name: '',
					tagline: '',
					description: groupOrText,
					skill_levels_description: groupOrText
				}
			: groupOrText && typeof groupOrText === 'object'
				? groupOrText
				: {};

	const positions = buildSimpleTsVectorPositions(buildGroupSearchDocumentText(groupRow));

	/** @type {Record<TaxonomyFacetKey, string[]>} */
	const inferred = {
		group_types: [],
		riding_disciplines: [],
		audience_focuses: [],
		skill_levels: []
	};

	for (const facet of TAXONOMY_FACET_KEYS) {
		for (const def of CANONICAL_TAXONOMY_DEFINITIONS[facet]) {
			if (matchesTaxonomyDefinitionText(groupRow, def, positions)) {
				inferred[facet].push(def.name);
			}
		}
	}

	// Prioritize specific group_types ahead of generic `Social` when derived from text.
	if (inferred.group_types.length > 1 && inferred.group_types.includes('Social')) {
		inferred.group_types = [...inferred.group_types.filter((name) => name !== 'Social'), 'Social'];
	}

	return inferred;
}

/**
 * Resolves effective group type names for cards and map badges.
 * Never overrides explicit non-`Social` tags saved by owners. When a club has no explicit types
 * or only generic `Social`, derives specific canonical types from the group's text fields.
 *
 * @param {Record<string, any> | null | undefined} groupRow
 * @param {string[]} [explicitTypeNames]
 * @param {Array<{ id?: number | string | null; name?: string | null }>} [availableGroupTypes]
 * @returns {string[]}
 */
export function resolveEffectiveGroupTypeNames(
	groupRow,
	explicitTypeNames = [],
	availableGroupTypes = []
) {
	const cleanedExplicit = (explicitTypeNames || []).map((name) => safeTrim(name)).filter(Boolean);
	const hasNonSocialExplicit = cleanedExplicit.some((name) => !isSocialGroupTypeOption(name));

	if (hasNonSocialExplicit) {
		return cleanedExplicit;
	}

	if (!groupRow || typeof groupRow !== 'object') {
		return cleanedExplicit;
	}

	/** @type {Map<string, string> | null} */
	let allowedByLower = null;
	if (Array.isArray(availableGroupTypes) && availableGroupTypes.length > 0) {
		allowedByLower = new Map();
		for (const row of availableGroupTypes) {
			const name = safeTrim(row?.name);
			if (name) allowedByLower.set(name.toLowerCase(), name);
		}
	}

	const positions = buildSimpleTsVectorPositions(buildGroupSearchDocumentText(groupRow));
	/** @type {string[]} */
	const derivedSpecific = [];

	for (const def of CANONICAL_TAXONOMY_DEFINITIONS.group_types) {
		if (def.isDefaultSocialType) continue;
		if (allowedByLower && !allowedByLower.has(def.name.toLowerCase())) continue;
		if (matchesTaxonomyDefinitionText(groupRow, def, positions)) {
			const resolvedName = allowedByLower
				? allowedByLower.get(def.name.toLowerCase()) || def.name
				: def.name;
			derivedSpecific.push(resolvedName);
		}
	}

	if (derivedSpecific.length > 0) {
		return derivedSpecific;
	}

	return cleanedExplicit;
}

/**
 * Derives fallback profile taxonomy IDs for public group snapshots (`groupSnapshots.js`)
 * while strictly preserving explicit owner tags.
 *
 * @param {{
 *   group: Record<string, any> | null | undefined;
 *   taxonomyCatalog: {
 *     groupTypes?: Array<{ id: number | string; name?: string | null }>;
 *     audienceFocuses?: Array<{ id: number | string; name?: string | null }>;
 *     ridingDisciplines?: Array<{ id: number | string; name?: string | null }>;
 *     skillLevels?: Array<{ id: number | string; name?: string | null }>;
 *   };
 *   explicitSelected: {
 *     group_type_ids?: number[];
 *     audience_focus_ids?: number[];
 *     riding_discipline_ids?: number[];
 *     skill_level_ids?: number[];
 *   };
 *   isClaimed?: boolean | null;
 * }} params
 */
export function deriveFallbackProfileSelections({
	group,
	taxonomyCatalog = {},
	explicitSelected = {},
	isClaimed = null
}) {
	const groupTypes = taxonomyCatalog.groupTypes || [];
	const audienceFocuses = taxonomyCatalog.audienceFocuses || [];
	const ridingDisciplines = taxonomyCatalog.ridingDisciplines || [];
	const skillLevels = taxonomyCatalog.skillLevels || [];

	const explicitGroupTypeIds = [...(explicitSelected.group_type_ids || [])];
	const explicitAudienceIds = [...(explicitSelected.audience_focus_ids || [])];
	const explicitDisciplineIds = [...(explicitSelected.riding_discipline_ids || [])];
	const explicitSkillIds = [...(explicitSelected.skill_level_ids || [])];

	if (!group || typeof group !== 'object') {
		return {
			group_type_ids: explicitGroupTypeIds,
			audience_focus_ids: explicitAudienceIds,
			riding_discipline_ids: explicitDisciplineIds,
			skill_level_ids: explicitSkillIds
		};
	}

	/** @type {Map<number, string>} */
	const typeNameById = new Map();
	for (const row of groupTypes) {
		const id = Number(row?.id);
		const name = safeTrim(row?.name);
		if (Number.isFinite(id) && name) typeNameById.set(id, name);
	}

	const explicitTypeNames = explicitGroupTypeIds
		.map((id) => typeNameById.get(Number(id)) || '')
		.filter(Boolean);
	const hasExplicitNonSocialType = explicitTypeNames.some((name) => !isSocialGroupTypeOption(name));

	let resolvedGroupTypeIds = explicitGroupTypeIds;
	if (!hasExplicitNonSocialType && !(isClaimed === true && explicitGroupTypeIds.length > 0)) {
		const effectiveNames = resolveEffectiveGroupTypeNames(group, explicitTypeNames, groupTypes);
		const mappedIds = resolveTaxonomyCategoryIds('group_types', effectiveNames, groupTypes);
		if (mappedIds.length > 0) {
			resolvedGroupTypeIds = mappedIds;
		}
	}

	const inferred = inferTaxonomyFromGroupText(group);

	const resolvedAudienceIds =
		explicitAudienceIds.length > 0 || isClaimed === true
			? explicitAudienceIds
			: resolveTaxonomyCategoryIds('audience_focuses', inferred.audience_focuses, audienceFocuses);

	const resolvedDisciplineIds =
		explicitDisciplineIds.length > 0 || isClaimed === true
			? explicitDisciplineIds
			: resolveTaxonomyCategoryIds(
					'riding_disciplines',
					inferred.riding_disciplines,
					ridingDisciplines
				);

	// Derive skill_levels when empty (for unclaimed clubs via full group text + skill_levels_description,
	// or for claimed clubs that populated skill_levels_description without checking skill_level_ids).
	let resolvedSkillIds = explicitSkillIds;
	if (explicitSkillIds.length === 0) {
		if (isClaimed === true) {
			const skillDescText = safeTrim(group.skill_levels_description);
			if (skillDescText) {
				const fromSkillDesc = inferTaxonomyFromGroupText({
					skill_levels_description: skillDescText,
					description: skillDescText
				});
				resolvedSkillIds = resolveTaxonomyCategoryIds(
					'skill_levels',
					fromSkillDesc.skill_levels,
					skillLevels
				);
			}
		} else {
			resolvedSkillIds = resolveTaxonomyCategoryIds(
				'skill_levels',
				inferred.skill_levels,
				skillLevels
			);
		}
	}

	return {
		group_type_ids: resolvedGroupTypeIds,
		audience_focus_ids: resolvedAudienceIds,
		riding_discipline_ids: resolvedDisciplineIds,
		skill_level_ids: resolvedSkillIds
	};
}
