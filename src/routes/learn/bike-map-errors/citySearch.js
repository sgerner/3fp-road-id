import { getUsStateName } from '#lib/geo/usStates.js';

/**
 * @typedef {object} CityContact
 * @property {string} city
 * @property {string} state
 * @property {string} url
 * @property {string} [phone]
 * @property {string} [email]
 * @property {string} [portal]
 * @property {string} [topic]
 * @property {string} [note]
 */

const MIN_PARTIAL_STATE_PREFIX_LENGTH = 3;

/** @type {ReadonlyMap<string, readonly string[]>} */
const CITY_ALIASES_BY_KEY = new Map([
	['new york|ny', ['nyc', 'new york city']],
	['san francisco|ca', ['sf']],
	['los angeles|ca', ['la']],
	['washington|dc', ['dc', 'washington dc']]
]);

/**
 * Normalizes a city or state query (or catalog value) for accent-, punctuation-,
 * hyphen-, and common-abbreviation-insensitive matching.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCityQuery(value) {
	return String(value ?? '')
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[-–—]/g, ' ')
		.replace(/[.,]/g, '')
		.replace(/\bsaint\b/g, 'st')
		.replace(/\bft\b/g, 'fort')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Checks whether a trailing state fragment matches the entry's state code,
 * full state name, or a partial state prefix of at least 3 characters.
 *
 * @param {string} statePart
 * @param {string} code
 * @param {string} full
 * @returns {boolean}
 */
function matchesStateSuffix(statePart, code, full) {
	if (!statePart) return false;
	if (statePart === code || statePart === full) return true;
	return statePart.length >= MIN_PARTIAL_STATE_PREFIX_LENGTH && full.startsWith(statePart);
}

/**
 * Checks whether the normalized query matches a city name or alias, optionally
 * followed by a matching state code, full state name, or partial state prefix.
 *
 * @param {string} term
 * @param {string} label
 * @param {string} code
 * @param {string} full
 * @returns {boolean}
 */
function matchesLabelAndOptionalState(term, label, code, full) {
	if (term === label) return true;
	if (term.startsWith(`${label} `)) {
		return matchesStateSuffix(term.slice(label.length + 1), code, full);
	}
	return false;
}

/**
 * Filters and ranks city contact entries by city name, state code, full or partial
 * state name (>= 3 characters), and common city aliases.
 *
 * @template {Pick<CityContact, 'city' | 'state'>} T
 * @param {readonly T[]} cities
 * @param {unknown} query
 * @returns {T[]}
 */
export function filterCityContacts(cities, query) {
	const term = normalizeCityQuery(query);
	if (!term) return [...cities];

	const isStateCode = term.length === 2 && cities.some(({ state }) => state.toLowerCase() === term);

	/** @type {Array<{ entry: T; rank: number; index: number }>} */
	const scored = [];

	for (let index = 0; index < cities.length; index += 1) {
		const entry = cities[index];
		const name = normalizeCityQuery(entry.city);
		const code = entry.state.toLowerCase();
		const full = normalizeCityQuery(getUsStateName(entry.state) || entry.state);
		const aliases = CITY_ALIASES_BY_KEY.get(`${name}|${code}`) ?? [];

		const isExactOrAliasMatch =
			matchesLabelAndOptionalState(term, name, code, full) ||
			aliases.some((alias) => matchesLabelAndOptionalState(term, alias, code, full));

		let rank = -1;
		if (isExactOrAliasMatch) {
			rank = 0;
		} else if (code === term || full === term) {
			rank = 1;
		} else if (!isStateCode && name.startsWith(term)) {
			rank = 2;
		} else if (term.length >= MIN_PARTIAL_STATE_PREFIX_LENGTH && full.startsWith(term)) {
			rank = 3;
		} else if (!isStateCode && name.includes(term)) {
			rank = 4;
		}

		if (rank !== -1) {
			scored.push({ entry, rank, index });
		}
	}

	scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
	return scored.map(({ entry }) => entry);
}
