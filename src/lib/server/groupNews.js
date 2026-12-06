import { error } from '@sveltejs/kit';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';
import { getGroupBySlug } from '#lib/server/groupNewsCore.js';

export {
	buildGroupNewsView,
	getGroupNewsPostBySlug,
	isGroupNewsPublished,
	listPublishedGroupNewsSummaries,
	loadGroupNewsArchive,
	parseGroupNewsArchiveSearchParams
} from '#lib/server/groupNewsArchive.js';
export { getGroupNewsProfilesMap, getPublicGroupBySlug } from '#lib/server/groupNewsPublic.js';
export {
	GROUP_UPDATE_EMAIL_AUDIENCE_STATUSES,
	canViewerReadPrivateGroupNews,
	countGroupUpdateEmailRecipients,
	getGroupBySlug,
	getGroupNewsIntent,
	getGroupNewsPostById,
	getGroupNewsPostId,
	listGroupNewsPostsForManagement,
	listGroupUpdateDeliverySummaries,
	normalizeGroupNewsPayload,
	normalizeGroupUpdateEmailAudienceStatuses,
	processQueuedGroupUpdateEmails,
	queueGroupUpdateEmailBatch,
	resolveGroupNewsPostSlug,
	toGroupNewsFormValues
} from '#lib/server/groupNewsCore.js';

export async function getGroupNewsClient(cookies) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	return {
		user,
		supabase: createRequestSupabaseClient(accessToken)
	};
}

export function getGroupNewsServiceClient() {
	return createServiceSupabaseClient();
}

export function getGroupNewsPublicReadClient() {
	const client = createServiceSupabaseClient();
	if (!client) {
		throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
	}
	return client;
}

export async function requireGroupNewsManager(cookies, groupSlug) {
	const { user, supabase } = await getGroupNewsClient(cookies);
	if (!user?.id) {
		throw error(401, 'Authentication required.');
	}

	const group = await getGroupBySlug(supabase, groupSlug);
	if (!group) {
		throw error(404, 'Group not found.');
	}

	const [{ data: profile }, { data: managerRows, error: memberError }] = await Promise.all([
		supabase.from('profiles').select('admin').eq('user_id', user.id).maybeSingle(),
		supabase
			.from('group_members')
			.select('role')
			.eq('group_id', group.id)
			.eq('user_id', user.id)
			.eq('role', 'owner')
	]);

	if (memberError) throw memberError;

	const isAdmin = Boolean(profile?.admin);
	const isManager = Array.isArray(managerRows) && managerRows.length > 0;

	if (!isAdmin && !isManager) {
		throw error(403, 'You do not have permission to manage group updates.');
	}

	return {
		user,
		supabase,
		group,
		isAdmin,
		isManager
	};
}
