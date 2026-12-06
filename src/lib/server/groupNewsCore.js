import { error } from '@sveltejs/kit';
import { renderLearnMarkdown } from '#lib/learn/markdown.js';
import { isGroupNewsPublished } from '#lib/server/groupNewsArchive.js';
import { buildGroupNewsPreviewText, stripGroupNewsMarkdown } from '#lib/server/groupNewsPublic.js';
import {
	isMissingScopedContactColumnError,
	mergeScopedMemberContact
} from '#lib/server/membershipProgramAndContacts.js';

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function trimTrailingSlash(value) {
	return safeTrim(value).replace(/\/+$/, '');
}

function isValidEmailAddress(value) {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeTrim(value).toLowerCase());
}

export const GROUP_UPDATE_EMAIL_AUDIENCE_STATUSES = ['active', 'past_due', 'cancelled'];
const GROUP_UPDATE_SOURCE = 'group_update';
const GROUP_UPDATE_AUDIENCE_PAGE_SIZE = 1000;
const GROUP_UPDATE_MAX_STABILIZATION_PASSES = 3;
const GROUP_UPDATE_PROFILE_BATCH_SIZE = 200;
const GROUP_UPDATE_DELIVERY_BATCH_SIZE = 1000;
const GROUP_UPDATE_SEND_BATCH_LIMIT = 25;
const GROUP_UPDATE_SEND_CLAIM_LEASE_MS = 15 * 60 * 1000;
const GROUP_UPDATE_CLAIM_PREFIX = 'claim|';

/** @type {Map<string, { emailId: string, sentAt: string }>} */
const pendingDeliveredReconciliations = new Map();
let claimWorkerSeq = 0;

function nextClaimWorkerId() {
	claimWorkerSeq += 1;
	return `${process.pid}-${Date.now().toString(36)}-${claimWorkerSeq.toString(36)}`;
}

/**
 * Pages an ascending primary/unique key query with keyset cursors (`gt`) instead of `OFFSET`
 * so concurrent inserts, updates, or deletions ahead of or behind the cursor cannot shift offsets.
 *
 * @param {(cursor: string | null, limit: number) => PromiseLike<{ data: any[] | null, error: any }>} buildCursorQuery
 * @param {string} cursorColumn
 * @param {number} [pageSize]
 */
async function fetchKeysetRows(
	buildCursorQuery,
	cursorColumn,
	pageSize = GROUP_UPDATE_AUDIENCE_PAGE_SIZE
) {
	/** @type {any[]} */
	const rows = [];
	/** @type {string | null} */
	let cursor = null;
	let pageCount = 0;

	while (true) {
		const { data, error: queryError } = await buildCursorQuery(cursor, pageSize);
		if (queryError) throw queryError;
		const page = data ?? [];
		pageCount += 1;
		if (!page.length) {
			return { rows, pageCount };
		}
		rows.push(...page);
		const lastValue = page[page.length - 1]?.[cursorColumn];
		const nextCursor = lastValue === null || lastValue === undefined ? null : String(lastValue);
		if (page.length < pageSize || !nextCursor || nextCursor === cursor) {
			return { rows, pageCount };
		}
		cursor = nextCursor;
	}
}

const GROUP_MEMBERSHIP_SCOPED_COLUMNS =
	'id,user_id,status,started_at,ends_at,created_at,contact_email,contact_full_name,contact_phone';
const GROUP_MEMBERSHIP_LEGACY_COLUMNS = 'id,user_id,status,started_at,ends_at,created_at';

/** @param {any} row */
function membershipRowSignature(row) {
	return `${row?.id ?? ''}|${row?.user_id ?? ''}|${row?.status ?? ''}|${row?.started_at ?? ''}|${row?.ends_at ?? ''}|${row?.created_at ?? ''}|${row?.contact_email ?? ''}|${row?.contact_full_name ?? ''}`;
}

/**
 * @param {any[]} leftRows
 * @param {any[]} rightRows
 */
function areMembershipPassesIdentical(leftRows, rightRows) {
	if (leftRows.length !== rightRows.length) return false;
	for (let idx = 0; idx < leftRows.length; idx += 1) {
		if (membershipRowSignature(leftRows[idx]) !== membershipRowSignature(rightRows[idx])) {
			return false;
		}
	}
	return true;
}

/**
 * @param {any[]} leftRows
 * @param {any[]} rightRows
 */
function collectChurnedUserIds(leftRows, rightRows) {
	/** @type {Map<string, string[]>} */
	const leftByUser = new Map();
	for (const row of leftRows) {
		if (!row?.user_id) continue;
		const key = String(row.user_id);
		const list = leftByUser.get(key) ?? [];
		list.push(membershipRowSignature(row));
		leftByUser.set(key, list);
	}

	/** @type {Map<string, string[]>} */
	const rightByUser = new Map();
	for (const row of rightRows) {
		if (!row?.user_id) continue;
		const key = String(row.user_id);
		const list = rightByUser.get(key) ?? [];
		list.push(membershipRowSignature(row));
		rightByUser.set(key, list);
	}

	/** @type {Set<string>} */
	const changed = new Set();
	for (const [userId, leftSigs] of leftByUser.entries()) {
		const rightSigs = rightByUser.get(userId);
		if (!rightSigs || leftSigs.join('\n') !== rightSigs.join('\n')) {
			changed.add(userId);
		}
	}
	for (const userId of rightByUser.keys()) {
		if (!leftByUser.has(userId)) {
			changed.add(userId);
		}
	}
	return changed;
}

/**
 * Selects `group_memberships` rows without `OFFSET` and converges across multi-page scans
 * when concurrent membership churn mutates rows during paging.
 *
 * @param {any} supabase
 * @param {any} groupId
 * @param {string[]} normalizedStatuses
 */
async function fetchStableGroupMemberships(supabase, groupId, normalizedStatuses) {
	const watermarkIso = new Date(Date.now() - 60_000).toISOString();
	let useLegacyColumns = false;

	/**
	 * @param {(selectColumns: string) => PromiseLike<{ data: any[] | null, error: any }>} executeSelect
	 */
	const runSelectWithScopedFallback = async (executeSelect) => {
		if (useLegacyColumns) {
			return executeSelect(GROUP_MEMBERSHIP_LEGACY_COLUMNS);
		}
		const primary = await executeSelect(GROUP_MEMBERSHIP_SCOPED_COLUMNS);
		if (primary?.error && isMissingScopedContactColumnError(primary.error)) {
			useLegacyColumns = true;
			return executeSelect(GROUP_MEMBERSHIP_LEGACY_COLUMNS);
		}
		return primary;
	};

	const runPass = () =>
		fetchKeysetRows(
			(cursor, limit) =>
				runSelectWithScopedFallback((selectColumns) => {
					let query = supabase
						.from('group_memberships')
						.select(selectColumns)
						.eq('group_id', groupId)
						.in('status', normalizedStatuses);
					if (cursor !== null) {
						query = query.gt('id', cursor);
					}
					return query.order('id', { ascending: true }).limit(limit);
				}),
			'id'
		);

	const firstPass = await runPass();
	if (firstPass.pageCount <= 1) {
		return firstPass.rows;
	}

	let previousRows = firstPass.rows;
	/** @type {Set<string>} */
	const churnedUserIds = new Set();

	for (let attempt = 0; attempt < GROUP_UPDATE_MAX_STABILIZATION_PASSES; attempt += 1) {
		const nextPass = await runPass();
		if (nextPass.pageCount <= 1 || areMembershipPassesIdentical(previousRows, nextPass.rows)) {
			return nextPass.rows;
		}
		for (const userId of collectChurnedUserIds(previousRows, nextPass.rows)) {
			churnedUserIds.add(userId);
		}
		previousRows = nextPass.rows;
	}

	// Capture any rows created or mutated during the final non-convergent pass (including
	// new joins < cursor and status exits behind cursor) via timestamp watermarks.
	for (const timestampColumn of ['updated_at', 'created_at']) {
		try {
			const { rows: recentRows } = await fetchKeysetRows((cursor, limit) => {
				let query = supabase.from('group_memberships').select('id,user_id').eq('group_id', groupId);
				if (typeof query.gte !== 'function') {
					return Promise.resolve({ data: [], error: null });
				}
				query = query.gte(timestampColumn, watermarkIso);
				if (cursor !== null) {
					query = query.gt('id', cursor);
				}
				return query.order('id', { ascending: true }).limit(limit);
			}, 'id');
			for (const row of recentRows) {
				if (row?.user_id) {
					churnedUserIds.add(String(row.user_id));
				}
			}
		} catch {
			// Fall back to pass-diff churnedUserIds when watermark column is unavailable on a stub.
		}
	}

	if (!churnedUserIds.size) {
		return previousRows;
	}

	const disputedUserIds = [...churnedUserIds];
	/** @type {any[]} */
	const refreshedDisputedRows = [];
	for (let offset = 0; offset < disputedUserIds.length; offset += GROUP_UPDATE_PROFILE_BATCH_SIZE) {
		const userBatch = disputedUserIds.slice(offset, offset + GROUP_UPDATE_PROFILE_BATCH_SIZE);
		const { rows: batchRows } = await fetchKeysetRows(
			(cursor, limit) =>
				runSelectWithScopedFallback((selectColumns) => {
					let query = supabase
						.from('group_memberships')
						.select(selectColumns)
						.eq('group_id', groupId)
						.in('status', normalizedStatuses)
						.in('user_id', userBatch);
					if (cursor !== null) {
						query = query.gt('id', cursor);
					}
					return query.order('id', { ascending: true }).limit(limit);
				}),
			'id'
		);
		refreshedDisputedRows.push(...batchRows);
	}

	/** @type {Map<string, any>} */
	const mergedById = new Map();
	for (const row of previousRows) {
		if (!row?.id || churnedUserIds.has(String(row.user_id ?? ''))) continue;
		mergedById.set(String(row.id), row);
	}
	for (const row of refreshedDisputedRows) {
		if (!row?.id) continue;
		mergedById.set(String(row.id), row);
	}
	return [...mergedById.values()];
}

function slugifyGroupNews(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

export function normalizeGroupNewsPayload(formData) {
	const title = safeTrim(formData.get('title'));
	const summary = safeTrim(formData.get('summary')) || null;
	const bodyMarkdown = safeTrim(formData.get('bodyMarkdown'));
	const requestedSlug = safeTrim(formData.get('slug'));

	if (!title) {
		throw error(400, 'A title is required.');
	}

	if (!bodyMarkdown) {
		throw error(400, 'Update content is required.');
	}

	const rawIsPrivate = safeTrim(formData.get('isPrivate')).toLowerCase();

	return {
		title,
		slug: requestedSlug,
		summary,
		body_markdown: bodyMarkdown,
		is_private: rawIsPrivate === 'on' || rawIsPrivate === 'true' || rawIsPrivate === '1'
	};
}

export function normalizeGroupUpdateEmailAudienceStatuses(values) {
	const rawValues = Array.isArray(values) ? values : [values];
	const selected = rawValues
		.map((value) => safeTrim(value).toLowerCase())
		.filter((value) => GROUP_UPDATE_EMAIL_AUDIENCE_STATUSES.includes(value));
	return selected.length ? Array.from(new Set(selected)) : ['active'];
}

export function getGroupNewsIntent(formData) {
	const intent = safeTrim(formData.get('intent'));
	if (['save_draft', 'publish', 'delete'].includes(intent)) {
		return intent;
	}
	return 'save_draft';
}

export function getGroupNewsPostId(formData) {
	return safeTrim(formData.get('postId')) || null;
}

/** @param {any} [post] */
export function toGroupNewsFormValues(post = null) {
	if (!post) {
		return {
			postId: '',
			title: '',
			slug: '',
			summary: '',
			bodyMarkdown: '',
			isPrivate: false,
			emailAudienceStatuses: ['active']
		};
	}

	return {
		postId: post.id || '',
		title: post.title || '',
		slug: post.slug || '',
		summary: post.summary || '',
		bodyMarkdown: post.body_markdown || '',
		isPrivate: Boolean(post.is_private),
		emailAudienceStatuses: ['active']
	};
}

async function ensureUniqueGroupNewsSlug(supabase, groupId, source, excludeId = null) {
	const base = slugifyGroupNews(source) || 'update';
	let attempt = 0;
	let candidate = base;

	while (attempt < 50) {
		let query = supabase
			.from('group_news_posts')
			.select('id', { count: 'exact', head: true })
			.eq('group_id', groupId)
			.eq('slug', candidate);
		if (excludeId) query = query.neq('id', excludeId);
		const { count, error: queryError } = await query;
		if (queryError) throw queryError;
		if (!count) return candidate;
		attempt += 1;
		candidate = `${base}-${attempt + 1}`;
	}

	return `${base}-${Date.now()}`;
}

/**
 * Assign a unique slug to new or unpublished draft updates, and lock the slug once published.
 * @param {any} supabase
 * @param {{ groupId: any, existingPost?: any, requestedSlug?: any, title?: any }} options
 */
export async function resolveGroupNewsPostSlug(
	supabase,
	{ groupId, existingPost = null, requestedSlug = '', title = '' }
) {
	const lockedSlug = safeTrim(existingPost?.slug);
	if (isGroupNewsPublished(existingPost) && lockedSlug) {
		return lockedSlug;
	}

	const explicitSlug = safeTrim(requestedSlug);
	const slugSource =
		(explicitSlug && explicitSlug !== lockedSlug
			? explicitSlug
			: !existingPost
				? explicitSlug
				: '') || safeTrim(title);
	return ensureUniqueGroupNewsSlug(supabase, groupId, slugSource, existingPost?.id ?? null);
}

export async function getGroupBySlug(supabase, slug) {
	const { data, error: queryError } = await supabase
		.from('groups')
		.select('*')
		.eq('slug', slug)
		.maybeSingle();

	if (queryError) throw queryError;
	return data;
}

export async function listGroupNewsPostsForManagement(supabase, groupId) {
	const { data, error: queryError } = await supabase
		.from('group_news_posts')
		.select('*')
		.eq('group_id', groupId)
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('updated_at', { ascending: false });

	if (queryError) throw queryError;
	return (data ?? []).map((post) => ({
		...post,
		is_published: isGroupNewsPublished(post),
		preview_text: buildGroupNewsPreviewText(post)
	}));
}

export async function getGroupNewsPostById(
	supabase,
	groupId,
	postId,
	{ includeDrafts = false } = {}
) {
	if (!postId) return null;

	let query = supabase
		.from('group_news_posts')
		.select('*')
		.eq('group_id', groupId)
		.eq('id', postId);

	if (!includeDrafts) {
		query = query.not('published_at', 'is', null).eq('is_private', false);
	}

	const { data, error: queryError } = await query.maybeSingle();
	if (queryError) throw queryError;
	if (!data) return null;
	return {
		...data,
		is_published: isGroupNewsPublished(data),
		preview_text: buildGroupNewsPreviewText(data)
	};
}

export async function listGroupUpdateEmailRecipients(
	supabase,
	groupId,
	{ statuses = ['active'] } = {}
) {
	if (!supabase || !groupId) return [];
	const normalizedStatuses = normalizeGroupUpdateEmailAudienceStatuses(statuses);

	const memberships = await fetchStableGroupMemberships(supabase, groupId, normalizedStatuses);
	const nowMs = Date.now();

	const activeMemberships = [...memberships]
		.filter((row) => {
			if (!row?.user_id) return false;
			if (!row.ends_at) return true;
			const endsAtMs = new Date(row.ends_at).getTime();
			return Number.isFinite(endsAtMs) && endsAtMs > nowMs;
		})
		.sort((left, right) => {
			const leftTime = new Date(left?.started_at || left?.created_at || 0).getTime();
			const rightTime = new Date(right?.started_at || right?.created_at || 0).getTime();
			if (rightTime !== leftTime) return rightTime - leftTime;
			return String(right?.id || '').localeCompare(String(left?.id || ''));
		});

	const membershipByUserId = new Map();
	for (const membership of activeMemberships) {
		if (!membershipByUserId.has(membership.user_id)) {
			membershipByUserId.set(membership.user_id, membership);
		}
	}

	const userIds = [...membershipByUserId.keys()];
	if (!userIds.length) return [];

	/** @type {any[]} */
	const profiles = [];
	for (let offset = 0; offset < userIds.length; offset += GROUP_UPDATE_PROFILE_BATCH_SIZE) {
		const userIdBatch = userIds.slice(offset, offset + GROUP_UPDATE_PROFILE_BATCH_SIZE);
		const { rows: batchProfiles } = await fetchKeysetRows((cursor, limit) => {
			let query = supabase
				.from('profiles')
				.select('user_id,email,full_name')
				.in('user_id', userIdBatch);
			if (cursor !== null) {
				query = query.gt('user_id', cursor);
			}
			return query.order('user_id', { ascending: true }).limit(limit);
		}, 'user_id');
		profiles.push(...batchProfiles);
	}

	const profilesByUserId = new Map(profiles.map((profile) => [profile.user_id, profile]));

	return userIds
		.map((userId) => {
			const membership = membershipByUserId.get(userId);
			const profile = profilesByUserId.get(userId) ?? null;
			const mergedContact = mergeScopedMemberContact(membership, profile);
			const recipientEmail = safeTrim(mergedContact?.email).toLowerCase();
			if (!membership?.id || !isValidEmailAddress(recipientEmail)) return null;
			return {
				membership_id: membership.id,
				recipient_user_id: userId,
				recipient_email: recipientEmail,
				recipient_name: safeTrim(mergedContact?.full_name) || null
			};
		})
		.filter((recipient) => recipient !== null);
}

export async function countGroupUpdateEmailRecipients(
	supabase,
	groupId,
	{ statuses = ['active'] } = {}
) {
	const recipients = await listGroupUpdateEmailRecipients(supabase, groupId, { statuses });
	return recipients.length;
}

export async function buildGroupUpdateEmailSnapshot({
	group,
	post,
	origin,
	audienceStatuses = ['active']
}) {
	const normalizedStatuses = normalizeGroupUpdateEmailAudienceStatuses(audienceStatuses);
	const baseOrigin = trimTrailingSlash(origin) || 'https://3fp.org';
	const isPrivatePost = Boolean(post?.is_private);
	const actionUrl = `${baseOrigin}/groups/${group.slug}/news?open=${encodeURIComponent(post.slug)}`;
	const actionLabel = isPrivatePost ? 'Read the member update' : 'Read the full update';
	const subjectLine = `${group.name}: ${post.title}`;
	const textSummary = safeTrim(post.summary);
	const bodyMarkdown = [
		isPrivatePost
			? `**${group.name}** shared a private member update.`
			: `**${group.name}** posted a new update on 3 Feet Please.`,
		textSummary,
		safeTrim(post.body_markdown),
		actionUrl ? `[${actionLabel} on 3 Feet Please](${actionUrl})` : ''
	]
		.filter(Boolean)
		.join('\n\n')
		.trim();

	return {
		campaignName: `Update: ${post.title}`,
		subjectLine,
		bodyMarkdown,
		audienceFilters: {
			source: GROUP_UPDATE_SOURCE,
			group_news_post_id: post.id,
			group_news_post_slug: post.slug,
			is_private: isPrivatePost,
			statuses: normalizedStatuses,
			content_format: 'markdown',
			...(actionUrl ? { action_url: actionUrl, action_label: actionLabel } : {}),
			recipient_reason: `You are receiving this because you have a membership with ${group.name}.`
		}
	};
}

/**
 * Best-effort cleanup of a non-runnable staged campaign when enqueueing fails before activation.
 * @param {any} serviceSupabase
 * @param {string} emailId
 */
async function abortStagedGroupUpdateCampaign(serviceSupabase, emailId) {
	const { error: deleteError } = await serviceSupabase
		.from('group_membership_emails')
		.delete()
		.eq('id', emailId)
		.eq('status', 'draft');
	if (!deleteError) return;

	const { data: cancelledRows, error: cancelError } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			status: 'cancelled',
			scheduled_at: null,
			updated_at: new Date().toISOString()
		})
		.eq('id', emailId)
		.eq('status', 'draft')
		.select('id');
	const cancelled = Array.isArray(cancelledRows)
		? (cancelledRows[0] ?? null)
		: (cancelledRows ?? null);
	if (!cancelError && cancelled?.id) {
		await serviceSupabase.from('group_membership_email_sends').delete().eq('email_id', emailId);
	}
}

export async function queueGroupUpdateEmailBatch(
	serviceSupabase,
	{ group, post, requestedByUserId, origin, audienceStatuses = ['active'] }
) {
	if (!serviceSupabase) {
		throw error(500, 'A service client is required to queue update emails.');
	}

	const normalizedStatuses = normalizeGroupUpdateEmailAudienceStatuses(audienceStatuses);
	const recipients = await listGroupUpdateEmailRecipients(serviceSupabase, group.id, {
		statuses: normalizedStatuses
	});
	if (!recipients.length) {
		return { emailId: null, queuedCount: 0 };
	}

	const snapshot = await buildGroupUpdateEmailSnapshot({
		group,
		post,
		origin,
		audienceStatuses: normalizedStatuses
	});
	const nowIso = new Date().toISOString();

	// Stage the parent campaign in non-runnable 'draft' status until all delivery batches are durable.
	const { data: email, error: batchError } = await serviceSupabase
		.from('group_membership_emails')
		.insert({
			group_id: group.id,
			campaign_name: snapshot.campaignName,
			audience_filters: {
				...snapshot.audienceFilters,
				queue_state: 'staging',
				expected_recipient_count: recipients.length
			},
			subject_template: snapshot.subjectLine,
			body_template: snapshot.bodyMarkdown,
			status: 'draft',
			scheduled_at: null,
			sent_count: 0,
			failed_count: 0,
			created_by: requestedByUserId,
			updated_at: nowIso
		})
		.select('id')
		.single();

	if (batchError) throw batchError;

	const deliveries = recipients.map((recipient) => ({
		email_id: email.id,
		membership_id: recipient.membership_id,
		recipient_user_id: recipient.recipient_user_id,
		recipient_email: recipient.recipient_email,
		send_state: 'pending',
		error_text: null,
		updated_at: nowIso
	}));

	for (let offset = 0; offset < deliveries.length; offset += GROUP_UPDATE_DELIVERY_BATCH_SIZE) {
		const deliveryBatch = deliveries.slice(offset, offset + GROUP_UPDATE_DELIVERY_BATCH_SIZE);
		const { error: deliveryError } = await serviceSupabase
			.from('group_membership_email_sends')
			.insert(deliveryBatch);

		if (deliveryError) {
			await abortStagedGroupUpdateCampaign(serviceSupabase, email.id);
			throw deliveryError;
		}
	}

	const readyAtIso = new Date().toISOString();
	const { data: activatedRows, error: activateError } = await serviceSupabase
		.from('group_membership_emails')
		.update({
			status: 'scheduled',
			scheduled_at: readyAtIso,
			audience_filters: {
				...snapshot.audienceFilters,
				queue_state: 'ready',
				expected_recipient_count: deliveries.length
			},
			updated_at: readyAtIso
		})
		.eq('id', email.id)
		.eq('status', 'draft')
		.select('id');

	const activated = Array.isArray(activatedRows)
		? (activatedRows[0] ?? null)
		: (activatedRows ?? null);
	if (activateError || !activated?.id) {
		const { data: existingRows, error: checkError } = await serviceSupabase
			.from('group_membership_emails')
			.select('id,status')
			.eq('id', email.id)
			.limit(1);
		const existingCampaign = Array.isArray(existingRows)
			? (existingRows[0] ?? null)
			: (existingRows ?? null);
		if (
			!checkError &&
			existingCampaign?.id &&
			['scheduled', 'sending', 'sent'].includes(String(existingCampaign.status ?? ''))
		) {
			return { emailId: email.id, queuedCount: deliveries.length };
		}
		await abortStagedGroupUpdateCampaign(serviceSupabase, email.id);
		throw activateError || new Error('Unable to activate queued group update email campaign.');
	}

	return { emailId: email.id, queuedCount: deliveries.length };
}

/**
 * @param {any} supabase
 * @param {string} nowIso
 */
async function markDueGroupUpdateCampaignsAsSending(supabase, nowIso) {
	const { error: updateError } = await supabase
		.from('group_membership_emails')
		.update({
			status: 'sending',
			updated_at: nowIso
		})
		.eq('status', 'scheduled')
		.lte('scheduled_at', nowIso)
		.contains('audience_filters', { source: GROUP_UPDATE_SOURCE });

	if (updateError) throw updateError;
}

/**
 * @param {any} rawErrorText
 * @param {any} fallbackUpdatedAt
 */
function parseClaimTimestampMs(rawErrorText, fallbackUpdatedAt) {
	const text = safeTrim(rawErrorText);
	if (text.startsWith(GROUP_UPDATE_CLAIM_PREFIX)) {
		const parts = text.split('|');
		if (parts.length >= 3) {
			const parsed = Date.parse(parts.slice(2).join('|'));
			if (Number.isFinite(parsed)) return parsed;
		}
	}
	const fallback = Date.parse(safeTrim(fallbackUpdatedAt));
	return Number.isFinite(fallback) ? fallback : null;
}

/**
 * Records or prunes durable per-send delivery confirmations on `group_membership_emails.audience_filters`
 * using optimistic `updated_at` concurrency so overlapping workers do not overwrite each other.
 *
 * @param {any} supabase
 * @param {string} emailId
 * @param {(reconcileSent: Record<string, string>) => Record<string, string>} mutateReconcileMap
 */
async function updateCampaignReconcileSentMap(supabase, emailId, mutateReconcileMap) {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const { data: rows, error: readError } = await supabase
			.from('group_membership_emails')
			.select('id,audience_filters,updated_at')
			.eq('id', emailId)
			.limit(1);
		if (readError) return false;
		const row = Array.isArray(rows) ? (rows[0] ?? null) : (rows ?? null);
		if (!row?.id) return false;

		const baseFilters =
			row.audience_filters && typeof row.audience_filters === 'object'
				? { ...row.audience_filters }
				: {};
		const existingMap =
			baseFilters.reconcile_sent &&
			typeof baseFilters.reconcile_sent === 'object' &&
			!Array.isArray(baseFilters.reconcile_sent)
				? { ...baseFilters.reconcile_sent }
				: {};
		const nextMap = mutateReconcileMap(existingMap);
		if (Object.keys(nextMap).length > 0) {
			baseFilters.reconcile_sent = nextMap;
		} else {
			delete baseFilters.reconcile_sent;
		}

		const prevUpdatedAtMs = Date.parse(safeTrim(row.updated_at));
		const nextUpdatedAtIso = new Date(
			Math.max(Date.now(), (Number.isFinite(prevUpdatedAtMs) ? prevUpdatedAtMs : 0) + 2)
		).toISOString();

		let updateQuery = supabase
			.from('group_membership_emails')
			.update({
				audience_filters: baseFilters,
				updated_at: nextUpdatedAtIso
			})
			.eq('id', emailId);
		if (row.updated_at) {
			updateQuery = updateQuery.eq('updated_at', row.updated_at);
		}
		const { data: updatedRows, error: writeError } = await updateQuery.select('id');
		const updated = Array.isArray(updatedRows) ? (updatedRows[0] ?? null) : (updatedRows ?? null);
		if (!writeError && updated?.id) {
			return true;
		}
	}
	return false;
}

/**
 * Persists `send_state = 'sent'` with an immediate retry before falling back to reconciliation state.
 *
 * @param {any} supabase
 * @param {string} sendId
 * @param {string} sentAtIso
 */
async function persistDeliveredGroupUpdateSend(supabase, sendId, sentAtIso) {
	/** @type {any} */
	let lastError = null;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const { data: updatedRows, error: updateError } = await supabase
			.from('group_membership_email_sends')
			.update({
				send_state: 'sent',
				error_text: null,
				sent_at: sentAtIso,
				updated_at: sentAtIso
			})
			.eq('id', sendId)
			.select('id');
		const updated = Array.isArray(updatedRows) ? (updatedRows[0] ?? null) : (updatedRows ?? null);
		if (!updateError && updated?.id) {
			return { ok: true, error: null };
		}
		if (!updateError && !updated) {
			// Check whether another reconciliation path already finalized the row to 'sent'.
			const { data: checkRows, error: checkError } = await supabase
				.from('group_membership_email_sends')
				.select('id,send_state')
				.eq('id', sendId)
				.limit(1);
			const existing = Array.isArray(checkRows) ? (checkRows[0] ?? null) : (checkRows ?? null);
			if (!checkError && existing?.send_state === 'sent') {
				return { ok: true, error: null };
			}
		}
		lastError = updateError || new Error('Unable to persist delivered group update email status.');
	}
	return { ok: false, error: lastError };
}

/**
 * Reconciles previously claimed `pending` rows without ever repeating a provider `sendEmail` call:
 * - Confirmed-delivered sends (from in-memory journal or `audience_filters.reconcile_sent`) are finalized to `'sent'`.
 * - Unconfirmed claims whose lease has expired fail closed to `'failed'` rather than re-sending an ambiguous delivery.
 *
 * @param {any} supabase
 * @param {Map<string, any>} campaignsById
 * @param {{ nowMs: number, claimLeaseMs: number, reconciliationJournal: Map<string, { emailId: string, sentAt: string }> }} options
 */
async function reconcileClaimedGroupUpdateSends(
	supabase,
	campaignsById,
	{ nowMs, claimLeaseMs, reconciliationJournal }
) {
	const campaignIds = [...campaignsById.keys()];
	if (!campaignIds.length) {
		return { reconciled: 0, failedAmbiguous: 0, touchedEmailIds: new Set() };
	}

	/** @type {any[]} */
	const claimedRows = [];
	for (let offset = 0; offset < campaignIds.length; offset += GROUP_UPDATE_PROFILE_BATCH_SIZE) {
		const campaignBatch = campaignIds.slice(offset, offset + GROUP_UPDATE_PROFILE_BATCH_SIZE);
		const { rows: batchClaimed } = await fetchKeysetRows((cursor, limit) => {
			let query = supabase
				.from('group_membership_email_sends')
				.select('id,email_id,send_state,error_text,updated_at')
				.eq('send_state', 'pending')
				.not('error_text', 'is', null)
				.in('email_id', campaignBatch);
			if (cursor !== null) {
				query = query.gt('id', cursor);
			}
			return query.order('id', { ascending: true }).limit(limit);
		}, 'id');
		claimedRows.push(...batchClaimed);
	}

	if (claimedRows.length > 0) {
		const claimedCampaignIds = [
			...new Set(claimedRows.map((row) => row?.email_id).filter(Boolean))
		];
		for (
			let offset = 0;
			offset < claimedCampaignIds.length;
			offset += GROUP_UPDATE_PROFILE_BATCH_SIZE
		) {
			const idBatch = claimedCampaignIds.slice(offset, offset + GROUP_UPDATE_PROFILE_BATCH_SIZE);
			const { data: freshCampaigns, error: freshError } = await supabase
				.from('group_membership_emails')
				.select('id,audience_filters')
				.in('id', idBatch);
			if (!freshError && Array.isArray(freshCampaigns)) {
				for (const fresh of freshCampaigns) {
					const current = campaignsById.get(fresh.id);
					if (current) {
						campaignsById.set(fresh.id, {
							...current,
							audience_filters: fresh.audience_filters
						});
					}
				}
			}
		}
	}

	let reconciled = 0;
	let failedAmbiguous = 0;
	/** @type {Set<string>} */
	const touchedEmailIds = new Set();
	/** @type {Map<string, Set<string>>} */
	const prunedByCampaignId = new Map();
	const nowIso = new Date(nowMs).toISOString();

	/** @type {Map<string, { emailId: string, sentAt: string }>} */
	const confirmedSentBySendId = new Map();
	for (const [emailId, campaign] of campaignsById.entries()) {
		const durableReconcileSent =
			campaign?.audience_filters &&
			typeof campaign.audience_filters === 'object' &&
			campaign.audience_filters.reconcile_sent &&
			typeof campaign.audience_filters.reconcile_sent === 'object'
				? campaign.audience_filters.reconcile_sent
				: null;
		if (!durableReconcileSent) continue;
		for (const [sendId, rawSentAt] of Object.entries(durableReconcileSent)) {
			const sentAt = safeTrim(rawSentAt);
			if (sendId && sentAt) {
				confirmedSentBySendId.set(sendId, { emailId, sentAt });
			}
		}
	}
	for (const [sendId, entry] of reconciliationJournal.entries()) {
		const sentAt = safeTrim(entry?.sentAt);
		if (sendId && sentAt && campaignsById.has(entry.emailId)) {
			confirmedSentBySendId.set(sendId, { emailId: entry.emailId, sentAt });
		}
	}

	/** @type {Set<string>} */
	const handledConfirmedIds = new Set();

	for (const row of claimedRows) {
		const confirmedEntry = confirmedSentBySendId.get(row.id);
		const recordedSentAt = confirmedEntry?.sentAt ?? '';

		if (recordedSentAt) {
			handledConfirmedIds.add(row.id);
			const { data: updatedRows, error: reconcileError } = await supabase
				.from('group_membership_email_sends')
				.update({
					send_state: 'sent',
					error_text: null,
					sent_at: recordedSentAt,
					updated_at: nowIso
				})
				.eq('id', row.id)
				.select('id');
			const updated = Array.isArray(updatedRows) ? (updatedRows[0] ?? null) : (updatedRows ?? null);
			if (!reconcileError && updated?.id) {
				reconciliationJournal.delete(row.id);
				const pruned = prunedByCampaignId.get(row.email_id) ?? new Set();
				pruned.add(row.id);
				prunedByCampaignId.set(row.email_id, pruned);
				touchedEmailIds.add(row.email_id);
				reconciled += 1;
			}
			continue;
		}

		const claimedAtMs = parseClaimTimestampMs(row.error_text, row.updated_at);
		if (claimedAtMs !== null && nowMs - claimedAtMs < claimLeaseMs) {
			// Active in-flight claim owned by a concurrent worker.
			continue;
		}

		const { data: failedRows, error: failClosedError } = await supabase
			.from('group_membership_email_sends')
			.update({
				send_state: 'failed',
				error_text:
					'Delivery outcome ambiguous after status write failure or worker interruption; automatic retry skipped to prevent duplicate email.',
				updated_at: nowIso
			})
			.eq('id', row.id)
			.eq('send_state', 'pending')
			.eq('error_text', row.error_text)
			.select('id');
		const failedUpdated = Array.isArray(failedRows)
			? (failedRows[0] ?? null)
			: (failedRows ?? null);
		if (!failClosedError && failedUpdated?.id) {
			touchedEmailIds.add(row.email_id);
			failedAmbiguous += 1;
		}
	}

	for (const [sendId, confirmedEntry] of confirmedSentBySendId.entries()) {
		if (handledConfirmedIds.has(sendId)) continue;
		const { data: existingRows, error: existingError } = await supabase
			.from('group_membership_email_sends')
			.select('id,send_state')
			.eq('id', sendId)
			.limit(1);
		const existing = Array.isArray(existingRows)
			? (existingRows[0] ?? null)
			: (existingRows ?? null);
		if (!existingError && existing?.send_state === 'sent') {
			reconciliationJournal.delete(sendId);
			const pruned = prunedByCampaignId.get(confirmedEntry.emailId) ?? new Set();
			pruned.add(sendId);
			prunedByCampaignId.set(confirmedEntry.emailId, pruned);
			continue;
		}
		const { data: updatedRows, error: lateReconcileError } = await supabase
			.from('group_membership_email_sends')
			.update({
				send_state: 'sent',
				error_text: null,
				sent_at: confirmedEntry.sentAt,
				updated_at: nowIso
			})
			.eq('id', sendId)
			.select('id');
		const updated = Array.isArray(updatedRows) ? (updatedRows[0] ?? null) : (updatedRows ?? null);
		if (!lateReconcileError && updated?.id) {
			reconciliationJournal.delete(sendId);
			const pruned = prunedByCampaignId.get(confirmedEntry.emailId) ?? new Set();
			pruned.add(sendId);
			prunedByCampaignId.set(confirmedEntry.emailId, pruned);
			touchedEmailIds.add(confirmedEntry.emailId);
			reconciled += 1;
		}
	}

	for (const [emailId, prunedIds] of prunedByCampaignId.entries()) {
		await updateCampaignReconcileSentMap(supabase, emailId, (currentMap) => {
			for (const sendId of prunedIds) {
				delete currentMap[sendId];
			}
			return currentMap;
		});
	}

	return { reconciled, failedAmbiguous, touchedEmailIds };
}

/**
 * @param {any} supabase
 * @param {string} emailId
 * @param {any} [campaign]
 * @param {string} [nowIso]
 */
async function refreshGroupUpdateCampaignStatus(
	supabase,
	emailId,
	campaign = null,
	nowIso = new Date().toISOString()
) {
	if (campaign?.audience_filters?.queue_state === 'staging') {
		return;
	}

	const { rows: sends } = await fetchKeysetRows((cursor, limit) => {
		let query = supabase
			.from('group_membership_email_sends')
			.select('id,send_state')
			.eq('email_id', emailId);
		if (cursor !== null) {
			query = query.gt('id', cursor);
		}
		return query.order('id', { ascending: true }).limit(limit);
	}, 'id');

	const summary = sends.reduce(
		(state, send) => {
			if (send.send_state === 'pending') state.pending += 1;
			else if (send.send_state === 'sent') state.sent += 1;
			else if (send.send_state === 'failed') state.failed += 1;
			else if (send.send_state === 'skipped') state.skipped += 1;
			return state;
		},
		{ pending: 0, sent: 0, failed: 0, skipped: 0 }
	);

	const expectedCount = Number(campaign?.audience_filters?.expected_recipient_count) || 0;
	const incompleteSet = expectedCount > 0 && sends.length < expectedCount;
	const hasRemainingWork = summary.pending > 0 || incompleteSet;
	const nextStatus = hasRemainingWork ? 'sending' : summary.failed > 0 ? 'failed' : 'sent';
	const finishedAt = hasRemainingWork ? null : nowIso;

	const { error: updateError } = await supabase
		.from('group_membership_emails')
		.update({
			status: nextStatus,
			sent_count: summary.sent,
			failed_count: summary.failed,
			sent_at: finishedAt,
			updated_at: nowIso
		})
		.eq('id', emailId)
		.eq('status', 'sending');

	if (updateError) throw updateError;
}

/**
 * @param {any} supabase
 * @param {{
 *   sendEmail: (payload: any, options?: any) => Promise<any>,
 *   fetch?: typeof fetch,
 *   batchLimit?: number,
 *   now?: Date | string | number,
 *   claimLeaseMs?: number,
 *   reconciliationJournal?: Map<string, { emailId: string, sentAt: string }>
 * }} options
 */
export async function processQueuedGroupUpdateEmails(
	supabase,
	{
		sendEmail,
		fetch: fetchImpl,
		batchLimit = GROUP_UPDATE_SEND_BATCH_LIMIT,
		now = new Date(),
		claimLeaseMs = GROUP_UPDATE_SEND_CLAIM_LEASE_MS,
		reconciliationJournal = pendingDeliveredReconciliations
	}
) {
	const safeBatchLimit = Math.max(
		1,
		Number.parseInt(String(batchLimit), 10) || GROUP_UPDATE_SEND_BATCH_LIMIT
	);
	const callStartedRealMs = Date.now();
	const parsedNowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
	const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : callStartedRealMs;
	const currentStepIso = () =>
		new Date(nowMs + Math.max(0, Date.now() - callStartedRealMs)).toISOString();
	const nowIso = currentStepIso();
	const safeClaimLeaseMs = Math.max(1000, Number(claimLeaseMs) || GROUP_UPDATE_SEND_CLAIM_LEASE_MS);

	await markDueGroupUpdateCampaignsAsSending(supabase, nowIso);

	const { rows: sendingCampaigns } = await fetchKeysetRows((cursor, limit) => {
		let query = supabase
			.from('group_membership_emails')
			.select(
				'id,group_id,campaign_name,subject_template,body_template,audience_filters,status,scheduled_at'
			)
			.eq('status', 'sending')
			.contains('audience_filters', { source: GROUP_UPDATE_SOURCE });
		if (cursor !== null) {
			query = query.gt('id', cursor);
		}
		return query.order('id', { ascending: true }).limit(limit);
	}, 'id');

	const runnableCampaigns = sendingCampaigns
		.filter((row) => row?.id && row?.audience_filters?.queue_state !== 'staging')
		.sort((left, right) => {
			const leftSched = String(left?.scheduled_at ?? '');
			const rightSched = String(right?.scheduled_at ?? '');
			if (leftSched !== rightSched) return leftSched.localeCompare(rightSched);
			return String(left?.id ?? '').localeCompare(String(right?.id ?? ''));
		});
	if (!runnableCampaigns.length) {
		return {
			processed: 0,
			sent: 0,
			failed: 0,
			skipped: 0
		};
	}

	const campaignsById = new Map(runnableCampaigns.map((row) => [row.id, row]));
	const campaignIds = [...campaignsById.keys()];

	const reconciliation = await reconcileClaimedGroupUpdateSends(supabase, campaignsById, {
		nowMs,
		claimLeaseMs: safeClaimLeaseMs,
		reconciliationJournal
	});

	let claimedCount = 0;
	let sent = 0;
	let failed = reconciliation.failedAmbiguous;
	let skipped = 0;
	const touchedEmailIds = new Set(reconciliation.touchedEmailIds);
	const renderedByCampaignId = new Map();
	const workerId = nextClaimWorkerId();

	const activeCampaignIds = campaignIds.slice(0, GROUP_UPDATE_PROFILE_BATCH_SIZE);

	for (let claimPass = 0; claimPass < 8 && claimedCount < safeBatchLimit; claimPass += 1) {
		const remainingLimit = safeBatchLimit - claimedCount;
		const { data: sends, error: sendsError } = await supabase
			.from('group_membership_email_sends')
			.select('id,email_id,recipient_email,created_at')
			.eq('send_state', 'pending')
			.is('error_text', null)
			.in('email_id', activeCampaignIds)
			.order('created_at', { ascending: true })
			.order('id', { ascending: true })
			.limit(remainingLimit);

		if (sendsError) throw sendsError;

		const candidateRows = sends ?? [];
		if (candidateRows.length < remainingLimit) {
			const campaignsWithUnclaimedRows = new Set(candidateRows.map((row) => row.email_id));
			for (const campaignId of activeCampaignIds) {
				if (!campaignsWithUnclaimedRows.has(campaignId)) {
					touchedEmailIds.add(campaignId);
				}
			}
		}
		if (!candidateRows.length) {
			break;
		}

		let claimedThisPass = 0;
		for (const send of candidateRows) {
			const emailCampaign = campaignsById.get(send.email_id);
			if (!emailCampaign || emailCampaign.status !== 'sending') continue;

			const stepNowIso = currentStepIso();
			const recipientEmail = safeTrim(send.recipient_email).toLowerCase();

			if (!isValidEmailAddress(recipientEmail)) {
				const { data: skippedRows, error: skipError } = await supabase
					.from('group_membership_email_sends')
					.update({
						send_state: 'skipped',
						error_text: 'Missing valid recipient email.',
						updated_at: stepNowIso
					})
					.eq('id', send.id)
					.eq('send_state', 'pending')
					.is('error_text', null)
					.select('id');
				const skippedRow = Array.isArray(skippedRows)
					? (skippedRows[0] ?? null)
					: (skippedRows ?? null);
				if (skipError) {
					console.error('Unable to mark invalid group update email send as skipped', skipError);
					continue;
				}
				if (skippedRow?.id) {
					claimedCount += 1;
					claimedThisPass += 1;
					skipped += 1;
					touchedEmailIds.add(emailCampaign.id);
				}
				continue;
			}

			let content = renderedByCampaignId.get(emailCampaign.id);
			if (!content) {
				content = await renderGroupUpdateEmailContent(emailCampaign);
				renderedByCampaignId.set(emailCampaign.id, content);
			}

			const claimToken = `${GROUP_UPDATE_CLAIM_PREFIX}${workerId}|${stepNowIso}`;
			const { data: claimedRows, error: claimError } = await supabase
				.from('group_membership_email_sends')
				.update({
					error_text: claimToken,
					updated_at: stepNowIso
				})
				.eq('id', send.id)
				.eq('send_state', 'pending')
				.is('error_text', null)
				.select('id');
			if (claimError) {
				console.error('Unable to claim group update email send', claimError);
				await supabase
					.from('group_membership_email_sends')
					.update({
						error_text: null,
						updated_at: currentStepIso()
					})
					.eq('id', send.id)
					.eq('send_state', 'pending')
					.eq('error_text', claimToken);
				continue;
			}
			const claimedSend = Array.isArray(claimedRows)
				? (claimedRows[0] ?? null)
				: (claimedRows ?? null);
			if (!claimedSend?.id) {
				continue;
			}

			claimedCount += 1;
			claimedThisPass += 1;
			touchedEmailIds.add(emailCampaign.id);

			try {
				await sendEmail(
					{
						to: recipientEmail,
						subject: emailCampaign.subject_template,
						html: content.html,
						text: content.text,
						tags: [
							{ Name: 'context', Value: 'group-update' },
							{ Name: 'group_membership_email_id', Value: String(emailCampaign.id) }
						],
						branding: content.branding
					},
					{ fetch: fetchImpl }
				);
			} catch (sendError) {
				const failedIso = currentStepIso();
				const { error: updateError } = await supabase
					.from('group_membership_email_sends')
					.update({
						send_state: 'failed',
						error_text: sendError?.message || 'Email send failed.',
						updated_at: failedIso
					})
					.eq('id', send.id)
					.eq('send_state', 'pending')
					.eq('error_text', claimToken);
				if (updateError) {
					console.error('Unable to store failed group update email send', updateError);
				}
				failed += 1;
				continue;
			}

			const sentAtIso = currentStepIso();
			reconciliationJournal.set(send.id, {
				emailId: emailCampaign.id,
				sentAt: sentAtIso
			});

			const persisted = await persistDeliveredGroupUpdateSend(supabase, send.id, sentAtIso);
			if (persisted.ok) {
				reconciliationJournal.delete(send.id);
			} else {
				console.error(
					'Unable to store sent group update email send; recorded for idempotent reconciliation',
					persisted.error
				);
				await updateCampaignReconcileSentMap(supabase, emailCampaign.id, (currentMap) => ({
					...currentMap,
					[send.id]: sentAtIso
				}));
			}
			sent += 1;
		}

		if (candidateRows.length < remainingLimit || claimedThisPass === candidateRows.length) {
			break;
		}
	}

	const refreshNowIso = currentStepIso();
	for (const emailId of touchedEmailIds) {
		try {
			await refreshGroupUpdateCampaignStatus(
				supabase,
				emailId,
				campaignsById.get(emailId) ?? null,
				refreshNowIso
			);
		} catch (refreshError) {
			console.error('Unable to refresh group update email campaign status', refreshError);
		}
	}

	return {
		processed: claimedCount + reconciliation.reconciled + reconciliation.failedAmbiguous,
		sent,
		failed,
		skipped
	};
}

export async function renderGroupUpdateEmailContent(emailCampaign) {
	const audienceFilters =
		emailCampaign?.audience_filters && typeof emailCampaign.audience_filters === 'object'
			? emailCampaign.audience_filters
			: {};
	const bodyTemplate = safeTrim(emailCampaign?.body_template);
	const contentFormat = safeTrim(audienceFilters.content_format).toLowerCase();
	const actionUrl = safeTrim(audienceFilters.action_url) || undefined;
	const actionLabel = safeTrim(audienceFilters.action_label) || undefined;
	const recipientReason = safeTrim(audienceFilters.recipient_reason) || undefined;

	if (contentFormat === 'markdown') {
		return {
			html: await renderLearnMarkdown(bodyTemplate),
			text: stripGroupNewsMarkdown(bodyTemplate),
			branding: {
				category: 'Group update',
				recipientReason,
				actionUrl,
				actionLabel
			}
		};
	}

	const html = bodyTemplate
		.split(/\n{2,}/)
		.map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
		.join('');

	return {
		html,
		text: bodyTemplate,
		branding: {
			category: 'Group update',
			recipientReason,
			actionUrl,
			actionLabel
		}
	};
}

/**
 * Checks whether an authenticated user can read `is_private = true` group updates
 * (site admin, group `owner`/`admin`, or active non-expired `group_memberships`).
 *
 * @param {any} supabase
 * @param {any} groupId
 * @param {any} userId
 * @returns {Promise<boolean>}
 */
export async function canViewerReadPrivateGroupNews(supabase, groupId, userId) {
	const normalizedGroupId = safeTrim(groupId);
	const normalizedUserId = safeTrim(userId);
	if (!supabase || !normalizedGroupId || !normalizedUserId) {
		return false;
	}

	const [profileRes, managerRes, membershipRes] = await Promise.all([
		Promise.resolve(
			supabase.from('profiles').select('admin').eq('user_id', normalizedUserId).maybeSingle()
		).catch(() => ({ data: null, error: null })),
		Promise.resolve(
			supabase
				.from('group_members')
				.select('role')
				.eq('group_id', normalizedGroupId)
				.eq('user_id', normalizedUserId)
				.in('role', ['owner', 'admin'])
		).catch(() => ({ data: [], error: null })),
		Promise.resolve(
			supabase
				.from('group_memberships')
				.select('id,status,ends_at')
				.eq('group_id', normalizedGroupId)
				.eq('user_id', normalizedUserId)
				.eq('status', 'active')
		).catch(() => ({ data: [], error: null }))
	]);

	if (profileRes?.data?.admin === true) {
		return true;
	}
	if (
		Array.isArray(managerRes?.data) &&
		managerRes.data.some((row) => row?.role === 'owner' || row?.role === 'admin')
	) {
		return true;
	}

	const nowMs = Date.now();
	if (
		Array.isArray(membershipRes?.data) &&
		membershipRes.data.some((row) => {
			if (row?.status !== 'active') return false;
			if (!row.ends_at) return true;
			const endsAtMs = new Date(row.ends_at).getTime();
			return Number.isFinite(endsAtMs) && endsAtMs > nowMs;
		})
	) {
		return true;
	}

	return false;
}

/**
 * Aggregates queued, sent, and failed delivery counts per `group_news_post_id`
 * for the Updates Studio management page.
 *
 * @param {any} serviceSupabase
 * @param {any} groupId
 * @param {string[]} [postIds]
 * @returns {Promise<Record<string, { queued: number, sent: number, failed: number, skipped: number, batchCount: number, lastStatus: string }>>}
 */
export async function listGroupUpdateDeliverySummaries(serviceSupabase, groupId, postIds = []) {
	const normalizedGroupId = safeTrim(groupId);
	if (!serviceSupabase || !normalizedGroupId) return {};

	const allowedPostIds =
		Array.isArray(postIds) && postIds.length
			? new Set(postIds.map((id) => safeTrim(id)).filter(Boolean))
			: null;
	if (allowedPostIds && !allowedPostIds.size) return {};

	let campaignQuery = serviceSupabase
		.from('group_membership_emails')
		.select('id,status,sent_count,failed_count,audience_filters,created_at,updated_at')
		.eq('group_id', normalizedGroupId);
	if (typeof campaignQuery.contains === 'function') {
		campaignQuery = campaignQuery.contains('audience_filters', { source: GROUP_UPDATE_SOURCE });
	}
	if (typeof campaignQuery.order === 'function') {
		campaignQuery = campaignQuery.order('created_at', { ascending: false });
	}

	let { data: campaignRows, error: campaignError } = await campaignQuery;
	if (campaignError) {
		const code = safeTrim(campaignError?.code).toUpperCase();
		if (code === '42703' || code === 'PGRST204') {
			const fallbackRes = await serviceSupabase
				.from('group_membership_emails')
				.select('id,status,sent_count,failed_count,audience_filters,created_at,updated_at')
				.eq('group_id', normalizedGroupId);
			if (fallbackRes.error) return {};
			campaignRows = fallbackRes.data;
		} else {
			throw campaignError;
		}
	}

	const matchedCampaigns = (campaignRows ?? []).filter((row) => {
		if (!row?.id) return false;
		if (row?.status === 'cancelled') return false;
		const filters =
			row?.audience_filters && typeof row.audience_filters === 'object'
				? row.audience_filters
				: null;
		if (filters?.source !== GROUP_UPDATE_SOURCE) return false;
		if (filters?.queue_state === 'staging') return false;
		const postId = safeTrim(filters?.group_news_post_id);
		if (!postId) return false;
		if (allowedPostIds && !allowedPostIds.has(postId)) return false;
		return true;
	});

	if (!matchedCampaigns.length) return {};

	const campaignIds = matchedCampaigns.map((row) => String(row.id));
	/** @type {Map<string, { pending: number, sent: number, failed: number, skipped: number, total: number }>} */
	const sendCountsByEmailId = new Map();

	for (let offset = 0; offset < campaignIds.length; offset += GROUP_UPDATE_PROFILE_BATCH_SIZE) {
		const idBatch = campaignIds.slice(offset, offset + GROUP_UPDATE_PROFILE_BATCH_SIZE);
		const { data: sendRows, error: sendError } = await serviceSupabase
			.from('group_membership_email_sends')
			.select('email_id,send_state')
			.in('email_id', idBatch);
		if (sendError) break;
		for (const send of sendRows ?? []) {
			const emailId = safeTrim(send?.email_id);
			if (!emailId) continue;
			const current = sendCountsByEmailId.get(emailId) ?? {
				pending: 0,
				sent: 0,
				failed: 0,
				skipped: 0,
				total: 0
			};
			current.total += 1;
			if (send.send_state === 'pending') current.pending += 1;
			else if (send.send_state === 'sent') current.sent += 1;
			else if (send.send_state === 'failed') current.failed += 1;
			else if (send.send_state === 'skipped') current.skipped += 1;
			sendCountsByEmailId.set(emailId, current);
		}
	}

	/** @type {Record<string, { queued: number, sent: number, failed: number, skipped: number, batchCount: number, lastStatus: string }>} */
	const summariesByPostId = {};

	for (const campaign of matchedCampaigns) {
		const postId = safeTrim(campaign.audience_filters?.group_news_post_id);
		if (!postId) continue;
		const sendCounts = sendCountsByEmailId.get(String(campaign.id));
		let queued = 0;
		let sent = 0;
		let failed = 0;
		let skipped = 0;

		if (sendCounts && sendCounts.total > 0) {
			queued = sendCounts.pending;
			sent = sendCounts.sent;
			failed = sendCounts.failed;
			skipped = sendCounts.skipped;
		} else {
			sent = Math.max(0, Number(campaign.sent_count) || 0);
			failed = Math.max(0, Number(campaign.failed_count) || 0);
			const expected = Math.max(
				0,
				Number(campaign?.audience_filters?.expected_recipient_count) || 0
			);
			if (['scheduled', 'sending'].includes(safeTrim(campaign.status))) {
				queued = Math.max(0, expected - sent - failed);
			}
		}

		const existing = summariesByPostId[postId] ?? {
			queued: 0,
			sent: 0,
			failed: 0,
			skipped: 0,
			batchCount: 0,
			lastStatus: safeTrim(campaign.status) || 'scheduled'
		};
		existing.queued += queued;
		existing.sent += sent;
		existing.failed += failed;
		existing.skipped += skipped;
		existing.batchCount += 1;
		summariesByPostId[postId] = existing;
	}

	return summariesByPostId;
}
