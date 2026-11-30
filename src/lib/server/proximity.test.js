import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchNearbyGroups, fetchNearbyRides, loadHomepageDiscoveryData } from './proximity.js';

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
		order() {
			return chain;
		},
		limit(count) {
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
