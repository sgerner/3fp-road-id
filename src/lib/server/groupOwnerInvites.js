import { createHmac } from 'node:crypto';
import * as env from '$app/env/private';
import { DEFAULT_BRAND_ORIGIN, normalizeEmailBrand } from '#lib/email/branding';
import {
	MAX_OWNER_INVITE_TTL_SECONDS,
	MIN_OWNER_INVITE_TTL_SECONDS,
	formatInviteDurationAdjective,
	formatInviteDurationWords,
	normalizeInviteTtlMinutes
} from '#lib/groups/ownerInviteHint';
import { readGroupSiteManagerRoles } from '#lib/server/groupSiteAuth';
import { timingSafeStringEqual } from '#lib/server/security';

const DEFAULT_OWNER_INVITE_TTL_SECONDS = 15 * 60;
const OWNER_INVITE_TTL_MS = DEFAULT_OWNER_INVITE_TTL_SECONDS * 1000;
const OWNER_INVITE_MAX_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 4_096;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getInviteSecret(secretOverride) {
	if (typeof secretOverride === 'string' && secretOverride.trim()) {
		return secretOverride.trim();
	}
	return String(env.OWNER_INVITE_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
}

/**
 * Resolve the configured HMAC capability TTL in seconds, defaulting to `900`
 * (15 minutes — matching `main`'s conservative baseline) and clamping optional
 * `OWNER_INVITE_TTL_SECONDS` overrides to `[60, 3600]`.
 *
 * @param {any} [ttlSecondsOverride]
 */
export function resolveOwnerInviteTtlSeconds(ttlSecondsOverride = undefined) {
	const rawCandidate =
		ttlSecondsOverride !== undefined && ttlSecondsOverride !== null && ttlSecondsOverride !== ''
			? ttlSecondsOverride
			: env.OWNER_INVITE_TTL_SECONDS;
	if (rawCandidate === undefined || rawCandidate === null || String(rawCandidate).trim() === '') {
		return DEFAULT_OWNER_INVITE_TTL_SECONDS;
	}
	const parsed = Number(String(rawCandidate).trim());
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_OWNER_INVITE_TTL_SECONDS;
	}
	return Math.min(
		MAX_OWNER_INVITE_TTL_SECONDS,
		Math.max(MIN_OWNER_INVITE_TTL_SECONDS, Math.floor(parsed))
	);
}

/**
 * @param {any} [ttlSecondsOverride]
 */
function resolveOwnerInviteTtlMs(ttlSecondsOverride = undefined) {
	return resolveOwnerInviteTtlSeconds(ttlSecondsOverride) * 1000;
}

/**
 * @param {any} [ttlSecondsOverride]
 */
export function resolveOwnerInviteTtlMinutes(ttlSecondsOverride = undefined) {
	return normalizeInviteTtlMinutes(resolveOwnerInviteTtlSeconds(ttlSecondsOverride) / 60);
}

function encode(value) {
	return Buffer.from(value, 'utf8').toString('base64url');
}

function decode(value) {
	try {
		return Buffer.from(value, 'base64url').toString('utf8');
	} catch {
		return null;
	}
}

function sign(payload, secret) {
	return createHmac('sha256', secret).update(payload).digest('base64url');
}

function normalizeEmail(value) {
	return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function cleanText(value, maxLength = 160) {
	if (value === null || value === undefined) return '';
	return String(value).trim().slice(0, maxLength);
}

function escapeHtml(value = '') {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function normalizeOrigin(origin) {
	const cleaned = cleanText(origin, 2000);
	if (!cleaned) return DEFAULT_BRAND_ORIGIN;
	try {
		const parsed = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
		if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
			return DEFAULT_BRAND_ORIGIN;
		}
		return parsed.origin;
	} catch {
		return DEFAULT_BRAND_ORIGIN;
	}
}

function parseVerifiedInvitePayload(token, secret) {
	if (!secret || typeof token !== 'string' || token.length < 3 || token.length > MAX_TOKEN_LENGTH) {
		return null;
	}

	const separator = token.lastIndexOf('.');
	if (separator <= 0 || separator === token.length - 1) return null;
	const encodedPayload = token.slice(0, separator);
	const suppliedSignature = token.slice(separator + 1);
	const expectedSignature = sign(encodedPayload, secret);
	if (!timingSafeStringEqual(suppliedSignature, expectedSignature)) return null;

	const rawPayload = decode(encodedPayload);
	if (!rawPayload || rawPayload.length > 3_000) return null;

	let payload;
	try {
		payload = JSON.parse(rawPayload);
	} catch {
		return null;
	}

	if (
		!payload ||
		typeof payload !== 'object' ||
		Array.isArray(payload) ||
		typeof payload.groupId !== 'string' ||
		typeof payload.groupSlug !== 'string' ||
		typeof payload.invitedEmail !== 'string' ||
		typeof payload.inviterUserId !== 'string' ||
		(payload.groupName !== undefined && typeof payload.groupName !== 'string') ||
		!payload.groupId ||
		!payload.groupSlug ||
		!payload.invitedEmail ||
		!payload.inviterUserId
	) {
		return null;
	}

	const issuedAt = Number(payload.iat);
	const expiresAt = Number(payload.exp);
	const origIat = payload.origIat === undefined ? issuedAt : Number(payload.origIat);
	if (
		!Number.isSafeInteger(issuedAt) ||
		!Number.isSafeInteger(expiresAt) ||
		!Number.isSafeInteger(origIat) ||
		issuedAt <= 0 ||
		expiresAt <= issuedAt ||
		origIat <= 0 ||
		origIat > issuedAt
	) {
		return null;
	}

	return {
		payload,
		issuedAt,
		expiresAt,
		origIat
	};
}

/**
 * Create a short-lived signed capability (default 15 minutes, or configured
 * `OWNER_INVITE_TTL_SECONDS`) for a specific group and invited email address,
 * storing the club name and initial issue timestamp so verified invitees can
 * renew expired links for up to 24 hours.
 *
 * @param {{
 *   groupId: string,
 *   groupSlug: string,
 *   groupName?: string,
 *   invitedEmail: string,
 *   inviterUserId: string,
 *   originalIssuedAt?: number,
 *   now?: number,
 *   secretOverride?: string,
 *   ttlSecondsOverride?: number
 * }} options
 */
export function createOwnerInviteState({
	groupId,
	groupSlug,
	groupName = '',
	invitedEmail,
	inviterUserId,
	originalIssuedAt = undefined,
	now = Date.now(),
	secretOverride = undefined,
	ttlSecondsOverride = undefined
}) {
	const secret = getInviteSecret(secretOverride);
	if (!secret) throw new Error('OWNER_INVITE_SECRET is not configured.');

	const ttlMs = resolveOwnerInviteTtlMs(ttlSecondsOverride);
	const issuedAtSeconds = Math.floor(now / 1000);
	const origIatSeconds = Number.isSafeInteger(originalIssuedAt)
		? Number(originalIssuedAt)
		: issuedAtSeconds;
	const maxResendSeconds = Math.floor(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);
	if (origIatSeconds > issuedAtSeconds || issuedAtSeconds - origIatSeconds >= maxResendSeconds) {
		throw new Error('Owner invitation renewal window has expired.');
	}

	const payload = encode(
		JSON.stringify({
			groupId: String(groupId || ''),
			groupSlug: String(groupSlug || ''),
			groupName: cleanText(groupName, 160),
			invitedEmail: normalizeEmail(invitedEmail),
			inviterUserId: String(inviterUserId || ''),
			iat: issuedAtSeconds,
			origIat: origIatSeconds,
			exp: Math.floor((now + ttlMs) / 1000)
		})
	);
	return `${payload}.${sign(payload, secret)}`;
}

/**
 * Verify an active capability and bind it to the route's group and the
 * canonical email returned by Supabase Auth.
 *
 * @param {any} token
 * @param {{ groupId?: string, groupSlug?: string, userEmail?: string | null, now?: number, secretOverride?: string, ttlSecondsOverride?: number }} [options]
 * @returns {{ ok: false } | { ok: true, payload: Record<string, any> }}
 */
export function verifyOwnerInviteState(
	token,
	{ groupId, groupSlug, userEmail, now = Date.now(), secretOverride, ttlSecondsOverride } = {}
) {
	const secret = getInviteSecret(secretOverride);
	const parsed = parseVerifiedInvitePayload(token, secret);
	if (!parsed) return { ok: false };

	const { payload, issuedAt, expiresAt, origIat } = parsed;
	const nowSeconds = Math.floor(now / 1000);
	const expectedEmail = normalizeEmail(userEmail);
	const maxTtlSeconds = resolveOwnerInviteTtlSeconds(ttlSecondsOverride);
	const maxResendSeconds = Math.ceil(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);

	if (
		expiresAt <= nowSeconds ||
		issuedAt > nowSeconds + 60 ||
		expiresAt - issuedAt > maxTtlSeconds + 60 ||
		issuedAt - origIat > maxResendSeconds + 60 ||
		payload.groupId !== String(groupId || '') ||
		payload.groupSlug !== String(groupSlug || '') ||
		!expectedEmail ||
		!timingSafeStringEqual(payload.invitedEmail, expectedEmail)
	) {
		return { ok: false };
	}

	return { ok: true, payload };
}

/**
 * Verify a signed `owner_invite` token for a magic-link renewal on
 * `/auth/confirm`. Allows tokens whose short-lived `exp` has passed while
 * enforcing HMAC authenticity, target group match, email match, and the
 * 24-hour renewal cap from `origIat`.
 *
 * @param {any} token
 * @param {{ groupId?: string, groupSlug?: string, userEmail?: string | null, now?: number, secretOverride?: string, ttlSecondsOverride?: number }} [options]
 * @returns {{ ok: false, reason: 'invalid_token' | 'group_mismatch' | 'email_mismatch' | 'resend_window_expired' } | { ok: true, payload: Record<string, any>, origIat: number }}
 */
export function verifyOwnerInviteRenewal(
	token,
	{ groupId, groupSlug, userEmail, now = Date.now(), secretOverride, ttlSecondsOverride } = {}
) {
	const secret = getInviteSecret(secretOverride);
	const parsed = parseVerifiedInvitePayload(token, secret);
	if (!parsed) {
		return { ok: false, reason: 'invalid_token' };
	}

	const { payload, issuedAt, expiresAt, origIat } = parsed;
	const nowSeconds = Math.floor(now / 1000);
	const maxTtlSeconds = Math.max(
		resolveOwnerInviteTtlSeconds(ttlSecondsOverride),
		MAX_OWNER_INVITE_TTL_SECONDS
	);
	if (issuedAt > nowSeconds + 60 || expiresAt - issuedAt > maxTtlSeconds + 60) {
		return { ok: false, reason: 'invalid_token' };
	}

	if (
		(groupId !== undefined && payload.groupId !== String(groupId || '')) ||
		(groupSlug !== undefined && payload.groupSlug !== String(groupSlug || ''))
	) {
		return { ok: false, reason: 'group_mismatch' };
	}

	const expectedEmail = normalizeEmail(userEmail);
	if (!expectedEmail || !timingSafeStringEqual(payload.invitedEmail, expectedEmail)) {
		return { ok: false, reason: 'email_mismatch' };
	}

	const maxResendSeconds = Math.floor(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);
	if (nowSeconds - origIat >= maxResendSeconds) {
		return { ok: false, reason: 'resend_window_expired' };
	}

	return { ok: true, payload, origIat };
}

/**
 * Resolve and mint an `owner_invite` capability for either a direct manager
 * invitation or a verified <24h resend renewal.
 *
 * @param {Record<string, any>} options
 */
export async function authorizeOwnerInviteLogin({
	cookies,
	ownerSlug,
	suppliedOwnerInvite = '',
	email,
	requireManagerImpl,
	getServiceSupabase,
	readManagerRolesImpl = readGroupSiteManagerRoles,
	now = Date.now(),
	secretOverride,
	ttlSecondsOverride
}) {
	const slug = cleanText(ownerSlug, 200);
	if (!slug) {
		return { ok: false, status: 400, error: 'Group slug is required.' };
	}

	const inviteTtlMinutes = resolveOwnerInviteTtlMinutes(ttlSecondsOverride);
	const trimmedInvite = cleanText(suppliedOwnerInvite, MAX_TOKEN_LENGTH + 16);
	if (trimmedInvite) {
		const serviceSupabase = getServiceSupabase?.();
		if (!serviceSupabase) {
			return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
		}

		const { data: group, error: groupErr } = await serviceSupabase
			.from('groups')
			.select('*')
			.eq('slug', slug)
			.maybeSingle();
		if (groupErr || !group) {
			return { ok: false, status: 404, error: 'Group not found.' };
		}

		const renewal = verifyOwnerInviteRenewal(trimmedInvite, {
			groupId: group.id,
			groupSlug: group.slug,
			userEmail: email,
			now,
			secretOverride,
			ttlSecondsOverride
		});
		if (!renewal.ok) {
			if (renewal.reason === 'resend_window_expired') {
				return {
					ok: false,
					status: 403,
					code: 'resend_window_expired',
					error:
						'This co-owner invitation is over 24 hours old and can no longer be renewed. Ask a group manager for a fresh invite or use standard sign-in.'
				};
			}
			return {
				ok: false,
				status: 403,
				code: renewal.reason,
				error: 'Co-owner invitation does not match this email address or group.'
			};
		}

		const { isAdmin, isOwner } = await readManagerRolesImpl(
			serviceSupabase,
			group.id,
			renewal.payload.inviterUserId
		);
		if (!isAdmin && !isOwner) {
			return {
				ok: false,
				status: 403,
				code: 'inviter_inactive',
				error: 'This co-owner invitation is no longer active.'
			};
		}

		const token = createOwnerInviteState({
			groupId: group.id,
			groupSlug: group.slug,
			groupName: group.name || renewal.payload.groupName || '',
			invitedEmail: email,
			inviterUserId: renewal.payload.inviterUserId,
			originalIssuedAt: renewal.origIat,
			now,
			secretOverride,
			ttlSecondsOverride
		});

		return {
			ok: true,
			isRenewal: true,
			group,
			serviceSupabase,
			ownerInviteToken: token,
			inviteTtlMinutes
		};
	}

	const manager = await requireManagerImpl({ cookies, groupSlug: slug });
	if (!manager.ok) {
		const status = manager.status === 401 ? 403 : manager.status;
		const errorMessage =
			manager.status === 401
				? 'You must have a valid co-owner invitation or group manager access.'
				: manager.error;
		return {
			ok: false,
			status,
			code: 'uninvited',
			error: errorMessage
		};
	}

	const token = createOwnerInviteState({
		groupId: manager.group.id,
		groupSlug: manager.group.slug,
		groupName: manager.group.name || '',
		invitedEmail: email,
		inviterUserId: manager.userId,
		now,
		secretOverride,
		ttlSecondsOverride
	});

	return {
		ok: true,
		isRenewal: false,
		group: manager.group,
		serviceSupabase: manager.serviceSupabase,
		ownerInviteToken: token,
		inviteTtlMinutes
	};
}

/**
 * Build a club-branded notification email payload (`SendEmailRequestBody`) for
 * co-owner invitations sent from Presence Studio.
 *
 * @param {{ group?: Record<string, any>, siteConfig?: Record<string, any>, invitedEmail?: string, origin?: string, ttlMinutes?: number }} [options]
 */
export function buildGroupOwnerInviteEmail({
	group = {},
	siteConfig = {},
	invitedEmail = '',
	origin = DEFAULT_BRAND_ORIGIN,
	ttlMinutes = undefined
} = {}) {
	const baseOrigin = normalizeOrigin(origin);
	const resolvedMinutes = normalizeInviteTtlMinutes(ttlMinutes ?? resolveOwnerInviteTtlMinutes());
	const durationWords = formatInviteDurationWords(resolvedMinutes);
	const durationAdjective = formatInviteDurationAdjective(resolvedMinutes);
	const colors =
		siteConfig?.theme_colors && typeof siteConfig.theme_colors === 'object'
			? siteConfig.theme_colors
			: {};
	const clubName =
		cleanText(siteConfig?.site_title, 120) || cleanText(group?.name, 120) || 'your cycling group';
	const slug = cleanText(group?.slug, 200);
	const groupUrl = slug ? `${baseOrigin}/groups/${encodeURIComponent(slug)}` : baseOrigin;
	const recipient = normalizeEmail(invitedEmail);
	const replyToCandidate = normalizeEmail(group?.public_contact_email);
	const replyTo = EMAIL_PATTERN.test(replyToCandidate) ? replyToCandidate : undefined;

	const brand = normalizeEmailBrand({
		name: clubName,
		logoPath: '',
		logoUrl: cleanText(group?.logo_url, 2000),
		background: colors.surface,
		surface: colors.surface,
		border: colors.secondary,
		text: '#F8FAFC',
		muted: '#CBD5E1',
		accent: colors.accent || colors.primary
	});

	const subject = `You're invited to help manage ${clubName} on 3 Feet Please`;
	const text = [
		`A fellow organizer invited ${recipient || 'you'} to help manage ${clubName} on 3 Feet Please.`,
		`Check your inbox for your sign-in magic link. That co-owner invitation link stays active for ${durationWords}, and if it expires you can request a fresh link on the confirmation page within 24 hours.`,
		`Club profile: ${groupUrl}`
	].join('\n\n');

	const html = [
		`<p style="margin:0 0 14px 0;">A fellow organizer invited <strong>${escapeHtml(recipient || 'you')}</strong> to help manage <strong>${escapeHtml(clubName)}</strong> on 3 Feet Please.</p>`,
		`<p style="margin:0 0 14px 0;">Open the sign-in magic link sent to this email address within <strong>${escapeHtml(durationWords)}</strong> to accept co-owner access and open Presence Studio.</p>`,
		`<p style="margin:0;">If the ${escapeHtml(durationAdjective)} invitation link expires before you open it, you can request a fresh link directly on the confirmation page for up to 24 hours.</p>`
	].join('');

	return {
		to: recipient,
		subject,
		text,
		html,
		...(replyTo ? { replyTo } : {}),
		tags: [{ Name: 'context', Value: 'group-owner-invite' }],
		branding: {
			brand,
			category: 'Co-Owner Invitation',
			recipientReason: `You were invited to co-manage ${clubName} on 3 Feet Please.`,
			actionUrl: groupUrl,
			actionLabel: `View ${clubName}`
		}
	};
}

export { DEFAULT_OWNER_INVITE_TTL_SECONDS, OWNER_INVITE_MAX_RESEND_WINDOW_MS, OWNER_INVITE_TTL_MS };
