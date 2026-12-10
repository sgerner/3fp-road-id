import { createDonationPaymentIntentHandler } from '#lib/server/donationRoutes.js';

export const POST = createDonationPaymentIntentHandler({
	rateLimitName: 'donation-payment-create',
	errorLabel: 'Donation payment intent error'
});
