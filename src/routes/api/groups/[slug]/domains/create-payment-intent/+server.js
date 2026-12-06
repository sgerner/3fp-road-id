import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import {
	buildCustomDomainIngressUnavailableMessage,
	createDomainPaymentIntentForGroup,
	isCustomDomainIngressEnabled,
	resolveDomainRouteErrorStatus
} from '#lib/server/groupSiteDomains';
import { readJsonBody } from '#lib/server/security';
import { getStripePublishableKey } from '#lib/server/stripe';

export async function POST({ cookies, params, request, url }) {
	const auth = await requireGroupSiteManager({ cookies, groupSlug: params.slug || '' });
	if (!auth.ok) return json({ error: auth.error }, { status: auth.status });

	const bodyResult = await readJsonBody(request, { maxBytes: 64 * 1024 });
	if (!bodyResult.ok) return json({ error: bodyResult.error }, { status: bodyResult.status });
	if (!isCustomDomainIngressEnabled()) {
		return json(
			{ error: buildCustomDomainIngressUnavailableMessage(auth.group, url) },
			{ status: 503 }
		);
	}
	const payload = bodyResult.value && typeof bodyResult.value === 'object' ? bodyResult.value : {};
	try {
		const result = await createDomainPaymentIntentForGroup({
			serviceSupabase: auth.serviceSupabase,
			group: auth.group,
			userId: auth.userId,
			payload,
			url
		});
		if (!result?.ok) {
			return json(
				{ error: result?.error || 'Unable to create domain payment intent.' },
				{ status: result?.status || 400 }
			);
		}
		return json({
			ok: true,
			clientSecret: result.clientSecret,
			paymentIntentId: result.paymentIntentId,
			connectedAccountId: result.connectedAccountId,
			returnUrl: result.returnUrl,
			publishableKey: getStripePublishableKey(),
			order: result.order || null
		});
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to create domain payment intent.' },
			{ status: resolveDomainRouteErrorStatus(error, 500) }
		);
	}
}
