/**
 * Pure XML sitemap helpers shared between `/sitemap.xml` and server unit tests.
 */

export const COMMON_PUBLIC_SITEMAP_PATHS = Object.freeze([
	'/',
	'/groups',
	'/ride',
	'/volunteer',
	'/learn',
	'/learn/safer-cycling-better-messages',
	'/learn/safe-passing-laws',
	'/3feetplease/laws',
	'/volunteer/groups',
	'/merch',
	'/get-involved',
	'/donate',
	'/roadid',
	'/terms',
	'/privacy',
	'/data-deletion'
]);

/**
 * @param {unknown} value
 * @returns {string}
 */
export function escapeXml(value) {
	return String(value || '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/**
 * @param {string} origin
 * @param {string} pathname
 * @returns {string}
 */
export function toAbsoluteUrl(origin, pathname) {
	try {
		return new URL(pathname, origin).toString();
	} catch {
		return `${origin}${pathname}`;
	}
}

/**
 * @param {...unknown} values
 * @returns {string | null}
 */
export function toSitemapTimestamp(...values) {
	for (const value of values) {
		if (!value) continue;
		const parsed = new Date(/** @type {string | number | Date} */ (value));
		if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
	}
	return null;
}

/**
 * @param {Map<string, { loc: string, lastmod: string | null }>} entryMap
 * @param {string} loc
 * @param {unknown} [lastmod]
 */
export function addSitemapEntry(entryMap, loc, lastmod = null) {
	if (!loc) return;
	const normalizedLastmod = toSitemapTimestamp(lastmod);
	const current = entryMap.get(loc);
	if (!current) {
		entryMap.set(loc, { loc, lastmod: normalizedLastmod });
		return;
	}
	if (!normalizedLastmod) return;
	if (!current.lastmod) {
		entryMap.set(loc, { loc, lastmod: normalizedLastmod });
		return;
	}
	if (new Date(normalizedLastmod).getTime() > new Date(current.lastmod).getTime()) {
		entryMap.set(loc, { loc, lastmod: normalizedLastmod });
	}
}

/**
 * @param {Map<string, { loc: string, lastmod: string | null }>} entryMap
 * @param {string} origin
 */
export function addCommonPublicEntries(entryMap, origin) {
	for (const pathname of COMMON_PUBLIC_SITEMAP_PATHS) {
		addSitemapEntry(entryMap, toAbsoluteUrl(origin, pathname), null);
	}
}

/**
 * @param {{ loc: string, lastmod?: string | null }} entry
 * @returns {string}
 */
export function buildXmlUrlEntry({ loc, lastmod = null }) {
	const pieces = [`    <loc>${escapeXml(loc)}</loc>`];
	if (lastmod) {
		const parsed = new Date(lastmod);
		if (!Number.isNaN(parsed.getTime())) {
			pieces.push(`    <lastmod>${escapeXml(parsed.toISOString())}</lastmod>`);
		}
	}
	return `<url>\n${pieces.join('\n')}\n  </url>`;
}

/**
 * @param {Array<{ loc: string, lastmod?: string | null }>} entries
 * @returns {string}
 */
export function buildSitemapXml(entries) {
	return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries
		.map((entry) => buildXmlUrlEntry(entry))
		.join('\n')}\n</urlset>\n`;
}
