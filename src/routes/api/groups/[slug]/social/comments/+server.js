import { json } from '@sveltejs/kit';
import { hydrateGroupSocialComments } from '#lib/server/social/comments';
import {
	listGroupSocialCommentRepliesByCommentIds,
	listGroupSocialCommentsPage,
	listGroupSocialPosts,
	serializeSocialPost
} from '#lib/server/social/db';
import { authorizeGroupSocialManager } from '#lib/server/social/postRoutes';

export async function GET({ cookies, params, url }) {
	try {
		const authResult = await authorizeGroupSocialManager({ cookies, params });
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const limit = Number.parseInt(url.searchParams.get('limit') || '20', 10);
		const offset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
		const commentsPage = await listGroupSocialCommentsPage(auth.serviceSupabase, auth.group.id, {
			limit,
			offset
		});
		const [replies, posts] = await Promise.all([
			listGroupSocialCommentRepliesByCommentIds(
				auth.serviceSupabase,
				auth.group.id,
				commentsPage.rows.map((comment) => comment.id),
				{ limit: 500 }
			),
			listGroupSocialPosts(auth.serviceSupabase, auth.group.id, { limit: 250 }).then((rows) =>
				rows.map(serializeSocialPost)
			)
		]);

		return json({
			data: {
				comments: hydrateGroupSocialComments({
					comments: commentsPage.rows,
					replies,
					posts
				}),
				pagination: {
					total: commentsPage.total,
					limit: commentsPage.limit,
					offset: commentsPage.offset,
					has_more: commentsPage.has_more
				}
			}
		});
	} catch (error) {
		console.error('Unable to load social comments', error);
		return json({ error: error?.message || 'Unable to load comments.' }, { status: 500 });
	}
}
