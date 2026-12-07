import { supabase } from '#lib/supabaseClient';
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
	normalizeRegionCode
} from '#lib/server/visitorLocation';
import { mapGroupPointWithBadge, parseGroupsUrlState } from '#lib/url/directoryUrlState';

const SEARCH_COLUMN_LIST =
	'id, slug, name, tagline, description, membership_info, service_area_description, city, state_region, country, logo_url, cover_photo_url, latitude, longitude';
const MAP_BASE_COLUMN_LIST = 'id, slug, name, latitude, longitude, city, state_region, country';
const MAP_EMBEDDED_TYPES_COLUMN_LIST = `${MAP_BASE_COLUMN_LIST}, group_x_group_types(group_type_id)`;
const DIRECTORY_STATS_CACHE_TTL_MS = 5 * 60_000;

/**
 * @type {{
 *   expiresAt: number;
 *   promise: Promise<{ directoryTotalGroups: number; regionCount: number }>;
 * } | null}
 */
let directoryStatsCacheEntry = null;

async function fetchUncachedDirectoryStats() {
	const pageSize = 1000;
	let from = 0;
	/** @type {number | null} */
	let total = null;
	/** @type {Set<string>} */
	const regions = new Set();
	let rowCount = 0;

	while (true) {
		const includeCount = total === null;
		const { data, error, count } = await supabase
			.from('groups')
			.select('country, state_region', includeCount ? { count: 'exact' } : undefined)
			.order('id')
			.range(from, from + pageSize - 1);

		if (error) {
			throw error;
		}

		if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
			total = count;
		}

		const chunk = data || [];
		rowCount += chunk.length;
		for (const row of chunk) {
			const region = normalizeRegionCode(row?.country, row?.state_region);
			if (region) regions.add(region);
		}

		if (chunk.length < pageSize) break;
		from += pageSize;
		if (total !== null && rowCount >= total) break;
	}

	return {
		directoryTotalGroups: total !== null ? total : rowCount,
		regionCount: regions.size
	};
}

function getDirectoryStats() {
	const now = Date.now();
	if (directoryStatsCacheEntry && directoryStatsCacheEntry.expiresAt > now) {
		return directoryStatsCacheEntry.promise;
	}

	const promise = fetchUncachedDirectoryStats();
	const entry = {
		expiresAt: now + DIRECTORY_STATS_CACHE_TTL_MS,
		promise
	};
	directoryStatsCacheEntry = entry;

	return promise.catch(() => {
		if (directoryStatsCacheEntry === entry) {
			directoryStatsCacheEntry = null;
		}
		return { directoryTotalGroups: 0, regionCount: 0 };
	});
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
	let filterIds = null;
	/** @type {any} */
	const filterRequests = [
		{
			table: 'group_x_skill_levels',
			column: 'skill_level_id',
			values: skill_level_ids
		},
		{
			table: 'group_x_group_types',
			column: 'group_type_id',
			values: group_type_ids
		},
		{
			table: 'group_x_audience_focuses',
			column: 'audience_focus_id',
			values: audience_focus_ids
		},
		{
			table: 'group_x_riding_disciplines',
			column: 'riding_discipline_id',
			values: riding_discipline_ids
		}
	].filter((entry) => entry.values.length > 0);

	if (filterRequests.length) {
		const filterResults = await Promise.all(
			filterRequests.map(async (entry) => {
				const { data, error } = await /** @type {any} */ (supabase)
					.from(entry.table)
					.select('group_id')
					.in(entry.column, entry.values);
				return { data, error };
			})
		);

		for (const result of filterResults) {
			if (result.error) continue;
			const ids = Array.from(new Set((result.data || []).map((row) => row.group_id)));
			if (filterIds === null) {
				filterIds = ids;
			} else {
				const set = new Set(ids);
				filterIds = filterIds.filter((id) => set.has(id));
			}
		}
	}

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

	function fetchFacets() {
		return Promise.all([
			supabase.from('skill_levels').select('id, name').order('name'),
			supabase.from('group_types').select('id, name').neq('name', 'Bike Shop').order('name'),
			supabase.from('audience_focuses').select('id, name').order('name'),
			supabase.from('riding_disciplines').select('id, name').order('name')
		]);
	}

	if (filterIds !== null && filterIds.length === 0) {
		const [[levels, types, af, rd], directoryStats] = await Promise.all([
			fetchFacets(),
			getDirectoryStats()
		]);
		return {
			groups: [],
			mapPoints: [],
			totalGroups: 0,
			directoryTotalGroups: directoryStats.directoryTotalGroups,
			regionCount: directoryStats.regionCount,
			error: null,
			filters: {
				...commonContext,
				page: 1
			},
			proximityActive,
			proximityLabel,
			proximitySource,
			skill_levels: levels.data || [],
			group_types: types.data || [],
			audience_focuses: af.data || [],
			riding_disciplines: rd.data || [],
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
		if (filterIds !== null) query = query.in('id', filterIds);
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
		/** @type {any} */
		const map = {};
		for (const row of gxRes || []) {
			const arr = map[row.group_id] || (map[row.group_id] = []);
			const nm = typeNameById[row.group_type_id];
			if (nm) arr.push(nm);
		}
		return map;
	}

	/**
	 * @param {any} result
	 */
	function isRangeNotSatisfiableError(result) {
		return Boolean(result?.status === 416 || result?.error?.code === 'PGRST103');
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null, pageNumber?: number }} [options]
	 */
	function buildListQuery({ postalBounds = null, pageNumber = page } = {}) {
		const safePage = Math.max(1, pageNumber);
		const query = supabase
			.from('groups')
			.select(SEARCH_COLUMN_LIST, { count: 'exact' })
			.order('name')
			.range((safePage - 1) * limit, safePage * limit - 1);
		return applyCommonFilters(query, { includeSearch: true, postalBounds });
	}

	/**
	 * @param {{ postalBounds?: import('#lib/server/groupSearch').CoordinateBounds | null }} [options]
	 */
	function buildFilteredCountQuery({ postalBounds = null } = {}) {
		const query = supabase.from('groups').select('id', { count: 'exact', head: true });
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
		let query = supabase
			.from('groups')
			.select(
				includeEmbeddedTypes ? MAP_EMBEDDED_TYPES_COLUMN_LIST : MAP_BASE_COLUMN_LIST,
				includeCount ? { count: 'exact' } : undefined
			)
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
			if (error && includeEmbeddedTypes && from === 0) {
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
		while (true) {
			const includeCount = total === null;
			let query = supabase
				.from('groups')
				.select('id, name', includeCount ? { count: 'exact' } : undefined)
				.order('name')
				.range(from, from + pageSize - 1);
			if (hasActiveFilters) {
				query = applyCommonFilters(query, { includeSearch: true, postalBounds });
			}
			const { data, error, count } = await query;
			if (error) return { data: [], error };
			if (includeCount && Number.isFinite(count)) total = count;
			const chunk = data || [];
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
	let [groupsRes, mapRes, facetResults, directoryStats] = await Promise.all([
		fetchListPage(),
		view === 'map' ? fetchAllMapPoints() : Promise.resolve(emptyMapRes),
		fetchFacets(),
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

	const [levelsRes, typesAllRes, afRes, rdRes] = facetResults;
	const allGroupTypes = typesAllRes.data || [];

	const groups = (groupsRes.data || []).map((group) => sanitizeGroupMediaFields(group));
	const totalGroups = groupsRes.count || 0;
	const totalPages = Math.max(1, Math.ceil(totalGroups / limit));
	const clampedPage =
		typeof groupsRes.page === 'number' && Number.isFinite(groupsRes.page)
			? groupsRes.page
			: Math.min(Math.max(1, page), totalPages);
	const group_types_map = await fetchGroupTypesMap(groups, allGroupTypes);
	const mapPoints =
		view === 'map'
			? (mapRes.data || []).map((point) =>
					mapGroupPointWithBadge(point, allGroupTypes, group_types_map)
				)
			: [];
	const directoryTotalGroups =
		directoryStats.directoryTotalGroups || (!hasActiveFilters ? totalGroups : 0);
	const fallbackRegionCount = new Set(
		[...groups, ...mapPoints]
			.map((group) => normalizeRegionCode(group?.country, group?.state_region))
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
		error: groupsRes.error?.message || mapRes.error?.message || null,
		filters: {
			...commonContext,
			page: clampedPage,
			sort: effectiveSort
		},
		proximityActive: effectiveProximityActive,
		proximityLabel: effectiveProximityActive ? proximityLabel : '',
		proximitySource: effectiveProximityActive ? proximitySource : null,
		skill_levels: levelsRes.data || [],
		group_types_map,
		group_types: allGroupTypes,
		audience_focuses: afRes.data || [],
		riding_disciplines: rdRes.data || []
	};
};
