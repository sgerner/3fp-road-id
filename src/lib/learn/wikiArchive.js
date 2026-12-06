/**
 * Browser-safe allowlist and URL rewrite helpers for repository-backed
 * `docs/3ftwiki` safety manuals, waivers, CSV templates, and graphics.
 */

/** @type {Readonly<Record<string, string>>} */
export const WIKI_ARCHIVE_MIME_BY_EXT = Object.freeze({
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.png': 'image/png',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.svg': 'image/svg+xml',
	'.pdf': 'application/pdf',
	'.csv': 'text/csv; charset=utf-8'
});

const IMAGE_CANDIDATE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'];

export const WIKI_ARCHIVE_ROUTE_PREFIX = '/api/learn/archive';

/** @type {readonly string[]} */
export const WIKI_ARCHIVE_ASSET_PATHS = Object.freeze([
	'1.jpg',
	'3fp-girl.webp',
	'3fp-peloton.webp',
	'complete-streets/city_of_joblin_complete_streets.pdf',
	'complete-streets/complete-streets-ordinance-template-updated-model.pdf',
	'complete-streets/howard-county-complete-streets-resolution-and-policy-combined.pdf',
	'complete-streets/item_26_-_approval_of_the_city_of_sacramento_complete_streets_policy_pdf-930_kb.pdf',
	'complete-streets/policy-memorandum-no-134-r.pdf',
	'complete-streets/tucson_complete_streets_policy_2.5.2019.pdf',
	'complete-streets/tucson_complete_streets_policy_adoped_via_ordinance_2.5.2019_highlighted.pdf',
	'education/alert_cyclists_safety.png',
	'education/crash_response.png',
	'elections/candidate-information-tracker.csv',
	'elections/election-project-plan.csv',
	'elections/simple-budget-template.csv',
	'elections/volunteer-roles-signup-sheet.csv',
	'marshal-manual-edited-july-2018.pdf',
	'multi-line-waiver.pdf',
	'nycc.ride_.leader.training.manual.final_.jul12_3.pdf',
	'single-line-waiver.pdf',
	'social-media/2025_asks_postcard_1.jpg',
	'social-media/2025_asks_postcard_2.jpg',
	'social-media/2025_asks_postcard_3.jpg',
	'social-media/2025_asks_postcard_3.png',
	'social-media/2025_asks_postcard_4.jpg',
	'social-media/adult_ed_bike_safety_classes_(1080_x_1350_px).jpg',
	'social-media/asu_cycling(1080_x_1350_px).jpg',
	'social-media/bfc_scottsdale_survey_(1080_x_1350_px).jpg',
	'social-media/bike_rodeo_(square).jpg',
	'social-media/board_elections.jpg',
	'social-media/broadmor_bike_bash_-_square_sm.jpg',
	'social-media/broadmor_volunteers_needed.jpg',
	'social-media/dec_23_bike_rodeo_(4.25_x_5.5_in)_(1080_x_1350_px).jpg',
	"social-media/kid's_bikes_donation_drive.jpg",
	'social-media/neighborhood_bike_bash_-_24_x_18_coroplast_double_sided.jpg',
	'social-media/neighborhood_bike_bash_banner.jpg',
	'social-media/rob_dollar_bike_rodeo_volunteer.jpg',
	'social-media/robdollar_ride_2024_(square).jpg',
	'social-media/tempe_bicycle_action_group_(8.5_x_11_in).jpg',
	'social-media/trick-or-treat_ride_(1080_x_1350_px).jpg',
	'stories/10_&_maple1.jpg',
	'stories/university_&_ash.jpg',
	'stories/university_&_perry.jpg',
	'stories/vista_del_cerro_&_rural.jpg'
]);

/** @type {Readonly<Record<string, string>>} */
export const WIKI_ARCHIVE_ALIASES = Object.freeze({
	'support_materials/volunteer-roles-signup-sheet.csv': 'elections/volunteer-roles-signup-sheet.csv'
});

/** @type {Map<string, string>} */
const WIKI_ARCHIVE_CANONICAL_BY_LOWER = new Map(
	WIKI_ARCHIVE_ASSET_PATHS.map((assetPath) => [assetPath.toLowerCase(), assetPath])
);

const LEARN_MEDIA_IMPORTS_PATH_PATTERN =
	/(?:^|\/)(?:storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/)?learn-media\/(optimized\/)?imports\/(.+)$/i;

/** @type {Readonly<Record<string, string>>} */
const NAMED_HTML_ENTITIES = Object.freeze({
	amp: '&',
	apos: "'",
	quot: '"',
	lt: '<',
	gt: '>'
});

/**
 * Decode numeric (`&#39;`, `&#x27;`) and common named (`&apos;`, `&amp;`, `&quot;`, `&lt;`, `&gt;`)
 * HTML entities in a single pass before parsing URLs or paths.
 * @param {unknown} rawValue
 * @returns {string}
 */
export function decodeHtmlAttributeEntities(rawValue) {
	const text = String(rawValue ?? '');
	if (!text.includes('&')) return text;
	return text.replace(
		/&(?:#(\d+)|#x([0-9a-f]+)|(amp|apos|quot|lt|gt));/gi,
		(match, dec, hex, named) => {
			if (dec !== undefined) {
				const codePoint = Number.parseInt(dec, 10);
				if (Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
					try {
						return String.fromCodePoint(codePoint);
					} catch {
						return match;
					}
				}
				return match;
			}
			if (hex !== undefined) {
				const codePoint = Number.parseInt(hex, 16);
				if (Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
					try {
						return String.fromCodePoint(codePoint);
					} catch {
						return match;
					}
				}
				return match;
			}
			const lowerNamed = String(named || '').toLowerCase();
			return NAMED_HTML_ENTITIES[lowerNamed] ?? match;
		}
	);
}

/**
 * Extract lowercase extension including leading dot.
 * @param {string} filePath
 */
export function getWikiArchiveExtension(filePath) {
	const clean = String(filePath || '').trim();
	const slashIndex = clean.lastIndexOf('/');
	const fileName = slashIndex >= 0 ? clean.slice(slashIndex + 1) : clean;
	const dotIndex = fileName.lastIndexOf('.');
	if (dotIndex <= 0) return '';
	return fileName.slice(dotIndex).toLowerCase();
}

/**
 * Check whether a filename carries an allowlisted `docs/3ftwiki` asset extension.
 * @param {string} filePath
 */
export function isSupportedWikiArchiveExtension(filePath) {
	const ext = getWikiArchiveExtension(filePath);
	return Boolean(ext && Object.hasOwn(WIKI_ARCHIVE_MIME_BY_EXT, ext));
}

/**
 * Return the MIME type for an allowlisted `docs/3ftwiki` asset path.
 * @param {string} filePath
 */
export function getWikiArchiveMimeType(filePath) {
	const ext = getWikiArchiveExtension(filePath);
	return (ext && WIKI_ARCHIVE_MIME_BY_EXT[ext]) || '';
}

/**
 * Check whether an allowlisted `docs/3ftwiki` asset path is a raster/vector image.
 * @param {string} filePath
 */
export function isWikiArchiveImagePath(filePath) {
	return getWikiArchiveMimeType(filePath).startsWith('image/');
}

/**
 * Safely decode and validate a relative archive path, returning `null` on traversal or malformed segments.
 * @param {string} rawRelativePath
 * @returns {string | null}
 */
export function sanitizeWikiArchiveRelativePath(rawRelativePath) {
	const text = String(rawRelativePath ?? '').trim();
	if (!text || text.includes('\0') || text.includes('\\')) return null;

	const stripped = text.replace(/^\/+/, '');
	if (!stripped || stripped.endsWith('/')) return null;

	const rawSegments = stripped.split('/');
	/** @type {string[]} */
	const decodedSegments = [];

	for (const rawSegment of rawSegments) {
		if (!rawSegment || rawSegment === '.' || rawSegment === '..') {
			return null;
		}
		let decoded = rawSegment;
		try {
			decoded = decodeURIComponent(rawSegment);
		} catch {
			return null;
		}
		if (
			!decoded ||
			decoded === '.' ||
			decoded === '..' ||
			decoded.includes('/') ||
			decoded.includes('\\') ||
			decoded.includes('\0')
		) {
			return null;
		}
		decodedSegments.push(decoded);
	}

	return decodedSegments.join('/');
}

/**
 * Match a sanitized relative path against the canonical `docs/3ftwiki` asset allowlist.
 * @param {string} candidatePath
 * @param {{ optimizedWebp?: boolean }} [options]
 * @returns {string | null}
 */
export function matchAllowlistedWikiArchivePath(candidatePath, { optimizedWebp = false } = {}) {
	const sanitized = sanitizeWikiArchiveRelativePath(candidatePath);
	if (!sanitized) return null;

	const lower = sanitized.toLowerCase();
	const aliased = WIKI_ARCHIVE_ALIASES[lower] || lower;
	const directMatch = WIKI_ARCHIVE_CANONICAL_BY_LOWER.get(aliased);
	if (directMatch) return directMatch;

	if (optimizedWebp && lower.endsWith('.webp')) {
		const withoutTrailingWebp = aliased.slice(0, -'.webp'.length);
		const exactWithoutWebp = WIKI_ARCHIVE_CANONICAL_BY_LOWER.get(withoutTrailingWebp);
		if (exactWithoutWebp) return exactWithoutWebp;

		for (const ext of IMAGE_CANDIDATE_EXTENSIONS) {
			const candidateWithExt = WIKI_ARCHIVE_CANONICAL_BY_LOWER.get(`${withoutTrailingWebp}${ext}`);
			if (candidateWithExt) return candidateWithExt;
		}
	}

	return null;
}

/**
 * Format a canonical `docs/3ftwiki` relative path into `/api/learn/archive/...`.
 * @param {string} relativePath
 */
export function toWikiArchiveUrl(relativePath) {
	const canonical = matchAllowlistedWikiArchivePath(relativePath);
	if (!canonical) return '';
	const encoded = canonical
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');
	return `${WIKI_ARCHIVE_ROUTE_PREFIX}/${encoded}`;
}

/**
 * Extract a canonical `docs/3ftwiki` relative path from a legacy `learn-media` URL,
 * `/api/learn/archive/...` URL, `learn_assets` object path, or wiki-relative asset path.
 * @param {unknown} rawValue
 * @param {{ allowBareRelative?: boolean }} [options]
 * @returns {string | null}
 */
export function resolveWikiArchiveRelativePath(rawValue, { allowBareRelative = false } = {}) {
	const raw = decodeHtmlAttributeEntities(rawValue).trim();
	if (!raw || raw.startsWith('#') || raw.startsWith('data:') || raw.startsWith('blob:')) {
		return null;
	}

	/** @type {string} */
	let pathname = raw;
	if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(raw)) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
			pathname = parsed.pathname;
		} catch {
			return null;
		}
	} else {
		const queryOrHashIndex = raw.search(/[?#]/);
		if (queryOrHashIndex >= 0) {
			pathname = raw.slice(0, queryOrHashIndex);
		}
	}

	if (pathname.startsWith(`${WIKI_ARCHIVE_ROUTE_PREFIX}/`)) {
		return matchAllowlistedWikiArchivePath(pathname.slice(WIKI_ARCHIVE_ROUTE_PREFIX.length + 1));
	}

	const learnMediaMatch = pathname.match(LEARN_MEDIA_IMPORTS_PATH_PATTERN);
	if (learnMediaMatch) {
		const isOptimized = Boolean(learnMediaMatch[1]);
		const importSubpath = learnMediaMatch[2];
		return matchAllowlistedWikiArchivePath(importSubpath, { optimizedWebp: isOptimized });
	}

	if (/^(?:optimized\/)?imports\//i.test(pathname)) {
		const isOptimized = /^optimized\//i.test(pathname);
		const stripped = pathname.replace(/^(?:optimized\/)?imports\//i, '');
		return matchAllowlistedWikiArchivePath(stripped, { optimizedWebp: isOptimized });
	}

	if (pathname.startsWith('/') || allowBareRelative) {
		return matchAllowlistedWikiArchivePath(pathname);
	}

	return null;
}

/**
 * Rewrite a legacy `learn-media` or wiki-relative asset URL to `/api/learn/archive/...`
 * when it resolves to an allowlisted `docs/3ftwiki` asset; otherwise return `null`.
 * @param {unknown} rawUrl
 * @param {{ allowBareRelative?: boolean }} [options]
 * @returns {string | null}
 */
export function rewriteLearnWikiArchiveUrl(rawUrl, options = {}) {
	const resolved = resolveWikiArchiveRelativePath(rawUrl, options);
	return resolved ? toWikiArchiveUrl(resolved) : null;
}

/**
 * Resolve an archive URL for a `learn_assets` row using `public_url`, `object_path`,
 * `source_path`, or `metadata.imported_from` when backed by `docs/3ftwiki`.
 * @param {Record<string, any> | null | undefined} asset
 * @returns {string | null}
 */
export function resolveLearnAssetArchiveUrl(asset) {
	if (!asset || typeof asset !== 'object') return null;
	const candidates = [
		{ value: asset.public_url, allowBareRelative: false },
		{ value: asset.object_path, allowBareRelative: false },
		{ value: asset.source_path, allowBareRelative: true },
		{ value: asset.metadata?.imported_from, allowBareRelative: true }
	];

	for (const candidate of candidates) {
		const rewritten = rewriteLearnWikiArchiveUrl(candidate.value, {
			allowBareRelative: candidate.allowBareRelative
		});
		if (rewritten) return rewritten;
	}

	return null;
}
