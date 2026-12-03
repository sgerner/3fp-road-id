import { authorizeAndLoadMerchConfirmation } from '#lib/server/merch';
import { enforceRateLimit } from '#lib/server/security';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async (event) => {
	const { url, cookies, fetch, setHeaders } = event;
	setHeaders({
		'cache-control': 'private, no-store',
		'referrer-policy': 'no-referrer'
	});

	const ipLimited = enforceRateLimit(event, {
		name: 'merch-confirmation-load',
		limit: 20,
		windowMs: 10 * 60 * 1000
	});
	if (ipLimited) {
		return {
			ok: false,
			status: 429,
			code: 'rate_limited',
			error: 'Too many confirmation checks. Please wait a few minutes and try again.',
			orderStatusHref: '/merch/orders'
		};
	}

	const sessionId = (url.searchParams.get('session_id') || '').trim();
	const paymentIntentId = (url.searchParams.get('payment_intent') || '').trim();
	const paymentIntentClientSecret = (
		url.searchParams.get('payment_intent_client_secret') || ''
	).trim();
	const token = (url.searchParams.get('token') || '').trim();

	const targetKey = paymentIntentId || sessionId || (token ? token.slice(0, 28) : '');
	if (targetKey) {
		const targetLimited = enforceRateLimit(event, {
			name: 'merch-confirmation-target',
			key: targetKey,
			limit: 15,
			windowMs: 10 * 60 * 1000
		});
		if (targetLimited) {
			return {
				ok: false,
				status: 429,
				code: 'rate_limited',
				error: 'Too many confirmation checks. Please wait a few minutes and try again.',
				orderStatusHref: '/merch/orders'
			};
		}
	}

	const { accessToken, user } = await resolveVerifiedSession(cookies);
	let isAdmin = false;
	if (user?.id && accessToken) {
		try {
			const supabase = createRequestSupabaseClient(accessToken);
			const { data: profile } = await supabase
				.from('profiles')
				.select('admin')
				.eq('user_id', user.id)
				.maybeSingle();
			isAdmin = profile?.admin === true;
		} catch {
			isAdmin = false;
		}
	}

	return authorizeAndLoadMerchConfirmation({
		paymentIntentId,
		paymentIntentClientSecret,
		sessionId,
		token,
		user,
		isAdmin,
		fetchImpl: fetch
	});
};
