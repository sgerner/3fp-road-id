import IconGlobe from '@lucide/svelte/icons/globe';
import IconMail from '@lucide/svelte/icons/mail';
import IconPhone from '@lucide/svelte/icons/phone';
import BrandFacebook from '#lib/icons/BrandFacebook.svelte';
import BrandInstagram from '#lib/icons/BrandInstagram.svelte';
import BrandX from '#lib/icons/BrandX.svelte';
import BrandYoutube from '#lib/icons/BrandYoutube.svelte';
import IconLink from '@lucide/svelte/icons/link';
import BrandThreads from '#lib/icons/BrandThreads.svelte';
import BrandTikTok from '#lib/icons/BrandTikTok.svelte';
import BrandBluesky from '#lib/icons/BrandBluesky.svelte';
import BrandDiscord from '#lib/icons/BrandDiscord.svelte';
import BrandMastodon from '#lib/icons/BrandMastodon.svelte';
import BrandStrava from '#lib/icons/BrandStrava.svelte';
import {
	isReservedGroupSocialLinkKey,
	resolveGroupCoverAlt,
	sanitizeGroupCoverAlt
} from '#lib/groups/socialLinks.js';
import { scopeMicrositeHref } from '#lib/microsites/capabilities.js';
import { normalizeMicrositeSlug } from '#lib/microsites/host.js';
import { safeNavigationUrl } from '#lib/security/urls.js';

export { isReservedGroupSocialLinkKey, resolveGroupCoverAlt, sanitizeGroupCoverAlt };

/** @internal */
export function extractSocialLinks(group) {
	if (group?.social_links && typeof group.social_links === 'object') {
		try {
			const obj = group.social_links;
			const allowedKeys = new Set([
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
			return Object.entries(obj)
				.filter(
					([key, value]) =>
						!isReservedGroupSocialLinkKey(key) &&
						allowedKeys.has(key) &&
						typeof value === 'string' &&
						Boolean(value)
				)
				.map(([key, value]) => ({ key, href: safeNavigationUrl(value) }))
				.filter((link) => link.href);
		} catch (err) {
			console.warn('Failed to parse group social links', err);
		}
	}
	return [];
}

const CONTACT_LABELS = {
	website: 'Website',
	email: 'Email',
	phone: 'Phone',
	instagram: 'Instagram',
	facebook: 'Facebook',
	x: 'X',
	youtube: 'YouTube',
	linkedin: 'LinkedIn',
	threads: 'Threads',
	mastodon: 'Mastodon',
	tiktok: 'TikTok',
	strava: 'Strava',
	bluesky: 'Bluesky',
	discord: 'Discord'
};

/** @internal */
export function buildContactAriaLabel(groupName, key, fallback = 'Contact link') {
	const channelLabel = CONTACT_LABELS[key] || fallback;
	const cleanGroupName = typeof groupName === 'string' ? groupName.trim() : '';
	return cleanGroupName ? `${cleanGroupName} ${channelLabel}` : channelLabel;
}

export function buildContactLinks(group) {
	const g = group || {};
	const groupName = typeof g.name === 'string' ? g.name.trim() : '';
	const websiteHref = safeNavigationUrl(g.website_url);
	const website = websiteHref
		? [
				{
					key: 'website',
					href: websiteHref,
					ariaLabel: buildContactAriaLabel(groupName, 'website')
				}
			]
		: [];
	const socials = extractSocialLinks(g);

	const socialIcons = {
		instagram: BrandInstagram,
		facebook: BrandFacebook,
		x: BrandX,
		youtube: BrandYoutube,
		linkedin: IconLink,
		threads: BrandThreads,
		mastodon: BrandMastodon,
		tiktok: BrandTikTok,
		strava: BrandStrava,
		bluesky: BrandBluesky,
		discord: BrandDiscord
	};

	const socialLinks = socials.map((social) => ({
		...social,
		icon: socialIcons[social.key] || IconLink,
		ariaLabel: buildContactAriaLabel(groupName, social.key, social.key)
	}));

	const tail = [];
	if (g.public_contact_email) {
		const href = safeNavigationUrl(`mailto:${g.public_contact_email}`);
		if (href) {
			tail.push({
				key: 'email',
				href,
				icon: IconMail,
				label: g.public_contact_email,
				ariaLabel: buildContactAriaLabel(groupName, 'email'),
				showText: true
			});
		}
	}
	if (g.public_phone_number) {
		const href = safeNavigationUrl(`tel:${g.public_phone_number}`);
		if (href) {
			tail.push({
				key: 'phone',
				href,
				icon: IconPhone,
				label: g.public_phone_number,
				ariaLabel: buildContactAriaLabel(groupName, 'phone'),
				showText: true
			});
		}
	}

	return [...website, ...socialLinks, ...tail];
}

/**
 * Strip URI schemes, www. host prefix, and trailing slash for readable contact display.
 * @param {string | null | undefined} [href]
 */
export function formatContactValue(href = '') {
	return String(href ?? '')
		.replace(/^mailto:/i, '')
		.replace(/^tel:/i, '')
		.replace(/^https?:\/\/(www\.)?/i, '')
		.replace(/\/$/, '');
}

/**
 * @param {Record<string, any> | null | undefined} group
 * @param {any[]} [contactLinks]
 * @param {{ basePath?: string }} [options]
 */
export function selectPrimaryCta(group, contactLinks = [], options = {}) {
	const g = group || {};
	const links = (Array.isArray(contactLinks) ? contactLinks : []).filter(
		(link) => link && !isReservedGroupSocialLinkKey(link.key) && Boolean(link.href)
	);
	const kind = g.preferred_cta_kind || 'auto';

	const lookup = (key) => links.find((link) => link.key === key);

	if (kind === 'custom') {
		const label = (g.preferred_cta_label || '').slice(0, 10);
		const rawHref = safeNavigationUrl(g.preferred_cta_url);
		const micrositeSlug = normalizeMicrositeSlug(g.microsite_slug);
		const resolvedBasePath =
			typeof options?.basePath === 'string'
				? options.basePath
				: micrositeSlug
					? `/${micrositeSlug}`
					: '';
		const href = rawHref ? scopeMicrositeHref(rawHref, resolvedBasePath) : '';
		if (label && href) return { key: 'custom', href, label };
	}

	const order =
		kind === 'auto'
			? [
					'website',
					'email',
					'phone',
					'facebook',
					'instagram',
					'strava',
					'x',
					'tiktok',
					'mastodon',
					'discord'
				]
			: [kind];

	for (const key of order) {
		const match = lookup(key);
		if (!match) continue;
		const label =
			key === 'website'
				? 'Website'
				: key === 'email'
					? 'Email'
					: key === 'phone'
						? 'Call'
						: key === 'facebook'
							? 'Facebook'
							: key === 'instagram'
								? 'Instagram'
								: key === 'strava'
									? 'Strava'
									: key === 'x'
										? 'X'
										: key === 'tiktok'
											? 'TikTok'
											: key === 'mastodon'
												? 'Mastodon'
												: key === 'discord'
													? 'Discord'
													: 'Open Link';
		return { ...match, label };
	}

	const fallback = links[0];
	return fallback ? { ...fallback, label: 'Open Link' } : null;
}

export const CTA_ICON_MAP = {
	website: IconGlobe,
	email: IconMail,
	phone: IconPhone,
	facebook: BrandFacebook,
	instagram: BrandInstagram,
	strava: BrandStrava,
	x: BrandX,
	tiktok: BrandTikTok,
	mastodon: BrandMastodon,
	discord: BrandDiscord
};

export const CONTACT_ICON_MAP = {
	website: IconGlobe,
	email: IconMail,
	phone: IconPhone,
	instagram: BrandInstagram,
	facebook: BrandFacebook,
	x: BrandX,
	youtube: BrandYoutube,
	linkedin: IconLink,
	threads: BrandThreads,
	tiktok: BrandTikTok,
	strava: BrandStrava,
	bluesky: BrandBluesky,
	mastodon: BrandMastodon,
	discord: BrandDiscord
};
