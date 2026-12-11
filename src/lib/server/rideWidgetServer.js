import { getCustomRideImage } from '../rides/media.js';
import {
	aggregateUpcomingRideOrganizations,
	buildRideWidgetSearchParams,
	decodeRideWidgetConfig,
	filterRidesForWidget,
	normalizeRideWidgetConfig,
	parseRideWidgetConfigFromSearchParams
} from '../rides/widgetConfig.js';
import { searchGeocodeWithUsZipScope } from './geocoding.js';
import { isNonCyclingRideEvent } from './rideReadProjection.js';
import {
	RECURRENCE_LOOKUP_BATCH_SIZE,
	chunkArray,
	queryPublishedUpcomingRides
} from './rideDirectory.js';

async function resolveDefaultServiceClient() {
	try {
		const { getActivityServiceClient } = await import('./activities.js');
		return getActivityServiceClient();
	} catch {
		return null;
	}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST_SCOPE_VALUES = new Set(['all', 'group_only', 'selected_groups']);
const GROUPS_PAGE_SIZE = 1000;
const MAX_GROUP_PAGES = 25;
const WIDGET_OCCURRENCE_WINDOW_MONTHS = 6;
const WIDGET_OCCURRENCE_PAGE_SIZE = 1000;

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
 * @param {string} nowIso
 * @param {number} [months]
 * @returns {string}
 */
function buildOccurrenceWindowEndIso(nowIso, months = WIDGET_OCCURRENCE_WINDOW_MONTHS) {
	const parsed = Date.parse(nowIso);
	const base = Number.isFinite(parsed) ? new Date(parsed) : new Date();
	const end = new Date(
		Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + months, base.getUTCDate() + 2, 23, 59, 59)
	);
	return end.toISOString();
}

/**
 * @typedef {[string, string | null] | [string, string | null, string]} WidgetOccurrenceTuple
 */

/**
 * Normalize a single occurrence into a compact `[starts_at, ends_at]` or `[starts_at, ends_at, occurrenceId]` tuple.
 * @internal
 * @param {any} occ
 * @returns {WidgetOccurrenceTuple | null}
 */
export function toOccurrenceTuple(occ) {
	if (Array.isArray(occ)) {
		const start = safeString(occ[0]);
		if (!start) return null;
		const end = safeString(occ[1]) || null;
		const rawId = occ[2];
		const occurrenceId = rawId != null ? String(rawId).trim() : '';
		return occurrenceId ? [start, end, occurrenceId] : [start, end];
	}
	const start = safeString(occ?.starts_at ?? occ?.start ?? occ?.nextOccurrenceStart);
	if (!start) return null;
	const end = safeString(occ?.ends_at ?? occ?.end ?? occ?.nextOccurrenceEnd) || null;
	const rawId = occ?.id ?? occ?.occurrenceId ?? occ?.occurrence_id;
	const occurrenceId = rawId != null ? String(rawId).trim() : '';
	return occurrenceId ? [start, end, occurrenceId] : [start, end];
}

/**
 * Batch-query scheduled `activity_occurrences` across a 6-month window for filtered recurring rides,
 * matching `loadMonthCalendarEvents` in `src/lib/server/rideDirectoryPage.js`.
 * @param {any} supabase
 * @param {any[]} rides
 * @param {{ nowIso: string, months?: number, batchSize?: number, pageSize?: number }} options
 * @returns {Promise<Map<string, Array<WidgetOccurrenceTuple>>>}
 */
async function expandWidgetRecurringOccurrences(
	supabase,
	rides,
	{
		nowIso,
		months = WIDGET_OCCURRENCE_WINDOW_MONTHS,
		batchSize = RECURRENCE_LOOKUP_BATCH_SIZE,
		pageSize = WIDGET_OCCURRENCE_PAGE_SIZE
	}
) {
	/** @type {Map<string, Array<WidgetOccurrenceTuple>>} */
	const occurrencesByRideId = new Map();
	if (!supabase || typeof supabase.from !== 'function' || !Array.isArray(rides) || !rides.length) {
		return occurrencesByRideId;
	}

	const recurringIds = Array.from(
		new Set(
			rides
				.filter((ride) => Boolean(ride?.id && ride?.recurrenceEnabled))
				.map((ride) => String(ride.id))
		)
	);
	if (!recurringIds.length) return occurrencesByRideId;

	const windowEndIso = buildOccurrenceWindowEndIso(nowIso, months);
	const safeBatchSize = Math.max(1, Number(batchSize) || RECURRENCE_LOOKUP_BATCH_SIZE);
	const safePageSize = Math.min(1000, Math.max(1, Number(pageSize) || WIDGET_OCCURRENCE_PAGE_SIZE));
	const idBatches = chunkArray(recurringIds, safeBatchSize);

	/**
	 * @param {string[]} batchIds
	 */
	async function fetchBatchOccurrences(batchIds) {
		/** @type {any[]} */
		const batchRows = [];
		let from = 0;

		while (true) {
			const query = supabase
				.from('activity_occurrences')
				.select('id,activity_event_id,starts_at,ends_at,status')
				.in('activity_event_id', batchIds)
				.eq('status', 'scheduled')
				.gte('starts_at', nowIso)
				.lte('starts_at', windowEndIso)
				.order('starts_at', { ascending: true })
				.order('id', { ascending: true });

			const supportsRange = typeof query.range === 'function';
			const res = supportsRange ? await query.range(from, from + safePageSize - 1) : await query;
			if (res?.error) {
				console.error('Unable to load widget recurring occurrences batch', res.error);
				break;
			}

			const pageRows = Array.isArray(res?.data) ? res.data : [];
			batchRows.push(...pageRows);
			if (!supportsRange || pageRows.length < safePageSize) {
				break;
			}
			from += pageRows.length;
		}

		return batchRows;
	}

	const batchLists = await Promise.all(
		idBatches.map((batchIds) => fetchBatchOccurrences(batchIds).catch(() => []))
	);

	/** @type {Map<string, Set<string>>} */
	const seenByRideId = new Map();
	for (const batchRows of batchLists) {
		for (const occ of batchRows) {
			const rideId = occ?.activity_event_id ? String(occ.activity_event_id) : '';
			const start = safeString(occ?.starts_at);
			if (!rideId || !start) continue;
			if (occ.status && occ.status !== 'scheduled') continue;
			let seenStarts = seenByRideId.get(rideId);
			if (!seenStarts) {
				seenStarts = new Set();
				seenByRideId.set(rideId, seenStarts);
			}
			if (seenStarts.has(start)) continue;
			seenStarts.add(start);

			let list = occurrencesByRideId.get(rideId);
			if (!list) {
				list = [];
				occurrencesByRideId.set(rideId, list);
			}
			const end = safeString(occ?.ends_at) || null;
			const occurrenceId = occ?.id != null ? String(occ.id).trim() : '';
			list.push(occurrenceId ? [start, end, occurrenceId] : [start, end]);
		}
	}

	return occurrencesByRideId;
}

/**
 * Project a filtered ride into a compact widget record for SSR serialization.
 * Retains summary, organizer labels, image URL, coordinates, difficulty levels, and occurrence tuples
 * while stripping `description`, full `rideDetails`, and unused fields.
 * @internal
 * @param {any} ride
 * @param {Array<WidgetOccurrenceTuple> | null} [expandedOccurrences=null]
 */
export function projectCompactWidgetRide(ride, expandedOccurrences = null) {
	const rawGroup = Array.isArray(ride?.group) ? ride.group[0] : ride?.group;
	const compactGroup =
		rawGroup && typeof rawGroup === 'object' && (rawGroup.id || rawGroup.slug || rawGroup.name)
			? {
					...(rawGroup.id !== undefined ? { id: rawGroup.id } : {}),
					...(rawGroup.slug ? { slug: rawGroup.slug } : {}),
					...(rawGroup.name ? { name: rawGroup.name } : {}),
					...(rawGroup.city ? { city: rawGroup.city } : {}),
					...(rawGroup.state_region ? { state_region: rawGroup.state_region } : {}),
					...(rawGroup.zip_code ? { zip_code: rawGroup.zip_code } : {})
				}
			: null;

	const externalOrganizerName =
		safeString(
			ride?.externalOrganizerName ??
				ride?.external_organizer_name ??
				ride?.rideDetails?.external_organizer_name
		) || null;

	const primaryImage = getCustomRideImage(ride);
	const difficultyLevels = (Array.isArray(ride?.difficultyLevels) ? ride.difficultyLevels : [])
		.map((level) => {
			const name = safeString(level?.name);
			return name ? { name } : null;
		})
		.filter(Boolean);

	const ridingDisciplines = (Array.isArray(ride?.ridingDisciplines) ? ride.ridingDisciplines : [])
		.map((discipline) => {
			const name = safeString(typeof discipline === 'string' ? discipline : discipline?.name);
			return name ? { name } : null;
		})
		.filter(Boolean);

	const paceNotes = safeString(ride?.paceNotes ?? ride?.rideDetails?.pace_notes) || null;

	/** @type {Array<WidgetOccurrenceTuple>} */
	let occurrences = [];
	if (Array.isArray(expandedOccurrences) && expandedOccurrences.length > 0) {
		occurrences = expandedOccurrences;
	} else if (Array.isArray(ride?.occurrences) && ride.occurrences.length > 0) {
		occurrences = /** @type {Array<WidgetOccurrenceTuple>} */ (
			ride.occurrences.map(toOccurrenceTuple).filter(Boolean)
		);
	} else if (ride?.nextOccurrenceStart) {
		const rawId = ride?.occurrenceId ?? ride?.nextOccurrenceId;
		const occurrenceId = rawId != null ? String(rawId).trim() : '';
		occurrences = [
			occurrenceId
				? [String(ride.nextOccurrenceStart), ride?.nextOccurrenceEnd ?? null, occurrenceId]
				: [String(ride.nextOccurrenceStart), ride?.nextOccurrenceEnd ?? null]
		];
	}

	/** @type {Record<string, any>} */
	const compactRide = {
		id: ride?.id ?? null,
		slug: ride?.slug ?? '',
		title: ride?.title ?? '',
		summary: ride?.summary ?? null,
		timezone: ride?.timezone ?? null,
		hostGroupId: ride?.hostGroupId ?? ride?.host_group_id ?? null,
		startLocationName: ride?.startLocationName ?? null,
		startLocationAddress: ride?.startLocationAddress ?? null,
		startLatitude: ride?.startLatitude ?? null,
		startLongitude: ride?.startLongitude ?? null,
		nextOccurrenceStart: ride?.nextOccurrenceStart ?? occurrences[0]?.[0] ?? null,
		nextOccurrenceEnd: ride?.nextOccurrenceEnd ?? occurrences[0]?.[1] ?? null,
		recurrenceEnabled: Boolean(ride?.recurrenceEnabled),
		group: compactGroup,
		externalOrganizerName,
		imageUrls: primaryImage ? [primaryImage] : [],
		difficultyLevels,
		ridingDisciplines,
		occurrences
	};
	if (paceNotes) {
		compactRide.paceNotes = paceNotes;
	}
	return compactRide;
}

/**
 * Deduplicate and normalize published club rows for the widget builder and attribution index.
 * @internal
 * @param {any[]} rows
 * @returns {{
 *   id: string | null,
 *   slug: string,
 *   name: string,
 *   city: string,
 *   state: string,
 *   rideCount: number,
 *   website_url?: string,
 *   social_links?: Record<string, any> | null
 * }[]}
 */
export function uniqOrganizations(rows) {
	/** @type {Map<string, { id: string | null, slug: string, name: string, city: string, state: string, rideCount: number, website_url?: string, social_links?: Record<string, any> | null }>} */
	const bySlug = new Map();
	for (const row of Array.isArray(rows) ? rows : []) {
		const slug = safeString(row?.slug).toLowerCase();
		const name = safeString(row?.name);
		if (!slug || !name || bySlug.has(slug)) continue;
		const websiteUrl = safeString(row?.website_url ?? row?.websiteUrl);
		const socialLinks =
			row?.social_links && typeof row.social_links === 'object' && !Array.isArray(row.social_links)
				? row.social_links
				: row?.socialLinks && typeof row.socialLinks === 'object' && !Array.isArray(row.socialLinks)
					? row.socialLinks
					: null;
		bySlug.set(slug, {
			id: typeof row?.id === 'string' || typeof row?.id === 'number' ? String(row.id) : null,
			slug,
			name,
			city: safeString(row?.city),
			state: safeString(row?.state_region || row?.state),
			rideCount: Number(row?.rideCount ?? 0) || 0,
			...(websiteUrl ? { website_url: websiteUrl } : {}),
			...(socialLinks ? { social_links: socialLinks } : {})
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
			let query = supabase
				.from('groups')
				.select('id,name,slug,city,state_region,website_url,social_links');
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

	const geocodeResults = await searchGeocodeWithUsZipScope(geocodeQuery, {
		limit: 1,
		fetchImpl,
		geocode
	}).catch(() => []);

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
 *   geocode: (query: string, opts?: any) => Promise<any[]>,
 *   supabase?: any,
 *   organizations?: any[] | null,
 *   nowIso?: string
 * }} options
 */
export async function loadRideWidgetFrameData({
	url,
	fetchImpl,
	geocode,
	supabase = undefined,
	organizations = null,
	nowIso = new Date().toISOString()
}) {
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

	const resolvedSupabase = supabase === undefined ? await resolveDefaultServiceClient() : supabase;
	const needsOrganizationAttribution =
		Boolean(config.organizationSlug) && !Array.isArray(organizations);

	const [ridesResult, fetchedOrganizations] = await Promise.all([
		resolvedSupabase && typeof resolvedSupabase.from === 'function'
			? queryPublishedUpcomingRides(resolvedSupabase, new URLSearchParams({ scope: 'global' }), {
					useMaterializedView: true,
					nowIso
				}).catch(() => ({ data: [] }))
			: fetchImpl('/api/rides?scope=global')
					.then((res) => (res ? res.json().catch(() => ({ data: [] })) : { data: [] }))
					.catch(() => ({ data: [] })),
		needsOrganizationAttribution && resolvedSupabase && typeof resolvedSupabase.from === 'function'
			? fetchAllWidgetOrganizations(resolvedSupabase).catch(() => [])
			: Promise.resolve(null)
	]);

	const rides = (Array.isArray(ridesResult?.data) ? ridesResult.data : []).filter(
		(ride) => !isNonCyclingRideEvent(ride)
	);
	const resolvedOrganizations = Array.isArray(organizations)
		? organizations
		: Array.isArray(fetchedOrganizations)
			? fetchedOrganizations
			: null;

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
	let filteredRides = filterRidesForWidget(rides, config, {
		center,
		organizations: resolvedOrganizations
	});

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

	const occurrencesByRideId = await expandWidgetRecurringOccurrences(
		resolvedSupabase,
		filteredRides,
		{
			nowIso
		}
	);
	const compactRides = filteredRides.map((ride) =>
		projectCompactWidgetRide(
			ride,
			ride?.id ? (occurrencesByRideId.get(String(ride.id)) ?? null) : null
		)
	);

	return {
		config,
		rides: compactRides,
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
		fetchImpl('/api/rides?scope=global').catch(() => null)
	]);

	const ridesPayload = ridesResponse ? await ridesResponse.json().catch(() => ({ data: [] })) : {};
	const upcomingRides = (Array.isArray(ridesPayload?.data) ? ridesPayload.data : []).filter(
		(ride) => !isNonCyclingRideEvent(ride)
	);
	const activeOrganizations = aggregateUpcomingRideOrganizations(upcomingRides, {
		organizations: directoryOrganizations
	});
	const activeBySlug = new Map(activeOrganizations.map((org) => [org.slug, org]));

	/** @type {{ id?: string | null, slug: string, name: string, city: string, state: string, rideCount: number }[]} */
	let organizations;
	if (Array.isArray(directoryOrganizations)) {
		/** @type {Map<string, { id?: string | null, slug: string, name: string, city: string, state: string, rideCount: number }>} */
		const mergedBySlug = new Map();
		for (const org of directoryOrganizations) {
			const active = activeBySlug.get(org.slug);
			mergedBySlug.set(org.slug, {
				id: org.id ?? null,
				slug: org.slug,
				name: org.name,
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
