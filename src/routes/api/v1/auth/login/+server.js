import { dev } from '$app/env';
import { json } from '@sveltejs/kit';
import { supabase } from '#lib/supabaseClient';
import { sendServerEmail } from '#lib/server/email';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { enforceRateLimit, isSafeInternalPath, readJsonBody } from '#lib/server/security';
import { isTurnstileEnabled } from '#lib/server/turnstile';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import {
	authorizeOwnerInviteLogin,
	buildGroupOwnerInviteEmail,
	rollbackFailedOwnerInviteDispatch
} from '#lib/server/groupOwnerInvites';
import { TURNSTILE_SECRET_KEY } from '$app/env/private';
import { getConfiguredPublicOrigin } from '#lib/server/publicOrigin';
import { normalizeRoadIdCodeInput, resolveConfirmRedirectDestination } from '#lib/server/roadId';

// Expect a payload like:
// {
//    code: "ABC123XY",
//    email: "user@example.com",
//    createProfile: true   // if creating a new profile; false for normal login
// }
const hasTurnstileSecret = Boolean(TURNSTILE_SECRET_KEY);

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
	if (limited) return limited;

	try {
		const parsedBody = await readJsonBody(request, { maxBytes: 16 * 1024 });
		if (!parsedBody.ok) {
			return json({ error: parsedBody.error }, { status: parsedBody.status });
		}
		const body = parsedBody.value;
		if (!body || typeof body !== 'object' || Array.isArray(body)) {
			return json({ error: 'Invalid request body.' }, { status: 400 });
		}

		const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
		const code = rawCode ? normalizeRoadIdCodeInput(rawCode) : '';
		if (rawCode && !code) {
			return json({ error: 'Enter a valid bracelet code.' }, { status: 400 });
		}
		const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
		const createProfile =
			body.createProfile === true ||
			(typeof body.createProfile === 'string' &&
				body.createProfile.trim().toLowerCase() === 'true');
		const returnTo = typeof body.returnTo === 'string' ? body.returnTo : '';
		const honeypot = body.honeypot;
		const turnstileToken = body.turnstileToken;
		if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			return json({ error: 'Enter a valid email address.' }, { status: 400 });
		}
		const requestOrigin = getConfiguredPublicOrigin();

		if (typeof honeypot === 'string' && honeypot.trim().length > 0) {
			return json({ error: 'Invalid submission.' }, { status: 400 });
		}

		const turnstileEnabled = isTurnstileEnabled();

		if (turnstileEnabled && hasTurnstileSecret) {
			if (!turnstileToken || typeof turnstileToken !== 'string') {
				return json({ error: 'Verification failed. Please try again.' }, { status: 400 });
			}
			const payload = new URLSearchParams({
				secret: TURNSTILE_SECRET_KEY,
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
				return json({ error: 'Verification failed. Please try again.' }, { status: 400 });
			}
			const verification = await verify.json().catch(() => ({ success: false }));
			if (!verification?.success) {
				console.warn('Turnstile verification failure', verification);
				return json({ error: 'Verification failed. Please try again.' }, { status: 400 });
			}
		} else if (turnstileEnabled && !hasTurnstileSecret) {
			console.error('TURNSTILE_SECRET_KEY is not configured while Turnstile is enabled.');
			if (!dev) {
				return json({ error: 'Verification is temporarily unavailable.' }, { status: 503 });
			}
		}

		// Build confirm URL with return_to so users land back where they started.
		let safeReturn = resolveConfirmRedirectDestination({
			rid: code,
			returnTo: isSafeInternalPath(returnTo) ? returnTo : '/'
		});
		/** @type {any} */
		let ownerInviteAuth = null;
		if (safeReturn !== '/') {
			/** @type {URL} */
			let returnUrl;
			try {
				returnUrl = new URL(safeReturn, requestOrigin);
			} catch {
				return json({ error: 'Invalid return path.' }, { status: 400 });
			}

			const ownerSlug = returnUrl.searchParams.get('auto_add_owner')?.trim() || '';
			const suppliedOwnerInvite = returnUrl.searchParams.get('owner_invite')?.trim() || '';
			// Never allow an unverified caller token to pass straight into a newly issued link.
			returnUrl.searchParams.delete('owner_invite');
			safeReturn = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;

			if (ownerSlug) {
				try {
					ownerInviteAuth = await authorizeOwnerInviteLogin({
						cookies: event.cookies,
						ownerSlug,
						suppliedOwnerInvite,
						email,
						requireManagerImpl: requireGroupSiteManager,
						getServiceSupabase: createServiceSupabaseClient
					});
				} catch (inviteError) {
					console.error('Unable to create owner invite capability:', inviteError);
					return json({ error: 'Owner invitations are temporarily unavailable.' }, { status: 503 });
				}

				if (!ownerInviteAuth.ok) {
					return json(
						{
							error: ownerInviteAuth.error,
							...(ownerInviteAuth.code ? { code: ownerInviteAuth.code } : {})
						},
						{ status: ownerInviteAuth.status }
					);
				}

				returnUrl.searchParams.set('owner_invite', ownerInviteAuth.ownerInviteToken);
				safeReturn = `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
			}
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
			return json({ error: 'Auth redirect URL is misconfigured.' }, { status: 500 });
		}

		// Call signInWithOtp (Magic Link) with shouldCreateUser toggled.
		const { error: authError } = await supabase.auth.signInWithOtp({
			email,
			options: {
				shouldCreateUser: createProfile,
				emailRedirectTo: redirectUrl
			}
		});

		if (authError) {
			await rollbackFailedOwnerInviteDispatch(ownerInviteAuth);
			console.warn('Magic-link request rejected by auth provider', authError);
			return json({ error: 'Unable to send login link. Please try again.' }, { status: 400 });
		}

		if (ownerInviteAuth?.ok && !ownerInviteAuth.isRenewal) {
			try {
				let siteConfig = {};
				if (ownerInviteAuth.serviceSupabase && ownerInviteAuth.group?.id) {
					const { data: cfg } = await ownerInviteAuth.serviceSupabase
						.from('group_site_configs')
						.select('site_title,theme_colors')
						.eq('group_id', ownerInviteAuth.group.id)
						.maybeSingle();
					if (cfg && typeof cfg === 'object') siteConfig = cfg;
				}
				const emailPayload = buildGroupOwnerInviteEmail({
					group: ownerInviteAuth.group,
					siteConfig,
					invitedEmail: email,
					origin: requestOrigin,
					ttlMinutes: ownerInviteAuth.inviteTtlMinutes
				});
				await sendServerEmail(emailPayload, { fetch: event.fetch });
			} catch (notifyErr) {
				console.warn('Unable to deliver branded co-owner invite notification:', notifyErr);
			}
		}

		// Bracelet code claiming runs atomically on /auth/confirm once identity is verified.
		return json({
			message: 'Magic link sent. Please check your email.',
			...(ownerInviteAuth?.ok
				? {
						inviteTtlMinutes: ownerInviteAuth.inviteTtlMinutes,
						...(ownerInviteAuth.inviteId ? { inviteId: ownerInviteAuth.inviteId } : {})
					}
				: {})
		});
	} catch (error) {
		console.error('Unexpected error in auth login endpoint:', error);
		return json({ error: 'Unexpected error occurred' }, { status: 500 });
	}
}
