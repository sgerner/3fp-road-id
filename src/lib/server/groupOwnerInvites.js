import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import * as env from '$app/env/private';
import { DEFAULT_BRAND_ORIGIN, normalizeEmailBrand } from '#lib/email/branding';
import {
	MAX_OWNER_INVITE_TTL_SECONDS,
	MIN_OWNER_INVITE_TTL_SECONDS,
	formatInviteDurationAdjective,
	formatInviteDurationWords,
	normalizeInviteTtlMinutes
} from '#lib/groups/ownerInviteHint';
import { timingSafeStringEqual } from '#lib/server/security';

const DEFAULT_OWNER_INVITE_TTL_SECONDS = 15 * 60;
const OWNER_INVITE_TTL_MS = DEFAULT_OWNER_INVITE_TTL_SECONDS * 1000;
const OWNER_INVITE_MAX_RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 4_096;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function getInviteSecret(secretOverride) {
	if (typeof secretOverride === 'string' && secretOverride.trim()) {
		return secretOverride.trim();
	}
	return String(env.OWNER_INVITE_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
}

/**
 * Generate a URL-safe cryptographic nonce bound to the active invitation token.
 */
export function generateOwnerInviteNonce() {
	return randomBytes(18).toString('base64url');
}

function normalizeInviteId(value) {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim().toLowerCase();
	return UUID_PATTERN.test(trimmed) ? trimmed : '';
}

function normalizeInviteNonce(value) {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	return NONCE_PATTERN.test(trimmed) ? trimmed : '';
}

function unwrapRpcSingleRow(data) {
	if (Array.isArray(data)) {
		const first = data[0];
		return first && typeof first === 'object' ? first : null;
	}
	return data && typeof data === 'object' ? data : null;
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

	const inviteId = normalizeInviteId(payload?.inviteId);
	const nonce = normalizeInviteNonce(payload?.nonce);
	if (
		!payload ||
		typeof payload !== 'object' ||
		Array.isArray(payload) ||
		!inviteId ||
		!nonce ||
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
		payload: {
			...payload,
			inviteId,
			nonce
		},
		inviteId,
		nonce,
		issuedAt,
		expiresAt,
		origIat
	};
}

/**
 * Create a short-lived signed capability (default 15 minutes, or configured
 * `OWNER_INVITE_TTL_SECONDS`) bound to a durable `group_owner_invites` row
 * (`inviteId` + `nonce`), group, and invited email address.
 *
 * @param {{
 *   inviteId?: string,
 *   nonce?: string,
 *   groupId: string,
 *   groupSlug: string,
 *   groupName?: string,
 *   invitedEmail: string,
 *   inviterUserId: string,
 *   originalIssuedAt?: number,
 *   now?: number,
 *   secretOverride?: string,
 *   ttlSecondsOverride?: number | string | null
 * }} options
 */
export function createOwnerInviteState({
	inviteId = undefined,
	nonce = undefined,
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

	const resolvedInviteId = normalizeInviteId(inviteId) || randomUUID();
	const resolvedNonce = normalizeInviteNonce(nonce) || generateOwnerInviteNonce();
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
			inviteId: resolvedInviteId,
			nonce: resolvedNonce,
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
 * Verify the cryptographic HMAC envelope, durable `inviteId` + `nonce` presence,
 * timestamp sanity bounds, target group binding, and timing-safe email match,
 * reporting whether the token's short-lived `exp` has elapsed.
 *
 * @param {any} token
 * @param {{ groupId?: string, groupSlug?: string, userEmail?: string | null, now?: number, secretOverride?: string, ttlSecondsOverride?: number | string | null }} [options]
 * @returns {
 *   | { ok: false, reason: 'invalid_token' | 'group_mismatch' | 'email_mismatch' }
 *   | {
 *       ok: true,
 *       payload: Record<string, any>,
 *       inviteId: string,
 *       nonce: string,
 *       issuedAt: number,
 *       expiresAt: number,
 *       origIat: number,
 *       isTokenExpired: boolean
 *     }
 * }
 */
export function verifyOwnerInviteEnvelope(
	token,
	{ groupId, groupSlug, userEmail, now = Date.now(), secretOverride, ttlSecondsOverride } = {}
) {
	const secret = getInviteSecret(secretOverride);
	const parsed = parseVerifiedInvitePayload(token, secret);
	if (!parsed) {
		return { ok: false, reason: 'invalid_token' };
	}

	const { payload, inviteId, nonce, issuedAt, expiresAt, origIat } = parsed;
	const nowSeconds = Math.floor(now / 1000);
	const maxTtlSeconds =
		ttlSecondsOverride !== undefined && ttlSecondsOverride !== null && ttlSecondsOverride !== ''
			? resolveOwnerInviteTtlSeconds(ttlSecondsOverride)
			: MAX_OWNER_INVITE_TTL_SECONDS;
	const maxResendSeconds = Math.ceil(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);

	if (
		issuedAt > nowSeconds + 60 ||
		expiresAt - issuedAt > maxTtlSeconds + 60 ||
		issuedAt - origIat > maxResendSeconds + 60
	) {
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

	return {
		ok: true,
		payload,
		inviteId,
		nonce,
		issuedAt,
		expiresAt,
		origIat,
		isTokenExpired: expiresAt <= nowSeconds
	};
}

/**
 * Verify an unexpired signed capability and bind it to the route's group and
 * the canonical email returned by Supabase Auth.
 *
 * @param {any} token
 * @param {{ groupId?: string, groupSlug?: string, userEmail?: string | null, now?: number, secretOverride?: string, ttlSecondsOverride?: number | string | null }} [options]
 * @returns {{ ok: false } | { ok: true, payload: Record<string, any> }}
 */
export function verifyOwnerInviteState(
	token,
	{ groupId, groupSlug, userEmail, now = Date.now(), secretOverride, ttlSecondsOverride } = {}
) {
	const envelope = verifyOwnerInviteEnvelope(token, {
		groupId: String(groupId || ''),
		groupSlug: String(groupSlug || ''),
		userEmail,
		now,
		secretOverride,
		ttlSecondsOverride
	});
	if (!envelope.ok || envelope.isTokenExpired) {
		return { ok: false };
	}
	return { ok: true, payload: envelope.payload };
}

/**
 * Verify a signed `owner_invite` token's cryptographic envelope for a
 * magic-link renewal on `/auth/confirm`. Allows tokens whose short-lived `exp`
 * has passed while enforcing HMAC authenticity, `inviteId`/`nonce`, target
 * group match, email match, and the 24-hour renewal cap from `origIat`.
 *
 * @param {any} token
 * @param {{ groupId?: string, groupSlug?: string, userEmail?: string | null, now?: number, secretOverride?: string, ttlSecondsOverride?: number | string | null }} [options]
 * @returns {{ ok: false, reason: 'invalid_token' | 'group_mismatch' | 'email_mismatch' | 'resend_window_expired' } | { ok: true, payload: Record<string, any>, inviteId: string, nonce: string, origIat: number }}
 */
export function verifyOwnerInviteRenewal(
	token,
	{ groupId, groupSlug, userEmail, now = Date.now(), secretOverride, ttlSecondsOverride } = {}
) {
	const envelope = verifyOwnerInviteEnvelope(token, {
		groupId,
		groupSlug,
		userEmail,
		now,
		secretOverride,
		ttlSecondsOverride:
			ttlSecondsOverride !== undefined && ttlSecondsOverride !== null && ttlSecondsOverride !== ''
				? Math.max(resolveOwnerInviteTtlSeconds(ttlSecondsOverride), MAX_OWNER_INVITE_TTL_SECONDS)
				: undefined
	});
	if (!envelope.ok) {
		return { ok: false, reason: envelope.reason };
	}

	const nowSeconds = Math.floor(now / 1000);
	const maxResendSeconds = Math.floor(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);
	if (nowSeconds - envelope.origIat >= maxResendSeconds) {
		return { ok: false, reason: 'resend_window_expired' };
	}

	return {
		ok: true,
		payload: envelope.payload,
		inviteId: envelope.inviteId,
		nonce: envelope.nonce,
		origIat: envelope.origIat
	};
}

/**
 * Resolve and durably mint or renew an `owner_invite` capability via atomic
 * `service_role` database RPCs (`issue_group_owner_invite` and
 * `renew_group_owner_invite`). Consumed, revoked, superseded, or >=24h invites
 * are strictly rejected with HTTP 403.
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
	now = Date.now(),
	secretOverride,
	ttlSecondsOverride
}) {
	const slug = cleanText(ownerSlug, 200);
	if (!slug) {
		return { ok: false, status: 400, error: 'Group slug is required.' };
	}

	const normalizedEmail = normalizeEmail(email);
	const inviteTtlSeconds = resolveOwnerInviteTtlSeconds(ttlSecondsOverride);
	const inviteTtlMinutes = resolveOwnerInviteTtlMinutes(ttlSecondsOverride);
	const nowSeconds = Math.floor(now / 1000);
	const nextExpiresSeconds = Math.floor((now + inviteTtlSeconds * 1000) / 1000);

	const trimmedInvite = cleanText(suppliedOwnerInvite, MAX_TOKEN_LENGTH + 16);
	if (trimmedInvite) {
		const serviceSupabase = getServiceSupabase?.();
		if (!serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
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
			userEmail: normalizedEmail,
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

		const nextNonce = generateOwnerInviteNonce();
		const { data: rpcData, error: rpcErr } = await serviceSupabase.rpc('renew_group_owner_invite', {
			target_invite_id: renewal.inviteId,
			target_group_id: group.id,
			target_invited_email: normalizedEmail,
			supplied_nonce: renewal.nonce,
			next_nonce: nextNonce,
			now_epoch: nowSeconds,
			next_expires_epoch: nextExpiresSeconds
		});
		if (rpcErr) {
			console.error('Atomic owner invite renewal failed:', rpcErr);
			return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
		}

		const row = unwrapRpcSingleRow(rpcData);
		if (!row || typeof row.status !== 'string') {
			return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
		}

		if (row.status !== 'renewed') {
			if (row.status === 'group_not_found') {
				return { ok: false, status: 404, error: 'Group not found.' };
			}
			if (row.status === 'invite_consumed') {
				return {
					ok: false,
					status: 403,
					code: 'invite_consumed',
					error: 'This co-owner invitation has already been used and cannot be renewed.'
				};
			}
			if (row.status === 'invite_revoked') {
				return {
					ok: false,
					status: 403,
					code: 'invite_revoked',
					error: 'This co-owner invitation is no longer active.'
				};
			}
			if (row.status === 'invite_superseded') {
				return {
					ok: false,
					status: 403,
					code: 'invite_superseded',
					error:
						'A newer co-owner invitation link has already been sent. Open the most recent email in your inbox.'
				};
			}
			if (row.status === 'resend_window_expired') {
				return {
					ok: false,
					status: 403,
					code: 'resend_window_expired',
					error:
						'This co-owner invitation is over 24 hours old and can no longer be renewed. Ask a group manager for a fresh invite or use standard sign-in.'
				};
			}
			if (row.status === 'inviter_inactive') {
				return {
					ok: false,
					status: 403,
					code: 'inviter_inactive',
					error: 'This co-owner invitation is no longer active.'
				};
			}
			return {
				ok: false,
				status: 403,
				code: row.status,
				error: 'Co-owner invitation does not match this email address or group.'
			};
		}

		const origIatSeconds = Number.isSafeInteger(Number(row.orig_iat))
			? Number(row.orig_iat)
			: renewal.origIat;
		const token = createOwnerInviteState({
			inviteId: String(row.invite_id || renewal.inviteId),
			nonce: nextNonce,
			groupId: group.id,
			groupSlug: group.slug,
			groupName: group.name || renewal.payload.groupName || '',
			invitedEmail: normalizedEmail,
			inviterUserId: String(row.inviter_user_id || renewal.payload.inviterUserId),
			originalIssuedAt: origIatSeconds,
			now,
			secretOverride,
			ttlSecondsOverride
		});

		return {
			ok: true,
			isRenewal: true,
			inviteId: String(row.invite_id || renewal.inviteId),
			activeNonce: nextNonce,
			rollbackContext: {
				inviteId: String(row.invite_id || renewal.inviteId),
				expectedNonce: nextNonce,
				restoreNonce: typeof row.prev_nonce === 'string' ? row.prev_nonce : renewal.nonce,
				restoreIssuedEpoch: Number(row.prev_issued_epoch || renewal.payload.iat),
				restoreExpiresEpoch: Number(row.prev_expires_epoch || renewal.payload.exp)
			},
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

	const serviceSupabase = manager.serviceSupabase || getServiceSupabase?.();
	if (!serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
		return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
	}

	const initialNonce = generateOwnerInviteNonce();
	const renewalExpiresSeconds = nowSeconds + Math.floor(OWNER_INVITE_MAX_RESEND_WINDOW_MS / 1000);
	const { data: issueData, error: issueErr } = await serviceSupabase.rpc(
		'issue_group_owner_invite',
		{
			target_group_id: manager.group.id,
			target_invited_email: normalizedEmail,
			actor_inviter_user_id: manager.userId,
			initial_nonce: initialNonce,
			issued_epoch: nowSeconds,
			expires_epoch: nextExpiresSeconds,
			renewal_expires_epoch: renewalExpiresSeconds
		}
	);
	if (issueErr) {
		console.error('Atomic owner invite issue failed:', issueErr);
		return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
	}

	const issuedRow = unwrapRpcSingleRow(issueData);
	if (!issuedRow || typeof issuedRow.status !== 'string') {
		return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
	}
	if (issuedRow.status === 'group_not_found') {
		return { ok: false, status: 404, error: 'Group not found.' };
	}
	if (issuedRow.status === 'inviter_inactive') {
		return {
			ok: false,
			status: 403,
			code: 'inviter_inactive',
			error: 'You are not allowed to manage this group site.'
		};
	}
	if (issuedRow.status !== 'issued' || !issuedRow.invite_id) {
		return { ok: false, status: 503, error: 'Owner invitations are temporarily unavailable.' };
	}

	const token = createOwnerInviteState({
		inviteId: String(issuedRow.invite_id),
		nonce: initialNonce,
		groupId: manager.group.id,
		groupSlug: manager.group.slug,
		groupName: manager.group.name || '',
		invitedEmail: normalizedEmail,
		inviterUserId: manager.userId,
		originalIssuedAt: Number.isSafeInteger(Number(issuedRow.orig_iat))
			? Number(issuedRow.orig_iat)
			: nowSeconds,
		now,
		secretOverride,
		ttlSecondsOverride
	});

	return {
		ok: true,
		isRenewal: false,
		inviteId: String(issuedRow.invite_id),
		activeNonce: initialNonce,
		actorUserId: manager.userId,
		group: manager.group,
		serviceSupabase,
		ownerInviteToken: token,
		inviteTtlMinutes
	};
}

/**
 * Compensating cleanup if GoTrue `signInWithOtp` fails after an invite row was
 * created or had its renewal nonce rotated.
 *
 * @param {Record<string, any> | null | undefined} ownerInviteAuth
 */
export async function rollbackFailedOwnerInviteDispatch(ownerInviteAuth) {
	const serviceSupabase = ownerInviteAuth?.serviceSupabase;
	if (!ownerInviteAuth?.ok || !serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
		return;
	}

	try {
		if (ownerInviteAuth.isRenewal && ownerInviteAuth.rollbackContext) {
			const ctx = ownerInviteAuth.rollbackContext;
			await serviceSupabase.rpc('rollback_group_owner_invite_renewal', {
				target_invite_id: ctx.inviteId,
				expected_nonce: ctx.expectedNonce,
				restore_nonce: ctx.restoreNonce,
				restore_issued_epoch: ctx.restoreIssuedEpoch,
				restore_expires_epoch: ctx.restoreExpiresEpoch
			});
			return;
		}
		if (ownerInviteAuth.inviteId && ownerInviteAuth.group?.id) {
			await serviceSupabase.rpc('revoke_group_owner_invite', {
				target_group_id: ownerInviteAuth.group.id,
				actor_user_id: ownerInviteAuth.actorUserId ?? null,
				target_invite_id: ownerInviteAuth.inviteId,
				target_invited_email: null,
				revoke_reason: 'otp_dispatch_failed'
			});
		}
	} catch (err) {
		console.warn('Unable to roll back owner invite after failed OTP dispatch:', err);
	}
}

/**
 * Atomically verify and consume a co-owner invitation capability, inserting
 * `group_members` (`role = 'owner'`) in the same database transaction and
 * rejecting duplicate, concurrent, revoked, superseded, or post-removal replays.
 *
 * @param {{
 *   serviceSupabase: any,
 *   group: { id: string, slug: string, name?: string | null },
 *   user: { id: string, email: string },
 *   inviteToken: string,
 *   now?: number,
 *   secretOverride?: string,
 *   ttlSecondsOverride?: number | string | null
 * }} options
 */
export async function redeemGroupOwnerInvite({
	serviceSupabase,
	group,
	user,
	inviteToken,
	now = Date.now(),
	secretOverride,
	ttlSecondsOverride
}) {
	if (!serviceSupabase || typeof serviceSupabase.rpc !== 'function') {
		return {
			ok: false,
			status: 503,
			body: { error: 'Owner invitations are temporarily unavailable.' }
		};
	}

	const groupName = String(group?.name || '').trim();
	const envelope = verifyOwnerInviteEnvelope(inviteToken, {
		groupId: group.id,
		groupSlug: group.slug,
		userEmail: user.email,
		now,
		secretOverride,
		ttlSecondsOverride
	});
	if (!envelope.ok) {
		return {
			ok: false,
			status: 403,
			body: {
				error: 'Invitation is invalid or expired.',
				code: envelope.reason,
				canRenew: false,
				slug: group.slug,
				groupName
			}
		};
	}

	const nowSeconds = Math.floor(now / 1000);
	const effectiveNowEpoch = envelope.isTokenExpired
		? Math.max(nowSeconds, envelope.expiresAt)
		: nowSeconds;

	const { data: rpcData, error: rpcErr } = await serviceSupabase.rpc('redeem_group_owner_invite', {
		target_invite_id: envelope.inviteId,
		target_group_id: group.id,
		redeemer_user_id: user.id,
		redeemer_email: normalizeEmail(user.email),
		supplied_nonce: envelope.nonce,
		now_epoch: effectiveNowEpoch
	});
	if (rpcErr) {
		console.error('Atomic owner invite redemption failed:', rpcErr);
		return {
			ok: false,
			status: 503,
			body: {
				error: 'Owner invitations are temporarily unavailable.',
				slug: group.slug,
				groupName
			}
		};
	}

	const row = unwrapRpcSingleRow(rpcData);
	if (!row || typeof row.status !== 'string') {
		return {
			ok: false,
			status: 503,
			body: {
				error: 'Owner invitations are temporarily unavailable.',
				slug: group.slug,
				groupName
			}
		};
	}

	if (row.status === 'redeemed') {
		return {
			ok: true,
			status: 200,
			body: {
				ok: true,
				slug: group.slug,
				groupName
			}
		};
	}

	if (row.status === 'group_not_found') {
		return {
			ok: false,
			status: 404,
			body: { error: 'Group not found' }
		};
	}

	if (row.status === 'invite_expired') {
		return {
			ok: false,
			status: 403,
			body: {
				error: 'Invitation has expired.',
				code: 'invite_expired',
				canRenew: row.can_renew === true,
				slug: group.slug,
				groupName
			}
		};
	}

	if (row.status === 'invite_consumed') {
		return {
			ok: false,
			status: 403,
			body: {
				error: 'This co-owner invitation has already been used.',
				code: 'invite_consumed',
				canRenew: false,
				slug: group.slug,
				groupName
			}
		};
	}

	if (row.status === 'invite_revoked') {
		return {
			ok: false,
			status: 403,
			body: {
				error: 'This co-owner invitation is no longer active.',
				code: 'invite_revoked',
				canRenew: false,
				slug: group.slug,
				groupName
			}
		};
	}

	if (row.status === 'invite_superseded') {
		return {
			ok: false,
			status: 403,
			body: {
				error: 'A newer co-owner invitation link has been issued.',
				code: 'invite_superseded',
				canRenew: false,
				slug: group.slug,
				groupName
			}
		};
	}

	return {
		ok: false,
		status: 403,
		body: {
			error: 'Invitation is invalid or expired.',
			code: row.status,
			canRenew: false,
			slug: group.slug,
			groupName
		}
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
