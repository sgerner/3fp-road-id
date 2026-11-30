import { error, redirect } from '@sveltejs/kit';
import { buildMicrositeRedirectLocation, loadGroupMicrosite } from '#lib/server/groupSites';

export const load = async (event) => {
	const { params, fetch, url, locals, setHeaders } = event;
	const publicPathname = locals?.micrositePublicPathname || url.pathname;
	const isHostMounted = Boolean(locals?.micrositeSlug);
	/** @type {Record<string, any>} */
	const extraEvent = event;
	const site = await loadGroupMicrosite({
		siteSlug: params.siteSlug,
		fetch,
		url,
		publicPathname,
		isHostMounted,
		supabaseClient: extraEvent.supabaseClient ?? null
	});

	if (site?.redirectMicrositeSlug) {
		throw redirect(
			308,
			buildMicrositeRedirectLocation(site.redirectMicrositeSlug, publicPathname, url.search)
		);
	}

	if (!site) {
		throw error(404, 'Microsite not found.');
	}

	setHeaders({
		'cache-control': 'public, max-age=120, s-maxage=300, stale-while-revalidate=3600'
	});

	return {
		isMicrosite: true,
		site
	};
};
