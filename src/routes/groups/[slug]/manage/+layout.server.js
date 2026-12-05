import { redirect } from '@sveltejs/kit';
import { listGroupSponsorshipRequests } from '#lib/server/eventSponsorships';
import { getGroupClaimStatus } from '#lib/server/groupClaimStatus';
import { isGroupClaimed } from '#lib/server/social/permissions';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';

const OWNER_ONLY_SUBROUTES = [
	'/presence',
	'/edit',
	'/site',
	'/assets',
	'/news',
	'/membership/unsubscribe-owner-payments'
];

/**
 * @param {string} pathname
 * @param {string} slug
 */
function resolveManageSubroute(pathname, slug) {
	const rawPathname = String(pathname || '');
	const prefixes = [`/groups/${encodeURIComponent(slug)}/manage`, `/groups/${slug}/manage`];
	for (const prefix of prefixes) {
		if (rawPathname === prefix) return '';
		if (rawPathname.startsWith(`${prefix}/`)) {
			return rawPathname.slice(prefix.length).replace(/\/+$/, '') || '';
		}
	}
	return '';
}

/**
 * @param {string} subroute
 */
function isOwnerOnlySubroute(subroute) {
	return OWNER_ONLY_SUBROUTES.some(
		(prefix) => subroute === prefix || subroute.startsWith(`${prefix}/`)
	);
}

/**
 * @param {string} subroute
 */
function isSocialSubroute(subroute) {
	return subroute === '/social' || subroute.startsWith('/social/');
}

export const load = async ({ params, cookies, url }) => {
	const slug = params.slug;

	// Resolve session
	const { accessToken, user: sessionUser } = await resolveVerifiedSession(cookies);
	const sessionUserId = sessionUser?.id ?? null;

	if (!sessionUserId) {
		throw redirect(
			303,
			`/groups/${slug}?auth=required&returnTo=${encodeURIComponent(url.pathname + url.search)}`
		);
	}

	const supabase = createRequestSupabaseClient(accessToken);

	// Load the group
	let group = null;
	try {
		const { data: groupData } = await supabase
			.from('groups')
			.select('*')
			.eq('slug', slug)
			.maybeSingle();
		group = groupData;
	} catch {
		group = null;
	}

	if (!group) {
		throw redirect(303, `/groups/${slug}`);
	}

	// Check admin
	let isAdmin = false;
	try {
		const { data: prof } = await supabase
			.from('profiles')
			.select('admin')
			.eq('user_id', sessionUserId)
			.maybeSingle();
		isAdmin = Boolean(prof?.admin);
	} catch {
		isAdmin = false;
	}

	// Check ownership and group-admin membership
	let isOwner = false;
	let isGroupAdmin = false;
	let isSocialManager = false;
	try {
		const { data: memberRows } = await supabase
			.from('group_members')
			.select('role')
			.eq('group_id', group.id)
			.eq('user_id', sessionUserId)
			.in('role', ['owner', 'admin']);

		isOwner = (memberRows ?? []).some((r) => r.role === 'owner');
		isGroupAdmin = (memberRows ?? []).some((r) => r.role === 'admin');
		isSocialManager = isOwner || isGroupAdmin;
	} catch {
		isOwner = false;
		isGroupAdmin = false;
		isSocialManager = false;
	}

	const serviceSupabase = createServiceSupabaseClient();
	const serviceClaimStatus = await getGroupClaimStatus(serviceSupabase, group.id).catch((err) => {
		console.warn('Failed to load group claim status for manage layout', err);
		return null;
	});
	const fallbackClaimed =
		serviceClaimStatus === null && !isOwner
			? await isGroupClaimed(supabase, group.id).catch(() => false)
			: false;
	const isClaimed = Boolean(serviceClaimStatus ?? (isOwner || fallbackClaimed));

	const canEdit = isAdmin || isOwner;
	const canManageGroup = canEdit || (isClaimed && isGroupAdmin);
	const canManageSocial = isClaimed && (isAdmin || isSocialManager);
	let assetSummary = { buckets: 3, assets: 0 };

	if (!canEdit && !canManageGroup) {
		throw redirect(303, `/groups/${slug}?auth=forbidden`);
	}

	const subroute = resolveManageSubroute(url.pathname, slug);
	if (!canEdit && isOwnerOnlySubroute(subroute)) {
		throw redirect(303, `/groups/${slug}?auth=forbidden`);
	}
	if (!canEdit && isSocialSubroute(subroute) && !canManageSocial) {
		throw redirect(303, `/groups/${slug}?auth=forbidden`);
	}

	const [assetResult, sponsorshipRequests] = await Promise.all([
		canEdit
			? Promise.resolve(
					supabase
						.from('group_assets')
						.select('id', { count: 'exact', head: true })
						.eq('group_id', group.id)
				).catch((err) => {
					console.warn('Failed to load asset counts for group manage layout', err);
					return { count: 0 };
				})
			: Promise.resolve({ count: 0 }),
		listGroupSponsorshipRequests({
			groupId: group.id,
			group
		}).catch((err) => {
			console.warn('Failed to load sponsorship requests for group manage layout', err);
			return [];
		})
	]);

	assetSummary = {
		buckets: 3,
		assets: assetResult?.count ?? 0
	};

	return {
		group,
		is_claimed: isClaimed,
		is_owner: isOwner,
		is_group_admin: isGroupAdmin,
		is_social_manager: isSocialManager,
		is_admin: isAdmin,
		can_edit: canEdit,
		can_manage_group: canManageGroup,
		can_manage_social: canManageSocial,
		session_user_id: sessionUserId,
		asset_summary: assetSummary,
		sponsorship_requests: sponsorshipRequests
	};
};
