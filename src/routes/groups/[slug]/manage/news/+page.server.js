import { fail } from '@sveltejs/kit';
import { buildGroupNewsPreviewText } from '#lib/groups/newsPreview';
import {
	GROUP_UPDATE_EMAIL_AUDIENCE_STATUSES,
	countGroupUpdateEmailRecipients,
	getGroupNewsPostBySlug,
	getGroupNewsIntent,
	getGroupNewsPostById,
	getGroupNewsPostId,
	getGroupNewsClient,
	getGroupNewsServiceClient,
	isGroupNewsPublished,
	listGroupNewsPostsForManagement,
	listGroupUpdateDeliverySummaries,
	normalizeGroupUpdateEmailAudienceStatuses,
	normalizeGroupNewsPayload,
	queueGroupUpdateEmailBatch,
	requireGroupNewsManager,
	resolveGroupNewsPostSlug,
	toGroupNewsFormValues
} from '#lib/server/groupNews';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots';

function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export const load = async ({ parent, cookies, url }) => {
	const parentData = await parent();
	const { supabase } = await getGroupNewsClient(cookies);
	const serviceSupabase = getGroupNewsServiceClient();
	const rawPosts = await listGroupNewsPostsForManagement(supabase, parentData.group.id);
	/** @type {Record<string, any>} */
	let deliveryByPostId = {};
	let memberEmailCount = 0;
	let memberEmailCountsByStatus = {
		active: 0,
		past_due: 0,
		cancelled: 0
	};
	if (serviceSupabase) {
		try {
			const [activeCount, pastDueCount, cancelledCount] = await Promise.all([
				countGroupUpdateEmailRecipients(serviceSupabase, parentData.group.id, {
					statuses: ['active']
				}),
				countGroupUpdateEmailRecipients(serviceSupabase, parentData.group.id, {
					statuses: ['past_due']
				}),
				countGroupUpdateEmailRecipients(serviceSupabase, parentData.group.id, {
					statuses: ['cancelled']
				})
			]);
			memberEmailCountsByStatus = {
				active: activeCount,
				past_due: pastDueCount,
				cancelled: cancelledCount
			};
			memberEmailCount = activeCount;
		} catch (err) {
			console.warn('Failed to load update email recipient count for manage page', err);
			memberEmailCount = 0;
		}

		try {
			deliveryByPostId = await listGroupUpdateDeliverySummaries(
				serviceSupabase,
				parentData.group.id,
				rawPosts.map((post) => post.id)
			);
		} catch (err) {
			console.warn('Failed to load update delivery summaries for manage page', err);
			deliveryByPostId = {};
		}
	}

	const posts = rawPosts.map((post) => ({
		...post,
		delivery_summary: deliveryByPostId[post.id] ?? null
	}));
	const editSlug = url.searchParams.get('edit') || '';
	const selectedPost = editSlug ? (posts.find((post) => post.slug === editSlug) ?? null) : null;

	return {
		group: parentData.group,
		posts,
		deliveryByPostId,
		memberEmailCount,
		memberEmailCountsByStatus,
		emailAudienceStatusOptions: GROUP_UPDATE_EMAIL_AUDIENCE_STATUSES,
		selectedPost,
		selectedSlug: selectedPost?.slug || '',
		initialValues: toGroupNewsFormValues(selectedPost)
	};
};

export const actions = {
	default: async ({ request, cookies, params }) => {
		let fallbackValues = null;
		let fallbackEditingSlug = '';
		let fallbackEmailMembers = false;
		let fallbackAudienceStatuses = ['active'];

		try {
			const { user, supabase, group } = await requireGroupNewsManager(cookies, params.slug);
			const serviceSupabase = getGroupNewsServiceClient();
			const formData = await request.formData();
			const intent = getGroupNewsIntent(formData);
			const postId = getGroupNewsPostId(formData);
			const activeEditSlug = safeTrim(formData.get('activeEditSlug'));
			const shouldEmailMembers = formData.get('emailMembers') === 'on';
			const emailAudienceStatuses = normalizeGroupUpdateEmailAudienceStatuses(
				formData.getAll('emailAudienceStatuses')
			);
			const rawIsPrivate = safeTrim(formData.get('isPrivate')).toLowerCase();

			fallbackEmailMembers = shouldEmailMembers;
			fallbackAudienceStatuses = emailAudienceStatuses;
			fallbackValues = {
				postId: postId || '',
				title: safeTrim(formData.get('title')),
				slug: safeTrim(formData.get('slug')),
				summary: safeTrim(formData.get('summary')),
				bodyMarkdown: safeTrim(formData.get('bodyMarkdown')),
				isPrivate: rawIsPrivate === 'on' || rawIsPrivate === 'true' || rawIsPrivate === '1',
				emailAudienceStatuses
			};

			const existing = postId
				? await getGroupNewsPostById(supabase, group.id, postId, { includeDrafts: true })
				: null;
			fallbackEditingSlug = existing?.slug || activeEditSlug || '';

			if (intent === 'delete') {
				if (!existing) {
					return fail(404, { error: 'Update not found.' });
				}

				const { error: deleteError } = await supabase
					.from('group_news_posts')
					.delete()
					.eq('id', existing.id);

				if (deleteError) {
					return fail(400, {
						error: deleteError.message,
						values: toGroupNewsFormValues(existing),
						editingSlug: existing.slug,
						emailMembers: false,
						emailAudienceStatuses: ['active']
					});
				}

				invalidateGroupSnapshotCache({ groupId: group.id, slug: group.slug });

				const keepEditingOtherPost = Boolean(activeEditSlug && activeEditSlug !== existing.slug);
				const preservedPost = keepEditingOtherPost
					? await getGroupNewsPostBySlug(supabase, group.id, activeEditSlug, {
							includeDrafts: true
						})
					: null;

				return {
					success: true,
					intent: 'delete',
					deletedPostId: existing.id,
					deletedSlug: existing.slug,
					deletedTitle: existing.title,
					noticeTitle: 'Update deleted',
					noticeMessage: `“${existing.title}” was permanently deleted.`,
					editingSlug: preservedPost?.slug || '',
					values: preservedPost ? toGroupNewsFormValues(preservedPost) : null,
					emailMembers: false,
					emailAudienceStatuses: ['active']
				};
			}

			const payload = normalizeGroupNewsPayload(formData);
			const wasPublished = isGroupNewsPublished(existing);
			const slug = await resolveGroupNewsPostSlug(supabase, {
				groupId: group.id,
				existingPost: existing,
				requestedSlug: payload.slug,
				title: payload.title
			});
			const nowIso = new Date().toISOString();
			const nextPublishedAt = intent === 'publish' ? existing?.published_at || nowIso : null;

			/** @type {any} */
			let savedPost = null;

			if (existing) {
				const { data: updatedRow, error: updateError } = await supabase
					.from('group_news_posts')
					.update({
						...payload,
						slug,
						published_at: nextPublishedAt,
						updated_by_user_id: user.id,
						updated_at: nowIso
					})
					.eq('id', existing.id)
					.select('*')
					.single();

				if (updateError) {
					return fail(400, {
						error: updateError.message,
						values: {
							postId: existing.id,
							title: payload.title,
							slug: existing.slug,
							summary: payload.summary ?? '',
							bodyMarkdown: payload.body_markdown,
							isPrivate: Boolean(payload.is_private),
							emailAudienceStatuses
						},
						editingSlug: existing.slug,
						emailMembers: shouldEmailMembers,
						emailAudienceStatuses
					});
				}
				savedPost = updatedRow;
			} else {
				const { data: insertedRow, error: insertError } = await supabase
					.from('group_news_posts')
					.insert({
						...payload,
						group_id: group.id,
						slug,
						published_at: nextPublishedAt,
						created_by_user_id: user.id,
						updated_by_user_id: user.id,
						updated_at: nowIso
					})
					.select('*')
					.single();

				if (insertError) {
					return fail(400, {
						error: insertError.message,
						values: {
							postId: '',
							title: payload.title,
							slug: payload.slug,
							summary: payload.summary ?? '',
							bodyMarkdown: payload.body_markdown,
							isPrivate: Boolean(payload.is_private),
							emailAudienceStatuses
						},
						emailMembers: shouldEmailMembers,
						emailAudienceStatuses
					});
				}
				savedPost = insertedRow;
			}

			invalidateGroupSnapshotCache({ groupId: group.id, slug: group.slug });

			const savedValues = {
				...toGroupNewsFormValues(savedPost),
				emailAudienceStatuses
			};
			const serializeActionPost = (
				/** @type {any} */ row,
				/** @type {Record<string, any> | null} */ deliverySummary = null
			) => ({
				...row,
				is_published: isGroupNewsPublished(row),
				preview_text: row?.preview_text ?? buildGroupNewsPreviewText(row),
				...(deliverySummary ? { delivery_summary: deliverySummary } : {})
			});
			let queuedEmailCount = 0;
			/** @type {Record<string, any> | null} */
			let postDeliverySummary = null;

			if (intent === 'publish' && shouldEmailMembers) {
				if (!serviceSupabase) {
					return fail(500, {
						error: 'Update saved, but the email queue is not configured in this environment.',
						post: serializeActionPost(savedPost),
						values: savedValues,
						editingSlug: slug,
						emailMembers: true,
						emailAudienceStatuses
					});
				}

				const publishedPost =
					(await getGroupNewsPostBySlug(serviceSupabase, group.id, slug, {
						includeDrafts: true
					})) ?? savedPost;
				if (!publishedPost) {
					return fail(500, {
						error: 'Update saved, but the published version could not be loaded for email.',
						post: serializeActionPost(savedPost),
						values: savedValues,
						editingSlug: slug,
						emailMembers: true,
						emailAudienceStatuses
					});
				}

				try {
					const queued = await queueGroupUpdateEmailBatch(serviceSupabase, {
						group,
						post: publishedPost,
						requestedByUserId: user.id,
						origin: getConfiguredPublicOrigin(),
						audienceStatuses: emailAudienceStatuses
					});
					if (!queued.queuedCount) {
						return fail(400, {
							error:
								'This update was published, but there are no matching members with email addresses to send to.',
							post: serializeActionPost(publishedPost),
							values: {
								...toGroupNewsFormValues(publishedPost),
								emailAudienceStatuses
							},
							editingSlug: slug,
							emailMembers: true,
							emailAudienceStatuses
						});
					}
					queuedEmailCount = queued.queuedCount;
					try {
						const refreshedSummaries = await listGroupUpdateDeliverySummaries(
							serviceSupabase,
							group.id,
							[publishedPost.id]
						);
						postDeliverySummary = refreshedSummaries[publishedPost.id] ?? {
							queued: queuedEmailCount,
							sent: 0,
							failed: 0,
							skipped: 0,
							batchCount: 1,
							lastStatus: 'scheduled'
						};
					} catch {
						postDeliverySummary = {
							queued: queuedEmailCount,
							sent: 0,
							failed: 0,
							skipped: 0,
							batchCount: 1,
							lastStatus: 'scheduled'
						};
					}
				} catch (queueError) {
					return fail(500, {
						error: queueError?.message || 'Update saved, but member emails could not be queued.',
						post: serializeActionPost(publishedPost),
						values: {
							...toGroupNewsFormValues(publishedPost),
							emailAudienceStatuses
						},
						editingSlug: slug,
						emailMembers: true,
						emailAudienceStatuses
					});
				}
			}

			let noticeTitle = 'Draft saved';
			let noticeMessage = 'Your draft update has been saved.';

			if (intent === 'save_draft') {
				if (wasPublished) {
					noticeTitle = 'Unpublished to draft';
					noticeMessage = 'This update is now a draft and hidden from public pages.';
				}
			} else {
				noticeTitle = payload.is_private
					? 'Private update saved'
					: wasPublished
						? 'Published update saved'
						: 'Update published';
				const visibilityCopy = payload.is_private
					? 'Saved privately and hidden from public pages.'
					: 'Live on your group updates archive.';
				const emailCopy =
					queuedEmailCount > 0
						? ` Queued email delivery to ${queuedEmailCount} ${queuedEmailCount === 1 ? 'member' : 'members'}.`
						: '';
				noticeMessage = `${visibilityCopy}${emailCopy}`;
			}

			return {
				success: true,
				intent,
				editingSlug: slug,
				post: serializeActionPost(savedPost, postDeliverySummary),
				values: savedValues,
				emailMembers: false,
				emailAudienceStatuses,
				queuedEmailCount,
				noticeTitle,
				noticeMessage
			};
		} catch (actionError) {
			return fail(actionError?.status || 400, {
				error: actionError?.body?.message || actionError?.message || 'Unable to save update.',
				...(fallbackValues ? { values: fallbackValues } : {}),
				...(fallbackEditingSlug ? { editingSlug: fallbackEditingSlug } : {}),
				emailMembers: fallbackEmailMembers,
				emailAudienceStatuses: fallbackAudienceStatuses
			});
		}
	}
};
