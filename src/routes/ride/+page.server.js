import { getActivityClient, getActivityServiceClient } from '#lib/server/activities';
import { queryRideDirectoryPage } from '#lib/server/rideDirectory';

export const load = async ({ url, cookies, locals, setHeaders }) => {
	const serviceSupabase = getActivityServiceClient();
	const { supabase: requestSupabase, user } = await getActivityClient(cookies);
	const supabase = serviceSupabase ?? requestSupabase;
	const visitorLocation = locals?.visitorLocation ?? null;

	const directoryData = await queryRideDirectoryPage(supabase, {
		url,
		visitorLocation,
		useMaterializedView: Boolean(serviceSupabase)
	});

	if (directoryData.shouldSetPrivateNoStore) {
		setHeaders({
			'cache-control': 'private, no-store'
		});
	}

	return {
		rides: directoryData.rides,
		calendarEvents: directoryData.calendarEvents,
		mapPoints: directoryData.mapPoints,
		featuredRide: directoryData.featuredRide,
		difficultyOptions: directoryData.difficultyOptions,
		activeHostGroup: directoryData.activeHostGroup,
		totalRides: directoryData.totalRides,
		browsableRides: directoryData.browsableRides,
		resultsTruncated: directoryData.resultsTruncated,
		totalRidesIsLowerBound: directoryData.totalRidesIsLowerBound,
		safetyCeiling: directoryData.safetyCeiling,
		filters: directoryData.filters,
		activeMonth: directoryData.activeMonth,
		defaultMonth: directoryData.defaultMonth,
		proximityActive: directoryData.proximityActive,
		proximityFallback: directoryData.proximityFallback,
		proximityLabel: directoryData.proximityLabel,
		proximitySource: directoryData.proximitySource,
		visitorHasLocalScope: directoryData.visitorHasLocalScope,
		currentUser: user ?? null
	};
};
