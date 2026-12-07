import { json } from '@sveltejs/kit';
import {
	createGroupSocialLibraryItem,
	listGroupSocialLibraryItems,
	listGroupSocialPosts,
	serializeSocialLibraryItem
} from '#lib/server/social/db';
import { normalizeMediaList, uploadGroupSocialMediaFiles } from '#lib/server/social/media';
import { authorizeGroupSocialManager } from '#lib/server/social/postRoutes';
import { cleanSocialText, normalizePostTarget } from '#lib/server/social/types';
import { enforceRateLimit, readFormData, readJsonBody } from '#lib/server/security';

function normalizeFilter(value) {
	const cleaned = cleanSocialText(value, 40).toLowerCase();
	if (cleaned === 'posted' || cleaned === 'scheduled' || cleaned === 'unused') return cleaned;
	return 'all';
}

function parseBooleanFlag(value) {
	if (typeof value === 'boolean') return value;
	const cleaned = cleanSocialText(value, 20).toLowerCase();
	return cleaned === 'true' || cleaned === '1' || cleaned === 'yes' || cleaned === 'on';
}

function buildUsageByLibraryItem(posts = []) {
	const usage = new Map();
	for (const post of posts) {
		const key = cleanSocialText(post?.content_library_item_id, 120);
		if (!key) continue;
		const status = cleanSocialText(post?.status, 40).toLowerCase();
		if (!usage.has(key)) {
			usage.set(key, { posted: false, scheduled: false, draft: false, usage_count: 0 });
		}
		const entry = usage.get(key);
		entry.usage_count += 1;
		if (status === 'published') entry.posted = true;
		if (status === 'scheduled' || status === 'queued' || status === 'publishing') {
			entry.scheduled = true;
		}
		if (status === 'draft') entry.draft = true;
	}
	return usage;
}

function usageFilterMatch(filter, entry) {
	if (filter === 'posted') return entry.posted;
	if (filter === 'scheduled') return entry.scheduled;
	if (filter === 'unused') return !entry.posted && !entry.scheduled && entry.usage_count === 0;
	return true;
}

export async function GET({ cookies, params, url }) {
	try {
		const authResult = await authorizeGroupSocialManager({ cookies, params });
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;
		const filter = normalizeFilter(url.searchParams.get('filter'));
		const [items, posts] = await Promise.all([
			listGroupSocialLibraryItems(auth.serviceSupabase, auth.group.id, { limit: 200 }),
			listGroupSocialPosts(auth.serviceSupabase, auth.group.id, { limit: 300 })
		]);
		const usageMap = buildUsageByLibraryItem(posts);
		const hydrated = items
			.map((item) => {
				const usage = usageMap.get(String(item.id)) || {
					posted: false,
					scheduled: false,
					draft: false,
					usage_count: 0
				};
				return {
					...serializeSocialLibraryItem(item),
					usage
				};
			})
			.filter((item) => usageFilterMatch(filter, item.usage));

		return json({ data: hydrated, filter });
	} catch (error) {
		console.error('Unable to load social content library', error);
		return json({ error: error?.message || 'Unable to load content library.' }, { status: 500 });
	}
}

export async function POST(event) {
	const { request } = event;
	try {
		const authResult = await authorizeGroupSocialManager(event);
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;
		const limited = enforceRateLimit(event, {
			name: 'group-social-library-upload',
			key: auth.userId,
			limit: 30,
			windowMs: 60 * 60 * 1000
		});
		if (limited) return limited;

		const contentType = cleanSocialText(request.headers.get('content-type'), 200).toLowerCase();
		/** @type {Array<Record<string, any>>} */
		let media = [];
		let caption = '';
		/** @type {string | null} */
		let aiPrompt = null;
		let postTarget = 'page';
		let aiAddPageText = false;
		/** @type {Record<string, any>} */
		let metadata = {};

		if (contentType.includes('multipart/form-data')) {
			const parsedForm = await readFormData(request, { maxBytes: 128 * 1024 * 1024 });
			if (!parsedForm.ok) {
				return json({ error: parsedForm.error }, { status: parsedForm.status });
			}
			const formData = parsedForm.value;
			const files = formData.getAll('files').filter((entry) => entry instanceof File);
			const uploadResult = await uploadGroupSocialMediaFiles(auth.serviceSupabase, files, {
				allowEmpty: true,
				errorMode: 'throw',
				useCanonicalFileName: false,
				includeContentHash: false
			});
			media = uploadResult.files;
			caption = cleanSocialText(formData.get('caption'), 4000);
			aiPrompt = cleanSocialText(formData.get('ai_prompt'), 3000) || null;
			postTarget = normalizePostTarget(formData.get('post_target'));
			aiAddPageText = postTarget === 'page' && parseBooleanFlag(formData.get('ai_add_page_text'));
		} else {
			const parsedBody = await readJsonBody(request, { maxBytes: 256 * 1024 });
			if (!parsedBody.ok) {
				return json({ error: parsedBody.error }, { status: parsedBody.status });
			}
			const body = parsedBody.value && typeof parsedBody.value === 'object' ? parsedBody.value : {};
			media = normalizeMediaList(body.media);
			caption = cleanSocialText(body.caption, 4000);
			aiPrompt = cleanSocialText(body.ai_prompt, 3000) || null;
			postTarget = normalizePostTarget(body.post_target);
			aiAddPageText = postTarget === 'page' && parseBooleanFlag(body.ai_add_page_text);
			if (body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)) {
				metadata = body.metadata;
			}
		}

		if (!media.length) {
			return json(
				{ error: 'Content library entries must include at least one uploaded image.' },
				{ status: 400 }
			);
		}

		const created = await createGroupSocialLibraryItem(auth.serviceSupabase, {
			group_id: auth.group.id,
			created_by: auth.userId,
			caption: postTarget === 'story' ? '' : caption,
			ai_prompt: aiPrompt,
			post_target: postTarget,
			ai_add_page_text: aiAddPageText,
			media,
			metadata
		});

		return json({ data: serializeSocialLibraryItem(created) });
	} catch (error) {
		console.error('Unable to save social content library entry', error);
		return json(
			{ error: error?.message || 'Unable to save content library entry.' },
			{ status: 500 }
		);
	}
}
