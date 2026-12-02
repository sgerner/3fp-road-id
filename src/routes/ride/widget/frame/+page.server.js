import { searchGeocode } from '#lib/server/geocoding';
import { loadRideWidgetFrameData, resolveRadiusState } from '#lib/server/rideWidgetServer';

export const _resolveRadiusCenter = (config, fetchImpl = fetch) =>
	resolveRadiusState(config, { geocode: searchGeocode, fetchImpl });

export const load = async ({ url, fetch }) => {
	return loadRideWidgetFrameData({
		url,
		fetchImpl: fetch,
		geocode: searchGeocode
	});
};
