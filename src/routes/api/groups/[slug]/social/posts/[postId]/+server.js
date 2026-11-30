import { deleteGroupSocialPost, serializeSocialPost } from '#lib/server/social/db';
import { createSocialPostActionHandler } from '#lib/server/social/postRoutes';

const DELETABLE_STATUSES = new Set(['draft', 'scheduled']);

export const DELETE = createSocialPostActionHandler({
	allowedStatuses: DELETABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be deleted.`,
	errorLabel: 'Unable to delete social post',
	errorMessage: 'Unable to delete post.',
	async runAction({ auth, post }) {
		await deleteGroupSocialPost(auth.serviceSupabase, auth.group.id, post.id);
		return { data: serializeSocialPost(post), deleted: true };
	}
});
