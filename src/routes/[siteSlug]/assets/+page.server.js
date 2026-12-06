import { parseGroupAssetSearchParams } from '#lib/groups/assets';
import { parseMicrositeResourceFilterState } from '#lib/microsites/capabilities';

export const load = async ({ parent, url }) => {
	const { site } = await parent();
	const parsed = parseGroupAssetSearchParams(url?.searchParams, {
		defaultCategory: 'all',
		allowedCategories: ['all', 'files', 'links']
	});
	const initialFilters = parseMicrositeResourceFilterState(url?.searchParams);
	const panel = parsed.hasExplicitCategory ? parsed.category : initialFilters.panel;
	const query = parsed.q || initialFilters.query;
	return {
		site,
		basePath: site.basePath || '',
		initialPanel: /** @type {'all' | 'files' | 'links'} */ (panel),
		initialQuery: query,
		category: panel,
		q: query
	};
};
