import { normalizeLawStatusFilter } from '#lib/laws/safePassingLaws.js';

/** @param {{ url: URL }} event */
export function load({ url }) {
	const initialQuery = (url.searchParams.get('q') || '').trim().slice(0, 160);
	const initialStatus = normalizeLawStatusFilter(url.searchParams.get('status'));

	return {
		initialQuery,
		initialStatus,
		canEdit: false,
		isProtectedCatalogArticle: true,
		article: {
			id: null,
			slug: 'safe-passing-laws',
			title: 'State Safe-Passing Laws',
			category_slug: 'education',
			category_name: 'Education'
		}
	};
}
