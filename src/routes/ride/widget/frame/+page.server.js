import { searchGeocode } from '#lib/server/geocoding';
import { loadRideWidgetFrameData } from '#lib/server/rideWidgetServer';

export const load = async ({ url, fetch }) => {
	return loadRideWidgetFrameData({
		url,
		fetchImpl: fetch,
		geocode: searchGeocode
	});
};
