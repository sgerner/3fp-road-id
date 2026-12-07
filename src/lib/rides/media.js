import { optimizedImageUrl } from '#lib/media/optimized.js';
import { sanitizeStorageMediaUrlList } from '#lib/media/storageUrls.js';

export const DEFAULT_RIDE_IMAGE_URL = '/images/default-ride.webp';

function cleanImageUrls(values) {
	return sanitizeStorageMediaUrlList(values);
}

function extractRawImageUrls(ride) {
	if (!ride) return [];
	if (Array.isArray(ride.imageUrls)) return ride.imageUrls;
	if (Array.isArray(ride.image_urls)) return ride.image_urls;
	if (Array.isArray(ride.rideDetails?.image_urls)) return ride.rideDetails.image_urls;
	if (Array.isArray(ride.rideDetails?.imageUrls)) return ride.rideDetails.imageUrls;
	const embeddedDetails = Array.isArray(ride.ride_details)
		? ride.ride_details[0]
		: ride.ride_details;
	if (Array.isArray(embeddedDetails?.image_urls)) return embeddedDetails.image_urls;
	return [];
}

export function getCustomRideImages(ride, options) {
	const uploaded = cleanImageUrls(extractRawImageUrls(ride)).filter(
		(image) => image !== DEFAULT_RIDE_IMAGE_URL
	);
	return options ? uploaded.map((image) => optimizedImageUrl(image, options)) : uploaded;
}

export function getCustomRideImage(ride, options) {
	return getCustomRideImages(ride, options)[0] ?? '';
}

export function hasCustomRideImage(ride) {
	return Boolean(getCustomRideImage(ride));
}

export function getRideImages(ride, options) {
	const uploaded = getCustomRideImages(ride);
	const images = uploaded.length ? uploaded : [DEFAULT_RIDE_IMAGE_URL];
	return options ? images.map((image) => optimizedImageUrl(image, options)) : images;
}

export function getRideImage(ride, options) {
	return getRideImages(ride, options)[0];
}
