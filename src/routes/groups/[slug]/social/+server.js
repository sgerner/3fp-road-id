import { redirect } from '@sveltejs/kit';

/**
 * @param {string} slug
 * @param {URLSearchParams} [searchParams]
 */
function buildSocialRedirectFromLegacyRoute(slug, searchParams) {
	const encodedSlug = encodeURIComponent(String(slug ?? '').trim());
	const query = searchParams?.toString?.() ?? '';
	return `/groups/${encodedSlug}/manage/social${query ? `?${query}` : ''}`;
}

export const GET = ({ params, url }) => {
	throw redirect(308, buildSocialRedirectFromLegacyRoute(params.slug, url.searchParams));
};

export const POST = ({ params, url }) => {
	throw redirect(303, buildSocialRedirectFromLegacyRoute(params.slug, url.searchParams));
};

export const PUT = ({ params, url }) => {
	throw redirect(307, buildSocialRedirectFromLegacyRoute(params.slug, url.searchParams));
};

export const PATCH = ({ params, url }) => {
	throw redirect(307, buildSocialRedirectFromLegacyRoute(params.slug, url.searchParams));
};

export const DELETE = ({ params, url }) => {
	throw redirect(307, buildSocialRedirectFromLegacyRoute(params.slug, url.searchParams));
};
