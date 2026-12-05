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
 * @param {{
 *   layoutData?: Record<string, any> | null,
 *   pageData?: Record<string, any> | null,
 *   pathname?: string
 * }} [options]
 */
export function resolveGroupsLayoutContext({
	layoutData = null,
	pageData = null,
	pathname = ''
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
	const isCurrentGroupPublished = Boolean(currentGroup && currentGroup.is_published !== false);
	const groupProfileHref =
		currentGroupSlug && isCurrentGroupPublished ? buildGroupProfileHref(currentGroupSlug) : '';
	const groupNewsHref =
		currentGroupSlug && isCurrentGroupPublished ? buildGroupNewsHref(currentGroupSlug) : '';
	const volunteerGroupHref =
		currentGroupSlug && isCurrentGroupPublished ? buildVolunteerGroupHref(currentGroupSlug) : '';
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
