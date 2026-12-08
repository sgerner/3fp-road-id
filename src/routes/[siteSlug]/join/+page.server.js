import { redirect } from '@sveltejs/kit';
import { deriveMicrositeCapabilities } from '#lib/microsites/capabilities';

export const load = async ({ parent }) => {
	const { site } = await parent();
	const capabilities = site?.capabilities || deriveMicrositeCapabilities(site);
	if (site?.siteConfig?.sections?.join === false || !capabilities.hasFollowOptions) {
		throw redirect(307, site?.basePath || '/');
	}
	return {
		site
	};
};
