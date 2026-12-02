import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { importMeetupRoadCyclingTopic, mapGroupEventToSeedEvent } from './meetup-topic-imports.js';
import {
	extractLocationName,
	fetchExistingRideEventsBySourceId,
	importRideSeedData
} from './ride-imports.js';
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
