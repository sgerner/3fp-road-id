import { isSafeInternalPath } from '#lib/security/navigation.js';

export const OWNER_INVITE_TTL_MINUTES = 60;
export const OWNER_INVITE_RESEND_CAP_MS = 24 * 60 * 60 * 1000;

function decodeBase64UrlUtf8(encoded) {
	if (typeof encoded !== 'string' || !encoded || encoded.length > 4_096) return null;
	try {
		if (typeof Buffer !== 'undefined') {
			return Buffer.from(encoded, 'base64url').toString('utf8');
		}
		const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
		const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
		const binary = atob(padded);
		const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
		return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
	} catch {
		return null;
	}
}

export function humanizeGroupSlug(slug) {
	const cleaned = typeof slug === 'string' ? slug.trim() : '';
	if (!cleaned) return '';
	return cleaned
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) =>
			part.length <= 2
				? part.toUpperCase()
				: `${part.slice(0, 1).toUpperCase()}${part.slice(1).toLowerCase()}`
		)
		.join(' ');
}

/**
 * Decode an `owner_invite` token's JSON payload solely for non-authoritative UI
 * hints on `/auth/confirm` (displaying club name, pre-filling the invited
 * address, and detecting when the 24-hour renewal window has elapsed). Server
 * routes always verify the HMAC signature before granting or renewing access.
 *
 * @param {any} token
 * @param {{ now?: number }} [options]
 */
export function parseUntrustedOwnerInviteHint(token, { now = Date.now() } = {}) {
	if (typeof token !== 'string') return null;
	const trimmed = token.trim();
	const separator = trimmed.lastIndexOf('.');
	if (separator <= 0 || separator === trimmed.length - 1) return null;

	const rawJson = decodeBase64UrlUtf8(trimmed.slice(0, separator));
	if (!rawJson || rawJson.length > 3_000) return null;

	let parsed;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

	const groupSlug = typeof parsed.groupSlug === 'string' ? parsed.groupSlug.trim() : '';
	const groupName =
		typeof parsed.groupName === 'string' ? parsed.groupName.trim().slice(0, 160) : '';
	const invitedEmail =
		typeof parsed.invitedEmail === 'string' ? parsed.invitedEmail.trim().toLowerCase() : '';
	const issuedAtSeconds = Number(parsed.iat);
	const origIssuedAtSeconds = Number.isSafeInteger(Number(parsed.origIat))
		? Number(parsed.origIat)
		: issuedAtSeconds;
	const expiresAtSeconds = Number(parsed.exp);

	const hasValidOrigIat = Number.isSafeInteger(origIssuedAtSeconds) && origIssuedAtSeconds > 0;
	const origIssuedAtMs = hasValidOrigIat ? origIssuedAtSeconds * 1000 : null;
	const isResendWindowExpired =
		origIssuedAtMs !== null ? now - origIssuedAtMs >= OWNER_INVITE_RESEND_CAP_MS : false;

	return {
		groupSlug,
		groupName,
		invitedEmail,
		origIssuedAtSeconds: hasValidOrigIat ? origIssuedAtSeconds : null,
		expiresAtSeconds: Number.isSafeInteger(expiresAtSeconds) ? expiresAtSeconds : null,
		isResendWindowExpired
	};
}

/**
 * Extract group onboarding context (`claim` or `owner_invite`) from a
 * `/auth/confirm` `return_to` path.
 *
 * @param {any} returnTo
 * @param {{ contextGroup?: { slug?: string, name?: string } | null, now?: number }} [options]
 */
export function extractGroupConfirmationContext(
	returnTo,
	{ contextGroup = null, now = Date.now() } = {}
) {
	const empty = {
		mode: /** @type {'none' | 'claim' | 'owner_invite'} */ ('none'),
		groupSlug: '',
		groupName: '',
		groupPath: '',
		ownerInviteToken: '',
		invitedEmail: '',
		isResendWindowExpired: false
	};

	if (typeof returnTo !== 'string' || !isSafeInternalPath(returnTo)) {
		return empty;
	}

	let parsedUrl;
	try {
		parsedUrl = new URL(returnTo, 'https://3fp.org');
	} catch {
		return empty;
	}

	const autoClaimSlug = (parsedUrl.searchParams.get('auto_claim_group') || '').trim();
	const autoAddOwnerSlug = (parsedUrl.searchParams.get('auto_add_owner') || '').trim();
	const ownerInviteToken = (parsedUrl.searchParams.get('owner_invite') || '').trim();
	const inviteHint = ownerInviteToken
		? parseUntrustedOwnerInviteHint(ownerInviteToken, { now })
		: null;

	let pathGroupSlug = '';
	const pathMatch = parsedUrl.pathname.match(/^\/groups\/([^/]+)/);
	if (pathMatch?.[1]) {
		try {
			pathGroupSlug = decodeURIComponent(pathMatch[1]).trim();
		} catch {
			pathGroupSlug = pathMatch[1].trim();
		}
	}

	const mode = autoAddOwnerSlug ? 'owner_invite' : autoClaimSlug ? 'claim' : 'none';
	const groupSlug = autoAddOwnerSlug || autoClaimSlug || inviteHint?.groupSlug || pathGroupSlug;
	const serverMatchedName =
		contextGroup?.slug &&
		groupSlug &&
		String(contextGroup.slug).trim().toLowerCase() === groupSlug.toLowerCase()
			? String(contextGroup.name || '').trim()
			: '';
	const groupName =
		serverMatchedName ||
		inviteHint?.groupName ||
		(contextGroup?.name ? String(contextGroup.name).trim() : '') ||
		humanizeGroupSlug(groupSlug);

	return {
		mode,
		groupSlug,
		groupName,
		groupPath: groupSlug ? `/groups/${encodeURIComponent(groupSlug)}` : '',
		ownerInviteToken,
		invitedEmail: inviteHint?.invitedEmail || '',
		isResendWindowExpired: Boolean(inviteHint?.isResendWindowExpired)
	};
}
