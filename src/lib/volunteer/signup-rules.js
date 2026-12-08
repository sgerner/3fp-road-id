const OCCUPYING_SHIFT_STATUSES = new Set(['approved', 'confirmed', 'checked_in']);

/**
 * @param {any} status
 */
export function normalizeShiftStatus(status) {
	return String(status ?? '')
		.trim()
		.toLowerCase();
}

/**
 * @param {any} status
 */
export function isOccupyingShiftStatus(status) {
	return OCCUPYING_SHIFT_STATUSES.has(normalizeShiftStatus(status));
}

/**
 * Returns true when either the event or the role requires host approval.
 *
 * @param {any} event
 * @param {any} opportunity
 */
export function requiresSignupApproval(event, opportunity) {
	return Boolean(
		event?.require_signup_approval ||
		event?.requireSignupApproval ||
		opportunity?.requires_approval ||
		opportunity?.requiresApproval
	);
}

/**
 * Treats null or <= 0 capacity as unlimited.
 *
 * @param {any} approvedCount
 * @param {any} capacity
 */
export function isShiftAtCapacity(approvedCount, capacity) {
	const cap = Number(capacity) || 0;
	const count = Number(approvedCount) || 0;
	return cap > 0 && count >= cap;
}

/**
 * Computes UI availability state for a volunteer shift card.
 *
 * @param {{
 *   approvedCount?: number,
 *   capacity?: number | null,
 *   waitlistEnabled?: boolean,
 *   isUserAssigned?: boolean
 * }} params
 */
export function getShiftAvailability({
	approvedCount = 0,
	capacity = 0,
	waitlistEnabled = false,
	isUserAssigned = false
} = {}) {
	const cap = Number(capacity) || 0;
	const count = Number(approvedCount) || 0;
	const isFull = cap > 0 && count >= cap;
	const waitlistOn = Boolean(waitlistEnabled);
	const canJoinWaitlist = isFull && waitlistOn;
	const isBlocked = isFull && !waitlistOn && !isUserAssigned;

	return {
		cap,
		count,
		isFull,
		canJoinWaitlist,
		isBlocked
	};
}

/**
 * Computes the requested assignment status for a volunteer shift signup.
 * Returns null when the shift is full and waitlists are disabled.
 *
 * @param {{
 *   event?: any,
 *   opportunity?: any,
 *   approvedCount?: number,
 *   capacity?: number | null
 * }} params
 * @returns {'approved' | 'pending' | 'waitlisted' | null}
 */
export function resolveRequestedShiftStatus({
	event = null,
	opportunity = null,
	approvedCount = 0,
	capacity = 0
} = {}) {
	if (isShiftAtCapacity(approvedCount, capacity)) {
		return event?.waitlist_enabled || event?.waitlistEnabled ? 'waitlisted' : null;
	}
	return requiresSignupApproval(event, opportunity) ? 'pending' : 'approved';
}

/**
 * Formats the capacity / availability label for a shift card.
 *
 * @param {number} approvedCount
 * @param {number} cap
 * @param {{
 *   waitlistEnabled?: boolean,
 *   isPast?: boolean
 * }} [options]
 */
export function formatShiftCapacityLabel(
	approvedCount,
	cap,
	{ waitlistEnabled = false, isPast = false } = {}
) {
	const count = Number(approvedCount) || 0;
	const normalizedCap = Number(cap) || 0;
	if (normalizedCap > 0) {
		if (count >= normalizedCap && !isPast) {
			return waitlistEnabled ? 'Join waitlist' : 'Full';
		}
		return `${count}/${normalizedCap} spots filled`;
	}
	if (count > 0) {
		return `${count} registered`;
	}
	return 'Open capacity';
}

/**
 * Groups newly added shift entries by their persisted status so emails and summaries
 * report each status accurately when a submission mixes statuses.
 *
 * @param {Array<{ shift: any, opportunity?: any, status: string }>} entries
 * @returns {Array<{ status: 'approved' | 'pending' | 'waitlisted', shifts: any[], opportunity: any }>}
 */
export function groupAddedShiftsByStatus(entries) {
	if (!Array.isArray(entries) || entries.length === 0) return [];

	/** @type {Array<'approved' | 'pending' | 'waitlisted'>} */
	const orderedStatuses = ['approved', 'pending', 'waitlisted'];
	/** @type {Map<'approved' | 'pending' | 'waitlisted', { status: 'approved' | 'pending' | 'waitlisted', shifts: any[], opportunity: any }>} */
	const grouped = new Map();

	for (const entry of entries) {
		if (!entry?.shift) continue;
		const normalized = normalizeShiftStatus(entry.status);
		/** @type {'approved' | 'pending' | 'waitlisted'} */
		const bucketStatus =
			normalized === 'waitlisted'
				? 'waitlisted'
				: normalized === 'pending'
					? 'pending'
					: 'approved';
		const existing = grouped.get(bucketStatus);
		if (existing) {
			existing.shifts.push(entry.shift);
		} else {
			grouped.set(bucketStatus, {
				status: bucketStatus,
				shifts: [entry.shift],
				opportunity: entry.opportunity ?? null
			});
		}
	}

	/** @type {Array<{ status: 'approved' | 'pending' | 'waitlisted', shifts: any[], opportunity: any }>} */
	const result = [];
	for (const status of orderedStatuses) {
		const group = grouped.get(status);
		if (group && group.shifts.length > 0) {
			result.push(group);
		}
	}
	return result;
}

/**
 * Builds an inline confirmation heading + body message for a volunteer signup submission.
 *
 * @param {Array<{ shift?: any, opportunity?: any, status: string }>} entries
 * @returns {{ heading: string, body: string }}
 */
export function buildSignupConfirmationSummary(entries) {
	const groups = groupAddedShiftsByStatus(
		(Array.isArray(entries) ? entries : []).map((entry) => ({
			shift: entry?.shift ?? true,
			opportunity: entry?.opportunity ?? null,
			status: entry?.status ?? 'approved'
		}))
	);

	if (groups.length === 0) {
		return {
			heading: 'Thank you for volunteering!',
			body: 'We received your signup and look forward to seeing you there.'
		};
	}

	if (groups.length === 1) {
		const only = groups[0];
		if (only.status === 'pending') {
			return {
				heading: 'Signup pending approval',
				body: "Thanks for signing up! Your shift signup is pending host approval, and we'll email you once the host confirms your spot."
			};
		}
		if (only.status === 'waitlisted') {
			return {
				heading: "You're on the waitlist!",
				body:
					only.shifts.length === 1
						? "This shift is currently full, so we've added you to the waitlist. We'll notify you right away if a spot opens up."
						: `These ${only.shifts.length} shifts are currently full, so we've added you to the waitlist. We'll notify you right away if a spot opens up.`
			};
		}
		return {
			heading: 'Thank you for volunteering!',
			body: 'We received your signup and look forward to seeing you there.'
		};
	}

	const parts = groups.map((group) => {
		const count = group.shifts.length;
		const noun = count === 1 ? 'shift' : 'shifts';
		if (group.status === 'approved') return `${count} ${noun} confirmed`;
		if (group.status === 'pending') return `${count} ${noun} pending host approval`;
		return `${count} ${noun} added to the waitlist`;
	});

	const joined =
		parts.length === 2
			? `${parts[0]} and ${parts[1]}`
			: `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;

	return {
		heading: 'Signup received!',
		body: `Your signup was saved: ${joined}.`
	};
}
