export const US_ZIP_CODE_RE = /^(\d{5})(?:-(\d{4}))?$/;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {unknown} query
 * @returns {boolean}
 */
export function isUsZipCode(query) {
	return US_ZIP_CODE_RE.test(safeTrim(query));
}

/**
 * @param {unknown} query
 * @returns {string}
 */
export function extractUsZip5(query) {
	const match = safeTrim(query).match(US_ZIP_CODE_RE);
	return match ? match[1] : '';
}

async function getGoogleMapsApiKey() {
	try {
		const env = await import('$app/env/public');
		return safeTrim(env.PUBLIC_GOOGLE_MAPS_API_KEY);
	} catch {
		return '';
	}
}

function toFiniteNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

async function lookupGeocode(query, { limit = 5, fetchImpl = fetch, countryCodes = '' } = {}) {
	const nominatimUrl = new URL('https://nominatim.openstreetmap.org/search');
	nominatimUrl.searchParams.set('format', 'jsonv2');
	nominatimUrl.searchParams.set('limit', String(limit));
	nominatimUrl.searchParams.set('q', query);
	if (countryCodes) {
		nominatimUrl.searchParams.set('countrycodes', countryCodes);
	}

	const nominatimResponse = await fetchImpl(nominatimUrl.toString(), {
		headers: {
			accept: 'application/json',
			'user-agent': '3 Feet Please Ride Geocoder'
		}
	});

	if (nominatimResponse.ok) {
		const payload = await nominatimResponse.json().catch(() => []);
		const matches = (Array.isArray(payload) ? payload : [])
			.map((entry) => ({
				label: safeTrim(entry.display_name),
				latitude: toFiniteNumber(entry.lat),
				longitude: toFiniteNumber(entry.lon),
				source: 'nominatim'
			}))
			.filter((entry) => entry.label && entry.latitude !== null && entry.longitude !== null)
			.slice(0, limit);
		if (matches.length) return matches;
	}

	const googleKey = await getGoogleMapsApiKey();
	if (!googleKey) return [];

	const googleUrl = new URL('https://maps.googleapis.com/maps/api/geocode/json');
	googleUrl.searchParams.set('address', query);
	googleUrl.searchParams.set('key', googleKey);
	if (countryCodes === 'us') {
		googleUrl.searchParams.set('components', 'country:US');
	}

	const googleResponse = await fetchImpl(googleUrl.toString(), {
		headers: { accept: 'application/json' }
	});
	if (!googleResponse.ok) return [];

	const googlePayload = await googleResponse.json().catch(() => null);
	if (!googlePayload || !Array.isArray(googlePayload.results)) return [];
	if (!['OK', 'ZERO_RESULTS'].includes(googlePayload.status)) return [];

	return googlePayload.results
		.slice(0, limit)
		.map((entry) => ({
			label: safeTrim(entry.formatted_address),
			latitude: toFiniteNumber(entry.geometry?.location?.lat),
			longitude: toFiniteNumber(entry.geometry?.location?.lng),
			source: 'google'
		}))
		.filter((entry) => entry.label && entry.latitude !== null && entry.longitude !== null);
}

export async function searchGeocode(
	query,
	{ limit = 5, fetchImpl = fetch, countryCodes = '' } = {}
) {
	const trimmed = safeTrim(query);
	if (!trimmed) return [];
	const normalizedCountryCodes = safeTrim(countryCodes).toLowerCase();
	const zip5 = extractUsZip5(trimmed);
	const isImplicitUsZip = !normalizedCountryCodes && Boolean(zip5);
	const effectiveCountryCodes = isImplicitUsZip ? 'us' : normalizedCountryCodes;

	const matches = await lookupGeocode(trimmed, {
		limit,
		fetchImpl,
		countryCodes: effectiveCountryCodes
	});
	if (matches.length || !isImplicitUsZip) return matches;

	return lookupGeocode(`${zip5}, USA`, {
		limit,
		fetchImpl,
		countryCodes: 'us'
	});
}

/**
 * Geocode a query while scoping bare US 5-digit and ZIP+4 queries to the US
 * (with a `<zip5>, USA` fallback when the first lookup returns no matches).
 * Non-ZIP queries and queries with an explicit non-US `countryCodes` remain unrestricted.
 *
 * @param {string} query
 * @param {{
 *   limit?: number,
 *   fetchImpl?: typeof fetch,
 *   countryCodes?: string,
 *   geocode?: (query: string, opts?: any) => Promise<any[]>
 * }} [options]
 * @returns {Promise<any[]>}
 */
export async function searchGeocodeWithUsZipScope(
	query,
	{ limit = 5, fetchImpl = fetch, countryCodes = '', geocode = searchGeocode } = {}
) {
	const trimmed = safeTrim(query);
	if (!trimmed) return [];

	const normalizedCountryCodes = safeTrim(countryCodes).toLowerCase();
	const zip5 = extractUsZip5(trimmed);
	const shouldScopeUsZip =
		Boolean(zip5) && (!normalizedCountryCodes || normalizedCountryCodes === 'us');
	const effectiveCountryCodes = shouldScopeUsZip ? 'us' : normalizedCountryCodes;

	/** @type {{ limit: number, fetchImpl: typeof fetch, countryCodes?: string }} */
	const firstOpts = { limit, fetchImpl };
	if (effectiveCountryCodes) {
		firstOpts.countryCodes = effectiveCountryCodes;
	}

	let matches = await geocode(trimmed, firstOpts);
	if ((!Array.isArray(matches) || !matches.length) && shouldScopeUsZip) {
		matches = await geocode(`${zip5}, USA`, {
			limit,
			fetchImpl,
			countryCodes: 'us'
		});
	}
	return Array.isArray(matches) ? matches : [];
}
