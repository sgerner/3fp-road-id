import { parseGroupAssetSearchParams } from '#lib/groups/assets';

export const load = async ({ parent, url }) => {
	const { site } = await parent();
	const { category, q } = parseGroupAssetSearchParams(url?.searchParams, {
		defaultCategory: 'all',
		allowedCategories: ['all', 'files', 'links']
	});
	return {
		site,
		basePath: site.basePath || '',
		category,
		q
	};
};
