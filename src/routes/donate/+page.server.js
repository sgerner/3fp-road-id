import {
	ANONYMITY_NOTICE,
	GROUP_TAX_NOTICE,
	MAIN_ORG_TAX_NOTICE,
	isFlagshipGroupSlug,
	resolveDonationGroupSlug,
	resolveDonationPrefill
} from '#lib/donations/constants';
import { getDonationRecipient } from '#lib/server/donations';
import { resolveVerifiedSession } from '#lib/server/session';
import { resolveStripePublishableKey } from '#lib/server/stripe';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async ({ url, cookies }) => {
	const rawGroupSlug = resolveDonationGroupSlug(url.searchParams);
	const groupSlug = isFlagshipGroupSlug(rawGroupSlug) ? '' : rawGroupSlug;
	const recipientType = groupSlug ? 'group' : 'main';
	const prefill = resolveDonationPrefill(url.searchParams);

	let isAdmin = false;
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (accessToken && user?.id) {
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

	let recipient = null;
	let loadError = '';
	try {
		recipient = await getDonationRecipient({ recipientType, groupSlug });
	} catch (error) {
		loadError = error?.message || 'Unable to load donation recipient.';
	}

	if (!recipient && !loadError) {
		loadError = 'Unable to load donation recipient.';
	}

	const donationAccount = recipient?.donationAccount || null;
	const claimed = recipient?.type === 'group' ? Boolean(recipient?.claimed) : true;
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
		taxNotice: recipient?.type === 'group' ? GROUP_TAX_NOTICE : MAIN_ORG_TAX_NOTICE,
		anonymityNotice: ANONYMITY_NOTICE,
		canceled: url.searchParams.get('canceled') === '1',
		stripeStatus: url.searchParams.get('stripe') || '',
		stripeReason: url.searchParams.get('reason') || '',
		showManageMain: recipientType === 'main' && isAdmin,
		isAdmin
	};
};
