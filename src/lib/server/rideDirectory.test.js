import assert from 'node:assert/strict';
import test from 'node:test';
import {
	DEFAULT_RIDE_IMAGE_URL,
	getCustomRideImage,
	getRideImage,
	hasCustomRideImage
} from '../rides/media.js';
import {
	containsRideWholeWord,
	inferRideCountry,
	matchesRideLocationFilters,
	queryPublishedUpcomingRides,
	queryRideDirectoryPage
} from './rideDirectory.js';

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
 *   occurrences?: Array<Record<string, any>> | null;
 *   difficultyLevels?: Array<{ id: number; name: string; slug: string; sort_order?: number }>;
 *   disciplines?: Array<{ id: number; name: string; slug: string }>;
 *   groups?: Array<Record<string, any>>;
 *   rideDetailsMatches?: Array<Record<string, any>>;
 *   recurringIds?: Set<string>;
 *   nearbyRides?: Array<Record<string, any>>;
 *   nearbyError?: Error | null;
 * }} [options]
 */
function createRidesSupabaseMock({
	activities = [],
	occurrences = null,
	difficultyLevels = [
		{ id: 1, name: 'Casual', slug: 'casual', sort_order: 20 },
		{ id: 2, name: 'Challenging', slug: 'challenging', sort_order: 30 }
	],
	disciplines = [{ id: 10, name: 'Road', slug: 'road' }],
	groups = [],
	rideDetailsMatches = [],
	recurringIds = new Set(),
	nearbyRides = [],
	nearbyError = null
} = {}) {
	/**
	 * @type {{
	 *   activityRanges: Array<[number, number]>;
	 *   activityCalls: Array<Record<string, any>>;
	 *   occurrenceCalls: Array<Record<string, any>>;
	 *   rpcCalls: Array<[string, Record<string, any>]>;
	 *   recurrenceBatches: number[];
	 *   relatedLimits: Array<[string, number]>;
	 * }}
	 */
	const recorded = {
		activityRanges: [],
		activityCalls: [],
		occurrenceCalls: [],
		rpcCalls: [],
		recurrenceBatches: [],
		relatedLimits: []
	};

	return {
		recorded,
		/**
		 * @param {string} fnName
		 * @param {Record<string, any>} args
		 */
		rpc(fnName, args = {}) {
			recorded.rpcCalls.push([fnName, args]);
			if (fnName === 'match_nearby_rides') {
				if (nearbyError) return Promise.resolve({ data: null, error: nearbyError });
				return Promise.resolve({ data: nearbyRides, error: null });
			}
			return Promise.resolve({ data: [], error: null });
		},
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
			 *   lte: [string, any] | null;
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
				lte: null,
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
				lte(col, val) {
					state.lte = [col, val];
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
								const idEq = state.eqs.find(([col]) => col === 'id')?.[1];
								if (idEq !== undefined) {
									return {
										data: groups.filter((g) => String(g.id) === String(idEq)),
										error: null
									};
								}
								return { data: groups, error: null };
							}
							if (table === 'ride_details') {
								const idIn = state.ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (idIn) {
									const allowed = new Set(idIn);
									const hydrated = activities
										.filter((row) => allowed.has(row.id))
										.flatMap((row) => {
											const details = Array.isArray(row.ride_details)
												? row.ride_details[0]
												: row.ride_details;
											return details ? [{ activity_event_id: row.id, ...details }] : [];
										});
									return { data: hydrated, error: null };
								}
								return { data: rideDetailsMatches, error: null };
							}
							if (table === 'activity_x_ride_difficulty_levels') {
								const idIn = state.ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (idIn) {
									const allowed = new Set(idIn);
									const hydrated = activities
										.filter((row) => allowed.has(row.id))
										.flatMap((row) =>
											(row.difficulty_links ?? []).map((entry) => ({
												activity_event_id: row.id,
												level: entry.level
											}))
										);
									return { data: hydrated, error: null };
								}
								return { data: [], error: null };
							}
							if (table === 'activity_x_riding_disciplines') {
								const idIn = state.ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (idIn) {
									const allowed = new Set(idIn);
									const hydrated = activities
										.filter((row) => allowed.has(row.id))
										.flatMap((row) =>
											(row.discipline_links ?? []).map((entry) => ({
												activity_event_id: row.id,
												discipline: entry.discipline
											}))
										);
									return { data: hydrated, error: null };
								}
								return { data: [], error: null };
							}
							if (table === 'activity_occurrences') {
								recorded.occurrenceCalls.push({ ...state });
								const sourceOccurrences =
									occurrences ??
									activities.flatMap((row) =>
										(row.upcoming_occurrences ?? []).map((occ, idx) => ({
											id: occ.id ?? `${row.id}-occ-${idx + 1}`,
											activity_event_id: row.id,
											starts_at: occ.starts_at,
											ends_at: occ.ends_at ?? null,
											status: occ.status ?? 'scheduled',
											title_override: occ.title_override ?? null
										}))
									);
								let rows = [...sourceOccurrences];
								const idIn = state.ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (idIn) {
									const allowed = new Set(idIn);
									rows = rows.filter((occ) => allowed.has(occ.activity_event_id));
								}
								const statusEq = state.eqs.find(([col]) => col === 'status')?.[1];
								if (statusEq !== undefined) {
									rows = rows.filter((occ) => occ.status === statusEq);
								}
								if (state.gte?.[0] === 'starts_at') {
									const minMs = Date.parse(state.gte[1]);
									rows = rows.filter((occ) => Date.parse(occ.starts_at) >= minMs);
								}
								if (state.lte?.[0] === 'starts_at') {
									const maxMs = Date.parse(state.lte[1]);
									rows = rows.filter((occ) => Date.parse(occ.starts_at) <= maxMs);
								}
								rows.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
								return { data: rows, error: null };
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
								const idIn = state.ins.find(([col]) => col === 'id')?.[1];
								if (idIn && !state.range) {
									const allowed = new Set(idIn);
									return {
										data: activities
											.filter((row) => allowed.has(row.id))
											.map((row) => ({ id: row.id, summary: row.summary ?? null })),
										error: null
									};
								}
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

const CANONICAL_DIFFICULTY_ROWS = [
	{ id: 1, name: 'Beginner', slug: 'beginner', sort_order: 10 },
	{ id: 2, name: 'Casual', slug: 'casual', sort_order: 20 },
	{ id: 3, name: 'Challenging', slug: 'challenging', sort_order: 30 },
	{ id: 4, name: 'Expert', slug: 'expert', sort_order: 40 },
	{ id: 5, name: 'Uncategorized', slug: 'uncategorized', sort_order: 50 }
];

test('queryRideDirectoryPage paginates 964 rides to 24 summary cards, omits description and coordinates in list view, and keeps payload well under 180 KB', async () => {
	const longDescription =
		`Full markdown ride route notes, cue sheet, and regrouping stops. `.repeat(35);
	const activities = Array.from({ length: 964 }, (_, index) =>
		makeActivityRow(index, {
			description: `${longDescription} Ride #${index + 1}`,
			ride_details: [
				{
					pace_notes: '15-17 mph',
					participant_visibility: index === 3 ? 'private' : 'public',
					estimated_distance_miles: 28,
					estimated_duration_minutes: 105,
					elevation_gain_feet: 950,
					image_urls: index === 5 ? ['https://cdn.example.org/rides/sunrise-peloton.jpg'] : []
				}
			]
		})
	);

	const supabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const pageData = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.equal(pageData.rides.length, 24);
	assert.equal(pageData.totalRides, 964);
	assert.equal(pageData.calendarEvents.length, 0);
	assert.equal(pageData.mapPoints.length, 0);
	assert.deepEqual(pageData.difficultyOptions, [
		'Beginner',
		'Casual',
		'Challenging',
		'Expert',
		'Uncategorized'
	]);
	assert.equal(pageData.featuredRide?.id, activities[5].id);

	// Base scan in list view without country filter omits description and coordinates
	const firstColumns = supabase.recorded.activityCalls[0]?.columns ?? '';
	assert.equal(firstColumns.includes('description'), false);
	assert.equal(firstColumns.includes('start_latitude'), false);
	assert.equal(firstColumns.includes('start_longitude'), false);

	for (const ride of pageData.rides) {
		assert.equal('description' in ride, false);
		assert.equal('startLatitude' in ride, false);
		assert.equal('startLongitude' in ride, false);
		assert.equal('pace_notes' in (ride.rideDetails ?? {}), false);
	}

	const serializedBytes = Buffer.byteLength(JSON.stringify(pageData), 'utf8');
	assert.equal(JSON.stringify(pageData).includes('Full markdown ride route notes'), false);
	assert.ok(
		serializedBytes < 45_000,
		`expected serialized page data well below 180 KB HTML budget, got ${serializedBytes} bytes`
	);
});

test('queryRideDirectoryPage returns all canonical difficulty chips even when filtered to Casual', async () => {
	const activities = [
		makeActivityRow(0, {
			id: 'ride-casual-1',
			title: 'Sunday Coffee Spin',
			difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[1] }]
		}),
		makeActivityRow(1, {
			id: 'ride-casual-2',
			title: 'Canal Path Cruise',
			difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[1] }]
		}),
		makeActivityRow(2, {
			id: 'ride-expert-1',
			title: 'South Mountain Hammerfest',
			difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[3] }]
		}),
		makeActivityRow(3, {
			id: 'ride-uncat-1',
			title: 'Neighborhood Mystery Roll',
			difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[4] }]
		})
	];

	const supabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const casualPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?difficulty=Casual'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.equal(casualPage.totalRides, 2);
	assert.equal(casualPage.rides.length, 2);
	assert.deepEqual(casualPage.difficultyOptions, [
		'Beginner',
		'Casual',
		'Challenging',
		'Expert',
		'Uncategorized'
	]);
});

test('queryRideDirectoryPage scopes calendar view to the selected month and gates mapPoints on view=map', async () => {
	const decRide = makeActivityRow(0, {
		id: 'ride-dec',
		title: 'December Solstice Roll',
		slug: 'december-solstice-roll',
		timezone: 'America/Phoenix',
		start_latitude: 33.4255,
		start_longitude: -111.94,
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[4] }],
		upcoming_occurrences: [
			{
				id: 'occ-dec-1',
				starts_at: '2026-12-12T16:00:00.000Z',
				ends_at: '2026-12-12T18:00:00.000Z',
				status: 'scheduled'
			},
			{
				id: 'occ-jan-1',
				starts_at: '2027-01-09T16:00:00.000Z',
				ends_at: '2027-01-09T18:00:00.000Z',
				status: 'scheduled'
			}
		]
	});
	const janOnlyRide = makeActivityRow(1, {
		id: 'ride-jan',
		title: 'New Year Gravel Opener',
		slug: 'new-year-gravel-opener',
		timezone: 'America/Phoenix',
		start_latitude: 33.5,
		start_longitude: -112.0,
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[2] }],
		upcoming_occurrences: [
			{
				id: 'occ-jan-only',
				starts_at: '2027-01-16T16:00:00.000Z',
				ends_at: '2027-01-16T19:00:00.000Z',
				status: 'scheduled'
			}
		]
	});
	const draftRide = makeActivityRow(2, {
		id: 'ride-draft-dec',
		status: 'draft',
		title: 'Unpublished Draft Ride',
		slug: 'unpublished-draft-ride',
		timezone: 'America/Phoenix',
		upcoming_occurrences: [
			{
				id: 'occ-draft-dec',
				starts_at: '2026-12-15T16:00:00.000Z',
				ends_at: '2026-12-15T18:00:00.000Z',
				status: 'scheduled'
			}
		]
	});

	const supabase = createRidesSupabaseMock({
		activities: [decRide, janOnlyRide, draftRide],
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const decCalendar = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=calendar&month=2026-12'),
		nowIso: '2026-11-25T00:00:00.000Z'
	});
	assert.equal(decCalendar.rides.length, 0);
	assert.equal(decCalendar.mapPoints.length, 0);
	assert.equal(decCalendar.totalRides, 2);
	assert.equal(decCalendar.activeMonth, '2026-12');
	assert.deepEqual(
		decCalendar.calendarEvents.map((e) => e.occurrenceId),
		['occ-dec-1']
	);
	assert.equal('description' in decCalendar.calendarEvents[0], false);

	const janCalendar = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=calendar&month=2027-01'),
		nowIso: '2026-11-25T00:00:00.000Z'
	});
	assert.deepEqual(
		janCalendar.calendarEvents.map((e) => e.occurrenceId),
		['occ-jan-1', 'occ-jan-only']
	);

	const mapView = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=map'),
		nowIso: '2026-11-25T00:00:00.000Z'
	});
	assert.equal(mapView.rides.length, 0);
	assert.equal(mapView.calendarEvents.length, 0);
	assert.equal(mapView.mapPoints.length, 2);
	const uncatPoint = mapView.mapPoints.find((p) => p.id === 'ride-dec');
	const challengingPoint = mapView.mapPoints.find((p) => p.id === 'ride-jan');
	assert.equal(uncatPoint?.badge, '');
	assert.equal(challengingPoint?.badge, 'Challenging');
	assert.equal('description' in (challengingPoint ?? {}), false);
});

test('featuredRide and media helpers ignore fallback default-ride.webp and scope to filtered custom-photo rides', async () => {
	assert.equal(hasCustomRideImage({ imageUrls: [DEFAULT_RIDE_IMAGE_URL] }), false);
	assert.equal(getCustomRideImage({ imageUrls: [DEFAULT_RIDE_IMAGE_URL] }), '');
	assert.equal(getRideImage({ imageUrls: [] }), DEFAULT_RIDE_IMAGE_URL);
	assert.equal(
		getCustomRideImage({
			imageUrls: [DEFAULT_RIDE_IMAGE_URL, 'https://cdn.example.org/custom-hero.jpg']
		}),
		'https://cdn.example.org/custom-hero.jpg'
	);

	const fallbackRide = makeActivityRow(0, {
		id: 'ride-fallback',
		title: 'Fallback Only Ride',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[1] }],
		ride_details: [{ image_urls: [DEFAULT_RIDE_IMAGE_URL] }]
	});
	const challengingPhotoRide = makeActivityRow(1, {
		id: 'ride-challenging-photo',
		title: 'Canyon Dawn Climb',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[2] }],
		ride_details: [{ image_urls: ['https://cdn.example.org/canyon-dawn.jpg'] }]
	});
	const casualPhotoRide = makeActivityRow(2, {
		id: 'ride-casual-photo',
		title: 'Bakery Patio Spin',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[1] }],
		ride_details: [{ image_urls: [DEFAULT_RIDE_IMAGE_URL, 'https://cdn.example.org/bakery.jpg'] }]
	});

	const supabase = createRidesSupabaseMock({
		activities: [fallbackRide, challengingPhotoRide, casualPhotoRide],
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const allPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(allPage.featuredRide?.id, 'ride-challenging-photo');

	const casualPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?difficulty=Casual'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(casualPage.featuredRide?.id, 'ride-casual-photo');
	assert.deepEqual(casualPage.featuredRide?.imageUrls, ['https://cdn.example.org/bakery.jpg']);

	const fallbackOnlyPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=Fallback+Only'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(fallbackOnlyPage.totalRides, 1);
	assert.equal(fallbackOnlyPage.featuredRide, null);
});

test('queryRideDirectoryPage filters by host_group_id, location boundaries, and visitor proximity with nationwide fallback', async () => {
	assert.equal(containsRideWholeWord('Charleston, West Virginia', 'Virginia'), false);
	assert.equal(containsRideWholeWord('Richmond, Virginia', 'Virginia'), true);
	assert.equal(inferRideCountry({ start_location_address: 'Venice Beach, Los Angeles, CA' }), 'US');
	assert.equal(
		inferRideCountry({ start_location_address: '100 Queen St W, Toronto, ON, CA' }),
		'CA'
	);
	assert.equal(
		matchesRideLocationFilters(
			{ start_location_address: 'Charleston, West Virginia, US' },
			{ country: 'US', state_region: 'VA' }
		),
		false
	);

	const azClubRide = makeActivityRow(0, {
		id: 'ride-az-club',
		title: 'Tempe Tuesday Nighter',
		host_group_id: 'club-tbag',
		start_location_name: 'Tempe Beach Park',
		start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		group: {
			id: 'club-tbag',
			slug: 'tempe-bicycle-action-group',
			name: 'Tempe Bicycle Action Group',
			city: 'Tempe',
			state_region: 'AZ',
			country: 'US'
		}
	});
	const vaRide = makeActivityRow(1, {
		id: 'ride-va',
		title: 'Richmond Riverfront Spin',
		host_group_id: null,
		start_location_name: 'Brown Island',
		start_location_address: 'Richmond, VA 23219',
		group: null
	});
	const wvRide = makeActivityRow(2, {
		id: 'ride-wv',
		title: 'Appalachian Ridge Loop',
		host_group_id: null,
		start_location_name: 'Capitol Market',
		start_location_address: 'Charleston, West Virginia 25301',
		group: null
	});

	const visitorLocation = {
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

	const supabaseWithNearby = createRidesSupabaseMock({
		activities: [vaRide, wvRide, azClubRide],
		groups: [
			{
				id: 'club-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				city: 'Tempe',
				state_region: 'AZ',
				country: 'US'
			}
		],
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		nearbyRides: [{ id: 'ride-az-club', distance_miles: 1.4, match_score: 120 }]
	});

	// Visitor proximity scopes to nearby ride and flags cache-control: private, no-store
	const nearbyPage = await queryRideDirectoryPage(supabaseWithNearby, {
		url: new URL('https://3fp.org/ride'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(nearbyPage.proximityActive, true);
	assert.equal(nearbyPage.proximityFallback, false);
	assert.equal(nearbyPage.shouldSetPrivateNoStore, true);
	assert.equal(nearbyPage.totalRides, 1);
	assert.equal(nearbyPage.rides[0].id, 'ride-az-club');
	assert.equal(nearbyPage.rides[0].distanceMiles, 1.4);

	// Nationwide fallback when visitor has 0 nearby rides
	const supabaseNoLocal = createRidesSupabaseMock({
		activities: [vaRide, wvRide, azClubRide],
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		nearbyRides: []
	});
	const fallbackPage = await queryRideDirectoryPage(supabaseNoLocal, {
		url: new URL('https://3fp.org/ride'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(fallbackPage.proximityActive, false);
	assert.equal(fallbackPage.proximityFallback, true);
	assert.equal(fallbackPage.shouldSetPrivateNoStore, true);
	assert.equal(fallbackPage.totalRides, 3);

	// State filter VA matches Richmond, VA and excludes Charleston, West Virginia
	const vaPage = await queryRideDirectoryPage(supabaseWithNearby, {
		url: new URL('https://3fp.org/ride?country=US&state_region=VA'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(vaPage.proximityActive, false);
	assert.equal(vaPage.shouldSetPrivateNoStore, false);
	assert.deepEqual(
		vaPage.rides.map((r) => r.id),
		['ride-va']
	);

	// Club filter loads activeHostGroup metadata
	const clubPage = await queryRideDirectoryPage(supabaseWithNearby, {
		url: new URL('https://3fp.org/ride?host_group_id=club-tbag'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(clubPage.activeHostGroup?.name, 'Tempe Bicycle Action Group');
	assert.deepEqual(
		clubPage.rides.map((r) => r.id),
		['ride-az-club']
	);
});
