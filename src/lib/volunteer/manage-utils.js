/**
 * Pure state, filtering, assignment-reassignment, and broadcast-history helpers
 * for `/volunteer/[slug]/manage`, `SignupManagement.svelte`, and `CommunicationsStep.svelte`.
 */
import {
	hasRecordedEventAttendance,
	isThankYouEmailType,
	resolveScheduledEmailTargetStatuses,
	shouldIncludeShiftCalendarBlocks
} from './attendance-workflows.js';

/**
 * @param {unknown} value
 * @returns {number}
 */
function toFiniteNumber(value) {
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
 *   noShow: number,
 *   checkedIn: number,
 *   attending: number,
 *   hours: number
 * }}
 */
export function computeVolunteerCounts(volunteers = []) {
	const list = Array.isArray(volunteers) ? volunteers : [];
	const rawHours = list.reduce((total, v) => total + toFiniteNumber(v?.scheduledHours), 0);
	return {
		total: list.length,
		approved: list.filter((v) => volunteerMatchesTargetStatuses(v, ['approved'])).length,
		pending: list.filter((v) => volunteerMatchesTargetStatuses(v, ['pending'])).length,
		waitlisted: list.filter((v) => volunteerMatchesTargetStatuses(v, ['waitlisted'])).length,
		declined: list.filter((v) => volunteerMatchesTargetStatuses(v, ['declined'])).length,
		cancelled: list.filter((v) => volunteerMatchesTargetStatuses(v, ['cancelled'])).length,
		noShow: list.filter((v) => volunteerMatchesTargetStatuses(v, ['no_show'])).length,
		checkedIn: list.filter((v) => volunteerMatchesTargetStatuses(v, ['checked_in'])).length,
		attending: list.filter(
			(v) => Boolean(v?.attended) || volunteerMatchesTargetStatuses(v, ['checked_in'])
		).length,
		hours: Math.round(rawHours * 100) / 100
	};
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
function buildImmediateBroadcastHistoryPayload({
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

const SCHEDULED_DELIVERY_STORAGE_PREFIX = '3fp:volunteer_scheduled_delivery:';
const SCHEDULED_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const SCHEDULED_DELIVERY_UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {{
 *   getItem: (key: string) => string | null,
 *   setItem: (key: string, value: string) => void,
 *   removeItem: (key: string) => void
 * }} ScheduledDeliveryStorageLike
 */

/**
 * @param {ScheduledDeliveryStorageLike | null | undefined} [storageOverride]
 * @returns {ScheduledDeliveryStorageLike | null}
 */
function resolveScheduledDeliveryStorage(storageOverride) {
	if (storageOverride !== undefined) return storageOverride || null;
	if (typeof window === 'undefined') return null;
	try {
		return window.sessionStorage || null;
	} catch {
		return null;
	}
}

/**
 * @param {string} value
 * @returns {string}
 */
function hashOpaqueRecipientValue(value) {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * @param {any} volunteer
 * @returns {string}
 */
function resolveVolunteerSignupId(volunteer) {
	const raw = volunteer?.signupId ?? volunteer?.signup?.id ?? volunteer?.id ?? '';
	return raw !== null && raw !== undefined ? String(raw).trim() : '';
}

/**
 * Builds an opaque non-PII recipient key for `sessionStorage` scheduled-delivery tracking.
 *
 * @param {any} volunteer
 * @param {string} recipientEmail
 * @returns {string}
 */
function buildScheduledRecipientKey(volunteer, recipientEmail) {
	const signupId = resolveVolunteerSignupId(volunteer);
	if (signupId) return `signup:${signupId}`;
	return `recipient:${hashOpaqueRecipientValue(
		String(recipientEmail ?? '')
			.trim()
			.toLowerCase()
	)}`;
}

/**
 * @param {unknown} eventId
 * @param {unknown} emailId
 * @returns {string}
 */
function buildScheduledDeliveryStorageKey(eventId, emailId) {
	const normalizedEmailId = emailId !== null && emailId !== undefined ? String(emailId).trim() : '';
	if (!normalizedEmailId) return '';
	const normalizedEventId =
		eventId !== null && eventId !== undefined && String(eventId).trim()
			? String(eventId).trim()
			: 'default';
	return `${SCHEDULED_DELIVERY_STORAGE_PREFIX}${normalizedEventId}:${normalizedEmailId}`;
}

/**
 * @param {ScheduledDeliveryStorageLike | null} storage
 * @param {string} storageKey
 * @param {number} nowMs
 * @returns {{ recipientKeys: string[], lastDeliveredAt: string, historyRecorded: boolean } | null}
 */
function readScheduledDeliveryLedger(storage, storageKey, nowMs) {
	if (!storage || !storageKey) return null;
	try {
		const raw = storage.getItem(storageKey);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object') {
			storage.removeItem(storageKey);
			return null;
		}
		const expiresAt = Number(parsed.expires_at ?? 0);
		if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
			storage.removeItem(storageKey);
			return null;
		}
		const recipientKeys = Array.isArray(parsed.recipientKeys)
			? parsed.recipientKeys
					.filter(
						(/** @type {unknown} */ key) =>
							typeof key === 'string' &&
							(key.startsWith('signup:') || key.startsWith('recipient:')) &&
							!key.includes('@')
					)
					.map((/** @type {string} */ key) => key.trim())
					.filter(Boolean)
			: [];
		return {
			recipientKeys,
			lastDeliveredAt: typeof parsed.lastDeliveredAt === 'string' ? parsed.lastDeliveredAt : '',
			historyRecorded: Boolean(parsed.historyRecorded)
		};
	} catch {
		try {
			storage.removeItem(storageKey);
		} catch {
			// Ignore storage cleanup errors when restricted.
		}
		return null;
	}
}

/**
 * @param {ScheduledDeliveryStorageLike | null} storage
 * @param {string} storageKey
 * @param {{ recipientKeys: string[], lastDeliveredAt: string, historyRecorded: boolean, nowMs: number }} entry
 */
function writeScheduledDeliveryLedger(storage, storageKey, entry) {
	if (!storage || !storageKey) return;
	try {
		storage.setItem(
			storageKey,
			JSON.stringify({
				recipientKeys: entry.recipientKeys,
				lastDeliveredAt: entry.lastDeliveredAt,
				historyRecorded: entry.historyRecorded,
				expires_at: entry.nowMs + SCHEDULED_DELIVERY_TTL_MS
			})
		);
	} catch {
		// Ignore restricted or quota-limited sessionStorage; server delivery ledger remains active.
	}
}

/**
 * Clears any stored scheduled-delivery ledger entry when a scheduled email template is deleted.
 *
 * @param {unknown} eventId
 * @param {unknown} emailId
 * @param {{ deliveryStorage?: ScheduledDeliveryStorageLike | null }} [options]
 */
export function clearScheduledBroadcastDeliveryLedger(eventId, emailId, options = {}) {
	const storageKey = buildScheduledDeliveryStorageKey(eventId, emailId);
	const storage = resolveScheduledDeliveryStorage(options.deliveryStorage);
	if (!storage || !storageKey) return;
	try {
		storage.removeItem(storageKey);
	} catch {
		// Ignore storage cleanup errors when restricted.
	}
}

/**
 * Delivers an immediate or scheduled volunteer broadcast and reconciles Sent History
 * (including when `sentCount > 0` before a mid-batch recipient error, or across a reload
 * after a scheduled `last_sent_at` write failure) so retries or cron runs do not resend
 * duplicate emails to already-delivered volunteers.
 *
 * @param {{
 *   subject: string,
 *   body: string,
 *   requireConfirmation?: boolean,
 *   emailId?: string,
 *   emailType?: string,
 *   sendOffsetMinutes?: number | null,
 *   targetStatuses?: string[],
 *   targetVolunteers?: any[],
 *   volunteers?: any[],
 *   event?: any,
 *   eventTimezone?: string,
 *   opportunityGroups?: any[],
 *   shiftMap?: { get(key: string): any } | null,
 *   hostGroup?: any,
 *   contactEmail?: string,
 *   contactPhone?: string,
 *   origin?: string,
 *   getEmails?: (() => any[]) | null,
 *   normalizeStatusFn?: (status: unknown) => string,
 *   createMergeContextFn: (input: any) => any,
 *   renderSubjectFn: (template: string, context: any) => string,
 *   renderEmailBodyFn: (template: string, context: any) => any,
 *   buildShiftCalendarBlocksFn?: ((context: any) => { html?: string, text?: string }) | null,
 *   sendEmailFn: (payload: any) => Promise<any>,
 *   updateVolunteerEventEmailFn?: (id: any, patch: any) => Promise<any>,
 *   createVolunteerEventEmailFn?: (payload: any) => Promise<any>,
 *   buildHistoryPayload?: (input: any) => any,
 *   upsertEmail?: ((record: any) => void) | null,
 *   updateEmailLocal?: ((id: any, patch: Record<string, any>) => void) | null,
 *   addActivityEntry?: ((text: string) => void) | null,
 *   deliveryStorage?: ScheduledDeliveryStorageLike | null,
 *   nowFn?: () => string
 * }} params
 */
export async function deliverVolunteerBroadcastEmail({
	subject,
	body,
	requireConfirmation = false,
	emailId = undefined,
	emailType = undefined,
	sendOffsetMinutes = undefined,
	targetStatuses = ['approved'],
	targetVolunteers = undefined,
	volunteers = [],
	event = null,
	eventTimezone = undefined,
	opportunityGroups = [],
	shiftMap = null,
	hostGroup = null,
	contactEmail = '',
	contactPhone = '',
	origin = '',
	getEmails = null,
	normalizeStatusFn = normalizeAssignmentStatus,
	createMergeContextFn,
	renderSubjectFn,
	renderEmailBodyFn,
	buildShiftCalendarBlocksFn = null,
	sendEmailFn,
	updateVolunteerEventEmailFn,
	createVolunteerEventEmailFn,
	buildHistoryPayload = buildImmediateBroadcastHistoryPayload,
	upsertEmail = null,
	updateEmailLocal = null,
	addActivityEntry = null,
	deliveryStorage = undefined,
	nowFn = () => new Date().toISOString()
}) {
	const existingEmail = emailId
		? (getEmails?.()?.find(
				(/** @type {any} */ item) => String(item?.id ?? '') === String(emailId)
			) ?? null)
		: null;
	if (emailId && (existingEmail?.lastSentAt || existingEmail?.last_sent_at)) {
		throw new Error(
			'This scheduled email has already been sent to recipients and cannot be retried automatically.'
		);
	}

	const resolvedEmailType =
		emailType ?? existingEmail?.emailType ?? existingEmail?.email_type ?? 'custom';
	const resolvedSendOffsetMinutes =
		sendOffsetMinutes ??
		existingEmail?.sendOffsetMinutes ??
		existingEmail?.send_offset_minutes ??
		null;
	const attendancePool =
		Array.isArray(volunteers) && volunteers.length > 0
			? volunteers
			: Array.isArray(targetVolunteers)
				? targetVolunteers
				: [];
	const isThankYou = isThankYouEmailType(resolvedEmailType);
	const effectiveTargetStatuses = isThankYou
		? resolveScheduledEmailTargetStatuses(resolvedEmailType, {
				hasAttendance: hasRecordedEventAttendance(attendancePool)
			})
		: targetStatuses;
	const candidateVolunteers =
		isThankYou && Array.isArray(volunteers) && volunteers.length > 0
			? volunteers
			: Array.isArray(targetVolunteers)
				? targetVolunteers
				: (volunteers ?? []);
	const matchedVolunteers =
		isThankYou || !Array.isArray(targetVolunteers)
			? candidateVolunteers.filter((/** @type {any} */ volunteer) =>
					volunteerMatchesTargetStatuses(volunteer, effectiveTargetStatuses)
				)
			: targetVolunteers;
	if (!matchedVolunteers.length) {
		throw new Error('No volunteers matching the selected statuses are available to email.');
	}
	if (!subject?.trim()) {
		throw new Error('Subject is required to send a volunteer email.');
	}
	if (!body?.trim()) {
		throw new Error('Body is required to send a volunteer email.');
	}

	const resolvedStorage = emailId ? resolveScheduledDeliveryStorage(deliveryStorage) : null;
	const storageKey = emailId ? buildScheduledDeliveryStorageKey(event?.id, emailId) : '';
	const resolveNowMs = () => {
		const parsed = Date.parse(nowFn());
		return Number.isNaN(parsed) ? Date.now() : parsed;
	};
	const priorLedger = emailId
		? readScheduledDeliveryLedger(resolvedStorage, storageKey, resolveNowMs())
		: null;
	/** @type {Set<string>} */
	const deliveredRecipientKeys = new Set(priorLedger?.recipientKeys ?? []);
	if (emailId && Array.isArray(existingEmail?.deliveredSignupIds)) {
		for (const signupId of existingEmail.deliveredSignupIds) {
			const trimmed = signupId !== null && signupId !== undefined ? String(signupId).trim() : '';
			if (trimmed) deliveredRecipientKeys.add(`signup:${trimmed}`);
		}
	}
	let lastDeliveredAt = priorLedger?.lastDeliveredAt || '';

	/**
	 * @param {boolean} historyRecorded
	 * @param {string} [timestamp]
	 */
	const saveScheduledDeliveryProgress = (historyRecorded, timestamp = '') => {
		if (!emailId || !storageKey || deliveredRecipientKeys.size === 0) return;
		const effectiveSentAt = timestamp || lastDeliveredAt || nowFn();
		lastDeliveredAt = effectiveSentAt;
		writeScheduledDeliveryLedger(resolvedStorage, storageKey, {
			recipientKeys: Array.from(deliveredRecipientKeys),
			lastDeliveredAt: effectiveSentAt,
			historyRecorded,
			nowMs: resolveNowMs()
		});
	};

	const eventDetailsForContext = {
		title: event?.title || 'Volunteer event',
		eventStart: event?.event_start || event?.eventStart || event?.starts_at || event?.start || null,
		eventEnd: event?.event_end || event?.eventEnd || event?.ends_at || event?.end || null,
		timezone: eventTimezone,
		locationName: event?.location_name || event?.locationName || '',
		locationAddress: event?.location_address || event?.locationAddress || ''
	};

	/** @param {string} timestamp */
	const persistDeliveredHistory = async (timestamp) => {
		let recordedSentAt = timestamp;
		let historyRecorded = true;
		let warning = '';

		if (emailId) {
			try {
				if (typeof updateVolunteerEventEmailFn !== 'function') {
					throw new Error('Missing updateVolunteerEventEmailFn');
				}
				const response = await updateVolunteerEventEmailFn(emailId, {
					last_sent_at: timestamp
				});
				const updated = response?.data ?? response ?? null;
				recordedSentAt = updated?.last_sent_at ?? updated?.lastSentAt ?? timestamp;
				if (updated && upsertEmail) {
					upsertEmail(updated);
				} else {
					updateEmailLocal?.(emailId, { lastSentAt: recordedSentAt });
				}
			} catch (error) {
				console.error('Failed to persist volunteer email last_sent_at', error);
				historyRecorded = false;
				recordedSentAt = timestamp;
				updateEmailLocal?.(emailId, { lastSentAt: timestamp });
				warning =
					'The email was delivered to recipients, but Sent History could not be updated. Do not resend unless you intend to email volunteers again.';
			}
		} else if (!event?.id) {
			historyRecorded = false;
			recordedSentAt = '';
			warning =
				'The email was delivered to recipients, but Sent History could not be updated for this event. Do not resend unless you intend to email volunteers again.';
		} else {
			try {
				if (typeof createVolunteerEventEmailFn !== 'function') {
					throw new Error('Missing createVolunteerEventEmailFn');
				}
				const response = await createVolunteerEventEmailFn(
					buildHistoryPayload({
						eventId: event.id,
						subject,
						body,
						requireConfirmation: Boolean(requireConfirmation),
						timestamp
					})
				);
				const created = response?.data ?? response ?? null;
				recordedSentAt = created?.last_sent_at ?? created?.lastSentAt ?? timestamp;
				if (created) {
					upsertEmail?.(created);
				}
			} catch (error) {
				console.error('Failed to create immediate volunteer email record', error);
				historyRecorded = false;
				recordedSentAt = '';
				warning =
					'The email was delivered to recipients, but Sent History could not be updated. Do not resend unless you intend to email volunteers again.';
			}
		}

		return { recordedSentAt, historyRecorded, warning };
	};

	const onlyCheckedInTarget =
		effectiveTargetStatuses.length === 1 && effectiveTargetStatuses[0] === 'checked_in';
	const includeCalendarBlocks = shouldIncludeShiftCalendarBlocks(
		resolvedEmailType,
		resolvedSendOffsetMinutes
	);
	let sentCount = 0;
	let skippedAlreadyDeliveredCount = 0;

	for (const volunteer of matchedVolunteers) {
		const recipientEmail =
			volunteer?.email?.trim?.() ||
			volunteer?.signup?.volunteer_email?.trim?.() ||
			volunteer?.signup?.email?.trim?.() ||
			volunteer?.profile?.email?.trim?.() ||
			'';
		if (!recipientEmail) continue;

		const filteredAssignments = (volunteer.assignments ?? []).filter(
			(/** @type {any} */ assignment) => {
				const assignmentStatus = normalizeStatusFn(assignment.status);
				if (onlyCheckedInTarget) return assignmentStatus === 'checked_in';
				return !['no_show', 'cancelled', 'declined'].includes(assignmentStatus);
			}
		);
		const assignmentsSource = filteredAssignments.length
			? filteredAssignments
			: (volunteer.assignments ?? []);
		const assignments = assignmentsSource.map((/** @type {any} */ assignment) => ({
			...assignment,
			shift: shiftMap?.get(assignment.shiftId ?? '') ?? null
		}));

		const context = createMergeContextFn({
			event,
			eventDetails: eventDetailsForContext,
			opportunities: opportunityGroups,
			volunteer: { name: volunteer.name, email: recipientEmail },
			assignments,
			host: {
				contactEmail,
				contactPhone,
				hostName: hostGroup?.name || event?.contact_name || event?.contactName || ''
			},
			origin,
			requireConfirmation
		});

		const finalSubject = renderSubjectFn(subject, context) || subject || 'Volunteer update';
		const bodyOutput = renderEmailBodyFn(body, context);
		const htmlBody = bodyOutput?.html?.trim?.() ? bodyOutput.html : null;
		const textBody = bodyOutput?.text?.trim?.() ? bodyOutput.text : null;
		if (!htmlBody && !textBody) continue;
		const calendarBlocks =
			includeCalendarBlocks && typeof buildShiftCalendarBlocksFn === 'function'
				? (buildShiftCalendarBlocksFn(context) ?? { html: '', text: '' })
				: { html: '', text: '' };
		const finalHtml = [htmlBody, calendarBlocks.html].filter(Boolean).join('\n\n') || undefined;
		const finalText = [textBody, calendarBlocks.text].filter(Boolean).join('\n\n') || undefined;

		const volunteerSignupId = resolveVolunteerSignupId(volunteer);
		const includeScheduledDeliveryTags = Boolean(
			emailId &&
			SCHEDULED_DELIVERY_UUID_PATTERN.test(String(emailId)) &&
			SCHEDULED_DELIVERY_UUID_PATTERN.test(volunteerSignupId)
		);
		const recipientKey = buildScheduledRecipientKey(volunteer, recipientEmail);
		if (emailId && deliveredRecipientKeys.has(recipientKey)) {
			skippedAlreadyDeliveredCount += 1;
			continue;
		}

		try {
			const sendResponse = await sendEmailFn({
				to: recipientEmail,
				subject: finalSubject,
				html: finalHtml,
				text: finalText,
				replyTo: contactEmail || undefined,
				tags: [
					{ Name: 'context', Value: 'volunteer-manager' },
					event?.id ? { Name: 'volunteer_event_id', Value: String(event.id) } : null,
					includeScheduledDeliveryTags
						? { Name: 'volunteer_email_template_id', Value: String(emailId) }
						: null,
					includeScheduledDeliveryTags
						? { Name: 'volunteer_signup_id', Value: volunteerSignupId }
						: null
				].filter((tag) => tag !== null)
			});
			if (emailId && sendResponse?.alreadyDelivered === true) {
				deliveredRecipientKeys.add(recipientKey);
				skippedAlreadyDeliveredCount += 1;
				saveScheduledDeliveryProgress(false, lastDeliveredAt || nowFn());
				continue;
			}
			sentCount += 1;
			if (emailId) {
				deliveredRecipientKeys.add(recipientKey);
				saveScheduledDeliveryProgress(false, nowFn());
			}
		} catch (error) {
			const err = /** @type {any} */ (error);
			console.error('Failed to send immediate volunteer email', err);
			/**
			 * @type {Error & {
			 *   code?: string,
			 *   status?: number,
			 *   sentCount?: number,
			 *   skippedAlreadyDeliveredCount?: number,
			 *   lastSentAt?: string | null,
			 *   historyRecorded?: boolean,
			 *   warning?: string,
			 *   historyWarning?: string
			 * }}
			 */
			const deliveryError = new Error(err?.message || 'Unable to send the volunteer email.');
			if (typeof err?.code === 'string' && err.code) {
				deliveryError.code = err.code;
			}
			if (typeof err?.status === 'number') {
				deliveryError.status = err.status;
			}
			deliveryError.sentCount = sentCount;
			if (skippedAlreadyDeliveredCount > 0) {
				deliveryError.skippedAlreadyDeliveredCount = skippedAlreadyDeliveredCount;
			}
			if (sentCount > 0 || skippedAlreadyDeliveredCount > 0) {
				const timestamp = sentCount > 0 ? nowFn() : lastDeliveredAt || nowFn();
				const historyOutcome = await persistDeliveredHistory(timestamp);
				saveScheduledDeliveryProgress(
					historyOutcome.historyRecorded,
					historyOutcome.recordedSentAt || timestamp
				);
				deliveryError.lastSentAt = historyOutcome.recordedSentAt || timestamp;
				deliveryError.historyRecorded = historyOutcome.historyRecorded;
				if (historyOutcome.warning) {
					deliveryError.warning = historyOutcome.warning;
					deliveryError.historyWarning = historyOutcome.warning;
				}
				if (sentCount > 0) {
					addActivityEntry?.(
						`Partially sent volunteer email to ${sentCount} volunteer${sentCount === 1 ? '' : 's'} before delivery failed.`
					);
				}
			}
			throw deliveryError;
		}
	}

	if (!sentCount && !skippedAlreadyDeliveredCount) {
		throw new Error('No matching volunteers had a valid email address.');
	}

	const timestamp = sentCount > 0 ? nowFn() : lastDeliveredAt || nowFn();
	const historyOutcome = await persistDeliveredHistory(timestamp);
	saveScheduledDeliveryProgress(
		historyOutcome.historyRecorded,
		historyOutcome.recordedSentAt || timestamp
	);
	if (sentCount > 0) {
		addActivityEntry?.(
			`Sent immediate volunteer email to ${sentCount} volunteer${sentCount === 1 ? '' : 's'}.`
		);
	} else {
		addActivityEntry?.(
			`Reconciled scheduled volunteer email history without resending to ${skippedAlreadyDeliveredCount} earlier recipient${skippedAlreadyDeliveredCount === 1 ? '' : 's'}.`
		);
	}
	return {
		sentCount,
		...(skippedAlreadyDeliveredCount > 0 ? { skippedAlreadyDeliveredCount } : {}),
		...(sentCount === 0 && skippedAlreadyDeliveredCount > 0
			? { reconciledExistingDelivery: true }
			: {}),
		lastSentAt: historyOutcome.recordedSentAt || null,
		historyRecorded: historyOutcome.historyRecorded,
		warning: historyOutcome.warning,
		...(historyOutcome.warning ? { historyWarning: historyOutcome.warning } : {})
	};
}

/**
 * Parses a positive integer persisted assignment revision (`>= 1`), returning `null`
 * when absent or invalid (for example before migration rollout).
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseAssignmentRevision(value) {
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
		return value;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (/^[1-9]\d*$/.test(trimmed)) {
			const parsed = Number.parseInt(trimmed, 10);
			return Number.isSafeInteger(parsed) ? parsed : null;
		}
	}
	return null;
}

/**
 * @typedef {{
 *   assignmentId: string,
 *   revision: number,
 *   persistedRevision?: number | null,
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
 *   shiftId: string,
 *   persistedRevision: number | null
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
				shiftId: found.shiftId !== null && found.shiftId !== undefined ? String(found.shiftId) : '',
				persistedRevision: parseAssignmentRevision(found.revision)
			};
		}
	}

	return null;
}

/**
 * Checks whether a captured status-email revision snapshot still matches the
 * monotonic per-assignment coordinator revision, persisted database revision,
 * and the live assignment's status and shift.
 *
 * @param {Partial<AssignmentEmailRevisionSnapshot> | null | undefined} snapshot
 * @param {{
 *   volunteers: any[],
 *   currentRevision: number,
 *   emailStatusTriggers?: Set<string> | null
 * }} context
 * @returns {boolean}
 */
function isAssignmentRevisionCurrent(snapshot, context) {
	if (!snapshot?.assignmentId) return false;
	if (typeof snapshot.revision !== 'number' || snapshot.revision !== context.currentRevision) {
		return false;
	}

	const live = findCurrentAssignmentSnapshot(context.volunteers, snapshot.assignmentId);
	if (!live) return false;

	if (snapshot.persistedRevision !== undefined) {
		const expectedPersistedRevision = parseAssignmentRevision(snapshot.persistedRevision);
		if (expectedPersistedRevision !== null) {
			if (live.persistedRevision !== expectedPersistedRevision) {
				return false;
			}
		} else if (live.persistedRevision !== null) {
			return false;
		}
	}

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

const VALID_VOLUNTEER_SHIFT_SIGNUP_STATUSES = new Set([
	'registered',
	'pending',
	'approved',
	'waitlisted',
	'declined',
	'cancelled',
	'checked_in',
	'no_show',
	'confirmed'
]);

/**
 * Builds equality preconditions (`?revision=eq.<rev>&status=eq.<storedStatus>&shift_id=eq.<shiftId>`)
 * for compare-and-swap updates against `volunteer_signup_shifts` so stale delayed writes
 * cannot overwrite newer persisted state even after repeated status transitions.
 *
 * @param {any} assignment
 * @returns {Record<string, string> | null}
 */
function buildAssignmentWritePreconditions(assignment) {
	if (!assignment || typeof assignment !== 'object') return null;

	/** @type {Record<string, string>} */
	const query = {};
	const persistedRevision = parseAssignmentRevision(
		assignment?.revision ?? assignment?.persistedRevision
	);
	if (persistedRevision !== null) {
		query.revision = `eq.${persistedRevision}`;
	}
	const rawStatus =
		assignment?.status !== null && assignment?.status !== undefined
			? String(assignment.status).trim()
			: '';
	const normalizedStatus = normalizeAssignmentStatus(rawStatus);
	const persistedStatus = VALID_VOLUNTEER_SHIFT_SIGNUP_STATUSES.has(rawStatus)
		? rawStatus
		: VALID_VOLUNTEER_SHIFT_SIGNUP_STATUSES.has(normalizedStatus)
			? normalizedStatus
			: '';
	if (persistedStatus) {
		query.status = `eq.${persistedStatus}`;
	}

	const rawShiftId =
		assignment?.shiftId ?? assignment?.shift_id ?? assignment?.volunteer_shift_id ?? null;
	if (rawShiftId !== null && rawShiftId !== undefined && String(rawShiftId).trim()) {
		query.shift_id = `eq.${String(rawShiftId).trim()}`;
	}

	return Object.keys(query).length > 0 ? query : null;
}

/**
 * Coordinates per-assignment persistence ordering, revisions, inline status-email sends,
 * failure tracking, stored-state reconciliation, and validated retries so stale writes or
 * stale completions can never overwrite newer rows or send obsolete emails.
 *
 * @param {{
 *   getVolunteers: () => any[],
 *   getFailures: () => any[],
 *   setFailures: (failures: any[]) => void,
 *   sendEmail: (payload: any) => Promise<any>,
 *   loadPersistedAssignment?: (assignmentId: string) => Promise<any>,
 *   applyPersistedAssignment?: (assignmentId: string, persistedRow: any) => any,
 *   emailStatusTriggers?: Set<string>,
 *   createFailureId?: () => string,
 *   onSendSuccess?: (details: any) => void,
 *   onSendFailure?: (failure: any, error: unknown) => void,
 *   onRetrySuccess?: (entry: any) => void,
 *   onRetryFailure?: (entry: any, errorMessage: string) => void,
 *   onRetryDiscarded?: (entry: any) => void
 * }} options
 */
export function createStatusEmailCoordinator({
	getVolunteers,
	getFailures,
	setFailures,
	sendEmail,
	loadPersistedAssignment = undefined,
	applyPersistedAssignment = undefined,
	emailStatusTriggers = undefined,
	createFailureId = () =>
		globalThis?.crypto?.randomUUID?.() ??
		`status-email-failure-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
	onSendSuccess = undefined,
	onSendFailure = undefined,
	onRetrySuccess = undefined,
	onRetryFailure = undefined,
	onRetryDiscarded = undefined
}) {
	/** @type {Map<string, number>} */
	const assignmentRevisions = new Map();
	/** @type {Map<string, number>} */
	const latestRequestedSeq = new Map();
	/** @type {Map<string, number>} */
	const latestCommittedSeq = new Map();
	/** @type {Map<string, Promise<void>>} */
	const mutationQueues = new Map();
	/** @type {Map<string, number>} */
	const activeMutationCount = new Map();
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
	 * @param {string | null | undefined} assignmentId
	 * @returns {number}
	 */
	function beginMutation(assignmentId) {
		mutationCounter += 1;
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (id) {
			latestRequestedSeq.set(id, mutationCounter);
		}
		return mutationCounter;
	}

	/**
	 * @param {string | null | undefined} assignmentId
	 * @param {number} seq
	 * @returns {boolean}
	 */
	function isLatestMutation(assignmentId, seq) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) return false;
		return (latestRequestedSeq.get(id) ?? 0) === seq;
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
	 * Serializes persistence operations for the same `assignmentId` in FIFO order so
	 * earlier writes cannot execute or overwrite newer writes out of sequence.
	 *
	 * @template T
	 * @param {string | null | undefined} assignmentId
	 * @param {(ctx: { seq: number, isLatest: () => boolean, canCommit: () => boolean }) => Promise<T>} worker
	 * @returns {Promise<T>}
	 */
	function enqueueMutation(assignmentId, worker) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		const seq = beginMutation(id);
		if (!id) {
			return Promise.resolve().then(() =>
				worker({
					seq,
					isLatest: () => false,
					canCommit: () => false
				})
			);
		}

		activeMutationCount.set(id, (activeMutationCount.get(id) ?? 0) + 1);
		const previous = mutationQueues.get(id) ?? Promise.resolve();
		const run = previous
			.catch(() => {})
			.then(() =>
				worker({
					seq,
					isLatest: () => isLatestMutation(id, seq),
					canCommit: () => canCommitMutation(id, seq)
				})
			);

		const settled = run
			.then(
				() => {},
				() => {}
			)
			.finally(() => {
				const remaining = (activeMutationCount.get(id) ?? 1) - 1;
				if (remaining <= 0) {
					activeMutationCount.delete(id);
					if (mutationQueues.get(id) === settled) {
						mutationQueues.delete(id);
					}
				} else {
					activeMutationCount.set(id, remaining);
				}
			});

		mutationQueues.set(id, settled);
		return run;
	}

	/**
	 * Waits for all queued local persistence mutations on `assignmentId` to settle.
	 *
	 * @param {string | null | undefined} assignmentId
	 * @returns {Promise<void>}
	 */
	async function waitForPendingMutations(assignmentId) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) return;
		while (mutationQueues.has(id)) {
			const pending = mutationQueues.get(id);
			if (!pending) break;
			await pending;
		}
	}

	/**
	 * Reconciles local `volunteers` state and assignment revision with the authoritative
	 * persisted row (fetched via `loadPersistedAssignment` or supplied from a `409` conflict).
	 *
	 * @param {string | null | undefined} assignmentId
	 * @param {{
	 *   persistedRow?: any,
	 *   hasPersistedRow?: boolean,
	 *   mutationSeq?: number
	 * }} [override]
	 */
	async function reconcileAssignment(assignmentId, override = undefined) {
		const id = assignmentId !== null && assignmentId !== undefined ? String(assignmentId) : '';
		if (!id) {
			return { reconciled: false, changed: false, snapshot: null };
		}

		const inMutationLock = typeof override?.mutationSeq === 'number';
		const seqAtStart = latestRequestedSeq.get(id) ?? 0;
		let persistedRow = override?.persistedRow;
		let hasRow = Boolean(override?.hasPersistedRow);

		if (!hasRow) {
			if (typeof loadPersistedAssignment !== 'function') {
				pruneStaleFailures();
				return {
					reconciled: false,
					changed: false,
					snapshot: findCurrentAssignmentSnapshot(getVolunteers(), id)
				};
			}
			persistedRow = await loadPersistedAssignment(id);
			hasRow = true;
		}

		if (inMutationLock) {
			const committed = latestCommittedSeq.get(id) ?? 0;
			if (/** @type {number} */ (override?.mutationSeq) < committed) {
				pruneStaleFailures();
				return {
					reconciled: false,
					changed: false,
					snapshot: findCurrentAssignmentSnapshot(getVolunteers(), id)
				};
			}
			latestCommittedSeq.set(id, /** @type {number} */ (override?.mutationSeq));
		} else if ((latestRequestedSeq.get(id) ?? 0) !== seqAtStart) {
			return {
				reconciled: false,
				changed: false,
				snapshot: findCurrentAssignmentSnapshot(getVolunteers(), id)
			};
		}

		const liveBefore = findCurrentAssignmentSnapshot(getVolunteers(), id);
		if (persistedRow === null || persistedRow === undefined) {
			if (liveBefore && typeof applyPersistedAssignment === 'function') {
				applyPersistedAssignment(id, null);
				advanceRevision(id);
				return { reconciled: true, changed: true, snapshot: null };
			}
			pruneStaleFailures();
			return { reconciled: true, changed: false, snapshot: liveBefore };
		}

		const persistedStatus = normalizeAssignmentStatus(
			persistedRow?.status ?? persistedRow?.attendance_status ?? ''
		);
		const rawShiftId =
			persistedRow?.shift_id ?? persistedRow?.volunteer_shift_id ?? persistedRow?.shiftId ?? null;
		const persistedShiftId =
			rawShiftId !== null && rawShiftId !== undefined ? String(rawShiftId) : '';
		const persistedRevision = parseAssignmentRevision(persistedRow?.revision);
		const revisionDiverged =
			persistedRevision !== null && liveBefore?.persistedRevision !== persistedRevision;

		const diverged =
			!liveBefore ||
			liveBefore.status !== persistedStatus ||
			liveBefore.shiftId !== persistedShiftId ||
			revisionDiverged;

		if (diverged && typeof applyPersistedAssignment === 'function') {
			applyPersistedAssignment(id, persistedRow);
			advanceRevision(id);
			return {
				reconciled: true,
				changed: true,
				snapshot: findCurrentAssignmentSnapshot(getVolunteers(), id)
			};
		}

		pruneStaleFailures();
		return {
			reconciled: true,
			changed: false,
			snapshot: findCurrentAssignmentSnapshot(getVolunteers(), id)
		};
	}

	/**
	 * Executes a per-assignment write inside the serialized persistence queue with
	 * live CAS preconditions and automatic `409`/`404` stored-state reconciliation.
	 *
	 * @param {{
	 *   assignmentId: string,
	 *   performWrite: (ctx: {
	 *     beforeSnapshot: NonNullable<ReturnType<typeof findCurrentAssignmentSnapshot>>,
	 *     preconditions: Record<string, string> | null,
	 *     seq: number,
	 *     isLatest: () => boolean
	 *   }) => Promise<{ action?: 'update' | 'delete', row?: any }>,
	 *   applySuccess?: (ctx: {
	 *     beforeSnapshot: NonNullable<ReturnType<typeof findCurrentAssignmentSnapshot>>,
	 *     result: { action?: 'update' | 'delete', row?: any }
	 *   }) => { changed?: boolean, volunteer?: any, assignment?: any } | void
	 * }} params
	 */
	async function mutateAssignment({ assignmentId, performWrite, applySuccess = undefined }) {
		const targetId = assignmentId ? String(assignmentId) : '';
		if (!targetId) {
			return {
				status: 'missing',
				seq: 0,
				isLatest: false,
				changed: false,
				revision: 0,
				beforeSnapshot: null,
				snapshot: null
			};
		}

		return enqueueMutation(targetId, async ({ seq, isLatest, canCommit }) => {
			const beforeSnapshot = findCurrentAssignmentSnapshot(getVolunteers(), targetId);
			if (!beforeSnapshot) {
				return {
					status: 'missing',
					seq,
					isLatest: isLatest(),
					changed: false,
					revision: getRevision(targetId),
					beforeSnapshot: null,
					snapshot: null
				};
			}

			const preconditions = buildAssignmentWritePreconditions(beforeSnapshot.assignment);
			try {
				const result = await performWrite({
					beforeSnapshot,
					preconditions,
					seq,
					isLatest
				});
				if (!canCommit()) {
					pruneStaleFailures();
					return {
						status: 'superseded',
						seq,
						isLatest: false,
						changed: false,
						revision: getRevision(targetId),
						beforeSnapshot,
						snapshot: findCurrentAssignmentSnapshot(getVolunteers(), targetId)
					};
				}

				/** @type {any} */
				let applied = null;
				if (typeof applySuccess === 'function') {
					applied = applySuccess({ beforeSnapshot, result });
				} else if (typeof applyPersistedAssignment === 'function') {
					if (result?.action === 'delete') {
						applied = applyPersistedAssignment(targetId, null);
					} else {
						applied = applyPersistedAssignment(targetId, result?.row ?? null);
					}
				}

				const afterSnapshot = findCurrentAssignmentSnapshot(getVolunteers(), targetId);
				const changed =
					Boolean(applied?.changed) ||
					!afterSnapshot ||
					afterSnapshot.status !== beforeSnapshot.status ||
					afterSnapshot.shiftId !== beforeSnapshot.shiftId ||
					(afterSnapshot.persistedRevision !== null &&
						afterSnapshot.persistedRevision !== beforeSnapshot.persistedRevision);
				const nextRevision = changed ? advanceRevision(targetId) : getRevision(targetId);
				if (!changed) {
					pruneStaleFailures();
				}

				const latest = isLatest();
				return {
					status: latest ? 'committed' : 'superseded',
					seq,
					isLatest: latest,
					changed,
					revision: nextRevision,
					beforeSnapshot,
					snapshot: afterSnapshot,
					applied
				};
			} catch (error) {
				const err = /** @type {any} */ (error);
				if (err?.status === 409 || err?.status === 404) {
					const hasConflictRow =
						err?.status === 409 &&
						err?.payload &&
						typeof err.payload === 'object' &&
						Object.hasOwn(err.payload, 'data');
					let reconciled = null;
					try {
						reconciled = await reconcileAssignment(targetId, {
							persistedRow: hasConflictRow ? err.payload.data : undefined,
							hasPersistedRow: hasConflictRow,
							mutationSeq: seq
						});
					} catch {
						pruneStaleFailures();
					}
					const latest = isLatest();
					const afterSnapshot = findCurrentAssignmentSnapshot(getVolunteers(), targetId);
					if (
						err?.status === 404 &&
						!reconciled?.changed &&
						afterSnapshot &&
						typeof loadPersistedAssignment === 'function'
					) {
						if (!latest) {
							return {
								status: 'superseded',
								error: err,
								seq,
								isLatest: false,
								changed: false,
								revision: getRevision(targetId),
								beforeSnapshot,
								snapshot: afterSnapshot
							};
						}
						throw error;
					}
					return {
						status: !latest
							? 'superseded'
							: err?.status === 409 || afterSnapshot
								? 'conflict'
								: 'not_found',
						error: err,
						seq,
						isLatest: latest,
						changed: Boolean(reconciled?.changed),
						revision: getRevision(targetId),
						beforeSnapshot,
						snapshot: afterSnapshot,
						reconciled
					};
				}

				if (!isLatest()) {
					return {
						status: 'superseded',
						error: err,
						seq,
						isLatest: false,
						changed: false,
						revision: getRevision(targetId),
						beforeSnapshot,
						snapshot: findCurrentAssignmentSnapshot(getVolunteers(), targetId)
					};
				}
				throw error;
			}
		});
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
	 *   revision?: number,
	 *   persistedRevision?: number | null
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
		revision = undefined,
		persistedRevision = undefined
	}) {
		const targetId = assignmentId ? String(assignmentId) : '';
		const targetShiftId = shiftId ? String(shiftId) : '';
		if (!targetId || !targetShiftId || !status) {
			return { status: 'noop' };
		}

		const liveAtStart = findCurrentAssignmentSnapshot(getVolunteers(), targetId);
		const expectedRevision = revision ?? getRevision(targetId);
		const expectedPersistedRevision =
			persistedRevision !== undefined
				? parseAssignmentRevision(persistedRevision)
				: (liveAtStart?.persistedRevision ?? null);
		/** @type {AssignmentEmailRevisionSnapshot} */
		const snapshot = {
			assignmentId: targetId,
			revision: expectedRevision,
			persistedRevision: expectedPersistedRevision,
			status: normalizeAssignmentStatus(status),
			shiftId: targetShiftId
		};

		if ((activeMutationCount.get(targetId) ?? 0) > 0 || !isCurrent(snapshot)) {
			pruneStaleFailures();
			return { status: 'stale' };
		}

		setFailures(
			getFailures().filter((entry) => entry.assignmentId !== targetId && isCurrent(entry))
		);

		try {
			await sendEmail(emailPayload);
			if ((activeMutationCount.get(targetId) ?? 0) > 0 || !isCurrent(snapshot)) {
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
			if ((activeMutationCount.get(targetId) ?? 0) > 0 || !isCurrent(snapshot)) {
				pruneStaleFailures();
				return { status: 'stale' };
			}

			const err = /** @type {any} */ (error);
			const errorMessage = err?.message || 'Unable to send shift status email.';
			const failureEntry = {
				id: createFailureId(),
				assignmentId: targetId,
				revision: expectedRevision,
				persistedRevision: expectedPersistedRevision,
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
	 * Reconciles authoritative persisted state before retrying a failed status email,
	 * and revalidates revision/tracking when deferred in-flight retries settle.
	 *
	 * @param {string} failureId
	 */
	async function retryStatusEmail(failureId) {
		const entry = getFailures().find((item) => item.id === failureId);
		if (!entry || entry.retrying) {
			return { status: 'noop' };
		}

		if (!isCurrent(entry)) {
			setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
			onRetryDiscarded?.(entry);
			return { status: 'discarded' };
		}

		setFailures(
			getFailures().map((item) => (item.id === failureId ? { ...item, retrying: true } : item))
		);

		try {
			while (true) {
				await waitForPendingMutations(entry.assignmentId);
				if (!getFailures().some((item) => item.id === failureId) || !isCurrent(entry)) {
					setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
					if (!isCurrent(entry)) {
						onRetryDiscarded?.(entry);
					}
					return { status: 'discarded' };
				}

				const rec = await reconcileAssignment(entry.assignmentId);
				if (rec.reconciled || typeof loadPersistedAssignment !== 'function') {
					break;
				}
			}

			if (!getFailures().some((item) => item.id === failureId) || !isCurrent(entry)) {
				setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
				if (!isCurrent(entry)) {
					onRetryDiscarded?.(entry);
				}
				return { status: 'discarded' };
			}
		} catch (reconcileError) {
			const stillTracked = getFailures().some((item) => item.id === failureId);
			if (!stillTracked || !isCurrent(entry)) {
				setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
				if (!isCurrent(entry)) {
					onRetryDiscarded?.(entry);
				}
				return { status: 'discarded' };
			}

			const err = /** @type {any} */ (reconcileError);
			const nextError = err?.message || 'Unable to verify saved assignment status before retrying.';
			setFailures(
				getFailures().map((item) =>
					item.id === failureId ? { ...item, retrying: false, error: nextError } : item
				)
			);
			onRetryFailure?.(entry, nextError);
			return { status: 'failed', error: nextError };
		}

		try {
			await sendEmail(entry.emailPayload);
			const stillTracked = getFailures().some((item) => item.id === failureId);
			const stillCurrent =
				(activeMutationCount.get(entry.assignmentId) ?? 0) === 0 && isCurrent(entry);
			setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
			if (!stillTracked || !stillCurrent) {
				if (!stillCurrent) {
					onRetryDiscarded?.(entry);
				}
				return { status: 'discarded' };
			}
			onRetrySuccess?.(entry);
			return { status: 'sent' };
		} catch (error) {
			const stillTracked = getFailures().some((item) => item.id === failureId);
			const stillCurrent =
				(activeMutationCount.get(entry.assignmentId) ?? 0) === 0 && isCurrent(entry);
			if (!stillTracked || !stillCurrent) {
				setFailures(getFailures().filter((item) => item.id !== failureId && isCurrent(item)));
				if (!stillCurrent) {
					onRetryDiscarded?.(entry);
				}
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
		isLatestMutation,
		canCommitMutation,
		advanceRevision,
		enqueueMutation,
		waitForPendingMutations,
		reconcileAssignment,
		mutateAssignment,
		sendStatusEmail,
		retryStatusEmail,
		dismissFailure
	};
}

/** @typedef {'name' | 'phone' | 'emergencyContactName' | 'emergencyContactPhone'} AddVolunteerContactField */
/** @typedef {'empty' | 'manual' | 'profile'} AddVolunteerContactFieldSource */
/** @typedef {Record<AddVolunteerContactField, AddVolunteerContactFieldSource>} AddVolunteerContactSources */

/**
 * @typedef {object} AddVolunteerFormState
 * @property {string} email
 * @property {string} name
 * @property {string} phone
 * @property {string} emergencyContactName
 * @property {string} emergencyContactPhone
 * @property {string} shiftActivityId
 * @property {string} shiftId
 * @property {string} status
 */

/**
 * @typedef {object} AddVolunteerProfileSnapshot
 * @property {string} email
 * @property {string} [name]
 * @property {string} [phone]
 * @property {string} [emergencyContactName]
 * @property {string} [emergencyContactPhone]
 */

/** @type {readonly AddVolunteerContactField[]} */
export const ADD_VOLUNTEER_CONTACT_FIELDS = Object.freeze([
	'name',
	'phone',
	'emergencyContactName',
	'emergencyContactPhone'
]);

/**
 * Creates a fresh provenance map for manual volunteer contact fields.
 *
 * @returns {AddVolunteerContactSources}
 */
export function createAddVolunteerContactSources() {
	return {
		name: 'empty',
		phone: 'empty',
		emergencyContactName: 'empty',
		emergencyContactPhone: 'empty'
	};
}

/**
 * Updates a contact field in the manual volunteer form and records manual provenance.
 *
 * @template {AddVolunteerFormState} TForm
 * @param {TForm} form
 * @param {AddVolunteerContactSources} sources
 * @param {AddVolunteerContactField} field
 * @param {string} value
 * @returns {{ form: TForm, sources: AddVolunteerContactSources }}
 */
export function updateAddVolunteerContactField(form, sources, field, value) {
	const nextValue = String(value ?? '');
	return {
		form: { ...form, [field]: nextValue },
		sources: {
			...sources,
			[field]: nextValue.trim() ? 'manual' : 'empty'
		}
	};
}

/**
 * Applies an email input change without wiping manually entered contact fields.
 * Clears only untouched profile-populated fields when changing away from the selected profile.
 *
 * @template {AddVolunteerFormState} TForm
 * @template {AddVolunteerProfileSnapshot} TProfile
 * @param {TForm} form
 * @param {AddVolunteerContactSources} sources
 * @param {TProfile | null} selectedProfile
 * @param {string} rawEmail
 * @returns {{
 *   email: string,
 *   matchedSelectedProfile: boolean,
 *   selectedProfile: TProfile | null,
 *   form: TForm,
 *   sources: AddVolunteerContactSources
 * }}
 */
export function applyEmailInputToAddVolunteerForm(form, sources, selectedProfile, rawEmail) {
	const email = String(rawEmail ?? '').trim();
	const nextForm = { ...form, email };

	if (selectedProfile && selectedProfile.email.trim().toLowerCase() === email.toLowerCase()) {
		return {
			email,
			matchedSelectedProfile: true,
			selectedProfile,
			form: nextForm,
			sources: { ...sources }
		};
	}

	const nextSources = { ...sources };
	for (const field of ADD_VOLUNTEER_CONTACT_FIELDS) {
		if (nextSources[field] === 'profile') {
			nextForm[field] = '';
			nextSources[field] = 'empty';
		}
	}

	return {
		email,
		matchedSelectedProfile: false,
		selectedProfile: null,
		form: nextForm,
		sources: nextSources
	};
}

/**
 * Populates the manual volunteer form from a looked-up or selected profile.
 * By default, preserves manually entered non-empty fields and fills only blank or
 * profile-sourced fields; pass `{ overwriteManual: true }` to overwrite manual values.
 *
 * @template {AddVolunteerFormState} TForm
 * @param {TForm} form
 * @param {AddVolunteerContactSources} sources
 * @param {AddVolunteerProfileSnapshot} profile
 * @param {{ overwriteManual?: boolean }} [options]
 * @returns {{ form: TForm, sources: AddVolunteerContactSources }}
 */
export function applyProfileToAddVolunteerForm(
	form,
	sources,
	profile,
	{ overwriteManual = false } = {}
) {
	const nextForm = { ...form, email: profile.email };
	const nextSources = { ...sources };

	for (const field of ADD_VOLUNTEER_CONTACT_FIELDS) {
		const profileValue = String(profile[field] ?? '');
		const hasManualValue =
			nextSources[field] === 'manual' && String(form[field] ?? '').trim().length > 0;

		if (overwriteManual || !hasManualValue) {
			nextForm[field] = profileValue;
			nextSources[field] = profileValue.trim() ? 'profile' : 'empty';
		}
	}

	return { form: nextForm, sources: nextSources };
}

/**
 * Returns true when a selected profile has non-empty contact details that differ from
 * manually edited fields currently kept in the form.
 *
 * @param {AddVolunteerFormState} form
 * @param {AddVolunteerContactSources} sources
 * @param {AddVolunteerProfileSnapshot | null} profile
 * @returns {boolean}
 */
export function hasManualProfileFieldConflicts(form, sources, profile) {
	if (!profile) return false;
	for (const field of ADD_VOLUNTEER_CONTACT_FIELDS) {
		if (sources[field] !== 'manual') continue;
		const profileValue = String(profile[field] ?? '').trim();
		const currentValue = String(form[field] ?? '').trim();
		if (profileValue && profileValue !== currentValue) {
			return true;
		}
	}
	return false;
}
