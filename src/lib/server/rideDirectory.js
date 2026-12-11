import {
	MAX_RIDE_SEARCH_TOKENS,
	matchesRideSearchTokens,
	tokenizeRideSearchQuery
} from '../rides/search.js';
import { inferRideCountry } from './proximity.js';
import { normalizeExternalEventUrl, resolveExternalRideMetadata } from './ridePayload.js';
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

export { compareIsoTimestamps, resolveEarliestFutureOccurrence };

export const RIDES_CHUNK_SIZE = 500;
export const RIDES_SAFETY_CEILING = 2000;
const RIDES_MAX_SCAN_MULTIPLIER = 2;
export const RECURRENCE_LOOKUP_BATCH_SIZE = 150;
export const RELATED_SEARCH_ID_CHUNK_SIZE = 100;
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

export function chunkArray(items, chunkSize) {
	const size = Math.max(1, Number(chunkSize) || 1);
	const list = Array.isArray(items) ? items : [];
	const chunks = [];
	for (let index = 0; index < list.length; index += size) {
		chunks.push(list.slice(index, index + size));
	}
	return chunks;
}

function sanitizeIlikeTerm(rawSearch) {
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

export { MAX_RIDE_SEARCH_TOKENS, tokenizeRideSearchQuery };

export function buildMaterializedViewSearchFilter(rawSearch) {
	const tokens = tokenizeRideSearchQuery(rawSearch);
	if (!tokens.length) return '';
	/** @param {string} token */
	const buildTokenClause = (token) => {
		const quotedLower = buildPostgrestQuotedIlikePattern(token.toLowerCase());
		const quotedRaw = buildPostgrestQuotedIlikePattern(token);
		return `search_text.ilike.${quotedLower},ride_details_json->>external_organizer_name.ilike.${quotedRaw}`;
	};
	if (tokens.length === 1) {
		return buildTokenClause(tokens[0]);
	}
	return `and(${tokens.map((token) => `or(${buildTokenClause(token)})`).join(',')})`;
}

/**
 * Build a PostgREST filter matching all tokens across `activity_events` text columns.
 * Single-token queries return a flat comma-separated OR list; multi-token queries return
 * an `and(or(...),or(...))` expression requiring every token to match at least one column.
 *
 * @param {string[]} tokens
 * @returns {string}
 */
export function buildActivityTextSearchFilter(tokens) {
	if (!Array.isArray(tokens) || tokens.length === 0) return '';
	/** @param {string} token */
	const buildTokenClause = (token) => {
		const quotedPattern = buildPostgrestQuotedIlikePattern(token);
		return [
			`title.ilike.${quotedPattern}`,
			`summary.ilike.${quotedPattern}`,
			`description.ilike.${quotedPattern}`,
			`start_location_name.ilike.${quotedPattern}`,
			`start_location_address.ilike.${quotedPattern}`
		].join(',');
	};
	if (tokens.length === 1) {
		return buildTokenClause(tokens[0]);
	}
	return `and(${tokens.map((token) => `or(${buildTokenClause(token)})`).join(',')})`;
}

/**
 * Combine an optional PostgREST scope `.or()` expression with an optional search filter
 * (either a comma-separated OR list or an `and(...)` expression) into a single `.or()` expression.
 *
 * @param {string} scopeOrFilter
 * @param {string} searchFilter
 * @returns {string}
 */
export function combinePostgrestScopeAndSearchFilter(scopeOrFilter, searchFilter) {
	if (scopeOrFilter && searchFilter) {
		const wrappedSearch = searchFilter.startsWith('and(') ? searchFilter : `or(${searchFilter})`;
		return `and(or(${scopeOrFilter}),${wrappedSearch})`;
	}
	return scopeOrFilter || searchFilter || '';
}

function parseRideListParams(searchParamsInput) {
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

	const rawScope = safeTrim(sp.get('scope')).toLowerCase();
	const scope = rawScope === 'global' ? 'global' : 'us';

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
		scope,
		limit
	};
}

/**
 * @param {any} activity
 * @param {Set<any>} recurringActivityIds
 * @param {{ nowIso?: string | null }} [options]
 */
export function normalizeRideListRow(activity, recurringActivityIds, { nowIso = null } = {}) {
	const rawRideDetails = Array.isArray(activity.ride_details)
		? (activity.ride_details[0] ?? null)
		: (activity.ride_details ?? null);
	const resolvedExternal = resolveExternalRideMetadata(activity, rawRideDetails);
	const normalizedExternalGroupUrl = normalizeExternalEventUrl(rawRideDetails?.external_group_url);
	const projected = projectRideReadFields(activity);
	const rideDetails = projected.rideDetails
		? {
				...projected.rideDetails,
				external_event_url: resolvedExternal.external_event_url,
				...(rawRideDetails && 'external_group_url' in rawRideDetails
					? { external_group_url: normalizedExternalGroupUrl }
					: {}),
				external_organizer_name: resolvedExternal.external_organizer_name
			}
		: null;
	const externalEventUrl = resolvedExternal.external_event_url;
	const externalGroupUrl = normalizedExternalGroupUrl;
	const externalOrganizerName = resolvedExternal.external_organizer_name;
	const sourceEventId = activity.source_event_id ?? null;
	const embeddedOccurrences = activity.upcoming_occurrences ?? activity.activity_occurrences;
	const hasEmbeddedOccurrences = embeddedOccurrences !== undefined;
	const earliestOccurrence = hasEmbeddedOccurrences
		? resolveEarliestFutureOccurrence(embeddedOccurrences, nowIso)
		: null;

	const seriesOccurrenceCount = Number(activity.seriesOccurrenceCount) || 0;
	const recurrenceEnabled = Boolean(
		recurringActivityIds.has(activity.id) || seriesOccurrenceCount > 1
	);

	return {
		id: activity.id,
		source_event_id: sourceEventId,
		sourceEventId,
		external_event_url: externalEventUrl,
		externalEventUrl,
		external_group_url: externalGroupUrl,
		externalGroupUrl,
		external_organizer_name: externalOrganizerName,
		externalOrganizerName,
		title: activity.title,
		slug: activity.slug,
		summary: activity.summary,
		description: activity.description,
		timezone: activity.timezone,
		hostUserId: activity.host_user_id,
		hostGroupId: activity.host_group_id,
		startLocationName: projected.startLocationName,
		startLocationAddress: activity.start_location_address,
		startLatitude: projected.startLatitude,
		startLongitude: projected.startLongitude,
		nextOccurrenceStart: hasEmbeddedOccurrences
			? (earliestOccurrence?.starts_at ?? null)
			: (activity.next_occurrence_start ?? null),
		nextOccurrenceEnd: hasEmbeddedOccurrences
			? (earliestOccurrence?.ends_at ?? null)
			: (activity.next_occurrence_end ?? null),
		recurrenceEnabled,
		...(seriesOccurrenceCount > 1 ? { seriesOccurrenceCount } : {}),
		group: activity.group ?? null,
		rideDetails,
		isNoDrop: projected.isNoDrop,
		imageUrls: projected.rideDetails?.image_urls ?? [],
		difficultyLevels: dedupeNamedEntries(
			(activity.difficulty_links ?? []).map((entry) => entry?.level).filter(Boolean)
		),
		ridingDisciplines: dedupeNamedEntries(
			(activity.discipline_links ?? []).map((entry) => entry?.discipline).filter(Boolean)
		)
	};
}

/**
 * Deduplicate difficulty/discipline tag entries by normalized name (falling back to id/slug)
 * so duplicate rows from joins or materialized views never produce duplicate keyed items.
 *
 * @param {any[] | null | undefined} entries
 * @returns {any[]}
 */
function dedupeNamedEntries(entries) {
	if (!Array.isArray(entries) || entries.length === 0) return [];
	const seen = new Set();
	/** @type {any[]} */
	const result = [];
	for (const entry of entries) {
		if (!entry) continue;
		const normalizedName = typeof entry.name === 'string' ? entry.name.trim().toLowerCase() : '';
		const key = normalizedName || String(entry.id ?? entry.slug ?? '');
		if (key) {
			if (seen.has(key)) continue;
			seen.add(key);
		}
		result.push(entry);
	}
	return result;
}

function buildSelectColumns({ filterByDifficulty = false } = {}) {
	return `
		id,
		source_event_id,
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
		group:groups(id,slug,name,city,state_region,country),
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

function queryRideDetailsSearchMatches(supabase, detailsOrFilter, nowIso) {
	return supabase
		.from('ride_details')
		.select('activity_event_id,activity_events!inner(id,activity_occurrences!inner(id))')
		.or(detailsOrFilter)
		.eq('activity_events.activity_type', 'ride')
		.eq('activity_events.status', 'published')
		.eq('activity_events.activity_occurrences.status', 'scheduled')
		.gte('activity_events.activity_occurrences.starts_at', nowIso)
		.limit(MAX_RELATED_SEARCH_IDS);
}

async function resolveSearchRelatedFilters(supabase, search, nowIso) {
	const tokens = Array.isArray(search) ? search : tokenizeRideSearchQuery(search);
	if (!tokens.length) {
		return {
			matchingGroupIds: [],
			relatedActivityIds: []
		};
	}

	const groupsQuery =
		tokens.length === 1
			? supabase
					.from('groups')
					.select('id')
					.ilike('name', `%${sanitizeIlikeTerm(tokens[0])}%`)
					.limit(MAX_RELATED_SEARCH_IDS)
			: supabase
					.from('groups')
					.select('id')
					.or(
						tokens.map((token) => `name.ilike.${buildPostgrestQuotedIlikePattern(token)}`).join(',')
					)
					.limit(MAX_RELATED_SEARCH_IDS);

	const detailsOrFilter = tokens
		.flatMap((token) => {
			const quotedPattern = buildPostgrestQuotedIlikePattern(token);
			return [
				`pace_notes.ilike.${quotedPattern}`,
				`external_organizer_name.ilike.${quotedPattern}`
			];
		})
		.join(',');

	const [groupsRes, levelsRes, disciplinesRes, detailsRes] = await Promise.all([
		groupsQuery,
		supabase.from('ride_difficulty_levels').select('id,name'),
		supabase.from('riding_disciplines').select('id,name'),
		queryRideDetailsSearchMatches(supabase, detailsOrFilter, nowIso)
	]);

	const matchingGroupIds = Array.from(
		new Set((groupsRes?.data ?? []).map((row) => row?.id).filter(Boolean))
	).slice(0, MAX_RELATED_SEARCH_IDS);

	const lowerTokens = tokens.map((token) => token.toLowerCase());

	const matchingDifficultyIds = (levelsRes?.data ?? [])
		.filter((row) => {
			const name = safeTrim(row?.name).toLowerCase();
			return Boolean(name) && lowerTokens.some((token) => name.includes(token));
		})
		.map((row) => row.id)
		.filter((id) => id !== null && id !== undefined);

	const matchingDisciplineIds = (disciplinesRes?.data ?? [])
		.filter((row) => {
			const name = safeTrim(row?.name).toLowerCase();
			return Boolean(name) && lowerTokens.some((token) => name.includes(token));
		})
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

function normalizeMaterializedRideRow(row) {
	const rawRideDetails = row?.ride_details_json ?? null;
	const resolvedExternal = resolveExternalRideMetadata(row, rawRideDetails);
	const externalGroupUrl = normalizeExternalEventUrl(rawRideDetails?.external_group_url);
	const rideDetails = rawRideDetails
		? {
				...rawRideDetails,
				external_event_url: resolvedExternal.external_event_url,
				...('external_group_url' in rawRideDetails ? { external_group_url: externalGroupUrl } : {}),
				external_organizer_name: resolvedExternal.external_organizer_name
			}
		: null;
	return {
		id: row.id,
		external_event_url: resolvedExternal.external_event_url,
		externalEventUrl: resolvedExternal.external_event_url,
		external_group_url: externalGroupUrl,
		externalGroupUrl,
		external_organizer_name: resolvedExternal.external_organizer_name,
		externalOrganizerName: resolvedExternal.external_organizer_name,
		title: row.title,
		slug: row.slug,
		summary: row.summary,
		description: row.description,
		timezone: row.timezone,
		hostUserId: row.host_user_id,
		hostGroupId: row.host_group_id,
		startLocationName: row.start_location_name,
		startLocationAddress: row.start_location_address,
		startLatitude: row.start_latitude,
		startLongitude: row.start_longitude,
		nextOccurrenceStart: row.next_occurrence_start ?? null,
		nextOccurrenceEnd: row.next_occurrence_end ?? null,
		recurrenceEnabled: Boolean(row.recurrence_enabled),
		group: row.group_json ?? null,
		rideDetails,
		imageUrls: rideDetails?.image_urls ?? [],
		difficultyLevels: dedupeNamedEntries(
			Array.isArray(row.difficulty_levels_json) ? row.difficulty_levels_json : []
		),
		ridingDisciplines: dedupeNamedEntries(
			Array.isArray(row.riding_disciplines_json) ? row.riding_disciplines_json : []
		)
	};
}

async function queryRideDirectoryMaterializedView(
	supabase,
	params,
	{ nowIso, effectiveCeiling, retentionCeiling, safetyCeiling, chunkSize, maxScanCeiling }
) {
	try {
		const restrictToUsScope = params.scope !== 'global';
		const safeChunkSize = Math.min(Math.max(1, chunkSize || RIDES_CHUNK_SIZE), retentionCeiling);
		const searchOrFilter = buildMaterializedViewSearchFilter(params.search);

		/**
		 * @param {number} from
		 * @param {number} to
		 * @param {boolean} includeCount
		 */
		function buildMvChunkQuery(from, to, includeCount) {
			let query = supabase
				.from('ride_directory_upcoming_mv')
				.select(
					'id,title,slug,summary,description,timezone,host_user_id,host_group_id,start_location_name,start_location_address,start_latitude,start_longitude,next_occurrence_start,next_occurrence_end,recurrence_enabled,group_json,ride_details_json,difficulty_levels_json,riding_disciplines_json',
					includeCount ? { count: 'exact' } : undefined
				)
				.gte('next_occurrence_start', nowIso);

			if (params.hostGroupId) {
				query = query.eq('host_group_id', params.hostGroupId);
			}
			if (params.needsHost) {
				query = query.is('host_user_id', null).is('host_group_id', null);
			}
			if (params.difficulty) {
				query = query.contains('difficulty_keys', [params.difficulty.toLowerCase()]);
			}
			const combinedOrFilter = combinePostgrestScopeAndSearchFilter(
				restrictToUsScope ? US_TIMEZONE_POSTGREST_OR : '',
				searchOrFilter
			);
			if (combinedOrFilter) {
				query = query.or(combinedOrFilter);
			}

			return query
				.order('next_occurrence_start', { ascending: true })
				.order('id', { ascending: true })
				.range(from, to);
		}

		/** @type {any[]} */
		const rows = [];
		const seenIds = new Set();
		/** @type {Map<string, { index: number; row: any; collapsedIds: string[] }>} */
		const seriesByKey = new Map();
		let from = 0;
		let exactTotal = null;
		let droppedInChunks = 0;
		let exhaustedSource = false;

		while (rows.length < retentionCeiling && from < maxScanCeiling) {
			const remainingRetention = retentionCeiling - rows.length;
			const remainingScan = maxScanCeiling - from;
			const desiredWindow = droppedInChunks > 0 ? safeChunkSize : remainingRetention;
			const windowSize = Math.min(
				safeChunkSize,
				remainingScan,
				Math.max(remainingRetention, desiredWindow)
			);
			const includeCount = exactTotal === null;
			const { data, error, count } = await buildMvChunkQuery(
				from,
				from + windowSize - 1,
				includeCount
			);

			if (error || !Array.isArray(data)) {
				return null;
			}
			if (includeCount && Number.isFinite(count)) {
				exactTotal = count;
			}
			if (!data.length) {
				exhaustedSource = true;
				break;
			}

			for (const rawRow of data) {
				if (!rawRow?.id || seenIds.has(rawRow.id)) {
					droppedInChunks += 1;
					continue;
				}
				seenIds.add(rawRow.id);

				const normalized = normalizeMaterializedRideRow(rawRow);
				if (isCommercialRideTour(normalized) || isNonCyclingRideEvent(normalized)) {
					droppedInChunks += 1;
					continue;
				}
				if (restrictToUsScope) {
					if (!isUsRideTimezone(normalized.timezone)) {
						droppedInChunks += 1;
						continue;
					}
					const rideCountry = inferRideCountry(normalized);
					if (rideCountry && rideCountry !== 'US') {
						droppedInChunks += 1;
						continue;
					}
				}

				const seriesKey = buildRideSeriesKey(normalized);
				if (seriesKey && seriesByKey.has(seriesKey)) {
					const existingRef = /** @type {{ index: number; row: any; collapsedIds: string[] }} */ (
						seriesByKey.get(seriesKey)
					);
					if (!existingRef.collapsedIds.includes(normalized.id)) {
						existingRef.collapsedIds.push(normalized.id);
					}
					const isEarlier =
						Boolean(normalized.nextOccurrenceStart) &&
						(!existingRef.row.nextOccurrenceStart ||
							compareIsoTimestamps(
								normalized.nextOccurrenceStart,
								existingRef.row.nextOccurrenceStart
							) < 0);
					const base = isEarlier ? normalized : existingRef.row;
					const updated = {
						...base,
						recurrenceEnabled: true,
						seriesOccurrenceCount: existingRef.collapsedIds.length
					};
					rows[existingRef.index] = updated;
					existingRef.row = updated;
					droppedInChunks += 1;
					continue;
				}

				const index = rows.length;
				rows.push(normalized);
				if (seriesKey) {
					seriesByKey.set(seriesKey, { index, row: normalized, collapsedIds: [normalized.id] });
				}
			}

			from += data.length;
			if (Number.isFinite(exactTotal) && from >= exactTotal) {
				exhaustedSource = true;
				break;
			}
			if (data.length < windowSize) {
				exhaustedSource = true;
				break;
			}
		}

		const retainedRows = rows.length > retentionCeiling ? rows.slice(0, retentionCeiling) : rows;
		const slicedRows = retainedRows.slice(0, effectiveCeiling);
		const total = exhaustedSource
			? retainedRows.length
			: Number.isFinite(exactTotal)
				? Math.max(retainedRows.length, exactTotal - droppedInChunks)
				: retainedRows.length;

		return {
			data: slicedRows,
			count: total,
			meta: {
				total,
				count: total,
				returned: slicedRows.length,
				limit: effectiveCeiling,
				safetyCeiling,
				truncated: total > slicedRows.length
			}
		};
	} catch {
		return null;
	}
}

/**
 * @param {any} supabase
 * @param {any} searchParamsInput
 * @param {{
 *   nowIso?: string;
 *   chunkSize?: number;
 *   safetyCeiling?: number;
 *   scanCeiling?: number;
 *   recurrenceBatchSize?: number;
 *   useMaterializedView?: boolean;
 * }} [options]
 */
export async function queryPublishedUpcomingRides(
	supabase,
	searchParamsInput,
	{
		nowIso = new Date().toISOString(),
		chunkSize = RIDES_CHUNK_SIZE,
		safetyCeiling = RIDES_SAFETY_CEILING,
		scanCeiling,
		recurrenceBatchSize = RECURRENCE_LOOKUP_BATCH_SIZE,
		useMaterializedView = false
	} = {}
) {
	const params = parseRideListParams(searchParamsInput);
	const retentionCeiling = Math.max(1, safetyCeiling);
	const effectiveCeiling = Math.min(Math.max(1, params.limit), retentionCeiling);
	// Bound total PostgREST source rows scanned when JS-level tour/country filters reject candidates,
	// while still allowing filtered scans to backfill up to a hard 2x scan cap.
	const maxScanCeiling = Math.max(
		retentionCeiling,
		typeof scanCeiling === 'number' && Number.isFinite(scanCeiling) && scanCeiling > 0
			? Math.floor(scanCeiling)
			: retentionCeiling * RIDES_MAX_SCAN_MULTIPLIER
	);
	const safeChunkSize = Math.min(Math.max(1, chunkSize), retentionCeiling);

	if (params.hostGroupId && params.needsHost) {
		return emptyResult(effectiveCeiling);
	}

	if (useMaterializedView) {
		const materializedResult = await queryRideDirectoryMaterializedView(supabase, params, {
			nowIso,
			effectiveCeiling,
			retentionCeiling,
			safetyCeiling,
			chunkSize: safeChunkSize,
			maxScanCeiling
		});
		if (materializedResult) {
			return materializedResult;
		}
	}

	let difficultyLevelIds = null;
	if (params.difficulty) {
		difficultyLevelIds = await resolveDifficultyLevelIds(supabase, params.difficulty);
		if (!difficultyLevelIds.length) {
			return emptyResult(effectiveCeiling);
		}
	}

	const searchTokens = tokenizeRideSearchQuery(params.search);
	let textSearchOrFilter = '';
	/** @type {string[]} */
	let matchingGroupIds = [];
	/** @type {string[]} */
	let relatedActivityIds = [];
	if (searchTokens.length) {
		const related = await resolveSearchRelatedFilters(supabase, searchTokens, nowIso);
		matchingGroupIds = params.needsHost
			? []
			: params.hostGroupId
				? related.matchingGroupIds.filter((id) => id === params.hostGroupId)
				: related.matchingGroupIds;
		relatedActivityIds = related.relatedActivityIds;
		textSearchOrFilter = buildActivityTextSearchFilter(searchTokens);
	}
	const hasRelatedSearchIds = matchingGroupIds.length > 0 || relatedActivityIds.length > 0;

	const selectColumns = buildSelectColumns({
		filterByDifficulty: Boolean(difficultyLevelIds?.length)
	});

	const restrictToUsScope = params.scope !== 'global';

	/**
	 * @param {{
	 *   includeCount?: boolean;
	 *   searchOrFilter?: string;
	 *   hostGroupIdIn?: string[] | null;
	 *   idIn?: string[] | null;
	 * }} [queryOptions]
	 */
	function buildBaseActivityQuery({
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

		if (params.hostGroupId) {
			query = query.eq('host_group_id', params.hostGroupId);
		}
		if (params.needsHost) {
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
			.limit(1, { referencedTable: 'upcoming_occurrences' })
			.order('next_occurrence_start', { ascending: true, nullsFirst: true })
			.order('id', { ascending: true });
	}

	const activities = [];
	const seenIds = new Set();
	/** @type {Map<string, { index: number; activity: any; collapsedIds: string[] }>} */
	const seriesByKey = new Map();
	let exactTotal = null;
	let droppedInChunks = 0;
	let exhaustedSource = false;

	/**
	 * @param {any[]} batch
	 */
	function ingestActivityBatch(batch) {
		for (const row of batch) {
			if (!row?.id || seenIds.has(row.id)) {
				droppedInChunks += 1;
				continue;
			}
			const earliest = resolveEarliestFutureOccurrence(
				row.upcoming_occurrences ?? row.activity_occurrences,
				nowIso
			);
			if (!earliest) {
				droppedInChunks += 1;
				continue;
			}
			seenIds.add(row.id);

			const candidateRow = {
				...row,
				upcoming_occurrences: [earliest]
			};

			if (searchTokens.length > 1 && !matchesRideSearchTokens(candidateRow, searchTokens)) {
				droppedInChunks += 1;
				continue;
			}

			const timedCandidate = {
				...candidateRow,
				next_occurrence_start: earliest.starts_at,
				next_occurrence_end: earliest.ends_at ?? row.next_occurrence_end ?? null
			};
			if (isCommercialRideTour(timedCandidate) || isNonCyclingRideEvent(timedCandidate)) {
				droppedInChunks += 1;
				continue;
			}
			if (restrictToUsScope) {
				if (!isUsRideTimezone(candidateRow.timezone)) {
					droppedInChunks += 1;
					continue;
				}
				const rideCountry = inferRideCountry(candidateRow);
				if (rideCountry && rideCountry !== 'US') {
					droppedInChunks += 1;
					continue;
				}
			}

			const seriesKey = buildRideSeriesKey(candidateRow);
			if (seriesKey && seriesByKey.has(seriesKey)) {
				const existingRef =
					/** @type {{ index: number; activity: any; collapsedIds: string[] }} */ (
						seriesByKey.get(seriesKey)
					);
				if (!existingRef.collapsedIds.includes(candidateRow.id)) {
					existingRef.collapsedIds.push(candidateRow.id);
				}
				const existingStart = existingRef.activity.upcoming_occurrences?.[0]?.starts_at ?? null;
				const candidateStart = candidateRow.upcoming_occurrences?.[0]?.starts_at ?? null;
				const isEarlier =
					Boolean(candidateStart) &&
					(!existingStart || compareIsoTimestamps(candidateStart, existingStart) < 0);
				const base = isEarlier ? candidateRow : existingRef.activity;
				const updated = {
					...base,
					collapsedEventIds: existingRef.collapsedIds.slice(),
					seriesOccurrenceCount: existingRef.collapsedIds.length
				};
				activities[existingRef.index] = updated;
				existingRef.activity = updated;
				droppedInChunks += 1;
				continue;
			}

			const indexedCandidate = {
				...candidateRow,
				collapsedEventIds: [candidateRow.id],
				seriesOccurrenceCount: 1
			};
			const index = activities.length;
			activities.push(indexedCandidate);
			if (seriesKey) {
				seriesByKey.set(seriesKey, {
					index,
					activity: indexedCandidate,
					collapsedIds: [candidateRow.id]
				});
			}
		}
	}

	if (!hasRelatedSearchIds) {
		let from = 0;

		while (activities.length < retentionCeiling && from < maxScanCeiling) {
			const remainingRetention = retentionCeiling - activities.length;
			const remainingScan = maxScanCeiling - from;
			const desiredWindow = droppedInChunks > 0 ? safeChunkSize : remainingRetention;
			const windowSize = Math.min(
				safeChunkSize,
				remainingScan,
				Math.max(remainingRetention, desiredWindow)
			);
			const includeCount = exactTotal === null;
			const { data, error, count } = await buildBaseActivityQuery({
				includeCount,
				searchOrFilter: textSearchOrFilter
			}).range(from, from + windowSize - 1);
			if (error) throw error;
			if (includeCount && Number.isFinite(count)) {
				exactTotal = count;
			}
			const batch = Array.isArray(data) ? data : [];
			if (!batch.length) {
				exhaustedSource = true;
				break;
			}

			ingestActivityBatch(batch);

			from += batch.length;
			if (Number.isFinite(exactTotal) && from >= exactTotal) {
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

		let textFrom = 0;
		let textExhausted = false;
		while (textFrom < maxScanCeiling) {
			const windowSize = Math.min(safeChunkSize, maxScanCeiling - textFrom);
			const { data, error } = await buildBaseActivityQuery({
				searchOrFilter: textSearchOrFilter
			}).range(textFrom, textFrom + windowSize - 1);
			if (error) throw error;
			const batch = Array.isArray(data) ? data : [];
			if (!batch.length) {
				textExhausted = true;
				break;
			}
			ingestActivityBatch(batch);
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
				const { data, error } = await buildBaseActivityQuery({
					hostGroupIdIn: groupChunk
				}).range(groupFrom, groupFrom + windowSize - 1);
				if (error) throw error;
				const batch = Array.isArray(data) ? data : [];
				if (!batch.length) {
					groupChunkExhausted = true;
					break;
				}
				ingestActivityBatch(batch);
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
			const { data, error } = await buildBaseActivityQuery({
				idIn: idChunk
			}).range(0, idChunk.length - 1);
			if (error) throw error;
			const batch = Array.isArray(data) ? data : [];
			if (batch.length) {
				ingestActivityBatch(batch);
			}
		}

		exhaustedSource = allSubScansExhausted;
	}

	const eligibleCount = activities.length;
	const overflowedRetention = eligibleCount > retentionCeiling;

	activities.sort((left, right) => {
		const leftStart = left.upcoming_occurrences?.[0]?.starts_at ?? null;
		const rightStart = right.upcoming_occurrences?.[0]?.starts_at ?? null;
		return (
			compareIsoTimestamps(leftStart, rightStart) ||
			safeTrim(left.id).localeCompare(safeTrim(right.id))
		);
	});
	const retainedActivities = overflowedRetention
		? activities.slice(0, retentionCeiling)
		: activities;
	const slicedActivities = retainedActivities.slice(0, effectiveCeiling);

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
	const total = exhaustedSource
		? eligibleCount
		: Number.isFinite(exactTotal)
			? Math.max(eligibleCount, exactTotal - droppedInChunks)
			: eligibleCount;
	const truncated = !exhaustedSource || overflowedRetention || total > rows.length;

	return {
		data: rows,
		count: total,
		meta: {
			total,
			count: total,
			returned: rows.length,
			limit: effectiveCeiling,
			safetyCeiling,
			truncated
		}
	};
}

export { buildSelectColumns, resolveDifficultyLevelIds, resolveSearchRelatedFilters };
export { queryRideDirectoryPage } from './rideDirectoryPage.js';
