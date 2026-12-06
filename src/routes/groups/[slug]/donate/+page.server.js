import { error, redirect } from '@sveltejs/kit';
import {
	ANONYMITY_NOTICE,
	GROUP_TAX_NOTICE,
	isFlagshipGroupSlug,
	resolveDonationPrefill
} from '#lib/donations/constants';
import { getDonationRecipient } from '#lib/server/donations';
import { resolveStripePublishableKey } from '#lib/server/stripe';

export const load = async ({ params, url }) => {
	const groupSlug = String(params.slug || '').trim();
	if (isFlagshipGroupSlug(groupSlug)) {
		const forwarded = new URLSearchParams(url.searchParams);
		for (const key of ['group', 'groupSlug', 'g']) {
			if (isFlagshipGroupSlug(forwarded.get(key))) {
				forwarded.delete(key);
			}
		}
		const query = forwarded.toString();
		throw redirect(308, query ? `/donate?${query}` : '/donate');
	}

	const prefill = resolveDonationPrefill(url.searchParams);

	let recipient = null;
	let loadError = '';
	try {
		recipient = await getDonationRecipient({ recipientType: 'group', groupSlug });
	} catch (err) {
		if (err?.message === 'Group not found.') {
			throw error(404, 'Group not found.');
		}
		loadError = err?.message || 'Unable to load donation recipient.';
	}

	if (!recipient && !loadError) {
		loadError = 'Unable to load donation recipient.';
	}

	const donationAccount = recipient?.donationAccount || null;
	const claimed = Boolean(recipient?.claimed);
	const donationEnabled = Boolean(
		claimed && donationAccount?.stripe_account_id && donationAccount?.charges_enabled === true
	);
	const publishableKey = donationEnabled ? resolveStripePublishableKey() : '';
	const connectedAccountId = donationEnabled
		? String(donationAccount?.stripe_account_id || '').trim()
		: '';

	return {
		loadError,
		groupSlug,
		prefill,
		publishableKey,
		connectedAccountId,
		recipient: recipient
			? {
					type: recipient.type,
					label: recipient.label,
					group: recipient.group
						? {
								id: recipient.group.id,
								slug: recipient.group.slug,
								name: recipient.group.name,
								is_published: recipient.group.is_published !== false
							}
						: null,
					donationEnabled,
					claimed,
					accountConnected: Boolean(donationAccount?.stripe_account_id),
					accountReady: donationAccount?.charges_enabled === true,
					accountEmail: donationAccount?.stripe_account_email || '',
					connectedAt: donationAccount?.connected_at || null
				}
			: null,
		taxNotice: GROUP_TAX_NOTICE,
		anonymityNotice: ANONYMITY_NOTICE,
		canceled: url.searchParams.get('canceled') === '1',
		stripeStatus: url.searchParams.get('stripe') || '',
		stripeReason: url.searchParams.get('reason') || '',
		showManageMain: false,
		isAdmin: false
	};
};
