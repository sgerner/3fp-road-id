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

/**
 * @typedef {{
 *   assignmentId: string,
 *   revision: number,
 *   status: string,
 *   shiftId: string
 * }} AssignmentEmailRevisionSnapshot
 */

/**
 * Finds the live volunteer and normalized assignment metadata for `assignmentId`.
 *
 * @param {any[]} [volunteers]
 * @param {string | null | undefined} [assignmentId]
 * @returns {{
 *   volunteer: any,
 *   assignment: any,
 *   assignmentId: string,
 *   status: string,
 *   shiftId: string
 * } | null}
 */
export function findCurrentAssignmentSnapshot(volunteers = [], assignmentId = '') {
	const targetId = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
	if (!targetId) return null;

	for (const volunteer of volunteers ?? []) {
		const assignments = Array.isArray(volunteer?.assignments) ? volunteer.assignments : [];
		const found = assignments.find(
			(/** @type {any} */ item) =>
				item?.id !== null && item?.id !== undefined && String(item.id) === targetId
		);
		if (found) {
			return {
				volunteer,
				assignment: found,
				assignmentId: targetId,
				status: normalizeAssignmentStatus(found.status),
				shiftId: found.shiftId !== null && found.shiftId !== undefined ? String(found.shiftId) : ''
			};
		}
	}

	return null;
}

/**
 * Checks whether a captured status-email revision snapshot still matches both the
 * monotonic per-assignment revision counter and the live assignment's status and shift.
 *
 * @param {Partial<AssignmentEmailRevisionSnapshot> | null | undefined} snapshot
 * @param {{
 *   volunteers: any[],
 *   currentRevision: number,
 *   emailStatusTriggers?: Set<string> | null
 * }} context
 * @returns {boolean}
 */
export function isAssignmentRevisionCurrent(snapshot, context) {
	if (!snapshot?.assignmentId) return false;
	if (typeof snapshot.revision !== 'number' || snapshot.revision !== context.currentRevision) {
		return false;
	}

	const live = findCurrentAssignmentSnapshot(context.volunteers, snapshot.assignmentId);
	if (!live) return false;

	const expectedStatus = normalizeAssignmentStatus(snapshot.status);
	if (!expectedStatus || live.status !== expectedStatus) {
		return false;
	}

	if (context.emailStatusTriggers && !context.emailStatusTriggers.has(live.status)) {
		return false;
	}

	const expectedShiftId =
		snapshot.shiftId !== null && snapshot.shiftId !== undefined ? String(snapshot.shiftId) : '';
	if (!expectedShiftId || live.shiftId !== expectedShiftId) {
		return false;
	}

	return true;
}

/**
 * Coordinates per-assignment revisions, inline status-email sends, failure tracking,
 * and validated retries so stale completions can never surface or resend obsolete emails.
 *
 * @param {{
 *   getVolunteers: () => any[],
 *   getFailures: () => any[],
 *   setFailures: (failures: any[]) => void,
 *   sendEmail: (payload: any) => Promise<any>,
 *   emailStatusTriggers?: Set<string>,
 *   createFailureId?: () => string,
 *   onSendSuccess?: (details: any) => void,
 *   onSendFailure?: (failure: any, error: unknown) => void,
 *   onRetrySuccess?: (entry: any) => void,
 *   onRetryFailure?: (entry: any, errorMessage: string) => void
 * }} options
 */
export function createStatusEmailCoordinator({
	getVolunteers,
	getFailures,
	setFailures,
	sendEmail,
	emailStatusTriggers = undefined,
	createFailureId = () =>
		globalThis?.crypto?.randomUUID?.() ??
		`status-email-failure-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
	onSendSuccess = undefined,
	onSendFailure = undefined,
	onRetrySuccess = undefined,
	onRetryFailure = undefined
}) {
	/** @type {Map<string, number>} */
	const assignmentRevisions = new Map();
	/** @type {Map<string, number>} */
	const latestCommittedSeq = new Map();
	let mutationCounter = 0;

	/**
	 * @param {string | null | undefined} assignmentId
	 * @returns {number}
	 */
	function getRevision(assignmentId) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) return 0;
		return assignmentRevisions.get(id) ?? 0;
	}

	/**
	 * @param {Partial<AssignmentEmailRevisionSnapshot> | null | undefined} snapshot
	 * @returns {boolean}
	 */
	function isCurrent(snapshot) {
		if (!snapshot?.assignmentId) return false;
		return isAssignmentRevisionCurrent(snapshot, {
			volunteers: getVolunteers(),
			currentRevision: getRevision(snapshot.assignmentId),
			emailStatusTriggers
		});
	}

	function pruneStaleFailures() {
		const current = getFailures();
		if (!current.length) return;
		const valid = current.filter((entry) => isCurrent(entry));
		if (valid.length !== current.length) {
			setFailures(valid);
		}
	}

	/**
	 * @param {string | null | undefined} _assignmentId
	 * @returns {number}
	 */
	function beginMutation(_assignmentId) {
		mutationCounter += 1;
		return mutationCounter;
	}

	/**
	 * @param {string | null | undefined} assignmentId
	 * @param {number} seq
	 * @returns {boolean}
	 */
	function canCommitMutation(assignmentId, seq) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) return false;
		const committed = latestCommittedSeq.get(id) ?? 0;
		if (seq < committed) return false;
		latestCommittedSeq.set(id, seq);
		return true;
	}

	/**
	 * @param {string | null | undefined} assignmentId
	 * @returns {number}
	 */
	function advanceRevision(assignmentId) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) return 0;
		const nextRevision = getRevision(id) + 1;
		assignmentRevisions.set(id, nextRevision);
		pruneStaleFailures();
		return nextRevision;
	}

	/**
	 * @param {{
	 *   assignmentId: string,
	 *   shiftId: string,
	 *   status: string,
	 *   volunteerName: string,
	 *   volunteerEmail: string,
	 *   shiftLabel?: string,
	 *   emailPayload: any,
	 *   revision?: number
	 * }} params
	 */
	async function sendStatusEmail({
		assignmentId,
		shiftId,
		status,
		volunteerName,
		volunteerEmail,
		shiftLabel = '',
		emailPayload,
		revision = undefined
	}) {
		const targetId = assignmentId ? String(assignmentId) : '';
		const targetShiftId = shiftId ? String(shiftId) : '';
		if (!targetId || !targetShiftId || !status) {
			return { status: 'noop' };
		}

		const expectedRevision = revision ?? getRevision(targetId);
		/** @type {AssignmentEmailRevisionSnapshot} */
		const snapshot = {
			assignmentId: targetId,
			revision: expectedRevision,
			status: normalizeAssignmentStatus(status),
			shiftId: targetShiftId
		};

		if (!isCurrent(snapshot)) {
			pruneStaleFailures();
			return { status: 'stale' };
		}

		setFailures(
			getFailures().filter((entry) => entry.assignmentId !== targetId && isCurrent(entry))
		);

		try {
			await sendEmail(emailPayload);
			if (!isCurrent(snapshot)) {
				pruneStaleFailures();
				return { status: 'stale' };
			}
			onSendSuccess?.({
				assignmentId: targetId,
				status,
				volunteerName,
				volunteerEmail,
				shiftLabel
			});
			return { status: 'sent' };
		} catch (error) {
			if (!isCurrent(snapshot)) {
				pruneStaleFailures();
				return { status: 'stale' };
			}

			const err = /** @type {any} */ (error);
			const errorMessage = err?.message || 'Unable to send shift status email.';
			const failureEntry = {
				id: createFailureId(),
				assignmentId: targetId,
				revision: expectedRevision,
				shiftId: targetShiftId,
				volunteerName,
				volunteerEmail,
				status,
				shiftLabel,
				emailPayload,
				error: errorMessage,
				retrying: false
			};

			setFailures([
				...getFailures().filter((entry) => entry.assignmentId !== targetId && isCurrent(entry)),
				failureEntry
			]);
			onSendFailure?.(failureEntry, error);
			return { status: 'failed', failure: failureEntry };
		}
	}

	/**
	 * @param {string} failureId
	 */
	async function retryStatusEmail(failureId) {
		const entry = getFailures().find((item) => item.id === failureId);
		if (!entry || entry.retrying) {
			return { status: 'noop' };
		}

		if (!isCurrent(entry)) {
			setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
			return { status: 'discarded' };
		}

		setFailures(
			getFailures().map((item) => (item.id === failureId ? { ...item, retrying: true } : item))
		);

		try {
			await sendEmail(entry.emailPayload);
			setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
			if (isCurrent(entry)) {
				onRetrySuccess?.(entry);
			}
			return { status: 'sent' };
		} catch (error) {
			if (!isCurrent(entry)) {
				setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
				return { status: 'discarded' };
			}

			const err = /** @type {any} */ (error);
			const nextError = err?.message || 'Unable to send shift status email.';
			setFailures(
				getFailures().map((item) =>
					item.id === failureId ? { ...item, retrying: false, error: nextError } : item
				)
			);
			onRetryFailure?.(entry, nextError);
			return { status: 'failed', error: nextError };
		}
	}

	/**
	 * @param {string} failureId
	 */
	function dismissFailure(failureId) {
		setFailures(getFailures().filter((item) => item.id !== failureId));
	}

	return {
		getRevision,
		isCurrent,
		pruneStaleFailures,
		beginMutation,
		canCommitMutation,
		advanceRevision,
		sendStatusEmail,
		retryStatusEmail,
		dismissFailure
	};
}
