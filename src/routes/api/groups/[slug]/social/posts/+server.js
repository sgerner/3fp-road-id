import { json } from '@sveltejs/kit';
import {
	createGroupSocialPost,
	listGroupSocialAccounts,
	listGroupSocialPosts,
	serializeSocialPost
} from '#lib/server/social/db';
import {
	authorizeGroupSocialManager,
	buildSocialPublishResponse,
	prepareSocialPostSubmission
} from '#lib/server/social/postRoutes';
import { publishSingleGroupSocialPost } from '#lib/server/social/publish';
import { cleanSocialText } from '#lib/server/social/types';

export async function GET({ cookies, params, url }) {
	try {
		const authResult = await authorizeGroupSocialManager({ cookies, params });
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const status = cleanSocialText(url.searchParams.get('status'), 40) || null;
		const limit = Number.parseInt(cleanSocialText(url.searchParams.get('limit'), 8), 10) || 80;
		const posts = await listGroupSocialPosts(auth.serviceSupabase, auth.group.id, {
			status,
			limit
		});
		return json({ data: posts.map(serializeSocialPost) });
	} catch (error) {
		console.error('Unable to list group social posts', error);
		return json({ error: error?.message || 'Unable to load social posts.' }, { status: 500 });
	}
}

export async function POST({ cookies, params, request }) {
	try {
		const authResult = await authorizeGroupSocialManager({ cookies, params });
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const body = await request.json().catch(() => ({}));
		const accounts = await listGroupSocialAccounts(auth.serviceSupabase, auth.group.id);
		const connectedPlatforms = new Set(
			accounts.filter((account) => account.status === 'active').map((account) => account.platform)
		);

		const prepared = prepareSocialPostSubmission(body, {
			connectedPlatforms,
			now: new Date()
		});
		if (!prepared.ok) {
			return prepared.response;
		}
		const { intent, fields } = prepared;

		const createdPost = await createGroupSocialPost(auth.serviceSupabase, {
			group_id: auth.group.id,
			created_by: auth.userId,
			updated_by: auth.userId,
			...fields,
			meta_publish_results: {
				created_via: 'social_dashboard',
				intent
			}
		});

		if (intent !== 'publish_now') {
			return json({
				data: serializeSocialPost(createdPost),
				schedule_bucket: fields.schedule_bucket ? fields.schedule_bucket.toISOString() : null
			});
		}

		const publishResult = await publishSingleGroupSocialPost(auth.serviceSupabase, {
			groupId: auth.group.id,
			postId: createdPost.id,
			post: createdPost,
			requestedBy: auth.userId
		});

		return buildSocialPublishResponse(publishResult, { serializePost: false });
	} catch (error) {
		console.error('Unable to create social post', error);
		return json({ error: error?.message || 'Unable to save social post.' }, { status: 500 });
	}
}
