/**
 * Formats an archive post timestamp as a short calendar date, falling back to `'Recently'`.
 * @param {string | number | Date | null | undefined} value
 * @returns {string}
 */
export function formatDate(value) {
	if (!value) return 'Recently';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return 'Recently';
	return new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		year: 'numeric'
	}).format(date);
}

/**
 * @internal
 * Estimates reading time in minutes from raw markdown or text at 200 words per minute.
 * @param {string | null | undefined} body
 * @returns {number}
 */
export function estimateReadTime(body) {
	if (!body) return 1;
	return Math.max(1, Math.ceil(String(body).split(/\s+/).length / 200));
}

/**
 * Resolves the display read-time in minutes for an expanded archive post.
 * @param {Record<string, any> | null | undefined} detail
 * @param {{ preferServerReadMinutes?: boolean }} [options]
 * @returns {number | null}
 */
export function resolveArchiveReadMinutes(detail, { preferServerReadMinutes = true } = {}) {
	if (!detail) return null;
	if (preferServerReadMinutes) {
		if (detail.estimatedReadMinutes) return detail.estimatedReadMinutes;
		if (detail.body_markdown) return estimateReadTime(detail.body_markdown);
		return null;
	}
	return estimateReadTime(detail.body_markdown);
}

/**
 * Builds an archive URL from an explicit `baseHref` (`pathname` or `'?'`) and query state.
 * @param {string} [baseHref]
 * @param {{ search?: string, page?: number, openSlug?: string }} [options]
 * @returns {string}
 */
export function buildGroupNewsArchiveHref(
	baseHref = '?',
	{ search = '', page = 1, openSlug = '' } = {}
) {
	const normalizedBase = String(baseHref || '?');
	const params = new URLSearchParams();
	if (search) params.set('q', String(search));
	const normalizedPage = Math.max(1, Number(page) || 1);
	if (normalizedPage > 1) params.set('page', String(normalizedPage));
	if (openSlug) params.set('open', String(openSlug));
	const query = params.toString();
	if (normalizedBase === '?') {
		return query ? `?${query}` : '?';
	}
	return query ? `${normalizedBase}?${query}` : normalizedBase;
}

/**
 * Prepends an off-page `openPost` to the current page's summaries so deep links always render.
 * @param {any[]} [posts]
 * @param {Record<string, any> | null} [openPost]
 * @returns {any[]}
 */
export function buildVisibleArchivePosts(posts = [], openPost = null) {
	const items = Array.isArray(posts) ? [...posts] : [];
	if (openPost && !items.some((post) => post.slug === openPost.slug)) {
		items.unshift(openPost);
	}
	return items;
}

/**
 * Builds compact page items with ellipses for archive pagination controls.
 * @param {number} pageNum
 * @param {number} maxPages
 * @returns {Array<number | 'ellipsis'>}
 */
export function buildArchivePageItems(pageNum, maxPages) {
	if (maxPages <= 7) {
		return Array.from({ length: maxPages }, (_, idx) => idx + 1);
	}
	/** @type {Array<number | 'ellipsis'>} */
	const items = [1];
	const windowStart = Math.max(2, pageNum - 1);
	const windowEnd = Math.min(maxPages - 1, pageNum + 1);

	if (windowStart > 2) {
		items.push('ellipsis');
	}
	for (let p = windowStart; p <= windowEnd; p += 1) {
		items.push(p);
	}
	if (windowEnd < maxPages - 1) {
		items.push('ellipsis');
	}
	items.push(maxPages);
	return items;
}
