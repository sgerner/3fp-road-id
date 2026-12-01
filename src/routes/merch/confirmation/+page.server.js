import {
	createMerchGuestOrderToken,
	finalizeMerchOrderByPaymentIntentId,
	finalizeMerchOrderBySessionId,
	lookupGuestMerchOrder,
	sanitizeGuestMerchOrder
} from '#lib/server/merch';
import { enforceRateLimit } from '#lib/server/security';

function buildOrderStatusHref({ token = '', orderNumber = '', email = '' }) {
	if (orderNumber && email) {
		try {
			const signed = createMerchGuestOrderToken({ orderNumber, email });
			if (signed) {
				return `/merch/orders?token=${encodeURIComponent(signed)}`;
			}
		} catch {
			// Fall back to existing token or /merch/orders below.
		}
	}
	const existingToken = String(token || '').trim();
	if (existingToken) {
		return `/merch/orders?token=${encodeURIComponent(existingToken)}`;
	}
	return '/merch/orders';
}

export const load = async (event) => {
	const { url, fetch, setHeaders } = event;
	setHeaders({
		'cache-control': 'private, no-store',
		'referrer-policy': 'no-referrer'
	});

	const limited = enforceRateLimit(event, {
		name: 'merch-confirmation-load',
		limit: 30,
		windowMs: 60_000
	});
	if (limited) {
		return {
			ok: false,
			error: 'Too many confirmation checks. Please wait a moment and try again.'
		};
	}

	const sessionId = (url.searchParams.get('session_id') || '').trim();
	const paymentIntentId = (url.searchParams.get('payment_intent') || '').trim();
	const token = (url.searchParams.get('token') || '').trim();

	if (!sessionId && !paymentIntentId && !token) {
		return { ok: false, error: 'Missing payment confirmation id.' };
	}

	if (!sessionId && !paymentIntentId && token) {
		const lookup = await lookupGuestMerchOrder({ token, storeSlug: 'main' });
		if (!lookup.ok) {
			return { ok: false, error: lookup.error || 'Unable to confirm your order.' };
		}
		return {
			ok: true,
			paid: lookup.paid === true,
			order: lookup.order,
			items: lookup.order?.items ?? [],
			orderStatusHref: buildOrderStatusHref({ token: lookup.guestToken || token })
		};
	}

	const result = paymentIntentId
		? await finalizeMerchOrderByPaymentIntentId(paymentIntentId, fetch)
		: await finalizeMerchOrderBySessionId(sessionId, fetch);
	if (!result?.ok) {
		return { ok: false, error: result?.error || 'Unable to confirm your order.' };
	}

	const sanitizedOrder = sanitizeGuestMerchOrder(result.order, result.orderItems ?? []);
	return {
		ok: true,
		paid: result.paid === true,
		order: sanitizedOrder,
		items: sanitizedOrder?.items ?? [],
		orderStatusHref: buildOrderStatusHref({
			token,
			orderNumber: result.order?.order_number || '',
			email: result.order?.customer_email || ''
		})
	};
};
