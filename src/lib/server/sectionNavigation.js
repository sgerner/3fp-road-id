import { fetchList, fetchSingle } from '#lib/server/internalApi';

function uniqueBy(items, keyFn) {
	const seen = new Set();
	const result = [];
	for (const item of items) {
		const key = keyFn(item);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		result.push(item);
	}
	return result;
}

function sortEventsForManagement(events) {
	return [...events].sort((a, b) => {
		const aStart = a?.event_start ? new Date(a.event_start).getTime() : Number.NEGATIVE_INFINITY;
		const bStart = b?.event_start ? new Date(b.event_start).getTime() : Number.NEGATIVE_INFINITY;
		if (aStart !== bStart) return bStart - aStart;
		return String(a?.title ?? '').localeCompare(String(b?.title ?? ''));
	});
}

export async function loadOwnedGroups(fetchImpl, userId) {
	if (!userId) return [];
	const membershipRows = await fetchList(fetchImpl, 'group-members', {
		select: 'group_id',
		user_id: `eq.${userId}`,
		role: 'eq.owner'
	}).catch((err) => {
		console.warn('Failed to load owned groups for section nav', err);
		return [];
	});

	const groupIds = membershipRows
		.map((row) => row?.group_id)
		.filter((value) => value !== null && value !== undefined);
	if (!groupIds.length) return [];

	const groupRows = await fetchList(fetchImpl, 'groups', {
		select: 'id,slug,name,is_published',
		id: `in.(${groupIds.join(',')})`,
		order: 'name.asc'
	}).catch((err) => {
		console.warn('Failed to load group records for section nav', err);
		return [];
	});

	return uniqueBy(
		groupRows
			.map((row) => ({
				id: row?.id ?? null,
				slug: row?.slug ?? null,
				name: row?.name ?? 'Untitled group',
				is_published: row?.is_published !== false
			}))
			.filter((row) => row.slug),
		(row) => row.id ?? row.slug
	);
}

export async function loadManagedVolunteerEvents(
	fetchImpl,
	userId,
	{ ownerGroupIds = [], limit = 100 } = {}
) {
	if (!userId) return [];

	const eventMap = new Map();

	const addEvents = (rows) => {
		for (const row of rows) {
			const id = row?.id ?? null;
			const slug = row?.slug ?? null;
			if (!id || !slug) continue;
			eventMap.set(String(id), {
				id,
				slug,
				title: row?.title ?? 'Untitled event',
				event_start: row?.event_start ?? null,
				event_end: row?.event_end ?? null,
				status: row?.status ?? null,
				host_group_id: row?.host_group_id ?? null
			});
		}
	};

	const directHostRows = await fetchList(fetchImpl, 'volunteer-events', {
		select: 'id,slug,title,event_start,event_end,status,host_group_id',
		host_user_id: `eq.${userId}`,
		order: 'event_start.desc',
		limit: String(limit)
	}).catch((err) => {
		console.warn('Failed to load directly hosted volunteer events for section nav', err);
		return [];
	});
	addEvents(directHostRows);

	if (ownerGroupIds.length) {
		const ownedGroupRows = await fetchList(fetchImpl, 'volunteer-events', {
			select: 'id,slug,title,event_start,event_end,status,host_group_id',
			host_group_id: `in.(${ownerGroupIds.join(',')})`,
			order: 'event_start.desc',
			limit: String(limit)
		}).catch((err) => {
			console.warn('Failed to load group-owned volunteer events for section nav', err);
			return [];
		});
		addEvents(ownedGroupRows);
	}

	const hostedAssignments = await fetchList(fetchImpl, 'v-volunteer-event-hosts-with-profiles', {
		select: 'event_id',
		user_id: `eq.${userId}`
	}).catch((err) => {
		console.warn('Failed to load volunteer host assignments for section nav', err);
		return [];
	});
	const assignedEventIds = uniqueBy(
		hostedAssignments
			.map((row) => row?.event_id)
			.filter((value) => value !== null && value !== undefined),
		(value) => value
	);

	if (assignedEventIds.length) {
		const assignedRows = await fetchList(fetchImpl, 'volunteer-events', {
			select: 'id,slug,title,event_start,event_end,status,host_group_id',
			id: `in.(${assignedEventIds.join(',')})`,
			order: 'event_start.desc',
			limit: String(limit)
		}).catch((err) => {
			console.warn('Failed to load assigned volunteer events for section nav', err);
			return [];
		});
		addEvents(assignedRows);
	}

	return sortEventsForManagement(Array.from(eventMap.values())).slice(0, limit);
}

/**
 * @param {Record<string, any> | null | undefined} event
 * @param {Date} now
 * @returns {boolean}
 */
export function isUpcomingOrOngoingVolunteerEvent(event, now = new Date()) {
	if (!event || typeof event !== 'object') return false;
	const endDate = event.event_end ? new Date(event.event_end) : null;
	if (endDate && !Number.isNaN(endDate.getTime())) {
		return endDate >= now;
	}
	const startDate = event.event_start ? new Date(event.event_start) : null;
	if (startDate && !Number.isNaN(startDate.getTime())) {
		return startDate >= now;
	}
	return false;
}

/**
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {string | null | undefined} groupSlug
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{
 *   groupId: string | number | null,
 *   groupSlug: string | null,
 *   hasUpcomingVolunteerEvents: boolean
 * }>}
 */
export async function loadGroupUpcomingVolunteerStatus(
	fetchImpl,
	groupSlug,
	{ now = new Date() } = {}
) {
	const rawSlug = typeof groupSlug === 'string' ? groupSlug.trim() : '';
	if (!rawSlug) {
		return {
			groupId: null,
			groupSlug: null,
			hasUpcomingVolunteerEvents: false
		};
	}

	const normalizedSlug = rawSlug.toLowerCase();
	let groupRow = await fetchSingle(fetchImpl, 'groups', {
		select: 'id,slug',
		slug: `eq.${normalizedSlug}`,
		single: 'maybe'
	}).catch((err) => {
		console.warn('Failed to resolve group for volunteer nav status', err);
		return null;
	});

	if (!groupRow && rawSlug !== normalizedSlug) {
		groupRow = await fetchSingle(fetchImpl, 'groups', {
			select: 'id,slug',
			slug: `eq.${rawSlug}`,
			single: 'maybe'
		}).catch((err) => {
			console.warn('Failed to resolve case-preserved group for volunteer nav status', err);
			return null;
		});
	}

	if (!groupRow?.id) {
		return {
			groupId: null,
			groupSlug: normalizedSlug,
			hasUpcomingVolunteerEvents: false
		};
	}

	const resolvedNow = now instanceof Date ? now : new Date(now);
	const horizon = new Date(resolvedNow);
	horizon.setDate(horizon.getDate() - 7);

	const eventRows = await fetchList(fetchImpl, 'volunteer-events', {
		select: 'id,event_start,event_end,host_group_id',
		status: 'eq.published',
		host_group_id: `eq.${groupRow.id}`,
		event_start: `gte.${horizon.toISOString()}`,
		order: 'event_start.asc',
		limit: '50'
	}).catch((err) => {
		console.warn('Failed to load upcoming group volunteer events for section nav', err);
		return [];
	});

	const hasUpcomingVolunteerEvents = eventRows.some((row) =>
		isUpcomingOrOngoingVolunteerEvent(row, resolvedNow)
	);

	return {
		groupId: groupRow.id ?? null,
		groupSlug:
			typeof groupRow.slug === 'string' && groupRow.slug.trim()
				? groupRow.slug.trim()
				: normalizedSlug,
		hasUpcomingVolunteerEvents
	};
}
