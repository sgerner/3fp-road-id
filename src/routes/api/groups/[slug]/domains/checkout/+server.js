import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import {
	buildCustomDomainIngressUnavailableMessage,
	createDomainCheckoutForGroup,
	isCustomDomainIngressEnabled,
	resolveDomainRouteErrorStatus
} from '#lib/server/groupSiteDomains';
import { readJsonBody } from '#lib/server/security';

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
		const result = await createDomainCheckoutForGroup({
			serviceSupabase: auth.serviceSupabase,
			group: auth.group,
			userId: auth.userId,
			payload,
			url
		});
		return json({ data: result });
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to create domain checkout.' },
			{ status: resolveDomainRouteErrorStatus(error, 500) }
		);
	}
}
