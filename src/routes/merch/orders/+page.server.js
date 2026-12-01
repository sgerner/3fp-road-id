import { fail } from '@sveltejs/kit';
import { summarizeMerchOrderStatus } from '#lib/merch/status';
import { listMerchOrdersForUser, lookupGuestMerchOrder } from '#lib/server/merch';
import { enforceRateLimit, readFormData } from '#lib/server/security';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';
import { resolveVerifiedSession } from '#lib/server/session';

function formatCurrency(cents, currency = 'usd') {
	return new Intl.NumberFormat('en-US', {
		style: 'currency',
		currency: String(currency).toUpperCase()
	}).format(Number(cents || 0) / 100);
}

export const load = async (event) => {
	const { cookies, url, setHeaders } = event;
	setHeaders({
		'cache-control': 'private, no-store',
		'referrer-policy': 'same-origin'
	});

	const token = (url.searchParams.get('token') || '').trim();
	/** @type {any} */
	let guestOrder = null;
	let guestLookupError = '';

	if (token) {
		const limited = enforceRateLimit(event, {
			name: 'merch-guest-order-token',
			limit: 20,
			windowMs: 10 * 60 * 1000
		});
		if (limited) {
			guestLookupError = 'Too many order lookup attempts. Please wait a few minutes and try again.';
		} else {
			try {
				const lookup = await lookupGuestMerchOrder({ token, storeSlug: 'main' });
				if (lookup.ok) {
					guestOrder = lookup.order;
				} else {
					guestLookupError = lookup.error || 'Unable to look up that order.';
				}
			} catch {
				guestLookupError = 'Unable to look up that order right now.';
			}
		}
	}

	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (!user?.id || !accessToken) {
		return {
			authRequired: true,
			isAdmin: false,
			orders: [],
			guestOrder,
			guestLookupError
		};
	}

	let isAdmin = false;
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

	try {
		const result = await listMerchOrdersForUser({
			userId: user.id,
			userEmail: user.email || '',
			isAdmin,
			storeSlug: 'main'
		});
		const orders = (result.orders ?? []).map((order) => ({
			id: order.id,
			orderNumber: order.order_number,
			status: order.status,
			paymentStatus: order.payment_status,
			fulfillmentStatus: order.fulfillment_status,
			statusSummary: summarizeMerchOrderStatus(order),
			total: formatCurrency(order.total_cents, order.currency),
			createdAt: order.created_at,
			items: (result.orderItemsByOrderId.get(order.id) ?? []).map((item) => ({
				id: item.id,
				productName: item.product_name,
				variantName: item.variant_name,
				quantity: item.quantity
			}))
		}));

		return {
			authRequired: false,
			isAdmin,
			orders,
			guestOrder,
			guestLookupError
		};
	} catch (error) {
		return {
			authRequired: false,
			isAdmin,
			error: error?.message || 'Failed to load order history.',
			orders: [],
			guestOrder,
			guestLookupError
		};
	}
};

export const actions = {
	lookup: async (event) => {
		const ipLimited = enforceRateLimit(event, {
			name: 'merch-guest-order-lookup-ip',
			limit: 10,
			windowMs: 10 * 60 * 1000
		});
		if (ipLimited) {
			return fail(429, {
				lookupError: 'Too many order lookup attempts. Please wait a few minutes and try again.',
				orderNumber: '',
				email: ''
			});
		}

		const parsed = await readFormData(event.request, { maxBytes: 16 * 1024 });
		if (!parsed.ok) {
			return fail(parsed.status || 400, {
				lookupError: parsed.error || 'Unable to read lookup form.',
				orderNumber: '',
				email: ''
			});
		}

		const orderNumber = String(parsed.value.get('order_number') || '')
			.trim()
			.toUpperCase();
		const email = String(parsed.value.get('email') || '')
			.trim()
			.toLowerCase();

		if (email) {
			const emailLimited = enforceRateLimit(event, {
				name: 'merch-guest-order-lookup-email',
				key: email,
				limit: 8,
				windowMs: 10 * 60 * 1000
			});
			if (emailLimited) {
				return fail(429, {
					lookupError: 'Too many order lookup attempts. Please wait a few minutes and try again.',
					orderNumber,
					email
				});
			}
		}

		try {
			const result = await lookupGuestMerchOrder({
				orderNumber,
				email,
				storeSlug: 'main'
			});
			if (!result.ok) {
				return fail(result.status || 400, {
					lookupError: result.error || 'No order matched that order number and email address.',
					orderNumber,
					email
				});
			}
			return {
				lookupSuccess: true,
				guestOrder: result.order,
				orderNumber: result.order.orderNumber,
				email
			};
		} catch {
			return fail(500, {
				lookupError: 'Unable to look up your order right now. Please try again shortly.',
				orderNumber,
				email
			});
		}
	}
};
