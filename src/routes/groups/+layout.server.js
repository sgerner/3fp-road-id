import { resolveVerifiedSession } from '#lib/server/session';
import { loadGroupUpcomingVolunteerStatus, loadOwnedGroups } from '#lib/server/sectionNavigation';

export const load = async ({ fetch, cookies, parent, params }) => {
	const parentData = await parent().catch(() => /** @type {any} */ ({}));
	const { user: verifiedUser } = await resolveVerifiedSession(cookies);
	const currentUser = parentData?.user ?? verifiedUser ?? null;
	const userId = currentUser?.id ?? null;

	const [ownedGroups, volunteerStatus] = await Promise.all([
		loadOwnedGroups(fetch, userId),
		loadGroupUpcomingVolunteerStatus(fetch, params?.slug)
	]);

	return {
		groupsNavUser: currentUser,
		groupsNavOwnedGroups: ownedGroups,
		groupsNavVolunteerGroupId: volunteerStatus.groupId,
		groupsNavVolunteerSlug: volunteerStatus.groupSlug,
		groupsNavHasUpcomingVolunteerEvents: volunteerStatus.hasUpcomingVolunteerEvents
	};
};
