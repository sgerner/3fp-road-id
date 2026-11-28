import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGoogleCalendarUrl, buildIcsContent, eventLocation } from '../calendar/links.js';
import { buildRideApiSearchParams } from '../url/directoryUrlState.js';
import {
	deriveVenueNameFromAddress,
	inferNoDropFlag,
	isCommercialRideTour,
	isCorruptedLocationName,
	isUsRideTimezone,
	projectLoadedRideRecord,
	projectRideReadFields,
	sanitizeCoordinatePair,
	sanitizeRideLocationName
} from './rideReadProjection.js';

test('sanitizeRideLocationName replaces Meetup event and echoed titles with clean venue or city names', () => {
	assert.equal(isCorruptedLocationName('Meetup event', 'Saturday Morning Roll'), true);
	assert.equal(isCorruptedLocationName('Tour de Plantersville', 'Tour de Plantersville'), true);
	assert.equal(
		isCorruptedLocationName('Tuesday Drop Ride', 'PHX: (Weekly) Tuesday Drop Ride'),
		true
	);
	assert.equal(isCorruptedLocationName('Spokes on Southern', 'Saturday Shop Roll'), false);

	assert.equal(
		sanitizeRideLocationName({
			startLocationName: 'Meetup event',
			startLocationAddress: 'Tempe Beach Park, 80 W Rio Salado Pkwy, Tempe, AZ, US',
			title: 'Saturday Morning Roll'
		}),
		'Tempe Beach Park'
	);

	assert.equal(
		sanitizeRideLocationName({
			startLocationName: 'Meetup event',
			startLocationAddress: '80 W Rio Salado Pkwy, Tempe, AZ, US',
			title: 'Saturday Morning Roll'
		}),
		'Tempe, AZ'
	);

	assert.equal(
		deriveVenueNameFromAddress(
			'1200 E University Dr, Maricopa County, Tempe, Arizona, 85281, United States'
		),
		'Tempe, Arizona'
	);

	assert.equal(
		sanitizeRideLocationName({
			startLocationName: 'Tour de Plantersville',
			startLocationAddress: 'Plantersville, TX',
			title: 'Tour de Plantersville'
		}),
		'Plantersville, TX'
	);

	assert.equal(
		sanitizeRideLocationName({
			startLocationName: 'Meetup event',
			startLocationAddress: null,
			title: 'Boise Foothills Climb',
			group: { city: 'Boise', state_region: 'ID' }
		}),
		'Boise, ID'
	);

	assert.equal(
		sanitizeRideLocationName({
			startLocationName: 'Spokes on Southern',
			startLocationAddress: '1427 E Southern Ave, Tempe, AZ',
			title: 'Saturday Shop Roll'
		}),
		'Spokes on Southern'
	);
});

test('sanitizeCoordinatePair and projectRideReadFields null out (0, 0) while preserving valid coordinates', () => {
	assert.deepEqual(sanitizeCoordinatePair(0, 0), { latitude: null, longitude: null });
	assert.deepEqual(sanitizeCoordinatePair('0', '0'), { latitude: null, longitude: null });
	assert.deepEqual(sanitizeCoordinatePair(0, -78.4678), { latitude: 0, longitude: -78.4678 });
	assert.deepEqual(sanitizeCoordinatePair(33.4255, -111.94), {
		latitude: 33.4255,
		longitude: -111.94
	});

	const projected = projectRideReadFields({
		title: 'Morning Coffee Spin',
		description: 'Friendly social ride, strictly no drop pace for everyone.',
		start_location_name: 'Meetup event',
		start_location_address: 'Papago Park, 625 N Galvin Pkwy, Phoenix, AZ, US',
		start_latitude: 0,
		start_longitude: 0,
		ride_details: { is_no_drop: false, image_urls: ['https://example.com/1.jpg'] }
	});

	assert.equal(projected.startLocationName, 'Papago Park');
	assert.equal(projected.start_location_name, 'Papago Park');
	assert.equal(projected.startLatitude, null);
	assert.equal(projected.startLongitude, null);
	assert.equal(projected.start_latitude, null);
	assert.equal(projected.start_longitude, null);
	assert.equal(projected.isNoDrop, true);
	assert.equal(projected.is_no_drop, true);
	assert.equal(projected.rideDetails.is_no_drop, true);
});

test('inferNoDropFlag detects hyphenated and unhyphenated no-drop copy across ride fields', () => {
	assert.equal(inferNoDropFlag({ description: 'Casual no drop group ride' }), true);
	assert.equal(inferNoDropFlag({ paceNotes: 'No-drop sweep at the back' }), true);
	assert.equal(inferNoDropFlag({ title: 'Wednesday No   Drop Social' }), true);
	assert.equal(inferNoDropFlag({ existingIsNoDrop: true, description: 'Fast A-group' }), true);
	assert.equal(inferNoDropFlag({ description: 'Fast drop ride, bring tubes' }), false);
});

test('isCommercialRideTour flags multi-day and commercial tours while preserving community rides and scope=global params', () => {
	assert.equal(
		isCommercialRideTour({
			title: '6-Day Tuscany Bike Tour',
			description: 'Boutique hotels, luggage transfers, and double occupancy included.',
			starts_at: '2026-10-10T08:00:00Z',
			ends_at: '2026-10-16T17:00:00Z'
		}),
		true
	);
	assert.equal(
		isCommercialRideTour({
			title: 'Pacific Coast Ride',
			description: 'Location: Monterey, CA\nCategory: Touring'
		}),
		true
	);
	assert.equal(
		isCommercialRideTour({
			title: 'Tour de Plantersville',
			description: 'Location: Plantersville, TX\nCategory: Events',
			starts_at: '2026-10-10T13:00:00Z',
			ends_at: '2026-10-10T17:00:00Z'
		}),
		false
	);
	assert.equal(isUsRideTimezone('America/Boise'), true);
	assert.equal(isUsRideTimezone('Pacific/Honolulu'), true);
	assert.equal(isUsRideTimezone('America/Toronto'), false);
	assert.equal(isUsRideTimezone('Asia/Makassar'), false);

	const globalParams = buildRideApiSearchParams(new URLSearchParams('scope=global&q=coffee'));
	assert.equal(globalParams.get('scope'), 'global');
	assert.equal(globalParams.get('search'), 'coffee');
	const defaultParams = buildRideApiSearchParams(new URLSearchParams('q=coffee'));
	assert.equal(defaultParams.get('scope'), null);
});

test('projectLoadedRideRecord projects clean public fields by default and preserves raw fields when includeTemplates is true', () => {
	const rawInput = {
		activity: {
			id: 'act-1',
			slug: 'saturday-social-roll',
			title: 'Saturday Social Roll',
			status: 'published',
			summary: 'Relaxed morning spin',
			description: 'Everyone regroups at the top — strictly no drop!',
			timezone: 'America/Phoenix',
			host_group_id: null,
			start_location_name: 'Meetup event',
			start_location_address: 'Cartel Roasting Co, 225 W University Dr, Tempe, AZ, US',
			start_latitude: 0,
			start_longitude: 0
		},
		rideDetails: {
			activity_event_id: 'act-1',
			is_no_drop: false,
			pace_notes: '14-16 mph',
			image_urls: []
		},
		occurrenceRows: [
			{
				id: 'occ-1',
				activity_event_id: 'act-1',
				status: 'scheduled',
				starts_at: '2027-03-06T15:00:00Z',
				ends_at: '2027-03-06T17:00:00Z',
				start_location_name: 'Meetup event',
				start_location_address: 'Cartel Roasting Co, 225 W University Dr, Tempe, AZ, US',
				start_latitude: 0,
				start_longitude: 0
			}
		]
	};

	const publicRide = projectLoadedRideRecord({ ...rawInput, includeTemplates: false });
	assert.equal(publicRide.activity.start_location_name, 'Cartel Roasting Co');
	assert.equal(publicRide.activity.start_latitude, null);
	assert.equal(publicRide.activity.start_longitude, null);
	assert.equal(publicRide.rideDetails?.is_no_drop, true);
	assert.equal(publicRide.occurrences[0].start_location_name, 'Cartel Roasting Co');
	assert.equal(publicRide.occurrences[0].start_latitude, null);
	assert.equal(publicRide.occurrences[0].start_longitude, null);

	const location = eventLocation(
		publicRide.occurrences[0].start_location_name || publicRide.activity.start_location_name,
		publicRide.occurrences[0].start_location_address || publicRide.activity.start_location_address
	);
	assert.equal(location, 'Cartel Roasting Co, 225 W University Dr, Tempe, AZ, US');

	const gcalUrl = buildGoogleCalendarUrl({
		title: publicRide.activity.title,
		start: publicRide.occurrences[0].starts_at,
		end: publicRide.occurrences[0].ends_at,
		description: publicRide.activity.description,
		location,
		url: 'https://3fp.org/ride/saturday-social-roll'
	});
	assert.ok(!gcalUrl.includes('Meetup+event') && !gcalUrl.includes('Meetup%20event'));
	assert.ok(gcalUrl.includes('Cartel'));

	const ics = buildIcsContent({
		uid: 'ride-act-1-occ-1@3fp',
		title: publicRide.activity.title,
		start: publicRide.occurrences[0].starts_at,
		end: publicRide.occurrences[0].ends_at,
		description: publicRide.activity.description,
		location,
		url: 'https://3fp.org/ride/saturday-social-roll'
	});
	assert.ok(!ics.includes('Meetup event'));
	assert.match(ics, /LOCATION:Cartel Roasting Co\\, 225 W University Dr\\, Tempe\\, AZ\\, US/);

	assert.equal(eventLocation('Plantersville, TX', 'Plantersville, TX'), 'Plantersville, TX');

	const rawManageRide = projectLoadedRideRecord({ ...rawInput, includeTemplates: true });
	assert.equal(rawManageRide.activity.start_location_name, 'Meetup event');
	assert.equal(rawManageRide.activity.start_latitude, 0);
	assert.equal(rawManageRide.activity.start_longitude, 0);
	assert.equal(rawManageRide.rideDetails?.is_no_drop, false);
	assert.equal(rawManageRide.occurrences[0].start_location_name, 'Meetup event');
});
