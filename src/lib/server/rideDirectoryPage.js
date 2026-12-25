import { safeTrim } from '#lib/server/text.js';
import { toEventDateKey } from '../calendar/monthGrid.js';
import { isValidLatLng } from '../map/leaflet.js';
import { getCustomRideImages, hasCustomRideImage } from '../rides/media.js';
import { matchesRideSearchTokens, tokenizeRideSearchQuery } from '../rides/search.js';
import { formatRideCardLocation } from '../rides/widgetConfig.js';
import { parseMonthParam, parseRideUrlState } from '../url/directoryUrlState.js';
import {
	DEFAULT_PROXIMITY_RADIUS_MILES,
	containsWholeWord,
	extractRideCityText,
	extractRideRegionText,
	fetchNearbyRides,
	inferRideCountry,
	resolveRideDirectoryScope
} from './proximity.js';
import {
	RECURRENCE_LOOKUP_BATCH_SIZE,
	RELATED_SEARCH_ID_CHUNK_SIZE,
	RIDES_CHUNK_SIZE,
	RIDES_SAFETY_CEILING,
	buildActivityTextSearchFilter,
	buildMaterializedViewSearchFilter,
	buildSelectColumns,
	chunkArray,
	combinePostgrestScopeAndSearchFilter,
	normalizeRideListRow,
	resolveDifficultyLevelIds,
	resolveSearchRelatedFilters
} from './rideDirectory.js';
import {
	US_TIMEZONE_POSTGREST_OR,
	buildRideSeriesKey,
	compareIsoTimestamps,
	isCommercialRideTour,
	isNonCyclingRideEvent,
	isUsRideTimezone,
	projectRideReadFields,
	resolveEarliestFutureOccurrence
} from './rideReadProjection.js';
import { expandRegionCandidates, normalizeCountryCode } from './visitorLocation.js';

export { containsWholeWord as containsRideWholeWord };

const CALENDAR_OCCURRENCES_PAGE_SIZE = 1000;
const RIDE_DIRECTORY_PAGE_SIZE = 24;
const CANONICAL_RIDE_DIFFICULTY_LEVELS = [
	'Beginner',
	'Casual',
	'Challenging',
	'Expert',
	'Uncategorized'
];

const POSTGREST_RPC_ROW_CAP = 1000;
const KNOWN_PRIMARY_COUNTRIES = new Set(['US', 'CA', 'MX', 'GB', 'AU', 'NZ']);
const MV_DIRECTORY_SELECT_COLUMNS =
	'id,title,slug,summary,description,timezone,host_user_id,host_group_id,start_location_name,start_location_address,start_latitude,start_longitude,next_occurrence_start,next_occurrence_end,recurrence_enabled,group_json,ride_details_json,difficulty_levels_json,riding_disciplines_json';

/**
 * Project a `ride_directory_upcoming_mv` row into the `activity_events` row shape
 * consumed by `toMatchedCandidate`, `mergeSeriesCandidate`, and view hydrators.
 *
 * @param {any} row
 */
function mapMaterializedViewRowToActivity(row) {
	const upcomingOccurrences = row?.next_occurrence_start
		? [
				{
					starts_at: row.next_occurrence_start,
					ends_at: row.next_occurrence_end ?? null,
					status: 'scheduled'
				}
			]
		: [];
	const difficultyLevels = Array.isArray(row?.difficulty_levels_json)
		? row.difficulty_levels_json
		: [];
	const ridingDisciplines = Array.isArray(row?.riding_disciplines_json)
		? row.riding_disciplines_json
		: [];
	return {
		id: row.id,
		source_event_id: row.source_event_id ?? null,
		title: row.title,
		slug: row.slug,
		summary: row.summary,
		description: row.description,
		timezone: row.timezone,
		status: row.status ?? 'published',
		host_user_id: row.host_user_id ?? null,
		host_group_id: row.host_group_id ?? null,
		start_location_name: row.start_location_name ?? null,
		start_location_address: row.start_location_address ?? null,
		start_latitude: row.start_latitude ?? null,
		start_longitude: row.start_longitude ?? null,
		next_occurrence_start: row.next_occurrence_start ?? null,
		next_occurrence_end: row.next_occurrence_end ?? null,
		recurrence_enabled: Boolean(row.recurrence_enabled),
		group: row.group_json ?? null,
		ride_details: row.ride_details_json ? [row.ride_details_json] : [],
		difficulty_links: difficultyLevels.map((level) => ({ level })),
		discipline_links: ridingDisciplines.map((discipline) => ({ discipline })),
		upcoming_occurrences: upcomingOccurrences
	};
}

/**
 * @param {any} value
 */
function toEpochMs(value) {
	if (!value) return null;
	const ms = Date.parse(String(value));
	return Number.isFinite(ms) ? ms : null;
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
		if (!candidates.some((candidate) => containsWholeWord(regionText, candidate))) {
			return false;
		}
	}

	if (trimmedCity) {
		const cityText = extractRideCityText(activity);
		if (!containsWholeWord(cityText, trimmedCity)) {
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
 * @param {any} row
 * @param {{ nowIso: string; restrictToUsScope: boolean }} options
 */
function isPublishedCyclingFacetMatch(row, { nowIso, restrictToUsScope }) {
	const rawOccurrences = row?.upcoming_occurrences ?? row?.activity_occurrences;
	const earliest = resolveEarliestFutureOccurrence(rawOccurrences, nowIso);
	if (!earliest) return false;

	const timedCandidate = {
		...row,
		upcoming_occurrences: [earliest],
		next_occurrence_start: earliest.starts_at,
		next_occurrence_end: earliest.ends_at ?? row?.next_occurrence_end ?? null
	};
	if (isCommercialRideTour(timedCandidate) || isNonCyclingRideEvent(timedCandidate)) {
		return false;
	}
	if (restrictToUsScope) {
		if (!isUsRideTimezone(timedCandidate.timezone)) return false;
		const rideCountry = inferRideCountry(timedCandidate);
		if (rideCountry && rideCountry !== 'US') return false;
	}
	return true;
}

/**
 * Omit canonical difficulty options that have zero published upcoming cycling matches
 * unless the active URL explicitly selects that difficulty filter.
 *
 * @param {any} supabase
 * @param {Array<Record<string, any>>} difficultyRows
 * @param {string[]} canonicalOptions
 * @param {{ selectedDifficulty?: string; nowIso: string; restrictToUsScope: boolean; useMaterializedView?: boolean }} options
 */
async function resolvePopulatedDifficultyOptions(
	supabase,
	difficultyRows,
	canonicalOptions,
	{ selectedDifficulty = 'all', nowIso, restrictToUsScope, useMaterializedView = false }
) {
	if (!Array.isArray(difficultyRows) || !difficultyRows.length) {
		return canonicalOptions;
	}
	const selectedNeedle =
		selectedDifficulty && selectedDifficulty !== 'all'
			? safeTrim(selectedDifficulty).toLowerCase()
			: '';
	const probeSelect = buildSelectColumns({ filterByDifficulty: true });

	const checks = await Promise.all(
		difficultyRows.map(async (level) => {
			const name = safeTrim(level?.name);
			if (!name) return null;
			const slug = safeTrim(level?.slug).toLowerCase();
			if (selectedNeedle && (name.toLowerCase() === selectedNeedle || slug === selectedNeedle)) {
				return name;
			}
			if (level?.id === null || level?.id === undefined) {
				return name;
			}
			try {
				if (useMaterializedView) {
					let mvQuery = supabase
						.from('ride_directory_upcoming_mv')
						.select(MV_DIRECTORY_SELECT_COLUMNS)
						.gte('next_occurrence_start', nowIso)
						.contains('difficulty_keys', [name.toLowerCase()]);
					if (restrictToUsScope) {
						mvQuery = mvQuery.or(US_TIMEZONE_POSTGREST_OR);
					}
					const { data, error } = await mvQuery.limit(25);
					// Fall through to the live tables if the view cannot be read.
					if (!error && Array.isArray(data)) {
						const hasMatch = data.some((row) =>
							isPublishedCyclingFacetMatch(mapMaterializedViewRowToActivity(row), {
								nowIso,
								restrictToUsScope
							})
						);
						return hasMatch ? name : null;
					}
				}
				let probeQuery = supabase
					.from('activity_events')
					.select(probeSelect)
					.eq('activity_type', 'ride')
					.eq('status', 'published')
					.eq('upcoming_occurrences.status', 'scheduled')
					.gte('upcoming_occurrences.starts_at', nowIso)
					.in('difficulty_filter.difficulty_level_id', [level.id]);
				if (restrictToUsScope) {
					probeQuery = probeQuery.or(US_TIMEZONE_POSTGREST_OR);
				}
				const { data, error } = await probeQuery
					.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
					.limit(1, { referencedTable: 'upcoming_occurrences' })
					.limit(25);
				if (error) return name;
				const hasMatch = (Array.isArray(data) ? data : []).some((row) =>
					isPublishedCyclingFacetMatch(row, { nowIso, restrictToUsScope })
				);
				return hasMatch ? name : null;
			} catch {
				return name;
			}
		})
	);

	/** @type {string[]} */
	const populated = [];
	for (const name of checks) {
		if (name && !populated.includes(name)) {
			populated.push(name);
		}
	}
	return populated;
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
 * @param {string} nowIso
 * @param {{ recurrenceBatchSize?: number }} [options]
 */
async function hydrateSummaryRideCards(
	supabase,
	pageActivities,
	nearbyById,
	nowIso,
	{ recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE } = {}
) {
	if (!pageActivities.length) return [];
	/** @type {Set<string>} */
	const recurringIds = new Set();
	/** @type {string[]} */
	const idsNeedingRecurrenceLookup = [];
	for (const row of pageActivities) {
		if (typeof row?.recurrence_enabled === 'boolean') {
			if (row.recurrence_enabled && row.id) recurringIds.add(row.id);
		} else if (row?.id) {
			idsNeedingRecurrenceLookup.push(row.id);
		}
	}

	if (idsNeedingRecurrenceLookup.length) {
		const recurrenceResponses = await Promise.all(
			chunkArray(idsNeedingRecurrenceLookup, recurrenceBatchSize).map((batchIds) =>
				supabase
					.from('activity_recurrence_rules')
					.select('activity_event_id')
					.in('activity_event_id', batchIds)
			)
		);

		for (const res of recurrenceResponses) {
			if (res?.error) throw res.error;
			for (const rule of res?.data ?? []) {
				if (rule?.activity_event_id) recurringIds.add(rule.activity_event_id);
			}
		}
	}

	return pageActivities.map((activity) => {
		const normalized = normalizeRideListRow(activity, recurringIds, { nowIso });
		const details = normalized.rideDetails ?? {};
		const customImages = getCustomRideImages({
			imageUrls: normalized.imageUrls,
			rideDetails: details
		});
		const nearbyEntry = nearbyById.get(activity.id);
		const distanceMiles =
			nearbyEntry && Number.isFinite(nearbyEntry.distanceMiles)
				? Number(nearbyEntry.distanceMiles)
				: null;
		const externalEventUrl =
			/** @type {any} */ (normalized).externalEventUrl ?? details.external_event_url ?? null;
		const externalGroupUrl =
			/** @type {any} */ (normalized).externalGroupUrl ?? details.external_group_url ?? null;
		const externalOrganizerName =
			/** @type {any} */ (normalized).externalOrganizerName ??
			details.external_organizer_name ??
			null;

		const seriesOccurrenceCount = Number(activity.seriesOccurrenceCount) || 0;
		const recurrenceEnabled = Boolean(normalized.recurrenceEnabled || seriesOccurrenceCount > 1);

		return {
			id: normalized.id,
			title: normalized.title,
			slug: normalized.slug,
			summary: normalized.summary ?? null,
			timezone: normalized.timezone,
			hostUserId: normalized.hostUserId ?? null,
			hostGroupId: normalized.hostGroupId ?? null,
			startLocationName: normalized.startLocationName ?? '',
			startLocationAddress: normalized.startLocationAddress ?? null,
			nextOccurrenceStart: normalized.nextOccurrenceStart ?? null,
			nextOccurrenceEnd: normalized.nextOccurrenceEnd ?? null,
			recurrenceEnabled,
			...(seriesOccurrenceCount > 1 ? { seriesOccurrenceCount } : {}),
			isNoDrop: Boolean(normalized.isNoDrop),
			group: normalizeRideGroupSummary(normalized.group),
			imageUrls: customImages,
			rideDetails: {
				participant_visibility: details.participant_visibility ?? 'public',
				estimated_distance_miles: details.estimated_distance_miles ?? null,
				estimated_duration_minutes: details.estimated_duration_minutes ?? null,
				elevation_gain_feet: details.elevation_gain_feet ?? null,
				is_no_drop: Boolean(normalized.isNoDrop)
			},
			difficultyLevels: (normalized.difficultyLevels ?? [])
				.filter((level) => Boolean(level?.name))
				.map((level) => ({
					id: level.id,
					name: level.name,
					slug: level.slug,
					...(level.sort_order !== undefined ? { sort_order: level.sort_order } : {})
				})),
			ridingDisciplines: (normalized.ridingDisciplines ?? [])
				.filter((disc) => Boolean(disc?.name))
				.map((disc) => ({
					id: disc.id,
					name: disc.name,
					slug: disc.slug
				})),
			...(distanceMiles !== null ? { distanceMiles } : {}),
			...(externalEventUrl ? { externalEventUrl } : {}),
			...(externalGroupUrl ? { externalGroupUrl } : {}),
			...(externalOrganizerName ? { externalOrganizerName } : {})
		};
	});
}

/**
 * @param {any} supabase
 * @param {any[]} matchingActivities
 * @param {string} activeMonth
 * @param {string} nowIso
 * @param {{
 *   recurrenceBatchSize?: number;
 *   occurrencePageSize?: number;
 * }} [options]
 */
async function loadMonthCalendarEvents(
	supabase,
	matchingActivities,
	activeMonth,
	nowIso,
	{
		recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE,
		occurrencePageSize = CALENDAR_OCCURRENCES_PAGE_SIZE
	} = {}
) {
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
	const safeBatchSize = Math.max(1, Number(recurrenceBatchSize) || RECURRENCE_LOOKUP_BATCH_SIZE);
	const safeOccurrencePageSize = Math.min(
		POSTGREST_RPC_ROW_CAP,
		Math.max(1, Number(occurrencePageSize) || CALENDAR_OCCURRENCES_PAGE_SIZE)
	);

	/** @type {Map<string, any>} */
	const activityById = new Map();
	for (const row of matchingActivities) {
		const collapsedIds =
			Array.isArray(row?.collapsedEventIds) && row.collapsedEventIds.length
				? row.collapsedEventIds
				: row?.id
					? [row.id]
					: [];
		for (const eventId of collapsedIds) {
			if (eventId && !activityById.has(eventId)) {
				activityById.set(eventId, row);
			}
		}
	}
	const matchingIds = Array.from(activityById.keys());
	const idBatches = chunkArray(matchingIds, safeBatchSize);

	/**
	 * @param {string[]} batchIds
	 */
	async function fetchBatchOccurrences(batchIds) {
		/** @type {any[]} */
		const batchOccurrences = [];
		let from = 0;

		while (true) {
			const query = supabase
				.from('activity_occurrences')
				.select('id,activity_event_id,starts_at,ends_at,status,title_override')
				.in('activity_event_id', batchIds)
				.eq('status', 'scheduled')
				.gte('starts_at', effectiveStartIso)
				.lte('starts_at', windowEndIso)
				.order('starts_at', { ascending: true })
				.order('id', { ascending: true });

			const supportsRange = typeof query.range === 'function';
			const res = supportsRange
				? await query.range(from, from + safeOccurrencePageSize - 1)
				: await query;
			if (res?.error) throw res.error;

			const pageRows = Array.isArray(res?.data) ? res.data : [];
			batchOccurrences.push(...pageRows);
			if (!supportsRange || pageRows.length < safeOccurrencePageSize) {
				break;
			}
			from += pageRows.length;
		}

		return batchOccurrences;
	}

	const batchOccurrencesList = await Promise.all(idBatches.map(fetchBatchOccurrences));

	/** @type {any[]} */
	const events = [];
	/** @type {Set<string>} */
	const seenEventKeys = new Set();
	const monthPrefix = `${activeMonth}-`;

	for (const batchRows of batchOccurrencesList) {
		for (const occ of batchRows) {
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
 * @param {string} nowIso
 */
async function loadMapRidePoints(supabase, matchingActivities, nowIso) {
	/** @type {any[]} */
	const mappedActivities = [];
	/** @type {Set<string>} */
	const seenMapSeriesKeys = new Set();
	for (const row of matchingActivities) {
		if (!isValidLatLng(row?.start_latitude, row?.start_longitude)) continue;
		const seriesKey = buildRideSeriesKey(row);
		if (seriesKey) {
			if (seenMapSeriesKeys.has(seriesKey)) continue;
			seenMapSeriesKeys.add(seriesKey);
		}
		mappedActivities.push(row);
	}
	if (!mappedActivities.length) return [];

	const emptyRecurringSet = new Set();
	const missingDiffIds = mappedActivities
		.filter((row) => row?.difficulty_links === undefined)
		.map((row) => row.id)
		.filter(Boolean);

	/** @type {Map<string, string>} */
	const badgeById = new Map();
	if (missingDiffIds.length) {
		const diffBatches = await Promise.all(
			chunkArray(missingDiffIds, RECURRENCE_LOOKUP_BATCH_SIZE).map((batchIds) =>
				supabase
					.from('activity_x_ride_difficulty_levels')
					.select('activity_event_id,level:ride_difficulty_levels(name,sort_order)')
					.in('activity_event_id', batchIds)
			)
		);
		for (const res of diffBatches) {
			if (res?.error) throw res.error;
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
	}

	return mappedActivities.flatMap((activity) => {
		const normalized = normalizeRideListRow(activity, emptyRecurringSet, { nowIso });
		if (!isValidLatLng(normalized.startLatitude, normalized.startLongitude)) return [];
		const group = normalizeRideGroupSummary(normalized.group);
		const externalOrganizerName =
			/** @type {any} */ (normalized).externalOrganizerName ??
			normalized.rideDetails?.external_organizer_name ??
			'';
		let badge = badgeById.get(activity.id) ?? '';
		if (!badge && Array.isArray(normalized.difficultyLevels)) {
			const matchLevel = normalized.difficultyLevels.find((level) => {
				const name = safeTrim(level?.name);
				return Boolean(name && name.toLowerCase() !== 'uncategorized');
			});
			if (matchLevel?.name) badge = safeTrim(matchLevel.name);
		}

		const startLocationName = normalized.startLocationName ?? '';
		const hasLocationData = Boolean(
			startLocationName || normalized.startLocationAddress || group?.city || group?.state_region
		);
		const locationLabel = hasLocationData ? formatRideCardLocation(normalized) : '';

		return [
			{
				id: normalized.id,
				slug: normalized.slug,
				title: normalized.title,
				timezone: normalized.timezone,
				startLocationName,
				...(locationLabel && locationLabel !== startLocationName ? { locationLabel } : {}),
				startLatitude: Number(normalized.startLatitude),
				startLongitude: Number(normalized.startLongitude),
				nextOccurrenceStart: normalized.nextOccurrenceStart ?? null,
				nextOccurrenceEnd: normalized.nextOccurrenceEnd ?? null,
				groupName: group?.name || externalOrganizerName || '',
				badge
			}
		];
	});
}

/**
 * @param {any} activity
 * @param {string} nowIso
 */
function formatFeaturedRideSummary(activity, nowIso) {
	if (!activity) return null;
	const normalized = normalizeRideListRow(activity, new Set(), { nowIso });
	const customImages = getCustomRideImages({
		imageUrls: normalized.imageUrls,
		rideDetails: normalized.rideDetails
	});
	if (!customImages.length) return null;
	return {
		id: normalized.id,
		title: normalized.title,
		slug: normalized.slug,
		timezone: normalized.timezone,
		startLocationName: normalized.startLocationName ?? '',
		nextOccurrenceStart: normalized.nextOccurrenceStart ?? null,
		nextOccurrenceEnd: normalized.nextOccurrenceEnd ?? null,
		imageUrls: customImages,
		group: normalizeRideGroupSummary(normalized.group)
	};
}

/**
 * Paginated, view-scoped ride directory query for `/ride`.
 *
 * Beyond-ceiling pagination & count contract:
 * - Candidate scanning is bounded by `scanCeiling` (defaults to `safetyCeiling`, 2,000 rows) in the
 *   active sort order (`next_occurrence_start ASC NULLS FIRST, id ASC` for date sort;
 *   `title ASC, next_occurrence_start ASC NULLS FIRST, id ASC` for name sort; RPC distance/score
 *   rank batches for proximity sort).
 * - Retained/browsable results (`browsableRides`) are capped at `safetyCeiling`, and list pagination
 *   (`totalPages`, `filters.page`) is computed from `browsableRides` so every reachable page renders
 *   hydrated rides without empty pages past the ceiling.
 * - When the candidate source is exhausted within `scanCeiling`, `resultsTruncated` is `false`,
 *   `totalRidesIsLowerBound` is `false`, and `totalRides === browsableRides`.
 * - When stopped at the ceiling with SQL-only filters and zero post-scan drops, `totalRides` reports
 *   PostgREST's complete exact count (`resultsTruncated: true`, `totalRidesIsLowerBound: false`).
 * - When stopped at the ceiling with post-scan JS location/tour/scope filters, proximity rank caps,
 *   or dropped rows, `totalRides` reports the matched lower bound (`browsableRides`) with
 *   `resultsTruncated: true` and `totalRidesIsLowerBound: true`.
 *
 * @param {any} supabase
 * @param {{
 *   url: URL;
 *   visitorLocation?: Record<string, any> | null;
 *   nowIso?: string;
 *   pageSize?: number;
 *   chunkSize?: number;
 *   safetyCeiling?: number;
 *   scanCeiling?: number;
 *   recurrenceBatchSize?: number;
 *   occurrencePageSize?: number;
 *   useMaterializedView?: boolean;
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
		scanCeiling,
		recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE,
		occurrencePageSize = CALENDAR_OCCURRENCES_PAGE_SIZE,
		useMaterializedView = false
	}
) {
	const effectivePageSize = Math.max(
		1,
		Math.min(100, Number(pageSize) || RIDE_DIRECTORY_PAGE_SIZE)
	);
	const retentionCeiling = Math.max(1, safetyCeiling);
	const maxScanCeiling = Math.max(
		1,
		typeof scanCeiling === 'number' && Number.isFinite(scanCeiling) && scanCeiling > 0
			? Math.floor(scanCeiling)
			: retentionCeiling
	);
	const safeChunkSize = Math.min(
		Math.max(1, chunkSize),
		POSTGREST_RPC_ROW_CAP,
		Math.max(retentionCeiling, maxScanCeiling)
	);
	const safeRecurrenceBatchSize = Math.max(
		1,
		Number(recurrenceBatchSize) || RECURRENCE_LOOKUP_BATCH_SIZE
	);
	const proximityFetchLimit = Math.max(retentionCeiling, maxScanCeiling) + 1;

	const difficultyCatalogPromise = loadCanonicalDifficultyCatalog(supabase);
	const scope = resolveRideDirectoryScope({ url, visitorLocation });

	const { levels: difficultyRows, options: canonicalDifficultyOptions } =
		await difficultyCatalogPromise;
	const parsedUrl = parseRideUrlState(url.searchParams, {
		difficultyOptions: canonicalDifficultyOptions
	});
	const hasLocationFilter = Boolean(parsedUrl.country || parsedUrl.state_region || parsedUrl.city);
	const restrictToUsScope = parsedUrl.scope !== 'global' && parsedUrl.country === 'US';
	const difficultyOptions = await resolvePopulatedDifficultyOptions(
		supabase,
		difficultyRows,
		canonicalDifficultyOptions,
		{
			selectedDifficulty: parsedUrl.difficulty,
			nowIso,
			restrictToUsScope,
			useMaterializedView
		}
	);
	const activeHostGroupPromise = parsedUrl.host_group_id
		? loadActiveHostGroup(supabase, parsedUrl.host_group_id)
		: Promise.resolve(null);

	const nearbyPromise = scope.proximityActive
		? fetchNearbyRides(supabase, visitorLocation, {
				maxMiles: DEFAULT_PROXIMITY_RADIUS_MILES,
				limit: proximityFetchLimit,
				nowIso,
				scanCeiling: maxScanCeiling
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
			browsableRides: 0,
			resultsTruncated: false,
			totalRidesIsLowerBound: false,
			safetyCeiling: retentionCeiling,
			filters: {
				q: parsedUrl.q,
				difficulty: parsedUrl.difficulty,
				needsHost: parsedUrl.needsHost,
				host_group_id: parsedUrl.host_group_id,
				country: parsedUrl.country,
				state_region: parsedUrl.state_region,
				city: parsedUrl.city,
				...(parsedUrl.scope ? { scope: parsedUrl.scope } : {}),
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

	const [activeHostGroup, nearbyRes] = await Promise.all([activeHostGroupPromise, nearbyPromise]);

	/**
	 * @param {any} row
	 */
	function toMatchedCandidate(row) {
		const rawOccurrences = row?.upcoming_occurrences ?? row?.activity_occurrences;
		const earliest = resolveEarliestFutureOccurrence(rawOccurrences, nowIso);
		if (!earliest) return null;

		const candidateRow = {
			...row,
			all_upcoming_occurrences: Array.isArray(rawOccurrences) ? rawOccurrences : [earliest],
			upcoming_occurrences: [earliest]
		};

		const timedCandidate = {
			...candidateRow,
			next_occurrence_start: earliest.starts_at,
			next_occurrence_end: earliest.ends_at ?? row.next_occurrence_end ?? null
		};
		if (isCommercialRideTour(timedCandidate) || isNonCyclingRideEvent(timedCandidate)) {
			return null;
		}

		if (restrictToUsScope) {
			if (!isUsRideTimezone(candidateRow.timezone)) {
				return null;
			}
			const rideCountry = inferRideCountry(candidateRow);
			if (rideCountry && rideCountry !== 'US') {
				return null;
			}
		}

		if (
			!matchesRideLocationFilters(candidateRow, {
				country: parsedUrl.country,
				state_region: parsedUrl.state_region,
				city: parsedUrl.city
			})
		) {
			return null;
		}

		const projected = projectRideReadFields(candidateRow);
		return {
			...candidateRow,
			start_location_name: projected.start_location_name,
			start_latitude: projected.start_latitude,
			start_longitude: projected.start_longitude,
			is_no_drop: projected.isNoDrop,
			ride_details: projected.rideDetails ? [projected.rideDetails] : []
		};
	}

	/**
	 * Collapse duplicate single-occurrence series rows onto the earliest future occurrence
	 * while retaining all collapsed event IDs and occurrence count.
	 *
	 * @param {any[]} targetList
	 * @param {Map<string, { index: number; candidate: any }>} seriesByKey
	 * @param {any} candidate
	 * @param {Map<string, { distanceMiles: number | null; matchScore: number | null; rank: number }> | null} [nearbyMap]
	 * @returns {boolean}
	 */
	function mergeSeriesCandidate(targetList, seriesByKey, candidate, nearbyMap = null) {
		const seriesKey = buildRideSeriesKey(candidate);
		const candidateOccurrences = Array.isArray(candidate.all_upcoming_occurrences)
			? candidate.all_upcoming_occurrences
			: (candidate.upcoming_occurrences ?? []);

		if (!seriesKey || !seriesByKey.has(seriesKey)) {
			const entry = {
				...candidate,
				collapsedEventIds: candidate.id ? [candidate.id] : [],
				seriesOccurrenceCount: 1,
				all_upcoming_occurrences: candidateOccurrences.slice()
			};
			const index = targetList.length;
			targetList.push(entry);
			if (seriesKey) {
				seriesByKey.set(seriesKey, { index, candidate: entry });
			}
			return true;
		}

		const existingRef = /** @type {{ index: number; candidate: any }} */ (
			seriesByKey.get(seriesKey)
		);
		const existing = existingRef.candidate;
		const collapsedEventIds = Array.isArray(existing.collapsedEventIds)
			? existing.collapsedEventIds.slice()
			: existing.id
				? [existing.id]
				: [];
		if (candidate.id && !collapsedEventIds.includes(candidate.id)) {
			collapsedEventIds.push(candidate.id);
		}

		const mergedOccurrences = [
			...(Array.isArray(existing.all_upcoming_occurrences)
				? existing.all_upcoming_occurrences
				: (existing.upcoming_occurrences ?? [])),
			...candidateOccurrences
		];

		const existingStart = existing.upcoming_occurrences?.[0]?.starts_at ?? null;
		const candidateStart = candidate.upcoming_occurrences?.[0]?.starts_at ?? null;
		const isCandidateEarlier =
			Boolean(candidateStart) &&
			(!existingStart || compareIsoTimestamps(candidateStart, existingStart) < 0);

		const base = isCandidateEarlier ? candidate : existing;
		if (isCandidateEarlier && nearbyMap && existing.id && candidate.id) {
			const existingNearby = nearbyMap.get(existing.id);
			const candidateNearby = nearbyMap.get(candidate.id);
			if (existingNearby && (!candidateNearby || existingNearby.rank < candidateNearby.rank)) {
				nearbyMap.set(candidate.id, existingNearby);
			}
		}

		const updated = {
			...base,
			collapsedEventIds,
			seriesOccurrenceCount: collapsedEventIds.length,
			all_upcoming_occurrences: mergedOccurrences
		};
		targetList[existingRef.index] = updated;
		existingRef.candidate = updated;
		return false;
	}

	/**
	 * Query `ride_directory_upcoming_mv` using its indexed `search_text` column.
	 * Returns `null` on any error so callers fall back cleanly to live `activity_events` queries.
	 */
	async function tryLoadCandidatesFromMaterializedView() {
		try {
			const mvSearchOrFilter = buildMaterializedViewSearchFilter(parsedUrl.q);

			/**
			 * @param {{ includeCount?: boolean }} [queryOptions]
			 */
			function buildMvBaseQuery({ includeCount = false } = {}) {
				let query = supabase
					.from('ride_directory_upcoming_mv')
					.select(MV_DIRECTORY_SELECT_COLUMNS, includeCount ? { count: 'exact' } : undefined)
					.gte('next_occurrence_start', nowIso);

				if (parsedUrl.host_group_id) {
					query = query.eq('host_group_id', parsedUrl.host_group_id);
				}
				if (parsedUrl.needsHost) {
					query = query.is('host_user_id', null).is('host_group_id', null);
				}
				if (parsedUrl.difficulty && parsedUrl.difficulty !== 'all') {
					query = query.contains('difficulty_keys', [parsedUrl.difficulty.toLowerCase()]);
				}
				const combinedOrFilter = combinePostgrestScopeAndSearchFilter(
					restrictToUsScope ? US_TIMEZONE_POSTGREST_OR : '',
					mvSearchOrFilter
				);
				if (combinedOrFilter) {
					query = query.or(combinedOrFilter);
				}

				return query;
			}

			/** @type {Map<string, { distanceMiles: number | null; matchScore: number | null; rank: number }>} */
			const mvNearbyById = new Map();
			let mvEffectiveProximityActive = false;
			let mvProximityFallback = false;
			/** @type {any[]} */
			let mvMatchingActivities = [];
			let mvExhaustedSource = true;
			/** @type {number | null} */
			let mvExactTotal = null;
			let mvDroppedInScan = 0;

			if (scope.proximityActive) {
				const rawNearby = Array.isArray(nearbyRes.data) ? nearbyRes.data : [];
				if (nearbyRes.error || rawNearby.length === 0) {
					mvProximityFallback = true;
					mvEffectiveProximityActive = false;
				} else {
					/** @type {any[]} */
					const orderedNearbyRows = [];
					for (const row of rawNearby) {
						if (row?.id && !mvNearbyById.has(row.id)) {
							mvNearbyById.set(row.id, {
								distanceMiles: row.distanceMiles ?? null,
								matchScore: row.matchScore ?? null,
								rank: orderedNearbyRows.length
							});
							orderedNearbyRows.push(row);
						}
					}

					if (orderedNearbyRows.length === 0) {
						mvProximityFallback = true;
						mvEffectiveProximityActive = false;
					} else {
						const proximityRpcHitCap =
							rawNearby.length >= proximityFetchLimit ||
							(proximityFetchLimit > POSTGREST_RPC_ROW_CAP &&
								rawNearby.length >= POSTGREST_RPC_ROW_CAP);

						const candidatesToScan = orderedNearbyRows.slice(0, maxScanCeiling);
						const candidateBatches = chunkArray(
							candidatesToScan.map((row) => row.id),
							Math.min(safeRecurrenceBatchSize, maxScanCeiling)
						);

						/** @type {any[]} */
						const proximityMatched = [];
						/** @type {Map<string, { index: number; candidate: any }>} */
						const proximitySeriesByKey = new Map();
						let proximityScannedCandidates = 0;
						let proximityStoppedAtRetention = false;

						for (const batchIds of candidateBatches) {
							if (
								proximityMatched.length >= retentionCeiling ||
								proximityScannedCandidates >= maxScanCeiling
							) {
								break;
							}
							const boundedBatchIds = batchIds.slice(
								0,
								maxScanCeiling - proximityScannedCandidates
							);
							if (!boundedBatchIds.length) break;

							const { data: batchData, error: batchError } = await buildMvBaseQuery()
								.in('id', boundedBatchIds)
								.order('id', { ascending: true });
							if (batchError || !Array.isArray(batchData)) return null;

							/** @type {Map<string, any>} */
							const returnedById = new Map();
							for (const row of batchData) {
								if (row?.id && !returnedById.has(row.id)) {
									returnedById.set(row.id, mapMaterializedViewRowToActivity(row));
								}
							}

							for (const candidateId of boundedBatchIds) {
								proximityScannedCandidates += 1;
								const row = returnedById.get(candidateId);
								if (!row) continue;
								const candidate = toMatchedCandidate(row);
								if (!candidate) continue;
								const added = mergeSeriesCandidate(
									proximityMatched,
									proximitySeriesByKey,
									candidate,
									mvNearbyById
								);
								if (!added) continue;
								if (proximityMatched.length >= retentionCeiling) {
									if (proximityScannedCandidates < orderedNearbyRows.length || proximityRpcHitCap) {
										proximityStoppedAtRetention = true;
									}
									break;
								}
							}
						}

						const proximityExhausted =
							!proximityRpcHitCap &&
							!proximityStoppedAtRetention &&
							proximityScannedCandidates >= orderedNearbyRows.length;

						const hasExplicitCriteria = Boolean(
							parsedUrl.q ||
							parsedUrl.difficulty !== 'all' ||
							parsedUrl.needsHost ||
							parsedUrl.host_group_id ||
							hasLocationFilter
						);

						if (proximityMatched.length === 0 && !hasExplicitCriteria && proximityExhausted) {
							mvEffectiveProximityActive = false;
							mvProximityFallback = true;
							mvNearbyById.clear();
						} else {
							mvEffectiveProximityActive = true;
							mvMatchingActivities = proximityMatched;
							mvExhaustedSource = proximityExhausted;
						}
					}
				}
			}

			const mvEffectiveSort = mvEffectiveProximityActive
				? 'proximity'
				: scope.sort === 'proximity'
					? 'date'
					: scope.sort;

			if (!mvEffectiveProximityActive) {
				/**
				 * @param {number} from
				 * @param {number} to
				 * @param {boolean} includeCount
				 */
				function buildMvChunkQuery(from, to, includeCount) {
					let query = buildMvBaseQuery({ includeCount });
					if (mvEffectiveSort === 'name') {
						query = query
							.order('title', { ascending: true })
							.order('next_occurrence_start', { ascending: true, nullsFirst: true })
							.order('id', { ascending: true });
					} else {
						query = query
							.order('next_occurrence_start', { ascending: true, nullsFirst: true })
							.order('id', { ascending: true });
					}
					return query.range(from, to);
				}

				/** @type {any[]} */
				const scannedMatches = [];
				/** @type {Set<string>} */
				const seenIds = new Set();
				/** @type {Map<string, { index: number; candidate: any }>} */
				const scannedSeriesByKey = new Map();
				let scannedRows = 0;
				mvExactTotal = null;
				mvDroppedInScan = 0;
				mvExhaustedSource = false;

				while (scannedMatches.length < retentionCeiling && scannedRows < maxScanCeiling) {
					const remainingRetention = retentionCeiling - scannedMatches.length;
					const remainingScan = maxScanCeiling - scannedRows;
					const desiredWindow =
						hasLocationFilter || mvDroppedInScan > 0 ? safeChunkSize : remainingRetention;
					const windowSize = Math.min(safeChunkSize, remainingScan, Math.max(1, desiredWindow));
					const includeCount = mvExactTotal === null;
					const { data, error, count } = await buildMvChunkQuery(
						scannedRows,
						scannedRows + windowSize - 1,
						includeCount
					);
					if (error || !Array.isArray(data)) return null;
					if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
						mvExactTotal = count;
					}
					if (!data.length) {
						mvExhaustedSource = true;
						break;
					}

					let consumedInBatch = 0;
					for (const rawRow of data) {
						consumedInBatch += 1;
						if (!rawRow?.id || seenIds.has(rawRow.id)) {
							mvDroppedInScan += 1;
							continue;
						}
						const candidate = toMatchedCandidate(mapMaterializedViewRowToActivity(rawRow));
						if (!candidate) {
							mvDroppedInScan += 1;
							continue;
						}
						seenIds.add(rawRow.id);
						const added = mergeSeriesCandidate(scannedMatches, scannedSeriesByKey, candidate);
						if (!added) {
							mvDroppedInScan += 1;
							continue;
						}
						if (scannedMatches.length >= retentionCeiling) {
							break;
						}
					}

					scannedRows += consumedInBatch;
					if (consumedInBatch < data.length) {
						mvExhaustedSource = false;
						break;
					}
					if (mvExactTotal !== null && scannedRows >= mvExactTotal) {
						mvExhaustedSource = true;
						break;
					}
					if (data.length < windowSize) {
						mvExhaustedSource = true;
						break;
					}
				}

				mvMatchingActivities = scannedMatches;
			}

			return {
				nearbyById: mvNearbyById,
				effectiveProximityActive: mvEffectiveProximityActive,
				proximityFallback: mvProximityFallback,
				matchingActivities: mvMatchingActivities,
				exhaustedSource: mvExhaustedSource,
				exactTotal: mvExactTotal,
				droppedInScan: mvDroppedInScan
			};
		} catch {
			return null;
		}
	}

	/** @type {Map<string, { distanceMiles: number | null; matchScore: number | null; rank: number }>} */
	let nearbyById = new Map();
	let effectiveProximityActive = false;
	let proximityFallback = false;
	/** @type {any[]} */
	let matchingActivities = [];
	let exhaustedSource = true;
	/** @type {number | null} */
	let exactTotal = null;
	let droppedInScan = 0;

	const mvResult = useMaterializedView ? await tryLoadCandidatesFromMaterializedView() : null;

	if (mvResult) {
		nearbyById = mvResult.nearbyById;
		effectiveProximityActive = mvResult.effectiveProximityActive;
		proximityFallback = mvResult.proximityFallback;
		matchingActivities = mvResult.matchingActivities;
		exhaustedSource = mvResult.exhaustedSource;
		exactTotal = mvResult.exactTotal;
		droppedInScan = mvResult.droppedInScan;
	} else {
		const fallbackSearchTokens = tokenizeRideSearchQuery(parsedUrl.q);
		let textSearchOrFilter = '';
		/** @type {string[]} */
		let matchingGroupIds = [];
		/** @type {string[]} */
		let relatedActivityIds = [];
		if (fallbackSearchTokens.length) {
			const related = await resolveSearchRelatedFilters(supabase, fallbackSearchTokens, nowIso);
			matchingGroupIds = parsedUrl.needsHost
				? []
				: parsedUrl.host_group_id
					? related.matchingGroupIds.filter((id) => id === parsedUrl.host_group_id)
					: related.matchingGroupIds;
			relatedActivityIds = related.relatedActivityIds;
			textSearchOrFilter = buildActivityTextSearchFilter(fallbackSearchTokens);
		}
		/**
		 * @param {any} row
		 */
		function toFallbackMatchedCandidate(row) {
			const candidate = toMatchedCandidate(row);
			if (!candidate) return null;
			if (
				fallbackSearchTokens.length > 1 &&
				!matchesRideSearchTokens(candidate, fallbackSearchTokens)
			) {
				return null;
			}
			return candidate;
		}
		const hasRelatedSearchIds = matchingGroupIds.length > 0 || relatedActivityIds.length > 0;
		const relatedActivityIdSet = new Set(relatedActivityIds);

		const selectColumns = buildSelectColumns({
			filterByDifficulty: Boolean(difficultyLevelIds?.length)
		});

		/**
		 * @param {{
		 *   includeCount?: boolean;
		 *   searchOrFilter?: string;
		 *   hostGroupIdIn?: string[] | null;
		 *   idIn?: string[] | null;
		 * }} [queryOptions]
		 */
		function buildFilteredBaseQuery({
			includeCount = false,
			searchOrFilter = '',
			hostGroupIdIn = null,
			idIn = null
		} = {}) {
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
			if (hostGroupIdIn?.length) {
				query = query.in('host_group_id', hostGroupIdIn);
			}
			if (idIn?.length) {
				query = query.in('id', idIn);
			}
			const combinedOrFilter = combinePostgrestScopeAndSearchFilter(
				restrictToUsScope ? US_TIMEZONE_POSTGREST_OR : '',
				searchOrFilter
			);
			if (combinedOrFilter) {
				query = query.or(combinedOrFilter);
			}

			return query
				.order('starts_at', { referencedTable: 'upcoming_occurrences', ascending: true })
				.limit(1, { referencedTable: 'upcoming_occurrences' });
		}

		if (scope.proximityActive) {
			const rawNearby = Array.isArray(nearbyRes.data) ? nearbyRes.data : [];
			if (nearbyRes.error || rawNearby.length === 0) {
				proximityFallback = true;
				effectiveProximityActive = false;
			} else {
				/** @type {any[]} */
				const orderedNearbyRows = [];
				for (const row of rawNearby) {
					if (row?.id && !nearbyById.has(row.id)) {
						nearbyById.set(row.id, {
							distanceMiles: row.distanceMiles ?? null,
							matchScore: row.matchScore ?? null,
							rank: orderedNearbyRows.length
						});
						orderedNearbyRows.push(row);
					}
				}

				if (orderedNearbyRows.length === 0) {
					proximityFallback = true;
					effectiveProximityActive = false;
				} else {
					const proximityRpcHitCap =
						rawNearby.length >= proximityFetchLimit ||
						(proximityFetchLimit > POSTGREST_RPC_ROW_CAP &&
							rawNearby.length >= POSTGREST_RPC_ROW_CAP);

					const candidatesToScan = orderedNearbyRows.slice(0, maxScanCeiling);
					const candidateBatches = chunkArray(
						candidatesToScan.map((row) => row.id),
						Math.min(safeRecurrenceBatchSize, maxScanCeiling)
					);

					/** @type {any[]} */
					const proximityMatched = [];
					/** @type {Map<string, { index: number; candidate: any }>} */
					const proximitySeriesByKey = new Map();
					let proximityScannedCandidates = 0;
					let proximityStoppedAtRetention = false;

					for (const batchIds of candidateBatches) {
						if (
							proximityMatched.length >= retentionCeiling ||
							proximityScannedCandidates >= maxScanCeiling
						) {
							break;
						}
						const boundedBatchIds = batchIds.slice(0, maxScanCeiling - proximityScannedCandidates);
						if (!boundedBatchIds.length) break;

						/** @type {Map<string, any>} */
						const returnedById = new Map();

						const { data: batchData, error: batchError } = await buildFilteredBaseQuery({
							searchOrFilter: textSearchOrFilter
						})
							.in('id', boundedBatchIds)
							.order('id', { ascending: true });
						if (batchError) throw batchError;

						for (const row of Array.isArray(batchData) ? batchData : []) {
							if (row?.id && !returnedById.has(row.id)) {
								returnedById.set(row.id, row);
							}
						}

						if (hasRelatedSearchIds) {
							for (const groupChunk of chunkArray(matchingGroupIds, RELATED_SEARCH_ID_CHUNK_SIZE)) {
								const { data: groupData, error: groupError } = await buildFilteredBaseQuery({
									hostGroupIdIn: groupChunk
								})
									.in('id', boundedBatchIds)
									.order('id', { ascending: true });
								if (groupError) throw groupError;
								for (const row of Array.isArray(groupData) ? groupData : []) {
									if (row?.id && !returnedById.has(row.id)) {
										returnedById.set(row.id, row);
									}
								}
							}

							const matchingRelatedIds = boundedBatchIds.filter(
								(id) => relatedActivityIdSet.has(id) && !returnedById.has(id)
							);
							for (const idChunk of chunkArray(matchingRelatedIds, RELATED_SEARCH_ID_CHUNK_SIZE)) {
								const { data: relatedData, error: relatedError } = await buildFilteredBaseQuery({
									idIn: idChunk
								}).order('id', { ascending: true });
								if (relatedError) throw relatedError;
								for (const row of Array.isArray(relatedData) ? relatedData : []) {
									if (row?.id && !returnedById.has(row.id)) {
										returnedById.set(row.id, row);
									}
								}
							}
						}

						for (const candidateId of boundedBatchIds) {
							proximityScannedCandidates += 1;
							const row = returnedById.get(candidateId);
							if (!row) continue;
							const candidate = toFallbackMatchedCandidate(row);
							if (!candidate) continue;
							const added = mergeSeriesCandidate(
								proximityMatched,
								proximitySeriesByKey,
								candidate,
								nearbyById
							);
							if (!added) continue;
							if (proximityMatched.length >= retentionCeiling) {
								if (proximityScannedCandidates < orderedNearbyRows.length || proximityRpcHitCap) {
									proximityStoppedAtRetention = true;
								}
								break;
							}
						}
					}

					const proximityExhausted =
						!proximityRpcHitCap &&
						!proximityStoppedAtRetention &&
						proximityScannedCandidates >= orderedNearbyRows.length;

					const hasExplicitCriteria = Boolean(
						parsedUrl.q ||
						parsedUrl.difficulty !== 'all' ||
						parsedUrl.needsHost ||
						parsedUrl.host_group_id ||
						hasLocationFilter
					);

					if (proximityMatched.length === 0 && !hasExplicitCriteria && proximityExhausted) {
						effectiveProximityActive = false;
						proximityFallback = true;
						nearbyById.clear();
					} else {
						effectiveProximityActive = true;
						matchingActivities = proximityMatched;
						exhaustedSource = proximityExhausted;
					}
				}
			}
		}

		const liveEffectiveSort = effectiveProximityActive
			? 'proximity'
			: scope.sort === 'proximity'
				? 'date'
				: scope.sort;

		if (!effectiveProximityActive) {
			/**
			 * @param {{
			 *   includeCount?: boolean;
			 *   searchOrFilter?: string;
			 *   hostGroupIdIn?: string[] | null;
			 *   idIn?: string[] | null;
			 * }} [queryOptions]
			 */
			function buildOrderedActivityQuery(queryOptions = {}) {
				let query = buildFilteredBaseQuery(queryOptions);
				if (liveEffectiveSort === 'name') {
					query = query
						.order('title', { ascending: true })
						.order('next_occurrence_start', { ascending: true, nullsFirst: true })
						.order('id', { ascending: true });
				} else {
					query = query
						.order('next_occurrence_start', { ascending: true, nullsFirst: true })
						.order('id', { ascending: true });
				}
				return query;
			}

			/** @type {any[]} */
			const scannedMatches = [];
			/** @type {Set<string>} */
			const seenIds = new Set();
			/** @type {Map<string, { index: number; candidate: any }>} */
			const scannedSeriesByKey = new Map();
			exactTotal = null;
			droppedInScan = 0;
			exhaustedSource = false;

			if (!hasRelatedSearchIds) {
				let scannedRows = 0;

				while (scannedMatches.length < retentionCeiling && scannedRows < maxScanCeiling) {
					const remainingRetention = retentionCeiling - scannedMatches.length;
					const remainingScan = maxScanCeiling - scannedRows;
					const desiredWindow =
						hasLocationFilter || droppedInScan > 0 ? safeChunkSize : remainingRetention;
					const windowSize = Math.min(safeChunkSize, remainingScan, Math.max(1, desiredWindow));
					const includeCount = exactTotal === null;
					const { data, error, count } = await buildOrderedActivityQuery({
						includeCount,
						searchOrFilter: textSearchOrFilter
					}).range(scannedRows, scannedRows + windowSize - 1);
					if (error) throw error;
					if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
						exactTotal = count;
					}
					const batch = Array.isArray(data) ? data : [];
					if (!batch.length) {
						exhaustedSource = true;
						break;
					}

					let consumedInBatch = 0;
					for (const row of batch) {
						consumedInBatch += 1;
						if (!row?.id || seenIds.has(row.id)) {
							droppedInScan += 1;
							continue;
						}
						const candidate = toFallbackMatchedCandidate(row);
						if (!candidate) {
							droppedInScan += 1;
							continue;
						}
						seenIds.add(row.id);
						const added = mergeSeriesCandidate(scannedMatches, scannedSeriesByKey, candidate);
						if (!added) {
							droppedInScan += 1;
							continue;
						}
						if (scannedMatches.length >= retentionCeiling) {
							break;
						}
					}

					scannedRows += consumedInBatch;
					if (consumedInBatch < batch.length) {
						exhaustedSource = false;
						break;
					}
					if (exactTotal !== null && scannedRows >= exactTotal) {
						exhaustedSource = true;
						break;
					}
					if (batch.length < windowSize) {
						exhaustedSource = true;
						break;
					}
				}
			} else {
				let allSubScansExhausted = true;

				/**
				 * @param {any[]} batch
				 */
				function ingestMergedBatch(batch) {
					for (const row of batch) {
						if (!row?.id || seenIds.has(row.id)) {
							droppedInScan += 1;
							continue;
						}
						const candidate = toFallbackMatchedCandidate(row);
						if (!candidate) {
							droppedInScan += 1;
							continue;
						}
						seenIds.add(row.id);
						const added = mergeSeriesCandidate(scannedMatches, scannedSeriesByKey, candidate);
						if (!added) {
							droppedInScan += 1;
						}
					}
				}

				let textFrom = 0;
				let textExhausted = false;
				while (textFrom < maxScanCeiling) {
					const windowSize = Math.min(safeChunkSize, maxScanCeiling - textFrom);
					const { data, error } = await buildOrderedActivityQuery({
						searchOrFilter: textSearchOrFilter
					}).range(textFrom, textFrom + windowSize - 1);
					if (error) throw error;
					const batch = Array.isArray(data) ? data : [];
					if (!batch.length) {
						textExhausted = true;
						break;
					}
					ingestMergedBatch(batch);
					textFrom += batch.length;
					if (batch.length < windowSize) {
						textExhausted = true;
						break;
					}
				}
				if (!textExhausted) {
					allSubScansExhausted = false;
				}

				for (const groupChunk of chunkArray(matchingGroupIds, RELATED_SEARCH_ID_CHUNK_SIZE)) {
					let groupFrom = 0;
					let groupChunkExhausted = false;
					while (groupFrom < maxScanCeiling) {
						const windowSize = Math.min(safeChunkSize, maxScanCeiling - groupFrom);
						const { data, error } = await buildOrderedActivityQuery({
							hostGroupIdIn: groupChunk
						}).range(groupFrom, groupFrom + windowSize - 1);
						if (error) throw error;
						const batch = Array.isArray(data) ? data : [];
						if (!batch.length) {
							groupChunkExhausted = true;
							break;
						}
						ingestMergedBatch(batch);
						groupFrom += batch.length;
						if (batch.length < windowSize) {
							groupChunkExhausted = true;
							break;
						}
					}
					if (!groupChunkExhausted) {
						allSubScansExhausted = false;
					}
				}

				const remainingRelatedIds = relatedActivityIds.filter((id) => !seenIds.has(id));
				for (const idChunk of chunkArray(remainingRelatedIds, RELATED_SEARCH_ID_CHUNK_SIZE)) {
					const { data, error } = await buildOrderedActivityQuery({
						idIn: idChunk
					}).range(0, idChunk.length - 1);
					if (error) throw error;
					const batch = Array.isArray(data) ? data : [];
					if (batch.length) {
						ingestMergedBatch(batch);
					}
				}

				exhaustedSource = allSubScansExhausted && scannedMatches.length <= retentionCeiling;
			}

			matchingActivities = scannedMatches;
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

	const retainedActivities =
		matchingActivities.length > retentionCeiling
			? matchingActivities.slice(0, retentionCeiling)
			: matchingActivities;
	const browsableRides = retainedActivities.length;
	const hasExactSqlTotal =
		!effectiveProximityActive &&
		!hasLocationFilter &&
		droppedInScan === 0 &&
		exactTotal !== null &&
		Number.isFinite(exactTotal);
	const totalRides = exhaustedSource
		? matchingActivities.length
		: hasExactSqlTotal
			? Math.max(browsableRides, Number(exactTotal))
			: browsableRides;
	const resultsTruncated = !exhaustedSource || totalRides > browsableRides;
	const totalRidesIsLowerBound = Boolean(!exhaustedSource && !hasExactSqlTotal);

	const totalPages = Math.max(1, Math.ceil(browsableRides / effectivePageSize));
	const clampedPage = Math.min(Math.max(1, parsedUrl.page), totalPages);
	const defaultMonth = resolveDefaultRideCalendarMonth(retainedActivities, nowIso);
	const activeMonth = parsedUrl.month || defaultMonth;

	const featuredCandidate = retainedActivities.find((row) => hasCustomRideImage(row)) ?? null;
	const featuredRide = formatFeaturedRideSummary(featuredCandidate, nowIso);

	/** @type {any[]} */
	let rides = [];
	/** @type {any[]} */
	let calendarEvents = [];
	/** @type {any[]} */
	let mapPoints = [];

	if (parsedUrl.view === 'list') {
		const pageSlice = retainedActivities.slice(
			(clampedPage - 1) * effectivePageSize,
			clampedPage * effectivePageSize
		);
		rides = await hydrateSummaryRideCards(supabase, pageSlice, nearbyById, nowIso, {
			recurrenceBatchSize: safeRecurrenceBatchSize
		});
	} else if (parsedUrl.view === 'calendar') {
		calendarEvents = await loadMonthCalendarEvents(
			supabase,
			retainedActivities,
			activeMonth,
			nowIso,
			{
				recurrenceBatchSize: safeRecurrenceBatchSize,
				occurrencePageSize
			}
		);
	} else if (parsedUrl.view === 'map') {
		mapPoints = await loadMapRidePoints(supabase, retainedActivities, nowIso);
	}

	return {
		rides,
		calendarEvents,
		mapPoints,
		featuredRide,
		difficultyOptions,
		activeHostGroup,
		totalRides,
		browsableRides,
		resultsTruncated,
		totalRidesIsLowerBound,
		safetyCeiling: retentionCeiling,
		filters: {
			q: parsedUrl.q,
			difficulty: parsedUrl.difficulty,
			needsHost: parsedUrl.needsHost,
			host_group_id: parsedUrl.host_group_id,
			country: parsedUrl.country,
			state_region: parsedUrl.state_region,
			city: parsedUrl.city,
			...(parsedUrl.scope ? { scope: parsedUrl.scope } : {}),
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
