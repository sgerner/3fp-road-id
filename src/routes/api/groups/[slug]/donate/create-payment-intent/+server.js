import { createDonationPaymentIntentHandler } from '#lib/server/donationRoutes.js';

export const POST = createDonationPaymentIntentHandler({
	rateLimitName: 'group-donation-payment-create',
	errorLabel: 'Group donation payment intent error',
	resolveRecipient: (event) => ({
		recipientType: 'group',
		groupSlug: event.params.slug
	})
});
