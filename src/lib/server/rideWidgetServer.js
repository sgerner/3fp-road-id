import {
	aggregateUpcomingRideOrganizations,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_SCOPE_VALUES = new Set(['all', 'group_only', 'selected_groups']);

const BASE_SECURITY_HEADERS = Object.freeze({
	'x-content-type-options': 'nosniff',
	'referrer-policy': 'strict-origin-when-cross-origin',
	'permissions-policy':
		'camera=(), geolocation=(), microphone=(), usb=(), accelerometer=(), gyroscope=(), magnetometer=()',
	'x-dns-prefetch-control': 'off',
	'x-permitted-cross-domain-policies': 'none'
});

/**
 * @param {unknown} value
 */
function toFiniteNumber(value) {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/**
 * Check whether a request pathname belongs to the embeddable `/ride/widget/frame` route.
 * @param {string | null | undefined} pathname
 */
export function isEmbeddableWidgetFramePath(pathname) {
	const normalized = String(pathname || '/');
	return normalized === '/ride/widget/frame' || normalized.startsWith('/ride/widget/frame/');
}

/**
 * Apply standard response security headers while granting cross-origin framing only to `/ride/widget/frame` and `/ride/widget/frame/*`.
 * Coordinated with Farin Caddy (`ops/farin/Caddyfile.fragment`) and #170 so SvelteKit is the single owner of security and framing headers.
 * @param {Headers} headers
 * @param {string | null | undefined} pathname
 * @param {{ protocol?: string, forwardedProto?: string }} [options]
 */
export function applySecurityAndFramingHeaders(
	headers,
	pathname,
	{ protocol = '', forwardedProto = '' } = {}
) {
	for (const [name, value] of Object.entries(BASE_SECURITY_HEADERS)) {
		if (!headers.has(name)) headers.set(name, value);
	}

	if (isEmbeddableWidgetFramePath(pathname)) {
		headers.delete('x-frame-options');
		const existingCsp = headers.get('content-security-policy');
		if (existingCsp) {
			const directives = existingCsp
				.split(';')
				.map((directive) => directive.trim())
				.filter((directive) => directive && !/^frame-ancestors\b/i.test(directive));
			directives.push('frame-ancestors *');
			headers.set('content-security-policy', directives.join('; '));
		} else {
			headers.set('content-security-policy', 'frame-ancestors *');
		}
	} else {
		if (!headers.has('x-frame-options')) {
			headers.set('x-frame-options', 'SAMEORIGIN');
		}
		const existingCsp = headers.get('content-security-policy');
		if (!existingCsp || !/(?:^|;)\s*frame-ancestors\b/i.test(existingCsp)) {
			headers.append('content-security-policy', "frame-ancestors 'self'");
		}
	}

	const normalizedForwardedProto = String(forwardedProto || '')
		.split(',')[0]
		?.trim()
		.toLowerCase();
	if (protocol === 'https:' || normalizedForwardedProto === 'https') {
		headers.set('strict-transport-security', 'max-age=31536000');
	}
}

/**
 * @param {string} widgetId
 * @param {typeof fetch} fetchImpl
 */
export async function loadSavedWidgetConfig(widgetId, fetchImpl) {
	if (!widgetId || !UUID_RE.test(widgetId)) return null;
	const response = await fetchImpl(`/api/ride-widgets/${widgetId}`).catch(() => null);
	if (!response?.ok) return null;
	const payload = await response.json().catch(() => null);
	return payload?.data?.config ?? null;
}

/**
 * Resolve radius center coordinates or report an unmatched geocode query.
 * @param {Record<string, any>} config
 * @param {{ geocode: (query: string, opts?: any) => Promise<any[]>, fetchImpl?: typeof fetch }} deps
 */
export async function resolveRadiusState(config, { geocode, fetchImpl = fetch }) {
	if (!config?.radiusMiles) {
		return { center: null, geocodeUnmatched: false, geocodeQuery: '' };
	}

	const lat = toFiniteNumber(config.latitude);
	const lng = toFiniteNumber(config.longitude);
	if (lat !== null && lng !== null) {
		return {
			center: {
				latitude: lat,
				longitude: lng,
				label: config.near || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
			},
			geocodeUnmatched: false,
			geocodeQuery: ''
		};
	}

	const geocodeQuery = String(
		config.near || config.location || [config.city, config.state].filter(Boolean).join(', ')
	).trim();
	if (!geocodeQuery) {
		return { center: null, geocodeUnmatched: false, geocodeQuery: '' };
	}

	const isUsZip = /^\d{5}(?:-\d{4})?$/.test(geocodeQuery);
	let geocodeResults = await geocode(geocodeQuery, {
		limit: 1,
		fetchImpl,
		countryCodes: 'us'
	}).catch(() => []);
	if (!geocodeResults.length && isUsZip) {
		geocodeResults = await geocode(`${geocodeQuery}, USA`, {
			limit: 1,
			fetchImpl,
			countryCodes: 'us'
		}).catch(() => []);
	} else if (!geocodeResults.length && !isUsZip) {
		geocodeResults = await geocode(geocodeQuery, {
			limit: 1,
			fetchImpl
		}).catch(() => []);
	}

	const first = geocodeResults?.[0];
	if (!first) {
		return {
			center: null,
			geocodeUnmatched: true,
			geocodeQuery
		};
	}

	return {
		center: {
			latitude: first.latitude,
			longitude: first.longitude,
			label: first.label
		},
		geocodeUnmatched: false,
		geocodeQuery
	};
}

/**
 * Load widget frame payload with legacy `wid`, `city`/`state`, `lat`/`lng`, and `host_scope` support.
 * @param {{
 *   url: URL,
 *   fetchImpl: typeof fetch,
 *   geocode: (query: string, opts?: any) => Promise<any[]>
 * }} options
 */
export async function loadRideWidgetFrameData({ url, fetchImpl, geocode }) {
	const widgetId = (url.searchParams.get('wid') || '').trim();
	const savedConfig = await loadSavedWidgetConfig(widgetId, fetchImpl);
	const queryOverrides = parseRideWidgetConfigFromSearchParams(url.searchParams, { partial: true });
	const config = normalizeRideWidgetConfig({
		...(savedConfig ?? {}),
		...queryOverrides
	});

	const ridesResponse = await fetchImpl('/api/rides');
	const ridesPayload = await ridesResponse.json().catch(() => ({ data: [] }));
	const rides = Array.isArray(ridesPayload?.data) ? ridesPayload.data : [];

	const { center, geocodeUnmatched, geocodeQuery } = await resolveRadiusState(config, {
		geocode,
		fetchImpl
	});
	/** @type {any[]} */
	let filteredRides = filterRidesForWidget(rides, config, { center });

	const hostScopeRaw = (url.searchParams.get('host_scope') || '').trim().toLowerCase();
	const hostScope = HOST_SCOPE_VALUES.has(hostScopeRaw) ? hostScopeRaw : 'all';
	const groupIds = (url.searchParams.get('group_ids') || '')
		.split(',')
		.map((value) => value.trim().toLowerCase())
		.filter((value) => UUID_RE.test(value));

	if (hostScope === 'group_only' && !config.organizationSlug) {
		filteredRides = filteredRides.filter((ride) => Boolean(ride?.group?.id || ride?.hostGroupId));
	} else if (hostScope === 'selected_groups') {
		if (!groupIds.length) {
			filteredRides = [];
		} else {
			const allowed = new Set(groupIds);
			filteredRides = filteredRides.filter((ride) =>
				allowed.has(
					String(ride?.group?.id || '')
						.trim()
						.toLowerCase()
				)
			);
		}
	}

	return {
		config,
		rides: filteredRides,
		center,
		geocodeUnmatched,
		geocodeQuery,
		widgetId: savedConfig ? widgetId : null,
		totalRides: rides.length
	};
}

/**
 * Load widget builder payload with active host groups (`rideCount >= 1`) and optional preselected org metadata.
 * @param {{
 *   url: URL,
 *   fetchImpl: typeof fetch,
 *   lookupPreselectedGroup?: (slug: string) => Promise<{ slug?: string, name?: string, city?: string, state_region?: string } | null>
 * }} options
 */
export async function loadRideWidgetBuilderData({ url, fetchImpl, lookupPreselectedGroup }) {
	const widgetId = (url.searchParams.get('wid') || '').trim();
	const [savedConfig, ridesResponse] = await Promise.all([
		loadSavedWidgetConfig(widgetId, fetchImpl),
		fetchImpl('/api/rides').catch(() => null)
	]);

	const ridesPayload = ridesResponse ? await ridesResponse.json().catch(() => ({ data: [] })) : {};
	const upcomingRides = Array.isArray(ridesPayload?.data) ? ridesPayload.data : [];
	const organizations = aggregateUpcomingRideOrganizations(upcomingRides);

	const queryOverrides = parseRideWidgetConfigFromSearchParams(url.searchParams, { partial: true });
	const initialConfig = normalizeRideWidgetConfig({
		...(savedConfig ?? {}),
		...queryOverrides
	});

	/** @type {{ slug: string, name: string, city: string, state: string, rideCount: number } | null} */
	let preselectedOrganization = null;
	if (initialConfig.organizationSlug) {
		preselectedOrganization =
			organizations.find((org) => org.slug === initialConfig.organizationSlug) ?? null;
		if (!preselectedOrganization) {
			const groupRow = lookupPreselectedGroup
				? await lookupPreselectedGroup(initialConfig.organizationSlug).catch(() => null)
				: null;
			preselectedOrganization = groupRow?.slug
				? {
						slug: String(groupRow.slug).trim().toLowerCase(),
						name: String(groupRow.name || groupRow.slug).trim(),
						city: String(groupRow.city || '').trim(),
						state: String(groupRow.state_region || '').trim(),
						rideCount: 0
					}
				: {
						slug: initialConfig.organizationSlug,
						name: initialConfig.organizationSlug,
						city: '',
						state: '',
						rideCount: 0
					};
		}
	}

	return {
		organizations,
		preselectedOrganization,
		savedConfig,
		totalUpcomingRides: upcomingRides.length,
		origin: url.origin
	};
}
