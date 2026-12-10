import { LEARN_ALT_TEXT_MAX_LENGTH, sanitizeAltText } from '#lib/learn/altText.js';
import { safeHttpUrl } from '#lib/security/urls.js';

export const RESERVED_GROUP_SOCIAL_LINK_KEYS = new Set(['cover_photo_alt', 'instagram_posts']);

/**
 * Canonical social channel registry shared across writers, renderers, normalizers, and editors.
 * @type {ReadonlyArray<Readonly<{ key: string; id: string; label: string; inputLabel: string; placeholder: string; urlPlaceholder: string }>>}
 */
export const GROUP_SOCIAL_CHANNELS = Object.freeze([
	Object.freeze({
		key: 'instagram',
		id: 'social_instagram',
		label: 'Instagram',
		inputLabel: 'Instagram',
		placeholder: 'username or full URL',
		urlPlaceholder: 'https://instagram.com/yourgroup'
	}),
	Object.freeze({
		key: 'facebook',
		id: 'social_facebook',
		label: 'Facebook',
		inputLabel: 'Facebook',
		placeholder: 'page/username or full URL',
		urlPlaceholder: 'https://facebook.com/yourgroup'
	}),
	Object.freeze({
		key: 'x',
		id: 'social_x',
		label: 'X',
		inputLabel: 'X (Twitter)',
		placeholder: 'handle or full URL',
		urlPlaceholder: 'https://x.com/yourgroup'
	}),
	Object.freeze({
		key: 'threads',
		id: 'social_threads',
		label: 'Threads',
		inputLabel: 'Threads',
		placeholder: '@handle or full URL',
		urlPlaceholder: 'https://threads.net/@yourgroup'
	}),
	Object.freeze({
		key: 'youtube',
		id: 'social_youtube',
		label: 'YouTube',
		inputLabel: 'YouTube',
		placeholder: '@channel or full URL',
		urlPlaceholder: 'https://youtube.com/@yourgroup'
	}),
	Object.freeze({
		key: 'mastodon',
		id: 'social_mastodon',
		label: 'Mastodon',
		inputLabel: 'Mastodon',
		placeholder: '@user@instance or full URL',
		urlPlaceholder: 'https://mastodon.social/@yourgroup'
	}),
	Object.freeze({
		key: 'tiktok',
		id: 'social_tiktok',
		label: 'TikTok',
		inputLabel: 'TikTok',
		placeholder: '@handle or full URL',
		urlPlaceholder: 'https://tiktok.com/@yourgroup'
	}),
	Object.freeze({
		key: 'strava',
		id: 'social_strava',
		label: 'Strava',
		inputLabel: 'Strava',
		placeholder: 'club name/ID or full URL',
		urlPlaceholder: 'https://strava.com/clubs/yourgroup'
	}),
	Object.freeze({
		key: 'bluesky',
		id: 'social_bluesky',
		label: 'Bluesky',
		inputLabel: 'Bluesky',
		placeholder: 'handle or full URL',
		urlPlaceholder: 'https://bsky.app/profile/yourgroup'
	}),
	Object.freeze({
		key: 'discord',
		id: 'social_discord',
		label: 'Discord',
		inputLabel: 'Discord',
		placeholder: 'invite code or full URL',
		urlPlaceholder: 'https://discord.gg/yourgroup'
	}),
	Object.freeze({
		key: 'linkedin',
		id: 'social_linkedin',
		label: 'LinkedIn',
		inputLabel: 'LinkedIn',
		placeholder: 'company/school or full URL',
		urlPlaceholder: 'https://linkedin.com/company/yourgroup'
	}),
	Object.freeze({
		key: 'meetup',
		id: 'social_meetup',
		label: 'Meetup',
		inputLabel: 'Meetup',
		placeholder: 'https://www.meetup.com/yourgroup',
		urlPlaceholder: 'https://www.meetup.com/yourgroup'
	}),
	Object.freeze({
		key: 'other',
		id: 'social_other',
		label: 'Other Link',
		inputLabel: 'Other Link',
		placeholder: 'https://groups.google.com/... or community URL',
		urlPlaceholder: 'https://example.org'
	})
]);

export const GROUP_SOCIAL_LINK_KEYS = Object.freeze(
	GROUP_SOCIAL_CHANNELS.map((channel) => channel.key)
);

export const GROUP_SOCIAL_LINK_KEY_SET = new Set(GROUP_SOCIAL_LINK_KEYS);

/** @type {Readonly<Record<string, string>>} */
export const GROUP_SOCIAL_LABELS = Object.freeze(
	Object.fromEntries(GROUP_SOCIAL_CHANNELS.map((channel) => [channel.key, channel.label]))
);

/**
 * @param {unknown} key
 * @param {string} [fallback]
 * @returns {string}
 */
export function getGroupSocialLabel(key, fallback = '') {
	const normalized = String(key ?? '')
		.trim()
		.toLowerCase();
	if (normalized && GROUP_SOCIAL_LABELS[normalized]) {
		return GROUP_SOCIAL_LABELS[normalized];
	}
	return fallback;
}

/**
 * @param {unknown} key
 * @returns {boolean}
 */
export function isReservedGroupSocialLinkKey(key) {
	return RESERVED_GROUP_SOCIAL_LINK_KEYS.has(
		String(key ?? '')
			.trim()
			.toLowerCase()
	);
}

/**
 * Sanitize group cover alt text to at most 150 characters.
 * @param {unknown} value
 * @param {{ imageUrl?: string }} [options]
 * @returns {string}
 */
export function sanitizeGroupCoverAlt(value, { imageUrl = '' } = {}) {
	return sanitizeAltText(value, {
		maxLength: LEARN_ALT_TEXT_MAX_LENGTH,
		imageUrl
	});
}

/**
 * Resolve custom cover alt text from group.social_links.cover_photo_alt with fallback to "{name} cover".
 * @param {Record<string, any> | null | undefined} group
 * @param {string} [fallbackName]
 * @returns {string}
 */
export function resolveGroupCoverAlt(group, fallbackName = '') {
	const rawAlt =
		group?.social_links && typeof group.social_links === 'object'
			? group.social_links.cover_photo_alt
			: '';
	const customAlt = sanitizeGroupCoverAlt(rawAlt, {
		imageUrl: String(group?.cover_photo_url || '')
	});
	if (customAlt) return customAlt;
	const baseName = String(fallbackName || group?.name || 'Cycling Group').trim() || 'Cycling Group';
	return `${baseName} cover`;
}

/**
 * Apply or clear cover_photo_alt inside a social_links object.
 * @param {Record<string, any> | null | undefined} socialLinks
 * @param {{ coverAlt?: unknown, hasCover?: boolean, imageUrl?: string }} [options]
 * @returns {Record<string, any>}
 */
export function applyGroupCoverAltToSocialLinks(
	socialLinks,
	{ coverAlt = '', hasCover = true, imageUrl = '' } = {}
) {
	const next =
		socialLinks && typeof socialLinks === 'object' && !Array.isArray(socialLinks)
			? { ...socialLinks }
			: {};
	delete next.cover_photo_alt;
	if (!hasCover) return next;
	const sanitized = sanitizeGroupCoverAlt(coverAlt, { imageUrl });
	if (sanitized) {
		next.cover_photo_alt = sanitized;
	}
	return next;
}

function parseInstagramPostUrls(raw) {
	const lines = String(raw || '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const posts = [];
	const seen = new Set();

	for (const line of lines) {
		let parsed;
		try {
			parsed = new URL(line);
		} catch {
			continue;
		}

		if (!/(^|\.)instagram\.com$/i.test(parsed.hostname)) continue;
		const [kind, shortcode] = parsed.pathname.split('/').filter(Boolean);
		if (!['p', 'reel', 'tv'].includes(kind) || !shortcode) continue;

		const canonical = `https://www.instagram.com/${kind}/${shortcode}/`;
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		posts.push(canonical);
	}

	return posts.slice(0, 3);
}

function buildUrl(value, prefix) {
	if (!value) return null;
	if (/^https?:\/\//i.test(value)) return value;
	return `${prefix}${value.replace(/^@/, '')}`;
}

/**
 * Validate and normalize an HTTP/HTTPS URL for generic social/community channels (meetup, other).
 * Rejects non-HTTP(S) schemes (e.g. javascript:, data:) and bare tokens without a domain.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeSafeExternalSocialUrl(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return null;
	const safe = safeHttpUrl(raw);
	if (!safe) return null;
	try {
		const parsed = new URL(safe);
		if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
		return safe;
	} catch {
		return null;
	}
}

/**
 * Normalize group social link inputs into a clean object of valid URLs and optional instagram_posts.
 * @param {Record<string, any>} [values]
 * @returns {Record<string, any>}
 */
export function normalizeGroupSocialLinks(values = {}) {
	const get = (field) => String(values[field] ?? '').trim();
	const mastodon = get('mastodon');
	const youtube = get('youtube');
	const strava = get('strava');
	const bluesky = get('bluesky');
	const discord = get('discord');
	const linkedin = get('linkedin');
	const instagramPosts = parseInstagramPostUrls(values.instagram_posts);

	const links = {
		instagram: buildUrl(get('instagram'), 'https://www.instagram.com/'),
		facebook: buildUrl(get('facebook'), 'https://www.facebook.com/'),
		x: buildUrl(get('x'), 'https://x.com/'),
		threads: buildUrl(get('threads'), 'https://www.threads.net/@'),
		mastodon: (() => {
			if (!mastodon) return null;
			if (/^https?:\/\//i.test(mastodon)) return mastodon;
			const account = mastodon.replace(/^@/, '');
			if (account.includes('@')) {
				const [user, host] = account.split('@');
				if (user && host) return `https://${host}/@${user}`;
			}
			return `https://mastodon.social/@${account}`;
		})(),
		youtube: (() => {
			if (!youtube) return null;
			if (/^https?:\/\//i.test(youtube)) return youtube;
			const handle = youtube.startsWith('@') ? youtube : `@${youtube}`;
			return `https://www.youtube.com/${handle}`;
		})(),
		tiktok: buildUrl(get('tiktok'), 'https://www.tiktok.com/@'),
		strava: !strava
			? null
			: /^https?:\/\//i.test(strava)
				? strava
				: `https://www.strava.com/clubs/${strava}`,
		bluesky: !bluesky
			? null
			: /^https?:\/\//i.test(bluesky)
				? bluesky
				: `https://bsky.app/profile/${bluesky.replace(/^@/, '')}`,
		discord: !discord
			? null
			: /^https?:\/\//i.test(discord)
				? discord
				: `https://discord.gg/${discord.replace(/^@/, '')}`,
		linkedin: !linkedin
			? null
			: /^https?:\/\//i.test(linkedin)
				? linkedin
				: `https://www.linkedin.com/company/${linkedin}`,
		meetup: normalizeSafeExternalSocialUrl(get('meetup')),
		other: normalizeSafeExternalSocialUrl(get('other')),
		instagram_posts: instagramPosts.length ? instagramPosts : null
	};

	return Object.fromEntries(Object.entries(links).filter(([, value]) => Boolean(value)));
}

/**
 * Collect social link values from a getter callback using the shared social channel registry.
 * @param {(field: string) => unknown} getValue
 * @returns {Record<string, any>}
 */
export function collectGroupSocialLinkInputs(getValue) {
	const values = Object.fromEntries(
		GROUP_SOCIAL_LINK_KEYS.map((field) => [field, getValue(field)])
	);
	values.instagram_posts = getValue('instagram_posts');
	return normalizeGroupSocialLinks(values);
}

/**
 * Merge newly collected social links with preserved non-reserved existing keys that are not
 * explicitly managed by the current submission.
 * @param {Record<string, any> | null | undefined} existingSocialLinks
 * @param {Record<string, any> | null | undefined} incomingSocialLinks
 * @param {{ managedKeys?: Iterable<string> }} [options]
 * @returns {Record<string, any>}
 */
export function mergePreservedGroupSocialLinks(
	existingSocialLinks,
	incomingSocialLinks,
	{ managedKeys = GROUP_SOCIAL_LINK_KEYS } = {}
) {
	const managed = new Set(managedKeys);
	const merged =
		incomingSocialLinks &&
		typeof incomingSocialLinks === 'object' &&
		!Array.isArray(incomingSocialLinks)
			? { ...incomingSocialLinks }
			: {};
	if (
		!existingSocialLinks ||
		typeof existingSocialLinks !== 'object' ||
		Array.isArray(existingSocialLinks)
	) {
		return merged;
	}

	for (const [key, value] of Object.entries(existingSocialLinks)) {
		if (isReservedGroupSocialLinkKey(key)) continue;
		if (managed.has(key)) continue;
		if (value === null || value === undefined || value === '') continue;
		if (!(key in merged)) {
			merged[key] = value;
		}
	}

	return merged;
}
