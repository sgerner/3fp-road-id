import { supabase } from '#lib/supabaseClient';
import {
	buildFacetHybridOrClause,
	computeHybridFacetCounts,
	partitionGroupTypeSelections,
	resolveEffectiveGroupTypeNames
} from '#lib/groups/taxonomyClassifier';
import { sanitizeGroupMediaFields } from '#lib/media/storageUrls.js';
import { searchGeocode } from '#lib/server/geocoding';
import {
	applyGroupSearchFilter,
	isPostalCodeQuery,
	resolvePostalGeocodeBounds
} from '#lib/server/groupSearch';
import { fetchNearbyGroups, resolveGroupsDirectoryScope } from '#lib/server/proximity';
import {
	AU_STATES,
	CA_PROVINCES,
	US_STATES,
	expandRegionCandidates,
	normalizeCountryCode,
	normalizeRegionCode
} from '#lib/server/visitorLocation';
import { mapGroupPointWithBadge, parseGroupsUrlState } from '#lib/url/directoryUrlState';

const SEARCH_COLUMN_LIST =
	'id, slug, name, tagline, description, membership_info, service_area_description, skill_levels_description, city, state_region, country, logo_url, cover_photo_url, latitude, longitude';
const MAP_BASE_COLUMN_LIST =
	'id, slug, name, tagline, description, skill_levels_description, latitude, longitude, city, state_region, country';
const MAP_EMBEDDED_TYPES_COLUMN_LIST = `${MAP_BASE_COLUMN_LIST}, group_x_group_types(group_type_id)`;
const STATS_GROUP_COLUMN_LIST =
	'id, name, tagline, description, membership_info, service_area_description, skill_levels_description, city, state_region, country, zip_code, specific_meeting_point_address';
const DIRECTORY_STATS_CACHE_TTL_MS = 5 * 60_000;
const DIRECTORY_STATS_MAX_STALE_MS = 24 * 60 * 60_000;

/**
 * @typedef {Record<'group_types' | 'riding_disciplines' | 'audience_focuses' | 'skill_levels', Record<number, number>>} DirectoryFacetCounts
 */

const EMPTY_FACET_COUNTS = /** @type {DirectoryFacetCounts} */ ({
	group_types: {},
	riding_disciplines: {},
	audience_focuses: {},
	skill_levels: {}
});

/**
 * @param {unknown} rawCountry
 * @param {unknown} rawStateRegion
 * @returns {string}
 */
function buildNormalizedRegionKey(rawCountry, rawStateRegion) {
	const region = typeof rawStateRegion === 'string' ? rawStateRegion.trim() : '';
	if (!region) return '';
	const normalizedCountry = normalizeCountryCode(rawCountry);
	const normalizedRegion = normalizeRegionCode(normalizedCountry || rawCountry, region);
	if (!normalizedRegion) return '';
	return `${normalizedCountry || 'OTHER'}::${normalizedRegion}`;
}

/**
 * @param {string} table
 * @param {string} columns
 * @param {string[]} orderColumns
 */
async function fetchAllTableRowsPaged(table, columns, orderColumns = ['id']) {
	const pageSize = 1000;
	let from = 0;
	/** @type {any[]} */
	const rows = [];

	while (true) {
		let query = supabase.from(table).select(columns);
		for (const col of orderColumns) {
			query = query.order(col);
		}
		const { data, error } = await query.range(from, from + pageSize - 1);
		if (error) throw error;
		const chunk = data || [];
		rows.push(...chunk);
		if (chunk.length < pageSize) break;
		from += pageSize;
	}

	return rows;
}

function fetchFacets() {
	return Promise.all([
		supabase.from('skill_levels').select('id, name').order('name'),
		supabase.from('group_types').select('id, name').neq('name', 'Bike Shop').order('name'),
		supabase.from('audience_focuses').select('id, name').order('name'),
		supabase.from('riding_disciplines').select('id, name').order('name')
	]);
}

/**
 * @typedef {{
 *   directoryTotalGroups: number;
 *   regionCount: number;
 *   facetCounts: DirectoryFacetCounts;
 * }} DirectoryStats
 */

/** @type {{ fetchedAt: number, stats: DirectoryStats } | null} */
let directoryStatsCacheEntry = null;
/** @type {Promise<DirectoryStats> | null} */
let directoryStatsRefresh = null;

async function fetchUncachedDirectoryStats() {
	const pageSize = 1000;
	let from = 0;
	/** @type {number | null} */
	let total = null;
	/** @type {Set<string>} */
	const regions = new Set();
	/** @type {any[]} */
	const allGroups = [];

	const facetsAndJoinsPromise = Promise.all([
		fetchFacets(),
		fetchAllTableRowsPaged('group_x_group_types', 'group_id, group_type_id', [
			'group_id',
			'group_type_id'
		]),
		fetchAllTableRowsPaged('group_x_riding_disciplines', 'group_id, riding_discipline_id', [
			'group_id',
			'riding_discipline_id'
		]),
		fetchAllTableRowsPaged('group_x_audience_focuses', 'group_id, audience_focus_id', [
			'group_id',
			'audience_focus_id'
		]),
		fetchAllTableRowsPaged('group_x_skill_levels', 'group_id, skill_level_id', [
			'group_id',
			'skill_level_id'
		])
	]);

	while (true) {
		const includeCount = total === null;
		const { data, error, count } = await supabase
			.from('groups')
			.select(STATS_GROUP_COLUMN_LIST, includeCount ? { count: 'exact' } : undefined)
			.order('id')
			.range(from, from + pageSize - 1);

		if (error) {
			throw error;
		}

		if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
			total = count;
		}

		const chunk = data || [];
		for (const row of chunk) {
			allGroups.push(row);
			const regionKey = buildNormalizedRegionKey(row?.country, row?.state_region);
			if (regionKey) regions.add(regionKey);
		}

		if (chunk.length < pageSize) break;
		from += pageSize;
		if (total !== null && allGroups.length >= total) break;
	}

	const [[levelsRes, typesRes, afRes, rdRes], gxTypes, gxDisciplines, gxAudiences, gxSkills] =
		await facetsAndJoinsPromise;

	const facetCounts = computeHybridFacetCounts({
		groups: allGroups,
		facets: {
			group_types: typesRes.data || [],
			riding_disciplines: rdRes.data || [],
			audience_focuses: afRes.data || [],
			skill_levels: levelsRes.data || []
		},
		explicitLinks: {
			group_types: gxTypes,
			riding_disciplines: gxDisciplines,
			audience_focuses: gxAudiences,
			skill_levels: gxSkills
		}
	});

	return {
		directoryTotalGroups: total !== null ? total : allGroups.length,
		regionCount: regions.size,
		facetCounts
	};
}

function refreshDirectoryStats() {
	directoryStatsRefresh ??= fetchUncachedDirectoryStats()
		.then((stats) => {
			directoryStatsCacheEntry = { fetchedAt: Date.now(), stats };
			return stats;
		})
		.finally(() => {
			directoryStatsRefresh = null;
		});
	return directoryStatsRefresh;
}

// Public counts that are slow to compute: serve the last value while a newer one loads.
function getDirectoryStats() {
	const entry = directoryStatsCacheEntry;
	const age = entry ? Date.now() - entry.fetchedAt : Infinity;
	if (entry && age < DIRECTORY_STATS_CACHE_TTL_MS) return Promise.resolve(entry.stats);

	const refresh = refreshDirectoryStats();
	if (entry && age < DIRECTORY_STATS_MAX_STALE_MS) {
		refresh.catch(() => {});
		return Promise.resolve(entry.stats);
	}

	return refresh.catch(() => ({
		directoryTotalGroups: 0,
		regionCount: 0,
		facetCounts: EMPTY_FACET_COUNTS
	}));
}

function buildStateFilterClauses(country, stateRegion) {
	const trimmed = (stateRegion || '').trim();
	if (!trimmed) return [];

	const normalizedCode = normalizeRegionCode(country, trimmed);
	const isKnownSubdivision = Boolean(
		((!country || country === 'US') && US_STATES[normalizedCode]) ||
		((!country || country === 'CA') && CA_PROVINCES[normalizedCode]) ||
		((!country || country === 'AU') && AU_STATES[normalizedCode])
	);

	if (isKnownSubdivision) {
		// Exact case-insensitive matching for known codes and full names prevents
		// 2-letter codes like 'IA' from matching 'California' or 'VA' from matching 'West Virginia'.
		return expandRegionCandidates(country, trimmed).map(
			(candidate) => `state_region.ilike.${candidate}`
		);
	}

	return [`state_region.ilike.%${trimmed}%`];
}

/**
 * Strips temporary PostgREST `!inner` join payloads from list group rows.
 *
 * @param {any[]} rows
 */
function stripEmbeddedTypeJoins(rows) {
	return (rows || []).map((row) => {
		if (!row || typeof row !== 'object' || !('group_x_group_types' in row)) return row;
		const copy = { ...row };
		delete copy.group_x_group_types;
		return copy;
	});
}

export const load = async ({ url, fetch, locals, setHeaders }) => {
	const parsedUrlState = parseGroupsUrlState(url.searchParams);
	const {
		q,
		page,
		view,
		skill_level_ids,
		audience_focus_ids,
		riding_discipline_ids,
		group_type_ids
	} = parsedUrlState;
	const limit = Math.max(1, parseInt(url.searchParams.get('limit') || '24', 10) || 24);

	const visitorLocation = locals?.visitorLocation ?? null;
	const scope = resolveGroupsDirectoryScope({ url, visitorLocation });
	const { country, state_region, sort, proximityActive, proximityLabel, proximitySource } = scope;

	if (scope.shouldSetPrivateNoStore) {
		setHeaders({
			'cache-control': 'private, no-store'
		});
	}

	const hasActiveFilters = Boolean(
		q ||
		country ||
		state_region ||
		skill_level_ids.length ||
		group_type_ids.length ||
		audience_focus_ids.length ||
		riding_discipline_ids.length
	);

	/** @type {any} */
	const commonContext = {
		q,
		country,
		state_region,
		sort,
		view,
		skill_level_ids,
		group_type_ids,
		audience_focus_ids,
		riding_discipline_ids,
		page,
		limit
	};

	const facetResults = await fetchFacets();
	const [levelsRes, typesAllRes, afRes, rdRes] = facetResults;
	const allSkillLevels = levelsRes.data || [];
	const allGroupTypes = typesAllRes.data || [];
	const allAudienceFocuses = afRes.data || [];
	const allRidingDisciplines = rdRes.data || [];

	const { socialTypeIds, sparseTypeOptions } = partitionGroupTypeSelections(
		group_type_ids,
		allGroupTypes
	);
	const useInnerGroupTypesJoin = socialTypeIds.length > 0;
	const innerJoinTypeIds = useInnerGroupTypesJoin ? group_type_ids : [];

	const selectedSkillOptions = allSkillLevels.filter((row) => skill_level_ids.includes(row.id));
	const selectedAudienceOptions = allAudienceFocuses.filter((row) =>
		audience_focus_ids.includes(row.id)
	);
	const selectedDisciplineOptions = allRidingDisciplines.filter((row) =>
		riding_discipline_ids.includes(row.id)
	);

	/** @type {Array<{ facet: 'group_types' | 'skill_levels' | 'audience_focuses' | 'riding_disciplines', table: string, column: string, values: number[], options: any[] }>} */
	const sparseFacetRequests = [];
	if (!useInnerGroupTypesJoin && sparseTypeOptions.length > 0) {
		sparseFacetRequests.push({
			facet: 'group_types',
			table: 'group_x_group_types',
			column: 'group_type_id',
			values: sparseTypeOptions.map((opt) => opt.id),
			options: sparseTypeOptions
		});
	}
	if (skill_level_ids.length > 0) {
		sparseFacetRequests.push({
			facet: 'skill_levels',
			table: 'group_x_skill_levels',
			column: 'skill_level_id',
			values: skill_level_ids,
			options:
				selectedSkillOptions.length > 0
					? selectedSkillOptions
					: skill_level_ids.map((id) => ({ id, name: '' }))
		});
	}
	if (audience_focus_ids.length > 0) {
		sparseFacetRequests.push({
			facet: 'audience_focuses',
			table: 'group_x_audience_focuses',
			column: 'audience_focus_id',
			values: audience_focus_ids,
			options:
				selectedAudienceOptions.length > 0
					? selectedAudienceOptions
					: audience_focus_ids.map((id) => ({ id, name: '' }))
		});
	}
	if (riding_discipline_ids.length > 0) {
		sparseFacetRequests.push({
			facet: 'riding_disciplines',
			table: 'group_x_riding_disciplines',
			column: 'riding_discipline_id',
			values: riding_discipline_ids,
			options:
				selectedDisciplineOptions.length > 0
					? selectedDisciplineOptions
					: riding_discipline_ids.map((id) => ({ id, name: '' }))
		});
	}

	/** @type {string[]} */
	const hybridOrClauses = [];
	let impossibleFacetSelection = false;

	if (sparseFacetRequests.length > 0) {
		const explicitJoinResults = await Promise.all(
			sparseFacetRequests.map(async (req) => {
				const { data, error } = await /** @type {any} */ (supabase)
					.from(req.table)
					.select('group_id')
					.in(req.column, req.values)
					.limit(250);
				const ids = error ? [] : Array.from(new Set((data || []).map((row) => row.group_id)));
				return { req, ids };
			})
		);

		for (const { req, ids } of explicitJoinResults) {
			const orClause = buildFacetHybridOrClause(req.facet, req.options, ids);
			if (!orClause) {
				impossibleFacetSelection = true;
			} else {
				hybridOrClauses.push(orClause);
			}
		}
	}

	if (impossibleFacetSelection) {
		const directoryStats = await getDirectoryStats();
		return {
			groups: [],
			mapPoints: [],
			totalGroups: 0,
			directoryTotalGroups: directoryStats.directoryTotalGroups,
			regionCount: directoryStats.regionCount,
			facet_counts: directoryStats.facetCounts,
			error: null,
			filters: {
				...commonContext,
				page: 1
			},
			proximityActive,
			proximityLabel,
			proximitySource,
			skill_levels: allSkillLevels,
			group_types: allGroupTypes,
			audience_focuses: allAudienceFocuses,
			riding_disciplines: allRidingDisciplines,
			group_types_map: {}
		};
	}

	/**
	 * @param {any} qBuilder
	 * @param {{ includeSearch?: boolean, postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	function applyCommonFilters(qBuilder, { includeSearch = true, postalBounds = null } = {}) {
		let query = qBuilder;
		if (includeSearch && q) {
			query = applyGroupSearchFilter(query, { q, country, postalBounds });
		}
		if (country) query = query.eq('country', country);
		if (state_region) {
			const clauses = buildStateFilterClauses(country, state_region);
			if (clauses.length) {
				query = query.or(clauses.join(','));
			}
		}
		if (useInnerGroupTypesJoin && innerJoinTypeIds.length > 0) {
			query =
				innerJoinTypeIds.length === 1
					? query.eq('group_x_group_types.group_type_id', innerJoinTypeIds[0])
					: query.in('group_x_group_types.group_type_id', innerJoinTypeIds);
		}
		for (const clause of hybridOrClauses) {
			query = query.or(clause);
		}
		return query;
	}

	/**
	 * @param {any} groups
	 * @param {any} allTypes
	 */
	async function fetchGroupTypesMap(groups, allTypes) {
		if (!groups.length) return {};
		const ids = groups.map((g) => g.id);
		const { data: gxRes } = await supabase
			.from('group_x_group_types')
			.select('group_id, group_type_id')
			.in('group_id', ids);
		const typeNameById = Object.fromEntries((allTypes || []).map((t) => [t.id, t.name]));
		/** @type {Record<string, string[]>} */
		const explicitMap = {};
		for (const row of gxRes || []) {
			const arr = explicitMap[row.group_id] || (explicitMap[row.group_id] = []);
			const nm = typeNameById[row.group_type_id];
			if (nm) arr.push(nm);
		}

		/** @type {Record<string, string[]>} */
		const resolvedMap = {};
		for (const group of groups) {
			const explicitNames = explicitMap[group.id] || [];
			const effectiveNames = resolveEffectiveGroupTypeNames(group, explicitNames, allTypes);
			if (effectiveNames.length > 0) {
				resolvedMap[group.id] = effectiveNames;
			}
		}
		return resolvedMap;
	}

	const listSelectColumns = useInnerGroupTypesJoin
		? `${SEARCH_COLUMN_LIST}, group_x_group_types!inner(group_type_id)`
		: SEARCH_COLUMN_LIST;

	/**
	 * @param {any} result
	 */
	function isRangeNotSatisfiableError(result) {
		return Boolean(result?.status === 416 || result?.error?.code === 'PGRST103');
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null, pageNumber?: number }} [options]
	 */
	async function buildListQuery({ postalBounds = null, pageNumber = page } = {}) {
		const safePage = Math.max(1, pageNumber);
		const query = supabase
			.from('groups')
			.select(listSelectColumns, { count: 'exact' })
			.order('name')
			.range((safePage - 1) * limit, safePage * limit - 1);
		const res = await applyCommonFilters(query, { includeSearch: true, postalBounds });
		return {
			...res,
			data: stripEmbeddedTypeJoins(res.data || [])
		};
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	function buildFilteredCountQuery({ postalBounds = null } = {}) {
		const countSelectColumns = useInnerGroupTypesJoin
			? 'id, group_x_group_types!inner(group_type_id)'
			: 'id';
		const query = supabase
			.from('groups')
			.select(countSelectColumns, { count: 'exact', head: true });
		return applyCommonFilters(query, { includeSearch: true, postalBounds });
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	async function fetchNameOrderedPage({ postalBounds = null } = {}) {
		const initialRes = await buildListQuery({ postalBounds, pageNumber: page });
		if (!isRangeNotSatisfiableError(initialRes)) {
			const totalCount =
				typeof initialRes.count === 'number' && Number.isFinite(initialRes.count)
					? Math.max(0, initialRes.count)
					: (initialRes.data || []).length;
			const totalPages = Math.max(1, Math.ceil(totalCount / limit));
			const clampedPage = Math.min(Math.max(1, page), totalPages);
			return { ...initialRes, page: clampedPage };
		}

		const countRes = await buildFilteredCountQuery({ postalBounds });
		if (countRes.error) {
			return { data: [], count: 0, error: countRes.error, page: 1 };
		}

		const totalCount =
			typeof countRes.count === 'number' && Number.isFinite(countRes.count)
				? Math.max(0, countRes.count)
				: 0;
		if (totalCount === 0) {
			return { data: [], count: 0, error: null, page: 1 };
		}

		const totalPages = Math.max(1, Math.ceil(totalCount / limit));
		const clampedPage = Math.min(Math.max(1, page), totalPages);
		const clampedRes = await buildListQuery({ postalBounds, pageNumber: clampedPage });
		return { ...clampedRes, page: clampedPage };
	}

	/**
	 * @param {number} from
	 * @param {number} to
	 * @param {boolean} [includeCount]
	 * @param {import('#lib/server/groupSearch').CoordinateBounds | null} [postalBounds]
	 * @param {boolean} [includeEmbeddedTypes]
	 */
	function buildMapChunkQuery(
		from,
		to,
		includeCount = false,
		postalBounds = null,
		includeEmbeddedTypes = true
	) {
		const mapSelectColumns =
			hasActiveFilters && useInnerGroupTypesJoin
				? `${MAP_BASE_COLUMN_LIST}, group_x_group_types!inner(group_type_id)`
				: includeEmbeddedTypes
					? MAP_EMBEDDED_TYPES_COLUMN_LIST
					: MAP_BASE_COLUMN_LIST;
		let query = supabase
			.from('groups')
			.select(mapSelectColumns, includeCount ? { count: 'exact' } : undefined)
			.not('latitude', 'is', null)
			.not('longitude', 'is', null)
			.order('id')
			.range(from, to);
		if (hasActiveFilters) {
			query = applyCommonFilters(query, { includeSearch: true, postalBounds });
		}
		return query;
	}

	/**
	 * @param {import('#lib/server/groupSearch').CoordinateBounds | null} [postalBounds]
	 */
	async function fetchAllMapPoints(postalBounds = null) {
		const pageSize = 1000;
		let from = 0;
		/** @type {any} */
		let total = null;
		/** @type {any} */
		const points = [];
		let includeEmbeddedTypes = true;
		while (true) {
			const includeCount = total === null;
			let { data, error, count } = await buildMapChunkQuery(
				from,
				from + pageSize - 1,
				includeCount,
				postalBounds,
				includeEmbeddedTypes
			);
			if (error && includeEmbeddedTypes && !useInnerGroupTypesJoin && from === 0) {
				includeEmbeddedTypes = false;
				({ data, error, count } = await buildMapChunkQuery(
					from,
					from + pageSize - 1,
					includeCount,
					postalBounds,
					false
				));
			}
			if (error) return { data: [], error, count: 0 };
			if (includeCount && Number.isFinite(count)) total = count;
			const chunk = data || [];
			points.push(...chunk);
			if (chunk.length < pageSize) break;
			from += pageSize;
			if (Number.isFinite(total) && points.length >= total) break;
		}
		return { data: points, error: null, count: Number.isFinite(total) ? total : points.length };
	}

	/**
	 * @param {import('#lib/server/groupSearch').CoordinateBounds | null} [postalBounds]
	 */
	async function fetchCatalogOrderIds(postalBounds = null) {
		const pageSize = 1000;
		let from = 0;
		/** @type {any} */
		let total = null;
		/** @type {any} */
		const rows = [];
		const catalogSelectColumns =
			hasActiveFilters && useInnerGroupTypesJoin
				? 'id, name, group_x_group_types!inner(group_type_id)'
				: 'id, name';
		while (true) {
			const includeCount = total === null;
			let query = supabase
				.from('groups')
				.select(catalogSelectColumns, includeCount ? { count: 'exact' } : undefined)
				.order('name')
				.range(from, from + pageSize - 1);
			if (hasActiveFilters) {
				query = applyCommonFilters(query, { includeSearch: true, postalBounds });
			}
			const { data, error, count } = await query;
			if (error) return { data: [], error };
			if (includeCount && Number.isFinite(count)) total = count;
			const chunk = stripEmbeddedTypeJoins(data || []);
			rows.push(...chunk);
			if (chunk.length < pageSize) break;
			from += pageSize;
			if (Number.isFinite(total) && rows.length >= total) break;
		}
		return { data: rows, error: null };
	}

	/** @type {any} */
	let nearbyGroupsPromise = null;
	function getNearbyGroups() {
		if (!nearbyGroupsPromise) {
			nearbyGroupsPromise = fetchNearbyGroups(supabase, visitorLocation, {
				maxMiles: 250,
				limit: 5000
			});
		}
		return nearbyGroupsPromise;
	}

	let proximityFallbackToName = false;
	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	async function fetchProximityOrderedPage({ postalBounds = null } = {}) {
		const [nearbyRes, catalogRes] = await Promise.all([
			getNearbyGroups(),
			fetchCatalogOrderIds(postalBounds)
		]);
		if (nearbyRes.error) {
			proximityFallbackToName = true;
			return fetchNameOrderedPage({ postalBounds });
		}
		if (catalogRes.error) {
			return { data: [], count: 0, error: catalogRes.error, page: 1 };
		}

		const catalogRows = catalogRes.data || [];
		const catalogIdSet = new Set(catalogRows.map((row) => row.id));
		const nearbyRows = (nearbyRes.data || []).filter((row) => catalogIdSet.has(row.id));
		const nearbyById = new Map(nearbyRows.map((row) => [row.id, row]));

		const orderedIds = [
			...nearbyRows.map((row) => row.id),
			...catalogRows.filter((row) => !nearbyById.has(row.id)).map((row) => row.id)
		];
		const totalCount = orderedIds.length;
		const totalPages = Math.max(1, Math.ceil(totalCount / limit));
		const clampedPage = Math.min(Math.max(1, page), totalPages);
		const pageIds = orderedIds.slice((clampedPage - 1) * limit, clampedPage * limit);
		if (!pageIds.length) {
			return { data: [], count: totalCount, error: null, page: clampedPage };
		}

		const missingIds = pageIds.filter((id) => !nearbyById.has(id));
		let fetchedById = new Map();
		if (missingIds.length) {
			const { data: missingRows, error: missingErr } = await supabase
				.from('groups')
				.select(SEARCH_COLUMN_LIST)
				.in('id', missingIds);
			if (missingErr) {
				return { data: [], count: totalCount, error: missingErr, page: clampedPage };
			}
			fetchedById = new Map((missingRows || []).map((row) => [row.id, row]));
		}

		const pageRows = pageIds.map((id) => nearbyById.get(id) || fetchedById.get(id)).filter(Boolean);
		return { data: pageRows, count: totalCount, error: null, page: clampedPage };
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	function fetchListPage({ postalBounds = null } = {}) {
		if (proximityActive) {
			return fetchProximityOrderedPage({ postalBounds });
		}
		return fetchNameOrderedPage({ postalBounds });
	}

	const emptyMapRes = { data: [], error: null, count: 0 };
	let [groupsRes, mapRes, directoryStats] = await Promise.all([
		fetchListPage(),
		view === 'map' ? fetchAllMapPoints() : Promise.resolve(emptyMapRes),
		getDirectoryStats()
	]);

	if (
		q &&
		!groupsRes.error &&
		(groupsRes.count ?? (groupsRes.data || []).length) === 0 &&
		isPostalCodeQuery(q, country)
	) {
		const postalBounds = await resolvePostalGeocodeBounds(q, {
			country,
			geocode: searchGeocode,
			fetchImpl: fetch
		});
		if (postalBounds) {
			[groupsRes, mapRes] = await Promise.all([
				fetchListPage({ postalBounds }),
				view === 'map' ? fetchAllMapPoints(postalBounds) : Promise.resolve(emptyMapRes)
			]);
		}
	}

	const groups = (groupsRes.data || []).map((group) => sanitizeGroupMediaFields(group));
	const totalGroups = groupsRes.count || 0;
	const totalPages = Math.max(1, Math.ceil(totalGroups / limit));
	const clampedPage =
		typeof groupsRes.page === 'number' && Number.isFinite(groupsRes.page)
			? groupsRes.page
			: Math.min(Math.max(1, page), totalPages);
	const group_types_map = await fetchGroupTypesMap(groups, allGroupTypes);
	// The badge is derived from these text columns; the browser does not need them.
	const mapPoints =
		view === 'map'
			? (mapRes.data || []).map((point) => {
					const mapped = mapGroupPointWithBadge(point, allGroupTypes, group_types_map);
					delete mapped.tagline;
					delete mapped.description;
					delete mapped.skill_levels_description;
					return mapped;
				})
			: [];
	const directoryTotalGroups =
		directoryStats.directoryTotalGroups || (!hasActiveFilters ? totalGroups : 0);
	const fallbackRegionCount = new Set(
		[...groups, ...mapPoints]
			.map((group) => buildNormalizedRegionKey(group?.country, group?.state_region))
			.filter(Boolean)
	).size;
	const regionCount = directoryStats.regionCount || fallbackRegionCount;
	const effectiveProximityActive = proximityActive && !proximityFallbackToName;
	const effectiveSort = effectiveProximityActive ? sort : 'name';

	return {
		groups,
		mapPoints,
		totalGroups,
		directoryTotalGroups,
		regionCount,
		facet_counts: directoryStats.facetCounts,
		error: groupsRes.error?.message || mapRes.error?.message || null,
		filters: {
			...commonContext,
			page: clampedPage,
			sort: effectiveSort
		},
		proximityActive: effectiveProximityActive,
		proximityLabel: effectiveProximityActive ? proximityLabel : '',
		proximitySource: effectiveProximityActive ? proximitySource : null,
		skill_levels: allSkillLevels,
		group_types_map,
		group_types: allGroupTypes,
		audience_focuses: allAudienceFocuses,
		riding_disciplines: allRidingDisciplines
	};
};
