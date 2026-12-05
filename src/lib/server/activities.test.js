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

const { loadRideBySlug, toZonedIso: activitiesToZonedIso } = await import('./activities.js');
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
