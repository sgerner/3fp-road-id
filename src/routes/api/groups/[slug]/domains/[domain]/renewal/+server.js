import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import {
	resolveDomainRouteErrorStatus,
	setDomainAutoRenewForGroup
} from '#lib/server/groupSiteDomains';
import { readJsonBody } from '#lib/server/security';

export async function PATCH({ cookies, params, request }) {
	const auth = await requireGroupSiteManager({ cookies, groupSlug: params.slug || '' });
	if (!auth.ok) return json({ error: auth.error }, { status: auth.status });

	const bodyResult = await readJsonBody(request, { maxBytes: 16 * 1024 });
	if (!bodyResult.ok) return json({ error: bodyResult.error }, { status: bodyResult.status });
	const payload = bodyResult.value && typeof bodyResult.value === 'object' ? bodyResult.value : {};
	try {
		const domain = await setDomainAutoRenewForGroup({
			serviceSupabase: auth.serviceSupabase,
			groupId: auth.group.id,
			domain: params.domain || '',
			autoRenew: payload?.autoRenew === true
		});
		return json({ data: { domain } });
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to update auto-renew.' },
			{ status: resolveDomainRouteErrorStatus(error, 400) }
		);
	}
}
