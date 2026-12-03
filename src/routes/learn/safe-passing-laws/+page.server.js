import { THREE_FEET_LAWS, resolveLawJurisdiction } from '#lib/microsites/laws.js';
import {
	SAFE_PASSING_LAWS_CATEGORY_NAME,
	SAFE_PASSING_LAWS_CATEGORY_SLUG,
	SAFE_PASSING_LAWS_SLUG
} from '#lib/server/learnCatalog.js';
import { normalizeCountryCode, resolveVisitorLocation } from '#lib/server/visitorLocation.js';

/** @type {import('./$types').PageServerLoad} */
export const load = async (event) => {
	const { locals, url, setHeaders } = event;
	const visitorLocation = locals?.visitorLocation ?? (await resolveVisitorLocation(event));
	const country = normalizeCountryCode(visitorLocation?.country);

	let visitorStateCode = '';
	let visitorLocationLabel = '';

	if (!country || country === 'US') {
		const candidateRegion = visitorLocation?.stateRegion || visitorLocation?.region || '';
		const matchedLaw = resolveLawJurisdiction(candidateRegion, THREE_FEET_LAWS);
		if (matchedLaw) {
			visitorStateCode = matchedLaw.stateCode;
			visitorLocationLabel = visitorLocation?.label || matchedLaw.state;
			setHeaders({ 'cache-control': 'private, no-store' });
		}
	}

	return {
		visitorStateCode,
		visitorLocationLabel,
		siteOrigin: url.origin,
		article: {
			slug: SAFE_PASSING_LAWS_SLUG,
			title: 'State Safe-Passing Laws',
			category_slug: SAFE_PASSING_LAWS_CATEGORY_SLUG,
			category_name: SAFE_PASSING_LAWS_CATEGORY_NAME
		},
		isProtectedCatalogArticle: true,
		canEdit: false
	};
};
