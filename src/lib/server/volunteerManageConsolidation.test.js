import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	buildImmediateBroadcastHistoryPayload,
	buildVolunteerRosterCsv,
	computeTargetVolunteerCount,
	computeVolunteerCounts,
	countApprovedVolunteers,
	filterVolunteerAssignments,
	formatCsvValue,
	matchesAssignmentStatusFilter,
	planTargetedShiftMove,
	sanitizeCsvCellValue,
	volunteerMatchesTargetStatuses
} from '../volunteer/manage-utils.js';
import { parseCsvRows } from './groupAccountingRules.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('filterVolunteerAssignments filters multi-shift signups per assignment without hiding pending rows or leaking shifts', () => {
	const shiftMap = new Map([
		[
			'shift-morning',
			{
				id: 'shift-morning',
				groupId: 'opp-marshal',
				opportunityId: 'opp-marshal',
				opportunityTitle: 'Course Marshal',
				optionLabel: 'Sat, 8:00 AM – 10:00 AM'
			}
		],
		[
			'shift-afternoon',
			{
				id: 'shift-afternoon',
				groupId: 'opp-marshal',
				opportunityId: 'opp-marshal',
				opportunityTitle: 'Course Marshal',
				optionLabel: 'Sat, 12:00 PM – 2:00 PM'
			}
		],
		[
			'shift-checkin-tent',
			{
				id: 'shift-checkin-tent',
				groupId: 'opp-tent',
				opportunityId: 'opp-tent',
				opportunityTitle: 'Check-In Tent',
				optionLabel: 'Sat, 7:30 AM – 9:30 AM'
			}
		]
	]);

	const volunteers = [
		{
			id: 'vol-alex',
			name: 'Alex Rivera',
			email: 'alex@example.org',
			phone: '6025550101',
			// Rollup status is 'approved' because morning shift is approved,
			// while afternoon shift is still 'pending'
			status: 'approved',
			shiftIds: ['shift-morning', 'shift-afternoon'],
			assignments: [
				{ id: 'asgn-1', shiftId: 'shift-morning', status: 'approved' },
				{ id: 'asgn-2', shiftId: 'shift-afternoon', status: 'pending' }
			]
		},
		{
			id: 'vol-blair',
			name: 'Blair Chen',
			email: 'blair@example.org',
			phone: '6025550102',
			status: 'approved',
			shiftIds: ['shift-checkin-tent'],
			assignments: [{ id: 'asgn-3', shiftId: 'shift-checkin-tent', status: 'checked_in' }]
		}
	];

	// 1. Selecting 'Pending' surfaces Alex's pending afternoon shift and omits the approved morning shift
	const pendingOnly = filterVolunteerAssignments(volunteers, {
		selectedStatus: 'pending',
		selectedActivityId: 'all',
		selectedShiftId: 'all',
		searchTerm: '',
		shiftMap
	});
	assert.equal(pendingOnly.length, 1);
	assert.equal(pendingOnly[0].id, 'vol-alex');
	assert.equal(pendingOnly[0].hasMultipleShifts, true);
	assert.deepEqual(
		pendingOnly[0].assignments.map((a) => a.id),
		['asgn-2']
	);

	// 2. Selecting 'Approved' omits Alex's pending afternoon shift while keeping approved + checked-in shifts
	const approvedOnly = filterVolunteerAssignments(volunteers, {
		selectedStatus: 'approved',
		selectedActivityId: 'all',
		selectedShiftId: 'all',
		searchTerm: '',
		shiftMap
	});
	assert.equal(approvedOnly.length, 2);
	const alexApproved = approvedOnly.find((v) => v.id === 'vol-alex');
	assert.deepEqual(
		alexApproved.assignments.map((a) => a.id),
		['asgn-1']
	);

	// 3. Selecting a specific shift time shows only that shift's assignment for multi-shift volunteers
	const afternoonShiftOnly = filterVolunteerAssignments(volunteers, {
		selectedStatus: 'all',
		selectedActivityId: 'opp-marshal',
		selectedShiftId: 'shift-afternoon',
		searchTerm: '',
		shiftMap
	});
	assert.equal(afternoonShiftOnly.length, 1);
	assert.deepEqual(
		afternoonShiftOnly[0].assignments.map((a) => a.shiftId),
		['shift-afternoon']
	);
});

test('planTargetedShiftMove updates or deletes only the targeted assignment without deleting sibling shifts', () => {
	const assignments = [
		{ id: 'asgn-morning', shiftId: 'shift-1', status: 'approved' },
		{ id: 'asgn-afternoon', shiftId: 'shift-2', status: 'pending' }
	];

	// Reassigning the afternoon shift updates only asgn-afternoon
	const movePlan = planTargetedShiftMove(assignments, {
		assignmentId: 'asgn-afternoon',
		targetShiftId: 'shift-3',
		primaryShiftId: 'shift-1'
	});
	assert.equal(movePlan.action, 'update');
	assert.equal(movePlan.targetAssignment?.id, 'asgn-afternoon');
	assert.equal(movePlan.targetShiftId, 'shift-3');

	// Attempting to move afternoon shift onto shift-1 (already held by morning assignment) is rejected as duplicate
	const duplicatePlan = planTargetedShiftMove(assignments, {
		assignmentId: 'asgn-afternoon',
		targetShiftId: 'shift-1',
		primaryShiftId: 'shift-1'
	});
	assert.equal(duplicatePlan.action, 'duplicate');

	// Removing a single assignment targets only that assignment rather than wiping all assignments
	const deletePlan = planTargetedShiftMove(assignments, {
		assignmentId: 'asgn-afternoon',
		targetShiftId: null,
		primaryShiftId: 'shift-1'
	});
	assert.equal(deletePlan.action, 'delete');
	assert.equal(deletePlan.targetAssignment?.id, 'asgn-afternoon');
});

test('countApprovedVolunteers returns 0 when zero approved volunteers exist instead of volunteers.length', () => {
	const pendingOnlyVolunteers = [
		{
			id: 'v1',
			name: 'Pending One',
			status: 'pending',
			assignments: [{ id: 'a1', shiftId: 's1', status: 'pending' }]
		},
		{
			id: 'v2',
			name: 'Waitlisted Two',
			status: 'waitlisted',
			assignments: [{ id: 'a2', shiftId: 's1', status: 'waitlisted' }]
		}
	];
	assert.equal(countApprovedVolunteers(pendingOnlyVolunteers), 0);
	assert.equal(countApprovedVolunteers([]), 0);

	const mixedVolunteers = [
		...pendingOnlyVolunteers,
		{
			id: 'v3',
			name: 'Approved Three',
			status: 'approved',
			assignments: [
				{ id: 'a3', shiftId: 's1', status: 'approved' },
				{ id: 'a4', shiftId: 's2', status: 'checked_in' }
			]
		}
	];
	assert.equal(countApprovedVolunteers(mixedVolunteers), 1);
});

test('computeVolunteerCounts, volunteerMatchesTargetStatuses, and computeTargetVolunteerCount handle Checked In accurately', () => {
	const volunteers = [
		{
			id: 'v1',
			name: 'Checked In Volunteer',
			status: 'approved',
			attended: true,
			scheduledHours: 2,
			assignments: [{ id: 'a1', shiftId: 's1', status: 'checked_in' }]
		},
		{
			id: 'v2',
			name: 'Approved Not Checked In',
			status: 'approved',
			attended: false,
			scheduledHours: 3,
			assignments: [
				{ id: 'a2', shiftId: 's1', status: 'approved' },
				{ id: 'a3', shiftId: 's2', status: 'pending' }
			]
		},
		{
			id: 'v3',
			name: 'Declined Volunteer',
			status: 'declined',
			attended: false,
			scheduledHours: 0,
			assignments: [{ id: 'a4', shiftId: 's1', status: 'declined' }]
		}
	];

	const counts = computeVolunteerCounts(volunteers);
	assert.equal(counts.total, 3);
	assert.equal(counts.approved, 2);
	assert.equal(counts.checkedIn, 1);
	assert.equal(counts.pending, 1);
	assert.equal(counts.declined, 1);
	assert.equal(counts.hours, 5);

	// Targeting ONLY 'checked_in' matches only v1
	const checkedInRecipients = volunteers.filter((v) =>
		volunteerMatchesTargetStatuses(v, ['checked_in'])
	);
	assert.deepEqual(
		checkedInRecipients.map((v) => v.id),
		['v1']
	);

	// computeTargetVolunteerCount avoids double-counting checkedIn when both approved and checked_in are selected
	assert.equal(computeTargetVolunteerCount(counts, ['checked_in']), 1);
	assert.equal(computeTargetVolunteerCount(counts, ['approved']), 2);
	assert.equal(computeTargetVolunteerCount(counts, ['approved', 'checked_in']), 2);
	assert.equal(matchesAssignmentStatusFilter('checked_in', 'approved'), true);
});

test('buildImmediateBroadcastHistoryPayload uses valid custom volunteer_email_type and is_active false', () => {
	const payload = buildImmediateBroadcastHistoryPayload({
		eventId: 'evt-123',
		subject: 'Weather update',
		body: 'Bring rain jackets to the tent.',
		requireConfirmation: false,
		timestamp: '2026-11-28T20:00:00.000Z'
	});

	assert.deepEqual(payload, {
		event_id: 'evt-123',
		email_type: 'custom',
		subject: 'Weather update',
		body: 'Bring rain jackets to the tent.',
		send_offset_minutes: 0,
		is_active: false,
		require_confirmation: false,
		survey_url: '',
		last_sent_at: '2026-11-28T20:00:00.000Z'
	});

	// Verify Postgres volunteer_email_type enum in migration includes payload.email_type
	const migrationSql = fs.readFileSync(
		path.join(repoRoot, 'supabase/migrations/20250916055706_20240508_add_volunteer_tables.sql'),
		'utf8'
	);
	assert.match(
		migrationSql,
		/CREATE TYPE volunteer_email_type AS ENUM \('reminder', 'thank_you', 'follow_up', 'custom'\)/
	);

	// Verify cron skips templates where is_active === false
	const cronSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/api/cron/volunteer-emails/+server.js'),
		'utf8'
	);
	assert.match(cronSource, /if \(template\.is_active === false\) continue;/);
});

test('volunteer management templates enforce 3 labeled tabs, retired AnalyticsOverview, inline emails, and single SmsInlineSection', () => {
	assert.equal(
		fs.existsSync(
			path.join(repoRoot, 'src/lib/components/volunteer/manage/AnalyticsOverview.svelte')
		),
		false,
		'AnalyticsOverview.svelte should be retired'
	);

	const managePageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/volunteer/[slug]/manage/+page.svelte'),
		'utf8'
	);
	assert.doesNotMatch(managePageSource, /AnalyticsOverview/);
	assert.doesNotMatch(managePageSource, /emailQueue/);
	assert.doesNotMatch(managePageSource, /You have unsent volunteer emails in your queue/);
	assert.doesNotMatch(managePageSource, /email_type:\s*'immediate'/);
	assert.doesNotMatch(
		managePageSource,
		/<span class="hidden sm:inline">\{section\.label\}<\/span>/
	);
	assert.match(managePageSource, /\{ id: 'volunteers', label: 'Volunteers'/);
	assert.match(managePageSource, /\{ id: 'communications', label: 'Communications'/);
	assert.match(managePageSource, /\{ id: 'hosts', label: 'Hosts'/);

	const smsMounts = managePageSource.match(/<SmsInlineSection\b/g) ?? [];
	assert.equal(smsMounts.length, 1, 'manage/+page.svelte must mount SmsInlineSection once');

	const signupSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/volunteer/manage/SignupManagement.svelte'),
		'utf8'
	);
	assert.doesNotMatch(signupSource, /queueDialog/);
	assert.doesNotMatch(signupSource, /Queued Emails/);
	assert.doesNotMatch(signupSource, /function formatCsvValue/);
	assert.match(signupSource, /printable-roster-table/);
	assert.match(signupSource, /approved_volunteers\.csv/);
	assert.match(signupSource, /buildVolunteerRosterCsv\(/);
	assert.match(signupSource, /onMoveShift\(/);
	assert.match(signupSource, /onPresent\(/);

	const rosterSource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/volunteer/manage/ApprovedRoster.svelte'),
		'utf8'
	);
	assert.doesNotMatch(rosterSource, /totalApprovedVolunteersCount\s*\|\|\s*volunteers\.length/);
	assert.doesNotMatch(rosterSource, /function formatCsvValue/);
	assert.match(rosterSource, /buildVolunteerRosterCsv\(/);
	assert.match(rosterSource, /\{totalApprovedVolunteersCount\}/);
});

test('formatCsvValue and buildVolunteerRosterCsv neutralize formula-leading values including after whitespace and control characters', () => {
	// Empty / nullish values remain empty quoted cells
	assert.equal(sanitizeCsvCellValue(null), '');
	assert.equal(sanitizeCsvCellValue(undefined), '');
	assert.equal(formatCsvValue(null), '""');
	assert.equal(formatCsvValue(undefined), '""');
	assert.equal(formatCsvValue(''), '""');

	// Safe values keep their exact text while quoting commas, newlines, and embedded quotes
	assert.equal(formatCsvValue('Alex Rivera'), '"Alex Rivera"');
	assert.equal(formatCsvValue('alex+volunteer@example.org'), '"alex+volunteer@example.org"');
	assert.equal(formatCsvValue('602-555-0101'), '"602-555-0101"');
	assert.equal(formatCsvValue('Alex "AJ" Rivera'), '"Alex ""AJ"" Rivera"');
	assert.equal(formatCsvValue('Tent A, Gate 2\nEarly'), '"Tent A, Gate 2\nEarly"');

	// Direct formula-leading characters (=, +, -, @) get a literal single-quote prefix
	assert.equal(formatCsvValue('=1+1'), '"\'=1+1"');
	assert.equal(
		formatCsvValue('=HYPERLINK("https://evil.example","Click")'),
		'"\'=HYPERLINK(""https://evil.example"",""Click"")"'
	);
	assert.equal(formatCsvValue("+cmd|' /C calc'!A0"), "\"'+cmd|' /C calc'!A0\"");
	assert.equal(formatCsvValue('+1-602-555-0199'), '"\'+1-602-555-0199"');
	assert.equal(formatCsvValue("-2+3+cmd|' /C calc'!A0"), "\"'-2+3+cmd|' /C calc'!A0\"");
	assert.equal(formatCsvValue('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');

	// Leading whitespace and ASCII/Unicode control/format characters cannot bypass the sanitizer
	assert.equal(formatCsvValue('   =1+1'), '"\'   =1+1"');
	assert.equal(formatCsvValue('\t+SUM(A1:A2)'), '"\'\t+SUM(A1:A2)"');
	assert.equal(formatCsvValue('\r\n-1+1'), '"\'\r\n-1+1"');
	assert.equal(formatCsvValue('\u00a0@SUM(A1:A2)'), '"\'\u00a0@SUM(A1:A2)"');
	assert.equal(
		formatCsvValue('\u0000=IMPORTXML("https://evil.example","//a")'),
		'"\'\u0000=IMPORTXML(""https://evil.example"",""//a"")"'
	);
	assert.equal(formatCsvValue('\u001f+1+1'), '"\'\u001f+1+1"');
	assert.equal(formatCsvValue('\u007f-1+1'), '"\'\u007f-1+1"');
	assert.equal(formatCsvValue('\u200b=1+1'), '"\'\u200b=1+1"');

	// End-to-end roster CSV export round-trips cleanly with every formula-crafted field neutralized
	const csv = buildVolunteerRosterCsv([
		{
			shift: {
				opportunityTitle: 'Course "North" Marshal',
				optionLabel: 'Sat, 8:00 AM – 10:00 AM'
			},
			volunteers: [
				{
					name: "=CMD|' /C calc'!A0",
					email: '  @SUM(1,2)',
					phone: '+1-602-555-0199',
					emergencyContactName: '\t-2+3',
					emergencyContactPhone: '\u0000=1+1',
					status: 'approved'
				},
				{
					name: 'Alex Rivera',
					email: 'alex+1@example.org',
					phone: '602-555-0101',
					emergencyContactName: 'Sam "Coach" Rivera',
					emergencyContactPhone: '602-555-0102',
					status: 'checked_in'
				}
			]
		}
	]);

	const parsed = parseCsvRows(csv);
	assert.equal(parsed.length, 3);
	assert.deepEqual(parsed[0], [
		'Volunteer Name',
		'Email',
		'Phone',
		'Emergency Contact Name',
		'Emergency Contact Phone',
		'Shift',
		'Shift Time',
		'Status'
	]);
	assert.deepEqual(parsed[1], [
		"'=CMD|' /C calc'!A0",
		"'  @SUM(1,2)",
		"'+1-602-555-0199",
		"'\t-2+3",
		"'\u0000=1+1",
		'Course "North" Marshal',
		'Sat, 8:00 AM – 10:00 AM',
		'approved'
	]);
	assert.deepEqual(parsed[2], [
		'Alex Rivera',
		'alex+1@example.org',
		'602-555-0101',
		'Sam "Coach" Rivera',
		'602-555-0102',
		'Course "North" Marshal',
		'Sat, 8:00 AM – 10:00 AM',
		'checked_in'
	]);
});
