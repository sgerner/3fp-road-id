import { error } from '@sveltejs/kit';
import { renderLearnMarkdown } from '#lib/learn/markdown.js';
import { estimateReadMinutes } from '#lib/learn/readingAid.js';
import {
	isTbagLegacyUrl,
	mapTbagLegacyUrl,
	TBAG_SOURCE_NAME
} from '#lib/microsites/tempeBicycleActionGroup.js';
import {
	PUBLIC_GROUP_NEWS_GROUP_COLUMNS,
	PUBLIC_GROUP_NEWS_POST_COLUMNS,
	PUBLIC_GROUP_NEWS_PROFILE_COLUMNS,
	PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS,
	buildGroupNewsPreviewText,
	getGroupNewsProfilesMap,
	getPublicGroupBySlug,
	getPublicGroupNewsPostBySlug,
	listPublicGroupNewsPosts,
	listPublicGroupNewsSummaries,
	normalizeGroupNewsSearch,
	stripGroupNewsMarkdown
} from '#lib/server/groupNewsPublic.js';

export {
	PUBLIC_GROUP_NEWS_GROUP_COLUMNS,
	PUBLIC_GROUP_NEWS_POST_COLUMNS,
	PUBLIC_GROUP_NEWS_PROFILE_COLUMNS,
	PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS,
	buildGroupNewsPreviewText,
	getGroupNewsProfilesMap,
	getPublicGroupBySlug,
	getPublicGroupNewsPostBySlug,
	listPublicGroupNewsPosts,
	listPublicGroupNewsSummaries,
	normalizeGroupNewsSearch,
	stripGroupNewsMarkdown
};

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
const GROUP_UPDATE_PROFILE_BATCH_SIZE = 200;
const GROUP_UPDATE_DELIVERY_BATCH_SIZE = 1000;
const GROUP_UPDATE_SEND_BATCH_LIMIT = 25;

/**
 * @param {(from: number, to: number) => PromiseLike<{ data: any[] | null, error: any }>} buildPageQuery
 * @param {number} [pageSize]
 */
async function fetchPagedQueryRows(buildPageQuery, pageSize = GROUP_UPDATE_AUDIENCE_PAGE_SIZE) {
	/** @type {any[]} */
	const rows = [];
	for (let offset = 0; ; offset += pageSize) {
		const { data, error: queryError } = await buildPageQuery(offset, offset + pageSize - 1);
		if (queryError) throw queryError;
		const page = data ?? [];
		rows.push(...page);
		if (page.length < pageSize) return rows;
	}
}

export function slugifyGroupNews(value) {
	return safeTrim(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^\w\s-]/g, '')
		.replace(/[\s_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

export function isGroupNewsPublished(post) {
	return Boolean(post?.published_at);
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

export async function ensureUniqueGroupNewsSlug(supabase, groupId, source, excludeId = null) {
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

/**
 * @param {any} supabase
 * @param {any} groupId
 * @param {{ limit?: number | null }} [options]
 */
export async function listPublishedGroupNewsPosts(supabase, groupId, { limit = null } = {}) {
	let query = supabase
		.from('group_news_posts')
		.select('*')
		.eq('group_id', groupId)
		.not('published_at', 'is', null)
		.eq('is_private', false)
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('created_at', { ascending: false });

	if (typeof limit === 'number' && limit > 0) {
		query = query.limit(limit);
	}

	const { data, error: queryError } = await query;
	if (queryError) throw queryError;
	return (data ?? []).map((post) => ({
		...post,
		preview_text: buildGroupNewsPreviewText(post)
	}));
}

const PUBLIC_GROUP_NEWS_SUMMARY_FIELD_SET = PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS.split(',');

export async function listPublishedGroupNewsSummaries(
	supabase,
	groupId,
	{ page = 1, pageSize = 24, search = '' } = {}
) {
	const normalizedPage = Math.max(1, Number.parseInt(String(page), 10) || 1);
	const normalizedPageSize = Math.min(48, Math.max(6, Number.parseInt(String(pageSize), 10) || 24));
	const normalizedSearch = normalizeGroupNewsSearch(search);
	const offset = (normalizedPage - 1) * normalizedPageSize;
	let query = supabase
		.from('group_news_posts')
		.select(PUBLIC_GROUP_NEWS_SUMMARY_COLUMNS, { count: 'exact' })
		.eq('group_id', groupId)
		.not('published_at', 'is', null)
		.eq('is_private', false)
		.order('published_at', { ascending: false, nullsFirst: false })
		.order('created_at', { ascending: false })
		.range(offset, offset + normalizedPageSize - 1);

	if (normalizedSearch) {
		const pattern = `%${normalizedSearch}%`;
		query = query.or(`title.ilike.${pattern},summary.ilike.${pattern},slug.ilike.${pattern}`);
	}

	const { data, count, error: queryError } = await query;
	if (queryError) throw queryError;

	return {
		posts: (data ?? [])
			.filter((post) => Boolean(post?.published_at) && post?.is_private !== true)
			.map((post) => {
				const projected = Object.fromEntries(
					PUBLIC_GROUP_NEWS_SUMMARY_FIELD_SET.filter((key) => post?.[key] !== undefined).map(
						(key) => [key, post[key]]
					)
				);
				return {
					...projected,
					preview_text:
						buildGroupNewsPreviewText(projected) || 'Open to read the full update from the archive.'
				};
			}),
		totalCount: Number(count || 0),
		page: normalizedPage,
		pageSize: normalizedPageSize,
		search: normalizedSearch
	};
}

export async function getGroupNewsPostBySlug(
	supabase,
	groupId,
	newsSlug,
	{ includeDrafts = false } = {}
) {
	let query = supabase
		.from('group_news_posts')
		.select('*')
		.eq('group_id', groupId)
		.eq('slug', newsSlug);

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

function internalizeTbagArchiveHtml(html) {
	return String(html || '')
		.replace(/<img\b[^>]*>/gi, (tag) => {
			const source = tag.match(/\bsrc=(['"])(.*?)\1/i)?.[2] || '';
			return source && isTbagLegacyUrl(source) ? '' : tag;
		})
		.replace(/href=(['"])(.*?)\1/gi, (match, quote, href) => {
			const mapped = mapTbagLegacyUrl(href);
			return mapped === href ? match : `href=${quote}${mapped}${quote}`;
		});
}

export async function buildGroupNewsView(post, { profiles = new Map() } = {}) {
	const isImportedTbagPost =
		isTbagLegacyUrl(post?.source_url) || safeTrim(post?.source_name) === TBAG_SOURCE_NAME;
	const bodyHtml = await renderLearnMarkdown(post?.body_markdown || '');
	return {
		...post,
		is_published: isGroupNewsPublished(post),
		cover_image_url:
			isImportedTbagPost && isTbagLegacyUrl(post?.cover_image_url)
				? null
				: post?.cover_image_url || null,
		bodyHtml: isImportedTbagPost ? internalizeTbagArchiveHtml(bodyHtml) : bodyHtml,
		preview_text: buildGroupNewsPreviewText(post),
		estimatedReadMinutes: estimateReadMinutes(post?.body_markdown || ''),
		authorProfile: profiles.get(post?.created_by_user_id) ?? null,
		editorProfile: profiles.get(post?.updated_by_user_id) ?? null
	};
}

export async function listGroupUpdateEmailRecipients(
	supabase,
	groupId,
	{ statuses = ['active'] } = {}
) {
	if (!supabase || !groupId) return [];
	const normalizedStatuses = normalizeGroupUpdateEmailAudienceStatuses(statuses);

	const nowMs = Date.now();
	const memberships = await fetchPagedQueryRows((from, to) =>
		supabase
			.from('group_memberships')
			.select('id,user_id,status,started_at,ends_at,created_at')
			.eq('group_id', groupId)
			.in('status', normalizedStatuses)
			.order('id', { ascending: true })
			.range(from, to)
	);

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
		const batchProfiles = await fetchPagedQueryRows((from, to) =>
			supabase
				.from('profiles')
				.select('user_id,email,full_name')
				.in('user_id', userIdBatch)
				.order('user_id', { ascending: true })
				.range(from, to)
		);
		profiles.push(...batchProfiles);
	}

	const profilesByUserId = new Map(profiles.map((profile) => [profile.user_id, profile]));

	return userIds
		.map((userId) => {
			const membership = membershipByUserId.get(userId);
			const profile = profilesByUserId.get(userId);
			const recipientEmail = safeTrim(profile?.email).toLowerCase();
			if (!membership?.id || !isValidEmailAddress(recipientEmail)) return null;
			return {
				membership_id: membership.id,
				recipient_user_id: userId,
				recipient_email: recipientEmail,
				recipient_name: safeTrim(profile?.full_name) || null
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
	const actionUrl = isPrivatePost
		? null
		: `${baseOrigin}/groups/${group.slug}/news?open=${encodeURIComponent(post.slug)}`;
	const actionLabel = isPrivatePost ? null : 'Read the full update';
	const subjectLine = `${group.name}: ${post.title}`;
	const textSummary = safeTrim(post.summary);
	const bodyMarkdown = [
		isPrivatePost
			? `**${group.name}** shared a private member update.`
			: `**${group.name}** posted a new update on 3 Feet Please.`,
		textSummary,
		safeTrim(post.body_markdown),
		actionUrl ? `[Read the full update on 3 Feet Please](${actionUrl})` : ''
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

	const { data: email, error: batchError } = await serviceSupabase
		.from('group_membership_emails')
		.insert({
			group_id: group.id,
			campaign_name: snapshot.campaignName,
			audience_filters: snapshot.audienceFilters,
			subject_template: snapshot.subjectLine,
			body_template: snapshot.bodyMarkdown,
			status: 'scheduled',
			scheduled_at: nowIso,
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
		updated_at: nowIso
	}));

	for (let offset = 0; offset < deliveries.length; offset += GROUP_UPDATE_DELIVERY_BATCH_SIZE) {
		const deliveryBatch = deliveries.slice(offset, offset + GROUP_UPDATE_DELIVERY_BATCH_SIZE);
		const { error: deliveryError } = await serviceSupabase
			.from('group_membership_email_sends')
			.insert(deliveryBatch);

		if (deliveryError) {
			await serviceSupabase.from('group_membership_emails').delete().eq('id', email.id);
			throw deliveryError;
		}
	}

	return { emailId: email.id, queuedCount: deliveries.length };
}

async function markDueGroupUpdateCampaignsAsSending(supabase) {
	const nowIso = new Date().toISOString();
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

async function refreshGroupUpdateCampaignStatus(supabase, emailId) {
	const sends = await fetchPagedQueryRows((from, to) =>
		supabase
			.from('group_membership_email_sends')
			.select('id,send_state')
			.eq('email_id', emailId)
			.order('id', { ascending: true })
			.range(from, to)
	);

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

	const nextStatus = summary.pending > 0 ? 'sending' : summary.failed > 0 ? 'failed' : 'sent';
	const finishedAt = summary.pending === 0 ? new Date().toISOString() : null;

	const { error: updateError } = await supabase
		.from('group_membership_emails')
		.update({
			status: nextStatus,
			sent_count: summary.sent,
			failed_count: summary.failed,
			sent_at: finishedAt,
			updated_at: new Date().toISOString()
		})
		.eq('id', emailId);

	if (updateError) throw updateError;
}

/**
 * @param {any} supabase
 * @param {{
 *   sendEmail: (payload: any, options?: any) => Promise<any>,
 *   fetch?: typeof fetch,
 *   batchLimit?: number
 * }} options
 */
export async function processQueuedGroupUpdateEmails(
	supabase,
	{ sendEmail, fetch: fetchImpl, batchLimit = GROUP_UPDATE_SEND_BATCH_LIMIT }
) {
	const safeBatchLimit = Math.max(
		1,
		Number.parseInt(String(batchLimit), 10) || GROUP_UPDATE_SEND_BATCH_LIMIT
	);
	await markDueGroupUpdateCampaignsAsSending(supabase);

	const { data: campaignRows, error: campaignsError } = await supabase
		.from('group_membership_emails')
		.select('id,group_id,campaign_name,subject_template,body_template,audience_filters,status')
		.eq('status', 'sending')
		.contains('audience_filters', { source: GROUP_UPDATE_SOURCE })
		.order('scheduled_at', { ascending: true })
		.limit(safeBatchLimit);

	if (campaignsError) throw campaignsError;

	const campaignIds = (campaignRows ?? []).map((row) => row.id).filter(Boolean);
	if (!campaignIds.length) {
		return {
			processed: 0,
			sent: 0,
			failed: 0,
			skipped: 0
		};
	}

	const campaignsById = new Map((campaignRows ?? []).map((row) => [row.id, row]));

	const { data: sends, error: sendsError } = await supabase
		.from('group_membership_email_sends')
		.select('id,email_id,recipient_email,created_at')
		.eq('send_state', 'pending')
		.in('email_id', campaignIds)
		.order('created_at', { ascending: true })
		.order('id', { ascending: true })
		.limit(safeBatchLimit);

	if (sendsError) throw sendsError;

	let sent = 0;
	let failed = 0;
	let skipped = 0;
	const touchedEmailIds = new Set();
	const renderedByCampaignId = new Map();

	for (const send of sends ?? []) {
		const emailCampaign = campaignsById.get(send.email_id);
		if (!emailCampaign || emailCampaign.status !== 'sending') continue;

		touchedEmailIds.add(emailCampaign.id);
		const nowIso = new Date().toISOString();
		const recipientEmail = safeTrim(send.recipient_email).toLowerCase();

		if (!isValidEmailAddress(recipientEmail)) {
			const { error: skipError } = await supabase
				.from('group_membership_email_sends')
				.update({
					send_state: 'skipped',
					error_text: 'Missing valid recipient email.',
					updated_at: nowIso
				})
				.eq('id', send.id);
			if (skipError) {
				console.error('Unable to mark invalid group update email send as skipped', skipError);
			}
			skipped += 1;
			continue;
		}

		try {
			let content = renderedByCampaignId.get(emailCampaign.id);
			if (!content) {
				content = await renderGroupUpdateEmailContent(emailCampaign);
				renderedByCampaignId.set(emailCampaign.id, content);
			}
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

			const { error: updateError } = await supabase
				.from('group_membership_email_sends')
				.update({
					send_state: 'sent',
					error_text: null,
					sent_at: nowIso,
					updated_at: nowIso
				})
				.eq('id', send.id);
			if (updateError) {
				console.error('Unable to store sent group update email send', updateError);
			}
			sent += 1;
		} catch (sendError) {
			const { error: updateError } = await supabase
				.from('group_membership_email_sends')
				.update({
					send_state: 'failed',
					error_text: sendError?.message || 'Email send failed.',
					updated_at: nowIso
				})
				.eq('id', send.id);
			if (updateError) {
				console.error('Unable to store failed group update email send', updateError);
			}
			failed += 1;
		}
	}

	for (const emailId of touchedEmailIds) {
		try {
			await refreshGroupUpdateCampaignStatus(supabase, emailId);
		} catch (refreshError) {
			console.error('Unable to refresh group update email campaign status', refreshError);
		}
	}

	return {
		processed: (sends ?? []).length,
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
