import { json } from '@sveltejs/kit';
import { getActivityClient, getActivityServiceClient } from '#lib/server/activities';
import { removePersistedAvatar, uploadAndPersistAvatar } from '#lib/server/profileAvatar';
import { normalizeProfileShape } from '#lib/server/profileSave';
import { loadRiderSafetyState, reconcileRiderSafetyData } from '#lib/server/roadIdProfile';
import { optimizeImageForStorage } from '#lib/server/storageImages';
import { enforceRateLimit, readFormData } from '#lib/server/security';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

async function buildReconciledProfile(supabase, userId, profileRow) {
	try {
		const safetyState = await loadRiderSafetyState(supabase, userId);
		const reconciled = reconcileRiderSafetyData({
			profileRow,
			roadIdRow: safetyState.roadIdProfile,
			emergencyContacts: safetyState.emergencyContacts
		});
		return normalizeProfileShape(profileRow, reconciled);
	} catch {
		return normalizeProfileShape(profileRow, null);
	}
}

export async function POST(event) {
	const { request, cookies } = event;
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	const storageClient = getActivityServiceClient() || supabase;
	if (!storageClient) {
		return json({ error: 'Avatar uploads are not configured.' }, { status: 500 });
	}

	const limited = enforceRateLimit(event, {
		name: 'profile-avatar-upload',
		key: user.id,
		limit: 12,
		windowMs: 60 * 60 * 1000
	});
	if (limited) return limited;
	const ipLimited = enforceRateLimit(event, {
		name: 'profile-avatar-upload-ip',
		limit: 24,
		windowMs: 60 * 60 * 1000
	});
	if (ipLimited) return ipLimited;
	const parsedForm = await readFormData(request, { maxBytes: 6 * 1024 * 1024 });
	if (!parsedForm.ok) return json({ error: parsedForm.error }, { status: parsedForm.status });
	const formData = parsedForm.value;
	const fileEntry = formData.get('file');
	if (!(fileEntry instanceof File)) {
		return json({ error: 'No image file was provided.' }, { status: 400 });
	}

	if (!ALLOWED_TYPES.has(fileEntry.type)) {
		return json({ error: 'Avatar must be a JPG, PNG, WEBP, or GIF image.' }, { status: 400 });
	}

	if (fileEntry.size > MAX_FILE_BYTES) {
		return json({ error: 'Avatar image exceeds the 5 MB upload limit.' }, { status: 400 });
	}

	const optimized = await optimizeImageForStorage(Buffer.from(await fileEntry.arrayBuffer()), {
		contentType: fileEntry.type,
		maxWidth: 512,
		maxHeight: 512,
		quality: 80
	});

	const result = await uploadAndPersistAvatar({
		userId: user.id,
		profileClient: supabase || storageClient,
		storageClient,
		optimized
	});
	if (!result.ok) {
		return json({ error: result.error }, { status: result.status });
	}

	const profile = await buildReconciledProfile(supabase || storageClient, user.id, result.profile);
	return json({ url: result.url, profile });
}

export async function DELETE(event) {
	const { cookies } = event;
	const { user, supabase } = await getActivityClient(cookies);
	if (!user?.id) {
		return json({ error: 'Authentication required.' }, { status: 401 });
	}

	const storageClient = getActivityServiceClient() || supabase;
	if (!storageClient) {
		return json({ error: 'Avatar storage is not configured.' }, { status: 500 });
	}

	const limited = enforceRateLimit(event, {
		name: 'profile-avatar-upload',
		key: user.id,
		limit: 12,
		windowMs: 60 * 60 * 1000
	});
	if (limited) return limited;
	const ipLimited = enforceRateLimit(event, {
		name: 'profile-avatar-upload-ip',
		limit: 24,
		windowMs: 60 * 60 * 1000
	});
	if (ipLimited) return ipLimited;

	const result = await removePersistedAvatar({
		userId: user.id,
		profileClient: supabase || storageClient,
		storageClient
	});
	if (!result.ok) {
		return json({ error: result.error }, { status: result.status });
	}

	const profile = await buildReconciledProfile(supabase || storageClient, user.id, result.profile);
	return json({ url: '', profile });
}
