import { fail } from '@sveltejs/kit';

const CONFIRM_WINDOW_HOURS = 48;
const CANCELLED_STATUSES = new Set(['cancelled', 'no_show', 'declined']);
const WAITLIST_STATUSES = new Set(['waitlisted']);
const APPROVED_STATUSES = new Set(['approved', 'confirmed', 'checked_in']);

/**
 * @param {any} value
 */
function safeTrim(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

/**
 * @param {any} value
 */
function normalizeShiftActionId(value) {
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
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.valueOf())) return null;
	return date;
}

/**
 * @param {any} status
 */
function isCancelledStatus(status) {
	if (!status) return false;
	return CANCELLED_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} status
 */
function isWaitlistedStatus(status) {
	if (!status) return false;
	return WAITLIST_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} status
 */
function isApprovedStatus(status) {
	if (!status) return false;
	return APPROVED_STATUSES.has(String(status).toLowerCase());
}

/**
 * @param {any} shift
 * @param {Date} [now]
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
 * Compare-and-set linking of an unowned signup record to a verified user ID.
 *
 * @param {any} serviceSupabase
 * @param {any} signup
 * @param {any} userId
 */
async function linkUnownedSignupToUser(serviceSupabase, signup, userId) {
	if (!serviceSupabase || !signup?.id || !userId) return null;
	if (safeTrim(signup.volunteer_user_id ?? signup.volunteerUserId)) return null;
	let query = serviceSupabase
		.from('volunteer_signups')
		.update({ volunteer_user_id: userId })
		.eq('id', signup.id)
		.is('volunteer_user_id', null);
	const signupEmail = signup.volunteer_email ?? signup.volunteerEmail;
	if (signupEmail) {
		query = query.eq('volunteer_email', signupEmail);
	}
	const { data, error } = await query.select('id,volunteer_user_id').maybeSingle();
	if (error) {
		console.warn('Failed to backfill volunteer_user_id on signup', signup.id, error);
		return null;
	}
	return data ?? null;
}

/**
 * Loads signups owned by a verified user ID plus unowned signups matching their
 * verified email address via the service-role client, compare-and-set backfilling
 * volunteer_user_id on email-matched rows.
 *
 * @param {{
 *   serviceSupabase: any,
 *   userId: any,
 *   sessionEmail?: string | null
 * }} params
 */
export async function loadOwnedVolunteerSignupsViaService({
	serviceSupabase,
	userId,
	sessionEmail = null
}) {
	if (!serviceSupabase || !userId) return [];

	const normalizedEmail = safeTrim(sessionEmail).toLowerCase();
	const emailPattern = normalizedEmail ? normalizedEmail.replace(/[\\%_]/g, '\\$&') : '';

	const [byUserRes, byEmailRes] = await Promise.all([
		serviceSupabase
			.from('volunteer_signups')
			.select('id,event_id,volunteer_user_id,volunteer_email')
			.eq('volunteer_user_id', userId)
			.order('created_at', { ascending: false })
			.limit(200),
		normalizedEmail
			? serviceSupabase
					.from('volunteer_signups')
					.select('id,event_id,volunteer_user_id,volunteer_email')
					.is('volunteer_user_id', null)
					.ilike('volunteer_email', emailPattern)
					.order('created_at', { ascending: false })
					.limit(200)
			: Promise.resolve({ data: [], error: null })
	]);

	if (byUserRes.error) throw byUserRes.error;
	if (byEmailRes.error) throw byEmailRes.error;

	const ownedByUser = Array.isArray(byUserRes.data) ? byUserRes.data : [];
	const matchedUnowned = (Array.isArray(byEmailRes.data) ? byEmailRes.data : []).filter(
		(row) =>
			!safeTrim(row?.volunteer_user_id) &&
			safeTrim(row?.volunteer_email).toLowerCase() === normalizedEmail
	);

	if (matchedUnowned.length) {
		await Promise.all(
			matchedUnowned.map(async (row) => {
				const linked = await linkUnownedSignupToUser(serviceSupabase, row, userId);
				if (linked?.volunteer_user_id) {
					row.volunteer_user_id = linked.volunteer_user_id;
				}
			})
		);
	}

	const deduped = new Map();
	for (const row of [...ownedByUser, ...matchedUnowned]) {
		const id = normalizeShiftActionId(row?.id);
		if (id === null || deduped.has(String(id))) continue;
		deduped.set(String(id), row);
	}

	return Array.from(deduped.values());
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
 * @param {any} shift
 * @param {any} assignment
 * @param {Date} [now]
 */
function canCancelOrRescheduleShift(shift, assignment, now = new Date()) {
	if (isCancelledStatus(assignment?.status) || assignment?.cancelled_at) {
		return { ok: false, reason: 'already_cancelled' };
	}
	const shiftEnd = parseDate(shift?.ends_at ?? shift?.endsAt ?? null);
	if (shiftEnd && shiftEnd.getTime() < now.getTime()) {
		return { ok: false, reason: 'completed' };
	}
	return { ok: true };
}

/**
 * Derives initial volunteer shift status from the event's require_signup_approval
 * flag and the opportunity's requires_approval flag.
 *
 * @param {any} opportunity
 * @param {any} [event]
 * @returns {'pending' | 'approved'}
 */
export function deriveInitialAssignmentStatus(opportunity, event = null) {
	if (!opportunity || typeof opportunity !== 'object') return 'pending';
	const opportunityRequiresApproval = Boolean(
		opportunity.requires_approval ?? opportunity.requiresApproval ?? false
	);
	const eventRequiresApproval = Boolean(
		event?.require_signup_approval ?? event?.requireSignupApproval ?? false
	);
	return opportunityRequiresApproval || eventRequiresApproval ? 'pending' : 'approved';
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
 * Verifies that the request carries an authenticated session and that the
 * session user owns the signup record associated with the shift assignment.
 *
 * @param {{
 *   event: any,
 *   signup: any,
 *   resolveSessionFn: (cookies: any) => Promise<any>,
 *   fetchSingleFn?: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   serviceSupabase?: any
 * }} params
 */
export async function verifyShiftSignupOwnership({
	event,
	signup,
	resolveSessionFn,
	fetchSingleFn,
	serviceSupabase
}) {
	const session =
		typeof resolveSessionFn === 'function' ? await resolveSessionFn(event?.cookies) : null;
	const user = session?.verified === false ? null : (session?.user ?? null);
	if (!user?.id) {
		return {
			ok: false,
			reason: 'login_required',
			message: 'Please sign in to manage your volunteer shifts.',
			user: null
		};
	}

	if (!signup) {
		return {
			ok: false,
			reason: 'not_found',
			message: 'Signup record not found.',
			user
		};
	}

	const signupUserId = safeTrim(signup.volunteer_user_id ?? signup.volunteerUserId);
	if (signupUserId) {
		if (signupUserId === String(user.id)) {
			return { ok: true, user };
		}
		return {
			ok: false,
			reason: 'forbidden',
			message: 'We could not verify access to that shift.',
			user
		};
	}

	let sessionEmail = safeTrim(user.email).toLowerCase();
	if (!sessionEmail && serviceSupabase) {
		const { data: profile } = await serviceSupabase
			.from('profiles')
			.select('email')
			.eq('user_id', user.id)
			.maybeSingle();
		sessionEmail = safeTrim(profile?.email).toLowerCase();
	}
	if (!sessionEmail && typeof fetchSingleFn === 'function' && event?.fetch) {
		const profile = await fetchSingleFn(event.fetch, 'profiles', {
			params: {
				user_id: `eq.${user.id}`,
				select: 'email',
				single: 'true'
			}
		}).catch(() => null);
		sessionEmail = safeTrim(profile?.email).toLowerCase();
	}

	const signupEmail = safeTrim(signup.volunteer_email ?? signup.volunteerEmail).toLowerCase();
	if (sessionEmail && signupEmail && sessionEmail === signupEmail) {
		return { ok: true, user, sessionEmail };
	}

	return {
		ok: false,
		reason: 'forbidden',
		message: 'We could not verify access to that shift.',
		user
	};
}

/**
 * @param {any} serviceSupabase
 * @param {any} assignmentId
 */
async function loadAssignmentContextViaService(serviceSupabase, assignmentId) {
	if (!serviceSupabase) return null;
	const { data: assignment, error: assignmentErr } = await serviceSupabase
		.from('volunteer_signup_shifts')
		.select('id,signup_id,shift_id,status,confirmed_at,cancelled_at')
		.eq('id', assignmentId)
		.maybeSingle();
	if (assignmentErr) throw assignmentErr;
	if (!assignment) return null;

	const signupId = normalizeShiftActionId(assignment.signup_id);
	const shiftId = normalizeShiftActionId(assignment.shift_id);
	if (!signupId || !shiftId) return null;

	const [{ data: signup, error: signupErr }, { data: shift, error: shiftErr }] = await Promise.all([
		serviceSupabase
			.from('volunteer_signups')
			.select(
				'id,event_id,opportunity_id,volunteer_user_id,volunteer_email,volunteer_name,volunteer_phone,emergency_contact_name,emergency_contact_phone,signed_waiver,source'
			)
			.eq('id', signupId)
			.maybeSingle(),
		serviceSupabase
			.from('volunteer_opportunity_shifts')
			.select(
				'id,opportunity_id,starts_at,ends_at,timezone,location_name,location_address,capacity,notes'
			)
			.eq('id', shiftId)
			.maybeSingle()
	]);
	if (signupErr) throw signupErr;
	if (shiftErr) throw shiftErr;
	if (!signup || !shift) return null;

	const opportunityId = normalizeShiftActionId(shift.opportunity_id);
	const { data: opportunity, error: oppErr } = opportunityId
		? await serviceSupabase
				.from('volunteer_opportunities')
				.select('id,event_id,title,description,requires_approval')
				.eq('id', opportunityId)
				.maybeSingle()
		: { data: null, error: null };
	if (oppErr) throw oppErr;

	const eventId = normalizeShiftActionId(opportunity?.event_id ?? signup?.event_id ?? null);
	const { data: event, error: eventErr } = eventId
		? await serviceSupabase
				.from('volunteer_events')
				.select(
					'id,slug,title,event_start,event_end,timezone,location_name,location_address,status,host_user_id,host_group_id,contact_email,contact_phone,cancel_notifications,register_notifications'
				)
				.eq('id', eventId)
				.maybeSingle()
		: { data: null, error: null };
	if (eventErr) throw eventErr;

	return { assignment, signup, shift, opportunity, event };
}

/**
 * Asserts shift capacity using serviceSupabase when available (for full cross-volunteer
 * visibility) or fetchListFn as a fallback.
 *
 * @param {{
 *   serviceSupabase?: any,
 *   fetchImpl?: any,
 *   fetchListFn?: (fetchImpl: any, resource: string, options?: any) => Promise<any[]>,
 *   shift: any,
 *   excludeAssignmentId?: any
 * }} params
 */
async function assertShiftCapacityAvailable({
	serviceSupabase,
	fetchImpl,
	fetchListFn,
	shift,
	excludeAssignmentId
}) {
	const shiftId = normalizeShiftActionId(shift?.id);
	if (!shiftId) {
		const invalid = new Error('Shift is missing an identifier.');
		/** @type {any} */ (invalid).status = 400;
		throw invalid;
	}
	const capacity = normalizeCapacity(shift?.capacity ?? shift?.max_volunteers ?? null);
	if (capacity === null) {
		return { capacity: null, remaining: null, count: null };
	}

	/** @type {any[]} */
	let rows = [];
	if (serviceSupabase) {
		const { data, error } = await serviceSupabase
			.from('volunteer_signup_shifts')
			.select('id,status,cancelled_at')
			.eq('shift_id', shiftId);
		if (error) throw error;
		rows = data ?? [];
	} else if (typeof fetchListFn === 'function' && fetchImpl) {
		rows = await fetchListFn(fetchImpl, 'volunteer-signup-shifts', {
			params: {
				shift_id: `eq.${shiftId}`,
				select: 'id,status,cancelled_at'
			}
		});
	}

	let count = 0;
	for (const row of rows) {
		const rowId = normalizeShiftActionId(row?.id);
		if (
			excludeAssignmentId !== null &&
			excludeAssignmentId !== undefined &&
			rowId !== null &&
			String(rowId) === String(excludeAssignmentId)
		) {
			continue;
		}
		const status = row?.status ?? null;
		if (isCancelledStatus(status) || row?.cancelled_at) continue;
		if (isWaitlistedStatus(status)) continue;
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
 * Resolves an existing signup for the target opportunity or creates a new one
 * using the service-role client when rescheduling across roles at the same event.
 *
 * @param {{
 *   serviceSupabase: any,
 *   currentSignup: any,
 *   user: any,
 *   targetEventId: any,
 *   targetOpportunityId: any,
 *   currentOpportunityId: any
 * }} params
 */
export async function ensureTargetRoleSignup({
	serviceSupabase,
	currentSignup,
	user,
	targetEventId,
	targetOpportunityId,
	currentOpportunityId
}) {
	const currentSignupOppId = normalizeShiftActionId(
		currentSignup?.opportunity_id ?? currentSignup?.opportunityId ?? currentOpportunityId
	);
	const sameOpportunity =
		currentSignupOppId !== null && String(currentSignupOppId) === String(targetOpportunityId);

	if (sameOpportunity) {
		if (serviceSupabase && !safeTrim(currentSignup?.volunteer_user_id) && user?.id) {
			const { data: linked } = await serviceSupabase
				.from('volunteer_signups')
				.update({ volunteer_user_id: user.id })
				.eq('id', currentSignup.id)
				.select('*')
				.maybeSingle();
			if (linked) {
				return { signup: linked, createdSignupId: null };
			}
		}
		return { signup: currentSignup, createdSignupId: null };
	}

	if (!serviceSupabase) {
		const unavailable = new Error(
			'Supabase service role client is required for cross-role shifts.'
		);
		/** @type {any} */ (unavailable).status = 503;
		throw unavailable;
	}

	const { data: existingByUser, error: userLookupErr } = await serviceSupabase
		.from('volunteer_signups')
		.select('*')
		.eq('event_id', targetEventId)
		.eq('opportunity_id', targetOpportunityId)
		.eq('volunteer_user_id', user.id)
		.order('created_at', { ascending: false })
		.limit(1);
	if (userLookupErr) throw userLookupErr;
	if (Array.isArray(existingByUser) && existingByUser[0]?.id) {
		return { signup: existingByUser[0], createdSignupId: null };
	}

	const candidateEmail = safeTrim(user?.email).toLowerCase();
	if (candidateEmail) {
		const emailPattern = candidateEmail.replace(/[\\%_]/g, '\\$&');
		const { data: existingByEmail, error: emailLookupErr } = await serviceSupabase
			.from('volunteer_signups')
			.select('*')
			.eq('event_id', targetEventId)
			.eq('opportunity_id', targetOpportunityId)
			.is('volunteer_user_id', null)
			.ilike('volunteer_email', emailPattern)
			.order('created_at', { ascending: false })
			.limit(1);
		if (emailLookupErr) throw emailLookupErr;
		const match = existingByEmail?.[0];
		if (match?.id && safeTrim(match.volunteer_email).toLowerCase() === candidateEmail) {
			const { data: linked, error: linkErr } = await serviceSupabase
				.from('volunteer_signups')
				.update({ volunteer_user_id: user.id })
				.eq('id', match.id)
				.eq('volunteer_email', match.volunteer_email)
				.is('volunteer_user_id', null)
				.select('*')
				.maybeSingle();
			if (linkErr) throw linkErr;
			if (!linked) {
				throw Object.assign(new Error('Volunteer signup changed. Please retry.'), { status: 409 });
			}
			return { signup: linked, createdSignupId: null };
		}
	}

	const insertPayload = {
		event_id: targetEventId,
		opportunity_id: targetOpportunityId,
		volunteer_user_id: user.id,
		volunteer_name:
			safeTrim(currentSignup?.volunteer_name) ||
			safeTrim(user?.user_metadata?.full_name) ||
			safeTrim(user?.email) ||
			'Volunteer',
		volunteer_email:
			safeTrim(currentSignup?.volunteer_email) || safeTrim(user?.email) || 'volunteer@3fp.org',
		volunteer_phone: currentSignup?.volunteer_phone ?? null,
		emergency_contact_name: currentSignup?.emergency_contact_name ?? null,
		emergency_contact_phone: currentSignup?.emergency_contact_phone ?? null,
		signed_waiver: Boolean(currentSignup?.signed_waiver ?? true),
		source: currentSignup?.source ?? 'rescheduled'
	};

	const { data: createdSignup, error: createSignupErr } = await serviceSupabase
		.from('volunteer_signups')
		.insert(insertPayload)
		.select('*')
		.single();
	if (createSignupErr || !createdSignup?.id) {
		throw createSignupErr || new Error('Unable to create signup for target role.');
	}

	return {
		signup: createdSignup,
		createdSignupId: createdSignup.id
	};
}

/**
 * Core implementation of confirmShiftAction with verified session resolution,
 * service-client fallback for email-matched signups, ownership verification,
 * compare-and-set volunteer_user_id linking, and confirm window validation.
 *
 * @param {{
 *   event: any,
 *   assignmentId: any,
 *   resolveSessionFn: (cookies: any) => Promise<any>,
 *   getServiceSupabaseFn: () => any,
 *   loadAssignmentContextFn?: (fetchImpl: any, assignmentId: any) => Promise<any>,
 *   callApiFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   fetchSingleFn?: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   now?: Date
 * }} params
 */
export async function confirmShiftActionCore({
	event,
	assignmentId,
	resolveSessionFn,
	getServiceSupabaseFn,
	loadAssignmentContextFn,
	callApiFn,
	fetchSingleFn,
	now = new Date()
}) {
	const fetchImpl = event?.fetch;
	const serviceSupabase =
		typeof getServiceSupabaseFn === 'function' ? getServiceSupabaseFn() : null;

	const session =
		typeof resolveSessionFn === 'function' ? await resolveSessionFn(event?.cookies) : null;
	if (!session?.verified || !session?.user?.id) {
		return buildActionResult({
			success: false,
			reason: 'login_required',
			message: 'Please sign in to manage your volunteer shifts.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let context = null;
	if (typeof loadAssignmentContextFn === 'function') {
		try {
			context = await loadAssignmentContextFn(fetchImpl, assignmentId);
		} catch (err) {
			if (err?.status === 404 && serviceSupabase) {
				context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
			} else if (err?.status === 404) {
				return buildActionResult({
					success: false,
					reason: 'not_found',
					message: err.message,
					assignmentId: normalizeShiftActionId(assignmentId)
				});
			} else {
				throw err;
			}
		}
	} else if (serviceSupabase) {
		context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
	}

	if (!context) {
		return buildActionResult({
			success: false,
			reason: 'not_found',
			message: 'Shift signup not found.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const ownership = await verifyShiftSignupOwnership({
		event,
		signup: context.signup,
		resolveSessionFn: async () => session,
		fetchSingleFn,
		serviceSupabase
	});
	if (!ownership.ok) {
		return buildActionResult({
			success: false,
			reason: ownership.reason,
			message: ownership.message,
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	if (isCancelledStatus(context.assignment?.status) || context.assignment?.cancelled_at) {
		return buildActionResult({
			success: false,
			reason: 'cancelled',
			message: 'This shift has already been cancelled.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	if (isWaitlistedStatus(context.assignment?.status)) {
		return buildActionResult({
			success: false,
			reason: 'waitlisted',
			message: 'This shift is currently waitlisted and cannot be confirmed.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	if (!isApprovedStatus(context.assignment?.status)) {
		return buildActionResult({
			success: false,
			reason: 'not_approved',
			message: 'This shift has not been approved yet.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	if (context.assignment?.confirmed_at) {
		return buildActionResult({
			success: false,
			reason: 'already_confirmed',
			message: 'This shift has already been confirmed.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const confirmWindow = ensureWithinConfirmWindow(context.shift, now);
	if (!confirmWindow.ok) {
		return buildActionResult({
			success: false,
			reason: confirmWindow.reason,
			message: `Shifts can only be confirmed within ${CONFIRM_WINDOW_HOURS} hours of the start time.`,
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const body = {
		confirmed_at: now.toISOString(),
		cancelled_at: null
	};

	if (serviceSupabase) {
		await linkUnownedSignupToUser(serviceSupabase, context.signup, ownership.user?.id);
		const { error: updateErr } = await serviceSupabase
			.from('volunteer_signup_shifts')
			.update(body)
			.eq('id', assignmentId);
		if (updateErr) {
			return buildActionResult({
				success: false,
				reason: 'update_failed',
				message: 'Unable to confirm this shift.',
				assignmentId: normalizeShiftActionId(assignmentId)
			});
		}
	} else {
		await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
			id: assignmentId,
			method: 'PUT',
			body
		});
	}

	return buildActionResult({
		success: true,
		assignmentId: normalizeShiftActionId(assignmentId),
		event: context.event,
		shift: context.shift
	});
}

/**
 * Core implementation of cancelShiftAction with verified session resolution,
 * service-client fallback for email-matched signups, ownership verification,
 * compare-and-set volunteer_user_id linking, and host notifications.
 *
 * @param {{
 *   event: any,
 *   assignmentId: any,
 *   resolveSessionFn: (cookies: any) => Promise<any>,
 *   getServiceSupabaseFn: () => any,
 *   loadAssignmentContextFn?: (fetchImpl: any, assignmentId: any) => Promise<any>,
 *   callApiFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   fetchSingleFn?: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   sendHostNotificationFn?: (fetchImpl: any, assignmentId: any, type: string) => Promise<any>,
 *   now?: Date
 * }} params
 */
export async function cancelShiftActionCore({
	event,
	assignmentId,
	resolveSessionFn,
	getServiceSupabaseFn,
	loadAssignmentContextFn,
	callApiFn,
	fetchSingleFn,
	sendHostNotificationFn,
	now = new Date()
}) {
	const fetchImpl = event?.fetch;
	const serviceSupabase =
		typeof getServiceSupabaseFn === 'function' ? getServiceSupabaseFn() : null;

	const session =
		typeof resolveSessionFn === 'function' ? await resolveSessionFn(event?.cookies) : null;
	if (!session?.verified || !session?.user?.id) {
		return buildActionResult({
			success: false,
			reason: 'login_required',
			message: 'Please sign in to manage your volunteer shifts.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let context = null;
	if (typeof loadAssignmentContextFn === 'function') {
		try {
			context = await loadAssignmentContextFn(fetchImpl, assignmentId);
		} catch (err) {
			if (err?.status === 404 && serviceSupabase) {
				context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
			} else if (err?.status === 404) {
				return buildActionResult({
					success: false,
					reason: 'not_found',
					message: err.message,
					assignmentId: normalizeShiftActionId(assignmentId)
				});
			} else {
				throw err;
			}
		}
	} else if (serviceSupabase) {
		context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
	}

	if (!context) {
		return buildActionResult({
			success: false,
			reason: 'not_found',
			message: 'Shift signup not found.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const ownership = await verifyShiftSignupOwnership({
		event,
		signup: context.signup,
		resolveSessionFn: async () => session,
		fetchSingleFn,
		serviceSupabase
	});
	if (!ownership.ok) {
		return buildActionResult({
			success: false,
			reason: ownership.reason,
			message: ownership.message,
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const cancellation = canCancelOrRescheduleShift(context.shift, context.assignment, now);
	if (!cancellation.ok) {
		return buildActionResult({
			success: false,
			reason: cancellation.reason,
			message: 'This shift can no longer be cancelled.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const body = {
		cancelled_at: now.toISOString(),
		status: 'cancelled',
		confirmed_at: null
	};

	if (serviceSupabase) {
		await linkUnownedSignupToUser(serviceSupabase, context.signup, ownership.user?.id);
		const { error: updateErr } = await serviceSupabase
			.from('volunteer_signup_shifts')
			.update(body)
			.eq('id', assignmentId);
		if (updateErr) {
			return buildActionResult({
				success: false,
				reason: 'update_failed',
				message: 'Unable to cancel this shift.',
				assignmentId: normalizeShiftActionId(assignmentId)
			});
		}
	} else {
		await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
			id: assignmentId,
			method: 'PUT',
			body
		});
	}

	if (typeof sendHostNotificationFn === 'function') {
		await sendHostNotificationFn(fetchImpl, assignmentId, 'cancel');
	}

	return buildActionResult({
		success: true,
		assignmentId: normalizeShiftActionId(assignmentId),
		event: context.event,
		shift: context.shift
	});
}

/**
 * Core implementation of uncancelShiftAction with session ownership verification
 * and requires_approval status derivation.
 *
 * @param {{
 *   event: any,
 *   assignmentId: any,
 *   resolveSessionFn: (cookies: any) => Promise<any>,
 *   getServiceSupabaseFn: () => any,
 *   loadAssignmentContextFn: (fetchImpl: any, assignmentId: any) => Promise<any>,
 *   callApiFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   fetchListFn: (fetchImpl: any, resource: string, options?: any) => Promise<any[]>,
 *   fetchSingleFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   sendHostNotificationFn: (fetchImpl: any, assignmentId: any, type: string) => Promise<any>,
 *   now?: Date
 * }} params
 */
export async function uncancelShiftActionCore({
	event,
	assignmentId,
	resolveSessionFn,
	getServiceSupabaseFn,
	loadAssignmentContextFn,
	callApiFn,
	fetchListFn,
	fetchSingleFn,
	sendHostNotificationFn,
	now = new Date()
}) {
	const fetchImpl = event?.fetch;
	const serviceSupabase =
		typeof getServiceSupabaseFn === 'function' ? getServiceSupabaseFn() : null;

	const session =
		typeof resolveSessionFn === 'function' ? await resolveSessionFn(event?.cookies) : null;
	if (!session?.verified || !session?.user?.id) {
		return buildActionResult({
			success: false,
			reason: 'login_required',
			message: 'Please sign in to manage your volunteer shifts.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let context = null;
	try {
		context = await loadAssignmentContextFn(fetchImpl, assignmentId);
	} catch (err) {
		if (err?.status === 404 && serviceSupabase) {
			context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
		} else if (err?.status === 404) {
			return buildActionResult({ success: false, reason: 'not_found', message: err.message });
		} else {
			throw err;
		}
	}

	if (!context) {
		return buildActionResult({
			success: false,
			reason: 'not_found',
			message: 'Shift signup not found.'
		});
	}

	const ownership = await verifyShiftSignupOwnership({
		event,
		signup: context.signup,
		resolveSessionFn: async () => session,
		fetchSingleFn,
		serviceSupabase
	});
	if (!ownership.ok) {
		return buildActionResult({
			success: false,
			reason: ownership.reason,
			message: ownership.message,
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const shiftStart = parseDate(context.shift?.starts_at ?? context.shift?.startsAt ?? null);
	if (!shiftStart || shiftStart.getTime() <= now.getTime()) {
		return buildActionResult({
			success: false,
			reason: 'past_shift',
			message: 'This shift has already started and cannot be changed.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	try {
		await assertShiftCapacityAvailable({
			serviceSupabase,
			fetchImpl,
			fetchListFn,
			shift: context.shift,
			excludeAssignmentId: assignmentId
		});
	} catch (err) {
		if (err?.status === 409) {
			return buildActionResult({
				success: false,
				reason: 'full',
				message: err.message || 'This shift is already full.',
				assignmentId: normalizeShiftActionId(assignmentId)
			});
		}
		throw err;
	}

	const targetStatus = deriveInitialAssignmentStatus(context.opportunity, context.event);
	const body = {
		cancelled_at: null,
		status: targetStatus,
		confirmed_at: null
	};

	if (serviceSupabase) {
		await linkUnownedSignupToUser(serviceSupabase, context.signup, ownership.user?.id);
		const { error: updateErr } = await serviceSupabase
			.from('volunteer_signup_shifts')
			.update(body)
			.eq('id', assignmentId);
		if (updateErr) {
			return buildActionResult({
				success: false,
				reason: 'update_failed',
				message: 'Unable to re-activate this shift.',
				assignmentId: normalizeShiftActionId(assignmentId)
			});
		}
	} else {
		await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
			id: assignmentId,
			method: 'PUT',
			body
		});
	}

	await sendHostNotificationFn(fetchImpl, assignmentId, 'register');

	return buildActionResult({
		success: true,
		assignmentId: normalizeShiftActionId(assignmentId),
		event: context.event,
		shift: context.shift
	});
}

/**
 * Core implementation of rescheduleShiftAction:
 * 1. Verifies session ownership via resolveVerifiedSession.
 * 2. Resolves or creates a target role signup via serviceSupabase.
 * 3. Creates or reactivates the target shift assignment (deriving status from
 *    requires_approval) BEFORE cancelling the prior shift.
 * 4. Rolls back the target assignment (and any newly created signup) if
 *    cancelling the prior shift fails.
 *
 * @param {{
 *   event: any,
 *   assignmentId: any,
 *   newShiftId: any,
 *   resolveSessionFn: (cookies: any) => Promise<any>,
 *   getServiceSupabaseFn: () => any,
 *   loadAssignmentContextFn: (fetchImpl: any, assignmentId: any) => Promise<any>,
 *   callApiFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   fetchListFn: (fetchImpl: any, resource: string, options?: any) => Promise<any[]>,
 *   fetchSingleFn: (fetchImpl: any, resource: string, options?: any) => Promise<any>,
 *   sendHostNotificationFn: (fetchImpl: any, assignmentId: any, type: string) => Promise<any>,
 *   now?: Date
 * }} params
 */
export async function rescheduleShiftActionCore({
	event,
	assignmentId,
	newShiftId,
	resolveSessionFn,
	getServiceSupabaseFn,
	loadAssignmentContextFn,
	callApiFn,
	fetchListFn,
	fetchSingleFn,
	sendHostNotificationFn,
	now = new Date()
}) {
	if (!newShiftId) {
		throw fail(400, { error: 'Select a new shift to reschedule.' });
	}

	const fetchImpl = event?.fetch;
	const serviceSupabase =
		typeof getServiceSupabaseFn === 'function' ? getServiceSupabaseFn() : null;

	const session =
		typeof resolveSessionFn === 'function' ? await resolveSessionFn(event?.cookies) : null;
	if (!session?.verified || !session?.user?.id) {
		return buildActionResult({
			success: false,
			reason: 'login_required',
			message: 'Please sign in to manage your volunteer shifts.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let context = null;
	try {
		context = await loadAssignmentContextFn(fetchImpl, assignmentId);
	} catch (err) {
		if (err?.status === 404 && serviceSupabase) {
			context = await loadAssignmentContextViaService(serviceSupabase, assignmentId);
		} else if (err?.status === 404) {
			return buildActionResult({ success: false, reason: 'not_found', message: err.message });
		} else {
			throw err;
		}
	}

	if (!context) {
		return buildActionResult({
			success: false,
			reason: 'not_found',
			message: 'Shift signup not found.'
		});
	}

	const ownership = await verifyShiftSignupOwnership({
		event,
		signup: context.signup,
		resolveSessionFn: async () => session,
		fetchSingleFn,
		serviceSupabase
	});
	if (!ownership.ok) {
		return buildActionResult({
			success: false,
			reason: ownership.reason,
			message: ownership.message,
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const canReschedule = canCancelOrRescheduleShift(context.shift, context.assignment, now);
	if (!canReschedule.ok) {
		return buildActionResult({
			success: false,
			reason: canReschedule.reason,
			message: 'This shift can no longer be rescheduled.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	if (
		String(normalizeShiftActionId(newShiftId)) === String(normalizeShiftActionId(context.shift?.id))
	) {
		return buildActionResult({
			success: false,
			reason: 'duplicate',
			message: 'You are already signed up for that shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let targetShift = null;
	if (serviceSupabase) {
		const { data, error } = await serviceSupabase
			.from('volunteer_opportunity_shifts')
			.select(
				'id,opportunity_id,starts_at,ends_at,timezone,location_name,location_address,capacity,notes'
			)
			.eq('id', newShiftId)
			.maybeSingle();
		if (error) throw error;
		targetShift = data;
	} else {
		targetShift = await fetchSingleFn(fetchImpl, 'volunteer-opportunity-shifts', {
			id: newShiftId,
			params: {
				select:
					'id,opportunity_id,starts_at,ends_at,timezone,location_name,location_address,capacity,notes'
			}
		});
	}

	if (!targetShift) {
		return buildActionResult({
			success: false,
			reason: 'not_found',
			message: 'The selected shift is unavailable.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const targetOppId = normalizeShiftActionId(
		targetShift.opportunity_id ?? targetShift.opportunityId
	);
	const currentOppId = normalizeShiftActionId(
		context.shift?.opportunity_id ?? context.shift?.opportunityId
	);
	if (!targetOppId) {
		return buildActionResult({
			success: false,
			reason: 'invalid_shift',
			message: 'Unable to reschedule to the selected shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	/** @type {any} */
	let targetOpportunity = null;
	/** @type {any} */
	let currentOpportunity = context.opportunity ?? null;
	if (serviceSupabase) {
		const [targetOppRes, currentOppRes] = await Promise.all([
			serviceSupabase
				.from('volunteer_opportunities')
				.select('id,event_id,title,requires_approval')
				.eq('id', targetOppId)
				.maybeSingle(),
			!currentOpportunity && currentOppId
				? serviceSupabase
						.from('volunteer_opportunities')
						.select('id,event_id,title,requires_approval')
						.eq('id', currentOppId)
						.maybeSingle()
				: Promise.resolve({ data: currentOpportunity, error: null })
		]);
		if (targetOppRes.error) throw targetOppRes.error;
		if (currentOppRes.error) throw currentOppRes.error;
		targetOpportunity = targetOppRes.data;
		currentOpportunity = currentOppRes.data;
	} else {
		const [loadedTargetOpp, loadedCurrentOpp] = await Promise.all([
			fetchSingleFn(fetchImpl, 'volunteer-opportunities', {
				id: targetOppId,
				params: {
					select: 'id,event_id,title,requires_approval'
				}
			}),
			!currentOpportunity && currentOppId
				? fetchSingleFn(fetchImpl, 'volunteer-opportunities', {
						id: currentOppId,
						params: {
							select: 'id,event_id,title,requires_approval'
						}
					})
				: Promise.resolve(currentOpportunity)
		]);
		targetOpportunity = loadedTargetOpp;
		currentOpportunity = loadedCurrentOpp;
	}

	const targetEventId = normalizeShiftActionId(
		targetOpportunity?.event_id ?? targetOpportunity?.eventId
	);
	const currentEventId = normalizeShiftActionId(
		currentOpportunity?.event_id ??
			currentOpportunity?.eventId ??
			context.signup?.event_id ??
			context.signup?.eventId ??
			null
	);

	if (!targetEventId || !currentEventId || String(targetEventId) !== String(currentEventId)) {
		return buildActionResult({
			success: false,
			reason: 'different_event',
			message: 'Choose a shift from the same event to reschedule.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const targetStart = parseDate(targetShift.starts_at ?? targetShift.startsAt ?? null);
	if (!targetStart || targetStart.getTime() <= now.getTime()) {
		return buildActionResult({
			success: false,
			reason: 'past_shift',
			message: 'Select an upcoming shift to reschedule.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	try {
		await assertShiftCapacityAvailable({
			serviceSupabase,
			fetchImpl,
			fetchListFn,
			shift: targetShift,
			excludeAssignmentId: assignmentId
		});
	} catch (err) {
		if (err?.status === 409) {
			return buildActionResult({
				success: false,
				reason: 'full',
				message: err.message || 'This shift is already full.',
				assignmentId: normalizeShiftActionId(assignmentId)
			});
		}
		throw err;
	}

	// Check for an already-active assignment on targetShift for this user before writing
	if (serviceSupabase) {
		const { data: userEventSignups, error: signupsErr } = await serviceSupabase
			.from('volunteer_signups')
			.select('id')
			.eq('event_id', targetEventId)
			.eq('volunteer_user_id', ownership.user.id);
		if (signupsErr) throw signupsErr;
		const candidateSignupIds = Array.from(
			new Set([context.signup.id, ...(userEventSignups ?? []).map((row) => row.id)].filter(Boolean))
		);
		if (candidateSignupIds.length) {
			const { data: existingForShift, error: existingErr } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.select('id,signup_id,status,cancelled_at')
				.in('signup_id', candidateSignupIds)
				.eq('shift_id', targetShift.id);
			if (existingErr) throw existingErr;
			const activeExisting = (existingForShift ?? []).find(
				(row) => !isCancelledStatus(row?.status) && !row?.cancelled_at
			);
			if (activeExisting) {
				return buildActionResult({
					success: false,
					reason: 'duplicate',
					message: 'You are already signed up for that shift.',
					assignmentId: normalizeShiftActionId(assignmentId)
				});
			}
		}
	}

	/** @type {any} */
	let targetSignupResult;
	try {
		targetSignupResult = await ensureTargetRoleSignup({
			serviceSupabase,
			currentSignup: context.signup,
			user: ownership.user,
			targetEventId,
			targetOpportunityId: targetOppId,
			currentOpportunityId: currentOppId
		});
	} catch (err) {
		console.error('Failed to resolve signup for target volunteer role', err);
		return buildActionResult({
			success: false,
			reason: err?.status === 503 ? 'service_unavailable' : 'signup_failed',
			message: 'Unable to reschedule this shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const targetSignup = targetSignupResult.signup;
	const createdSignupId = targetSignupResult.createdSignupId;

	/** @type {any[]} */
	let existingAssignments = [];
	if (serviceSupabase) {
		const { data, error } = await serviceSupabase
			.from('volunteer_signup_shifts')
			.select('id,status,confirmed_at,cancelled_at')
			.eq('signup_id', targetSignup.id)
			.eq('shift_id', targetShift.id);
		if (error) {
			if (createdSignupId) {
				await serviceSupabase.from('volunteer_signups').delete().eq('id', createdSignupId);
			}
			throw error;
		}
		existingAssignments = data ?? [];
	} else {
		existingAssignments = await fetchListFn(fetchImpl, 'volunteer-signup-shifts', {
			params: {
				signup_id: `eq.${targetSignup.id}`,
				shift_id: `eq.${targetShift.id}`,
				select: 'id,status,confirmed_at,cancelled_at'
			}
		});
	}

	const activeExisting = existingAssignments.find(
		(row) => !isCancelledStatus(row?.status) && !row?.cancelled_at
	);
	if (activeExisting) {
		if (createdSignupId && serviceSupabase) {
			await serviceSupabase.from('volunteer_signups').delete().eq('id', createdSignupId);
		}
		return buildActionResult({
			success: false,
			reason: 'duplicate',
			message: 'You are already signed up for that shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	const reusableAssignment = existingAssignments[0] ?? null;
	const targetStatus = deriveInitialAssignmentStatus(targetOpportunity, context.event);

	/** @type {any} */
	let newAssignmentId = null;
	/** @type {() => Promise<void>} */
	let rollbackTarget = async () => {};

	// Step 1: Create or reactivate the target shift assignment FIRST
	try {
		if (reusableAssignment?.id) {
			const previousState = {
				status: reusableAssignment.status ?? 'cancelled',
				confirmed_at: reusableAssignment.confirmed_at ?? null,
				cancelled_at: reusableAssignment.cancelled_at ?? now.toISOString()
			};

			if (serviceSupabase) {
				const { data: reactivated, error: reactivateErr } = await serviceSupabase
					.from('volunteer_signup_shifts')
					.update({
						status: targetStatus,
						cancelled_at: null,
						confirmed_at: null
					})
					.eq('id', reusableAssignment.id)
					.select('id')
					.single();
				if (reactivateErr) throw reactivateErr;
				newAssignmentId = normalizeShiftActionId(reactivated?.id ?? reusableAssignment.id);
				rollbackTarget = async () => {
					await serviceSupabase
						.from('volunteer_signup_shifts')
						.update(previousState)
						.eq('id', reusableAssignment.id);
				};
			} else {
				await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
					id: reusableAssignment.id,
					method: 'PUT',
					body: {
						status: targetStatus,
						cancelled_at: null,
						confirmed_at: null
					}
				});
				newAssignmentId = normalizeShiftActionId(reusableAssignment.id);
				rollbackTarget = async () => {
					await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
						id: reusableAssignment.id,
						method: 'PUT',
						body: previousState
					});
				};
			}
		} else if (serviceSupabase) {
			const { data: created, error: createErr } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.insert({
					signup_id: targetSignup.id,
					shift_id: targetShift.id,
					status: targetStatus
				})
				.select('id')
				.single();
			if (createErr || !created?.id) {
				throw createErr || new Error('Unable to create target shift assignment.');
			}
			newAssignmentId = normalizeShiftActionId(created.id);
			rollbackTarget = async () => {
				await serviceSupabase.from('volunteer_signup_shifts').delete().eq('id', created.id);
				if (createdSignupId) {
					await serviceSupabase.from('volunteer_signups').delete().eq('id', createdSignupId);
				}
			};
		} else {
			const createResponse = await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
				method: 'POST',
				body: {
					signup_id: targetSignup.id,
					shift_id: targetShift.id,
					status: targetStatus
				}
			});
			const created = createResponse?.data ?? createResponse;
			newAssignmentId = normalizeShiftActionId(created?.id ?? null);
			if (!newAssignmentId) {
				throw new Error('Unable to create target shift assignment.');
			}
			rollbackTarget = async () => {
				await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
					id: newAssignmentId,
					method: 'DELETE'
				});
			};
		}
	} catch (targetErr) {
		if (createdSignupId && serviceSupabase) {
			try {
				await serviceSupabase.from('volunteer_signups').delete().eq('id', createdSignupId);
			} catch (cleanupErr) {
				console.error(
					'Failed to clean up target role signup after shift creation error',
					cleanupErr
				);
			}
		}
		console.error('Failed to activate target shift during reschedule', targetErr);
		return buildActionResult({
			success: false,
			reason: 'reschedule_failed',
			message: 'Unable to reschedule this shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	// Step 2: Cancel the prior shift assignment; roll back Step 1 if cancellation fails
	const cancelBody = {
		cancelled_at: now.toISOString(),
		status: 'cancelled',
		confirmed_at: null
	};

	try {
		if (serviceSupabase) {
			const { data: cancelledRows, error: cancelErr } = await serviceSupabase
				.from('volunteer_signup_shifts')
				.update(cancelBody)
				.eq('id', assignmentId)
				.select('id');
			if (cancelErr || !Array.isArray(cancelledRows) || cancelledRows.length === 0) {
				throw cancelErr || new Error('Prior shift assignment could not be cancelled.');
			}
		} else {
			await callApiFn(fetchImpl, 'volunteer-signup-shifts', {
				id: assignmentId,
				method: 'PUT',
				body: cancelBody
			});
		}
	} catch (cancelErr) {
		console.error('Failed to cancel prior shift during reschedule; rolling back target', cancelErr);
		try {
			await rollbackTarget();
		} catch (rollbackErr) {
			console.error(
				'Failed to roll back target shift assignment after cancel failure',
				rollbackErr
			);
		}
		return buildActionResult({
			success: false,
			reason: 'cancel_failed',
			message: 'Unable to reschedule this shift.',
			assignmentId: normalizeShiftActionId(assignmentId)
		});
	}

	await sendHostNotificationFn(fetchImpl, assignmentId, 'cancel');
	if (newAssignmentId) {
		await sendHostNotificationFn(fetchImpl, newAssignmentId, 'register');
	}

	let targetEvent = context.event;
	if (!targetEvent && targetEventId) {
		if (serviceSupabase) {
			const { data } = await serviceSupabase
				.from('volunteer_events')
				.select(
					'id,slug,title,event_start,event_end,timezone,location_name,location_address,status'
				)
				.eq('id', targetEventId)
				.maybeSingle();
			targetEvent = data ?? null;
		} else {
			targetEvent = await fetchSingleFn(fetchImpl, 'volunteer-events', {
				id: targetEventId,
				params: {
					select:
						'id,slug,title,event_start,event_end,timezone,location_name,location_address,status'
				}
			});
		}
	}

	return buildActionResult({
		success: true,
		assignmentId: normalizeShiftActionId(assignmentId),
		newAssignmentId,
		event: targetEvent,
		shift: targetShift
	});
}
