import sharp from 'sharp';
import { MAIN_ORG_DONATION_ACCOUNT_ID, isFlagshipGroupSlug } from '#lib/donations/constants';
import { supabase } from '#lib/supabaseClient';
import { listGroupAssetBuckets, getGroupAssetsReadClient } from '#lib/server/groupAssets';
import { listPublishedGroupNewsSummaries, loadGroupNewsArchive } from '#lib/server/groupNews';
import { normalizeVolunteerEvents } from '#lib/volunteer/event-utils';
import { buildContactLinks, selectPrimaryCta } from '#lib/groups/contactLinks';
import { safeNavigationUrl } from '#lib/security/urls.js';
import { callInstagramApi, callMetaApi } from '#lib/server/social/meta/client';
import { resolveMetaAccountAccessToken } from '#lib/server/social/meta/tokens';
import {
	buildDefaultGroupSiteConfig,
	mergeGroupSiteConfig,
	normalizeGroupSiteConfig,
	serializeGroupSiteConfig
} from '#lib/microsites/config';
import {
	buildMicrositeChildHref,
	deriveMicrositeCapabilities,
	resolveMicrositeActionHref,
	scopeGroupAssetBuckets
} from '#lib/microsites/capabilities';
import { normalizeMicrositeSlug } from '#lib/microsites/host';
import { buildMicrositeThemeStyle, normalizePalette } from '#lib/microsites/theme';
import {
	THREE_FEET_PLEASE_COLORS,
	isThreeFeetPleaseGroup,
	isThreeFeetPleaseLegacyUrl
} from '#lib/microsites/threeFeetPlease';
import { mapTbagLegacyUrl, TBAG_COLORS } from '#lib/microsites/tempeBicycleActionGroup';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import {
	getPublicMembershipProgram,
	sanitizeAnonymousMembershipSummary
} from '#lib/server/groupMembershipPublic';
import { invalidateGroupSnapshotCache } from '#lib/server/groupSnapshots';
import { filterRidesForWidget } from '#lib/rides/widgetConfig';
import { fetchPublicHttp, readResponseBuffer } from '#lib/server/security';
import { sniffRasterImageMimeType } from '#lib/server/storageImages';
import { sanitizeGroupMediaFields, sanitizeStorageMediaUrl } from '#lib/media/storageUrls.js';

const IMAGE_FETCH_TIMEOUT_MS = 8000;
const MAX_PALETTE_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PALETTE_IMAGE_PIXELS = 40_000_000;
// A render waits this long for third-party content; the fetch carries on for later requests.
const EXTERNAL_RENDER_WAIT_MS = 1000;
const PALETTE_FAILURE_TTL_MS = 60 * 60 * 1000;
const PALETTE_CACHE_MAX_ENTRIES = 2000;
/** @type {Map<string, { expiresAt: number, promise: Promise<any> }>} */
const PALETTE_CACHE = new Map();
const INSTAGRAM_FEED_TTL_MS = 10 * 60 * 1000;
const INSTAGRAM_FEED_CACHE_MAX_ENTRIES = 200;
/** @type {Map<string, { expiresAt: number, promise: Promise<any> }>} */
const INSTAGRAM_FEED_CACHE = new Map();
/** @type {Map<string, { groupId: string | null, expiresAt: number, promise: Promise<any> | null }>} */
const MICROSITE_PAGE_CACHE = new Map();
const MICROSITE_PAGE_CACHE_TTL_MS = 30_000;
const MICROSITE_PAGE_CACHE_MAX_ENTRIES = 100;
const EMPTY_MEMBERSHIP = Object.freeze({ program: null, tiers: [], formFields: [] });
const EMPTY_INSTAGRAM_FEED = Object.freeze({
	connectedInstagram: null,
	instagramPosts: [],
	instagramPostsSource: 'none'
});

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {T} fallback
 * @returns {Promise<T>}
 */
function resolveWithin(promise, ms, fallback) {
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, fallback);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {any} value
 * @param {number} [maxLength]
 */
function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const cleaned = String(value).trim();
	return maxLength > 0 ? cleaned.slice(0, maxLength) : cleaned;
}

const INSTAGRAM_POST_LIMIT = 3;
const INSTAGRAM_WEB_APP_ID = '936619743392459';
const BROWSER_LIKE_HEADERS = {
	'User-Agent':
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
	Accept: 'application/json,text/plain,*/*',
	'Accept-Language': 'en-US,en;q=0.9'
};

function parseJsonSafe(text) {
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function extractConnectedInstagramProfile(account) {
	if (!account) return null;
	const username = cleanText(account.username);
	const accountName = cleanText(account.account_name);
	const metadata = account.metadata && typeof account.metadata === 'object' ? account.metadata : {};
	const profileUrl =
		cleanText(metadata.profile_url) ||
		cleanText(metadata.permalink) ||
		cleanText(metadata.instagram_profile_url) ||
		(username ? `https://www.instagram.com/${username}/` : '');
	return {
		username: username || null,
		account_name: accountName || null,
		profile_url: profileUrl || null,
		connected_at: account.updated_at || account.created_at || null
	};
}

function parseInstagramPostUrl(value) {
	const raw = cleanText(value);
	if (!raw) return null;
	let parsed = null;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (!/(^|\.)instagram\.com$/i.test(parsed.hostname)) return null;
	const segments = parsed.pathname.split('/').filter(Boolean);
	if (segments.length < 2) return null;
	const type = cleanText(segments[0]).toLowerCase();
	const shortcode = cleanText(segments[1]);
	if (!['p', 'reel', 'tv'].includes(type) || !shortcode) return null;
	const permalink = `https://www.instagram.com/${type}/${shortcode}/`;
	return {
		type,
		shortcode,
		permalink,
		embed_url: `${permalink}embed/`,
		id: `${type}_${shortcode}`
	};
}

function extractInstagramHandle(value) {
	const raw = cleanText(value);
	if (!raw) return '';
	const lowered = raw.toLowerCase();
	const stripped = cleanText(raw.replace(/^@/, '').split(/[/?#]/)[0]);
	if (stripped && !/^https?:\/\//i.test(raw) && !lowered.includes('instagram.com')) {
		return stripped;
	}
	const normalized = raw.startsWith('@') ? `https://www.instagram.com/${raw.slice(1)}` : raw;
	try {
		const parsed = new URL(/^https?:\/\//i.test(normalized) ? normalized : `https://${normalized}`);
		if (!/(^|\.)instagram\.com$/i.test(parsed.hostname)) return '';
		const segments = parsed.pathname.split('/').filter(Boolean);
		if (!segments.length) return '';
		const first = cleanText(segments[0]).toLowerCase();
		if (['p', 'reel', 'tv', 'reels', 'explore', 'accounts', 'stories', 'direct'].includes(first)) {
			return '';
		}
		return cleanText(segments[0]);
	} catch {
		return cleanText(raw.replace(/^@/, '').split('/')[0]);
	}
}

function normalizeInstagramTimestamp(unixSeconds) {
	const numeric = Number(unixSeconds);
	if (!Number.isFinite(numeric) || numeric <= 0) return null;
	const date = new Date(numeric * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * @param {any} [node]
 */
function normalizePublicInstagramPost(node = null) {
	if (!node || typeof node !== 'object') return null;
	const shortcode = cleanText(node.shortcode);
	if (!shortcode) return null;
	const productType = cleanText(node.product_type).toUpperCase();
	const type = productType === 'CLIPS' ? 'reel' : 'p';
	const permalink = `https://www.instagram.com/${type}/${shortcode}/`;
	const caption =
		cleanText(node?.edge_media_to_caption?.edges?.[0]?.node?.text) ||
		cleanText(node?.accessibility_caption) ||
		null;
	return {
		id: `${type}_${shortcode}`,
		type,
		shortcode,
		permalink,
		embed_url: `${permalink}embed/`,
		source: 'public_profile',
		caption,
		media_type: node?.is_video ? 'VIDEO' : 'IMAGE',
		media_url: cleanText(node?.display_url || node?.thumbnail_src) || null,
		timestamp: normalizeInstagramTimestamp(node?.taken_at_timestamp)
	};
}

function resolveTimelineImageUrl(item) {
	const pickFromMedia = (media) => {
		const candidates = Array.isArray(media?.image_versions2?.candidates)
			? media.image_versions2.candidates
			: [];
		for (const candidate of candidates) {
			const url = cleanText(candidate?.url);
			if (url) return url;
		}
		return cleanText(media?.display_url) || cleanText(media?.thumbnail_url) || '';
	};
	const carousel = Array.isArray(item?.carousel_media) ? item.carousel_media : [];
	if (carousel.length) {
		const firstCarouselUrl = pickFromMedia(carousel[0]);
		if (firstCarouselUrl) return firstCarouselUrl;
	}
	return pickFromMedia(item);
}

/**
 * @param {any} [item]
 */
function normalizeTimelineItem(item = null) {
	if (!item || typeof item !== 'object') return null;
	const shortcode = cleanText(item?.code);
	if (!shortcode) return null;
	const mediaType = Number(item?.media_type || 0);
	const type = mediaType === 2 ? 'reel' : 'p';
	const permalink = `https://www.instagram.com/${type}/${shortcode}/`;
	const caption = cleanText(item?.caption?.text) || null;
	const mediaUrl = resolveTimelineImageUrl(item) || null;
	return {
		id: `${type}_${shortcode}`,
		type,
		shortcode,
		permalink,
		embed_url: `${permalink}embed/`,
		source: 'public_timeline',
		caption,
		media_type: mediaType === 2 ? 'VIDEO' : mediaType === 8 ? 'CAROUSEL_ALBUM' : 'IMAGE',
		media_url: mediaUrl,
		timestamp: normalizeInstagramTimestamp(item?.taken_at)
	};
}

async function fetchInstagramPublicTimelinePostsByHandle(username) {
	const timelineUrl = `https://www.instagram.com/api/v1/feed/user/${encodeURIComponent(username)}/username/?count=${INSTAGRAM_POST_LIMIT}`;
	const response = await fetchPublicHttp(
		timelineUrl,
		{
			headers: {
				...BROWSER_LIKE_HEADERS,
				'X-IG-App-ID': INSTAGRAM_WEB_APP_ID,
				Referer: `https://www.instagram.com/${username}/`
			}
		},
		{
			timeoutMs: 12_000,
			maxRedirects: 2,
			maxResponseBytes: 4 * 1024 * 1024,
			allowedHosts: ['www.instagram.com', 'instagram.com']
		}
	);
	if (!response) return [];
	const rawBody = await response.text();
	const payload = parseJsonSafe(rawBody);
	if (!response.ok) return [];
	const items = Array.isArray(payload?.items) ? payload.items : [];
	return items
		.map((item) => normalizeTimelineItem(item))
		.filter(Boolean)
		.slice(0, INSTAGRAM_POST_LIMIT);
}

async function fetchInstagramPublicPostsByHandle(handle) {
	const username = extractInstagramHandle(handle);
	if (!username) return [];
	const timelinePosts = await fetchInstagramPublicTimelinePostsByHandle(username);
	if (timelinePosts.length) return timelinePosts;

	const apiUrl = `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
	const response = await fetchPublicHttp(
		apiUrl,
		{
			headers: {
				...BROWSER_LIKE_HEADERS,
				'X-IG-App-ID': INSTAGRAM_WEB_APP_ID,
				Referer: `https://www.instagram.com/${username}/`
			}
		},
		{
			timeoutMs: 10_000,
			maxRedirects: 2,
			maxResponseBytes: 4 * 1024 * 1024,
			allowedHosts: ['www.instagram.com', 'instagram.com']
		}
	);
	if (!response) throw new Error('Instagram profile request was blocked or timed out.');
	const rawBody = await response.text();
	const payload = parseJsonSafe(rawBody);
	if (!response.ok || !payload?.data?.user) return [];
	const edges = Array.isArray(payload?.data?.user?.edge_owner_to_timeline_media?.edges)
		? payload.data.user.edge_owner_to_timeline_media.edges
		: [];
	return edges
		.map((edge) => normalizePublicInstagramPost(edge?.node))
		.filter(Boolean)
		.slice(0, INSTAGRAM_POST_LIMIT);
}

function extractManualInstagramPosts(group) {
	const links =
		group?.social_links && typeof group.social_links === 'object' ? group.social_links : {};
	const list = Array.isArray(links.instagram_posts) ? links.instagram_posts : [];
	const seen = new Set();
	const posts = [];
	for (const entry of list) {
		const parsed = parseInstagramPostUrl(entry);
		if (!parsed || seen.has(parsed.id)) continue;
		seen.add(parsed.id);
		posts.push({
			...parsed,
			source: 'manual',
			caption: null,
			media_type: null,
			media_url: null,
			timestamp: null
		});
	}
	return posts.slice(0, INSTAGRAM_POST_LIMIT);
}

async function fetchConnectedInstagramPosts(serviceSupabase, groupId) {
	if (!serviceSupabase || !groupId) return { profile: null, posts: [] };
	const { data: account, error } = await serviceSupabase
		.from('group_social_accounts')
		.select(
			'id,group_id,platform,status,username,account_name,metadata,token_expires_at,access_token_encrypted,meta_instagram_account_id,created_at,updated_at'
		)
		.eq('group_id', groupId)
		.eq('platform', 'instagram')
		.eq('status', 'active')
		.order('updated_at', { ascending: false })
		.limit(1)
		.maybeSingle();
	if (error) throw error;
	if (!account) return { profile: null, posts: [] };

	const profile = extractConnectedInstagramProfile(account);
	const tokenResult = await resolveMetaAccountAccessToken(serviceSupabase, account);
	const accessToken = cleanText(tokenResult?.accessToken, 5000);
	const igAccountId = cleanText(account.meta_instagram_account_id, 120);
	if (!accessToken || !igAccountId) {
		return { profile, posts: [] };
	}

	const callInstagramReadEdge = async (path, query) => {
		try {
			return await callInstagramApi({ path, accessToken, query });
		} catch (primaryError) {
			return callMetaApi({ path, accessToken, query }).catch(() => {
				throw primaryError;
			});
		}
	};

	const mediaPayload = await callInstagramReadEdge(`/${igAccountId}/media`, {
		fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp',
		limit: INSTAGRAM_POST_LIMIT
	});
	const rows = Array.isArray(mediaPayload?.data) ? mediaPayload.data : [];
	return {
		profile,
		posts: rows
			.map((entry) => {
				const parsed = parseInstagramPostUrl(entry?.permalink);
				if (!parsed) return null;
				return {
					...parsed,
					source: 'connected',
					caption: cleanText(entry?.caption) || null,
					media_type: cleanText(entry?.media_type) || null,
					media_url: cleanText(entry?.thumbnail_url) || cleanText(entry?.media_url) || null,
					timestamp: cleanText(entry?.timestamp) || null
				};
			})
			.filter(Boolean)
			.slice(0, INSTAGRAM_POST_LIMIT)
	};
}

async function loadInstagramPostsForGroup({ serviceSupabase, group }) {
	let connectedInstagram = null;
	let instagramPosts = [];
	let instagramPostsSource = 'none';

	try {
		if (serviceSupabase) {
			const connected = await fetchConnectedInstagramPosts(serviceSupabase, group.id);
			connectedInstagram = connected.profile;
			instagramPosts = connected.posts;
			instagramPostsSource = connected.posts.length ? 'connected' : 'none';
		}
	} catch {
		connectedInstagram = null;
		instagramPosts = [];
		instagramPostsSource = 'none';
	}

	if (!instagramPosts.length) {
		const profileHandle = extractInstagramHandle(group?.social_links?.instagram || '');
		if (profileHandle) {
			try {
				const discoveredPosts = await fetchInstagramPublicPostsByHandle(profileHandle);
				if (discoveredPosts.length) {
					instagramPosts = discoveredPosts;
					instagramPostsSource = 'public_profile';
				}
			} catch {
				// ignore and fall back to manual embeds
			}
		}
	}

	if (!instagramPosts.length) {
		const manualPosts = extractManualInstagramPosts(group);
		if (manualPosts.length) {
			instagramPosts = manualPosts;
			instagramPostsSource = 'manual';
		}
	}

	return { connectedInstagram, instagramPosts, instagramPostsSource };
}

export async function loadGroupInstagram(slug) {
	const db = pickGroupSiteClient();
	const { data: group, error } = await db
		.from('groups')
		.select('id,social_links')
		.eq('slug', slug)
		.maybeSingle();
	if (error) throw error;
	if (!group) return null;

	return loadInstagramPostsForGroup({ serviceSupabase: db, group });
}

/**
 * Instagram feed for a page render: shared between renders, and never awaited for long.
 *
 * @param {any} serviceSupabase
 * @param {Record<string, any>} group
 */
function loadRenderInstagramFeed(serviceSupabase, group) {
	const key = `${group.id}|${cleanText(group?.social_links?.instagram)}`;
	let entry = INSTAGRAM_FEED_CACHE.get(key);
	if (!entry || entry.expiresAt <= Date.now()) {
		INSTAGRAM_FEED_CACHE.delete(key);
		entry = {
			expiresAt: Date.now() + INSTAGRAM_FEED_TTL_MS,
			promise: loadInstagramPostsForGroup({ serviceSupabase, group }).catch(
				() => EMPTY_INSTAGRAM_FEED
			)
		};
		INSTAGRAM_FEED_CACHE.set(key, entry);
		if (INSTAGRAM_FEED_CACHE.size > INSTAGRAM_FEED_CACHE_MAX_ENTRIES) {
			INSTAGRAM_FEED_CACHE.delete(/** @type {string} */ (INSTAGRAM_FEED_CACHE.keys().next().value));
		}
	}
	const manualPosts = extractManualInstagramPosts(group);
	return resolveWithin(entry.promise, EXTERNAL_RENDER_WAIT_MS, {
		connectedInstagram: null,
		instagramPosts: manualPosts,
		instagramPostsSource: manualPosts.length ? 'manual' : 'none'
	});
}

function splitTextIntoParagraphs(value) {
	return cleanText(value)
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter(Boolean);
}

function serializeContactLink(link) {
	const key = cleanText(link?.key);
	const href = safeNavigationUrl(link?.href);
	if (!key || !href) return null;

	const serialized = {
		key,
		href
	};

	const label = cleanText(link?.label);
	if (label) serialized.label = label;
	if (link?.showText) serialized.showText = true;

	return serialized;
}

function serializePrimaryCta(primaryCta) {
	if (!primaryCta || typeof primaryCta !== 'object') return null;
	const key = cleanText(primaryCta.key);
	const href = safeNavigationUrl(primaryCta.href);
	const label = cleanText(primaryCta.label);
	if (!href) return null;

	return {
		...(key ? { key } : {}),
		href,
		...(label ? { label } : {})
	};
}

/**
 * @param {any} [fallbackClient]
 */
function pickGroupSiteClient(fallbackClient = null) {
	return createServiceSupabaseClient() ?? fallbackClient ?? supabase;
}

function toAbsoluteHref(href) {
	return safeNavigationUrl(href);
}

function buildGroupStoryParagraphs(group, siteConfig) {
	const primary = cleanText(siteConfig.home_intro) || cleanText(group?.description);
	if (siteConfig?.site_variant === 'tbag') {
		return splitTextIntoParagraphs(primary).slice(0, 3);
	}
	const introParagraphs = splitTextIntoParagraphs(primary);
	if (introParagraphs.length) {
		return introParagraphs.slice(0, 3);
	}
	const fallbackServiceArea = cleanText(group?.service_area_description);
	return fallbackServiceArea ? [fallbackServiceArea.replace(/\s+/g, ' ').trim()] : [];
}

function getImageCandidateUrls(group) {
	return [
		sanitizeStorageMediaUrl(cleanText(group?.logo_url)),
		sanitizeStorageMediaUrl(cleanText(group?.cover_photo_url))
	].filter(Boolean);
}

function rgbToHsl({ r, g, b }) {
	const red = r / 255;
	const green = g / 255;
	const blue = b / 255;
	const max = Math.max(red, green, blue);
	const min = Math.min(red, green, blue);
	const lightness = (max + min) / 2;
	const delta = max - min;

	if (!delta) {
		return { h: 0, s: 0, l: lightness };
	}

	const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
	let hue = 0;
	if (max === red) hue = (green - blue) / delta + (green < blue ? 6 : 0);
	else if (max === green) hue = (blue - red) / delta + 2;
	else hue = (red - green) / delta + 4;

	return { h: hue / 6, s: saturation, l: lightness };
}

function rgbToHex({ r, g, b }) {
	return `#${[r, g, b]
		.map((channel) =>
			Math.max(0, Math.min(255, Math.round(channel)))
				.toString(16)
				.padStart(2, '0')
		)
		.join('')
		.toUpperCase()}`;
}

function distanceBetweenColors(left, right) {
	return Math.sqrt((left.r - right.r) ** 2 + (left.g - right.g) ** 2 + (left.b - right.b) ** 2);
}

function quantizeColor({ r, g, b }) {
	const step = 32;
	return {
		r: Math.max(0, Math.min(255, Math.round(r / step) * step)),
		g: Math.max(0, Math.min(255, Math.round(g / step) * step)),
		b: Math.max(0, Math.min(255, Math.round(b / step) * step))
	};
}

function selectDistinctColors(colors, count = 3) {
	const picked = [];
	for (const candidate of colors) {
		if (!picked.length) {
			picked.push(candidate);
			if (picked.length >= count) break;
			continue;
		}
		const distinct = picked.every((entry) => distanceBetweenColors(entry, candidate) >= 82);
		if (!distinct) continue;
		picked.push(candidate);
		if (picked.length >= count) break;
	}
	return picked;
}

async function extractPaletteFromImageUrl(imageUrl) {
	const url = cleanText(imageUrl);
	if (!url) return null;
	const cachedEntry = PALETTE_CACHE.get(url);
	if (cachedEntry && cachedEntry.expiresAt > Date.now()) return cachedEntry.promise;
	PALETTE_CACHE.delete(url);

	const promise = (async () => {
		const response = await fetchPublicHttp(
			url,
			{ headers: { accept: 'image/*' } },
			{ timeoutMs: IMAGE_FETCH_TIMEOUT_MS, maxRedirects: 3 }
		);
		if (!response) throw new Error('Image request was blocked or timed out');
		if (!response.ok) throw new Error(`Image request failed (${response.status})`);
		const contentType = cleanText(response.headers.get('content-type')).toLowerCase();
		if (!contentType.startsWith('image/')) throw new Error('Not an image');
		const buffer = await readResponseBuffer(response, MAX_PALETTE_IMAGE_BYTES);
		if (!buffer) throw new Error('Image response is too large');
		if (!sniffRasterImageMimeType(buffer)) throw new Error('Unsupported image format');
		const image = sharp(buffer, {
			failOn: 'warning',
			limitInputPixels: MAX_PALETTE_IMAGE_PIXELS
		});
		const metadata = await image.metadata();
		if (!metadata.width || !metadata.height) throw new Error('Invalid image dimensions');
		const { data, info } = await image
			.resize(64, 64, { fit: 'inside' })
			.removeAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });

		const histogram = new Map();
		for (let index = 0; index < data.length; index += info.channels) {
			const rgb = quantizeColor({
				r: data[index],
				g: data[index + 1],
				b: data[index + 2]
			});
			const hsl = rgbToHsl(rgb);
			if (hsl.l < 0.2 || hsl.l > 0.9) continue;
			if (hsl.s < 0.18) continue;
			const key = `${rgb.r},${rgb.g},${rgb.b}`;
			histogram.set(key, (histogram.get(key) || 0) + 1);
		}

		const ranked = Array.from(histogram.entries())
			.map(([key, count]) => {
				const [r, g, b] = key.split(',').map((part) => Number.parseInt(part, 10) || 0);
				const hsl = rgbToHsl({ r, g, b });
				const lightnessCenter = 1 - Math.min(1, Math.abs(hsl.l - 0.56) / 0.56);
				const score = count * (0.6 + hsl.s * 0.9 + lightnessCenter * 0.45);
				return { r, g, b, count, score };
			})
			.sort((left, right) => right.score - left.score);

		const picked = selectDistinctColors(ranked, 3);
		if (!picked.length) return null;

		const primary = picked[0];
		const secondary = picked[1] || picked[0];
		const accent = picked[2] || picked[1] || picked[0];

		return {
			primary: rgbToHex(primary),
			secondary: rgbToHex(secondary),
			accent: rgbToHex(accent),
			surface: '#10161F'
		};
	})().catch(() => null);

	const entry = { expiresAt: Infinity, promise };
	// Remember a failure for a while so a dead image host is not retried on every render.
	promise.then((palette) => {
		if (!palette) entry.expiresAt = Date.now() + PALETTE_FAILURE_TTL_MS;
	});
	PALETTE_CACHE.set(url, entry);
	if (PALETTE_CACHE.size > PALETTE_CACHE_MAX_ENTRIES) {
		PALETTE_CACHE.delete(/** @type {string} */ (PALETTE_CACHE.keys().next().value));
	}
	return promise;
}

/**
 * @param {Record<string, any> | null | undefined} group
 * @param {Record<string, any> | null} [siteConfig]
 * @param {{ waitMs?: number }} [options] Stop waiting for images after `waitMs`.
 */
export async function deriveGroupSitePalette(group, siteConfig = null, { waitMs } = {}) {
	const config = normalizeGroupSiteConfig(siteConfig || {}, { group });
	if (group?.slug === '3-feet-please') {
		return normalizePalette(THREE_FEET_PLEASE_COLORS);
	}
	if (config.site_variant === 'tbag') {
		return normalizePalette(TBAG_COLORS);
	}
	if (config.theme_mode === 'custom') {
		return normalizePalette(config.theme_colors, group?.slug || group?.name);
	}

	const fallback = normalizePalette(config.theme_colors, group?.slug || group?.name);
	const fromImages = (async () => {
		for (const imageUrl of getImageCandidateUrls(group)) {
			const palette = await extractPaletteFromImageUrl(imageUrl);
			if (palette) {
				return normalizePalette(
					{
						primary: palette.primary,
						surface: palette.surface
					},
					group?.slug || group?.name
				);
			}
		}
		return fallback;
	})();

	return waitMs ? resolveWithin(fromImages, waitMs, fallback) : fromImages;
}

/**
 * @param {string | null | undefined} groupId
 * @param {{ group?: Record<string, any> | null, supabaseClient?: any }} [options]
 */
export async function getGroupSiteConfig(groupId, { group = null, supabaseClient = null } = {}) {
	if (!groupId) return normalizeGroupSiteConfig({}, { group });
	const db = pickGroupSiteClient(supabaseClient);
	const { data } = await db
		.from('group_site_configs')
		.select('*')
		.eq('group_id', groupId)
		.maybeSingle();
	return normalizeGroupSiteConfig(data || {}, { group });
}

/**
 * @param {string} groupId
 * @param {any} config
 * @param {{ supabaseClient?: any }} [options]
 */
export async function upsertGroupSiteConfig(groupId, config, { supabaseClient = null } = {}) {
	const db = pickGroupSiteClient(supabaseClient);
	const payload = serializeGroupSiteConfig(config);
	const { data, error } = await db
		.from('group_site_configs')
		.upsert(
			{
				group_id: groupId,
				...payload,
				updated_at: new Date().toISOString()
			},
			{ onConflict: 'group_id' }
		)
		.select('*')
		.single();
	if (error) throw error;
	invalidateMicrositePageCache(groupId);
	invalidateGroupSnapshotCache({ groupId });
	return data;
}

/**
 * @param {{
 *   siteSlug?: any;
 *   url?: any;
 *   publicPathname?: any;
 *   isHostMounted?: boolean;
 * }} [options]
 */
function micrositePageCacheKey({ siteSlug, url, publicPathname, isHostMounted = false } = {}) {
	const normalizedSlug = normalizeMicrositeSlug(siteSlug);
	const pathname = cleanText(publicPathname || url?.pathname) || '/';
	const origin = cleanText(url?.origin) || 'default-origin';
	const mountMode = isHostMounted ? 'host' : 'path';
	return `${origin}|${mountMode}|${normalizedSlug}|${pathname}`;
}

/** @internal */
export function clearMicrositePageCache() {
	MICROSITE_PAGE_CACHE.clear();
	INSTAGRAM_FEED_CACHE.clear();
}

/** @internal */
export function getMicrositePageCacheSize() {
	return MICROSITE_PAGE_CACHE.size;
}

/**
 * @param {any} canonicalSlug
 * @param {any} [pathname]
 * @param {any} [search]
 */
export function buildMicrositeRedirectLocation(canonicalSlug, pathname = '/', search = '') {
	const safeSlug = normalizeMicrositeSlug(canonicalSlug);
	if (!safeSlug) return '';
	const canonicalRoot = `/${encodeURIComponent(safeSlug)}`;
	const normalizedPathname = cleanText(pathname || '/').replace(/\/{2,}/g, '/');
	let subpath = '';
	if (normalizedPathname.startsWith('/')) {
		const secondSlashIndex = normalizedPathname.indexOf('/', 1);
		if (secondSlashIndex !== -1) {
			subpath = normalizedPathname.slice(secondSlashIndex).replace(/\/+$/, '');
		}
	}
	const rawSearch = typeof search === 'string' ? search.trim() : '';
	const normalizedSearch =
		!rawSearch || rawSearch === '?' ? '' : rawSearch.startsWith('?') ? rawSearch : `?${rawSearch}`;
	return `${canonicalRoot}${subpath}${normalizedSearch}`;
}

export function invalidateMicrositePageCache(groupId) {
	for (const [key, entry] of MICROSITE_PAGE_CACHE) {
		if (entry.groupId === groupId) MICROSITE_PAGE_CACHE.delete(key);
	}
	for (const key of INSTAGRAM_FEED_CACHE.keys()) {
		if (key.startsWith(`${groupId}|`)) INSTAGRAM_FEED_CACHE.delete(key);
	}
}

/**
 * @param {string} value
 */
function formatPostgrestOrValue(value) {
	if (/^[a-zA-Z0-9._-]+$/.test(value)) return value;
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * @param {string} normalizedSlug
 * @param {any} rawSlug
 * @param {any} [supabaseClient]
 */
async function loadGroupByMicrositeSlug(normalizedSlug, rawSlug, supabaseClient = null) {
	const db = supabaseClient ?? pickGroupSiteClient();
	const clauses = [`microsite_slug.eq.${normalizedSlug}`];
	const cleanedRaw = cleanText(rawSlug);
	if (cleanedRaw) {
		clauses.push(`slug.eq.${formatPostgrestOrValue(cleanedRaw)}`);
		const loweredRaw = cleanedRaw.toLowerCase();
		if (loweredRaw !== cleanedRaw) {
			clauses.push(`slug.eq.${formatPostgrestOrValue(loweredRaw)}`);
		}
	}
	const { data, error } = await db.from('groups').select('*').or(clauses.join(',')).limit(2);
	if (error) throw error;
	const rows = (Array.isArray(data) ? data : data ? [data] : []).filter(
		(row) => row && (row.is_published !== false || isFlagshipGroupSlug(row.slug))
	);
	return (
		rows.find((row) => normalizeMicrositeSlug(row?.microsite_slug) === normalizedSlug) ||
		rows[0] ||
		null
	);
}

/**
 * @param {string | Record<string, any>} groupOrId
 * @param {any} [supabaseClient]
 */
async function loadDonationEnabled(groupOrId, supabaseClient = null) {
	const db = supabaseClient ?? pickGroupSiteClient();
	const group = groupOrId && typeof groupOrId === 'object' ? groupOrId : null;
	const groupId = group ? group.id : groupOrId;
	if (isFlagshipGroupSlug(group?.slug)) {
		const { data: mainAccount } = await db
			.from('donation_accounts')
			.select('stripe_account_id,charges_enabled')
			.eq('id', MAIN_ORG_DONATION_ACCOUNT_ID)
			.maybeSingle();
		if (mainAccount?.stripe_account_id && mainAccount?.charges_enabled) {
			return true;
		}
	}
	if (!groupId) return false;
	const { data } = await db
		.from('donation_accounts')
		.select('stripe_account_id,charges_enabled')
		.eq('group_id', groupId)
		.maybeSingle();
	return Boolean(data?.stripe_account_id && data?.charges_enabled);
}

async function loadMembershipSummary(fetchImpl, groupSlug, { useServiceClient = true } = {}) {
	try {
		const serviceSupabase = useServiceClient ? createServiceSupabaseClient() : null;
		if (serviceSupabase) {
			const publicResult = await getPublicMembershipProgram(serviceSupabase, groupSlug);
			if (!publicResult.ok || !publicResult.data) {
				return { program: null, tiers: [], formFields: [] };
			}
			return sanitizeAnonymousMembershipSummary({
				program: publicResult.data.program,
				tiers: publicResult.data.tiers,
				formFields: publicResult.data.form_fields
			});
		}
		const response = await fetchImpl(
			`/api/groups/${encodeURIComponent(groupSlug)}/membership/program?include_inactive=false`
		);
		const payload = await response.json().catch(() => ({}));
		if (!response.ok || !payload?.data) {
			return { program: null, tiers: [], formFields: [] };
		}
		return sanitizeAnonymousMembershipSummary({
			program: payload.data.program ?? null,
			tiers: Array.isArray(payload.data.tiers) ? payload.data.tiers : [],
			formFields: Array.isArray(payload.data.form_fields) ? payload.data.form_fields : []
		});
	} catch {
		return { program: null, tiers: [], formFields: [] };
	}
}

async function loadVolunteerEvents(fetchImpl, groupId, limit = 4) {
	try {
		const now = new Date();
		const horizon = new Date(now);
		horizon.setDate(horizon.getDate() - 7);
		const horizonIso = horizon.toISOString();
		const response = await fetchImpl(
			`/api/v1/volunteer-events?status=eq.published&host_group_id=eq.${groupId}&event_start=gte.${horizonIso}&order=event_start.asc&limit=${limit}&select=id,slug,title,summary,description,event_start,event_end,timezone,location_name,location_address,latitude,longitude,host_group_id,event_type_slug,status,max_volunteers`
		);
		if (!response.ok) return [];
		const payload = await response.json().catch(() => ({}));
		return normalizeVolunteerEvents(Array.isArray(payload?.data) ? payload.data : []);
	} catch {
		return [];
	}
}

async function loadRides(fetchImpl, groupId, limit = 4) {
	try {
		const response = await fetchImpl(
			`/api/rides?${new URLSearchParams({ host_group_id: groupId, scope: 'global' }).toString()}`
		);
		if (!response.ok) return [];
		const payload = await response.json().catch(() => ({}));
		const rows = Array.isArray(payload?.data) ? payload.data : [];
		const normalizedGroupId = cleanText(groupId).toLowerCase();
		return rows
			.filter((ride) => {
				if (!normalizedGroupId) return true;
				const rideGroupId = cleanText(ride?.hostGroupId ?? ride?.group?.id).toLowerCase();
				return !rideGroupId || rideGroupId === normalizedGroupId;
			})
			.slice(0, limit);
	} catch {
		return [];
	}
}

/**
 * @param {any} rides
 * @param {{ group?: any, siteConfig?: any }} [options]
 */
function filterRidesByMicrositeHostScope(rides, { group = null, siteConfig = null } = {}) {
	const rows = Array.isArray(rides) ? rides : [];
	const hostScope = cleanText(siteConfig?.ride_widget_host_scope) || 'group_only';
	const selectedGroupIds = Array.isArray(siteConfig?.ride_widget_group_ids)
		? siteConfig.ride_widget_group_ids
				.map((value) => cleanText(value).toLowerCase())
				.filter(Boolean)
		: [];

	if (hostScope === 'group_only') {
		const targetGroupId = cleanText(group?.id).toLowerCase();
		const targetGroupSlug = cleanText(group?.slug).toLowerCase();
		return rows.filter((ride) => {
			const rideGroupId = cleanText(ride?.hostGroupId ?? ride?.group?.id).toLowerCase();
			const rideGroupSlug = cleanText(ride?.group?.slug).toLowerCase();
			if (targetGroupId && rideGroupId === targetGroupId) return true;
			if (targetGroupSlug && rideGroupSlug === targetGroupSlug) return true;
			return false;
		});
	}

	if (hostScope === 'selected_groups' && selectedGroupIds.length) {
		const selected = new Set(selectedGroupIds);
		return rows.filter((ride) =>
			selected.has(cleanText(ride?.hostGroupId ?? ride?.group?.id).toLowerCase())
		);
	}

	return rows;
}

/** @internal */
export async function loadAllPublishedRides(fetchImpl, optionsOrLimit = {}) {
	const options =
		typeof optionsOrLimit === 'number' ? { limit: optionsOrLimit } : optionsOrLimit || {};
	const { group = null, siteConfig = null, limit = 240 } = options;
	try {
		const hostScope = cleanText(siteConfig?.ride_widget_host_scope) || 'group_only';
		const groupId = cleanText(group?.id);
		const url =
			siteConfig && hostScope === 'group_only' && groupId
				? `/api/rides?${new URLSearchParams({ host_group_id: groupId, scope: 'global' }).toString()}`
				: '/api/rides?scope=global';
		const response = await fetchImpl(url);
		if (!response.ok) return [];
		const payload = await response.json().catch(() => ({}));
		const rows = Array.isArray(payload?.data) ? payload.data : [];
		const scopedRows = siteConfig
			? filterRidesByMicrositeHostScope(rows, { group, siteConfig })
			: rows;
		return Number.isFinite(limit) && limit > 0 ? scopedRows.slice(0, limit) : scopedRows;
	} catch {
		return [];
	}
}

/** @internal */
export function buildMicrositeRideWidgetRides({
	allRides,
	group,
	siteConfig,
	hasRideCalendarBlock = false,
	limit = 240
}) {
	if (!siteConfig?.ride_widget_enabled && !hasRideCalendarBlock) return [];
	const hostScope = cleanText(siteConfig?.ride_widget_host_scope) || 'group_only';
	const widgetConfig = siteConfig?.ride_widget_config || {};
	const scopedRides = filterRidesByMicrositeHostScope(allRides, { group, siteConfig });

	if (hostScope === 'group_only') {
		const filtered = filterRidesForWidget(scopedRides, {
			...widgetConfig,
			organizationSlug: cleanText(group?.slug).toLowerCase()
		});
		return Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered;
	}

	const filtered = filterRidesForWidget(scopedRides, widgetConfig);
	return Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered;
}

async function fetchApiList(fetchImpl, resource, params = {}) {
	try {
		const qs = new URLSearchParams();
		for (const [key, value] of Object.entries(params || {})) {
			if (value === null || value === undefined || value === '') continue;
			qs.set(key, String(value));
		}
		const response = await fetchImpl(`/api/v1/${resource}${qs.toString() ? `?${qs}` : ''}`);
		if (!response.ok) return [];
		const payload = await response.json().catch(() => ({}));
		const rows = payload?.data ?? payload;
		return Array.isArray(rows) ? rows : [];
	} catch {
		return [];
	}
}

async function loadGroupTaxonomy(fetchImpl, groupId) {
	const [
		audiences,
		disciplines,
		skills,
		selectedAudienceRows,
		selectedDisciplineRows,
		selectedSkillRows
	] = await Promise.all([
		fetchApiList(fetchImpl, 'audience-focuses', {
			select: 'id,name',
			order: 'name.asc'
		}),
		fetchApiList(fetchImpl, 'riding-disciplines', {
			select: 'id,name',
			order: 'name.asc'
		}),
		fetchApiList(fetchImpl, 'skill-levels', {
			select: 'id,name',
			order: 'name.asc'
		}),
		fetchApiList(fetchImpl, 'group-x-audience-focuses', {
			select: 'audience_focus_id',
			group_id: `eq.${groupId}`
		}),
		fetchApiList(fetchImpl, 'group-x-riding-disciplines', {
			select: 'riding_discipline_id',
			group_id: `eq.${groupId}`
		}),
		fetchApiList(fetchImpl, 'group-x-skill-levels', {
			select: 'skill_level_id',
			group_id: `eq.${groupId}`
		})
	]);

	const audienceMap = new Map(audiences.map((row) => [row.id, row.name]));
	const disciplineMap = new Map(disciplines.map((row) => [row.id, row.name]));
	const skillMap = new Map(skills.map((row) => [row.id, row.name]));

	return {
		audiences: selectedAudienceRows
			.map((row) => audienceMap.get(row?.audience_focus_id))
			.filter(Boolean)
			.slice(0, 6),
		disciplines: selectedDisciplineRows
			.map((row) => disciplineMap.get(row?.riding_discipline_id))
			.filter(Boolean)
			.slice(0, 6),
		skills: selectedSkillRows
			.map((row) => skillMap.get(row?.skill_level_id))
			.filter(Boolean)
			.slice(0, 6)
	};
}

/**
 * @param {string} groupId
 * @param {any} [supabaseClient]
 */
async function loadOwnerCount(groupId, supabaseClient = null) {
	const db = supabaseClient ?? pickGroupSiteClient();
	const { count } = await db
		.from('group_members')
		.select('user_id', { count: 'exact', head: true })
		.eq('group_id', groupId)
		.eq('role', 'owner');
	return Number(count || 0);
}

function summarizeStats({ group, rides, volunteerEvents }) {
	const location = [cleanText(group?.city), cleanText(group?.state_region)]
		.filter(Boolean)
		.join(', ');
	return [
		{ label: 'Based', value: location || 'Local community' },
		{
			label: 'Rhythm',
			value:
				cleanText(group?.activity_frequency) ||
				(rides.length ? `${rides.length} upcoming rides` : 'Active community')
		},
		{
			label: 'Volunteer',
			value: volunteerEvents.length
				? `${volunteerEvents.length} upcoming opportunities`
				: 'Watch this space'
		}
	];
}

function buildActionButtons(group, primaryCta, { basePath = '', capabilities }) {
	const actions = [];
	if (primaryCta?.href) {
		actions.push({
			label: primaryCta.label || 'Connect',
			href: toAbsoluteHref(primaryCta.href),
			external: /^https?:\/\//i.test(primaryCta.href)
		});
	}
	if (capabilities?.hasMembership) {
		actions.push({
			label: cleanText(capabilities.membershipCtaLabel) || 'Follow',
			href: buildMicrositeChildHref(basePath, '/join'),
			external: false
		});
	}
	if (!actions.length && capabilities?.externalWebsiteUrl) {
		actions.push({
			label: 'Website',
			href: capabilities.externalWebsiteUrl,
			external: true
		});
	}
	return actions.slice(0, 3);
}

/**
 * @param {any[]} [assetBuckets]
 * @param {string} [basePath]
 * @param {{ capabilities?: any; site?: Record<string, any> | null }} [options]
 */
function internalizeTbagAssetBuckets(
	assetBuckets = [],
	basePath = '',
	{ capabilities = null, site = null } = {}
) {
	return scopeGroupAssetBuckets(assetBuckets, {
		basePath,
		internalizeTbag: true,
		capabilities,
		site
	});
}

/**
 * @param {any} groupId
 * @param {{
 *   page?: number | string,
 *   pageSize?: number | string,
 *   search?: string,
 *   openSlug?: string,
 *   clampPage?: boolean,
 *   basePath?: string,
 *   supabaseClient?: any
 * }} [options]
 */
export async function loadMicrositeNewsArchive(
	groupId,
	{
		page = 1,
		pageSize = 24,
		search = '',
		openSlug = '',
		clampPage = false,
		basePath = '',
		supabaseClient = null
	} = {}
) {
	const db = supabaseClient ?? pickGroupSiteClient();
	return loadGroupNewsArchive(db, groupId, {
		isPublic: false,
		clampPage,
		includeRawBody: true,
		page,
		pageSize,
		search,
		openSlug,
		basePath
	});
}

/**
 * @param {Record<string, any>} args
 */
export async function loadGroupMicrosite(args) {
	const isHostMounted = Boolean(args?.isHostMounted);
	const rawSiteSlug = String(args?.siteSlug ?? '');
	const normalizedSiteSlug = normalizeMicrositeSlug(rawSiteSlug);
	const canUseCache =
		Boolean(normalizedSiteSlug) && (isHostMounted || rawSiteSlug === normalizedSiteSlug);
	if (!canUseCache) {
		return loadGroupMicrositeUncached(args);
	}

	const key = micrositePageCacheKey(args);
	const now = Date.now();
	const cached = MICROSITE_PAGE_CACHE.get(key);
	if (cached && cached.expiresAt > now) return cached.promise;
	if (cached) MICROSITE_PAGE_CACHE.delete(key);
	// Entries are in insertion (and so expiry) order: drop from the front until there is room.
	for (const [oldKey, oldEntry] of MICROSITE_PAGE_CACHE) {
		const hasRoom = MICROSITE_PAGE_CACHE.size < MICROSITE_PAGE_CACHE_MAX_ENTRIES;
		if (hasRoom && oldEntry.expiresAt > now) break;
		MICROSITE_PAGE_CACHE.delete(oldKey);
	}

	/** @type {{ groupId: string | null, expiresAt: number, promise: Promise<any> | null }} */
	const entry = {
		groupId: null,
		expiresAt: now + MICROSITE_PAGE_CACHE_TTL_MS,
		promise: null
	};
	entry.promise = loadGroupMicrositeUncached(args)
		.then((site) => {
			entry.groupId = site?.group?.id || null;
			if ((!site || site.redirectMicrositeSlug) && MICROSITE_PAGE_CACHE.get(key) === entry) {
				MICROSITE_PAGE_CACHE.delete(key);
			}
			return site;
		})
		.catch((loadError) => {
			if (MICROSITE_PAGE_CACHE.get(key) === entry) MICROSITE_PAGE_CACHE.delete(key);
			throw loadError;
		});
	MICROSITE_PAGE_CACHE.set(key, entry);
	return entry.promise;
}

/**
 * @param {Record<string, any>} args
 */
async function loadGroupMicrositeUncached({
	siteSlug,
	fetch: fetchImpl,
	url,
	publicPathname,
	isHostMounted = false,
	supabaseClient = null
}) {
	const normalizedSiteSlug = normalizeMicrositeSlug(siteSlug);
	if (!normalizedSiteSlug) return null;

	const db = supabaseClient ?? pickGroupSiteClient();
	const rawGroup = await loadGroupByMicrositeSlug(normalizedSiteSlug, siteSlug, db);
	if (!rawGroup) return null;
	const group = sanitizeGroupMediaFields(rawGroup);

	const micrositeSlug = normalizeMicrositeSlug(group.microsite_slug || group.slug);
	if (!micrositeSlug) return null;

	const previewPath = `/${encodeURIComponent(micrositeSlug)}`;
	const parsedUrl = url instanceof URL ? url : new URL(String(url || 'https://3fp.org'));
	const pathname = cleanText(publicPathname || parsedUrl.pathname) || '/';
	const rawSiteSlug = String(siteSlug ?? '');
	if (
		!isHostMounted &&
		(rawSiteSlug !== micrositeSlug ||
			!(pathname === '/' || pathname === previewPath || pathname.startsWith(`${previewPath}/`)))
	) {
		return {
			redirectMicrositeSlug: micrositeSlug
		};
	}

	const storedConfig = await getGroupSiteConfig(group.id, { group, supabaseClient: db });
	const siteConfig = mergeGroupSiteConfig(buildDefaultGroupSiteConfig(group), storedConfig);
	const basePath = isHostMounted ? '' : previewPath;
	const siteUrl = `${parsedUrl.origin}${basePath}`;
	const routePath =
		pathname === previewPath || pathname.startsWith(`${previewPath}/`)
			? pathname.slice(previewPath.length) || '/'
			: pathname || '/';
	const routeSegment = routePath.split('/').filter(Boolean)[0]?.toLowerCase() || '';
	const currentPage = routeSegment
		? siteConfig.site_pages.find((page) => page.slug === routeSegment)
		: siteConfig.site_pages.find((page) => page.is_home) || siteConfig.site_pages[0];
	const isTbagSite = siteConfig.site_variant === 'tbag';
	const currentBlockTypes = new Set(
		(currentPage?.blocks || []).map((block) => block.type).filter(Boolean)
	);
	const visibleNavigationIds = new Set(
		(siteConfig.site_pages[0]?.navigation?.items || [])
			.filter((item) => item?.placement !== 'hidden')
			.map((item) => item?.id)
			.filter(Boolean)
	);
	const allBlockTypes = new Set(
		(siteConfig.site_pages || [])
			.flatMap((page) => (page?.blocks || []).map((block) => block?.type))
			.filter(Boolean)
	);
	const needsAssets =
		routeSegment === 'gallery' ||
		routeSegment === 'assets' ||
		currentBlockTypes.has('gallery') ||
		visibleNavigationIds.has('special:resources') ||
		visibleNavigationIds.has('special:gallery');
	const isUpdatesRoute = routeSegment === 'updates';
	const needsNews =
		!isUpdatesRoute &&
		(currentBlockTypes.has('events') ||
			currentBlockTypes.has('updates') ||
			(siteConfig.sections?.news !== false && visibleNavigationIds.has('special:updates')));
	const needsRides = currentBlockTypes.has('events') || currentBlockTypes.has('ride_calendar');
	const needsVolunteer = currentBlockTypes.has('events') || currentBlockTypes.has('volunteer');
	const needsAllRides = Boolean(
		siteConfig.ride_widget_enabled || currentBlockTypes.has('ride_calendar')
	);
	const needsMembership =
		routeSegment === 'join' ||
		siteConfig.sections?.join !== false ||
		allBlockTypes.has('membership');
	const needsDonation = true;
	const needsTaxonomy = !isTbagSite && currentBlockTypes.has('story');
	const needsTrust = true;
	const needsInstagram = currentBlockTypes.has('gallery') && !currentPage?.is_home;
	const palette =
		siteConfig.theme_mode === 'repo'
			? null
			: await deriveGroupSitePalette(group, siteConfig, {
					waitMs: EXTERNAL_RENDER_WAIT_MS
				}).catch(() => null);

	const themeStyle =
		siteConfig.theme_mode === 'repo'
			? ''
			: buildMicrositeThemeStyle({
					palette: palette || undefined,
					fontPairing: siteConfig.font_pairing
				});

	const [
		rawAssetBuckets,
		newsPosts,
		rides,
		allRides,
		volunteerEvents,
		membership,
		donationEnabled,
		taxonomy,
		ownerCount,
		instagramFeed
	] = await Promise.all([
		needsAssets
			? listGroupAssetBuckets(supabaseClient ?? getGroupAssetsReadClient(), group.id).catch(
					() => []
				)
			: Promise.resolve([]),
		needsNews
			? listPublishedGroupNewsSummaries(db, group.id, {
					page: 1,
					pageSize: 3
				})
					.then((archive) => archive.posts)
					.catch(() => [])
			: Promise.resolve([]),
		needsRides ? loadRides(fetchImpl, group.id, 4) : Promise.resolve([]),
		needsAllRides
			? loadAllPublishedRides(fetchImpl, { group, siteConfig, limit: 240 })
			: Promise.resolve([]),
		needsVolunteer ? loadVolunteerEvents(fetchImpl, group.id, 4) : Promise.resolve([]),
		needsMembership
			? loadMembershipSummary(fetchImpl, group.slug, { useServiceClient: !supabaseClient })
			: Promise.resolve(EMPTY_MEMBERSHIP),
		needsDonation ? loadDonationEnabled(group, db).catch(() => false) : Promise.resolve(false),
		needsTaxonomy
			? loadGroupTaxonomy(fetchImpl, group.id)
			: Promise.resolve({ audiences: [], disciplines: [], skills: [] }),
		needsTrust ? loadOwnerCount(group.id, db).catch(() => 0) : Promise.resolve(0),
		needsInstagram ? loadRenderInstagramFeed(db, group) : Promise.resolve(EMPTY_INSTAGRAM_FEED)
	]);
	const widgetRides = buildMicrositeRideWidgetRides({
		allRides,
		group,
		siteConfig,
		hasRideCalendarBlock:
			currentBlockTypes.has('ride_calendar') || allBlockTypes.has('ride_calendar')
	});

	const isThreeFeetPleaseSite = isThreeFeetPleaseGroup(group);
	const rawContactLinks = buildContactLinks(group).filter(
		(link) =>
			!(isTbagSite && link?.key === 'website') &&
			!(isThreeFeetPleaseSite && link?.key === 'website' && isThreeFeetPleaseLegacyUrl(link?.href))
	);
	const rawPrimaryCta = selectPrimaryCta(group, rawContactLinks, { basePath });
	const contactLinks = rawContactLinks.map(serializeContactLink).filter(Boolean);
	const serializedPrimaryCta = serializePrimaryCta(rawPrimaryCta);
	const trust = {
		isClaimed: ownerCount > 0,
		ownerCount,
		lastUpdatedAt: group?.updated_at || null
	};
	const capabilities = deriveMicrositeCapabilities({
		group,
		siteConfig,
		contactLinks,
		trust,
		rides,
		widgetRides,
		volunteerEvents,
		newsPosts,
		membershipProgram: membership.program,
		membershipTiers: membership.tiers,
		donationEnabled,
		isHostMounted: Boolean(isHostMounted)
	});
	const assetScopeSite = { group, siteConfig, contactLinks, basePath, capabilities };
	const assetBuckets = isTbagSite
		? internalizeTbagAssetBuckets(rawAssetBuckets, basePath, {
				capabilities,
				site: assetScopeSite
			})
		: scopeGroupAssetBuckets(rawAssetBuckets, {
				basePath,
				capabilities,
				site: assetScopeSite
			});
	const photoBucket = assetBuckets.find((bucket) => bucket.slug === 'photos') || null;
	const mappedPrimaryCta =
		isTbagSite && serializedPrimaryCta
			? { ...serializedPrimaryCta, href: mapTbagLegacyUrl(serializedPrimaryCta.href) }
			: serializedPrimaryCta;
	const resolvedPrimaryHref = mappedPrimaryCta?.href
		? resolveMicrositeActionHref(
				{ button_url: mappedPrimaryCta.href },
				{
					site: { group, siteConfig, contactLinks, basePath, capabilities },
					capabilities,
					currentPage,
					currentPathname: pathname || '/',
					basePath,
					origin: new URL(url).origin
				}
			)
		: '';
	const primaryCta = mappedPrimaryCta
		? resolvedPrimaryHref
			? { ...mappedPrimaryCta, href: resolvedPrimaryHref }
			: null
		: null;
	const actions = buildActionButtons(group, primaryCta, {
		basePath,
		capabilities
	});
	const stats = summarizeStats({
		group,
		rides,
		volunteerEvents
	});
	const now = Date.now();
	const weekSpotlight = {
		ride: rides?.[0] || null,
		volunteer: volunteerEvents?.[0] || null,
		news: newsPosts?.[0] || null
	};
	const announcementExpiry = cleanText(siteConfig.announcement_expires_at);
	const announcementIsActive =
		!announcementExpiry || Number.isNaN(new Date(announcementExpiry).getTime())
			? Boolean(cleanText(siteConfig.microsite_notice))
			: new Date(announcementExpiry).getTime() >= now &&
				Boolean(cleanText(siteConfig.microsite_notice));

	return {
		group,
		micrositeSlug,
		isHostMounted: Boolean(isHostMounted),
		siteConfig,
		capabilities,
		theme: {
			dataTheme: siteConfig.theme_mode === 'repo' ? siteConfig.theme_name || '3fp' : '3fp',
			style: themeStyle,
			palette
		},
		siteUrl,
		previewPath,
		basePath,
		contactLinks,
		primaryCta,
		actions,
		stats,
		taxonomy,
		weekSpotlight,
		trust,
		announcementIsActive,
		storyParagraphs: buildGroupStoryParagraphs(group, siteConfig),
		assetBuckets,
		photoBucket,
		connectedInstagram: instagramFeed?.connectedInstagram || null,
		instagramPosts: instagramFeed?.instagramPosts || [],
		instagramPostsSource: instagramFeed?.instagramPostsSource || 'none',
		newsPosts,
		rides,
		widgetRides,
		volunteerEvents,
		membershipProgram: membership.program,
		membershipTiers: membership.tiers,
		membershipFormFields: membership.formFields,
		donationEnabled,
		donationUrl: donationEnabled
			? isFlagshipGroupSlug(group.slug)
				? '/donate'
				: `/donate?group=${encodeURIComponent(group.slug)}`
			: ''
	};
}
