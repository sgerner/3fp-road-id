import assert from 'node:assert/strict';
import test from 'node:test';
import {
	classifyExternalRideUrl,
	isExternalRegistrationUrl,
	normalizeExternalRideUrl
} from '#lib/rides/externalLinks.js';
import { normalizeRideListRow } from './rideDirectory.js';
import {
	isValidExternalEventUrlInput,
	normalizeExternalEventUrl,
	resolveExternalRideMetadata
} from './ridePayload.js';

test('normalizeExternalRideUrl unwraps redirect wrappers, drops airtableusercontent.com attachments, and strips tracking params', () => {
	// Unwraps Google /url?q= and /url?url= redirects and strips tracking query params on target
	assert.equal(
		normalizeExternalRideUrl(
			'https://www.google.com/url?q=https%3A%2F%2Fwww.instagram.com%2Fphxdowntemporide%2F%3Futm_source%3Dig_web%26fbclid%3DIwAR123&sa=D&source=calendar'
		),
		'https://www.instagram.com/phxdowntemporide/'
	);
	assert.equal(
		normalizeExternalRideUrl(
			'https://google.com/url?url=https%3A%2F%2Fridewithgps.com%2Froutes%2F456789%3Fshare_sig%3Dabc%26privacy_code%3Dkeepme'
		),
		'https://ridewithgps.com/routes/456789?privacy_code=keepme'
	);

	// Unwraps Facebook / Instagram link shims
	assert.equal(
		normalizeExternalRideUrl(
			'https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.strava.com%2Fclubs%2Fphx-social-ride%3F_branch_match_id%3D999%26_branch_referrer%3DH4sIA&h=AT0xyz'
		),
		'https://www.strava.com/clubs/phx-social-ride'
	);
	assert.equal(
		normalizeExternalRideUrl(
			'https://l.instagram.com/?u=https%3A%2F%2Flu.ma%2Fdesert-gravel%3Futm_medium%3Dbio%26utm_campaign%3Dspring'
		),
		'https://lu.ma/desert-gravel'
	);

	// Rejects Summer Night Ride v5.airtableusercontent.com ephemeral attachments directly and inside redirects
	const summerNightAirtableUrl =
		'https://v5.airtableusercontent.com/v3/u/50/50/1770000000000/abc123/summer-night-ride-flyer.png';
	assert.equal(normalizeExternalRideUrl(summerNightAirtableUrl), null);
	assert.equal(normalizeExternalEventUrl(summerNightAirtableUrl), null);
	assert.equal(isValidExternalEventUrlInput(summerNightAirtableUrl), false);
	assert.equal(
		normalizeExternalRideUrl(
			`https://www.google.com/url?q=${encodeURIComponent(summerNightAirtableUrl)}&sa=D`
		),
		null
	);

	// Rejects empty/unsafe redirect targets
	assert.equal(normalizeExternalRideUrl('https://www.google.com/url?sa=D'), null);
	assert.equal(
		normalizeExternalRideUrl('https://www.google.com/url?q=javascript%3Aalert(1)'),
		null
	);

	// Strips utm_*, fbclid, share_sig, _branch_match_id, _branch_referrer while preserving non-tracking params
	assert.equal(
		normalizeExternalRideUrl(
			'https://www.meetup.com/phoenix-cycling/events/301234567/?utm_source=newsletter&UTM_CAMPAIGN=weekly&fbclid=fb1&share_sig=sig1&_branch_match_id=bm1&_branch_referrer=br1&rv=ea1'
		),
		'https://www.meetup.com/phoenix-cycling/events/301234567/?rv=ea1'
	);

	// Preserves exact string formatting when unmodified
	assert.equal(
		normalizeExternalRideUrl('https://lu.ma/external-ride'),
		'https://lu.ma/external-ride'
	);
});

test('classifyExternalRideUrl distinguishes registration events from club, organizer, route, and government pages without misleading Register copy', () => {
	const nonRegistrationCases = [
		{
			url: 'https://www.meetup.com/phoenix-spokes-people/',
			kind: 'club',
			heroLabel: 'View Meetup group',
			cardLabel: 'Meetup group'
		},
		{
			url: 'https://www.meetup.com/phoenix-spokes-people/events/',
			kind: 'club',
			heroLabel: 'View Meetup group',
			cardLabel: 'Meetup group'
		},
		{
			url: 'https://www.strava.com/clubs/phoenix-velo',
			kind: 'club',
			heroLabel: 'View Strava club',
			cardLabel: 'Strava club'
		},
		{
			url: 'https://www.instagram.com/phxdowntemporide/',
			kind: 'organizer',
			heroLabel: 'View on Instagram',
			cardLabel: 'Instagram'
		},
		{
			url: 'https://ridewithgps.com/routes/41234567?share_sig=stripme',
			kind: 'route',
			heroLabel: 'View route on Ride with GPS',
			cardLabel: 'Ride with GPS route'
		},
		{
			url: 'https://ridewithgps.com/events/98765-desert-ramble',
			kind: 'route',
			heroLabel: 'View on Ride with GPS',
			cardLabel: 'Ride with GPS'
		},
		{
			url: 'https://www.phoenix.gov/streets/bicycling',
			kind: 'government',
			heroLabel: 'View official page',
			cardLabel: 'Official page'
		},
		{
			url: 'https://www.nccyclocross.com/',
			kind: 'organizer',
			heroLabel: 'View organizer site',
			cardLabel: 'Organizer website'
		}
	];

	for (const expected of nonRegistrationCases) {
		const meta = classifyExternalRideUrl(expected.url);
		assert.ok(meta, `Expected classification for ${expected.url}`);
		assert.equal(meta.isRegistration, false, `${expected.url} must not be marked registration`);
		assert.equal(meta.kind, expected.kind);
		assert.equal(meta.heroLabel, expected.heroLabel);
		assert.equal(meta.cardLabel, expected.cardLabel);
		assert.doesNotMatch(meta.heroLabel, /register|external registration/i);
		assert.doesNotMatch(meta.cardLabel, /register|external registration/i);
		assert.equal(isExternalRegistrationUrl(expected.url), false);
	}

	const registrationCases = [
		{
			url: 'https://www.meetup.com/phoenix-spokes-people/events/301234567/',
			heroLabel: 'Register on Meetup',
			cardLabel: 'Register on Meetup'
		},
		{
			url: 'https://www.bikereg.com/valley-of-the-sun-stage-race',
			heroLabel: 'Register on BikeReg',
			cardLabel: 'Register on BikeReg'
		},
		{
			url: 'https://www.eventbrite.com/e/tempe-twilight-ride-tickets-123456789',
			heroLabel: 'Register on Eventbrite',
			cardLabel: 'Register on Eventbrite'
		},
		{
			url: 'https://lu.ma/external-ride',
			heroLabel: 'Register on Luma',
			cardLabel: 'Register on Luma'
		},
		{
			url: 'https://nccyclocross.com/register',
			heroLabel: 'View event & register',
			cardLabel: 'External registration'
		}
	];

	for (const expected of registrationCases) {
		const meta = classifyExternalRideUrl(expected.url);
		assert.ok(meta, `Expected classification for ${expected.url}`);
		assert.equal(meta.isRegistration, true, `${expected.url} must be marked registration`);
		assert.equal(meta.kind, 'registration');
		assert.equal(meta.heroLabel, expected.heroLabel);
		assert.equal(meta.cardLabel, expected.cardLabel);
		assert.equal(isExternalRegistrationUrl(expected.url), true);
	}
});

test('resolveExternalRideMetadata recovers Phoenix Downtempo link when unclaimed URL columns are null while keeping claimed cleared links null', () => {
	// Phoenix Downtempo: unclaimed migrated ride with null external_event_url & external_group_url and inline trailing URL
	const phoenixDowntempo = resolveExternalRideMetadata(
		{
			source_event_id: 'btwphx-downtempo-1',
			slug: 'phoenix-downtempo',
			title: 'Phoenix Downtempo',
			host_user_id: null,
			host_group_id: null,
			description:
				'Chill Thursday night social cruise through downtown Phoenix. Follow updates at https://www.instagram.com/phxdowntemporide/'
		},
		{
			external_event_url: null,
			external_group_url: null,
			external_organizer_name: 'Phoenix Downtempo'
		}
	);
	assert.deepEqual(phoenixDowntempo, {
		external_event_url: 'https://www.instagram.com/phxdowntemporide/',
		external_organizer_name: 'Phoenix Downtempo'
	});

	// Claimed ride (host_user_id or host_group_id assigned) with cleared external_event_url stays null so local RSVPs remain active
	const claimedByUser = resolveExternalRideMetadata(
		{
			source_event_id: 'https://www.meetup.com/friday-ride/events/999/',
			slug: 'the-friday-ride',
			host_user_id: 'organizer-1',
			host_group_id: null,
			description: 'Meetup event: https://www.meetup.com/friday-ride/events/999/'
		},
		{
			external_event_url: null,
			external_group_url: 'https://www.meetup.com/friday-ride/events/999/',
			external_organizer_name: 'The Friday Ride'
		}
	);
	assert.deepEqual(claimedByUser, {
		external_event_url: null,
		external_organizer_name: 'The Friday Ride'
	});

	const claimedByGroupClearedAll = resolveExternalRideMetadata(
		{
			source_event_id: 'btwphx-downtempo-1',
			slug: 'phoenix-downtempo',
			host_user_id: null,
			host_group_id: 'group-downtempo',
			description: 'Updates at https://www.instagram.com/phxdowntemporide/'
		},
		{
			external_event_url: null,
			external_group_url: null,
			external_organizer_name: null
		}
	);
	assert.deepEqual(claimedByGroupClearedAll, {
		external_event_url: null,
		external_organizer_name: null
	});

	// Unclaimed ride whose structured link is already in external_group_url does not resurrect duplicate external_event_url
	const normalizedDirectoryRow = normalizeRideListRow(
		{
			id: 'ride-group-only',
			source_event_id: 'btwphx-rar',
			title: 'RAR Bikepacking Trip',
			slug: 'rar-bikepacking-trip',
			summary: 'Annual trip',
			description: 'More at https://www.instagram.com/p/example-rar/',
			timezone: 'America/Phoenix',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Catalina State Park',
			start_location_address: '11570 N Oracle Rd, Tucson, AZ',
			start_latitude: 32.42,
			start_longitude: -110.92,
			next_occurrence_start: '2026-12-01T14:00:00.000Z',
			next_occurrence_end: '2026-12-01T20:00:00.000Z',
			ride_details: [
				{
					external_event_url: null,
					external_group_url:
						'https://www.google.com/url?q=https%3A%2F%2Fwww.instagram.com%2Fp%2Fexample-rar%2F%3Futm_source%3Dig',
					external_organizer_name: null,
					image_urls: []
				}
			]
		},
		new Set()
	);
	assert.equal(normalizedDirectoryRow.externalEventUrl, null);
	assert.equal(normalizedDirectoryRow.externalGroupUrl, 'https://www.instagram.com/p/example-rar/');
});
