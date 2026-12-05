import { handleStripeFinancialConnectionsRefreshWebhook } from '#lib/server/groupAccounting';
import { json } from '@sveltejs/kit';
import * as env from '$app/env/private';
import {
	finalizeDonationByPaymentIntentId,
	finalizeDonationBySessionId
} from '#lib/server/donations';
import {
	finalizeDomainOrderByCheckoutSessionId,
	finalizeDomainOrderByPaymentIntentId,
	syncDomainPaymentMethodFromStripeEvent
} from '#lib/server/groupSiteDomains';
import {
	STRIPE_MERCH_REFUND_WEBHOOK_EVENTS,
	finalizeMerchOrderByPaymentIntentId,
	finalizeMerchOrderBySessionId,
	reconcileMerchStripeRefundEvent
} from '#lib/server/merch';
import { handleMembershipStripeEvent } from '#lib/server/memberships';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { getStripeClient } from '#lib/server/stripe';
import { enforceRateLimit, readRawBody } from '#lib/server/security';

function evaluateMerchWebhookRetry(
	merchResult,
	merchError,
	{ isMerchContext = false, otherMatched = false } = {}
) {
	if (merchError) {
		if (otherMatched && !isMerchContext) {
			return { retry: false, error: null };
		}
		return {
			retry: true,
			error: merchError?.message || 'Merch webhook reconciliation threw an unexpected error.'
		};
	}
	if (!merchResult) return { retry: false, error: null };

	const relevantToMerch = isMerchContext || merchResult.matched === true;
	if (!relevantToMerch) return { retry: false, error: null };
	if (otherMatched && !isMerchContext && !merchResult.ok && merchResult.status >= 500) {
		return { retry: false, error: null };
	}

	if (merchResult.retryable === true) {
		return {
			retry: true,
			error:
				merchResult.sideEffectError ||
				merchResult.error ||
				'Merch order reconciliation or side effects are incomplete.'
		};
	}

	if (
		merchResult.ok &&
		(merchResult.paid || merchResult.refunded) &&
		merchResult.sideEffectsComplete === false
	) {
		return {
			retry: true,
			error: merchResult.sideEffectError || 'Merch order side effects did not complete.'
		};
	}

	if (!merchResult.ok && merchResult.retryable !== false) {
		return {
			retry: true,
			error: merchResult.error || 'Merch order reconciliation failed.'
		};
	}

	if (isMerchContext && !merchResult.ok && merchResult.status === 404) {
		return {
			retry: true,
			error: 'Merch order record is not yet bound for this Stripe event.'
		};
	}

	return { retry: false, error: null };
}

async function safelyFinalizeSession(
	sessionId,
	fetchImpl,
	isDomainContext = false,
	stripeEventAccountId = null
) {
	let donationResult = null;
	let merchResult = null;
	let merchError = null;
	let domainResult = null;
	/** @type {any} */
	let domainError = null;
	try {
		donationResult = await finalizeDonationBySessionId(sessionId, fetchImpl);
	} catch (error) {
		console.error('Donation finalize webhook error', error);
	}
	try {
		merchResult = await finalizeMerchOrderBySessionId(sessionId, fetchImpl);
	} catch (error) {
		merchError = error;
		console.error('Merch finalize webhook error', error);
	}
	try {
		const serviceSupabase = createServiceSupabaseClient();
		if (serviceSupabase) {
			domainResult = await finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase,
				sessionId,
				stripeEventAccountId,
				fetch: fetchImpl
			});
		} else if (isDomainContext) {
			domainError = new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
		}
	} catch (error) {
		domainError = error;
		console.error('Domain order finalize webhook error', error);
	}
	return {
		donationMatched: donationResult?.ok === true,
		merchMatched: merchResult?.ok === true || merchResult?.matched === true,
		merchResult,
		merchError,
		domainMatched: domainResult?.matched === true,
		domainError
	};
}

/**
 * @param {string} paymentIntentId
 * @param {typeof globalThis.fetch} [fetchImpl]
 * @param {any} [eventObject]
 */
async function safelyFinalizePaymentIntent(
	paymentIntentId,
	fetchImpl,
	eventObject = null,
	isDomainContext = false,
	stripeEventAccountId = null
) {
	let donationMatched = false;
	let merchMatched = false;
	let merchResult = null;
	let merchError = null;
	let domainMatched = false;
	/** @type {any} */
	let domainError = null;
	try {
		const donationResult = await finalizeDonationByPaymentIntentId(paymentIntentId, fetchImpl);
		donationMatched = donationResult?.ok === true;
	} catch (error) {
		console.error('Donation finalize payment intent webhook error', error);
	}
	try {
		const metadataContext = String(eventObject?.metadata?.context || '')
			.trim()
			.toLowerCase();
		const fallbackOrderId =
			metadataContext === 'merch_order' || !metadataContext
				? eventObject?.metadata?.order_id || ''
				: '';
		merchResult = await finalizeMerchOrderByPaymentIntentId(paymentIntentId, fetchImpl, {
			fallbackOrderId
		});
		merchMatched = merchResult?.ok === true || merchResult?.matched === true;
	} catch (error) {
		merchError = error;
		console.error('Merch finalize payment intent webhook error', error);
	}
	try {
		const serviceSupabase = createServiceSupabaseClient();
		if (serviceSupabase) {
			const domainResult = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase,
				paymentIntentId,
				stripeEventAccountId,
				fetch: fetchImpl
			});
			domainMatched = domainResult?.matched === true;
		} else if (isDomainContext) {
			domainError = new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
		}
	} catch (error) {
		domainError = error;
		console.error('Domain finalize payment intent webhook error', error);
	}
	return { donationMatched, merchMatched, merchResult, merchError, domainMatched, domainError };
}

export const POST = async (requestEvent) => {
	const { request, fetch } = requestEvent;
	try {
		const limited = enforceRateLimit(requestEvent, {
			name: 'stripe-webhook',
			limit: 300,
			windowMs: 60 * 1000
		});
		if (limited) return limited;

		const webhookSecrets = [
			env.STRIPE_WEBHOOK_SECRET || '',
			env.STRIPE_CONNECT_WEBHOOK_SECRET || ''
		].filter(Boolean);
		if (!webhookSecrets.length) {
			return json(
				{ error: 'STRIPE_WEBHOOK_SECRET (or STRIPE_CONNECT_WEBHOOK_SECRET) is not configured.' },
				{ status: 500 }
			);
		}

		const signature = request.headers.get('stripe-signature') || '';
		if (!signature) {
			return json({ error: 'Missing Stripe signature header.' }, { status: 400 });
		}

		const rawBodyResult = await readRawBody(request, { maxBytes: 2 * 1024 * 1024 });
		if (!rawBodyResult.ok) {
			return json({ error: rawBodyResult.error }, { status: rawBodyResult.status });
		}
		const rawBody = rawBodyResult.value;
		const stripe = getStripeClient();

		let event = null;
		let verified = false;
		for (const candidateSecret of webhookSecrets) {
			try {
				event = stripe.webhooks.constructEvent(rawBody, signature, candidateSecret);
				verified = true;
				break;
			} catch {
				// Try next configured webhook secret.
			}
		}
		if (!verified || !event) {
			return json({ error: 'Invalid webhook signature.' }, { status: 400 });
		}

		const merchRefundEventTypes = new Set(STRIPE_MERCH_REFUND_WEBHOOK_EVENTS);
		const handledEventTypes = new Set([
			'financial_connections.account.refreshed_transactions',
			'checkout.session.completed',
			'checkout.session.async_payment_succeeded',
			'checkout.session.expired',
			'payment_intent.succeeded',
			'payment_intent.payment_failed',
			'payment_intent.canceled',
			...STRIPE_MERCH_REFUND_WEBHOOK_EVENTS,
			'invoice.paid',
			'invoice.payment_failed',
			'customer.subscription.updated',
			'customer.subscription.deleted',
			'customer.updated',
			'payment_method.attached',
			'setup_intent.succeeded'
		]);
		if (!handledEventTypes.has(event.type)) {
			return json({ received: true, ignored: true });
		}

		if (
			event.type === 'checkout.session.completed' ||
			event.type === 'checkout.session.async_payment_succeeded' ||
			event.type === 'checkout.session.expired'
		) {
			const sessionObj = event?.data?.object;
			const sessionId = sessionObj?.id;
			if (sessionId) {
				const metadataContext = String(sessionObj?.metadata?.context || '')
					.trim()
					.toLowerCase();
				const isMerchContext = metadataContext === 'merch_order';
				const isDomainSession = metadataContext === 'group_site_domain_order';
				const matchResult = await safelyFinalizeSession(
					sessionId,
					fetch,
					isDomainSession,
					event?.account || null
				);
				let membershipMatched = false;
				try {
					const membershipResult = await handleMembershipStripeEvent(event, fetch);
					if (
						membershipResult?.matched &&
						membershipResult?.ok === false &&
						membershipResult?.retryable !== false
					) {
						return json(
							{ error: membershipResult.error || 'Webhook processing failed.' },
							{ status: 500 }
						);
					}
					membershipMatched = membershipResult?.ok === true && membershipResult?.matched === true;
				} catch (error) {
					console.error('Membership checkout webhook error', {
						id: event.id,
						type: event.type,
						account: event.account || null,
						message: error?.message || 'Unknown error'
					});
					return json({ error: 'Webhook processing failed.' }, { status: 500 });
				}

				const otherMatched =
					matchResult.donationMatched || matchResult.domainMatched || membershipMatched;
				if (
					Number(/** @type {any} */ (matchResult.merchError)?.status) === 503 &&
					(isMerchContext || !otherMatched)
				) {
					return json(
						{
							error:
								matchResult.merchError?.message ||
								'Durable merch checkout or refund coordination is unavailable.'
						},
						{ status: 503 }
					);
				}
				const merchRetry = evaluateMerchWebhookRetry(
					matchResult.merchResult,
					matchResult.merchError,
					{
						isMerchContext,
						otherMatched
					}
				);
				if (merchRetry.retry) {
					return json({ error: merchRetry.error }, { status: 500 });
				}

				if (
					matchResult.domainError &&
					(isDomainSession ||
						(!matchResult.donationMatched && !matchResult.merchMatched && !membershipMatched))
				) {
					throw matchResult.domainError;
				}

				if (
					!matchResult.donationMatched &&
					!matchResult.merchMatched &&
					!matchResult.domainMatched &&
					!membershipMatched
				) {
					console.warn('Stripe webhook session did not match donation or merch records', {
						sessionId,
						eventType: event.type
					});
				}
			}
		}

		if (event.type === 'financial_connections.account.refreshed_transactions') {
			const serviceSupabase = createServiceSupabaseClient();
			if (!serviceSupabase)
				return json({ error: 'Service role is not configured.' }, { status: 500 });
			await handleStripeFinancialConnectionsRefreshWebhook(serviceSupabase, event);
		}

		if (
			event.type === 'payment_intent.succeeded' ||
			event.type === 'payment_intent.payment_failed' ||
			event.type === 'payment_intent.canceled'
		) {
			const paymentIntentObj = event?.data?.object;
			const paymentIntentId = paymentIntentObj?.id;
			if (paymentIntentId) {
				const metadataContext = String(paymentIntentObj?.metadata?.context || '')
					.trim()
					.toLowerCase();
				const isMerchContext = metadataContext === 'merch_order';
				const isDomainIntent = metadataContext === 'group_site_domain_order';
				const matchResult = await safelyFinalizePaymentIntent(
					paymentIntentId,
					fetch,
					paymentIntentObj,
					isDomainIntent,
					event?.account || null
				);
				let membershipMatched = false;
				try {
					const membershipResult = await handleMembershipStripeEvent(event, fetch);
					if (
						membershipResult?.matched &&
						membershipResult?.ok === false &&
						membershipResult?.retryable !== false
					) {
						return json(
							{ error: membershipResult.error || 'Webhook processing failed.' },
							{ status: 500 }
						);
					}
					membershipMatched = membershipResult?.ok === true && membershipResult?.matched === true;
				} catch (error) {
					console.error('Membership payment intent webhook error', {
						id: event.id,
						type: event.type,
						account: event.account || null,
						message: error?.message || 'Unknown error'
					});
					return json({ error: 'Webhook processing failed.' }, { status: 500 });
				}

				const otherMatched =
					matchResult.donationMatched || matchResult.domainMatched || membershipMatched;
				if (
					Number(/** @type {any} */ (matchResult.merchError)?.status) === 503 &&
					(isMerchContext || !otherMatched)
				) {
					return json(
						{
							error:
								matchResult.merchError?.message ||
								'Durable merch checkout or refund coordination is unavailable.'
						},
						{ status: 503 }
					);
				}
				const merchRetry = evaluateMerchWebhookRetry(
					matchResult.merchResult,
					matchResult.merchError,
					{
						isMerchContext,
						otherMatched
					}
				);
				if (merchRetry.retry) {
					return json({ error: merchRetry.error }, { status: 500 });
				}

				if (
					matchResult.domainError &&
					(isDomainIntent ||
						(!matchResult.donationMatched && !matchResult.merchMatched && !membershipMatched))
				) {
					throw matchResult.domainError;
				}

				if (
					!matchResult.donationMatched &&
					!matchResult.merchMatched &&
					!matchResult.domainMatched &&
					!membershipMatched
				) {
					console.warn('Stripe webhook payment intent did not match donation or merch records', {
						paymentIntentId,
						eventType: event.type
					});
				}
			}
		}

		if (merchRefundEventTypes.has(event.type)) {
			const dataObject = event?.data?.object;
			const refundMetadata = dataObject?.metadata || {};
			const refundMetadataContext = String(refundMetadata.context || '')
				.trim()
				.toLowerCase();
			const isDomainRefundContext = refundMetadataContext.startsWith('group_site_domain_order');
			const isMerchContext =
				refundMetadataContext === 'merch_order' ||
				Boolean(refundMetadata.merch_refund_id) ||
				(Boolean(refundMetadata.order_id) && !isDomainRefundContext);
			let refundResult = null;
			let refundError = null;
			if (!isDomainRefundContext) {
				try {
					refundResult = await reconcileMerchStripeRefundEvent(event, {
						fetchImpl: fetch
					});
				} catch (err) {
					refundError = err;
					console.error('Merch refund webhook error', err);
				}
			}
			if (Number(/** @type {any} */ (refundError)?.status) === 503) {
				return json(
					{ error: refundError?.message || 'Durable refund coordination is unavailable.' },
					{ status: 503 }
				);
			}
			const merchRetry = evaluateMerchWebhookRetry(refundResult, refundError, {
				isMerchContext,
				otherMatched: false
			});
			if (merchRetry.retry) {
				return json({ error: merchRetry.error }, { status: 500 });
			}
		}

		if (
			event.type === 'invoice.paid' ||
			event.type === 'invoice.payment_failed' ||
			event.type === 'customer.subscription.updated' ||
			event.type === 'customer.subscription.deleted'
		) {
			try {
				// For customer.subscription.deleted, handleMembershipStripeEvent idempotently
				// clears group_membership_billing.stripe_subscription_id when it matches the stored id.
				const membershipResult = await handleMembershipStripeEvent(event, fetch);
				if (
					membershipResult?.matched &&
					membershipResult?.ok === false &&
					membershipResult?.retryable !== false
				) {
					return json(
						{ error: membershipResult.error || 'Webhook processing failed.' },
						{ status: 500 }
					);
				}
			} catch (error) {
				console.error('Membership invoice/subscription webhook error', {
					id: event.id,
					type: event.type,
					account: event.account || null,
					message: error?.message || 'Unknown error'
				});
				return json({ error: 'Webhook processing failed.' }, { status: 500 });
			}
		}

		if (
			event.type === 'customer.updated' ||
			event.type === 'payment_method.attached' ||
			event.type === 'setup_intent.succeeded'
		) {
			const serviceSupabase = createServiceSupabaseClient();
			if (!serviceSupabase) {
				return json({ error: 'SUPABASE_SERVICE_ROLE_KEY is not configured.' }, { status: 500 });
			}
			await syncDomainPaymentMethodFromStripeEvent({
				serviceSupabase,
				event
			});
		}

		return json({ received: true });
	} catch (error) {
		console.error('Stripe webhook unhandled error', error);
		const status = Number(/** @type {any} */ (error)?.status) === 503 ? 503 : 500;
		return json({ error: error?.message || 'Webhook processing failed.' }, { status });
	}
};
