import { json } from '@sveltejs/kit';
import { createMerchCheckoutSession } from '#lib/server/merch';
import { resolveVerifiedSession } from '#lib/server/session';
import { enforceRateLimit, readJsonBody } from '#lib/server/security';

export const POST = async (event) => {
	const { request, url, cookies } = event;
	const limited = enforceRateLimit(event, {
		name: 'merch-checkout-create',
		limit: 12,
		windowMs: 10 * 60 * 1000
	});
	if (limited) return limited;
	const parsedBody = await readJsonBody(request, { maxBytes: 64 * 1024 });
	if (!parsedBody.ok) return json({ error: parsedBody.error }, { status: parsedBody.status });
	const payload = parsedBody.value;
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}

	const { user } = await resolveVerifiedSession(cookies);
	const customerUserId = user?.id || null;

	try {
		const result = await createMerchCheckoutSession({
			requestUrl: url,
			storeSlug: payload?.storeSlug || 'main',
			checkoutAttemptKey: payload?.checkoutAttemptKey || '',
			items: payload?.items ?? [],
			manualFulfillmentMethodId: payload?.manualFulfillmentMethodId || null,
			printfulShippingOptionId: payload?.printfulShippingOptionId || null,
			acceptFallbackShipping: payload?.acceptFallbackShipping === true,
			acceptedFallbackAmountCents: payload?.acceptedFallbackAmountCents ?? null,
			quoteToken: payload?.quoteToken || '',
			expectedQuoteVersion: payload?.expectedQuoteVersion || '',
			expectedTotalCents: payload?.expectedTotalCents ?? null,
			expectedCurrency: payload?.expectedCurrency || 'usd',
			donationAmount: payload?.donationAmount || 0,
			customer: {
				email: payload?.customer?.email || '',
				name: payload?.customer?.name || '',
				phone: payload?.customer?.phone || ''
			},
			shippingAddress: payload?.shippingAddress || {},
			notes: payload?.notes || '',
			customerUserId
		});
		if (!result?.ok) {
			return json(
				{
					ok: false,
					code: result?.code || null,
					error: result?.error || 'Unable to create checkout session.',
					quote: result?.quote || null
				},
				{ status: result?.status || 400 }
			);
		}
		return json({ ok: true, url: result.checkoutUrl, orderNumber: result.orderNumber });
	} catch (error) {
		console.error('Merch checkout session error', error);
		return json({ error: 'Unable to create checkout session.' }, { status: 500 });
	}
};
