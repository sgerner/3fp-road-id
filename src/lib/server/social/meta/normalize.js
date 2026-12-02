import { cleanSocialText, normalizePlatform } from '#lib/server/social/types';

function toIso(value) {
	if (!value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeMetaScopes(value) {
	if (Array.isArray(value)) {
		return value.map((entry) => cleanSocialText(entry, 120)).filter(Boolean);
	}
	const cleaned = cleanSocialText(value, 4000);
	if (!cleaned) return [];
	return cleaned
		.split(/[\s,]+/)
		.map((entry) => cleanSocialText(entry, 120))
		.filter(Boolean);
}

export function normalizeMetaError(error, fallback = 'Meta request failed.') {
	if (!error) return fallback;
	if (typeof error === 'string') return cleanSocialText(error, 1000) || fallback;
	if (typeof error?.message === 'string' && error.message)
		return cleanSocialText(error.message, 1000);
	if (typeof error?.error_message === 'string' && error.error_message) {
		return cleanSocialText(error.error_message, 1000);
	}
	if (typeof error?.error_description === 'string' && error.error_description) {
		return cleanSocialText(error.error_description, 1000);
	}
	if (typeof error?.error_reason === 'string' && error.error_reason) {
		return cleanSocialText(error.error_reason, 1000);
	}
	if (typeof error?.error?.message === 'string' && error.error.message) {
		return cleanSocialText(error.error.message, 1000);
	}
	return fallback;
}

/**
 * Extract the primary image URL from a Facebook post payload.
 *
 * @param {any} [sourcePost]
 * @param {{ includeThumbnailUrl?: boolean, trimLength?: number }} [options]
 * @returns {string | null}
 */
export function extractFacebookPostImage(
	sourcePost = null,
	{ includeThumbnailUrl = true, trimLength = 2000 } = {}
) {
	if (!sourcePost || typeof sourcePost !== 'object' || Array.isArray(sourcePost)) return null;
	const candidates = [
		sourcePost?.full_picture,
		sourcePost?.picture,
		sourcePost?.attachments?.data?.[0]?.media?.image?.src,
		sourcePost?.attachments?.data?.[0]?.media?.source,
		sourcePost?.attachments?.data?.[0]?.subattachments?.data?.[0]?.media?.image?.src,
		sourcePost?.attachments?.data?.[0]?.subattachments?.data?.[0]?.media?.source,
		...(includeThumbnailUrl ? [sourcePost?.attachments?.data?.[0]?.thumbnail_url] : [])
	];
	for (const candidate of candidates) {
		if (trimLength > 0) {
			const cleaned = cleanSocialText(candidate, trimLength);
			if (cleaned) return cleaned;
		} else if (candidate) {
			return String(candidate);
		}
	}
	return null;
}

export function normalizeConnectedAccountSummary(raw, platform) {
	const normalizedPlatform = normalizePlatform(platform) || 'facebook';
	const accountName =
		cleanSocialText(raw?.account_name || raw?.name || raw?.page_name || raw?.username, 240) ||
		'Connected account';

	return {
		platform: normalizedPlatform,
		meta_user_id: cleanSocialText(raw?.meta_user_id || raw?.user_id || raw?.id, 120) || null,
		meta_page_id: cleanSocialText(raw?.meta_page_id || raw?.page_id, 120) || null,
		meta_instagram_account_id:
			cleanSocialText(
				raw?.meta_instagram_account_id || raw?.instagram_account_id || raw?.ig_id,
				120
			) || null,
		account_name: accountName,
		username: cleanSocialText(raw?.username || raw?.ig_username, 120) || null,
		token_expires_at: toIso(raw?.token_expires_at || raw?.expires_at),
		scopes: normalizeMetaScopes(raw?.scopes),
		metadata: raw?.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}
	};
}
