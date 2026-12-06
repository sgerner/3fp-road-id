import { getActivityClient } from '#lib/server/activities';
import { loadRideWidgetBuilderData } from '#lib/server/rideWidgetServer';

export const load = async ({ cookies, fetch, url }) => {
	const { supabase } = await getActivityClient(cookies);
	return loadRideWidgetBuilderData({
		url,
		fetchImpl: fetch,
		supabase
	});
};
