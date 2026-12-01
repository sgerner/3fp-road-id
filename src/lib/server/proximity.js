import { compareIsoTimestamps, resolveEarliestFutureOccurrence } from './rideDirectory.js';
import { buildGroupsDirectoryHref } from './visitorLocation.js';

export const DEFAULT_PROXIMITY_RADIUS_MILES = 250;

export const HOMEPAGE_GROUP_COLUMNS = [
	'id',
	'slug',
	'name',
	'tagline',
	'city',
	'state_region',
	'country',
	'logo_url',
	'cover_photo_url',
	'latitude',
	'longitude'
].join(',');

export const HOMEPAGE_FEATURED_RIDE_SELECT = `
	id,
	title,
	slug,
	summary,
	description,
	timezone,
	status,
	host_user_id,
	host_group_id,
	start_location_name,
	start_location_address,
	start_latitude,
	start_longitude,
	next_occurrence_start,
	next_occurrence_end,
	ride_details(image_urls),
	group:groups(id,slug,name,city,state_region,country),
	upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)
`;

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function formatNearbyRideRow(row) {
	if (!row) return null;
	const imageUrls = Array.isArray(row.image_urls)
		? row.image_urls
		: Array.isArray(row.imageUrls)
			? row.imageUrls
			: Array.isArray(row.ride_details)
				? (row.ride_details[0]?.image_urls ?? [])
				: (row.ride_details?.image_urls ?? []);

	const rawGroup = Array.isArray(row.group) ? row.group[0] : row.group;
	const group =
		rawGroup && rawGroup.is_published !== false
			? {
					id: rawGroup.id,
					slug: rawGroup.slug,
					name: rawGroup.name,
					city: rawGroup.city,
					state_region: rawGroup.state_region,
					country: rawGroup.country,
					...(rawGroup.latitude !== undefined ? { latitude: rawGroup.latitude } : {}),
					...(rawGroup.longitude !== undefined ? { longitude: rawGroup.longitude } : {})
				}
			: !rawGroup && row.group_id
				? {
						id: row.group_id,
						slug: row.group_slug,
						name: row.group_name,
						city: row.group_city,
						state_region: row.group_state_region,
						country: row.group_country
					}
				: null;

	const embeddedOccurrences = row.upcoming_occurrences ?? row.activity_occurrences;
	const hasEmbeddedOccurrences = embeddedOccurrences !== undefined;
	const earliestOccurrence = hasEmbeddedOccurrences
		? resolveEarliestFutureOccurrence(embeddedOccurrences)
		: null;
	if (hasEmbeddedOccurrences && !earliestOccurrence) return null;

	return {
		id: row.id,
		title: row.title,
		slug: row.slug,
		summary: row.summary ?? null,
		description: row.description ?? null,
		timezone: row.timezone ?? 'UTC',
		status: row.status ?? 'published',
		hostUserId: row.host_user_id ?? row.hostUserId ?? null,
		hostGroupId: row.host_group_id ?? row.hostGroupId ?? null,
		startLocationName: row.start_location_name ?? row.startLocationName ?? '',
		startLocationAddress: row.start_location_address ?? row.startLocationAddress ?? null,
		startLatitude: row.start_latitude ?? row.startLatitude ?? null,
		startLongitude: row.start_longitude ?? row.startLongitude ?? null,
		nextOccurrenceStart: earliestOccurrence
			? earliestOccurrence.starts_at
			: (row.next_occurrence_start ?? row.nextOccurrenceStart ?? null),
		nextOccurrenceEnd: earliestOccurrence
			? (earliestOccurrence.ends_at ?? null)
			: (row.next_occurrence_end ?? row.nextOccurrenceEnd ?? null),
		imageUrls,
		group,
		distanceMiles: row.distance_miles ?? row.distanceMiles ?? null,
		matchScore: row.match_score ?? row.matchScore ?? null
	};
}

export async function fetchNearbyGroups(
	supabase,
	location,
	{ maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES, limit = 50 } = {}
) {
	if (!supabase || !location?.hasLocalScope) return { data: [], error: null };

	const { data, error } = await supabase.rpc('match_nearby_groups', {
		p_lat: location.hasCoordinates ? location.latitude : null,
		p_lon: location.hasCoordinates ? location.longitude : null,
		p_city: safeTrim(location.city) || null,
		p_region: safeTrim(location.stateRegion || location.region) || null,
		p_country: safeTrim(location.country) || null,
		p_max_miles: maxMiles,
		p_limit: limit
	});

	if (error) return { data: [], error };
	return { data: Array.isArray(data) ? data : [], error: null };
}

export async function fetchNearbyRides(
	supabase,
	location,
	{ maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES, limit = 25 } = {}
) {
	if (!supabase || !location?.hasLocalScope) return { data: [], error: null };

	const { data, error } = await supabase.rpc('match_nearby_rides', {
		p_lat: location.hasCoordinates ? location.latitude : null,
		p_lon: location.hasCoordinates ? location.longitude : null,
		p_city: safeTrim(location.city) || null,
		p_region: safeTrim(location.stateRegion || location.region) || null,
		p_country: safeTrim(location.country) || null,
		p_max_miles: maxMiles,
		p_limit: limit
	});

	if (error) return { data: [], error };
	return {
		data: (Array.isArray(data) ? data : []).map(formatNearbyRideRow).filter((row) => row !== null),
		error: null
	};
}

export async function loadHomepageDiscoveryData({
	supabase,
	visitorLocation,
	siteOrigin = '',
	nowIso = new Date().toISOString()
}) {
	const hasLocalScope = Boolean(visitorLocation?.hasLocalScope);

	const [nearbyGroupsRes, featuredGroupsRes, nearbyRidesRes, featuredRidesRes] = await Promise.all([
		hasLocalScope
			? fetchNearbyGroups(supabase, visitorLocation, {
					maxMiles: DEFAULT_PROXIMITY_RADIUS_MILES,
					limit: 3
				})
			: Promise.resolve({ data: [], error: null }),
		supabase
			.from('groups')
			.select(HOMEPAGE_GROUP_COLUMNS)
			.eq('is_published', true)
			.not('cover_photo_url', 'is', null)
			.order('name')
			.limit(3),
		hasLocalScope
			? fetchNearbyRides(supabase, visitorLocation, {
					maxMiles: DEFAULT_PROXIMITY_RADIUS_MILES,
					limit: 2
				})
			: Promise.resolve({ data: [], error: null }),
		supabase
			.from('activity_events')
			.select(HOMEPAGE_FEATURED_RIDE_SELECT)
			.eq('activity_type', 'ride')
			.eq('status', 'published')
			.eq('upcoming_occurrences.status', 'scheduled')
			.gte('upcoming_occurrences.starts_at', nowIso)
			.order('id', { ascending: true })
			.limit(200)
	]);

	const localGroupsAvailable = hasLocalScope && !nearbyGroupsRes.error;
	const localGroups =
		localGroupsAvailable && Array.isArray(nearbyGroupsRes.data) ? nearbyGroupsRes.data : [];
	const featuredGroups = Array.isArray(featuredGroupsRes.data) ? featuredGroupsRes.data : [];
	const nearbyRides =
		!nearbyRidesRes.error && Array.isArray(nearbyRidesRes.data) ? nearbyRidesRes.data : [];
	const fallbackRides = (Array.isArray(featuredRidesRes.data) ? featuredRidesRes.data : [])
		.flatMap((row) => {
			if (row?.upcoming_occurrences !== undefined || row?.activity_occurrences !== undefined) {
				const earliest = resolveEarliestFutureOccurrence(
					row.upcoming_occurrences ?? row.activity_occurrences,
					nowIso
				);
				if (!earliest) return [];
				const mappedWithEarliest = formatNearbyRideRow({
					...row,
					upcoming_occurrences: [earliest]
				});
				return mappedWithEarliest ? [mappedWithEarliest] : [];
			}
			const mapped = formatNearbyRideRow(row);
			if (!mapped?.nextOccurrenceStart) return [];
			return compareIsoTimestamps(mapped.nextOccurrenceStart, nowIso) >= 0 ? [mapped] : [];
		})
		.sort(
			(a, b) =>
				compareIsoTimestamps(a.nextOccurrenceStart, b.nextOccurrenceStart) ||
				safeTrim(a.id).localeCompare(safeTrim(b.id))
		)
		.slice(0, 2);

	const localRides = nearbyRides.length ? nearbyRides : fallbackRides;
	const rideSource = nearbyRides.length ? 'local' : localRides.length ? 'featured' : null;
	const locationSource = localGroupsAvailable ? visitorLocation.source : null;
	const area = locationSource ? visitorLocation.label || '' : '';
	const groupsHref = buildGroupsDirectoryHref(visitorLocation);

	return {
		area,
		locationSource,
		groupsHref,
		featuredGroups,
		localGroups,
		localRides,
		rideSource,
		siteOrigin
	};
}

export function resolveGroupsDirectoryScope({ url, visitorLocation }) {
	const searchParams = url?.searchParams;
	const country = safeTrim(searchParams?.get('country')).toUpperCase();
	const state_region = safeTrim(searchParams?.get('state_region'));
	const explicitSortRaw = safeTrim(searchParams?.get('sort')).toLowerCase();
	const hasExplicitLocationParams = Boolean(
		searchParams?.has('country') || searchParams?.has('state_region')
	);
	const hasLocalVisitor = Boolean(visitorLocation?.hasLocalScope);

	const explicitSort =
		explicitSortRaw === 'name' || explicitSortRaw === 'proximity' ? explicitSortRaw : '';

	const proximityActive =
		hasLocalVisitor &&
		!country &&
		!state_region &&
		!hasExplicitLocationParams &&
		explicitSort !== 'name';

	const sort = proximityActive ? 'proximity' : 'name';
	const shouldSetPrivateNoStore = proximityActive;

	return {
		country,
		state_region,
		sort,
		proximityActive,
		proximityLabel: proximityActive ? safeTrim(visitorLocation?.label) : '',
		proximitySource: proximityActive ? (visitorLocation?.source ?? null) : null,
		shouldSetPrivateNoStore
	};
}

export function resolveRideDirectoryScope({ url, visitorLocation }) {
	const searchParams = url?.searchParams;
	const country = safeTrim(searchParams?.get('country')).toUpperCase();
	const state_region = safeTrim(searchParams?.get('state_region') ?? searchParams?.get('region'));
	const city = safeTrim(searchParams?.get('city'));
	const host_group_id = safeTrim(
		searchParams?.get('host_group_id') ?? searchParams?.get('hostGroupId')
	);
	const explicitSortRaw = safeTrim(searchParams?.get('sort')).toLowerCase();
	const hasExplicitLocationParams = Boolean(
		searchParams?.has('country') ||
		searchParams?.has('state_region') ||
		searchParams?.has('region') ||
		searchParams?.has('city')
	);
	const hasLocalVisitor = Boolean(visitorLocation?.hasLocalScope);

	const explicitSort =
		explicitSortRaw === 'proximity' ||
		explicitSortRaw === 'date' ||
		explicitSortRaw === 'soonest' ||
		explicitSortRaw === 'name'
			? explicitSortRaw
			: '';

	const explicitNonProximitySort =
		explicitSort === 'date' || explicitSort === 'soonest' || explicitSort === 'name';

	const proximityActive =
		hasLocalVisitor &&
		!country &&
		!state_region &&
		!city &&
		!host_group_id &&
		!hasExplicitLocationParams &&
		!explicitNonProximitySort;

	const sort = proximityActive ? 'proximity' : explicitNonProximitySort ? explicitSort : 'date';
	const shouldSetPrivateNoStore = proximityActive;

	return {
		country,
		state_region,
		city,
		host_group_id,
		sort,
		proximityActive,
		proximityLabel: proximityActive ? safeTrim(visitorLocation?.label) : '',
		proximitySource: proximityActive ? (visitorLocation?.source ?? null) : null,
		shouldSetPrivateNoStore,
		visitorHasLocalScope: hasLocalVisitor
	};
}
