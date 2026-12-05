import { error, redirect } from '@sveltejs/kit';
import { buildMicrositeChildHref } from '#lib/microsites/capabilities.js';
import { groupSitePageBySlug, normalizeGroupSitePageSlug } from '#lib/microsites/pages.js';

export const load = async ({ parent, params, url }) => {
	const data = await parent();
	if (normalizeGroupSitePageSlug(params.pageSlug) === 'news') {
		throw redirect(308, `${buildMicrositeChildHref(data.site?.basePath, '/updates')}${url.search}`);
	}
	const currentPage = groupSitePageBySlug(data.site?.siteConfig?.site_pages, params.pageSlug);
	if (!currentPage || currentPage.is_home) throw error(404, 'Website page not found.');
	return { ...data, currentPage };
};
