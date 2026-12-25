import assert from 'node:assert/strict';
import test from 'node:test';
import {
	HOMEPAGE_NEARBY_CANDIDATE_LIMIT,
	containsWholeWord,
	extractRideRegionText,
	fetchNearbyGroups,
	fetchNearbyRides,
	inferRideCountry,
	loadHomepageDiscoveryData,
	matchNearbyRidesInMemory,
	rankHomepageNearbyRides
} from './proximity.js';
import { queryRideDirectoryPage } from './rideDirectoryPage.js';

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

test('homepage nearby ranking prioritizes 7-day local urgency (1.13 mi today over 0.55 mi Monday, and December over March) while /ride keeps distance order', async () => {
	const nowIso = '2026-12-04T12:00:00Z';

	const tempeVisitor = {
		city: 'Tempe',
		region: 'AZ',
		stateRegion: 'AZ',
		country: 'US',
		label: 'Tempe, AZ',
		latitude: 33.4255,
		longitude: -111.94,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const tempeRpcRows = [
		{
			id: 'ride-asu-monday',
			title: 'ASU Coffee Ride',
			slug: 'asu-coffee-ride',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Tempe Campus',
			start_location_address: 'Tempe, AZ',
			start_latitude: 33.421,
			start_longitude: -111.934,
			next_occurrence_start: '2026-12-07T14:00:00Z',
			next_occurrence_end: '2026-12-07T15:30:00Z',
			image_urls: [],
			distance_miles: 0.55,
			match_score: 29.945
		},
		{
			id: 'ride-friday-today',
			title: 'The Friday Ride',
			slug: 'the-friday-ride',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Tempe Beach Park',
			start_location_address: 'Tempe, AZ',
			start_latitude: 33.431,
			start_longitude: -111.943,
			next_occurrence_start: '2026-12-04T13:00:00Z',
			next_occurrence_end: '2026-12-04T14:00:00Z',
			image_urls: [],
			distance_miles: 1.13,
			match_score: 29.887
		},
		{
			id: 'ride-wider-weekend',
			title: 'Tucson Saturday Spin',
			slug: 'tucson-saturday-spin',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Mercado',
			start_location_address: 'Tucson, AZ',
			start_latitude: 32.22,
			start_longitude: -110.98,
			next_occurrence_start: '2026-12-05T15:00:00Z',
			next_occurrence_end: '2026-12-05T17:00:00Z',
			image_urls: [],
			distance_miles: 108.4,
			match_score: 19.16
		}
	];

	const tempeRpcCalls = [];
	const toActivityRow = (rpcRow) => ({
		...rpcRow,
		ride_details: [{ image_urls: rpcRow.image_urls ?? [] }],
		upcoming_occurrences: [
			{
				starts_at: rpcRow.next_occurrence_start,
				ends_at: rpcRow.next_occurrence_end,
				status: 'scheduled'
			}
		],
		group: null
	});
	const tempeSupabase = {
		rpc: async (fnName, params) => {
			tempeRpcCalls.push({ fnName, params });
			if (fnName === 'match_nearby_rides') {
				return { data: tempeRpcRows, error: null };
			}
			return { data: [], error: null };
		},
		from: (table) =>
			createQueryChain((state) => {
				if (table === 'activity_events') {
					const inFilter = state.filters.find((f) => f.op === 'in' && f.col === 'id');
					const rows = tempeRpcRows.map(toActivityRow);
					return {
						data: inFilter ? rows.filter((row) => inFilter.val.includes(row.id)) : rows,
						error: null
					};
				}
				return { data: [], error: null };
			})
	};

	const tempeHomepage = await loadHomepageDiscoveryData({
		supabase: tempeSupabase,
		visitorLocation: tempeVisitor,
		siteOrigin: 'https://3fp.org',
		nowIso
	});

	const nearbyRidesCall = tempeRpcCalls.find((call) => call.fnName === 'match_nearby_rides');
	assert.equal(nearbyRidesCall?.params.p_limit, HOMEPAGE_NEARBY_CANDIDATE_LIMIT * 10);
	assert.equal(tempeHomepage.rideSource, 'local');
	assert.deepEqual(
		tempeHomepage.localRides.map((ride) => ride.slug),
		['the-friday-ride', 'asu-coffee-ride']
	);

	// /ride directory keeps strict proximity (distance) order
	const tempeDirectory = await queryRideDirectoryPage(tempeSupabase, {
		url: new URL('https://3fp.org/ride'),
		visitorLocation: tempeVisitor,
		nowIso
	});
	assert.deepEqual(
		tempeDirectory.rides.map((ride) => ride.slug),
		['asu-coffee-ride', 'the-friday-ride', 'tucson-saturday-spin']
	);

	// Tucson scenario: December's Westside Community Ride beats closer March Sauer Tucson on homepage,
	// while /ride keeps closer Sauer Tucson first.
	const tucsonVisitor = {
		city: 'Tucson',
		region: 'AZ',
		stateRegion: 'AZ',
		country: 'US',
		label: 'Tucson, AZ',
		latitude: 32.2226,
		longitude: -110.9747,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const tucsonRpcRows = [
		{
			id: 'ride-sauer-march',
			title: 'Sauer Tucson',
			slug: 'sauer-tucson',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Downtown Tucson',
			start_location_address: 'Tucson, AZ',
			start_latitude: 32.223,
			start_longitude: -110.972,
			next_occurrence_start: '2027-03-14T15:00:00Z',
			next_occurrence_end: '2027-03-14T18:00:00Z',
			image_urls: [],
			distance_miles: 0.9,
			match_score: 29.91
		},
		{
			id: 'ride-westside-dec',
			title: 'Westside Community Ride',
			slug: 'westside-community-ride',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Mercado San Agustin',
			start_location_address: 'Tucson, AZ',
			start_latitude: 32.219,
			start_longitude: -110.988,
			next_occurrence_start: '2026-12-19T16:00:00Z',
			next_occurrence_end: '2026-12-19T18:00:00Z',
			image_urls: [],
			distance_miles: 4.2,
			match_score: 29.58
		},
		{
			id: 'ride-distant-feb',
			title: 'Phoenix Century Prep',
			slug: 'phoenix-century-prep',
			timezone: 'America/Phoenix',
			status: 'published',
			start_location_name: 'Papago Park',
			start_location_address: 'Phoenix, AZ',
			start_latitude: 33.45,
			start_longitude: -111.95,
			next_occurrence_start: '2027-02-01T15:00:00Z',
			next_occurrence_end: '2027-02-01T19:00:00Z',
			image_urls: [],
			distance_miles: 112.0,
			match_score: 18.8
		}
	];

	const tucsonSupabase = {
		rpc: async (fnName) => {
			if (fnName === 'match_nearby_rides') {
				return { data: tucsonRpcRows, error: null };
			}
			return { data: [], error: null };
		},
		from: (table) =>
			createQueryChain((state) => {
				if (table === 'activity_events') {
					const inFilter = state.filters.find((f) => f.op === 'in' && f.col === 'id');
					const rows = tucsonRpcRows.map(toActivityRow);
					return {
						data: inFilter ? rows.filter((row) => inFilter.val.includes(row.id)) : rows,
						error: null
					};
				}
				return { data: [], error: null };
			})
	};

	const tucsonHomepage = await loadHomepageDiscoveryData({
		supabase: tucsonSupabase,
		visitorLocation: tucsonVisitor,
		siteOrigin: 'https://3fp.org',
		nowIso
	});
	assert.deepEqual(
		tucsonHomepage.localRides.map((ride) => ride.slug),
		['westside-community-ride', 'sauer-tucson']
	);

	const tucsonDirectory = await queryRideDirectoryPage(tucsonSupabase, {
		url: new URL('https://3fp.org/ride'),
		visitorLocation: tucsonVisitor,
		nowIso
	});
	assert.deepEqual(
		tucsonDirectory.rides.map((ride) => ride.slug),
		['sauer-tucson', 'westside-community-ride', 'phoenix-century-prep']
	);

	// Verify all 3 homepage tiers explicitly (local <=7d -> wider <=7d -> later local -> later wider),
	// including city-match vs region-only non-coordinate fallback.
	const rankedNonCoord = rankHomepageNearbyRides(
		[
			{
				id: 'later-region',
				slug: 'later-region',
				startLocationAddress: 'Flagstaff, AZ',
				nextOccurrenceStart: '2026-12-15T15:00:00Z',
				distanceMiles: null,
				matchScore: 3
			},
			{
				id: 'later-city-mar',
				slug: 'later-city-mar',
				startLocationAddress: 'Tucson, AZ',
				nextOccurrenceStart: '2027-03-01T15:00:00Z',
				distanceMiles: null,
				matchScore: 11
			},
			{
				id: 'later-city-dec',
				slug: 'later-city-dec',
				startLocationAddress: 'Tucson, AZ',
				nextOccurrenceStart: '2026-12-20T15:00:00Z',
				distanceMiles: null,
				matchScore: 11
			},
			{
				id: 'soon-region',
				slug: 'soon-region',
				startLocationAddress: 'Tempe, AZ',
				nextOccurrenceStart: '2026-12-05T15:00:00Z',
				distanceMiles: null,
				matchScore: 3
			},
			{
				id: 'soon-city',
				slug: 'soon-city',
				startLocationAddress: 'Tucson, AZ',
				nextOccurrenceStart: '2026-12-06T15:00:00Z',
				distanceMiles: null,
				matchScore: 11
			}
		],
		{
			city: 'Tucson',
			stateRegion: 'AZ',
			country: 'US',
			hasCoordinates: false,
			hasLocalScope: true
		},
		{ nowIso }
	);
	assert.deepEqual(
		rankedNonCoord.map((ride) => ride.slug),
		['soon-city', 'soon-region', 'later-city-dec', 'later-city-mar', 'later-region']
	);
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
	/**
	 * @type {{
	 *   filters: Array<Record<string, any>>,
	 *   orders: Array<{ col: string, opts?: Record<string, any> }>,
	 *   referencedLimits: Record<string, number>,
	 *   columns?: string,
	 *   limit?: number
	 * }}
	 */
	const state = {
		filters: [],
		orders: [],
		referencedLimits: {}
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
		in(col, val) {
			state.filters.push({ op: 'in', col, val });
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
		lte(col, val) {
			state.filters.push({ op: 'lte', col, val });
			return chain;
		},
		or(expr) {
			state.filters.push({ op: 'or', expr });
			return chain;
		},
		order(col, opts) {
			state.orders.push({ col, opts });
			return chain;
		},
		range(from, to) {
			state.limit = to - from + 1;
			return Promise.resolve(resolveRows(state));
		},
		limit(count, opts) {
			if (opts?.referencedTable) {
				state.referencedLimits[opts.referencedTable] = count;
				return chain;
			}
			state.limit = count;
			return Promise.resolve(resolveRows(state));
		},
		then(onFulfilled, onRejected) {
			return Promise.resolve(resolveRows(state)).then(onFulfilled, onRejected);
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

test('loadHomepageDiscoveryData orders featuredRidesQuery chronologically so imminent high-UUID rides beat 200+ later low-UUID rides', async () => {
	const nowIso = '2026-12-04T12:00:00Z';

	const lowUuidLaterRides = Array.from({ length: 205 }, (_, index) => {
		const seq = String(index + 1).padStart(8, '0');
		const day = String((index % 20) + 10).padStart(2, '0');
		return {
			id: `${seq}-0000-4000-8000-000000000000`,
			title: `Later Ride ${index + 1}`,
			slug: `later-ride-${index + 1}`,
			timezone: 'America/New_York',
			status: 'published',
			start_location_name: 'Central Park',
			start_location_address: 'New York, NY, US',
			start_latitude: 40.7851,
			start_longitude: -73.9683,
			next_occurrence_start: `2027-01-${day}T15:00:00Z`,
			next_occurrence_end: `2027-01-${day}T17:00:00Z`,
			upcoming_occurrences: [
				{
					starts_at: `2027-01-${day}T15:00:00Z`,
					ends_at: `2027-01-${day}T17:00:00Z`,
					status: 'scheduled'
				}
			],
			ride_details: [{ image_urls: [] }],
			group: null
		};
	});

	const highUuidImminentRide = {
		id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
		title: 'Femmes Friday',
		slug: 'femmes-friday',
		timezone: 'America/Los_Angeles',
		status: 'published',
		start_location_name: 'Ferry Building',
		start_location_address: 'San Francisco, CA, US',
		start_latitude: 37.7955,
		start_longitude: -122.3937,
		next_occurrence_start: '2026-12-04T14:30:00Z',
		next_occurrence_end: '2026-12-04T16:00:00Z',
		upcoming_occurrences: [
			{
				starts_at: '2026-12-04T16:30:00Z',
				ends_at: '2026-12-04T18:00:00Z',
				status: 'scheduled'
			},
			{
				starts_at: '2026-12-04T14:30:00Z',
				ends_at: '2026-12-04T16:00:00Z',
				status: 'scheduled'
			}
		],
		ride_details: [{ image_urls: [] }],
		group: null
	};

	const allTableRows = [...lowUuidLaterRides, highUuidImminentRide];
	/** @type {any} */
	let recordedActivityState = null;

	const supabase = {
		rpc: async () => ({ data: [], error: null }),
		from: (table) =>
			createQueryChain((state) => {
				if (table !== 'activity_events') {
					return { data: [], error: null };
				}
				recordedActivityState = state;
				const topLevelOrders = state.orders.filter((entry) => !entry.opts?.referencedTable);
				const sorted = allTableRows.slice().sort((left, right) => {
					for (const { col, opts } of topLevelOrders) {
						const leftVal = left[col];
						const rightVal = right[col];
						if (leftVal === rightVal) continue;
						if (leftVal === null || leftVal === undefined) {
							return opts?.nullsFirst ? -1 : 1;
						}
						if (rightVal === null || rightVal === undefined) {
							return opts?.nullsFirst ? 1 : -1;
						}
						const cmp = String(leftVal).localeCompare(String(rightVal));
						return opts?.ascending === false ? -cmp : cmp;
					}
					return 0;
				});

				const occLimit = state.referencedLimits.upcoming_occurrences;
				const occOrder = state.orders.find(
					(entry) => entry.opts?.referencedTable === 'upcoming_occurrences'
				);
				const limited = sorted.slice(0, state.limit ?? sorted.length).map((row) => {
					if (!Array.isArray(row.upcoming_occurrences)) return row;
					const occs = row.upcoming_occurrences.slice();
					if (occOrder) {
						occs.sort((a, b) => {
							const cmp = String(a[occOrder.col]).localeCompare(String(b[occOrder.col]));
							return occOrder.opts?.ascending === false ? -cmp : cmp;
						});
					}
					return {
						...row,
						upcoming_occurrences: occLimit ? occs.slice(0, occLimit) : occs
					};
				});
				return { data: limited, error: null };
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
		nowIso
	});

	assert.ok(recordedActivityState);
	assert.deepEqual(recordedActivityState.orders, [
		{ col: 'starts_at', opts: { referencedTable: 'upcoming_occurrences', ascending: true } },
		{ col: 'next_occurrence_start', opts: { ascending: true, nullsFirst: true } },
		{ col: 'id', opts: { ascending: true } }
	]);
	assert.equal(recordedActivityState.referencedLimits.upcoming_occurrences, 1);
	assert.equal(recordedActivityState.limit, 200);

	assert.equal(homepage.rideSource, 'featured');
	assert.equal(homepage.localRides[0]?.slug, 'femmes-friday');
	assert.equal(homepage.localRides[0]?.nextOccurrenceStart, '2026-12-04T14:30:00Z');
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

test('proximity and homepage discovery exclude non-cycling events while keeping multi-sport cycling workouts', async () => {
	const candidateRows = [
		{
			id: 'volleyball-pismo',
			title: 'Beach Volleyball in Pismo Beach',
			slug: 'meetup-beach-volleyball-in-pismo-beach',
			summary: 'Community ride hosted by Central Coast Active',
			description: 'Pickup beach volleyball games near the Pismo pier.',
			timezone: 'America/Los_Angeles',
			status: 'published',
			start_location_name: 'Pismo Pier Courts',
			start_location_address: '100 Pomeroy Ave, Pismo Beach, CA 93449',
			start_latitude: 35.14,
			start_longitude: -120.643,
			next_occurrence_start: '2026-12-03T17:00:00Z',
			next_occurrence_end: '2026-12-03T19:00:00Z',
			ride_details: [{ image_urls: ['https://cdn.example.org/volleyball.jpg'] }],
			group: null
		},
		{
			id: 'kayak-touring',
			title: 'Intro to Kayak Touring Program',
			slug: 'meetup-intro-to-kayak-touring-program',
			summary: 'Community ride hosted by Morro Bay Paddlers',
			description: 'Beginner sea kayaking strokes and rescue practice.',
			timezone: 'America/Los_Angeles',
			status: 'published',
			start_location_name: 'Morro Bay Launch',
			start_location_address: 'Morro Bay, CA 93442',
			start_latitude: 35.365,
			start_longitude: -120.85,
			next_occurrence_start: '2026-12-03T18:00:00Z',
			next_occurrence_end: '2026-12-03T20:00:00Z',
			ride_details: [{ image_urls: ['https://cdn.example.org/kayak.jpg'] }],
			group: null
		},
		{
			id: 'triathlon-brick',
			title: 'Central Coast Triathlon Brick: 25mi Bike + 5K Run',
			slug: 'central-coast-triathlon-brick',
			summary: 'Road cycling leg followed by transition run',
			description: 'Bring your road or tri bike, helmet, and running shoes.',
			timezone: 'America/Los_Angeles',
			status: 'published',
			start_location_name: 'Pismo Beach Plaza',
			start_location_address: 'Pismo Beach, CA 93449',
			start_latitude: 35.142,
			start_longitude: -120.641,
			next_occurrence_start: '2026-12-03T16:00:00Z',
			next_occurrence_end: '2026-12-03T18:30:00Z',
			ride_details: [{ image_urls: ['https://cdn.example.org/brick.jpg'] }],
			group: null
		}
	];

	const pismoVisitor = {
		city: 'Pismo Beach',
		region: 'CA',
		stateRegion: 'CA',
		country: 'US',
		label: 'Pismo Beach, CA',
		latitude: 35.1428,
		longitude: -120.6413,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const inMemory = matchNearbyRidesInMemory(
		candidateRows.map((row) => ({
			...row,
			startLocationName: row.start_location_name,
			startLocationAddress: row.start_location_address,
			startLatitude: row.start_latitude,
			startLongitude: row.start_longitude,
			nextOccurrenceStart: row.next_occurrence_start
		})),
		pismoVisitor
	);
	assert.deepEqual(
		inMemory.map((ride) => ride.id),
		['triathlon-brick']
	);

	const makeChain = (rows) => {
		const chain = {
			select: () => chain,
			eq: () => chain,
			not: () => chain,
			is: () => chain,
			gte: () => chain,
			in: () => chain,
			or: () => chain,
			order: () => chain,
			limit: () => chain,
			range: () => chain,
			then: (resolve, reject) => Promise.resolve({ data: rows, error: null }).then(resolve, reject)
		};
		return chain;
	};

	const supabase = {
		rpc: async (fn) => {
			if (fn === 'match_nearby_rides') {
				return {
					data: candidateRows.map((row, index) => ({
						...row,
						distance_miles: index + 0.4
					})),
					error: null
				};
			}
			return { data: [], error: null };
		},
		from: (table) => makeChain(table === 'activity_events' ? candidateRows : [])
	};

	const nearbyRes = await fetchNearbyRides(supabase, pismoVisitor, {
		nowIso: '2026-12-01T00:00:00Z'
	});
	assert.deepEqual(
		nearbyRes.data.map((ride) => ride.id),
		['triathlon-brick']
	);

	const countryOnlyHomepage = await loadHomepageDiscoveryData({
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
		nowIso: '2026-12-01T00:00:00Z'
	});
	assert.deepEqual(
		countryOnlyHomepage.localRides.map((ride) => ride.id),
		['triathlon-brick']
	);
	assert.equal(countryOnlyHomepage.rideSource, 'featured');
});

test('loadHomepageDiscoveryData prefers featured groups with distinct non-retired covers over duplicate logo, favicon, and retired covers', async () => {
	const groupRows = [
		{
			id: 'g-dup',
			slug: 'alpha-dup',
			name: 'Alpha Dup',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url: 'https://alpha.org/logo.png',
			logo_url: 'https://alpha.org/logo.png'
		},
		{
			id: 'g-fav',
			slug: 'beta-favicon',
			name: 'Beta Favicon',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url: 'https://beta.org/favicon.ico',
			logo_url: 'https://beta.org/logo.png'
		},
		{
			id: 'g-retired',
			slug: 'gamma-retired',
			name: 'Gamma Retired',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url:
				'https://vhrvkhrvdtzgpagcmkzd.supabase.co/storage/v1/object/public/group-assets/gamma-cover.jpg',
			logo_url: 'https://gamma.org/logo.png'
		},
		{
			id: 'g-active-1',
			slug: 'delta-active',
			name: 'Delta Active',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url: 'https://cdn.delta.org/trail-ride.jpg',
			logo_url: 'https://cdn.delta.org/logo.png'
		},
		{
			id: 'g-active-2',
			slug: 'epsilon-active',
			name: 'Epsilon Active',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US',
			cover_photo_url: 'https://supabase.3fp.org/storage/v1/object/public/group-assets/eps.jpg',
			logo_url: 'https://supabase.3fp.org/storage/v1/object/public/group-assets/eps-logo.png'
		}
	];

	const supabase = {
		rpc: async () => ({ data: [], error: null }),
		from: (table) =>
			createQueryChain(() => {
				if (table === 'groups') {
					return { data: groupRows, error: null };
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

	assert.deepEqual(
		homepage.featuredGroups.map((g) => g.slug),
		['delta-active', 'epsilon-active', 'gamma-retired']
	);
});

test('matchNearbyRidesInMemory, fetchNearbyRides, and loadHomepageDiscoveryData filter non-cycling sports and collapse duplicate series clones', async () => {
	const visitor = {
		city: 'Long Beach',
		region: 'CA',
		stateRegion: 'CA',
		country: 'US',
		label: 'Long Beach, CA',
		latitude: 33.7604,
		longitude: -118.1483,
		source: 'approximate',
		hasCoordinates: true,
		hasLocalScope: true
	};

	const rides = [
		{
			id: 'vb-1',
			title: 'Beach Volleyball in Long Beach',
			slug: 'vb-1',
			timezone: 'America/Los_Angeles',
			startLocationName: 'Rosie Beach',
			startLocationAddress: 'Long Beach, CA, US',
			startLatitude: 33.76,
			startLongitude: -118.15,
			nextOccurrenceStart: '2026-12-08T18:00:00Z'
		},
		{
			id: 'clone-1',
			title: "LET'S RIDE!",
			slug: 'lets-ride-1',
			timezone: 'America/Los_Angeles',
			startLocationName: 'Long Beach Windsurf Center',
			startLocationAddress: '3850 E Ocean Blvd, Long Beach, CA, US',
			startLatitude: 33.760357,
			startLongitude: -118.14827,
			nextOccurrenceStart: '2026-12-09T03:00:00Z',
			rideDetails: { external_organizer_name: 'Long Beach Bicycling' }
		},
		{
			id: 'clone-2',
			title: "LET'S RIDE!",
			slug: 'lets-ride-2',
			timezone: 'America/Los_Angeles',
			startLocationName: 'Long Beach Windsurf Center',
			startLocationAddress: '3850 E Ocean Blvd, Long Beach, CA, US',
			startLatitude: 33.760357,
			startLongitude: -118.14827,
			nextOccurrenceStart: '2026-12-16T03:00:00Z',
			rideDetails: { external_organizer_name: 'Long Beach Bicycling' }
		}
	];

	const inMemory = matchNearbyRidesInMemory(rides, visitor, { maxMiles: 50, limit: 10 });
	assert.deepEqual(
		inMemory.map((r) => r.id),
		['clone-1']
	);

	const rpcRows = [
		{
			id: 'rpc-kayak',
			title: 'Intro to Kayak Touring Program',
			slug: 'rpc-kayak',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Alamitos Bay',
			start_location_address: 'Long Beach, CA, US',
			start_latitude: 33.755,
			start_longitude: -118.12,
			next_occurrence_start: '2026-12-08T16:00:00Z',
			distance_miles: 1.0
		},
		{
			id: 'rpc-clone-1',
			title: "LET'S RIDE!",
			slug: 'rpc-clone-1',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			start_latitude: 33.760357,
			start_longitude: -118.14827,
			next_occurrence_start: '2026-12-09T03:00:00Z',
			distance_miles: 0.1
		},
		{
			id: 'rpc-clone-2',
			title: "LET'S RIDE!",
			slug: 'rpc-clone-2',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			start_latitude: 33.760357,
			start_longitude: -118.14827,
			next_occurrence_start: '2026-12-16T03:00:00Z',
			distance_miles: 0.1
		}
	];

	const rpcSupabase = {
		rpc: async (fnName) =>
			fnName === 'match_nearby_rides' ? { data: rpcRows, error: null } : { data: [], error: null }
	};

	const rpcRes = await fetchNearbyRides(rpcSupabase, visitor, { maxMiles: 50, limit: 10 });
	assert.deepEqual(
		rpcRes.data.map((r) => r.id),
		['rpc-clone-1']
	);
});

test('fetchNearbyRides skips the full-scan fallback once minResults rides came from the RPC', async () => {
	const row = (id, title, address) => ({
		id,
		title,
		slug: id,
		timezone: 'America/Phoenix',
		start_location_name: title,
		start_location_address: address,
		start_latitude: 33.45,
		start_longitude: -112.07,
		next_occurrence_start: '2027-01-01T15:00:00Z',
		distance_miles: 1
	});
	let scans = 0;
	const supabase = {
		rpc: async () => ({
			data: [
				row('a', 'Morning Spin', '1 A St, Phoenix, AZ, US'),
				row('b', 'Evening Roll', '2 B St, Phoenix, AZ, US'),
				// Dropped by the country filter, which is what allows the fallback.
				{ ...row('c', 'Bali Spin', 'Ubud, Bali, ID'), timezone: 'Asia/Makassar' }
			],
			error: null
		}),
		from: () => {
			scans += 1;
			return createQueryChain(() => ({ data: [], error: null }));
		}
	};
	const location = {
		city: 'Phoenix',
		region: 'AZ',
		stateRegion: 'AZ',
		country: 'US',
		latitude: 33.45,
		longitude: -112.07,
		hasCoordinates: true,
		hasLocalScope: true
	};
	const options = { limit: 100, nowIso: '2026-12-25T00:00:00Z' };

	const enough = await fetchNearbyRides(supabase, location, { ...options, minResults: 2 });
	assert.equal(enough.data.length, 2);
	assert.equal(scans, 0);

	await fetchNearbyRides(supabase, location, options);
	assert.equal(scans, 1);
});
