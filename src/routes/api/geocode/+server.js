import { json } from '@sveltejs/kit';
import { searchGeocode } from '#lib/server/geocoding';
import { enforceRateLimit } from '#lib/server/security';

function parseLimit(raw) {
	const trimmed = (raw || '').trim();
	if (!trimmed) return 5;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) return 5;
	return Math.min(10, Math.max(1, Math.trunc(parsed)));
}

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
	const limit = parseLimit(url.searchParams.get('limit'));
	const countryCodes = parseCountryCodes(url.searchParams.get('countryCodes'));
	const data = await searchGeocode(q, { limit, fetchImpl: fetch, countryCodes }).catch(() => null);
	if (!data) {
		return json({ error: 'Unable to geocode location right now.' }, { status: 502 });
	}
	return json({
		data: data.map((entry) => ({
			label: entry.label,
			latitude: entry.latitude,
			longitude: entry.longitude
		}))
	});
}
