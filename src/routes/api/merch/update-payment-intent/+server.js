import { json } from '@sveltejs/kit';
import { updateMerchPaymentIntent } from '#lib/server/merch';
import { enforceRateLimit, readJsonBody } from '#lib/server/security';

export const POST = async (event) => {
	const limited = enforceRateLimit(event, {
		name: 'merch-payment-update',
		limit: 30,
		windowMs: 10 * 60 * 1000
	});
	if (limited) return limited;
	const parsedBody = await readJsonBody(event.request, { maxBytes: 64 * 1024 });
	if (!parsedBody.ok) return json({ error: parsedBody.error }, { status: parsedBody.status });
	const payload = parsedBody.value;
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		return json({ error: 'Invalid JSON payload.' }, { status: 400 });
	}

	try {
		const result = await updateMerchPaymentIntent({
			requestUrl: event.url,
			paymentIntentId: payload?.paymentIntentId,
			clientSecret: payload?.clientSecret,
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
			notes: payload?.notes || ''
		});

		if (!result?.ok) {
			const status = result?.status === 502 ? 503 : result?.status || 400;
			return json(
				{
					ok: false,
					code: result?.code || (status === 503 ? 'service_unavailable' : 'payment_update_error'),
					retryable: result?.retryable ?? status === 503,
					error: result?.error || 'Unable to update payment intent.',
					quote: result?.quote || null
				},
				{ status }
			);
		}

		return json({
			ok: true,
			paymentIntentId: result.paymentIntentId,
			clientSecret: result.clientSecret,
			amountCents: result.amountCents,
			currency: result.currency || 'usd',
			quoteVersion: result.quoteVersion,
			quoteExpiresAt: result.quoteExpiresAt,
			quoteToken: result.quoteToken || null,
			returnUrl: result.returnUrl || null
		});
	} catch (error) {
		console.error('Merch payment intent update error', error);
		return json(
			{
				ok: false,
				code: 'service_unavailable',
				retryable: true,
				error: 'Unable to update payment intent.'
			},
			{ status: 503 }
		);
	}
};
