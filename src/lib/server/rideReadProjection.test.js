import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGoogleCalendarUrl, buildIcsContent, eventLocation } from '../calendar/links.js';
import {
	US_IANA_TIMEZONES,
	US_TIMEZONE_POSTGREST_OR,
	buildRideSeriesKey,
	deriveVenueNameFromAddress,
	inferCountryFromTimezone,
	inferNoDropFlag,
	isCommercialRideTour,
	isCorruptedLocationName,
	isNonCyclingRideEvent,
	isNonCyclingWorkout,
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
	assert.equal(isUsRideTimezone('Pacific/Guam'), true);
	assert.equal(isUsRideTimezone('Pacific/Pago_Pago'), true);
	assert.equal(isUsRideTimezone('Pacific/Saipan'), true);
	assert.equal(isUsRideTimezone('America/Toronto'), false);
	assert.equal(isUsRideTimezone('Asia/Makassar'), false);
	assert.equal(isUsRideTimezone('Pacific/Auckland'), false);
	assert.equal(isUsRideTimezone('Pacific/Apia'), false);

	assert.equal(inferCountryFromTimezone('Pacific/Guam'), 'US');
	assert.equal(inferCountryFromTimezone('Pacific/Pago_Pago'), 'US');
	assert.equal(inferCountryFromTimezone('Pacific/Saipan'), 'US');

	const prefilterClauses = US_TIMEZONE_POSTGREST_OR.split(',');
	const matchesPostgrestTimezonePrefilter = (tz) =>
		prefilterClauses.some((clause) => {
			if (clause.startsWith('timezone.eq.')) {
				return tz === clause.slice('timezone.eq.'.length);
			}
			if (clause.startsWith('timezone.ilike.')) {
				const prefix = clause.slice('timezone.ilike.'.length, -1).toLowerCase();
				return tz.toLowerCase().startsWith(prefix);
			}
			return false;
		});

	for (const tz of US_IANA_TIMEZONES) {
		assert.equal(
			matchesPostgrestTimezonePrefilter(tz),
			true,
			`Expected US_TIMEZONE_POSTGREST_OR to include US timezone ${tz}`
		);
	}
	assert.equal(matchesPostgrestTimezonePrefilter('Pacific/Auckland'), false);
	assert.equal(matchesPostgrestTimezonePrefilter('Pacific/Apia'), false);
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

test('projectLoadedRideRecord treats occurrence coordinates as an atomic pair and nulls one-sided overrides', () => {
	const projected = projectLoadedRideRecord({
		activity: {
			id: 'act-pair',
			slug: 'desert-breeze-loop',
			title: 'Desert Breeze Loop',
			status: 'published',
			timezone: 'America/Phoenix',
			start_location_name: 'Tempe Beach Park',
			start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
			start_latitude: 33.4323,
			start_longitude: -111.9428
		},
		occurrenceRows: [
			{
				id: 'occ-lat-only',
				status: 'scheduled',
				starts_at: '2027-04-01T15:00:00Z',
				ends_at: '2027-04-01T17:00:00Z',
				start_latitude: 34.0522,
				start_longitude: null
			},
			{
				id: 'occ-lng-only',
				status: 'scheduled',
				starts_at: '2027-04-08T15:00:00Z',
				ends_at: '2027-04-08T17:00:00Z',
				start_latitude: null,
				start_longitude: -118.2437
			},
			{
				id: 'occ-invalid-axis',
				status: 'scheduled',
				starts_at: '2027-04-15T15:00:00Z',
				ends_at: '2027-04-15T17:00:00Z',
				start_latitude: 34.0522,
				start_longitude: 999,
				startLatitude: 34.0522,
				startLongitude: null
			},
			{
				id: 'occ-both-valid',
				status: 'scheduled',
				starts_at: '2027-04-22T15:00:00Z',
				ends_at: '2027-04-22T17:00:00Z',
				start_latitude: 33.4596,
				start_longitude: -111.9487
			}
		],
		includeTemplates: false
	});

	assert.equal(projected.activity.start_latitude, 33.4323);
	assert.equal(projected.activity.start_longitude, -111.9428);

	assert.equal(projected.occurrences[0].start_latitude, null);
	assert.equal(projected.occurrences[0].start_longitude, null);

	assert.equal(projected.occurrences[1].start_latitude, null);
	assert.equal(projected.occurrences[1].start_longitude, null);

	assert.equal(projected.occurrences[2].start_latitude, null);
	assert.equal(projected.occurrences[2].start_longitude, null);
	assert.equal(projected.occurrences[2].startLatitude, null);
	assert.equal(projected.occurrences[2].startLongitude, null);

	assert.equal(projected.occurrences[3].start_latitude, 33.4596);
	assert.equal(projected.occurrences[3].start_longitude, -111.9487);
});

test('isCommercialRideTour catches bracketed multi-day tours and isNonCyclingWorkout excludes triathlon/swim/run workouts while preserving cycling rides', () => {
	assert.equal(
		isCommercialRideTour({
			title: 'Thai Culture Curry [8 Days]',
			summary: 'Scenic cultural ride through northern Thailand.'
		}),
		true
	);
	assert.equal(
		isCommercialRideTour({
			title: 'Blue Ridge Parkway (5 Days)',
			summary: 'Guided multi-day ride.'
		}),
		true
	);
	assert.equal(
		isCommercialRideTour({
			title: 'Summer Night Ride [2 Hours]',
			summary: 'Evening social loop.'
		}),
		false
	);

	assert.equal(
		isNonCyclingWorkout({
			title: 'TCSD Beginner Triathlon Workout',
			summary: 'Weekly multisport brick and swim practice.'
		}),
		true
	);
	assert.equal(
		isNonCyclingWorkout({
			title: 'Tuesday Morning Track Workout',
			summary: 'Interval running session on the oval.'
		}),
		true
	);
	assert.equal(
		isNonCyclingWorkout({
			title: 'Weekly Tuesday evening training ride',
			summary: '24-mile road pace line.'
		}),
		false
	);
	assert.equal(
		isNonCyclingWorkout({
			title: 'Phoenix Social Bike Ride',
			summary: 'Casual no-drop evening ride.'
		}),
		false
	);
});

test('buildRideSeriesKey normalizes title, organizer, and location across raw and projected ride shapes', () => {
	const rawRow = {
		title: "  LET'S   RIDE! ",
		start_location_address: 'Long Beach Windsurf Center, 3850 E Ocean Blvd, Long Beach, CA',
		ride_details: [{ external_organizer_name: 'Long Beach Bicycling Club' }]
	};
	const normalizedRow = {
		title: "let's ride!",
		startLocationAddress: 'Long Beach Windsurf Center,   3850 E Ocean Blvd, Long Beach, CA',
		externalOrganizerName: 'long beach bicycling club'
	};
	const differentRide = {
		title: 'BCBRT Wednesday Night Ride',
		startLocationAddress: 'Rancho Cordova, CA',
		externalOrganizerName: 'Body Concepts Bicycle Racing Team'
	};

	const rawKey = buildRideSeriesKey(rawRow);
	const normKey = buildRideSeriesKey(normalizedRow);
	assert.equal(rawKey, normKey);
	assert.notEqual(rawKey, '');
	assert.notEqual(rawKey, buildRideSeriesKey(differentRide));
	assert.equal(buildRideSeriesKey({ title: '   ' }), '');
});

test('isNonCyclingRideEvent blocks pure non-cycling sports and standalone trail workdays while preserving multi-sport cycling events', () => {
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Beach Volleyball in Pismo Beach',
			summary: 'Community ride hosted by Central Coast Outdoor Adventures',
			description: 'Meet at the sand courts near the pier for pickup doubles and 4v4 games.'
		}),
		true
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Intro to Kayak Touring Program',
			summary: 'Community ride hosted by Bay Area Adventure Club',
			description: 'Learn paddle strokes, wet exits, and sea kayaking safety in calm harbor water.'
		}),
		true
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Sunday Ridge Trail Hike & Backpacking Prep',
			description: 'Bring trekking poles and 2L of water for an 8-mile out-and-back hike.'
		}),
		true
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Wednesday Evening 5K Trail Run',
			description: 'Casual jogging group on crushed-granite park paths.'
		}),
		true
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Saturday Trail Maintenance Workday',
			description:
				'Help clear brush and repair berms on our local mountain bike trails. Tools provided.'
		}),
		true
	);

	// Multi-sport events with cycling segments and cycling false-positive phrases must be kept
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Saturday Triathlon Brick Workout: 20mi Bike + 5K Run',
			description: 'Transition practice from road cycling loop into a tempo run.'
		}),
		false
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Spring Duathlon Run-Bike-Run Clinic',
			description: 'Bring your road bike, helmet, and running shoes.'
		}),
		false
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Pedal and Paddle Saturday Adventure',
			description: '15-mile greenway bike ride to the boathouse followed by a harbor kayak loop.'
		}),
		false
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Trail Dig & Post-Work Group Ride',
			description: 'Two hours of trail work followed by a ride on the upper singletrack loop.'
		}),
		false
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Sonoran Overnight Bikepacking Gravel Loop',
			description: 'Self-supported gravel ride and campout.'
		}),
		false
	);
	assert.equal(
		isNonCyclingRideEvent({
			title: 'Boardwalk Social Spin',
			description: 'Casual beach cruiser bike ride — meet behind the beach volleyball courts.'
		}),
		false
	);
});

test('projectRideReadFields and projectLoadedRideRecord normalize image_alt_by_url to active image_urls', () => {
	const projected = projectRideReadFields({
		title: 'Tempe Sunrise Loop',
		start_location_name: 'Tempe Beach Park',
		ride_details: {
			image_urls: ['https://cdn.example.com/hero.jpg', 'https://cdn.example.com/gallery.jpg'],
			image_alt_by_url: {
				'https://cdn.example.com/hero.jpg':
					'Group of cyclists riding along Tempe Town Lake at dawn',
				'https://cdn.example.com/stale.jpg': 'Removed photo alt',
				'https://cdn.example.com/gallery.jpg': 'IMG_001.jpg'
			}
		}
	});
	assert.deepEqual(projected.rideDetails.image_alt_by_url, {
		'https://cdn.example.com/hero.jpg': 'Group of cyclists riding along Tempe Town Lake at dawn'
	});

	const loaded = projectLoadedRideRecord({
		activity: {
			id: 'ride-1',
			title: 'Tempe Sunrise Loop',
			start_location_name: 'Tempe Beach Park'
		},
		rideDetails: {
			image_urls: ['https://cdn.example.com/hero.jpg'],
			image_alt_by_url: {
				'https://cdn.example.com/hero.jpg': 'Cyclists crossing the pedestrian bridge'
			}
		}
	});
	assert.deepEqual(loaded.rideDetails.image_alt_by_url, {
		'https://cdn.example.com/hero.jpg': 'Cyclists crossing the pedestrian bridge'
	});

	const fallbackEmpty = projectRideReadFields({
		title: 'No Details Ride',
		start_location_name: 'Tempe Beach Park'
	});
	assert.deepEqual(fallbackEmpty.rideDetails.image_alt_by_url, {});
});
