import { redirect } from '@sveltejs/kit';
import { listGroupSponsorshipRequests } from '#lib/server/eventSponsorships';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';

export const load = async ({ params, cookies, fetch, url }) => {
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
		isSocialManager = (memberRows ?? []).length > 0;
	} catch {
		isOwner = false;
		isGroupAdmin = false;
	}

	const canEdit = isAdmin || isOwner || isGroupAdmin;
	const canManageSocial = (isAdmin || isSocialManager) && group !== null;
	let assetSummary = { buckets: 3, assets: 0 };

	if (!canEdit) {
		throw redirect(303, `/groups/${slug}?auth=forbidden`);
	}

	const [assetResult, sponsorshipRequests] = await Promise.all([
		Promise.resolve(
			supabase
				.from('group_assets')
				.select('id', { count: 'exact', head: true })
				.eq('group_id', group.id)
		).catch((err) => {
			console.warn('Failed to load asset counts for group manage layout', err);
			return { count: 0 };
		}),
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
		is_owner: isOwner,
		is_admin: isAdmin,
		can_manage_social: canManageSocial,
		session_user_id: sessionUserId,
		asset_summary: assetSummary,
		sponsorship_requests: sponsorshipRequests
	};
};
