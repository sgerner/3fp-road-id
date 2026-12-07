import { decodeHtmlAttributeEntities } from '#lib/learn/wikiArchive.js';

/**
 * Return `true` when `rawUrl` points to a retired `*.supabase.co` host.
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isRetiredSupabaseHostUrl(rawUrl) {
	const decoded = decodeHtmlAttributeEntities(rawUrl).trim();
	if (!decoded || !/^https?:\/\//i.test(decoded)) return false;
	try {
		const parsed = new URL(decoded);
		const hostname = parsed.hostname.toLowerCase();
		return hostname === 'supabase.co' || hostname.endsWith('.supabase.co');
	} catch {
		return false;
	}
}

/**
 * Return `null` when `rawUrl` is empty or points to a retired `*.supabase.co` host,
 * while preserving valid `https://supabase.3fp.org`, relative paths, and third-party URLs.
 *
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function sanitizeStorageMediaUrl(rawUrl) {
	const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
	if (!trimmed) return null;
	if (isRetiredSupabaseHostUrl(trimmed)) return null;
	return trimmed;
}

/**
 * Filter a list of candidate media URLs, removing empty values and retired `*.supabase.co` URLs.
 *
 * @param {unknown} values
 * @returns {string[]}
 */
export function sanitizeStorageMediaUrlList(values) {
	if (!Array.isArray(values)) return [];
	/** @type {string[]} */
	const result = [];
	for (const value of values) {
		const sanitized = sanitizeStorageMediaUrl(value);
		if (sanitized) result.push(sanitized);
	}
	return result;
}

/**
 * Return a shallow copy of a group record with `logo_url` and `cover_photo_url`
 * sanitized against retired `*.supabase.co` hosts.
 *
 * @template {Record<string, any> | null | undefined} T
 * @param {T} group
 * @returns {T}
 */
export function sanitizeGroupMediaFields(group) {
	if (!group || typeof group !== 'object') return group;
	const hasLogo = 'logo_url' in group;
	const hasCover = 'cover_photo_url' in group;
	if (!hasLogo && !hasCover) return group;

	const nextLogo = hasLogo ? sanitizeStorageMediaUrl(group.logo_url) : undefined;
	const nextCover = hasCover ? sanitizeStorageMediaUrl(group.cover_photo_url) : undefined;
	if (
		(!hasLogo || nextLogo === group.logo_url) &&
		(!hasCover || nextCover === group.cover_photo_url)
	) {
		return group;
	}

	return /** @type {T} */ ({
		...group,
		...(hasLogo ? { logo_url: nextLogo } : {}),
		...(hasCover ? { cover_photo_url: nextCover } : {})
	});
}
