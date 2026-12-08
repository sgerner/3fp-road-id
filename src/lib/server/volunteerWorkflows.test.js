import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';

import {
	CRON_APPROVED_STATUSES,
	MANAGED_ALLOWED_EMAIL_TYPES,
	buildImmediateBroadcastRecordPayload,
	calculateScheduledHoursForAssignments,
	computeShiftDurationHours,
	computeTargetVolunteerCount,
	deriveCronVolunteerStatus,
	deriveManagedVolunteerStatus,
	filterCronEligibleAssignments,
	normalizeManagedEmailType
} from '../volunteer/attendance-workflows.js';
import {
	computeVolunteerCounts,
	volunteerMatchesTargetStatuses
} from '../volunteer/manage-utils.js';
import {
	buildEmailPayload as buildFormEmailPayload,
	mapEmailRecordToFormDetails
} from '../components/volunteer/form-utils.js';
import {
	cancelShiftActionCore,
	confirmShiftActionCore,
	deriveInitialAssignmentStatus,
	ensureTargetRoleSignup,
	loadOwnedVolunteerSignupsViaService,
	rescheduleShiftActionCore,
	uncancelShiftActionCore,
	verifyShiftSignupOwnership
} from './volunteerShiftActionsCore.js';
import {
	fetchList,
	fetchSingle,
	loadAssignmentContext
} from '../../routes/volunteer/shifts/shift-actions.server.js';

function createMockServiceSupabase(initialState = {}) {
	const state = {
		profiles: [...(initialState.profiles ?? [])],
		volunteer_events: [...(initialState.volunteer_events ?? [])],
		volunteer_opportunities: [...(initialState.volunteer_opportunities ?? [])],
		volunteer_opportunity_shifts: [...(initialState.volunteer_opportunity_shifts ?? [])],
		volunteer_signups: [...(initialState.volunteer_signups ?? [])],
		volunteer_signup_shifts: [...(initialState.volunteer_signup_shifts ?? [])]
	};
	/** @type {Array<{ table: string, op: string, payload?: any, filters?: any }>} */
	const operations = [];
	let nextSignupNum = 100;
	let nextAssignmentNum = 500;

	/** @type {(table: string, op: string, filters: Array<[string, string, any]>, payload: any) => Error | null} */
	const failHook = initialState.failHook ?? (() => null);

	function matchesFilters(row, filters) {
		return filters.every(([kind, column, value]) => {
			const cell = row?.[column];
			if (kind === 'eq') return String(cell ?? '') === String(value ?? '');
			if (kind === 'is') return (cell ?? null) === value;
			if (kind === 'ilike') {
				const literal = String(value ?? '').replace(/\\([\\%_])/g, '$1');
				return String(cell ?? '').toLowerCase() === literal.toLowerCase();
			}
			if (kind === 'in') {
				return Array.isArray(value) && value.some((item) => String(cell ?? '') === String(item));
			}
			return true;
		});
	}

	function from(table) {
		/** @type {Array<[string, string, any]>} */
		const filters = [];
		let pendingOp = 'select';
		/** @type {any} */
		let pendingPayload = null;
		/** @type {number | null} */
		let rowLimit = null;

		const execute = () => {
			const tableRows = state[table];
			if (!tableRows) {
				return { data: null, error: new Error(`Unknown table: ${table}`) };
			}
			const injectedError = failHook(table, pendingOp, filters, pendingPayload);
			if (injectedError) {
				operations.push({
					table,
					op: `${pendingOp}:error`,
					payload: pendingPayload,
					filters: [...filters]
				});
				return { data: null, error: injectedError };
			}

			if (pendingOp === 'select') {
				let matched = tableRows.filter((row) => matchesFilters(row, filters));
				if (rowLimit !== null) matched = matched.slice(0, rowLimit);
				return { data: matched.map((row) => ({ ...row })), error: null };
			}

			if (pendingOp === 'insert') {
				if (table === 'volunteer_signups' && 'status' in pendingPayload) {
					return {
						data: null,
						error: new Error('column "status" of relation "volunteer_signups" does not exist')
					};
				}
				if (table === 'volunteer_signup_shifts') {
					const dup = tableRows.find(
						(row) =>
							String(row.signup_id) === String(pendingPayload.signup_id) &&
							String(row.shift_id) === String(pendingPayload.shift_id)
					);
					if (dup) {
						return {
							data: null,
							error: new Error(
								'duplicate key value violates unique constraint "volunteer_signup_shifts_signup_id_shift_id_key"'
							)
						};
					}
				}
				const id =
					pendingPayload.id ??
					(table === 'volunteer_signups'
						? `signup-${++nextSignupNum}`
						: `assign-${++nextAssignmentNum}`);
				const created = {
					id,
					created_at: '2026-12-01T00:00:00.000Z',
					...pendingPayload
				};
				tableRows.push(created);
				operations.push({ table, op: 'insert', payload: { ...created }, filters: [...filters] });
				return { data: [{ ...created }], error: null };
			}

			if (pendingOp === 'update') {
				const updated = [];
				for (let i = 0; i < tableRows.length; i += 1) {
					if (matchesFilters(tableRows[i], filters)) {
						tableRows[i] = { ...tableRows[i], ...pendingPayload };
						updated.push({ ...tableRows[i] });
					}
				}
				operations.push({
					table,
					op: 'update',
					payload: { ...pendingPayload },
					filters: [...filters]
				});
				return { data: updated, error: null };
			}

			if (pendingOp === 'delete') {
				const kept = [];
				const deleted = [];
				for (const row of tableRows) {
					if (matchesFilters(row, filters)) {
						deleted.push(row);
					} else {
						kept.push(row);
					}
				}
				state[table] = kept;
				operations.push({ table, op: 'delete', filters: [...filters] });
				return { data: deleted, error: null };
			}

			return { data: null, error: null };
		};

		const builder = {
			select() {
				return builder;
			},
			insert(payload) {
				pendingOp = 'insert';
				pendingPayload = payload;
				return builder;
			},
			update(payload) {
				pendingOp = 'update';
				pendingPayload = payload;
				return builder;
			},
			delete() {
				pendingOp = 'delete';
				return builder;
			},
			eq(col, val) {
				filters.push(['eq', col, val]);
				return builder;
			},
			is(col, val) {
				filters.push(['is', col, val]);
				return builder;
			},
			ilike(col, val) {
				filters.push(['ilike', col, val]);
				return builder;
			},
			in(col, vals) {
				filters.push(['in', col, vals]);
				return builder;
			},
			order() {
				return builder;
			},
			limit(n) {
				rowLimit = n;
				return builder;
			},
			maybeSingle() {
				const res = execute();
				if (res.error) return Promise.resolve({ data: null, error: res.error });
				const rows = Array.isArray(res.data) ? res.data : [];
				return Promise.resolve({ data: rows[0] ?? null, error: null });
			},
			single() {
				const res = execute();
				if (res.error) return Promise.resolve({ data: null, error: res.error });
				const rows = Array.isArray(res.data) ? res.data : [];
				if (!rows[0]) {
					return Promise.resolve({ data: null, error: new Error('Row not found') });
				}
				return Promise.resolve({ data: rows[0], error: null });
			},
			then(onFulfilled, onRejected) {
				return Promise.resolve(execute()).then(onFulfilled, onRejected);
			}
		};

		return builder;
	}

	function rpc(fnName, args = {}) {
		if (fnName !== 'claim_volunteer_shift_assignment') {
			return Promise.resolve({ data: null, error: new Error(`Unknown RPC: ${fnName}`) });
		}
		const signupId = args.p_signup_id;
		const shiftId = args.p_shift_id;
		const assignmentId = args.p_assignment_id ?? null;

		const signup = state.volunteer_signups.find((row) => String(row.id) === String(signupId));
		const shift = state.volunteer_opportunity_shifts.find(
			(row) => String(row.id) === String(shiftId)
		);
		const opportunity = shift
			? state.volunteer_opportunities.find((row) => String(row.id) === String(shift.opportunity_id))
			: null;
		const event = opportunity
			? state.volunteer_events.find((row) => String(row.id) === String(opportunity.event_id))
			: null;

		if (
			!signup ||
			!shift ||
			!opportunity ||
			!event ||
			String(signup.opportunity_id) !== String(opportunity.id) ||
			String(signup.event_id) !== String(event.id)
		) {
			return Promise.resolve({
				data: null,
				error: Object.assign(
					new Error('The selected volunteer shift is not part of the signup event'),
					{ code: '42501' }
				)
			});
		}

		const occupyingStatuses = new Set(['approved', 'confirmed', 'checked_in']);
		const occupiedCount = state.volunteer_signup_shifts.filter(
			(row) =>
				String(row.shift_id) === String(shiftId) &&
				(assignmentId === null || String(row.id) !== String(assignmentId)) &&
				!row.cancelled_at &&
				occupyingStatuses.has(String(row.status ?? '').toLowerCase())
		).length;

		const capacity = Number(shift.capacity);
		const isShiftFull = Number.isFinite(capacity) && capacity > 0 && occupiedCount >= capacity;
		const waitlistEnabled = Boolean(event.waitlist_enabled);
		const requiresApproval = Boolean(
			event.require_signup_approval || opportunity.requires_approval
		);

		let effectiveStatus = 'approved';
		if (isShiftFull) {
			if (!waitlistEnabled) {
				return Promise.resolve({
					data: null,
					error: Object.assign(new Error('Shift is full'), { code: 'P0001' })
				});
			}
			effectiveStatus = 'waitlisted';
		} else if (requiresApproval) {
			effectiveStatus = 'pending';
		}

		if (assignmentId !== null && assignmentId !== undefined) {
			const idx = state.volunteer_signup_shifts.findIndex(
				(row) =>
					String(row.id) === String(assignmentId) &&
					String(row.signup_id) === String(signupId) &&
					String(row.shift_id) === String(shiftId) &&
					(['cancelled', 'no_show', 'declined'].includes(String(row.status ?? '').toLowerCase()) ||
						Boolean(row.cancelled_at))
			);
			if (idx === -1) {
				return Promise.resolve({
					data: null,
					error: Object.assign(new Error('Only a cancelled assignment can be reactivated'), {
						code: 'P0001'
					})
				});
			}
			const payload = {
				status: effectiveStatus,
				cancelled_at: null,
				confirmed_at: null
			};
			const injectedError = failHook(
				'volunteer_signup_shifts',
				'update',
				[['eq', 'id', assignmentId]],
				payload
			);
			if (injectedError) {
				operations.push({
					table: 'volunteer_signup_shifts',
					op: 'update:error',
					payload,
					filters: [['eq', 'id', assignmentId]]
				});
				return Promise.resolve({ data: null, error: injectedError });
			}
			state.volunteer_signup_shifts[idx] = {
				...state.volunteer_signup_shifts[idx],
				...payload
			};
			operations.push({
				table: 'volunteer_signup_shifts',
				op: 'update',
				payload,
				filters: [['eq', 'id', assignmentId]]
			});
			return Promise.resolve({ data: { ...state.volunteer_signup_shifts[idx] }, error: null });
		}

		const dup = state.volunteer_signup_shifts.find(
			(row) =>
				String(row.signup_id) === String(signupId) && String(row.shift_id) === String(shiftId)
		);
		if (dup) {
			return Promise.resolve({
				data: null,
				error: new Error(
					'duplicate key value violates unique constraint "volunteer_signup_shifts_signup_id_shift_id_key"'
				)
			});
		}

		const created = {
			id: `assign-${++nextAssignmentNum}`,
			created_at: '2026-12-01T00:00:00.000Z',
			signup_id: signupId,
			shift_id: shiftId,
			status: effectiveStatus,
			confirmed_at: null,
			cancelled_at: null
		};
		const injectedInsertError = failHook('volunteer_signup_shifts', 'insert', [], created);
		if (injectedInsertError) {
			operations.push({
				table: 'volunteer_signup_shifts',
				op: 'insert:error',
				payload: { ...created },
				filters: []
			});
			return Promise.resolve({ data: null, error: injectedInsertError });
		}
		state.volunteer_signup_shifts.push(created);
		operations.push({
			table: 'volunteer_signup_shifts',
			op: 'insert',
			payload: { ...created },
			filters: []
		});
		return Promise.resolve({ data: { ...created }, error: null });
	}

	return { state, operations, client: { from, rpc } };
}

test('cron attendance checks include checked_in and exclude no_show assignments', () => {
	assert.equal(CRON_APPROVED_STATUSES.has('approved'), true);
	assert.equal(CRON_APPROVED_STATUSES.has('confirmed'), true);
	assert.equal(CRON_APPROVED_STATUSES.has('checked_in'), true);
	assert.equal(CRON_APPROVED_STATUSES.has('no_show'), false);

	assert.equal(deriveCronVolunteerStatus([{ status: 'checked_in' }]), 'checked_in');
	assert.equal(
		deriveCronVolunteerStatus([{ status: 'no_show' }, { status: 'checked_in' }]),
		'checked_in'
	);
	assert.equal(deriveCronVolunteerStatus([{ status: 'no_show' }]), 'no_show');

	const mixedAssignments = [
		{ id: 'a1', status: 'checked_in' },
		{ id: 'a2', status: 'no_show' },
		{ id: 'a3', status: 'approved' },
		{ id: 'a4', status: 'cancelled' }
	];
	const eligible = filterCronEligibleAssignments(mixedAssignments);
	assert.deepEqual(
		eligible.map((item) => item.id),
		['a1', 'a3']
	);
});

test('shift hour calculation falls back to starts_at/ends_at and skips no_show and cancelled rows', () => {
	assert.equal(
		computeShiftDurationHours({
			starts_at: '2026-12-05T08:00:00.000Z',
			ends_at: '2026-12-05T11:30:00.000Z'
		}),
		3.5
	);
	assert.equal(computeShiftDurationHours({ duration_minutes: 90 }), 1.5);
	assert.equal(computeShiftDurationHours({ expected_hours: 4 }), 4);
	assert.equal(
		computeShiftDurationHours({
			starts_at: '2026-12-05T11:30:00.000Z',
			ends_at: '2026-12-05T08:00:00.000Z'
		}),
		null
	);

	const shiftLookup = new Map([
		[
			's1',
			{
				id: 's1',
				expectedHours: computeShiftDurationHours({
					starts_at: '2026-12-05T08:00:00.000Z',
					ends_at: '2026-12-05T10:30:00.000Z'
				})
			}
		],
		[
			's2',
			{
				id: 's2',
				expectedHours: computeShiftDurationHours({
					starts_at: '2026-12-05T11:00:00.000Z',
					ends_at: '2026-12-05T14:00:00.000Z'
				})
			}
		],
		[
			's3',
			{
				id: 's3',
				expectedHours: computeShiftDurationHours({
					starts_at: '2026-12-05T14:00:00.000Z',
					ends_at: '2026-12-05T16:00:00.000Z'
				})
			}
		]
	]);

	const hours = calculateScheduledHoursForAssignments(
		[
			{ id: 'a1', shiftId: 's1', status: 'checked_in', recordedHours: 0 },
			{ id: 'a2', shiftId: 's2', status: 'no_show', recordedHours: 3 },
			{ id: 'a3', shiftId: 's3', status: 'cancelled', recordedHours: 0 },
			{
				id: 'a4',
				shiftId: 's3',
				status: 'approved',
				cancelledAt: '2026-12-04T00:00:00.000Z',
				recordedHours: 0
			}
		],
		shiftLookup
	);
	assert.equal(hours, 2.5);
});

test('managed volunteer status preserves no_show, populates checkedIn counts, and supports follow_up emails', () => {
	assert.equal(deriveManagedVolunteerStatus([{ status: 'no_show' }]), 'no_show');
	assert.equal(
		deriveManagedVolunteerStatus([{ status: 'no_show' }, { status: 'checked_in' }]),
		'approved'
	);

	const volunteers = [
		{
			id: 'v1',
			status: deriveManagedVolunteerStatus([{ status: 'checked_in' }]),
			attended: true,
			scheduledHours: 3,
			assignments: [{ id: 'a1', status: 'checked_in' }]
		},
		{
			id: 'v2',
			status: deriveManagedVolunteerStatus([{ status: 'approved' }]),
			attended: false,
			scheduledHours: 2,
			assignments: [{ id: 'a2', status: 'approved' }]
		},
		{
			id: 'v3',
			status: deriveManagedVolunteerStatus([{ status: 'no_show' }]),
			attended: false,
			scheduledHours: 0,
			assignments: [{ id: 'a3', status: 'no_show' }]
		}
	];

	const counts = computeVolunteerCounts(volunteers);
	assert.equal(counts.total, 3);
	assert.equal(counts.approved, 2);
	assert.equal(counts.checkedIn, 1);
	assert.equal(counts.noShow, 1);
	assert.equal(counts.pending, 0);
	assert.equal(counts.hours, 5);

	assert.equal(MANAGED_ALLOWED_EMAIL_TYPES.has('follow_up'), true);
	assert.equal(normalizeManagedEmailType('follow_up'), 'follow_up');
	assert.equal(normalizeManagedEmailType('thank_you'), 'thankyou');
});

test('Checked In target status matches checked_in shift assignments without double counting', () => {
	const checkedInVolunteer = {
		id: 'v1',
		status: 'approved',
		assignments: [{ id: 'a1', status: 'checked_in' }]
	};
	const approvedNotCheckedIn = {
		id: 'v2',
		status: 'approved',
		assignments: [{ id: 'a2', status: 'approved' }]
	};
	const noShowVolunteer = {
		id: 'v3',
		status: 'no_show',
		assignments: [{ id: 'a3', status: 'no_show' }]
	};

	assert.equal(volunteerMatchesTargetStatuses(checkedInVolunteer, ['checked_in']), true);
	assert.equal(volunteerMatchesTargetStatuses(approvedNotCheckedIn, ['checked_in']), false);
	assert.equal(volunteerMatchesTargetStatuses(noShowVolunteer, ['checked_in']), false);

	const counts = { approved: 5, checkedIn: 2, pending: 1, waitlisted: 0, declined: 0 };
	assert.equal(computeTargetVolunteerCount(['checked_in'], counts), 2);
	assert.equal(computeTargetVolunteerCount(['approved'], counts), 5);
	assert.equal(computeTargetVolunteerCount(['approved', 'checked_in'], counts), 5);
	assert.equal(computeTargetVolunteerCount(['checked_in', 'pending'], counts), 3);
});

test('immediate broadcast payload uses custom inactive email record compatible with volunteer_email_type enum', () => {
	const ts = '2026-12-05T09:15:00.000Z';
	const payload = buildImmediateBroadcastRecordPayload({
		eventId: 'evt-1',
		subject: 'Day-of check-in moved to West Tent',
		body: 'Meet us by the West Tent!',
		requireConfirmation: false,
		timestamp: ts
	});

	assert.deepEqual(payload, {
		event_id: 'evt-1',
		email_type: 'custom',
		is_active: false,
		subject: 'Day-of check-in moved to West Tent',
		body: 'Meet us by the West Tent!',
		send_offset_minutes: 0,
		require_confirmation: false,
		survey_url: '',
		last_sent_at: ts
	});

	const formDetails = mapEmailRecordToFormDetails({
		id: 'em-1',
		...payload
	});
	assert.equal(formDetails.emailType, 'custom');
	assert.equal(formDetails.isActive, false);
	assert.equal(formDetails.lastSentAt, ts);

	const formPatchPayload = buildFormEmailPayload(
		{ emailType: 'immediate', isActive: false },
		'evt-1'
	);
	assert.equal(formPatchPayload.email_type, 'custom');
	assert.equal(formPatchPayload.is_active, false);
	assert.equal(buildFormEmailPayload({ emailType: 'Thank-You' }).email_type, 'thank_you');
	assert.equal(buildFormEmailPayload({ emailType: 'Follow-up' }).email_type, 'follow_up');
});

test('uncancelShiftActionCore verifies session ownership and derives status from requires_approval', async () => {
	const futureStart = '2026-12-20T16:00:00.000Z';
	const futureEnd = '2026-12-20T19:00:00.000Z';
	const now = new Date('2026-12-01T12:00:00.000Z');

	const mock = createMockServiceSupabase({
		volunteer_events: [{ id: 'evt-1', slug: 'winter-ride', title: 'Winter Ride' }],
		volunteer_opportunities: [
			{ id: 'opp-open', event_id: 'evt-1', title: 'Course Marshal', requires_approval: false },
			{ id: 'opp-gated', event_id: 'evt-1', title: 'Lead Mechanic', requires_approval: true }
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-open',
				opportunity_id: 'opp-open',
				starts_at: futureStart,
				ends_at: futureEnd,
				capacity: 5
			},
			{
				id: 'shift-gated',
				opportunity_id: 'opp-gated',
				starts_at: futureStart,
				ends_at: futureEnd,
				capacity: 5
			}
		],
		volunteer_signups: [
			{
				id: 'signup-1',
				event_id: 'evt-1',
				opportunity_id: 'opp-open',
				volunteer_user_id: 'user-owner',
				volunteer_email: 'owner@example.com',
				volunteer_name: 'Alex Rider'
			},
			{
				id: 'signup-2',
				event_id: 'evt-1',
				opportunity_id: 'opp-gated',
				volunteer_user_id: 'user-owner',
				volunteer_email: 'owner@example.com',
				volunteer_name: 'Alex Rider'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-open',
				signup_id: 'signup-1',
				shift_id: 'shift-open',
				status: 'cancelled',
				cancelled_at: '2026-11-30T10:00:00.000Z',
				confirmed_at: null
			},
			{
				id: 'assign-gated',
				signup_id: 'signup-2',
				shift_id: 'shift-gated',
				status: 'cancelled',
				cancelled_at: '2026-11-30T10:00:00.000Z',
				confirmed_at: null
			}
		]
	});

	const load404 = async () => {
		const err = new Error('Not found');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const notifications = [];

	// 1. Unauthenticated caller rejected
	const unauth = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-open',
		resolveSessionFn: async () => ({ user: null, verified: false }),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(unauth.success, false);
	assert.equal(unauth.reason, 'login_required');

	// 2. Non-owner caller rejected
	const forbidden = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-open',
		resolveSessionFn: async () => ({
			user: { id: 'user-other', email: 'intruder@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(forbidden.success, false);
	assert.equal(forbidden.reason, 'forbidden');

	// 3. Owner reactivating open role -> status === 'approved'
	const reactivatedOpen = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-open',
		resolveSessionFn: async () => ({
			user: { id: 'user-owner', email: 'owner@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(reactivatedOpen.success, true);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-open')?.status,
		'approved'
	);

	// 4. Owner reactivating approval-gated role -> status === 'pending'
	const reactivatedGated = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-gated',
		resolveSessionFn: async () => ({
			user: { id: 'user-owner', email: 'owner@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(reactivatedGated.success, true);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-gated')?.status,
		'pending'
	);
	assert.equal(notifications.length, 2);
});

test('rescheduleShiftActionCore supports cross-role rescheduling, creates target before cancelling prior, and rolls back on cancel failure', async () => {
	const futureStartA = '2026-12-20T14:00:00.000Z';
	const futureEndA = '2026-12-20T16:00:00.000Z';
	const futureStartB = '2026-12-20T16:30:00.000Z';
	const futureEndB = '2026-12-20T19:00:00.000Z';
	const now = new Date('2026-12-01T12:00:00.000Z');

	let shouldFailPriorCancel = false;
	const mock = createMockServiceSupabase({
		failHook(table, op, filters, payload) {
			if (
				shouldFailPriorCancel &&
				table === 'volunteer_signup_shifts' &&
				op === 'update' &&
				payload?.status === 'cancelled' &&
				filters.some(([kind, col, val]) => kind === 'eq' && col === 'id' && val === 'assign-role-a')
			) {
				return new Error('Simulated database error while cancelling prior shift');
			}
			return null;
		},
		volunteer_events: [{ id: 'evt-1', slug: 'holiday-ride', title: 'Holiday Ride' }],
		volunteer_opportunities: [
			{ id: 'opp-a', event_id: 'evt-1', title: 'Registration Table', requires_approval: true },
			{ id: 'opp-b', event_id: 'evt-1', title: 'Finish Line Crew', requires_approval: false }
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-a',
				opportunity_id: 'opp-a',
				starts_at: futureStartA,
				ends_at: futureEndA,
				capacity: 4
			},
			{
				id: 'shift-b',
				opportunity_id: 'opp-b',
				starts_at: futureStartB,
				ends_at: futureEndB,
				capacity: 4
			}
		],
		volunteer_signups: [
			{
				id: 'signup-role-a',
				event_id: 'evt-1',
				opportunity_id: 'opp-a',
				volunteer_user_id: 'user-1',
				volunteer_email: 'volunteer@example.com',
				volunteer_name: 'Sam Cyclist',
				volunteer_phone: '555-0100',
				signed_waiver: true,
				source: 'web'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-role-a',
				signup_id: 'signup-role-a',
				shift_id: 'shift-a',
				status: 'approved',
				confirmed_at: null,
				cancelled_at: null
			}
		]
	});

	const load404 = async () => {
		const err = new Error('Not found');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const notifications = [];

	// Case 1: Simulated cancel failure triggers full rollback of target assignment & target signup
	shouldFailPriorCancel = true;
	const failedReschedule = await rescheduleShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-role-a',
		newShiftId: 'shift-b',
		resolveSessionFn: async () => ({
			user: { id: 'user-1', email: 'volunteer@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});

	assert.equal(failedReschedule.success, false);
	assert.equal(failedReschedule.reason, 'cancel_failed');
	assert.equal(mock.state.volunteer_signups.length, 1);
	assert.equal(mock.state.volunteer_signup_shifts.length, 1);
	assert.equal(mock.state.volunteer_signup_shifts[0].status, 'approved');
	assert.equal(notifications.length, 0);

	// Case 2: Cross-role reschedule succeeds, creating target-role signup and approved target shift BEFORE cancelling old shift
	mock.operations.length = 0;
	shouldFailPriorCancel = false;

	const succeeded = await rescheduleShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-role-a',
		newShiftId: 'shift-b',
		resolveSessionFn: async () => ({
			user: { id: 'user-1', email: 'volunteer@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});

	assert.equal(succeeded.success, true);
	assert.ok(succeeded.newAssignmentId);

	const shiftMutationOps = mock.operations.filter(
		(op) => op.table === 'volunteer_signup_shifts' && (op.op === 'insert' || op.op === 'update')
	);
	assert.equal(shiftMutationOps.length, 2);
	assert.equal(shiftMutationOps[0].op, 'insert');
	assert.equal(shiftMutationOps[0].payload.shift_id, 'shift-b');
	assert.equal(shiftMutationOps[0].payload.status, 'approved');
	assert.equal(shiftMutationOps[1].op, 'update');
	assert.equal(shiftMutationOps[1].payload.status, 'cancelled');

	const roleBSignup = mock.state.volunteer_signups.find((s) => s.opportunity_id === 'opp-b');
	assert.ok(roleBSignup);
	assert.equal(roleBSignup.volunteer_user_id, 'user-1');
	assert.equal('status' in roleBSignup, false);

	// Case 3: Rescheduling back to Role A reuses signup-role-a and reactivates assign-role-a as 'pending' (requires_approval = true)
	const rescheduledBack = await rescheduleShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: succeeded.newAssignmentId,
		newShiftId: 'shift-a',
		resolveSessionFn: async () => ({
			user: { id: 'user-1', email: 'volunteer@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});

	assert.equal(rescheduledBack.success, true);
	assert.equal(rescheduledBack.newAssignmentId, 'assign-role-a');
	assert.equal(mock.state.volunteer_signups.length, 2);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-role-a')?.status,
		'pending'
	);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === succeeded.newAssignmentId)?.status,
		'cancelled'
	);

	// Helpers direct check
	assert.equal(deriveInitialAssignmentStatus({ requires_approval: false }), 'approved');
	assert.equal(deriveInitialAssignmentStatus({ requires_approval: true }), 'pending');
	assert.equal(
		deriveInitialAssignmentStatus({ requires_approval: false }, { require_signup_approval: true }),
		'pending'
	);
	assert.equal(
		deriveInitialAssignmentStatus({ requires_approval: false }, { require_signup_approval: false }),
		'approved'
	);
	const ownershipCheck = await verifyShiftSignupOwnership({
		event: { cookies: {} },
		signup: roleBSignup,
		resolveSessionFn: async () => ({ user: { id: 'user-1' }, verified: true })
	});
	assert.equal(ownershipCheck.ok, true);
	const reused = await ensureTargetRoleSignup({
		serviceSupabase: mock.client,
		currentSignup: mock.state.volunteer_signups[0],
		user: { id: 'user-1', email: 'volunteer@example.com' },
		targetEventId: 'evt-1',
		targetOpportunityId: 'opp-b',
		currentOpportunityId: 'opp-a'
	});
	assert.equal(reused.signup.id, roleBSignup.id);
	assert.equal(reused.createdSignupId, null);
});

test('cross-role rescheduling links an unowned signup only by the authenticated email', async () => {
	const mock = createMockServiceSupabase({
		volunteer_signups: [
			{
				id: 'target',
				event_id: 'event',
				opportunity_id: 'target-role',
				volunteer_email: 'Rider_1@example.com',
				volunteer_user_id: null
			},
			{
				id: 'other',
				event_id: 'event',
				opportunity_id: 'target-role',
				volunteer_email: 'riderx1@example.com',
				volunteer_user_id: null
			}
		]
	});
	const result = await ensureTargetRoleSignup({
		serviceSupabase: mock.client,
		currentSignup: { volunteer_email: 'riderx1@example.com', volunteer_user_id: 'user' },
		user: { id: 'user', email: 'rider_1@example.com' },
		targetEventId: 'event',
		targetOpportunityId: 'target-role',
		currentOpportunityId: 'current-role'
	});

	assert.equal(result.signup.id, 'target');
	assert.equal(result.signup.volunteer_user_id, 'user');
	assert.equal(
		mock.state.volunteer_signups.find((row) => row.id === 'other').volunteer_user_id,
		null
	);
});

test('Svelte components compile cleanly, clear immediate drafts on delivery, preserve PR #133 bindings, and add zero SQL migrations', () => {
	const repoRoot = process.cwd();
	const commPath = path.join(repoRoot, 'src/lib/components/volunteer/CommunicationsStep.svelte');
	const managePath = path.join(repoRoot, 'src/routes/volunteer/[slug]/manage/+page.svelte');

	const commSource = fs.readFileSync(commPath, 'utf8');
	const manageSource = fs.readFileSync(managePath, 'utf8');

	const compiledComm = compile(commSource, { filename: commPath, generate: 'client' });
	const compiledManage = compile(manageSource, { filename: managePath, generate: 'client' });
	assert.ok(compiledComm.js.code.length > 0);
	assert.ok(compiledManage.js.code.length > 0);

	// Verify immediate draft clearing & non-retry history warning in CommunicationsStep.svelte
	assert.match(commSource, /clearImmediateDraft\(\)/);
	assert.match(commSource, /immediateEmailWarning/);
	assert.match(commSource, /if \(email\.isActive === false\) return false;/);

	// Verify PR #133 scheduled email body textarea binding remains intact
	assert.match(
		commSource,
		/id=\{`email-body-\$\{email\.id\}`\}[\s\S]*?oninput=\{\(event\) => \{\s*onUpdateEmail\(email\.id, \{ body: event\.currentTarget\.value \}\);\s*resetSendNowFeedback\(email\.id\);\s*\}\}/
	);

	// Verify manage page passes follow_up option and uses buildImmediateBroadcastRecordPayload
	assert.match(
		manageSource,
		/emailTypeOptions=\{\['reminder', 'thankyou', 'follow_up', 'custom'\]\}/
	);
	assert.match(manageSource, /buildImmediateBroadcastRecordPayload/);
	assert.equal(manageSource.includes("email_type: 'immediate'"), false);

	// Verify zero PostgreSQL migrations were added or modified relative to main/HEAD base
	const migrationStatus = execFileSync('git', ['status', '--porcelain', 'supabase/migrations'], {
		cwd: repoRoot,
		encoding: 'utf8'
	}).trim();
	assert.equal(migrationStatus, '');
});

test('fetchSingle and fetchList return null/[] on { data: null, count: null } payloads so loadAssignmentContext throws 404', async () => {
	const nullDataFetch = async () =>
		new Response(JSON.stringify({ data: null, count: null }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});

	const single = await fetchSingle(nullDataFetch, 'volunteer-signup-shifts', { id: 'assign-1' });
	assert.equal(single, null);

	const list = await fetchList(nullDataFetch, 'volunteer-signup-shifts', {
		params: { shift_id: 'eq.shift-1' }
	});
	assert.deepEqual(list, []);

	await assert.rejects(
		() => loadAssignmentContext(nullDataFetch, 'assign-1'),
		(/** @type {any} */ err) =>
			err?.status === 404 && /Shift signup not found/.test(err?.message ?? '')
	);
});

test('loadOwnedVolunteerSignupsViaService resolves user-owned and email-matched unowned signups, backfills volunteer_user_id, and excludes other users', async () => {
	const mock = createMockServiceSupabase({
		volunteer_signups: [
			{
				id: 'signup-owned',
				event_id: 'evt-1',
				volunteer_user_id: 'user-vol',
				volunteer_email: 'volunteer@example.com'
			},
			{
				id: 'signup-host-added',
				event_id: 'evt-2',
				volunteer_user_id: null,
				volunteer_email: 'Volunteer@Example.com'
			},
			{
				id: 'signup-other-user',
				event_id: 'evt-3',
				volunteer_user_id: 'user-other',
				volunteer_email: 'other@example.com'
			},
			{
				id: 'signup-other-unowned',
				event_id: 'evt-4',
				volunteer_user_id: null,
				volunteer_email: 'different@example.com'
			}
		]
	});

	const owned = await loadOwnedVolunteerSignupsViaService({
		serviceSupabase: mock.client,
		userId: 'user-vol',
		sessionEmail: 'volunteer@example.com'
	});

	assert.deepEqual(owned.map((row) => row.id).sort(), ['signup-host-added', 'signup-owned']);
	assert.equal(
		mock.state.volunteer_signups.find((row) => row.id === 'signup-host-added')?.volunteer_user_id,
		'user-vol'
	);
	assert.equal(
		mock.state.volunteer_signups.find((row) => row.id === 'signup-other-unowned')
			?.volunteer_user_id,
		null
	);
});

test('confirmShiftActionCore and cancelShiftActionCore enforce session, ownership, compare-and-set linking, and reject non-owner event managers', async () => {
	const now = new Date('2026-12-01T12:00:00.000Z');
	const withinWindowStart = '2026-12-02T12:00:00.000Z';
	const withinWindowEnd = '2026-12-02T15:00:00.000Z';

	const mock = createMockServiceSupabase({
		volunteer_events: [
			{ id: 'evt-1', slug: 'holiday-ride', title: 'Holiday Ride', host_user_id: 'user-manager' }
		],
		volunteer_opportunities: [
			{ id: 'opp-1', event_id: 'evt-1', title: 'Course Marshal', requires_approval: false }
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-1',
				opportunity_id: 'opp-1',
				starts_at: withinWindowStart,
				ends_at: withinWindowEnd,
				capacity: 5
			}
		],
		volunteer_signups: [
			{
				id: 'signup-host-added',
				event_id: 'evt-1',
				opportunity_id: 'opp-1',
				volunteer_user_id: null,
				volunteer_email: 'HostAdded@Example.com'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-1',
				signup_id: 'signup-host-added',
				shift_id: 'shift-1',
				status: 'approved',
				confirmed_at: null,
				cancelled_at: null
			}
		]
	});

	const load404 = async () => {
		const err = new Error('Shift signup not found.');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const managerContextLoad = async () => ({
		assignment: { ...mock.state.volunteer_signup_shifts[0] },
		signup: { ...mock.state.volunteer_signups[0] },
		shift: { ...mock.state.volunteer_opportunity_shifts[0] },
		opportunity: { ...mock.state.volunteer_opportunities[0] },
		event: { ...mock.state.volunteer_events[0] }
	});
	const notifications = [];

	// 1. Expired / unauthenticated session redirects to login_required
	const unauthConfirm = await confirmShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({ user: null, verified: false }),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(unauthConfirm.success, false);
	assert.equal(unauthConfirm.reason, 'login_required');
	assert.equal(unauthConfirm.assignmentId, 'assign-1');

	const unauthCancel = await cancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({ user: null, verified: false }),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(unauthCancel.success, false);
	assert.equal(unauthCancel.reason, 'login_required');
	assert.equal(unauthCancel.assignmentId, 'assign-1');

	// 2. Non-owner event manager who can read via RLS is rejected with forbidden and zero mutations
	const managerConfirm = await confirmShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({
			user: { id: 'user-manager', email: 'manager@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: managerContextLoad,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(managerConfirm.success, false);
	assert.equal(managerConfirm.reason, 'forbidden');

	const managerCancel = await cancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({
			user: { id: 'user-manager', email: 'manager@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: managerContextLoad,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(managerCancel.success, false);
	assert.equal(managerCancel.reason, 'forbidden');
	assert.equal(mock.state.volunteer_signup_shifts[0].confirmed_at, null);
	assert.equal(mock.state.volunteer_signup_shifts[0].cancelled_at, null);
	assert.equal(mock.state.volunteer_signups[0].volunteer_user_id, null);
	assert.equal(notifications.length, 0);

	// 3. Verified email-matched volunteer confirms host-added shift -> succeeds and backfills volunteer_user_id
	const confirmed = await confirmShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({
			user: { id: 'user-vol', email: 'hostadded@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(confirmed.success, true);
	assert.equal(mock.state.volunteer_signup_shifts[0].confirmed_at, now.toISOString());
	assert.equal(mock.state.volunteer_signups[0].volunteer_user_id, 'user-vol');

	// 4. Verified owner cancels shift -> succeeds and sends cancel notification
	const cancelled = await cancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-1',
		resolveSessionFn: async () => ({
			user: { id: 'user-vol', email: 'hostadded@example.com' },
			verified: true
		}),
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(cancelled.success, true);
	assert.equal(mock.state.volunteer_signup_shifts[0].status, 'cancelled');
	assert.equal(mock.state.volunteer_signup_shifts[0].cancelled_at, now.toISOString());
	assert.equal(mock.state.volunteer_signup_shifts[0].confirmed_at, null);
	assert.deepEqual(notifications, [{ id: 'assign-1', type: 'cancel' }]);
});

test('uncancelShiftActionCore and rescheduleShiftActionCore enforce event approval, full-shift rejection, and waitlist via atomic RPC', async () => {
	const futureStartA = '2026-12-20T14:00:00.000Z';
	const futureEndA = '2026-12-20T16:00:00.000Z';
	const futureStartB = '2026-12-20T16:30:00.000Z';
	const futureEndB = '2026-12-20T19:00:00.000Z';
	const now = new Date('2026-12-01T12:00:00.000Z');

	const mock = createMockServiceSupabase({
		volunteer_events: [
			{
				id: 'evt-no-waitlist',
				slug: 'no-waitlist',
				title: 'No Waitlist Event',
				require_signup_approval: false,
				waitlist_enabled: false
			},
			{
				id: 'evt-waitlist-approval',
				slug: 'waitlist-approval',
				title: 'Waitlist + Approval Event',
				require_signup_approval: true,
				waitlist_enabled: true
			}
		],
		volunteer_opportunities: [
			{ id: 'opp-nw-a', event_id: 'evt-no-waitlist', title: 'Role A', requires_approval: false },
			{ id: 'opp-nw-b', event_id: 'evt-no-waitlist', title: 'Role B', requires_approval: false },
			{
				id: 'opp-wa-a',
				event_id: 'evt-waitlist-approval',
				title: 'Role WA A',
				requires_approval: false
			},
			{
				id: 'opp-wa-b',
				event_id: 'evt-waitlist-approval',
				title: 'Role WA B',
				requires_approval: false
			}
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-nw-full',
				opportunity_id: 'opp-nw-b',
				starts_at: futureStartB,
				ends_at: futureEndB,
				capacity: 1
			},
			{
				id: 'shift-nw-source',
				opportunity_id: 'opp-nw-a',
				starts_at: futureStartA,
				ends_at: futureEndA,
				capacity: 2
			},
			{
				id: 'shift-wa-open',
				opportunity_id: 'opp-wa-a',
				starts_at: futureStartA,
				ends_at: futureEndA,
				capacity: 2
			},
			{
				id: 'shift-wa-full',
				opportunity_id: 'opp-wa-b',
				starts_at: futureStartB,
				ends_at: futureEndB,
				capacity: 1
			}
		],
		volunteer_signups: [
			{
				id: 'signup-nw-other',
				event_id: 'evt-no-waitlist',
				opportunity_id: 'opp-nw-b',
				volunteer_user_id: 'user-other',
				volunteer_email: 'other@example.com',
				volunteer_name: 'Other Vol'
			},
			{
				id: 'signup-nw-user',
				event_id: 'evt-no-waitlist',
				opportunity_id: 'opp-nw-a',
				volunteer_user_id: 'user-1',
				volunteer_email: 'user1@example.com',
				volunteer_name: 'User One'
			},
			{
				id: 'signup-nw-user-b',
				event_id: 'evt-no-waitlist',
				opportunity_id: 'opp-nw-b',
				volunteer_user_id: 'user-1',
				volunteer_email: 'user1@example.com',
				volunteer_name: 'User One'
			},
			{
				id: 'signup-wa-other',
				event_id: 'evt-waitlist-approval',
				opportunity_id: 'opp-wa-b',
				volunteer_user_id: 'user-other',
				volunteer_email: 'other@example.com',
				volunteer_name: 'Other Vol'
			},
			{
				id: 'signup-wa-user',
				event_id: 'evt-waitlist-approval',
				opportunity_id: 'opp-wa-a',
				volunteer_user_id: 'user-1',
				volunteer_email: 'user1@example.com',
				volunteer_name: 'User One'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-nw-occupant',
				signup_id: 'signup-nw-other',
				shift_id: 'shift-nw-full',
				status: 'approved',
				cancelled_at: null,
				confirmed_at: null
			},
			{
				id: 'assign-nw-cancelled',
				signup_id: 'signup-nw-user-b',
				shift_id: 'shift-nw-full',
				status: 'cancelled',
				cancelled_at: '2026-11-30T10:00:00.000Z',
				confirmed_at: null
			},
			{
				id: 'assign-nw-active',
				signup_id: 'signup-nw-user',
				shift_id: 'shift-nw-source',
				status: 'approved',
				cancelled_at: null,
				confirmed_at: null
			},
			{
				id: 'assign-wa-occupant',
				signup_id: 'signup-wa-other',
				shift_id: 'shift-wa-full',
				status: 'approved',
				cancelled_at: null,
				confirmed_at: null
			},
			{
				id: 'assign-wa-cancelled',
				signup_id: 'signup-wa-user',
				shift_id: 'shift-wa-open',
				status: 'cancelled',
				cancelled_at: '2026-11-30T10:00:00.000Z',
				confirmed_at: null
			}
		]
	});

	const load404 = async () => {
		const err = new Error('Not found');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const session = async () => ({
		user: { id: 'user-1', email: 'user1@example.com' },
		verified: true
	});

	// 1. Uncancel on full non-waitlist shift returns reason: 'full'
	const fullUncancel = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-nw-cancelled',
		resolveSessionFn: session,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(fullUncancel.success, false);
	assert.equal(fullUncancel.reason, 'full');

	// 2. Reschedule into full non-waitlist shift returns reason: 'full' and keeps prior active
	const fullReschedule = await rescheduleShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-nw-active',
		newShiftId: 'shift-nw-full',
		resolveSessionFn: session,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(fullReschedule.success, false);
	assert.equal(fullReschedule.reason, 'full');
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-nw-active')?.status,
		'approved'
	);

	// 3. Uncancel on event with require_signup_approval = true (role requires_approval = false) saves 'pending'
	const approvalUncancel = await uncancelShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-wa-cancelled',
		resolveSessionFn: session,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(approvalUncancel.success, true);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-wa-cancelled')?.status,
		'pending'
	);

	// 4. Cross-role reschedule into full waitlist-enabled shift saves 'waitlisted' and cancels prior
	const waitlistReschedule = await rescheduleShiftActionCore({
		event: { cookies: {}, fetch: async () => new Response() },
		assignmentId: 'assign-wa-cancelled',
		newShiftId: 'shift-wa-full',
		resolveSessionFn: session,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(waitlistReschedule.success, true);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === waitlistReschedule.newAssignmentId)
			?.status,
		'waitlisted'
	);
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-wa-cancelled')?.status,
		'cancelled'
	);
});

test('shift action core handlers preserve not_found payload parity for assignmentId', async () => {
	const now = new Date('2026-12-01T12:00:00.000Z');
	const verifiedSession = async () => ({
		user: { id: 'user-owner', email: 'owner@example.com' },
		verified: true
	});
	const load404 = async () => {
		const err = new Error('Assignment missing in API.');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const emptyMock = createMockServiceSupabase({});
	const baseEvent = { cookies: {}, fetch: async () => new Response() };

	// Case 1: 404 thrown by loadAssignmentContextFn without serviceSupabase
	const confirm404 = await confirmShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(confirm404.success, false);
	assert.equal(confirm404.reason, 'not_found');
	assert.equal(confirm404.message, 'Assignment missing in API.');
	assert.equal(confirm404.assignmentId, 'assign-missing');

	const cancel404 = await cancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(cancel404.success, false);
	assert.equal(cancel404.reason, 'not_found');
	assert.equal(cancel404.message, 'Assignment missing in API.');
	assert.equal(cancel404.assignmentId, 'assign-missing');

	const uncancel404 = await uncancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(uncancel404.success, false);
	assert.equal(uncancel404.reason, 'not_found');
	assert.equal(uncancel404.message, 'Assignment missing in API.');
	assert.equal(uncancel404.assignmentId, null);

	const reschedule404 = await rescheduleShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		newShiftId: 'shift-2',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(reschedule404.success, false);
	assert.equal(reschedule404.reason, 'not_found');
	assert.equal(reschedule404.message, 'Assignment missing in API.');
	assert.equal(reschedule404.assignmentId, null);

	// Case 2: Null context after serviceSupabase fallback finds no row
	const confirmNull = await confirmShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => emptyMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(confirmNull.success, false);
	assert.equal(confirmNull.reason, 'not_found');
	assert.equal(confirmNull.message, 'Shift signup not found.');
	assert.equal(confirmNull.assignmentId, 'assign-missing');

	const cancelNull = await cancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => emptyMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(cancelNull.success, false);
	assert.equal(cancelNull.reason, 'not_found');
	assert.equal(cancelNull.message, 'Shift signup not found.');
	assert.equal(cancelNull.assignmentId, 'assign-missing');

	const uncancelNull = await uncancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => emptyMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(uncancelNull.success, false);
	assert.equal(uncancelNull.reason, 'not_found');
	assert.equal(uncancelNull.message, 'Shift signup not found.');
	assert.equal(uncancelNull.assignmentId, null);

	const rescheduleNull = await rescheduleShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-missing',
		newShiftId: 'shift-2',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => emptyMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async () => null,
		now
	});
	assert.equal(rescheduleNull.success, false);
	assert.equal(rescheduleNull.reason, 'not_found');
	assert.equal(rescheduleNull.message, 'Shift signup not found.');
	assert.equal(rescheduleNull.assignmentId, null);
});

test('confirmShiftActionCore, cancelShiftActionCore, and uncancelShiftActionCore return update_failed on DB errors and fall back to callApiFn without serviceSupabase', async () => {
	const now = new Date('2026-12-01T12:00:00.000Z');
	const shiftStart = '2026-12-02T12:00:00.000Z';
	const shiftEnd = '2026-12-02T15:00:00.000Z';
	const verifiedSession = async () => ({
		user: { id: 'user-owner', email: 'owner@example.com' },
		verified: true
	});
	const baseEvent = { cookies: {}, fetch: async () => new Response() };

	// 1. update_failed handling via serviceSupabase
	const failingMock = createMockServiceSupabase({
		failHook(table, op) {
			if (table === 'volunteer_signup_shifts' && op === 'update') {
				return new Error('Simulated update failure');
			}
			return null;
		},
		volunteer_events: [{ id: 'evt-1', slug: 'winter-ride', title: 'Winter Ride' }],
		volunteer_opportunities: [
			{ id: 'opp-1', event_id: 'evt-1', title: 'Course Marshal', requires_approval: false }
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-1',
				opportunity_id: 'opp-1',
				starts_at: shiftStart,
				ends_at: shiftEnd,
				capacity: 5
			}
		],
		volunteer_signups: [
			{
				id: 'signup-1',
				event_id: 'evt-1',
				opportunity_id: 'opp-1',
				volunteer_user_id: 'user-owner',
				volunteer_email: 'owner@example.com'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-approved',
				signup_id: 'signup-1',
				shift_id: 'shift-1',
				status: 'approved',
				confirmed_at: null,
				cancelled_at: null
			},
			{
				id: 'assign-cancelled',
				signup_id: 'signup-1',
				shift_id: 'shift-1',
				status: 'cancelled',
				confirmed_at: null,
				cancelled_at: '2026-11-30T10:00:00.000Z'
			}
		]
	});

	const load404 = async () => {
		const err = new Error('Not found');
		/** @type {any} */ (err).status = 404;
		throw err;
	};
	const failedNotifications = [];

	const confirmFailed = await confirmShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-approved',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => failingMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(confirmFailed.success, false);
	assert.equal(confirmFailed.reason, 'update_failed');
	assert.equal(confirmFailed.message, 'Unable to confirm this shift.');
	assert.equal(confirmFailed.assignmentId, 'assign-approved');

	const cancelFailed = await cancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-approved',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => failingMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => failedNotifications.push({ id, type }),
		now
	});
	assert.equal(cancelFailed.success, false);
	assert.equal(cancelFailed.reason, 'update_failed');
	assert.equal(cancelFailed.message, 'Unable to cancel this shift.');
	assert.equal(cancelFailed.assignmentId, 'assign-approved');

	const uncancelFailed = await uncancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-cancelled',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => failingMock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => failedNotifications.push({ id, type }),
		now
	});
	assert.equal(uncancelFailed.success, false);
	assert.equal(uncancelFailed.reason, 'update_failed');
	assert.equal(uncancelFailed.message, 'Unable to re-activate this shift.');
	assert.equal(uncancelFailed.assignmentId, 'assign-cancelled');
	assert.equal(failedNotifications.length, 0);

	// 2. callApiFn fallback when serviceSupabase is unavailable
	/** @type {Array<{ resource: string, options: any }>} */
	const apiCalls = [];
	const recordCallApi = async (_fetchImpl, resource, options) => {
		apiCalls.push({ resource, options });
		return null;
	};
	const apiNotifications = [];

	const approvedContext = {
		assignment: {
			id: 'assign-api-1',
			signup_id: 'signup-1',
			shift_id: 'shift-1',
			status: 'approved',
			confirmed_at: null,
			cancelled_at: null
		},
		signup: {
			id: 'signup-1',
			event_id: 'evt-1',
			opportunity_id: 'opp-1',
			volunteer_user_id: 'user-owner',
			volunteer_email: 'owner@example.com'
		},
		shift: {
			id: 'shift-1',
			opportunity_id: 'opp-1',
			starts_at: shiftStart,
			ends_at: shiftEnd,
			capacity: 5
		},
		opportunity: {
			id: 'opp-1',
			event_id: 'evt-1',
			title: 'Course Marshal',
			requires_approval: false
		},
		event: { id: 'evt-1', slug: 'winter-ride', title: 'Winter Ride' }
	};

	const confirmApi = await confirmShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-api-1',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: async () => approvedContext,
		callApiFn: recordCallApi,
		fetchSingleFn: async () => null,
		now
	});
	assert.equal(confirmApi.success, true);

	const cancelApi = await cancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-api-1',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: async () => approvedContext,
		callApiFn: recordCallApi,
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => apiNotifications.push({ id, type }),
		now
	});
	assert.equal(cancelApi.success, true);

	const uncancelApi = await uncancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-api-2',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => null,
		loadAssignmentContextFn: async () => ({
			...approvedContext,
			assignment: {
				...approvedContext.assignment,
				id: 'assign-api-2',
				status: 'cancelled',
				cancelled_at: '2026-11-30T10:00:00.000Z'
			}
		}),
		callApiFn: recordCallApi,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => apiNotifications.push({ id, type }),
		now
	});
	assert.equal(uncancelApi.success, true);

	assert.deepEqual(apiCalls, [
		{
			resource: 'volunteer-signup-shifts',
			options: {
				id: 'assign-api-1',
				method: 'PUT',
				body: { confirmed_at: now.toISOString(), cancelled_at: null }
			}
		},
		{
			resource: 'volunteer-signup-shifts',
			options: {
				id: 'assign-api-1',
				method: 'PUT',
				body: { cancelled_at: now.toISOString(), status: 'cancelled', confirmed_at: null }
			}
		},
		{
			resource: 'volunteer-signup-shifts',
			options: {
				id: 'assign-api-2',
				method: 'PUT',
				body: { cancelled_at: null, status: 'approved', confirmed_at: null }
			}
		}
	]);
	assert.deepEqual(apiNotifications, [
		{ id: 'assign-api-1', type: 'cancel' },
		{ id: 'assign-api-2', type: 'register' }
	]);
});

test('uncancelShiftActionCore and rescheduleShiftActionCore map HTTP 409 capacity errors to full and rethrow non-409 errors', async () => {
	const now = new Date('2026-12-01T12:00:00.000Z');
	const futureStartA = '2026-12-20T14:00:00.000Z';
	const futureEndA = '2026-12-20T16:00:00.000Z';
	const futureStartB = '2026-12-20T16:30:00.000Z';
	const futureEndB = '2026-12-20T19:00:00.000Z';
	const verifiedSession = async () => ({
		user: { id: 'user-owner', email: 'owner@example.com' },
		verified: true
	});
	const baseEvent = { cookies: {}, fetch: async () => new Response() };
	const load404 = async () => {
		const err = new Error('Not found');
		/** @type {any} */ (err).status = 404;
		throw err;
	};

	const mock = createMockServiceSupabase({
		volunteer_events: [{ id: 'evt-1', slug: 'holiday-ride', title: 'Holiday Ride' }],
		volunteer_opportunities: [
			{ id: 'opp-1', event_id: 'evt-1', title: 'Course Marshal', requires_approval: false }
		],
		volunteer_opportunity_shifts: [
			{
				id: 'shift-full',
				opportunity_id: 'opp-1',
				starts_at: futureStartA,
				ends_at: futureEndA,
				capacity: 1
			},
			{
				id: 'shift-open',
				opportunity_id: 'opp-1',
				starts_at: futureStartB,
				ends_at: futureEndB,
				capacity: 5
			}
		],
		volunteer_signups: [
			{
				id: 'signup-owner',
				event_id: 'evt-1',
				opportunity_id: 'opp-1',
				volunteer_user_id: 'user-owner',
				volunteer_email: 'owner@example.com'
			},
			{
				id: 'signup-other',
				event_id: 'evt-1',
				opportunity_id: 'opp-1',
				volunteer_user_id: 'user-other',
				volunteer_email: 'other@example.com'
			}
		],
		volunteer_signup_shifts: [
			{
				id: 'assign-other-active',
				signup_id: 'signup-other',
				shift_id: 'shift-full',
				status: 'approved',
				confirmed_at: null,
				cancelled_at: null
			},
			{
				id: 'assign-owner-cancelled',
				signup_id: 'signup-owner',
				shift_id: 'shift-full',
				status: 'cancelled',
				confirmed_at: null,
				cancelled_at: '2026-11-30T10:00:00.000Z'
			},
			{
				id: 'assign-owner-active',
				signup_id: 'signup-owner',
				shift_id: 'shift-open',
				status: 'approved',
				confirmed_at: null,
				cancelled_at: null
			}
		]
	});

	const notifications = [];

	// 1. uncancelShiftActionCore -> HTTP 409 / full error mapped to full
	const uncancelFull = await uncancelShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-owner-cancelled',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(uncancelFull.success, false);
	assert.equal(uncancelFull.reason, 'full');
	assert.equal(uncancelFull.message, 'This shift is already full.');
	assert.equal(uncancelFull.assignmentId, 'assign-owner-cancelled');
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-owner-cancelled')?.status,
		'cancelled'
	);

	// 2. rescheduleShiftActionCore -> HTTP 409 / full error mapped to full
	const rescheduleFull = await rescheduleShiftActionCore({
		event: baseEvent,
		assignmentId: 'assign-owner-active',
		newShiftId: 'shift-full',
		resolveSessionFn: verifiedSession,
		getServiceSupabaseFn: () => mock.client,
		loadAssignmentContextFn: load404,
		callApiFn: async () => null,
		fetchListFn: async () => [],
		fetchSingleFn: async () => null,
		sendHostNotificationFn: async (_f, id, type) => notifications.push({ id, type }),
		now
	});
	assert.equal(rescheduleFull.success, false);
	assert.equal(rescheduleFull.reason, 'full');
	assert.equal(rescheduleFull.message, 'This shift is already full.');
	assert.equal(rescheduleFull.assignmentId, 'assign-owner-active');
	assert.equal(
		mock.state.volunteer_signup_shifts.find((r) => r.id === 'assign-owner-active')?.status,
		'approved'
	);
	assert.equal(notifications.length, 0);

	// 3. Non-409 API error (e.g., 400 bad request) is rethrown on callApiFn fallback
	await assert.rejects(
		() =>
			uncancelShiftActionCore({
				event: baseEvent,
				assignmentId: 'assign-owner-cancelled',
				resolveSessionFn: verifiedSession,
				getServiceSupabaseFn: () => null,
				loadAssignmentContextFn: async () => ({
					assignment: {
						id: 'assign-owner-cancelled',
						signup_id: 'signup-owner',
						shift_id: 'shift-full',
						status: 'cancelled',
						cancelled_at: '2026-11-30T10:00:00.000Z'
					},
					signup: {
						id: 'signup-owner',
						event_id: 'evt-1',
						opportunity_id: 'opp-1',
						volunteer_user_id: 'user-owner',
						volunteer_email: 'owner@example.com'
					},
					shift: {
						id: 'shift-full',
						starts_at: futureStartA,
						ends_at: futureEndA,
						capacity: 1
					},
					opportunity: { id: 'opp-1', event_id: 'evt-1', requires_approval: false },
					event: { id: 'evt-1', slug: 'holiday-ride', title: 'Holiday Ride' }
				}),
				callApiFn: async () => {
					const err = new Error('Invalid shift update payload');
					/** @type {any} */ (err).status = 400;
					throw err;
				},
				fetchListFn: async () => [],
				fetchSingleFn: async () => null,
				sendHostNotificationFn: async () => null,
				now
			}),
		(err) => /** @type {any} */ (err)?.status === 400
	);
});
