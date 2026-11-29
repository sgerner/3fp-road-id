/**
 * Pure state, filtering, assignment-reassignment, and broadcast-history helpers
 * for `/volunteer/[slug]/manage`, `SignupManagement.svelte`, and `CommunicationsStep.svelte`.
 */

/**
 * @param {unknown} value
 * @returns {number}
 */
export function toFiniteNumber(value) {
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric : 0;
}

/**
 * @param {unknown} status
 * @returns {string}
 */
export function normalizeAssignmentStatus(status) {
	if (typeof status !== 'string') return '';
	return status.trim().toLowerCase().replace(/-/g, '_');
}

/**
 * Checks whether an individual shift assignment's status matches the selected filter pill.
 *
 * @param {unknown} assignmentStatus
 * @param {string} [selectedStatus]
 * @returns {boolean}
 */
export function matchesAssignmentStatusFilter(assignmentStatus, selectedStatus = 'all') {
	if (!selectedStatus || selectedStatus === 'all') return true;
	const normalizedFilter = normalizeAssignmentStatus(selectedStatus);
	const normalizedStatus = normalizeAssignmentStatus(assignmentStatus) || 'pending';

	if (normalizedFilter === 'approved') {
		return (
			normalizedStatus === 'approved' ||
			normalizedStatus === 'checked_in' ||
			normalizedStatus === 'confirmed'
		);
	}
	if (normalizedFilter === 'pending') {
		return normalizedStatus === 'pending' || normalizedStatus === 'registered';
	}
	return normalizedStatus === normalizedFilter;
}

/**
 * Checks whether an assignment belongs on the day-of approved / check-in roster.
 *
 * @param {unknown} assignmentStatus
 * @returns {boolean}
 */
export function isRosterAssignmentStatus(assignmentStatus) {
	const normalized = normalizeAssignmentStatus(assignmentStatus);
	return (
		normalized === 'approved' ||
		normalized === 'checked_in' ||
		normalized === 'confirmed' ||
		normalized === 'no_show'
	);
}

/**
 * Filters volunteers per individual shift assignment so multi-shift volunteers
 * display only matching shift rows without hiding pending rows or leaking sibling shifts.
 *
 * @param {any[]} volunteers
 * @param {{
 *   selectedStatus?: string,
 *   selectedActivityId?: string,
 *   selectedShiftId?: string,
 *   searchTerm?: string,
 *   shiftMap?: { get(key: string): any }
 * }} [filters]
 * @returns {any[]}
 */
export function filterVolunteerAssignments(volunteers = [], filters = {}) {
	const {
		selectedStatus = 'all',
		selectedActivityId = 'all',
		selectedShiftId = 'all',
		searchTerm = '',
		shiftMap = undefined
	} = filters;
	const term = String(searchTerm ?? '')
		.trim()
		.toLowerCase();

	/** @type {any[]} */
	const result = [];

	for (const volunteer of volunteers ?? []) {
		if (!volunteer) continue;

		const matchesSearch = term
			? `${volunteer.name ?? ''} ${volunteer.email ?? ''} ${volunteer.phone ?? ''}`
					.toLowerCase()
					.includes(term)
			: true;
		if (!matchesSearch) continue;

		const rawAssignments = Array.isArray(volunteer.assignments) ? volunteer.assignments : [];
		const totalShiftCount = Math.max(
			rawAssignments.length,
			Array.isArray(volunteer.shiftIds) ? volunteer.shiftIds.length : 0
		);
		const hasMultipleShifts = Boolean(volunteer.hasMultipleShifts) || totalShiftCount > 1;

		if (rawAssignments.length === 0) {
			const matchesStatus = matchesAssignmentStatusFilter(volunteer.status, selectedStatus);
			const shiftIds = Array.isArray(volunteer.shiftIds) ? volunteer.shiftIds.map(String) : [];
			const matchesActivity =
				selectedActivityId === 'all'
					? true
					: shiftIds.some((id) => {
							const shift = shiftMap?.get(id);
							const groupId = shift?.groupId ?? shift?.opportunityId ?? null;
							return groupId !== null && String(groupId) === String(selectedActivityId);
						});
			const matchesShift =
				selectedShiftId === 'all' ? true : shiftIds.includes(String(selectedShiftId));

			if (matchesStatus && matchesActivity && matchesShift) {
				result.push({
					...volunteer,
					hasMultipleShifts
				});
			}
			continue;
		}

		const matchingAssignments = rawAssignments.filter((assignment) => {
			if (!assignment) return false;
			if (!matchesAssignmentStatusFilter(assignment.status, selectedStatus)) {
				return false;
			}
			const assignmentShiftId =
				assignment.shiftId !== null && assignment.shiftId !== undefined
					? String(assignment.shiftId)
					: '';
			if (selectedActivityId !== 'all') {
				const shift = assignmentShiftId ? shiftMap?.get(assignmentShiftId) : null;
				const groupId = shift?.groupId ?? shift?.opportunityId ?? null;
				if (groupId === null || String(groupId) !== String(selectedActivityId)) {
					return false;
				}
			}
			if (selectedShiftId !== 'all') {
				if (assignmentShiftId !== String(selectedShiftId)) {
					return false;
				}
			}
			return true;
		});

		if (matchingAssignments.length > 0) {
			const matchingShiftIds = matchingAssignments
				.map((assignment) => (assignment?.shiftId ? String(assignment.shiftId) : null))
				.filter((value) => value !== null);
			result.push({
				...volunteer,
				assignments: matchingAssignments,
				shiftIds: matchingShiftIds,
				hasMultipleShifts
			});
		}
	}

	return result;
}

/**
 * Counts distinct volunteers who have at least one approved/checked-in/no-show shift assignment.
 * Always returns `0` when zero approved volunteers exist (never falls back to `volunteers.length`).
 *
 * @param {any[]} volunteers
 * @returns {number}
 */
export function countApprovedVolunteers(volunteers = []) {
	const seen = new Set();
	let count = 0;
	let fallbackIdx = 0;
	for (const volunteer of volunteers ?? []) {
		if (!volunteer) continue;
		const assignments = Array.isArray(volunteer.assignments) ? volunteer.assignments : [];
		const hasApprovedAssignment = assignments.some(
			(assignment) =>
				Boolean(assignment?.shiftId) && isRosterAssignmentStatus(assignment?.status ?? '')
		);
		if (!hasApprovedAssignment) continue;
		const key = String(
			volunteer.id ?? volunteer.signupId ?? volunteer.email ?? volunteer.name ?? `v-${fallbackIdx}`
		);
		fallbackIdx += 1;
		if (!seen.has(key)) {
			seen.add(key);
			count += 1;
		}
	}
	return count;
}

/**
 * Evaluates whether a volunteer matches at least one target status for immediate broadcasts.
 *
 * @param {any} volunteer
 * @param {string[]} [targetStatuses]
 * @returns {boolean}
 */
export function volunteerMatchesTargetStatuses(volunteer, targetStatuses = []) {
	if (!volunteer || !Array.isArray(targetStatuses) || targetStatuses.length === 0) {
		return false;
	}
	const assignments = Array.isArray(volunteer.assignments) ? volunteer.assignments : [];

	for (const rawTarget of targetStatuses) {
		const target = normalizeAssignmentStatus(rawTarget);
		if (!target) continue;

		if (target === 'checked_in') {
			const hasCheckedInAssignment = assignments.some(
				(a) => normalizeAssignmentStatus(a?.status) === 'checked_in'
			);
			if (hasCheckedInAssignment || normalizeAssignmentStatus(volunteer.status) === 'checked_in') {
				return true;
			}
			continue;
		}

		if (assignments.length > 0) {
			if (assignments.some((a) => matchesAssignmentStatusFilter(a?.status, target))) {
				return true;
			}
		} else if (matchesAssignmentStatusFilter(volunteer.status, target)) {
			return true;
		}
	}

	return false;
}

/**
 * Computes volunteer status and attendance counts across single- and multi-shift signups,
 * including `checkedIn`.
 *
 * @param {any[]} volunteers
 * @returns {{
 *   total: number,
 *   approved: number,
 *   pending: number,
 *   waitlisted: number,
 *   declined: number,
 *   cancelled: number,
 *   checkedIn: number,
 *   attending: number,
 *   hours: number
 * }}
 */
export function computeVolunteerCounts(volunteers = []) {
	const list = Array.isArray(volunteers) ? volunteers : [];
	return {
		total: list.length,
		approved: list.filter((v) => volunteerMatchesTargetStatuses(v, ['approved'])).length,
		pending: list.filter((v) => volunteerMatchesTargetStatuses(v, ['pending'])).length,
		waitlisted: list.filter((v) => volunteerMatchesTargetStatuses(v, ['waitlisted'])).length,
		declined: list.filter((v) => volunteerMatchesTargetStatuses(v, ['declined'])).length,
		cancelled: list.filter((v) => volunteerMatchesTargetStatuses(v, ['cancelled'])).length,
		checkedIn: list.filter((v) => volunteerMatchesTargetStatuses(v, ['checked_in'])).length,
		attending: list.filter(
			(v) => Boolean(v?.attended) || volunteerMatchesTargetStatuses(v, ['checked_in'])
		).length,
		hours: list.reduce((total, v) => total + toFiniteNumber(v?.scheduledHours), 0)
	};
}

/**
 * Computes the recipient badge count in `CommunicationsStep.svelte` without double-counting
 * `checked_in` volunteers when `approved` is also selected.
 *
 * @param {Record<string, any>} [volunteerCounts]
 * @param {string[]} [targetStatuses]
 * @returns {number}
 */
export function computeTargetVolunteerCount(volunteerCounts = {}, targetStatuses = []) {
	const normalized = new Set((targetStatuses ?? []).map(normalizeAssignmentStatus).filter(Boolean));
	let total = 0;

	if (normalized.has('approved') && normalized.has('checked_in')) {
		total += Math.max(
			toFiniteNumber(volunteerCounts?.approved),
			toFiniteNumber(volunteerCounts?.checkedIn)
		);
	} else if (normalized.has('approved')) {
		total += toFiniteNumber(volunteerCounts?.approved);
	} else if (normalized.has('checked_in')) {
		total += toFiniteNumber(volunteerCounts?.checkedIn);
	}

	if (normalized.has('pending')) total += toFiniteNumber(volunteerCounts?.pending);
	if (normalized.has('waitlisted')) total += toFiniteNumber(volunteerCounts?.waitlisted);
	if (normalized.has('declined')) total += toFiniteNumber(volunteerCounts?.declined);

	return total;
}

/**
 * Plans a non-destructive single-assignment shift reassignment so sibling shifts on the same
 * volunteer signup are never deleted.
 *
 * @param {any[]} assignments
 * @param {{
 *   assignmentId?: string | null,
 *   targetShiftId?: string | null,
 *   primaryShiftId?: string | null
 * }} options
 * @returns {{
 *   action: 'noop' | 'duplicate' | 'create' | 'update' | 'delete',
 *   targetAssignment: any | null,
 *   targetShiftId: string
 * }}
 */
export function planTargetedShiftMove(assignments = [], options = {}) {
	const list = Array.isArray(assignments) ? assignments : [];
	const normalizedShiftId = options.targetShiftId ? String(options.targetShiftId).trim() : '';
	const requestedAssignmentId =
		options.assignmentId !== null && options.assignmentId !== undefined
			? String(options.assignmentId)
			: '';

	/** @type {any} */
	let targetAssignment = null;
	if (requestedAssignmentId) {
		targetAssignment = list.find((a) => String(a?.id ?? '') === requestedAssignmentId) ?? null;
	} else if (list.length === 1) {
		targetAssignment = list[0] ?? null;
	} else if (options.primaryShiftId) {
		targetAssignment =
			list.find((a) => String(a?.shiftId ?? '') === String(options.primaryShiftId)) ??
			list[0] ??
			null;
	} else {
		targetAssignment = list[0] ?? null;
	}

	if (!normalizedShiftId) {
		if (!targetAssignment?.id) {
			return { action: 'noop', targetAssignment: null, targetShiftId: '' };
		}
		return { action: 'delete', targetAssignment, targetShiftId: '' };
	}

	if (!targetAssignment?.id) {
		const alreadyAssigned = list.some((a) => String(a?.shiftId ?? '') === normalizedShiftId);
		if (alreadyAssigned) {
			return { action: 'duplicate', targetAssignment: null, targetShiftId: normalizedShiftId };
		}
		return { action: 'create', targetAssignment: null, targetShiftId: normalizedShiftId };
	}

	if (String(targetAssignment.shiftId ?? '') === normalizedShiftId) {
		return { action: 'noop', targetAssignment, targetShiftId: normalizedShiftId };
	}

	const duplicateSibling = list.find(
		(a) => a?.id !== targetAssignment.id && String(a?.shiftId ?? '') === normalizedShiftId
	);
	if (duplicateSibling) {
		return { action: 'duplicate', targetAssignment, targetShiftId: normalizedShiftId };
	}

	return { action: 'update', targetAssignment, targetShiftId: normalizedShiftId };
}

/**
 * Builds the `volunteer_event_emails` record for an immediate broadcast using
 * `email_type: 'custom'`, `is_active: false`, and `last_sent_at` so PostgreSQL
 * `volunteer_email_type` accepts the insert without a migration and the cron job skips it.
 *
 * @param {{
 *   eventId: string | number,
 *   subject: string,
 *   body: string,
 *   requireConfirmation?: boolean,
 *   timestamp: string
 * }} params
 */
export function buildImmediateBroadcastHistoryPayload({
	eventId,
	subject,
	body,
	requireConfirmation = false,
	timestamp
}) {
	return {
		event_id: eventId,
		email_type: 'custom',
		subject,
		body,
		send_offset_minutes: 0,
		is_active: false,
		require_confirmation: Boolean(requireConfirmation),
		survey_url: '',
		last_sent_at: timestamp
	};
}

// eslint-disable-next-line no-control-regex -- Hidden leading controls/whitespace must not bypass CSV formula protection.
const CSV_FORMULA_LEADING_RE = /^[\s\u0000-\u001f\u007f-\u009f\p{Cf}]*[=+\-@]/u;

/**
 * Prefixes spreadsheet formula-leading values (including values preceded by
 * whitespace or control/format characters) with a literal single quote (`'`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeCsvCellValue(value) {
	if (value === null || value === undefined) return '';
	const text = String(value);
	return CSV_FORMULA_LEADING_RE.test(text) ? `'${text}` : text;
}

/**
 * Formats a value as a double-quoted CSV field with embedded quotes doubled and
 * formula-leading values prefixed with a literal single quote (`'`).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatCsvValue(value) {
	const sanitized = sanitizeCsvCellValue(value);
	return `"${sanitized.replace(/"/g, '""')}"`;
}

/**
 * Builds the `approved_volunteers.csv` payload from grouped shift roster entries
 * with every cell escaped and hardened against spreadsheet formula injection.
 *
 * @param {any[]} [groups]
 * @returns {string}
 */
export function buildVolunteerRosterCsv(groups = []) {
	const lines = [
		[
			'Volunteer Name',
			'Email',
			'Phone',
			'Emergency Contact Name',
			'Emergency Contact Phone',
			'Shift',
			'Shift Time',
			'Status'
		].join(',')
	];

	for (const group of groups ?? []) {
		const opportunityTitle = group?.shift?.opportunityTitle ?? '';
		const shiftLabel = group?.shift?.optionLabel ?? group?.shift?.windowLabel ?? '';
		for (const v of group?.volunteers ?? []) {
			lines.push(
				[
					formatCsvValue(v?.name),
					formatCsvValue(v?.email),
					formatCsvValue(v?.phone),
					formatCsvValue(v?.emergencyContactName),
					formatCsvValue(v?.emergencyContactPhone),
					formatCsvValue(opportunityTitle),
					formatCsvValue(shiftLabel),
					formatCsvValue(v?.status)
				].join(',')
			);
		}
	}

	return `${lines.join('\n')}\n`;
}
