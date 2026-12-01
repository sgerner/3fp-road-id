import assert from 'node:assert/strict';
import test from 'node:test';
import {
	containsWholeWord,
	extractRideRegionText,
	fetchNearbyGroups,
	fetchNearbyRides,
	inferRideCountry,
	loadHomepageDiscoveryData,
	matchNearbyRidesInMemory
} from './proximity.js';

test('matchNearbyRidesInMemory excludes overseas Andalusia, Spain rides, country-only ties, West Virginia vs Virginia, and Washington, DC vs WA', () => {
	const rides = [
		{
			id: 'r-andalusia',
			title: 'Andalusia Cycling Tour',
			slug: 'andalusia-tour',
			startLocationName: 'Andalusia, Spain',
			startLocationAddress: 'Seville, Andalusia, Spain',
			startLatitude: 37.3891,
			startLongitude: -5.9845,
			nextOccurrenceStart: '2026-12-01T09:00:00Z'
		},
		{
			id: 'r-toledo-es',
			title: 'Toledo Climb',
			slug: 'toledo-climb',
			startLocationName: 'Toledo, Spain',
			startLocationAddress: 'Toledo, Spain',
			startLatitude: 39.8628,
			startLongitude: -4.0273,
			nextOccurrenceStart: '2026-12-01T10:00:00Z'
		},
		{
			id: 'r-iowa',
			title: 'Wabash Trace Ride',
			slug: 'wabash-trace',
			startLocationName: 'Trailhead',
			startLocationAddress: 'Council Bluffs, IA 51503',
			startLatitude: 41.23,
			startLongitude: -95.85,
			nextOccurrenceStart: '2026-12-02T09:00:00Z'
		},
		{
			id: 'r-dc',
			title: 'Capitol Hill Spin',
			slug: 'capitol-hill',
			startLocationName: 'National Mall',
			startLocationAddress: '1600 Pennsylvania Ave, Washington, DC 20500',
			startLatitude: 38.8977,
			startLongitude: -77.0365,
			nextOccurrenceStart: '2026-12-02T10:00:00Z'
		},
		{
			id: 'r-wv',
			title: 'Charleston River Ride',
			slug: 'charleston-wv',
			startLocationName: 'Capitol Market',
			startLocationAddress: 'Charleston, West Virginia',
			startLatitude: 38.3498,
			startLongitude: -81.6326,
			nextOccurrenceStart: '2026-12-02T11:00:00Z'
		}
	];

	assert.equal(containsWholeWord('Andalusia, Spain', 'IA'), false);
	assert.equal(containsWholeWord('Council Bluffs, IA', 'IA'), true);
	assert.equal(containsWholeWord('Charleston, West Virginia', 'Virginia'), false);
	assert.equal(containsWholeWord('Richmond, Virginia', 'Virginia'), true);

	// Council Bluffs, IA header without coordinates matches ONLY Iowa ride, never Andalusia, Spain
	const iowaMatches = matchNearbyRidesInMemory(rides, {
		city: 'Council Bluffs',
		region: 'IA',
		stateRegion: 'IA',
		country: 'US',
		latitude: null,
		longitude: null
	});
	assert.deepEqual(
		iowaMatches.map((r) => r.id),
		['r-iowa']
	);

	// Toledo, OH without coordinates excludes Toledo, Spain
	assert.deepEqual(
		matchNearbyRidesInMemory(rides, {
			city: 'Toledo',
			region: 'OH',
			stateRegion: 'OH',
			country: 'US',
			latitude: null,
			longitude: null
		}),
		[]
	);

	// WA state without coordinates excludes Washington, DC
	assert.deepEqual(
		matchNearbyRidesInMemory(rides, {
			city: 'Seattle',
			region: 'WA',
			stateRegion: 'WA',
			country: 'US',
			latitude: null,
			longitude: null
		}),
		[]
	);

	// VA without coordinates excludes West Virginia
	assert.deepEqual(
		matchNearbyRidesInMemory(rides, {
			city: 'Richmond',
			region: 'VA',
			stateRegion: 'VA',
			country: 'US',
			latitude: null,
			longitude: null
		}),
		[]
	);

	// Country-only header returns 0 local matches
	assert.deepEqual(
		matchNearbyRidesInMemory(rides, {
			city: '',
			region: '',
			stateRegion: '',
			country: 'US',
			latitude: null,
			longitude: null
		}),
		[]
	);
});

test('fetchNearbyGroups and fetchNearbyRides pass normalized RPC arguments and format ride rows', async () => {
	const calls = [];
	const mockSupabase = {
		rpc: async (fnName, params) => {
			calls.push({ fnName, params });
			if (fnName === 'match_nearby_groups') {
				return {
					data: [{ id: 'g1', slug: 'omaha-velo', name: 'Omaha Velo', distance_miles: 5.2 }],
					error: null
				};
			}
			return {
				data: [
					{
						id: 'r1',
						title: 'Morning Spin',
						slug: 'morning-spin',
						start_location_name: 'Trailhead',
						start_location_address: 'Council Bluffs, IA',
						start_latitude: 41.26,
						start_longitude: -95.86,
						next_occurrence_start: '2026-12-01T14:00:00Z',
						next_occurrence_end: '2026-12-01T16:00:00Z',
						image_urls: ['https://example.com/ride.jpg'],
						group_id: 'g1',
						group_slug: 'omaha-velo',
						group_name: 'Omaha Velo',
						group_city: 'Omaha',
						group_state_region: 'NE',
						group_country: 'US',
						distance_miles: 1.4,
						match_score: 29.86
					}
				],
				error: null
			};
		}
	};

	const visitor = {
		city: 'Council Bluffs',
		region: 'IA',
		stateRegion: 'IA',
		country: 'US',
		latitude: 41.2619,
		longitude: -95.8608,
		hasCoordinates: true,
		hasLocalScope: true
	};

	const groupsRes = await fetchNearbyGroups(mockSupabase, visitor, { maxMiles: 250, limit: 3 });
	const ridesRes = await fetchNearbyRides(mockSupabase, visitor, { maxMiles: 250, limit: 2 });

	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0], {
		fnName: 'match_nearby_groups',
		params: {
			p_lat: 41.2619,
			p_lon: -95.8608,
			p_city: 'Council Bluffs',
			p_region: 'IA',
			p_country: 'US',
			p_max_miles: 250,
			p_limit: 3
		}
	});
	assert.equal(groupsRes.data.length, 1);
	assert.equal(ridesRes.data.length, 1);
	assert.equal(ridesRes.data[0].startLocationName, 'Trailhead');
	assert.equal(ridesRes.data[0].group?.slug, 'omaha-velo');
	assert.equal(ridesRes.data[0].distanceMiles, 1.4);
});

test('fetchNearbyGroups and fetchNearbyRides return { data: [], error } on RPC failure without calling supabase.from', async () => {
	const rpcError = { code: 'PGRST202', message: 'RPC unavailable' };
	let rpcCalls = 0;
	let fromCalls = 0;
	const failingSupabase = {
		rpc: async () => {
			rpcCalls += 1;
			return { data: null, error: rpcError };
		},
		from: () => {
			fromCalls += 1;
			throw new Error('supabase.from must not be called on RPC failure');
		}
	};

	const visitor = {
		city: 'Council Bluffs',
		region: 'IA',
		stateRegion: 'IA',
		country: 'US',
		latitude: 41.2619,
		longitude: -95.8608,
		hasCoordinates: true,
		hasLocalScope: true
	};

	const groupsRes = await fetchNearbyGroups(failingSupabase, visitor, { maxMiles: 250, limit: 3 });
	const ridesRes = await fetchNearbyRides(failingSupabase, visitor, { maxMiles: 250, limit: 2 });

	assert.deepEqual(groupsRes, { data: [], error: rpcError });
	assert.deepEqual(ridesRes, { data: [], error: rpcError });
	assert.equal(rpcCalls, 2);
	assert.equal(fromCalls, 0);

	const noScopeVisitor = { ...visitor, hasLocalScope: false };
	const skippedGroups = await fetchNearbyGroups(failingSupabase, noScopeVisitor);
	const skippedRides = await fetchNearbyRides(failingSupabase, noScopeVisitor);

	assert.deepEqual(skippedGroups, { data: [], error: null });
	assert.deepEqual(skippedRides, { data: [], error: null });
	assert.equal(rpcCalls, 2);
	assert.equal(fromCalls, 0);
});

function createQueryChain(resolveRows) {
	/** @type {{ filters: Array<Record<string, any>>, columns?: string, limit?: number }} */
	const state = {
		filters: []
	};
	const chain = {
		select(columns) {
			state.columns = columns;
			return chain;
		},
		eq(col, val) {
			state.filters.push({ op: 'eq', col, val });
			return chain;
		},
		not(col, op, val) {
			state.filters.push({ op: 'not', col, subOp: op, val });
			return chain;
		},
		gte(col, val) {
			state.filters.push({ op: 'gte', col, val });
			return chain;
		},
		or(expr) {
			state.filters.push({ op: 'or', expr });
			return chain;
		},
		order() {
			return chain;
		},
		limit(count, opts) {
			if (opts?.referencedTable) {
				return chain;
			}
			state.limit = count;
			return Promise.resolve(resolveRows(state));
		}
	};
	return chain;
}

test('loadHomepageDiscoveryData degrades to featuredGroups instead of 0 local groups when proximity lookup errors', async () => {
	const featured = [
		{
			id: 'feat-1',
			slug: 'featured-velo',
			name: 'Featured Velo',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url: 'https://example.com/feat.jpg'
		}
	];
	const featuredRideRows = [
		{
			id: 'feat-ride-1',
			title: 'Desert Sunrise Spin',
			slug: 'desert-sunrise-spin',
			start_location_name: 'Tempe Beach Park',
			start_location_address: 'Tempe, AZ',
			start_latitude: 33.43,
			start_longitude: -111.94,
			next_occurrence_start: '2026-03-19T14:00:00Z',
			next_occurrence_end: '2026-03-19T16:00:00Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-03T14:00:00Z',
					ends_at: '2026-12-03T16:00:00Z',
					status: 'scheduled'
				}
			],
			ride_details: { image_urls: ['https://example.com/desert.jpg'] },
			group: {
				id: 'feat-1',
				slug: 'featured-velo',
				name: 'Featured Velo',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US'
			}
		}
	];

	const failingNearbySupabase = {
		rpc: async () => ({
			data: null,
			error: { code: 'XX000', message: 'RPC unavailable' }
		}),
		from: (table) =>
			createQueryChain(() => {
				if (table === 'groups') {
					return { data: featured, error: null };
				}
				if (table === 'activity_events') {
					return { data: featuredRideRows, error: null };
				}
				return { data: [], error: null };
			})
	};

	const visitor = {
		city: 'Council Bluffs',
		region: 'IA',
		stateRegion: 'IA',
		country: 'US',
		label: 'Council Bluffs, IA',
		latitude: 41.2619,
		longitude: -95.8608,
		source: 'profile',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const degraded = await loadHomepageDiscoveryData({
		supabase: failingNearbySupabase,
		visitorLocation: visitor,
		siteOrigin: 'https://3fp.org',
		nowIso: '2026-11-28T00:00:00Z'
	});

	// Because nearby lookup errored, locationSource must clear to null so +page.svelte
	// renders featuredGroups instead of an empty "No group has claimed this area yet" state.
	assert.equal(degraded.locationSource, null);
	assert.equal(degraded.area, '');
	assert.deepEqual(degraded.featuredGroups, featured);
	assert.equal(degraded.rideSource, 'featured');
	assert.deepEqual(
		degraded.localRides.map((r) => ({
			id: r.id,
			nextOccurrenceStart: r.nextOccurrenceStart
		})),
		[{ id: 'feat-ride-1', nextOccurrenceStart: '2026-12-03T14:00:00Z' }]
	);
	assert.equal(degraded.groupsHref, '/groups?country=US&state_region=IA');
});

test('inferRideCountry and extractRideRegionText block Bali ID, Delhi IN, and Tour de Plantersville Delaware false positives', () => {
	assert.equal(
		inferRideCountry({
			title: 'Ubud Sunrise Climb',
			start_location_name: 'Meetup event',
			start_location_address: 'Ubud, Bali, ID',
			timezone: 'Asia/Makassar'
		}),
		'ID'
	);
	assert.equal(
		inferRideCountry({
			title: 'Ubud Sunrise Climb',
			start_location_name: 'Meetup event',
			start_location_address: 'Ubud, Bali, ID',
			timezone: 'UTC'
		}),
		'ID'
	);
	assert.equal(
		inferRideCountry({
			title: 'India Gate Sunday Peloton',
			start_location_name: 'Meetup event',
			start_location_address: 'Connaught Place, New Delhi, IN',
			timezone: 'UTC'
		}),
		'IN'
	);
	assert.equal(
		inferRideCountry({
			title: 'Boise River Greenbelt Roll',
			start_location_name: 'Meetup event',
			start_location_address: 'Camel Back Park, Boise, ID, US',
			timezone: 'America/Boise'
		}),
		'US'
	);

	const plantersvilleRide = {
		id: 'ride-plantersville',
		title: 'Tour de Plantersville',
		slug: 'tour-de-plantersville',
		timezone: 'America/Chicago',
		start_location_name: 'Tour de Plantersville',
		start_location_address: 'Plantersville, TX',
		next_occurrence_start: '2026-12-05T14:00:00Z'
	};
	assert.equal(inferRideCountry(plantersvilleRide), 'US');
	assert.equal(extractRideRegionText(plantersvilleRide), 'TX');

	const wilmingtonMatches = matchNearbyRidesInMemory(
		[
			plantersvilleRide,
			{
				id: 'ride-bali',
				title: 'Bali Coastal Ride',
				slug: 'bali-coastal-ride',
				timezone: 'Asia/Makassar',
				start_location_name: 'Meetup event',
				start_location_address: 'Canggu, Bali, ID',
				next_occurrence_start: '2026-12-05T00:00:00Z'
			},
			{
				id: 'ride-wilmington',
				title: 'Brandywine Valley Loop',
				slug: 'brandywine-valley-loop',
				timezone: 'America/New_York',
				start_location_name: 'Meetup event',
				start_location_address: 'Rockford Park, Wilmington, DE, US',
				next_occurrence_start: '2026-12-05T13:00:00Z'
			}
		],
		{
			city: 'Wilmington',
			region: 'DE',
			stateRegion: 'DE',
			country: 'US',
			latitude: null,
			longitude: null,
			hasCoordinates: false,
			hasLocalScope: true
		},
		{ limit: 5 }
	);
	assert.deepEqual(
		wilmingtonMatches.map((ride) => ride.id),
		['ride-wilmington']
	);
});

test('fetchNearbyRides over-fetches match_nearby_rides, drops ID/IN RPC collisions, and recovers via fetchNearbyRidesFallback', async () => {
	const rpcCalls = [];
	let fallbackQueried = false;

	const collisionRows = [
		{
			id: 'bali-1',
			title: 'Bali Morning Spin',
			slug: 'bali-morning-spin',
			timezone: 'Asia/Makassar',
			start_location_name: 'Meetup event',
			start_location_address: 'Ubud, Bali, ID',
			start_latitude: null,
			start_longitude: null,
			next_occurrence_start: '2026-12-01T00:00:00Z',
			next_occurrence_end: '2026-12-01T02:00:00Z',
			distance_miles: null,
			match_score: 20
		},
		{
			id: 'bali-2',
			title: 'Denpasar Social Ride',
			slug: 'denpasar-social-ride',
			timezone: 'UTC',
			start_location_name: 'Meetup event',
			start_location_address: 'Denpasar, Bali, ID',
			start_latitude: null,
			start_longitude: null,
			next_occurrence_start: '2026-12-02T00:00:00Z',
			next_occurrence_end: '2026-12-02T02:00:00Z',
			distance_miles: null,
			match_score: 20
		}
	];

	const localBoiseFallbackRow = {
		id: 'boise-local-1',
		title: 'Boise Foothills No Drop Climb',
		slug: 'boise-foothills-climb',
		description: 'Friendly social ride, strictly no drop.',
		timezone: 'America/Boise',
		status: 'published',
		start_location_name: 'Meetup event',
		start_location_address: 'Camel Back Park, 1200 Heron St, Boise, ID, US',
		start_latitude: 0,
		start_longitude: 0,
		next_occurrence_start: '2026-12-03T16:00:00Z',
		next_occurrence_end: '2026-12-03T18:00:00Z',
		ride_details: [{ image_urls: [] }],
		group: null
	};

	const supabase = {
		rpc: async (fnName, params) => {
			rpcCalls.push({ fnName, params });
			return { data: collisionRows, error: null };
		},
		from: (table) =>
			createQueryChain(() => {
				if (table === 'activity_events') {
					fallbackQueried = true;
					return { data: [localBoiseFallbackRow], error: null };
				}
				return { data: [], error: null };
			})
	};

	const boiseRegionVisitor = {
		city: 'Boise',
		region: 'ID',
		stateRegion: 'ID',
		country: 'US',
		latitude: null,
		longitude: null,
		hasCoordinates: false,
		hasLocalScope: true
	};

	const res = await fetchNearbyRides(supabase, boiseRegionVisitor, {
		limit: 2,
		nowIso: '2026-11-28T00:00:00Z'
	});

	assert.equal(rpcCalls.length, 1);
	assert.ok(rpcCalls[0].params.p_limit >= 50);
	assert.equal(fallbackQueried, true);
	assert.deepEqual(
		res.data.map((ride) => ride.id),
		['boise-local-1']
	);
	assert.equal(res.data[0].startLocationName, 'Camel Back Park');
	assert.equal(res.data[0].startLatitude, null);
	assert.equal(res.data[0].isNoDrop, true);

	// Clean RPC responses without dropped collision rows must not scan activity_events
	const cleanEmptyRes = await fetchNearbyRides(
		{
			rpc: async () => ({ data: [], error: null }),
			from: () => {
				throw new Error('supabase.from must not be called when no RPC collisions were dropped');
			}
		},
		boiseRegionVisitor,
		{ limit: 2, nowIso: '2026-11-28T00:00:00Z' }
	);
	assert.deepEqual(cleanEmptyRes, { data: [], error: null });
});

test('loadHomepageDiscoveryData filters featuredRides to US timezones, verified country, and non-tour rides on country-only loads', async () => {
	const featuredCandidateRows = [
		{
			id: 'overseas-bali',
			title: 'Bali Volcano Loop',
			slug: 'bali-volcano-loop',
			timezone: 'Asia/Makassar',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Kintamani, Bali, ID',
			start_latitude: -8.24,
			start_longitude: 115.37,
			next_occurrence_start: '2026-12-01T00:00:00Z',
			next_occurrence_end: '2026-12-01T04:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		},
		{
			id: 'commercial-tour',
			title: '6-Day California Coast Cycling Vacation',
			slug: 'ca-coast-tour',
			description: 'Boutique hotels, luggage transfers, and double occupancy included.',
			timezone: 'America/Los_Angeles',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Santa Barbara, CA, US',
			start_latitude: 34.4208,
			start_longitude: -119.6982,
			next_occurrence_start: '2026-12-02T16:00:00Z',
			next_occurrence_end: '2026-12-08T23:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		},
		{
			id: 'clean-us-featured',
			title: 'Papago Sunrise Social',
			slug: 'papago-sunrise-social',
			description: 'Friendly morning spin, no drop pace.',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Papago Park, 625 N Galvin Pkwy, Phoenix, AZ, US',
			start_latitude: 0,
			start_longitude: 0,
			next_occurrence_start: '2026-12-03T14:00:00Z',
			next_occurrence_end: '2026-12-03T16:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		}
	];

	const supabase = {
		rpc: async () => ({ data: [], error: null }),
		from: (table) =>
			createQueryChain(() => {
				if (table === 'activity_events') {
					return { data: featuredCandidateRows, error: null };
				}
				return { data: [], error: null };
			})
	};

	const countryOnlyVisitor = {
		city: '',
		region: '',
		stateRegion: '',
		country: 'US',
		label: '',
		latitude: null,
		longitude: null,
		source: null,
		hasCoordinates: false,
		hasLocalScope: false
	};

	const homepage = await loadHomepageDiscoveryData({
		supabase,
		visitorLocation: countryOnlyVisitor,
		siteOrigin: 'https://3fp.org',
		nowIso: '2026-11-28T00:00:00Z'
	});

	assert.equal(homepage.rideSource, 'featured');
	assert.deepEqual(
		homepage.localRides.map((ride) => ride.id),
		['clean-us-featured']
	);
	assert.equal(homepage.localRides[0].startLocationName, 'Papago Park');
	assert.equal(homepage.localRides[0].startLatitude, null);
	assert.equal(homepage.localRides[0].isNoDrop, true);
});

test('inferRideCountry and loadHomepageDiscoveryData accept Pacific/Guam, Pacific/Pago_Pago, and Pacific/Saipan US territory rides', async () => {
	const territoryRides = [
		{
			id: 'guam-ride',
			title: 'Guam Fiesta Spin',
			slug: 'guam-fiesta-spin',
			timezone: 'Pacific/Guam',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Chamorro Village, Hagåtña, GU 96910',
			start_latitude: 13.4757,
			start_longitude: 144.7489,
			next_occurrence_start: '2026-12-03T08:00:00Z',
			next_occurrence_end: '2026-12-03T10:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		},
		{
			id: 'pago-pago-ride',
			title: 'Pago Pago Harbor Cruise',
			slug: 'pago-pago-harbor-cruise',
			timezone: 'Pacific/Pago_Pago',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Utulei Beach Park, Pago Pago, AS 96799',
			start_latitude: -14.2756,
			start_longitude: -170.702,
			next_occurrence_start: '2026-12-04T18:00:00Z',
			next_occurrence_end: '2026-12-04T20:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		},
		{
			id: 'saipan-ride',
			title: 'Saipan Lagoon Dawn Patrol',
			slug: 'saipan-lagoon-dawn-patrol',
			timezone: 'Pacific/Saipan',
			status: 'published',
			start_location_name: 'Meetup event',
			start_location_address: 'Micro Beach, Saipan, MP 96950',
			start_latitude: 15.185,
			start_longitude: 145.7467,
			next_occurrence_start: '2026-12-05T07:00:00Z',
			next_occurrence_end: '2026-12-05T09:00:00Z',
			ride_details: [{ image_urls: [] }],
			group: null
		}
	];

	for (const ride of territoryRides) {
		assert.equal(inferRideCountry(ride), 'US', `Expected ${ride.id} to resolve to US`);
	}

	let recordedOrExpr = '';
	const supabase = {
		rpc: async () => ({ data: [], error: null }),
		from: (table) =>
			createQueryChain((state) => {
				if (table === 'activity_events') {
					recordedOrExpr = state.filters.find((f) => f.op === 'or')?.expr ?? '';
					return { data: territoryRides.slice(0, 2), error: null };
				}
				return { data: [], error: null };
			})
	};

	const homepage = await loadHomepageDiscoveryData({
		supabase,
		visitorLocation: {
			city: '',
			region: '',
			stateRegion: '',
			country: 'US',
			label: '',
			latitude: null,
			longitude: null,
			source: null,
			hasCoordinates: false,
			hasLocalScope: false
		},
		siteOrigin: 'https://3fp.org',
		nowIso: '2026-11-28T00:00:00Z'
	});

	assert.match(recordedOrExpr, /timezone\.eq\.Pacific\/Guam/);
	assert.match(recordedOrExpr, /timezone\.eq\.Pacific\/Pago_Pago/);
	assert.match(recordedOrExpr, /timezone\.eq\.Pacific\/Saipan/);
	assert.deepEqual(
		homepage.localRides.map((ride) => ride.id),
		['guam-ride', 'pago-pago-ride']
	);
});
