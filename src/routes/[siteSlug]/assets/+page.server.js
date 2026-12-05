import { parseMicrositeResourceFilterState } from '#lib/microsites/capabilities';

export const load = async ({ parent, url }) => {
	const { site } = await parent();
	const initialFilters = parseMicrositeResourceFilterState(url?.searchParams);
	return {
		site,
		basePath: site.basePath || '',
		initialPanel: initialFilters.panel,
		initialQuery: initialFilters.query
	};
};
