import assert from 'node:assert/strict';
import test from 'node:test';

import {
	buildSignupConfirmationSummary,
	formatShiftCapacityLabel,
	getShiftAvailability,
	groupAddedShiftsByStatus,
	isOccupyingShiftStatus,
	isShiftAtCapacity,
	requiresSignupApproval,
	resolveRequestedShiftStatus
} from '../volunteer/signup-rules.js';

test('requiresSignupApproval returns true when either event or opportunity requires approval', () => {
	assert.equal(
		requiresSignupApproval({ require_signup_approval: false }, { requires_approval: false }),
		false
	);
	assert.equal(
		requiresSignupApproval({ require_signup_approval: true }, { requires_approval: false }),
		true
	);
	assert.equal(
		requiresSignupApproval({ require_signup_approval: false }, { requires_approval: true }),
		true
	);
	assert.equal(
		requiresSignupApproval({ require_signup_approval: true }, { requires_approval: true }),
		true
	);
	assert.equal(requiresSignupApproval(null, { requires_approval: false }), false);
});

test('isShiftAtCapacity treats null and zero capacity as unlimited', () => {
	assert.equal(isShiftAtCapacity(5, null), false);
	assert.equal(isShiftAtCapacity(5, 0), false);
	assert.equal(isShiftAtCapacity(5, -1), false);
	assert.equal(isShiftAtCapacity(2, 3), false);
	assert.equal(isShiftAtCapacity(3, 3), true);
	assert.equal(isShiftAtCapacity(4, 3), true);
});

test('getShiftAvailability blocks full shifts when waitlist is off unless volunteer is already assigned', () => {
	const fullWaitlistOffNew = getShiftAvailability({
		approvedCount: 2,
		capacity: 2,
		waitlistEnabled: false,
		isUserAssigned: false
	});
	assert.deepEqual(fullWaitlistOffNew, {
		cap: 2,
		count: 2,
		isFull: true,
		canJoinWaitlist: false,
		isBlocked: true
	});

	const fullWaitlistOffAssigned = getShiftAvailability({
		approvedCount: 2,
		capacity: 2,
		waitlistEnabled: false,
		isUserAssigned: true
	});
	assert.equal(fullWaitlistOffAssigned.isFull, true);
	assert.equal(fullWaitlistOffAssigned.isBlocked, false);

	const fullWaitlistOn = getShiftAvailability({
		approvedCount: 2,
		capacity: 2,
		waitlistEnabled: true,
		isUserAssigned: false
	});
	assert.equal(fullWaitlistOn.isFull, true);
	assert.equal(fullWaitlistOn.canJoinWaitlist, true);
	assert.equal(fullWaitlistOn.isBlocked, false);
});

test('resolveRequestedShiftStatus calculates per-shift status independently', () => {
	// Open shift, no approval
	assert.equal(
		resolveRequestedShiftStatus({
			event: { require_signup_approval: false, waitlist_enabled: false },
			opportunity: { requires_approval: false },
			approvedCount: 1,
			capacity: 3
		}),
		'approved'
	);

	// Open shift, event-level approval required
	assert.equal(
		resolveRequestedShiftStatus({
			event: { require_signup_approval: true, waitlist_enabled: false },
			opportunity: { requires_approval: false },
			approvedCount: 1,
			capacity: 3
		}),
		'pending'
	);

	// Full shift, waitlist enabled (even with approval enabled -> waitlisted)
	assert.equal(
		resolveRequestedShiftStatus({
			event: { require_signup_approval: true, waitlist_enabled: true },
			opportunity: { requires_approval: true },
			approvedCount: 3,
			capacity: 3
		}),
		'waitlisted'
	);

	// Full shift, waitlist disabled -> null (blocked)
	assert.equal(
		resolveRequestedShiftStatus({
			event: { require_signup_approval: false, waitlist_enabled: false },
			opportunity: { requires_approval: false },
			approvedCount: 3,
			capacity: 3
		}),
		null
	);

	// Unlimited capacity (null or 0)
	assert.equal(
		resolveRequestedShiftStatus({
			event: { require_signup_approval: false, waitlist_enabled: false },
			opportunity: { requires_approval: false },
			approvedCount: 20,
			capacity: null
		}),
		'approved'
	);
});

test('formatShiftCapacityLabel shows Full or Join waitlist when at capacity for active shifts', () => {
	assert.equal(formatShiftCapacityLabel(1, 3, { waitlistEnabled: false }), '1/3 spots filled');
	assert.equal(formatShiftCapacityLabel(3, 3, { waitlistEnabled: false }), 'Full');
	assert.equal(formatShiftCapacityLabel(3, 3, { waitlistEnabled: true }), 'Join waitlist');
	assert.equal(
		formatShiftCapacityLabel(3, 3, { waitlistEnabled: false, isPast: true }),
		'3/3 spots filled'
	);
	assert.equal(formatShiftCapacityLabel(2, 0), '2 registered');
	assert.equal(formatShiftCapacityLabel(0, 0), 'Open capacity');
});

test('isOccupyingShiftStatus matches only approved, confirmed, and checked_in', () => {
	assert.equal(isOccupyingShiftStatus('approved'), true);
	assert.equal(isOccupyingShiftStatus('confirmed'), true);
	assert.equal(isOccupyingShiftStatus('checked_in'), true);
	assert.equal(isOccupyingShiftStatus('pending'), false);
	assert.equal(isOccupyingShiftStatus('waitlisted'), false);
	assert.equal(isOccupyingShiftStatus('cancelled'), false);
});

test('groupAddedShiftsByStatus and buildSignupConfirmationSummary handle single and mixed statuses accurately', () => {
	const s1 = { id: 'shift-1' };
	const s2 = { id: 'shift-2' };
	const s3 = { id: 'shift-3' };
	const opp = { id: 'opp-1', title: 'Course Marshal' };

	const grouped = groupAddedShiftsByStatus([
		{ shift: s1, opportunity: opp, status: 'waitlisted' },
		{ shift: s2, opportunity: opp, status: 'approved' },
		{ shift: s3, opportunity: opp, status: 'pending' }
	]);

	assert.deepEqual(
		grouped.map((g) => ({ status: g.status, ids: g.shifts.map((s) => s.id) })),
		[
			{ status: 'approved', ids: ['shift-2'] },
			{ status: 'pending', ids: ['shift-3'] },
			{ status: 'waitlisted', ids: ['shift-1'] }
		]
	);

	const pendingSummary = buildSignupConfirmationSummary([{ shift: s1, status: 'pending' }]);
	assert.match(pendingSummary.heading, /pending approval/i);
	assert.match(pendingSummary.body, /pending host approval/i);

	const waitlistSummary = buildSignupConfirmationSummary([{ shift: s1, status: 'waitlisted' }]);
	assert.match(waitlistSummary.heading, /waitlist/i);
	assert.match(waitlistSummary.body, /waitlist/i);

	const mixedSummary = buildSignupConfirmationSummary([
		{ shift: s1, status: 'approved' },
		{ shift: s2, status: 'pending' },
		{ shift: s3, status: 'waitlisted' }
	]);
	assert.match(mixedSummary.body, /1 shift confirmed/);
	assert.match(mixedSummary.body, /1 shift pending host approval/);
	assert.match(mixedSummary.body, /1 shift added to the waitlist/);
});
