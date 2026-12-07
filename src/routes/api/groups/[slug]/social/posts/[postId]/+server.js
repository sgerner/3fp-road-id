import { json } from '@sveltejs/kit';
import {
	deleteGroupSocialPost,
	listGroupSocialAccounts,
	serializeSocialPost,
	updateGroupSocialPost
} from '#lib/server/social/db';
import { normalizeMediaList } from '#lib/server/social/media';
import {
	buildSocialPublishResponse,
	createSocialPostActionHandler,
	validateRequestedPlatforms
} from '#lib/server/social/postRoutes';
import { publishSingleGroupSocialPost } from '#lib/server/social/publish';
import { normalizeScheduledPostTime } from '#lib/server/social/scheduler';
import { cleanSocialText, normalizePlatforms, normalizePostTarget } from '#lib/server/social/types';

const DELETABLE_STATUSES = new Set(['draft', 'scheduled', 'failed', 'cancelled']);
const EDITABLE_STATUSES = new Set(['draft', 'scheduled', 'queued', 'failed', 'cancelled']);
const ALLOWED_INTENTS = new Set(['save_draft', 'schedule', 'publish_now']);

export const PATCH = createSocialPostActionHandler({
	allowedStatuses: EDITABLE_STATUSES,
	formatStatusError: (status) => `Post status '${status}' cannot be edited.`,
	errorLabel: 'Unable to update social post',
	errorMessage: 'Unable to update post.',
	async runAction({ auth, post, event }) {
		const body = await event.request.json().catch(() => ({}));
		const intent = cleanSocialText(body.intent, 40).toLowerCase() || 'save_draft';
		if (!ALLOWED_INTENTS.has(intent)) {
			return json(
				{ error: "Invalid intent. Use 'save_draft', 'schedule', or 'publish_now'." },
				{ status: 400 }
			);
		}

		const caption = cleanSocialText(body.caption, 4000);
		const aiPrompt = cleanSocialText(body.ai_prompt, 3000) || null;
		const aiAddPageText = body.ai_add_page_text === true;
		const contentLibraryItemId = cleanSocialText(body.content_library_item_id, 120) || null;
		const media = normalizeMediaList(body.media);
		const postTarget = normalizePostTarget(body.post_target);
		const requestedPlatforms = normalizePlatforms(body.platforms);

		if (intent === 'publish_now' || intent === 'schedule') {
			const accounts = await listGroupSocialAccounts(auth.serviceSupabase, auth.group.id);
			const connectedPlatforms = new Set(
				accounts.filter((account) => account.status === 'active').map((account) => account.platform)
			);
			const platformError = validateRequestedPlatforms({
				requestedPlatforms,
				connectedPlatforms,
				media,
				caption,
				postTarget
			});
			if (platformError) {
				return json({ error: platformError }, { status: 400 });
			}
		}

		let status = 'draft';
		let scheduledFor = null;
		let scheduleBucket = null;
		let publishAttempts = 0;

		if (intent === 'schedule') {
			const normalizedSchedule = normalizeScheduledPostTime(body.scheduled_for, {
				now: new Date()
			});
			if (!normalizedSchedule.ok) {
				return json({ error: normalizedSchedule.error }, { status: 400 });
			}
			status = 'scheduled';
			scheduledFor = normalizedSchedule.scheduledFor;
			scheduleBucket = normalizedSchedule.scheduleBucket;
		} else if (intent === 'publish_now') {
			status = 'publishing';
			publishAttempts = 1;
		}

		const existingMeta =
			post?.meta_publish_results &&
			typeof post.meta_publish_results === 'object' &&
			!Array.isArray(post.meta_publish_results)
				? { ...post.meta_publish_results }
				: {};
		delete existingMeta.last_error;

		/** @type {Record<string, any>} */
		const patch = {
			updated_by: auth.userId,
			status,
			post_target: postTarget,
			platforms: requestedPlatforms,
			caption,
			ai_prompt: aiPrompt,
			ai_add_page_text: aiAddPageText,
			content_library_item_id: contentLibraryItemId,
			media,
			scheduled_for: scheduledFor,
			schedule_bucket: scheduleBucket,
			publish_attempts: publishAttempts,
			last_publish_error: null,
			meta_publish_results: {
				...existingMeta,
				updated_via: 'social_dashboard',
				intent
			}
		};
		if (body.title !== undefined) {
			patch.title = cleanSocialText(body.title, 200) || null;
		}

		const updatedPost = await updateGroupSocialPost(
			auth.serviceSupabase,
			auth.group.id,
			post.id,
			patch,
			{ allowedStatuses: EDITABLE_STATUSES }
		);
		if (!updatedPost) {
			return json(
				{ error: 'Post is currently publishing or no longer editable. Refresh and try again.' },
				{ status: 409 }
			);
		}

		if (intent !== 'publish_now') {
			return {
				data: serializeSocialPost(updatedPost),
				schedule_bucket: scheduleBucket ? scheduleBucket.toISOString() : null
			};
		}

		const publishResult = await publishSingleGroupSocialPost(auth.serviceSupabase, {
			groupId: auth.group.id,
			postId: updatedPost.id,
			post: updatedPost,
			requestedBy: auth.userId
		});

		return buildSocialPublishResponse(publishResult, { serializePost: true });
	}
});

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
