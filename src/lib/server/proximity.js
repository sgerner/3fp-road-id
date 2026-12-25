import { safeTrim } from '#lib/server/text.js';
import {
	CA_PROVINCES,
	US_STATES,
	buildGroupsDirectoryHref,
	expandRegionCandidates,
	normalizeCountryCode,
	normalizeRegionCode,
	parseCoordinates
} from './visitorLocation.js';
import {
	US_TERRITORY_COUNTRY_CODES,
	US_TIMEZONE_POSTGREST_OR,
	buildRideSeriesKey,
	compareIsoTimestamps,
	inferCountryFromTimezone,
	isCommercialRideTour,
	isNonCyclingRideEvent,
	isUsRideTimezone,
	projectRideReadFields,
	resolveEarliestFutureOccurrence,
	sanitizeRideLocationName
} from './rideReadProjection.js';
import { resolveTimezoneFromCoordinates } from './timezones.js';
import { rankGroupsForCoverDiscovery } from '../groups/media.js';

export const DEFAULT_PROXIMITY_RADIUS_MILES = 250;
/** @internal */
export const HOMEPAGE_NEARBY_CANDIDATE_LIMIT = 100;
const HOMEPAGE_NEARBY_RIDE_COUNT = 2;
const HOMEPAGE_LOCAL_URGENCY_RADIUS_MILES = 25;
const HOMEPAGE_URGENCY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const HOMEPAGE_GROUP_COLUMNS = [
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

const HOMEPAGE_FEATURED_RIDE_SELECT = `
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

const FALLBACK_RIDE_SELECT = `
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
	group:groups(id,slug,name,city,state_region,country,latitude,longitude,is_published),
	upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)
`;

function escapeRegex(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function distanceMiles(from, to) {
	const start = parseCoordinates(from?.latitude, from?.longitude);
	const end = parseCoordinates(to?.latitude, to?.longitude);
	if (start.latitude === null || end.latitude === null) return null;

	const radians = (degrees) => (degrees * Math.PI) / 180;
	const latDistance = radians(end.latitude - start.latitude);
	const lonDistance = radians(end.longitude - start.longitude);
	const a =
		Math.sin(latDistance / 2) ** 2 +
		Math.cos(radians(start.latitude)) *
			Math.cos(radians(end.latitude)) *
			Math.sin(lonDistance / 2) ** 2;
	const clamped = Math.min(1, Math.max(0, a));
	return 3958.8 * 2 * Math.asin(Math.sqrt(clamped));
}

export function containsWholeWord(haystack, needle) {
	let target = safeTrim(haystack).toLowerCase();
	const token = safeTrim(needle).toLowerCase();
	if (!target || !token) return false;

	if (token === 'virginia') {
		target = target.replace(/(^|[^\p{L}\p{N}])west\s+virginia($|[^\p{L}\p{N}])/gu, '$1$2');
	}

	const pattern = new RegExp(
		`(^|[^\\p{L}\\p{N}])${escapeRegex(token).replace(/\s+/g, '\\s+')}($|[^\\p{L}\\p{N}])`,
		'u'
	);
	return pattern.test(target);
}

function matchesAnyWholeWord(haystack, needles = []) {
	for (const needle of needles) {
		if (containsWholeWord(haystack, needle)) return true;
	}
	return false;
}

function stripPostalCode(value) {
	return safeTrim(value)
		.replace(/\s+\d{5}(?:-\d{4})?$/, '')
		.replace(/\s+[A-Za-z]\d[A-Za-z]\s*\d[A-Za-z]\d$/, '')
		.trim();
}

const OVERSEAS_COLLISION_PATTERNS = {
	ID: /\b(?:bali|ubud|denpasar|badung|gianyar|kuta|seminyak|canggu|jakarta|bandung|surabaya|yogyakarta|medan|makassar|lombok|jawa|sumatra|indonesia)\b/i,
	IN: /\b(?:delhi|new\s+delhi|mumbai|bengaluru|bangalore|pune|hyderabad|chennai|kolkata|ahmedabad|jaipur|gurgaon|gurugram|noida|chandigarh|kochi|goa|karnataka|maharashtra|tamil\s+nadu|telangana|kerala|gujarat|uttar\s+pradesh|rajasthan|haryana|india)\b/i,
	DE: /\b(?:berlin|munich|münchen|munchen|hamburg|frankfurt|cologne|köln|koln|stuttgart|düsseldorf|dusseldorf|leipzig|dresden|hannover|nuremberg|nürnberg|bremen|bonn|bavaria|bayern|nrw|hessen|baden|germany|deutschland)\b/i,
	CO: /\b(?:bogota|bogotá|medellin|medellín|cali|cartagena|barranquilla|bucaramanga|antioquia|cundinamarca|colombia)\b/i
};

function resolveSanitizedRideSources(ride) {
	const address = ride?.startLocationAddress ?? ride?.start_location_address ?? '';
	const rawName = ride?.startLocationName ?? ride?.start_location_name ?? '';
	const cleanName = sanitizeRideLocationName({
		startLocationName: rawName,
		startLocationAddress: address,
		title: ride?.title ?? '',
		group: ride?.group ?? {
			city: ride?.group_city,
			state_region: ride?.group_state_region
		}
	});
	return [address, cleanName];
}

function splitCleanSegments(raw) {
	const text = safeTrim(raw);
	if (!text) return [];
	return text
		.split(',')
		.map((part) => safeTrim(part))
		.filter(Boolean)
		.filter((part, idx) => idx === 0 || !/^\d{4,6}(?:-\d{4})?$/.test(part));
}

function isAmericanSamoaCoordinate(latitude, longitude) {
	return latitude >= -15.0 && latitude <= -11.0 && longitude >= -171.15 && longitude <= -168.0;
}

export function inferRideCountry(ride) {
	const rawGroupCountry = normalizeCountryCode(ride?.group?.country ?? ride?.group_country);
	const groupCountry = US_TERRITORY_COUNTRY_CODES.has(rawGroupCountry) ? 'US' : rawGroupCountry;
	if (groupCountry) return groupCountry;

	const tzCountry = inferCountryFromTimezone(ride?.timezone);

	const coords = parseCoordinates(
		ride?.startLatitude ?? ride?.start_latitude,
		ride?.startLongitude ?? ride?.start_longitude
	);
	let coordCountry = '';
	if (coords.latitude !== null && coords.longitude !== null) {
		const coordTz = resolveTimezoneFromCoordinates(coords.latitude, coords.longitude);
		if (
			coordTz === 'Pacific/Apia' &&
			isAmericanSamoaCoordinate(coords.latitude, coords.longitude)
		) {
			coordCountry = 'US';
		} else {
			coordCountry = inferCountryFromTimezone(coordTz);
		}
		if (!coordCountry) {
			if (
				(coords.latitude >= 17.5 &&
					coords.latitude <= 72.0 &&
					coords.longitude >= -180.0 &&
					coords.longitude <= -64.0) ||
				isAmericanSamoaCoordinate(coords.latitude, coords.longitude)
			) {
				coordCountry = 'US';
			} else {
				coordCountry = 'ZZ';
			}
		}
	}

	const sources = resolveSanitizedRideSources(ride);

	for (const raw of sources) {
		const segments = splitCleanSegments(raw);
		if (!segments.length) continue;

		const tail = stripPostalCode(segments[segments.length - 1]);
		const tailUpper = tail.toUpperCase();
		const prev = segments.length >= 2 ? stripPostalCode(segments[segments.length - 2]) : '';
		const priorText = segments.slice(0, -1).join(', ');

		if (
			['UNITED STATES', 'UNITED STATES OF AMERICA', 'USA', 'U.S.A.', 'U.S.', 'US'].includes(
				tailUpper
			)
		) {
			return 'US';
		}

		const normalizedTailCountry = normalizeCountryCode(tail);
		if (normalizedTailCountry && tail.length > 2) {
			return normalizedTailCountry;
		}

		if (tailUpper === 'CA') {
			if (coordCountry && coordCountry !== 'US') {
				return coordCountry === 'ZZ' ? 'CA' : coordCountry;
			}
			if (tzCountry && tzCountry !== 'US') {
				return tzCountry === 'ZZ' ? 'CA' : tzCountry;
			}
			if (prev) {
				const caCode = normalizeRegionCode('CA', prev);
				return CA_PROVINCES[caCode] ? 'CA' : 'US';
			}
		}

		if (tail.length === 2 && normalizedTailCountry) {
			if (coordCountry && coordCountry !== 'US') {
				return normalizedTailCountry;
			}
			if (tzCountry && tzCountry !== 'US') {
				return normalizedTailCountry;
			}
			const collisionPattern = OVERSEAS_COLLISION_PATTERNS[tailUpper];
			if (collisionPattern && collisionPattern.test(priorText)) {
				return normalizedTailCountry;
			}
		}

		const usStateCode = normalizeRegionCode('US', tail);
		if (US_STATES[usStateCode] && (segments.length >= 2 || tail.length > 2)) {
			if (coordCountry && coordCountry !== 'US') {
				return coordCountry;
			}
			if (tzCountry && tzCountry !== 'US') {
				return tzCountry;
			}
			return 'US';
		}

		if (normalizedTailCountry) {
			return normalizedTailCountry;
		}
	}

	if (coordCountry) return coordCountry;
	if (tzCountry) return tzCountry;

	return '';
}

function isSegmentTrailingCountry(last, prev, rideCountry) {
	if (!last) return false;
	const upper = last.toUpperCase();
	if (last.length > 2 && Boolean(normalizeCountryCode(last))) return true;
	if (['US', 'USA', 'U.S.A.', 'U.S.'].includes(upper)) return true;
	if (upper === 'CA') {
		if (rideCountry === 'CA') return true;
		if (prev && CA_PROVINCES[normalizeRegionCode('CA', prev)]) return true;
		return false;
	}
	if (last.length === 2 && Boolean(normalizeCountryCode(last))) {
		if (!US_STATES[normalizeRegionCode('US', last)]) return true;
		if (rideCountry && rideCountry !== 'US') return true;
	}
	return false;
}

export function extractRideRegionText(ride) {
	const parts = [];
	const groupState = safeTrim(ride?.group?.state_region ?? ride?.group_state_region);
	if (groupState) parts.push(groupState);

	const rideCountry = inferRideCountry(ride);
	const sources = resolveSanitizedRideSources(ride);
	for (const raw of sources) {
		const segments = splitCleanSegments(raw);
		// Multi-segment address rule: never treat a single-segment venue/title string as a region
		if (segments.length < 2) continue;

		const last = stripPostalCode(segments[segments.length - 1]);
		const prev = stripPostalCode(segments[segments.length - 2]);
		const lastIsCountry = isSegmentTrailingCountry(last, prev, rideCountry);
		if (lastIsCountry && segments.length < 3) continue;

		const regionSeg = stripPostalCode(
			lastIsCountry ? segments[segments.length - 2] : segments[segments.length - 1]
		);
		if (regionSeg) parts.push(regionSeg);
	}
	return Array.from(new Set(parts)).join(' | ');
}

export function extractRideCityText(ride) {
	const parts = [];
	const groupCity = safeTrim(ride?.group?.city ?? ride?.group_city);
	if (groupCity) parts.push(groupCity);

	const rideCountry = inferRideCountry(ride);
	const sources = resolveSanitizedRideSources(ride);
	for (const raw of sources) {
		const segments = splitCleanSegments(raw);
		if (segments.length === 1 || segments.length === 2) {
			parts.push(segments[0]);
		} else if (segments.length >= 3) {
			const last = stripPostalCode(segments[segments.length - 1]);
			const prev = stripPostalCode(segments[segments.length - 2]);
			const lastIsCountry = isSegmentTrailingCountry(last, prev, rideCountry);
			parts.push(segments.slice(0, lastIsCountry ? -2 : -1).join(', '));
		}
	}
	return parts.join(' | ');
}

function resolveFallbackTarget(location) {
	const city = safeTrim(location?.city);
	const rawRegion = safeTrim(location?.stateRegion || location?.region);
	let country = normalizeCountryCode(location?.country);

	if (!country && rawRegion) {
		const usCode = normalizeRegionCode('US', rawRegion);
		if (US_STATES[usCode]) country = 'US';
	}
	if (!country || (!city && !rawRegion)) return null;

	return {
		city,
		rawRegion,
		country,
		regionCode: normalizeRegionCode(country, rawRegion),
		regionCandidates: expandRegionCandidates(country, rawRegion)
	};
}

/**
 * Deduplicate sorted ride candidates by normalized series key while preserving order.
 *
 * @template {Record<string, any>} T
 * @param {T[]} rides
 * @returns {T[]}
 */
function dedupeRidesBySeriesKey(rides) {
	/** @type {T[]} */
	const result = [];
	/** @type {Set<string>} */
	const seenSeriesKeys = new Set();
	for (const ride of rides) {
		if (!ride) continue;
		const seriesKey = buildRideSeriesKey(ride);
		if (seriesKey) {
			if (seenSeriesKeys.has(seriesKey)) continue;
			seenSeriesKeys.add(seriesKey);
		}
		result.push(ride);
	}
	return result;
}

/** @internal */
export function matchNearbyRidesInMemory(
	rides,
	location,
	{ maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES, limit = 25 } = {}
) {
	const items = (Array.isArray(rides) ? rides : []).filter(
		(ride) => !isCommercialRideTour(ride) && !isNonCyclingRideEvent(ride)
	);
	const visitorCoords = parseCoordinates(location?.latitude, location?.longitude);
	const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : items.length;
	const visitorCountry = normalizeCountryCode(location?.country);

	if (visitorCoords.latitude !== null) {
		const sorted = items
			.filter((ride) => {
				if (visitorCountry === 'US') {
					const tz = safeTrim(ride?.timezone);
					if (tz && tz.toUpperCase() !== 'UTC' && !isUsRideTimezone(tz)) return false;
					const country = inferRideCountry(ride);
					if (country && country !== 'US') return false;
				}
				return true;
			})
			.map((ride) => {
				const ownCoords = parseCoordinates(
					ride?.startLatitude ?? ride?.start_latitude,
					ride?.startLongitude ?? ride?.start_longitude
				);
				const targetCoords =
					ownCoords.latitude !== null
						? ownCoords
						: parseCoordinates(ride?.group?.latitude, ride?.group?.longitude);
				const dist = distanceMiles(visitorCoords, targetCoords);
				return dist !== null && dist <= maxMiles
					? {
							...ride,
							distanceMiles: dist,
							matchScore: 30 - dist / 10
						}
					: null;
			})
			.filter(Boolean)
			.sort((a, b) => {
				if (a.distanceMiles !== b.distanceMiles) return a.distanceMiles - b.distanceMiles;
				return String(a.nextOccurrenceStart || '').localeCompare(
					String(b.nextOccurrenceStart || '')
				);
			});
		return dedupeRidesBySeriesKey(sorted).slice(0, safeLimit);
	}

	const target = resolveFallbackTarget(location);
	if (!target) return [];

	const sortedFallback = items
		.filter((ride) => {
			if (target.country === 'US') {
				const tz = safeTrim(ride?.timezone);
				if (tz && tz.toUpperCase() !== 'UTC' && !isUsRideTimezone(tz)) return false;
			}
			return inferRideCountry(ride) === target.country;
		})
		.map((ride) => {
			const cityMatched = Boolean(
				target.city && containsWholeWord(extractRideCityText(ride), target.city)
			);
			const regionMatched = Boolean(
				target.rawRegion &&
				matchesAnyWholeWord(extractRideRegionText(ride), target.regionCandidates)
			);
			const qualifies = target.rawRegion ? regionMatched : cityMatched;
			if (!qualifies) return null;
			return {
				...ride,
				distanceMiles: null,
				matchScore: (cityMatched ? 8 : 0) + (regionMatched ? 3 : 0)
			};
		})
		.filter(Boolean)
		.sort((a, b) => {
			if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
			return String(a.nextOccurrenceStart || '').localeCompare(String(b.nextOccurrenceStart || ''));
		});
	return dedupeRidesBySeriesKey(sortedFallback).slice(0, safeLimit);
}
function formatNearbyRideRow(row) {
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

	const projected = projectRideReadFields({
		...row,
		group,
		imageUrls
	});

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
		startLocationName: projected.startLocationName,
		startLocationAddress: row.start_location_address ?? row.startLocationAddress ?? null,
		startLatitude: projected.startLatitude,
		startLongitude: projected.startLongitude,
		nextOccurrenceStart: earliestOccurrence
			? earliestOccurrence.starts_at
			: (row.next_occurrence_start ?? row.nextOccurrenceStart ?? null),
		nextOccurrenceEnd: earliestOccurrence
			? (earliestOccurrence.ends_at ?? null)
			: (row.next_occurrence_end ?? row.nextOccurrenceEnd ?? null),
		imageUrls,
		isNoDrop: projected.isNoDrop,
		rideDetails: projected.rideDetails,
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

function postFilterRpcRideCandidates(
	formattedRows,
	location,
	{ maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES, limit = 25 } = {}
) {
	const effectiveMaxMiles = maxMiles > 0 ? maxMiles : DEFAULT_PROXIMITY_RADIUS_MILES;
	const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : formattedRows.length;
	const visitorCoords = parseCoordinates(location?.latitude, location?.longitude);

	if (visitorCoords.latitude === null) {
		return matchNearbyRidesInMemory(formattedRows, location, {
			maxMiles: effectiveMaxMiles,
			limit: safeLimit
		});
	}

	const visitorCountry = normalizeCountryCode(location?.country);

	const filtered = formattedRows
		.filter((ride) => {
			if (!ride || isCommercialRideTour(ride) || isNonCyclingRideEvent(ride)) return false;
			if (visitorCountry === 'US') {
				const tz = safeTrim(ride.timezone);
				if (tz && tz.toUpperCase() !== 'UTC' && !isUsRideTimezone(tz)) return false;
				const country = inferRideCountry(ride);
				if (country && country !== 'US') return false;
			}
			return true;
		})
		.map((ride) => {
			const ownCoords = parseCoordinates(ride.startLatitude, ride.startLongitude);
			if (ownCoords.latitude !== null) {
				const dist = distanceMiles(visitorCoords, ownCoords);
				if (dist === null || dist > effectiveMaxMiles) return null;
				const rpcDist =
					typeof ride.distanceMiles === 'number' && Number.isFinite(ride.distanceMiles)
						? ride.distanceMiles
						: dist;
				return {
					...ride,
					distanceMiles: rpcDist,
					matchScore: ride.matchScore ?? 30 - rpcDist / 10
				};
			}
			const rpcDist =
				typeof ride.distanceMiles === 'number' && Number.isFinite(ride.distanceMiles)
					? ride.distanceMiles
					: null;
			if (rpcDist === null || rpcDist > effectiveMaxMiles || !ride.group) return null;
			return ride;
		})
		.filter(Boolean);
	return dedupeRidesBySeriesKey(filtered).slice(0, safeLimit);
}

async function fetchNearbyRidesFallback(
	supabase,
	location,
	{
		maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES,
		limit = 25,
		nowIso = /** @type {string | undefined} */ (undefined),
		scanCeiling = 2000
	} = {}
) {
	const visitorCoords = parseCoordinates(location?.latitude, location?.longitude);
	if (visitorCoords.latitude === null && !resolveFallbackTarget(location)) {
		return { data: [], error: null };
	}

	const effectiveMaxMiles = maxMiles > 0 ? maxMiles : DEFAULT_PROXIMITY_RADIUS_MILES;
	const cutoffIso = nowIso || new Date().toISOString();
	const maxScanRows =
		typeof scanCeiling === 'number' && Number.isFinite(scanCeiling) && scanCeiling > 0
			? Math.max(1, Math.floor(scanCeiling))
			: 2000;
	const pageSize = Math.min(1000, maxScanRows);
	const rows = [];
	let from = 0;

	while (from < maxScanRows) {
		const windowSize = Math.min(pageSize, maxScanRows - from);
		let query = supabase
			.from('activity_events')
			.select(FALLBACK_RIDE_SELECT)
			.eq('activity_type', 'ride')
			.eq('status', 'published')
			.eq('upcoming_occurrences.status', 'scheduled')
			.gte('upcoming_occurrences.starts_at', cutoffIso);

		if (normalizeCountryCode(location?.country) === 'US' && typeof query.or === 'function') {
			query = query.or(US_TIMEZONE_POSTGREST_OR);
		}

		const orderedByStart = query.order('next_occurrence_start', {
			ascending: true,
			nullsFirst: true
		});
		const ordered =
			orderedByStart && typeof orderedByStart.order === 'function'
				? orderedByStart.order('id', { ascending: true })
				: orderedByStart;
		const supportsRange = typeof ordered.range === 'function';
		const { data, error } = supportsRange
			? await ordered.range(from, from + windowSize - 1)
			: await ordered.limit(windowSize);

		if (error) return { data: [], error };
		const chunk = Array.isArray(data) ? data : [];
		rows.push(...chunk);
		if (!supportsRange || chunk.length < windowSize) break;
		from += chunk.length;
	}

	const formatted = rows
		.flatMap((row) => {
			if (row?.upcoming_occurrences !== undefined || row?.activity_occurrences !== undefined) {
				const earliest = resolveEarliestFutureOccurrence(
					row.upcoming_occurrences ?? row.activity_occurrences,
					cutoffIso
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
			return compareIsoTimestamps(mapped.nextOccurrenceStart, cutoffIso) >= 0 ? [mapped] : [];
		})
		.sort(
			(a, b) =>
				compareIsoTimestamps(a.nextOccurrenceStart, b.nextOccurrenceStart) ||
				safeTrim(a.id).localeCompare(safeTrim(b.id))
		);
	return {
		data: matchNearbyRidesInMemory(formatted, location, {
			maxMiles: effectiveMaxMiles,
			limit
		}),
		error: null
	};
}

export async function fetchNearbyRides(
	supabase,
	location,
	{
		maxMiles = DEFAULT_PROXIMITY_RADIUS_MILES,
		limit = 25,
		minResults = /** @type {number | undefined} */ (undefined),
		nowIso = /** @type {string | undefined} */ (undefined),
		scanCeiling = 2000
	} = {}
) {
	if (!supabase || !location?.hasLocalScope) return { data: [], error: null };

	const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 25;
	const rpcLimit = Math.max(safeLimit * 10, 50);

	const { data, error } = await supabase.rpc('match_nearby_rides', {
		p_lat: location.hasCoordinates ? location.latitude : null,
		p_lon: location.hasCoordinates ? location.longitude : null,
		p_city: safeTrim(location.city) || null,
		p_region: safeTrim(location.stateRegion || location.region) || null,
		p_country: safeTrim(location.country) || null,
		p_max_miles: maxMiles,
		p_limit: rpcLimit
	});

	if (error) return { data: [], error };

	const rawRows = Array.isArray(data) ? data : [];
	const formatted = rawRows.map(formatNearbyRideRow).filter((row) => row !== null);
	const postFiltered = postFilterRpcRideCandidates(formatted, location, {
		maxMiles,
		limit: safeLimit
	});

	// The fallback scans every upcoming ride, so a caller that displays only a few
	// results can set minResults to skip it once the RPC has supplied that many.
	if (
		postFiltered.length < Math.min(minResults ?? safeLimit, safeLimit) &&
		rawRows.length > postFiltered.length &&
		typeof supabase.from === 'function'
	) {
		const fallback = await fetchNearbyRidesFallback(supabase, location, {
			maxMiles,
			limit: safeLimit,
			nowIso,
			scanCeiling
		});
		if (!fallback.error && Array.isArray(fallback.data) && fallback.data.length) {
			const mergedById = new Map();
			for (const ride of [...fallback.data, ...postFiltered]) {
				if (ride?.id && !mergedById.has(ride.id)) {
					mergedById.set(ride.id, ride);
				}
			}
			const merged = dedupeRidesBySeriesKey(
				Array.from(mergedById.values()).sort((left, right) => {
					if (left.distanceMiles !== null && right.distanceMiles !== null) {
						if (left.distanceMiles !== right.distanceMiles) {
							return left.distanceMiles - right.distanceMiles;
						}
					} else if ((right.matchScore ?? 0) !== (left.matchScore ?? 0)) {
						return (right.matchScore ?? 0) - (left.matchScore ?? 0);
					}
					return (
						compareIsoTimestamps(left.nextOccurrenceStart, right.nextOccurrenceStart) ||
						safeTrim(left.id).localeCompare(safeTrim(right.id))
					);
				})
			).slice(0, safeLimit);
			return { data: merged, error: null };
		}
	}

	return {
		data: postFiltered,
		error: null
	};
}

function isLocalHomepageRide(ride, visitorCity) {
	if (typeof ride?.distanceMiles === 'number' && Number.isFinite(ride.distanceMiles)) {
		return ride.distanceMiles <= HOMEPAGE_LOCAL_URGENCY_RADIUS_MILES;
	}
	if (typeof ride?.matchScore === 'number' && Number.isFinite(ride.matchScore)) {
		if (ride.matchScore >= 8) return true;
	}
	return Boolean(visitorCity && containsWholeWord(extractRideCityText(ride), visitorCity));
}

/** @internal */
export function rankHomepageNearbyRides(
	rides,
	visitorLocation,
	{ nowIso = new Date().toISOString() } = {}
) {
	const items = Array.isArray(rides) ? rides.filter(Boolean) : [];
	if (items.length <= 1) return items.slice();

	const parsedNowMs = Date.parse(String(nowIso ?? ''));
	const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
	const urgencyDeadlineMs = nowMs + HOMEPAGE_URGENCY_WINDOW_MS;
	const visitorCity = safeTrim(visitorLocation?.city);

	const homepageTier = (ride) => {
		const isLocal = isLocalHomepageRide(ride, visitorCity);
		const startMs = Date.parse(String(ride?.nextOccurrenceStart ?? ''));
		const isWithin7Days = Number.isFinite(startMs) && startMs <= urgencyDeadlineMs;
		if (isLocal && isWithin7Days) return 0;
		if (isWithin7Days) return 1;
		if (isLocal) return 2;
		return 3;
	};

	return items.slice().sort((left, right) => {
		const tierDiff = homepageTier(left) - homepageTier(right);
		if (tierDiff !== 0) return tierDiff;

		const startDiff = compareIsoTimestamps(left?.nextOccurrenceStart, right?.nextOccurrenceStart);
		if (startDiff !== 0) return startDiff;

		if (
			typeof left?.distanceMiles === 'number' &&
			Number.isFinite(left.distanceMiles) &&
			typeof right?.distanceMiles === 'number' &&
			Number.isFinite(right.distanceMiles) &&
			left.distanceMiles !== right.distanceMiles
		) {
			return left.distanceMiles - right.distanceMiles;
		}

		const scoreDiff = (right?.matchScore ?? 0) - (left?.matchScore ?? 0);
		if (scoreDiff !== 0) return scoreDiff;

		return safeTrim(left?.id).localeCompare(safeTrim(right?.id));
	});
}

export async function loadHomepageDiscoveryData({
	supabase,
	visitorLocation,
	siteOrigin = '',
	nowIso = new Date().toISOString()
}) {
	const hasLocalScope = Boolean(visitorLocation?.hasLocalScope);
	const verifiedVisitorCountry = normalizeCountryCode(visitorLocation?.country) || 'US';

	let featuredRidesQuery = supabase
		.from('activity_events')
		.select(HOMEPAGE_FEATURED_RIDE_SELECT)
		.eq('activity_type', 'ride')
		.eq('status', 'published')
		.eq('upcoming_occurrences.status', 'scheduled')
		.gte('upcoming_occurrences.starts_at', nowIso);

	if (typeof featuredRidesQuery.or === 'function') {
		featuredRidesQuery = featuredRidesQuery.or(US_TIMEZONE_POSTGREST_OR);
	}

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
			.limit(24),
		hasLocalScope
			? fetchNearbyRides(supabase, visitorLocation, {
					maxMiles: DEFAULT_PROXIMITY_RADIUS_MILES,
					limit: HOMEPAGE_NEARBY_CANDIDATE_LIMIT,
					minResults: HOMEPAGE_NEARBY_RIDE_COUNT,
					nowIso
				})
			: Promise.resolve({ data: [], error: null }),
		featuredRidesQuery
			.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
			.limit(1, { referencedTable: 'upcoming_occurrences' })
			.order('next_occurrence_start', { ascending: true, nullsFirst: true })
			.order('id', { ascending: true })
			.limit(200)
	]);

	const localGroupsAvailable = hasLocalScope && !nearbyGroupsRes.error;
	const localGroups =
		localGroupsAvailable && Array.isArray(nearbyGroupsRes.data) ? nearbyGroupsRes.data : [];
	const featuredGroups = rankGroupsForCoverDiscovery(
		Array.isArray(featuredGroupsRes.data) ? featuredGroupsRes.data : []
	).slice(0, 3);
	const nearbyCandidates =
		!nearbyRidesRes.error && Array.isArray(nearbyRidesRes.data) ? nearbyRidesRes.data : [];
	const nearbyRides = rankHomepageNearbyRides(nearbyCandidates, visitorLocation, { nowIso }).slice(
		0,
		HOMEPAGE_NEARBY_RIDE_COUNT
	);
	const fallbackRides = (Array.isArray(featuredRidesRes.data) ? featuredRidesRes.data : [])
		.flatMap((row) => {
			if (!row) return [];
			const rawTz = safeTrim(row.timezone);
			if (rawTz && !isUsRideTimezone(rawTz)) return [];
			let mapped = null;
			if (row.upcoming_occurrences !== undefined || row.activity_occurrences !== undefined) {
				const earliest = resolveEarliestFutureOccurrence(
					row.upcoming_occurrences ?? row.activity_occurrences,
					nowIso
				);
				if (!earliest) return [];
				mapped = formatNearbyRideRow({
					...row,
					upcoming_occurrences: [earliest]
				});
			} else {
				mapped = formatNearbyRideRow(row);
				if (!mapped?.nextOccurrenceStart) return [];
				if (compareIsoTimestamps(mapped.nextOccurrenceStart, nowIso) < 0) return [];
			}
			if (!mapped || isCommercialRideTour(mapped) || isNonCyclingRideEvent(mapped)) return [];
			const rideCountry = inferRideCountry(mapped);
			if (rideCountry !== 'US' || rideCountry !== verifiedVisitorCountry) return [];
			return [mapped];
		})
		.sort(
			(a, b) =>
				compareIsoTimestamps(a.nextOccurrenceStart, b.nextOccurrenceStart) ||
				safeTrim(a.id).localeCompare(safeTrim(b.id))
		);
	const dedupedFallbackRides = dedupeRidesBySeriesKey(fallbackRides).slice(0, 2);

	const localRides = nearbyRides.length ? nearbyRides : dedupedFallbackRides;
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
	const scope = safeTrim(searchParams?.get('scope')).toLowerCase();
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
		scope !== 'global' &&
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
