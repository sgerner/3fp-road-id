import { getActivityClient } from '#lib/server/activities';
import {
	fetchAllWidgetOrganizations,
	loadRideWidgetBuilderData,
	uniqOrganizations
} from '#lib/server/rideWidgetServer';

export const _fetchAllWidgetOrganizations = fetchAllWidgetOrganizations;
export const _uniqOrganizations = uniqOrganizations;

export const load = async ({ cookies, fetch, url }) => {
	const { supabase } = await getActivityClient(cookies);
	return loadRideWidgetBuilderData({
		url,
		fetchImpl: fetch,
		supabase
	});
};
