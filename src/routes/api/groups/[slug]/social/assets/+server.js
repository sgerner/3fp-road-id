import { json } from '@sveltejs/kit';
import { uploadGroupSocialMediaFiles } from '#lib/server/social/media';
import { authorizeGroupSocialManager } from '#lib/server/social/postRoutes';
import { enforceRateLimit, readFormData } from '#lib/server/security';

export async function POST(event) {
	const { request } = event;
	try {
		const authResult = await authorizeGroupSocialManager(event);
		if (!authResult.ok) return authResult.response;
		const { auth } = authResult;

		const limited = enforceRateLimit(event, {
			name: 'group-social-asset-upload',
			key: auth.userId,
			limit: 30,
			windowMs: 60 * 60 * 1000
		});
		if (limited) return limited;
		const parsedForm = await readFormData(request, { maxBytes: 128 * 1024 * 1024 });
		if (!parsedForm.ok) {
			return json({ error: parsedForm.error }, { status: parsedForm.status });
		}
		const formData = parsedForm.value;
		const files = formData.getAll('files').filter((entry) => entry instanceof File);
		const uploadResult = await uploadGroupSocialMediaFiles(auth.serviceSupabase, files, {
			allowEmpty: false,
			errorMode: 'response',
			useCanonicalFileName: true,
			includeContentHash: true
		});
		if (!uploadResult.ok) {
			return uploadResult.response;
		}

		return json({
			data: uploadResult.files
		});
	} catch (error) {
		console.error('Unable to upload group social media assets', error);
		return json(
			{ error: error?.message || 'Unable to upload social media assets.' },
			{ status: 500 }
		);
	}
}
