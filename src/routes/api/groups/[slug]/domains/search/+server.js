import { json } from '@sveltejs/kit';
import { requireGroupSiteManager } from '#lib/server/groupSiteAuth';
import { resolveDomainRouteErrorStatus, searchDomainsForGroup } from '#lib/server/groupSiteDomains';
import { readJsonBody } from '#lib/server/security';

export async function POST({ cookies, params, request }) {
	const auth = await requireGroupSiteManager({ cookies, groupSlug: params.slug || '' });
	if (!auth.ok) return json({ error: auth.error }, { status: auth.status });

	const bodyResult = await readJsonBody(request, { maxBytes: 16 * 1024 });
	if (!bodyResult.ok) return json({ error: bodyResult.error }, { status: bodyResult.status });
	const payload = bodyResult.value && typeof bodyResult.value === 'object' ? bodyResult.value : {};
	try {
		const results = await searchDomainsForGroup({
			query: payload?.query || '',
			group: auth.group
		});
		return json({ data: { results } });
	} catch (error) {
		return json(
			{ error: error?.message || 'Unable to search domains.' },
			{ status: resolveDomainRouteErrorStatus(error, 400) }
		);
	}
}
