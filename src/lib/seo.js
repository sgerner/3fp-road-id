import { sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';

export function cleanSeoText(value) {
	if (value === null || value === undefined) return '';
	return String(value)
		.replace(/\s+/g, ' ')
		.replace(/[#*_`>[\]]/g, ' ')
		.trim();
}

export function limitSeoText(value, max = 160) {
	const text = cleanSeoText(value);
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function normalizePathname(pathname) {
	const value = String(pathname || '').trim() || '/';
	const stripped = value.replace(/\/+$/g, '');
	return stripped || '/';
}

export function buildAbsoluteUrl(origin, pathname = '/') {
	try {
		return new URL(pathname, origin).toString();
	} catch {
		return String(origin || '');
	}
}

export function buildCanonicalUrl(url, paramsToRemove = []) {
	try {
		const canonical = new URL(url instanceof URL ? url.toString() : String(url));
		canonical.hash = '';
		for (const param of paramsToRemove) {
			canonical.searchParams.delete(param);
		}
		return canonical.toString();
	} catch {
		return String(url || '');
	}
}

export function getRelativePathname(pathname, basePath = '/') {
	const current = normalizePathname(pathname);
	const base = normalizePathname(basePath);

	if (current === base) return '';
	if (base === '/') {
		return current === '/' ? '' : current.slice(1);
	}
	if (!current.startsWith(`${base}/`)) return '';
	return current.slice(base.length + 1);
}

export const SITE_NAME = '3 Feet Please';

function normalizeTitleFragment(value) {
	return cleanSeoText(value).replace(/\s+/g, ' ').trim();
}

/**
 * @param {any} topic
 * @param {any} [context]
 * @param {string} [separator]
 * @returns {string}
 */
export function formatPageTitle(topic, context = SITE_NAME, separator = ' · ') {
	const cleanTopic = normalizeTitleFragment(topic);
	const cleanContext = normalizeTitleFragment(context);
	if (cleanTopic && cleanContext && cleanTopic.toLowerCase() !== cleanContext.toLowerCase()) {
		return `${cleanTopic}${separator}${cleanContext}`;
	}
	return cleanTopic || cleanContext || SITE_NAME;
}

/**
 * @param {{
 *   title?: any,
 *   context?: any,
 *   separator?: string,
 *   suffix?: string
 * }} [options]
 * @returns {string}
 */
export function resolvePageTitle({
	title = '',
	context = SITE_NAME,
	separator = ' · ',
	suffix = ''
} = {}) {
	const base = formatPageTitle(title, context, separator);
	const cleanSuffix = String(suffix || '');
	if (!cleanSuffix) return base;
	const trimmedSuffix = cleanSuffix.trim();
	if (!trimmedSuffix || base.toLowerCase().endsWith(trimmedSuffix.toLowerCase())) {
		return base;
	}
	return `${base}${cleanSuffix}`;
}

/**
 * @param {any} sectionTitle
 * @param {any} groupName
 * @param {string} [siteName]
 * @returns {string}
 */
export function formatGroupSubpageTitle(sectionTitle, groupName, siteName = SITE_NAME) {
	const cleanSection = normalizeTitleFragment(sectionTitle);
	const cleanGroup = normalizeTitleFragment(groupName);
	const cleanSite = normalizeTitleFragment(siteName) || SITE_NAME;
	if (cleanSection && cleanGroup) {
		return `${cleanSection} · ${cleanGroup} | ${cleanSite}`;
	}
	if (cleanSection) {
		return `${cleanSection} | ${cleanSite}`;
	}
	if (cleanGroup) {
		return `${cleanGroup} | ${cleanSite}`;
	}
	return cleanSite;
}

/**
 * @param {any} studioTitle
 * @param {any} groupName
 * @returns {string}
 */
export function formatStudioTitle(studioTitle, groupName) {
	const cleanStudio = normalizeTitleFragment(studioTitle) || 'Group Dashboard';
	const cleanGroup = normalizeTitleFragment(groupName) || 'Group';
	return formatPageTitle(cleanStudio, cleanGroup, ' | ');
}

/** @type {Record<string, string>} */
const MANAGE_STUDIO_LABELS = {
	overview: 'Overview',
	presence: 'Public Presence',
	edit: 'Public Presence',
	site: 'Public Presence',
	membership: 'Membership',
	accounting: 'Accounting',
	email: 'Email',
	assets: 'Assets',
	news: 'Updates',
	social: 'Social Media'
};

/**
 * @param {any} pathname
 * @returns {string}
 */
export function resolveGroupManageStudioLabel(pathname) {
	const normalized = normalizePathname(pathname);
	const match = normalized.match(/^\/groups\/[^/]+\/manage(?:\/([^/?#]+))?/i);
	if (!match) return 'Group Dashboard';
	const segment = (match[1] || 'overview').toLowerCase();
	return MANAGE_STUDIO_LABELS[segment] || 'Group Dashboard';
}

/**
 * @param {any} pathname
 * @param {any} groupName
 * @returns {string}
 */
export function resolveGroupManageSectionTitle(pathname, groupName) {
	return formatStudioTitle(resolveGroupManageStudioLabel(pathname), groupName);
}

/** @type {Record<string, string>} */
const APP_SHELL_EXACT_TITLES = {
	'/': SITE_NAME,
	'/groups': 'Groups',
	'/groups/my': 'My Groups',
	'/groups/new': 'Create Group',
	'/ride': 'Ride',
	'/ride/new': 'Create Ride',
	'/ride/widget': 'Ride Widget Builder',
	'/volunteer': 'Volunteer',
	'/volunteer/groups': 'Volunteer Opportunities by Group',
	'/volunteer/hosted': 'Hosted Volunteer Events',
	'/volunteer/new': 'Volunteer Event Builder',
	'/volunteer/shifts': 'My Volunteer Shifts',
	'/learn': 'Learn',
	'/learn/new': 'Create Article',
	'/get-involved': 'Get Involved',
	'/roadid': 'Ride Tag',
	'/merch': 'Merch',
	'/merch/checkout': 'Checkout',
	'/merch/confirmation': 'Order Confirmation',
	'/merch/manage': 'Merch Manager',
	'/merch/orders': 'Order History',
	'/donate': 'Donate',
	'/donate/success': 'Donation Status',
	'/profile': 'Profile & Emergency ID',
	'/messages': 'SMS Inbox',
	'/auth/confirm': 'Auth Confirmation',
	'/privacy': 'Privacy Policy',
	'/terms': 'Terms of Service',
	'/data-deletion': 'Data Deletion Instructions',
	'/api': 'API',
	'/admin': 'Admin Dashboard'
};

/** @type {Array<[string, string]>} */
const APP_SHELL_PREFIX_TITLES = [
	['/admin/', 'Admin'],
	['/groups/', 'Groups'],
	['/ride/', 'Ride'],
	['/volunteer/', 'Volunteer'],
	['/learn/', 'Learn'],
	['/roadid/', 'Ride Tag'],
	['/merch/', 'Merch'],
	['/donate/', 'Donate'],
	['/auth/', 'Account Access']
];

function humanizeSegment(segment) {
	const decoded = (() => {
		try {
			return decodeURIComponent(segment);
		} catch {
			return segment;
		}
	})();
	return decoded
		.replace(/[-_]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/\b[a-z]/g, (char) => char.toUpperCase());
}

/**
 * @param {any} pathname
 * @returns {string}
 */
export function resolveAppShellFallbackTitle(pathname) {
	const normalized = normalizePathname(pathname);
	if (normalized === '/') return SITE_NAME;

	const exact = APP_SHELL_EXACT_TITLES[normalized];
	if (exact) {
		return exact === SITE_NAME ? SITE_NAME : formatPageTitle(exact, SITE_NAME, ' · ');
	}

	if (/^\/groups\/[^/]+\/manage(?:\/|$)/i.test(normalized)) {
		return formatPageTitle(resolveGroupManageStudioLabel(normalized), SITE_NAME, ' · ');
	}

	for (const [prefix, label] of APP_SHELL_PREFIX_TITLES) {
		if (normalized.startsWith(prefix)) {
			return formatPageTitle(label, SITE_NAME, ' · ');
		}
	}

	const firstSegment = normalized.split('/').filter(Boolean)[0] || '';
	const humanized = humanizeSegment(firstSegment);
	return humanized ? formatPageTitle(humanized, SITE_NAME, ' · ') : SITE_NAME;
}

export function toJsonLd(payload) {
	return JSON.stringify(payload).replace(/</g, '\\u003c');
}

export function resolveSeoImageUrl(image, origin) {
	const value = sanitizeStorageMediaUrl(image);
	if (!value) return '';
	try {
		return new URL(value, origin).toString();
	} catch {
		return value;
	}
}
