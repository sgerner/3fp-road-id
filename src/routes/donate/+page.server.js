import { isFlagshipGroupSlug, resolveDonationGroupSlug } from '#lib/donations/constants';
import { loadDonationPageData } from '#lib/server/donationRoutes.js';
import { resolveVerifiedSession } from '#lib/server/session';
import { createRequestSupabaseClient } from '#lib/server/supabaseClient';

export const load = async ({ url, cookies }) => {
	const rawGroupSlug = resolveDonationGroupSlug(url.searchParams);
	const groupSlug = isFlagshipGroupSlug(rawGroupSlug) ? '' : rawGroupSlug;
	const recipientType = groupSlug ? 'group' : 'main';

	let isAdmin = false;
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (accessToken && user?.id) {
		try {
			const supabase = createRequestSupabaseClient(accessToken);
			const { data: profile } = await supabase
				.from('profiles')
				.select('admin')
				.eq('user_id', user.id)
				.maybeSingle();
			isAdmin = profile?.admin === true;
		} catch {
			isAdmin = false;
		}
	}

	return loadDonationPageData({
		url,
		recipientType,
		groupSlug,
		isAdmin,
		showManageMain: recipientType === 'main' && isAdmin
	});
};
