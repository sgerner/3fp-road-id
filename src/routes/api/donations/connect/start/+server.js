import { isRedirect, json, redirect } from '@sveltejs/kit';
import {
	appendConnectStatusParams,
	buildConnectReturnPath,
	checkGroupStripeDisconnectAllowed,
	createConnectStateToken,
	getGroupDonationAccount,
	requireGroupDonationManager,
	requireMainDonationManager
} from '#lib/server/donations';
import { getStripeConnectClientId, resolvePublicBaseUrl } from '#lib/server/stripe';

export const GET = async ({ url, cookies }) => {
	const recipientType = (url.searchParams.get('recipient') || 'main').toLowerCase();
	const groupSlug = (url.searchParams.get('group') || '').trim();
	const returnTo = (url.searchParams.get('return_to') || '').trim();

	let auth = null;
	let target = null;
	if (recipientType === 'group') {
		auth = await requireGroupDonationManager(cookies, groupSlug);
		target = { type: 'group', slug: groupSlug, returnTo };
	} else {
		auth = await requireMainDonationManager(cookies);
		target = { type: 'main' };
	}

	if (!auth?.ok || !('userId' in auth)) {
		return json(
			{ error: auth?.error || 'Authentication failed.' },
			{ status: auth?.status || 401 }
		);
	}

	if (recipientType === 'group' && 'group' in auth) {
		try {
			const existingAccount = await getGroupDonationAccount(auth.group);
			if (existingAccount?.stripe_account_id && existingAccount?.charges_enabled === true) {
				const guard = await checkGroupStripeDisconnectAllowed(auth.group);
				if (!guard.can_disconnect) {
					const returnPath = buildConnectReturnPath(target);
					throw redirect(
						303,
						appendConnectStatusParams(returnPath, 'error', 'active_membership_billing')
					);
				}
			}
		} catch (error) {
			if (isRedirect(error)) throw error;
			return json(
				{
					error:
						error instanceof Error ? error.message : 'Unable to verify membership billing state.'
				},
				{ status: 500 }
			);
		}
	}

	const baseUrl = resolvePublicBaseUrl(url);
	if (!baseUrl) {
		return json({ error: 'PUBLIC_URL_BASE is not configured.' }, { status: 500 });
	}

	let clientId = '';
	try {
		clientId = getStripeConnectClientId();
	} catch (error) {
		return json(
			{
				error: error instanceof Error ? error.message : 'Stripe Connect client id is missing.'
			},
			{ status: 500 }
		);
	}

	const redirectUri = `${baseUrl}/api/donations/connect/callback`;
	const state = createConnectStateToken(target, auth.userId);
	const params = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		scope: 'read_write',
		redirect_uri: redirectUri,
		state
	});

	throw redirect(303, `https://connect.stripe.com/oauth/authorize?${params.toString()}`, {
		external: ['https://connect.stripe.com']
	});
};
