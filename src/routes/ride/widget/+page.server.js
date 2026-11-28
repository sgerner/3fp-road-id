import { getActivityClient } from '#lib/server/activities.js';

const GROUPS_PAGE_SIZE = 1000;

/**
 * @param {any[]} [rows]
 */
export function _uniqOrganizations(rows = []) {
	const seen = new Set();
	return rows
		.map((row) => ({
			slug: row?.slug || '',
			name: row?.name || '',
			city: row?.city || '',
			state: row?.state_region || ''
		}))
		.filter((row) => {
			if (!row.slug || !row.name || seen.has(row.slug)) return false;
			seen.add(row.slug);
			return true;
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Loads all public club rows using 1,000-row chunked pagination matching /groups.
 * @param {any} supabase
 * @param {{ pageSize?: number }} [options]
 */
export async function _fetchAllWidgetOrganizations(supabase, { pageSize = GROUPS_PAGE_SIZE } = {}) {
	if (!supabase) return { data: [], error: null };
	let from = 0;
	/** @type {number | null} */
	let total = null;
	/** @type {any[]} */
	const rows = [];

	while (true) {
		const includeCount = total === null;
		const { data, error, count } = await supabase
			.from('groups')
			.select('id,slug,name,city,state_region', includeCount ? { count: 'exact' } : undefined)
			.order('name', { ascending: true })
			.order('id', { ascending: true })
			.range(from, from + pageSize - 1);

		if (error) return { data: [], error };
		if (includeCount && typeof count === 'number' && Number.isFinite(count)) {
			total = count;
		}
		const chunk = Array.isArray(data) ? data : [];
		rows.push(...chunk);
		if (chunk.length < pageSize) break;
		from += pageSize;
		if (total !== null && rows.length >= total) break;
	}

	return { data: rows, error: null };
}

export const load = async ({ cookies, fetch, url }) => {
	const { supabase } = await getActivityClient(cookies);
	/** @type {Array<{ slug: string, name: string, city: string, state: string }>} */
	let organizations = [];

	const { data: groupRows, error: groupError } = await _fetchAllWidgetOrganizations(supabase);
	if (!groupError) {
		organizations = _uniqOrganizations(groupRows);
	}

	if (!organizations.length) {
		const ridesResponse = await fetch('/api/rides');
		const ridesPayload = await ridesResponse.json().catch(() => ({ data: [] }));
		const fromRides = (ridesPayload?.data ?? [])
			.map((/** @type {any} */ ride) => ride?.group)
			.filter(Boolean);
		organizations = _uniqOrganizations(fromRides);
	}

	return {
		organizations,
		origin: url.origin
	};
};
