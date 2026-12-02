import { json } from '@sveltejs/kit';
import { PUBLIC_SUPABASE_URL } from '$app/env/public';
import { uploadCanonicalMediaAsset } from '#lib/server/mediaAssets';
import { cleanSocialText } from '#lib/server/social/types';

export const GROUP_SOCIAL_MEDIA_BUCKET = 'group-social-media';
export const GROUP_SOCIAL_MEDIA_PUBLIC_PATH = `/storage/v1/object/public/${GROUP_SOCIAL_MEDIA_BUCKET}/`;
export const GROUP_SOCIAL_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const GROUP_SOCIAL_MAX_FILES = 8;
export const GROUP_SOCIAL_ALLOWED_MIME_TYPES = new Set([
	'image/jpeg',
	'image/png',
	'image/webp',
	'image/gif'
]);

/**
 * @param {string} message
 * @param {'response' | 'throw'} errorMode
 * @returns {{ ok: false, files: [], response: Response }}
 */
function failUploadValidation(message, errorMode) {
	if (errorMode === 'throw') {
		throw new Error(message);
	}
	return {
		ok: false,
		files: [],
		response: json({ error: message }, { status: 400 })
	};
}

/**
 * Validate and upload multipart image files to the canonical `group-social-media`
 * bucket while preserving per-route validation and payload conventions.
 *
 * @param {any} supabase
 * @param {unknown} files
 * @param {{
 *   allowEmpty?: boolean,
 *   emptyError?: string,
 *   errorMode?: 'response' | 'throw',
 *   useCanonicalFileName?: boolean,
 *   includeContentHash?: boolean
 * }} [options]
 * @param {{
 *   uploadCanonicalMediaAsset?: (options: any) => Promise<any>
 * }} [dependencies]
 * @returns {Promise<
 *   | { ok: true, files: Array<Record<string, any>>, response: null }
 *   | { ok: false, files: [], response: Response }
 * >}
 */
export async function uploadGroupSocialMediaFiles(
	supabase,
	files,
	{
		allowEmpty = false,
		emptyError = 'No images were provided.',
		errorMode = 'response',
		useCanonicalFileName = true,
		includeContentHash = true
	} = {},
	dependencies = {}
) {
	if (errorMode !== 'response' && errorMode !== 'throw') {
		throw new TypeError("errorMode must be 'response' or 'throw'.");
	}
	if (typeof allowEmpty !== 'boolean') {
		throw new TypeError('allowEmpty must be a boolean.');
	}
	if (typeof useCanonicalFileName !== 'boolean') {
		throw new TypeError('useCanonicalFileName must be a boolean.');
	}
	if (typeof includeContentHash !== 'boolean') {
		throw new TypeError('includeContentHash must be a boolean.');
	}

	const fileList = Array.isArray(files) ? files.filter((entry) => entry instanceof File) : [];
	if (!fileList.length) {
		if (allowEmpty) {
			return { ok: true, files: [], response: null };
		}
		return failUploadValidation(emptyError, errorMode);
	}
	if (fileList.length > GROUP_SOCIAL_MAX_FILES) {
		return failUploadValidation(
			`You can upload up to ${GROUP_SOCIAL_MAX_FILES} files at once.`,
			errorMode
		);
	}

	const uploadAssetFn = dependencies.uploadCanonicalMediaAsset ?? uploadCanonicalMediaAsset;
	/** @type {Array<Record<string, any>>} */
	const uploaded = [];

	for (const file of fileList) {
		if (!GROUP_SOCIAL_ALLOWED_MIME_TYPES.has(file.type)) {
			return failUploadValidation(`Unsupported file type: ${file.type || file.name}`, errorMode);
		}
		if (file.size > GROUP_SOCIAL_MAX_FILE_BYTES) {
			return failUploadValidation(`${file.name} exceeds the 15 MB upload limit.`, errorMode);
		}

		const uploadedAsset = await uploadAssetFn({
			supabase,
			bucketId: GROUP_SOCIAL_MEDIA_BUCKET,
			contentType: file.type,
			buffer: await file.arrayBuffer(),
			fileName: file.name,
			sizeBytes: file.size
		});

		const url = uploadedAsset?.url || null;
		if (!url) continue;

		/** @type {Record<string, any>} */
		const record = {
			url,
			file_name: useCanonicalFileName ? uploadedAsset.file_name || file.name : file.name,
			mime_type: uploadedAsset.mime_type || file.type,
			size_bytes: uploadedAsset.size_bytes ?? file.size,
			object_path: uploadedAsset.object_path || null,
			bucket: GROUP_SOCIAL_MEDIA_BUCKET
		};
		if (includeContentHash) {
			record.content_hash = uploadedAsset.content_hash || null;
		}
		uploaded.push(record);
	}

	return {
		ok: true,
		files: uploaded,
		response: null
	};
}

/**
 * Normalize raw media payload entries into `{ url }` (strings) or
 * `{ url, type }` (objects).
 *
 * @param {unknown} value
 * @returns {Array<{ url: string, type?: string }>}
 */
export function normalizeMediaList(value) {
	if (!Array.isArray(value)) return [];
	/** @type {Array<{ url: string, type?: string }>} */
	const normalized = [];
	for (const entry of value) {
		if (typeof entry === 'string') {
			const url = cleanSocialText(entry, 2000);
			if (!url) continue;
			normalized.push({ url });
			continue;
		}
		if (!entry || typeof entry !== 'object') continue;
		const record = /** @type {Record<string, any>} */ (entry);
		const url = cleanSocialText(record.url || record.public_url || record.src, 2000);
		if (!url) continue;
		normalized.push({ url, type: cleanSocialText(record.type, 40) || 'image' });
	}
	return normalized;
}

/**
 * Extract normalized media URL strings from a media list.
 *
 * @param {unknown} media
 * @returns {string[]}
 */
export function extractMediaUrls(media) {
	return normalizeMediaList(media).map((entry) => entry.url);
}

/**
 * Verify that a media URL points to the public `group-social-media` storage
 * bucket on the configured Supabase instance.
 *
 * @param {unknown} value
 * @param {{ strictOrigin?: boolean, supabaseUrl?: string }} [options]
 * @returns {boolean}
 */
export function isManagedSocialMediaUrl(
	value,
	{ strictOrigin = true, supabaseUrl = PUBLIC_SUPABASE_URL } = {}
) {
	if (typeof strictOrigin !== 'boolean') {
		throw new TypeError('strictOrigin must be a boolean.');
	}
	const mediaUrl = cleanSocialText(value, 2000);
	if (!mediaUrl) return false;
	try {
		const parsed = new URL(mediaUrl);
		const expected = new URL(supabaseUrl);
		if (strictOrigin) {
			if (parsed.origin !== expected.origin || parsed.username || parsed.password) return false;
		} else if (parsed.host !== expected.host) {
			return false;
		}
		return parsed.pathname.includes(GROUP_SOCIAL_MEDIA_PUBLIC_PATH);
	} catch {
		return false;
	}
}
