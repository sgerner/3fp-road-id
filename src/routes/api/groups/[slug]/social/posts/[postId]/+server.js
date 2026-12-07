import { json } from '@sveltejs/kit';
import {
	deleteGroupSocialPost,
	listGroupSocialAccounts,
	serializeSocialPost,
	updateGroupSocialPost
} from '#lib/server/social/db';
import {
	buildSocialPublishResponse,
	createSocialPostActionHandler,
	prepareSocialPostSubmission
} from '#lib/server/social/postRoutes';
import { publishSingleGroupSocialPost } from '#lib/server/social/publish';

const DELETABLE_STATUSES = new Set(['draft', 'scheduled', 'failed', 'cancelled']);
const EDITABLE_STATUSES = new Set(['draft', 'scheduled', 'queued', 'failed', 'cancelled']);

export const PATCH = createSocialPostActionHandler({
	allowedStatuses: EDITABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be edited.`,
	errorLabel: 'Unable to update social post',
	errorMessage: 'Unable to update post.',
	async runAction({ auth, post, event }) {
		const body = await event.request.json().catch(() => ({}));
		const accounts = await listGroupSocialAccounts(auth.serviceSupabase, auth.group.id);
		const connectedPlatforms = new Set(
			accounts.filter((account) => account.status === 'active').map((account) => account.platform)
		);

		const prepared = prepareSocialPostSubmission(body, {
			connectedPlatforms,
			now: new Date(),
			existingPost: post
		});
		if (!prepared.ok) {
			return prepared.response;
		}
		const { intent, fields } = prepared;

		const updatedPost = await updateGroupSocialPost(
			auth.serviceSupabase,
			auth.group.id,
			post.id,
			{
				updated_by: auth.userId,
				...fields,
				last_publish_error: null
			},
			{ allowedStatuses: EDITABLE_STATUSES }
		);
		if (!updatedPost) {
			return json(
				{ error: 'Post is currently publishing or no longer editable. Refresh and try again.' },
				{ status: 409 }
			);
		}

		if (intent !== 'publish_now') {
			return json({
				data: serializeSocialPost(updatedPost),
				schedule_bucket: fields.schedule_bucket ? fields.schedule_bucket.toISOString() : null
			});
		}

		const publishResult = await publishSingleGroupSocialPost(auth.serviceSupabase, {
			groupId: auth.group.id,
			postId: post.id,
			post: updatedPost,
			requestedBy: auth.userId
		});

		return buildSocialPublishResponse(publishResult, { serializePost: false });
	}
});

export const PUT = PATCH;

export const DELETE = createSocialPostActionHandler({
	allowedStatuses: DELETABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be deleted.`,
	errorLabel: 'Unable to delete social post',
	errorMessage: 'Unable to delete post.',
	async runAction({ auth, post }) {
		const deleted = await deleteGroupSocialPost(auth.serviceSupabase, auth.group.id, post.id, {
			allowedStatuses: DELETABLE_STATUSES
		});
		if (!deleted) {
			return json(
				{ error: 'Post is currently publishing or no longer deletable. Refresh and try again.' },
				{ status: 409 }
			);
		}
		return { data: serializeSocialPost(deleted), deleted: true };
	}
});
