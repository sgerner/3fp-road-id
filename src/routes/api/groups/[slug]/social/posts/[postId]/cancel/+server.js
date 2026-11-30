import { serializeSocialPost, updateGroupSocialPost } from '#lib/server/social/db';
import { createSocialPostActionHandler } from '#lib/server/social/postRoutes';

const CANCELLABLE_STATUSES = new Set(['scheduled', 'queued']);

export const POST = createSocialPostActionHandler({
	allowedStatuses: CANCELLABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be cancelled.`,
	errorLabel: 'Unable to cancel social post',
	errorMessage: 'Unable to cancel post.',
	async runAction({ auth, post }) {
		const updated = await updateGroupSocialPost(auth.serviceSupabase, auth.group.id, post.id, {
			status: 'cancelled',
			updated_by: auth.userId,
			last_publish_error: null
		});

		return { data: serializeSocialPost(updated) };
	}
});
