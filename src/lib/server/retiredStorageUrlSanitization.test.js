import assert from 'node:assert/strict';
import test from 'node:test';
import { isOptimizableImageHost, optimizedImageUrl } from '../media/optimized.js';
import {
	isRetiredSupabaseHostUrl,
	sanitizeGroupMediaFields,
	sanitizeStorageMediaUrl,
	sanitizeStorageMediaUrlList
} from '../media/storageUrls.js';
import {
	DEFAULT_RIDE_IMAGE_URL,
	getCustomRideImage,
	getCustomRideImages,
	getRideImage,
	getRideImages,
	hasCustomRideImage
} from '../rides/media.js';
import { resolveSeoImageUrl } from '../seo.js';
import { sanitizeLearnCoverImageUrl } from './learnMediaStorage.js';
import { projectRideReadFields } from './rideReadProjection.js';

const RETIRED_LOGO =
	'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/madison-logo.png';
const RETIRED_COVER =
	'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/madison-cover.jpg';
const RETIRED_RIDE =
	'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/ride-media/fixie-fun.jpg';
const ACTIVE_STORAGE_URL =
	'https://supabase.3fp.org/storage/v1/object/public/group-assets/active-logo.png';
const THIRD_PARTY_URL = 'https://cdn.example.org/photos/club-ride.webp';

test('sanitizeStorageMediaUrl strips retired *.supabase.co URLs while preserving supabase.3fp.org, relative, and third-party URLs', () => {
	assert.equal(isRetiredSupabaseHostUrl(RETIRED_LOGO), true);
	assert.equal(
		isRetiredSupabaseHostUrl('https://supabase.co/storage/v1/object/public/a.png'),
		true
	);
	assert.equal(isRetiredSupabaseHostUrl(ACTIVE_STORAGE_URL), false);
	assert.equal(isRetiredSupabaseHostUrl(THIRD_PARTY_URL), false);
	assert.equal(isRetiredSupabaseHostUrl('/api/learn/archive/bike.jpg'), false);

	assert.equal(sanitizeStorageMediaUrl(RETIRED_LOGO), null);
	assert.equal(sanitizeStorageMediaUrl(`  ${RETIRED_COVER}  `), null);
	assert.equal(sanitizeStorageMediaUrl(''), null);
	assert.equal(sanitizeStorageMediaUrl(null), null);
	assert.equal(sanitizeStorageMediaUrl(ACTIVE_STORAGE_URL), ACTIVE_STORAGE_URL);
	assert.equal(sanitizeStorageMediaUrl(THIRD_PARTY_URL), THIRD_PARTY_URL);
	assert.equal(
		sanitizeStorageMediaUrl('/api/learn/archive/volunteers.jpg'),
		'/api/learn/archive/volunteers.jpg'
	);
});

test('sanitizeLearnCoverImageUrl preserves /api/learn/archive paths and rejects retired *.supabase.co hosts', () => {
	assert.equal(sanitizeLearnCoverImageUrl(RETIRED_COVER), null);
	assert.equal(
		sanitizeLearnCoverImageUrl('/api/learn/archive/guide.jpg'),
		'/api/learn/archive/guide.jpg'
	);
	assert.equal(sanitizeLearnCoverImageUrl(THIRD_PARTY_URL), THIRD_PARTY_URL);
});

test('optimizedImageUrl and isOptimizableImageHost reject retired *.supabase.co while preserving supabase.3fp.org and allowed third-party hosts', () => {
	assert.equal(isOptimizableImageHost(RETIRED_LOGO), false);
	assert.equal(optimizedImageUrl(RETIRED_LOGO, { width: 128 }), '');
	assert.equal(isOptimizableImageHost(ACTIVE_STORAGE_URL), true);
	assert.match(
		optimizedImageUrl(ACTIVE_STORAGE_URL, { width: 128 }),
		/^\/api\/media\/image\?src=https%3A%2F%2Fsupabase\.3fp\.org/
	);
	assert.equal(
		isOptimizableImageHost('https://files.cdn.printful.com/files/abc/preview.png'),
		true
	);
});

test('sanitizeGroupMediaFields strips retired logo_url and cover_photo_url without mutating valid fields', () => {
	const sanitized = sanitizeGroupMediaFields({
		id: 'group-1',
		name: 'Madison Bikes, Inc.',
		logo_url: RETIRED_LOGO,
		cover_photo_url: RETIRED_COVER
	});
	assert.equal(sanitized.logo_url, null);
	assert.equal(sanitized.cover_photo_url, null);
	assert.equal(sanitized.name, 'Madison Bikes, Inc.');

	const mixed = sanitizeGroupMediaFields({
		id: 'group-2',
		logo_url: ACTIVE_STORAGE_URL,
		cover_photo_url: RETIRED_COVER
	});
	assert.equal(mixed.logo_url, ACTIVE_STORAGE_URL);
	assert.equal(mixed.cover_photo_url, null);
});

test('resolveSeoImageUrl omits retired *.supabase.co URLs and preserves valid absolute and relative URLs', () => {
	assert.equal(resolveSeoImageUrl(RETIRED_COVER, 'https://3fp.org'), '');
	assert.equal(resolveSeoImageUrl(ACTIVE_STORAGE_URL, 'https://3fp.org'), ACTIVE_STORAGE_URL);
	assert.equal(
		resolveSeoImageUrl(DEFAULT_RIDE_IMAGE_URL, 'https://3fp.org'),
		'https://3fp.org/images/default-ride.webp'
	);
});

test('ride media helpers and projectRideReadFields strip retired *.supabase.co URLs so hasCustomRideImage returns false', () => {
	const retiredRide = {
		title: 'Fixie Fun',
		rideDetails: {
			image_urls: [RETIRED_RIDE, `${RETIRED_RIDE}?v=2`]
		}
	};
	assert.equal(hasCustomRideImage(retiredRide), false);
	assert.deepEqual(getCustomRideImages(retiredRide), []);
	assert.equal(getCustomRideImage(retiredRide), '');
	assert.deepEqual(getRideImages(retiredRide), [DEFAULT_RIDE_IMAGE_URL]);
	assert.equal(getRideImage(retiredRide), DEFAULT_RIDE_IMAGE_URL);

	const mixedRide = {
		title: 'Mixed Ride',
		imageUrls: [RETIRED_RIDE, ACTIVE_STORAGE_URL, THIRD_PARTY_URL]
	};
	assert.equal(hasCustomRideImage(mixedRide), true);
	assert.deepEqual(getCustomRideImages(mixedRide), [ACTIVE_STORAGE_URL, THIRD_PARTY_URL]);

	const projected = projectRideReadFields({
		title: 'Fixie Fun',
		rideDetails: {
			is_no_drop: true,
			image_urls: [RETIRED_RIDE, THIRD_PARTY_URL]
		}
	});
	assert.deepEqual(projected.rideDetails.image_urls, [THIRD_PARTY_URL]);

	assert.deepEqual(sanitizeStorageMediaUrlList([RETIRED_RIDE, ACTIVE_STORAGE_URL, '']), [
		ACTIVE_STORAGE_URL
	]);
});
