import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role-key";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const {
	authorizeGroupSocialManager,
	buildSocialPublishResponse,
	createSocialPostActionHandler,
	createSocialPostPublishHandler
} = await import('./social/postRoutes.js');
const { deleteGroupSocialPost, serializeSocialPost, updateGroupSocialPost } =
	await import('./social/db.js');
const { SOCIAL_MAX_PUBLISH_ATTEMPTS } = await import('./social/types.js');

const postsCollectionRoute = await import('../../routes/api/groups/[slug]/social/posts/+server.js');
const postDeleteRoute =
	await import('../../routes/api/groups/[slug]/social/posts/[postId]/+server.js');
const postPublishRoute =
	await import('../../routes/api/groups/[slug]/social/posts/[postId]/publish/+server.js');
const postRetryRoute =
	await import('../../routes/api/groups/[slug]/social/posts/[postId]/retry/+server.js');
const postCancelRoute =
	await import('../../routes/api/groups/[slug]/social/posts/[postId]/cancel/+server.js');

/**
 * @param {Record<string, any>} [overrides]
 */
function createAuthContext(overrides = {}) {
	return {
		ok: /** @type {const} */ (true),
		accessToken: 'token-123',
		user: { id: 'manager-1' },
		userId: 'manager-1',
		isAdmin: false,
		requestSupabase: { kind: 'request' },
		serviceSupabase: { kind: 'service' },
		group: { id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' },
		claimed: true,
		managerRoles: ['owner', 'admin'],
		...overrides
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function createEvent(overrides = {}) {
	return {
		cookies: {
			get() {
				return null;
			}
		},
		params: {
			slug: 'phx-riders',
			postId: 'post-99'
		},
		...overrides
	};
}

/**
 * @param {Record<string, any>} [overrides]
 */
function createRawPost(overrides = {}) {
	return {
		id: 'post-99',
		group_id: 'group-42',
		status: 'draft',
		post_target: 'STORY',
		platforms: ['FACEBOOK', 'facebook', 'invalid'],
		caption: 'Morning loop at 7am',
		ai_add_page_text: 1,
		content_library_item_id: '',
		media: null,
		meta_publish_results: null,
		publish_attempts: 0,
		last_publish_error: 'Previous error',
		...overrides
	};
}

test('factory builders validate required options cleanly', () => {
	assert.throws(() => createSocialPostActionHandler(/** @type {any} */ (null)), /options object/);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: /** @type {any} */ ('draft'),
				formatStatusError: () => 'bad',
				errorLabel: 'label',
				errorMessage: 'msg',
				runAction: () => ({})
			}),
		/allowedStatuses/
	);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: [],
				formatStatusError: () => 'bad',
				errorLabel: 'label',
				errorMessage: 'msg',
				runAction: () => ({})
			}),
		/at least one status/
	);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: ['draft'],
				formatStatusError: /** @type {any} */ (null),
				errorLabel: 'label',
				errorMessage: 'msg',
				runAction: () => ({})
			}),
		/formatStatusError/
	);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				errorLabel: '',
				errorMessage: 'msg',
				runAction: () => ({})
			}),
		/errorLabel/
	);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				errorLabel: 'label',
				errorMessage: '',
				runAction: () => ({})
			}),
		/errorMessage/
	);
	assert.throws(
		() =>
			createSocialPostActionHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				errorLabel: 'label',
				errorMessage: 'msg',
				runAction: /** @type {any} */ (null)
			}),
		/runAction/
	);

	assert.throws(() => createSocialPostPublishHandler(/** @type {any} */ (null)), /options object/);
	assert.throws(
		() =>
			createSocialPostPublishHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				failureMessage: '   ',
				errorLabel: 'label',
				errorMessage: 'msg'
			}),
		/failureMessage/
	);
	assert.throws(
		() =>
			createSocialPostPublishHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				serializePost: /** @type {any} */ ('yes'),
				errorLabel: 'label',
				errorMessage: 'msg'
			}),
		/serializePost/
	);
	assert.throws(
		() =>
			createSocialPostPublishHandler({
				allowedStatuses: ['draft'],
				formatStatusError: () => 'bad',
				maxPublishAttempts: 0,
				errorLabel: 'label',
				errorMessage: 'msg'
			}),
		/maxPublishAttempts/
	);
});

test('authorizeGroupSocialManager preserves 401/403/404 guards and defaults null or partial auth results to 403 Forbidden', async () => {
	/** @type {Array<{ cookies: any, slug: string }>} */
	const calls = [];
	const cookies = { get: () => 'cookie-val' };

	// 401 unauthenticated
	{
		const result = await authorizeGroupSocialManager(
			{ cookies, params: { slug: 'phx-riders' } },
			{
				async requireGroupSocialManager(receivedCookies, receivedSlug) {
					calls.push({ cookies: receivedCookies, slug: receivedSlug });
					return { ok: false, status: 401, error: 'Authentication required.' };
				}
			}
		);
		assert.equal(result.ok, false);
		assert.equal(result.auth, null);
		assert.equal(result.response.status, 401);
		assert.deepEqual(await result.response.json(), { error: 'Authentication required.' });
		assert.deepEqual(calls, [{ cookies, slug: 'phx-riders' }]);
	}

	// 404 group not found with missing params.slug defaulting to empty string
	{
		let capturedSlug = 'unset';
		const result = await authorizeGroupSocialManager(
			{ cookies, params: {} },
			{
				async requireGroupSocialManager(_cookies, receivedSlug) {
					capturedSlug = receivedSlug;
					return { ok: false, status: 404, error: 'Group not found.' };
				}
			}
		);
		assert.equal(capturedSlug, '');
		assert.equal(result.ok, false);
		assert.equal(result.response.status, 404);
		assert.deepEqual(await result.response.json(), { error: 'Group not found.' });
	}

	// 403 explicit message
	{
		const result = await authorizeGroupSocialManager(createEvent(), {
			async requireGroupSocialManager() {
				return {
					ok: false,
					status: 403,
					error: 'You do not have permission to manage this group social dashboard.'
				};
			}
		});
		assert.equal(result.ok, false);
		assert.equal(result.response.status, 403);
		assert.deepEqual(await result.response.json(), {
			error: 'You do not have permission to manage this group social dashboard.'
		});
	}

	// Null or partial auth results default to 403 Forbidden
	for (const malformedAuth of [
		null,
		undefined,
		{},
		{ ok: false },
		{ ok: false, error: '', status: 0 }
	]) {
		const result = await authorizeGroupSocialManager(createEvent(), {
			async requireGroupSocialManager() {
				return /** @type {any} */ (malformedAuth);
			}
		});
		assert.equal(result.ok, false);
		assert.equal(result.auth, null);
		assert.equal(result.response.status, 403);
		assert.deepEqual(await result.response.json(), { error: 'Forbidden' });
	}

	// Authorized manager pass-through
	{
		const expectedAuth = createAuthContext();
		const result = await authorizeGroupSocialManager(createEvent(), {
			async requireGroupSocialManager() {
				return expectedAuth;
			}
		});
		assert.equal(result.ok, true);
		assert.equal(result.response, null);
		assert.equal(result.auth, expectedAuth);
	}
});

test('buildSocialPublishResponse preserves serializePost: true vs false envelopes across early, full, and partial failures', async () => {
	// Early failure omitting post and results:
	// - serializePost: true returns data: null
	// - serializePost: false omits data
	const earlyFailure = { ok: false, error: 'No target platforms were selected.' };

	const serializedEarlyRes = buildSocialPublishResponse(earlyFailure, {
		failureMessage: 'Publish failed.',
		serializePost: true
	});
	assert.equal(serializedEarlyRes.status, 500);
	assert.deepEqual(await serializedEarlyRes.json(), {
		error: 'Publish failed.',
		data: null
	});

	const rawEarlyRes = buildSocialPublishResponse(earlyFailure, {
		failureMessage: 'Publish failed.',
		serializePost: false
	});
	assert.equal(rawEarlyRes.status, 500);
	const rawEarlyBody = await rawEarlyRes.json();
	assert.deepEqual(rawEarlyBody, {
		error: 'Publish failed.'
	});
	assert.equal(Object.hasOwn(rawEarlyBody, 'data'), false);

	// Full platform failure with unserialized vs pre-serialized post
	const rawPost = createRawPost({ status: 'failed' });
	const platformFailure = {
		ok: false,
		partial: false,
		post: rawPost,
		results: { facebook: { ok: false, error: 'Token expired' } }
	};

	const retryFailureRes = buildSocialPublishResponse(platformFailure, {
		failureMessage: 'Retry publish failed.',
		serializePost: true
	});
	assert.equal(retryFailureRes.status, 500);
	assert.deepEqual(await retryFailureRes.json(), {
		error: 'Retry publish failed.',
		data: serializeSocialPost(rawPost),
		results: { facebook: { ok: false, error: 'Token expired' } }
	});

	const rawFailureRes = buildSocialPublishResponse(platformFailure, {
		serializePost: false
	});
	assert.equal(rawFailureRes.status, 500);
	assert.deepEqual(await rawFailureRes.json(), {
		error: 'Publish failed.',
		data: rawPost,
		results: { facebook: { ok: false, error: 'Token expired' } }
	});

	// Partial failure returns HTTP 200 with partial: true
	const partialResult = {
		ok: false,
		partial: true,
		post: rawPost,
		results: {
			facebook: { ok: true, meta_id: 'fb-1' },
			instagram: { ok: false, error: 'Media failed' }
		}
	};
	const partialSerializedRes = buildSocialPublishResponse(partialResult, {
		failureMessage: 'Publish failed.',
		serializePost: true
	});
	assert.equal(partialSerializedRes.status, 200);
	assert.deepEqual(await partialSerializedRes.json(), {
		data: serializeSocialPost(rawPost),
		partial: true,
		results: partialResult.results
	});

	const partialRawRes = buildSocialPublishResponse(partialResult, {
		serializePost: false
	});
	assert.equal(partialRawRes.status, 200);
	assert.deepEqual(await partialRawRes.json(), {
		data: rawPost,
		partial: true,
		results: partialResult.results
	});

	// Full success returns HTTP 200 with partial: false even when result.partial is undefined
	const fullSuccess = {
		ok: true,
		post: rawPost,
		results: { facebook: { ok: true, meta_id: 'fb-1' } }
	};
	const successRes = buildSocialPublishResponse(fullSuccess, { serializePost: true });
	assert.equal(successRes.status, 200);
	assert.deepEqual(await successRes.json(), {
		data: serializeSocialPost(rawPost),
		partial: false,
		results: { facebook: { ok: true, meta_id: 'fb-1' } }
	});
});

test('createSocialPostPublishHandler enforces auth, 404, status guards, 3-attempt cap, staging order, and error labels', async (t) => {
	/** @type {any[][]} */
	const loggedErrors = [];
	t.mock.method(console, 'error', (...args) => {
		loggedErrors.push(args);
	});

	const publishOptions = {
		allowedStatuses: new Set(['draft', 'scheduled', 'queued', 'failed', 'cancelled']),
		formatStatusError: (/** @type {string} */ status) =>
			`Post status '${status}' cannot be published now.`,
		failureMessage: 'Publish failed.',
		serializePost: true,
		errorLabel: 'Unable to publish social post now',
		errorMessage: 'Unable to publish post.'
	};

	const retryOptions = {
		allowedStatuses: new Set(['failed']),
		formatStatusError: (/** @type {string} */ status) =>
			`Post status '${status}' is not retryable.`,
		failureMessage: 'Retry publish failed.',
		serializePost: true,
		errorLabel: 'Unable to retry social post publish',
		errorMessage: 'Unable to retry publish.'
	};

	// 1. Auth guard short-circuits before post lookup
	{
		let lookupCalled = false;
		const handler = createSocialPostPublishHandler(publishOptions, {
			async requireGroupSocialManager() {
				return { ok: false, status: 401, error: 'Authentication required.' };
			},
			async getGroupSocialPostById() {
				lookupCalled = true;
				return null;
			}
		});
		const res = await handler(createEvent());
		assert.equal(res.status, 401);
		assert.deepEqual(await res.json(), { error: 'Authentication required.' });
		assert.equal(lookupCalled, false);
	}

	// 2. Missing post returns 404 and defaults missing postId param to ''
	{
		/** @type {any[]} */
		const lookupArgs = [];
		const auth = createAuthContext();
		const handler = createSocialPostPublishHandler(publishOptions, {
			async requireGroupSocialManager() {
				return auth;
			},
			async getGroupSocialPostById(supabase, groupId, postId) {
				lookupArgs.push([supabase, groupId, postId]);
				return null;
			}
		});
		const res = await handler(createEvent({ params: { slug: 'phx-riders' } }));
		assert.equal(res.status, 404);
		assert.deepEqual(await res.json(), { error: 'Post not found.' });
		assert.deepEqual(lookupArgs, [[auth.serviceSupabase, 'group-42', '']]);
	}

	// 3. Status guards reject disallowed statuses for publish and retry before staging
	{
		let updateCalled = false;
		const publishHandler = createSocialPostPublishHandler(publishOptions, {
			async requireGroupSocialManager() {
				return createAuthContext();
			},
			async getGroupSocialPostById() {
				return createRawPost({ status: 'published' });
			},
			async updateGroupSocialPost() {
				updateCalled = true;
				return null;
			}
		});
		const pubRes = await publishHandler(createEvent());
		assert.equal(pubRes.status, 400);
		assert.deepEqual(await pubRes.json(), {
			error: "Post status 'published' cannot be published now."
		});
		assert.equal(updateCalled, false);

		const retryHandler = createSocialPostPublishHandler(retryOptions, {
			async requireGroupSocialManager() {
				return createAuthContext();
			},
			async getGroupSocialPostById() {
				return createRawPost({ status: 'draft' });
			},
			async updateGroupSocialPost() {
				updateCalled = true;
				return null;
			}
		});
		const retryRes = await retryHandler(createEvent());
		assert.equal(retryRes.status, 400);
		assert.deepEqual(await retryRes.json(), {
			error: "Post status 'draft' is not retryable."
		});
		assert.equal(updateCalled, false);
	}

	// 4. Attempt cap (>= SOCIAL_MAX_PUBLISH_ATTEMPTS) rejects with 400 before staging 'publishing'
	assert.equal(SOCIAL_MAX_PUBLISH_ATTEMPTS, 3);
	for (const attempts of [3, 4]) {
		let updateCalled = false;
		let publishCalled = false;
		const handler = createSocialPostPublishHandler(publishOptions, {
			async requireGroupSocialManager() {
				return createAuthContext();
			},
			async getGroupSocialPostById() {
				return createRawPost({ status: 'failed', publish_attempts: attempts });
			},
			async updateGroupSocialPost() {
				updateCalled = true;
				return null;
			},
			async publishSingleGroupSocialPost() {
				publishCalled = true;
				return { ok: true };
			}
		});
		const res = await handler(createEvent());
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), { error: 'Post reached max publish attempts.' });
		assert.equal(updateCalled, false);
		assert.equal(publishCalled, false);
	}

	// 5. Staging order: stages 'publishing' + increments publish_attempts (2 -> 3) + clears last_publish_error BEFORE publishSingleGroupSocialPost receives staged post
	{
		/** @type {string[]} */
		const steps = [];
		const auth = createAuthContext();
		const initialPost = createRawPost({
			id: 'post-77',
			status: 'failed',
			publish_attempts: 2,
			last_publish_error: 'Temporary timeout'
		});
		const stagedPost = {
			...initialPost,
			status: 'publishing',
			updated_by: auth.userId,
			publish_attempts: 3,
			last_publish_error: null
		};
		const finalPost = {
			...stagedPost,
			status: 'published',
			platforms: ['facebook']
		};

		const retryHandler = createSocialPostPublishHandler(retryOptions, {
			async requireGroupSocialManager() {
				steps.push('auth');
				return auth;
			},
			async getGroupSocialPostById() {
				steps.push('lookup');
				return initialPost;
			},
			async updateGroupSocialPost(supabase, groupId, postId, patch) {
				steps.push('stage');
				assert.equal(supabase, auth.serviceSupabase);
				assert.equal(groupId, 'group-42');
				assert.equal(postId, 'post-77');
				assert.deepEqual(patch, {
					status: 'publishing',
					updated_by: 'manager-1',
					publish_attempts: 3,
					last_publish_error: null
				});
				return stagedPost;
			},
			async publishSingleGroupSocialPost(supabase, call) {
				steps.push('publish');
				assert.equal(supabase, auth.serviceSupabase);
				assert.deepEqual(call, {
					groupId: 'group-42',
					postId: 'post-77',
					post: stagedPost,
					requestedBy: 'manager-1'
				});
				return {
					ok: true,
					partial: false,
					post: finalPost,
					results: { facebook: { ok: true, meta_id: 'fb-77' } }
				};
			}
		});

		const res = await retryHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-77' } })
		);
		assert.equal(res.status, 200);
		assert.deepEqual(steps, ['auth', 'lookup', 'stage', 'publish']);
		assert.deepEqual(await res.json(), {
			data: serializeSocialPost(finalPost),
			partial: false,
			results: { facebook: { ok: true, meta_id: 'fb-77' } }
		});
	}

	// 6. Exception handling preserves console.error labels, error.message, and 500 fallback strings
	{
		const boom = new Error('Database connection lost');
		const handlerWithMessage = createSocialPostPublishHandler(publishOptions, {
			async requireGroupSocialManager() {
				throw boom;
			}
		});
		const res1 = await handlerWithMessage(createEvent());
		assert.equal(res1.status, 500);
		assert.deepEqual(await res1.json(), { error: 'Database connection lost' });
		assert.equal(loggedErrors.length, 1);
		assert.equal(loggedErrors[0][0], 'Unable to publish social post now');
		assert.equal(loggedErrors[0][1], boom);

		const emptyErr = new Error('');
		const handlerFallback = createSocialPostPublishHandler(retryOptions, {
			async requireGroupSocialManager() {
				throw emptyErr;
			}
		});
		const res2 = await handlerFallback(createEvent());
		assert.equal(res2.status, 500);
		assert.deepEqual(await res2.json(), { error: 'Unable to retry publish.' });
		assert.equal(loggedErrors.length, 2);
		assert.equal(loggedErrors[1][0], 'Unable to retry social post publish');
		assert.equal(loggedErrors[1][1], emptyErr);
	}
});

test('createSocialPostActionHandler preserves cancel and delete status guards, envelopes, and 500 fallbacks', async (t) => {
	/** @type {any[][]} */
	const loggedErrors = [];
	t.mock.method(console, 'error', (...args) => {
		loggedErrors.push(args);
	});

	// Cancel handler behavior
	{
		/** @type {any[]} */
		const updateCalls = [];
		const cancelHandler = createSocialPostActionHandler(
			{
				allowedStatuses: new Set(['scheduled', 'queued']),
				formatStatusError: (status) => `Post status '${status}' cannot be cancelled.`,
				errorLabel: 'Unable to cancel social post',
				errorMessage: 'Unable to cancel post.',
				async runAction({ auth, post }) {
					updateCalls.push({ groupId: auth.group.id, postId: post.id, userId: auth.userId });
					const updated = {
						...post,
						status: 'cancelled',
						updated_by: auth.userId,
						last_publish_error: null
					};
					return { data: serializeSocialPost(updated) };
				}
			},
			{
				async requireGroupSocialManager() {
					return createAuthContext();
				},
				async getGroupSocialPostById(_supabase, _groupId, postId) {
					if (postId === 'post-draft') return createRawPost({ id: 'post-draft', status: 'draft' });
					return createRawPost({ id: 'post-queued', status: 'queued' });
				}
			}
		);

		const badStatus = await cancelHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-draft' } })
		);
		assert.equal(badStatus.status, 400);
		assert.deepEqual(await badStatus.json(), {
			error: "Post status 'draft' cannot be cancelled."
		});
		assert.equal(updateCalls.length, 0);

		const okCancel = await cancelHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-queued' } })
		);
		assert.equal(okCancel.status, 200);
		const cancelPayload = await okCancel.json();
		assert.equal(cancelPayload.data.id, 'post-queued');
		assert.equal(cancelPayload.data.status, 'cancelled');
		assert.deepEqual(cancelPayload.data.platforms, ['facebook']);
		assert.equal(cancelPayload.data.post_target, 'story');
		assert.deepEqual(updateCalls, [
			{ groupId: 'group-42', postId: 'post-queued', userId: 'manager-1' }
		]);
	}

	// Delete handler behavior + 500 fallback
	{
		/** @type {string[]} */
		const deletedIds = [];
		const deleteHandler = createSocialPostActionHandler(
			{
				allowedStatuses: new Set(['draft', 'scheduled']),
				formatStatusError: (status) => `Post status '${status}' cannot be deleted.`,
				errorLabel: 'Unable to delete social post',
				errorMessage: 'Unable to delete post.',
				async runAction({ post }) {
					if (post.id === 'post-explode') {
						throw {};
					}
					deletedIds.push(post.id);
					return { data: serializeSocialPost(post), deleted: true };
				}
			},
			{
				async requireGroupSocialManager() {
					return createAuthContext();
				},
				async getGroupSocialPostById(_supabase, _groupId, postId) {
					if (postId === 'post-failed') {
						return createRawPost({ id: 'post-failed', status: 'failed' });
					}
					return createRawPost({ id: postId, status: 'scheduled' });
				}
			}
		);

		const disallowed = await deleteHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-failed' } })
		);
		assert.equal(disallowed.status, 400);
		assert.deepEqual(await disallowed.json(), {
			error: "Post status 'failed' cannot be deleted."
		});

		const deletedRes = await deleteHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-sched' } })
		);
		assert.equal(deletedRes.status, 200);
		const deletedPayload = await deletedRes.json();
		assert.equal(deletedPayload.deleted, true);
		assert.equal(deletedPayload.data.id, 'post-sched');
		assert.deepEqual(deletedIds, ['post-sched']);

		const fallbackRes = await deleteHandler(
			createEvent({ params: { slug: 'phx-riders', postId: 'post-explode' } })
		);
		assert.equal(fallbackRes.status, 500);
		assert.deepEqual(await fallbackRes.json(), { error: 'Unable to delete post.' });
		assert.equal(loggedErrors.length, 1);
		assert.equal(loggedErrors[0][0], 'Unable to delete social post');
	}
});

test('all five social post +server.js route modules export expected handlers and enforce unauthenticated 401 guards', async () => {
	assert.equal(typeof postsCollectionRoute.GET, 'function');
	assert.equal(typeof postsCollectionRoute.POST, 'function');
	assert.equal(typeof postDeleteRoute.PATCH, 'function');
	assert.equal(typeof postDeleteRoute.PUT, 'function');
	assert.equal(typeof postDeleteRoute.DELETE, 'function');
	assert.equal(typeof postPublishRoute.POST, 'function');
	assert.equal(typeof postRetryRoute.POST, 'function');
	assert.equal(typeof postCancelRoute.POST, 'function');

	const unauthEvent = createEvent();

	const getPostsRes = await postsCollectionRoute.GET(
		/** @type {any} */ ({
			...unauthEvent,
			url: new URL('https://3fp.org/api/groups/phx-riders/social/posts')
		})
	);
	assert.equal(getPostsRes.status, 401);
	assert.deepEqual(await getPostsRes.json(), { error: 'Authentication required.' });

	const createPostRes = await postsCollectionRoute.POST(
		/** @type {any} */ ({
			...unauthEvent,
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ intent: 'save_draft', caption: 'Test' })
			})
		})
	);
	assert.equal(createPostRes.status, 401);
	assert.deepEqual(await createPostRes.json(), { error: 'Authentication required.' });

	for (const handler of [
		postDeleteRoute.PATCH,
		postDeleteRoute.PUT,
		postDeleteRoute.DELETE,
		postPublishRoute.POST,
		postRetryRoute.POST,
		postCancelRoute.POST
	]) {
		const res = await handler(/** @type {any} */ (unauthEvent));
		assert.equal(res.status, 401);
		assert.deepEqual(await res.json(), { error: 'Authentication required.' });
	}
});

test('refactored +server.js routes preserve status errors, early-failure envelopes, cancel, delete, and collection behaviors end-to-end', async (t) => {
	t.mock.method(console, 'info', () => {});
	t.mock.method(console, 'error', () => {});

	/** @type {Map<string, Record<string, any>>} */
	const postsById = new Map([
		[
			'post-pub-no-platforms',
			createRawPost({
				id: 'post-pub-no-platforms',
				status: 'draft',
				platforms: [],
				publish_attempts: 0
			})
		],
		[
			'post-retry-no-platforms',
			createRawPost({
				id: 'post-retry-no-platforms',
				status: 'failed',
				platforms: [],
				publish_attempts: 1
			})
		],
		[
			'post-retry-maxed',
			createRawPost({
				id: 'post-retry-maxed',
				status: 'failed',
				platforms: ['facebook'],
				publish_attempts: 3
			})
		],
		[
			'post-cancel-scheduled',
			createRawPost({
				id: 'post-cancel-scheduled',
				status: 'scheduled',
				platforms: ['facebook']
			})
		],
		[
			'post-delete-draft',
			createRawPost({
				id: 'post-delete-draft',
				status: 'draft',
				platforms: ['facebook']
			})
		]
	]);

	/** @type {Array<Record<string, any>>} */
	let activeAccounts = [
		{
			id: 'acct-fb',
			group_id: 'group-42',
			platform: 'facebook',
			status: 'active',
			account_name: 'PHX Riders FB'
		}
	];

	function jsonFetchResponse(payload, status = 200, extraHeaders = {}) {
		return new Response(JSON.stringify(payload), {
			status,
			headers: {
				'content-type': 'application/json',
				...extraHeaders
			}
		});
	}

	function notFoundObjectResponse() {
		return jsonFetchResponse(
			{
				code: 'PGRST116',
				details: 'The result contains 0 rows',
				hint: null,
				message: 'JSON object requested, multiple (or no) rows returned'
			},
			406
		);
	}

	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (
			init.method ||
			(typeof input === 'object' && 'method' in input && input.method) ||
			'GET'
		).toUpperCase();
		const headers = new Headers(
			init.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined)
		);
		const expectsSingleObject = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const rowOrMaybeArray = (/** @type {any} */ row) => {
			if (expectsSingleObject) {
				return row ? jsonFetchResponse(row) : notFoundObjectResponse();
			}
			return jsonFetchResponse(row ? [row] : []);
		};

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return rowOrMaybeArray({ admin: false });
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			const slugParam = reqUrl.searchParams.get('slug');
			if (slugParam === 'eq.phx-riders') {
				return rowOrMaybeArray({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' });
			}
			return rowOrMaybeArray(null);
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, {
					status: 200,
					headers: { 'content-range': '0-0/1' }
				});
			}
			return jsonFetchResponse([{ user_id: 'manager-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_accounts') {
			return jsonFetchResponse(activeAccounts);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			const idFilter = reqUrl.searchParams.get('id');
			const targetId = idFilter?.startsWith('eq.') ? idFilter.slice(3) : null;

			if (method === 'GET') {
				if (targetId) {
					return rowOrMaybeArray(postsById.get(targetId) ?? null);
				}
				return jsonFetchResponse(Array.from(postsById.values()));
			}
			if (method === 'POST') {
				const rawBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				const inserted = {
					id: 'post-created-now',
					...rawBody
				};
				postsById.set(inserted.id, inserted);
				return jsonFetchResponse(expectsSingleObject ? inserted : [inserted], 201);
			}
			if (method === 'PATCH' && targetId) {
				const existing = postsById.get(targetId);
				if (!existing) return rowOrMaybeArray(null);
				const patch = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				const updated = { ...existing, ...patch };
				postsById.set(targetId, updated);
				return rowOrMaybeArray(updated);
			}
			if (method === 'DELETE' && targetId) {
				const existing = postsById.get(targetId);
				postsById.delete(targetId);
				return rowOrMaybeArray(existing ?? null);
			}
		}

		throw new Error(`Unexpected fetch in test: ${method} ${reqUrl.href}`);
	});

	const authCookies = {
		get(/** @type {string} */ name) {
			return name === 'sb_session' ? JSON.stringify({ access_token: 'valid-jwt' }) : null;
		}
	};

	// 1. publish/+server.js early validation failure returns 500 with { error: 'Publish failed.', data: null }
	{
		const res = await postPublishRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-pub-no-platforms' }
			})
		);
		assert.equal(res.status, 500);
		assert.deepEqual(await res.json(), {
			error: 'Publish failed.',
			data: null
		});
		assert.equal(postsById.get('post-pub-no-platforms')?.publish_attempts, 1);
	}

	// 2. retry/+server.js early validation failure returns 500 with { error: 'Retry publish failed.', data: null }
	{
		const res = await postRetryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-retry-no-platforms' }
			})
		);
		assert.equal(res.status, 500);
		assert.deepEqual(await res.json(), {
			error: 'Retry publish failed.',
			data: null
		});
		assert.equal(postsById.get('post-retry-no-platforms')?.publish_attempts, 2);
	}

	// 3. retry/+server.js rejects at 3 attempts before incrementing
	{
		const res = await postRetryRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-retry-maxed' }
			})
		);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), { error: 'Post reached max publish attempts.' });
		assert.equal(postsById.get('post-retry-maxed')?.publish_attempts, 3);
	}

	// 4. cancel/+server.js cancels scheduled post and rejects already-cancelled post
	{
		const okRes = await postCancelRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-cancel-scheduled' }
			})
		);
		assert.equal(okRes.status, 200);
		const payload = await okRes.json();
		assert.equal(payload.data.status, 'cancelled');

		const repeatRes = await postCancelRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-cancel-scheduled' }
			})
		);
		assert.equal(repeatRes.status, 400);
		assert.deepEqual(await repeatRes.json(), {
			error: "Post status 'cancelled' cannot be cancelled."
		});
	}

	// 5. [postId]/+server.js DELETE removes draft post and returns { data, deleted: true }, then 404s
	{
		const delRes = await postDeleteRoute.DELETE(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-delete-draft' }
			})
		);
		assert.equal(delRes.status, 200);
		const delBody = await delRes.json();
		assert.equal(delBody.deleted, true);
		assert.equal(delBody.data.id, 'post-delete-draft');

		const missingRes = await postDeleteRoute.DELETE(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId: 'post-delete-draft' }
			})
		);
		assert.equal(missingRes.status, 404);
		assert.deepEqual(await missingRes.json(), { error: 'Post not found.' });
	}

	// 6. posts/+server.js GET lists serialized posts, and POST publish_now returns raw post envelope (500 when no active account at publish time, or omits data on early PNG media failure)
	{
		const listRes = await postsCollectionRoute.GET(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				url: new URL('https://3fp.org/api/groups/phx-riders/social/posts?limit=10')
			})
		);
		assert.equal(listRes.status, 200);
		const listBody = await listRes.json();
		assert.equal(Array.isArray(listBody.data), true);

		// Early failure in publish_now (unconvertible media URL path missing bucket segments): omits `data`
		const earlyPublishNowRes = await postsCollectionRoute.POST(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders' },
				request: new Request('https://3fp.org/api/groups/phx-riders/social/posts', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						intent: 'publish_now',
						caption: 'Hello world',
						platforms: ['facebook'],
						post_target: 'page',
						media: [
							{
								url: 'https://example.supabase.co/storage/v1/object/public/group-social-media/'
							}
						]
					})
				})
			})
		);
		assert.equal(earlyPublishNowRes.status, 500);
		const earlyPublishNowBody = await earlyPublishNowRes.json();
		assert.deepEqual(earlyPublishNowBody, { error: 'Publish failed.' });
		assert.equal(Object.hasOwn(earlyPublishNowBody, 'data'), false);

		// Missing group returns 404 via authorizeGroupSocialManager
		activeAccounts = [];
		const missingGroupRes = await postsCollectionRoute.GET(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'missing-group' },
				url: new URL('https://3fp.org/api/groups/missing-group/social/posts')
			})
		);
		assert.equal(missingGroupRes.status, 404);
		assert.deepEqual(await missingGroupRes.json(), { error: 'Group not found.' });
	}
});

test('PATCH and PUT on [postId]/+server.js update editable posts in place and reject published or publishing posts', async (t) => {
	t.mock.method(console, 'info', () => {});
	t.mock.method(console, 'error', () => {});

	const futureScheduleIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
	/** @type {Map<string, Record<string, any>>} */
	const postsById = new Map([
		[
			'post-edit-draft',
			createRawPost({
				id: 'post-edit-draft',
				status: 'draft',
				post_target: 'page',
				platforms: ['facebook'],
				caption: 'Initial draft caption'
			})
		],
		[
			'post-edit-published',
			createRawPost({
				id: 'post-edit-published',
				status: 'published',
				post_target: 'page',
				platforms: ['facebook']
			})
		],
		[
			'post-edit-publishing',
			createRawPost({
				id: 'post-edit-publishing',
				status: 'publishing',
				post_target: 'page',
				platforms: ['facebook']
			})
		]
	]);

	function jsonFetchResponse(payload, status = 200) {
		return new Response(JSON.stringify(payload), {
			status,
			headers: { 'content-type': 'application/json' }
		});
	}

	function notFoundObjectResponse() {
		return jsonFetchResponse(
			{
				code: 'PGRST116',
				details: 'The result contains 0 rows',
				hint: null,
				message: 'JSON object requested, multiple (or no) rows returned'
			},
			406
		);
	}

	t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
		const reqUrl = new URL(
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
		);
		const method = (
			init.method ||
			(typeof input === 'object' && 'method' in input && input.method) ||
			'GET'
		).toUpperCase();
		const headers = new Headers(
			init.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined)
		);
		const expectsSingleObject = (headers.get('accept') || '').includes(
			'application/vnd.pgrst.object+json'
		);
		const rowOrMaybeArray = (/** @type {any} */ row) =>
			expectsSingleObject
				? row
					? jsonFetchResponse(row)
					: notFoundObjectResponse()
				: jsonFetchResponse(row ? [row] : []);

		if (reqUrl.pathname === '/auth/v1/user') {
			return jsonFetchResponse({ id: 'manager-1', email: 'manager@3fp.org' });
		}
		if (reqUrl.pathname === '/rest/v1/profiles') {
			return rowOrMaybeArray({ admin: false });
		}
		if (reqUrl.pathname === '/rest/v1/groups') {
			return rowOrMaybeArray({ id: 'group-42', slug: 'phx-riders', name: 'PHX Riders' });
		}
		if (reqUrl.pathname === '/rest/v1/group_members') {
			if (method === 'HEAD') {
				return new Response(null, { status: 200, headers: { 'content-range': '0-0/1' } });
			}
			return jsonFetchResponse([{ user_id: 'manager-1' }]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_accounts') {
			return jsonFetchResponse([
				{
					id: 'acct-fb',
					group_id: 'group-42',
					platform: 'facebook',
					status: 'active',
					account_name: 'PHX Riders FB'
				}
			]);
		}
		if (reqUrl.pathname === '/rest/v1/group_social_posts') {
			const idFilter = reqUrl.searchParams.get('id');
			const targetId = idFilter?.startsWith('eq.') ? idFilter.slice(3) : null;
			if (method === 'GET' && targetId) {
				return rowOrMaybeArray(postsById.get(targetId) ?? null);
			}
			if (method === 'PATCH' && targetId) {
				const existing = postsById.get(targetId);
				if (!existing) return rowOrMaybeArray(null);
				const patch = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				const updated = { ...existing, ...patch };
				postsById.set(targetId, updated);
				return rowOrMaybeArray(updated);
			}
		}

		throw new Error(`Unexpected fetch in PATCH/PUT test: ${method} ${reqUrl.href}`);
	});

	const authCookies = {
		get(/** @type {string} */ name) {
			return name === 'sb_session' ? JSON.stringify({ access_token: 'valid-jwt' }) : null;
		}
	};

	// PATCH updates draft in place without creating a second record
	const patchDraftRes = await postDeleteRoute.PATCH(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', postId: 'post-edit-draft' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts/post-edit-draft', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					intent: 'save_draft',
					caption: 'Updated draft caption',
					post_target: 'page',
					platforms: ['facebook']
				})
			})
		})
	);
	assert.equal(patchDraftRes.status, 200);
	const patchDraftBody = await patchDraftRes.json();
	assert.equal(patchDraftBody.data.id, 'post-edit-draft');
	assert.equal(patchDraftBody.data.caption, 'Updated draft caption');
	assert.equal(patchDraftBody.data.status, 'draft');
	assert.equal(postsById.size, 3);

	// PUT reschedules the same post in place
	const putScheduleRes = await postDeleteRoute.PUT(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', postId: 'post-edit-draft' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts/post-edit-draft', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					intent: 'schedule',
					caption: 'Scheduled in place',
					post_target: 'page',
					platforms: ['facebook'],
					scheduled_for: futureScheduleIso
				})
			})
		})
	);
	assert.equal(putScheduleRes.status, 200);
	const putScheduleBody = await putScheduleRes.json();
	assert.equal(putScheduleBody.data.id, 'post-edit-draft');
	assert.equal(putScheduleBody.data.status, 'scheduled');
	assert.equal(typeof putScheduleBody.schedule_bucket, 'string');

	// Rejects published and publishing posts with 400
	for (const [postId, expectedStatus] of [
		['post-edit-published', 'published'],
		['post-edit-publishing', 'publishing']
	]) {
		const res = await postDeleteRoute.PATCH(
			/** @type {any} */ ({
				cookies: authCookies,
				params: { slug: 'phx-riders', postId },
				request: new Request(`https://3fp.org/api/groups/phx-riders/social/posts/${postId}`, {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ intent: 'save_draft', caption: 'Should fail' })
				})
			})
		);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), {
			error: `Post status '${expectedStatus}' cannot be edited.`
		});
	}

	// Returns 404 for unknown post
	const missingRes = await postDeleteRoute.PATCH(
		/** @type {any} */ ({
			cookies: authCookies,
			params: { slug: 'phx-riders', postId: 'does-not-exist' },
			request: new Request('https://3fp.org/api/groups/phx-riders/social/posts/does-not-exist', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ intent: 'save_draft', caption: 'Missing' })
			})
		})
	);
	assert.equal(missingRes.status, 404);
	assert.deepEqual(await missingRes.json(), { error: 'Post not found.' });
});

test('updateGroupSocialPost and deleteGroupSocialPost apply atomic allowedStatuses guards and return null on a lost race', async () => {
	/** @type {any[]} */
	const calls = [];
	/** @param {any} row */
	function fakeSupabase(row) {
		/** @type {any} */
		const query = {
			update: () => query,
			delete: () => query,
			eq: () => query,
			in: (/** @type {string} */ column, /** @type {string[]} */ values) => {
				calls.push([column, values]);
				return query;
			},
			select: () => query,
			maybeSingle: async () => ({ data: row, error: null })
		};
		return { from: () => query };
	}

	const statuses = ['draft', 'failed'];
	const options = { allowedStatuses: statuses };
	assert.deepEqual(
		await updateGroupSocialPost(fakeSupabase({ id: 'p1' }), 'g', 'p1', {}, options),
		{
			id: 'p1'
		}
	);
	assert.deepEqual(calls.pop(), ['status', statuses]);
	assert.equal(await updateGroupSocialPost(fakeSupabase(null), 'g', 'p1', {}, options), null);
	assert.equal(await deleteGroupSocialPost(fakeSupabase(null), 'g', 'p1', options), null);
	assert.deepEqual(await deleteGroupSocialPost(fakeSupabase({ id: 'p1' }), 'g', 'p1', options), {
		id: 'p1'
	});
	await assert.rejects(
		updateGroupSocialPost(fakeSupabase(null), 'g', 'p1', {}, { allowedStatuses: [] }),
		TypeError
	);
});
