const PUBLIC_STORAGE_PATH_PREFIX = '/storage/v1/object/public/';
const FAVICON_PATH_PATTERN =
	/(?:^|\/)(?:favicon(?:[^/]*)|apple-touch-icon(?:[^/]*))(?:\.[a-z0-9]+)?$|\.ico$/i;

/**
 * Normalize an image URL for duplicate comparison (case-insensitive host,
 * https protocol normalization, no hash fragment, no redundant trailing slash).
 *
 * @param {string | null | undefined} value
 * @returns {string}
 */
export function normalizeMediaUrl(value) {
	const raw = String(value || '').trim();
	if (!raw) return '';
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return raw;
		}
		const hostname = parsed.hostname.toLowerCase();
		const port = parsed.port ? `:${parsed.port}` : '';
		const pathname =
			parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
		return `https://${hostname}${port}${pathname}${parsed.search}`;
	} catch {
		return raw.replace(/#.*$/, '').replace(/\/+$/, '');
	}
}

/**
 * Return true when a URL points to a site favicon or touch icon that should
 * never be stretched across a 16:9 or hero cover banner.
 *
 * @param {string | null | undefined} value
 * @returns {boolean}
 */
export function isFaviconMediaUrl(value) {
	const raw = String(value || '').trim();
	if (!raw) return false;
	try {
		const parsed = new URL(raw, 'https://example.invalid');
		return FAVICON_PATH_PATTERN.test(parsed.pathname);
	} catch {
		const pathOnly = raw.split(/[?#]/, 1)[0] || '';
		return FAVICON_PATH_PATTERN.test(pathOnly);
	}
}

/**
 * Return true when a URL points to a retired *.supabase.co public storage object.
 *
 * @param {string | null | undefined} value
 * @returns {boolean}
 */
export function isRetiredSupabaseStorageUrl(value) {
	const raw = String(value || '').trim();
	if (!raw) return false;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
		const hostname = parsed.hostname.toLowerCase();
		return (
			hostname.endsWith('.supabase.co') &&
			hostname.length > '.supabase.co'.length &&
			parsed.pathname.startsWith(PUBLIC_STORAGE_PATH_PREFIX)
		);
	} catch {
		return false;
	}
}

/**
 * Resolve a group's cover photo URL only when it is distinct from the club logo
 * and is not a favicon/touch-icon asset.
 *
 * @param {{ cover_photo_url?: string | null, logo_url?: string | null } | null | undefined} group
 * @returns {string}
 */
export function resolveDistinctGroupCoverUrl(group) {
	const cover = String(group?.cover_photo_url || '').trim();
	if (!cover) return '';
	if (isFaviconMediaUrl(cover)) return '';
	const logo = String(group?.logo_url || '').trim();
	if (logo && normalizeMediaUrl(cover) === normalizeMediaUrl(logo)) {
		return '';
	}
	return cover;
}

/**
 * @param {{ cover_photo_url?: string | null, logo_url?: string | null } | null | undefined} group
 * @returns {boolean}
 */
export function hasDistinctGroupCover(group) {
	return Boolean(resolveDistinctGroupCoverUrl(group));
}

/**
 * @param {{ cover_photo_url?: string | null, logo_url?: string | null } | null | undefined} group
 * @returns {boolean}
 */
export function hasActiveDistinctGroupCover(group) {
	const cover = resolveDistinctGroupCoverUrl(group);
	return Boolean(cover && !isRetiredSupabaseStorageUrl(cover));
}

/**
 * Stable-rank groups so discovery surfaces prefer clubs with distinct,
 * non-retired cover photos before falling back to other candidates.
 *
 * @template {Record<string, any>} T
 * @param {readonly T[] | null | undefined} groups
 * @returns {T[]}
 */
export function rankGroupsForCoverDiscovery(groups) {
	if (!Array.isArray(groups) || groups.length <= 1) {
		return Array.isArray(groups) ? groups.slice() : [];
	}
	return groups
		.map((group, index) => ({
			group,
			index,
			tier: hasActiveDistinctGroupCover(group) ? 0 : hasDistinctGroupCover(group) ? 1 : 2
		}))
		.sort((left, right) => left.tier - right.tier || left.index - right.index)
		.map((entry) => entry.group);
}
