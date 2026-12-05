import { getPublicMerchCatalog } from '#lib/server/merch';
import { resolveVerifiedSession } from '#lib/server/session';
import { resolveStripePublishableKey } from '#lib/server/stripe';

export const load = async ({ cookies, url }) => {
	let catalog = null;
	let loadError = '';
	try {
		catalog = await getPublicMerchCatalog('main');
	} catch (error) {
		loadError = error?.message || 'Failed to load checkout settings.';
	}

	const canCheckout = catalog?.canCheckout === true;
	const { user } = await resolveVerifiedSession(cookies);
	return {
		loadError,
		canceled: url.searchParams.get('canceled') === '1',
		store: catalog?.store ?? null,
		taxSettings: catalog?.taxSettings ?? { mode: 'none', flat_rate_bps: 0, notes: '' },
		fulfillmentMethods: catalog?.fulfillmentMethods ?? [],
		canCheckout,
		printfulFulfillmentAvailable: catalog ? catalog.printfulFulfillmentAvailable !== false : true,
		publishableKey: canCheckout ? resolveStripePublishableKey() : '',
		connectedAccountId: canCheckout
			? String(catalog?.stripeAccount?.stripe_account_id || '').trim()
			: '',
		user: user
			? {
					id: user.id,
					email: user.email || ''
				}
			: null
	};
};
