import {
	createGroupSocialCommentReply,
	getGroupSocialCommentById,
	listGroupSocialAccounts,
	listGroupSocialComments,
	listGroupSocialPosts,
	setGroupSocialAccountStatus,
	upsertGroupSocialCommentsBatch
} from '#lib/server/social/db';
import {
	fetchConnectedAccountComments,
	replyToConnectedComment
} from '#lib/server/social/meta/comments';
import { extractFacebookPostImage } from '#lib/server/social/meta/normalize';
import { resolveMetaAccountAccessToken } from '#lib/server/social/meta/tokens';
import { cleanSocialText } from '#lib/server/social/types';

function isTokenInvalidError(error) {
	const text = cleanSocialText(error, 1000).toLowerCase();
	if (!text) return false;
	return (
		text.includes('invalid oauth') ||
		text.includes('invalid oauth 2.0 access token') ||
		text.includes('invalid access token') ||
		text.includes('error validating access token') ||
		text.includes('session has expired')
	);
}

function isPermissionsError(error) {
	const text = cleanSocialText(error, 1200).toLowerCase();
	if (!text) return false;
	return text.includes('permissions error') || text.includes('insufficient permission');
}

function platformName(platform) {
	return cleanSocialText(platform, 40).toLowerCase() === 'instagram' ? 'Instagram' : 'Facebook';
}

function buildMetaPostLookup(posts = []) {
	const lookup = new Map();
	for (const post of posts) {
		if (!post?.id) continue;
		const platforms = post?.meta_publish_results?.platforms;
		if (!platforms || typeof platforms !== 'object') continue;
		for (const [platform, result] of Object.entries(platforms)) {
			const normalizedPlatform = cleanSocialText(platform, 40).toLowerCase();
			if (!normalizedPlatform) continue;
			const ids = [result?.meta_post_id, result?.meta_media_id, result?.meta_id, result?.id]
				.map((value) => cleanSocialText(value, 200))
				.filter(Boolean);
			for (const metaId of ids) {
				lookup.set(`${normalizedPlatform}:${metaId}`, post.id);
			}
		}
	}
	return lookup;
}

function resolveLinkedSocialPostId(comment, lookup) {
	const platform = cleanSocialText(comment?.platform, 40).toLowerCase();
	if (!platform) return null;
	const directCandidates = [
		comment?.meta_media_id,
		comment?.raw_payload?.source_post?.id,
		comment?.raw_payload?.post?.id
	]
		.map((value) => cleanSocialText(value, 200))
		.filter(Boolean);
	for (const metaId of directCandidates) {
		const key = `${platform}:${metaId}`;
		const postId = lookup.get(key);
		if (postId) return postId;
	}
	return null;
}

/**
 * Derive a `linked_post` summary from `comment.raw_payload.source_post` when
 * the comment does not match a local 3FP social post.
 *
 * @param {any} comment
 */
export function deriveSourcePostFromComment(comment) {
	const source = comment?.raw_payload?.source_post;
	if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
	const sourceImage = extractFacebookPostImage(source, {
		includeThumbnailUrl: false,
		trimLength: 0
	});
	return {
		id: source.id || null,
		caption: source.message || null,
		image_url: sourceImage,
		permalink_url: source.permalink_url || null,
		created_at: source.created_time || null,
		origin: 'source_payload'
	};
}

/**
 * Hydrate group social comments with grouped `replies` and `linked_post`
 * summaries (preferring matched local `posts` over `raw_payload.source_post`).
 *
 * @param {{
 *   comments?: Array<Record<string, any>>,
 *   replies?: Array<Record<string, any>>,
 *   posts?: Array<Record<string, any>>
 * }} [options]
 */
export function hydrateGroupSocialComments({ comments = [], replies = [], posts = [] } = {}) {
	/** @type {Map<string, Array<Record<string, any>>>} */
	const replyMap = new Map();
	for (const reply of Array.isArray(replies) ? replies : []) {
		const key = String(reply?.group_comment_id || '');
		if (!key) continue;
		const list = replyMap.get(key);
		if (list) {
			list.push(reply);
		} else {
			replyMap.set(key, [reply]);
		}
	}

	/** @type {Map<string, Record<string, any>>} */
	const postsById = new Map();
	for (const post of Array.isArray(posts) ? posts : []) {
		if (!post || post.id === undefined || post.id === null) continue;
		postsById.set(String(post.id), post);
	}

	return (Array.isArray(comments) ? comments : []).map((comment) => ({
		...comment,
		replies: replyMap.get(String(comment?.id ?? '')) || [],
		linked_post: (() => {
			const socialPostId = String(comment?.social_post_id || '');
			if (socialPostId && postsById.has(socialPostId)) {
				const post = /** @type {Record<string, any>} */ (postsById.get(socialPostId));
				const firstMedia = Array.isArray(post?.media) ? post.media[0] : null;
				return {
					id: post.id,
					caption: post.caption || null,
					image_url: firstMedia?.url || firstMedia?.public_url || firstMedia || null,
					permalink_url: null,
					created_at: post.created_at || null,
					origin: 'group_social_post'
				};
			}
			return deriveSourcePostFromComment(comment);
		})()
	}));
}

/**
 * @param {any} supabase
 * @param {any} groupId
 * @param {{ limit?: number, platforms?: string[] }} [options]
 */
export async function syncGroupSocialComments(
	supabase,
	groupId,
	{ limit = 60, platforms = [] } = {}
) {
	const accounts = await listGroupSocialAccounts(supabase, groupId, { includeTokens: true });
	const posts = await listGroupSocialPosts(supabase, groupId, { limit: 250 });
	const postLookup = buildMetaPostLookup(posts);
	const requestedPlatforms = Array.isArray(platforms)
		? platforms.map((entry) => cleanSocialText(entry, 40).toLowerCase()).filter(Boolean)
		: [];
	const requestedSet = new Set(requestedPlatforms);
	const activeAccounts = accounts.filter((account) => {
		if (account?.status !== 'active') return false;
		if (!requestedSet.size) return true;
		return requestedSet.has(cleanSocialText(account?.platform, 40).toLowerCase());
	});
	const syncSummary = [];
	let inserted = 0;

	for (const account of activeAccounts) {
		try {
			const tokenResult = await resolveMetaAccountAccessToken(supabase, account);
			const accessToken = tokenResult.accessToken;
			const comments = await fetchConnectedAccountComments({
				account: { ...account, accessToken },
				limit
			});

			const upsertPayloads = comments.map((comment) => {
				const linkedPostId = resolveLinkedSocialPostId(comment, postLookup);
				return {
					group_id: groupId,
					social_account_id: account.id,
					social_post_id: linkedPostId,
					...comment
				};
			});
			inserted += await upsertGroupSocialCommentsBatch(supabase, upsertPayloads);

			syncSummary.push({
				platform: account.platform,
				ok: true,
				count: comments.length
			});
		} catch (error) {
			const message = cleanSocialText(error?.message, 1000) || 'Unable to sync comments.';
			if (isTokenInvalidError(message)) {
				await setGroupSocialAccountStatus(supabase, {
					groupId,
					platform: account.platform,
					status: 'error',
					lastError: `${platformName(account.platform)} connection token is invalid. Reconnect required.`
				}).catch(() => {
					// ignore status update failures during sync
				});
			}
			syncSummary.push({
				platform: account.platform,
				ok: false,
				error: message
			});
		}
	}

	const comments = await listGroupSocialComments(supabase, groupId, { limit: 100 });
	return {
		ok: true,
		inserted,
		summary: syncSummary,
		comments
	};
}

/**
 * @param {any} supabase
 * @param {{ groupId: string, commentId: string, body: string, createdBy: string | null }} options
 * @returns {Promise<{ ok: true, reply: any } | { ok: false, status: number, error: string, reply?: any }>}
 */
export async function replyToGroupSocialComment(supabase, { groupId, commentId, body, createdBy }) {
	const comment = await getGroupSocialCommentById(supabase, groupId, commentId);
	if (!comment) {
		return { ok: false, status: 404, error: 'Comment not found.' };
	}
	if (!comment.can_reply) {
		return { ok: false, status: 400, error: 'This comment cannot be replied to from 3FP.' };
	}

	const accounts = await listGroupSocialAccounts(supabase, groupId, { includeTokens: true });
	const account = accounts.find((entry) => entry.id === comment.social_account_id);
	if (!account || account.status !== 'active') {
		return { ok: false, status: 400, error: 'Connected social account is unavailable.' };
	}

	let accessToken = '';
	try {
		const tokenResult = await resolveMetaAccountAccessToken(supabase, account);
		accessToken = tokenResult.accessToken;
	} catch {
		return { ok: false, status: 500, error: 'Unable to resolve account token.' };
	}

	const result = await replyToConnectedComment({
		platform: comment.platform,
		account: { ...account, accessToken },
		metaCommentId: comment.meta_comment_id,
		body
	});

	if (!result.ok) {
		const errorMessage = result.error || 'Reply failed.';
		if (isPermissionsError(errorMessage)) {
			const hint =
				cleanSocialText(comment.platform, 40).toLowerCase() === 'facebook'
					? 'Facebook permissions are missing (pages_manage_engagement). Reconnect required.'
					: 'Instagram permissions are missing. Reconnect required.';
			await setGroupSocialAccountStatus(supabase, {
				groupId,
				platform: comment.platform,
				status: 'error',
				lastError: hint
			}).catch(() => {
				// ignore status update failures while reporting reply errors
			});
		}
		const failed = await createGroupSocialCommentReply(supabase, {
			group_comment_id: comment.id,
			group_id: groupId,
			social_account_id: account.id,
			created_by: createdBy,
			body,
			status: 'failed',
			error_text: errorMessage
		});
		return {
			ok: false,
			status: 500,
			error: errorMessage,
			reply: failed
		};
	}

	const reply = await createGroupSocialCommentReply(supabase, {
		group_comment_id: comment.id,
		group_id: groupId,
		social_account_id: account.id,
		created_by: createdBy,
		body,
		status: 'sent',
		meta_reply_id: result.meta_reply_id || null
	});

	return {
		ok: true,
		reply
	};
}
