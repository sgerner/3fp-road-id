import { json } from '@sveltejs/kit';
import { hydrateGroupSocialComments } from '#lib/server/social/comments';
import {
	listGroupSocialOauthPendingConnections,
	listGroupSocialAccounts,
	listGroupSocialCommentReplies,
	listGroupSocialComments,
	listGroupSocialPosts,
	serializeSocialPost,
	summarizeSocialAccount
} from '#lib/server/social/db';
import { authorizeGroupSocialManager } from '#lib/server/social/postRoutes';
import { SOCIAL_SCHEDULING_INTERVAL_MINUTES } from '#lib/server/social/types';

export async function GET({ cookies, params }) {
	try {
		const authResult = await authorizeGroupSocialManager({ cookies, params });
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const [accounts, posts, comments, replies, pendingConnections] = await Promise.all([
			listGroupSocialAccounts(auth.serviceSupabase, auth.group.id).then((rows) =>
				rows.map(summarizeSocialAccount)
			),
			listGroupSocialPosts(auth.serviceSupabase, auth.group.id, { limit: 120 }).then((rows) =>
				rows.map(serializeSocialPost)
			),
			listGroupSocialComments(auth.serviceSupabase, auth.group.id, { limit: 120 }),
			listGroupSocialCommentReplies(auth.serviceSupabase, auth.group.id, { limit: 300 }),
			listGroupSocialOauthPendingConnections(auth.serviceSupabase, {
				groupId: auth.group.id,
				userId: auth.userId
			})
		]);

		const hydratedComments = hydrateGroupSocialComments({ comments, replies, posts });

		return json({
			data: {
				group: auth.group,
				schedule_interval_minutes: SOCIAL_SCHEDULING_INTERVAL_MINUTES,
				accounts,
				pending_connections: pendingConnections,
				posts,
				comments: hydratedComments
			}
		});
	} catch (error) {
		console.error('Unable to load group social dashboard', error);
		return json({ error: error?.message || 'Unable to load social dashboard.' }, { status: 500 });
	}
}
