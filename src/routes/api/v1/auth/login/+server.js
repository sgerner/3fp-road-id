import { dev } from '$app/env';
import * as privateEnv from '$app/env/private';
import { json } from '@sveltejs/kit';
import { supabase } from '#lib/supabaseClient';
import { MEMBERSHIP_HANDOFF_QUERY_PARAM } from '#lib/groups/membershipHandoff';
import { enforceRateLimit, isSafeInternalPath, readJsonBody } from '#lib/server/security';
import { isTurnstileEnabled } from '#lib/server/turnstile';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import { createOwnerInviteState } from '#lib/server/groupOwnerInvites';
import {
	buildMembershipHandoffEnvSource,
	sanitizeAndSealMembershipReturnPath
} from '#lib/server/membershipHandoffCrypto';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import { normalizeRoadIdCodeInput, resolveConfirmRedirectDestination } from '#lib/server/roadId';

// Expect a payload like:
// {
//    code: "ABC123XY",
//    email: "user@example.com",
//    createProfile: true   // if creating a new profile; false for normal login
// }
const hasTurnstileSecret = Boolean(privateEnv.TURNSTILE_SECRET_KEY);
const PRIVATE_NO_STORE_HEADERS = { 'cache-control': 'private, no-store' };

/**
 * @param {Record<string, unknown>} payload
 * @param {number} [status]
 */
function jsonNoStore(payload, status = 200) {
	return json(payload, { status, headers: PRIVATE_NO_STORE_HEADERS });
}

/**
 * @param {any} event
 */
export async function POST(event) {
	const { request } = event;
	const limited = enforceRateLimit(event, {
		name: 'auth-login',
		limit: 10,
		windowMs: 15 * 60 * 1000
	});
	if (limited) {
		limited.headers.set('cache-control', 'private, no-store');
		return limited;
	}

	try {
		const parsedBody = await readJsonBody(request, { maxBytes: 16 * 1024 });
		if (!parsedBody.ok) {
			return jsonNoStore({ error: parsedBody.error }, parsedBody.status);
		}
		const body = parsedBody.value;
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return jsonNoStore({ error: 'Invalid request body.' }, 400);
		}

		const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
		const code = rawCode ? normalizeRoadIdCodeInput(rawCode) : '';
		if (rawCode && !code) {
			return jsonNoStore({ error: 'Enter a valid bracelet code.' }, 400);
		}
		const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
		const createProfile =
			body.createProfile === true ||
			(typeof body.createProfile === 'string' &&
				body.createProfile.trim().toLowerCase() === 'true');
		const returnTo = typeof body.returnTo === 'string' ? body.returnTo : '';
		const rawMembershipContact =
			body.membershipContact &&
			typeof body.membershipContact === 'object' &&
			!Array.isArray(body.membershipContact)
				? body.membershipContact
				: body.contact && typeof body.contact === 'object' && !Array.isArray(body.contact)
					? body.contact
					: null;
		const honeypot = body.honeypot;
		const turnstileToken = body.turnstileToken;
		if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			return jsonNoStore({ error: 'Enter a valid email address.' }, 400);
		}
		const requestOrigin = getConfiguredPublicOrigin();

		if (typeof honeypot === 'string' && honeypot.trim().length > 0) {
			return jsonNoStore({ error: 'Invalid submission.' }, 400);
		}

		const turnstileEnabled = isTurnstileEnabled();

		if (turnstileEnabled && hasTurnstileSecret) {
			if (!turnstileToken || typeof turnstileToken !== 'string') {
				return jsonNoStore({ error: 'Verification failed. Please try again.' }, 400);
			}
			const payload = new URLSearchParams({
				secret: privateEnv.TURNSTILE_SECRET_KEY || '',
				response: turnstileToken
			});
			const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
				method: 'POST',
				redirect: 'error',
				body: payload,
				signal: AbortSignal.timeout(5000)
			});
			if (!verify.ok) {
				console.error('Turnstile verification failed to respond:', verify.status);
				return jsonNoStore({ error: 'Verification failed. Please try again.' }, 400);
			}
			const verification = await verify.json().catch(() => ({ success: false }));
			if (!verification?.success) {
				console.warn('Turnstile verification failure', verification);
				return jsonNoStore({ error: 'Verification failed. Please try again.' }, 400);
			}
		} else if (turnstileEnabled && !hasTurnstileSecret) {
			console.error('TURNSTILE_SECRET_KEY is not configured while Turnstile is enabled.');
			if (!dev) {
				return jsonNoStore({ error: 'Verification is temporarily unavailable.' }, 503);
			}
		}

		// Build confirm URL with return_to so users land back where they started.
		let safeReturn = resolveConfirmRedirectDestination({
			rid: code,
			returnTo: isSafeInternalPath(returnTo) ? returnTo : '/'
		});
		let ownerInviteRequested = false;
		/** @type {any} */
		let ownerInviteGroup = null;
		/** @type {any} */
		let ownerInviteManager = null;
		if (safeReturn !== '/') {
			try {
				const returnUrl = new URL(safeReturn, requestOrigin);
				const ownerSlug = returnUrl.searchParams.get('auto_add_owner')?.trim() || '';
				// Never allow a caller to carry a capability or handoff token into a newly issued link.
				returnUrl.searchParams.delete('owner_invite');
				returnUrl.searchParams.delete(MEMBERSHIP_HANDOFF_QUERY_PARAM);
				safeReturn = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
				if (ownerSlug) {
					ownerInviteRequested = true;
					const manager = await requireGroupSiteManager({
						cookies: event.cookies,
						groupSlug: ownerSlug
					});
					if (!manager.ok) {
						return jsonNoStore({ error: manager.error }, manager.status);
					}
					ownerInviteManager = manager;
					ownerInviteGroup = manager.group;
				}
			} catch {
				return jsonNoStore({ error: 'Invalid return path.' }, 400);
			}
		}
		if (ownerInviteRequested) {
			try {
				const ownerInviteToken = createOwnerInviteState({
					groupId: ownerInviteGroup.id,
					groupSlug: ownerInviteGroup.slug,
					invitedEmail: email,
					inviterUserId: ownerInviteManager.userId
				});
				const returnUrl = new URL(safeReturn, requestOrigin);
				returnUrl.searchParams.set('owner_invite', ownerInviteToken);
				safeReturn = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
			} catch (inviteError) {
				console.error('Unable to create owner invite capability:', inviteError);
				return jsonNoStore({ error: 'Owner invitations are temporarily unavailable.' }, 503);
			}
		} else if (safeReturn !== '/') {
			safeReturn = sanitizeAndSealMembershipReturnPath({
				returnPath: safeReturn,
				requestOrigin,
				authEmail: email,
				contact: rawMembershipContact,
				env: buildMembershipHandoffEnvSource(privateEnv)
			});
		}
		const params = new URLSearchParams({ return_to: safeReturn });
		if (code) params.set('rid', code);
		const baseUrl = requestOrigin;
		/** @type {any} */
		let redirectUrl;
		try {
			const confirmUrl = new URL('/auth/confirm', baseUrl);
			confirmUrl.search = params.toString();
			redirectUrl = confirmUrl.toString();
		} catch (buildErr) {
			console.error('Failed to construct auth redirect URL:', buildErr);
			return jsonNoStore({ error: 'Auth redirect URL is misconfigured.' }, 500);
		}

		// Call signInWithOtp (Magic Link) with shouldCreateUser toggled.
		const { data: authData, error: authError } = await supabase.auth.signInWithOtp({
			email,
			options: {
				shouldCreateUser: createProfile,
				emailRedirectTo: redirectUrl
			}
		});

		if (authError) {
			console.warn('Magic-link request rejected by auth provider', authError);
			return jsonNoStore({ error: 'Unable to send login link. Please try again.' }, 400);
		}

		// Bracelet code claiming runs atomically on /auth/confirm once identity is verified.
		return jsonNoStore({ message: 'Magic link sent. Please check your email.' });
	} catch (error) {
		console.error('Unexpected error in auth login endpoint:', error);
		return jsonNoStore({ error: 'Unexpected error occurred' }, 500);
	}
}
