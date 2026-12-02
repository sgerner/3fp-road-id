export const CRON_APPROVED_STATUSES = new Set(['approved', 'confirmed', 'checked_in']);

export const SKIPPED_SCHEDULED_HOUR_STATUSES = new Set([
	'no_show',
	'cancelled',
	'declined',
	'waitlisted'
]);

export const MANAGED_ALLOWED_EMAIL_TYPES = new Set([
	'reminder',
	'thankyou',
	'follow_up',
	'custom',
	'immediate'
]);

/**
 * @param {any} status
 * @returns {string}
 */
export function normalizeAssignmentStatus(status) {
	if (typeof status !== 'string') return '';
	return status.trim().toLowerCase().replace(/-/g, '_');
}

/**
 * @param {any} assignments
 * @returns {string}
 */
export function deriveCronVolunteerStatus(assignments) {
	if (!Array.isArray(assignments) || assignments.length === 0) return 'pending';
	const statuses = assignments.map((assignment) => normalizeAssignmentStatus(assignment?.status));
	if (statuses.some((status) => status === 'checked_in')) return 'checked_in';
	if (statuses.some((status) => status === 'approved')) return 'approved';
	if (statuses.some((status) => status === 'confirmed')) return 'confirmed';
	if (statuses.some((status) => status === 'waitlisted')) return 'waitlisted';
	if (statuses.some((status) => status === 'no_show')) return 'no_show';
	if (statuses.some((status) => status === 'declined')) return 'declined';
	if (statuses.some((status) => status === 'cancelled')) return 'cancelled';
	return statuses.find(Boolean) || 'pending';
}

/**
 * @param {any} assignments
 * @returns {any[]}
 */
export function filterCronEligibleAssignments(assignments) {
	if (!Array.isArray(assignments)) return [];
	return assignments.filter((assignment) => {
		const status = normalizeAssignmentStatus(assignment?.status);
		return status !== 'no_show' && CRON_APPROVED_STATUSES.has(status);
	});
}

/**
 * @param {any} value
 * @returns {number}
 */
function toPositiveNumber(value) {
	const numeric = Number(value);
	return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

/**
 * Computes positive shift hours from explicit expected_hours, duration_minutes,
 * or fallback starts_at / ends_at timestamps.
 *
 * @param {any} shift
 * @returns {number | null}
 */
export function computeShiftDurationHours(shift) {
	if (!shift || typeof shift !== 'object') return null;

	const explicitHours = toPositiveNumber(
		shift.expected_hours ?? shift.expectedHours ?? shift.hours
	);
	if (explicitHours > 0) return explicitHours;

	const durationMinutes = toPositiveNumber(
		shift.duration_minutes ?? shift.durationMinutes ?? shift.duration ?? shift.minutes
	);
	if (durationMinutes > 0) {
		return Math.round((durationMinutes / 60) * 100) / 100;
	}

	const startsAt = shift.starts_at ?? shift.startsAt ?? shift.begin_at ?? null;
	const endsAt = shift.ends_at ?? shift.endsAt ?? shift.finish_at ?? null;
	if (!startsAt || !endsAt) return null;

	const startMs = new Date(startsAt).getTime();
	const endMs = new Date(endsAt).getTime();
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
		return null;
	}

	const hours = Math.round(((endMs - startMs) / (1000 * 60 * 60)) * 100) / 100;
	return hours > 0 ? hours : null;
}

/**
 * Calculates total scheduled hours across active shift assignments, skipping
 * 'no_show' and 'cancelled' (as well as declined/waitlisted) rows.
 *
 * @param {any[]} [assignments]
 * @param {Map<string, any> | Record<string, any> | null} [shiftLookup]
 * @returns {number}
 */
export function calculateScheduledHoursForAssignments(assignments = [], shiftLookup = null) {
	if (!Array.isArray(assignments) || !assignments.length) return 0;
	let total = 0;
	for (const assignment of assignments) {
		if (!assignment) continue;
		const status = normalizeAssignmentStatus(assignment.status ?? assignment.attendanceStatus);
		if (
			SKIPPED_SCHEDULED_HOUR_STATUSES.has(status) ||
			Boolean(assignment.cancelled_at ?? assignment.cancelledAt)
		) {
			continue;
		}

		const recordedHours = Number(assignment.recordedHours ?? assignment.hours_recorded ?? 0);
		if (Number.isFinite(recordedHours) && recordedHours > 0) {
			total += recordedHours;
			continue;
		}

		const shiftId = assignment.shiftId ?? assignment.shift_id ?? '';
		const shift =
			assignment.shift ??
			(shiftLookup && typeof shiftLookup.get === 'function'
				? shiftLookup.get(String(shiftId))
				: shiftLookup && typeof shiftLookup === 'object'
					? /** @type {Record<string, any>} */ (shiftLookup)[String(shiftId)]
					: null) ??
			null;
		const expectedHours = Number(shift?.expectedHours ?? computeShiftDurationHours(shift) ?? 0);
		if (Number.isFinite(expectedHours) && expectedHours > 0) {
			total += expectedHours;
		}
	}
	return Math.round(total * 100) / 100;
}

/**
 * @param {any[]} [assignments]
 * @returns {string}
 */
export function deriveManagedVolunteerStatus(assignments = []) {
	const statuses = (assignments ?? [])
		.map((assignment) => normalizeAssignmentStatus(assignment?.status))
		.filter(Boolean);
	if (
		statuses.some(
			(value) => value === 'approved' || value === 'checked_in' || value === 'confirmed'
		)
	) {
		return 'approved';
	}
	if (statuses.includes('waitlisted')) return 'waitlisted';
	if (statuses.includes('no_show')) return 'no_show';
	if (statuses.includes('declined')) return 'declined';
	if (statuses.includes('cancelled')) return 'cancelled';
	return 'pending';
}

/**
 * @param {any} volunteer
 * @returns {boolean}
 */
export function hasCheckedInAssignment(volunteer) {
	return (volunteer?.assignments ?? []).some(
		(assignment) => normalizeAssignmentStatus(assignment?.status) === 'checked_in'
	);
}

/**
 * @param {any[]} [volunteers]
 */
export function computeVolunteerCounts(volunteers = []) {
	const list = Array.isArray(volunteers) ? volunteers : [];
	const hours = list.reduce((sum, volunteer) => {
		const value = Number(volunteer?.scheduledHours ?? 0);
		return sum + (Number.isFinite(value) ? value : 0);
	}, 0);
	return {
		total: list.length,
		approved: list.filter((v) => v?.status === 'approved').length,
		checkedIn: list.filter((v) => hasCheckedInAssignment(v)).length,
		pending: list.filter((v) => v?.status === 'pending').length,
		waitlisted: list.filter((v) => v?.status === 'waitlisted').length,
		declined: list.filter((v) => v?.status === 'declined').length,
		cancelled: list.filter((v) => v?.status === 'cancelled').length,
		noShow: list.filter((v) => v?.status === 'no_show').length,
		attending: list.filter((v) => Boolean(v?.attended)).length,
		hours: Math.round(hours * 100) / 100
	};
}

/**
 * @param {any} volunteer
 * @param {string[]} [targetStatuses]
 * @returns {boolean}
 */
export function volunteerMatchesTargetStatuses(volunteer, targetStatuses = ['approved']) {
	if (!volunteer || !Array.isArray(targetStatuses) || !targetStatuses.length) return false;
	if (targetStatuses.includes(volunteer.status)) return true;
	if (targetStatuses.includes('checked_in') && hasCheckedInAssignment(volunteer)) {
		return true;
	}
	return false;
}

/**
 * @param {string[]} [targetStatuses]
 * @param {Record<string, any>} [volunteerCounts]
 * @returns {number}
 */
export function computeTargetVolunteerCount(targetStatuses = [], volunteerCounts = {}) {
	if (!Array.isArray(targetStatuses)) return 0;
	const includesApproved = targetStatuses.includes('approved');
	return targetStatuses.reduce((total, status) => {
		if (status === 'approved') return total + (volunteerCounts.approved || 0);
		if (status === 'pending') return total + (volunteerCounts.pending || 0);
		if (status === 'waitlisted') return total + (volunteerCounts.waitlisted || 0);
		if (status === 'declined') return total + (volunteerCounts.declined || 0);
		if (status === 'checked_in') {
			return includesApproved ? total : total + (volunteerCounts.checkedIn || 0);
		}
		return total;
	}, 0);
}

/**
 * @param {any} rawType
 * @param {Set<string>} [allowedTypes]
 * @returns {string}
 */
export function normalizeManagedEmailType(rawType, allowedTypes = MANAGED_ALLOWED_EMAIL_TYPES) {
	const lowered = typeof rawType === 'string' ? rawType.trim().toLowerCase() : 'reminder';
	const normalized =
		lowered === 'thank_you'
			? 'thankyou'
			: lowered === 'followup' || lowered === 'follow-up'
				? 'follow_up'
				: lowered || 'reminder';
	return allowedTypes.has(normalized) ? normalized : 'reminder';
}

/**
 * Builds a volunteer_event_emails payload for an immediate broadcast that
 * satisfies the PostgreSQL volunteer_email_type enum without activating cron.
 *
 * @param {{
 *   eventId: any,
 *   subject: string,
 *   body: string,
 *   requireConfirmation?: boolean,
 *   timestamp: string
 * }} params
 */
export function buildImmediateBroadcastRecordPayload({
	eventId,
	subject,
	body,
	requireConfirmation = false,
	timestamp
}) {
	return {
		event_id: eventId,
		email_type: 'custom',
		is_active: false,
		subject,
		body,
		send_offset_minutes: 0,
		require_confirmation: Boolean(requireConfirmation),
		survey_url: '',
		last_sent_at: timestamp
	};
}
