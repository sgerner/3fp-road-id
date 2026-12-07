import { json } from '@sveltejs/kit';
import {
	deleteGroupSocialLibraryItem,
	getGroupSocialLibraryItemById,
	serializeSocialLibraryItem,
	updateGroupSocialLibraryItem
} from '#lib/server/social/db';
import { normalizeMediaList } from '#lib/server/social/media';
import { authorizeGroupSocialManager } from '#lib/server/social/postRoutes';
import { cleanSocialText, normalizePostTarget } from '#lib/server/social/types';
import { readJsonBody } from '#lib/server/security';

export async function PATCH(event) {
	try {
		const authResult = await authorizeGroupSocialManager(event);
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const existing = await getGroupSocialLibraryItemById(
			auth.serviceSupabase,
			auth.group.id,
			event?.params?.itemId || ''
		);
		if (!existing) {
			return json({ error: 'Content library entry not found.' }, { status: 404 });
		}

		const parsedBody = await readJsonBody(event.request, { maxBytes: 256 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const body = parsedBody.value && typeof parsedBody.value === 'object' ? parsedBody.value : {};

		/** @type {Record<string, any>} */
		const patch = {};
		const nextPostTarget =
			body.post_target !== undefined
				? normalizePostTarget(body.post_target)
				: normalizePostTarget(existing.post_target);

		if (body.post_target !== undefined) {
			patch.post_target = nextPostTarget;
		}
		if (body.caption !== undefined) {
			patch.caption = nextPostTarget === 'story' ? '' : cleanSocialText(body.caption, 4000);
		} else if (nextPostTarget === 'story' && existing.post_target !== 'story') {
			patch.caption = '';
		}
		if (body.ai_prompt !== undefined) {
			patch.ai_prompt = cleanSocialText(body.ai_prompt, 3000) || null;
		}
		if (body.ai_add_page_text !== undefined) {
			patch.ai_add_page_text = nextPostTarget === 'page' && body.ai_add_page_text === true;
		} else if (nextPostTarget === 'story') {
			patch.ai_add_page_text = false;
		}
		if (body.media !== undefined) {
			const media = normalizeMediaList(body.media);
			if (!media.length) {
				return json(
					{ error: 'Content library entries must include at least one uploaded image.' },
					{ status: 400 }
				);
			}
			patch.media = media;
		}
		if (body.metadata !== undefined) {
			patch.metadata =
				body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
					? body.metadata
					: {};
		}

		const updated = await updateGroupSocialLibraryItem(
			auth.serviceSupabase,
			auth.group.id,
			existing.id,
			patch
		);

		return json({ data: serializeSocialLibraryItem(updated) });
	} catch (error) {
		console.error('Unable to update social content library entry', error);
		return json(
			{ error: error?.message || 'Unable to update content library entry.' },
			{ status: 500 }
		);
	}
}

export async function DELETE(event) {
	try {
		const authResult = await authorizeGroupSocialManager(event);
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const existing = await getGroupSocialLibraryItemById(
			auth.serviceSupabase,
			auth.group.id,
			event?.params?.itemId || ''
		);
		if (!existing) {
			return json({ error: 'Content library entry not found.' }, { status: 404 });
		}

		await deleteGroupSocialLibraryItem(auth.serviceSupabase, auth.group.id, existing.id);
		return json({ data: serializeSocialLibraryItem(existing), deleted: true });
	} catch (error) {
		console.error('Unable to delete social content library entry', error);
		return json(
			{ error: error?.message || 'Unable to delete content library entry.' },
			{ status: 500 }
		);
	}
}
