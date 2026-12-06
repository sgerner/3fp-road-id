const ROOT_DOMAIN = '3fp.bike';
const RESERVED_SUBDOMAINS = new Set(['www', 'api']);
export const RESERVED_MICROSITE_SLUGS = new Set([
	'admin',
	'api',
	'auth',
	'donate',
	'groups',
	'learn',
	'merch',
	'privacy',
	'profile',
	'ride',
	'roadid',
	'site',
	'terms',
	'volunteer'
]);

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function normalizeMicrositeSlug(value) {
	return cleanText(value)
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[^a-z0-9]/g, '');
}

export function normalizeHostname(value) {
	const raw = cleanText(value).toLowerCase();
	if (!raw) return '';
	if (raw.startsWith('[')) {
		return raw.replace(/\]:\d+$/, ']');
	}
	const firstColon = raw.indexOf(':');
	if (firstColon !== -1 && firstColon === raw.lastIndexOf(':')) {
		return raw.replace(/:\d+$/, '');
	}
	return raw;
}

export function isCoreHostname(hostname) {
	const normalized = normalizeHostname(hostname);
	const isVercelProjectHostname =
		normalized === '3fp-road-id.vercel.app' ||
		(normalized.startsWith('3fp-road-') && normalized.endsWith('.vercel.app'));
	return (
		!normalized ||
		normalized === '3fp.org' ||
		normalized === 'www.3fp.org' ||
		normalized === ROOT_DOMAIN ||
		normalized === `www.${ROOT_DOMAIN}` ||
		normalized === `api.${ROOT_DOMAIN}` ||
		isVercelProjectHostname ||
		normalized === 'localhost' ||
		normalized === '127.0.0.1' ||
		normalized.endsWith('.localhost')
	);
}

export function extractMicrositeSlugFromHostname(hostname) {
	const normalized = normalizeHostname(hostname);
	if (!normalized) return '';

	if (normalized.endsWith(`.${ROOT_DOMAIN}`)) {
		const label = normalized.slice(0, -1 * `.${ROOT_DOMAIN}`.length);
		if (!label || label.includes('.')) return '';
		return RESERVED_SUBDOMAINS.has(label) || RESERVED_MICROSITE_SLUGS.has(label) ? '' : label;
	}

	if (normalized.endsWith('.localhost')) {
		const label = normalized.slice(0, -1 * '.localhost'.length);
		if (!label || label.includes('.')) return '';
		return RESERVED_SUBDOMAINS.has(label) || RESERVED_MICROSITE_SLUGS.has(label) ? '' : label;
	}

	return '';
}

const CANONICAL_PUBLIC_ORIGIN = 'https://3fp.org';

export function buildMicrositeUrl(slug, requestUrl) {
	const safeSlug = normalizeMicrositeSlug(slug);
	if (!safeSlug) return '';
	const encodedSlug = encodeURIComponent(safeSlug);
	if (!requestUrl) return `${CANONICAL_PUBLIC_ORIGIN}/${encodedSlug}`;

	const url = requestUrl instanceof URL ? requestUrl : new URL(String(requestUrl));
	const host = normalizeHostname(url.hostname);
	const protocol = url.protocol || 'https:';
	const port = url.port ? `:${url.port}` : '';

	if (host.endsWith('.localhost')) {
		return `${protocol}//localhost${port}/${encodedSlug}`;
	}

	if (host === 'localhost' || host === '127.0.0.1') {
		return `${url.origin}/${encodedSlug}`;
	}

	return `${CANONICAL_PUBLIC_ORIGIN}/${encodedSlug}`;
}

export function isReservedMicrositeSlug(value) {
	const normalized = normalizeMicrositeSlug(value);
	return Boolean(normalized) && RESERVED_MICROSITE_SLUGS.has(normalized);
}

export function shouldSkipMicrositeRouting(pathname) {
	if (!pathname) return false;
	if (
		pathname.startsWith('/api') ||
		pathname.startsWith('/_app') ||
		pathname.startsWith('/site/') ||
		pathname.startsWith('/favicon')
	) {
		return true;
	}
	const firstSegment = cleanText(pathname).replace(/^\/+/, '').split('/')[0]?.toLowerCase() || '';
	if (firstSegment && RESERVED_MICROSITE_SLUGS.has(firstSegment)) {
		return true;
	}
	return /\.[a-z0-9]+$/i.test(pathname);
}

/**
 * Resolves whether the current microsite request is mounted at the host root
 * using server-validated microsite state (`locals.micrositeSlug` /
 * `isHostMounted` from `+layout.server.js`) rather than guessing from
 * unvalidated hostnames.
 *
 * @param {{
 *   isHostMounted?: boolean | null,
 *   micrositeSlug?: string | null,
 *   site?: Record<string, any> | null
 * }} [options]
 * @returns {boolean}
 */
export function isHostMountedMicrosite({
	isHostMounted = undefined,
	micrositeSlug = '',
	site = null
} = {}) {
	if (normalizeMicrositeSlug(micrositeSlug)) {
		return true;
	}
	if (typeof isHostMounted === 'boolean') {
		return isHostMounted;
	}
	if (typeof site?.isHostMounted === 'boolean') {
		return site.isHostMounted;
	}
	return false;
}

/**
 * @param {{
 *   pathname?: string,
 *   siteSlug?: string,
 *   group?: Record<string, any> | null,
 *   site?: Record<string, any> | null,
 *   isHostMounted?: boolean | null,
 *   micrositeSlug?: string | null,
 *   fallbackBasePath?: string
 * }} [options]
 * @returns {string}
 */
export function resolveMicrositeBasePath({
	pathname = '/',
	siteSlug = '',
	group = null,
	site = null,
	isHostMounted = undefined,
	micrositeSlug = '',
	fallbackBasePath = ''
} = {}) {
	if (isHostMountedMicrosite({ isHostMounted, micrositeSlug, site })) {
		return '';
	}

	const rawFallback = cleanText(fallbackBasePath || site?.basePath).replace(/\/+$/g, '');
	const cleanFallback = rawFallback === '/' ? '' : rawFallback;

	const rawPath = cleanText(pathname) || '/';
	const normalizedPath = rawPath.replace(/\/+$/g, '') || '/';
	const resolvedGroup = group ?? site?.group ?? null;
	const canonicalMicrositeSlug = normalizeMicrositeSlug(
		site?.micrositeSlug || resolvedGroup?.microsite_slug || resolvedGroup?.slug
	);
	const candidates = [siteSlug, resolvedGroup?.slug, canonicalMicrositeSlug]
		.map((candidate) => cleanText(candidate).replace(/^\/+|\/+$/g, ''))
		.filter(Boolean);

	for (const candidate of candidates) {
		const encodedPrefix = `/${encodeURIComponent(candidate)}`;
		if (normalizedPath === encodedPrefix || normalizedPath.startsWith(`${encodedPrefix}/`)) {
			return encodedPrefix;
		}
		const rawPrefix = `/${candidate}`;
		if (normalizedPath === rawPrefix || normalizedPath.startsWith(`${rawPrefix}/`)) {
			return rawPrefix;
		}
	}

	if (cleanFallback) {
		return cleanFallback;
	}

	const fallbackSlug = cleanText(siteSlug).replace(/^\/+|\/+$/g, '') || canonicalMicrositeSlug;
	return fallbackSlug ? `/${encodeURIComponent(fallbackSlug)}` : '';
}

/**
 * Normalizes the public pathname for canonical URLs, active navigation state,
 * and section detection using server-validated microsite mount state.
 *
 * @param {{
 *   pathname?: string,
 *   basePath?: string,
 *   isHostMounted?: boolean | null,
 *   micrositeSlug?: string | null,
 *   site?: Record<string, any> | null
 * }} [options]
 * @returns {string}
 */
export function resolveMicrositePublicPathname({
	pathname = '/',
	basePath = '',
	isHostMounted = undefined,
	micrositeSlug = '',
	site = null
} = {}) {
	const normalizedPath = (cleanText(pathname) || '/').replace(/\/+$/g, '') || '/';
	if (isHostMountedMicrosite({ isHostMounted, micrositeSlug, site })) {
		const resolvedSlug = normalizeMicrositeSlug(
			micrositeSlug || site?.micrositeSlug || site?.group?.microsite_slug || site?.group?.slug
		);
		if (resolvedSlug) {
			const encodedPrefix = `/${encodeURIComponent(resolvedSlug)}`;
			if (normalizedPath === encodedPrefix) return '/';
			if (normalizedPath.startsWith(`${encodedPrefix}/`)) {
				return normalizedPath.slice(encodedPrefix.length) || '/';
			}
		}
		return normalizedPath;
	}

	const cleanBase = cleanText(basePath).replace(/\/+$/g, '');
	if (!cleanBase || cleanBase === '/') return normalizedPath;
	if (normalizedPath === cleanBase || normalizedPath.startsWith(`${cleanBase}/`)) {
		return normalizedPath;
	}
	return normalizedPath === '/' ? cleanBase : `${cleanBase}${normalizedPath}`;
}

export function resolveRootLayoutWrapperMode({
	isMicrosite = false,
	pathname = '',
	hasError = false
} = {}) {
	if (isMicrosite) {
		return hasError ? 'standalone-main' : 'microsite';
	}
	const normalizedPathname = cleanText(pathname);
	if (
		normalizedPathname === '/ride/widget/frame' ||
		normalizedPathname.startsWith('/ride/widget/frame/')
	) {
		return hasError ? 'standalone-main' : 'standalone-shell';
	}
	return 'app-shell';
}
