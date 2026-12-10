import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import sharp from 'sharp';
import { importMeetupRoadCyclingTopic, mapGroupEventToSeedEvent } from './meetup-topic-imports.js';
import {
	BIKE_OPTION_IDS,
	DIFFICULTY_LEVEL_IDS,
	buildOccurrenceSchedule,
	classifyRideBikeCategoryOptionIds,
	deriveRideTraits,
	extractLocationName,
	fetchExistingRideEventsBySourceId,
	hasNegatedBeginnerPhrase,
	importRideSeedData,
	inferRideDifficultyLevelIds,
	reconcileImportedRideTaxonomy
} from './ride-imports.js';
import { parseDateOnly } from './rideRecurrence.js';
import {
	extractRideCity,
	extractRideState,
	formatRideCardLocation
} from '../rides/widgetConfig.js';
import { parseBtwPhxCalendarData } from './btwphx-imports.js';
import { normalizeRideListRow, queryPublishedUpcomingRides } from './rideDirectory.js';
import {
	isValidExternalEventUrlInput,
	normalizeRidePayload,
	resolveExternalRideMetadata
} from './ridePayload.js';
import { parseWeeklyRidesRssFeed } from './weeklyrides-imports.js';

function createSourceLookupSupabase(rows) {
	const queries = [];
	return {
		queries,
		supabase: {
			from(table) {
				assert.equal(table, 'activity_events');
				return {
					select(columns) {
						assert.equal(
							columns,
							'id,slug,title,source_event_id,start_latitude,start_longitude,ride_details(image_urls)'
						);
						return {
							in: async (column, values) => {
								queries.push({ column, values });
								return {
									data: rows.filter((row) => values.includes(row.source_event_id)),
									error: null
								};
							}
						};
					}
				};
			}
		}
	};
}

test('fetchExistingRideEventsBySourceId matches exact source IDs by default', async () => {
	const sourceId = 'https://meetup.example/index.php/rides-events/example';
	const aliasId = 'https://meetup.example/index.php/rides/rides-events-card-view/example';
	const { queries, supabase } = createSourceLookupSupabase([
		{
			id: 'activity-1',
			slug: 'sample-ride',
			title: 'Sample Ride',
			source_event_id: sourceId,
			start_latitude: 33.4,
			start_longitude: -112.1,
			ride_details: [{ image_urls: ['existing.jpg'] }]
		},
		{
			id: 'activity-alias',
			slug: 'sample-ride-alias',
			title: 'Sample Ride Alias',
			source_event_id: aliasId,
			ride_details: { image_urls: [] }
		}
	]);

	const existing = await fetchExistingRideEventsBySourceId(supabase, [sourceId, sourceId]);

	assert.deepEqual(queries, [{ column: 'source_event_id', values: [sourceId] }]);
	assert.equal(existing.size, 1);
	assert.deepEqual(existing.get(sourceId), {
		sourceEventId: sourceId,
		activityId: 'activity-1',
		slug: 'sample-ride',
		title: 'Sample Ride',
		start_latitude: 33.4,
		start_longitude: -112.1,
		hasImage: true
	});
});

test('fetchExistingRideEventsBySourceId maps WeeklyRides URL aliases to feed IDs', async () => {
	const feedSourceId = 'https://calendar.example.test/index.php/rides-events/example';
	const storedSourceId =
		'https://calendar.example.test/index.php/rides/rides-events-card-view/example';
	const { queries, supabase } = createSourceLookupSupabase([
		{
			id: 'activity-weeklyrides',
			slug: 'weekly-ride',
			title: 'Weekly Ride',
			source_event_id: storedSourceId,
			start_latitude: null,
			start_longitude: null,
			ride_details: { image_urls: [] }
		}
	]);

	const existing = await fetchExistingRideEventsBySourceId(supabase, [feedSourceId], {
		includeWeeklyRidesAliases: true
	});

	assert.deepEqual(queries, [
		{ column: 'source_event_id', values: [feedSourceId, storedSourceId] }
	]);
	assert.equal(existing.get(feedSourceId)?.activityId, 'activity-weeklyrides');
	assert.equal(existing.get(feedSourceId)?.sourceEventId, storedSourceId);
});

test('fetchExistingRideEventsBySourceId prefers an exact WeeklyRides source ID over an alias', async () => {
	const feedSourceId = 'https://calendar.example.test/index.php/rides-events/example';
	const aliasSourceId =
		'https://calendar.example.test/index.php/rides/rides-events-card-view/example';
	const { supabase } = createSourceLookupSupabase([
		{
			id: 'activity-alias',
			slug: 'weekly-ride-alias',
			title: 'Weekly Ride Alias',
			source_event_id: aliasSourceId
		},
		{
			id: 'activity-exact',
			slug: 'weekly-ride-exact',
			title: 'Weekly Ride Exact',
			source_event_id: feedSourceId
		}
	]);

	const existing = await fetchExistingRideEventsBySourceId(supabase, [feedSourceId], {
		includeWeeklyRidesAliases: true
	});

	assert.equal(existing.get(feedSourceId)?.activityId, 'activity-exact');
});

function createSupabase(existingImageUrls = [], hasExistingRide = true) {
	const imageUpdates = [];
	const coordinateUpdates = [];
	const storedMedia = [];
	const uploadedObjects = [];
	const existingRide = {
		id: 'activity-1',
		slug: 'sample-ride',
		title: 'Sample Ride',
		source_event_id: 'source-1',
		ride_details: { image_urls: existingImageUrls }
	};

	return {
		imageUpdates,
		coordinateUpdates,
		storedMedia,
		uploadedObjects,
		supabase: {
			from(table) {
				if (table === 'activity_events') {
					return {
						select() {
							return {
								eq() {
									return {
										maybeSingle: async () => ({
											data: hasExistingRide ? existingRide : null,
											error: null
										})
									};
								}
							};
						},
						update(payload) {
							return {
								eq(column, value) {
									coordinateUpdates.push({ payload, column, value });
									return Promise.resolve({ error: null });
								}
							};
						}
					};
				}

				if (table === 'ride_details') {
					return {
						upsert(payload) {
							imageUpdates.push({
								payload,
								column: 'activity_event_id',
								value: payload.activity_event_id
							});
							return Promise.resolve({ error: null });
						}
					};
				}

				if (table === 'media_assets') {
					return {
						select() {
							return {
								eq() {
									return {
										eq() {
											return {
												maybeSingle: async () => ({ data: null, error: null })
											};
										}
									};
								}
							};
						},
						upsert(payload) {
							storedMedia.push(payload);
							return {
								select() {
									return {
										single: async () => ({
											data: { id: 'media-1', ...payload },
											error: null
										})
									};
								}
							};
						}
					};
				}

				throw new Error(`Unexpected table: ${table}`);
			},
			storage: {
				from(bucketId) {
					return {
						upload: async (objectPath, buffer, options) => {
							uploadedObjects.push({ bucketId, objectPath, buffer, options });
							return { error: null };
						},
						getPublicUrl(objectPath) {
							return {
								data: {
									publicUrl: `https://storage.example/${bucketId}/${objectPath}`
								}
							};
						}
					};
				}
			}
		}
	};
}

function sourceEvent(overrides = {}) {
	return {
		id: 'source-1',
		title: 'Sample Ride',
		description: 'A ride with a source image.',
		location: 'Phoenix, AZ',
		timezone: 'America/Phoenix',
		startDate: '2026-07-12',
		endDate: '2026-07-12',
		startHour: 8,
		startMinutes: 0,
		endHour: 10,
		endMinutes: 0,
		categories: {},
		image: { url: 'https://images.example/source-1.jpg' },
		...overrides
	};
}

async function importExistingRide(supabase, fetchHttp) {
	return importRideSeedData(
		supabase,
		{ events: [sourceEvent({ startLatitude: 33.4484, startLongitude: -112.074 })] },
		{
			requireGeocoding: false,
			skipGeocoding: true,
			reconcileMissingImages: true,
			fetchHttp
		}
	);
}

test('importRideSeedData fills a missing image on an existing ride', async (t) => {
	const originalFetch = globalThis.fetch;
	const jpeg = await sharp({
		create: { width: 8, height: 8, channels: 3, background: '#ff0000' }
	})
		.jpeg()
		.toBuffer();
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	globalThis.fetch = async (url) => {
		assert.equal(url, 'https://images.example/source-1.jpg');
		return new Response(jpeg, {
			status: 200,
			headers: { 'content-type': 'image/jpeg' }
		});
	};

	const { supabase, imageUpdates, storedMedia, uploadedObjects } = createSupabase();
	const result = await importExistingRide(supabase, (url) => globalThis.fetch(url));

	assert.equal(uploadedObjects.length, 1);
	assert.equal(storedMedia.length, 1);
	assert.equal(imageUpdates.length, 1);
	assert.equal(imageUpdates[0].column, 'activity_event_id');
	assert.equal(imageUpdates[0].value, 'activity-1');
	assert.equal(imageUpdates[0].payload.image_urls.length, 1);
	assert.equal(result.reconciledImages.length, 1);
	assert.equal(result.imageFailures.length, 0);
});

test('importRideSeedData keeps an existing ride image unchanged', async (t) => {
	const originalFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = originalFetch;
	});
	globalThis.fetch = async () => {
		throw new Error('The source image should not be requested.');
	};

	const { supabase, imageUpdates, storedMedia, uploadedObjects } = createSupabase([
		'https://storage.example/ride-media/existing.jpg'
	]);
	const result = await importExistingRide(supabase);

	assert.equal(uploadedObjects.length, 0);
	assert.equal(storedMedia.length, 0);
	assert.equal(imageUpdates.length, 0);
	assert.equal(result.reconciledImages.length, 0);
	assert.equal(result.imageFailures.length, 0);
});

test('importRideSeedData existingOnly mode does not insert source rides', async () => {
	const { supabase, imageUpdates, storedMedia, uploadedObjects } = createSupabase([], false);
	const result = await importRideSeedData(
		supabase,
		{ events: [sourceEvent()] },
		{
			requireGeocoding: false,
			skipGeocoding: true,
			reconcileMissingImages: true,
			existingOnly: true
		}
	);

	assert.equal(uploadedObjects.length, 0);
	assert.equal(storedMedia.length, 0);
	assert.equal(imageUpdates.length, 0);
	assert.deepEqual(result.skippedNotExisting, [
		{ sourceEventId: 'source-1', title: 'Sample Ride' }
	]);
});

test('importRideSeedData updates missing existing coordinates when requested', async () => {
	const { supabase, coordinateUpdates } = createSupabase([], true);
	const result = await importRideSeedData(
		supabase,
		{ events: [sourceEvent({ startLatitude: 33.4484, startLongitude: -112.074 })] },
		{
			requireGeocoding: false,
			skipGeocoding: true,
			skipImageUpload: true,
			existingOnly: true,
			updateExistingCoordinates: true
		}
	);

	assert.equal(coordinateUpdates.length, 1);
	assert.equal(coordinateUpdates[0].column, 'id');
	assert.equal(coordinateUpdates[0].value, 'activity-1');
	assert.deepEqual(result.coordinatesUpdated, [
		{ sourceEventId: 'source-1', activityId: 'activity-1', title: 'Sample Ride' }
	]);
});

test('mapGroupEventToSeedEvent and importMeetupRoadCyclingTopic filter non-US/tour Meetup events, null (0, 0), and extract real venue names', async () => {
	const usGroup = {
		id: 'g-boise',
		name: 'Boise Road Riders',
		urlname: 'boise-road-riders',
		city: 'Boise',
		state: 'ID',
		country: 'us',
		timezone: 'America/Boise'
	};

	const validZeroCoordEvent = mapGroupEventToSeedEvent(usGroup, {
		id: 'ev-1',
		title: 'Foothills Morning Climb',
		eventUrl: 'https://www.meetup.com/boise-road-riders/events/1/',
		description: 'Friendly no drop group ride.',
		dateTime: '2026-08-15T08:00:00-06:00',
		endTime: '2026-08-15T10:30:00-06:00',
		isOnline: false,
		venue: {
			name: 'Camel Back Park',
			address: '1200 Heron St',
			city: 'Boise',
			state: 'ID',
			country: 'us',
			lat: 0,
			lon: 0
		}
	});
	assert.ok(validZeroCoordEvent);
	assert.equal(validZeroCoordEvent.startLocationName, 'Camel Back Park');
	assert.equal(validZeroCoordEvent.startLatitude, null);
	assert.equal(validZeroCoordEvent.startLongitude, null);
	assert.equal(validZeroCoordEvent.geocodeCountryCodes, 'us');

	assert.equal(
		mapGroupEventToSeedEvent(
			{ ...usGroup, country: 'id', timezone: 'Asia/Makassar' },
			{
				id: 'ev-bali',
				title: 'Bali Sunrise Ride',
				eventUrl: 'https://www.meetup.com/bali-riders/events/2/',
				dateTime: '2026-08-15T06:00:00+08:00',
				venue: { name: 'Ubud Square', city: 'Bali', country: 'id', lat: -8.5069, lon: 115.2625 }
			}
		),
		null
	);

	assert.equal(
		mapGroupEventToSeedEvent(usGroup, {
			id: 'ev-online',
			title: 'Zwift Virtual Social',
			eventUrl: 'https://www.meetup.com/boise-road-riders/events/3/',
			dateTime: '2026-08-15T18:00:00-06:00',
			isOnline: true
		}),
		null
	);

	assert.equal(
		mapGroupEventToSeedEvent(usGroup, {
			id: 'ev-tour',
			title: '6-Day Sun Valley Boutique Cycling Tour',
			eventUrl: 'https://www.meetup.com/boise-road-riders/events/4/',
			description: 'Includes boutique hotels, luggage transfers, and double occupancy.',
			dateTime: '2026-08-15T08:00:00-06:00',
			endTime: '2026-08-21T17:00:00-06:00',
			venue: { name: 'Boise Depot', city: 'Boise', state: 'ID', country: 'us' }
		}),
		null
	);

	const graphqlOperations = [];
	const fetchHttp = async (_url, options) => {
		const body = JSON.parse(String(options.body));
		graphqlOperations.push({
			operationName: body.operationName,
			variables: body.variables
		});
		if (body.operationName === 'getAllTopicGroupsByUrlkey') {
			return new Response(
				JSON.stringify({
					data: {
						topicByUrlkey: {
							id: 't1',
							name: 'Road Cycling',
							groups: {
								edges: [
									{
										node: {
											id: 'g-id',
											name: 'Bali Cycling Club',
											city: 'Denpasar',
											state: '',
											country: 'id',
											urlname: 'bali-cycling-club'
										}
									},
									{
										node: {
											id: 'g-us',
											name: 'Tempe Road Club',
											city: 'Tempe',
											state: 'AZ',
											country: 'US',
											urlname: 'tempe-road-club'
										}
									}
								],
								pageInfo: { endCursor: null, hasNextPage: false }
							}
						}
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(
			JSON.stringify({
				data: {
					groupByUrlname: {
						id: 'g-us',
						name: 'Tempe Road Club',
						urlname: 'tempe-road-club',
						city: 'Tempe',
						state: 'AZ',
						country: 'US',
						timezone: 'America/Phoenix',
						events: {
							totalCount: 1,
							pageInfo: { endCursor: null, hasNextPage: false },
							edges: [
								{
									node: {
										id: 'e-100',
										title: 'Tuesday Loops',
										eventUrl: 'https://www.meetup.com/tempe-road-club/events/100/',
										description: 'Friendly no drop group ride.',
										dateTime: '2026-10-06T18:00:00-07:00',
										endTime: '2026-10-06T20:00:00-07:00',
										isOnline: false,
										venue: {
											name: 'Tempe Beach Park',
											address: '80 W Rio Salado Pkwy',
											city: 'Tempe',
											state: 'AZ',
											country: 'US',
											lat: 33.4295,
											lon: -111.943
										}
									}
								}
							]
						}
					}
				}
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } }
		);
	};

	/** @type {any} */
	const meetupDryRun = await importMeetupRoadCyclingTopic(
		{},
		{
			dryRun: true,
			onlyNew: false,
			skipGeocoding: true,
			skipImageUpload: true,
			horizonDays: 0,
			fetchHttp
		}
	);

	assert.equal(meetupDryRun.groupCount, 1);
	assert.deepEqual(
		graphqlOperations
			.filter((op) => op.operationName === 'getGroupUpcomingEvents')
			.map((op) => op.variables.urlname),
		['tempe-road-club']
	);
	assert.equal(meetupDryRun.mapped.length, 1);
	assert.equal(meetupDryRun.mapped[0].activity.start_location_name, 'Tempe Beach Park');
	assert.equal(meetupDryRun.mapped[0].ride.is_no_drop, true);

	const guamSeed = mapGroupEventToSeedEvent(
		{
			urlname: 'guam-cycling-club',
			name: 'Guam Cycling Club',
			city: 'Hagåtña',
			state: 'GU',
			country: 'GU',
			timezone: 'Pacific/Guam'
		},
		{
			id: 'guam-ev-1',
			title: 'Southern Island Spin',
			eventUrl: 'https://www.meetup.com/guam-cycling-club/events/1/',
			dateTime: '2026-12-10T06:30:00+10:00',
			endTime: '2026-12-10T09:00:00+10:00',
			isOnline: false,
			venue: {
				name: 'Chamorro Village',
				address: 'Marine Corps Dr',
				city: 'Hagåtña',
				state: 'GU',
				country: 'GU',
				lat: 13.4757,
				lon: 144.7489
			}
		}
	);
	assert.ok(guamSeed);
	assert.equal(guamSeed.timezone, 'Pacific/Guam');
	assert.equal(guamSeed.startLocationName, 'Chamorro Village');
});

test('mapGroupEventToSeedEvent and importMeetupRoadCyclingTopic skip non-cycling sports, infer bike suitability, and collapse weeklyRecurrence clones into one recurring seed event', async () => {
	const caGroup = {
		id: 'g-lb',
		name: 'Long Beach Bicycling Meetup',
		urlname: 'long-beach-bicycling',
		city: 'Long Beach',
		state: 'CA',
		country: 'US',
		timezone: 'America/Los_Angeles'
	};

	// Off-topic sports are rejected
	assert.equal(
		mapGroupEventToSeedEvent(caGroup, {
			id: 'ev-vb',
			title: 'Beach Volleyball in Pismo Beach',
			eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/vb/',
			description: 'Casual sand volleyball games.',
			dateTime: '2026-12-09T17:00:00-08:00',
			endTime: '2026-12-09T19:00:00-08:00',
			isOnline: false,
			venue: { name: 'Pismo Beach', city: 'Pismo Beach', state: 'CA', country: 'US' }
		}),
		null
	);
	assert.equal(
		mapGroupEventToSeedEvent(caGroup, {
			id: 'ev-tri',
			title: 'Wednesday Evening 5K Trail Run',
			eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/tri/',
			description: 'Casual jogging group on park paths.',
			dateTime: '2026-12-09T17:00:00-08:00',
			endTime: '2026-12-09T19:00:00-08:00',
			isOnline: false,
			venue: { name: 'Fiesta Island', city: 'San Diego', state: 'CA', country: 'US' }
		}),
		null
	);

	// Gravel suitability inferred from event copy instead of hardcoding Road
	const gravelSeed = mapGroupEventToSeedEvent(caGroup, {
		id: 'ev-gravel',
		title: 'Pacific Coast Gravel Loop',
		eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/gravel/',
		description: 'Evening coastal gravel spin on unpaved fire roads.',
		dateTime: '2026-12-10T18:00:00-08:00',
		endTime: '2026-12-10T20:30:00-08:00',
		isOnline: false,
		venue: {
			name: 'Santa Monica Pier',
			address: '200 Santa Monica Pier',
			city: 'Santa Monica',
			state: 'CA',
			country: 'US',
			lat: 34.0094,
			lon: -118.4973
		},
		series: {
			description: 'Weekly on Thursday',
			weeklyRecurrence: {
				weeklyDaysOfWeek: ['THURSDAY'],
				weeklyInterval: 1
			}
		}
	});
	assert.ok(gravelSeed);
	assert.deepEqual(gravelSeed.categories.cat_L7VpwwziHgCs0DV1r7T6p, ['opt_gykJ9KX9fukVjmHVaXqXu']);
	assert.deepEqual(gravelSeed.repeat, {
		period: 'week',
		value: 1,
		week: { days: [4] }
	});

	const fetchHttp = async (_url, options) => {
		const body = JSON.parse(String(options.body));
		if (body.operationName === 'getAllTopicGroupsByUrlkey') {
			return new Response(
				JSON.stringify({
					data: {
						topicByUrlkey: {
							id: 't1',
							name: 'Road Cycling',
							groups: {
								edges: [{ node: caGroup }],
								pageInfo: { endCursor: null, hasNextPage: false }
							}
						}
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response(
			JSON.stringify({
				data: {
					groupByUrlname: {
						...caGroup,
						events: {
							totalCount: 3,
							pageInfo: { endCursor: null, hasNextPage: false },
							edges: [
								{
									node: {
										id: 'e-vb',
										title: 'Beach Volleyball in Pismo Beach',
										eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/vb/',
										description: 'Sand volleyball social.',
										dateTime: '2026-12-08T17:00:00-08:00',
										endTime: '2026-12-08T19:00:00-08:00',
										isOnline: false,
										venue: { name: 'Pismo Beach', city: 'Pismo Beach', state: 'CA', country: 'US' }
									}
								},
								{
									node: {
										id: 'e-w1',
										title: "LET'S RIDE!",
										eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/w1/',
										description: 'Fun and casual social ride around Long Beach.',
										dateTime: '2026-12-09T19:00:00-08:00',
										endTime: '2026-12-09T22:00:00-08:00',
										isOnline: false,
										venue: {
											name: 'Long Beach Windsurf Center',
											address: '3850 E Ocean Blvd',
											city: 'Long Beach',
											state: 'CA',
											country: 'US',
											lat: 33.760357,
											lon: -118.14827
										},
										series: {
											description: 'Weekly on Wednesday',
											weeklyRecurrence: {
												weeklyDaysOfWeek: ['WEDNESDAY'],
												weeklyInterval: 1
											}
										}
									}
								},
								{
									node: {
										id: 'e-w2',
										title: "LET'S RIDE!",
										eventUrl: 'https://www.meetup.com/long-beach-bicycling/events/w2/',
										description: 'Fun and casual social ride around Long Beach.',
										dateTime: '2026-12-16T19:00:00-08:00',
										endTime: '2026-12-16T22:00:00-08:00',
										isOnline: false,
										venue: {
											name: 'Long Beach Windsurf Center',
											address: '3850 E Ocean Blvd',
											city: 'Long Beach',
											state: 'CA',
											country: 'US',
											lat: 33.760357,
											lon: -118.14827
										},
										series: {
											description: 'Weekly on Wednesday',
											weeklyRecurrence: {
												weeklyDaysOfWeek: ['WEDNESDAY'],
												weeklyInterval: 1
											}
										}
									}
								}
							]
						}
					}
				}
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } }
		);
	};

	/** @type {any} */
	const dryRun = await importMeetupRoadCyclingTopic(
		{},
		{
			dryRun: true,
			onlyNew: false,
			skipGeocoding: true,
			skipImageUpload: true,
			horizonDays: 0,
			fetchHttp
		}
	);

	assert.equal(dryRun.feedEventCount, 1);
	assert.equal(dryRun.mapped.length, 1);
	assert.equal(dryRun.mapped[0].activity.title, "LET'S RIDE!");
	assert.equal(dryRun.mapped[0].recurrenceRule?.frequency, 'weekly');
	assert.deepEqual(dryRun.mapped[0].recurrenceRule?.by_weekdays, [3]);
});

test('parseWeeklyRidesRssFeed drops Touring and overseas listings and populates clean venue names when external links wrap images', () => {
	const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <lastBuildDate>Sat, 10 Oct 2026 12:00:00 GMT</lastBuildDate>
    <item>
      <title>Tour de Plantersville</title>
      <link>https://www.weeklyrides.com/index.php/rides-events/tour-de-plantersville</link>
      <guid>https://www.weeklyrides.com/index.php/rides-events/tour-de-plantersville</guid>
      <pubDate>Sat, 10 Oct 2026 13:00:00 GMT</pubDate>
      <description><![CDATA[
        <p><a href="https://tourdeplantersville.example.org"><img src="/images/banner.jpg" alt="" /></a></p>
        <p><strong>OCT</strong><br /><strong>24</strong></p>
        <p><strong>Location:</strong> Plantersville, TX</p>
        <p><strong>Category:</strong> Events</p>
      ]]></description>
    </item>
    <item>
      <title>Pyrenees Climbing Week</title>
      <link>https://www.weeklyrides.com/index.php/rides-events/pyrenees-week</link>
      <guid>https://www.weeklyrides.com/index.php/rides-events/pyrenees-week</guid>
      <pubDate>Sat, 10 Oct 2026 13:00:00 GMT</pubDate>
      <description><![CDATA[
        <p><strong>OCT</strong><br /><strong>24</strong></p>
        <p><strong>Location:</strong> Girona, Spain</p>
        <p><strong>Category:</strong> Road Cycling</p>
      ]]></description>
    </item>
    <item>
      <title>Blue Ridge Cross-State Trek</title>
      <link>https://www.weeklyrides.com/index.php/rides-events/blue-ridge-trek</link>
      <guid>https://www.weeklyrides.com/index.php/rides-events/blue-ridge-trek</guid>
      <pubDate>Sat, 10 Oct 2026 13:00:00 GMT</pubDate>
      <description><![CDATA[
        <p><strong>OCT</strong><br /><strong>24</strong></p>
        <p><strong>Location:</strong> Asheville, NC</p>
        <p><strong>Category:</strong> Touring</p>
      ]]></description>
    </item>
  </channel>
</rss>`;

	const parsed = parseWeeklyRidesRssFeed(xml);
	assert.equal(parsed.events.length, 1);
	assert.equal(parsed.events[0].title, 'Tour de Plantersville');
	assert.equal(parsed.events[0].startLocationName, 'Plantersville, TX');
	assert.equal(parsed.events[0].links[0].text, 'Plantersville, TX');
	assert.equal(extractLocationName(parsed.events[0]), 'Plantersville, TX');
});

test('extractLocationName and importRideSeedData reject Meetup placeholders, null (0, 0), and skip non-US/tour seeds', async () => {
	assert.equal(
		extractLocationName({
			title: 'Saturday Roll',
			location: 'Papago Park, Phoenix, AZ',
			links: [{ url: 'https://meetup.com/e/1', text: 'Meetup event' }]
		}),
		'Papago Park'
	);

	/** @type {any} */
	const dryRun = await importRideSeedData(
		{},
		{
			events: [
				sourceEvent({
					id: 'clean-us',
					title: 'Tempe Social Spin',
					description: 'Beginner friendly no drop ride.',
					location: '80 W Rio Salado Pkwy, Tempe, AZ, US',
					links: [{ url: 'https://meetup.com/e/2', text: 'Meetup event' }],
					startLatitude: 0,
					startLongitude: 0
				}),
				sourceEvent({
					id: 'non-us-tz',
					title: 'Madrid Loop',
					location: 'Madrid, Spain',
					timezone: 'Europe/Madrid'
				})
			]
		},
		{
			dryRun: true,
			requireGeocoding: false,
			skipGeocoding: true
		}
	);

	assert.equal(dryRun.mapped.length, 1);
	assert.equal(dryRun.mapped[0].activity.start_location_name, 'Tempe, AZ');
	assert.equal(dryRun.mapped[0].activity.start_latitude, null);
	assert.equal(dryRun.mapped[0].activity.start_longitude, null);
	assert.equal(dryRun.mapped[0].ride.is_no_drop, true);
	assert.equal(dryRun.skippedInvalid.length, 1);
	assert.equal(dryRun.skippedInvalid[0].sourceEventId, 'non-us-tz');
});

test('Meetup import maps real venue, external URL, organizer name, clean description, and null pace_notes', async () => {
	const seedEvent = mapGroupEventToSeedEvent(
		{
			name: 'One Love Cycling',
			urlname: 'one-love-cycling',
			city: 'Sunrise',
			state: 'FL',
			country: 'us',
			timezone: 'America/New_York'
		},
		{
			id: 'vxkztryjcpbcc',
			title: 'One Love Cycling Club Ride',
			description:
				'We meet behind the 7Eleven/Exxon at the Westgate Square Shopping Centre.\n\nRoll out at 7:00am sharp.',
			eventUrl: 'https://www.meetup.com/one-love-cycling/events/vxkztryjcpbcc/',
			dateTime: '2026-11-21T07:00:00-05:00',
			endTime: '2026-11-21T10:00:00-05:00',
			venue: {
				name: 'Westgate Square',
				address: '15810 W State Road 84',
				city: 'Sunrise',
				state: 'FL',
				country: 'us',
				lat: 26.118,
				lon: -80.36
			}
		}
	);

	const result = await importRideSeedData(
		{},
		{ events: [seedEvent] },
		{
			slugPrefix: 'meetup-',
			dryRun: true,
			requireGeocoding: false,
			skipGeocoding: true
		}
	);

	assert.ok(Array.isArray(result.mapped));
	assert.equal(result.mapped.length, 1);
	const [mapped] = result.mapped;
	assert.equal(mapped.activity.start_location_name, 'Westgate Square');
	assert.equal(
		mapped.activity.start_location_address,
		'Westgate Square, 15810 W State Road 84, Sunrise, FL, US'
	);
	assert.equal(
		mapped.activity.description,
		'We meet behind the 7Eleven/Exxon at the Westgate Square Shopping Centre.\n\nRoll out at 7:00am sharp.'
	);
	assert.doesNotMatch(
		mapped.activity.description,
		/Meetup group:|Meetup event:|More information:/i
	);
	assert.equal(
		mapped.ride.external_event_url,
		'https://www.meetup.com/one-love-cycling/events/vxkztryjcpbcc/'
	);
	assert.equal(mapped.ride.external_group_url, 'https://www.meetup.com/one-love-cycling/');
	assert.equal(mapped.ride.external_organizer_name, 'One Love Cycling');
	assert.equal(mapped.ride.pace_notes, null);
});

test('WeeklyRides import populates venue, external registration URL, organizer, and clean description', async () => {
	const rssXml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <lastBuildDate>Sat, 21 Nov 2026 10:00:00 GMT</lastBuildDate>
    <item>
      <title>NCCX 2026 Cyclo-Cross Series NCGP</title>
      <link>https://www.weeklyrides.com/index.php/rides-events/9343-nccx-2026-cyclo-cross-series-ncgp-46348</link>
      <guid>https://www.weeklyrides.com/index.php/rides-events/9343-nccx-2026-cyclo-cross-series-ncgp-46348</guid>
      <pubDate>Sat, 21 Nov 2026 13:00:00 GMT</pubDate>
      <description><![CDATA[
        <div><strong>NOV</strong><br/><strong>21</strong></div>
        <p><strong>Location:</strong> Hendersonville, NC</p>
        <p><strong>Category:</strong> Gravel/Mtb</p>
        <p><a href="https://www.nccyclocross.com/">NC Cyclocross</a></p>
      ]]></description>
    </item>
  </channel>
</rss>`;

	const parsed = parseWeeklyRidesRssFeed(rssXml);
	const result = await importRideSeedData(
		{},
		{ events: parsed.events },
		{
			slugPrefix: 'weeklyrides-',
			dryRun: true,
			requireGeocoding: false,
			skipGeocoding: true
		}
	);

	assert.ok(Array.isArray(result.mapped));
	assert.equal(result.mapped.length, 1);
	const [mapped] = result.mapped;
	assert.equal(mapped.activity.start_location_name, 'Hendersonville');
	assert.equal(mapped.activity.start_location_address, 'Hendersonville, NC');
	assert.equal(mapped.activity.description, 'Location: Hendersonville, NC\nCategory: Gravel/Mtb');
	assert.doesNotMatch(
		mapped.activity.description,
		/Event link:|WeeklyRides listing:|More information:/i
	);
	assert.equal(mapped.ride.external_event_url, null);
	assert.equal(mapped.ride.external_group_url, 'https://www.nccyclocross.com/');
	assert.equal(mapped.ride.external_organizer_name, 'NC Cyclocross');
	assert.equal(mapped.ride.pace_notes, null);
});

test('BTWPHX and seed imports store external organizer/url without overwriting venue or appending link footers', async () => {
	const parsed = parseBtwPhxCalendarData({
		result: true,
		value: [
			{
				id: 'btw-rar-1',
				title: 'RAR Bikepacking Trip',
				description: 'Come join us for our annual fall beginner bikepacking trip!',
				location: '11570 N Oracle Rd, Tucson, AZ 85737, United States',
				timezone: 'America/Phoenix',
				startDate: '2026-11-21',
				endDate: '2026-11-22',
				startHour: 7,
				startMinutes: 0,
				endHour: 15,
				endMinutes: 0,
				links: [
					{
						text: 'RAR Tucson',
						url: 'https://www.instagram.com/p/example-rar/'
					}
				]
			}
		]
	});

	const result = await importRideSeedData(
		{},
		{ events: parsed.events },
		{
			dryRun: true,
			requireGeocoding: false,
			skipGeocoding: true
		}
	);

	assert.ok(Array.isArray(result.mapped));
	assert.equal(result.mapped.length, 1);
	const [mapped] = result.mapped;
	assert.equal(mapped.activity.start_location_name, '11570 N Oracle Rd');
	assert.equal(
		mapped.activity.description,
		'Come join us for our annual fall beginner bikepacking trip!'
	);
	assert.doesNotMatch(mapped.activity.description, /More information:/i);
	assert.equal(mapped.ride.external_event_url, null);
	assert.equal(mapped.ride.external_group_url, 'https://www.instagram.com/p/example-rar/');
	assert.equal(mapped.ride.external_organizer_name, 'RAR Tucson');
	assert.equal(mapped.ride.pace_notes, null);
});

test('normalizeRidePayload restricts external_event_url to null or http/https URLs and trims external_organizer_name', () => {
	const validHttps = normalizeRidePayload({
		title: 'Club Ride',
		externalEventUrl: '  https://www.meetup.com/one-love-cycling/events/123/  ',
		externalOrganizerName: '  One Love Cycling  '
	});
	assert.equal(
		validHttps.ride.external_event_url,
		'https://www.meetup.com/one-love-cycling/events/123/'
	);
	assert.equal(validHttps.ride.external_organizer_name, 'One Love Cycling');

	const validHttp = normalizeRidePayload({
		title: 'Local Ride',
		external_event_url: 'http://nccyclocross.com/register',
		external_organizer_name: '   '
	});
	assert.equal(validHttp.ride.external_event_url, 'http://nccyclocross.com/register');
	assert.equal(validHttp.ride.external_organizer_name, null);

	for (const unsafeUrl of [
		'',
		'   ',
		'javascript:alert(1)',
		'data:text/html,<script>alert(1)</script>',
		'ftp://files.example.com/ride.gpx',
		'//evil.example/ride',
		'/ride/local-path',
		'https://example.com/with spaces'
	]) {
		const normalized = normalizeRidePayload({
			title: 'Unsafe Link Test',
			externalEventUrl: unsafeUrl
		});
		assert.equal(
			normalized.ride.external_event_url,
			null,
			`Expected ${JSON.stringify(unsafeUrl)} to normalize to null`
		);
	}

	assert.equal(isValidExternalEventUrlInput(''), true);
	assert.equal(isValidExternalEventUrlInput('https://www.bikereg.com/event'), true);
	assert.equal(isValidExternalEventUrlInput('javascript:alert(1)'), false);
	assert.equal(isValidExternalEventUrlInput('ftp://example.com'), false);
});

test('formatRideCardLocation formats venue plus city and state across US and international addresses', () => {
	const usMeetup = {
		startLocationName: 'Long Beach Windsurf Center',
		startLocationAddress: 'Long Beach Windsurf Center, 3850 E Ocean Blvd, Long Beach, CA, US'
	};
	assert.equal(extractRideCity(usMeetup), 'Long Beach');
	assert.equal(extractRideState(usMeetup), 'CA');
	assert.equal(formatRideCardLocation(usMeetup), 'Long Beach Windsurf Center · Long Beach, CA');

	const usZip = {
		startLocationName: '8626 N Central Ave',
		startLocationAddress: '8626 N Central Ave, Phoenix, AZ 85021, USA'
	};
	assert.equal(formatRideCardLocation(usZip), '8626 N Central Ave · Phoenix, AZ');

	const cityOnly = {
		startLocationName: 'Hendersonville',
		startLocationAddress: 'Hendersonville, NC'
	};
	assert.equal(formatRideCardLocation(cityOnly), 'Hendersonville, NC');

	const spainMeetup = {
		startLocationName: 'Casa de Campo',
		startLocationAddress: 'Casa de Campo, Pabellón Multiusos I, Madrid, ES'
	};
	assert.equal(extractRideCity(spainMeetup), 'Madrid');
	assert.equal(extractRideState(spainMeetup), 'ES');
	assert.equal(formatRideCardLocation(spainMeetup), 'Casa de Campo · Madrid, ES');

	const ukMeetup = {
		startLocationName: 'Tennis Court next to Maindy Velodrome',
		startLocationAddress:
			'Tennis Court next to Maindy Velodrome, Gelligaer Street Park 25, Gelligaer St, Cardiff, X5, GB'
	};
	assert.equal(
		formatRideCardLocation(ukMeetup),
		'Tennis Court next to Maindy Velodrome · Cardiff, GB'
	);

	const indiaMeetup = {
		startLocationName: 'Town Hall',
		startLocationAddress: 'Town Hall, Near by Palace Road, Thrissur, Kerala, IN'
	};
	assert.equal(formatRideCardLocation(indiaMeetup), 'Town Hall · Thrissur, Kerala');

	const legacyPlaceholder = {
		startLocationName: 'Meetup event',
		startLocationAddress: 'Westgate Square, 15810 W State Road 84, Sunrise, FL, US'
	};
	assert.equal(formatRideCardLocation(legacyPlaceholder), 'Westgate Square · Sunrise, FL');
});

test('rideDirectory exposes structured external fields and searches external_organizer_name', async () => {
	const normalizedRow = normalizeRideListRow(
		{
			id: 'ride-ext-1',
			source_event_id: 'meetup:12345',
			title: 'Sunrise Social Roll',
			slug: 'sunrise-social-roll',
			summary: 'Morning loop',
			description: 'Meet at Westgate Square',
			timezone: 'America/New_York',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Westgate Square',
			start_location_address: 'Westgate Square, Sunrise, FL, US',
			start_latitude: 26.13,
			start_longitude: -80.36,
			next_occurrence_start: '2026-12-01T13:00:00.000Z',
			next_occurrence_end: '2026-12-01T15:00:00.000Z',
			ride_details: [
				{
					external_event_url: 'https://www.meetup.com/freewheelers/events/12345/',
					external_organizer_name: 'South Florida Freewheelers',
					image_urls: []
				}
			],
			group: null,
			difficulty_links: [],
			discipline_links: []
		},
		new Set(['ride-ext-1'])
	);

	assert.equal(normalizedRow.source_event_id, 'meetup:12345');
	assert.equal(normalizedRow.sourceEventId, 'meetup:12345');
	assert.equal(
		normalizedRow.external_event_url,
		'https://www.meetup.com/freewheelers/events/12345/'
	);
	assert.equal(normalizedRow.externalEventUrl, 'https://www.meetup.com/freewheelers/events/12345/');
	assert.equal(normalizedRow.external_organizer_name, 'South Florida Freewheelers');
	assert.equal(normalizedRow.externalOrganizerName, 'South Florida Freewheelers');
	assert.equal(normalizedRow.recurrenceEnabled, true);

	let rideDetailsOrExpr = '';
	let activitySelectCols = '';
	let activityOrExpr = '';
	/** @type {Array<{ col: string; vals: unknown[] }>} */
	const activityInFilters = [];
	const mockSupabase = {
		from(table) {
			/** @type {{ ors: string[]; countExact?: boolean; idIn?: unknown[] }} */
			const state = { ors: [] };
			const builder = {
				select(cols, opts) {
					if (table === 'activity_events') activitySelectCols = cols;
					state.countExact = opts?.count === 'exact';
					return this;
				},
				eq() {
					return this;
				},
				is() {
					return this;
				},
				in(col, vals) {
					if (table === 'activity_events') {
						activityInFilters.push({ col, vals });
						if (col === 'id') state.idIn = vals;
					}
					return this;
				},
				ilike() {
					return this;
				},
				or(expr) {
					state.ors.push(expr);
					if (table === 'ride_details') rideDetailsOrExpr = expr;
					if (table === 'activity_events') activityOrExpr = expr;
					return this;
				},
				gte() {
					return this;
				},
				order() {
					return this;
				},
				limit() {
					return this;
				},
				range() {
					return this;
				},
				then(resolve, reject) {
					if (table === 'ride_details') {
						return Promise.resolve({
							data: [{ activity_event_id: 'ride-ext-1' }],
							error: null
						}).then(resolve, reject);
					}
					if (table === 'activity_events') {
						if (!state.idIn?.includes('ride-ext-1')) {
							return Promise.resolve({
								data: [],
								count: state.countExact ? 0 : null,
								error: null
							}).then(resolve, reject);
						}
						return Promise.resolve({
							data: [
								{
									id: 'ride-ext-1',
									source_event_id: 'meetup:12345',
									title: 'Sunrise Social Roll',
									slug: 'sunrise-social-roll',
									summary: null,
									description: null,
									timezone: 'America/New_York',
									host_user_id: null,
									host_group_id: null,
									start_location_name: 'Westgate Square',
									start_location_address: 'Westgate Square, Sunrise, FL, US',
									start_latitude: 26.13,
									start_longitude: -80.36,
									next_occurrence_start: '2026-12-01T13:00:00.000Z',
									next_occurrence_end: '2026-12-01T15:00:00.000Z',
									upcoming_occurrences: [
										{
											starts_at: '2026-12-01T13:00:00.000Z',
											ends_at: '2026-12-01T15:00:00.000Z',
											status: 'scheduled'
										}
									],
									ride_details: [
										{
											external_event_url: 'https://www.meetup.com/freewheelers/events/12345/',
											external_organizer_name: 'South Florida Freewheelers',
											image_urls: []
										}
									],
									group: null,
									difficulty_links: [],
									discipline_links: []
								}
							],
							count: state.countExact ? 1 : null,
							error: null
						}).then(resolve, reject);
					}
					return Promise.resolve({ data: [], error: null }).then(resolve, reject);
				}
			};
			return builder;
		}
	};

	const result = await queryPublishedUpcomingRides(
		mockSupabase,
		new URLSearchParams('q=Freewheelers'),
		{ nowIso: '2026-11-22T00:00:00.000Z' }
	);

	assert.match(activitySelectCols, /\bsource_event_id\b/);
	assert.match(rideDetailsOrExpr, /external_organizer_name\.ilike\."%Freewheelers%"/);
	assert.doesNotMatch(activityOrExpr, /id\.in\.\(/);
	assert.deepEqual(activityInFilters, [{ col: 'id', vals: ['ride-ext-1'] }]);
	assert.equal(result.data.length, 1);
	assert.equal(result.data[0].externalOrganizerName, 'South Florida Freewheelers');
});

test('rideDirectory search and row normalization resolve legacy external metadata when structured columns are absent', async () => {
	let activityOrExpr = '';
	/** @type {Array<{ col: string; vals: unknown[] }>} */
	const activityInFilters = [];

	const legacyMetadataSupabase = {
		/** @param {string} table */
		from(table) {
			/** @type {{ countExact?: boolean; idIn?: unknown[] }} */
			const state = {};
			const builder = {
				/**
				 * @param {string} _cols
				 * @param {{ count?: string }} [opts]
				 */
				select(_cols, opts) {
					state.countExact = opts?.count === 'exact';
					return this;
				},
				eq() {
					return this;
				},
				is() {
					return this;
				},
				/**
				 * @param {string} col
				 * @param {unknown[]} vals
				 */
				in(col, vals) {
					if (table === 'activity_events') {
						activityInFilters.push({ col, vals });
						if (col === 'id') state.idIn = vals;
					}
					return this;
				},
				ilike() {
					return this;
				},
				/** @param {string} expr */
				or(expr) {
					if (table === 'activity_events') activityOrExpr = expr;
					return this;
				},
				gte() {
					return this;
				},
				order() {
					return this;
				},
				limit() {
					return this;
				},
				range() {
					return this;
				},
				/**
				 * @param {(value: any) => any} resolve
				 * @param {(reason?: any) => any} [reject]
				 */
				then(resolve, reject) {
					if (table === 'ride_details') {
						return Promise.resolve({
							data: [{ activity_event_id: 'ride-legacy-1' }],
							error: null
						}).then(resolve, reject);
					}
					if (table === 'activity_events') {
						if (!state.idIn?.includes('ride-legacy-1')) {
							return Promise.resolve({
								data: [],
								count: state.countExact ? 0 : null,
								error: null
							}).then(resolve, reject);
						}
						return Promise.resolve({
							data: [
								{
									id: 'ride-legacy-1',
									source_event_id: 'meetup:one-love:99',
									title: 'Morning Tempo Ride',
									slug: 'meetup-morning-tempo-ride',
									summary: 'Tempo pace ride',
									description:
										'Tempo pace ride\n\nMeetup group: One Love Cycling\nMeetup event: https://www.meetup.com/one-love-cycling/events/99/',
									timezone: 'America/New_York',
									host_user_id: null,
									host_group_id: null,
									start_location_name: 'Meetup event',
									start_location_address: 'Westgate Square, Sunrise, FL, US',
									start_latitude: 26.13,
									start_longitude: -80.36,
									next_occurrence_start: '2026-12-01T13:00:00.000Z',
									next_occurrence_end: '2026-12-01T15:00:00.000Z',
									upcoming_occurrences: [
										{
											starts_at: '2026-12-01T13:00:00.000Z',
											ends_at: '2026-12-01T15:00:00.000Z',
											status: 'scheduled'
										}
									],
									ride_details: [{ pace_notes: '18-20 mph tempo', image_urls: [] }],
									group: null,
									difficulty_links: [],
									discipline_links: []
								}
							],
							count: state.countExact ? 1 : null,
							error: null
						}).then(resolve, reject);
					}
					return Promise.resolve({ data: [], error: null }).then(resolve, reject);
				}
			};
			return builder;
		}
	};

	const result = await queryPublishedUpcomingRides(
		legacyMetadataSupabase,
		new URLSearchParams('q=tempo'),
		{ nowIso: '2026-11-22T00:00:00.000Z' }
	);

	assert.doesNotMatch(activityOrExpr, /id\.in\.\(/);
	assert.deepEqual(activityInFilters, [{ col: 'id', vals: ['ride-legacy-1'] }]);
	assert.equal(result.data.length, 1);
	assert.equal(
		result.data[0].externalEventUrl,
		'https://www.meetup.com/one-love-cycling/events/99/'
	);
	assert.equal(result.data[0].externalOrganizerName, 'One Love Cycling');

	// Once claimed, explicit nulls on ride_details must NOT resurrect legacy source_event_id links.
	const clearedMigrated = resolveExternalRideMetadata(
		{
			source_event_id: 'https://www.meetup.com/one-love-cycling/events/99/',
			slug: 'meetup-morning-tempo-ride',
			host_user_id: 'host-1',
			description: 'Tempo pace ride'
		},
		{
			external_event_url: null,
			external_organizer_name: null
		}
	);
	assert.deepEqual(clearedMigrated, {
		external_event_url: null,
		external_organizer_name: null
	});

	// Unclaimed migrated rides with null external URL columns recover inline trailing URLs (Phoenix Downtempo).
	assert.deepEqual(
		resolveExternalRideMetadata(
			{
				source_event_id: 'btwphx-phoenix-downtempo',
				slug: 'phoenix-downtempo',
				host_user_id: null,
				host_group_id: null,
				description:
					'Easy social pace around downtown Phoenix. Details: https://www.instagram.com/phxdowntemporide/'
			},
			{
				external_event_url: null,
				external_group_url: null,
				external_organizer_name: null
			}
		),
		{
			external_event_url: 'https://www.instagram.com/phxdowntemporide/',
			external_organizer_name: null
		}
	);

	// Native rides (no source_event_id) and venue names not in address must not synthesize external metadata.
	assert.deepEqual(
		resolveExternalRideMetadata(
			{
				source_event_id: null,
				slug: 'meetup-coffee-spin-native',
				description: 'Bring lights.\n\nMore information:\n\nHost Club: https://hostclub.example.org'
			},
			{}
		),
		{
			external_event_url: null,
			external_organizer_name: null
		}
	);
	assert.deepEqual(
		resolveExternalRideMetadata(
			{
				source_event_id: 'https://calendar.example.org/rides/tempe-lake-loop',
				slug: 'tempe-lake-loop',
				title: 'Tempe Lake Loop',
				description: 'Loop around Tempe Town Lake.',
				start_location_name: 'Tempe Beach Park',
				start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ'
			},
			{}
		),
		{
			external_event_url: 'https://calendar.example.org/rides/tempe-lake-loop',
			external_organizer_name: null
		}
	);
});

const databaseUrl = process.env.ACCOUNTING_TEST_DATABASE_URL;
test(
	'structured external ride fields migration backs up modified rows, preserves real venues and unextractable URLs, saves group URLs, and supports rollback',
	{ skip: !databaseUrl },
	() => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `ride_external_fields_test_${process.pid}`;
		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const run = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const migrationSql = fs.readFileSync(
			'supabase/migrations/20261202060000_add_structured_external_ride_fields.sql',
			'utf8'
		);

		run(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		run(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		try {
			run(
				testDbUrl,
				`
				create table public.activity_events (
					id uuid primary key,
					activity_type text not null default 'ride',
					source_event_id text null,
					host_user_id uuid null,
					host_group_id uuid null,
					slug text not null unique,
					title text not null,
					summary text null,
					description text null,
					start_location_name text null,
					start_location_address text null,
					updated_at timestamptz not null default '2026-01-01T00:00:00Z'
				);

				create table public.ride_details (
					activity_event_id uuid primary key references public.activity_events(id) on delete cascade,
					pace_notes text null,
					updated_at timestamptz not null default '2026-01-01T00:00:00Z'
				);

				insert into public.activity_events (
					id, activity_type, source_event_id, host_user_id, host_group_id, slug, title, summary, description, start_location_name, start_location_address, updated_at
				) values
					-- 1. Meetup ride with street-numbered venue and both event + group page URLs (footer-only summary must not become NULL)
					(
						'00000000-0000-0000-0000-000000000001',
						'ride',
						'meetup:one-love:1',
						null,
						null,
						'meetup-sunrise-club-ride',
						'Sunrise Club Ride',
						'Meetup group: One Love Cycling',
						E'Roll out at 7am sharp.\n\nMeetup group: One Love Cycling\n\nMeetup event: https://www.meetup.com/one-love-cycling/events/123/\n\nMeetup group page: https://www.meetup.com/one-love-cycling/',
						'Meetup event',
						'Westgate Square, 15810 W State Road 84, Sunrise, FL, US',
						'2026-01-01T00:00:00Z'
					),
					-- 2. Clean local ride (must remain completely untouched)
					(
						'00000000-0000-0000-0000-000000000002',
						'ride',
						null,
						'00000000-0000-0000-0000-0000000000aa',
						null,
						'tempe-tuesday-spin',
						'Tempe Tuesday Spin',
						'Casual neighborhood roll.',
						'Casual neighborhood roll through Tempe.',
						'Tempe Beach Park',
						'80 W Rio Salado Pkwy, Tempe, AZ',
						'2026-01-01T00:00:00Z'
					),
					-- 3. Imported ride with a real start_location_name ("Bike Tempe") + explicit organizer label
					(
						'00000000-0000-0000-0000-000000000003',
						'ride',
						'btw-bike-tempe-1',
						null,
						null,
						'bike-tempe-community-roll',
						'Community Roll',
						'Easy social ride around Tempe.',
						E'Easy social ride around Tempe.\n\nMore information:\n\nBike Tempe: https://www.biketempe.org/events/roll',
						'Bike Tempe',
						'530 W Broadway Rd, Tempe, AZ 85282',
						'2026-01-01T00:00:00Z'
					),
					-- 4. WeeklyRides ride with real venue/event name + saved Event link in summary + both URLs in description
					(
						'00000000-0000-0000-0000-000000000004',
						'ride',
						'https://www.weeklyrides.com/index.php/rides-events/9343-nccx',
						null,
						null,
						'weeklyrides-nccx-pre-season-race',
						'NCCX Pre-Season Race',
						E'Location: Zirconia, NC\nCategory: Gravel/Mtb\nEvent link: https://www.nccyclocross.com/',
						E'Location: Zirconia, NC\nCategory: Gravel/Mtb\nEvent link: https://www.nccyclocross.com/\nWeeklyRides listing: https://www.weeklyrides.com/index.php/rides-events/9343-nccx',
						'NCCX Pre-Season Race',
						'Zirconia, NC',
						'2026-01-01T00:00:00Z'
					),
					-- 5. Meetup placeholder whose address is city/country only (no street number) — start_location_name must stay unchanged
					(
						'00000000-0000-0000-0000-000000000005',
						'ride',
						'meetup:albany-spin:5',
						null,
						null,
						'meetup-albany-weekend-spin',
						'Albany Weekend Spin',
						'Morning group ride.',
						E'Morning group ride.\n\nMeetup group: Albany Riders\n\nMeetup event: https://www.meetup.com/albany-riders/events/555/\n\nMeetup group page: https://www.meetup.com/albany-riders/',
						'Meetup event',
						'Albany, OR, US',
						'2026-01-01T00:00:00Z'
					),
					-- 6. Ride whose footer line has an unextractable URL — footer must be kept and row left unchanged
					(
						'00000000-0000-0000-0000-000000000006',
						'ride',
						'seed:unextractable-footer-6',
						null,
						null,
						'desert-twilight-crit',
						'Desert Twilight Crit',
						'Fast evening criterium.',
						E'Fast evening criterium.\n\nEvent link: www.example.com/register (opens next week)',
						'Downtown Gilbert',
						'50 E Civic Center Dr, Gilbert, AZ',
						'2026-01-01T00:00:00Z'
					),
					-- 7. Long pace note with footer (must strip saved URL line while keeping real pace text and unsaved URL)
					(
						'00000000-0000-0000-0000-000000000007',
						'ride',
						'btw-tempo-train-7',
						null,
						null,
						'east-valley-tempo-train',
						'East Valley Tempo Train',
						'Structured Tuesday morning paceline.',
						E'Structured Tuesday morning paceline.\n\nMore information:\n\nDesert Velo: https://desertvelo.example.org/events/tempo-train',
						'Papago Park Ramada',
						'625 N Galvin Pkwy, Phoenix, AZ 85008',
						'2026-01-01T00:00:00Z'
					),
					-- 8. Summary with unique URL (summary must not be overwritten from description or stripped of its unique URL)
					(
						'00000000-0000-0000-0000-000000000008',
						'ride',
						'https://www.weeklyrides.com/index.php/rides-events/9908-series',
						null,
						null,
						'weeklyrides-autumn-gravel-series',
						'Autumn Gravel Series',
						E'Custom host summary — see technical guide.\nEvent link: https://unique.example.org/tech-guide.pdf',
						E'Full gravel series description that must never overwrite the summary.\nEvent link: https://gravelseries.example.org/register\nWeeklyRides listing: https://www.weeklyrides.com/index.php/rides-events/9908-series',
						'Bent Creek Trailhead',
						'1577 Brevard Rd, Asheville, NC',
						'2026-01-01T00:00:00Z'
					),
					-- 9. Venue not contained in address ("Tempe Beach Park") with no organizer label — must NOT become external_organizer_name
					(
						'00000000-0000-0000-0000-000000000009',
						'ride',
						'https://calendar.example.org/rides/tempe-lake-loop',
						null,
						null,
						'tempe-lake-loop',
						'Tempe Lake Loop',
						'Loop around Tempe Town Lake.',
						'Loop around Tempe Town Lake.',
						'Tempe Beach Park',
						'80 W Rio Salado Pkwy, Tempe, AZ',
						'2026-01-01T00:00:00Z'
					),
					-- 10. Native host-created ride (source_event_id IS NULL) containing "More information:" — must remain completely untouched
					(
						'00000000-0000-0000-0000-000000000010',
						'ride',
						null,
						'00000000-0000-0000-0000-0000000000bb',
						null,
						'meetup-coffee-spin-native',
						'Host Coffee Spin',
						E'Host ride summary.\nMore information: https://hostclub.example.org/coffee-spin',
						E'Bring lights and cash for espresso.\n\nMore information:\n\nHost Club: https://hostclub.example.org/coffee-spin',
						'',
						'100 S Mill Ave, Tempe, AZ 85281',
						'2026-01-01T00:00:00Z'
					);

				insert into public.ride_details (activity_event_id, pace_notes, updated_at) values
					('00000000-0000-0000-0000-000000000001', 'Meetup group: One Love Cycling', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000002', '12-14 mph social no-drop', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000003', 'Easy social ride around Tempe.', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000004', '16-18 mph race pace', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000005', null, '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000006', '22+ mph crit pace', '2026-01-01T00:00:00Z'),
					(
						'00000000-0000-0000-0000-000000000007',
						E'A-group: 20-22 mph rotating paceline; B-group: 17-19 mph steady tempo with hilltop regroups; C-group: 14-16 mph no-drop.\n\nMore information:\n\nDesert Velo: https://desertvelo.example.org/events/tempo-train\nRoute GPX: https://ridewithgps.com/routes/424242',
						'2026-01-01T00:00:00Z'
					),
					('00000000-0000-0000-0000-000000000008', '15-17 mph gravel tempo', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-000000000009', '14-16 mph casual spin', '2026-01-01T00:00:00Z'),
					(
						'00000000-0000-0000-0000-000000000010',
						E'15-17 mph social roll.\nEvent link: https://hostclub.example.org/coffee-spin',
						'2026-01-01T00:00:00Z'
					);

				${migrationSql}
				`
			);

			const constraintsValidated = run(
				testDbUrl,
				`select count(*)::text from pg_constraint
				 where conname in ('ride_details_external_event_url_check', 'ride_details_external_group_url_check')
				   and convalidated = true;`
			);
			assert.equal(constraintsValidated, '2');

			// Row 1: Meetup placeholder with street number -> Westgate Square; footer-only summary kept (never NULL); exact-duplicate pace_notes nulled.
			const importedMeetupRow = run(
				testDbUrl,
				`select coalesce(ae.start_location_name, '') || '|' || coalesce(ae.summary, '<null>') || '|' || coalesce(ae.description, '') || '|' || coalesce(rd.pace_notes, '<null>') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_group_url, '') || '|' || coalesce(rd.external_organizer_name, '')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000001';`
			);
			assert.equal(
				importedMeetupRow,
				'Westgate Square|Meetup group: One Love Cycling|Roll out at 7am sharp.|<null>|https://www.meetup.com/one-love-cycling/events/123/|https://www.meetup.com/one-love-cycling/|One Love Cycling'
			);

			// Row 2: Clean local ride must not be touched by the backfill at all.
			const localRideRow = run(
				testDbUrl,
				`select (ae.updated_at = '2026-01-01T00:00:00Z')::text || '|' || (rd.updated_at = '2026-01-01T00:00:00Z')::text || '|' || coalesce(rd.pace_notes, '')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000002';`
			);
			assert.equal(localRideRow, 'true|true|12-14 mph social no-drop');

			// Row 3: Real start_location_name ("Bike Tempe") is unchanged even when start_location_address starts with a street number.
			const realVenueRow = run(
				testDbUrl,
				`select coalesce(ae.start_location_name, '') || '|' || coalesce(ae.description, '') || '|' || coalesce(rd.pace_notes, '<null>') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_organizer_name, '')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000003';`
			);
			assert.equal(
				realVenueRow,
				'Bike Tempe|Easy social ride around Tempe.|<null>|https://www.biketempe.org/events/roll|Bike Tempe'
			);

			// Row 4: WeeklyRides real start_location_name ("NCCX Pre-Season Race") is unchanged, saved Event link stripped from summary, and BOTH URLs saved.
			const weeklyRidesRow = run(
				testDbUrl,
				`select coalesce(ae.start_location_name, '') || '|' || replace(coalesce(ae.summary, ''), E'\\n', ' / ') || '|' || replace(coalesce(ae.description, ''), E'\\n', ' / ') || '|' || coalesce(rd.pace_notes, '<null>') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_group_url, '')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000004';`
			);
			assert.equal(
				weeklyRidesRow,
				'NCCX Pre-Season Race|Location: Zirconia, NC / Category: Gravel/Mtb|Location: Zirconia, NC / Category: Gravel/Mtb|16-18 mph race pace|https://www.nccyclocross.com/|https://www.weeklyrides.com/index.php/rides-events/9343-nccx'
			);

			// Row 5: "Meetup event" placeholder with city/state/country-only address (no street number) stays unchanged.
			const cityOnlyPlaceholderName = run(
				testDbUrl,
				`select ae.start_location_name from public.activity_events ae where ae.id = '00000000-0000-0000-0000-000000000005';`
			);
			assert.equal(cityOnlyPlaceholderName, 'Meetup event');

			// Row 6: Footer line with an unextractable URL is kept intact, and venue is not saved as organizer.
			const unextractableFooterRow = run(
				testDbUrl,
				`select (ae.updated_at = '2026-01-01T00:00:00Z')::text || '|' || (rd.updated_at = '2026-01-01T00:00:00Z')::text || '|' || coalesce(ae.start_location_name, '') || '|' || replace(coalesce(ae.description, ''), E'\\n', '\\n') || '|' || coalesce(rd.external_event_url, '<null>') || '|' || coalesce(rd.external_organizer_name, '<null>')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000006';`
			);
			assert.equal(
				unextractableFooterRow,
				'true|true|Downtown Gilbert|Fast evening criterium.\\n\\nEvent link: www.example.com/register (opens next week)|<null>|<null>'
			);

			// Row 7: Long pace_notes with footer keeps full pace text + unsaved GPX URL while stripping saved external_event_url line.
			const longPaceNotesRow = run(
				testDbUrl,
				`select replace(coalesce(rd.pace_notes, '<null>'), E'\\n', '\\n') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_organizer_name, '')
				 from public.ride_details rd
				 where rd.activity_event_id = '00000000-0000-0000-0000-000000000007';`
			);
			assert.equal(
				longPaceNotesRow,
				'A-group: 20-22 mph rotating paceline; B-group: 17-19 mph steady tempo with hilltop regroups; C-group: 14-16 mph no-drop.\\n\\nMore information:\\n\\nRoute GPX: https://ridewithgps.com/routes/424242|https://desertvelo.example.org/events/tempo-train|Desert Velo'
			);

			// Row 8: Summary with unique URL is preserved intact (never replaced by description and never stripped of unsaved URL).
			const uniqueSummaryUrlRow = run(
				testDbUrl,
				`select replace(coalesce(ae.summary, '<null>'), E'\\n', '\\n') || '|' || coalesce(ae.description, '') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_group_url, '')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000008';`
			);
			assert.equal(
				uniqueSummaryUrlRow,
				'Custom host summary — see technical guide.\\nEvent link: https://unique.example.org/tech-guide.pdf|Full gravel series description that must never overwrite the summary.|https://gravelseries.example.org/register|https://www.weeklyrides.com/index.php/rides-events/9908-series'
			);

			// Row 9: Venue not contained in address ("Tempe Beach Park") is NOT saved as external_organizer_name.
			const venueNotInAddressRow = run(
				testDbUrl,
				`select (ae.updated_at = '2026-01-01T00:00:00Z')::text || '|' || coalesce(ae.start_location_name, '') || '|' || coalesce(rd.external_event_url, '') || '|' || coalesce(rd.external_organizer_name, '<null>')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000009';`
			);
			assert.equal(
				venueNotInAddressRow,
				'true|Tempe Beach Park|https://calendar.example.org/rides/tempe-lake-loop|<null>'
			);

			// Row 10: Native host-created ride (source_event_id IS NULL) with "More information:" / "Event link:" is completely untouched.
			const nativeFooterRideRow = run(
				testDbUrl,
				`select (ae.updated_at = '2026-01-01T00:00:00Z')::text || '|' || (rd.updated_at = '2026-01-01T00:00:00Z')::text || '|' || coalesce(ae.start_location_name, '') || '|' || replace(coalesce(ae.summary, ''), E'\\n', '\\n') || '|' || replace(coalesce(ae.description, ''), E'\\n', '\\n') || '|' || replace(coalesce(rd.pace_notes, ''), E'\\n', '\\n') || '|' || coalesce(rd.external_event_url, '<null>') || '|' || coalesce(rd.external_organizer_name, '<null>')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000010';`
			);
			assert.equal(
				nativeFooterRideRow,
				'true|true||Host ride summary.\\nMore information: https://hostclub.example.org/coffee-spin|Bring lights and cash for espresso.\\n\\nMore information:\\n\\nHost Club: https://hostclub.example.org/coffee-spin|15-17 mph social roll.\\nEvent link: https://hostclub.example.org/coffee-spin|<null>|<null>'
			);

			// Backup table candidate IDs and row counts match updated rows 1:1 on initial run (6 activity_events: 1,3,4,5,7,8; 7 ride_details: 1,3,4,5,7,8,9).
			const activityCounts = run(
				testDbUrl,
				`select (select count(*) from public.activity_events_backfill_20261124)::text || '|' || (select count(*) from public.activity_events where updated_at > '2026-01-01T00:00:00Z')::text || '|' || (select string_agg(right(id::text, 2), ',' order by id) from public.activity_events_backfill_20261124);`
			);
			assert.equal(activityCounts, '6|6|01,03,04,05,07,08');

			const rideDetailsBackupCounts = run(
				testDbUrl,
				`select (select count(*) from public.ride_details_backfill_20261124)::text || '|' || (select count(*) from public.ride_details where updated_at > '2026-01-01T00:00:00Z')::text || '|' || (select string_agg(right(activity_event_id::text, 2), ',' order by activity_event_id) from public.ride_details_backfill_20261124);`
			);
			assert.equal(rideDetailsBackupCounts, '7|7|01,03,04,05,07,08,09');

			// Re-run after inserting a new legacy imported row (Row 11): existing rows stay untouched, and Row 11 is appended to both backup tables before update.
			const beforeRerunStamp = run(
				testDbUrl,
				`select rd.updated_at::text from public.ride_details rd where rd.activity_event_id = '00000000-0000-0000-0000-000000000001';`
			);
			run(
				testDbUrl,
				`
				insert into public.activity_events (
					id, activity_type, source_event_id, host_user_id, host_group_id, slug, title, summary, description, start_location_name, start_location_address, updated_at
				) values (
					'00000000-0000-0000-0000-000000000011',
					'ride',
					'meetup:late-sync:11',
					null,
					null,
					'meetup-late-sync-ride',
					'Late Sync Ride',
					E'Evening recovery spin.\nMeetup event: https://www.meetup.com/late-sync/events/111/',
					E'Evening recovery spin.\n\nMeetup group: Late Sync Riders\n\nMeetup event: https://www.meetup.com/late-sync/events/111/\n\nMeetup group page: https://www.meetup.com/late-sync/',
					'Meetup event',
					'Central Plaza, 420 N Central Ave, Phoenix, AZ, US',
					'2026-02-01T00:00:00Z'
				);
				insert into public.ride_details (activity_event_id, pace_notes, updated_at) values (
					'00000000-0000-0000-0000-000000000011',
					E'13-15 mph conversational pace; regroup at coffee stop.\nMeetup event: https://www.meetup.com/late-sync/events/111/',
					'2026-02-01T00:00:00Z'
				);
				`
			);
			run(testDbUrl, migrationSql);

			const afterRerunCheck = run(
				testDbUrl,
				`select rd1.updated_at::text || '|' || (select count(*) from public.activity_events_backfill_20261124)::text || '|' || (select count(*) from public.ride_details_backfill_20261124)::text || '|' || coalesce(ae11.start_location_name, '') || '|' || coalesce(ae11.summary, '') || '|' || coalesce(rd11.pace_notes, '') || '|' || coalesce(rd11.external_event_url, '') || '|' || (select b.updated_at = '2026-02-01T00:00:00Z' from public.activity_events_backfill_20261124 b where b.id = '00000000-0000-0000-0000-000000000011')::text
				 from public.ride_details rd1
				 cross join public.activity_events ae11
				 join public.ride_details rd11 on rd11.activity_event_id = ae11.id
				 where rd1.activity_event_id = '00000000-0000-0000-0000-000000000001'
				   and ae11.id = '00000000-0000-0000-0000-000000000011';`
			);
			assert.equal(
				afterRerunCheck,
				`${beforeRerunStamp}|7|8|Central Plaza|Evening recovery spin.|13-15 mph conversational pace; regroup at coffee stop.|https://www.meetup.com/late-sync/events/111/|true`
			);

			assert.throws(() =>
				run(
					testDbUrl,
					`update public.ride_details set external_event_url = 'javascript:alert(1)' where activity_event_id = '00000000-0000-0000-0000-000000000002';`
				)
			);
			assert.throws(() =>
				run(
					testDbUrl,
					`update public.ride_details set external_group_url = 'ftp://example.com/group' where activity_event_id = '00000000-0000-0000-0000-000000000002';`
				)
			);

			// Simulate post-migration edits before running rollback:
			// - Row 3: host edits activity_events.description + updated_at via RideEditor (relying on ride_details.external_event_url).
			// - Row 4: direct SQL edit to ride_details.pace_notes without bumping updated_at.
			run(
				testDbUrl,
				`
				update public.activity_events
				set description = 'Host updated route notes after migration.',
					updated_at = '2027-01-15T00:00:00Z'
				where id = '00000000-0000-0000-0000-000000000003';

				update public.ride_details
				set pace_notes = '19-21 mph updated race pace'
				where activity_event_id = '00000000-0000-0000-0000-000000000004';
				`
			);

			// Re-running the migration after post-migration edits must also leave Row 3 and Row 4 untouched.
			run(testDbUrl, migrationSql);

			// Uncomment and execute the conflict-aware rollback block from the bottom of the migration:
			// unmodified rows from Run 1 and Run 2 restore cleanly, while Row 3 and Row 4 are preserved and reported in pg_temp.backfill_restore_conflicts.
			const rollbackMarker = '-- Rollback (manual):';
			const markerIndex = migrationSql.indexOf(rollbackMarker);
			assert.ok(markerIndex !== -1, 'Expected commented rollback block at bottom of migration');
			const uncommentedRollbackSql = migrationSql
				.slice(markerIndex)
				.split('\n')
				.slice(1)
				.map((line) => line.replace(/^--\s?/, ''))
				.join('\n');
			const conflictReport = run(
				testDbUrl,
				`${uncommentedRollbackSql}\nselect right(activity_event_id::text, 2) || ':' || activity_events_modified_since_migration::text || ':' || ride_details_modified_since_migration::text from pg_temp.backfill_restore_conflicts order by activity_event_id;`
			);
			assert.equal(conflictReport, '03:true:false\n04:false:true');

			const restoredMeetupRow = run(
				testDbUrl,
				`select ae.start_location_name || '|' || ae.summary || '|' || rd.pace_notes || '|' || coalesce(rd.external_event_url, '<null>') || '|' || coalesce(rd.external_group_url, '<null>') || '|' || coalesce(rd.external_organizer_name, '<null>') || '|' || (ae.updated_at = '2026-01-01T00:00:00Z')::text || '|' || (rd.updated_at = '2026-01-01T00:00:00Z')::text
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000001';`
			);
			assert.equal(
				restoredMeetupRow,
				'Meetup event|Meetup group: One Love Cycling|Meetup group: One Love Cycling|<null>|<null>|<null>|true|true'
			);

			const restoredLateSyncRow = run(
				testDbUrl,
				`select ae.start_location_name || '|' || replace(ae.summary, E'\\n', '\\n') || '|' || replace(rd.pace_notes, E'\\n', '\\n') || '|' || coalesce(rd.external_event_url, '<null>') || '|' || (ae.updated_at = '2026-02-01T00:00:00Z')::text || '|' || (rd.updated_at = '2026-02-01T00:00:00Z')::text
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000011';`
			);
			assert.equal(
				restoredLateSyncRow,
				'Meetup event|Evening recovery spin.\\nMeetup event: https://www.meetup.com/late-sync/events/111/|13-15 mph conversational pace; regroup at coffee stop.\\nMeetup event: https://www.meetup.com/late-sync/events/111/|<null>|true|true'
			);

			// Row 3 post-migration description edit AND its migrated external_event_url are preserved (not overwritten or orphaned).
			const preservedRow3 = run(
				testDbUrl,
				`select ae.description || '|' || (ae.updated_at = '2027-01-15T00:00:00Z')::text || '|' || coalesce(rd.external_event_url, '<null>') || '|' || coalesce(rd.external_organizer_name, '<null>')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000003';`
			);
			assert.equal(
				preservedRow3,
				'Host updated route notes after migration.|true|https://www.biketempe.org/events/roll|Bike Tempe'
			);

			// Row 4 post-migration pace_notes edit (even without an updated_at bump) AND its stripped description/external URLs are preserved.
			const preservedRow4 = run(
				testDbUrl,
				`select replace(ae.description, E'\\n', ' / ') || '|' || rd.pace_notes || '|' || coalesce(rd.external_event_url, '<null>') || '|' || coalesce(rd.external_group_url, '<null>')
				 from public.activity_events ae
				 join public.ride_details rd on rd.activity_event_id = ae.id
				 where ae.id = '00000000-0000-0000-0000-000000000004';`
			);
			assert.equal(
				preservedRow4,
				'Location: Zirconia, NC / Category: Gravel/Mtb|19-21 mph updated race pace|https://www.nccyclocross.com/|https://www.weeklyrides.com/index.php/rides-events/9343-nccx'
			);
		} finally {
			run(databaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test(
	'structured external ride fields migration skips stale rows modified concurrently after planning while migrating clean candidates',
	{ skip: !databaseUrl },
	async () => {
		if (!databaseUrl) return;
		const url = new URL(databaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
		const dbName = `ride_external_stale_guard_test_${process.pid}`;
		/**
		 * @param {string} connection
		 * @param {string} sql
		 */
		const run = (connection, sql) =>
			execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				input: sql,
				encoding: 'utf8',
				stdio: ['pipe', 'pipe', 'pipe']
			}).trim();

		const migrationSql = fs.readFileSync(
			'supabase/migrations/20261202060000_add_structured_external_ride_fields.sql',
			'utf8'
		);

		run(databaseUrl, fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8'));
		run(databaseUrl, `create database ${dbName}`);
		url.pathname = `/${dbName}`;
		const testDbUrl = url.toString();

		try {
			// Apply schema + initial empty migration so ride_details columns/constraints exist, then drop empty backup tables
			// so we test concurrent READ COMMITTED writes against both activity_events and ride_details during initial backup creation.
			run(
				testDbUrl,
				`
				create table public.activity_events (
					id uuid primary key,
					activity_type text not null default 'ride',
					source_event_id text null,
					host_user_id uuid null,
					host_group_id uuid null,
					slug text not null unique,
					title text not null,
					summary text null,
					description text null,
					start_location_name text not null,
					start_location_address text null,
					contact_email text null,
					updated_at timestamptz not null default '2026-01-01T00:00:00Z'
				);

				create table public.ride_details (
					activity_event_id uuid primary key references public.activity_events(id) on delete cascade,
					pace_notes text null,
					updated_at timestamptz not null default '2026-01-01T00:00:00Z'
				);

				${migrationSql}

				drop table public.activity_events_backfill_20261124;
				drop table public.ride_details_backfill_20261124;

				insert into public.activity_events (
					id, activity_type, source_event_id, slug, title, summary, description, start_location_name, start_location_address, updated_at
				) values
					(
						'00000000-0000-0000-0000-0000000000a1',
						'ride',
						'meetup:concurrent-a:1',
						'meetup-concurrent-a',
						'Concurrent Ride A',
						'Morning spin.',
						E'Morning spin.\n\nMeetup group: Alpha Club\nMeetup event: https://www.meetup.com/alpha/events/1/',
						'Meetup event',
						' Plaza A, 101 Main St, Tempe, AZ, US',
						'2026-01-01T00:00:00Z'
					),
					(
						'00000000-0000-0000-0000-0000000000b2',
						'ride',
						'meetup:concurrent-b:2',
						'meetup-concurrent-b',
						'Concurrent Ride B',
						'Tempo ride.',
						E'Tempo ride.\n\nMeetup group: Beta Club\nMeetup event: https://www.meetup.com/beta/events/2/',
						'Meetup event',
						'Plaza B, 202 Mill Ave, Tempe, AZ, US',
						'2026-01-01T00:00:00Z'
					),
					(
						'00000000-0000-0000-0000-0000000000c3',
						'ride',
						'meetup:clean-c:3',
						'meetup-clean-c',
						'Clean Candidate Ride C',
						'Social loop.',
						E'Social loop.\n\nMeetup group: Gamma Club\nMeetup event: https://www.meetup.com/gamma/events/3/',
						'Meetup event',
						'Plaza C, 303 Rural Rd, Tempe, AZ, US',
						'2026-01-01T00:00:00Z'
					),
					(
						'00000000-0000-0000-0000-0000000000d4',
						'ride',
						'meetup:concurrent-d:4',
						'meetup-concurrent-d',
						'Concurrent Ride D',
						'Sunset cruise.',
						E'Sunset cruise.\n\nMeetup group: Delta Club\nMeetup event: https://www.meetup.com/delta/events/4/',
						'Meetup event',
						'Plaza D, 404 University Dr, Tempe, AZ, US',
						'2026-01-01T00:00:00Z'
					);

				insert into public.ride_details (activity_event_id, pace_notes, updated_at) values
					('00000000-0000-0000-0000-0000000000a1', 'Morning spin.', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-0000000000b2', '18-20 mph tempo', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-0000000000c3', 'Social loop.', '2026-01-01T00:00:00Z'),
					('00000000-0000-0000-0000-0000000000d4', 'Sunset cruise.', '2026-01-01T00:00:00Z');
				`
			);

			// Session 2 holds uncommitted row updates on Ride A (activity_events), Ride B (ride_details),
			// and Ride D (unrelated column contact_email without bumping updated_at).
			const session2 = spawn('psql', [testDbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
				stdio: ['pipe', 'pipe', 'pipe']
			});
			/** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
			let session1 = null;

			try {
				await new Promise((resolve, reject) => {
					let out = '';
					session2.stderr.on('data', (chunk) => reject(new Error(chunk.toString())));
					session2.stdout.on('data', (chunk) => {
						out += chunk.toString();
						if (out.includes('SESSION2_LOCKED')) resolve(undefined);
					});
					session2.stdin.write(`
						begin;
						update public.activity_events
						set description = 'Concurrent host edit on Ride A during planning',
							updated_at = '2026-08-01T00:00:00Z'
						where id = '00000000-0000-0000-0000-0000000000a1';
						update public.ride_details
						set pace_notes = 'Concurrent host pace edit on Ride B during planning',
							updated_at = '2026-08-01T00:00:00Z'
						where activity_event_id = '00000000-0000-0000-0000-0000000000b2';
						update public.activity_events
						set contact_email = 'concurrent@example.org'
						where id = '00000000-0000-0000-0000-0000000000d4';
						select 'SESSION2_LOCKED';
					`);
				});

				// Session 1 runs the full migration in READ COMMITTED (without needing an external BEGIN/COMMIT wrapper):
				// its atomic DO block observes pre-commit snapshots of A, B, C, and D during planning, then blocks on
				// FOR NO KEY UPDATE until Session 2 commits.
				session1 = spawn('psql', [testDbUrl, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
					stdio: ['pipe', 'pipe', 'pipe']
				});
				let session1Stderr = '';
				session1.stderr.on('data', (chunk) => {
					session1Stderr += chunk.toString();
				});
				const session1Done = new Promise((resolve, reject) => {
					session1?.on('exit', (code) => {
						if (code === 0) resolve(undefined);
						else reject(new Error(`Migration session exited ${code}: ${session1Stderr}`));
					});
				});
				session1.stdin.end(`${migrationSql}\n`);

				const deadline = Date.now() + 10000;
				while (Date.now() < deadline) {
					const waitingLocks = run(
						databaseUrl,
						`select count(*)::text from pg_stat_activity where datname = '${dbName}' and wait_event_type = 'Lock';`
					);
					if (Number(waitingLocks) >= 1) break;
					await new Promise((r) => setTimeout(r, 20));
				}

				session2.stdin.end('commit;\n');
				await session1Done;
			} finally {
				session2.kill();
				session1?.kill();
			}

			// Rides A, B, and D were skipped as stale (preserving concurrent edits and keeping footers intact since URLs were not saved),
			// while Ride C was backed up and migrated cleanly with 1:1 backup/update parity.
			const finalCheck = run(
				testDbUrl,
				`select
					(select string_agg(right(id::text, 2), ',' order by id) from public.activity_events_backfill_20261124) || '|' ||
					(select string_agg(right(activity_event_id::text, 2), ',' order by activity_event_id) from public.ride_details_backfill_20261124) || '|' ||
					(select ae.description || ':' || coalesce(rd.external_event_url, '<null>') from public.activity_events ae join public.ride_details rd on rd.activity_event_id = ae.id where ae.id = '00000000-0000-0000-0000-0000000000a1') || '|' ||
					(select replace(ae.description, E'\\n', '/') || ':' || rd.pace_notes || ':' || coalesce(rd.external_event_url, '<null>') from public.activity_events ae join public.ride_details rd on rd.activity_event_id = ae.id where ae.id = '00000000-0000-0000-0000-0000000000b2') || '|' ||
					(select ae.start_location_name || ':' || ae.description || ':' || coalesce(rd.pace_notes, '<null>') || ':' || coalesce(rd.external_event_url, '<null>') from public.activity_events ae join public.ride_details rd on rd.activity_event_id = ae.id where ae.id = '00000000-0000-0000-0000-0000000000c3') || '|' ||
					(select coalesce(ae.contact_email, '<null>') || ':' || ae.start_location_name || ':' || coalesce(rd.external_event_url, '<null>') from public.activity_events ae join public.ride_details rd on rd.activity_event_id = ae.id where ae.id = '00000000-0000-0000-0000-0000000000d4');`
			);
			assert.equal(
				finalCheck,
				'c3|c3|Concurrent host edit on Ride A during planning:<null>|Tempo ride.//Meetup group: Beta Club/Meetup event: https://www.meetup.com/beta/events/2/:Concurrent host pace edit on Ride B during planning:<null>|Plaza C:Social loop.:<null>:https://www.meetup.com/gamma/events/3/|concurrent@example.org:Meetup event:<null>'
			);
		} finally {
			run(databaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test('Meetup topic mapping rejects pure non-cycling events, keeps triathlon brick workouts, and classifies MTB/Gravel/BMX/E-bike disciplines instead of hardcoding Road', async () => {
	const baseGroup = {
		id: 'g-coastal',
		name: 'Central Coast Active Club',
		urlname: 'central-coast-active',
		city: 'Pismo Beach',
		state: 'CA',
		country: 'us',
		timezone: 'America/Los_Angeles'
	};

	// Pure non-cycling sports are rejected
	assert.equal(
		mapGroupEventToSeedEvent(baseGroup, {
			id: 'ev-volleyball',
			title: 'Beach Volleyball in Pismo Beach',
			description: 'Pickup 4v4 games on the sand courts near the pier.',
			eventUrl: 'https://www.meetup.com/central-coast-active/events/volleyball-1/',
			dateTime: '2026-11-14T10:00:00-08:00',
			venue: { name: 'Pismo Pier Courts', city: 'Pismo Beach', state: 'CA', country: 'us' }
		}),
		null
	);
	assert.equal(
		mapGroupEventToSeedEvent(baseGroup, {
			id: 'ev-kayak',
			title: 'Intro to Kayak Touring Program',
			description: 'Learn sea kayaking paddle technique, wet exits, and harbor navigation.',
			eventUrl: 'https://www.meetup.com/central-coast-active/events/kayak-2/',
			dateTime: '2026-11-15T09:00:00-08:00',
			venue: { name: 'Morro Bay Launch', city: 'Morro Bay', state: 'CA', country: 'us' }
		}),
		null
	);

	// Multi-sport events with cycling segments are retained
	const brickSeed = mapGroupEventToSeedEvent(baseGroup, {
		id: 'ev-brick',
		title: 'Saturday Triathlon Brick Workout: 20mi Bike + 5K Run',
		description: 'Road bike tempo loop followed by a 5K transition run along the coast.',
		eventUrl: 'https://www.meetup.com/central-coast-active/events/brick-3/',
		dateTime: '2026-11-16T07:30:00-08:00',
		venue: { name: 'Pismo Plaza', city: 'Pismo Beach', state: 'CA', country: 'us' }
	});
	assert.ok(brickSeed);

	// Cycle Craft NJ Rides (even mentioning "flowy fire roads") links strictly to Mountain Biking (MTB) ID 2, NOT Ride Tag 1
	const cycleCraftSeed = mapGroupEventToSeedEvent(
		{
			id: 'g-ccnj',
			name: 'Cycle Craft NJ Rides',
			urlname: 'cycle-craft-nj-rides',
			city: 'Jefferson',
			state: 'NJ',
			country: 'us',
			timezone: 'America/New_York'
		},
		{
			id: 'ev-ccnj-mtb',
			title: 'Jefferson/Mahlon Saturday Morning Intermediate Terrain Mountain Bike Ride',
			description:
				'MTB: Intermediate. Expect rocky tech, classic rock gardens, log rollovers, punchy climbs, flowy fire roads, and fast descents.',
			eventUrl: 'https://www.meetup.com/cycle-craft-nj-rides/events/mtb-101/',
			dateTime: '2026-11-21T08:30:00-05:00',
			venue: { name: 'Safford Pond', city: 'Jefferson', state: 'NJ', country: 'us' }
		}
	);
	assert.ok(cycleCraftSeed);
	assert.deepEqual(cycleCraftSeed.categories.cat_L7VpwwziHgCs0DV1r7T6p, [BIKE_OPTION_IDS.MOUNTAIN]);

	// SWAMP Mountain Bike Club links strictly to Mountain Biking (MTB) ID 2, NOT Ride Tag 1
	const swampSeed = mapGroupEventToSeedEvent(
		{
			id: 'g-swamp',
			name: 'SWAMP Mountain Bike Club',
			urlname: 'swamp-mountain-bike-club',
			city: 'Lithia',
			state: 'FL',
			country: 'us',
			timezone: 'America/New_York'
		},
		{
			id: 'ev-swamp-1',
			title: 'Alafia River Singletrack Morning Session',
			description: 'Beginner-friendly no-drop trail ride on blue and green loops.',
			eventUrl: 'https://www.meetup.com/swamp-mountain-bike-club/events/swamp-202/',
			dateTime: '2026-11-22T08:00:00-05:00',
			venue: { name: 'Alafia River State Park', city: 'Lithia', state: 'FL', country: 'us' }
		}
	);
	assert.ok(swampSeed);
	assert.deepEqual(swampSeed.categories.cat_L7VpwwziHgCs0DV1r7T6p, [BIKE_OPTION_IDS.MOUNTAIN]);

	const gravelSeed = mapGroupEventToSeedEvent(baseGroup, {
		id: 'ev-gravel',
		title: 'Pozo Mixed-Surface Gravel Grinder',
		description: '40 miles of dirt roads and gravel climbs. 38mm+ tires recommended.',
		eventUrl: 'https://www.meetup.com/central-coast-active/events/gravel-4/',
		dateTime: '2026-11-23T08:00:00-08:00',
		venue: { name: 'Santa Margarita Park', city: 'Santa Margarita', state: 'CA', country: 'us' }
	});
	assert.ok(gravelSeed);
	assert.deepEqual(gravelSeed.categories.cat_L7VpwwziHgCs0DV1r7T6p, [BIKE_OPTION_IDS.GRAVEL]);

	assert.deepEqual(
		classifyRideBikeCategoryOptionIds({
			title: 'Friday Night BMX Track Practice',
			description: 'Bring full-face helmet and 20-inch BMX bike.'
		}),
		[BIKE_OPTION_IDS.BMX]
	);
	assert.deepEqual(
		classifyRideBikeCategoryOptionIds({
			title: 'Greenway E-Bike Social Cruise',
			description: 'Class 1 and Class 2 e-bikes welcome.'
		}),
		[BIKE_OPTION_IDS.EBIKE]
	);
	assert.deepEqual(
		classifyRideBikeCategoryOptionIds({
			title: 'Sunday Road Peloton',
			description: 'Traditional road bikes only — no e-bikes on this paceline.'
		}),
		[BIKE_OPTION_IDS.ROAD]
	);

	/** @type {any} */
	const dryRun = await importRideSeedData(
		{},
		{ events: [cycleCraftSeed, swampSeed, gravelSeed] },
		{
			slugPrefix: 'meetup-',
			dryRun: true,
			requireGeocoding: false,
			skipGeocoding: true
		}
	);
	assert.equal(dryRun.mapped.length, 3);
	assert.deepEqual(dryRun.mapped[0].ridingDisciplineIds, [2]);
	assert.deepEqual(dryRun.mapped[0].difficultyLevelIds, [DIFFICULTY_LEVEL_IDS.CHALLENGING]);
	assert.deepEqual(dryRun.mapped[1].ridingDisciplineIds, [2]);
	assert.deepEqual(dryRun.mapped[1].difficultyLevelIds, [DIFFICULTY_LEVEL_IDS.BEGINNER]);
	assert.deepEqual(dryRun.mapped[2].ridingDisciplineIds, [3]);
});

test('deriveRideTraits and inferRideDifficultyLevelIds map beginner pace options to ID 1 and enforce negation guards across BTWPHX, WeeklyRides, and Meetup', () => {
	// Negation guard unit checks
	assert.equal(hasNegatedBeginnerPhrase("Fast drop ride. This is not a beginner's ride."), true);
	assert.equal(hasNegatedBeginnerPhrase('Advanced hills — not a beginners ride!'), true);
	assert.equal(hasNegatedBeginnerPhrase('20+ mph tempo, no beginners allowed.'), true);
	assert.equal(
		hasNegatedBeginnerPhrase('Experienced riders only; not suitable for beginners.'),
		true
	);
	assert.equal(hasNegatedBeginnerPhrase('Beginner-friendly no-drop ride for new cyclists!'), false);

	// BTWPHX Multiple Paces option opt_yELFx9Bk1VZjsikBw6wvo maps to Beginner (ID 1)
	const btwParsed = parseBtwPhxCalendarData({
		project: {
			id: 'proj_W0ZyzxfO5LSngvzL903Xy',
			data: {
				events: [
					{
						id: 'btw-multi-1',
						title: 'Wednesday Evening Social & Beginner Group Ride',
						description: 'Multiple pace groups rolling at 6pm, including a welcoming C/D group.',
						location: 'Phoenix, AZ',
						timezone: 'America/Phoenix',
						startDate: '2026-11-25',
						endDate: '2026-11-25',
						startHour: 18,
						startMinutes: 0,
						endHour: 20,
						endMinutes: 0,
						categories: {
							cat_0y33s01hL2ce9k36cAA89: ['opt_yELFx9Bk1VZjsikBw6wvo'],
							cat_L7VpwwziHgCs0DV1r7T6p: [BIKE_OPTION_IDS.ROAD]
						}
					}
				]
			}
		}
	});
	assert.equal(btwParsed.events.length, 1);
	const btwTraits = deriveRideTraits(btwParsed.events[0]);
	assert.ok(btwTraits.difficultyLevelIds.includes(DIFFICULTY_LEVEL_IDS.BEGINNER));
	assert.equal(btwTraits.difficultyLevelIds.includes(DIFFICULTY_LEVEL_IDS.UNCATEGORIZED), false);

	// Negated beginner copy suppresses Beginner (1) even if copy contains the word "beginner"
	const negatedChallenging = deriveRideTraits({
		title: 'Thursday Fast Drop Ride',
		description:
			"18-20 mph intermediate/advanced tempo ride. Please note this is not a beginner's ride and no beginners allowed.",
		categories: {}
	});
	assert.equal(
		negatedChallenging.difficultyLevelIds.includes(DIFFICULTY_LEVEL_IDS.BEGINNER),
		false
	);
	assert.deepEqual(negatedChallenging.difficultyLevelIds, [
		DIFFICULTY_LEVEL_IDS.CHALLENGING,
		DIFFICULTY_LEVEL_IDS.EXPERT
	]);

	// Expert (4) and Casual (2) text inference
	assert.deepEqual(
		inferRideDifficultyLevelIds({
			title: 'Saturday A-Group Hammerfest',
			description: '22+ mph race pace drop ride for Cat 1/2/3 racers.'
		}),
		[DIFFICULTY_LEVEL_IDS.EXPERT]
	);
	assert.deepEqual(
		inferRideDifficultyLevelIds({
			title: 'Sunday Morning Coffee Cruise',
			description: 'Relaxed conversational 13-15 mph party pace to the bakery.'
		}),
		[DIFFICULTY_LEVEL_IDS.CASUAL]
	);

	// WeeklyRides RSS item with Pace copy extracts paceNotes and infers Beginner + Casual
	const weeklyXml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <lastBuildDate>Sat, 21 Nov 2026 10:00:00 GMT</lastBuildDate>
    <item>
      <title>First-Timers Greenway Roll</title>
      <link>https://www.weeklyrides.com/index.php/rides-events/first-timers-greenway-roll</link>
      <guid>https://www.weeklyrides.com/index.php/rides-events/first-timers-greenway-roll</guid>
      <pubDate>Sat, 21 Nov 2026 14:00:00 GMT</pubDate>
      <description><![CDATA[
        <div><strong>NOV</strong><br/><strong>28</strong></div>
        <p><strong>Location:</strong> Raleigh, NC</p>
        <p><strong>Category:</strong> Events</p>
        <p><strong>Pace:</strong> 11-13 mph beginner-friendly casual pace</p>
      ]]></description>
    </item>
  </channel>
</rss>`;
	const weeklyParsed = parseWeeklyRidesRssFeed(weeklyXml);
	assert.equal(weeklyParsed.events.length, 1);
	assert.equal(weeklyParsed.events[0].paceNotes, '11-13 mph beginner-friendly casual pace');
	const weeklyTraits = deriveRideTraits(weeklyParsed.events[0]);
	assert.deepEqual(weeklyTraits.difficultyLevelIds, [
		DIFFICULTY_LEVEL_IDS.BEGINNER,
		DIFFICULTY_LEVEL_IDS.CASUAL
	]);

	// Unclassified listing falls back cleanly to Uncategorized (5)
	assert.deepEqual(
		deriveRideTraits({
			title: 'Annual Solstice Roll',
			description: 'Meet at the clocktower at 7am sharp.',
			categories: {}
		}).difficultyLevelIds,
		[DIFFICULTY_LEVEL_IDS.UNCATEGORIZED]
	);
});

test('reconcileImportedRideTaxonomy archives non-cycling rows, updates MTB/Beginner links in bounded batches, skips claimed rides, and refreshes ride_directory_upcoming_mv', async () => {
	const liveRows = [
		{
			id: '00000000-0000-4000-8000-000000000101',
			slug: 'meetup-beach-volleyball-in-pismo-beach',
			title: 'Beach Volleyball in Pismo Beach',
			summary: 'Community ride hosted by Central Coast Active',
			description: 'Pickup beach volleyball games on the sand courts.',
			source_event_id: 'meetup:central-coast-active:volleyball-1',
			status: 'published',
			host_user_id: null,
			host_group_id: null,
			ride_details: [{ pace_notes: null, external_organizer_name: 'Central Coast Active' }],
			difficulty_links: [{ difficulty_level_id: 5 }],
			discipline_links: [{ riding_discipline_id: 1 }]
		},
		{
			id: '00000000-0000-4000-8000-000000000102',
			slug: 'meetup-cycle-craft-nj-mahlon',
			title: 'Jefferson/Mahlon Saturday Morning Intermediate Terrain Mountain Bike Ride',
			summary: 'Community ride hosted by Cycle Craft NJ Rides',
			description:
				'MTB: Intermediate. Expect rocky tech, log rollovers, flowy fire roads, and fast descents.',
			source_event_id: 'meetup:cycle-craft-nj-rides:mtb-101',
			status: 'published',
			host_user_id: null,
			host_group_id: null,
			ride_details: [{ pace_notes: null, external_organizer_name: 'Cycle Craft NJ Rides' }],
			difficulty_links: [{ difficulty_level_id: 5 }],
			discipline_links: [{ riding_discipline_id: 1 }]
		},
		{
			id: '00000000-0000-4000-8000-000000000103',
			slug: 'meetup-claimed-club-ride',
			title: 'Claimed Club Beginner MTB Spin',
			summary: 'Claimed by local club host',
			description: 'Beginner-friendly singletrack mountain bike ride.',
			source_event_id: 'meetup:claimed-club:303',
			status: 'published',
			host_user_id: 'user-claimed-1',
			host_group_id: 'group-claimed-1',
			ride_details: [{ pace_notes: null, external_organizer_name: 'Claimed Club' }],
			difficulty_links: [{ difficulty_level_id: 2 }],
			discipline_links: [{ riding_discipline_id: 1 }]
		},
		{
			id: '00000000-0000-4000-8000-000000000104',
			slug: 'meetup-swamp-beginner-mtb',
			title: 'Alafia Beginner Singletrack Ride',
			summary: 'Community ride hosted by SWAMP Mountain Bike Club',
			description: 'Welcoming first-timer no-drop trail spin.',
			source_event_id: 'meetup:swamp-mountain-bike-club:404',
			status: 'published',
			host_user_id: null,
			host_group_id: null,
			ride_details: [{ pace_notes: null, external_organizer_name: 'SWAMP Mountain Bike Club' }],
			difficulty_links: [{ difficulty_level_id: 5 }],
			discipline_links: [{ riding_discipline_id: 1 }]
		},
		{
			id: '00000000-0000-4000-8000-000000000105',
			slug: 'meetup-fast-drop-tempo',
			title: 'Wednesday Tempo Paceline',
			summary: 'Community ride hosted by Metro Roadies',
			description: "19-21 mph brisk drop ride. This is not a beginner's ride.",
			source_event_id: 'meetup:metro-roadies:505',
			status: 'published',
			host_user_id: null,
			host_group_id: null,
			ride_details: [{ pace_notes: null, external_organizer_name: 'Metro Roadies' }],
			difficulty_links: [{ difficulty_level_id: 1 }],
			discipline_links: [{ riding_discipline_id: 1 }]
		}
	];

	const activityUpdates = [];
	const deletedDifficultyFor = [];
	const insertedDifficultyRows = [];
	const deletedDisciplineFor = [];
	const insertedDisciplineRows = [];
	const rideDetailsUpserts = [];
	const rpcCalls = [];

	const mockSupabase = {
		rpc: async (fnName) => {
			rpcCalls.push(fnName);
			return { data: null, error: null };
		},
		from(table) {
			if (table === 'activity_events') {
				/** @type {{ gtId: string | null, limitCount: number }} */
				const state = { gtId: null, limitCount: 100 };
				const chain = {
					select: () => chain,
					eq: () => chain,
					is: () => chain,
					not: () => chain,
					like: () => chain,
					or: () => chain,
					gt: (_col, val) => {
						state.gtId = val;
						return chain;
					},
					order: () => chain,
					limit: async (n) => {
						state.limitCount = n;
						const sorted = [...liveRows].sort((a, b) => a.id.localeCompare(b.id));
						const gtCursor = state.gtId;
						const afterCursor = gtCursor ? sorted.filter((row) => row.id > gtCursor) : sorted;
						return { data: afterCursor.slice(0, state.limitCount), error: null };
					},
					update(payload) {
						return {
							eq(col, val) {
								const builder = {
									is: () => builder,
									then: (resolve, reject) => {
										activityUpdates.push({ col, val, payload });
										return Promise.resolve({ error: null }).then(resolve, reject);
									}
								};
								return builder;
							}
						};
					}
				};
				return chain;
			}
			if (table === 'activity_x_ride_difficulty_levels') {
				return {
					delete: () => ({
						eq: async (_col, id) => {
							deletedDifficultyFor.push(id);
							return { error: null };
						}
					}),
					insert: async (rows) => {
						insertedDifficultyRows.push(...rows);
						return { error: null };
					}
				};
			}
			if (table === 'activity_x_riding_disciplines') {
				return {
					delete: () => ({
						eq: async (_col, id) => {
							deletedDisciplineFor.push(id);
							return { error: null };
						}
					}),
					insert: async (rows) => {
						insertedDisciplineRows.push(...rows);
						return { error: null };
					}
				};
			}
			if (table === 'ride_details') {
				return {
					upsert: async (payload) => {
						rideDetailsUpserts.push(payload);
						return { error: null };
					}
				};
			}
			throw new Error(`Unexpected table in reconciliation mock: ${table}`);
		}
	};

	// Bounded 1-batch dry run signals hasMore: true with keyset cursor at row 2
	const firstPageDryResult = await reconcileImportedRideTaxonomy(mockSupabase, {
		source: 'meetup-road-cycling',
		batchSize: 2,
		maxBatches: 1,
		dryRun: true,
		refreshMv: true
	});
	assert.equal(firstPageDryResult.scannedCount, 2);
	assert.equal(firstPageDryResult.batchesProcessed, 1);
	assert.equal(firstPageDryResult.hasMore, true);
	assert.equal(firstPageDryResult.nextCursorId, '00000000-0000-4000-8000-000000000102');

	// Dry run across all 3 batches performs zero mutations and zero MV refreshes
	const dryResult = await reconcileImportedRideTaxonomy(mockSupabase, {
		source: 'meetup-road-cycling',
		batchSize: 2,
		maxBatches: 3,
		dryRun: true,
		refreshMv: true
	});
	assert.equal(dryResult.scannedCount, 5);
	assert.equal(dryResult.batchesProcessed, 3);
	assert.equal(dryResult.hasMore, false);
	assert.equal(dryResult.unpublishedNonCycling.length, 1);
	assert.equal(dryResult.skippedClaimed.length, 1);
	assert.equal(dryResult.reconciledTaxonomy.length, 3);
	assert.equal(activityUpdates.length, 0);
	assert.equal(rpcCalls.length, 0);

	// Live run across bounded batches of 2 rows updates unclaimed rows, archives non-cycling, skips claimed, and refreshes MV
	const liveResult = await reconcileImportedRideTaxonomy(mockSupabase, {
		source: 'meetup-road-cycling',
		batchSize: 2,
		maxBatches: 3,
		dryRun: false,
		refreshMv: true
	});

	assert.equal(liveResult.scannedCount, 5);
	assert.equal(liveResult.batchesProcessed, 3);
	assert.equal(liveResult.hasMore, false);
	assert.equal(liveResult.mvRefreshed, true);
	assert.deepEqual(rpcCalls, ['refresh_ride_directory_upcoming_mv']);

	// Beach Volleyball transitioned out of published -> archived (published_at: null)
	assert.equal(activityUpdates.length, 1);
	assert.equal(activityUpdates[0].val, '00000000-0000-4000-8000-000000000101');
	assert.equal(activityUpdates[0].payload.status, 'archived');
	assert.equal(activityUpdates[0].payload.published_at, null);

	// Claimed ride (0103) was untouched
	assert.equal(deletedDifficultyFor.includes('00000000-0000-4000-8000-000000000103'), false);
	assert.equal(deletedDisciplineFor.includes('00000000-0000-4000-8000-000000000103'), false);

	// Cycle Craft NJ (0102) & SWAMP (0104) updated to Mountain Biking (MTB) discipline ID 2
	assert.deepEqual(
		insertedDisciplineRows.filter(
			(r) => r.activity_event_id === '00000000-0000-4000-8000-000000000102'
		),
		[{ activity_event_id: '00000000-0000-4000-8000-000000000102', riding_discipline_id: 2 }]
	);
	assert.deepEqual(
		insertedDisciplineRows.filter(
			(r) => r.activity_event_id === '00000000-0000-4000-8000-000000000104'
		),
		[{ activity_event_id: '00000000-0000-4000-8000-000000000104', riding_discipline_id: 2 }]
	);

	// SWAMP (0104) linked to Beginner (1), and negated "not a beginner's ride" (0105) stripped Beginner (1) -> Challenging (3) & Expert (4)
	assert.deepEqual(
		insertedDifficultyRows
			.filter((r) => r.activity_event_id === '00000000-0000-4000-8000-000000000104')
			.map((r) => r.difficulty_level_id),
		[DIFFICULTY_LEVEL_IDS.BEGINNER]
	);
	const tempoDiffIds = insertedDifficultyRows
		.filter((r) => r.activity_event_id === '00000000-0000-4000-8000-000000000105')
		.map((r) => r.difficulty_level_id);
	assert.equal(tempoDiffIds.includes(DIFFICULTY_LEVEL_IDS.BEGINNER), false);
	assert.ok(tempoDiffIds.includes(DIFFICULTY_LEVEL_IDS.CHALLENGING));
});

test('ride-imports buildOccurrenceSchedule preserves local times across DST spring-forward, DST fall-back, evening UTC-midnight rollovers, and exclusions', () => {
	// DST spring-forward: weekly 8:00 AM America/Los_Angeles transitions from 16:00Z to 15:00Z
	const springSchedule = buildOccurrenceSchedule(
		{
			starts_at: '2026-03-01T16:00:00.000Z',
			ends_at: '2026-03-01T18:00:00.000Z',
			timezone: 'America/Los_Angeles'
		},
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [7],
			by_set_positions: [],
			starts_on: '2026-03-01',
			until_on: '2026-03-15'
		},
		[]
	);
	assert.deepEqual(
		springSchedule.map((item) => item.starts_at),
		['2026-03-01T16:00:00.000Z', '2026-03-08T15:00:00.000Z', '2026-03-15T15:00:00.000Z']
	);

	// DST fall-back: weekly 8:00 AM America/Los_Angeles transitions from 15:00Z to 16:00Z
	const fallSchedule = buildOccurrenceSchedule(
		{
			starts_at: '2026-10-25T15:00:00.000Z',
			ends_at: '2026-10-25T17:00:00.000Z',
			timezone: 'America/Los_Angeles'
		},
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [7],
			by_set_positions: [],
			starts_on: '2026-10-25',
			until_on: '2026-11-08'
		},
		[]
	);
	assert.deepEqual(
		fallSchedule.map((item) => item.starts_at),
		['2026-10-25T15:00:00.000Z', '2026-11-01T16:00:00.000Z', '2026-11-08T16:00:00.000Z']
	);

	// Evening UTC-midnight rollover: Tuesday 6:00 PM America/Phoenix (Wed 01:00Z) keeps opening date and skips excluded Tuesday
	const eveningSchedule = buildOccurrenceSchedule(
		{
			starts_at: '2026-11-04T01:00:00.000Z',
			ends_at: '2026-11-04T03:00:00.000Z',
			timezone: 'America/Phoenix'
		},
		{
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [2],
			by_set_positions: [],
			starts_on: '2026-11-03',
			until_on: '2026-11-17'
		},
		[{ starts_on: '2026-11-10', ends_on: '2026-11-10' }]
	);
	assert.deepEqual(
		eveningSchedule.map((item) => item.starts_at),
		['2026-11-04T01:00:00.000Z', '2026-11-18T01:00:00.000Z']
	);

	// Shared parseDateOnly rejects calendar overflows like Feb 31
	assert.equal(parseDateOnly('2026-02-31'), null);
	assert.deepEqual(parseDateOnly('2026-02-28'), { year: 2026, month: 1, day: 28 });
});
