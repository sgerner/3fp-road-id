export const MAX_RIDE_SEARCH_TOKENS = 8;

/**
 * Normalize and split a ride search query on whitespace into unique tokens
 * (deduplicated case-insensitively while preserving the first occurrence's casing).
 * Preserves punctuation inside tokens (such as `%`, `_`, `\`, `"`, and `-`) so callers
 * can apply PostgREST/ILIKE escaping without losing literal characters, while capping
 * the token count to bound downstream filter clauses.
 *
 * @param {unknown} rawSearch
 * @param {{ maxTokens?: number }} [options]
 * @returns {string[]}
 */
export function tokenizeRideSearchQuery(rawSearch, { maxTokens = MAX_RIDE_SEARCH_TOKENS } = {}) {
	if (rawSearch === null || rawSearch === undefined) return [];
	const normalized = String(rawSearch)
		.replace(/\p{Cc}/gu, ' ')
		.trim();
	if (!normalized) return [];

	const limit = Math.max(1, Number(maxTokens) || MAX_RIDE_SEARCH_TOKENS);
	/** @type {string[]} */
	const tokens = [];
	/** @type {Set<string>} */
	const seen = new Set();

	for (const part of normalized.split(/\s+/)) {
		if (!part) continue;
		const key = part.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		tokens.push(part);
		if (tokens.length >= limit) break;
	}

	return tokens;
}

/**
 * Extract named labels from normalized arrays (`[{ name }]`), string arrays,
 * or PostgREST join link arrays (`[{ level: { name } }]` / `[{ discipline: { name } }]`).
 *
 * @param {unknown} entries
 * @param {'level' | 'discipline' | null} [nestedKey=null]
 * @returns {string[]}
 */
function extractNamedValues(entries, nestedKey = null) {
	if (!Array.isArray(entries)) return [];
	/** @type {string[]} */
	const names = [];
	for (const entry of entries) {
		if (typeof entry === 'string') {
			const trimmed = entry.trim();
			if (trimmed) names.push(trimmed);
			continue;
		}
		if (!entry || typeof entry !== 'object') continue;
		const record = /** @type {Record<string, any>} */ (entry);
		const target = nestedKey ? record[nestedKey] : record;
		const name = typeof target?.name === 'string' ? target.name.trim() : '';
		if (name) names.push(name);
	}
	return names;
}

/**
 * Build a lowercased searchable haystack covering all ride directory & widget facets:
 * title, summary, description, location name/address, group name, pace notes,
 * external organizer name, difficulty level names, and riding discipline names.
 *
 * Works with raw `activity_events` rows, normalized API ride objects, and compact widget rides.
 *
 * @param {any} ride
 * @returns {string}
 */
export function buildRideSearchableText(ride) {
	if (!ride || typeof ride !== 'object') return '';

	const group = Array.isArray(ride.group) ? ride.group[0] : (ride.group ?? ride.group_json);
	const rawRideDetails = Array.isArray(ride.ride_details)
		? ride.ride_details[0]
		: (ride.ride_details ?? ride.rideDetails ?? ride.ride_details_json);

	/** @type {string[]} */
	const parts = [];
	const candidates = [
		ride.title,
		ride.summary,
		ride.description,
		ride.start_location_name,
		ride.startLocationName,
		ride.start_location_address,
		ride.startLocationAddress,
		group?.name,
		ride.paceNotes,
		ride.pace_notes,
		rawRideDetails?.pace_notes,
		ride.externalOrganizerName,
		ride.external_organizer_name,
		rawRideDetails?.external_organizer_name,
		...extractNamedValues(ride.difficultyLevels),
		...extractNamedValues(ride.difficulty_levels_json),
		...extractNamedValues(ride.difficulty_links, 'level'),
		...extractNamedValues(ride.ridingDisciplines),
		...extractNamedValues(ride.riding_disciplines_json),
		...extractNamedValues(ride.discipline_links, 'discipline')
	];

	for (const value of candidates) {
		if (typeof value === 'string') {
			const trimmed = value.trim();
			if (trimmed) parts.push(trimmed);
		}
	}

	return parts.join(' ').toLowerCase();
}

/**
 * Return true when every token in `tokens` matches at least one searchable facet of `ride`
 * (AND across tokens, OR across fields, order-independent substring matching).
 *
 * @param {any} ride
 * @param {string[]} tokens
 * @returns {boolean}
 */
export function matchesRideSearchTokens(ride, tokens) {
	if (!Array.isArray(tokens) || tokens.length === 0) return true;
	const haystack = buildRideSearchableText(ride);
	return tokens.every((token) => haystack.includes(token.toLowerCase()));
}

/**
 * Convenience wrapper that tokenizes `rawQuery` and checks whether `ride` matches all tokens.
 *
 * @param {any} ride
 * @param {unknown} rawQuery
 * @param {{ maxTokens?: number }} [options]
 * @returns {boolean}
 */
export function matchesRideSearchQuery(ride, rawQuery, options) {
	return matchesRideSearchTokens(ride, tokenizeRideSearchQuery(rawQuery, options));
}
