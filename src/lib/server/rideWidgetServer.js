import {
	aggregateUpcomingRideOrganizations,
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';
import { isNonCyclingRideEvent } from './rideReadProjection.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_SCOPE_VALUES = new Set(['all', 'group_only', 'selected_groups']);
const GROUPS_PAGE_SIZE = 1000;
const MAX_GROUP_PAGES = 25;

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
 * @param {unknown} value
 */
function safeString(value) {
	return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any>} config
 */
function buildBuilderRecoveryHref(config) {
	try {
		const params = buildRideWidgetSearchParams(config, { compact: true });
		const query = params.toString();
		return query ? `/ride/widget?${query}` : '/ride/widget';
	} catch {
		return '/ride/widget';
	}
}

/**
 * Deduplicate and normalize published club rows for the widget builder.
 * @internal
 * @param {any[]} rows
 * @returns {{ id: string | null, slug: string, name: string, city: string, state: string, rideCount: number }[]}
 */
export function uniqOrganizations(rows) {
	/** @type {Map<string, { id: string | null, slug: string, name: string, city: string, state: string, rideCount: number }>} */
	const bySlug = new Map();
	for (const row of Array.isArray(rows) ? rows : []) {
		const slug = safeString(row?.slug).toLowerCase();
		const name = safeString(row?.name);
		if (!slug || !name || bySlug.has(slug)) continue;
		bySlug.set(slug, {
			id: typeof row?.id === 'string' || typeof row?.id === 'number' ? String(row.id) : null,
			slug,
			name,
			city: safeString(row?.city),
			state: safeString(row?.state_region || row?.state),
			rideCount: Number(row?.rideCount ?? 0) || 0
		});
	}
	return Array.from(bySlug.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Paginate through all published groups in 1,000-row chunks ordered by `name, id`
 * so the global club directory never truncates at Supabase's 1,000-row default or `.limit(400)`.
 * @internal
 * @param {any} supabase
 * @param {{ pageSize?: number }} [options]
 */
export async function fetchAllWidgetOrganizations(supabase, { pageSize = GROUPS_PAGE_SIZE } = {}) {
	if (!supabase || typeof supabase.from !== 'function') {
		return [];
	}

	/** @type {any[]} */
	const allRows = [];
	for (let page = 0; page < MAX_GROUP_PAGES; page += 1) {
		const from = page * pageSize;
		const to = from + pageSize - 1;
		try {
			let query = supabase.from('groups').select('id,name,slug,city,state_region');
			if (typeof query.eq === 'function') {
				query = query.eq('is_published', true);
			}
			const { data, error } = await query
				.order('name', { ascending: true })
				.order('id', { ascending: true })
				.range(from, to);

			if (error) {
				console.error('Unable to load widget organizations page', { page, error });
				break;
			}

			const batch = Array.isArray(data) ? data : [];
			allRows.push(...batch);
			if (batch.length < pageSize) {
				break;
			}
		} catch (err) {
			console.error('Unable to load widget organizations page', { page, error: err });
			break;
		}
	}

	return uniqOrganizations(allRows);
}

/**
 * Resolve radius center coordinates or report an unmatched/missing geocode query (fail-closed).
 * @internal
 * @param {Record<string, any>} config
 * @param {{ geocode: (query: string, opts?: any) => Promise<any[]>, fetchImpl?: typeof fetch }} deps
 */
export async function resolveRadiusState(config, { geocode, fetchImpl = fetch }) {
	if (!config?.radiusMiles) {
		return { center: null, geocodeUnmatched: false, geocodeQuery: '', unresolvedReason: null };
	}

	const lat = toFiniteNumber(config.latitude);
	const lng = toFiniteNumber(config.longitude);
	const nearLabel = safeString(config.near);
	const locationLabel = safeString(config.location);
	const cityStateLabel = [safeString(config.city), safeString(config.state)]
		.filter(Boolean)
		.join(', ');
	if (lat !== null && lng !== null) {
		return {
			center: {
				latitude: lat,
				longitude: lng,
				label:
					nearLabel || locationLabel || cityStateLabel || `${lat.toFixed(4)}, ${lng.toFixed(4)}`
			},
			geocodeUnmatched: false,
			geocodeQuery: '',
			unresolvedReason: null
		};
	}

	const geocodeQuery = (nearLabel || locationLabel || cityStateLabel).trim();
	if (!geocodeQuery) {
		return {
			center: null,
			geocodeUnmatched: true,
			geocodeQuery: '',
			unresolvedReason:
				'Radius filtering requires a city, postal code, or coordinates. Open the widget builder to configure a valid center.'
		};
	}

	const isUsZip = /^\d{5}(?:-\d{4})?$/.test(geocodeQuery);
	let geocodeResults = await geocode(geocodeQuery, {
		limit: 1,
		fetchImpl,
		...(isUsZip ? { countryCodes: 'us' } : {})
	}).catch(() => []);
	if (!geocodeResults.length && isUsZip) {
		geocodeResults = await geocode(`${geocodeQuery}, USA`, {
			limit: 1,
			fetchImpl,
			countryCodes: 'us'
		}).catch(() => []);
	}

	const first = geocodeResults?.[0];
	if (!first) {
		return {
			center: null,
			geocodeUnmatched: true,
			geocodeQuery,
			unresolvedReason: `We couldn’t match “${geocodeQuery}” to a map location. Check the postal code, city, or state, or regenerate the widget in the builder.`
		};
	}

	return {
		center: {
			latitude: first.latitude,
			longitude: first.longitude,
			label: first.label
		},
		geocodeUnmatched: false,
		geocodeQuery,
		unresolvedReason: null
	};
}

/**
 * Load stateless widget frame payload with fail-closed recovery notices on retired `?wid=`,
 * malformed/oversized `?c=`, and unresolved radius queries.
 * @param {{
 *   url: URL,
 *   fetchImpl: typeof fetch,
 *   geocode: (query: string, opts?: any) => Promise<any[]>
 * }} options
 */
export async function loadRideWidgetFrameData({ url, fetchImpl, geocode }) {
	const hasLegacyWid = url.searchParams.has('wid');
	const hasCompactParam = url.searchParams.has('c');
	const rawCompact = url.searchParams.get('c');
	const decodedCompact = hasCompactParam
		? decodeRideWidgetConfig(rawCompact, { partial: true })
		: null;
	const hasInvalidCompactConfig = hasCompactParam && decodedCompact === null;

	const queryOverrides = parseRideWidgetConfigFromSearchParams(url.searchParams, { partial: true });
	const config = normalizeRideWidgetConfig(queryOverrides);
	const builderHref = buildBuilderRecoveryHref(config);

	if (hasLegacyWid) {
		return {
			config,
			rides: [],
			center: null,
			geocodeUnmatched: false,
			geocodeQuery: '',
			widgetId: null,
			totalRides: 0,
			notice: {
				kind: 'legacy_wid',
				title: 'Saved widget link retired',
				message:
					'Legacy ?wid= links are no longer supported because ride widgets are now stateless. Open the widget builder to generate an updated embed URL.',
				builderHref
			}
		};
	}

	if (hasInvalidCompactConfig) {
		return {
			config,
			rides: [],
			center: null,
			geocodeUnmatched: false,
			geocodeQuery: '',
			widgetId: null,
			totalRides: 0,
			notice: {
				kind: 'invalid_config',
				title: 'Invalid widget configuration',
				message:
					'This widget embed token could not be decoded or exceeds the 12 KB limit. Open the widget builder to copy a valid embed URL.',
				builderHref
			}
		};
	}

	const ridesResponse = await fetchImpl('/api/rides').catch(() => null);
	const ridesPayload = ridesResponse ? await ridesResponse.json().catch(() => ({ data: [] })) : {};
	const rides = (Array.isArray(ridesPayload?.data) ? ridesPayload.data : []).filter(
		(ride) => !isNonCyclingRideEvent(ride)
	);

	const { center, geocodeUnmatched, geocodeQuery, unresolvedReason } = await resolveRadiusState(
		config,
		{
			geocode,
			fetchImpl
		}
	);

	if (config.radiusMiles && !center) {
		return {
			config,
			rides: [],
			center: null,
			geocodeUnmatched: true,
			geocodeQuery,
			widgetId: null,
			totalRides: rides.length,
			notice: {
				kind: 'unresolved_radius',
				title: 'Unable to resolve widget location',
				message:
					unresolvedReason ||
					'We couldn’t resolve the widget radius center, so rides are hidden rather than showing unfiltered global results.',
				builderHref
			}
		};
	}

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
				allowed.has(safeString(ride?.group?.id).toLowerCase())
			);
		}
	}

	return {
		config,
		rides: filteredRides,
		center,
		geocodeUnmatched,
		geocodeQuery,
		widgetId: null,
		totalRides: rides.length,
		notice: null
	};
}

/**
 * Load widget builder payload combining 1,000-row paginated global club search (#170)
 * with active-host ride-count aggregation (#190) and URL preselection.
 * @param {{
 *   url: URL,
 *   fetchImpl: typeof fetch,
 *   supabase?: any,
 *   lookupPreselectedGroup?: (slug: string) => Promise<{ slug?: string, name?: string, city?: string, state_region?: string } | null>
 * }} options
 */
export async function loadRideWidgetBuilderData({
	url,
	fetchImpl,
	supabase = null,
	lookupPreselectedGroup
}) {
	const [directoryOrganizations, ridesResponse] = await Promise.all([
		supabase ? fetchAllWidgetOrganizations(supabase) : Promise.resolve(null),
		fetchImpl('/api/rides').catch(() => null)
	]);

	const ridesPayload = ridesResponse ? await ridesResponse.json().catch(() => ({ data: [] })) : {};
	const upcomingRides = (Array.isArray(ridesPayload?.data) ? ridesPayload.data : []).filter(
		(ride) => !isNonCyclingRideEvent(ride)
	);
	const activeOrganizations = aggregateUpcomingRideOrganizations(upcomingRides);
	const activeBySlug = new Map(activeOrganizations.map((org) => [org.slug, org]));

	/** @type {{ id?: string | null, slug: string, name: string, city: string, state: string, rideCount: number }[]} */
	let organizations;
	if (Array.isArray(directoryOrganizations)) {
		/** @type {Map<string, { id?: string | null, slug: string, name: string, city: string, state: string, rideCount: number }>} */
		const mergedBySlug = new Map();
		for (const org of directoryOrganizations) {
			const active = activeBySlug.get(org.slug);
			mergedBySlug.set(org.slug, {
				...org,
				city: org.city || active?.city || '',
				state: org.state || active?.state || '',
				rideCount: active?.rideCount ?? 0
			});
		}
		for (const active of activeOrganizations) {
			if (!mergedBySlug.has(active.slug)) {
				mergedBySlug.set(active.slug, { ...active });
			}
		}
		organizations = Array.from(mergedBySlug.values()).sort((a, b) => a.name.localeCompare(b.name));
	} else {
		organizations = activeOrganizations;
	}

	const queryOverrides = parseRideWidgetConfigFromSearchParams(url.searchParams, { partial: true });
	const initialConfig = normalizeRideWidgetConfig(queryOverrides);

	/** @type {{ slug: string, name: string, city: string, state: string, rideCount: number } | null} */
	let preselectedOrganization = null;
	if (initialConfig.organizationSlug) {
		const matched = organizations.find((org) => org.slug === initialConfig.organizationSlug);
		if (matched) {
			preselectedOrganization = {
				slug: matched.slug,
				name: matched.name,
				city: matched.city,
				state: matched.state,
				rideCount: matched.rideCount
			};
		} else {
			const resolveGroup =
				lookupPreselectedGroup ??
				(supabase
					? async (/** @type {string} */ slug) => {
							const { data } = await supabase
								.from('groups')
								.select('slug,name,city,state_region')
								.eq('slug', slug)
								.maybeSingle();
							return data ?? null;
						}
					: null);
			const groupRow = resolveGroup
				? await resolveGroup(initialConfig.organizationSlug).catch(() => null)
				: null;
			const resolvedGroupSlug = safeString(groupRow?.slug).toLowerCase();
			preselectedOrganization = resolvedGroupSlug
				? {
						slug: resolvedGroupSlug,
						name: safeString(groupRow?.name) || resolvedGroupSlug,
						city: safeString(groupRow?.city),
						state: safeString(groupRow?.state_region),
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
		activeOrganizations,
		preselectedOrganization,
		legacyWidRetired: url.searchParams.has('wid'),
		totalUpcomingRides: upcomingRides.length,
		origin: url.origin
	};
}
