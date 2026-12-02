import { safeProfileUrl } from './profileSave.js';
import { upsertOwnProfileRow } from './roadIdProfile.js';

export const AVATAR_BUCKET_NAME = 'storage';
const ALLOWED_AVATAR_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const SAFE_AVATAR_OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isSafeAvatarUserId(userId) {
	return typeof userId === 'string' && SAFE_AVATAR_OWNER_ID_PATTERN.test(userId);
}

export function buildAvatarObjectPath(userId, extension) {
	const cleanExt = String(extension ?? '')
		.trim()
		.toLowerCase();
	if (!isSafeAvatarUserId(userId) || !ALLOWED_AVATAR_EXTENSIONS.has(cleanExt)) {
		return null;
	}
	return `profiles/${userId}/avatar.${cleanExt}`;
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
	if (!isSafeAvatarUserId(userId) || !objectPath) return false;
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
	if (!isSafeAvatarUserId(userId) || !profileClient || !storageClient) {
		return { ok: false, status: 400, error: 'Invalid avatar upload request.' };
	}
	const objectPath = buildAvatarObjectPath(userId, optimized?.extension);
	if (!objectPath) {
		return { ok: false, status: 400, error: 'Avatar must be a JPG, PNG, WEBP, or GIF image.' };
	}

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
	const nextAvatarUrl = publicUrlData?.publicUrl
		? safeProfileUrl(`${publicUrlData.publicUrl}?v=${now}`)
		: '';
	if (!nextAvatarUrl) {
		if (objectPath !== previousPath) {
			await storageClient.storage
				.from(AVATAR_BUCKET_NAME)
				.remove([objectPath])
				.catch(() => null);
		}
		return { ok: false, status: 500, error: 'Unable to resolve avatar URL.' };
	}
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
	if (!isSafeAvatarUserId(userId) || !profileClient || !storageClient) {
		return { ok: false, status: 400, error: 'Invalid avatar removal request.' };
	}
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
