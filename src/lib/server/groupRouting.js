export function cleanGroupSlug(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function encodeGroupSlug(value) {
	const cleaned = cleanGroupSlug(value);
	return cleaned ? encodeURIComponent(cleaned) : '';
}

export function buildGroupPath(slug) {
	const encoded = encodeGroupSlug(slug);
	return encoded ? `/groups/${encoded}` : '';
}

export function buildGroupNewsPath(slug) {
	const encoded = encodeGroupSlug(slug);
	return encoded ? `/groups/${encoded}/news` : '';
}

export function buildVolunteerGroupPath(slug) {
	const encoded = encodeGroupSlug(slug);
	return encoded ? `/volunteer/groups/${encoded}` : '';
}

export function buildGroupRedirectLocation(slug, search = '') {
	const groupPath = buildGroupPath(slug);
	if (!groupPath) return '';
	const rawSearch = typeof search === 'string' ? search.trim() : '';
	if (!rawSearch || rawSearch === '?') return groupPath;
	const normalizedSearch = rawSearch.startsWith('?') ? rawSearch : `?${rawSearch}`;
	return `${groupPath}${normalizedSearch}`;
}
