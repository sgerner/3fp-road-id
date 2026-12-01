import { toEventDateKey } from '../calendar/monthGrid.js';
import { isValidLatLng } from '../map/leaflet.js';
import { getCustomRideImages, hasCustomRideImage } from '../rides/media.js';
import { formatMonthParam, parseMonthParam, parseRideUrlState } from '../url/directoryUrlState.js';
import {
	DEFAULT_PROXIMITY_RADIUS_MILES,
	fetchNearbyRides,
	resolveRideDirectoryScope
} from './proximity.js';
import {
	CA_PROVINCES,
	US_STATES,
	expandRegionCandidates,
	normalizeCountryCode,
	normalizeRegionCode
} from './visitorLocation.js';

export const RIDES_CHUNK_SIZE = 500;
export const RIDES_SAFETY_CEILING = 2000;
export const RECURRENCE_LOOKUP_BATCH_SIZE = 150;
export const RIDE_DIRECTORY_PAGE_SIZE = 24;
export const CANONICAL_RIDE_DIFFICULTY_LEVELS = [
	'Beginner',
	'Casual',
	'Challenging',
	'Expert',
	'Uncategorized'
];
const MAX_RELATED_SEARCH_IDS = RIDES_SAFETY_CEILING;

const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'on']);

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function coerceBoolean(value) {
	if (typeof value === 'boolean') return value;
	return TRUTHY_VALUES.has(safeTrim(value).toLowerCase());
}

function toEpochMs(value) {
	if (!value) return null;
	const ms = Date.parse(String(value));
	return Number.isFinite(ms) ? ms : null;
}

export function compareIsoTimestamps(left, right) {
	const leftMs = toEpochMs(left);
	const rightMs = toEpochMs(right);
	if (leftMs !== null && rightMs !== null && leftMs !== rightMs) {
		return leftMs - rightMs;
	}
	if (leftMs !== null && rightMs === null) return -1;
	if (leftMs === null && rightMs !== null) return 1;
	return safeTrim(left).localeCompare(safeTrim(right));
}

/**
 * @param {any} occurrences
 * @param {string | null} [nowIso]
 */
export function resolveEarliestFutureOccurrence(occurrences, nowIso = null) {
	const list = Array.isArray(occurrences)
		? occurrences
		: occurrences && typeof occurrences === 'object'
			? [occurrences]
			: [];
	const nowMs = nowIso ? toEpochMs(nowIso) : null;
	let earliest = null;
	/** @type {number | null} */
	let earliestMs = null;

	for (const occurrence of list) {
		if (!occurrence?.starts_at) continue;
		if (occurrence.status && occurrence.status !== 'scheduled') continue;
		const startMs = toEpochMs(occurrence.starts_at);
		if (startMs === null) continue;
		if (nowMs !== null && startMs < nowMs) continue;
		if (
			earliest === null ||
			earliestMs === null ||
			startMs < earliestMs ||
			(startMs === earliestMs &&
				safeTrim(occurrence.starts_at).localeCompare(safeTrim(earliest.starts_at)) < 0)
		) {
			earliest = occurrence;
			earliestMs = startMs;
		}
	}

	return earliest;
}

export function chunkArray(items, chunkSize) {
	const size = Math.max(1, Number(chunkSize) || 1);
	const list = Array.isArray(items) ? items : [];
	const chunks = [];
	for (let index = 0; index < list.length; index += size) {
		chunks.push(list.slice(index, index + size));
	}
	return chunks;
}

export function sanitizeIlikeTerm(rawSearch) {
	return safeTrim(rawSearch)
		.replace(/\p{Cc}/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/\\/g, '\\\\')
		.replace(/%/g, '\\%')
		.replace(/_/g, '\\_');
}

export function buildPostgrestQuotedIlikePattern(rawSearch) {
	const escaped = sanitizeIlikeTerm(rawSearch).replace(/"/g, '\\"');
	return `"%${escaped}%"`;
}

export function parseRideListParams(searchParamsInput) {
	const sp =
		searchParamsInput instanceof URLSearchParams
			? searchParamsInput
			: new URLSearchParams(searchParamsInput || '');

	const search = safeTrim(sp.get('search') ?? sp.get('q'));
	const rawDifficulty = safeTrim(sp.get('difficulty'));
	const difficulty = rawDifficulty && rawDifficulty.toLowerCase() !== 'all' ? rawDifficulty : '';
	const hostGroupId = safeTrim(sp.get('host_group_id') ?? sp.get('hostGroupId')) || null;
	const hostParam = safeTrim(sp.get('host')).toLowerCase();
	const needsHost =
		coerceBoolean(sp.get('needs_host') ?? sp.get('needsHost')) ||
		hostParam === 'unclaimed' ||
		hostParam === 'needed';

	const rawLimit = safeTrim(sp.get('limit'));
	let limit = RIDES_SAFETY_CEILING;
	if (rawLimit) {
		const parsed = Number.parseInt(rawLimit, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			limit = Math.min(parsed, RIDES_SAFETY_CEILING);
		}
	}

	return {
		search,
		difficulty,
		hostGroupId,
		needsHost,
		limit
	};
}

/**
 * @param {any} activity
 * @param {Set<any>} recurringActivityIds
 * @param {{ nowIso?: string | null }} [options]
 */
export function normalizeRideListRow(activity, recurringActivityIds, { nowIso = null } = {}) {
	const rideDetails = Array.isArray(activity.ride_details)
		? (activity.ride_details[0] ?? null)
		: (activity.ride_details ?? null);
	const embeddedOccurrences = activity.upcoming_occurrences ?? activity.activity_occurrences;
	const hasEmbeddedOccurrences = embeddedOccurrences !== undefined;
	const earliestOccurrence = hasEmbeddedOccurrences
		? resolveEarliestFutureOccurrence(embeddedOccurrences, nowIso)
		: null;

	return {
		id: activity.id,
		title: activity.title,
		slug: activity.slug,
		summary: activity.summary,
		description: activity.description,
		timezone: activity.timezone,
		hostUserId: activity.host_user_id,
		hostGroupId: activity.host_group_id,
		startLocationName: activity.start_location_name,
		startLocationAddress: activity.start_location_address,
		startLatitude: activity.start_latitude,
		startLongitude: activity.start_longitude,
		nextOccurrenceStart: hasEmbeddedOccurrences
			? (earliestOccurrence?.starts_at ?? null)
			: (activity.next_occurrence_start ?? null),
		nextOccurrenceEnd: hasEmbeddedOccurrences
			? (earliestOccurrence?.ends_at ?? null)
			: (activity.next_occurrence_end ?? null),
		recurrenceEnabled: recurringActivityIds.has(activity.id),
		group: activity.group ?? null,
		rideDetails,
		imageUrls: rideDetails?.image_urls ?? [],
		difficultyLevels: (activity.difficulty_links ?? [])
			.map((entry) => entry?.level)
			.filter(Boolean),
		ridingDisciplines: (activity.discipline_links ?? [])
			.map((entry) => entry?.discipline)
			.filter(Boolean)
	};
}

function buildSelectColumns({ filterByDifficulty = false } = {}) {
	return `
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
		ride_details(*),
		group:groups(id,slug,name,city,state_region),
		difficulty_links:activity_x_ride_difficulty_levels(level:ride_difficulty_levels(*)),
		discipline_links:activity_x_riding_disciplines(discipline:riding_disciplines(*)),
		upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)${
			filterByDifficulty
				? ',\n\t\tdifficulty_filter:activity_x_ride_difficulty_levels!inner(difficulty_level_id)'
				: ''
		}
	`;
}

async function resolveDifficultyLevelIds(supabase, difficulty) {
	if (!difficulty) return null;
	const { data, error } = await supabase.from('ride_difficulty_levels').select('id,name,slug');
	if (error) throw error;
	const needle = difficulty.toLowerCase();
	return (data ?? [])
		.filter(
			(level) =>
				safeTrim(level?.name).toLowerCase() === needle ||
				safeTrim(level?.slug).toLowerCase() === needle
		)
		.map((level) => level.id)
		.filter((id) => id !== null && id !== undefined);
}

async function resolveSearchRelatedFilters(supabase, search, nowIso) {
	const needle = search.toLowerCase();
	const ilikePattern = `%${sanitizeIlikeTerm(search)}%`;

	const [groupsRes, levelsRes, disciplinesRes, detailsRes] = await Promise.all([
		supabase.from('groups').select('id').ilike('name', ilikePattern).limit(MAX_RELATED_SEARCH_IDS),
		supabase.from('ride_difficulty_levels').select('id,name'),
		supabase.from('riding_disciplines').select('id,name'),
		supabase
			.from('ride_details')
			.select('activity_event_id,activity_events!inner(id,activity_occurrences!inner(id))')
			.ilike('pace_notes', ilikePattern)
			.eq('activity_events.activity_type', 'ride')
			.eq('activity_events.status', 'published')
			.eq('activity_events.activity_occurrences.status', 'scheduled')
			.gte('activity_events.activity_occurrences.starts_at', nowIso)
			.limit(MAX_RELATED_SEARCH_IDS)
	]);

	const matchingGroupIds = Array.from(
		new Set((groupsRes?.data ?? []).map((row) => row?.id).filter(Boolean))
	).slice(0, MAX_RELATED_SEARCH_IDS);

	const matchingDifficultyIds = (levelsRes?.data ?? [])
		.filter((row) => safeTrim(row?.name).toLowerCase().includes(needle))
		.map((row) => row.id)
		.filter((id) => id !== null && id !== undefined);

	const matchingDisciplineIds = (disciplinesRes?.data ?? [])
		.filter((row) => safeTrim(row?.name).toLowerCase().includes(needle))
		.map((row) => row.id)
		.filter((id) => id !== null && id !== undefined);

	const joinPromises = [];
	if (matchingDifficultyIds.length) {
		joinPromises.push(
			supabase
				.from('activity_x_ride_difficulty_levels')
				.select('activity_event_id,activity_events!inner(id,activity_occurrences!inner(id))')
				.in('difficulty_level_id', matchingDifficultyIds)
				.eq('activity_events.activity_type', 'ride')
				.eq('activity_events.status', 'published')
				.eq('activity_events.activity_occurrences.status', 'scheduled')
				.gte('activity_events.activity_occurrences.starts_at', nowIso)
				.limit(MAX_RELATED_SEARCH_IDS)
		);
	}
	if (matchingDisciplineIds.length) {
		joinPromises.push(
			supabase
				.from('activity_x_riding_disciplines')
				.select('activity_event_id,activity_events!inner(id,activity_occurrences!inner(id))')
				.in('riding_discipline_id', matchingDisciplineIds)
				.eq('activity_events.activity_type', 'ride')
				.eq('activity_events.status', 'published')
				.eq('activity_events.activity_occurrences.status', 'scheduled')
				.gte('activity_events.activity_occurrences.starts_at', nowIso)
				.limit(MAX_RELATED_SEARCH_IDS)
		);
	}

	const joinResults = joinPromises.length ? await Promise.all(joinPromises) : [];
	const relatedActivityIds = Array.from(
		new Set(
			[
				...(detailsRes?.data ?? []).map((row) => row?.activity_event_id),
				...joinResults.flatMap((res) => (res?.data ?? []).map((row) => row?.activity_event_id))
			].filter(Boolean)
		)
	).slice(0, MAX_RELATED_SEARCH_IDS);

	return {
		matchingGroupIds,
		relatedActivityIds
	};
}

function emptyResult(effectiveCeiling) {
	return {
		data: [],
		count: 0,
		meta: {
			total: 0,
			count: 0,
			returned: 0,
			limit: effectiveCeiling,
			safetyCeiling: RIDES_SAFETY_CEILING,
			truncated: false
		}
	};
}

export async function queryPublishedUpcomingRides(
	supabase,
	searchParamsInput,
	{
		nowIso = new Date().toISOString(),
		chunkSize = RIDES_CHUNK_SIZE,
		safetyCeiling = RIDES_SAFETY_CEILING,
		recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE
	} = {}
) {
	const params = parseRideListParams(searchParamsInput);
	const effectiveCeiling = Math.min(Math.max(1, params.limit), safetyCeiling);
	const scanCeiling = Math.max(1, safetyCeiling);
	const safeChunkSize = Math.min(Math.max(1, chunkSize), scanCeiling);

	if (params.hostGroupId && params.needsHost) {
		return emptyResult(effectiveCeiling);
	}

	let difficultyLevelIds = null;
	if (params.difficulty) {
		difficultyLevelIds = await resolveDifficultyLevelIds(supabase, params.difficulty);
		if (!difficultyLevelIds.length) {
			return emptyResult(effectiveCeiling);
		}
	}

	let searchOrFilter = '';
	if (params.search) {
		const quotedPattern = buildPostgrestQuotedIlikePattern(params.search);
		const { matchingGroupIds, relatedActivityIds } = await resolveSearchRelatedFilters(
			supabase,
			params.search,
			nowIso
		);
		const orClauses = [
			`title.ilike.${quotedPattern}`,
			`summary.ilike.${quotedPattern}`,
			`description.ilike.${quotedPattern}`,
			`start_location_name.ilike.${quotedPattern}`,
			`start_location_address.ilike.${quotedPattern}`
		];
		if (matchingGroupIds.length) {
			orClauses.push(`host_group_id.in.(${matchingGroupIds.join(',')})`);
		}
		if (relatedActivityIds.length) {
			orClauses.push(`id.in.(${relatedActivityIds.join(',')})`);
		}
		searchOrFilter = orClauses.join(',');
	}

	const selectColumns = buildSelectColumns({
		filterByDifficulty: Boolean(difficultyLevelIds?.length)
	});

	function buildChunkQuery(from, to, includeCount) {
		let query = supabase
			.from('activity_events')
			.select(selectColumns, includeCount ? { count: 'exact' } : undefined)
			.eq('activity_type', 'ride')
			.eq('status', 'published')
			.eq('upcoming_occurrences.status', 'scheduled')
			.gte('upcoming_occurrences.starts_at', nowIso);

		if (params.hostGroupId) {
			query = query.eq('host_group_id', params.hostGroupId);
		}
		if (params.needsHost) {
			query = query.is('host_user_id', null).is('host_group_id', null);
		}
		if (difficultyLevelIds?.length) {
			query = query.in('difficulty_filter.difficulty_level_id', difficultyLevelIds);
		}
		if (searchOrFilter) {
			query = query.or(searchOrFilter);
		}

		return query
			.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
			.limit(1, { referencedTable: 'upcoming_occurrences' })
			.order('id', { ascending: true })
			.range(from, to);
	}

	const activities = [];
	const seenIds = new Set();
	let from = 0;
	let exactTotal = null;

	while (activities.length < scanCeiling) {
		const remaining = scanCeiling - activities.length;
		const windowSize = Math.min(safeChunkSize, remaining);
		const includeCount = exactTotal === null;
		const { data, error, count } = await buildChunkQuery(from, from + windowSize - 1, includeCount);
		if (error) throw error;
		if (includeCount && Number.isFinite(count)) {
			exactTotal = count;
		}
		const batch = Array.isArray(data) ? data : [];
		if (!batch.length) break;

		for (const row of batch) {
			if (!row?.id || seenIds.has(row.id)) continue;
			const earliest = resolveEarliestFutureOccurrence(
				row.upcoming_occurrences ?? row.activity_occurrences,
				nowIso
			);
			if (!earliest) continue;
			seenIds.add(row.id);
			activities.push({
				...row,
				upcoming_occurrences: [earliest]
			});
		}

		from += batch.length;
		if (Number.isFinite(exactTotal) && from >= exactTotal) break;
		if (batch.length < windowSize) break;
	}

	activities.sort((left, right) => {
		const leftStart = left.upcoming_occurrences?.[0]?.starts_at ?? null;
		const rightStart = right.upcoming_occurrences?.[0]?.starts_at ?? null;
		return (
			compareIsoTimestamps(leftStart, rightStart) ||
			safeTrim(left.id).localeCompare(safeTrim(right.id))
		);
	});
	const slicedActivities = activities.slice(0, effectiveCeiling);

	const activityIds = slicedActivities.map((activity) => activity.id).filter(Boolean);
	const recurringActivityIds = new Set();
	if (activityIds.length) {
		const idBatches = chunkArray(activityIds, recurrenceBatchSize);
		const ruleResponses = await Promise.all(
			idBatches.map((batchIds) =>
				supabase
					.from('activity_recurrence_rules')
					.select('activity_event_id')
					.in('activity_event_id', batchIds)
			)
		);
		for (const response of ruleResponses) {
			if (response.error) throw response.error;
			for (const rule of response.data ?? []) {
				if (rule?.activity_event_id) recurringActivityIds.add(rule.activity_event_id);
			}
		}
	}

	const rows = slicedActivities.map((activity) =>
		normalizeRideListRow(activity, recurringActivityIds, { nowIso })
	);
	const total = Number.isFinite(exactTotal) ? exactTotal : activities.length;

	return {
		data: rows,
		count: total,
		meta: {
			total,
			count: total,
			returned: rows.length,
			limit: effectiveCeiling,
			safetyCeiling,
			truncated: total > rows.length
		}
	};
}

const KNOWN_PRIMARY_COUNTRIES = new Set(['US', 'CA', 'MX', 'GB', 'AU', 'NZ']);
const TRAILING_COUNTRY_CODES = new Set([
	'US',
	'USA',
	'UK',
	'GB',
	'AU',
	'NZ',
	'MX',
	'ES',
	'FR',
	'IT',
	'PT'
]);

/**
 * @param {string} segment
 */
function stripTrailingPostal(segment) {
	return safeTrim(segment)
		.replace(/\s+\d{5}(?:-\d{4})?$/, '')
		.replace(/\s+[A-Za-z]\d[A-Za-z]\s*\d[A-Za-z]\d$/, '')
		.trim();
}

/**
 * @param {string} haystack
 * @param {string} needle
 */
export function containsRideWholeWord(haystack, needle) {
	let normalizedHaystack = safeTrim(haystack).toLowerCase();
	const normalizedNeedle = safeTrim(needle).toLowerCase();
	if (!normalizedHaystack || !normalizedNeedle) return false;

	if (normalizedNeedle === 'virginia') {
		normalizedHaystack = normalizedHaystack.replace(
			/(^|[^\p{L}\p{N}])west\s+virginia($|[^\p{L}\p{N}])/gu,
			'$1$2'
		);
	}

	const escaped = normalizedNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
	const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u');
	return pattern.test(normalizedHaystack);
}

/**
 * @param {any} activity
 */
export function inferRideCountry(activity) {
	const rawGroup = Array.isArray(activity?.group) ? activity.group[0] : activity?.group;
	const groupCountry = normalizeCountryCode(rawGroup?.country);
	if (groupCountry) return groupCountry;

	const sources = [
		safeTrim(activity?.start_location_address ?? activity?.startLocationAddress),
		safeTrim(activity?.start_location_name ?? activity?.startLocationName)
	];

	for (const source of sources) {
		if (!source) continue;
		const segments = source
			.split(',')
			.map((part) => safeTrim(part))
			.filter(Boolean);
		if (!segments.length) continue;

		const tail = segments[segments.length - 1];
		const prev = segments.length >= 2 ? segments[segments.length - 2] : '';
		const tailNoPostal = safeTrim(tail)
			.replace(/\s+\d{5}(?:-\d{4})?$/, '')
			.trim();
		const upperTail = tailNoPostal.toUpperCase();

		if (upperTail === 'CA' && prev) {
			const prevClean = stripTrailingPostal(prev);
			const caCode = normalizeRegionCode('CA', prevClean);
			if (CA_PROVINCES[caCode]) return 'CA';
			return 'US';
		}

		if (
			upperTail === 'UNITED STATES' ||
			upperTail === 'UNITED STATES OF AMERICA' ||
			upperTail === 'USA' ||
			upperTail === 'U.S.A.' ||
			upperTail === 'U.S.' ||
			upperTail === 'US'
		) {
			return 'US';
		}

		const normalizedTailCountry = normalizeCountryCode(tailNoPostal);
		if (normalizedTailCountry && tailNoPostal.length > 2) {
			return normalizedTailCountry;
		}

		const usRegionCode = normalizeRegionCode('US', tailNoPostal);
		if (US_STATES[usRegionCode] || usRegionCode === 'PR') {
			return 'US';
		}

		if (normalizedTailCountry) {
			return normalizedTailCountry;
		}
	}

	const lat = Number(activity?.start_latitude ?? activity?.startLatitude);
	const lon = Number(activity?.start_longitude ?? activity?.startLongitude);
	if (
		activity?.start_latitude !== null &&
		activity?.start_latitude !== undefined &&
		activity?.start_longitude !== null &&
		activity?.start_longitude !== undefined &&
		Number.isFinite(lat) &&
		Number.isFinite(lon) &&
		lat >= 17.5 &&
		lat <= 72.0 &&
		lon >= -180.0 &&
		lon <= -64.0
	) {
		return 'US';
	}

	return '';
}

/**
 * @param {any} activity
 */
export function extractRideRegionText(activity) {
	const rawGroup = Array.isArray(activity?.group) ? activity.group[0] : activity?.group;
	/** @type {string[]} */
	const parts = [];
	const groupRegion = safeTrim(rawGroup?.state_region);
	if (groupRegion) parts.push(groupRegion);

	const sources = [
		safeTrim(activity?.start_location_address ?? activity?.startLocationAddress),
		safeTrim(activity?.start_location_name ?? activity?.startLocationName)
	];

	for (const source of sources) {
		if (!source) continue;
		const segments = source
			.split(',')
			.map((part) => safeTrim(part))
			.filter(Boolean);
		if (!segments.length) continue;
		if (segments.length === 1) {
			parts.push(segments[0]);
			continue;
		}

		const last = safeTrim(segments[segments.length - 1])
			.replace(/\s+\d{5}(?:-\d{4})?$/, '')
			.trim();
		const upperLast = last.toUpperCase();
		let regionSeg = segments[segments.length - 1];
		if (
			(last.length > 2 && Boolean(normalizeCountryCode(last))) ||
			TRAILING_COUNTRY_CODES.has(upperLast) ||
			(upperLast === 'CA' && segments.length >= 3)
		) {
			regionSeg = segments[segments.length - 2];
		}

		const cleaned = stripTrailingPostal(regionSeg);
		if (cleaned) parts.push(cleaned);
	}

	return parts.join(' | ');
}

/**
 * @param {any} activity
 */
export function extractRideCityText(activity) {
	const rawGroup = Array.isArray(activity?.group) ? activity.group[0] : activity?.group;
	/** @type {string[]} */
	const parts = [];
	const groupCity = safeTrim(rawGroup?.city);
	if (groupCity) parts.push(groupCity);

	const sources = [
		safeTrim(activity?.start_location_address ?? activity?.startLocationAddress),
		safeTrim(activity?.start_location_name ?? activity?.startLocationName)
	];

	for (const source of sources) {
		if (!source) continue;
		const segments = source
			.split(',')
			.map((part) => safeTrim(part))
			.filter(Boolean);
		if (!segments.length) continue;
		if (segments.length === 1 || segments.length === 2) {
			parts.push(segments[0]);
			continue;
		}

		const last = safeTrim(segments[segments.length - 1])
			.replace(/\s+\d{5}(?:-\d{4})?$/, '')
			.trim();
		const upperLast = last.toUpperCase();
		if (
			(last.length > 2 && Boolean(normalizeCountryCode(last))) ||
			TRAILING_COUNTRY_CODES.has(upperLast) ||
			upperLast === 'CA'
		) {
			parts.push(segments.slice(0, -2).join(', '));
		} else {
			parts.push(segments.slice(0, -1).join(', '));
		}
	}

	return parts.join(' | ');
}

/**
 * @param {any} activity
 * @param {{ country?: string; state_region?: string; city?: string }} filters
 */
export function matchesRideLocationFilters(
	activity,
	{ country = '', state_region = '', city = '' }
) {
	const trimmedCountry = safeTrim(country).toUpperCase();
	const trimmedRegion = safeTrim(state_region);
	const trimmedCity = safeTrim(city);

	if (!trimmedCountry && !trimmedRegion && !trimmedCity) return true;

	if (trimmedCountry) {
		const rideCountry = inferRideCountry(activity);
		if (trimmedCountry === 'OTHER') {
			if (rideCountry && KNOWN_PRIMARY_COUNTRIES.has(rideCountry)) {
				return false;
			}
		} else {
			const expectedCountry = normalizeCountryCode(trimmedCountry) || trimmedCountry;
			if (rideCountry !== expectedCountry) return false;
		}
	}

	if (trimmedRegion) {
		const regionCountry = trimmedCountry === 'OTHER' ? '' : trimmedCountry;
		const candidates = expandRegionCandidates(regionCountry, trimmedRegion);
		const regionText = extractRideRegionText(activity);
		if (!candidates.some((candidate) => containsRideWholeWord(regionText, candidate))) {
			return false;
		}
	}

	if (trimmedCity) {
		const cityText = extractRideCityText(activity);
		if (!containsRideWholeWord(cityText, trimmedCity)) {
			return false;
		}
	}

	return true;
}

/**
 * @param {any} supabase
 */
async function loadCanonicalDifficultyCatalog(supabase) {
	try {
		const { data, error } = await supabase
			.from('ride_difficulty_levels')
			.select('id,name,slug,sort_order')
			.order('sort_order', { ascending: true })
			.order('name', { ascending: true });
		if (error || !Array.isArray(data) || !data.length) {
			return {
				levels: [],
				options: CANONICAL_RIDE_DIFFICULTY_LEVELS.slice()
			};
		}
		const sorted = [...data].sort((a, b) => {
			const orderDiff = (Number(a?.sort_order) || 0) - (Number(b?.sort_order) || 0);
			if (orderDiff !== 0) return orderDiff;
			return safeTrim(a?.name).localeCompare(safeTrim(b?.name));
		});
		/** @type {string[]} */
		const options = [];
		for (const row of sorted) {
			const name = safeTrim(row?.name);
			if (name && !options.includes(name)) options.push(name);
		}
		return {
			levels: sorted,
			options: options.length ? options : CANONICAL_RIDE_DIFFICULTY_LEVELS.slice()
		};
	} catch {
		return {
			levels: [],
			options: CANONICAL_RIDE_DIFFICULTY_LEVELS.slice()
		};
	}
}

/**
 * @param {any} supabase
 * @param {string} hostGroupId
 */
async function loadActiveHostGroup(supabase, hostGroupId) {
	const trimmed = safeTrim(hostGroupId);
	if (!trimmed || !supabase) return null;
	try {
		const { data, error } = await supabase
			.from('groups')
			.select('id,slug,name,city,state_region,country')
			.eq('id', trimmed)
			.limit(1);
		if (error || !Array.isArray(data) || !data.length) return null;
		const matched =
			data.find((row) => safeTrim(row?.id) === trimmed) ?? (data.length === 1 ? data[0] : null);
		if (!matched?.id || safeTrim(matched.id) !== trimmed) return null;
		return {
			id: matched.id,
			slug: matched.slug ?? null,
			name: matched.name ?? '',
			city: matched.city ?? null,
			state_region: matched.state_region ?? null,
			country: matched.country ?? null
		};
	} catch {
		return null;
	}
}

/**
 * @param {any} rawGroup
 */
function normalizeRideGroupSummary(rawGroup) {
	const group = Array.isArray(rawGroup) ? rawGroup[0] : rawGroup;
	if (!group?.id && !group?.name) return null;
	return {
		id: group.id ?? null,
		slug: group.slug ?? null,
		name: group.name ?? '',
		city: group.city ?? null,
		state_region: group.state_region ?? null,
		country: group.country ?? null
	};
}

/**
 * @param {{
 *   filterByDifficulty?: boolean;
 *   includeCoordinates?: boolean;
 * }} [options]
 */
function buildScopedBaseSelectColumns({
	filterByDifficulty = false,
	includeCoordinates = false
} = {}) {
	return [
		'id',
		'title',
		'slug',
		'timezone',
		'status',
		'host_user_id',
		'host_group_id',
		'start_location_name',
		'start_location_address',
		...(includeCoordinates ? ['start_latitude', 'start_longitude'] : []),
		'next_occurrence_start',
		'next_occurrence_end',
		'ride_details(image_urls)',
		'group:groups(id,slug,name,city,state_region,country)',
		'upcoming_occurrences:activity_occurrences!inner(starts_at,ends_at,status)',
		...(filterByDifficulty
			? ['difficulty_filter:activity_x_ride_difficulty_levels!inner(difficulty_level_id)']
			: [])
	].join(',');
}

/**
 * @param {string} nowIso
 */
function resolveCurrentMonthKey(nowIso) {
	const parsed = new Date(nowIso);
	const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
	return `${safeDate.getUTCFullYear()}-${String(safeDate.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * @param {any[]} matchingActivities
 * @param {string} nowIso
 */
function resolveDefaultRideCalendarMonth(matchingActivities, nowIso) {
	const currentMonth = resolveCurrentMonthKey(nowIso);
	if (!matchingActivities.length) return currentMonth;

	const currentPrefix = `${currentMonth}-`;
	for (const activity of matchingActivities) {
		const startIso =
			activity.upcoming_occurrences?.[0]?.starts_at ?? activity.next_occurrence_start;
		if (!startIso) continue;
		const key = toEventDateKey(startIso, activity.timezone);
		if (key && key.startsWith(currentPrefix)) {
			return currentMonth;
		}
	}

	let earliestActivity = null;
	for (const activity of matchingActivities) {
		const startIso =
			activity.upcoming_occurrences?.[0]?.starts_at ?? activity.next_occurrence_start;
		if (!startIso) continue;
		if (
			!earliestActivity ||
			compareIsoTimestamps(
				startIso,
				earliestActivity.upcoming_occurrences?.[0]?.starts_at ??
					earliestActivity.next_occurrence_start
			) < 0
		) {
			earliestActivity = activity;
		}
	}

	if (!earliestActivity) return currentMonth;
	const firstStart =
		earliestActivity.upcoming_occurrences?.[0]?.starts_at ?? earliestActivity.next_occurrence_start;
	const firstDateKey = firstStart ? toEventDateKey(firstStart, earliestActivity.timezone) : '';
	return firstDateKey && /^\d{4}-\d{2}/.test(firstDateKey)
		? firstDateKey.slice(0, 7)
		: currentMonth;
}

/**
 * @param {any} supabase
 * @param {any[]} pageActivities
 * @param {Map<string, { distanceMiles: number | null }>} nearbyById
 * @param {{ recurrenceBatchSize?: number }} [options]
 */
async function hydrateSummaryRideCards(
	supabase,
	pageActivities,
	nearbyById,
	{ recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE } = {}
) {
	if (!pageActivities.length) return [];
	const pageIds = pageActivities.map((row) => row.id).filter(Boolean);

	const [summariesRes, detailsRes, diffLinksRes, discLinksRes, recurrenceResponses] =
		await Promise.all([
			supabase.from('activity_events').select('id,summary').in('id', pageIds),
			supabase
				.from('ride_details')
				.select(
					'activity_event_id,participant_visibility,estimated_distance_miles,estimated_duration_minutes,elevation_gain_feet,image_urls'
				)
				.in('activity_event_id', pageIds),
			supabase
				.from('activity_x_ride_difficulty_levels')
				.select('activity_event_id,level:ride_difficulty_levels(id,name,slug,sort_order)')
				.in('activity_event_id', pageIds),
			supabase
				.from('activity_x_riding_disciplines')
				.select('activity_event_id,discipline:riding_disciplines(id,name,slug)')
				.in('activity_event_id', pageIds),
			Promise.all(
				chunkArray(pageIds, recurrenceBatchSize).map((batchIds) =>
					supabase
						.from('activity_recurrence_rules')
						.select('activity_event_id')
						.in('activity_event_id', batchIds)
				)
			)
		]);

	/** @type {Map<string, string | null>} */
	const summaryById = new Map();
	for (const row of summariesRes?.data ?? []) {
		if (row?.id && row.summary !== undefined) {
			summaryById.set(row.id, row.summary ?? null);
		}
	}

	/** @type {Map<string, Record<string, any>>} */
	const detailsById = new Map();
	for (const row of detailsRes?.data ?? []) {
		if (row?.activity_event_id) {
			detailsById.set(row.activity_event_id, {
				participant_visibility: row.participant_visibility ?? 'public',
				estimated_distance_miles: row.estimated_distance_miles ?? null,
				estimated_duration_minutes: row.estimated_duration_minutes ?? null,
				elevation_gain_feet: row.elevation_gain_feet ?? null
			});
		}
	}

	/** @type {Map<string, any[]>} */
	const difficultiesById = new Map();
	for (const row of diffLinksRes?.data ?? []) {
		const eventId = row?.activity_event_id;
		const level = Array.isArray(row?.level) ? row.level[0] : row?.level;
		if (!eventId || !level?.name) continue;
		const list = difficultiesById.get(eventId) ?? [];
		list.push({
			id: level.id,
			name: level.name,
			slug: level.slug,
			...(level.sort_order !== undefined ? { sort_order: level.sort_order } : {})
		});
		difficultiesById.set(eventId, list);
	}

	/** @type {Map<string, any[]>} */
	const disciplinesById = new Map();
	for (const row of discLinksRes?.data ?? []) {
		const eventId = row?.activity_event_id;
		const discipline = Array.isArray(row?.discipline) ? row.discipline[0] : row?.discipline;
		if (!eventId || !discipline?.name) continue;
		const list = disciplinesById.get(eventId) ?? [];
		list.push({
			id: discipline.id,
			name: discipline.name,
			slug: discipline.slug
		});
		disciplinesById.set(eventId, list);
	}

	/** @type {Set<string>} */
	const recurringIds = new Set();
	for (const res of recurrenceResponses) {
		for (const rule of res?.data ?? []) {
			if (rule?.activity_event_id) recurringIds.add(rule.activity_event_id);
		}
	}

	return pageActivities.map((activity) => {
		const embeddedDetails = Array.isArray(activity.ride_details)
			? (activity.ride_details[0] ?? null)
			: (activity.ride_details ?? null);
		const summaryDetails = detailsById.get(activity.id) ?? {
			participant_visibility: embeddedDetails?.participant_visibility ?? 'public',
			estimated_distance_miles: embeddedDetails?.estimated_distance_miles ?? null,
			estimated_duration_minutes: embeddedDetails?.estimated_duration_minutes ?? null,
			elevation_gain_feet: embeddedDetails?.elevation_gain_feet ?? null
		};
		const embeddedLevels = (activity.difficulty_links ?? [])
			.map((entry) => entry?.level)
			.filter((level) => Boolean(level?.name));
		const embeddedDisciplines = (activity.discipline_links ?? [])
			.map((entry) => entry?.discipline)
			.filter((disc) => Boolean(disc?.name));

		const earliest = activity.upcoming_occurrences?.[0] ?? null;
		const customImages = getCustomRideImages(activity);
		const nearbyEntry = nearbyById.get(activity.id);
		const distanceMiles =
			nearbyEntry && Number.isFinite(nearbyEntry.distanceMiles)
				? Number(nearbyEntry.distanceMiles)
				: null;

		return {
			id: activity.id,
			title: activity.title,
			slug: activity.slug,
			summary: summaryById.has(activity.id)
				? summaryById.get(activity.id)
				: (activity.summary ?? null),
			timezone: activity.timezone,
			hostUserId: activity.host_user_id ?? null,
			hostGroupId: activity.host_group_id ?? null,
			startLocationName: activity.start_location_name ?? '',
			startLocationAddress: activity.start_location_address ?? null,
			nextOccurrenceStart: earliest?.starts_at ?? activity.next_occurrence_start ?? null,
			nextOccurrenceEnd: earliest?.ends_at ?? activity.next_occurrence_end ?? null,
			recurrenceEnabled: recurringIds.has(activity.id),
			group: normalizeRideGroupSummary(activity.group),
			imageUrls: customImages,
			rideDetails: summaryDetails,
			difficultyLevels: difficultiesById.get(activity.id) ?? embeddedLevels,
			ridingDisciplines: disciplinesById.get(activity.id) ?? embeddedDisciplines,
			...(distanceMiles !== null ? { distanceMiles } : {})
		};
	});
}

/**
 * @param {any} supabase
 * @param {any[]} matchingActivities
 * @param {string} activeMonth
 * @param {string} nowIso
 */
async function loadMonthCalendarEvents(supabase, matchingActivities, activeMonth, nowIso) {
	if (!matchingActivities.length || !activeMonth) return [];
	const parsedMonth = parseMonthParam(activeMonth);
	if (!parsedMonth) return [];

	const year = parsedMonth.getFullYear();
	const monthIndex = parsedMonth.getMonth();
	const windowStartMs = Date.UTC(year, monthIndex, 1) - 2 * 86_400_000;
	const windowEndMs = Date.UTC(year, monthIndex + 1, 1) + 2 * 86_400_000;
	const nowMs = toEpochMs(nowIso) ?? Date.now();

	if (windowEndMs < nowMs) return [];

	const effectiveStartIso = new Date(Math.max(windowStartMs, nowMs)).toISOString();
	const windowEndIso = new Date(windowEndMs).toISOString();

	/** @type {Map<string, any>} */
	const activityById = new Map(matchingActivities.map((row) => [row.id, row]));
	const matchingIds = Array.from(activityById.keys());
	const idBatches = chunkArray(matchingIds, RECURRENCE_LOOKUP_BATCH_SIZE);

	const batchResults = await Promise.all(
		idBatches.map((batchIds) =>
			supabase
				.from('activity_occurrences')
				.select('id,activity_event_id,starts_at,ends_at,status,title_override')
				.in('activity_event_id', batchIds)
				.eq('status', 'scheduled')
				.gte('starts_at', effectiveStartIso)
				.lte('starts_at', windowEndIso)
				.order('starts_at', { ascending: true })
		)
	);

	/** @type {any[]} */
	const events = [];
	/** @type {Set<string>} */
	const seenEventKeys = new Set();
	const monthPrefix = `${activeMonth}-`;

	for (const res of batchResults) {
		for (const occ of res?.data ?? []) {
			if (!occ?.activity_event_id || !occ?.starts_at) continue;
			if (occ.status && occ.status !== 'scheduled') continue;
			const activity = activityById.get(occ.activity_event_id);
			if (!activity) continue;
			const dateKey = toEventDateKey(occ.starts_at, activity.timezone);
			if (!dateKey || !dateKey.startsWith(monthPrefix)) continue;
			const dedupeKey = `${activity.id}:${occ.starts_at}`;
			if (seenEventKeys.has(dedupeKey)) continue;
			seenEventKeys.add(dedupeKey);
			events.push({
				id: activity.id,
				occurrenceId: occ.id ?? dedupeKey,
				slug: activity.slug,
				title: occ.title_override || activity.title,
				timezone: activity.timezone,
				nextOccurrenceStart: occ.starts_at,
				nextOccurrenceEnd: occ.ends_at ?? null
			});
		}
	}

	// Fallback for embedded occurrences when activity_occurrences table was not populated separately
	for (const activity of matchingActivities) {
		const embedded = Array.isArray(activity.all_upcoming_occurrences)
			? activity.all_upcoming_occurrences
			: (activity.upcoming_occurrences ?? []);
		for (const occ of embedded) {
			if (!occ?.starts_at) continue;
			if (occ.status && occ.status !== 'scheduled') continue;
			const occMs = toEpochMs(occ.starts_at);
			if (occMs === null || occMs < nowMs) continue;
			const dateKey = toEventDateKey(occ.starts_at, activity.timezone);
			if (!dateKey || !dateKey.startsWith(monthPrefix)) continue;
			const dedupeKey = `${activity.id}:${occ.starts_at}`;
			if (seenEventKeys.has(dedupeKey)) continue;
			seenEventKeys.add(dedupeKey);
			events.push({
				id: activity.id,
				occurrenceId: occ.id ?? dedupeKey,
				slug: activity.slug,
				title: occ.title_override || activity.title,
				timezone: activity.timezone,
				nextOccurrenceStart: occ.starts_at,
				nextOccurrenceEnd: occ.ends_at ?? null
			});
		}
	}

	events.sort(
		(a, b) =>
			compareIsoTimestamps(a.nextOccurrenceStart, b.nextOccurrenceStart) ||
			safeTrim(a.id).localeCompare(safeTrim(b.id))
	);
	return events;
}

/**
 * @param {any} supabase
 * @param {any[]} matchingActivities
 */
async function loadMapRidePoints(supabase, matchingActivities) {
	const mappedActivities = matchingActivities.filter((row) =>
		isValidLatLng(row?.start_latitude, row?.start_longitude)
	);
	if (!mappedActivities.length) return [];

	const mappedIds = mappedActivities.map((row) => row.id).filter(Boolean);
	const diffBatches = await Promise.all(
		chunkArray(mappedIds, RECURRENCE_LOOKUP_BATCH_SIZE).map((batchIds) =>
			supabase
				.from('activity_x_ride_difficulty_levels')
				.select('activity_event_id,level:ride_difficulty_levels(name,sort_order)')
				.in('activity_event_id', batchIds)
		)
	);

	/** @type {Map<string, string>} */
	const badgeById = new Map();
	for (const res of diffBatches) {
		for (const row of res?.data ?? []) {
			const eventId = row?.activity_event_id;
			const level = Array.isArray(row?.level) ? row.level[0] : row?.level;
			const levelName = safeTrim(level?.name);
			if (!eventId || !levelName || levelName.toLowerCase() === 'uncategorized') continue;
			if (!badgeById.has(eventId)) {
				badgeById.set(eventId, levelName);
			}
		}
	}

	return mappedActivities.map((activity) => {
		const earliest = activity.upcoming_occurrences?.[0] ?? null;
		const group = normalizeRideGroupSummary(activity.group);
		let badge = badgeById.get(activity.id) ?? '';
		if (!badge && Array.isArray(activity.difficulty_links)) {
			const fallbackName = safeTrim(activity.difficulty_links[0]?.level?.name);
			if (fallbackName && fallbackName.toLowerCase() !== 'uncategorized') {
				badge = fallbackName;
			}
		}

		return {
			id: activity.id,
			slug: activity.slug,
			title: activity.title,
			timezone: activity.timezone,
			startLocationName: activity.start_location_name ?? '',
			startLatitude: Number(activity.start_latitude),
			startLongitude: Number(activity.start_longitude),
			nextOccurrenceStart: earliest?.starts_at ?? activity.next_occurrence_start ?? null,
			nextOccurrenceEnd: earliest?.ends_at ?? activity.next_occurrence_end ?? null,
			groupName: group?.name ?? '',
			badge
		};
	});
}

/**
 * @param {any} activity
 */
function formatFeaturedRideSummary(activity) {
	if (!activity) return null;
	const customImages = getCustomRideImages(activity);
	if (!customImages.length) return null;
	const earliest = activity.upcoming_occurrences?.[0] ?? null;
	return {
		id: activity.id,
		title: activity.title,
		slug: activity.slug,
		timezone: activity.timezone,
		startLocationName: activity.start_location_name ?? '',
		nextOccurrenceStart: earliest?.starts_at ?? activity.next_occurrence_start ?? null,
		nextOccurrenceEnd: earliest?.ends_at ?? activity.next_occurrence_end ?? null,
		imageUrls: customImages,
		group: normalizeRideGroupSummary(activity.group)
	};
}

/**
 * Paginated, view-scoped ride directory query for `/ride`.
 *
 * @param {any} supabase
 * @param {{
 *   url: URL;
 *   visitorLocation?: Record<string, any> | null;
 *   nowIso?: string;
 *   pageSize?: number;
 *   chunkSize?: number;
 *   safetyCeiling?: number;
 *   recurrenceBatchSize?: number;
 * }} options
 */
export async function queryRideDirectoryPage(
	supabase,
	{
		url,
		visitorLocation = null,
		nowIso = new Date().toISOString(),
		pageSize = RIDE_DIRECTORY_PAGE_SIZE,
		chunkSize = RIDES_CHUNK_SIZE,
		safetyCeiling = RIDES_SAFETY_CEILING,
		recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE
	}
) {
	const effectivePageSize = Math.max(
		1,
		Math.min(100, Number(pageSize) || RIDE_DIRECTORY_PAGE_SIZE)
	);
	const scanCeiling = Math.max(1, safetyCeiling);
	const safeChunkSize = Math.min(Math.max(1, chunkSize), scanCeiling);

	const difficultyCatalogPromise = loadCanonicalDifficultyCatalog(supabase);
	const scope = resolveRideDirectoryScope({ url, visitorLocation });

	const { levels: difficultyRows, options: difficultyOptions } = await difficultyCatalogPromise;
	const parsedUrl = parseRideUrlState(url.searchParams, { difficultyOptions });
	const activeHostGroupPromise = parsedUrl.host_group_id
		? loadActiveHostGroup(supabase, parsedUrl.host_group_id)
		: Promise.resolve(null);

	const nearbyPromise = scope.proximityActive
		? fetchNearbyRides(supabase, visitorLocation, {
				maxMiles: DEFAULT_PROXIMITY_RADIUS_MILES,
				limit: scanCeiling
			})
		: Promise.resolve({ data: [], error: null });

	const currentMonthKey = resolveCurrentMonthKey(nowIso);

	/**
	 * @param {Partial<{
	 *   activeHostGroup: any;
	 *   proximityActive: boolean;
	 *   proximityFallback: boolean;
	 *   effectiveSort: string;
	 *   page: number;
	 *   activeMonth: string;
	 *   defaultMonth: string;
	 * }>} [overrides]
	 */
	function buildEmptyPageResponse(overrides = {}) {
		const effectiveProximityActive = overrides.proximityActive ?? false;
		const effectiveDefaultMonth = overrides.defaultMonth ?? currentMonthKey;
		const effectiveActiveMonth =
			overrides.activeMonth ?? (parsedUrl.month || effectiveDefaultMonth);
		return {
			rides: [],
			calendarEvents: [],
			mapPoints: [],
			featuredRide: null,
			difficultyOptions,
			activeHostGroup: overrides.activeHostGroup ?? null,
			totalRides: 0,
			filters: {
				q: parsedUrl.q,
				difficulty: parsedUrl.difficulty,
				needsHost: parsedUrl.needsHost,
				host_group_id: parsedUrl.host_group_id,
				country: parsedUrl.country,
				state_region: parsedUrl.state_region,
				city: parsedUrl.city,
				sort: overrides.effectiveSort ?? (effectiveProximityActive ? 'proximity' : scope.sort),
				view: parsedUrl.view,
				page: overrides.page ?? 1,
				limit: effectivePageSize,
				month: effectiveActiveMonth
			},
			activeMonth: effectiveActiveMonth,
			defaultMonth: effectiveDefaultMonth,
			proximityActive: effectiveProximityActive,
			proximityFallback: overrides.proximityFallback ?? false,
			proximityLabel: effectiveProximityActive ? scope.proximityLabel : '',
			proximitySource: effectiveProximityActive ? scope.proximitySource : null,
			shouldSetPrivateNoStore: scope.shouldSetPrivateNoStore,
			visitorHasLocalScope: scope.visitorHasLocalScope
		};
	}

	if (parsedUrl.host_group_id && parsedUrl.needsHost) {
		const activeHostGroup = await activeHostGroupPromise;
		return buildEmptyPageResponse({ activeHostGroup, proximityActive: false });
	}

	/** @type {number[] | null} */
	let difficultyLevelIds = null;
	if (parsedUrl.difficulty && parsedUrl.difficulty !== 'all') {
		const needle = parsedUrl.difficulty.toLowerCase();
		const fromCatalog = difficultyRows
			.filter(
				(level) =>
					safeTrim(level?.name).toLowerCase() === needle ||
					safeTrim(level?.slug).toLowerCase() === needle
			)
			.map((level) => level.id)
			.filter((id) => id !== null && id !== undefined);
		difficultyLevelIds = fromCatalog.length
			? fromCatalog
			: await resolveDifficultyLevelIds(supabase, parsedUrl.difficulty);
		if (!difficultyLevelIds || !difficultyLevelIds.length) {
			const [activeHostGroup, nearbyRes] = await Promise.all([
				activeHostGroupPromise,
				nearbyPromise
			]);
			const hadNearby = Boolean(
				scope.proximityActive && !nearbyRes.error && nearbyRes.data?.length
			);
			return buildEmptyPageResponse({
				activeHostGroup,
				proximityActive: hadNearby,
				proximityFallback: Boolean(scope.proximityActive && !hadNearby),
				effectiveSort: hadNearby ? 'proximity' : scope.sort === 'proximity' ? 'date' : scope.sort
			});
		}
	}

	let searchOrFilter = '';
	if (parsedUrl.q) {
		const quotedPattern = buildPostgrestQuotedIlikePattern(parsedUrl.q);
		const { matchingGroupIds, relatedActivityIds } = await resolveSearchRelatedFilters(
			supabase,
			parsedUrl.q,
			nowIso
		);
		const orClauses = [
			`title.ilike.${quotedPattern}`,
			`summary.ilike.${quotedPattern}`,
			`description.ilike.${quotedPattern}`,
			`start_location_name.ilike.${quotedPattern}`,
			`start_location_address.ilike.${quotedPattern}`
		];
		if (matchingGroupIds.length) {
			orClauses.push(`host_group_id.in.(${matchingGroupIds.join(',')})`);
		}
		if (relatedActivityIds.length) {
			orClauses.push(`id.in.(${relatedActivityIds.join(',')})`);
		}
		searchOrFilter = orClauses.join(',');
	}

	const [activeHostGroup, nearbyRes] = await Promise.all([activeHostGroupPromise, nearbyPromise]);

	/** @type {Map<string, { distanceMiles: number | null; matchScore: number | null; rank: number }>} */
	const nearbyById = new Map();
	let effectiveProximityActive = false;
	let proximityFallback = false;

	if (scope.proximityActive) {
		if (nearbyRes.error || !Array.isArray(nearbyRes.data) || nearbyRes.data.length === 0) {
			proximityFallback = true;
			effectiveProximityActive = false;
		} else {
			nearbyRes.data.forEach((row, index) => {
				if (row?.id && !nearbyById.has(row.id)) {
					nearbyById.set(row.id, {
						distanceMiles: row.distanceMiles ?? null,
						matchScore: row.matchScore ?? null,
						rank: index
					});
				}
			});
			effectiveProximityActive = nearbyById.size > 0;
		}
	}

	const includeCoordinates = parsedUrl.view === 'map' || Boolean(parsedUrl.country);
	const selectColumns = buildScopedBaseSelectColumns({
		filterByDifficulty: Boolean(difficultyLevelIds?.length),
		includeCoordinates
	});

	/**
	 * @param {number} from
	 * @param {number} to
	 * @param {boolean} includeCount
	 */
	function buildChunkQuery(from, to, includeCount) {
		let query = supabase
			.from('activity_events')
			.select(selectColumns, includeCount ? { count: 'exact' } : undefined)
			.eq('activity_type', 'ride')
			.eq('status', 'published')
			.eq('upcoming_occurrences.status', 'scheduled')
			.gte('upcoming_occurrences.starts_at', nowIso);

		if (parsedUrl.host_group_id) {
			query = query.eq('host_group_id', parsedUrl.host_group_id);
		}
		if (parsedUrl.needsHost) {
			query = query.is('host_user_id', null).is('host_group_id', null);
		}
		if (difficultyLevelIds?.length) {
			query = query.in('difficulty_filter.difficulty_level_id', difficultyLevelIds);
		}
		if (searchOrFilter) {
			query = query.or(searchOrFilter);
		}

		return query
			.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
			.limit(1, { referencedTable: 'upcoming_occurrences' })
			.order('id', { ascending: true })
			.range(from, to);
	}

	/** @type {any[]} */
	const scannedActivities = [];
	/** @type {Set<string>} */
	const seenIds = new Set();
	let from = 0;
	/** @type {number | null} */
	let exactTotal = null;

	while (scannedActivities.length < scanCeiling) {
		const remaining = scanCeiling - scannedActivities.length;
		const windowSize = Math.min(safeChunkSize, remaining);
		const includeCount = exactTotal === null;
		const { data, error, count } = await buildChunkQuery(from, from + windowSize - 1, includeCount);
		if (error) throw error;
		if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
			exactTotal = count;
		}
		const batch = Array.isArray(data) ? data : [];
		if (!batch.length) break;

		for (const row of batch) {
			if (!row?.id || seenIds.has(row.id)) continue;
			const rawOccurrences = row.upcoming_occurrences ?? row.activity_occurrences;
			const earliest = resolveEarliestFutureOccurrence(rawOccurrences, nowIso);
			if (!earliest) continue;
			if (
				!matchesRideLocationFilters(row, {
					country: parsedUrl.country,
					state_region: parsedUrl.state_region,
					city: parsedUrl.city
				})
			) {
				continue;
			}
			seenIds.add(row.id);
			scannedActivities.push({
				...row,
				all_upcoming_occurrences: Array.isArray(rawOccurrences) ? rawOccurrences : [earliest],
				upcoming_occurrences: [earliest]
			});
		}

		from += batch.length;
		if (exactTotal !== null && from >= exactTotal) break;
		if (batch.length < windowSize) break;
	}

	let matchingActivities = scannedActivities;
	if (effectiveProximityActive) {
		const nearbyMatches = scannedActivities.filter((row) => nearbyById.has(row.id));
		const hasExplicitCriteria = Boolean(
			parsedUrl.q || parsedUrl.difficulty !== 'all' || parsedUrl.needsHost
		);
		if (nearbyMatches.length === 0 && !hasExplicitCriteria && scannedActivities.length > 0) {
			effectiveProximityActive = false;
			proximityFallback = true;
			matchingActivities = scannedActivities;
		} else {
			matchingActivities = nearbyMatches;
		}
	}

	const effectiveSort = effectiveProximityActive
		? 'proximity'
		: scope.sort === 'proximity'
			? 'date'
			: scope.sort;

	matchingActivities.sort((left, right) => {
		if (effectiveProximityActive) {
			const leftRank = nearbyById.get(left.id)?.rank ?? Number.MAX_SAFE_INTEGER;
			const rightRank = nearbyById.get(right.id)?.rank ?? Number.MAX_SAFE_INTEGER;
			if (leftRank !== rightRank) return leftRank - rightRank;
		} else if (effectiveSort === 'name') {
			const titleDiff = safeTrim(left.title).localeCompare(safeTrim(right.title), undefined, {
				sensitivity: 'base'
			});
			if (titleDiff !== 0) return titleDiff;
		}
		const leftStart = left.upcoming_occurrences?.[0]?.starts_at ?? null;
		const rightStart = right.upcoming_occurrences?.[0]?.starts_at ?? null;
		return (
			compareIsoTimestamps(leftStart, rightStart) ||
			safeTrim(left.id).localeCompare(safeTrim(right.id))
		);
	});

	const totalRides = matchingActivities.length;
	const totalPages = Math.max(1, Math.ceil(totalRides / effectivePageSize));
	const clampedPage = Math.min(Math.max(1, parsedUrl.page), totalPages);
	const defaultMonth = resolveDefaultRideCalendarMonth(matchingActivities, nowIso);
	const activeMonth = parsedUrl.month || defaultMonth;

	const featuredCandidate = matchingActivities.find((row) => hasCustomRideImage(row)) ?? null;
	const featuredRide = formatFeaturedRideSummary(featuredCandidate);

	/** @type {any[]} */
	let rides = [];
	/** @type {any[]} */
	let calendarEvents = [];
	/** @type {any[]} */
	let mapPoints = [];

	if (parsedUrl.view === 'list') {
		const pageSlice = matchingActivities.slice(
			(clampedPage - 1) * effectivePageSize,
			clampedPage * effectivePageSize
		);
		rides = await hydrateSummaryRideCards(supabase, pageSlice, nearbyById, {
			recurrenceBatchSize
		});
	} else if (parsedUrl.view === 'calendar') {
		calendarEvents = await loadMonthCalendarEvents(
			supabase,
			matchingActivities,
			activeMonth,
			nowIso
		);
	} else if (parsedUrl.view === 'map') {
		mapPoints = await loadMapRidePoints(supabase, matchingActivities);
	}

	return {
		rides,
		calendarEvents,
		mapPoints,
		featuredRide,
		difficultyOptions,
		activeHostGroup,
		totalRides,
		filters: {
			q: parsedUrl.q,
			difficulty: parsedUrl.difficulty,
			needsHost: parsedUrl.needsHost,
			host_group_id: parsedUrl.host_group_id,
			country: parsedUrl.country,
			state_region: parsedUrl.state_region,
			city: parsedUrl.city,
			sort: effectiveSort,
			view: parsedUrl.view,
			page: clampedPage,
			limit: effectivePageSize,
			month: activeMonth
		},
		activeMonth,
		defaultMonth,
		proximityActive: effectiveProximityActive,
		proximityFallback,
		proximityLabel: effectiveProximityActive
			? scope.proximityLabel
			: proximityFallback
				? safeTrim(visitorLocation?.label)
				: '',
		proximitySource: effectiveProximityActive ? scope.proximitySource : null,
		shouldSetPrivateNoStore: scope.shouldSetPrivateNoStore,
		visitorHasLocalScope: scope.visitorHasLocalScope
	};
}
