import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

/** @type {any} */
globalThis.__activitiesTestHarness = {
	requestSupabase: null,
	serviceSupabase: null,
	sessionUser: null,
	accessToken: null,
	sentEmails: [],
	hostGroups: []
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalizedSpecifier = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_test"; export const TURNSTILE_ENABLED = "false"; export const SUPABASE_SERVICE_ROLE_KEY = "service-role";'
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__activitiesTestHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__activitiesTestHarness.serviceSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: globalThis.__activitiesTestHarness.accessToken, user: globalThis.__activitiesTestHarness.sessionUser, verified: Boolean(globalThis.__activitiesTestHarness.sessionUser) });'
			};
		}
		if (normalizedSpecifier === '#lib/server/email') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const sendServerEmail = async (payload) => { globalThis.__activitiesTestHarness.sentEmails.push(payload); return { ok: true }; };'
			};
		}
		if (normalizedSpecifier === '#lib/server/hostGroupDirectory') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const loadHostGroupDirectory = async () => ({ hostGroups: globalThis.__activitiesTestHarness.hostGroups });'
			};
		}
		if (specifier.endsWith('.svelte')) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export default {};'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			return nextResolve(
				pathToFileURL(path.resolve('src/lib', `${specifier.slice(5)}.js`)).href,
				context
			);
		}
		return nextResolve(specifier, context);
	}
});

const { DEFAULT_RIDE_EMAIL_TEMPLATES } = await import('#lib/rides/constants');
const {
	buildOccurrenceView,
	loadRideById,
	loadRideBySlug,
	maintainRecurringRideOccurrences,
	syncActivityOccurrences
} = await import('./activities.js');
const { buildOccurrenceSchedule } = await import('./rideRecurrence.js');
const { buildOccurrenceSchedule: buildImportedOccurrenceSchedule } =
	await import('./ride-imports.js');
const { buildMicrositeRideWidgetRides, loadAllPublishedRides } = await import('./groupSites.js');
const { loadUpcomingRideRows } = await import('./memberships.js');
const { load: loadRideDetailPage } = await import('../../routes/ride/[slug]/+page.server.js');
const { load: loadRideManagePage } =
	await import('../../routes/ride/[slug]/manage/+page.server.js');
const { GET: getRideHosts } = await import('../../routes/api/rides/[rideId]/hosts/+server.js');
const { POST: claimRide } = await import('../../routes/api/rides/[slug]/claim/+server.js');
const { POST: rsvpRide } = await import('../../routes/api/rides/[rideId]/rsvp/+server.js');
const { PUT: updateRide } = await import('../../routes/api/rides/[rideId]/+server.js');
const { POST: runRideEmailsCron } = await import('../../routes/api/cron/ride-emails/+server.js');
const { GET: getAdminGroupsHealth } =
	await import('../../routes/api/admin/groups/health/+server.js');

/**
 * Builds an in-memory PostgREST-compatible mock Supabase client supporting joins,
 * inserts, updates, deletes, upserts, RPCs, and role-based `group_members` access checks.
 * @param {{
 *   role?: string,
 *   tables?: Record<string, any[]>,
 *   rpcs?: Record<string, any>,
 *   queryLog?: any[]
 * }} [options]
 */
function createInMemorySupabase({ role = 'anon', tables = {}, rpcs = {}, queryLog = [] } = {}) {
	/** @type {Record<string, any[]>} */
	const store = {
		activity_events: [...(tables.activity_events || [])],
		ride_details: [...(tables.ride_details || [])],
		activity_occurrences: [...(tables.activity_occurrences || [])],
		activity_recurrence_rules: [...(tables.activity_recurrence_rules || [])],
		activity_recurrence_exclusions: [...(tables.activity_recurrence_exclusions || [])],
		activity_x_ride_difficulty_levels: [...(tables.activity_x_ride_difficulty_levels || [])],
		activity_x_riding_disciplines: [...(tables.activity_x_riding_disciplines || [])],
		activity_rsvps: [...(tables.activity_rsvps || [])],
		activity_hosts: [...(tables.activity_hosts || [])],
		activity_email_templates: [...(tables.activity_email_templates || [])],
		activity_email_deliveries: [...(tables.activity_email_deliveries || [])],
		ride_difficulty_levels: [...(tables.ride_difficulty_levels || [])],
		riding_disciplines: [...(tables.riding_disciplines || [])],
		event_sponsorship_requests: [...(tables.event_sponsorship_requests || [])],
		group_members: [...(tables.group_members || [])],
		groups: [...(tables.groups || [])],
		profiles: [...(tables.profiles || [])],
		public_profiles: [...(tables.public_profiles || [])]
	};

	const getNestedValue = (row, col) => {
		if (!col.includes('.')) return row?.[col];
		const [head, ...rest] = col.split('.');
		return rest.reduce((acc, key) => acc?.[key], row?.[head]);
	};

	return {
		store,
		queryLog,
		async rpc(fnName, args) {
			queryLog.push({ type: 'rpc', role, fnName, args });
			const handler = rpcs[fnName];
			if (typeof handler === 'function') {
				return handler(args, { role, store });
			}
			if (handler !== undefined) return handler;
			if (fnName === 'list_public_ride_participants') {
				return { data: [], error: null };
			}
			return { data: false, error: null };
		},
		from(table) {
			/** @type {Record<string, any>} */
			const state = {
				role,
				table,
				columns: '*',
				selectOptions: undefined,
				filters: [],
				orders: [],
				referencedLimits: {},
				limitValue: null,
				rangeValue: null,
				op: 'select',
				payload: null,
				upsertOptions: null
			};

			const hydrateRow = (rawRow) => {
				const row = { ...rawRow };
				if (table === 'activity_recurrence_rules' && state.columns.includes('activity_events')) {
					const activity =
						store.activity_events.find((ev) => ev.id === row.activity_event_id) || null;
					row.activity = activity ? { ...activity } : null;
				}
				if (table === 'activity_events' && state.columns.includes('activity_occurrences')) {
					const isInner = state.columns.includes('activity_occurrences!inner');
					let occs = store.activity_occurrences
						.filter((occ) => occ.activity_event_id === row.id)
						.map((occ) => ({ ...occ }));
					for (const filter of state.filters) {
						if (!filter.col.startsWith('upcoming_occurrences.')) continue;
						const subCol = filter.col.slice('upcoming_occurrences.'.length);
						if (filter.kind === 'eq') occs = occs.filter((occ) => occ[subCol] === filter.val);
						if (filter.kind === 'gte') {
							const minMs = Date.parse(filter.val);
							occs = occs.filter((occ) => Date.parse(occ[subCol]) >= minMs);
						}
					}
					occs.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
					if (typeof state.referencedLimits.upcoming_occurrences === 'number') {
						occs = occs.slice(0, state.referencedLimits.upcoming_occurrences);
					}
					row.upcoming_occurrences = occs;
					if (isInner && occs.length === 0) return null;
				}
				return row;
			};

			const matchFilters = (row) => {
				for (const filter of state.filters) {
					if (filter.col.startsWith('upcoming_occurrences.')) continue;
					const val = getNestedValue(row, filter.col);
					if (filter.kind === 'eq' && val !== filter.val) return false;
					if (filter.kind === 'neq' && val === filter.val) return false;
					if (filter.kind === 'in' && !filter.val.includes(val)) return false;
					if (filter.kind === 'is' && val !== filter.val) return false;
					if (filter.kind === 'gte') {
						if (val == null || Date.parse(val) < Date.parse(filter.val)) return false;
					}
					if (filter.kind === 'lt') {
						if (val == null || Date.parse(val) >= Date.parse(filter.val)) return false;
					}
				}
				if (
					table === 'activity_recurrence_rules' &&
					state.columns.includes('activity_events!inner') &&
					!row.activity
				) {
					return false;
				}
				return true;
			};

			const execute = async (mode = 'many') => {
				queryLog.push({
					type: state.op,
					role,
					table,
					filters: [...state.filters]
				});

				if (table === 'group_members' && role !== 'service_role') {
					return {
						data: null,
						error: { code: '42501', message: 'permission denied for table group_members' }
					};
				}

				if (state.op === 'insert') {
					const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).filter(
						Boolean
					);
					const inserted = items.map((item, idx) => ({
						id: item.id || `${table}-${store[table].length + idx + 1}`,
						...item
					}));
					store[table].push(...inserted);
					return { data: mode === 'single' ? inserted[0] : inserted, error: null };
				}

				if (state.op === 'update') {
					const patch = state.payload && typeof state.payload === 'object' ? state.payload : {};
					const updated = [];
					store[table] = store[table].map((existing) => {
						if (!matchFilters(existing)) return existing;
						const next = { ...existing, ...patch };
						updated.push(next);
						return next;
					});
					return {
						data: mode === 'maybeSingle' || mode === 'single' ? updated[0] || null : updated,
						error: null
					};
				}

				if (state.op === 'upsert') {
					const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).filter(
						Boolean
					);
					const conflictCols = String(state.upsertOptions?.onConflict || 'id')
						.split(',')
						.map((col) => col.trim())
						.filter(Boolean);
					const upserted = [];
					for (const [idx, item] of items.entries()) {
						const existingIndex = store[table].findIndex((row) =>
							conflictCols.every((col) => row?.[col] !== undefined && row?.[col] === item?.[col])
						);
						if (existingIndex >= 0) {
							const next = { ...store[table][existingIndex], ...item };
							store[table][existingIndex] = next;
							upserted.push(next);
						} else {
							const created = {
								id: item.id || `${table}-${store[table].length + idx + 1}`,
								...item
							};
							store[table].push(created);
							upserted.push(created);
						}
					}
					return {
						data: mode === 'single' || mode === 'maybeSingle' ? (upserted[0] ?? null) : upserted,
						error: null
					};
				}

				if (state.op === 'delete') {
					const deleted = [];
					store[table] = store[table].filter((existing) => {
						if (!matchFilters(existing)) return true;
						deleted.push(existing);
						return false;
					});
					if (table === 'activity_email_templates' && deleted.length) {
						const deletedIds = new Set(deleted.map((row) => row.id));
						store.activity_email_deliveries = store.activity_email_deliveries.filter(
							(delivery) => !deletedIds.has(delivery.template_id)
						);
					}
					if (table === 'activity_rsvps' && deleted.length) {
						const deletedRsvpIds = new Set(deleted.map((row) => row.id));
						store.activity_email_deliveries = store.activity_email_deliveries.filter(
							(delivery) => !deletedRsvpIds.has(delivery.activity_rsvp_id)
						);
					}
					return { data: deleted, error: null };
				}

				let rows = (store[table] || []).map(hydrateRow).filter(Boolean).filter(matchFilters);
				for (const ord of state.orders) {
					if (ord.opts?.referencedTable) continue;
					const dir = ord.opts?.ascending === false ? -1 : 1;
					rows.sort(
						(a, b) => String(a?.[ord.col] ?? '').localeCompare(String(b?.[ord.col] ?? '')) * dir
					);
				}
				const totalCount = rows.length;
				if (state.rangeValue) {
					const [from, to] = state.rangeValue;
					rows = rows.slice(from, to + 1);
				} else if (typeof state.limitValue === 'number') {
					rows = rows.slice(0, state.limitValue);
				}
				if (mode === 'maybeSingle' || mode === 'single') {
					return { data: rows[0] ?? null, error: null };
				}
				return {
					data: state.selectOptions?.head ? null : rows,
					count: state.selectOptions?.count === 'exact' ? totalCount : null,
					error: null
				};
			};

			const builder = {
				select(columns = '*', options) {
					state.columns = String(columns);
					state.selectOptions = options;
					return builder;
				},
				insert(payload) {
					state.op = 'insert';
					state.payload = payload;
					return builder;
				},
				update(payload) {
					state.op = 'update';
					state.payload = payload;
					return builder;
				},
				upsert(payload, options) {
					state.op = 'upsert';
					state.payload = payload;
					state.upsertOptions = options || null;
					return builder;
				},
				delete() {
					state.op = 'delete';
					return builder;
				},
				eq(col, val) {
					state.filters.push({ kind: 'eq', col, val });
					return builder;
				},
				neq(col, val) {
					state.filters.push({ kind: 'neq', col, val });
					return builder;
				},
				in(col, val) {
					state.filters.push({ kind: 'in', col, val });
					return builder;
				},
				is(col, val) {
					state.filters.push({ kind: 'is', col, val });
					return builder;
				},
				gte(col, val) {
					state.filters.push({ kind: 'gte', col, val });
					return builder;
				},
				lt(col, val) {
					state.filters.push({ kind: 'lt', col, val });
					return builder;
				},
				order(col, opts) {
					state.orders.push({ col, opts });
					return builder;
				},
				limit(n, opts) {
					if (opts?.referencedTable) {
						state.referencedLimits[opts.referencedTable] = n;
						return builder;
					}
					state.limitValue = n;
					return builder;
				},
				range(from, to) {
					state.rangeValue = [from, to];
					return builder;
				},
				maybeSingle() {
					return execute('maybeSingle');
				},
				single() {
					return execute('single');
				},
				then(onFulfilled, onRejected) {
					return execute('many').then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

test('buildOccurrenceSchedule anchors open-ended horizons to max(now, starts_at) + 18 months in activities and ride-imports', () => {
	const activity = {
		starts_at: '2025-01-07T01:30:00.000Z',
		ends_at: '2025-01-07T03:30:00.000Z'
	};
	const rule = {
		frequency: 'weekly',
		interval_count: 1,
		by_weekdays: [2],
		by_set_positions: [],
		starts_on: '2025-01-07',
		until_on: null
	};
	const now = new Date('2026-11-28T12:00:00.000Z');

	const activitySchedule = buildOccurrenceSchedule(activity, rule, [], { now });
	const importSchedule = buildImportedOccurrenceSchedule(activity, rule, [], { now });

	const lastActivityStart = activitySchedule.at(-1)?.starts_at ?? '';
	const lastImportStart = importSchedule.at(-1)?.starts_at ?? '';

	// 18 months ahead of 2026-11-28 reaches May 2028 (whereas starts_at + 18 months would have stopped in July 2026)
	assert.ok(
		lastActivityStart >= '2028-05-20T00:00:00.000Z',
		`Expected schedule to extend into May 2028, got ${lastActivityStart}`
	);
	assert.equal(lastImportStart, lastActivityStart);

	// Future starts_at later than now still anchors to starts_at + 18 months
	const futureActivity = {
		starts_at: '2027-06-01T01:30:00.000Z',
		ends_at: '2027-06-01T03:30:00.000Z'
	};
	const futureRule = { ...rule, starts_on: '2027-06-01' };
	const futureSchedule = buildOccurrenceSchedule(futureActivity, futureRule, [], { now });
	assert.ok((futureSchedule.at(-1)?.starts_at ?? '') >= '2028-11-25T00:00:00.000Z');
});

test('activities and ride-imports share buildOccurrenceSchedule across DST transitions, evening rollovers, and exclusions', () => {
	assert.equal(buildImportedOccurrenceSchedule, buildOccurrenceSchedule);

	// DST spring-forward: weekly 8:00 AM America/Los_Angeles (16:00Z -> 15:00Z)
	const springActivity = {
		starts_at: '2026-03-01T16:00:00.000Z',
		ends_at: '2026-03-01T18:00:00.000Z',
		timezone: 'America/Los_Angeles'
	};
	const springRule = {
		frequency: 'weekly',
		interval_count: 1,
		by_weekdays: [7],
		by_set_positions: [],
		starts_on: '2026-03-01',
		until_on: '2026-03-15'
	};
	const springActivitySchedule = buildOccurrenceSchedule(springActivity, springRule, []);
	const springImportSchedule = buildImportedOccurrenceSchedule(springActivity, springRule, []);
	assert.deepEqual(springImportSchedule, springActivitySchedule);
	assert.deepEqual(
		springImportSchedule.map((item) => item.starts_at),
		['2026-03-01T16:00:00.000Z', '2026-03-08T15:00:00.000Z', '2026-03-15T15:00:00.000Z']
	);

	// DST fall-back: weekly 8:00 AM America/Los_Angeles (15:00Z -> 16:00Z)
	const fallActivity = {
		starts_at: '2026-10-25T15:00:00.000Z',
		ends_at: '2026-10-25T17:00:00.000Z',
		timezone: 'America/Los_Angeles'
	};
	const fallRule = {
		frequency: 'weekly',
		interval_count: 1,
		by_weekdays: [7],
		by_set_positions: [],
		starts_on: '2026-10-25',
		until_on: '2026-11-08'
	};
	const fallActivitySchedule = buildOccurrenceSchedule(fallActivity, fallRule, []);
	const fallImportSchedule = buildImportedOccurrenceSchedule(fallActivity, fallRule, []);
	assert.deepEqual(fallImportSchedule, fallActivitySchedule);
	assert.deepEqual(
		fallImportSchedule.map((item) => item.starts_at),
		['2026-10-25T15:00:00.000Z', '2026-11-01T16:00:00.000Z', '2026-11-08T16:00:00.000Z']
	);

	// Evening UTC-midnight rollover + exclusion date: Tuesday 6:00 PM America/Phoenix (Wed 01:00Z)
	const eveningActivity = {
		starts_at: '2026-11-04T01:00:00.000Z',
		ends_at: '2026-11-04T03:00:00.000Z',
		timezone: 'America/Phoenix'
	};
	const eveningRule = {
		frequency: 'weekly',
		interval_count: 1,
		by_weekdays: [2],
		by_set_positions: [],
		starts_on: '2026-11-03',
		until_on: '2026-11-17'
	};
	const exclusions = [{ starts_on: '2026-11-10', ends_on: '2026-11-10' }];
	const eveningActivitySchedule = buildOccurrenceSchedule(eveningActivity, eveningRule, exclusions);
	const eveningImportSchedule = buildImportedOccurrenceSchedule(
		eveningActivity,
		eveningRule,
		exclusions
	);
	assert.deepEqual(eveningImportSchedule, eveningActivitySchedule);
	assert.deepEqual(
		eveningImportSchedule.map((item) => item.starts_at),
		['2026-11-04T01:00:00.000Z', '2026-11-18T01:00:00.000Z']
	);
});

test('syncActivityOccurrences with cutoffStart ignores past schedule entries and keeps historical occurrences intact', async () => {
	const supabase = createInMemorySupabase({
		role: 'service_role',
		tables: {
			activity_events: [
				{
					id: 'ride-1',
					activity_type: 'ride',
					status: 'published',
					starts_at: '2026-11-10T01:30:00.000Z',
					ends_at: '2026-11-10T03:30:00.000Z',
					next_occurrence_start: '2026-11-10T01:30:00.000Z',
					next_occurrence_end: '2026-11-10T03:30:00.000Z'
				}
			],
			activity_occurrences: [
				{
					id: 'occ-past',
					activity_event_id: 'ride-1',
					starts_at: '2026-11-10T01:30:00.000Z',
					ends_at: '2026-11-10T03:30:00.000Z',
					status: 'scheduled',
					is_generated: true
				}
			]
		}
	});

	await syncActivityOccurrences(
		supabase,
		'ride-1',
		[
			{
				starts_at: '2026-11-10T01:30:00.000Z',
				ends_at: '2026-11-10T03:30:00.000Z'
			},
			{
				starts_at: '2026-12-08T01:30:00.000Z',
				ends_at: '2026-12-08T03:30:00.000Z'
			}
		],
		{ cutoffStart: /** @type {any} */ ('2026-11-28T00:00:00.000Z') }
	);

	// Past row must not be duplicated; only the future entry should be inserted
	assert.equal(supabase.store.activity_occurrences.length, 2);
});

test('syncActivityOccurrences aligns cutoffStart to venue day start so earlier same-day recurring times reuse existing occurrences and keep prior dates intact', async () => {
	const supabase = createInMemorySupabase({
		role: 'service_role',
		tables: {
			activity_events: [
				{
					id: 'ride-same-day',
					activity_type: 'ride',
					status: 'published',
					timezone: 'America/Phoenix',
					starts_at: '2026-12-12T13:30:00.000Z',
					ends_at: '2026-12-12T15:30:00.000Z',
					next_occurrence_start: '2026-12-12T15:00:00.000Z',
					next_occurrence_end: '2026-12-12T17:00:00.000Z'
				}
			],
			activity_occurrences: [
				{
					// Dec 11 11:00 PM America/Phoenix (prior venue date, even though UTC date is Dec 12)
					id: 'occ-prior-day-late',
					activity_event_id: 'ride-same-day',
					starts_at: '2026-12-12T06:00:00.000Z',
					ends_at: '2026-12-12T08:00:00.000Z',
					status: 'scheduled',
					is_generated: true
				},
				{
					// Existing generated occurrence earlier on the Dec 12 cutoff date (6:30 AM America/Phoenix)
					id: 'occ-cutoff-earlier',
					activity_event_id: 'ride-same-day',
					starts_at: '2026-12-12T13:30:00.000Z',
					ends_at: '2026-12-12T15:30:00.000Z',
					status: 'cancelled',
					is_generated: true
				},
				{
					// Previous 8:00 AM America/Phoenix occurrence on the Dec 12 cutoff date
					id: 'occ-cutoff-old',
					activity_event_id: 'ride-same-day',
					starts_at: '2026-12-12T15:00:00.000Z',
					ends_at: '2026-12-12T17:00:00.000Z',
					status: 'scheduled',
					is_generated: true
				},
				{
					// Previous 8:00 AM America/Phoenix occurrence on Dec 19
					id: 'occ-next-old',
					activity_event_id: 'ride-same-day',
					starts_at: '2026-12-19T15:00:00.000Z',
					ends_at: '2026-12-19T17:00:00.000Z',
					status: 'scheduled',
					is_generated: true
				}
			]
		}
	});

	await syncActivityOccurrences(
		supabase,
		'ride-same-day',
		[
			{
				starts_at: '2026-12-12T13:30:00.000Z',
				ends_at: '2026-12-12T15:30:00.000Z'
			},
			{
				starts_at: '2026-12-19T13:30:00.000Z',
				ends_at: '2026-12-19T15:30:00.000Z'
			}
		],
		{
			cutoffStart: '2026-12-12T15:00:00.000Z',
			timezone: 'America/Phoenix'
		}
	);

	const rows = supabase.store.activity_occurrences;
	assert.equal(rows.length, 5);

	const priorDayRow = rows.find((row) => row.id === 'occ-prior-day-late');
	assert.equal(priorDayRow?.status, 'scheduled');

	const reusedEarlierRows = rows.filter((row) => row.starts_at === '2026-12-12T13:30:00.000Z');
	assert.equal(reusedEarlierRows.length, 1);
	assert.equal(reusedEarlierRows[0]?.id, 'occ-cutoff-earlier');
	assert.equal(reusedEarlierRows[0]?.status, 'scheduled');

	const oldCutoffRow = rows.find((row) => row.id === 'occ-cutoff-old');
	assert.equal(oldCutoffRow?.status, 'cancelled');

	const oldNextRow = rows.find((row) => row.id === 'occ-next-old');
	assert.equal(oldNextRow?.status, 'cancelled');

	const newNextRow = rows.find((row) => row.starts_at === '2026-12-19T13:30:00.000Z');
	assert.equal(newNextRow?.status, 'scheduled');
	assert.ok(supabase.store.activity_events[0]?.next_occurrence_start);
});

test('ten-minute ride-emails cron extends open-ended recurring series 18 months ahead, preserves cancelled rows, and syncs stale next_occurrence_start', async () => {
	const now = new Date();
	const pastStart = '2025-05-06T01:30:00.000Z';
	const pastEnd = '2025-05-06T03:30:00.000Z';

	// Compute the first two upcoming weekly occurrences so we can mark the first as host-cancelled
	const openRule = {
		activity_event_id: 'ride-open-series',
		frequency: 'weekly',
		interval_count: 1,
		by_weekdays: [2],
		by_set_positions: [],
		starts_on: '2025-05-06',
		until_on: null
	};
	const expectedFuture = buildOccurrenceSchedule(
		{ starts_at: pastStart, ends_at: pastEnd },
		openRule,
		[],
		{ now }
	).filter((occ) => Date.parse(occ.starts_at) >= now.getTime());

	const firstFuture = expectedFuture[0];
	const secondFuture = expectedFuture[1];
	const standaloneFutureStart = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000).toISOString();
	const standaloneFutureEnd = new Date(
		now.getTime() + 5 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();

	const serviceSupabase = createInMemorySupabase({
		role: 'service_role',
		rpcs: {
			verify_internal_cron_secret: ({ secret_name, provided_secret }) => ({
				data: secret_name === 'ride_emails' && provided_secret === 'valid-cron-secret',
				error: null
			})
		},
		tables: {
			activity_events: [
				{
					id: 'ride-open-series',
					activity_type: 'ride',
					status: 'published',
					title: 'TIP Ride',
					slug: 'tip-ride-2',
					starts_at: pastStart,
					ends_at: pastEnd,
					next_occurrence_start: pastStart,
					next_occurrence_end: pastEnd
				},
				{
					id: 'ride-bounded-stale',
					activity_type: 'ride',
					status: 'published',
					title: 'Bounded Winter Series',
					slug: 'bounded-winter-series',
					starts_at: pastStart,
					ends_at: pastEnd,
					next_occurrence_start: pastStart,
					next_occurrence_end: pastEnd
				}
			],
			activity_recurrence_rules: [openRule],
			activity_occurrences: [
				{
					id: 'occ-open-past',
					activity_event_id: 'ride-open-series',
					starts_at: pastStart,
					ends_at: pastEnd,
					status: 'scheduled',
					is_generated: true
				},
				{
					id: 'occ-open-cancelled',
					activity_event_id: 'ride-open-series',
					starts_at: firstFuture.starts_at,
					ends_at: firstFuture.ends_at,
					status: 'cancelled',
					is_generated: true
				},
				{
					id: 'occ-bounded-future',
					activity_event_id: 'ride-bounded-stale',
					starts_at: standaloneFutureStart,
					ends_at: standaloneFutureEnd,
					status: 'scheduled',
					is_generated: true
				}
			],
			activity_email_templates: []
		}
	});

	globalThis.__activitiesTestHarness.serviceSupabase = serviceSupabase;

	const response = await runRideEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/ride-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': 'valid-cron-secret' }
			}),
			fetch
		})
	);

	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.data.extendedSeries, 1);
	assert.equal(body.data.insertedOccurrences, expectedFuture.length - 1);
	assert.equal(body.data.syncedNextOccurrences, 2);

	// Cancelled future occurrence remains cancelled and is skipped when syncing next_occurrence_start
	const cancelledRow = serviceSupabase.store.activity_occurrences.find(
		(occ) => occ.id === 'occ-open-cancelled'
	);
	assert.equal(cancelledRow?.status, 'cancelled');

	const updatedOpenSeries = serviceSupabase.store.activity_events.find(
		(ev) => ev.id === 'ride-open-series'
	);
	assert.equal(updatedOpenSeries?.next_occurrence_start, secondFuture.starts_at);
	assert.equal(updatedOpenSeries?.next_occurrence_end, secondFuture.ends_at);

	// Horizon reaches ~18 months ahead of now
	const openSeriesOccurrences = serviceSupabase.store.activity_occurrences
		.filter((occ) => occ.activity_event_id === 'ride-open-series' && occ.status === 'scheduled')
		.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
	const seventeenMonthsAheadMs = now.getTime() + 510 * 24 * 60 * 60 * 1000;
	assert.ok(Date.parse(openSeriesOccurrences.at(-1).starts_at) >= seventeenMonthsAheadMs);

	// Bounded stale ride also had next_occurrence_start synced
	const updatedBounded = serviceSupabase.store.activity_events.find(
		(ev) => ev.id === 'ride-bounded-stale'
	);
	assert.equal(updatedBounded?.next_occurrence_start, standaloneFutureStart);
	assert.equal(updatedBounded?.next_occurrence_end, standaloneFutureEnd);
});

test('anonymous GET to /ride/[slug] and /api/rides/[rideId]/hosts returns HTTP 200 with groupManagers: [] and never queries group_members', async () => {
	const clubRideFixtures = {
		activity_events: [
			{
				id: 'ride-club-1',
				activity_type: 'ride',
				status: 'published',
				title: 'TIP Ride',
				slug: 'tip-ride-2',
				host_group_id: 'group-tbag',
				host_user_id: null,
				starts_at: '2026-03-19T01:30:00.000Z',
				ends_at: '2026-03-19T03:30:00.000Z',
				next_occurrence_start: '2026-03-19T01:30:00.000Z',
				next_occurrence_end: '2026-03-19T03:30:00.000Z',
				group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group', name: 'TBAG' }
			}
		],
		ride_details: [{ activity_event_id: 'ride-club-1', participant_visibility: 'public' }],
		activity_occurrences: [
			{
				id: 'occ-future-1',
				activity_event_id: 'ride-club-1',
				starts_at: '2026-12-03T01:30:00.000Z',
				ends_at: '2026-12-03T03:30:00.000Z',
				status: 'scheduled'
			}
		],
		activity_hosts: [
			{ activity_event_id: 'ride-club-1', user_id: 'host-1', created_at: '2026-01-01' }
		],
		public_profiles: [
			{ user_id: 'host-1', full_name: 'Alex Rider' },
			{ user_id: 'mgr-1', full_name: 'Club Admin' }
		],
		profiles: [
			{ user_id: 'host-1', full_name: 'Alex Rider', email: 'alex@example.com' },
			{ user_id: 'mgr-1', full_name: 'Club Admin', email: 'admin@tbag.org' }
		],
		group_members: [{ group_id: 'group-tbag', user_id: 'mgr-1', role: 'owner' }]
	};

	/** @type {any[]} */
	const anonQueryLog = [];
	/** @type {any[]} */
	const serviceQueryLog = [];
	const anonSupabase = createInMemorySupabase({
		role: 'anon',
		tables: clubRideFixtures,
		queryLog: anonQueryLog
	});
	const serviceSupabase = createInMemorySupabase({
		role: 'service_role',
		tables: clubRideFixtures,
		queryLog: serviceQueryLog
	});

	globalThis.__activitiesTestHarness.requestSupabase = anonSupabase;
	globalThis.__activitiesTestHarness.serviceSupabase = serviceSupabase;
	globalThis.__activitiesTestHarness.sessionUser = null;
	globalThis.__activitiesTestHarness.accessToken = null;

	const pageData = await loadRideDetailPage(
		/** @type {any} */ ({
			params: { slug: 'tip-ride-2' },
			cookies: {},
			setHeaders: () => {}
		})
	);
	assert.equal(pageData.ride.activity.slug, 'tip-ride-2');
	assert.deepEqual(pageData.ride.groupManagers, []);
	assert.equal(pageData.ride.hosts.length, 1);
	const hostProfile = pageData.ride.hosts[0]?.profile ?? null;
	assert.notEqual(hostProfile, null);
	assert.equal(hostProfile?.fullName ?? null, 'Alex Rider');
	assert.equal(hostProfile?.email ?? null, null);

	const hostsResponse = await getRideHosts(
		/** @type {any} */ ({
			params: { rideId: 'ride-club-1' },
			cookies: {}
		})
	);
	assert.equal(hostsResponse.status, 200);
	const hostsPayload = await hostsResponse.json();
	assert.deepEqual(hostsPayload.data.groupManagers, []);
	assert.equal(hostsPayload.data.hosts.length, 1);

	assert.equal(
		anonQueryLog.some((q) => q.table === 'group_members'),
		false
	);
	assert.equal(
		serviceQueryLog.some((q) => q.table === 'group_members'),
		false
	);
});

test('authenticated non-managers get groupManagers: [] while verified managers receive groupManagers via service client on /ride/[slug]/manage and /api/rides/[rideId]/hosts', async () => {
	const clubRideFixtures = {
		activity_events: [
			{
				id: 'ride-club-1',
				activity_type: 'ride',
				status: 'published',
				title: 'TIP Ride',
				slug: 'tip-ride-2',
				host_group_id: 'group-tbag',
				host_user_id: null,
				starts_at: '2026-03-19T01:30:00.000Z',
				ends_at: '2026-03-19T03:30:00.000Z',
				next_occurrence_start: '2026-12-03T01:30:00.000Z',
				next_occurrence_end: '2026-12-03T03:30:00.000Z',
				group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group', name: 'TBAG' }
			}
		],
		ride_details: [{ activity_event_id: 'ride-club-1', participant_visibility: 'public' }],
		activity_occurrences: [
			{
				id: 'occ-future-1',
				activity_event_id: 'ride-club-1',
				starts_at: '2026-12-03T01:30:00.000Z',
				ends_at: '2026-12-03T03:30:00.000Z',
				status: 'scheduled'
			}
		],
		activity_hosts: [],
		public_profiles: [{ user_id: 'mgr-1', full_name: 'Club Admin' }],
		profiles: [{ user_id: 'mgr-1', full_name: 'Club Admin', email: 'admin@tbag.org' }],
		group_members: [{ group_id: 'group-tbag', user_id: 'mgr-1', role: 'owner' }]
	};

	// Case 1: Authenticated non-manager (`can_manage_activity` returns false)
	/** @type {any[]} */
	const nonManagerQueryLog = [];
	/** @type {any[]} */
	const serviceLogForNonManager = [];
	globalThis.__activitiesTestHarness.requestSupabase = createInMemorySupabase({
		role: 'authenticated',
		tables: clubRideFixtures,
		rpcs: { can_manage_activity: () => ({ data: false, error: null }) },
		queryLog: nonManagerQueryLog
	});
	globalThis.__activitiesTestHarness.serviceSupabase = createInMemorySupabase({
		role: 'service_role',
		tables: clubRideFixtures,
		queryLog: serviceLogForNonManager
	});
	globalThis.__activitiesTestHarness.sessionUser = { id: 'regular-rider-1' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-regular';

	const nonManagerHostsRes = await getRideHosts(
		/** @type {any} */ ({
			params: { rideId: 'ride-club-1' },
			cookies: {}
		})
	);
	assert.equal(nonManagerHostsRes.status, 200);
	const nonManagerHostsBody = await nonManagerHostsRes.json();
	assert.deepEqual(nonManagerHostsBody.data.groupManagers, []);
	assert.equal(
		serviceLogForNonManager.some((q) => q.table === 'group_members'),
		false
	);

	// Case 2: Authenticated manager (`can_manage_activity` returns true)
	/** @type {any[]} */
	const managerRequestLog = [];
	/** @type {any[]} */
	const managerServiceLog = [];
	globalThis.__activitiesTestHarness.requestSupabase = createInMemorySupabase({
		role: 'authenticated',
		tables: clubRideFixtures,
		rpcs: { can_manage_activity: () => ({ data: true, error: null }) },
		queryLog: managerRequestLog
	});
	globalThis.__activitiesTestHarness.serviceSupabase = createInMemorySupabase({
		role: 'service_role',
		tables: clubRideFixtures,
		queryLog: managerServiceLog
	});
	globalThis.__activitiesTestHarness.sessionUser = { id: 'mgr-1', email: 'admin@tbag.org' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-manager';

	const managerHostsRes = await getRideHosts(
		/** @type {any} */ ({
			params: { rideId: 'ride-club-1' },
			cookies: {}
		})
	);
	assert.equal(managerHostsRes.status, 200);
	const managerHostsBody = await managerHostsRes.json();
	assert.deepEqual(managerHostsBody.data.groupManagers, [
		{
			userId: 'mgr-1',
			role: 'owner',
			profile: {
				userId: 'mgr-1',
				fullName: 'Club Admin',
				email: null
			}
		}
	]);

	const managePageData = await loadRideManagePage(
		/** @type {any} */ ({
			params: { slug: 'tip-ride-2' },
			cookies: {}
		})
	);
	assert.deepEqual(managePageData.ride.groupManagers, [
		{
			userId: 'mgr-1',
			role: 'owner',
			profile: {
				userId: 'mgr-1',
				fullName: 'Club Admin',
				email: 'admin@tbag.org'
			}
		}
	]);
	// Request client never touched group_members; service client executed the group_members lookup
	assert.equal(
		managerRequestLog.some((q) => q.table === 'group_members'),
		false
	);
	assert.equal(
		managerServiceLog.some((q) => q.table === 'group_members'),
		true
	);

	// Case 3: Pending sponsorship preview on /ride/[slug] resolves real #lib/server/eventSponsorships exports and redacts host/manager PII
	const draftPreviewFixtures = {
		activity_events: [
			{
				id: 'ride-draft-preview',
				activity_type: 'ride',
				status: 'draft',
				title: 'Pending Club Ride',
				slug: 'pending-club-ride',
				host_group_id: null,
				host_user_id: 'organizer-1',
				created_by_user_id: 'organizer-1',
				contact_email: 'organizer@example.com',
				contact_phone: '555-0100',
				starts_at: '2026-12-10T01:30:00.000Z',
				ends_at: '2026-12-10T03:30:00.000Z',
				next_occurrence_start: '2026-12-10T01:30:00.000Z',
				next_occurrence_end: '2026-12-10T03:30:00.000Z'
			}
		],
		ride_details: [{ activity_event_id: 'ride-draft-preview', participant_visibility: 'public' }],
		activity_occurrences: [
			{
				id: 'occ-draft-1',
				activity_event_id: 'ride-draft-preview',
				starts_at: '2026-12-10T01:30:00.000Z',
				ends_at: '2026-12-10T03:30:00.000Z',
				status: 'scheduled'
			}
		],
		activity_hosts: [
			{ activity_event_id: 'ride-draft-preview', user_id: 'organizer-1', created_at: '2026-01-01' },
			{
				activity_event_id: 'ride-draft-preview',
				user_id: 'redacted-host',
				created_at: '2026-01-02'
			}
		],
		public_profiles: [{ user_id: 'organizer-1', full_name: 'Organizer One' }],
		profiles: [
			{
				user_id: 'organizer-1',
				full_name: 'Organizer One',
				email: 'organizer@example.com',
				admin: false
			},
			{ user_id: 'mgr-1', full_name: 'Club Admin', email: 'admin@tbag.org', admin: false }
		],
		groups: [
			{
				id: 'group-tbag',
				slug: 'tempe-bicycle-action-group',
				name: 'TBAG',
				city: 'Tempe',
				state_region: 'AZ'
			}
		],
		group_members: [{ group_id: 'group-tbag', user_id: 'mgr-1', role: 'owner' }],
		event_sponsorship_requests: [
			{
				id: 'req-preview-1',
				activity_event_id: 'ride-draft-preview',
				volunteer_event_id: null,
				group_id: 'group-tbag',
				requester_user_id: 'organizer-1',
				status: 'pending',
				message: 'Please sponsor our ride',
				created_at: '2026-11-29T00:00:00.000Z',
				updated_at: '2026-11-29T00:00:00.000Z'
			}
		]
	};

	globalThis.__activitiesTestHarness.requestSupabase = createInMemorySupabase({
		role: 'authenticated',
		tables: { ...draftPreviewFixtures, activity_events: [] }
	});
	globalThis.__activitiesTestHarness.serviceSupabase = createInMemorySupabase({
		role: 'service_role',
		tables: draftPreviewFixtures
	});
	globalThis.__activitiesTestHarness.sessionUser = { id: 'mgr-1', email: 'admin@tbag.org' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-manager';

	const previewPageData = await loadRideDetailPage(
		/** @type {any} */ ({
			params: { slug: 'pending-club-ride' },
			cookies: {},
			setHeaders: () => {}
		})
	);
	assert.equal(previewPageData.isSponsorshipPreview, true);
	assert.equal(previewPageData.canManage, false);
	assert.deepEqual(previewPageData.ride.groupManagers, []);
	assert.equal(previewPageData.ride.activity.contact_email, null);
	assert.equal(previewPageData.ride.hosts.length, 2);
	assert.equal(previewPageData.ride.hosts[0]?.profile?.fullName ?? null, 'Organizer One');
	assert.equal(previewPageData.ride.hosts[0]?.profile?.email ?? null, null);
	assert.equal(previewPageData.ride.hosts[1]?.profile?.fullName ?? null, null);
	assert.equal(previewPageData.ride.hosts[1]?.profile?.email ?? null, null);
});

test('groupSites filters microsite rides by host scope before slicing and memberships/admin health resolve upcoming rides from activity_occurrences', async () => {
	// 1. Microsite host_scope='group_only' keeps club rides even when 30 earlier community rides exist
	const otherCommunityRides = Array.from({ length: 30 }, (_, index) => ({
		id: `community-${index + 1}`,
		slug: `community-${index + 1}`,
		title: `Community Ride ${index + 1}`,
		hostGroupId: 'other-group',
		nextOccurrenceStart: new Date(Date.UTC(2026, 11, 1, 1, 0, 0) + index * 3600_000).toISOString()
	}));
	const tbagRides = [
		{
			id: 'tbag-tip',
			slug: 'tip-ride-2',
			title: 'TIP Ride',
			hostGroupId: 'group-tbag',
			group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
			nextOccurrenceStart: '2026-12-10T01:30:00.000Z'
		},
		{
			id: 'tbag-winter',
			slug: 'tbag-winter-games',
			title: 'TBAG Winter Games',
			hostGroupId: 'group-tbag',
			group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
			nextOccurrenceStart: '2026-12-15T17:00:00.000Z'
		}
	];
	const allSampleRides = [...otherCommunityRides, ...tbagRides];
	const widgetRides = buildMicrositeRideWidgetRides({
		allRides: allSampleRides,
		group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
		siteConfig: {
			ride_widget_enabled: true,
			ride_widget_host_scope: 'group_only',
			ride_widget_group_ids: []
		},
		limit: 24
	});
	assert.deepEqual(
		widgetRides.map((ride) => ride.slug),
		['tip-ride-2', 'tbag-winter-games']
	);

	// Also verify loadAllPublishedRides filters selected_groups BEFORE slicing to limit and passes scope=global
	/** @type {string[]} */
	const micrositeRideUrls = [];
	const selectedScoped = await loadAllPublishedRides(
		async (/** @type {any} */ input) => {
			micrositeRideUrls.push(String(input));
			return new Response(JSON.stringify({ data: allSampleRides }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		},
		{
			group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
			siteConfig: {
				ride_widget_host_scope: 'selected_groups',
				ride_widget_group_ids: ['group-tbag']
			},
			limit: 5
		}
	);
	assert.deepEqual(
		selectedScoped.map((ride) => ride.slug),
		['tip-ride-2', 'tbag-winter-games']
	);
	await loadAllPublishedRides(
		async (/** @type {any} */ input) => {
			micrositeRideUrls.push(String(input));
			return new Response(JSON.stringify({ data: tbagRides }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		},
		{
			group: { id: 'group-tbag', slug: 'tempe-bicycle-action-group' },
			siteConfig: { ride_widget_host_scope: 'group_only' }
		}
	);
	assert.deepEqual(micrositeRideUrls, [
		'/api/rides?scope=global',
		'/api/rides?host_group_id=group-tbag&scope=global'
	]);

	// 2. memberships loadUpcomingRideRows returns stale next_occurrence_start rides sorted ascending and omits past-only series
	const nowIso = new Date(Date.now() + 60_000).toISOString();
	const future1 = new Date(Date.now() + 2 * 86_400_000).toISOString();
	const future2 = new Date(Date.now() + 5 * 86_400_000).toISOString();
	const supabase = createInMemorySupabase({
		role: 'service_role',
		tables: {
			groups: [
				{ id: 'group-tbag', name: 'TBAG', slug: 'tempe-bicycle-action-group', is_published: true }
			],
			activity_events: [
				{
					id: 'ride-later',
					activity_type: 'ride',
					status: 'published',
					host_group_id: 'group-tbag',
					slug: 'tbag-winter-games',
					title: 'TBAG Winter Games',
					start_location_name: 'Daley Park',
					next_occurrence_start: '2026-01-01T00:00:00.000Z'
				},
				{
					id: 'ride-sooner',
					activity_type: 'ride',
					status: 'published',
					host_group_id: 'group-tbag',
					slug: 'tip-ride-2',
					title: 'TIP Ride',
					start_location_name: 'Tempe Beach Park',
					next_occurrence_start: '2026-01-01T00:00:00.000Z'
				},
				{
					id: 'ride-expired',
					activity_type: 'ride',
					status: 'published',
					host_group_id: 'group-tbag',
					slug: 'expired-ride',
					title: 'Expired Ride',
					start_location_name: 'Mill Ave',
					next_occurrence_start: '2026-01-01T00:00:00.000Z'
				}
			],
			activity_occurrences: [
				{
					id: 'occ-1',
					activity_event_id: 'ride-later',
					starts_at: future2,
					ends_at: future2,
					status: 'scheduled'
				},
				{
					id: 'occ-2',
					activity_event_id: 'ride-sooner',
					starts_at: future1,
					ends_at: future1,
					status: 'scheduled'
				},
				{
					id: 'occ-3',
					activity_event_id: 'ride-expired',
					starts_at: '2026-01-01T00:00:00.000Z',
					ends_at: '2026-01-01T02:00:00.000Z',
					status: 'scheduled'
				}
			],
			profiles: [{ user_id: 'admin-1', admin: true }],
			group_members: [
				{
					group_id: 'group-tbag',
					user_id: 'admin-1',
					role: 'owner',
					joined_at: '2026-01-01T00:00:00.000Z'
				}
			]
		}
	});

	const memberUpcoming = await loadUpcomingRideRows(supabase, 'group-tbag', { nowIso });
	assert.deepEqual(
		memberUpcoming.map((row) => ({
			slug: row.slug,
			next_occurrence_start: row.next_occurrence_start
		})),
		[
			{ slug: 'tip-ride-2', next_occurrence_start: future1 },
			{ slug: 'tbag-winter-games', next_occurrence_start: future2 }
		]
	);

	// 3. Admin groups health counts rides_total=3 and rides_upcoming=2 via activity_occurrences
	globalThis.__activitiesTestHarness.requestSupabase = supabase;
	globalThis.__activitiesTestHarness.serviceSupabase = supabase;
	globalThis.__activitiesTestHarness.sessionUser = { id: 'admin-1' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-admin';

	const healthRes = await getAdminGroupsHealth(
		/** @type {any} */ ({
			cookies: {},
			url: new URL('https://3fp.org/api/admin/groups/health')
		})
	);
	assert.equal(healthRes.status, 200);
	const healthBody = await healthRes.json();
	assert.equal(healthBody.groups.length, 1);
	assert.equal(healthBody.groups[0].activity.rides_total, 3);
	assert.equal(healthBody.groups[0].activity.rides_upcoming, 2);
});

test('buildOccurrenceView treats start and end coordinates as atomic pairs and falls back on one-sided overrides', () => {
	const view = buildOccurrenceView(
		{
			title: 'Desert Breeze Loop',
			start_location_name: 'Tempe Beach Park',
			start_location_address: '80 W Rio Salado Pkwy, Tempe, AZ',
			start_latitude: 33.4323,
			start_longitude: -111.9428
		},
		{
			end_location_name: 'Pedal Haus Brewery',
			end_location_address: '730 S Mill Ave, Tempe, AZ',
			end_latitude: 33.4232,
			end_longitude: -111.9399
		},
		{
			id: 'occ-partial',
			starts_at: '2027-04-01T15:00:00Z',
			ends_at: '2027-04-01T17:00:00Z',
			status: 'scheduled',
			start_latitude: 34.0522,
			start_longitude: null,
			end_latitude: null,
			end_longitude: -118.2437
		}
	);

	assert.equal(view.startLatitude, 33.4323);
	assert.equal(view.startLongitude, -111.9428);
	assert.equal(view.endLatitude, 33.4232);
	assert.equal(view.endLongitude, -111.9399);
});

test('POST /api/rides/[slug]/claim resets external_event_url, preserves organizer attribution, and seeds default reminder when empty', async () => {
	const futureStart = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(
		Date.now() + 3 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();

	const tables = {
		activity_events: [
			{
				id: 'ride-friday',
				activity_type: 'ride',
				status: 'published',
				slug: 'the-friday-ride',
				title: 'The Friday Ride',
				source_event_id: 'weeklyrides-the-friday-ride',
				timezone: 'America/Phoenix',
				starts_at: futureStart,
				ends_at: futureEnd,
				next_occurrence_start: futureStart,
				next_occurrence_end: futureEnd,
				start_location_name: 'Civic Space Park',
				host_user_id: null,
				host_group_id: null
			},
			{
				id: 'ride-with-group-url',
				activity_type: 'ride',
				status: 'published',
				slug: 'sunday-gravel-roll',
				title: 'Sunday Gravel Roll',
				source_event_id: 'meetup-sunday-gravel',
				timezone: 'America/Phoenix',
				starts_at: futureStart,
				ends_at: futureEnd,
				next_occurrence_start: futureStart,
				next_occurrence_end: futureEnd,
				start_location_name: 'Papago Park',
				host_user_id: null,
				host_group_id: null
			}
		],
		ride_details: [
			{
				activity_event_id: 'ride-friday',
				participant_visibility: 'public',
				is_no_drop: true,
				external_event_url: 'https://www.meetup.com/friday-ride/events/999/',
				external_group_url: null,
				external_organizer_name: 'Friday Night Crew'
			},
			{
				activity_event_id: 'ride-with-group-url',
				participant_visibility: 'public',
				is_no_drop: false,
				external_event_url: 'https://www.meetup.com/sunday-gravel/events/888/',
				external_group_url: 'https://www.meetup.com/sunday-gravel/',
				external_organizer_name: 'Desert Gravel Collective'
			}
		],
		activity_occurrences: [
			{
				id: 'occ-friday-1',
				activity_event_id: 'ride-friday',
				starts_at: futureStart,
				ends_at: futureEnd,
				status: 'scheduled',
				is_generated: true
			},
			{
				id: 'occ-sunday-1',
				activity_event_id: 'ride-with-group-url',
				starts_at: futureStart,
				ends_at: futureEnd,
				status: 'scheduled',
				is_generated: true
			}
		],
		activity_email_templates: [
			{
				id: 'existing-sunday-template',
				activity_event_id: 'ride-with-group-url',
				template_type: 'reminder',
				name: 'Custom 2-hour heads up',
				send_offset_minutes: 120,
				subject: 'Rolling soon',
				body: 'Meet in 2 hours',
				is_active: true
			}
		],
		profiles: [{ user_id: 'organizer-1', full_name: 'Taylor Organizer', email: 'taylor@3fp.org' }],
		public_profiles: [{ user_id: 'organizer-1', full_name: 'Taylor Organizer' }]
	};

	const db = createInMemorySupabase({ role: 'service_role', tables });
	globalThis.__activitiesTestHarness.requestSupabase = db;
	globalThis.__activitiesTestHarness.serviceSupabase = db;
	globalThis.__activitiesTestHarness.sessionUser = { id: 'organizer-1', email: 'taylor@3fp.org' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-organizer-1';

	// 1. Claiming imported ride moves external_event_url -> blank external_group_url, clears external_event_url, keeps organizer name, and seeds 1 default reminder
	const claimFridayRes = await claimRide(
		/** @type {any} */ ({
			params: { slug: 'the-friday-ride' },
			cookies: {}
		})
	);
	assert.equal(claimFridayRes.status, 200);
	assert.deepEqual(await claimFridayRes.json(), { ok: true, slug: 'the-friday-ride' });

	const fridayEvent = db.store.activity_events.find((row) => row.id === 'ride-friday');
	const fridayDetails = db.store.ride_details.find(
		(row) => row.activity_event_id === 'ride-friday'
	);
	const fridayTemplates = db.store.activity_email_templates.filter(
		(row) => row.activity_event_id === 'ride-friday'
	);

	assert.equal(fridayEvent?.host_user_id, 'organizer-1');
	assert.equal(fridayDetails?.external_event_url, null);
	assert.equal(fridayDetails?.external_group_url, 'https://www.meetup.com/friday-ride/events/999/');
	assert.equal(fridayDetails?.external_organizer_name, 'Friday Night Crew');
	assert.equal(fridayTemplates.length, DEFAULT_RIDE_EMAIL_TEMPLATES.length);
	assert.equal(fridayTemplates.length, 1);
	assert.equal(fridayTemplates[0].name, DEFAULT_RIDE_EMAIL_TEMPLATES[0].name);
	assert.equal(
		fridayTemplates[0].send_offset_minutes,
		DEFAULT_RIDE_EMAIL_TEMPLATES[0].sendOffsetMinutes
	);
	assert.equal(fridayTemplates[0].is_active, true);

	const detailData = await loadRideDetailPage(
		/** @type {any} */ ({
			params: { slug: 'the-friday-ride' },
			cookies: {},
			setHeaders: () => {},
			url: new URL('https://3fp.org/ride/the-friday-ride')
		})
	);
	assert.equal(detailData.ride.external_event_url, null);
	assert.equal(detailData.ride.external_organizer_name, 'Friday Night Crew');
	assert.equal(detailData.ride.activity.host_user_id, 'organizer-1');

	// 2. Claiming ride with existing external_group_url and existing template preserves both without duplicating templates
	const claimSundayRes = await claimRide(
		/** @type {any} */ ({
			params: { slug: 'sunday-gravel-roll' },
			cookies: {}
		})
	);
	assert.equal(claimSundayRes.status, 200);
	const sundayDetails = db.store.ride_details.find(
		(row) => row.activity_event_id === 'ride-with-group-url'
	);
	const sundayTemplates = db.store.activity_email_templates.filter(
		(row) => row.activity_event_id === 'ride-with-group-url'
	);
	assert.equal(sundayDetails?.external_event_url, null);
	assert.equal(sundayDetails?.external_group_url, 'https://www.meetup.com/sunday-gravel/');
	assert.equal(sundayDetails?.external_organizer_name, 'Desert Gravel Collective');
	assert.equal(sundayTemplates.length, 1);
	assert.equal(sundayTemplates[0].id, 'existing-sunday-template');
});

test('POST /api/rides/[rideId]/rsvp rejects unhosted or externally-registered rides and accepts claimed local rides', async () => {
	const futureStart = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
	const futureEnd = new Date(
		Date.now() + 2 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000
	).toISOString();

	const db = createInMemorySupabase({
		role: 'service_role',
		tables: {
			activity_events: [
				{
					id: 'ride-unhosted',
					activity_type: 'ride',
					status: 'published',
					slug: 'unhosted-ride',
					title: 'Unhosted Ride',
					starts_at: futureStart,
					ends_at: futureEnd,
					host_user_id: null,
					host_group_id: null
				},
				{
					id: 'ride-external',
					activity_type: 'ride',
					status: 'published',
					slug: 'external-ride',
					title: 'External Registration Ride',
					starts_at: futureStart,
					ends_at: futureEnd,
					host_user_id: 'host-1',
					host_group_id: null
				},
				{
					id: 'ride-legacy-external',
					activity_type: 'ride',
					status: 'published',
					slug: 'meetup-legacy-external-ride',
					title: 'Legacy External Ride',
					source_event_id: 'https://www.meetup.com/legacy-club/events/123/',
					description:
						'Meet at coffee shop.\nMeetup event: https://www.meetup.com/legacy-club/events/123/',
					starts_at: futureStart,
					ends_at: futureEnd,
					host_user_id: 'host-1',
					host_group_id: null
				},
				{
					id: 'ride-local',
					activity_type: 'ride',
					status: 'published',
					slug: 'local-claimed-ride',
					title: 'Local Claimed Ride',
					starts_at: futureStart,
					ends_at: futureEnd,
					host_user_id: 'host-1',
					host_group_id: null
				}
			],
			ride_details: [
				{
					activity_event_id: 'ride-unhosted',
					participant_visibility: 'public',
					external_event_url: null
				},
				{
					activity_event_id: 'ride-external',
					participant_visibility: 'public',
					external_event_url: 'https://lu.ma/external-ride'
				},
				{
					activity_event_id: 'ride-legacy-external',
					participant_visibility: 'public'
				},
				{
					activity_event_id: 'ride-local',
					participant_visibility: 'public',
					external_event_url: null,
					external_group_url: 'https://www.meetup.com/friday-ride/'
				}
			],
			activity_occurrences: [
				{
					id: 'occ-unhosted',
					activity_event_id: 'ride-unhosted',
					starts_at: futureStart,
					ends_at: futureEnd,
					status: 'scheduled'
				},
				{
					id: 'occ-external',
					activity_event_id: 'ride-external',
					starts_at: futureStart,
					ends_at: futureEnd,
					status: 'scheduled'
				},
				{
					id: 'occ-legacy-external',
					activity_event_id: 'ride-legacy-external',
					starts_at: futureStart,
					ends_at: futureEnd,
					status: 'scheduled'
				},
				{
					id: 'occ-local',
					activity_event_id: 'ride-local',
					starts_at: futureStart,
					ends_at: futureEnd,
					status: 'scheduled'
				}
			],
			profiles: [{ user_id: 'rider-1', full_name: 'Casey Rider', email: 'casey@3fp.org' }]
		}
	});

	globalThis.__activitiesTestHarness.requestSupabase = db;
	globalThis.__activitiesTestHarness.serviceSupabase = db;
	globalThis.__activitiesTestHarness.sessionUser = {
		id: 'rider-1',
		email: 'casey@3fp.org',
		user_metadata: { full_name: 'Casey Rider' }
	};
	globalThis.__activitiesTestHarness.accessToken = 'jwt-rider-1';

	const unhostedRes = await rsvpRide(
		/** @type {any} */ ({
			params: { rideId: 'ride-unhosted' },
			cookies: {},
			request: new Request('https://3fp.org/api/rides/ride-unhosted/rsvp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ occurrenceId: 'occ-unhosted', status: 'going' })
			})
		})
	);
	assert.equal(unhostedRes.status, 409);

	const externalRes = await rsvpRide(
		/** @type {any} */ ({
			params: { rideId: 'ride-external' },
			cookies: {},
			request: new Request('https://3fp.org/api/rides/ride-external/rsvp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ occurrenceId: 'occ-external', status: 'going' })
			})
		})
	);
	assert.equal(externalRes.status, 409);

	const legacyExternalRes = await rsvpRide(
		/** @type {any} */ ({
			params: { rideId: 'ride-legacy-external' },
			cookies: {},
			request: new Request('https://3fp.org/api/rides/ride-legacy-external/rsvp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ occurrenceId: 'occ-legacy-external', status: 'going' })
			})
		})
	);
	assert.equal(legacyExternalRes.status, 409);
	assert.equal(db.store.activity_rsvps.length, 0);

	const localRes = await rsvpRide(
		/** @type {any} */ ({
			params: { rideId: 'ride-local' },
			cookies: {},
			request: new Request('https://3fp.org/api/rides/ride-local/rsvp', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ occurrenceId: 'occ-local', status: 'going' })
			})
		})
	);
	assert.equal(localRes.status, 200);
	assert.equal(db.store.activity_rsvps.length, 1);
	assert.equal(db.store.activity_rsvps[0].status, 'going');
});

test('PUT /api/rides/[rideId] updates templates by UUID without cascading delivery deletes and cron sends zero duplicate reminders', async () => {
	globalThis.__activitiesTestHarness.sentEmails = [];

	const templateId = '11111111-1111-4111-8111-111111111111';
	const foreignTemplateId = '99999999-9999-4999-8999-999999999999';
	const startDate = new Date(Date.now() + 12 * 60 * 60 * 1000);
	startDate.setUTCSeconds(0, 0);
	const occurrenceStart = startDate.toISOString();
	const occurrenceEnd = new Date(startDate.getTime() + 2 * 60 * 60 * 1000).toISOString();

	const db = createInMemorySupabase({
		role: 'service_role',
		rpcs: {
			verify_internal_cron_secret: ({ secret_name, provided_secret }) => ({
				data: secret_name === 'ride_emails' && provided_secret === 'valid-cron-secret',
				error: null
			}),
			can_manage_activity: ({ target_activity_event_id }) => ({
				data: target_activity_event_id === 'ride-active-1',
				error: null
			})
		},
		tables: {
			activity_events: [
				{
					id: 'ride-active-1',
					activity_type: 'ride',
					status: 'published',
					slug: 'active-commuter-roll',
					title: 'Active Commuter Roll',
					summary: 'Morning coffee spin',
					description: 'Meet by the fountain.',
					timezone: 'America/Phoenix',
					starts_at: occurrenceStart,
					ends_at: occurrenceEnd,
					next_occurrence_start: occurrenceStart,
					next_occurrence_end: occurrenceEnd,
					start_location_name: 'Civic Space Park',
					start_location_address: '424 N Central Ave, Phoenix, AZ',
					start_latitude: 33.4526,
					start_longitude: -112.074,
					host_user_id: 'host-1',
					host_group_id: null,
					published_at: '2026-11-01T00:00:00.000Z'
				},
				{
					id: 'ride-other',
					activity_type: 'ride',
					status: 'draft',
					slug: 'other-ride',
					title: 'Other Ride',
					timezone: 'America/Phoenix',
					starts_at: occurrenceStart,
					ends_at: occurrenceEnd,
					start_location_name: 'Mill Ave',
					host_user_id: 'host-2',
					host_group_id: null
				}
			],
			ride_details: [
				{
					activity_event_id: 'ride-active-1',
					participant_visibility: 'public',
					is_no_drop: true,
					external_event_url: null
				},
				{
					activity_event_id: 'ride-other',
					participant_visibility: 'public',
					is_no_drop: true,
					external_event_url: null
				}
			],
			activity_occurrences: [
				{
					id: 'occ-active-1',
					activity_event_id: 'ride-active-1',
					starts_at: occurrenceStart,
					ends_at: occurrenceEnd,
					status: 'scheduled',
					is_generated: true
				}
			],
			activity_rsvps: [
				{
					id: 'rsvp-alex',
					activity_event_id: 'ride-active-1',
					activity_occurrence_id: 'occ-active-1',
					user_id: 'rider-alex',
					participant_name: 'Alex Rider',
					participant_email: 'alex@3fp.org',
					status: 'going',
					rsvp_at: new Date().toISOString()
				}
			],
			activity_email_templates: [
				{
					id: templateId,
					activity_event_id: 'ride-active-1',
					template_type: 'reminder',
					name: '24-hour reminder',
					send_offset_minutes: 1440,
					subject: 'Reminder: {{ride_title}} is coming up',
					body: 'Hi {{participant_name}}, see you at {{start_location_name}}.',
					is_active: true,
					last_sent_at: null
				},
				{
					id: foreignTemplateId,
					activity_event_id: 'ride-other',
					template_type: 'reminder',
					name: 'Foreign reminder',
					send_offset_minutes: 1440,
					subject: 'Original foreign subject',
					body: 'Original foreign body',
					is_active: true,
					last_sent_at: null
				}
			],
			profiles: [
				{ user_id: 'host-1', full_name: 'Host One', email: 'host1@3fp.org' },
				{ user_id: 'rider-alex', full_name: 'Alex Rider', email: 'alex@3fp.org' }
			],
			public_profiles: [
				{ user_id: 'host-1', full_name: 'Host One' },
				{ user_id: 'rider-alex', full_name: 'Alex Rider' }
			]
		}
	});

	globalThis.__activitiesTestHarness.requestSupabase = db;
	globalThis.__activitiesTestHarness.serviceSupabase = db;
	globalThis.__activitiesTestHarness.sessionUser = { id: 'host-1', email: 'host1@3fp.org' };
	globalThis.__activitiesTestHarness.accessToken = 'jwt-host-1';

	// Tick 1: Cron sends initial 24-hour reminder to Alex and records delivery row
	const cronTick1 = await runRideEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/ride-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': 'valid-cron-secret' }
			}),
			fetch
		})
	);
	assert.equal(cronTick1.status, 200);
	const tick1Body = await cronTick1.json();
	assert.equal(tick1Body.data.sent, 1);
	assert.equal(globalThis.__activitiesTestHarness.sentEmails.length, 1);
	assert.equal(globalThis.__activitiesTestHarness.sentEmails[0].to, 'alex@3fp.org');
	assert.equal(db.store.activity_email_deliveries.length, 1);
	assert.equal(db.store.activity_email_deliveries[0].template_id, templateId);

	const sentTemplateBeforeEdit = db.store.activity_email_templates.find(
		(row) => row.id === templateId
	);
	assert.ok(sentTemplateBeforeEdit?.last_sent_at, 'Expected last_sent_at to be populated');

	// Host edits ride details AND edits existing reminder template (plus passes a foreign UUID to verify cross-ride isolation)
	const putRes = await updateRide(
		/** @type {any} */ ({
			params: { rideId: 'ride-active-1' },
			cookies: {},
			fetch,
			getClientAddress: () => '127.0.0.1',
			request: new Request('https://3fp.org/api/rides/ride-active-1', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					title: 'Active Commuter Roll',
					slug: 'active-commuter-roll',
					summary: 'Updated summary with route notes',
					description: 'Meet by the north fountain; bring lights.',
					status: 'published',
					timezone: 'America/Phoenix',
					isHost: true,
					startsAt: occurrenceStart,
					endsAt: occurrenceEnd,
					startLocationName: 'Civic Space Park',
					startLocationAddress: '424 N Central Ave, Phoenix, AZ',
					startLatitude: 33.4526,
					startLongitude: -112.074,
					participantVisibility: 'public',
					isNoDrop: true,
					recurrenceEnabled: false,
					emailTemplates: [
						{
							id: templateId,
							name: '24-hour reminder',
							templateType: 'reminder',
							sendOffsetMinutes: 1440,
							subject: 'Updated Reminder: {{ride_title}}',
							body: 'Updated note for {{participant_name}} at {{start_location_name}}.',
							isActive: true
						},
						{
							id: foreignTemplateId,
							name: '1-hour heads up',
							templateType: 'reminder',
							sendOffsetMinutes: 60,
							subject: 'Starting in 1 hour: {{ride_title}}',
							body: 'See you in an hour!',
							isActive: true
						}
					]
				})
			})
		})
	);
	assert.equal(putRes.status, 200);

	// Existing template updated in place by UUID, preserving last_sent_at and delivery log!
	const updatedTemplate = db.store.activity_email_templates.find((row) => row.id === templateId);
	assert.ok(updatedTemplate, 'Persisted template UUID must remain intact');
	assert.equal(updatedTemplate.subject, 'Updated Reminder: {{ride_title}}');
	assert.equal(updatedTemplate.last_sent_at, sentTemplateBeforeEdit.last_sent_at);
	assert.equal(
		db.store.activity_email_deliveries.length,
		1,
		'PUT must not cascade-delete activity_email_deliveries for retained template UUIDs'
	);

	// Foreign ride template remained untouched and a new row was inserted for ride-active-1 instead
	const foreignTemplate = db.store.activity_email_templates.find(
		(row) => row.id === foreignTemplateId
	);
	assert.equal(foreignTemplate?.activity_event_id, 'ride-other');
	assert.equal(foreignTemplate?.subject, 'Original foreign subject');
	const activeRideTemplates = db.store.activity_email_templates.filter(
		(row) => row.activity_event_id === 'ride-active-1'
	);
	assert.equal(activeRideTemplates.length, 2);

	// Tick 2 (next 10-minute cron run): sends ZERO duplicate emails to Alex!
	const cronTick2 = await runRideEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/ride-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': 'valid-cron-secret' }
			}),
			fetch
		})
	);
	assert.equal(cronTick2.status, 200);
	const tick2Body = await cronTick2.json();
	assert.equal(tick2Body.data.sent, 0);
	assert.equal(globalThis.__activitiesTestHarness.sentEmails.length, 1);

	// New rider joins after the edit -> receives updated template while Alex still gets zero duplicates
	db.store.activity_rsvps.push({
		id: 'rsvp-blair',
		activity_event_id: 'ride-active-1',
		activity_occurrence_id: 'occ-active-1',
		user_id: 'rider-blair',
		participant_name: 'Blair Rider',
		participant_email: 'blair@3fp.org',
		status: 'going',
		rsvp_at: new Date().toISOString()
	});

	const cronTick3 = await runRideEmailsCron(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/cron/ride-emails', {
				method: 'POST',
				headers: { 'x-cron-secret': 'valid-cron-secret' }
			}),
			fetch
		})
	);
	assert.equal(cronTick3.status, 200);
	const tick3Body = await cronTick3.json();
	assert.equal(tick3Body.data.sent, 1);
	assert.equal(globalThis.__activitiesTestHarness.sentEmails.length, 2);
	assert.equal(globalThis.__activitiesTestHarness.sentEmails[1].to, 'blair@3fp.org');
	assert.match(globalThis.__activitiesTestHarness.sentEmails[1].subject, /Updated Reminder:/);
});

test('ride maintenance pages occurrences past a PostgREST row cap without inserting duplicates', async () => {
	const rideIds = ['ride-a', 'ride-b'];
	const tables = {
		activity_events: rideIds.map((id) => ({
			id,
			activity_type: 'ride',
			status: 'published',
			timezone: 'America/Phoenix',
			starts_at: '2027-01-02T15:00:00.000Z',
			ends_at: '2027-01-02T17:00:00.000Z'
		})),
		activity_recurrence_rules: rideIds.map((id) => ({
			activity_event_id: id,
			frequency: 'weekly',
			interval_count: 1,
			by_weekdays: [6],
			starts_on: '2027-01-02',
			until_on: null
		}))
	};
	const now = new Date('2027-01-01T00:00:00.000Z');
	const supabase = createInMemorySupabase({ role: 'service_role', tables });
	const first = await maintainRecurringRideOccurrences(supabase, { now });
	assert.ok(first.insertedOccurrences > 100);

	// Cap every response well below the page size, as a smaller db-max-rows would.
	const uncappedFrom = supabase.from.bind(supabase);
	supabase.from = (table) => {
		const builder = uncappedFrom(table);
		const range = builder.range;
		builder.range = (from, to) => range(from, Math.min(to, from + 9));
		return builder;
	};
	supabase.queryLog.length = 0;
	const second = await maintainRecurringRideOccurrences(supabase, { now });
	assert.equal(second.insertedOccurrences, 0);
	assert.equal(supabase.store.activity_occurrences.length, first.insertedOccurrences);
	assert.ok(supabase.queryLog.filter((q) => q.table === 'activity_occurrences').length > 10);
});
