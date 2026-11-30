import assert from 'node:assert/strict';
import test from 'node:test';
import { queryPublishedUpcomingRides } from './rideDirectory.js';

/**
 * @param {number} index
 * @param {Record<string, any>} [overrides]
 */
function makeActivityRow(index, overrides = {}) {
	const dayOffset = index + 1;
	const start = new Date(Date.UTC(2026, 10, 22 + dayOffset, 15, 0, 0));
	const end = new Date(start.getTime() + 2 * 60 * 60 * 1000);
	return {
		id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
		activity_type: 'ride',
		status: 'published',
		title: `Community Ride ${index + 1}`,
		slug: `community-ride-${index + 1}`,
		summary: `Summary for ride ${index + 1}`,
		description: `Description for ride ${index + 1}`,
		timezone: 'America/Phoenix',
		host_user_id: index % 3 === 0 ? null : `user-${index + 1}`,
		host_group_id: index % 3 === 0 ? null : `group-${(index % 2) + 1}`,
		start_location_name: 'Tempe Beach Park',
		start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		start_latitude: 33.43,
		start_longitude: -111.94,
		next_occurrence_start: start.toISOString(),
		next_occurrence_end: end.toISOString(),
		upcoming_occurrences: [
			{
				starts_at: start.toISOString(),
				ends_at: end.toISOString(),
				status: 'scheduled'
			}
		],
		ride_details: [{ pace_notes: '14-16 mph', image_urls: [] }],
		group:
			index % 3 === 0
				? null
				: {
						id: `group-${(index % 2) + 1}`,
						slug: `group-${(index % 2) + 1}`,
						name: `Spokes Club ${(index % 2) + 1}`,
						city: 'Tempe',
						state_region: 'AZ'
					},
		difficulty_links: [
			{
				level: {
					id: index % 2 === 0 ? 1 : 2,
					name: index % 2 === 0 ? 'Casual' : 'Challenging',
					slug: index % 2 === 0 ? 'casual' : 'challenging'
				}
			}
		],
		discipline_links: [{ discipline: { id: 10, name: 'Road', slug: 'road' } }],
		...overrides
	};
}

/**
 * @param {{
 *   activities?: Array<Record<string, any>>;
 *   difficultyLevels?: Array<{ id: number; name: string; slug: string }>;
 *   disciplines?: Array<{ id: number; name: string; slug: string }>;
 *   groups?: Array<Record<string, any>>;
 *   rideDetailsMatches?: Array<Record<string, any>>;
 *   recurringIds?: Set<string>;
 * }} [options]
 */
function createRidesSupabaseMock({
	activities = [],
	difficultyLevels = [
		{ id: 1, name: 'Casual', slug: 'casual' },
		{ id: 2, name: 'Challenging', slug: 'challenging' }
	],
	disciplines = [{ id: 10, name: 'Road', slug: 'road' }],
	groups = [],
	rideDetailsMatches = [],
	recurringIds = new Set()
} = {}) {
	/**
	 * @type {{
	 *   activityRanges: Array<[number, number]>;
	 *   activityCalls: Array<Record<string, any>>;
	 *   recurrenceBatches: number[];
	 *   relatedLimits: Array<[string, number]>;
	 * }}
	 */
	const recorded = {
		activityRanges: [],
		activityCalls: [],
		recurrenceBatches: [],
		relatedLimits: []
	};

	return {
		recorded,
		/** @param {string} table */
		from(table) {
			/**
			 * @type {{
			 *   table: string;
			 *   columns?: string;
			 *   selectOptions?: { count?: string };
			 *   limit?: number;
			 *   eqs: Array<[string, any]>;
			 *   nullChecks: Array<[string, any]>;
			 *   ins: Array<[string, any[]]>;
			 *   ilikes: Array<[string, string]>;
			 *   ors: string[];
			 *   gte: [string, any] | null;
			 *   orders: Array<[string, any]>;
			 *   referencedLimits: Record<string, number>;
			 *   range: [number, number] | null;
			 * }}
			 */
			const state = {
				table,
				selectOptions: undefined,
				eqs: [],
				nullChecks: [],
				ins: [],
				ilikes: [],
				ors: [],
				gte: null,
				orders: [],
				referencedLimits: {},
				range: null
			};

			const builder = {
				select(columns, options) {
					state.columns = columns;
					state.selectOptions = options;
					return this;
				},
				eq(col, val) {
					state.eqs.push([col, val]);
					return this;
				},
				is(col, val) {
					state.nullChecks.push([col, val]);
					return this;
				},
				in(col, vals) {
					state.ins.push([col, vals]);
					return this;
				},
				ilike(col, val) {
					state.ilikes.push([col, val]);
					return this;
				},
				or(expr) {
					state.ors.push(expr);
					return this;
				},
				gte(col, val) {
					state.gte = [col, val];
					return this;
				},
				order(col, opts) {
					state.orders.push([col, opts]);
					return this;
				},
				limit(n, opts) {
					if (opts?.referencedTable) {
						state.referencedLimits[opts.referencedTable] = n;
						return this;
					}
					state.limit = n;
					recorded.relatedLimits.push([table, n]);
					return this;
				},
				range(from, to) {
					state.range = [from, to];
					return this;
				},
				then(resolve, reject) {
					return Promise.resolve()
						.then(() => {
							if (table === 'ride_difficulty_levels') {
								return { data: difficultyLevels, error: null };
							}
							if (table === 'riding_disciplines') {
								return { data: disciplines, error: null };
							}
							if (table === 'groups') {
								return { data: groups, error: null };
							}
							if (table === 'ride_details') {
								return { data: rideDetailsMatches, error: null };
							}
							if (
								table === 'activity_x_ride_difficulty_levels' ||
								table === 'activity_x_riding_disciplines'
							) {
								return { data: [], error: null };
							}
							if (table === 'activity_recurrence_rules') {
								const ids = state.ins.find(([col]) => col === 'activity_event_id')?.[1] ?? [];
								recorded.recurrenceBatches.push(ids.length);
								return {
									data: ids
										.filter((id) => recurringIds.has(id))
										.map((id) => ({ activity_event_id: id })),
									error: null
								};
							}
							if (table === 'activity_events') {
								recorded.activityCalls.push({ ...state });
								let filtered = activities.map((row) => ({ ...row }));

								for (const [col, val] of state.eqs) {
									if (col.includes('.')) continue;
									filtered = filtered.filter((row) => row[col] === val);
								}
								for (const [col, val] of state.nullChecks) {
									if (val === null) filtered = filtered.filter((row) => row[col] === null);
								}
								const occStatusEq = state.eqs.find(
									([col]) => col === 'upcoming_occurrences.status'
								)?.[1];
								const occStartGte =
									state.gte?.[0] === 'upcoming_occurrences.starts_at' ? state.gte[1] : null;
								if (occStatusEq !== undefined || occStartGte !== null) {
									const minEpoch = occStartGte ? Date.parse(occStartGte) : Number.NEGATIVE_INFINITY;
									const occLimit = state.referencedLimits.upcoming_occurrences ?? null;
									filtered = filtered.flatMap((row) => {
										let matching = Array.isArray(row.upcoming_occurrences)
											? [...row.upcoming_occurrences]
											: [];
										if (occStatusEq !== undefined) {
											matching = matching.filter((occ) => occ?.status === occStatusEq);
										}
										if (occStartGte !== null) {
											matching = matching.filter((occ) => Date.parse(occ?.starts_at) >= minEpoch);
										}
										matching.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
										if (typeof occLimit === 'number') {
											matching = matching.slice(0, occLimit);
										}
										return matching.length > 0 ? [{ ...row, upcoming_occurrences: matching }] : [];
									});
								} else if (state.gte) {
									const [col, minVal] = state.gte;
									filtered = filtered.filter((row) => row[col] >= minVal);
								}
								const diffIn = state.ins.find(
									([col]) => col === 'difficulty_filter.difficulty_level_id'
								);
								if (diffIn) {
									const allowed = new Set(diffIn[1]);
									filtered = filtered.filter((row) =>
										(row.difficulty_links ?? []).some((d) => allowed.has(d?.level?.id))
									);
								}
								if (state.ors.length) {
									const expr = state.ors[0];
									const match = /title\.ilike\."%(.+?)%"/.exec(expr);
									const term = (match?.[1] ?? '').toLowerCase();
									filtered = filtered.filter((row) =>
										[
											row.title,
											row.summary,
											row.description,
											row.start_location_name,
											row.start_location_address,
											row.group?.name
										]
											.filter(Boolean)
											.join(' ')
											.toLowerCase()
											.includes(term)
									);
								}

								filtered.sort((a, b) => a.id.localeCompare(b.id));
								const totalCount = filtered.length;
								const [from, to] = state.range ?? [0, filtered.length - 1];
								recorded.activityRanges.push([from, to]);
								const sliced = filtered.slice(from, to + 1);
								return {
									data: sliced,
									count: state.selectOptions?.count === 'exact' ? totalCount : null,
									error: null
								};
							}
							return { data: [], error: null };
						})
						.then(resolve, reject);
				}
			};

			return builder;
		}
	};
}

test('queryPublishedUpcomingRides searches related records through the ride safety ceiling', async () => {
	const supabase = createRidesSupabaseMock({
		groups: [{ id: 'group-1' }],
		rideDetailsMatches: [{ activity_event_id: 'ride-1' }]
	});

	await queryPublishedUpcomingRides(supabase, new URLSearchParams('search=community'), {
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.deepEqual(
		supabase.recorded.relatedLimits.filter(([table]) => ['groups', 'ride_details'].includes(table)),
		[
			['groups', 2000],
			['ride_details', 2000]
		]
	);
});

test('queryPublishedUpcomingRides fetches past 200 rows across chunks and batches recurrence lookups', async () => {
	const totalRows = 325;
	const activities = Array.from({ length: totalRows }, (_, index) => makeActivityRow(index));
	const recurringIds = new Set([activities[0].id, activities[320].id]);
	const supabase = createRidesSupabaseMock({ activities, recurringIds });

	const result = await queryPublishedUpcomingRides(supabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z',
		chunkSize: 120,
		safetyCeiling: 2000,
		recurrenceBatchSize: 100
	});

	assert.equal(result.data.length, 325);
	assert.equal(result.count, 325);
	assert.equal(result.meta.total, 325);
	assert.equal(result.meta.truncated, false);
	assert.deepEqual(supabase.recorded.activityRanges, [
		[0, 119],
		[120, 239],
		[240, 359]
	]);
	assert.deepEqual(supabase.recorded.recurrenceBatches, [100, 100, 100, 25]);
	assert.equal(result.data[0].recurrenceEnabled, true);
	assert.equal(result.data[320].recurrenceEnabled, true);
	// Ride #321 is scheduled well into 2027 past the former 200-row cap
	assert.ok(result.data[320].nextOccurrenceStart > '2027-09-01T00:00:00.000Z');
});

test('queryPublishedUpcomingRides applies search, difficulty, and needs_host before range limits', async () => {
	const activities = Array.from({ length: 260 }, (_, index) => makeActivityRow(index));
	// Place a matching ride at index 252 (past the former 200-row limit, unclaimed, Casual)
	activities[252] = makeActivityRow(252, {
		title: 'Solstice Desert Century 2027',
		host_user_id: null,
		host_group_id: null,
		difficulty_links: [{ level: { id: 1, name: 'Casual', slug: 'casual' } }]
	});

	const supabase = createRidesSupabaseMock({ activities });
	const params = new URLSearchParams('q=Solstice&difficulty=casual&needsHost=1');

	const result = await queryPublishedUpcomingRides(supabase, params, {
		nowIso: '2026-11-21T00:00:00.000Z',
		chunkSize: 100,
		safetyCeiling: 500
	});

	assert.equal(result.data.length, 1);
	assert.equal(result.data[0].title, 'Solstice Desert Century 2027');
	assert.equal(result.meta.total, 1);
	assert.equal(supabase.recorded.activityCalls.length, 1);
	const call = supabase.recorded.activityCalls[0];
	assert.deepEqual(call.nullChecks, [
		['host_user_id', null],
		['host_group_id', null]
	]);
	assert.equal(call.ors.length, 1);
	assert.match(call.ors[0], /title\.ilike\."%Solstice%"/);
});

test('queryPublishedUpcomingRides enforces safety ceiling while reporting exact count metadata', async () => {
	const activities = Array.from({ length: 180 }, (_, index) => makeActivityRow(index));
	const supabase = createRidesSupabaseMock({ activities });

	const result = await queryPublishedUpcomingRides(supabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z',
		chunkSize: 50,
		safetyCeiling: 120
	});

	assert.equal(result.data.length, 120);
	assert.equal(result.count, 180);
	assert.equal(result.meta.total, 180);
	assert.equal(result.meta.returned, 120);
	assert.equal(result.meta.safetyCeiling, 120);
	assert.equal(result.meta.truncated, true);
});

test('queryPublishedUpcomingRides filters to US timezones and non-tour rides by default, sanitizes projections, and honors scope=global', async () => {
	const activities = [
		makeActivityRow(0, {
			id: '00000000-0000-4000-8000-000000000101',
			title: 'Tour de Plantersville',
			slug: 'tour-de-plantersville',
			description: 'Community charity ride in Texas, friendly no drop pace.',
			timezone: 'America/Chicago',
			start_location_name: 'Tour de Plantersville',
			start_location_address: 'Plantersville, TX',
			start_latitude: 0,
			start_longitude: 0,
			ride_details: [{ is_no_drop: false, pace_notes: '15 mph', image_urls: [] }],
			group: null
		}),
		makeActivityRow(1, {
			id: '00000000-0000-4000-8000-000000000102',
			title: 'Meetup Sunrise Spin',
			slug: 'meetup-sunrise-spin',
			description: 'Morning loop',
			timezone: 'Pacific/Honolulu',
			start_location_name: 'Meetup event',
			start_location_address: 'Kapiolani Park, 3840 Paki Ave, Honolulu, HI, US',
			start_latitude: 21.269,
			start_longitude: -157.819,
			group: null
		}),
		makeActivityRow(2, {
			id: '00000000-0000-4000-8000-000000000103',
			title: 'Toronto Lakeshore Peloton',
			slug: 'toronto-lakeshore',
			timezone: 'America/Toronto',
			start_location_name: 'High Park',
			start_location_address: 'Toronto, ON, Canada',
			start_latitude: 43.6465,
			start_longitude: -79.4637,
			group: null
		}),
		makeActivityRow(3, {
			id: '00000000-0000-4000-8000-000000000104',
			title: 'Mallorca Coastal Climb',
			slug: 'mallorca-climb',
			timezone: 'America/New_York',
			start_location_name: 'Mallorca Coastal Climb',
			start_location_address: 'Palma, Mallorca, Spain',
			start_latitude: 39.5696,
			start_longitude: 2.6502,
			group: null
		}),
		makeActivityRow(4, {
			id: '00000000-0000-4000-8000-000000000105',
			title: '7-Day Napa Boutique Cycling Tour',
			slug: 'napa-tour',
			description: 'Includes boutique hotels, luggage transfers, and double occupancy.',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Meetup event',
			start_location_address: 'Napa, CA',
			start_latitude: 38.2975,
			start_longitude: -122.2869,
			group: null
		})
	];

	const supabase = createRidesSupabaseMock({ activities });
	const usResult = await queryPublishedUpcomingRides(supabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.equal(supabase.recorded.activityCalls[0].ors.length, 1);
	assert.match(supabase.recorded.activityCalls[0].ors[0], /timezone\.ilike\.America\/%/);
	assert.match(supabase.recorded.activityCalls[0].ors[0], /timezone\.eq\.Pacific\/Honolulu/);

	assert.deepEqual(
		usResult.data.map((row) => row.slug),
		['tour-de-plantersville', 'meetup-sunrise-spin']
	);
	assert.equal(usResult.count, 2);
	assert.equal(usResult.data[0].startLocationName, 'Plantersville, TX');
	assert.equal(usResult.data[0].startLatitude, null);
	assert.equal(usResult.data[0].startLongitude, null);
	assert.equal(usResult.data[0].isNoDrop, true);
	assert.equal(usResult.data[1].startLocationName, 'Kapiolani Park');

	const globalSupabase = createRidesSupabaseMock({ activities });
	const globalResult = await queryPublishedUpcomingRides(
		globalSupabase,
		new URLSearchParams('scope=global'),
		{ nowIso: '2026-11-21T00:00:00.000Z' }
	);
	assert.equal(globalSupabase.recorded.activityCalls[0].ors.length, 0);
	assert.deepEqual(
		globalResult.data.map((row) => row.slug),
		['tour-de-plantersville', 'meetup-sunrise-spin', 'toronto-lakeshore', 'mallorca-climb']
	);
});

test('queryPublishedUpcomingRides returns recurring rides with stale next_occurrence_start sorted by earliest future occurrence and omits past-only series', async () => {
	const staleClubRide = makeActivityRow(10, {
		id: 'ride-stale-tbag',
		title: 'TIP Ride',
		slug: 'tip-ride-2',
		next_occurrence_start: '2026-03-19T01:30:00.000Z',
		next_occurrence_end: '2026-03-19T03:30:00.000Z',
		upcoming_occurrences: [
			{
				starts_at: '2026-03-19T01:30:00+00:00',
				ends_at: '2026-03-19T03:30:00+00:00',
				status: 'scheduled'
			},
			{
				starts_at: '2026-12-03T01:30:00+00:00',
				ends_at: '2026-12-03T03:30:00+00:00',
				status: 'cancelled'
			},
			{
				starts_at: '2026-12-10T01:30:00+00:00',
				ends_at: '2026-12-10T03:30:00+00:00',
				status: 'scheduled'
			},
			{
				starts_at: '2026-12-03T15:00:00+00:00',
				ends_at: '2026-12-03T17:00:00+00:00',
				status: 'scheduled'
			}
		]
	});
	const laterSingleRide = makeActivityRow(0, {
		id: 'ride-later-single',
		title: 'Weekend Desert Loop',
		slug: 'weekend-desert-loop',
		next_occurrence_start: '2026-12-06T16:00:00.000Z',
		next_occurrence_end: '2026-12-06T19:00:00.000Z',
		upcoming_occurrences: [
			{
				starts_at: '2026-12-06T16:00:00.000Z',
				ends_at: '2026-12-06T19:00:00.000Z',
				status: 'scheduled'
			}
		]
	});
	const expiredSeries = makeActivityRow(1, {
		id: 'ride-expired-series',
		title: 'Finished Spring Series',
		slug: 'finished-spring-series',
		next_occurrence_start: '2026-04-01T01:00:00.000Z',
		next_occurrence_end: '2026-04-01T03:00:00.000Z',
		upcoming_occurrences: [
			{
				starts_at: '2026-04-01T01:00:00.000Z',
				ends_at: '2026-04-01T03:00:00.000Z',
				status: 'scheduled'
			},
			{
				starts_at: '2026-12-05T01:00:00.000Z',
				ends_at: '2026-12-05T03:00:00.000Z',
				status: 'cancelled'
			}
		]
	});

	const supabase = createRidesSupabaseMock({
		activities: [laterSingleRide, staleClubRide, expiredSeries],
		recurringIds: new Set(['ride-stale-tbag', 'ride-expired-series'])
	});

	const result = await queryPublishedUpcomingRides(supabase, new URLSearchParams('limit=1'), {
		nowIso: '2026-11-28T00:00:00.000Z'
	});

	assert.equal(result.count, 2);
	assert.equal(result.data.length, 1);
	assert.equal(result.data[0].slug, 'tip-ride-2');
	assert.equal(result.data[0].nextOccurrenceStart, '2026-12-03T15:00:00+00:00');
	assert.equal(result.data[0].nextOccurrenceEnd, '2026-12-03T17:00:00+00:00');
	assert.equal(result.data[0].recurrenceEnabled, true);
});
