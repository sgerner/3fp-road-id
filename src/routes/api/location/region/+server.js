import { json } from '@sveltejs/kit';
import { normalizeUsStateCode } from '#lib/geo/usStates.js';
import {
	enforceRateLimit,
	isPrivateIp,
	normalizeIpAddress,
	resolveClientAddress
} from '#lib/server/security.js';

const COUNTRY_HEADERS = ['x-vercel-ip-country', 'cf-ipcountry', 'x-country-code'];
const REGION_HEADERS = [
	'x-vercel-ip-country-region',
	'cf-region-code',
	'cf-region',
	'x-region-code'
];
const IP_LOOKUP_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_IP_LOOKUP_CACHE_ENTRIES = 2_000;

/** @type {Map<string, { country: string, region: string, expiresAt: number }>} */
const ipRegionCache = new Map();
let nextIpCacheSweepAt = 0;

function readHeader(request, keys = []) {
	for (const key of keys) {
		const value = request.headers.get(key);
		if (value) return value.trim();
	}
	return '';
}

function hasPublicDirectSocketPeer(event) {
	const req = event?.platform?.req;
	if (!req || typeof req !== 'object') return false;
	const socketIp = normalizeIpAddress(
		req.socket?.remoteAddress ||
			req.connection?.remoteAddress ||
			req.connection?.socket?.remoteAddress ||
			req.info?.remoteAddress
	);
	return Boolean(socketIp && !isPrivateIp(socketIp));
}

function evictIpRegionCache(now) {
	if (now >= nextIpCacheSweepAt) {
		nextIpCacheSweepAt = now + 60_000;
		for (const [ip, entry] of ipRegionCache) {
			if (entry.expiresAt <= now) ipRegionCache.delete(ip);
		}
	}
	while (ipRegionCache.size > MAX_IP_LOOKUP_CACHE_ENTRIES) {
		const oldestKey = ipRegionCache.keys().next().value;
		if (oldestKey === undefined) break;
		ipRegionCache.delete(oldestKey);
	}
}

async function lookupRegionByIp(ipAddress, fetchImpl) {
	const normalizedIp = normalizeIpAddress(ipAddress);
	if (!normalizedIp || isPrivateIp(normalizedIp)) return null;

	const now = Date.now();
	const cached = ipRegionCache.get(normalizedIp);
	if (cached && cached.expiresAt > now) {
		ipRegionCache.delete(normalizedIp);
		ipRegionCache.set(normalizedIp, cached);
		return { country: cached.country, region: cached.region };
	}

	const url = new URL(`https://ipapi.co/${encodeURIComponent(normalizedIp)}/json/`);
	const response = await fetchImpl(url, {
		headers: { Accept: 'application/json' },
		signal: AbortSignal.timeout(2500)
	});
	if (!response.ok) return null;
	const payload = await response.json().catch(() => null);
	if (!payload || typeof payload !== 'object' || payload.error) return null;

	const resolved = {
		country: String(payload.country_code || '').toUpperCase(),
		region: normalizeUsStateCode(payload.region_code || payload.region || '')
	};
	ipRegionCache.set(normalizedIp, {
		...resolved,
		expiresAt: now + IP_LOOKUP_CACHE_TTL_MS
	});
	evictIpRegionCache(now);
	return resolved;
}

export async function GET(event) {
	const { request, fetch } = event;
	const limited = enforceRateLimit(event, {
		name: 'location-region',
		limit: 30,
		windowMs: 10 * 60 * 1000
	});
	if (limited) return limited;

	if (!hasPublicDirectSocketPeer(event)) {
		const headerCountry = readHeader(request, COUNTRY_HEADERS).toUpperCase();
		const headerRegion = normalizeUsStateCode(readHeader(request, REGION_HEADERS));

		if (headerCountry && headerCountry !== 'US') {
			return json({ stateCode: null, source: null });
		}

		if ((!headerCountry || headerCountry === 'US') && headerRegion) {
			return json({ stateCode: headerRegion, source: 'request_header' });
		}
	}

	try {
		const ip = resolveClientAddress(event);
		if (!ip || ip === 'unknown' || isPrivateIp(ip)) {
			return json({ stateCode: null, source: null });
		}

		const ipResult = await lookupRegionByIp(ip, fetch);
		if (ipResult?.region && (!ipResult.country || ipResult.country === 'US')) {
			return json({ stateCode: ipResult.region, source: 'ip_lookup' });
		}
	} catch {
		// Best effort only.
	}

	return json({ stateCode: null, source: null });
}
