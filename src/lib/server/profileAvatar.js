import { upsertOwnProfileRow } from './roadIdProfile.js';

export const AVATAR_BUCKET_NAME = 'storage';

export function buildAvatarObjectPath(userId, extension) {
	return `profiles/${userId}/avatar.${extension}`;
}

export function avatarObjectPathFromPublicUrl(value) {
	if (!value || typeof value !== 'string') return null;
	try {
		const parsed = new URL(value);
		const marker = `/storage/v1/object/public/${AVATAR_BUCKET_NAME}/`;
		const index = parsed.pathname.indexOf(marker);
		if (index === -1) return null;
		return decodeURIComponent(parsed.pathname.slice(index + marker.length));
	} catch {
		return null;
	}
}

function isOwnedAvatarObjectPath(userId, objectPath) {
	if (!userId || !objectPath) return false;
	return objectPath.startsWith(`profiles/${userId}/`) && !objectPath.includes('..');
}

/**
 * Uploads an optimized avatar image, persists `profiles.avatar_url` FIRST, and only
 * deletes any replaced Storage object AFTER the profile row update succeeds.
 * @param {{
 *   userId: string,
 *   profileClient: any,
 *   storageClient: any,
 *   optimized: { buffer: Uint8Array | Buffer, contentType: string, extension: string },
 *   now?: number
 * }} params
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, url: string, profile: Record<string, any> | null }
 * >}
 */
export async function uploadAndPersistAvatar({
	userId,
	profileClient,
	storageClient,
	optimized,
	now = Date.now()
}) {
	const { data: currentProfile, error: readError } = await profileClient
		.from('profiles')
		.select('avatar_url')
		.eq('user_id', userId)
		.maybeSingle();
	if (readError) {
		return {
			ok: false,
			status: 500,
			error: readError.message || 'Unable to load current profile picture.'
		};
	}

	const previousPath = avatarObjectPathFromPublicUrl(currentProfile?.avatar_url);
	const objectPath = buildAvatarObjectPath(userId, optimized.extension);

	const { error: uploadError } = await storageClient.storage
		.from(AVATAR_BUCKET_NAME)
		.upload(objectPath, optimized.buffer, {
			contentType: optimized.contentType,
			upsert: true
		});

	if (uploadError) {
		return {
			ok: false,
			status: 500,
			error: uploadError.message || 'Unable to upload avatar image.'
		};
	}

	const { data: publicUrlData } = storageClient.storage
		.from(AVATAR_BUCKET_NAME)
		.getPublicUrl(objectPath);
	if (!publicUrlData?.publicUrl) {
		return { ok: false, status: 500, error: 'Unable to resolve avatar URL.' };
	}

	const nextAvatarUrl = `${publicUrlData.publicUrl}?v=${now}`;
	const { data: updatedProfile, error: profileError } = await upsertOwnProfileRow(
		profileClient,
		userId,
		{ avatar_url: nextAvatarUrl }
	);

	if (profileError) {
		// Never delete previousPath when profile update fails; clean up new object only if distinct.
		if (objectPath !== previousPath) {
			await storageClient.storage
				.from(AVATAR_BUCKET_NAME)
				.remove([objectPath])
				.catch(() => null);
		}
		return {
			ok: false,
			status: 500,
			error: profileError.message || 'Unable to save profile picture.'
		};
	}

	if (
		previousPath &&
		previousPath !== objectPath &&
		isOwnedAvatarObjectPath(userId, previousPath)
	) {
		await storageClient.storage
			.from(AVATAR_BUCKET_NAME)
			.remove([previousPath])
			.catch(() => null);
	}

	return {
		ok: true,
		url: nextAvatarUrl,
		profile: updatedProfile ?? null
	};
}

/**
 * Clears `profiles.avatar_url` FIRST, and removes the old Storage file ONLY after
 * the database update succeeds.
 * @param {{
 *   userId: string,
 *   profileClient: any,
 *   storageClient: any
 * }} params
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, url: string, profile: Record<string, any> | null }
 * >}
 */
export async function removePersistedAvatar({ userId, profileClient, storageClient }) {
	const { data: currentProfile, error: readError } = await profileClient
		.from('profiles')
		.select('avatar_url')
		.eq('user_id', userId)
		.maybeSingle();
	if (readError) {
		return {
			ok: false,
			status: 500,
			error: readError.message || 'Unable to load current profile picture.'
		};
	}

	const previousPath = avatarObjectPathFromPublicUrl(currentProfile?.avatar_url);
	const { data: updatedProfile, error: profileError } = await upsertOwnProfileRow(
		profileClient,
		userId,
		{ avatar_url: null }
	);

	if (profileError) {
		return {
			ok: false,
			status: 500,
			error: profileError.message || 'Unable to remove profile picture.'
		};
	}

	if (previousPath && isOwnedAvatarObjectPath(userId, previousPath)) {
		await storageClient.storage
			.from(AVATAR_BUCKET_NAME)
			.remove([previousPath])
			.catch(() => null);
	}

	return {
		ok: true,
		url: '',
		profile: updatedProfile ?? null
	};
}
