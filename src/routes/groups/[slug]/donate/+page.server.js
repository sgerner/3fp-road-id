import { redirect } from '@sveltejs/kit';
import { GROUP_TAX_NOTICE, isFlagshipGroupSlug } from '#lib/donations/constants';
import { loadDonationPageData } from '#lib/server/donationRoutes.js';

export const load = async ({ params, url }) => {
	const groupSlug = String(params.slug || '').trim();
	if (isFlagshipGroupSlug(groupSlug)) {
		const forwarded = new URLSearchParams(url.searchParams);
		for (const key of ['group', 'groupSlug', 'g']) {
			if (isFlagshipGroupSlug(forwarded.get(key))) {
				forwarded.delete(key);
			}
		}
		const query = forwarded.toString();
		throw redirect(308, query ? `/donate?${query}` : '/donate');
	}

	return loadDonationPageData({
		url,
		recipientType: 'group',
		groupSlug,
		notFoundOnMissingGroup: true,
		taxNotice: GROUP_TAX_NOTICE
	});
};
