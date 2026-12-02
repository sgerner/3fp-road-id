import {
	deriveInitialAssignmentStatus,
	ensureTargetRoleSignup,
	rescheduleShiftActionCore,
	uncancelShiftActionCore,
	verifyShiftSignupOwnership
} from '#lib/server/volunteerShiftActionsCore.js';

const CONFIRM_WINDOW_HOURS = 48;
const CANCELLED_STATUSES = new Set(['cancelled', 'no_show', 'declined']);
const WAITLIST_STATUSES = new Set(['waitlisted']);
const APPROVED_STATUSES = new Set(['approved', 'confirmed', 'checked_in']);

/**
 * @param {any} params
 */
function buildQueryString(params) {
	if (!params) return '';
	if (typeof params === 'string') return params;
	if (params instanceof URLSearchParams) {
		const qs = params.toString();
		return qs ? `?${qs}` : '';
	}
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === null || value === undefined) continue;
		if (Array.isArray(value)) {
			for (const item of value) {
				if (item === null || item === undefined) continue;
				search.append(key, String(item));
			}
			continue;
		}
		search.set(key, String(value));
	}
	const qs = search.toString();
	return qs ? `?${qs}` : '';
}

/**
 * @param {any} fetchImpl
 * @param {any} resource
 * @param {any} [param2]
 */
async function callApi(fetchImpl, resource, { id, params, method = 'GET', body } = {}) {
	if (!fetchImpl || typeof fetchImpl !== 'function') {
		throw new Error('A fetch implementation is required for volunteer shift actions.');
	}
	if (!resource) {
		throw new Error('A resource path is required for volunteer shift API calls.');
	}

	const qs = buildQueryString(params);
	const path = `/api/v1/${resource}${id ? `/${id}` : ''}${qs}`;
	const init = { method, headers: {} };
	if (body !== undefined) {
		init.body = typeof body === 'string' ? body : JSON.stringify(body);
		init.headers['Content-Type'] = 'application/json';
	}

	const response = await fetchImpl(path, init);
	const text = await response.text();
	/** @type {any} */
	let payload = null;
	if (text) {
		try {
			payload = JSON.parse(text);
		} catch {
			payload = text;
		}
	}

	if (!response.ok) {
		const message =
			payload?.error || payload?.message || response.statusText || 'Volunteer API request failed';
		const error = new Error(message);
		/** @type {any} */ (error).status = response.status;
		/** @type {any} */ (error).payload = payload;
		throw error;
	}

	return payload ?? null;
}

/**
 * @param {any} fetchImpl
 * @param {any} resource
 * @param {any} [options]
 */
async function fetchSingle(fetchImpl, resource, options = {}) {
	try {
		const payload = await callApi(fetchImpl, resource, options);
		if (!payload) return null;
		const data = payload?.data ?? payload;
		if (!data) return null;
		if (Array.isArray(data)) return data[0] ?? null;
		return data;
	} catch (err) {
		if (err?.status === 404) return null;
		throw err;
	}
}

/**
 * @param {any} fetchImpl
 * @param {any} resource
 * @param {any} [options]
 */
async function fetchList(fetchImpl, resource, options = {}) {
	try {
		const payload = await callApi(fetchImpl, resource, options);
		const data = payload?.data ?? payload;
		if (Array.isArray(data)) return data;
		if (!data) return [];
		return [data];
	} catch (err) {
		if (err?.status === 404 || err?.status === 403) return [];
		throw err;
	}
}

/**
 * @param {any} value
 */
function normalizeId(value) {
	if (value === null || value === undefined) return null;
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	const trimmed = String(value).trim();
	if (!trimmed) return null;
	const num = Number(trimmed);
	return Number.isFinite(num) ? num : trimmed;
}

/**
 * @param {any} value
 */
function parseDate(value) {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.valueOf())) return null;
	return date;
}

/**
 * @param {any} status
 */
function isCancelled(status) {
	if (!status) return false;
	return CANCELLED_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} status
 */
function isWaitlisted(status) {
	if (!status) return false;
	return WAITLIST_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} status
 */
function isApproved(status) {
	if (!status) return false;
	return APPROVED_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} fetchImpl
 * @param {any} assignmentId
 */
async function loadAssignmentContext(fetchImpl, assignmentId) {
	const assignment = await fetchSingle(fetchImpl, 'volunteer-signup-shifts', {
		id: assignmentId,
		params: {
			select: 'id,signup_id,shift_id,status,confirmed_at,cancelled_at'
		}
	});
	if (!assignment) {
		const notFound = new Error('Shift signup not found.');
		/** @type {any} */ (notFound).status = 404;
		throw notFound;
	}

	const signupId = normalizeId(assignment.signup_id ?? assignment.signupId);
	const shiftId = normalizeId(assignment.shift_id ?? assignment.shiftId);
	if (!signupId || !shiftId) {
		const invalid = new Error('Incomplete signup shift record.');
		/** @type {any} */ (invalid).status = 400;
		throw invalid;
	}

	const signup = await fetchSingle(fetchImpl, 'volunteer-signups', {
		id: signupId,
		params: {
			select:
				'id,event_id,opportunity_id,volunteer_user_id,volunteer_email,volunteer_name,volunteer_phone,emergency_contact_name,emergency_contact_phone,signed_waiver,source'
		}
	});
	if (!signup) {
		const missingSignup = new Error('Signup record not found.');
		/** @type {any} */ (missingSignup).status = 404;
		throw missingSignup;
	}

	const shift = await fetchSingle(fetchImpl, 'volunteer-opportunity-shifts', {
		id: shiftId,
		params: {
			select:
				'id,opportunity_id,starts_at,ends_at,timezone,location_name,location_address,capacity,notes'
		}
	});
	if (!shift) {
		const missingShift = new Error('Shift record not found.');
		/** @type {any} */ (missingShift).status = 404;
		throw missingShift;
	}

	const opportunityId = normalizeId(shift.opportunity_id ?? shift.opportunityId);
	const opportunity = opportunityId
		? await fetchSingle(fetchImpl, 'volunteer-opportunities', {
				id: opportunityId,
				params: {
					select: 'id,event_id,title,description,requires_approval'
				}
			})
		: null;

	const eventId = normalizeId(
		opportunity?.event_id ?? opportunity?.eventId ?? signup?.event_id ?? signup?.eventId ?? null
	);
	const event = eventId
		? await fetchSingle(fetchImpl, 'volunteer-events', {
				id: eventId,
				params: {
					select:
						'id,slug,title,event_start,event_end,timezone,location_name,location_address,status,host_user_id,host_group_id,contact_email,contact_phone,cancel_notifications,register_notifications'
				}
			})
		: null;

	return { assignment, signup, shift, opportunity, event };
}

/**
 * @param {any} shift
 * @param {any} [now]
 */
function ensureWithinConfirmWindow(shift, now = new Date()) {
	const shiftStart = parseDate(shift?.starts_at ?? shift?.startsAt ?? null);
	if (!shiftStart) return { ok: false, reason: 'missing_start' };
	const diffMs = shiftStart.getTime() - now.getTime();
	const hoursUntil = diffMs / (1000 * 60 * 60);
	if (hoursUntil > CONFIRM_WINDOW_HOURS) {
		return { ok: false, reason: 'too_early', hoursUntil };
	}
	if (hoursUntil < 0) {
		return { ok: false, reason: 'already_started', hoursUntil };
	}
	return { ok: true, hoursUntil };
}

/**
 * @param {any} shift
 * @param {any} assignment
 * @param {any} [now]
 */
function canCancelShift(shift, assignment, now = new Date()) {
	if (isCancelled(assignment?.status) || assignment?.cancelled_at)
		return { ok: false, reason: 'already_cancelled' };
	const shiftEnd = parseDate(shift?.ends_at ?? shift?.endsAt ?? null);
	if (shiftEnd && shiftEnd.getTime() < now.getTime()) {
		return { ok: false, reason: 'completed' };
	}
	return { ok: true };
}

/**
 * @param {any} value
 */
function normalizeCapacity(value) {
	if (value === null || value === undefined) return null;
	const num = Number(value);
	if (!Number.isFinite(num)) return null;
	return Math.max(0, Math.floor(num));
}

/**
 * @param {any} fetchImpl
 * @param {any} shift
 * @param {any} [param2]
 */
async function assertCapacityAvailable(fetchImpl, shift, { excludeAssignmentId } = {}) {
	const shiftId = normalizeId(shift?.id);
	if (!shiftId) {
		const invalid = new Error('Shift is missing an identifier.');
		/** @type {any} */ (invalid).status = 400;
		throw invalid;
	}
	const capacity = normalizeCapacity(shift?.capacity ?? shift?.max_volunteers ?? null);
	if (capacity === null) {
		return { capacity: null, remaining: null, count: null };
	}
	const rows = await fetchList(fetchImpl, 'volunteer-signup-shifts', {
		params: {
			shift_id: `eq.${shiftId}`,
			select: 'id,status,cancelled_at'
		}
	});
	let count = 0;
	for (const row of rows) {
		const rowId = normalizeId(row?.id);
		if (excludeAssignmentId && rowId && Number(rowId) === Number(excludeAssignmentId)) continue;
		const status = row?.status ?? null;
		if (isCancelled(status) || row?.cancelled_at) continue;
		if (isWaitlisted(status)) continue;
		count += 1;
	}
	const remaining = Math.max(0, capacity - count);
	if (remaining <= 0) {
		const full = new Error('This shift is already full.');
		/** @type {any} */ (full).status = 409;
		throw full;
	}
	return { capacity, remaining, count };
}

/**
 * @param {any} param0
 */
function buildActionResult({
	success,
	reason,
	message,
	assignmentId,
	event,
	shift,
	newAssignmentId
}) {
	return {
		success: success === true,
		reason: reason ?? null,
		message: message ?? null,
		assignmentId: assignmentId ?? null,
		event: event ?? null,
		shift: shift ?? null,
		newAssignmentId: newAssignmentId ?? null
	};
}

/**
 * @param {any} fetchImpl
 * @param {any} assignmentId
 * @param {any} type
 */
async function sendHostNotification(fetchImpl, assignmentId, type) {
	const normalizedId = normalizeId(assignmentId);
	const normalizedType = typeof type === 'string' ? type.toLowerCase() : '';
	if (!normalizedId) return;
	if (!['register', 'cancel'].includes(normalizedType)) return;
	try {
		await callApi(fetchImpl, 'volunteer-host-notifications', {
			method: 'POST',
			body: {
				assignment_id: normalizedId,
				type: normalizedType
			}
		});
	} catch (error) {
		console.warn('Failed to trigger volunteer host notification', error);
	}
}

/**
 * @param {any} event
 * @param {any} assignmentId
 */
export async function confirmShiftAction(event, assignmentId) {
	const { fetch } = event;

	/** @type {any} */
	let context;
	try {
		context = await loadAssignmentContext(fetch, assignmentId);
	} catch (err) {
		if (err?.status === 404) {
			return buildActionResult({ success: false, reason: 'not_found', message: err.message });
		}
		throw err;
	}

	if (isCancelled(context.assignment?.status) || context.assignment?.cancelled_at) {
		return buildActionResult({
			success: false,
			reason: 'cancelled',
			message: 'This shift has already been cancelled.'
		});
	}

	if (isWaitlisted(context.assignment?.status)) {
		return buildActionResult({
			success: false,
			reason: 'waitlisted',
			message: 'This shift is currently waitlisted and cannot be confirmed.'
		});
	}

	if (!isApproved(context.assignment?.status)) {
		return buildActionResult({
			success: false,
			reason: 'not_approved',
			message: 'This shift has not been approved yet.'
		});
	}

	if (context.assignment?.confirmed_at) {
		return buildActionResult({
			success: false,
			reason: 'already_confirmed',
			message: 'This shift has already been confirmed.'
		});
	}

	const confirmWindow = ensureWithinConfirmWindow(context.shift);
	if (!confirmWindow.ok) {
		return buildActionResult({
			success: false,
			reason: confirmWindow.reason,
			message: 'Shifts can only be confirmed within 48 hours of the start time.'
		});
	}

	/** @type {any} */
	const body = {
		confirmed_at: new Date().toISOString(),
		cancelled_at: null
	};

	await callApi(fetch, 'volunteer-signup-shifts', {
		id: assignmentId,
		method: 'PUT',
		body
	});

	return buildActionResult({
		success: true,
		assignmentId,
		event: context.event,
		shift: context.shift
	});
}

/**
 * @param {any} event
 * @param {any} assignmentId
 */
export async function cancelShiftAction(event, assignmentId) {
	const { fetch } = event;

	/** @type {any} */
	let context;
	try {
		context = await loadAssignmentContext(fetch, assignmentId);
	} catch (err) {
		if (err?.status === 404) {
			return buildActionResult({ success: false, reason: 'not_found', message: err.message });
		}
		throw err;
	}

	const cancellation = canCancelShift(context.shift, context.assignment);
	if (!cancellation.ok) {
		return buildActionResult({
			success: false,
			reason: cancellation.reason,
			message: 'This shift can no longer be cancelled.'
		});
	}

	/** @type {any} */
	const body = {
		cancelled_at: new Date().toISOString(),
		status: 'cancelled',
		confirmed_at: null
	};

	await callApi(fetch, 'volunteer-signup-shifts', {
		id: assignmentId,
		method: 'PUT',
		body
	});

	await sendHostNotification(fetch, assignmentId, 'cancel');

	return buildActionResult({
		success: true,
		assignmentId,
		event: context.event,
		shift: context.shift
	});
}

/**
 * @param {any} event
 * @param {any} assignmentId
 * @param {any} [deps]
 */
export async function uncancelShiftAction(event, assignmentId, deps = {}) {
	return uncancelShiftActionCore({
		event,
		assignmentId,
		resolveSessionFn:
			deps.resolveSessionFn ?? (await import('#lib/server/session.js')).resolveVerifiedSession,
		getServiceSupabaseFn:
			deps.getServiceSupabaseFn ??
			(await import('#lib/server/supabaseClient.js')).createServiceSupabaseClient,
		loadAssignmentContextFn: deps.loadAssignmentContextFn ?? loadAssignmentContext,
		callApiFn: deps.callApiFn ?? callApi,
		fetchListFn: deps.fetchListFn ?? fetchList,
		fetchSingleFn: deps.fetchSingleFn ?? fetchSingle,
		sendHostNotificationFn: deps.sendHostNotificationFn ?? sendHostNotification,
		now: deps.now
	});
}

/**
 * @param {any} event
 * @param {any} assignmentId
 * @param {any} newShiftId
 * @param {any} [deps]
 */
export async function rescheduleShiftAction(event, assignmentId, newShiftId, deps = {}) {
	return rescheduleShiftActionCore({
		event,
		assignmentId,
		newShiftId,
		resolveSessionFn:
			deps.resolveSessionFn ?? (await import('#lib/server/session.js')).resolveVerifiedSession,
		getServiceSupabaseFn:
			deps.getServiceSupabaseFn ??
			(await import('#lib/server/supabaseClient.js')).createServiceSupabaseClient,
		loadAssignmentContextFn: deps.loadAssignmentContextFn ?? loadAssignmentContext,
		callApiFn: deps.callApiFn ?? callApi,
		fetchListFn: deps.fetchListFn ?? fetchList,
		fetchSingleFn: deps.fetchSingleFn ?? fetchSingle,
		sendHostNotificationFn: deps.sendHostNotificationFn ?? sendHostNotification,
		now: deps.now
	});
}

export const shiftActionsHelpers = {
	confirmShiftAction,
	cancelShiftAction,
	uncancelShiftAction,
	rescheduleShiftAction,
	CONFIRM_WINDOW_HOURS
};

export {
	assertCapacityAvailable,
	callApi,
	deriveInitialAssignmentStatus,
	ensureTargetRoleSignup,
	fetchList,
	fetchSingle,
	normalizeId,
	parseDate,
	isCancelled,
	isWaitlisted,
	isApproved,
	loadAssignmentContext,
	verifyShiftSignupOwnership
};
