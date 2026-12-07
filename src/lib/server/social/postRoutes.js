import { json } from '@sveltejs/kit';
import {
	getGroupSocialPostById,
	serializeSocialPost,
	updateGroupSocialPost
} from '#lib/server/social/db';
import { isManagedSocialMediaUrl } from '#lib/server/social/media';
import { validatePlatformPostPayload } from '#lib/server/social/meta/permissions';
import { requireGroupSocialManager } from '#lib/server/social/permissions';
import { publishSingleGroupSocialPost } from '#lib/server/social/publish';
import { cleanSocialText, SOCIAL_MAX_PUBLISH_ATTEMPTS } from '#lib/server/social/types';

/**
 * @typedef {{
 *   ok: true,
 *   accessToken: string,
 *   user: any,
 *   userId: string,
 *   isAdmin: boolean,
 *   requestSupabase: any,
 *   serviceSupabase: any,
 *   group: any,
 *   claimed: boolean,
 *   managerRoles: string[]
 * }} AuthorizedGroupSocialManager
 */

/**
 * @param {unknown} value
 * @param {string} name
 */
function assertNonEmptyString(value, name) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError(`${name} must be a non-empty string.`);
	}
}

/**
 * @param {unknown} value
 * @param {string} name
 */
function assertPositiveInteger(value, name) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
		throw new TypeError(`${name} must be a positive integer.`);
	}
}

/**
 * @param {unknown} value
 * @returns {Set<string>}
 */
function normalizeAllowedStatuses(value) {
	if (!(value instanceof Set) && !Array.isArray(value)) {
		throw new TypeError('allowedStatuses must be a non-empty Set or Array of status strings.');
	}
	/** @type {Set<string>} */
	const normalized = new Set();
	for (const entry of value) {
		assertNonEmptyString(entry, 'allowedStatuses entry');
		normalized.add(/** @type {string} */ (entry));
	}
	if (normalized.size === 0) {
		throw new TypeError('allowedStatuses must contain at least one status.');
	}
	return normalized;
}

/**
 * Validate requested social platforms, platform-specific payload constraints,
 * and managed media URLs for scheduling or publishing a social post.
 *
 * @param {{
 *   requestedPlatforms: string[],
 *   connectedPlatforms: Set<string>,
 *   media: Array<Record<string, any>>,
 *   caption: string,
 *   postTarget: string
 * }} options
 * @returns {string | null}
 */
export function validateRequestedPlatforms({
	requestedPlatforms,
	connectedPlatforms,
	media,
	caption,
	postTarget
}) {
	if (!requestedPlatforms.length) {
		return 'Select at least one connected platform.';
	}

	for (const platform of requestedPlatforms) {
		if (!connectedPlatforms.has(platform)) {
			return `${platform} is not connected.`;
		}
		const validation = validatePlatformPostPayload(
			platform,
			/** @type {any} */ ({ media, caption, postTarget })
		);
		if (!validation.ok) {
			return validation.errors[0] || `Post payload is invalid for ${platform}.`;
		}
	}
	for (const item of media) {
		const mediaUrl = cleanSocialText(item?.url, 2000);
		if (!isManagedSocialMediaUrl(mediaUrl, { strictOrigin: false })) {
			return 'Media must be uploaded through the 3FP social uploader.';
		}
	}
	return null;
}

/**
 * Authorize a group social manager for a route event, returning an HTTP error
 * response when unauthenticated, not found, or forbidden.
 *
 * @param {{ cookies?: any, params?: Record<string, any> } | null | undefined} event
 * @param {{
 *   requireGroupSocialManager?: (cookies: any, groupSlug: string) => Promise<any>
 * }} [dependencies]
 * @returns {Promise<
 *   | { ok: true, auth: AuthorizedGroupSocialManager, response: null }
 *   | { ok: false, auth: null, response: Response }
 * >}
 */
export async function authorizeGroupSocialManager(event, dependencies = {}) {
	const requireGroupSocialManagerFn =
		dependencies.requireGroupSocialManager ?? requireGroupSocialManager;
	const auth = await requireGroupSocialManagerFn(event?.cookies, event?.params?.slug || '');
	if (!auth?.ok) {
		return {
			ok: false,
			auth: null,
			response: json({ error: auth?.error || 'Forbidden' }, { status: auth?.status || 403 })
		};
	}

	return {
		ok: true,
		auth,
		response: null
	};
}

/**
 * Format the JSON HTTP response for `publishSingleGroupSocialPost` results.
 *
 * When `serializePost` is `true` (`publish` and `retry` routes), `result.post`
 * is passed through `serializeSocialPost`, coercing omitted early-failure posts
 * to `data: null`. When `serializePost` is `false` (`posts/+server.js`),
 * `result.post` is passed through raw so omitted posts drop `data` in JSON.
 *
 * @param {any} result
 * @param {{
 *   failureMessage?: string,
 *   serializePost?: boolean
 * }} [options]
 * @param {{
 *   serializeSocialPost?: (post: any) => any
 * }} [dependencies]
 * @returns {Response}
 */
export function buildSocialPublishResponse(
	result,
	{ failureMessage = 'Publish failed.', serializePost = true } = {},
	dependencies = {}
) {
	assertNonEmptyString(failureMessage, 'failureMessage');
	if (typeof serializePost !== 'boolean') {
		throw new TypeError('serializePost must be a boolean.');
	}

	const serializeSocialPostFn = dependencies.serializeSocialPost ?? serializeSocialPost;
	const data = serializePost ? serializeSocialPostFn(result?.post) : result?.post;

	if (!result?.ok && !result?.partial) {
		return json(
			{
				error: failureMessage,
				data,
				results: result?.results
			},
			{ status: 500 }
		);
	}

	return json({
		data,
		partial: result?.partial === true,
		results: result?.results
	});
}

/**
 * Create a SvelteKit route handler that authorizes a group social manager,
 * loads the target social post, validates its status, and runs a post action.
 *
 * @param {{
 *   allowedStatuses: Set<string> | string[],
 *   formatStatusError: (status: any, post: any) => string,
 *   errorLabel: string,
 *   errorMessage: string,
 *   runAction: (context: {
 *     auth: AuthorizedGroupSocialManager,
 *     post: any,
 *     event: any,
 *     dependencies: Record<string, any>
 *   }) => Promise<Response | Record<string, any>> | Response | Record<string, any>
 * }} options
 * @param {{
 *   authorizeGroupSocialManager?: (event: any, dependencies?: any) => Promise<any>,
 *   requireGroupSocialManager?: (cookies: any, groupSlug: string) => Promise<any>,
 *   getGroupSocialPostById?: (supabase: any, groupId: any, postId: any) => Promise<any>,
 *   [key: string]: any
 * }} [dependencies]
 */
export function createSocialPostActionHandler(options, dependencies = {}) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Route factory options object is required.');
	}

	const { allowedStatuses, formatStatusError, errorLabel, errorMessage, runAction } = options;
	const allowedStatusSet = normalizeAllowedStatuses(allowedStatuses);

	if (typeof formatStatusError !== 'function') {
		throw new TypeError('formatStatusError callback function is required.');
	}
	assertNonEmptyString(errorLabel, 'errorLabel');
	assertNonEmptyString(errorMessage, 'errorMessage');
	if (typeof runAction !== 'function') {
		throw new TypeError('runAction callback function is required.');
	}

	const authorizeManagerFn =
		dependencies.authorizeGroupSocialManager ??
		((event) => authorizeGroupSocialManager(event, dependencies));
	const getGroupSocialPostByIdFn = dependencies.getGroupSocialPostById ?? getGroupSocialPostById;

	/** @param {any} event */
	return async function handleSocialPostAction(event) {
		try {
			const authResult = await authorizeManagerFn(event);
			if (!authResult.ok) {
				return authResult.response;
			}
			const { auth } = authResult;

			const post = await getGroupSocialPostByIdFn(
				auth.serviceSupabase,
				auth.group.id,
				event?.params?.postId || ''
			);
			if (!post) return json({ error: 'Post not found.' }, { status: 404 });

			if (!allowedStatusSet.has(post.status)) {
				return json({ error: formatStatusError(post.status, post) }, { status: 400 });
			}

			const actionResult = await runAction({
				auth,
				post,
				event,
				dependencies
			});
			return actionResult instanceof Response ? actionResult : json(actionResult);
		} catch (error) {
			console.error(errorLabel, error);
			return json({ error: error?.message || errorMessage }, { status: 500 });
		}
	};
}

/**
 * Create a SvelteKit `POST` handler for publishing or retrying a group social
 * post (`[postId]/publish` and `[postId]/retry`).
 *
 * @param {{
 *   allowedStatuses: Set<string> | string[],
 *   formatStatusError: (status: any, post: any) => string,
 *   failureMessage?: string,
 *   serializePost?: boolean,
 *   maxPublishAttempts?: number,
 *   errorLabel: string,
 *   errorMessage: string
 * }} options
 * @param {{
 *   authorizeGroupSocialManager?: (event: any, dependencies?: any) => Promise<any>,
 *   requireGroupSocialManager?: (cookies: any, groupSlug: string) => Promise<any>,
 *   getGroupSocialPostById?: (supabase: any, groupId: any, postId: any) => Promise<any>,
 *   updateGroupSocialPost?: (supabase: any, groupId: any, postId: any, patch?: any) => Promise<any>,
 *   publishSingleGroupSocialPost?: (supabase: any, options?: any) => Promise<any>,
 *   serializeSocialPost?: (post: any) => any
 * }} [dependencies]
 */
export function createSocialPostPublishHandler(options, dependencies = {}) {
	if (!options || typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('Route factory options object is required.');
	}

	const {
		allowedStatuses,
		formatStatusError,
		failureMessage = 'Publish failed.',
		serializePost = true,
		maxPublishAttempts = SOCIAL_MAX_PUBLISH_ATTEMPTS,
		errorLabel,
		errorMessage
	} = options;

	assertNonEmptyString(failureMessage, 'failureMessage');
	if (typeof serializePost !== 'boolean') {
		throw new TypeError('serializePost must be a boolean.');
	}
	assertPositiveInteger(maxPublishAttempts, 'maxPublishAttempts');

	const updateGroupSocialPostFn = dependencies.updateGroupSocialPost ?? updateGroupSocialPost;
	const publishSingleGroupSocialPostFn =
		dependencies.publishSingleGroupSocialPost ?? publishSingleGroupSocialPost;

	return createSocialPostActionHandler(
		{
			allowedStatuses,
			formatStatusError,
			errorLabel,
			errorMessage,
			async runAction({ auth, post }) {
				const currentAttempts = Number(post.publish_attempts || 0);
				if (currentAttempts >= maxPublishAttempts) {
					return json({ error: 'Post reached max publish attempts.' }, { status: 400 });
				}

				const staged = await updateGroupSocialPostFn(auth.serviceSupabase, auth.group.id, post.id, {
					status: 'publishing',
					updated_by: auth.userId,
					publish_attempts: currentAttempts + 1,
					last_publish_error: null
				});

				const result = await publishSingleGroupSocialPostFn(auth.serviceSupabase, {
					groupId: auth.group.id,
					postId: post.id,
					post: staged,
					requestedBy: auth.userId
				});

				return buildSocialPublishResponse(
					result,
					{
						failureMessage,
						serializePost
					},
					dependencies
				);
			}
		},
		dependencies
	);
}
