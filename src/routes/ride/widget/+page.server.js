import { getActivityClient } from '#lib/server/activities';
import { loadRideWidgetBuilderData } from '#lib/server/rideWidgetServer';

export const load = async ({ cookies, fetch, url }) => {
	return loadRideWidgetBuilderData({
		url,
		fetchImpl: fetch,
		lookupPreselectedGroup: async (slug) => {
			const { supabase } = await getActivityClient(cookies);
			const { data } = await supabase
				.from('groups')
				.select('slug,name,city,state_region')
				.eq('slug', slug)
				.maybeSingle();
			return data ?? null;
		}
	});
};
