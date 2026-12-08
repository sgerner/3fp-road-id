import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon";'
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

const {
	loadRideById,
	loadRideBySlug,
	toZonedIso: activitiesToZonedIso
} = await import('./activities.js');
const { toZonedIso: ridePayloadToZonedIso } = await import('./ridePayload.js');

test('activities re-exports ridePayload.toZonedIso by reference', () => {
	assert.equal(activitiesToZonedIso, ridePayloadToZonedIso);
});

const DEFAULT_ACTIVITY = {
	id: 'ride-1',
	activity_type: 'ride',
	host_user_id: 'host-1',
	host_group_id: null,
	group: null,
	created_by_user_id: 'host-1',
	created_at: '2026-11-01T12:00:00.000Z',
	updated_at: '2026-11-01T12:00:00.000Z',
	published_at: '2026-11-01T12:00:00.000Z',
	title: 'Morning Coffee Spin',
	slug: 'morning-coffee-spin',
	summary: 'Easy group spin',
	description: 'Roll out together',
	timezone: 'America/Phoenix',
	starts_at: '2026-12-01T15:00:00.000Z',
	ends_at: '2026-12-01T17:00:00.000Z',
	next_occurrence_start: '2026-12-01T15:00:00.000Z',
	next_occurrence_end: '2026-12-01T17:00:00.000Z',
	status: 'published',
	start_location_name: 'Tempe Beach Park',
	start_location_address: '80 W Rio Salado Pkwy',
	start_latitude: 33.43,
	start_longitude: -111.94,
	contact_email: null,
	contact_phone: null
};

const DEFAULT_OCCURRENCE = {
	id: 'occ-1',
	activity_event_id: 'ride-1',
	starts_at: '2026-12-01T15:00:00.000Z',
	ends_at: '2026-12-01T17:00:00.000Z',
	status: 'scheduled',
	title_override: null
};

/**
 * @param {{
 *   activity?: Record<string, any> | null;
 *   occurrences?: Array<Record<string, any>>;
 *   rsvps?: Array<Record<string, any>>;
 *   publicParticipants?: Array<Record<string, any>>;
 *   canManage?: boolean;
 *   rpcErrors?: Record<string, any>;
 *   tableErrors?: Record<string, any>;
 * }} [options]
 */
function createRideSupabaseStub({
	activity = DEFAULT_ACTIVITY,
	occurrences = [DEFAULT_OCCURRENCE],
	rsvps = [],
	publicParticipants = [],
	canManage = false,
	rpcErrors = {},
	tableErrors = {}
} = {}) {
	/**
	 * @type {{
	 *   rpcCalls: Array<{ fn: string; params: Record<string, any> }>;
	 *   tableCalls: Array<{
	 *     table: string;
	 *     eqs: Array<[string, any]>;
	 *     ins: Array<[string, any[]]>;
	 *     orders: Array<[string, any]>;
	 *     maybeSingle: boolean;
	 *   }>;
	 * }}
	 */
	const recorded = {
		rpcCalls: [],
		tableCalls: []
	};

	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {
		activity_events: activity ? [activity] : [],
		ride_details: activity
			? [{ activity_event_id: activity.id, participant_visibility: 'public' }]
			: [],
		activity_occurrences: occurrences,
		activity_recurrence_rules: [],
		activity_recurrence_exclusions: [],
		activity_x_ride_difficulty_levels: [],
		activity_x_riding_disciplines: [],
		activity_rsvps: rsvps,
		activity_hosts: [],
		public_profiles: [],
		profiles: [],
		group_members: [],
		activity_email_templates: []
	};

	return {
		recorded,
		/**
		 * @param {string} fn
		 * @param {Record<string, any>} params
		 */
		rpc(fn, params) {
			recorded.rpcCalls.push({ fn, params });
			if (rpcErrors[fn]) {
				return Promise.resolve({ data: null, error: rpcErrors[fn] });
			}
			if (fn === 'can_manage_activity') {
				return Promise.resolve({ data: canManage, error: null });
			}
			if (fn === 'list_public_ride_participants') {
				return Promise.resolve({ data: publicParticipants, error: null });
			}
			return Promise.resolve({ data: null, error: null });
		},
		/** @param {string} table */
		from(table) {
			/**
			 * @type {{
			 *   table: string;
			 *   eqs: Array<[string, any]>;
			 *   ins: Array<[string, any[]]>;
			 *   orders: Array<[string, any]>;
			 *   maybeSingle: boolean;
			 * }}
			 */
			const state = {
				table,
				eqs: [],
				ins: [],
				orders: [],
				maybeSingle: false
			};

			const execute = () => {
				recorded.tableCalls.push({
					table: state.table,
					eqs: [...state.eqs],
					ins: [...state.ins],
					orders: [...state.orders],
					maybeSingle: state.maybeSingle
				});

				const configuredError =
					typeof tableErrors[table] === 'function' ? tableErrors[table](state) : tableErrors[table];
				if (configuredError) {
					return { data: null, error: configuredError };
				}

				const rows = (tables[table] ?? []).filter((row) => {
					const matchesEq = state.eqs.every(([col, val]) => row?.[col] === val);
					const matchesIn = state.ins.every(([col, vals]) => vals.includes(row?.[col]));
					return matchesEq && matchesIn;
				});

				if (state.maybeSingle) {
					return { data: rows[0] ?? null, error: null };
				}
				return { data: rows, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any} val
				 */
				eq(col, val) {
					state.eqs.push([col, val]);
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any[]} vals
				 */
				in(col, vals) {
					state.ins.push([col, vals]);
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any} opts
				 */
				order(col, opts) {
					state.orders.push([col, opts]);
					return builder;
				},
				maybeSingle() {
					state.maybeSingle = true;
					return Promise.resolve().then(execute);
				},
				/**
				 * @param {any} onFulfilled
				 * @param {any} [onRejected]
				 */
				then(onFulfilled, onRejected) {
					return Promise.resolve().then(execute).then(onFulfilled, onRejected);
				}
			};

			return builder;
		}
	};
}

test('loadRideBySlug skips RSVP RPC and table reads when rsvpViewerId is undefined', async () => {
	const supabase = createRideSupabaseStub({
		rsvps: [
			{
				id: 'rsvp-1',
				activity_event_id: 'ride-1',
				activity_occurrence_id: 'occ-1',
				user_id: 'rider-1',
				participant_name: 'Alex',
				participant_email: 'alex@example.com',
				participant_phone: '+14805550101',
				status: 'going',
				created_at: '2026-11-10T10:00:00.000Z',
				cancelled_at: null
			}
		],
		publicParticipants: [
			{
				id: 'rsvp-1',
				activity_occurrence_id: 'occ-1',
				participant_name: 'Alex',
				created_at: '2026-11-10T10:00:00.000Z'
			}
		]
	});

	const ride = await loadRideBySlug(supabase, 'morning-coffee-spin');
	assert.ok(ride);
	assert.deepEqual(ride.occurrences[0].rsvps, []);
	assert.deepEqual(supabase.recorded.rpcCalls, []);
	assert.equal(
		supabase.recorded.tableCalls.some((call) => call.table === 'activity_rsvps'),
		false
	);
});

test('loadRideBySlug loads full private RSVPs for includePrivateRsvps and ride managers without public RPC', async () => {
	const privateRows = [
		{
			id: 'rsvp-1',
			activity_event_id: 'ride-1',
			activity_occurrence_id: 'occ-1',
			user_id: 'rider-1',
			participant_name: 'rider-1@example.com',
			participant_email: 'rider-1@example.com',
			participant_phone: '+14805550101',
			status: 'going',
			created_at: '2026-11-10T10:00:00.000Z',
			cancelled_at: null
		},
		{
			id: 'rsvp-2',
			activity_event_id: 'ride-1',
			activity_occurrence_id: 'occ-1',
			user_id: 'rider-2',
			participant_name: 'Casey',
			participant_email: 'casey@example.com',
			participant_phone: '+14805550102',
			status: 'cancelled',
			created_at: '2026-11-10T11:00:00.000Z',
			cancelled_at: '2026-11-11T09:00:00.000Z'
		}
	];

	const explicitPrivateStub = createRideSupabaseStub({ rsvps: privateRows });
	const explicitPrivateRide = await loadRideBySlug(explicitPrivateStub, 'morning-coffee-spin', {
		includePrivateRsvps: true
	});
	assert.ok(explicitPrivateRide);
	assert.equal(explicitPrivateRide.canManageRsvps, false);
	assert.deepEqual(explicitPrivateStub.recorded.rpcCalls, []);
	assert.deepEqual(explicitPrivateRide.occurrences[0].rsvps, [
		{
			id: 'rsvp-1',
			status: 'going',
			participantName: 'rider-1@example.com',
			createdAt: '2026-11-10T10:00:00.000Z',
			userId: 'rider-1',
			participantEmail: 'rider-1@example.com',
			participantPhone: '+14805550101',
			cancelledAt: null
		},
		{
			id: 'rsvp-2',
			status: 'cancelled',
			participantName: 'Casey',
			createdAt: '2026-11-10T11:00:00.000Z',
			userId: 'rider-2',
			participantEmail: 'casey@example.com',
			participantPhone: '+14805550102',
			cancelledAt: '2026-11-11T09:00:00.000Z'
		}
	]);

	const managerStub = createRideSupabaseStub({ rsvps: privateRows, canManage: true });
	const managerRide = await loadRideBySlug(managerStub, 'morning-coffee-spin', {
		rsvpViewerId: 'host-1'
	});
	assert.ok(managerRide);
	assert.equal(managerRide.canManageRsvps, true);
	assert.deepEqual(managerStub.recorded.rpcCalls, [
		{ fn: 'can_manage_activity', params: { target_activity_event_id: 'ride-1' } }
	]);
	assert.equal(managerRide.occurrences[0].rsvps.length, 2);
	assert.equal(managerRide.occurrences[0].rsvps[0].participantPhone, '+14805550101');
});

test('loadRideBySlug projects public participants and masks blank, email, or phone-matching names without querying activity_rsvps', async () => {
	const supabase = createRideSupabaseStub({
		publicParticipants: [
			{
				id: 'rsvp-1',
				activity_occurrence_id: 'occ-1',
				participant_name: 'Jordan',
				created_at: '2026-11-10T10:00:00.000Z',
				user_id: 'leaked-user',
				participant_email: 'leaked@example.com',
				participant_phone: '+14805550199',
				status: 'cancelled'
			},
			{
				id: 'rsvp-2',
				activity_occurrence_id: 'occ-1',
				participant_name: '   ',
				created_at: '2026-11-10T11:00:00.000Z'
			},
			{
				id: 'rsvp-3',
				activity_occurrence_id: 'occ-1',
				participant_name: 'rider@example.invalid',
				created_at: '2026-11-10T12:00:00.000Z'
			},
			{
				id: 'rsvp-4',
				activity_occurrence_id: 'occ-1',
				participant_name: '+14805550188',
				participant_phone: '+14805550188',
				created_at: '2026-11-10T13:00:00.000Z'
			}
		]
	});

	const ride = await loadRideBySlug(supabase, 'morning-coffee-spin', { rsvpViewerId: null });
	assert.ok(ride);
	assert.deepEqual(supabase.recorded.rpcCalls, [
		{ fn: 'list_public_ride_participants', params: { target_activity_event_id: 'ride-1' } }
	]);
	assert.equal(
		supabase.recorded.tableCalls.some((call) => call.table === 'activity_rsvps'),
		false
	);
	assert.deepEqual(ride.occurrences[0].rsvps, [
		{
			id: 'rsvp-1',
			status: 'going',
			participantName: 'Jordan',
			createdAt: '2026-11-10T10:00:00.000Z'
		},
		{
			id: 'rsvp-2',
			status: 'going',
			participantName: 'Rider',
			createdAt: '2026-11-10T11:00:00.000Z'
		},
		{
			id: 'rsvp-3',
			status: 'going',
			participantName: 'Rider',
			createdAt: '2026-11-10T12:00:00.000Z'
		},
		{
			id: 'rsvp-4',
			status: 'going',
			participantName: 'Rider',
			createdAt: '2026-11-10T13:00:00.000Z'
		}
	]);
});

test('loadRideBySlug overlays signed-in viewer own.data rows while keeping other public rows projected', async () => {
	const occurrences = [
		DEFAULT_OCCURRENCE,
		{
			...DEFAULT_OCCURRENCE,
			id: 'occ-2',
			starts_at: '2026-12-08T15:00:00.000Z',
			ends_at: '2026-12-08T17:00:00.000Z'
		}
	];
	const supabase = createRideSupabaseStub({
		occurrences,
		canManage: false,
		publicParticipants: [
			{
				id: 'rsvp-other',
				activity_occurrence_id: 'occ-1',
				participant_name: 'Sam',
				created_at: '2026-11-10T10:00:00.000Z'
			},
			{
				id: 'rsvp-self-going',
				activity_occurrence_id: 'occ-1',
				participant_name: 'Rider',
				created_at: '2026-11-10T11:00:00.000Z'
			}
		],
		rsvps: [
			{
				id: 'rsvp-other',
				activity_event_id: 'ride-1',
				activity_occurrence_id: 'occ-1',
				user_id: 'other-user',
				participant_name: 'Sam',
				participant_email: 'sam@example.com',
				participant_phone: '+14805550111',
				status: 'going',
				created_at: '2026-11-10T10:00:00.000Z',
				cancelled_at: null
			},
			{
				id: 'rsvp-self-going',
				activity_event_id: 'ride-1',
				activity_occurrence_id: 'occ-1',
				user_id: 'viewer-1',
				participant_name: 'viewer@example.com',
				participant_email: 'viewer@example.com',
				participant_phone: '+14805550122',
				status: 'going',
				created_at: '2026-11-10T11:00:00.000Z',
				cancelled_at: null
			},
			{
				id: 'rsvp-self-cancelled',
				activity_event_id: 'ride-1',
				activity_occurrence_id: 'occ-2',
				user_id: 'viewer-1',
				participant_name: 'Viewer Name',
				participant_email: 'viewer@example.com',
				participant_phone: '+14805550122',
				status: 'cancelled',
				created_at: '2026-11-10T12:00:00.000Z',
				cancelled_at: '2026-11-12T08:30:00.000Z'
			}
		]
	});

	const ride = await loadRideBySlug(supabase, 'morning-coffee-spin', {
		rsvpViewerId: 'viewer-1'
	});
	assert.ok(ride);
	assert.equal(ride.canManageRsvps, false);

	const rsvpTableCalls = supabase.recorded.tableCalls.filter(
		(call) => call.table === 'activity_rsvps'
	);
	assert.equal(rsvpTableCalls.length, 1);
	assert.deepEqual(rsvpTableCalls[0].eqs, [
		['activity_event_id', 'ride-1'],
		['user_id', 'viewer-1']
	]);

	assert.deepEqual(ride.occurrences[0].rsvps, [
		{
			id: 'rsvp-other',
			status: 'going',
			participantName: 'Sam',
			createdAt: '2026-11-10T10:00:00.000Z'
		},
		{
			id: 'rsvp-self-going',
			status: 'going',
			participantName: 'viewer@example.com',
			createdAt: '2026-11-10T11:00:00.000Z',
			userId: 'viewer-1',
			participantEmail: 'viewer@example.com',
			participantPhone: '+14805550122',
			cancelledAt: null
		}
	]);
	assert.deepEqual(ride.occurrences[1].rsvps, [
		{
			id: 'rsvp-self-cancelled',
			status: 'cancelled',
			participantName: 'Viewer Name',
			createdAt: '2026-11-10T12:00:00.000Z',
			userId: 'viewer-1',
			participantEmail: 'viewer@example.com',
			participantPhone: '+14805550122',
			cancelledAt: '2026-11-12T08:30:00.000Z'
		}
	]);
});

test('loadRideBySlug throws PGRST202, 42883, RPC, and activity_rsvps query errors without falling back', async () => {
	for (const code of ['PGRST202', '42883', '42501']) {
		const rpcError = { code, message: `RPC failed (${code})` };
		const supabase = createRideSupabaseStub({
			rpcErrors: { list_public_ride_participants: rpcError },
			rsvps: [
				{
					id: 'legacy-row',
					activity_event_id: 'ride-1',
					activity_occurrence_id: 'occ-1',
					participant_name: 'Should Never Load',
					status: 'going',
					created_at: '2026-11-10T10:00:00.000Z'
				}
			]
		});

		await assert.rejects(
			() => loadRideBySlug(supabase, 'morning-coffee-spin', { rsvpViewerId: null }),
			(err) => err === rpcError
		);
		assert.equal(
			supabase.recorded.tableCalls.some((call) => call.table === 'activity_rsvps'),
			false
		);
	}

	const ownError = { code: 'XX000', message: 'own RSVP query failed' };
	const ownErrorStub = createRideSupabaseStub({
		tableErrors: { activity_rsvps: ownError }
	});
	await assert.rejects(
		() => loadRideBySlug(ownErrorStub, 'morning-coffee-spin', { rsvpViewerId: 'viewer-1' }),
		(err) => err === ownError
	);

	const privateError = { code: '42501', message: 'private RSVP query failed' };
	const privateErrorStub = createRideSupabaseStub({
		tableErrors: { activity_rsvps: privateError }
	});
	await assert.rejects(
		() => loadRideBySlug(privateErrorStub, 'morning-coffee-spin', { includePrivateRsvps: true }),
		(err) => err === privateError
	);
});

/**
 * @param {{
 *   events: Array<Record<string, any>>;
 *   rideDetails?: Array<Record<string, any>>;
 *   occurrences?: Array<Record<string, any>>;
 *   recurrenceRules?: Array<Record<string, any>>;
 *   rsvps?: Array<Record<string, any>>;
 *   publicParticipantsByEventId?: Record<string, Array<Record<string, any>>>;
 * }} options
 */
function createSeriesSupabaseStub({
	events,
	rideDetails = [],
	occurrences = [],
	recurrenceRules = [],
	rsvps = [],
	publicParticipantsByEventId = {}
}) {
	/** @type {{ rpcCalls: Array<{ fn: string; params: Record<string, any> }> }} */
	const recorded = { rpcCalls: [] };
	/** @type {Record<string, Array<Record<string, any>>>} */
	const tables = {
		activity_events: events,
		ride_details: rideDetails,
		activity_occurrences: occurrences,
		activity_recurrence_rules: recurrenceRules,
		activity_recurrence_exclusions: [],
		activity_x_ride_difficulty_levels: [],
		activity_x_riding_disciplines: [],
		activity_rsvps: rsvps,
		activity_hosts: [],
		public_profiles: [],
		profiles: [],
		group_members: [],
		activity_email_templates: []
	};

	return {
		recorded,
		/**
		 * @param {string} fn
		 * @param {Record<string, any>} params
		 */
		rpc(fn, params) {
			recorded.rpcCalls.push({ fn, params });
			if (fn === 'can_manage_activity') {
				return Promise.resolve({ data: false, error: null });
			}
			if (fn === 'list_public_ride_participants') {
				return Promise.resolve({
					data: publicParticipantsByEventId[params.target_activity_event_id] ?? [],
					error: null
				});
			}
			return Promise.resolve({ data: null, error: null });
		},
		/** @param {string} table */
		from(table) {
			/**
			 * @type {{
			 *   eqs: Array<[string, any]>;
			 *   neqs: Array<[string, any]>;
			 *   gtes: Array<[string, any]>;
			 *   ins: Array<[string, any[]]>;
			 *   maybeSingle: boolean;
			 * }}
			 */
			const state = { eqs: [], neqs: [], gtes: [], ins: [], maybeSingle: false };
			const execute = () => {
				const rows = (tables[table] ?? []).filter((row) => {
					const matchesEq = state.eqs.every(([col, val]) => row?.[col] === val);
					const matchesNeq = state.neqs.every(([col, val]) => row?.[col] !== val);
					const matchesIn = state.ins.every(([col, vals]) => vals.includes(row?.[col]));
					const matchesGte = state.gtes.every(([col, val]) => {
						const rowVal = row?.[col];
						if (!rowVal) return false;
						return String(rowVal) >= String(val);
					});
					return matchesEq && matchesNeq && matchesIn && matchesGte;
				});
				if (state.maybeSingle) return { data: rows[0] ?? null, error: null };
				return { data: rows, error: null };
			};
			const builder = {
				select() {
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any} val
				 */
				eq(col, val) {
					state.eqs.push([col, val]);
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any} val
				 */
				neq(col, val) {
					state.neqs.push([col, val]);
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any} val
				 */
				gte(col, val) {
					state.gtes.push([col, val]);
					return builder;
				},
				/**
				 * @param {string} col
				 * @param {any[]} vals
				 */
				in(col, vals) {
					state.ins.push([col, vals]);
					return builder;
				},
				order() {
					return builder;
				},
				maybeSingle() {
					state.maybeSingle = true;
					return Promise.resolve().then(execute);
				},
				/**
				 * @param {any} onFulfilled
				 * @param {any} [onRejected]
				 */
				then(onFulfilled, onRejected) {
					return Promise.resolve().then(execute).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

test('loadRideBySlug aggregates published sibling series occurrences matching buildRideSeriesKey in chronological order with per-event metadata', async () => {
	const future1 = new Date(Date.now() + 7 * 86_400_000).toISOString();
	const future2 = new Date(Date.now() + 14 * 86_400_000).toISOString();
	const future3 = new Date(Date.now() + 21 * 86_400_000).toISOString();
	const past = new Date(Date.now() - 7 * 86_400_000).toISOString();

	const primary = {
		...DEFAULT_ACTIVITY,
		id: 'rmcc-1',
		slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-3',
		title: 'Tuesday Night Climbing After Dark',
		host_user_id: null,
		host_group_id: null,
		start_location_name: 'Golden City Hall',
		start_location_address: '911 10th St, Golden, CO',
		next_occurrence_start: future1
	};
	const sibling2 = {
		...primary,
		id: 'rmcc-2',
		slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-4',
		next_occurrence_start: future2
	};
	const sibling3 = {
		...primary,
		id: 'rmcc-3',
		slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-5',
		next_occurrence_start: future3
	};
	const differentLocation = {
		...primary,
		id: 'other-loc',
		slug: 'meetup-other-loc',
		start_location_address: '100 Main St, Boulder, CO',
		next_occurrence_start: future2
	};
	const differentOrganizer = {
		...primary,
		id: 'other-org',
		slug: 'meetup-other-org',
		next_occurrence_start: future2
	};
	const draftSibling = {
		...primary,
		id: 'draft-sib',
		slug: 'meetup-draft-sib',
		status: 'draft',
		next_occurrence_start: future2
	};

	const supabase = createSeriesSupabaseStub({
		events: [primary, sibling3, sibling2, differentLocation, differentOrganizer, draftSibling],
		rideDetails: [
			{
				activity_event_id: 'rmcc-1',
				external_organizer_name: 'RMCC',
				external_event_url: 'https://www.meetup.com/rmcc/events/101/'
			},
			{
				activity_event_id: 'rmcc-2',
				external_organizer_name: 'RMCC',
				external_event_url: 'https://www.meetup.com/rmcc/events/102/'
			},
			{
				activity_event_id: 'rmcc-3',
				external_organizer_name: 'RMCC',
				external_event_url: 'https://www.meetup.com/rmcc/events/103/'
			},
			{
				activity_event_id: 'other-loc',
				external_organizer_name: 'RMCC',
				external_event_url: 'https://www.meetup.com/rmcc/events/998/'
			},
			{
				activity_event_id: 'other-org',
				external_organizer_name: 'Boulder Velo',
				external_event_url: 'https://www.meetup.com/bv/events/999/'
			},
			{
				activity_event_id: 'draft-sib',
				external_organizer_name: 'RMCC',
				external_event_url: 'https://www.meetup.com/rmcc/events/997/'
			}
		],
		occurrences: [
			{
				id: 'occ-rmcc-1',
				activity_event_id: 'rmcc-1',
				starts_at: future1,
				ends_at: future1,
				status: 'scheduled'
			},
			{
				id: 'occ-rmcc-3',
				activity_event_id: 'rmcc-3',
				starts_at: future3,
				ends_at: future3,
				status: 'scheduled'
			},
			{
				id: 'occ-rmcc-2',
				activity_event_id: 'rmcc-2',
				starts_at: future2,
				ends_at: future2,
				status: 'scheduled'
			},
			{
				id: 'occ-rmcc-past',
				activity_event_id: 'rmcc-2',
				starts_at: past,
				ends_at: past,
				status: 'scheduled'
			},
			{
				id: 'occ-other-loc',
				activity_event_id: 'other-loc',
				starts_at: future2,
				ends_at: future2,
				status: 'scheduled'
			},
			{
				id: 'occ-other-org',
				activity_event_id: 'other-org',
				starts_at: future2,
				ends_at: future2,
				status: 'scheduled'
			},
			{
				id: 'occ-draft-sib',
				activity_event_id: 'draft-sib',
				starts_at: future2,
				ends_at: future2,
				status: 'scheduled'
			}
		]
	});

	const ride = await loadRideBySlug(supabase, primary.slug, { rsvpViewerId: null });
	assert.ok(ride);
	assert.deepEqual(
		ride.occurrences.map((occ) => ({
			id: occ.id,
			activity_event_id: occ.activity_event_id,
			source_slug: occ.source_slug,
			external_event_url: occ.external_event_url
		})),
		[
			{
				id: 'occ-rmcc-1',
				activity_event_id: 'rmcc-1',
				source_slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-3',
				external_event_url: 'https://www.meetup.com/rmcc/events/101/'
			},
			{
				id: 'occ-rmcc-2',
				activity_event_id: 'rmcc-2',
				source_slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-4',
				external_event_url: 'https://www.meetup.com/rmcc/events/102/'
			},
			{
				id: 'occ-rmcc-3',
				activity_event_id: 'rmcc-3',
				source_slug: 'meetup-rmcc-tuesday-night-climbing-after-dark-5',
				external_event_url: 'https://www.meetup.com/rmcc/events/103/'
			}
		]
	);
	// External Meetup siblings skip unnecessary public participant RPCs
	assert.deepEqual(supabase.recorded.rpcCalls, [
		{ fn: 'list_public_ride_participants', params: { target_activity_event_id: 'rmcc-1' } }
	]);
});

test('loadRideBySlug merges RSVPs for matched 3FP-hosted sibling events and isolates drafts, recurring rides, includeTemplates, and loadRideById', async () => {
	const future1 = new Date(Date.now() + 7 * 86_400_000).toISOString();
	const future2 = new Date(Date.now() + 14 * 86_400_000).toISOString();

	const primary = {
		...DEFAULT_ACTIVITY,
		id: 'series-1',
		slug: 'coffee-spin-1',
		host_group_id: 'group-1',
		next_occurrence_start: future1
	};
	const sibling = {
		...primary,
		id: 'series-2',
		slug: 'coffee-spin-2',
		next_occurrence_start: future2
	};

	const baseData = {
		events: [primary, sibling],
		rideDetails: [
			{ activity_event_id: 'series-1', participant_visibility: 'public' },
			{ activity_event_id: 'series-2', participant_visibility: 'public' }
		],
		occurrences: [
			{
				id: 'occ-s1',
				activity_event_id: 'series-1',
				starts_at: future1,
				ends_at: future1,
				status: 'scheduled'
			},
			{
				id: 'occ-s2',
				activity_event_id: 'series-2',
				starts_at: future2,
				ends_at: future2,
				status: 'scheduled'
			}
		],
		publicParticipantsByEventId: {
			'series-1': [
				{
					id: 'rsvp-p1',
					activity_occurrence_id: 'occ-s1',
					participant_name: 'Alex',
					created_at: '2026-11-10T10:00:00.000Z'
				}
			],
			'series-2': [
				{
					id: 'rsvp-p2',
					activity_occurrence_id: 'occ-s2',
					participant_name: 'Taylor',
					created_at: '2026-11-11T10:00:00.000Z'
				}
			]
		}
	};

	// Public detail load merges sibling occurrences and RSVPs
	const merged = await loadRideBySlug(createSeriesSupabaseStub(baseData), 'coffee-spin-1', {
		rsvpViewerId: null
	});
	assert.ok(merged);
	assert.equal(merged.occurrences.length, 2);
	assert.equal(merged.occurrences[0].rsvps[0].participantName, 'Alex');
	assert.equal(merged.occurrences[1].rsvps[0].participantName, 'Taylor');

	// Native recurring ride does not aggregate siblings
	const recurring = await loadRideBySlug(
		createSeriesSupabaseStub({
			...baseData,
			recurrenceRules: [{ activity_event_id: 'series-1', frequency: 'weekly' }]
		}),
		'coffee-spin-1',
		{ rsvpViewerId: null }
	);
	assert.ok(recurring);
	assert.equal(recurring.occurrences.length, 1);

	// Draft ride does not aggregate siblings
	const draft = await loadRideBySlug(
		createSeriesSupabaseStub({
			...baseData,
			events: [{ ...primary, status: 'draft' }, sibling]
		}),
		'coffee-spin-1',
		{ rsvpViewerId: null }
	);
	assert.ok(draft);
	assert.equal(draft.occurrences.length, 1);

	// includeTemplates (manage page) does not aggregate siblings
	const managed = await loadRideBySlug(createSeriesSupabaseStub(baseData), 'coffee-spin-1', {
		includeTemplates: true,
		rsvpViewerId: null
	});
	assert.ok(managed);
	assert.equal(managed.occurrences.length, 1);

	// loadRideById (sponsorship preview / internal APIs) does not aggregate siblings
	const byId = await loadRideById(createSeriesSupabaseStub(baseData), 'series-1');
	assert.ok(byId);
	assert.equal(byId.occurrences.length, 1);
});
