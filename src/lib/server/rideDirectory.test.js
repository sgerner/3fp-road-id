import assert from 'node:assert/strict';
import test from 'node:test';
import {
	DEFAULT_RIDE_IMAGE_URL,
	getCustomRideImage,
	getRideImage,
	hasCustomRideImage
} from '../rides/media.js';
import { inferRideCountry } from './proximity.js';
import {
	MAX_RIDE_SEARCH_TOKENS,
	buildActivityTextSearchFilter,
	buildMaterializedViewSearchFilter,
	combinePostgrestScopeAndSearchFilter,
	queryPublishedUpcomingRides,
	queryRideDirectoryPage,
	tokenizeRideSearchQuery
} from './rideDirectory.js';
import { containsRideWholeWord, matchesRideLocationFilters } from './rideDirectoryPage.js';
import { loadRideWidgetFrameData } from './rideWidgetServer.js';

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
 *   omitExactCount?: boolean;
 *   nearbyRides?: Array<Record<string, any>>;
 *   nearbyError?: Error | null;
 *   occurrenceErrorOnCall?: number | null;
 *   occurrenceError?: Error | null;
 *   postgrestMaxRows?: number;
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
	omitExactCount = false,
	nearbyRides = [],
	nearbyError = null,
	occurrenceErrorOnCall = null,
	occurrenceError = null,
	postgrestMaxRows = 1000
} = {}) {
	/**
	 * @type {{
	 *   activityRanges: Array<[number, number]>;
	 *   activityCalls: Array<Record<string, any>>;
	 *   occurrenceCalls: Array<Record<string, any>>;
	 *   occurrenceRanges: Array<[number, number] | null>;
	 *   rpcCalls: Array<[string, Record<string, any>]>;
	 *   recurrenceBatches: number[];
	 *   relatedLimits: Array<[string, number]>;
	 * }}
	 */
	const recorded = {
		activityRanges: [],
		activityCalls: [],
		occurrenceCalls: [],
		occurrenceRanges: [],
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
				const limitCap =
					typeof args.p_limit === 'number' && args.p_limit > 0
						? Math.min(args.p_limit, postgrestMaxRows)
						: postgrestMaxRows;
				return Promise.resolve({ data: nearbyRides.slice(0, limitCap), error: null });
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
								recorded.occurrenceRanges.push(state.range ? [...state.range] : null);
								const callNumber = recorded.occurrenceCalls.length;
								if (
									occurrenceError &&
									(occurrenceErrorOnCall === null || callNumber === occurrenceErrorOnCall)
								) {
									return { data: null, error: occurrenceError };
								}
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
								rows.sort(
									(a, b) =>
										Date.parse(a.starts_at) - Date.parse(b.starts_at) ||
										String(a.id ?? '').localeCompare(String(b.id ?? ''))
								);
								if (state.range) {
									const [from, to] = state.range;
									const cappedTo = Math.min(to, from + postgrestMaxRows - 1);
									return { data: rows.slice(from, cappedTo + 1), error: null };
								}
								return { data: rows.slice(0, postgrestMaxRows), error: null };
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

								const idIn = state.ins.find(([col]) => col === 'id')?.[1];
								if (idIn) {
									const allowed = new Set(idIn);
									filtered = filtered.filter((row) => allowed.has(row.id));
								}
								const groupIdIn = state.ins.find(([col]) => col === 'host_group_id')?.[1];
								if (groupIdIn) {
									const allowed = new Set(groupIdIn);
									filtered = filtered.filter((row) => allowed.has(row.host_group_id));
								}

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
									const tzEqValues = Array.from(
										expr.matchAll(/timezone\.eq\.([^,)]+)/g),
										(m) => m[1]
									);
									const tzIlikePrefixes = Array.from(
										expr.matchAll(/timezone\.ilike\.([^,)]+)/g),
										(m) => m[1].replace(/%$/, '').toLowerCase()
									);
									if (tzEqValues.length || tzIlikePrefixes.length) {
										filtered = filtered.filter((row) => {
											const tz = String(row.timezone ?? '');
											return (
												tzEqValues.includes(tz) ||
												tzIlikePrefixes.some((prefix) => tz.toLowerCase().startsWith(prefix))
											);
										});
									}
									const match = /title\.ilike\."%(.+?)%"/.exec(expr);
									if (match) {
										const term = match[1].toLowerCase();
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
								}

								const topLevelOrders = state.orders.filter(([col, opts]) => !opts?.referencedTable);
								if (topLevelOrders.length) {
									filtered.sort((a, b) => {
										for (const [col, opts] of topLevelOrders) {
											const ascending = opts?.ascending !== false;
											const nullsFirst = Boolean(opts?.nullsFirst);
											const leftVal = a[col] ?? null;
											const rightVal = b[col] ?? null;
											if (leftVal === rightVal) continue;
											if (leftVal === null) return nullsFirst ? -1 : 1;
											if (rightVal === null) return nullsFirst ? 1 : -1;
											let cmp = 0;
											if (col === 'next_occurrence_start') {
												cmp = Date.parse(String(leftVal)) - Date.parse(String(rightVal));
											} else {
												cmp = String(leftVal).localeCompare(String(rightVal));
											}
											if (cmp !== 0) return ascending ? cmp : -cmp;
										}
										return 0;
									});
								} else {
									filtered.sort((a, b) => a.id.localeCompare(b.id));
								}

								const totalCount = filtered.length;
								if (state.range) {
									const [from, to] = state.range;
									recorded.activityRanges.push([from, to]);
									const sliced = filtered.slice(from, to + 1);
									return {
										data: sliced,
										count:
											!omitExactCount && state.selectOptions?.count === 'exact' ? totalCount : null,
										error: null
									};
								}
								const limitCap =
									typeof state.limit === 'number'
										? Math.min(state.limit, postgrestMaxRows)
										: postgrestMaxRows;
								return {
									data: filtered.slice(0, limitCap),
									count:
										!omitExactCount && state.selectOptions?.count === 'exact' ? totalCount : null,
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
	assert.ok(result.data[320].nextOccurrenceStart > '2027-09-01T00:00:00.000Z');
});

test('queryPublishedUpcomingRides applies search, difficulty, and needs_host before range limits', async () => {
	const activities = Array.from({ length: 260 }, (_, index) => makeActivityRow(index));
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

test('queryPublishedUpcomingRides includes Pacific/Guam, Pacific/Pago_Pago, and Pacific/Saipan US territory rides while excluding non-US Pacific zones', async () => {
	const activities = [
		makeActivityRow(0, {
			id: '00000000-0000-4000-8000-000000000201',
			title: 'Guam Southern Loop',
			slug: 'guam-southern-loop',
			timezone: 'Pacific/Guam',
			start_location_name: 'Meetup event',
			start_location_address: 'Chamorro Village, Marine Corps Dr, Hagåtña, GU 96910',
			start_latitude: 13.4757,
			start_longitude: 144.7489,
			group: null
		}),
		makeActivityRow(1, {
			id: '00000000-0000-4000-8000-000000000202',
			title: 'Tutuila Harbor Spin',
			slug: 'tutuila-harbor-spin',
			timezone: 'Pacific/Pago_Pago',
			start_location_name: 'Meetup event',
			start_location_address: 'Utulei Beach Park, Pago Pago, AS 96799',
			start_latitude: -14.2756,
			start_longitude: -170.702,
			group: null
		}),
		makeActivityRow(2, {
			id: '00000000-0000-4000-8000-000000000203',
			title: 'Saipan Coastal Roll',
			slug: 'saipan-coastal-roll',
			timezone: 'Pacific/Saipan',
			start_location_name: 'Meetup event',
			start_location_address: 'Micro Beach, Garapan, Saipan, MP 96950',
			start_latitude: 15.185,
			start_longitude: 145.7467,
			group: null
		}),
		makeActivityRow(3, {
			id: '00000000-0000-4000-8000-000000000204',
			title: 'Auckland Waterfront Peloton',
			slug: 'auckland-waterfront',
			timezone: 'Pacific/Auckland',
			start_location_name: 'Viaduct Harbour',
			start_location_address: 'Auckland, New Zealand',
			start_latitude: -36.8426,
			start_longitude: 174.7633,
			group: null
		}),
		makeActivityRow(4, {
			id: '00000000-0000-4000-8000-000000000205',
			title: 'Apia Coastal Ride',
			slug: 'apia-coastal-ride',
			timezone: 'Pacific/Apia',
			start_location_name: 'Apia Park',
			start_location_address: 'Apia, Samoa',
			start_latitude: -13.8333,
			start_longitude: -171.7667,
			group: null
		})
	];

	const supabase = createRidesSupabaseMock({ activities });
	const result = await queryPublishedUpcomingRides(supabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.match(supabase.recorded.activityCalls[0].ors[0], /timezone\.eq\.Pacific\/Guam/);
	assert.match(supabase.recorded.activityCalls[0].ors[0], /timezone\.eq\.Pacific\/Pago_Pago/);
	assert.match(supabase.recorded.activityCalls[0].ors[0], /timezone\.eq\.Pacific\/Saipan/);
	assert.deepEqual(
		result.data.map((row) => row.slug),
		['guam-southern-loop', 'tutuila-harbor-spin', 'saipan-coastal-roll']
	);
	assert.equal(result.data[0].startLocationName, 'Chamorro Village');
	assert.equal(result.data[1].startLocationName, 'Utulei Beach Park');
	assert.equal(result.data[2].startLocationName, 'Micro Beach');
	assert.equal(result.meta.truncated, false);
});

test('queryPublishedUpcomingRides bounds filtered source scans and marks filtered final-window overflow as truncated', async () => {
	const heavyRejectedActivities = [
		makeActivityRow(0, { title: 'Eligible Phoenix Ride 1', slug: 'eligible-phx-1' }),
		makeActivityRow(1, { title: 'Eligible Phoenix Ride 2', slug: 'eligible-phx-2' }),
		...Array.from({ length: 20 }, (_, idx) =>
			makeActivityRow(idx + 2, {
				title: `Toronto Peloton ${idx + 1}`,
				slug: `toronto-peloton-${idx + 1}`,
				timezone: 'America/Toronto',
				start_location_address: 'Toronto, ON, Canada',
				start_latitude: 43.65,
				start_longitude: -79.38,
				group: null
			})
		)
	];
	const boundedSupabase = createRidesSupabaseMock({
		activities: heavyRejectedActivities,
		omitExactCount: true
	});
	const boundedResult = await queryPublishedUpcomingRides(boundedSupabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z',
		chunkSize: 4,
		safetyCeiling: 5
	});

	assert.deepEqual(boundedSupabase.recorded.activityRanges, [
		[0, 3],
		[4, 7],
		[8, 9]
	]);
	assert.equal(boundedResult.data.length, 2);
	assert.equal(boundedResult.meta.returned, 2);
	assert.equal(boundedResult.meta.truncated, true);

	const overflowActivities = [
		makeActivityRow(0, {
			title: 'Toronto Rejected 1',
			slug: 'toronto-rejected-1',
			timezone: 'America/Toronto',
			start_location_address: 'Toronto, ON, Canada',
			start_latitude: 43.65,
			start_longitude: -79.38,
			group: null
		}),
		makeActivityRow(1, {
			title: 'Toronto Rejected 2',
			slug: 'toronto-rejected-2',
			timezone: 'America/Toronto',
			start_location_address: 'Toronto, ON, Canada',
			start_latitude: 43.65,
			start_longitude: -79.38,
			group: null
		}),
		...Array.from({ length: 6 }, (_, idx) =>
			makeActivityRow(idx + 2, {
				title: `Tempe Eligible ${idx + 1}`,
				slug: `tempe-eligible-${idx + 1}`
			})
		)
	];

	const overflowSupabase = createRidesSupabaseMock({ activities: overflowActivities });
	const overflowResult = await queryPublishedUpcomingRides(
		overflowSupabase,
		new URLSearchParams(),
		{
			nowIso: '2026-11-21T00:00:00.000Z',
			chunkSize: 4,
			safetyCeiling: 5
		}
	);

	assert.deepEqual(overflowSupabase.recorded.activityRanges, [
		[0, 3],
		[4, 7]
	]);
	assert.equal(overflowResult.data.length, 5);
	assert.equal(overflowResult.meta.returned, 5);
	assert.equal(overflowResult.meta.safetyCeiling, 5);
	assert.equal(overflowResult.count, 6);
	assert.equal(overflowResult.meta.total, 6);
	assert.equal(overflowResult.meta.truncated, true);

	const shortFinalBatchActivities = [
		makeActivityRow(0, {
			title: 'Toronto Rejected Solo',
			slug: 'toronto-rejected-solo',
			timezone: 'America/Toronto',
			start_location_address: 'Toronto, ON, Canada',
			start_latitude: 43.65,
			start_longitude: -79.38,
			group: null
		}),
		...Array.from({ length: 6 }, (_, idx) =>
			makeActivityRow(idx + 1, {
				title: `Mesa Eligible ${idx + 1}`,
				slug: `mesa-eligible-${idx + 1}`
			})
		)
	];
	const noCountOverflowSupabase = createRidesSupabaseMock({
		activities: shortFinalBatchActivities,
		omitExactCount: true
	});
	const noCountOverflowResult = await queryPublishedUpcomingRides(
		noCountOverflowSupabase,
		new URLSearchParams(),
		{
			nowIso: '2026-11-21T00:00:00.000Z',
			chunkSize: 4,
			safetyCeiling: 5
		}
	);
	assert.deepEqual(noCountOverflowSupabase.recorded.activityRanges, [
		[0, 3],
		[4, 7]
	]);
	assert.equal(noCountOverflowResult.data.length, 5);
	assert.equal(noCountOverflowResult.count, 6);
	assert.equal(noCountOverflowResult.meta.total, 6);
	assert.equal(noCountOverflowResult.meta.truncated, true);
});

const CANONICAL_DIFFICULTY_ROWS = [
	{ id: 1, name: 'Beginner', slug: 'beginner', sort_order: 10 },
	{ id: 2, name: 'Casual', slug: 'casual', sort_order: 20 },
	{ id: 3, name: 'Challenging', slug: 'challenging', sort_order: 30 },
	{ id: 4, name: 'Expert', slug: 'expert', sort_order: 40 },
	{ id: 5, name: 'Uncategorized', slug: 'uncategorized', sort_order: 50 }
];

test('queryRideDirectoryPage paginates 964 rides to 24 summary cards, omits description and coordinates from serialized list payload, and keeps payload well under 180 KB', async () => {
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
	assert.deepEqual(pageData.difficultyOptions, ['Beginner', 'Casual']);
	assert.equal(pageData.featuredRide?.id, activities[5].id);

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

test('queryRideDirectoryPage preserves #194 sanitized read projection, tour filtering, US scope, and (0, 0) map coordinate sanitization', async () => {
	const activities = [
		makeActivityRow(0, {
			id: '00000000-0000-4000-8000-000000000301',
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
			id: '00000000-0000-4000-8000-000000000302',
			source_event_id: 'meetup:12345',
			title: 'Meetup Sunrise Spin',
			slug: 'meetup-sunrise-spin',
			description: 'Morning loop',
			timezone: 'Pacific/Honolulu',
			start_location_name: 'Meetup event',
			start_location_address: 'Kapiolani Park, 3840 Paki Ave, Honolulu, HI, US',
			start_latitude: 21.269,
			start_longitude: -157.819,
			ride_details: [
				{
					image_urls: ['https://cdn.example.org/kapiolani.jpg'],
					external_event_url: 'https://www.meetup.com/aloha-cycling/events/12345/',
					external_organizer_name: 'Aloha Cycling Club'
				}
			],
			group: null
		}),
		makeActivityRow(2, {
			id: '00000000-0000-4000-8000-000000000303',
			title: 'Toronto Lakeshore Peloton',
			slug: 'toronto-lakeshore',
			timezone: 'America/Toronto',
			start_location_name: 'High Park',
			start_location_address: 'Toronto, ON, Canada',
			start_latitude: 43.6465,
			start_longitude: -79.4637,
			difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[3] }],
			group: null
		}),
		makeActivityRow(3, {
			id: '00000000-0000-4000-8000-000000000304',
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

	const supabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const listPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		listPage.rides.map((r) => r.slug),
		['tour-de-plantersville', 'meetup-sunrise-spin', 'toronto-lakeshore']
	);
	assert.equal(listPage.difficultyOptions.includes('Expert'), true);
	assert.equal(listPage.rides[0].startLocationName, 'Plantersville, TX');
	assert.equal(listPage.rides[0].isNoDrop, true);
	assert.equal(listPage.rides[1].startLocationName, 'Kapiolani Park');
	assert.equal(
		listPage.rides[1].externalEventUrl,
		'https://www.meetup.com/aloha-cycling/events/12345/'
	);
	assert.equal(listPage.rides[1].externalOrganizerName, 'Aloha Cycling Club');
	assert.equal(listPage.featuredRide?.startLocationName, 'Kapiolani Park');

	// Map view omits (0, 0) Null Island coordinates while keeping valid US and international pins
	const mapPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=map'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		mapPage.mapPoints.map((p) => p.slug),
		['meetup-sunrise-spin', 'toronto-lakeshore']
	);
	assert.equal(mapPage.mapPoints[0].startLocationName, 'Kapiolani Park');
	assert.equal(mapPage.mapPoints[0].locationLabel, 'Kapiolani Park · Honolulu, HI');
	assert.equal(mapPage.mapPoints[0].groupName, 'Aloha Cycling Club');

	// Explicit ?country=US restricts results and difficulty chips to US timezone/country rides
	const usPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?country=US'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		usPage.rides.map((r) => r.slug),
		['tour-de-plantersville', 'meetup-sunrise-spin']
	);
	assert.equal(usPage.difficultyOptions.includes('Expert'), false);

	// Keyword search under Any Country matches international rides
	const intlSearchPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=Toronto'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		intlSearchPage.rides.map((r) => r.slug),
		['toronto-lakeshore']
	);

	// Explicit ?scope=global still disables local proximity even when visitorLocation has local scope
	const globalPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?scope=global'),
		visitorLocation: {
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
		},
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.equal(globalPage.proximityActive, false);
	assert.equal(globalPage.shouldSetPrivateNoStore, false);
	assert.deepEqual(
		globalPage.rides.map((r) => r.slug),
		['tour-de-plantersville', 'meetup-sunrise-spin', 'toronto-lakeshore']
	);

	// Explicit ?country=CA filters to Canadian rides while still filtering commercial tours
	const caPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?country=CA'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		caPage.rides.map((r) => r.slug),
		['toronto-lakeshore']
	);
});

test('queryRideDirectoryPage omits zero-match canonical difficulty chips unless explicitly selected in the URL', async () => {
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
	assert.deepEqual(casualPage.difficultyOptions, ['Casual', 'Expert', 'Uncategorized']);

	const selectedZeroMatchPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?difficulty=Beginner'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});

	assert.equal(selectedZeroMatchPage.totalRides, 0);
	assert.equal(selectedZeroMatchPage.filters.difficulty, 'Beginner');
	assert.deepEqual(selectedZeroMatchPage.difficultyOptions, [
		'Beginner',
		'Casual',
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
		start_latitude: 33.4255,
		start_longitude: -111.94,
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
		start_latitude: 37.535,
		start_longitude: -77.445,
		group: null
	});
	const wvRide = makeActivityRow(2, {
		id: 'ride-wv',
		title: 'Appalachian Ridge Loop',
		host_group_id: null,
		start_location_name: 'Capitol Market',
		start_location_address: 'Charleston, West Virginia 25301',
		start_latitude: 38.35,
		start_longitude: -81.63,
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
		nearbyRides: [
			{
				id: 'ride-az-club',
				title: 'Tempe Tuesday Nighter',
				slug: 'tempe-tuesday-nighter',
				timezone: 'America/Phoenix',
				start_latitude: 33.4255,
				start_longitude: -111.94,
				distance_miles: 1.4,
				match_score: 120
			}
		]
	});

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

test('queryRideDirectoryPage and queryPublishedUpcomingRides apply date, name, and proximity ordering before reaching the scan ceiling', async () => {
	const lowUuidLateRides = Array.from({ length: 60 }, (_, idx) => {
		const start = new Date(Date.UTC(2027, 0, 10 + Math.floor(idx / 2), 16, idx % 60, 0));
		const end = new Date(start.getTime() + 7_200_000);
		return makeActivityRow(idx, {
			id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
			title: `Zulu Ride ${String(idx + 1).padStart(2, '0')}`,
			slug: `zulu-ride-${idx + 1}`,
			start_location_name: 'Gas Works Park',
			start_location_address: '2101 N Northlake Way, Seattle, WA',
			start_latitude: 47.6456,
			start_longitude: -122.3344,
			next_occurrence_start: start.toISOString(),
			next_occurrence_end: end.toISOString(),
			upcoming_occurrences: [
				{ starts_at: start.toISOString(), ends_at: end.toISOString(), status: 'scheduled' }
			]
		});
	});

	const highUuidSoonRides = Array.from({ length: 5 }, (_, idx) => {
		const start = new Date(Date.UTC(2026, 10, 23 + idx, 14, 0, 0));
		const end = new Date(start.getTime() + 5_400_000);
		return makeActivityRow(60 + idx, {
			id: `ffffffff-ffff-4fff-8fff-${String(idx + 1).padStart(12, '0')}`,
			title: `Alpha Dawn ${idx + 1}`,
			slug: `alpha-dawn-${idx + 1}`,
			start_location_name: 'Tempe Beach Park',
			start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
			start_latitude: 33.43,
			start_longitude: -111.94,
			next_occurrence_start: start.toISOString(),
			next_occurrence_end: end.toISOString(),
			upcoming_occurrences: [
				{ starts_at: start.toISOString(), ends_at: end.toISOString(), status: 'scheduled' }
			]
		});
	});

	const highUuidNullNextRide = makeActivityRow(99, {
		id: 'ffffffff-ffff-4fff-8fff-999999999999',
		title: 'Bravo Null-Cached Series',
		slug: 'bravo-null-cached-series',
		next_occurrence_start: null,
		next_occurrence_end: null,
		upcoming_occurrences: [
			{
				starts_at: '2026-11-22T18:00:00.000Z',
				ends_at: '2026-11-22T20:00:00.000Z',
				status: 'scheduled'
			}
		]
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

	const allActivities = [...lowUuidLateRides, ...highUuidSoonRides, highUuidNullNextRide];
	const supabase = createRidesSupabaseMock({
		activities: allActivities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		nearbyRides: highUuidSoonRides.map((ride, idx) => ({
			id: ride.id,
			title: ride.title,
			slug: ride.slug,
			timezone: 'America/Phoenix',
			start_latitude: 33.43,
			start_longitude: -111.94,
			distance_miles: idx + 0.8,
			match_score: 100 - idx
		}))
	});

	// 1. Date sort: high-UUID soonest rides appear on Page 1, exact SQL total = 66, pagination clamps to 30 browsable rides
	const datePage1 = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 15,
		safetyCeiling: 30
	});
	assert.equal(datePage1.totalRides, 66);
	assert.equal(datePage1.browsableRides, 30);
	assert.equal(datePage1.resultsTruncated, true);
	assert.equal(datePage1.totalRidesIsLowerBound, false);
	assert.equal(datePage1.safetyCeiling, 30);
	assert.deepEqual(
		datePage1.rides.slice(0, 6).map((r) => r.id),
		[highUuidNullNextRide.id, ...highUuidSoonRides.map((r) => r.id)]
	);

	// Out-of-bounds page beyond safetyCeiling clamps to page 3 (last browsable page) and is non-empty
	const clampedBeyondCeiling = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?page=99'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 15,
		safetyCeiling: 30
	});
	assert.equal(clampedBeyondCeiling.filters.page, 3);
	assert.equal(clampedBeyondCeiling.rides.length, 10);

	// API / widget queryPublishedUpcomingRides also scans in next_occurrence_start order before ceiling
	const apiResult = await queryPublishedUpcomingRides(supabase, '', {
		nowIso: '2026-11-21T00:00:00.000Z',
		chunkSize: 15,
		safetyCeiling: 30
	});
	assert.equal(apiResult.count, 66);
	assert.equal(apiResult.meta.truncated, true);
	assert.deepEqual(
		apiResult.data.slice(0, 6).map((r) => r.id),
		[highUuidNullNextRide.id, ...highUuidSoonRides.map((r) => r.id)]
	);

	// 2. Name sort (?sort=name): high-UUID "Alpha Dawn ..." rides appear on Page 1 before "Zulu Ride ..."
	const namePage1 = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?sort=name'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 15,
		safetyCeiling: 30
	});
	assert.equal(namePage1.totalRides, 66);
	assert.equal(namePage1.browsableRides, 30);
	assert.equal(namePage1.resultsTruncated, true);
	assert.equal(namePage1.totalRidesIsLowerBound, false);
	assert.deepEqual(
		namePage1.rides.slice(0, 6).map((r) => r.title),
		[
			'Alpha Dawn 1',
			'Alpha Dawn 2',
			'Alpha Dawn 3',
			'Alpha Dawn 4',
			'Alpha Dawn 5',
			'Bravo Null-Cached Series'
		]
	);

	// 3. Proximity sort: high-UUID nearby rides beyond global ID ceiling appear on Page 1 with exact local count
	const proximityPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 15,
		safetyCeiling: 30
	});
	assert.equal(proximityPage.proximityActive, true);
	assert.equal(proximityPage.totalRides, 5);
	assert.equal(proximityPage.browsableRides, 5);
	assert.equal(proximityPage.resultsTruncated, false);
	assert.equal(proximityPage.totalRidesIsLowerBound, false);
	assert.deepEqual(
		proximityPage.rides.map((r) => r.id),
		highUuidSoonRides.map((r) => r.id)
	);

	// Proximity beyond ceiling reports lower-bound count and clamps pagination to browsableRides
	const denseNearbyActivities = allActivities.slice(0, 45).map((ride) => ({
		...ride,
		start_location_name: 'Tempe Beach Park',
		start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
		start_latitude: 33.43,
		start_longitude: -111.94
	}));
	const denseNearbySupabase = createRidesSupabaseMock({
		activities: denseNearbyActivities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		nearbyRides: denseNearbyActivities.map((ride, idx) => ({
			id: ride.id,
			title: ride.title,
			slug: ride.slug,
			timezone: 'America/Phoenix',
			start_latitude: 33.43,
			start_longitude: -111.94,
			distance_miles: 1 + idx * 0.5,
			match_score: 200 - idx
		}))
	});
	const truncatedProximityPage = await queryRideDirectoryPage(denseNearbySupabase, {
		url: new URL('https://3fp.org/ride?page=20'),
		visitorLocation,
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		safetyCeiling: 25,
		recurrenceBatchSize: 10
	});
	assert.equal(truncatedProximityPage.proximityActive, true);
	assert.equal(truncatedProximityPage.totalRides, 25);
	assert.equal(truncatedProximityPage.browsableRides, 25);
	assert.equal(truncatedProximityPage.resultsTruncated, true);
	assert.equal(truncatedProximityPage.totalRidesIsLowerBound, true);
	assert.equal(truncatedProximityPage.filters.page, 3);
	assert.equal(truncatedProximityPage.rides.length, 5);
});

test('queryRideDirectoryPage bounds scanned candidate rows for selective location filters and marks counts as lower bounds beyond ceiling', async () => {
	const activities = Array.from({ length: 200 }, (_, idx) => {
		const isLaramieMatch = idx === 14 || idx === 180;
		return makeActivityRow(idx, {
			title: isLaramieMatch ? `Laramie Gravel ${idx + 1}` : `Phoenix Loop ${idx + 1}`,
			start_location_name: isLaramieMatch ? 'Depot Park' : 'Tempe Beach Park',
			start_location_address: isLaramieMatch
				? '600 S 1st St, Laramie, WY 82070'
				: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			start_latitude: isLaramieMatch ? 41.3114 : 33.43,
			start_longitude: isLaramieMatch ? -105.5911 : -111.94,
			group: null
		});
	});

	const supabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const selectivePage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?country=US&state_region=WY&city=Laramie&page=9'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 20,
		safetyCeiling: 60
	});

	// Scanned strictly 60 candidate rows across 3 chunks (never scanning rows 60..199)
	assert.deepEqual(supabase.recorded.activityRanges, [
		[0, 19],
		[20, 39],
		[40, 59]
	]);
	assert.equal(selectivePage.totalRides, 1);
	assert.equal(selectivePage.browsableRides, 1);
	assert.equal(selectivePage.resultsTruncated, true);
	assert.equal(selectivePage.totalRidesIsLowerBound, true);
	assert.equal(selectivePage.filters.page, 1);
	assert.deepEqual(
		selectivePage.rides.map((r) => r.title),
		['Laramie Gravel 15']
	);

	// Zero-match selective filter within ceiling also stops at 60 scanned rows and flags truncation
	const zeroMatchSupabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});
	const zeroSelectivePage = await queryRideDirectoryPage(zeroMatchSupabase, {
		url: new URL('https://3fp.org/ride?country=US&state_region=WY&city=Cheyenne'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 20,
		safetyCeiling: 60
	});
	assert.deepEqual(zeroMatchSupabase.recorded.activityRanges, [
		[0, 19],
		[20, 39],
		[40, 59]
	]);
	assert.equal(zeroSelectivePage.totalRides, 0);
	assert.equal(zeroSelectivePage.browsableRides, 0);
	assert.equal(zeroSelectivePage.resultsTruncated, true);
	assert.equal(zeroSelectivePage.totalRidesIsLowerBound, true);

	// When candidate set fits within scanCeiling, location filter exhausts source and reports exact count
	const exhaustiveSupabase = createRidesSupabaseMock({
		activities: activities.slice(0, 45),
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});
	const exhaustiveSelectivePage = await queryRideDirectoryPage(exhaustiveSupabase, {
		url: new URL('https://3fp.org/ride?country=US&state_region=WY&city=Laramie'),
		nowIso: '2026-11-21T00:00:00.000Z',
		pageSize: 10,
		chunkSize: 20,
		safetyCeiling: 60
	});
	assert.equal(exhaustiveSelectivePage.totalRides, 1);
	assert.equal(exhaustiveSelectivePage.resultsTruncated, false);
	assert.equal(exhaustiveSelectivePage.totalRidesIsLowerBound, false);
});

test('loadMonthCalendarEvents paginates dense months across PostgREST row caps and surfaces failed occurrence batches', async () => {
	// 1,150 scheduled occurrences in December 2026 (exceeding PostgREST's 1,000-row per-request cap)
	const activityIds = ['cal-ride-1', 'cal-ride-2', 'cal-ride-3', 'cal-ride-4', 'cal-ride-5'];
	const denseOccurrences = Array.from({ length: 1150 }, (_, idx) => {
		const day = (idx % 26) + 2;
		const hour = 14 + (Math.floor(idx / 26) % 8);
		const minute = Math.floor(idx / (26 * 8)) % 60;
		const activityId = activityIds[idx % activityIds.length];
		const startIso = new Date(Date.UTC(2026, 11, day, hour, minute, idx % 60)).toISOString();
		const endIso = new Date(Date.parse(startIso) + 3_600_000).toISOString();
		return {
			id: `dense-occ-${String(idx + 1).padStart(4, '0')}`,
			activity_event_id: activityId,
			starts_at: startIso,
			ends_at: endIso,
			status: 'scheduled',
			title_override: null
		};
	});

	const decActivities = activityIds.map((activityId, idx) => {
		const firstOcc = denseOccurrences.find((occ) => occ.activity_event_id === activityId);
		return makeActivityRow(idx, {
			id: activityId,
			title: `Daily Commute Train ${idx + 1}`,
			slug: `daily-commute-train-${idx + 1}`,
			timezone: 'America/Phoenix',
			next_occurrence_start: firstOcc?.starts_at ?? '2026-12-02T14:00:00.000Z',
			next_occurrence_end: firstOcc?.ends_at ?? '2026-12-02T15:00:00.000Z',
			upcoming_occurrences: firstOcc ? [firstOcc] : []
		});
	});

	const denseSupabase = createRidesSupabaseMock({
		activities: decActivities,
		occurrences: denseOccurrences,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		postgrestMaxRows: 1000
	});

	const denseCalendar = await queryRideDirectoryPage(denseSupabase, {
		url: new URL('https://3fp.org/ride?view=calendar&month=2026-12'),
		nowIso: '2026-11-25T00:00:00.000Z',
		occurrencePageSize: 1500
	});
	assert.equal(denseCalendar.calendarEvents.length, 1150);
	assert.deepEqual(denseSupabase.recorded.occurrenceRanges, [
		[0, 999],
		[1000, 1999]
	]);

	// Multi-batch + custom occurrencePageSize pagination
	const multiBatchSupabase = createRidesSupabaseMock({
		activities: decActivities,
		occurrences: denseOccurrences.slice(0, 125),
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});
	const multiBatchCalendar = await queryRideDirectoryPage(multiBatchSupabase, {
		url: new URL('https://3fp.org/ride?view=calendar&month=2026-12'),
		nowIso: '2026-11-25T00:00:00.000Z',
		recurrenceBatchSize: 2,
		occurrencePageSize: 25
	});
	assert.equal(multiBatchCalendar.calendarEvents.length, 125);

	// Failed occurrence batch rejects instead of silently returning partial/fallback rides
	const failingBatchSupabase = createRidesSupabaseMock({
		activities: decActivities,
		occurrences: denseOccurrences.slice(0, 125),
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		occurrenceErrorOnCall: 2,
		occurrenceError: new Error('calendar occurrence batch failed')
	});
	await assert.rejects(
		() =>
			queryRideDirectoryPage(failingBatchSupabase, {
				url: new URL('https://3fp.org/ride?view=calendar&month=2026-12'),
				nowIso: '2026-11-25T00:00:00.000Z',
				recurrenceBatchSize: 2
			}),
		/calendar occurrence batch failed/
	);
});

test('non-cycling Meetup listings are blocked across /ride, /api/rides (table & MV), and /ride/widget/frame while Beginner & MTB rides render cleanly', async () => {
	const volleyballRow = makeActivityRow(0, {
		id: '00000000-0000-4000-8000-000000000901',
		title: 'Beach Volleyball in Pismo Beach',
		slug: 'meetup-beach-volleyball-in-pismo-beach',
		summary: 'Community ride hosted by Central Coast Active',
		description: 'Sand courts pickup doubles near the pier.',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[0] }]
	});
	const kayakRow = makeActivityRow(1, {
		id: '00000000-0000-4000-8000-000000000902',
		title: 'Intro to Kayak Touring Program',
		slug: 'meetup-intro-to-kayak-touring-program',
		summary: 'Community ride hosted by Harbor Paddlers',
		description: 'Sea kayaking safety, paddle strokes, and rescue skills.',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[0] }]
	});
	const beginnerRoadRow = makeActivityRow(2, {
		id: '00000000-0000-4000-8000-000000000903',
		title: 'BTWPHX Group Ride: Multiple Paces Welcome',
		slug: 'btwphx-multiple-paces-welcome',
		summary: 'Friendly beginner and social groups rolling from Phoenix',
		description: 'Beginner-friendly no-drop C/D group plus faster groups.',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[0] }],
		discipline_links: [{ discipline: { id: 1, name: 'Road Cycling', slug: 'road' } }]
	});
	const mtbRow = makeActivityRow(3, {
		id: '00000000-0000-4000-8000-000000000904',
		title: 'Cycle Craft NJ Rides: Mahlon Dickerson Singletrack',
		slug: 'meetup-cycle-craft-nj-mahlon',
		summary: 'Intermediate terrain mountain bike ride',
		description: 'MTB intermediate ride with rocky tech, flowy fire roads, and singletrack.',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[2] }],
		discipline_links: [{ discipline: { id: 2, name: 'Mountain Biking (MTB)', slug: 'mountain' } }]
	});
	const triathlonRow = makeActivityRow(4, {
		id: '00000000-0000-4000-8000-000000000905',
		title: 'Tempe Triathlon Brick Workout: 20mi Bike + 5K Run',
		slug: 'tempe-triathlon-brick-workout',
		summary: 'Road bike loop and transition run',
		description: 'Multi-sport brick session around Tempe Town Lake.',
		difficulty_links: [{ level: CANONICAL_DIFFICULTY_ROWS[2] }],
		discipline_links: [{ discipline: { id: 1, name: 'Road Cycling', slug: 'road' } }]
	});

	const activities = [volleyballRow, kayakRow, beginnerRoadRow, mtbRow, triathlonRow];
	const supabase = createRidesSupabaseMock({
		activities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	// 1. /ride directory and /ride?difficulty=Beginner
	const directoryPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		directoryPage.rides.map((r) => r.slug),
		[
			'btwphx-multiple-paces-welcome',
			'meetup-cycle-craft-nj-mahlon',
			'tempe-triathlon-brick-workout'
		]
	);
	assert.deepEqual(directoryPage.difficultyOptions, ['Beginner', 'Challenging']);

	const beginnerPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?difficulty=Beginner'),
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		beginnerPage.rides.map((r) => r.slug),
		['btwphx-multiple-paces-welcome']
	);

	// 2. /api/rides standard table scan path
	const apiResult = await queryPublishedUpcomingRides(supabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z'
	});
	assert.deepEqual(
		apiResult.data.map((r) => r.slug),
		[
			'btwphx-multiple-paces-welcome',
			'meetup-cycle-craft-nj-mahlon',
			'tempe-triathlon-brick-workout'
		]
	);

	// 3. /api/rides materialized view path (ride_directory_upcoming_mv)
	const mvRows = activities.map((row) => ({
		id: row.id,
		slug: row.slug,
		title: row.title,
		summary: row.summary,
		description: row.description,
		timezone: row.timezone,
		host_user_id: null,
		host_group_id: null,
		start_location_name: row.start_location_name,
		start_location_address: row.start_location_address,
		start_latitude: row.start_latitude,
		start_longitude: row.start_longitude,
		next_occurrence_start: row.next_occurrence_start,
		next_occurrence_end: row.next_occurrence_end,
		recurrence_enabled: false,
		ride_details_json: row.ride_details[0],
		group_json: null,
		difficulty_levels_json: row.difficulty_links.map((d) => d.level),
		riding_disciplines_json: row.discipline_links.map((d) => d.discipline)
	}));
	const mvSupabase = {
		from(table) {
			assert.equal(table, 'ride_directory_upcoming_mv');
			const chain = {
				select: () => chain,
				gte: () => chain,
				or: () => chain,
				order: () => chain,
				range: async (from, to) => ({
					data: mvRows.slice(from, to + 1),
					count: mvRows.length,
					error: null
				})
			};
			return chain;
		}
	};
	const mvResult = await queryPublishedUpcomingRides(mvSupabase, new URLSearchParams(), {
		nowIso: '2026-11-21T00:00:00.000Z',
		useMaterializedView: true
	});
	assert.deepEqual(
		mvResult.data.map((r) => r.slug),
		[
			'btwphx-multiple-paces-welcome',
			'meetup-cycle-craft-nj-mahlon',
			'tempe-triathlon-brick-workout'
		]
	);

	// 4. /ride/widget/frame (even if upstream JSON still contained stale non-cycling rows)
	const widgetFrame = await loadRideWidgetFrameData({
		url: new URL('https://3fp.org/ride/widget/frame'),
		supabase: null,
		fetchImpl: async () =>
			new Response(
				JSON.stringify({
					data: [
						...apiResult.data,
						{
							id: volleyballRow.id,
							slug: volleyballRow.slug,
							title: volleyballRow.title,
							summary: volleyballRow.summary,
							description: volleyballRow.description,
							nextOccurrenceStart: volleyballRow.next_occurrence_start
						},
						{
							id: kayakRow.id,
							slug: kayakRow.slug,
							title: kayakRow.title,
							summary: kayakRow.summary,
							description: kayakRow.description,
							nextOccurrenceStart: kayakRow.next_occurrence_end
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			),
		geocode: async () => []
	});
	assert.deepEqual(
		widgetFrame.rides.map((r) => r.slug),
		[
			'btwphx-multiple-paces-welcome',
			'meetup-cycle-craft-nj-mahlon',
			'tempe-triathlon-brick-workout'
		]
	);
});

test('queryPublishedUpcomingRides MV path enforces tour exclusion, US timezone/country scope, external_organizer_name search, and chunked reads', async () => {
	const mvRows = [
		{
			id: 'mv-us-club',
			title: 'Greater Dallas Saturday Ride',
			slug: 'greater-dallas-saturday-ride',
			summary: 'No-drop club ride',
			description: 'Meet at White Rock Lake',
			timezone: 'America/Chicago',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'White Rock Lake',
			start_location_address: '8300 E Lawther Dr, Dallas, TX 75218',
			start_latitude: 32.82,
			start_longitude: -96.72,
			next_occurrence_start: '2026-12-12T14:00:00.000Z',
			next_occurrence_end: '2026-12-12T16:30:00.000Z',
			recurrence_enabled: true,
			group_json: null,
			ride_details_json: {
				external_organizer_name: 'Greater Dallas Bicyclists',
				external_group_url: 'https://www.meetup.com/greater-dallas-bicyclists/'
			},
			difficulty_levels_json: [{ id: 1, name: 'Casual', slug: 'casual' }],
			riding_disciplines_json: [{ id: 10, name: 'Road', slug: 'road' }],
			search_text: 'greater dallas saturday ride no-drop club ride white rock lake dallas tx'
		},
		{
			id: 'mv-commercial-tour',
			title: 'Alps Luxury Cycling Tour (7 days)',
			slug: 'alps-luxury-cycling-tour',
			summary: 'Guided multi-day bike tour',
			description: 'Supported 7-day vacation package with hotel transfers',
			timezone: 'America/Denver',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Denver',
			start_location_address: 'Denver, CO',
			start_latitude: 39.73,
			start_longitude: -104.99,
			next_occurrence_start: '2026-12-13T15:00:00.000Z',
			next_occurrence_end: '2026-12-20T15:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: [],
			search_text: 'alps luxury cycling tour guided multi-day bike tour denver co'
		},
		{
			id: 'mv-non-us-canada',
			title: 'Toronto Waterfront Spin',
			slug: 'toronto-waterfront-spin',
			summary: 'Morning lakefront ride',
			description: 'Meet at Harbourfront',
			timezone: 'America/New_York',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Harbourfront',
			start_location_address: '235 Queens Quay W, Toronto, ON M5J 2G8, Canada',
			start_latitude: 43.6387,
			start_longitude: -79.3817,
			next_occurrence_start: '2026-12-14T13:00:00.000Z',
			next_occurrence_end: '2026-12-14T15:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: [],
			search_text: 'toronto waterfront spin harbourfront toronto on canada'
		},
		{
			id: 'mv-non-us-eu',
			title: 'London Thames Loop',
			slug: 'london-thames-loop',
			summary: 'Evening ride',
			description: 'River path',
			timezone: 'Europe/London',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Westminster',
			start_location_address: 'London, UK',
			start_latitude: 51.5,
			start_longitude: -0.12,
			next_occurrence_start: '2026-12-15T18:00:00.000Z',
			next_occurrence_end: '2026-12-15T20:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {},
			difficulty_levels_json: [],
			riding_disciplines_json: [],
			search_text: 'london thames loop westminster london uk'
		}
	];

	/** @type {Array<{ table: string, ors: string[], range: [number, number] | null }>} */
	const mvCalls = [];
	const mvSupabase = {
		/** @param {string} table */
		from(table) {
			/** @type {string[]} */
			const ors = [];
			/** @type {[number, number] | null} */
			let range = null;
			const chain = {
				select() {
					return chain;
				},
				gte() {
					return chain;
				},
				eq() {
					return chain;
				},
				is() {
					return chain;
				},
				contains() {
					return chain;
				},
				/** @param {string} expr */
				or(expr) {
					ors.push(expr);
					return chain;
				},
				order() {
					return chain;
				},
				/**
				 * @param {number} from
				 * @param {number} to
				 */
				range(from, to) {
					range = [from, to];
					return chain;
				},
				/**
				 * @param {(value: any) => any} resolve
				 * @param {(reason?: any) => any} reject
				 */
				then(resolve, reject) {
					return Promise.resolve()
						.then(() => {
							mvCalls.push({ table, ors: [...ors], range });
							if (table !== 'ride_directory_upcoming_mv') {
								throw new Error(`Unexpected fallback table ${table}`);
							}
							let filtered = mvRows.slice();
							const expr = ors[0] || '';
							if (expr.includes('ride_details_json->>external_organizer_name.ilike.')) {
								const m = /ride_details_json->>external_organizer_name\.ilike\."%(.+?)%"/.exec(
									expr
								);
								const term = (m?.[1] || '').toLowerCase();
								filtered = filtered.filter(
									(row) =>
										row.search_text.includes(term) ||
										String(row.ride_details_json?.external_organizer_name ?? '')
											.toLowerCase()
											.includes(term)
								);
							}
							const [from, to] = range ?? [0, filtered.length - 1];
							return {
								data: filtered.slice(from, to + 1),
								count: filtered.length,
								error: null
							};
						})
						.then(resolve, reject);
				}
			};
			return chain;
		}
	};

	// Default US scope excludes commercial tours, Europe/London, and Toronto (Canada despite America/New_York)
	const usResult = await queryPublishedUpcomingRides(mvSupabase, new URLSearchParams(), {
		nowIso: '2026-12-07T00:00:00.000Z',
		useMaterializedView: true,
		chunkSize: 2
	});
	assert.deepEqual(
		usResult.data.map((r) => r.id),
		['mv-us-club']
	);
	assert.equal(usResult.count, 1);
	assert.ok(mvCalls.length >= 2, 'Expected chunked MV pagination');
	assert.ok(mvCalls.every((c) => c.table === 'ride_directory_upcoming_mv'));

	// scope=global includes non-US rides while still excluding commercial tours
	const globalResult = await queryPublishedUpcomingRides(
		mvSupabase,
		new URLSearchParams('scope=global'),
		{
			nowIso: '2026-12-07T00:00:00.000Z',
			useMaterializedView: true
		}
	);
	assert.deepEqual(
		globalResult.data.map((r) => r.id),
		['mv-us-club', 'mv-non-us-canada', 'mv-non-us-eu']
	);

	// Search matches ride_details_json->>external_organizer_name even when absent from search_text
	const orgSearchResult = await queryPublishedUpcomingRides(
		mvSupabase,
		new URLSearchParams('search=Greater Dallas Bicyclists'),
		{
			nowIso: '2026-12-07T00:00:00.000Z',
			useMaterializedView: true
		}
	);
	assert.deepEqual(
		orgSearchResult.data.map((r) => r.id),
		['mv-us-club']
	);
	const lastOr = mvCalls[mvCalls.length - 1]?.ors[0] || '';
	assert.match(lastOr, /ride_details_json->>external_organizer_name\.ilike\./);
});

test('queryRideDirectoryPage filters non-cycling sports, collapses weekly Meetup clones onto earliest occurrence, expands calendar occurrences, and deduplicates map pins', async () => {
	const nowIso = '2026-12-01T00:00:00.000Z';
	const weeklyStarts = [
		'2026-12-09T03:00:00.000Z',
		'2026-12-16T03:00:00.000Z',
		'2026-12-23T03:00:00.000Z'
	];

	const activities = [
		makeActivityRow(1, {
			id: 'ev-volleyball',
			title: 'Beach Volleyball in Pismo Beach',
			slug: 'meetup-beach-volleyball-in-pismo-beach-13',
			summary: 'Weekly sand volleyball.',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Pismo Beach Pier',
			start_location_address: 'Pismo Beach, CA, US',
			start_latitude: 35.1397,
			start_longitude: -120.6421,
			next_occurrence_start: '2026-12-05T18:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-05T18:00:00.000Z',
					ends_at: '2026-12-05T20:00:00.000Z',
					status: 'scheduled'
				}
			]
		}),
		makeActivityRow(2, {
			id: 'ev-triathlon',
			title: 'Wednesday Evening 5K Trail Run',
			slug: 'meetup-wednesday-evening-5k-trail-run-3',
			summary: 'Casual jogging group.',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Fiesta Island',
			start_location_address: 'San Diego, CA, US',
			start_latitude: 32.7767,
			start_longitude: -117.2169,
			next_occurrence_start: '2026-12-06T15:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-06T15:00:00.000Z',
					ends_at: '2026-12-06T17:00:00.000Z',
					status: 'scheduled'
				}
			]
		}),
		makeActivityRow(3, {
			id: 'ev-kayak',
			title: 'Intro to Kayak Touring Program',
			slug: 'meetup-intro-to-kayak-touring-program',
			summary: 'Introductory coastal kayak class.',
			timezone: 'America/Los_Angeles',
			start_location_name: 'Marina del Rey',
			start_location_address: 'Marina del Rey, CA, US',
			start_latitude: 33.9802,
			start_longitude: -118.4517,
			next_occurrence_start: '2026-12-07T16:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-07T16:00:00.000Z',
					ends_at: '2026-12-07T19:00:00.000Z',
					status: 'scheduled'
				}
			]
		}),
		...weeklyStarts.map((startsAt, idx) =>
			makeActivityRow(10 + idx, {
				id: `ev-lets-ride-${idx + 1}`,
				title: "LET'S RIDE!",
				slug: `meetup-lets-ride-${idx + 1}`,
				summary: 'Fun and casual ride around Long Beach.',
				timezone: 'America/Los_Angeles',
				host_user_id: null,
				host_group_id: null,
				group: null,
				start_location_name: 'Long Beach Windsurf Center',
				start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
				start_latitude: 33.760357,
				start_longitude: -118.14827,
				next_occurrence_start: startsAt,
				next_occurrence_end: new Date(Date.parse(startsAt) + 3 * 3600_000).toISOString(),
				upcoming_occurrences: [
					{
						starts_at: startsAt,
						ends_at: new Date(Date.parse(startsAt) + 3 * 3600_000).toISOString(),
						status: 'scheduled'
					}
				],
				ride_details: [
					{
						external_organizer_name: 'Long Beach Bicycling Meetup',
						image_urls: []
					}
				]
			})
		),
		makeActivityRow(20, {
			id: 'ev-gravel',
			title: 'Pacific Coast Gravel Loop',
			slug: 'pacific-coast-gravel-loop',
			summary: 'Evening coastal gravel spin.',
			timezone: 'America/Los_Angeles',
			host_user_id: null,
			host_group_id: null,
			group: null,
			start_location_name: 'Santa Monica Pier',
			start_location_address: 'Santa Monica, CA, US',
			start_latitude: 34.0094,
			start_longitude: -118.4973,
			next_occurrence_start: '2026-12-10T02:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-10T02:00:00.000Z',
					ends_at: '2026-12-10T04:30:00.000Z',
					status: 'scheduled'
				}
			],
			ride_details: [{ external_organizer_name: 'Westside Gravel Collective', image_urls: [] }]
		})
	];

	const occurrences = [
		...weeklyStarts.map((startsAt, idx) => ({
			id: `occ-lets-ride-${idx + 1}`,
			activity_event_id: `ev-lets-ride-${idx + 1}`,
			starts_at: startsAt,
			ends_at: new Date(Date.parse(startsAt) + 3 * 3600_000).toISOString(),
			status: 'scheduled'
		})),
		{
			id: 'occ-gravel-1',
			activity_event_id: 'ev-gravel',
			starts_at: '2026-12-10T02:00:00.000Z',
			ends_at: '2026-12-10T04:30:00.000Z',
			status: 'scheduled'
		}
	];

	const supabase = createRidesSupabaseMock({
		activities,
		occurrences,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const listPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?country=US&state_region=CA'),
		nowIso
	});
	assert.equal(listPage.rides.length, 2);
	assert.deepEqual(
		listPage.rides.map((r) => r.title),
		["LET'S RIDE!", 'Pacific Coast Gravel Loop']
	);
	assert.equal(listPage.rides[0].recurrenceEnabled, true);
	assert.equal(listPage.rides[0].seriesOccurrenceCount, 3);
	assert.equal(listPage.rides[0].nextOccurrenceStart, weeklyStarts[0]);
	assert.equal(listPage.rides[1].seriesOccurrenceCount, undefined);

	const calendarPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=calendar&month=2026-12&country=US&state_region=CA'),
		nowIso
	});
	const letsRideCalendarDates = calendarPage.calendarEvents
		.filter((ev) => ev.title === "LET'S RIDE!")
		.map((ev) => ev.nextOccurrenceStart);
	assert.deepEqual(letsRideCalendarDates, weeklyStarts);

	const mapPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?view=map&country=US&state_region=CA'),
		nowIso
	});
	assert.equal(mapPage.mapPoints.length, 2);
	assert.deepEqual(
		mapPage.mapPoints.map((pt) => pt.title),
		["LET'S RIDE!", 'Pacific Coast Gravel Loop']
	);
});

test('queryPublishedUpcomingRides filters non-cycling sports and collapses duplicate series on both materialized view and PostgREST fallback queries', async () => {
	const nowIso = '2026-12-01T00:00:00.000Z';
	const fallbackActivities = [
		makeActivityRow(1, {
			id: 'ev-vb',
			title: 'Beach Volleyball in Pismo Beach',
			timezone: 'America/Los_Angeles',
			start_location_address: 'Pismo Beach, CA, US',
			next_occurrence_start: '2026-12-05T18:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-05T18:00:00.000Z',
					ends_at: '2026-12-05T20:00:00.000Z',
					status: 'scheduled'
				}
			]
		}),
		makeActivityRow(2, {
			id: 'ev-clone-1',
			title: "LET'S RIDE!",
			timezone: 'America/Los_Angeles',
			host_group_id: null,
			group: null,
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			next_occurrence_start: '2026-12-09T03:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-09T03:00:00.000Z',
					ends_at: '2026-12-09T06:00:00.000Z',
					status: 'scheduled'
				}
			],
			ride_details: [{ external_organizer_name: 'Long Beach Bicycling', image_urls: [] }]
		}),
		makeActivityRow(3, {
			id: 'ev-clone-2',
			title: "LET'S RIDE!",
			timezone: 'America/Los_Angeles',
			host_group_id: null,
			group: null,
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			next_occurrence_start: '2026-12-16T03:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-16T03:00:00.000Z',
					ends_at: '2026-12-16T06:00:00.000Z',
					status: 'scheduled'
				}
			],
			ride_details: [{ external_organizer_name: 'Long Beach Bicycling', image_urls: [] }]
		})
	];

	const fallbackSupabase = createRidesSupabaseMock({ activities: fallbackActivities });
	const fallbackRes = await queryPublishedUpcomingRides(fallbackSupabase, '', {
		nowIso,
		useMaterializedView: false
	});
	assert.equal(fallbackRes.data.length, 1);
	assert.equal(fallbackRes.data[0].id, 'ev-clone-1');
	assert.equal(fallbackRes.data[0].recurrenceEnabled, true);
	assert.equal(fallbackRes.data[0].seriesOccurrenceCount, 2);

	const mvRows = [
		{
			id: 'mv-tri',
			title: 'Wednesday Evening 5K Trail Run',
			slug: 'mv-tri',
			summary: 'Casual jogging group.',
			description: '',
			timezone: 'America/Los_Angeles',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Fiesta Island',
			start_location_address: 'San Diego, CA, US',
			start_latitude: 32.7767,
			start_longitude: -117.2169,
			next_occurrence_start: '2026-12-05T15:00:00.000Z',
			next_occurrence_end: '2026-12-05T17:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: { external_organizer_name: 'TCSD', image_urls: [] },
			difficulty_levels_json: [],
			riding_disciplines_json: []
		},
		{
			id: 'mv-ride-1',
			title: "LET'S RIDE!",
			slug: 'mv-ride-1',
			summary: 'Long Beach weekly spin.',
			description: '',
			timezone: 'America/Los_Angeles',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			start_latitude: 33.760357,
			start_longitude: -118.14827,
			next_occurrence_start: '2026-12-09T03:00:00.000Z',
			next_occurrence_end: '2026-12-09T06:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: { external_organizer_name: 'Long Beach Bicycling', image_urls: [] },
			difficulty_levels_json: [],
			riding_disciplines_json: []
		},
		{
			id: 'mv-ride-2',
			title: "LET'S RIDE!",
			slug: 'mv-ride-2',
			summary: 'Long Beach weekly spin.',
			description: '',
			timezone: 'America/Los_Angeles',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Long Beach Windsurf Center',
			start_location_address: '3850 E Ocean Blvd, Long Beach, CA, US',
			start_latitude: 33.760357,
			start_longitude: -118.14827,
			next_occurrence_start: '2026-12-16T03:00:00.000Z',
			next_occurrence_end: '2026-12-16T06:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: { external_organizer_name: 'Long Beach Bicycling', image_urls: [] },
			difficulty_levels_json: [],
			riding_disciplines_json: []
		}
	];

	const mvSupabase = {
		from(table) {
			assert.equal(table, 'ride_directory_upcoming_mv');
			/** @type {[number, number] | null} */
			let range = null;
			return {
				select() {
					return this;
				},
				gte() {
					return this;
				},
				or() {
					return this;
				},
				order() {
					return this;
				},
				range(from, to) {
					range = [from, to];
					return this;
				},
				then(resolve) {
					const [from, to] = range ?? [0, mvRows.length - 1];
					return Promise.resolve({
						data: mvRows.slice(from, to + 1),
						error: null,
						count: mvRows.length
					}).then(resolve);
				}
			};
		}
	};

	const mvRes = await queryPublishedUpcomingRides(mvSupabase, '', {
		nowIso,
		useMaterializedView: true
	});
	assert.equal(mvRes.data.length, 1);
	assert.equal(mvRes.data[0].id, 'mv-ride-1');
	assert.equal(mvRes.data[0].recurrenceEnabled, true);
	assert.equal(mvRes.data[0].seriesOccurrenceCount, 2);
});

test('queryRideDirectoryPage queries ride_directory_upcoming_mv with compact search_text filter across list, calendar, map, and proximity views and falls back cleanly on MV error', async () => {
	const nowIso = '2026-12-01T00:00:00.000Z';
	const mvRows = [
		{
			id: 'mv-bike-1',
			title: 'Desert Bike Club Saturday Roll',
			slug: 'desert-bike-club-saturday-roll',
			summary: 'Friendly weekend road bike ride',
			description: 'Meet at Tempe Beach Park for a 25 mile loop.',
			timezone: 'America/Phoenix',
			host_user_id: null,
			host_group_id: 'group-az-1',
			start_location_name: 'Tempe Beach Park',
			start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ 85281',
			start_latitude: 33.43,
			start_longitude: -111.94,
			next_occurrence_start: '2026-12-05T15:00:00.000Z',
			next_occurrence_end: '2026-12-05T17:00:00.000Z',
			recurrence_enabled: true,
			group_json: {
				id: 'group-az-1',
				slug: 'desert-bike-club',
				name: 'Desert Bike Club',
				city: 'Tempe',
				state_region: 'AZ'
			},
			ride_details_json: {
				pace_notes: '15-17 mph',
				estimated_distance_miles: 25,
				is_no_drop: true,
				image_urls: ['https://cdn.example.org/desert-bike.jpg'],
				external_organizer_name: 'Desert Bike Club'
			},
			difficulty_levels_json: [{ id: 2, name: 'Casual', slug: 'casual', sort_order: 20 }],
			difficulty_keys: ['casual'],
			riding_disciplines_json: [{ id: 10, name: 'Road', slug: 'road' }],
			search_text:
				'desert bike club saturday roll friendly weekend road bike ride tempe beach park tempe az casual road'
		},
		{
			id: 'mv-bike-2',
			title: 'Dallas Morning Coffee Spin',
			slug: 'dallas-morning-coffee-spin',
			summary: 'Social group spin',
			description: 'Easy loop around White Rock Lake.',
			timezone: 'America/Chicago',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'White Rock Lake',
			start_location_address: '8300 E Lawther Dr, Dallas, TX 75218',
			start_latitude: 32.82,
			start_longitude: -96.72,
			next_occurrence_start: '2026-12-06T14:00:00.000Z',
			next_occurrence_end: '2026-12-06T16:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: {
				pace_notes: '12-14 mph',
				image_urls: [],
				external_organizer_name: 'Greater Dallas Bike Collective'
			},
			difficulty_levels_json: [{ id: 1, name: 'Beginner', slug: 'beginner', sort_order: 10 }],
			difficulty_keys: ['beginner'],
			riding_disciplines_json: [{ id: 10, name: 'Road', slug: 'road' }],
			search_text: 'dallas morning coffee spin social group spin white rock lake dallas tx beginner'
		},
		{
			id: 'mv-other-3',
			title: 'Evening Gravel Climb',
			slug: 'evening-gravel-climb',
			summary: 'Steep dirt climbs',
			description: 'Bring 40mm tires.',
			timezone: 'America/Denver',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Boulder Trailhead',
			start_location_address: 'Boulder, CO 80302',
			start_latitude: 40.015,
			start_longitude: -105.27,
			next_occurrence_start: '2026-12-07T16:00:00.000Z',
			next_occurrence_end: '2026-12-07T18:30:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: { pace_notes: '16 mph', image_urls: [] },
			difficulty_levels_json: [{ id: 3, name: 'Challenging', slug: 'challenging', sort_order: 30 }],
			difficulty_keys: ['challenging'],
			riding_disciplines_json: [{ id: 11, name: 'Gravel', slug: 'gravel' }],
			search_text: 'evening gravel climb steep dirt climbs boulder co challenging gravel'
		}
	];

	/** @type {Array<{ table: string; ors: string[]; contains: Array<[string, any]>; ins: Array<[string, any[]]> }>} */
	const mvQueries = [];
	/** @type {string[]} */
	const queriedTables = [];
	let failMv = false;

	const fallbackActivities = [
		makeActivityRow(0, {
			id: 'mv-bike-1',
			title: 'Desert Bike Club Saturday Roll',
			slug: 'desert-bike-club-saturday-roll',
			next_occurrence_start: '2026-12-05T15:00:00.000Z',
			upcoming_occurrences: [
				{
					id: 'occ-bike-1',
					starts_at: '2026-12-05T15:00:00.000Z',
					ends_at: '2026-12-05T17:00:00.000Z',
					status: 'scheduled'
				}
			]
		})
	];
	const baseMock = createRidesSupabaseMock({
		activities: fallbackActivities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS,
		nearbyRides: [
			{
				id: 'mv-bike-1',
				title: 'Desert Bike Club Saturday Roll',
				slug: 'desert-bike-club-saturday-roll',
				timezone: 'America/Phoenix',
				start_latitude: 33.43,
				start_longitude: -111.94,
				distance_miles: 1.2,
				match_score: 140
			}
		]
	});

	const supabase = {
		rpc: baseMock.rpc.bind(baseMock),
		/** @param {string} table */
		from(table) {
			queriedTables.push(table);
			if (table !== 'ride_directory_upcoming_mv') {
				return baseMock.from(table);
			}
			/** @type {string[]} */
			const ors = [];
			/** @type {Array<[string, any]>} */
			const contains = [];
			/** @type {Array<[string, any[]]>} */
			const ins = [];
			/** @type {[number, number] | null} */
			let range = null;
			let countMode = false;

			const chain = {
				select(_cols, opts) {
					countMode = opts?.count === 'exact';
					return chain;
				},
				gte() {
					return chain;
				},
				eq() {
					return chain;
				},
				is() {
					return chain;
				},
				in(col, vals) {
					ins.push([col, vals]);
					return chain;
				},
				contains(col, vals) {
					contains.push([col, vals]);
					return chain;
				},
				or(expr) {
					ors.push(expr);
					return chain;
				},
				order() {
					return chain;
				},
				range(from, to) {
					range = [from, to];
					return chain;
				},
				then(resolve, reject) {
					return Promise.resolve()
						.then(() => {
							mvQueries.push({
								table,
								ors: [...ors],
								contains: [...contains],
								ins: [...ins]
							});
							if (failMv) {
								return {
									data: null,
									error: { message: 'permission denied for materialized view' },
									count: null
								};
							}
							let filtered = mvRows.slice();
							const idIn = ins.find(([col]) => col === 'id')?.[1];
							if (idIn) {
								const allowed = new Set(idIn);
								filtered = filtered.filter((row) => allowed.has(row.id));
							}
							const diffContains = contains.find(([col]) => col === 'difficulty_keys')?.[1];
							if (Array.isArray(diffContains) && diffContains.length) {
								filtered = filtered.filter((row) =>
									diffContains.every((key) => row.difficulty_keys.includes(key))
								);
							}
							const expr = ors[0] || '';
							const searchMatch = /search_text\.ilike\."%(.+?)%"/.exec(expr);
							if (searchMatch) {
								const term = searchMatch[1].toLowerCase();
								filtered = filtered.filter(
									(row) =>
										row.search_text.includes(term) ||
										String(row.ride_details_json?.external_organizer_name ?? '')
											.toLowerCase()
											.includes(term)
								);
							}
							const [from, to] = range ?? [0, filtered.length - 1];
							return {
								data: filtered.slice(from, to + 1),
								count: countMode ? filtered.length : null,
								error: null
							};
						})
						.then(resolve, reject);
				}
			};
			return chain;
		}
	};

	// 1. Common search term (?q=bike) uses ride_directory_upcoming_mv search_text.ilike
	const listPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=bike'),
		nowIso,
		useMaterializedView: true
	});
	assert.deepEqual(
		listPage.rides.map((r) => r.id),
		['mv-bike-1', 'mv-bike-2']
	);
	assert.equal(listPage.totalRides, 2);
	assert.equal(listPage.rides[0].recurrenceEnabled, true);
	assert.equal(listPage.rides[0].isNoDrop, true);
	assert.equal(listPage.rides[1].recurrenceEnabled, false);
	assert.equal(listPage.featuredRide?.id, 'mv-bike-1');
	assert.ok(mvQueries.length >= 1);
	assert.match(mvQueries[0].ors[0], /search_text\.ilike\."%bike%"/);
	assert.equal(queriedTables.includes('ride_details'), false);
	assert.equal(queriedTables.includes('activity_recurrence_rules'), false);

	// 2. Calendar view expands occurrences for MV-matched rides
	const calendarPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=bike&view=calendar&month=2026-12'),
		nowIso,
		useMaterializedView: true
	});
	assert.ok(calendarPage.calendarEvents.some((ev) => ev.id === 'mv-bike-1'));

	// 3. Map view produces pins with difficulty badges without extra difficulty table queries
	const mapPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=bike&view=map'),
		nowIso,
		useMaterializedView: true
	});
	assert.deepEqual(
		mapPage.mapPoints.map((pt) => pt.id),
		['mv-bike-1', 'mv-bike-2']
	);
	assert.equal(mapPage.mapPoints[0].badge, 'Casual');
	assert.equal(mapPage.mapPoints[1].badge, 'Beginner');

	// 4. Proximity mode works with MV and preserves distanceMiles
	const proximityPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=bike'),
		visitorLocation: {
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
		},
		nowIso,
		useMaterializedView: true
	});
	assert.equal(proximityPage.proximityActive, true);
	assert.deepEqual(
		proximityPage.rides.map((r) => r.id),
		['mv-bike-1']
	);
	assert.equal(proximityPage.rides[0].distanceMiles, 1.2);

	// 5. MV query error falls back cleanly to activity_events without throwing
	failMv = true;
	const fallbackPage = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride?q=Desert'),
		nowIso,
		useMaterializedView: true
	});
	assert.deepEqual(
		fallbackPage.rides.map((r) => r.id),
		['mv-bike-1']
	);
	assert.equal(fallbackPage.totalRides, 1);
});

test('live fallback search chunks over 500 related UUIDs and group IDs into bounded .in() queries without oversized .or() filters', async () => {
	const nowIso = '2026-11-21T00:00:00.000Z';
	const totalRelated = 540;
	const totalGroups = 160;

	const groups = Array.from({ length: totalGroups }, (_, idx) => ({
		id: `11111111-1111-4111-8111-${String(idx + 1).padStart(12, '0')}`,
		name: `Bike Club ${idx + 1}`
	}));

	const activities = Array.from({ length: totalRelated + 20 }, (_, idx) => {
		const id = `22222222-2222-4222-8222-${String(idx + 1).padStart(12, '0')}`;
		const matchesText = idx < 15;
		const matchesGroup = idx >= 10 && idx < 170;
		const groupId = matchesGroup ? groups[idx - 10].id : null;
		return makeActivityRow(idx, {
			id,
			title: matchesText ? `Bike Commuter Ride ${idx + 1}` : `Morning Loop ${idx + 1}`,
			summary: matchesText ? 'City bike loop' : 'Weekend spin',
			description: 'Join us for a ride.',
			host_group_id: groupId,
			group: groupId
				? {
						id: groupId,
						slug: `bike-club-${idx - 9}`,
						name: `Bike Club ${idx - 9}`,
						city: 'Tempe',
						state_region: 'AZ'
					}
				: null
		});
	});

	// 540 related activity IDs overlapping with both text-matched and group-matched rows
	const rideDetailsMatches = activities.slice(5, 5 + totalRelated).map((row) => ({
		activity_event_id: row.id
	}));

	// 1. queryRideDirectoryPage non-proximity fallback (useMaterializedView: false)
	const pageSupabase = createRidesSupabaseMock({
		activities,
		groups,
		rideDetailsMatches,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const pageResult = await queryRideDirectoryPage(pageSupabase, {
		url: new URL('https://3fp.org/ride?q=bike&page=2'),
		nowIso,
		useMaterializedView: false
	});

	assert.equal(pageResult.totalRides, 545);
	assert.equal(pageResult.rides.length, 24);
	assert.equal(pageResult.filters.page, 2);
	// Verify deduplication: no duplicate IDs on page or across merged results
	const pageIds = pageResult.rides.map((r) => r.id);
	assert.equal(new Set(pageIds).size, pageIds.length);

	for (const call of pageSupabase.recorded.activityCalls) {
		for (const orExpr of call.ors) {
			assert.equal(
				orExpr.includes('id.in.('),
				false,
				`Expected no inline id.in.(...) in .or(), got length ${orExpr.length}`
			);
			assert.equal(
				orExpr.includes('host_group_id.in.('),
				false,
				`Expected no inline host_group_id.in.(...) in .or(), got length ${orExpr.length}`
			);
		}
		for (const [col, vals] of call.ins) {
			if (col === 'id' || col === 'host_group_id') {
				assert.ok(vals.length <= 100, `Expected .in(${col}) chunk <= 100 IDs, got ${vals.length}`);
			}
		}
	}

	const groupInCalls = pageSupabase.recorded.activityCalls.filter((c) =>
		c.ins.some(([col]) => col === 'host_group_id')
	);
	const idInCalls = pageSupabase.recorded.activityCalls.filter((c) =>
		c.ins.some(([col]) => col === 'id')
	);
	assert.equal(groupInCalls.length, 2, 'Expected 160 group IDs split into 2 chunks of <= 100');
	assert.ok(
		idInCalls.length >= 4,
		'Expected remaining related activity IDs split into <= 100 chunks'
	);

	// 2. queryRideDirectoryPage proximity fallback with > 500 related UUIDs
	const nearbyRides = activities.slice(0, 30).map((row, idx) => ({
		id: row.id,
		title: row.title,
		slug: row.slug,
		timezone: row.timezone,
		start_latitude: row.start_latitude,
		start_longitude: row.start_longitude,
		distance_miles: idx + 0.5,
		match_score: 100 - idx
	}));
	const proximitySupabase = createRidesSupabaseMock({
		activities,
		groups,
		rideDetailsMatches,
		nearbyRides,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const proximityResult = await queryRideDirectoryPage(proximitySupabase, {
		url: new URL('https://3fp.org/ride?q=bike'),
		visitorLocation: {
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
		},
		nowIso,
		useMaterializedView: false
	});

	assert.equal(proximityResult.proximityActive, true);
	assert.equal(proximityResult.totalRides, 30);
	assert.equal(proximityResult.rides.length, 24);
	assert.equal(proximityResult.rides[0].id, activities[0].id);
	for (const call of proximitySupabase.recorded.activityCalls) {
		for (const orExpr of call.ors) {
			assert.equal(orExpr.includes('id.in.('), false);
			assert.equal(orExpr.includes('host_group_id.in.('), false);
		}
		for (const [col, vals] of call.ins) {
			if (col === 'host_group_id') {
				assert.ok(vals.length <= 100, `Expected group chunk <= 100, got ${vals.length}`);
			}
		}
	}

	// 3. queryPublishedUpcomingRides fallback (/api/rides fallback) with > 500 related UUIDs
	const apiSupabase = createRidesSupabaseMock({
		activities,
		groups,
		rideDetailsMatches,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const apiResult = await queryPublishedUpcomingRides(
		apiSupabase,
		new URLSearchParams('q=bike&limit=50'),
		{
			nowIso,
			useMaterializedView: false
		}
	);

	assert.equal(apiResult.count, 545);
	assert.equal(apiResult.data.length, 50);
	const apiIds = apiResult.data.map((r) => r.id);
	assert.equal(new Set(apiIds).size, apiIds.length);
	for (const call of apiSupabase.recorded.activityCalls) {
		for (const orExpr of call.ors) {
			assert.equal(orExpr.includes('id.in.('), false);
			assert.equal(orExpr.includes('host_group_id.in.('), false);
		}
		for (const [col, vals] of call.ins) {
			if (col === 'id' || col === 'host_group_id') {
				assert.ok(vals.length <= 100, `Expected .in(${col}) chunk <= 100, got ${vals.length}`);
			}
		}
	}
});

test('queryRideDirectoryPage and queryPublishedUpcomingRides deduplicate difficultyLevels and ridingDisciplines', async () => {
	const nowIso = '2026-12-01T00:00:00.000Z';
	const mvRows = [
		{
			id: 'mv-dup-tags',
			title: 'Friday Coffee Spin',
			slug: 'friday-coffee-spin',
			summary: 'Casual morning spin.',
			description: '',
			timezone: 'America/Phoenix',
			host_user_id: null,
			host_group_id: null,
			start_location_name: 'Tempe Town Lake',
			start_location_address: 'Tempe, AZ, US',
			start_latitude: 33.431,
			start_longitude: -111.94,
			next_occurrence_start: '2026-12-05T15:00:00.000Z',
			next_occurrence_end: '2026-12-05T17:00:00.000Z',
			recurrence_enabled: false,
			group_json: null,
			ride_details_json: { image_urls: [] },
			difficulty_levels_json: [
				{ id: 1, name: 'Casual' },
				{ id: 1, name: 'Casual' },
				{ id: 2, name: 'casual' }
			],
			riding_disciplines_json: [
				{ id: 10, name: 'Road' },
				{ id: 10, name: 'Road' },
				{ id: 11, name: 'Gravel' }
			]
		}
	];

	const mvSupabase = {
		from(table) {
			if (table === 'ride_difficulty_levels') {
				return {
					select() {
						return Promise.resolve({ data: CANONICAL_DIFFICULTY_ROWS, error: null });
					}
				};
			}
			assert.equal(table, 'ride_directory_upcoming_mv');
			/** @type {[number, number] | null} */
			let range = null;
			return {
				select() {
					return this;
				},
				gte() {
					return this;
				},
				or() {
					return this;
				},
				order() {
					return this;
				},
				range(from, to) {
					range = [from, to];
					return this;
				},
				then(resolve, reject) {
					const sliced = range ? mvRows.slice(range[0], range[1] + 1) : mvRows;
					return Promise.resolve({
						data: sliced,
						count: mvRows.length,
						error: null
					}).then(resolve, reject);
				}
			};
		}
	};

	const pageResult = await queryRideDirectoryPage(mvSupabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso,
		useMaterializedView: true
	});

	assert.equal(pageResult.rides.length, 1);
	assert.deepEqual(
		pageResult.rides[0].difficultyLevels.map((level) => level.name),
		['Casual']
	);
	assert.deepEqual(
		pageResult.rides[0].ridingDisciplines.map((disc) => disc.name),
		['Road', 'Gravel']
	);

	const fallbackActivities = [
		makeActivityRow(1, {
			id: 'ev-dup-tags',
			slug: 'ev-dup-tags',
			title: 'Fallback Duplicate Tags Ride',
			timezone: 'America/Phoenix',
			start_location_address: 'Tempe, AZ, US',
			next_occurrence_start: '2026-12-05T15:00:00.000Z',
			upcoming_occurrences: [
				{
					starts_at: '2026-12-05T15:00:00.000Z',
					ends_at: '2026-12-05T17:00:00.000Z',
					status: 'scheduled'
				}
			],
			difficulty_links: [
				{ level: { id: 1, name: 'Challenging' } },
				{ level: { id: 1, name: 'Challenging' } }
			],
			discipline_links: [
				{ discipline: { id: 10, name: 'MTB' } },
				{ discipline: { id: 10, name: 'MTB' } }
			]
		})
	];

	const fallbackSupabase = createRidesSupabaseMock({
		activities: fallbackActivities,
		difficultyLevels: CANONICAL_DIFFICULTY_ROWS
	});

	const fallbackResult = await queryPublishedUpcomingRides(fallbackSupabase, '', {
		nowIso,
		useMaterializedView: false
	});

	assert.equal(fallbackResult.data.length, 1);
	assert.deepEqual(
		fallbackResult.data[0].difficultyLevels.map((level) => level.name),
		['Challenging']
	);
	assert.deepEqual(
		fallbackResult.data[0].ridingDisciplines.map((disc) => disc.name),
		['MTB']
	);
});

test('tokenizeRideSearchQuery and PostgREST search builders handle multi-word queries, extra spaces, deduplication, punctuation escaping, and token caps', () => {
	assert.deepEqual(tokenizeRideSearchQuery(''), []);
	assert.deepEqual(tokenizeRideSearchQuery('   \t\n  '), []);
	assert.deepEqual(tokenizeRideSearchQuery('  Casual   phoenix\tCASUAL  '), ['Casual', 'phoenix']);
	assert.deepEqual(tokenizeRideSearchQuery('az phx'), ['az', 'phx']);

	// Token cap bounds long inputs to MAX_RIDE_SEARCH_TOKENS unique tokens
	const longQuery = 'one two three four five six seven eight nine ten eleven twelve one TWO';
	const cappedTokens = tokenizeRideSearchQuery(longQuery);
	assert.equal(cappedTokens.length, MAX_RIDE_SEARCH_TOKENS);
	assert.deepEqual(cappedTokens, ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']);

	// Single-word MV filter preserves backward-compatible comma-separated OR shape
	assert.equal(
		buildMaterializedViewSearchFilter('bike'),
		'search_text.ilike."%bike%",ride_details_json->>external_organizer_name.ilike."%bike%"'
	);

	// Multi-word MV filter AND-combines per-token OR clauses and escapes %, _, \, and "
	const escapedMvFilter = buildMaterializedViewSearchFilter('100% "no_drop" a\\b');
	assert.equal(
		escapedMvFilter,
		'and(' +
			'or(search_text.ilike."%100\\%%",ride_details_json->>external_organizer_name.ilike."%100\\%%"),' +
			'or(search_text.ilike."%\\"no\\_drop\\"%",ride_details_json->>external_organizer_name.ilike."%\\"no\\_drop\\"%"),' +
			'or(search_text.ilike."%a\\\\b%",ride_details_json->>external_organizer_name.ilike."%a\\\\b%")' +
			')'
	);

	// Activity text filter wraps multi-token clauses in and(or(...),or(...))
	const textFilter = buildActivityTextSearchFilter(['casual', 'phoenix']);
	assert.match(textFilter, /^and\(or\(title\.ilike\."%casual%"/);
	assert.match(textFilter, /or\(title\.ilike\."%phoenix%"/);

	// Scope + search combiner avoids redundant or(and(...)) wrapping for multi-token filters
	const combinedMulti = combinePostgrestScopeAndSearchFilter(
		'timezone.ilike.America/%',
		escapedMvFilter
	);
	assert.ok(combinedMulti.startsWith('and(or(timezone.ilike.America/%),and(or('));
	const combinedSingle = combinePostgrestScopeAndSearchFilter(
		'timezone.ilike.America/%',
		'search_text.ilike."%bike%"'
	);
	assert.equal(combinedSingle, 'and(or(timezone.ilike.America/%),or(search_text.ilike."%bike%"))');
});

test('multi-word cross-field queries return identical matches across MV and live fallback paths on /api/rides and /ride', async () => {
	const nowIso = '2026-11-20T00:00:00.000Z';

	/**
	 * Split a PostgREST argument list at top-level commas, respecting parentheses and quoted strings.
	 *
	 * @param {string} input
	 * @returns {string[]}
	 */
	function splitPostgrestArgs(input) {
		/** @type {string[]} */
		const parts = [];
		let depth = 0;
		let inQuotes = false;
		let escaped = false;
		let start = 0;
		for (let i = 0; i < input.length; i += 1) {
			const ch = input[i];
			if (escaped) {
				escaped = false;
				continue;
			}
			if (inQuotes) {
				if (ch === '\\') {
					escaped = true;
				} else if (ch === '"') {
					inQuotes = false;
				}
				continue;
			}
			if (ch === '"') {
				inQuotes = true;
			} else if (ch === '(') {
				depth += 1;
			} else if (ch === ')') {
				depth -= 1;
			} else if (ch === ',' && depth === 0) {
				parts.push(input.slice(start, i));
				start = i + 1;
			}
		}
		if (start < input.length) parts.push(input.slice(start));
		return parts;
	}

	/**
	 * Match a SQL ILIKE pattern (with `%`, `_`, and `\` escapes) case-insensitively.
	 *
	 * @param {unknown} value
	 * @param {string} rawPattern
	 * @returns {boolean}
	 */
	function matchesIlike(value, rawPattern) {
		const haystack = String(value ?? '').toLowerCase();
		let pattern = rawPattern;
		if (pattern.startsWith('"') && pattern.endsWith('"')) {
			pattern = pattern.slice(1, -1).replace(/\\"/g, '"');
		}
		let regexSrc = '^';
		for (let i = 0; i < pattern.length; i += 1) {
			const ch = pattern[i];
			if (ch === '\\' && i + 1 < pattern.length) {
				i += 1;
				regexSrc += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			} else if (ch === '%') {
				regexSrc += '[\\s\\S]*';
			} else if (ch === '_') {
				regexSrc += '[\\s\\S]';
			} else {
				regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			}
		}
		regexSrc += '$';
		return new RegExp(regexSrc, 'i').test(haystack);
	}

	/**
	 * Recursively evaluate a PostgREST `.or(...)` expression against a field getter.
	 *
	 * @param {string} expr
	 * @param {(col: string) => unknown} getField
	 * @param {'or' | 'and'} [mode='or']
	 * @returns {boolean}
	 */
	function evalPostgrestExpr(expr, getField, mode = 'or') {
		const items = splitPostgrestArgs(expr);
		/** @param {string} item */
		const evalItem = (item) => {
			if (item.startsWith('and(') && item.endsWith(')')) {
				return evalPostgrestExpr(item.slice(4, -1), getField, 'and');
			}
			if (item.startsWith('or(') && item.endsWith(')')) {
				return evalPostgrestExpr(item.slice(3, -1), getField, 'or');
			}
			const ilikeIdx = item.indexOf('.ilike.');
			if (ilikeIdx !== -1) {
				const col = item.slice(0, ilikeIdx);
				const pattern = item.slice(ilikeIdx + '.ilike.'.length);
				return matchesIlike(getField(col), pattern);
			}
			const eqIdx = item.indexOf('.eq.');
			if (eqIdx !== -1) {
				const col = item.slice(0, eqIdx);
				const expected = item.slice(eqIdx + '.eq.'.length);
				return String(getField(col) ?? '') === expected;
			}
			return true;
		};
		return mode === 'and' ? items.every(evalItem) : items.some(evalItem);
	}

	const difficultyLevels = [
		{ id: 1, name: 'Beginner', slug: 'beginner', sort_order: 10 },
		{ id: 2, name: 'Casual', slug: 'casual', sort_order: 20 },
		{ id: 3, name: 'Challenging', slug: 'challenging', sort_order: 30 }
	];
	const disciplines = [
		{ id: 10, name: 'Road', slug: 'road' },
		{ id: 11, name: 'Gravel', slug: 'gravel' },
		{ id: 12, name: 'MTB', slug: 'mtb' }
	];
	const groups = [
		{
			id: 'grp-phx',
			slug: 'phoenix-social-riders',
			name: 'Phoenix Social Riders',
			city: 'Phoenix',
			state_region: 'AZ',
			country: 'US'
		},
		{
			id: 'grp-denver',
			slug: 'front-range-gravel',
			name: 'Front Range Gravel',
			city: 'Denver',
			state_region: 'CO',
			country: 'US'
		}
	];

	const activities = [
		makeActivityRow(0, {
			id: 'ride-phx-casual-road',
			slug: 'phx-casual-road',
			title: 'Papago Morning Spin',
			summary: 'Friendly weekend loop in the desert',
			description: 'Meet by the ramada. 100% paved route.',
			timezone: 'America/Phoenix',
			host_group_id: 'grp-phx',
			group: groups[0],
			start_location_name: 'Papago Park',
			start_location_address: '625 N Galvin Pkwy, Phoenix, AZ 85008',
			ride_details: [
				{
					pace_notes: 'No-drop 14-16 mph',
					external_organizer_name: null,
					image_urls: []
				}
			],
			difficulty_links: [{ level: difficultyLevels[1] }],
			discipline_links: [{ discipline: disciplines[0] }]
		}),
		makeActivityRow(1, {
			id: 'ride-phx-challenging-gravel',
			slug: 'phx-challenging-gravel',
			title: 'South Mountain Dirt Loop',
			summary: 'Fast desert gravel miles',
			description: 'Bring 40mm tires and plenty of water.',
			timezone: 'America/Phoenix',
			host_group_id: null,
			group: null,
			start_location_name: 'Pima Canyon Trailhead',
			start_location_address: '4500 E Pima Canyon Rd, Phoenix, AZ 85044',
			ride_details: [
				{
					pace_notes: '18+ mph fast pace',
					external_organizer_name: 'Sonoran Gravel Collective',
					image_urls: []
				}
			],
			difficulty_links: [{ level: difficultyLevels[2] }],
			discipline_links: [{ discipline: disciplines[1] }]
		}),
		makeActivityRow(2, {
			id: 'ride-scottsdale-road',
			slug: 'scottsdale-road',
			title: 'McDowell Sunrise Tempo',
			summary: 'Smooth rollers along the McDowells',
			description: 'Steady group paceline.',
			timezone: 'America/Phoenix',
			host_group_id: null,
			group: null,
			start_location_name: 'DC Ranch Market Street',
			start_location_address: '20751 N Pima Rd, Scottsdale, AZ 85255',
			ride_details: [
				{
					pace_notes: '17-19 mph',
					external_organizer_name: 'Scottsdale Velo',
					image_urls: []
				}
			],
			difficulty_links: [{ level: difficultyLevels[2] }],
			discipline_links: [{ discipline: disciplines[0] }]
		}),
		makeActivityRow(3, {
			id: 'ride-tucson-gravel-casual',
			slug: 'tucson-gravel-casual',
			title: 'Rillito River Path Ramble',
			summary: 'Relaxed dirt canal cruise',
			description: '100% fun social ride with coffee stop.',
			timezone: 'America/Phoenix',
			host_group_id: null,
			group: null,
			start_location_name: 'Brandi Fenton Memorial Park',
			start_location_address: '3482 E River Rd, Tucson, AZ 85718',
			ride_details: [
				{
					pace_notes: 'No drop 12-14 mph',
					external_organizer_name: 'Old Pueblo Dirt',
					image_urls: []
				}
			],
			difficulty_links: [{ level: difficultyLevels[1] }],
			discipline_links: [{ discipline: disciplines[1] }]
		}),
		makeActivityRow(4, {
			id: 'ride-denver-casual-gravel',
			slug: 'denver-casual-gravel',
			title: 'Cherry Creek Coffee Roll',
			summary: 'Easy path spin',
			description: 'Social morning loop.',
			timezone: 'America/Denver',
			host_group_id: 'grp-denver',
			group: groups[1],
			start_location_name: 'Confluence Park',
			start_location_address: '2250 15th St, Denver, CO 80202',
			ride_details: [
				{
					pace_notes: 'No-drop 13 mph',
					external_organizer_name: null,
					image_urls: []
				}
			],
			difficulty_links: [{ level: difficultyLevels[1] }],
			discipline_links: [{ discipline: disciplines[1] }]
		})
	];

	const mvRows = activities.map((row) => ({
		id: row.id,
		title: row.title,
		slug: row.slug,
		summary: row.summary,
		description: row.description,
		timezone: row.timezone,
		host_user_id: row.host_user_id,
		host_group_id: row.host_group_id,
		start_location_name: row.start_location_name,
		start_location_address: row.start_location_address,
		start_latitude: row.start_latitude,
		start_longitude: row.start_longitude,
		next_occurrence_start: row.next_occurrence_start,
		next_occurrence_end: row.next_occurrence_end,
		recurrence_enabled: false,
		group_json: row.group,
		ride_details_json: row.ride_details[0],
		difficulty_levels_json: row.difficulty_links.map((entry) => entry.level),
		difficulty_keys: row.difficulty_links.map((entry) => entry.level.slug),
		riding_disciplines_json: row.discipline_links.map((entry) => entry.discipline),
		search_text: [
			row.title,
			row.summary,
			row.description,
			row.start_location_name,
			row.start_location_address,
			row.group?.name,
			row.ride_details[0]?.pace_notes,
			...row.difficulty_links.map((entry) => entry.level.name),
			...row.discipline_links.map((entry) => entry.discipline.name)
		]
			.filter(Boolean)
			.join(' ')
			.toLowerCase()
	}));

	/** @param {Record<string, any>} row @param {string} col */
	function getMvField(row, col) {
		if (col === 'ride_details_json->>external_organizer_name') {
			return row.ride_details_json?.external_organizer_name ?? '';
		}
		return row[col];
	}

	/**
	 * Build a Supabase mock that faithfully evaluates PostgREST `.or()` / `.ilike()` / `.in()`
	 * across `ride_directory_upcoming_mv` and all live fallback tables.
	 */
	const paritySupabase = {
		rpc() {
			return Promise.resolve({ data: [], error: null });
		},
		/** @param {string} table */
		from(table) {
			/** @type {Array<[string, any]>} */
			const eqs = [];
			/** @type {Array<[string, any[]]>} */
			const ins = [];
			/** @type {Array<[string, string]>} */
			const ilikes = [];
			/** @type {string[]} */
			const ors = [];
			/** @type {[number, number] | null} */
			let range = null;

			const builder = {
				select() {
					return builder;
				},
				eq(col, val) {
					eqs.push([col, val]);
					return builder;
				},
				is() {
					return builder;
				},
				in(col, vals) {
					ins.push([col, vals]);
					return builder;
				},
				ilike(col, val) {
					ilikes.push([col, val]);
					return builder;
				},
				or(expr) {
					ors.push(expr);
					return builder;
				},
				contains() {
					return builder;
				},
				gte() {
					return builder;
				},
				lte() {
					return builder;
				},
				order() {
					return builder;
				},
				limit() {
					return builder;
				},
				range(from, to) {
					range = [from, to];
					return builder;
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
								let rows = groups.slice();
								for (const [col, pat] of ilikes) {
									rows = rows.filter((g) => matchesIlike(g[col], pat));
								}
								for (const expr of ors) {
									rows = rows.filter((g) => evalPostgrestExpr(expr, (col) => g[col]));
								}
								return { data: rows, error: null };
							}
							if (table === 'ride_details') {
								let rows = activities.map((row) => ({
									activity_event_id: row.id,
									pace_notes: row.ride_details[0]?.pace_notes ?? null,
									external_organizer_name: row.ride_details[0]?.external_organizer_name ?? null
								}));
								for (const expr of ors) {
									rows = rows.filter((rd) => evalPostgrestExpr(expr, (col) => rd[col]));
								}
								return { data: rows, error: null };
							}
							if (table === 'activity_x_ride_difficulty_levels') {
								const diffIds = ins.find(([col]) => col === 'difficulty_level_id')?.[1];
								const actIds = ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (diffIds) {
									const allowed = new Set(diffIds);
									return {
										data: activities
											.filter((row) =>
												row.difficulty_links.some((entry) => allowed.has(entry.level.id))
											)
											.map((row) => ({ activity_event_id: row.id })),
										error: null
									};
								}
								if (actIds) {
									const allowed = new Set(actIds);
									return {
										data: activities
											.filter((row) => allowed.has(row.id))
											.flatMap((row) =>
												row.difficulty_links.map((entry) => ({
													activity_event_id: row.id,
													level: entry.level
												}))
											),
										error: null
									};
								}
								return { data: [], error: null };
							}
							if (table === 'activity_x_riding_disciplines') {
								const discIds = ins.find(([col]) => col === 'riding_discipline_id')?.[1];
								const actIds = ins.find(([col]) => col === 'activity_event_id')?.[1];
								if (discIds) {
									const allowed = new Set(discIds);
									return {
										data: activities
											.filter((row) =>
												row.discipline_links.some((entry) => allowed.has(entry.discipline.id))
											)
											.map((row) => ({ activity_event_id: row.id })),
										error: null
									};
								}
								if (actIds) {
									const allowed = new Set(actIds);
									return {
										data: activities
											.filter((row) => allowed.has(row.id))
											.flatMap((row) =>
												row.discipline_links.map((entry) => ({
													activity_event_id: row.id,
													discipline: entry.discipline
												}))
											),
										error: null
									};
								}
								return { data: [], error: null };
							}
							if (table === 'activity_recurrence_rules') {
								return { data: [], error: null };
							}
							if (table === 'ride_directory_upcoming_mv') {
								let rows = mvRows.slice();
								for (const expr of ors) {
									rows = rows.filter((row) =>
										evalPostgrestExpr(expr, (col) => getMvField(row, col))
									);
								}
								const [from, to] = range ?? [0, rows.length - 1];
								return {
									data: rows.slice(from, to + 1),
									count: rows.length,
									error: null
								};
							}
							if (table === 'activity_events') {
								let rows = activities.map((row) => ({ ...row }));
								for (const [col, vals] of ins) {
									const allowed = new Set(vals);
									rows = rows.filter((row) => allowed.has(row[col]));
								}
								for (const [col, val] of eqs) {
									if (col.includes('.')) continue;
									rows = rows.filter((row) => row[col] === val);
								}
								for (const expr of ors) {
									rows = rows.filter((row) => evalPostgrestExpr(expr, (col) => row[col]));
								}
								const [from, to] = range ?? [0, rows.length - 1];
								return {
									data: rows.slice(from, to + 1),
									count: rows.length,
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

	/** @type {Array<{ query: string; expectedIds: string[] }>} */
	const cases = [
		{ query: 'casual phoenix', expectedIds: ['ride-phx-casual-road'] },
		{ query: 'phoenix casual', expectedIds: ['ride-phx-casual-road'] },
		{ query: '   Casual   PHOENIX  casual  ', expectedIds: ['ride-phx-casual-road'] },
		{ query: 'road phoenix', expectedIds: ['ride-phx-casual-road'] },
		{
			query: 'gravel az',
			expectedIds: ['ride-phx-challenging-gravel', 'ride-tucson-gravel-casual']
		},
		{ query: 'no drop phoenix', expectedIds: ['ride-phx-casual-road'] },
		{ query: 'no-drop phoenix', expectedIds: ['ride-phx-casual-road'] },
		{ query: 'scottsdale road', expectedIds: ['ride-scottsdale-road'] },
		{ query: '100% gravel', expectedIds: ['ride-tucson-gravel-casual'] },
		{ query: 'sonoran gravel', expectedIds: ['ride-phx-challenging-gravel'] },
		{
			// 10 tokens: first 8 match ride-phx-casual-road, 9th & 10th ("nonexistent extra") are dropped by token cap
			query: 'papago morning spin friendly weekend loop phoenix casual nonexistent extra',
			expectedIds: ['ride-phx-casual-road']
		}
	];

	for (const { query, expectedIds } of cases) {
		const apiMv = await queryPublishedUpcomingRides(
			paritySupabase,
			new URLSearchParams({ search: query }),
			{ nowIso, useMaterializedView: true }
		);
		const apiFallback = await queryPublishedUpcomingRides(
			paritySupabase,
			new URLSearchParams({ search: query }),
			{ nowIso, useMaterializedView: false }
		);
		const pageMv = await queryRideDirectoryPage(paritySupabase, {
			url: new URL(`https://3fp.org/ride?q=${encodeURIComponent(query)}`),
			nowIso,
			useMaterializedView: true
		});
		const pageFallback = await queryRideDirectoryPage(paritySupabase, {
			url: new URL(`https://3fp.org/ride?q=${encodeURIComponent(query)}`),
			nowIso,
			useMaterializedView: false
		});

		const apiMvIds = apiMv.data.map((row) => row.id);
		const apiFallbackIds = apiFallback.data.map((row) => row.id);
		const pageMvIds = pageMv.rides.map((row) => row.id);
		const pageFallbackIds = pageFallback.rides.map((row) => row.id);

		assert.deepEqual(apiMvIds, expectedIds, `/api/rides MV mismatch for "${query}"`);
		assert.deepEqual(apiFallbackIds, expectedIds, `/api/rides fallback mismatch for "${query}"`);
		assert.deepEqual(pageMvIds, expectedIds, `/ride MV mismatch for "${query}"`);
		assert.deepEqual(pageFallbackIds, expectedIds, `/ride fallback mismatch for "${query}"`);
		assert.deepEqual(apiFallbackIds, apiMvIds, `API fallback != MV for "${query}"`);
		assert.deepEqual(pageFallbackIds, pageMvIds, `Page fallback != MV for "${query}"`);
	}
});

test('queryRideDirectoryPage probes difficulty options through the materialized view, not live tables', async () => {
	const tables = [];
	const rideRow = {
		id: 'ride-1',
		title: 'Sunday Road Ride',
		slug: 'sunday-road-ride',
		timezone: 'America/Phoenix',
		next_occurrence_start: '2026-12-06T15:00:00.000Z',
		difficulty_levels_json: [{ id: 2, name: 'Casual', slug: 'casual' }]
	};
	const supabase = {
		from(table) {
			tables.push(table);
			let contains = null;
			const builder = new Proxy(
				{},
				{
					get(_, method) {
						if (method === 'then') {
							let data = [];
							if (table === 'ride_difficulty_levels') {
								data = [
									{ id: 1, name: 'Beginner', slug: 'beginner' },
									{ id: 2, name: 'Casual', slug: 'casual' }
								];
							} else if (table === 'ride_directory_upcoming_mv') {
								data = contains && !contains.includes('casual') ? [] : [rideRow];
							}
							return (resolve) => resolve({ data, count: data.length, error: null });
						}
						return (...args) => {
							if (method === 'contains') contains = args[1];
							return builder;
						};
					}
				}
			);
			return builder;
		}
	};

	const result = await queryRideDirectoryPage(supabase, {
		url: new URL('https://3fp.org/ride'),
		nowIso: '2026-12-01T00:00:00.000Z',
		useMaterializedView: true
	});

	assert.deepEqual(result.difficultyOptions, ['Casual']);
	assert.equal(tables.includes('activity_events'), false);
});
