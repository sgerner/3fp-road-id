import { redirect } from '@sveltejs/kit';
import { fetchList } from '#lib/server/internalApi';
import { loadOwnedGroups } from '#lib/server/sectionNavigation';
import { resolveVerifiedSession } from '#lib/server/session';

export const load = async ({ fetch, cookies, parent, url }) => {
	const parentData = await parent().catch(() => /** @type {any} */ ({}));
	const { user: verifiedUser } = await resolveVerifiedSession(cookies);
	const currentUser = parentData?.groupsNavUser ?? parentData?.user ?? verifiedUser ?? null;
	const userId = currentUser?.id ?? null;

	if (!userId) {
		throw redirect(
			303,
			`/groups?auth=required&returnTo=${encodeURIComponent(url.pathname + url.search)}`
		);
	}

	// Load owned groups with full details (including images)
	const ownedGroupsFromParent = Array.isArray(parentData?.groupsNavOwnedGroups)
		? parentData.groupsNavOwnedGroups
		: null;
	const basicGroups = ownedGroupsFromParent ?? (await loadOwnedGroups(fetch, userId));

	// Fetch full group details including cover photos and logos
	let ownedGroups = basicGroups;
	if (basicGroups.length > 0) {
		const groupIds = basicGroups.map((g) => g.id).filter(Boolean);
		const ownershipById = new Map(basicGroups.map((g) => [String(g.id), g?.is_owner !== false]));
		if (groupIds.length > 0) {
			const fullGroups = await fetchList(fetch, 'groups', {
				select:
					'id,slug,name,tagline,city,state_region,country,logo_url,cover_photo_url,social_links,is_published',
				id: `in.(${groupIds.join(',')})`,
				order: 'name.asc'
			}).catch(() => []);
			ownedGroups = fullGroups.map((group) => ({
				...group,
				is_owner: ownershipById.get(String(group?.id)) ?? false
			}));
		}
	}

	return {
		currentUser,
		ownedGroups
	};
};
