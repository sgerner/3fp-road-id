import {
	BIKE_MAP_ERRORS_CATEGORY_NAME,
	BIKE_MAP_ERRORS_CATEGORY_SLUG,
	BIKE_MAP_ERRORS_SLUG
} from '#lib/server/learnCatalog.js';

/** @type {import('./$types').PageServerLoad} */
export const load = async () => {
	return {
		article: {
			slug: BIKE_MAP_ERRORS_SLUG,
			title: 'How to spot and report bike map errors',
			category_slug: BIKE_MAP_ERRORS_CATEGORY_SLUG,
			category_name: BIKE_MAP_ERRORS_CATEGORY_NAME
		},
		isProtectedCatalogArticle: true,
		canEdit: false
	};
};
