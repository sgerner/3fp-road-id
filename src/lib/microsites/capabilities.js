import { safeHttpUrl, safeNavigationUrl } from '../security/urls.js';
import { GROUP_SITE_BLOCK_TYPES, hasGroupSiteBlock } from './blocks.js';
import { isHostMountedMicrosite, RESERVED_MICROSITE_SLUGS } from './host.js';
import { isTbagLegacyUrl, mapTbagLegacyUrl } from './tempeBicycleActionGroup.js';
import {
	isThreeFeetPleaseGroup,
	isThreeFeetPleaseLegacyUrl,
	mapThreeFeetPleaseLegacyUrl
} from './threeFeetPlease.js';

const SOCIAL_LINK_KEYS = Object.freeze([
	'instagram',
	'facebook',
	'x',
	'youtube',
	'linkedin',
	'threads',
	'mastodon',
	'tiktok',
	'strava',
	'bluesky',
	'discord'
]);

const MICROSITE_BUILTIN_CHILD_PATHS = new Set(['/join', '/updates', '/assets', '/gallery']);
const DEFAULT_ORIGIN = 'https://3fp.org';
const DEFAULT_VOLUNTEER_BUTTON_LABEL = GROUP_SITE_BLOCK_TYPES.volunteer.defaults.button_label;
const VOLUNTEER_FALLBACK_LABELS = Object.freeze({
	contact: 'Contact us to volunteer',
	signup: 'Sign up for volunteer updates',
	directory: 'Browse volunteer opportunities'
});

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

export function normalizeMicrositePathname(pathname = '/') {
	const raw = cleanText(pathname) || '/';
	if (raw === '/') return '/';
	const collapsed = raw.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
	return collapsed || '/';
}

/**
 * @typedef {{ key: string; href: string; label?: string; showText?: boolean }} MicrositeContactLink
 */

/**
 * @param {Record<string, any> | null} [siteConfig]
 * @param {string} [blockType]
 */
export function siteHasBlockType(siteConfig = {}, blockType = '') {
	const type = cleanText(blockType).toLowerCase();
	if (!type) return false;
	const pages = Array.isArray(siteConfig?.site_pages) ? siteConfig.site_pages : [];
	if (pages.some((page) => hasGroupSiteBlock(page?.blocks, type))) {
		return true;
	}
	return hasGroupSiteBlock(siteConfig?.page_blocks, type);
}

/**
 * @param {Record<string, any> | null} [group]
 * @param {{ isTbagSite?: boolean; isThreeFeetPleaseSite?: boolean }} [options]
 * @returns {MicrositeContactLink[]}
 */
function extractFallbackContactLinks(
	group = {},
	{ isTbagSite = false, isThreeFeetPleaseSite = false } = {}
) {
	/** @type {Record<string, any>} */
	const g = group && typeof group === 'object' ? group : {};
	/** @type {MicrositeContactLink[]} */
	const links = [];

	const websiteHref = safeHttpUrl(g.website_url);
	if (
		websiteHref &&
		!(isTbagSite && isTbagLegacyUrl(websiteHref)) &&
		!(isThreeFeetPleaseSite && isThreeFeetPleaseLegacyUrl(websiteHref))
	) {
		links.push({ key: 'website', href: websiteHref, label: 'Website' });
	}

	const socialObj = g.social_links && typeof g.social_links === 'object' ? g.social_links : {};
	for (const key of SOCIAL_LINK_KEYS) {
		const rawValue = socialObj[key];
		if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
		const href = safeNavigationUrl(rawValue);
		if (href) links.push({ key, href });
	}

	if (g.public_contact_email) {
		const href = safeNavigationUrl(`mailto:${cleanText(g.public_contact_email)}`);
		if (href) {
			links.push({
				key: 'email',
				href,
				label: cleanText(g.public_contact_email),
				showText: true
			});
		}
	}

	if (g.public_phone_number) {
		const href = safeNavigationUrl(`tel:${cleanText(g.public_phone_number)}`);
		if (href) {
			links.push({
				key: 'phone',
				href,
				label: cleanText(g.public_phone_number),
				showText: true
			});
		}
	}

	return links;
}

/**
 * @param {any} rawLinks
 * @param {Record<string, any> | null} [group]
 * @param {{ isTbagSite?: boolean; isThreeFeetPleaseSite?: boolean }} [options]
 * @returns {MicrositeContactLink[]}
 */
function normalizeContactLinksList(
	rawLinks,
	group,
	{ isTbagSite = false, isThreeFeetPleaseSite = false } = {}
) {
	const source =
		Array.isArray(rawLinks) && rawLinks.length
			? rawLinks
			: extractFallbackContactLinks(group, { isTbagSite, isThreeFeetPleaseSite });
	const seen = new Set();
	/** @type {MicrositeContactLink[]} */
	const normalized = [];

	for (const entry of source) {
		const key = cleanText(entry?.key);
		const href = safeNavigationUrl(entry?.href);
		if (!key || !href) continue;
		if (isTbagSite && key === 'website' && isTbagLegacyUrl(href)) continue;
		if (isThreeFeetPleaseSite && key === 'website' && isThreeFeetPleaseLegacyUrl(href)) continue;
		const dedupeKey = `${key}|${href.toLowerCase()}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		/** @type {MicrositeContactLink} */
		const item = { key, href };
		const label = cleanText(entry?.label);
		if (label) item.label = label;
		if (entry?.showText) item.showText = true;
		normalized.push(item);
	}

	return normalized;
}

export function resolveCanonicalPlatformHref(
	href = '',
	{ isHostMounted = false, site = null } = {}
) {
	const raw = cleanText(href);
	if (!raw) return '';
	if (
		isHostMountedMicrosite({ isHostMounted, site }) &&
		raw.startsWith('/') &&
		!raw.startsWith('//')
	) {
		return `${DEFAULT_ORIGIN}${raw}`;
	}
	return raw;
}

/**
 * @param {Record<string, any> | null} [site]
 */
export function deriveMicrositeCapabilities(site = {}) {
	/** @type {Record<string, any>} */
	const s = site && typeof site === 'object' ? site : {};
	/** @type {Record<string, any>} */
	const group = s.group && typeof s.group === 'object' ? s.group : {};
	/** @type {Record<string, any>} */
	const siteConfig = s.siteConfig && typeof s.siteConfig === 'object' ? s.siteConfig : {};
	const normalizedGroupSlug = cleanText(group.slug).toLowerCase();
	const isTbagSite =
		cleanText(siteConfig.site_variant).toLowerCase() === 'tbag' ||
		normalizedGroupSlug === 'tempe-bicycle-action-group' ||
		normalizedGroupSlug === 'tbag';
	const isThreeFeetPleaseSite = isThreeFeetPleaseGroup(group);
	const isFlagshipSite = Boolean(isTbagSite || isThreeFeetPleaseSite);
	const isHostMounted = isHostMountedMicrosite({ site: s });

	const ownerCount = Number(s?.trust?.ownerCount || 0);
	const isClaimed = Boolean(s?.trust?.isClaimed === true || ownerCount > 0);

	const membershipTiers = Array.isArray(s.membershipTiers) ? s.membershipTiers : [];
	const hasMembership = Boolean(
		isClaimed && s?.membershipProgram?.enabled === true && membershipTiers.length > 0
	);
	const defaultMembershipCtaLabel =
		s?.membershipProgram?.access_mode === 'private_request' ? 'Request Membership' : 'Follow';
	const membershipCtaLabel =
		cleanText(s?.membershipProgram?.cta_label) || defaultMembershipCtaLabel;

	const hasDonation = Boolean(s.donationEnabled === true);
	const hasConfiguredEmailSignup = siteHasBlockType(siteConfig, 'email_signup');
	const hasEmailFollow = Boolean(isClaimed || hasConfiguredEmailSignup);
	const hasFollowOptions = Boolean(hasMembership || hasDonation || hasEmailFollow);
	const canShowFollowNav = Boolean(siteConfig?.sections?.join !== false && hasFollowOptions);

	const rawWebsiteHref = safeHttpUrl(group.website_url);
	const externalWebsiteUrl =
		rawWebsiteHref &&
		!(isTbagSite && isTbagLegacyUrl(rawWebsiteHref)) &&
		!(isThreeFeetPleaseSite && isThreeFeetPleaseLegacyUrl(rawWebsiteHref))
			? rawWebsiteHref
			: '';
	const contactLinks = normalizeContactLinksList(s.contactLinks, group, {
		isTbagSite,
		isThreeFeetPleaseSite
	});
	const groupSlug = cleanText(group.slug);
	const isGroupPublished = group.is_published !== false;
	const rawGroupProfileHref = groupSlug
		? isGroupPublished
			? `/groups/${encodeURIComponent(groupSlug)}`
			: ''
		: '/groups';
	const groupProfileHref = resolveCanonicalPlatformHref(rawGroupProfileHref, { isHostMounted });
	const rawClaimGroupHref =
		!isClaimed && !isFlagshipSite && groupSlug && isGroupPublished
			? `/groups/${encodeURIComponent(groupSlug)}?claim=1#claim-heading`
			: '';
	const claimGroupHref = resolveCanonicalPlatformHref(rawClaimGroupHref, { isHostMounted });
	const hasContactLinks = contactLinks.length > 0;
	const hasContact = Boolean(
		hasContactLinks || externalWebsiteUrl || (groupSlug && isGroupPublished)
	);
	const canAccessJoinPage = Boolean(
		siteConfig?.sections?.join !== false && (hasFollowOptions || hasContact)
	);

	const pages = Array.isArray(siteConfig.site_pages) ? siteConfig.site_pages : [];
	const homePage = pages.find((page) => page?.is_home) || pages[0] || null;
	const homeBlocks = homePage?.blocks || siteConfig.page_blocks || [];
	const homeHasContactBlock = hasGroupSiteBlock(homeBlocks, 'contact');
	const canShowContactNav = Boolean(
		siteConfig?.sections?.contact !== false && hasContactLinks && homeHasContactBlock
	);

	const hasRideCalendarBlock = siteHasBlockType(siteConfig, 'ride_calendar');
	const hasRideWidget = Boolean(siteConfig.ride_widget_enabled || hasRideCalendarBlock);
	const hasRides = Boolean(Array.isArray(s.rides) && s.rides.length > 0);
	const hasWidgetRides = Boolean(Array.isArray(s.widgetRides) && s.widgetRides.length > 0);
	const hasVolunteerEvents = Boolean(
		Array.isArray(s.volunteerEvents) && s.volunteerEvents.length > 0
	);
	const volunteerGroupHref =
		groupSlug && isGroupPublished && hasVolunteerEvents
			? `/volunteer/groups/${encodeURIComponent(groupSlug)}`
			: '';
	const hasNewsPosts = Boolean(Array.isArray(s.newsPosts) && s.newsPosts.length > 0);
	const hasUpcomingEvents = Boolean(hasRides || hasVolunteerEvents || hasNewsPosts);
	const hasCalendarContent = Boolean(
		hasRideWidget || hasRides || hasWidgetRides || hasVolunteerEvents
	);

	return {
		isClaimed,
		ownerCount,
		isGroupPublished,
		hasMembership,
		membershipCtaLabel,
		hasDonation,
		hasConfiguredEmailSignup,
		hasEmailFollow,
		hasFollowOptions,
		canShowFollowNav,
		canAccessJoinPage,
		externalWebsiteUrl,
		contactLinks,
		groupProfileHref,
		claimGroupHref,
		volunteerGroupHref,
		hasContactLinks,
		hasContact,
		homeHasContactBlock,
		canShowContactNav,
		hasRideCalendarBlock,
		hasRideWidget,
		hasRides,
		hasWidgetRides,
		hasVolunteerEvents,
		hasNewsPosts,
		hasUpcomingEvents,
		hasCalendarContent
	};
}

function normalizeMicrositeBasePath(basePath = '') {
	const raw = cleanText(basePath).replace(/\/+$/, '');
	if (!raw || raw === '/') return '';
	return raw.startsWith('/') ? raw : `/${raw}`;
}

function hasReservedPlatformPrefix(pathname = '') {
	const firstSegment = cleanText(pathname).split('/').filter(Boolean)[0]?.toLowerCase() || '';
	return Boolean(firstSegment && RESERVED_MICROSITE_SLUGS.has(firstSegment));
}

export function buildMicrositeChildHref(basePath = '', path = '/') {
	const cleanBase = normalizeMicrositeBasePath(basePath);
	const raw = cleanText(path);
	if (!raw) return cleanBase || '/';
	if (raw.startsWith('#') || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) {
		return raw;
	}

	const [pathAndQuery, rawHash = ''] = raw.split('#', 2);
	const hash = rawHash ? `#${rawHash}` : '';
	const queryIndex = pathAndQuery.indexOf('?');
	const rawPathname = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
	const query = queryIndex === -1 ? '' : pathAndQuery.slice(queryIndex);

	if (!rawPathname || rawPathname === '/') {
		return `${cleanBase || '/'}${query}${hash}`;
	}

	const normalizedPathname = rawPathname.startsWith('/') ? rawPathname : `/${rawPathname}`;
	if (hasReservedPlatformPrefix(normalizedPathname)) {
		return `${normalizedPathname}${query}${hash}`;
	}
	if (
		cleanBase &&
		(normalizedPathname === cleanBase || normalizedPathname.startsWith(`${cleanBase}/`))
	) {
		return `${normalizedPathname}${query}${hash}`;
	}
	return `${cleanBase}${normalizedPathname}${query}${hash}`;
}

export function scopeMicrositeHref(href, basePath = '') {
	const raw = cleanText(href);
	if (!raw) return '';
	if (!raw.startsWith('/') || raw.startsWith('//')) return raw;
	return buildMicrositeChildHref(basePath, raw);
}

/**
 * @param {any[]} [assetBuckets]
 */
export function hasUsableMicrositeResources(assetBuckets = []) {
	return (Array.isArray(assetBuckets) ? assetBuckets : []).some((bucket) => {
		if (!bucket || bucket.slug === 'photos') return false;
		if (typeof bucket.usable_asset_count === 'number') {
			return bucket.usable_asset_count > 0;
		}
		if (Array.isArray(bucket.assets)) {
			return bucket.assets.some((asset) => Boolean(asset && !asset.isUnavailable && asset.href));
		}
		return Number(bucket.asset_count || 0) > 0;
	});
}

/**
 * @param {any[]} [assetBuckets]
 * @param {{
 *   basePath?: string;
 *   internalizeTbag?: boolean;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   site?: Record<string, any> | null;
 *   excludeUnavailable?: boolean;
 * }} [options]
 */
export function scopeGroupAssetBuckets(
	assetBuckets = [],
	{
		basePath = '',
		internalizeTbag = false,
		capabilities = null,
		site = null,
		excludeUnavailable = true
	} = {}
) {
	const cleanBase = normalizeMicrositeBasePath(basePath);
	const caps = capabilities || site?.capabilities || null;
	const mapAsset = (asset) => {
		if (!asset?.isLink) return asset;
		const sourceHref = cleanText(asset?.metadata?.source_url);
		const currentHref = cleanText(asset.href || asset.external_url);
		let nextHref = currentHref;
		if (internalizeTbag) {
			if (isTbagLegacyUrl(currentHref)) {
				nextHref = mapTbagLegacyUrl(currentHref);
			} else if ((!currentHref || currentHref === '/assets') && isTbagLegacyUrl(sourceHref)) {
				nextHref = mapTbagLegacyUrl(sourceHref);
			}
		}
		if (caps && !caps.hasDonation && nextHref) {
			const [pathAndQuery, rawHash = ''] = nextHref.split('#', 2);
			const [rawPath] = pathAndQuery.split('?', 1);
			const lowerHash = rawHash ? `#${rawHash.toLowerCase()}` : '';
			const relativePath = rawPath ? getRelativeMicrositePath(rawPath, cleanBase) : '';
			if (
				nextHref.toLowerCase() === '#donate' ||
				(relativePath === '/join' && lowerHash === '#donate')
			) {
				nextHref = resolveMicrositeContactHref({
					site: site || { basePath: cleanBase, capabilities: caps },
					capabilities: caps,
					currentPathname: buildMicrositeChildHref(cleanBase, '/assets'),
					basePath: cleanBase
				});
			}
		}
		const scopedHref = scopeMicrositeHref(nextHref, cleanBase);
		if (!scopedHref || (scopedHref === asset.href && scopedHref === asset.external_url)) {
			return asset;
		}
		return {
			...asset,
			href: scopedHref,
			external_url: scopedHref
		};
	};
	const mapAssets = (assets = []) =>
		Array.isArray(assets)
			? assets
					.map(mapAsset)
					.filter((asset) =>
						excludeUnavailable ? Boolean(asset && !asset.isUnavailable && asset.href) : true
					)
			: assets;

	return (Array.isArray(assetBuckets) ? assetBuckets : []).map((bucket) => {
		const nextAssets = mapAssets(bucket.assets);
		const nextUsableCount = Array.isArray(nextAssets)
			? nextAssets.filter((asset) => Boolean(asset && !asset.isUnavailable && asset.href)).length
			: Number(bucket?.usable_asset_count ?? bucket?.asset_count ?? 0);
		return {
			...bucket,
			assets: nextAssets,
			asset_count: Array.isArray(nextAssets) ? nextAssets.length : bucket.asset_count,
			usable_asset_count: nextUsableCount,
			image_assets: mapAssets(bucket.image_assets),
			file_assets: mapAssets(bucket.file_assets),
			document_assets: mapAssets(bucket.document_assets),
			link_assets: mapAssets(bucket.link_assets)
		};
	});
}

/**
 * @param {any} value
 * @returns {'all' | 'files' | 'links'}
 */
export function normalizeMicrositeResourcePanel(value) {
	const normalized = cleanText(value).toLowerCase();
	if (normalized === 'files' || normalized === 'links') {
		return normalized;
	}
	return 'all';
}

/**
 * @param {{ get: (name: string) => string | null } | URLSearchParams | URL | { searchParams?: { get: (name: string) => string | null } } | string | null | undefined} [input]
 * @returns {{ panel: 'all' | 'files' | 'links'; query: string }}
 */
export function parseMicrositeResourceFilterState(input) {
	const searchParams =
		input && typeof input === 'object' && typeof (/** @type {any} */ (input).get) === 'function'
			? /** @type {{ get: (name: string) => string | null }} */ (input)
			: input &&
				  typeof input === 'object' &&
				  typeof (/** @type {any} */ (input).searchParams?.get) === 'function'
				? /** @type {{ get: (name: string) => string | null }} */ (
						/** @type {any} */ (input).searchParams
					)
				: typeof input === 'string'
					? new URLSearchParams(input)
					: new URLSearchParams();

	return {
		panel: normalizeMicrositeResourcePanel(searchParams.get('panel')),
		query: cleanText(searchParams.get('q'))
	};
}

/**
 * @param {URL | string} urlInput
 * @param {{ panel?: string; query?: string }} [state]
 * @returns {URL}
 */
export function applyMicrositeResourceFilterUrlState(urlInput, { panel = 'all', query = '' } = {}) {
	const nextUrl =
		urlInput instanceof URL
			? new URL(urlInput.toString())
			: new URL(String(urlInput || DEFAULT_ORIGIN), DEFAULT_ORIGIN);
	const normalizedPanel = normalizeMicrositeResourcePanel(panel);
	const normalizedQuery = cleanText(query);

	if (normalizedPanel === 'all') {
		nextUrl.searchParams.delete('panel');
	} else {
		nextUrl.searchParams.set('panel', normalizedPanel);
	}

	if (normalizedQuery) {
		nextUrl.searchParams.set('q', normalizedQuery);
	} else {
		nextUrl.searchParams.delete('q');
	}

	return nextUrl;
}

/**
 * @param {any} href
 * @param {{ basePath?: string; origin?: string }} [options]
 */
export function isSameOriginMicrositeHref(href, { basePath = '', origin = DEFAULT_ORIGIN } = {}) {
	const raw = cleanText(href);
	if (!raw) return false;
	if (raw.startsWith('#')) return true;
	if (raw.startsWith('/') && !raw.startsWith('//')) return true;
	if (!/^https?:\/\//i.test(raw)) return false;

	try {
		const currentOrigin = new URL(origin || DEFAULT_ORIGIN).origin;
		const parsedTarget = new URL(raw);
		if (parsedTarget.origin !== currentOrigin) return false;
		const cleanBase = normalizeMicrositeBasePath(basePath);
		if (!cleanBase) return true;
		return parsedTarget.pathname === cleanBase || parsedTarget.pathname.startsWith(`${cleanBase}/`);
	} catch {
		return false;
	}
}

function getRelativeMicrositePath(pathname, basePath = '') {
	const normalizedPath = normalizeMicrositePathname(pathname);
	const cleanBase = cleanText(basePath).replace(/\/+$/, '');
	if (!cleanBase) return normalizedPath;
	if (normalizedPath === cleanBase) return '/';
	if (normalizedPath.startsWith(`${cleanBase}/`)) {
		return normalizedPath.slice(cleanBase.length) || '/';
	}
	return normalizedPath;
}

/**
 * @param {{
 *   site?: Record<string, any> | null;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   currentPage?: Record<string, any> | null;
 *   currentPathname?: string;
 *   basePath?: string;
 * }} [options]
 */
export function resolveMicrositeContactHref({
	site = {},
	capabilities = null,
	currentPage = null,
	currentPathname = '/',
	basePath = ''
} = {}) {
	const caps = capabilities || site?.capabilities || deriveMicrositeCapabilities(site);
	const resolvedBase = cleanText(basePath || site?.basePath);
	const currentBlocks = Array.isArray(currentPage?.blocks) ? currentPage.blocks : [];
	const currentRelativePath = getRelativeMicrositePath(currentPathname, resolvedBase);

	if (currentRelativePath === '/join') {
		return '#contact';
	}

	if (caps.hasContactLinks && hasGroupSiteBlock(currentBlocks, 'contact')) {
		return '#contact';
	}

	if (caps.hasContactLinks && caps.homeHasContactBlock) {
		if (currentPage?.is_home || currentRelativePath === '/') {
			return '#contact';
		}
		return buildMicrositeChildHref(resolvedBase, '/#contact');
	}

	if (caps.hasContact) {
		return buildMicrositeChildHref(resolvedBase, '/join#contact');
	}

	return caps.groupProfileHref || '/';
}

/**
 * @param {any} href
 * @param {{ currentPathname?: string; currentSearch?: string; origin?: string }} [options]
 */
export function isSamePageReloadHref(
	href,
	{ currentPathname = '/', currentSearch = '', origin = DEFAULT_ORIGIN } = {}
) {
	const raw = cleanText(href);
	if (!raw) return false;
	if (raw === '#') return true;
	if (raw.startsWith('#')) return false;
	if (/^(?:mailto|tel):/i.test(raw)) return false;

	let baseUrl;
	let targetUrl;
	try {
		baseUrl = new URL(origin || DEFAULT_ORIGIN);
		const normalizedCurrentPath = normalizeMicrositePathname(currentPathname);
		const currentUrl = new URL(`${normalizedCurrentPath}${currentSearch || ''}`, baseUrl.origin);
		targetUrl = new URL(raw, currentUrl);
		if (targetUrl.origin !== currentUrl.origin) return false;
		if (targetUrl.hash && targetUrl.hash !== '#') return false;
		return (
			normalizeMicrositePathname(targetUrl.pathname) === normalizedCurrentPath &&
			(targetUrl.search || '') === (currentUrl.search || '')
		);
	} catch {
		return false;
	}
}

/**
 * @param {any} href
 * @param {{ currentPathname?: string; currentSearch?: string; origin?: string }} [options]
 */
function simplifySamePageHashHref(
	href,
	{ currentPathname = '/', currentSearch = '', origin = DEFAULT_ORIGIN } = {}
) {
	const raw = cleanText(href);
	if (!raw || raw.startsWith('#') || /^(?:mailto|tel):/i.test(raw)) return raw;

	try {
		const baseUrl = new URL(origin || DEFAULT_ORIGIN);
		const normalizedCurrentPath = normalizeMicrositePathname(currentPathname);
		const currentUrl = new URL(`${normalizedCurrentPath}${currentSearch || ''}`, baseUrl.origin);
		const targetUrl = new URL(raw, currentUrl);
		if (
			targetUrl.origin === currentUrl.origin &&
			targetUrl.hash &&
			targetUrl.hash.length > 1 &&
			normalizeMicrositePathname(targetUrl.pathname) === normalizedCurrentPath &&
			(targetUrl.search || '') === (currentUrl.search || '')
		) {
			return targetUrl.hash;
		}
	} catch {
		// keep original href
	}
	return raw;
}

/**
 * @param {string} href
 * @param {{
 *   site?: Record<string, any> | null;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   siteConfig?: Record<string, any>;
 *   currentPage?: Record<string, any> | null;
 *   currentPathname?: string;
 *   currentSearch?: string;
 *   resolvedBase?: string;
 *   origin?: string;
 * }} [options]
 */
function finalizeMicrositeHref(
	href,
	{
		site = {},
		capabilities = null,
		siteConfig = {},
		currentPage = null,
		currentPathname = '/',
		currentSearch = '',
		resolvedBase = '',
		origin = DEFAULT_ORIGIN
	} = {}
) {
	const raw = cleanText(href);
	if (!raw) return '';

	const caps = capabilities || site?.capabilities || deriveMicrositeCapabilities(site);
	let resolved = raw;

	if (raw.startsWith('#')) {
		if (raw.toLowerCase() === '#donate' && !caps.hasDonation) {
			resolved = resolveMicrositeContactHref({
				site,
				capabilities: caps,
				currentPage,
				currentPathname,
				basePath: resolvedBase
			});
		}
	} else if (raw.startsWith('/')) {
		const [pathAndQuery, rawHash = ''] = raw.split('#', 2);
		const [rawPath] = pathAndQuery.split('?', 1);
		const normalizedPath = normalizeMicrositePathname(rawPath);
		const relativePath = getRelativeMicrositePath(normalizedPath, resolvedBase);
		const lowerHash = rawHash ? `#${rawHash.toLowerCase()}` : '';

		const isPlatformGlobalPath =
			normalizedPath === '/volunteer' ||
			normalizedPath.startsWith('/volunteer/') ||
			normalizedPath === '/donate' ||
			normalizedPath.startsWith('/donate/') ||
			normalizedPath === '/groups' ||
			normalizedPath.startsWith('/groups/') ||
			normalizedPath === '/ride' ||
			normalizedPath.startsWith('/ride/');

		const isMicrositePage = Boolean(
			!isPlatformGlobalPath &&
			(relativePath === '/' ||
				MICROSITE_BUILTIN_CHILD_PATHS.has(relativePath) ||
				(Array.isArray(siteConfig.site_pages) &&
					siteConfig.site_pages.some(
						(page) =>
							page?.slug &&
							(relativePath === `/${page.slug}` || relativePath.startsWith(`/${page.slug}/`))
					)))
		);

		if (relativePath === '/join' && lowerHash === '#donate') {
			resolved = caps.hasDonation
				? buildMicrositeChildHref(resolvedBase, '/join#donate')
				: resolveMicrositeContactHref({
						site,
						capabilities: caps,
						currentPage,
						currentPathname,
						basePath: resolvedBase
					});
		} else if (relativePath === '/join' && lowerHash === '#membership' && !caps.hasMembership) {
			resolved = caps.hasEmailFollow
				? buildMicrositeChildHref(resolvedBase, '/join#follow')
				: resolveMicrositeContactHref({
						site,
						capabilities: caps,
						currentPage,
						currentPathname,
						basePath: resolvedBase
					});
		} else if (relativePath === '/join' && !rawHash && !caps.hasFollowOptions) {
			resolved = resolveMicrositeContactHref({
				site,
				capabilities: caps,
				currentPage,
				currentPathname,
				basePath: resolvedBase
			});
		} else if (isMicrositePage) {
			resolved = buildMicrositeChildHref(resolvedBase, raw);
		}
	}

	if (isSamePageReloadHref(resolved, { currentPathname, currentSearch, origin })) {
		return '';
	}

	return simplifySamePageHashHref(resolved, { currentPathname, currentSearch, origin });
}

/**
 * @param {string} rawLabel
 * @param {{
 *   site?: Record<string, any> | null;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   siteConfig?: Record<string, any>;
 *   currentPage?: Record<string, any> | null;
 *   currentPathname?: string;
 *   currentSearch?: string;
 *   resolvedBase?: string;
 *   origin?: string;
 * }} [options]
 * @returns {{ href: string; label: string }}
 */
function resolveVolunteerFallbackAction(
	rawLabel,
	{
		site = {},
		capabilities = null,
		siteConfig = {},
		currentPage = null,
		currentPathname = '/',
		currentSearch = '',
		resolvedBase = '',
		origin = DEFAULT_ORIGIN
	} = {}
) {
	const caps = capabilities || site?.capabilities || deriveMicrositeCapabilities(site);
	const currentBlocks = Array.isArray(currentPage?.blocks) ? currentPage.blocks : [];
	const currentPageHasEmailSignup = currentBlocks.some(
		(candidate) => candidate?.type === 'email_signup' && candidate?.enabled !== false
	);
	const useFallbackLabel = rawLabel === DEFAULT_VOLUNTEER_BUTTON_LABEL;

	/** @type {Array<{ href: string; label: string }>} */
	const candidates = [];

	if (caps.hasContact) {
		candidates.push({
			href: resolveMicrositeContactHref({
				site,
				capabilities: caps,
				currentPage,
				currentPathname,
				basePath: resolvedBase
			}),
			label: VOLUNTEER_FALLBACK_LABELS.contact
		});
	}

	if (currentPageHasEmailSignup) {
		candidates.push({
			href: '#email-signup',
			label: VOLUNTEER_FALLBACK_LABELS.signup
		});
	} else if (caps.hasFollowOptions) {
		candidates.push({
			href: '/join',
			label: VOLUNTEER_FALLBACK_LABELS.signup
		});
	}

	candidates.push({
		href: '/volunteer',
		label: VOLUNTEER_FALLBACK_LABELS.directory
	});

	for (const candidate of candidates) {
		const href = finalizeMicrositeHref(candidate.href, {
			site,
			capabilities: caps,
			siteConfig,
			currentPage,
			currentPathname,
			currentSearch,
			resolvedBase,
			origin
		});
		if (href) {
			return {
				href,
				label: useFallbackLabel ? candidate.label : rawLabel
			};
		}
	}

	return { href: '', label: rawLabel };
}

/**
 * @param {Record<string, any> | null} [block]
 * @param {{
 *   site?: Record<string, any> | null;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   currentPage?: Record<string, any> | null;
 *   currentPathname?: string;
 *   currentSearch?: string;
 *   basePath?: string;
 *   origin?: string;
 * }} [options]
 * @returns {{ href: string; label: string }}
 */
export function resolveMicrositeAction(
	block = {},
	{
		site = {},
		capabilities = null,
		currentPage = null,
		currentPathname = '/',
		currentSearch = '',
		basePath = '',
		origin = DEFAULT_ORIGIN
	} = {}
) {
	const caps = capabilities || site?.capabilities || deriveMicrositeCapabilities(site);
	/** @type {Record<string, any>} */
	const siteConfig = site?.siteConfig && typeof site.siteConfig === 'object' ? site.siteConfig : {};
	/** @type {Record<string, any>} */
	const group = site?.group && typeof site.group === 'object' ? site.group : {};
	const isTbagSite = cleanText(siteConfig.site_variant).toLowerCase() === 'tbag';
	const isThreeFeetPleaseSite = isThreeFeetPleaseGroup(group);
	const resolvedBase = cleanText(basePath || site?.basePath);
	const groupSlug = cleanText(group?.slug);
	const isGroupPublished = group?.is_published !== false;
	const rawLabel = cleanText(block?.button_label);
	const isVolunteerBlock = block?.type === 'volunteer';

	const configured = cleanText(block?.button_url || block?.href);
	let internalized = isTbagSite
		? mapTbagLegacyUrl(configured)
		: isThreeFeetPleaseSite
			? mapThreeFeetPleaseLegacyUrl(configured)
			: configured;

	if (!internalized) {
		if (isVolunteerBlock) {
			if (groupSlug && isGroupPublished && caps.hasVolunteerEvents) {
				internalized = `/volunteer/groups/${encodeURIComponent(groupSlug)}`;
			} else {
				return resolveVolunteerFallbackAction(rawLabel, {
					site,
					capabilities: caps,
					siteConfig,
					currentPage,
					currentPathname,
					currentSearch,
					resolvedBase,
					origin
				});
			}
		} else if (block?.type === 'updates') {
			internalized = '/updates';
		} else if (block?.type === 'resources') {
			internalized = '/assets';
		} else if (block?.type === 'membership' || block?.type === 'email_signup') {
			internalized = caps.hasFollowOptions
				? '/join'
				: resolveMicrositeContactHref({
						site,
						capabilities: caps,
						currentPage,
						currentPathname,
						basePath: resolvedBase
					});
		}
	} else if (!isGroupPublished && groupSlug) {
		const encodedSlug = encodeURIComponent(groupSlug).toLowerCase();
		const lowerSlug = groupSlug.toLowerCase();
		const [pathPart, hashPart = ''] = internalized.split('#', 2);
		const [pathnamePart, searchPart = ''] = pathPart.split('?', 2);
		const normalizedConfiguredPath = normalizeMicrositePathname(pathnamePart).toLowerCase();
		if (
			normalizedConfiguredPath === `/groups/${encodedSlug}/news` ||
			normalizedConfiguredPath === `/groups/${lowerSlug}/news`
		) {
			internalized = `/updates${searchPart ? `?${searchPart}` : ''}${hashPart ? `#${hashPart}` : ''}`;
		}
	}

	if (!internalized) return { href: '', label: rawLabel };

	if (internalized.startsWith('/') && groupSlug) {
		const [pathAndQuery] = internalized.split('#', 2);
		const [rawPath] = pathAndQuery.split('?', 1);
		const normalizedPath = normalizeMicrositePathname(rawPath).toLowerCase();
		const encodedSlug = encodeURIComponent(groupSlug).toLowerCase();
		const lowerSlug = groupSlug.toLowerCase();
		if (
			(normalizedPath === `/volunteer/groups/${encodedSlug}` ||
				normalizedPath === `/volunteer/groups/${lowerSlug}`) &&
			(!isGroupPublished || !caps.hasVolunteerEvents)
		) {
			if (isVolunteerBlock) {
				return resolveVolunteerFallbackAction(rawLabel, {
					site,
					capabilities: caps,
					siteConfig,
					currentPage,
					currentPathname,
					currentSearch,
					resolvedBase,
					origin
				});
			}
			return { href: '', label: rawLabel };
		}
	}

	const href = finalizeMicrositeHref(internalized, {
		site,
		capabilities: caps,
		siteConfig,
		currentPage,
		currentPathname,
		currentSearch,
		resolvedBase,
		origin
	});

	return { href, label: rawLabel };
}

/**
 * @param {Record<string, any> | null} [block]
 * @param {{
 *   site?: Record<string, any> | null;
 *   capabilities?: ReturnType<typeof deriveMicrositeCapabilities> | null;
 *   currentPage?: Record<string, any> | null;
 *   currentPathname?: string;
 *   currentSearch?: string;
 *   basePath?: string;
 *   origin?: string;
 * }} [options]
 */
export function resolveMicrositeActionHref(block = {}, options = {}) {
	return resolveMicrositeAction(block, options).href;
}
