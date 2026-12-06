/**
 * @typedef {{
 *   id: string | number | null,
 *   slug: string,
 *   name: string,
 *   is_published: boolean
 * }} NormalizedGroupContext
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
export function cleanGroupSlugSegment(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function encodeGroupSlugSegment(slug) {
	const cleaned = cleanGroupSlugSegment(slug);
	return cleaned ? encodeURIComponent(cleaned) : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildGroupProfileHref(slug) {
	const encoded = encodeGroupSlugSegment(slug);
	return encoded ? `/groups/${encoded}` : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildGroupNewsHref(slug) {
	const encoded = encodeGroupSlugSegment(slug);
	return encoded ? `/groups/${encoded}/news` : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildVolunteerGroupHref(slug) {
	const encoded = encodeGroupSlugSegment(slug);
	return encoded ? `/volunteer/groups/${encoded}` : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildGroupManageHref(slug) {
	const encoded = encodeGroupSlugSegment(slug);
	return encoded ? `/groups/${encoded}/manage` : '';
}

/**
 * @param {Record<string, any> | null | undefined} candidate
 * @returns {NormalizedGroupContext | null}
 */
export function normalizeGroupContextRecord(candidate) {
	if (!candidate || typeof candidate !== 'object') return null;
	const slug = cleanGroupSlugSegment(candidate.slug);
	if (!slug) return null;
	const rawName = typeof candidate.name === 'string' ? candidate.name.trim() : '';
	return {
		id: candidate.id ?? null,
		slug,
		name: rawName || 'Group Profile',
		is_published: candidate.is_published !== false
	};
}

/**
 * @param {Record<string, any> | null | undefined} layoutData
 * @param {Record<string, any> | null | undefined} pageData
 * @returns {NormalizedGroupContext[]}
 */
export function resolveOwnedGroupsList(layoutData = null, pageData = null) {
	const rawSources = [
		layoutData?.groupsNavOwnedGroups,
		layoutData?.ownedGroups,
		pageData?.groupsNavOwnedGroups,
		pageData?.ownedGroups
	];
	/** @type {NormalizedGroupContext[]} */
	const resolved = [];
	const seenSlugs = new Set();

	for (const list of rawSources) {
		if (!Array.isArray(list)) continue;
		for (const entry of list) {
			const normalized = normalizeGroupContextRecord(entry);
			if (!normalized || seenSlugs.has(normalized.slug)) continue;
			seenSlugs.add(normalized.slug);
			resolved.push(normalized);
		}
	}

	return resolved;
}

/**
 * @param {unknown} candidate
 * @param {Date} now
 * @returns {boolean}
 */
function isUpcomingContextVolunteerEvent(candidate, now) {
	if (!candidate || typeof candidate !== 'object') return false;
	const record = /** @type {Record<string, any>} */ (candidate);
	const hasEnd =
		record.event_end !== null && record.event_end !== undefined && record.event_end !== '';
	const hasStart =
		record.event_start !== null && record.event_start !== undefined && record.event_start !== '';

	if (hasEnd) {
		const endDate = new Date(record.event_end);
		if (!Number.isNaN(endDate.getTime())) {
			return endDate >= now;
		}
	}
	if (hasStart) {
		const startDate = new Date(record.event_start);
		if (!Number.isNaN(startDate.getTime())) {
			return startDate >= now;
		}
	}
	return !hasEnd && !hasStart;
}

/**
 * @param {{
 *   layoutData?: Record<string, any> | null,
 *   pageData?: Record<string, any> | null,
 *   currentGroupSlug: string | null,
 *   currentGroupId: string | number | null,
 *   now?: Date
 * }} options
 * @returns {boolean}
 */
function resolveGroupHasUpcomingVolunteerEvents({
	layoutData = null,
	pageData = null,
	currentGroupSlug,
	currentGroupId,
	now = new Date()
}) {
	if (!currentGroupSlug) return false;

	if (typeof pageData?.hasUpcomingVolunteerEvents === 'boolean') {
		return pageData.hasUpcomingVolunteerEvents;
	}
	if (typeof pageData?.has_upcoming_volunteer_events === 'boolean') {
		return pageData.has_upcoming_volunteer_events;
	}

	/** @type {boolean | null} */
	let layoutFlag = null;
	if (typeof layoutData?.groupsNavHasUpcomingVolunteerEvents === 'boolean') {
		const navSlug = cleanGroupSlugSegment(layoutData.groupsNavVolunteerSlug).toLowerCase();
		const navGroupId = layoutData.groupsNavVolunteerGroupId ?? null;
		const idMatches =
			navGroupId !== null &&
			currentGroupId !== null &&
			String(navGroupId) === String(currentGroupId);
		const slugMatches = !navSlug || navSlug === currentGroupSlug.toLowerCase();
		if (idMatches || slugMatches) {
			layoutFlag = layoutData.groupsNavHasUpcomingVolunteerEvents;
		}
	} else if (typeof layoutData?.hasUpcomingVolunteerEvents === 'boolean') {
		layoutFlag = layoutData.hasUpcomingVolunteerEvents;
	}

	if (Array.isArray(pageData?.volunteer_events)) {
		const pageHasUpcoming = pageData.volunteer_events.some((event) =>
			isUpcomingContextVolunteerEvent(event, now)
		);
		if (pageHasUpcoming) return true;
		return layoutFlag === true;
	}

	return layoutFlag === true;
}

/**
 * @param {{
 *   layoutData?: Record<string, any> | null,
 *   pageData?: Record<string, any> | null,
 *   currentGroupSlug: string | null,
 *   currentGroupId: string | number | null
 * }} options
 * @returns {boolean}
 */
function resolveGroupHasPublishedNews({
	layoutData = null,
	pageData = null,
	currentGroupSlug,
	currentGroupId
}) {
	if (!currentGroupSlug) return false;

	if (typeof pageData?.hasPublishedNews === 'boolean') {
		return pageData.hasPublishedNews;
	}
	if (typeof pageData?.has_published_news === 'boolean') {
		return pageData.has_published_news;
	}

	/** @type {boolean | null} */
	let layoutFlag = null;
	if (typeof layoutData?.groupsNavHasPublishedNews === 'boolean') {
		const navSlug = cleanGroupSlugSegment(
			layoutData.groupsNavNewsSlug ?? layoutData.groupsNavVolunteerSlug
		).toLowerCase();
		const navGroupId =
			layoutData.groupsNavNewsGroupId ?? layoutData.groupsNavVolunteerGroupId ?? null;
		const idMatches =
			navGroupId !== null &&
			currentGroupId !== null &&
			String(navGroupId) === String(currentGroupId);
		const slugMatches = !navSlug || navSlug === currentGroupSlug.toLowerCase();
		if (idMatches || slugMatches) {
			layoutFlag = layoutData.groupsNavHasPublishedNews;
		}
	} else if (typeof layoutData?.hasPublishedNews === 'boolean') {
		layoutFlag = layoutData.hasPublishedNews;
	}

	if (Array.isArray(pageData?.group_news_posts)) {
		const pageHasNews = pageData.group_news_posts.some((post) =>
			Boolean(post && typeof post === 'object' && (post.published_at || post.id || post.slug))
		);
		if (pageHasNews) return true;
		return layoutFlag === true;
	}

	if (Array.isArray(pageData?.posts)) {
		const totalCount = Number(pageData?.totalCount ?? pageData.posts.length) || 0;
		if (totalCount > 0 || pageData.posts.length > 0) return true;
		return layoutFlag === true;
	}

	return layoutFlag === true;
}

/**
 * @param {{
 *   layoutData?: Record<string, any> | null,
 *   pageData?: Record<string, any> | null,
 *   pathname?: string,
 *   now?: Date
 * }} [options]
 */
export function resolveGroupsLayoutContext({
	layoutData = null,
	pageData = null,
	pathname = '',
	now = new Date()
} = {}) {
	const ownedGroups = resolveOwnedGroupsList(layoutData, pageData);
	const currentGroup = normalizeGroupContextRecord(
		pageData?.group ??
			pageData?.recipient?.group ??
			layoutData?.group ??
			layoutData?.recipient?.group ??
			null
	);
	const currentGroupSlug = currentGroup?.slug ?? null;
	const currentGroupId = currentGroup?.id ?? null;
	const hasPublishedNews = resolveGroupHasPublishedNews({
		layoutData,
		pageData,
		currentGroupSlug,
		currentGroupId
	});
	const hasUpcomingVolunteerEvents = resolveGroupHasUpcomingVolunteerEvents({
		layoutData,
		pageData,
		currentGroupSlug,
		currentGroupId,
		now
	});
	const isCurrentGroupPublished = Boolean(currentGroup && currentGroup.is_published !== false);
	const groupProfileHref =
		currentGroupSlug && isCurrentGroupPublished ? buildGroupProfileHref(currentGroupSlug) : '';
	const candidateNewsHref =
		currentGroupSlug && isCurrentGroupPublished ? buildGroupNewsHref(currentGroupSlug) : '';
	const rawNewsHref =
		currentGroupSlug && isCurrentGroupPublished ? `/groups/${currentGroupSlug}/news` : '';
	const isNewsRoute = Boolean(
		candidateNewsHref &&
		(pathname === candidateNewsHref ||
			pathname.startsWith(`${candidateNewsHref}/`) ||
			pathname === rawNewsHref ||
			pathname.startsWith(`${rawNewsHref}/`))
	);
	const groupNewsHref =
		candidateNewsHref && (hasPublishedNews || isNewsRoute) ? candidateNewsHref : '';
	const volunteerGroupHref =
		currentGroupSlug && isCurrentGroupPublished && hasUpcomingVolunteerEvents
			? buildVolunteerGroupHref(currentGroupSlug)
			: '';
	const manageGroupHref = currentGroupSlug ? buildGroupManageHref(currentGroupSlug) : '';
	const rawManageHref = currentGroupSlug ? `/groups/${currentGroupSlug}/manage` : '';

	const isManageRoute = Boolean(
		manageGroupHref &&
		(pathname === manageGroupHref ||
			pathname.startsWith(`${manageGroupHref}/`) ||
			pathname === rawManageHref ||
			pathname.startsWith(`${rawManageHref}/`))
	);

	const isAdmin = Boolean(
		layoutData?.isAdmin === true ||
		pageData?.isAdmin === true ||
		pageData?.is_admin === true ||
		layoutData?.is_admin === true
	);

	const isOwner = Boolean(
		pageData?.is_owner === true ||
		layoutData?.is_owner === true ||
		(currentGroupSlug &&
			ownedGroups.some(
				(group) =>
					group.slug === currentGroupSlug ||
					(currentGroupId !== null &&
						group.id !== null &&
						String(group.id) === String(currentGroupId))
			))
	);

	const canEditFlag = Boolean(pageData?.can_edit === true || layoutData?.can_edit === true);
	const currentGroupCanEdit = Boolean(
		currentGroupSlug && (isAdmin || isOwner || canEditFlag || isManageRoute)
	);

	return {
		currentGroup,
		currentGroupSlug,
		currentGroupName: currentGroup?.name ?? 'Group Profile',
		groupProfileHref,
		groupNewsHref,
		volunteerGroupHref,
		hasPublishedNews,
		hasUpcomingVolunteerEvents,
		manageGroupHref,
		isManageRoute,
		ownedGroups,
		currentGroupCanEdit
	};
}

/**
 * @param {{
 *   layoutData?: Record<string, any> | null,
 *   pageData?: Record<string, any> | null,
 *   pathname?: string
 * }} [options]
 */
export function resolveVolunteerLayoutGroupContext({
	layoutData = null,
	pageData = null,
	pathname = ''
} = {}) {
	if (pathname === '/volunteer/groups') {
		return {
			currentGroup: null,
			currentGroupSlug: null,
			currentGroupName: 'Group Profile',
			groupProfileHref: ''
		};
	}

	const currentGroup = normalizeGroupContextRecord(pageData?.group ?? layoutData?.group ?? null);
	const currentGroupSlug = currentGroup?.slug ?? null;
	const isCurrentGroupPublished = Boolean(currentGroup && currentGroup.is_published !== false);
	const groupProfileHref =
		currentGroupSlug && isCurrentGroupPublished ? buildGroupProfileHref(currentGroupSlug) : '';

	return {
		currentGroup,
		currentGroupSlug,
		currentGroupName: currentGroup?.name ?? 'Group Profile',
		groupProfileHref
	};
}
