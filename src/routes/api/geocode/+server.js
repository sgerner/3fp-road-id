import { json } from '@sveltejs/kit';
import { searchGeocodeWithUsZipScope } from '#lib/server/geocoding';
import { enforceRateLimit } from '#lib/server/security';

const DEFAULT_GEOCODE_LIMIT = 5;
const MIN_GEOCODE_LIMIT = 1;
const MAX_GEOCODE_LIMIT = 10;

/**
 * @param {string | null} rawLimit
 * @returns {number}
 */
function parseGeocodeLimit(rawLimit) {
	const trimmed = (rawLimit || '').trim();
	if (!trimmed) return DEFAULT_GEOCODE_LIMIT;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) return DEFAULT_GEOCODE_LIMIT;
	return Math.min(MAX_GEOCODE_LIMIT, Math.max(MIN_GEOCODE_LIMIT, Math.trunc(parsed)));
}

/**
 * @param {string | null} raw
 * @returns {string}
 */
function parseCountryCodes(raw) {
	const trimmed = (raw || '').trim().slice(0, 64);
	if (!trimmed) return '';
	const codes = trimmed
		.split(',')
		.map((part) => part.trim().toLowerCase())
		.filter((part) => /^[a-z]{2}$/.test(part));
	return Array.from(new Set(codes)).join(',');
}

export async function GET(event) {
	const { url, fetch } = event;
	const limited = enforceRateLimit(event, {
		name: 'geocode',
		limit: 60,
		windowMs: 10 * 60 * 1000
	});
	if (limited) return limited;
	const q = (url.searchParams.get('q') || '').trim().slice(0, 240);
	if (!q) return json({ data: [] });
	const limit = parseGeocodeLimit(url.searchParams.get('limit'));
	const countryCodes = parseCountryCodes(url.searchParams.get('countryCodes'));
	const data = await searchGeocodeWithUsZipScope(q, {
		limit,
		fetchImpl: fetch,
		countryCodes
	}).catch(() => null);
	if (!data) {
		return json({ error: 'Unable to geocode location right now.' }, { status: 502 });
	}
	return json({
		data: data.slice(0, limit).map((entry) => ({
			label: entry.label,
			latitude: entry.latitude,
			longitude: entry.longitude
		}))
	});
}
