import { redirect } from '@sveltejs/kit';
import { deriveMicrositeCapabilities } from '#lib/microsites/capabilities';

export const load = async ({ parent }) => {
	const { site } = await parent();
	const capabilities =
		site?.capabilities && typeof site.capabilities.canAccessJoinPage === 'boolean'
			? site.capabilities
			: deriveMicrositeCapabilities(site);
	if (!capabilities.canAccessJoinPage) {
		throw redirect(307, site?.basePath || '/');
	}
	return {
		site
	};
};
