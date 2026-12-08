import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {any} */
globalThis.__volunteerManageApiHarness = {
	requestSupabase: null,
	serviceSupabase: null,
	sessionUser: { id: '00000000-0000-4000-8000-000000000999' },
	sesSend: async () => ({ MessageId: 'ses-default-msg' })
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		const normalizedSpecifier = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
		if (specifier === '$app/env') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const browser = false; export const dev = false;'
			};
		}
		if (specifier === '$app/env/private' || specifier === '$app/env/public') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const TURNSTILE_ENABLED = "false"; export const AWS_SES_REGION = "us-west-2"; export const AWS_SES_ACCESS_KEY_ID = "ses-unit-key"; export const AWS_SES_SECRET_ACCESS_KEY = "ses-unit-secret"; export const AWS_SES_FROM_ADDRESS = "noreply@3fp.org"; export const CRON_SECRET = "test-cron-secret"; export const SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";'
			};
		}
		if (normalizedSpecifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const createRequestSupabaseClient = () => globalThis.__volunteerManageApiHarness.requestSupabase; export const createServiceSupabaseClient = () => globalThis.__volunteerManageApiHarness.serviceSupabase;'
			};
		}
		if (normalizedSpecifier === '#lib/server/session') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const resolveVerifiedSession = async () => ({ accessToken: "verified-token", user: globalThis.__volunteerManageApiHarness.sessionUser, tokenPayload: { exp: Math.floor(Date.now() / 1000) + 3600 }, verified: Boolean(globalThis.__volunteerManageApiHarness.sessionUser) });'
			};
		}
		if (specifier === '@aws-sdk/client-sesv2') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export class SendEmailCommand { constructor(input) { this.input = input; } } export class SESv2Client { constructor(config) { this.config = config; } async send(command) { return globalThis.__volunteerManageApiHarness.sesSend(command); } }'
			};
		}
		if (
			!context.parentURL?.includes('/node_modules/') &&
			specifier.startsWith('#lib/') &&
			!path.extname(specifier)
		) {
			const baseTarget = path.join(repoRoot, 'src/lib', specifier.slice(5));
			const resolvedPath = fs.existsSync(`${baseTarget}.js`)
				? `${baseTarget}.js`
				: fs.existsSync(`${baseTarget}.ts`)
					? `${baseTarget}.ts`
					: `${baseTarget}.js`;
			return nextResolve(pathToFileURL(resolvedPath).href, context);
		}
		return nextResolve(specifier, context);
	}
});

const volunteerManageUtilsModule = await import('../volunteer/manage-utils.js');
const {
	applyEmailInputToAddVolunteerForm,
	applyProfileToAddVolunteerForm,
	clearScheduledBroadcastDeliveryLedger,
	computeVolunteerCounts,
	countApprovedVolunteers,
	createAddVolunteerContactSources,
	createStatusEmailCoordinator,
	deliverVolunteerBroadcastEmail,
	filterVolunteerAssignments,
	findCurrentAssignmentSnapshot,
	hasManualProfileFieldConflicts,
	isRosterAssignmentStatus,
	matchesAssignmentStatusFilter,
	normalizeAssignmentStatus,
	parseAssignmentRevision,
	planTargetedShiftMove,
	updateAddVolunteerContactField,
	volunteerMatchesTargetStatuses
} = volunteerManageUtilsModule;
const { createVolunteerEmailComposer } = await import('../volunteer/communications-ai.js');
const {
	claimVolunteerEmailDelivery,
	finalizeAcceptedVolunteerEmailDelivery,
	recordFailedVolunteerEmailDelivery
} = await import('./volunteerEmailDeliveries.js');
const { sendEmail: sendClientEmail } = await import('../services/email.ts');
const { POST: postEmailApi } = await import('../../routes/api/v1/email/+server.ts');
const { POST: postVolunteerEmailsCron } =
	await import('../../routes/api/cron/volunteer-emails/+server.js');
const { buildVolunteerQuestionCsvColumns, buildVolunteerRosterCsv } =
	await import('../volunteer/responses.js');
const { parseCsvRows } = await import('./groupAccountingRules.js');
const {
	DELETE: deleteTableApi,
	GET: getTableApi,
	PUT: putTableApi
} = await import('../../routes/api/v1/[...table]/+server.js');
const { deleteVolunteerSignupShift, updateVolunteerSignupShift } =
	await import('../services/volunteers.js');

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

test('computeVolunteerCounts and volunteerMatchesTargetStatuses handle Checked In accurately', () => {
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

	assert.equal(matchesAssignmentStatusFilter('checked_in', 'approved'), true);
});

test('deliverVolunteerBroadcastEmail records immediate broadcast history with valid custom volunteer_email_type and is_active false', async () => {
	/** @type {any} */
	let payload = null;

	await deliverVolunteerBroadcastEmail({
		event: { id: 'evt-123', title: 'Sunset Ride' },
		subject: 'Weather update',
		body: 'Bring rain jackets to the tent.',
		requireConfirmation: false,
		targetStatuses: ['approved'],
		volunteers: [
			{
				id: 'v-1',
				name: 'Alex Rivera',
				email: 'alex@example.org',
				status: 'approved',
				assignments: [{ id: 'asgn-1', shiftId: 'shift-1', status: 'approved' }]
			}
		],
		createMergeContextFn: () => ({}),
		renderSubjectFn: (subjectText) => subjectText,
		renderEmailBodyFn: (bodyText) => ({ html: `<p>${bodyText}</p>`, text: bodyText }),
		sendEmailFn: async () => ({ ok: true }),
		createVolunteerEventEmailFn: async (recordPayload) => {
			payload = recordPayload;
			return { data: { id: 'hist-1', ...recordPayload } };
		},
		nowFn: () => '2026-11-28T20:00:00.000Z'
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

	const eventSummarySource = fs.readFileSync(
		path.join(repoRoot, 'src/lib/components/volunteer/manage/EventSummary.svelte'),
		'utf8'
	);
	assert.match(eventSummarySource, /\{counts\.hours \?\? 0\}/);
	assert.match(eventSummarySource, /Scheduled Hrs/);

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
	assert.match(signupSource, /new SvelteMap<string, ShiftGroupBlock>\(\)/);
	assert.match(signupSource, /function compareShifts\(/);

	assert.equal(
		fs.existsSync(path.join(repoRoot, 'src/lib/components/volunteer/manage/ApprovedRoster.svelte')),
		false,
		'ApprovedRoster.svelte should be retired'
	);
});

test('buildVolunteerRosterCsv and buildVolunteerQuestionCsvColumns preserve consolidated roster CSV export and neutralize formula-leading values through public entry points', () => {
	for (const removedReExport of [
		'buildVolunteerRosterCsv',
		'formatCsvCell',
		'formatCsvValue',
		'sanitizeCsvCellValue'
	]) {
		assert.equal(
			Object.hasOwn(volunteerManageUtilsModule, removedReExport),
			false,
			`manage-utils.js should not re-export ${removedReExport}`
		);
	}

	/**
	 * Extracts the raw quoted first cell (`Volunteer Name`) emitted by `buildVolunteerRosterCsv`.
	 *
	 * @param {unknown} value
	 */
	const rosterFirstCsvCell = (value) => {
		const singleRowCsv = buildVolunteerRosterCsv([{ volunteers: [{ name: value }] }]);
		const dataRow = singleRowCsv.slice(singleRowCsv.indexOf('\n') + 1, -1);
		const trailingEmptyCols = ',"","","","","","",""';
		assert.equal(dataRow.endsWith(trailingEmptyCols), true);
		return dataRow.slice(0, -trailingEmptyCols.length);
	};

	// Empty / nullish values remain empty quoted cells
	assert.equal(rosterFirstCsvCell(null), '""');
	assert.equal(rosterFirstCsvCell(undefined), '""');
	assert.equal(rosterFirstCsvCell(''), '""');

	// Safe values keep their exact text while quoting commas, newlines, and embedded quotes
	assert.equal(rosterFirstCsvCell('Alex Rivera'), '"Alex Rivera"');
	assert.equal(rosterFirstCsvCell('alex+volunteer@example.org'), '"alex+volunteer@example.org"');
	assert.equal(rosterFirstCsvCell('602-555-0101'), '"602-555-0101"');
	assert.equal(rosterFirstCsvCell('Alex "AJ" Rivera'), '"Alex ""AJ"" Rivera"');
	assert.equal(rosterFirstCsvCell('Tent A, Gate 2\nEarly'), '"Tent A, Gate 2\nEarly"');

	// Direct formula-leading characters (=, +, -, @) get a literal single-quote prefix
	assert.equal(rosterFirstCsvCell('=1+1'), '"\'=1+1"');
	assert.equal(
		rosterFirstCsvCell('=HYPERLINK("https://evil.example","Click")'),
		'"\'=HYPERLINK(""https://evil.example"",""Click"")"'
	);
	assert.equal(rosterFirstCsvCell("+cmd|' /C calc'!A0"), "\"'+cmd|' /C calc'!A0\"");
	assert.equal(rosterFirstCsvCell('+1-602-555-0199'), '"\'+1-602-555-0199"');
	assert.equal(rosterFirstCsvCell("-2+3+cmd|' /C calc'!A0"), "\"'-2+3+cmd|' /C calc'!A0\"");
	assert.equal(rosterFirstCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');

	// Leading whitespace and ASCII/Unicode control/format characters cannot bypass neutralization
	assert.equal(rosterFirstCsvCell('   =1+1'), '"\'   =1+1"');
	assert.equal(rosterFirstCsvCell('\t+SUM(A1:A2)'), '"\'\t+SUM(A1:A2)"');
	assert.equal(rosterFirstCsvCell('\r\n-1+1'), '"\'\r\n-1+1"');
	assert.equal(rosterFirstCsvCell('\u00a0@SUM(A1:A2)'), '"\'\u00a0@SUM(A1:A2)"');
	assert.equal(
		rosterFirstCsvCell('\u0000=IMPORTXML("https://evil.example","//a")'),
		'"\'\u0000=IMPORTXML(""https://evil.example"",""//a"")"'
	);
	assert.equal(rosterFirstCsvCell('\u001f+1+1'), '"\'\u001f+1+1"');
	assert.equal(rosterFirstCsvCell('\u007f-1+1'), '"\'\u007f-1+1"');
	assert.equal(rosterFirstCsvCell('\u200b=1+1'), '"\'\u200b=1+1"');

	// Consolidated Volunteers workspace roster grouping (isRosterAssignmentStatus + startsAt sort + custom questions)
	const shiftMap = new Map([
		[
			'shift-late',
			{
				id: 'shift-late',
				opportunityTitle: 'Finish Line Crew',
				windowLabel: '12:00 PM – 2:00 PM',
				startsAt: '2026-11-15T19:00:00Z'
			}
		],
		[
			'shift-early',
			{
				id: 'shift-early',
				opportunityTitle: 'Course "North" Marshal',
				optionLabel: 'Sat, 8:00 AM – 10:00 AM',
				startsAt: '2026-11-15T15:00:00Z'
			}
		]
	]);

	const customQuestions = [
		{ id: 'q-shirt', label: 'T-Shirt Size', field_type: 'select', position: 2 },
		{ id: 'q-cert', label: '=Certs & Radio', field_type: 'multiselect', position: 1 }
	];
	assert.deepEqual(buildVolunteerQuestionCsvColumns(customQuestions).headers, [
		'"\'=Certs & Radio"',
		'"T-Shirt Size"'
	]);

	const consolidatedVolunteers = [
		{
			id: 'vol-multi',
			name: "=CMD|' /C calc'!A0",
			email: '  @SUM(1,2)',
			phone: '+1-602-555-0199',
			emergencyContactName: '\t-2+3',
			emergencyContactPhone: '\u0000=1+1',
			responses: [
				{ signup_id: 's1', question_id: 'q-cert', response: ['\u200b+First Aid', 'Ham Radio'] },
				{ signup_id: 's1', question_id: 'q-shirt', response: 'Large' },
				{ signup_id: 's2', question_id: 'q-shirt', response: 'Large' }
			],
			assignments: [
				{ id: 'asgn-late-confirmed', shiftId: 'shift-late', status: 'confirmed' },
				{ id: 'asgn-early-approved', shiftId: 'shift-early', status: 'approved' },
				{ id: 'asgn-pending-excluded', shiftId: 'shift-late', status: 'pending' },
				{ id: 'asgn-waitlisted-excluded', shiftId: 'shift-early', status: 'waitlisted' }
			]
		},
		{
			id: 'vol-checkedin',
			name: 'Alex Rivera',
			email: 'alex+1@example.org',
			phone: '602-555-0101',
			emergencyContactName: 'Sam "Coach" Rivera',
			emergencyContactPhone: '602-555-0102',
			responses: [{ signup_id: 's3', question_id: 'q-shirt', response: 'Medium' }],
			assignments: [
				{ id: 'asgn-early-checkedin', shiftId: 'shift-early', status: 'checked_in' },
				{ id: 'asgn-late-noshow', shiftId: 'shift-late', status: 'no_show' },
				{ id: 'asgn-declined-excluded', shiftId: 'shift-early', status: 'declined' }
			]
		},
		{
			id: 'vol-cancelled',
			name: 'Taylor Cancelled',
			email: 'taylor@example.org',
			assignments: [{ id: 'asgn-cancelled', shiftId: 'shift-early', status: 'cancelled' }]
		}
	];

	/** @type {Map<string, { shift: any, volunteers: any[] }>} */
	const rosterGroupMap = new Map();
	for (const volunteer of consolidatedVolunteers) {
		for (const assignment of volunteer.assignments ?? []) {
			if (!isRosterAssignmentStatus(assignment.status)) continue;
			const shiftId = String(assignment.shiftId);
			if (!rosterGroupMap.has(shiftId)) {
				rosterGroupMap.set(shiftId, {
					shift: shiftMap.get(shiftId) ?? {
						id: shiftId,
						opportunityTitle: 'Volunteer Shift',
						optionLabel: ''
					},
					volunteers: []
				});
			}
			rosterGroupMap.get(shiftId)?.volunteers.push({
				assignmentId: assignment.id,
				name: volunteer.name ?? '',
				email: volunteer.email ?? '',
				phone: volunteer.phone ?? '',
				emergencyContactName: volunteer.emergencyContactName ?? '',
				emergencyContactPhone: volunteer.emergencyContactPhone ?? '',
				status: assignment.status,
				responses: volunteer.responses
			});
		}
	}
	const allRosterGroups = Array.from(rosterGroupMap.values()).sort((a, b) => {
		const timeA = a.shift?.startsAt ? new Date(a.shift.startsAt).getTime() : 0;
		const timeB = b.shift?.startsAt ? new Date(b.shift.startsAt).getTime() : 0;
		return timeA - timeB;
	});

	const csv = buildVolunteerRosterCsv(allRosterGroups, customQuestions);
	const parsed = parseCsvRows(csv);
	assert.equal(parsed.length, 5);
	assert.deepEqual(parsed[0], [
		'Volunteer Name',
		'Email',
		'Phone',
		'Emergency Contact Name',
		'Emergency Contact Phone',
		'Shift',
		'Shift Time',
		'Status',
		"'=Certs & Radio",
		'T-Shirt Size'
	]);
	// Chronologically earlier shift ('shift-early') appears first with approved + checked_in rows
	assert.deepEqual(parsed[1], [
		"'=CMD|' /C calc'!A0",
		"'  @SUM(1,2)",
		"'+1-602-555-0199",
		"'\t-2+3",
		"'\u0000=1+1",
		'Course "North" Marshal',
		'Sat, 8:00 AM – 10:00 AM',
		'approved',
		"'\u200b+First Aid, Ham Radio",
		'Large'
	]);
	assert.deepEqual(parsed[2], [
		'Alex Rivera',
		'alex+1@example.org',
		'602-555-0101',
		'Sam "Coach" Rivera',
		'602-555-0102',
		'Course "North" Marshal',
		'Sat, 8:00 AM – 10:00 AM',
		'checked_in',
		'',
		'Medium'
	]);
	// Chronologically later shift ('shift-late') uses windowLabel fallback and includes confirmed + no_show rows
	assert.deepEqual(parsed[3], [
		"'=CMD|' /C calc'!A0",
		"'  @SUM(1,2)",
		"'+1-602-555-0199",
		"'\t-2+3",
		"'\u0000=1+1",
		'Finish Line Crew',
		'12:00 PM – 2:00 PM',
		'confirmed',
		"'\u200b+First Aid, Ham Radio",
		'Large'
	]);
	assert.deepEqual(parsed[4], [
		'Alex Rivera',
		'alex+1@example.org',
		'602-555-0101',
		'Sam "Coach" Rivera',
		'602-555-0102',
		'Finish Line Crew',
		'12:00 PM – 2:00 PM',
		'no_show',
		'',
		'Medium'
	]);
});

/**
 * @returns {{
 *   promise: Promise<any>,
 *   resolve: (value?: any) => void,
 *   reject: (reason?: unknown) => void
 * }}
 */
function createDeferred() {
	/** @type {(value?: any) => void} */
	let resolve = () => {};
	/** @type {(reason?: unknown) => void} */
	let reject = () => {};
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test('createStatusEmailCoordinator prevents older failed status emails from creating or sending stale retry entries while preserving current-revision retries', async () => {
	const emailStatusTriggers = new Set([
		'approved',
		'waitlisted',
		'declined',
		'cancelled',
		'confirmed'
	]);

	/** @type {any[]} */
	let volunteers = [
		{
			id: 'vol-elena',
			name: 'Elena Vance',
			email: 'elena@example.org',
			assignments: [{ id: 'asgn-elena', shiftId: 'shift-1', status: 'pending' }]
		}
	];
	/** @type {any[]} */
	let failures = [];
	/** @type {any[]} */
	const inFlightCalls = [];
	/** @type {any[]} */
	const deliveredPayloads = [];
	/** @type {any[]} */
	const surfacedFailures = [];
	/** @type {any[]} */
	const retriedSuccesses = [];
	let failureIdCounter = 0;

	/** @type {'deferred' | 'resolve' | 'reject'} */
	let sendMode = 'deferred';

	const coordinator = createStatusEmailCoordinator({
		getVolunteers: () => volunteers,
		getFailures: () => failures,
		setFailures: (next) => {
			failures = next;
		},
		emailStatusTriggers,
		createFailureId: () => `failure-${++failureIdCounter}`,
		sendEmail: (payload) => {
			if (sendMode === 'resolve') {
				deliveredPayloads.push(payload);
				return Promise.resolve({ ok: true });
			}
			if (sendMode === 'reject') {
				return Promise.reject(new Error(`SES failure for ${payload.subject}`));
			}
			const deferred = createDeferred();
			inFlightCalls.push({ payload, deferred });
			return deferred.promise.then((res) => {
				deliveredPayloads.push(payload);
				return res;
			});
		},
		onSendFailure: (entry) => {
			surfacedFailures.push(entry);
		},
		onRetrySuccess: (entry) => {
			retriedSuccesses.push(entry);
		}
	});

	/**
	 * Simulates committing a new assignment status in `manage/+page.svelte`.
	 *
	 * @param {string} nextStatus
	 * @param {string} [nextShiftId]
	 */
	function commitAssignmentUpdate(nextStatus, nextShiftId = 'shift-1') {
		volunteers = volunteers.map((v) => ({
			...v,
			assignments: v.assignments.map((/** @type {any} */ a) =>
				a.id === 'asgn-elena' ? { ...a, status: nextStatus, shiftId: nextShiftId } : a
			)
		}));
		return coordinator.advanceRevision('asgn-elena');
	}

	// 1. Start an 'approved' status email (revision 1), leaving its sendEmail request pending
	const rev1 = commitAssignmentUpdate('approved');
	assert.equal(rev1, 1);
	const staleApprovedPromise = coordinator.sendStatusEmail({
		assignmentId: 'asgn-elena',
		shiftId: 'shift-1',
		status: 'approved',
		volunteerName: 'Elena Vance',
		volunteerEmail: 'elena@example.org',
		shiftLabel: 'Sat, 8:00 AM – 10:00 AM',
		emailPayload: { to: 'elena@example.org', subject: 'Approved shift notification' },
		revision: rev1
	});
	assert.equal(inFlightCalls.length, 1);

	// 2. Newer status update ('waitlisted', revision 2) arrives and its email succeeds BEFORE rev 1 settles
	const rev2 = commitAssignmentUpdate('waitlisted');
	assert.equal(rev2, 2);
	const waitlistedPromise = coordinator.sendStatusEmail({
		assignmentId: 'asgn-elena',
		shiftId: 'shift-1',
		status: 'waitlisted',
		volunteerName: 'Elena Vance',
		volunteerEmail: 'elena@example.org',
		shiftLabel: 'Sat, 8:00 AM – 10:00 AM',
		emailPayload: { to: 'elena@example.org', subject: 'Waitlisted shift notification' },
		revision: rev2
	});
	assert.equal(inFlightCalls.length, 2);
	inFlightCalls[1].deferred.resolve({ ok: true });
	const waitlistedOutcome = await waitlistedPromise;
	assert.equal(waitlistedOutcome.status, 'sent');
	assert.deepEqual(
		deliveredPayloads.map((p) => p.subject),
		['Waitlisted shift notification']
	);

	// 3. Now the older 'approved' email (revision 1) FAILS after the newer status update
	inFlightCalls[0].deferred.reject(new Error('SES timeout on older approved email'));
	const staleApprovedOutcome = await staleApprovedPromise;
	assert.equal(staleApprovedOutcome.status, 'stale');
	assert.equal(failures.length, 0, 'Older failed email must not surface a stale retry entry');
	assert.equal(surfacedFailures.length, 0, 'Older failed email must not emit failure toast');

	// 4. Overlap where an older send fails AFTER a newer send ALSO failed:
	//    Start 'approved' (revision 3, delayed), then move to 'declined' (revision 4, fails first),
	//    then fail revision 3 -> only 'declined' (revision 4) remains and retries cleanly.
	const rev3 = commitAssignmentUpdate('approved');
	const olderRev3Promise = coordinator.sendStatusEmail({
		assignmentId: 'asgn-elena',
		shiftId: 'shift-1',
		status: 'approved',
		volunteerName: 'Elena Vance',
		volunteerEmail: 'elena@example.org',
		shiftLabel: 'Sat, 8:00 AM – 10:00 AM',
		emailPayload: { to: 'elena@example.org', subject: 'Stale rev3 approved notification' },
		revision: rev3
	});
	const rev3Call = inFlightCalls[2];

	sendMode = 'reject';
	const rev4 = commitAssignmentUpdate('declined');
	const currentRev4Outcome = await coordinator.sendStatusEmail({
		assignmentId: 'asgn-elena',
		shiftId: 'shift-1',
		status: 'declined',
		volunteerName: 'Elena Vance',
		volunteerEmail: 'elena@example.org',
		shiftLabel: 'Sat, 8:00 AM – 10:00 AM',
		emailPayload: { to: 'elena@example.org', subject: 'Current rev4 declined notification' },
		revision: rev4
	});
	assert.equal(currentRev4Outcome.status, 'failed');
	assert.equal(failures.length, 1);
	assert.equal(failures[0].status, 'declined');
	assert.equal(failures[0].revision, rev4);

	// Reject the older rev3 request AFTER rev4's retry entry is already visible
	rev3Call.deferred.reject(new Error('Late rev3 failure'));
	const rev3Outcome = await olderRev3Promise;
	assert.equal(rev3Outcome.status, 'stale');
	assert.equal(failures.length, 1, 'Current revision failure must remain intact');
	assert.equal(failures[0].status, 'declined');
	assert.equal(failures[0].emailPayload.subject, 'Current rev4 declined notification');

	// 5. Retry for the current revision ('declined', rev4) succeeds and sends ONLY the current payload
	sendMode = 'resolve';
	const retryOutcome = await coordinator.retryStatusEmail(failures[0].id);
	assert.equal(retryOutcome.status, 'sent');
	assert.equal(failures.length, 0);
	assert.equal(retriedSuccesses.length, 1);
	assert.equal(retriedSuccesses[0].status, 'declined');
	assert.deepEqual(
		deliveredPayloads.map((p) => p.subject),
		['Waitlisted shift notification', 'Current rev4 declined notification']
	);
});

test('retryStatusEmail validates current assignment status, shift, and ABA revision before retrying and discards stale failures', async () => {
	const emailStatusTriggers = new Set(['approved', 'waitlisted', 'declined']);

	/** @type {any[]} */
	let volunteers = [
		{
			id: 'vol-carlos',
			name: 'Carlos Rivera',
			email: 'carlos@example.org',
			assignments: [{ id: 'asgn-carlos', shiftId: 'shift-morning', status: 'pending' }]
		}
	];
	/** @type {any[]} */
	let failures = [];
	/** @type {any[]} */
	const sentPayloads = [];

	/** @type {'resolve' | 'reject'} */
	let mode = 'reject';

	const coordinator = createStatusEmailCoordinator({
		getVolunteers: () => volunteers,
		getFailures: () => failures,
		setFailures: (next) => {
			failures = next;
		},
		emailStatusTriggers,
		sendEmail: async (payload) => {
			if (mode === 'reject') {
				throw new Error('Delivery failed');
			}
			sentPayloads.push(payload);
			return { ok: true };
		}
	});

	// Create a valid failure at revision 1 ('approved', 'shift-morning')
	volunteers[0].assignments[0].status = 'approved';
	const rev1 = coordinator.advanceRevision('asgn-carlos');
	await coordinator.sendStatusEmail({
		assignmentId: 'asgn-carlos',
		shiftId: 'shift-morning',
		status: 'approved',
		volunteerName: 'Carlos Rivera',
		volunteerEmail: 'carlos@example.org',
		emailPayload: { to: 'carlos@example.org', subject: 'Approved Morning' },
		revision: rev1
	});
	assert.equal(failures.length, 1);
	const staleFailureId = failures[0].id;

	// Even if underlying assignment state changes directly without advanceRevision (e.g. checked_in or moved shift),
	// retryStatusEmail rechecks live assignment status & shift immediately before sending and discards stale entry.
	volunteers = [
		{
			...volunteers[0],
			assignments: [{ id: 'asgn-carlos', shiftId: 'shift-morning', status: 'no_show' }]
		}
	];
	mode = 'resolve';
	const staleRetryResult = await coordinator.retryStatusEmail(staleFailureId);
	assert.equal(staleRetryResult.status, 'discarded');
	assert.equal(failures.length, 0, 'Stale failure must be discarded immediately before retrying');
	assert.equal(sentPayloads.length, 0, 'Stale payload must never be sent on retry');

	// Verify ABA guard: approved (rev 2, slow) -> waitlisted (rev 3) -> approved (rev 4, muted)
	// cannot be satisfied by rev 2's snapshot even though live status returned to 'approved'.
	volunteers[0].assignments[0].status = 'approved';
	const rev2 = coordinator.advanceRevision('asgn-carlos');
	volunteers[0].assignments[0].status = 'waitlisted';
	coordinator.advanceRevision('asgn-carlos');
	volunteers[0].assignments[0].status = 'approved';
	const rev4 = coordinator.advanceRevision('asgn-carlos');

	assert.equal(coordinator.getRevision('asgn-carlos'), rev4);
	assert.equal(
		coordinator.isCurrent({
			assignmentId: 'asgn-carlos',
			revision: rev2,
			status: 'approved',
			shiftId: 'shift-morning'
		}),
		false
	);
	assert.equal(
		coordinator.isCurrent({
			assignmentId: 'asgn-carlos',
			revision: rev4,
			status: 'approved',
			shiftId: 'shift-morning'
		}),
		true
	);
	assert.equal(findCurrentAssignmentSnapshot(volunteers, 'asgn-carlos')?.status, 'approved');
});

/**
 * Creates a stateful in-memory Supabase table mock for `volunteer_signup_shifts`
 * with optional per-update DB execution gates so tests can reverse DB write and response order.
 *
 * @param {Record<string, any>[]} initialRows
 * @param {{
 *   beforeUpdate?: (ctx: { patch: Record<string, any>, filters: Array<{ op: string, col: string, val: any }> }) => Promise<void> | void,
 *   beforeDelete?: (ctx: { filters: Array<{ op: string, col: string, val: any }> }) => Promise<void> | void
 * }} [hooks]
 */
function createStatefulSignupShiftsSupabase(initialRows, hooks = {}) {
	/** @type {Map<string, Record<string, any>>} */
	const rows = new Map(
		initialRows.map((row) => [
			String(row.id),
			{
				...row,
				revision: parseAssignmentRevision(row.revision) ?? 1
			}
		])
	);

	/**
	 * @param {Record<string, any>} row
	 * @param {Array<{ op: string, col: string, val: any }>} filters
	 */
	function matchesFilters(row, filters) {
		return filters.every((f) => {
			if (f.op === 'is') {
				return (row[f.col] ?? null) === f.val;
			}
			return String(row[f.col] ?? '') === String(f.val ?? '');
		});
	}

	const client = {
		/** @param {string} tableName */
		from(tableName) {
			assert.equal(tableName, 'volunteer_signup_shifts');
			return {
				select() {
					/** @type {Array<{ op: string, col: string, val: any }>} */
					const filters = [];
					/** @type {any} */
					const builder = {
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						eq(col, val) {
							filters.push({ op: 'eq', col, val });
							return builder;
						},
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						is(col, val) {
							filters.push({ op: 'is', col, val });
							return builder;
						},
						async maybeSingle() {
							const matched = [...rows.values()].filter((row) => matchesFilters(row, filters));
							return { data: matched[0] ? { ...matched[0] } : null, error: null, count: null };
						},
						async single() {
							const matched = [...rows.values()].filter((row) => matchesFilters(row, filters));
							if (!matched[0]) {
								return { data: null, error: { code: 'PGRST116' }, count: null };
							}
							return { data: { ...matched[0] }, error: null, count: null };
						}
					};
					return builder;
				},
				/** @param {Record<string, any>} patch */
				update(patch) {
					/** @type {Array<{ op: string, col: string, val: any }>} */
					const filters = [];
					/** @type {any} */
					const builder = {
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						eq(col, val) {
							filters.push({ op: 'eq', col, val });
							return builder;
						},
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						is(col, val) {
							filters.push({ op: 'is', col, val });
							return builder;
						},
						async select() {
							if (hooks.beforeUpdate) {
								await hooks.beforeUpdate({ patch: { ...patch }, filters: [...filters] });
							}
							/** @type {Record<string, any>[]} */
							const updated = [];
							for (const [id, current] of rows.entries()) {
								if (matchesFilters(current, filters)) {
									const nextRevision = (parseAssignmentRevision(current.revision) ?? 1) + 1;
									const next = { ...current, ...patch, revision: nextRevision };
									rows.set(id, next);
									updated.push({ ...next });
								}
							}
							return { data: updated, error: null };
						}
					};
					return builder;
				},
				delete() {
					/** @type {Array<{ op: string, col: string, val: any }>} */
					const filters = [];
					/** @type {any} */
					const builder = {
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						eq(col, val) {
							filters.push({ op: 'eq', col, val });
							return builder;
						},
						/**
						 * @param {string} col
						 * @param {any} val
						 */
						is(col, val) {
							filters.push({ op: 'is', col, val });
							return builder;
						},
						async select() {
							if (hooks.beforeDelete) {
								await hooks.beforeDelete({ filters: [...filters] });
							}
							/** @type {Record<string, any>[]} */
							const deleted = [];
							for (const [id, current] of [...rows.entries()]) {
								if (matchesFilters(current, filters)) {
									rows.delete(id);
									deleted.push({ ...current });
								}
							}
							return { data: deleted, error: null };
						}
					};
					return builder;
				}
			};
		}
	};

	return {
		client,
		/** @param {string} id */
		getPersistedRow(id) {
			const row = rows.get(String(id));
			return row ? { ...row } : null;
		},
		/**
		 * @param {string} id
		 * @param {Record<string, any> | null} nextRow
		 */
		setPersistedRow(id, nextRow) {
			if (!nextRow) {
				rows.delete(String(id));
				return;
			}
			const existing = rows.get(String(id));
			const explicitRevision = parseAssignmentRevision(nextRow.revision);
			const nextRevision =
				explicitRevision ?? (existing ? (parseAssignmentRevision(existing.revision) ?? 1) + 1 : 1);
			rows.set(String(id), { ...nextRow, revision: nextRevision });
		}
	};
}

/**
 * Dispatches `fetch('/api/v1/volunteer-signup-shifts/...')` directly to the real
 * SvelteKit `GET`/`PUT` handlers in `src/routes/api/v1/[...table]/+server.js`.
 */
function createApiV1Fetch() {
	/**
	 * @param {string | URL | Request} input
	 * @param {RequestInit} [init]
	 */
	return async function apiV1Fetch(input, init = {}) {
		const rawUrl =
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const url = new URL(rawUrl, 'https://3fp.org');
		const match = url.pathname.match(/^\/api\/v1\/(.+)$/);
		assert.ok(match, `Unexpected URL in test fetch: ${url.pathname}`);
		const tableParam = decodeURIComponent(match[1]);
		const method = (init.method || 'GET').toUpperCase();
		const request = new Request(url.toString(), {
			method,
			headers: init.headers,
			body: init.body
		});
		const event = {
			request,
			url,
			params: { table: tableParam },
			cookies: {}
		};
		if (method === 'GET') {
			return getTableApi(event);
		}
		if (method === 'PUT') {
			return putTableApi(event);
		}
		if (method === 'DELETE') {
			return deleteTableApi(event);
		}
		throw new Error(`Unsupported method in test fetch: ${method}`);
	};
}

test('reversed database write/response order preserves latest status across persisted DB state, rendered state, and retry eligibility, and reconciles stored state before retry', async () => {
	const emailStatusTriggers = new Set(['approved', 'waitlisted', 'declined']);
	const apiFetch = createApiV1Fetch();

	// ── Part A: Rapid same-coordinator Approve -> Waitlist with slow older write & fast newer write ──
	const approveWriteGate = createDeferred();
	let interceptFirstApprovedWrite = true;

	const dbStoreA = createStatefulSignupShiftsSupabase(
		[{ id: 'asgn-order-1', signup_id: 'signup-1', shift_id: 'shift-1', status: 'pending' }],
		{
			beforeUpdate: async ({ patch }) => {
				if (interceptFirstApprovedWrite && patch.status === 'approved') {
					interceptFirstApprovedWrite = false;
					await approveWriteGate.promise;
				}
			}
		}
	);
	globalThis.__volunteerManageApiHarness.requestSupabase = dbStoreA.client;

	/** @type {any[]} */
	let volunteersA = [
		{
			id: 'vol-order-1',
			name: 'Maya Lin',
			email: 'maya@example.org',
			assignments: [{ id: 'asgn-order-1', shiftId: 'shift-1', status: 'pending', revision: 1 }]
		}
	];
	/** @type {any[]} */
	let failuresA = [];
	/** @type {any[]} */
	const sentEmailsA = [];
	/** @type {'reject' | 'resolve'} */
	let emailModeA = 'reject';

	/**
	 * @param {any[]} list
	 * @param {string} assignmentId
	 * @param {any} persistedRow
	 */
	function applyRowToVolunteers(list, assignmentId, persistedRow) {
		return list.map((vol) => {
			if (!vol.assignments.some((/** @type {any} */ a) => a.id === assignmentId)) return vol;
			if (!persistedRow) {
				return {
					...vol,
					assignments: vol.assignments.filter((/** @type {any} */ a) => a.id !== assignmentId)
				};
			}
			const nextShiftId = String(persistedRow.shift_id ?? persistedRow.shiftId ?? '');
			const nextRevision = parseAssignmentRevision(persistedRow.revision);
			return {
				...vol,
				assignments: vol.assignments.map((/** @type {any} */ a) =>
					a.id === assignmentId
						? {
								...a,
								status: persistedRow.status,
								shiftId: nextShiftId || a.shiftId,
								...(nextRevision !== null ? { revision: nextRevision } : {})
							}
						: a
				)
			};
		});
	}

	const coordinatorA = createStatusEmailCoordinator({
		getVolunteers: () => volunteersA,
		getFailures: () => failuresA,
		setFailures: (next) => {
			failuresA = next;
		},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`, {
				cache: 'no-store'
			});
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersA = applyRowToVolunteers(volunteersA, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async (payload) => {
			if (emailModeA === 'reject') {
				throw new Error(`SES error for ${payload.status}`);
			}
			sentEmailsA.push(payload);
			return { ok: true };
		}
	});

	/**
	 * @param {ReturnType<typeof createStatusEmailCoordinator>} coord
	 * @param {() => any[]} getVols
	 * @param {string} assignmentId
	 * @param {string} nextStatus
	 */
	async function runStatusMutation(coord, getVols, assignmentId, nextStatus) {
		const outcome = await coord.mutateAssignment({
			assignmentId,
			performWrite: async ({ beforeSnapshot, preconditions }) => {
				const response = await updateVolunteerSignupShift(
					assignmentId,
					{ status: nextStatus },
					{
						fetch: apiFetch,
						...(preconditions ? { query: preconditions } : {})
					}
				);
				const payload = response?.data ?? response;
				return {
					action: 'update',
					row:
						payload && typeof payload === 'object'
							? { ...beforeSnapshot.assignment, status: nextStatus, ...payload }
							: { ...beforeSnapshot.assignment, status: nextStatus }
				};
			}
		});

		if (outcome.status !== 'committed' || !outcome.changed) {
			return outcome;
		}
		const live = findCurrentAssignmentSnapshot(getVols(), assignmentId);
		if (live && emailStatusTriggers.has(normalizeAssignmentStatus(live.assignment.status))) {
			await coord.sendStatusEmail({
				assignmentId,
				shiftId: live.shiftId,
				status: live.assignment.status,
				volunteerName: live.volunteer.name,
				volunteerEmail: live.volunteer.email,
				emailPayload: {
					to: live.volunteer.email,
					status: normalizeAssignmentStatus(live.assignment.status),
					subject: `Status: ${live.assignment.status}`
				},
				revision: outcome.revision
			});
		}
		return outcome;
	}

	// Trigger Approve first (slow DB write) and immediately trigger Waitlist second (fast DB write)
	const approvePromise = runStatusMutation(
		coordinatorA,
		() => volunteersA,
		'asgn-order-1',
		'approved'
	);
	const waitlistPromise = runStatusMutation(
		coordinatorA,
		() => volunteersA,
		'asgn-order-1',
		'waitlisted'
	);

	// Release slow Approve DB write after Waitlist was already requested
	approveWriteGate.resolve();
	const [approveOutcome, waitlistOutcome] = await Promise.all([approvePromise, waitlistPromise]);

	assert.equal(approveOutcome.status, 'superseded');
	assert.equal(waitlistOutcome.status, 'committed');
	assert.equal(dbStoreA.getPersistedRow('asgn-order-1')?.status, 'waitlisted');
	assert.equal(findCurrentAssignmentSnapshot(volunteersA, 'asgn-order-1')?.status, 'waitlisted');
	assert.equal(failuresA.length, 1);
	assert.equal(failuresA[0].status, 'waitlisted');

	// ── Part B: Concurrent out-of-order DB write & response arrival across two writers hitting PUT /api/v1/[...table] ──
	// Request 1 (Approve from pending) enters PUT first, stalls BEFORE DB write;
	// Request 2 (Waitlist from pending) enters PUT second, writes to DB FIRST and responds FIRST;
	// Delayed Request 1 then hits DB SECOND -> CAS precondition rejects stale overwrite with 409 + current row!
	const delayedApproveDbGate = createDeferred();
	const approveEnteredPut = createDeferred();
	let stallApproveOnce = true;

	const dbStoreB = createStatefulSignupShiftsSupabase(
		[{ id: 'asgn-order-2', signup_id: 'signup-2', shift_id: 'shift-1', status: 'pending' }],
		{
			beforeUpdate: async ({ patch }) => {
				if (stallApproveOnce && patch.status === 'approved') {
					stallApproveOnce = false;
					approveEnteredPut.resolve();
					await delayedApproveDbGate.promise;
				}
			}
		}
	);
	globalThis.__volunteerManageApiHarness.requestSupabase = dbStoreB.client;

	/** @type {any[]} */
	let volunteersTab1 = [
		{
			id: 'vol-order-2',
			name: 'Elena Vance',
			email: 'elena@example.org',
			assignments: [{ id: 'asgn-order-2', shiftId: 'shift-1', status: 'pending', revision: 1 }]
		}
	];
	/** @type {any[]} */
	let volunteersTab2 = structuredClone(volunteersTab1);
	/** @type {any[]} */
	let failuresTab1 = [];
	/** @type {any[]} */
	let failuresTab2 = [];
	/** @type {any[]} */
	const deliveredTab2 = [];
	/** @type {'reject' | 'resolve'} */
	let tab2EmailMode = 'reject';

	const coordinatorTab1 = createStatusEmailCoordinator({
		getVolunteers: () => volunteersTab1,
		getFailures: () => failuresTab1,
		setFailures: (next) => {
			failuresTab1 = next;
		},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`);
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersTab1 = applyRowToVolunteers(volunteersTab1, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async () => ({ ok: true })
	});

	const coordinatorTab2 = createStatusEmailCoordinator({
		getVolunteers: () => volunteersTab2,
		getFailures: () => failuresTab2,
		setFailures: (next) => {
			failuresTab2 = next;
		},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`);
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersTab2 = applyRowToVolunteers(volunteersTab2, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async (payload) => {
			if (tab2EmailMode === 'reject') {
				throw new Error('SES transient failure');
			}
			deliveredTab2.push(payload);
			return { ok: true };
		}
	});

	const preconditionProbeVolunteers = [
		{
			id: 'vol-pre',
			assignments: [
				{ id: 'asgn-pre-unversioned', shiftId: 'shift-1', status: 'pending' },
				{ id: 'asgn-pre-revisioned', shiftId: 'shift-1', status: 'approved', revision: 3 }
			]
		}
	];
	const preconditionProbeCoordinator = createStatusEmailCoordinator({
		getVolunteers: () => preconditionProbeVolunteers,
		getFailures: () => [],
		setFailures: () => {},
		sendEmail: async () => ({ ok: true })
	});
	/** @type {Record<string, any> | null} */
	let unversionedPreconditions = null;
	await preconditionProbeCoordinator.mutateAssignment({
		assignmentId: 'asgn-pre-unversioned',
		performWrite: async ({ beforeSnapshot, preconditions }) => {
			unversionedPreconditions = preconditions;
			return { action: 'update', row: beforeSnapshot.assignment };
		}
	});
	assert.deepEqual(unversionedPreconditions, {
		status: 'eq.pending',
		shift_id: 'eq.shift-1'
	});

	/** @type {Record<string, any> | null} */
	let revisionedPreconditions = null;
	await preconditionProbeCoordinator.mutateAssignment({
		assignmentId: 'asgn-pre-revisioned',
		performWrite: async ({ beforeSnapshot, preconditions }) => {
			revisionedPreconditions = preconditions;
			return { action: 'update', row: beforeSnapshot.assignment };
		}
	});
	assert.deepEqual(revisionedPreconditions, {
		revision: 'eq.3',
		status: 'eq.approved',
		shift_id: 'eq.shift-1'
	});

	// Start older Approve first (enters PUT, pauses before DB write)
	const staleApprovePromise = runStatusMutation(
		coordinatorTab1,
		() => volunteersTab1,
		'asgn-order-2',
		'approved'
	);
	await approveEnteredPut.promise;

	// Newer Waitlist writes to DB first and responds first (email fails -> waitlisted retry eligible)
	const newerWaitlistOutcome = await runStatusMutation(
		coordinatorTab2,
		() => volunteersTab2,
		'asgn-order-2',
		'waitlisted'
	);
	assert.equal(newerWaitlistOutcome.status, 'committed');
	assert.equal(dbStoreB.getPersistedRow('asgn-order-2')?.status, 'waitlisted');
	assert.equal(failuresTab2.length, 1);
	assert.equal(failuresTab2[0].status, 'waitlisted');

	// Now let delayed older Approve hit the DB SECOND and respond SECOND
	delayedApproveDbGate.resolve();
	const staleApproveOutcome = await staleApprovePromise;

	assert.equal(staleApproveOutcome.status, 'conflict');
	assert.equal(
		dbStoreB.getPersistedRow('asgn-order-2')?.status,
		'waitlisted',
		'Delayed older approval must NOT overwrite newer waitlist in database'
	);
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersTab1, 'asgn-order-2')?.status,
		'waitlisted',
		'Tab 1 rendered state reconciles to persisted waitlist on 409 conflict'
	);
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersTab2, 'asgn-order-2')?.status,
		'waitlisted',
		'Tab 2 rendered state remains waitlisted'
	);
	assert.equal(failuresTab1.length, 0);
	assert.equal(failuresTab2.length, 1);
	assert.equal(failuresTab2[0].status, 'waitlisted');

	// Verify the preserved waitlisted retry succeeds when persisted DB state matches ('waitlisted')
	tab2EmailMode = 'resolve';
	const validWaitlistRetry = await coordinatorTab2.retryStatusEmail(failuresTab2[0].id);
	assert.equal(validWaitlistRetry.status, 'sent');
	assert.equal(deliveredTab2.length, 1);
	assert.equal(deliveredTab2[0].status, 'waitlisted');
	assert.equal(failuresTab2.length, 0);

	// ── Part C: Stored-state reconciliation BEFORE retry catches out-of-band DB divergence ──
	// Seed a new declined failure in Tab 2, then simulate an out-of-band DB update changing persisted state to 'approved' before Retry Email is clicked
	tab2EmailMode = 'reject';
	const declinedOutcome = await runStatusMutation(
		coordinatorTab2,
		() => volunteersTab2,
		'asgn-order-2',
		'declined'
	);
	assert.equal(declinedOutcome.status, 'committed');
	assert.equal(failuresTab2.length, 1);
	assert.equal(failuresTab2[0].status, 'declined');

	dbStoreB.setPersistedRow('asgn-order-2', {
		id: 'asgn-order-2',
		signup_id: 'signup-2',
		shift_id: 'shift-1',
		status: 'approved'
	});
	tab2EmailMode = 'resolve';

	const reconciledRetryOutcome = await coordinatorTab2.retryStatusEmail(failuresTab2[0].id);
	assert.equal(reconciledRetryOutcome.status, 'discarded');
	assert.equal(
		deliveredTab2.length,
		1,
		'Retry must NOT send declined email when persisted DB row is actually approved'
	);
	assert.equal(
		dbStoreB.getPersistedRow('asgn-order-2')?.status,
		'approved',
		'Persisted DB state is approved'
	);
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersTab2, 'asgn-order-2')?.status,
		'approved',
		'Rendered state reconciles to persisted approved status'
	);
	assert.equal(failuresTab2.length, 0, 'Stale declined retry entry is discarded');

	// ── Part D: Delayed CAS DELETE after newer status update rejects stale deletion and reconciles rendered state ──
	const delayedDeleteGate = createDeferred();
	const deleteEnteredHandler = createDeferred();
	let stallDeleteOnce = true;
	const dbStoreD = createStatefulSignupShiftsSupabase(
		[{ id: 'asgn-order-3', signup_id: 'signup-3', shift_id: 'shift-1', status: 'pending' }],
		{
			beforeDelete: async () => {
				if (stallDeleteOnce) {
					stallDeleteOnce = false;
					deleteEnteredHandler.resolve();
					await delayedDeleteGate.promise;
				}
			}
		}
	);
	globalThis.__volunteerManageApiHarness.requestSupabase = dbStoreD.client;

	/** @type {any[]} */
	let volunteersDeleteTab = [
		{
			id: 'vol-order-3',
			name: 'Nora Patel',
			email: 'nora@example.org',
			assignments: [{ id: 'asgn-order-3', shiftId: 'shift-1', status: 'pending', revision: 1 }]
		}
	];
	const coordinatorDeleteTab = createStatusEmailCoordinator({
		getVolunteers: () => volunteersDeleteTab,
		getFailures: () => [],
		setFailures: () => {},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`);
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersDeleteTab = applyRowToVolunteers(volunteersDeleteTab, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async () => ({ ok: true })
	});

	const staleDeletePromise = coordinatorDeleteTab.mutateAssignment({
		assignmentId: 'asgn-order-3',
		performWrite: async ({ preconditions }) => {
			await deleteVolunteerSignupShift('asgn-order-3', {
				fetch: apiFetch,
				...(preconditions ? { query: preconditions } : {})
			});
			return { action: 'delete', row: null };
		}
	});
	await deleteEnteredHandler.promise;

	// Another organizer approves the assignment before the delayed DELETE executes
	dbStoreD.setPersistedRow('asgn-order-3', {
		id: 'asgn-order-3',
		signup_id: 'signup-3',
		shift_id: 'shift-1',
		status: 'approved'
	});
	delayedDeleteGate.resolve();

	const staleDeleteOutcome = await staleDeletePromise;
	assert.equal(staleDeleteOutcome.status, 'conflict');
	assert.equal(dbStoreD.getPersistedRow('asgn-order-3')?.status, 'approved');
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersDeleteTab, 'asgn-order-3')?.status,
		'approved'
	);
});

test('persisted assignment revision rejects delayed writes across repeated status transitions (approved -> waitlisted -> approved) and validates conflict responses and email retry eligibility against current DB row', async () => {
	const emailStatusTriggers = new Set(['approved', 'waitlisted', 'declined']);
	const apiFetch = createApiV1Fetch();

	const delayedDeclineDbGate = createDeferred();
	const declineEnteredPut = createDeferred();
	let stallFirstDecline = true;

	const delayedDeleteDbGate = createDeferred();
	const deleteEnteredHandler = createDeferred();
	let stallFirstDelete = true;

	const dbStore = createStatefulSignupShiftsSupabase(
		[
			{
				id: 'asgn-aba-1',
				signup_id: 'signup-aba-1',
				shift_id: 'shift-1',
				status: 'approved',
				revision: 1
			},
			{
				id: 'asgn-aba-delete',
				signup_id: 'signup-aba-2',
				shift_id: 'shift-1',
				status: 'approved',
				revision: 1
			}
		],
		{
			beforeUpdate: async ({ patch, filters }) => {
				const targetId = filters.find((f) => f.col === 'id')?.val;
				if (stallFirstDecline && targetId === 'asgn-aba-1' && patch.status === 'declined') {
					stallFirstDecline = false;
					declineEnteredPut.resolve();
					await delayedDeclineDbGate.promise;
				}
			},
			beforeDelete: async ({ filters }) => {
				const targetId = filters.find((f) => f.col === 'id')?.val;
				if (stallFirstDelete && targetId === 'asgn-aba-delete') {
					stallFirstDelete = false;
					deleteEnteredHandler.resolve();
					await delayedDeleteDbGate.promise;
				}
			}
		}
	);
	globalThis.__volunteerManageApiHarness.requestSupabase = dbStore.client;

	/**
	 * @param {any[]} list
	 * @param {string} assignmentId
	 * @param {any} persistedRow
	 */
	function applyPersistedRow(list, assignmentId, persistedRow) {
		return list.map((vol) => {
			if (!vol.assignments.some((/** @type {any} */ a) => a.id === assignmentId)) return vol;
			if (!persistedRow) {
				return {
					...vol,
					assignments: vol.assignments.filter((/** @type {any} */ a) => a.id !== assignmentId)
				};
			}
			const nextShiftId = String(persistedRow.shift_id ?? persistedRow.shiftId ?? '');
			const nextRevision = parseAssignmentRevision(persistedRow.revision);
			return {
				...vol,
				assignments: vol.assignments.map((/** @type {any} */ a) =>
					a.id === assignmentId
						? {
								...a,
								status: persistedRow.status,
								shiftId: nextShiftId || a.shiftId,
								...(nextRevision !== null ? { revision: nextRevision } : {})
							}
						: a
				)
			};
		});
	}

	/** @type {any[]} */
	let volunteersTab1 = [
		{
			id: 'vol-aba-1',
			name: 'Priya Nair',
			email: 'priya@example.org',
			assignments: [{ id: 'asgn-aba-1', shiftId: 'shift-1', status: 'approved', revision: 1 }]
		}
	];
	/** @type {any[]} */
	let volunteersTab2 = structuredClone(volunteersTab1);
	/** @type {any[]} */
	let failuresTab1 = [];
	/** @type {any[]} */
	let failuresTab2 = [];
	/** @type {any[]} */
	const deliveredTab1 = [];
	/** @type {any[]} */
	const deliveredTab2 = [];
	/** @type {'reject' | 'resolve'} */
	let tab1EmailMode = 'reject';
	/** @type {'reject' | 'resolve'} */
	let tab2EmailMode = 'resolve';

	const coordinatorTab1 = createStatusEmailCoordinator({
		getVolunteers: () => volunteersTab1,
		getFailures: () => failuresTab1,
		setFailures: (next) => {
			failuresTab1 = next;
		},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`, {
				cache: 'no-store'
			});
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersTab1 = applyPersistedRow(volunteersTab1, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async (payload) => {
			if (tab1EmailMode === 'reject') {
				throw new Error('Tab1 SES failure');
			}
			deliveredTab1.push(payload);
			return { ok: true };
		}
	});

	const coordinatorTab2 = createStatusEmailCoordinator({
		getVolunteers: () => volunteersTab2,
		getFailures: () => failuresTab2,
		setFailures: (next) => {
			failuresTab2 = next;
		},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`, {
				cache: 'no-store'
			});
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersTab2 = applyPersistedRow(volunteersTab2, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async (payload) => {
			if (tab2EmailMode === 'reject') {
				throw new Error('Tab2 SES failure');
			}
			deliveredTab2.push(payload);
			return { ok: true };
		}
	});

	/**
	 * @param {ReturnType<typeof createStatusEmailCoordinator>} coord
	 * @param {() => any[]} getVols
	 * @param {string} assignmentId
	 * @param {string} nextStatus
	 */
	async function mutateStatus(coord, getVols, assignmentId, nextStatus) {
		const outcome = await coord.mutateAssignment({
			assignmentId,
			performWrite: async ({ beforeSnapshot, preconditions }) => {
				const response = await updateVolunteerSignupShift(
					assignmentId,
					{ status: nextStatus },
					{
						fetch: apiFetch,
						...(preconditions ? { query: preconditions } : {})
					}
				);
				const payload = response?.data ?? response;
				return {
					action: 'update',
					row:
						payload && typeof payload === 'object'
							? { ...beforeSnapshot.assignment, status: nextStatus, ...payload }
							: { ...beforeSnapshot.assignment, status: nextStatus }
				};
			}
		});

		if (outcome.status !== 'committed' || !outcome.changed) {
			return outcome;
		}
		const live = findCurrentAssignmentSnapshot(getVols(), assignmentId);
		if (live && emailStatusTriggers.has(normalizeAssignmentStatus(live.assignment.status))) {
			await coord.sendStatusEmail({
				assignmentId,
				shiftId: live.shiftId,
				status: live.assignment.status,
				volunteerName: live.volunteer.name,
				volunteerEmail: live.volunteer.email,
				emailPayload: {
					to: live.volunteer.email,
					status: normalizeAssignmentStatus(live.assignment.status),
					persistedRevision: live.persistedRevision
				},
				revision: outcome.revision,
				persistedRevision: live.persistedRevision
			});
		}
		return outcome;
	}

	// Seed an initial 'approved' (persisted revision 1) failed email on Tab 1
	const initialTab1Rev = coordinatorTab1.advanceRevision('asgn-aba-1');
	await coordinatorTab1.sendStatusEmail({
		assignmentId: 'asgn-aba-1',
		shiftId: 'shift-1',
		status: 'approved',
		volunteerName: 'Priya Nair',
		volunteerEmail: 'priya@example.org',
		emailPayload: { to: 'priya@example.org', status: 'approved', persistedRevision: 1 },
		revision: initialTab1Rev,
		persistedRevision: 1
	});
	assert.equal(failuresTab1.length, 1);
	assert.equal(failuresTab1[0].persistedRevision, 1);

	// 1. Tab 1 starts a delayed write from 'approved' (revision 1) -> 'declined' (stalls before DB execution)
	const delayedTab1DeclinePromise = mutateStatus(
		coordinatorTab1,
		() => volunteersTab1,
		'asgn-aba-1',
		'declined'
	);
	await declineEnteredPut.promise;

	// 2. Tab 2 moves the row approved (rev 1) -> waitlisted (rev 2) -> approved (rev 3) and responds FIRST!
	//    Make Tab 2's rev 3 'approved' email fail so Tab 2 holds a current-revision retry entry.
	const tab2WaitlistOutcome = await mutateStatus(
		coordinatorTab2,
		() => volunteersTab2,
		'asgn-aba-1',
		'waitlisted'
	);
	assert.equal(tab2WaitlistOutcome.status, 'committed');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.status, 'waitlisted');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.revision, 2);

	tab2EmailMode = 'reject';
	const tab2ReapproveOutcome = await mutateStatus(
		coordinatorTab2,
		() => volunteersTab2,
		'asgn-aba-1',
		'approved'
	);
	assert.equal(tab2ReapproveOutcome.status, 'committed');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.status, 'approved');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.revision, 3);
	assert.equal(failuresTab2.length, 1);
	assert.equal(failuresTab2[0].status, 'approved');
	assert.equal(failuresTab2[0].persistedRevision, 3);

	// 3. Release Tab 1's delayed write AFTER the row returned to status='approved' at revision=3!
	//    Without a persisted revision precondition, status=eq.approved&shift_id=eq.shift-1 would match again and overwrite rev 3!
	delayedDeclineDbGate.resolve();
	const staleDeclineOutcome = await delayedTab1DeclinePromise;

	assert.equal(staleDeclineOutcome.status, 'conflict');
	assert.equal(staleDeclineOutcome.error?.status, 409);
	assert.equal(staleDeclineOutcome.error?.payload?.code, 'CONFLICT');
	assert.equal(staleDeclineOutcome.error?.payload?.data?.status, 'approved');
	assert.equal(staleDeclineOutcome.error?.payload?.data?.revision, 3);
	assert.equal(
		dbStore.getPersistedRow('asgn-aba-1')?.status,
		'approved',
		'Delayed write across approved -> waitlisted -> approved must NOT overwrite newer approved decision'
	);
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.revision, 3);
	assert.equal(findCurrentAssignmentSnapshot(volunteersTab1, 'asgn-aba-1')?.status, 'approved');
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersTab1, 'asgn-aba-1')?.persistedRevision,
		3,
		'Conflict reconciliation updates Tab 1 local persistedRevision to 3 even though status is still approved'
	);
	assert.equal(
		failuresTab1.length,
		0,
		'Tab 1 stale rev 1 approved email failure is pruned upon conflict reconciliation to rev 3'
	);

	// Verify Tab 2's rev 3 'approved' failure entry IS retry-eligible against current DB row (revision 3)
	tab2EmailMode = 'resolve';
	const validRev3Retry = await coordinatorTab2.retryStatusEmail(failuresTab2[0].id);
	assert.equal(validRev3Retry.status, 'sent');
	assert.equal(failuresTab2.length, 0);
	assert.equal(deliveredTab2.at(-1)?.status, 'approved');
	assert.equal(deliveredTab2.at(-1)?.persistedRevision, 3);

	// Verify Tab 1 can now cleanly mutate from reconciled revision 3 -> revision 4
	tab1EmailMode = 'reject';
	const postReconcileWaitlist = await mutateStatus(
		coordinatorTab1,
		() => volunteersTab1,
		'asgn-aba-1',
		'waitlisted'
	);
	assert.equal(postReconcileWaitlist.status, 'committed');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.revision, 4);
	const postReconcileApprove = await mutateStatus(
		coordinatorTab1,
		() => volunteersTab1,
		'asgn-aba-1',
		'approved'
	);
	assert.equal(postReconcileApprove.status, 'committed');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.status, 'approved');
	assert.equal(dbStore.getPersistedRow('asgn-aba-1')?.revision, 5);
	assert.equal(failuresTab1.length, 1);
	assert.equal(failuresTab1[0].status, 'approved');
	assert.equal(failuresTab1[0].persistedRevision, 5);

	// 4. Out-of-band ABA in DB before Retry Email:
	//    DB moves approved (rev 5) -> waitlisted (rev 6) -> approved (rev 7) while Tab 1 sits idle.
	//    Clicking Retry Email on Tab 1 must reconcile against current DB row (rev 7 != rev 5) and discard WITHOUT sending!
	dbStore.setPersistedRow('asgn-aba-1', {
		id: 'asgn-aba-1',
		signup_id: 'signup-aba-1',
		shift_id: 'shift-1',
		status: 'waitlisted',
		revision: 6
	});
	dbStore.setPersistedRow('asgn-aba-1', {
		id: 'asgn-aba-1',
		signup_id: 'signup-aba-1',
		shift_id: 'shift-1',
		status: 'approved',
		revision: 7
	});
	tab1EmailMode = 'resolve';
	const staleAbaRetry = await coordinatorTab1.retryStatusEmail(failuresTab1[0].id);
	assert.equal(staleAbaRetry.status, 'discarded');
	assert.equal(
		deliveredTab1.length,
		0,
		'Stale rev 5 approved email must NOT be resent after DB moved approved (5) -> waitlisted (6) -> approved (7)'
	);
	assert.equal(failuresTab1.length, 0);
	assert.equal(findCurrentAssignmentSnapshot(volunteersTab1, 'asgn-aba-1')?.persistedRevision, 7);

	// 5. Delayed DELETE across repeated status (approved rev 1 -> waitlisted rev 2 -> approved rev 3)
	/** @type {any[]} */
	let volunteersDeleteAba = [
		{
			id: 'vol-aba-2',
			name: 'Omar Hassan',
			email: 'omar@example.org',
			assignments: [{ id: 'asgn-aba-delete', shiftId: 'shift-1', status: 'approved', revision: 1 }]
		}
	];
	const coordinatorDeleteAba = createStatusEmailCoordinator({
		getVolunteers: () => volunteersDeleteAba,
		getFailures: () => [],
		setFailures: () => {},
		emailStatusTriggers,
		loadPersistedAssignment: async (assignmentId) => {
			const res = await apiFetch(`/api/v1/volunteer-signup-shifts/${assignmentId}`, {
				cache: 'no-store'
			});
			const payload = await res.json();
			return payload?.data ?? null;
		},
		applyPersistedAssignment: (assignmentId, persistedRow) => {
			volunteersDeleteAba = applyPersistedRow(volunteersDeleteAba, assignmentId, persistedRow);
			return { changed: true };
		},
		sendEmail: async () => ({ ok: true })
	});

	const delayedDeleteAbaPromise = coordinatorDeleteAba.mutateAssignment({
		assignmentId: 'asgn-aba-delete',
		performWrite: async ({ preconditions }) => {
			await deleteVolunteerSignupShift('asgn-aba-delete', {
				fetch: apiFetch,
				...(preconditions ? { query: preconditions } : {})
			});
			return { action: 'delete', row: null };
		}
	});
	await deleteEnteredHandler.promise;

	// DB moves approved (rev 1) -> waitlisted (rev 2) -> approved (rev 3) before DELETE executes
	dbStore.setPersistedRow('asgn-aba-delete', {
		id: 'asgn-aba-delete',
		signup_id: 'signup-aba-2',
		shift_id: 'shift-1',
		status: 'waitlisted',
		revision: 2
	});
	dbStore.setPersistedRow('asgn-aba-delete', {
		id: 'asgn-aba-delete',
		signup_id: 'signup-aba-2',
		shift_id: 'shift-1',
		status: 'approved',
		revision: 3
	});
	delayedDeleteDbGate.resolve();

	const delayedDeleteAbaOutcome = await delayedDeleteAbaPromise;
	assert.equal(delayedDeleteAbaOutcome.status, 'conflict');
	assert.equal(delayedDeleteAbaOutcome.error?.status, 409);
	assert.equal(delayedDeleteAbaOutcome.error?.payload?.code, 'CONFLICT');
	assert.equal(delayedDeleteAbaOutcome.error?.payload?.data?.revision, 3);
	assert.equal(dbStore.getPersistedRow('asgn-aba-delete')?.status, 'approved');
	assert.equal(dbStore.getPersistedRow('asgn-aba-delete')?.revision, 3);
	assert.equal(
		findCurrentAssignmentSnapshot(volunteersDeleteAba, 'asgn-aba-delete')?.persistedRevision,
		3
	);
});

test('retryStatusEmail handles deferred in-flight retry settlement across superseding updates and deferred reconciliation', async () => {
	const emailStatusTriggers = new Set(['approved', 'waitlisted', 'declined']);

	/** @type {any[]} */
	let volunteers = [
		{
			id: 'vol-deferred',
			name: 'Carlos Rivera',
			email: 'carlos@example.org',
			assignments: [{ id: 'asgn-deferred', shiftId: 'shift-1', status: 'pending' }]
		}
	];
	/** @type {Record<string, any>} */
	let persistedRow = {
		id: 'asgn-deferred',
		signup_id: 'signup-deferred',
		shift_id: 'shift-1',
		status: 'pending'
	};
	/** @type {any[]} */
	let failures = [];
	/** @type {any[]} */
	const retrySuccessCalls = [];
	/** @type {any[]} */
	const retryFailureCalls = [];
	/** @type {any[]} */
	const retryDiscardedCalls = [];
	/** @type {any[]} */
	const sentEmailCalls = [];

	/** @type {'reject-immediate' | 'deferred'} */
	let emailMode = 'reject-immediate';
	/** @type {Array<{ payload: any, deferred: ReturnType<typeof createDeferred> }>} */
	const deferredRetryEmails = [];
	/** @type {ReturnType<typeof createDeferred> | null} */
	let deferredReconcile = null;
	let failureSeq = 0;

	const coordinator = createStatusEmailCoordinator({
		getVolunteers: () => volunteers,
		getFailures: () => failures,
		setFailures: (next) => {
			failures = next;
		},
		emailStatusTriggers,
		createFailureId: () => `deferred-failure-${++failureSeq}`,
		loadPersistedAssignment: async () => {
			if (deferredReconcile) {
				return deferredReconcile.promise;
			}
			return { ...persistedRow };
		},
		applyPersistedAssignment: (_assignmentId, row) => {
			volunteers = [
				{
					...volunteers[0],
					assignments: row
						? [
								{
									id: 'asgn-deferred',
									shiftId: String(row.shift_id ?? row.shiftId ?? 'shift-1'),
									status: row.status
								}
							]
						: []
				}
			];
			return { changed: true };
		},
		sendEmail: (payload) => {
			if (emailMode === 'reject-immediate') {
				return Promise.reject(new Error(`Initial send failed for ${payload.subject}`));
			}
			const deferred = createDeferred();
			deferredRetryEmails.push({ payload, deferred });
			return deferred.promise.then((res) => {
				sentEmailCalls.push(payload);
				return res;
			});
		},
		onRetrySuccess: (entry) => retrySuccessCalls.push(entry),
		onRetryFailure: (entry, err) => retryFailureCalls.push({ entry, err }),
		onRetryDiscarded: (entry) => retryDiscardedCalls.push(entry)
	});

	/**
	 * @param {string} nextStatus
	 */
	function commitLocalAndPersistedStatus(nextStatus) {
		persistedRow = { ...persistedRow, status: nextStatus };
		volunteers = [
			{
				...volunteers[0],
				assignments: [{ id: 'asgn-deferred', shiftId: 'shift-1', status: nextStatus }]
			}
		];
		return coordinator.advanceRevision('asgn-deferred');
	}

	// 1. Seed revision 1 ('approved') failure, start in-flight retry, supersede with 'waitlisted' failure, then REJECT retry 1
	const rev1 = commitLocalAndPersistedStatus('approved');
	await coordinator.sendStatusEmail({
		assignmentId: 'asgn-deferred',
		shiftId: 'shift-1',
		status: 'approved',
		volunteerName: 'Carlos Rivera',
		volunteerEmail: 'carlos@example.org',
		emailPayload: { to: 'carlos@example.org', subject: 'Rev1 Approved' },
		revision: rev1
	});
	assert.equal(failures.length, 1);
	const failure1Id = failures[0].id;

	emailMode = 'deferred';
	const inFlightRetry1 = coordinator.retryStatusEmail(failure1Id);
	// Allow waitForPendingMutations + reconcileAssignment microtasks to advance into sendEmail
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(deferredRetryEmails.length, 1);
	assert.equal(failures[0].retrying, true);

	// Supersede with revision 2 ('waitlisted'), whose inline send fails immediately -> creates failure 2
	emailMode = 'reject-immediate';
	const rev2 = commitLocalAndPersistedStatus('waitlisted');
	await coordinator.sendStatusEmail({
		assignmentId: 'asgn-deferred',
		shiftId: 'shift-1',
		status: 'waitlisted',
		volunteerName: 'Carlos Rivera',
		volunteerEmail: 'carlos@example.org',
		emailPayload: { to: 'carlos@example.org', subject: 'Rev2 Waitlisted' },
		revision: rev2
	});
	assert.equal(failures.length, 1);
	assert.equal(failures[0].status, 'waitlisted');
	const failure2Id = failures[0].id;

	// Now reject the deferred in-flight retry 1 AFTER rev 2 committed
	deferredRetryEmails[0].deferred.reject(new Error('Late retry1 network failure'));
	const retry1Outcome = await inFlightRetry1;
	assert.equal(retry1Outcome.status, 'discarded');
	assert.equal(retryFailureCalls.length, 0, 'Stale in-flight retry rejection must not emit error');
	assert.equal(failures.length, 1, 'Newer rev 2 failure must remain intact');
	assert.equal(failures[0].id, failure2Id);
	assert.equal(failures[0].status, 'waitlisted');
	assert.equal(failures[0].retrying, false);

	// 2. Start in-flight retry 2 ('waitlisted'), supersede with revision 3 ('declined') failure, then RESOLVE retry 2
	emailMode = 'deferred';
	const inFlightRetry2 = coordinator.retryStatusEmail(failure2Id);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(deferredRetryEmails.length, 2);

	emailMode = 'reject-immediate';
	const rev3 = commitLocalAndPersistedStatus('declined');
	await coordinator.sendStatusEmail({
		assignmentId: 'asgn-deferred',
		shiftId: 'shift-1',
		status: 'declined',
		volunteerName: 'Carlos Rivera',
		volunteerEmail: 'carlos@example.org',
		emailPayload: { to: 'carlos@example.org', subject: 'Rev3 Declined' },
		revision: rev3
	});
	assert.equal(failures.length, 1);
	const failure3Id = failures[0].id;

	deferredRetryEmails[1].deferred.resolve({ ok: true });
	const retry2Outcome = await inFlightRetry2;
	assert.equal(retry2Outcome.status, 'discarded');
	assert.equal(
		retrySuccessCalls.length,
		0,
		'Stale in-flight retry resolution must not emit success callback'
	);
	assert.equal(failures.length, 1, 'Newer rev 3 failure must remain intact');
	assert.equal(failures[0].id, failure3Id);
	assert.equal(failures[0].status, 'declined');

	// 3. Deferred pre-retry stored-state reconciliation resolves with diverged DB status BEFORE sendEmail runs
	emailMode = 'deferred';
	deferredReconcile = createDeferred();
	const inFlightRetry3 = coordinator.retryStatusEmail(failure3Id);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(
		deferredRetryEmails.length,
		2,
		'sendEmail must not be called before deferred stored-state reconciliation settles'
	);

	persistedRow = { ...persistedRow, status: 'approved' };
	deferredReconcile.resolve({ ...persistedRow });
	const retry3Outcome = await inFlightRetry3;

	assert.equal(retry3Outcome.status, 'discarded');
	assert.equal(
		deferredRetryEmails.length,
		2,
		'sendEmail must never be called when deferred reconciliation reveals diverged persisted status'
	);
	assert.equal(failures.length, 0);
	assert.equal(findCurrentAssignmentSnapshot(volunteers, 'asgn-deferred')?.status, 'approved');
	assert.ok(retryDiscardedCalls.length >= 1);
});

test('deliverVolunteerBroadcastEmail reconciles Sent History on partial delivery, preserves history warnings, and blocks duplicate scheduled resends', async () => {
	const volunteers = [
		{
			id: 'v-1',
			name: 'Alice Cyclist',
			email: 'alice@example.org',
			status: 'approved',
			assignments: [{ id: 'a-1', shiftId: 'shift-1', status: 'approved' }]
		},
		{
			id: 'v-2',
			name: 'Bob Marshal',
			email: 'bob@example.org',
			status: 'approved',
			assignments: [{ id: 'a-2', shiftId: 'shift-1', status: 'approved' }]
		}
	];
	const event = { id: 'evt-partial-1', title: 'Solstice Ride' };
	/** @type {any[]} */
	let eventEmails = [
		{
			id: 'sched-rem-1',
			emailType: 'reminder',
			isActive: true,
			subject: 'Reminder: {{event_title}}',
			body: 'Bring lights.',
			lastSentAt: null
		}
	];
	/** @type {any[]} */
	const sentPayloads = [];
	/** @type {any[]} */
	const createdRecords = [];
	/** @type {any[]} */
	const updatedRecords = [];
	/** @type {string[]} */
	const activityLog = [];

	let failRecipient = 'alice@example.org';
	let failHistoryWrite = false;

	const baseDeps = {
		volunteers,
		event,
		getEmails: () => eventEmails,
		createMergeContextFn: ({ volunteer, eventDetails }) => ({
			volunteerName: volunteer.name,
			eventTitle: eventDetails.title
		}),
		renderSubjectFn: (tpl, ctx) => tpl.replace('{{event_title}}', ctx.eventTitle),
		renderEmailBodyFn: (tpl, ctx) => ({
			html: `<p>${ctx.volunteerName}: ${tpl}</p>`,
			text: `${ctx.volunteerName}: ${tpl}`
		}),
		sendEmailFn: async (payload) => {
			if (payload.to === failRecipient) {
				throw new Error(`SMTP rejected ${payload.to}`);
			}
			sentPayloads.push(payload);
			return { ok: true };
		},
		createVolunteerEventEmailFn: async (payload) => {
			if (failHistoryWrite) {
				throw new Error('History insert failed');
			}
			const created = { id: `hist-${createdRecords.length + 1}`, ...payload };
			createdRecords.push(created);
			return { data: created };
		},
		updateVolunteerEventEmailFn: async (id, patch) => {
			if (failHistoryWrite) {
				throw new Error('History update failed');
			}
			updatedRecords.push({ id, patch });
			return { data: { id, last_sent_at: patch.last_sent_at } };
		},
		upsertEmail: (record) => {
			const idx = eventEmails.findIndex((item) => item.id === record.id);
			const normalized = {
				...record,
				lastSentAt: record.last_sent_at ?? record.lastSentAt ?? null,
				isActive: record.is_active ?? record.isActive ?? true
			};
			if (idx >= 0) {
				eventEmails = eventEmails.map((item, i) => (i === idx ? { ...item, ...normalized } : item));
			} else {
				eventEmails = [normalized, ...eventEmails];
			}
		},
		updateEmailLocal: (id, patch) => {
			eventEmails = eventEmails.map((item) => (item.id === id ? { ...item, ...patch } : item));
		},
		addActivityEntry: (entry) => activityLog.push(entry),
		nowFn: () => '2026-12-02T15:30:00.000Z'
	};

	// 1. Failure on first recipient (sentCount === 0): nothing delivered, no history written, safe to retry
	await assert.rejects(
		() =>
			deliverVolunteerBroadcastEmail({
				...baseDeps,
				subject: 'Weather alert',
				body: 'Check tire pressure.',
				targetStatuses: ['approved']
			}),
		(/** @type {any} */ err) => {
			assert.equal(err.sentCount, 0);
			assert.equal(err.lastSentAt, undefined);
			return /SMTP rejected alice@example\.org/.test(err.message);
		}
	);
	assert.equal(sentPayloads.length, 0);
	assert.equal(createdRecords.length, 0);

	// 2. Immediate partial delivery (Alice succeeds -> sentCount = 1, Bob fails): records inactive custom history row & reports sentCount = 1
	failRecipient = 'bob@example.org';
	await assert.rejects(
		() =>
			deliverVolunteerBroadcastEmail({
				...baseDeps,
				subject: 'Weather alert',
				body: 'Check tire pressure.',
				targetStatuses: ['approved']
			}),
		(/** @type {any} */ err) => {
			assert.equal(err.sentCount, 1);
			assert.equal(err.lastSentAt, '2026-12-02T15:30:00.000Z');
			assert.equal(err.historyRecorded, true);
			assert.equal(err.warning, undefined);
			return /SMTP rejected bob@example\.org/.test(err.message);
		}
	);
	assert.equal(sentPayloads.length, 1);
	assert.equal(sentPayloads[0].to, 'alice@example.org');
	assert.equal(createdRecords.length, 1);
	assert.equal(createdRecords[0].email_type, 'custom');
	assert.equal(createdRecords[0].is_active, false);
	assert.equal(createdRecords[0].last_sent_at, '2026-12-02T15:30:00.000Z');
	assert.ok(activityLog.some((msg) => /Partially sent volunteer email to 1 volunteer/.test(msg)));

	// 3. Scheduled partial delivery + simultaneous history persistence failure: reconciles local lastSentAt, attaches historyWarning, and blocks duplicate retry
	failHistoryWrite = true;
	await assert.rejects(
		() =>
			deliverVolunteerBroadcastEmail({
				...baseDeps,
				emailId: 'sched-rem-1',
				subject: 'Reminder: {{event_title}}',
				body: 'Bring lights.',
				targetStatuses: ['approved', 'checked_in']
			}),
		(/** @type {any} */ err) => {
			assert.equal(err.sentCount, 1);
			assert.equal(err.lastSentAt, '2026-12-02T15:30:00.000Z');
			assert.equal(err.historyRecorded, false);
			assert.match(err.historyWarning, /Sent History could not be updated/);
			return /SMTP rejected bob@example\.org/.test(err.message);
		}
	);
	assert.equal(sentPayloads.length, 2, 'Alice received the scheduled email once');
	assert.equal(
		eventEmails.find((item) => item.id === 'sched-rem-1')?.lastSentAt,
		'2026-12-02T15:30:00.000Z',
		'scheduled draft reconciled locally even when DB history update failed'
	);

	// Attempting to retry the reconciled scheduled emailId must fail closed before calling sendEmailFn
	failRecipient = '';
	failHistoryWrite = false;
	await assert.rejects(
		() =>
			deliverVolunteerBroadcastEmail({
				...baseDeps,
				emailId: 'sched-rem-1',
				subject: 'Reminder: {{event_title}}',
				body: 'Bring lights.',
				targetStatuses: ['approved', 'checked_in']
			}),
		/already been sent to recipients/
	);
	assert.equal(sentPayloads.length, 2, 'retry did not resend to Alice');
});

test('createVolunteerEmailComposer aborts and invalidates pending AI draft generation when a partial or full send clears the composer', async () => {
	let immediateState = {
		subject: 'Manual urgent alert',
		body: 'Meet at north corner.',
		aiPrompt: 'Make this friendlier',
		aiComposerOpen: true,
		aiLoading: false,
		aiError: ''
	};
	let feedbackClearedAfterSend = false;
	/** @type {Array<{ signal: AbortSignal | null | undefined, deferred: ReturnType<typeof createDeferred> }>} */
	const inFlightAiCalls = [];

	const composeImmediate = createVolunteerEmailComposer({
		fetchFn: /** @type {any} */ (
			(_url, init) => {
				const deferred = createDeferred();
				inFlightAiCalls.push({ signal: init?.signal, deferred });
				return deferred.promise;
			}
		),
		getEmails: () => [
			{
				id: 'immediate',
				emailType: 'immediate update',
				subject: immediateState.subject,
				body: immediateState.body,
				aiPrompt: immediateState.aiPrompt
			}
		],
		updateEmailTemplate: (_id, patch) => {
			if ('subject' in patch || 'body' in patch) {
				feedbackClearedAfterSend = true;
			}
			immediateState = { ...immediateState, ...patch };
		},
		buildContextSnapshot: () => ({ metadata: { title: 'Solstice Ride' } })
	});

	// Case A: Deferred AI request ignores AbortSignal and resolves late AFTER a partial send clears the composer
	const pendingComposeA = composeImmediate('immediate');
	assert.equal(immediateState.aiLoading, true);
	assert.equal(inFlightAiCalls.length, 1);
	assert.equal(inFlightAiCalls[0].signal?.aborted, false);

	// Simulate partial send clearing the immediate composer (Alice succeeded, Bob failed -> reconcileSentDraft)
	assert.equal(composeImmediate.cancel('immediate'), true);
	immediateState = {
		subject: '',
		body: '',
		aiPrompt: '',
		aiComposerOpen: false,
		aiLoading: false,
		aiError: ''
	};
	feedbackClearedAfterSend = false;
	assert.equal(
		inFlightAiCalls[0].signal?.aborted,
		true,
		'cancelling pending AI request aborts fetch signal'
	);

	// Late AI response arrives with generated draft
	inFlightAiCalls[0].deferred.resolve({
		ok: true,
		json: async () => ({
			draft: {
				subject: 'Late AI repopulated subject',
				body: 'Late AI repopulated body'
			}
		})
	});
	await pendingComposeA;

	assert.equal(immediateState.subject, '', 'late AI response must not repopulate cleared subject');
	assert.equal(immediateState.body, '', 'late AI response must not repopulate cleared body');
	assert.equal(immediateState.aiError, '');
	assert.equal(immediateState.aiLoading, false);
	assert.equal(
		feedbackClearedAfterSend,
		false,
		'late AI response must not reset partial-delivery feedback'
	);

	// Case B: Deferred AI request rejects with AbortError after partial send clears the composer
	immediateState = {
		subject: 'Second urgent alert',
		body: 'Bring spare tubes.',
		aiPrompt: 'Shorten message',
		aiComposerOpen: true,
		aiLoading: false,
		aiError: ''
	};
	const pendingComposeB = composeImmediate('immediate');
	assert.equal(inFlightAiCalls.length, 2);
	assert.equal(composeImmediate.cancel('immediate'), true);
	immediateState = {
		subject: '',
		body: '',
		aiPrompt: '',
		aiComposerOpen: false,
		aiLoading: false,
		aiError: ''
	};
	const abortErr = new Error('The operation was aborted.');
	abortErr.name = 'AbortError';
	inFlightAiCalls[1].deferred.reject(abortErr);
	await pendingComposeB;
	assert.equal(immediateState.aiError, '', 'aborted AI request must not surface error banner');
	assert.equal(immediateState.subject, '');
	assert.equal(immediateState.body, '');

	// Case C: Scheduled draft reconciles lastSentAt during pending AI generation -> late response is ignored
	/** @type {any[]} */
	let scheduledEmails = [
		{
			id: 'sched-ai-1',
			emailType: 'reminder',
			subject: 'Original reminder',
			body: 'Original body',
			aiPrompt: 'Add parking note',
			aiComposerOpen: true,
			aiLoading: false,
			aiError: '',
			lastSentAt: null
		}
	];
	const composeScheduled = createVolunteerEmailComposer({
		fetchFn: /** @type {any} */ (
			(_url, init) => {
				const deferred = createDeferred();
				inFlightAiCalls.push({ signal: init?.signal, deferred });
				return deferred.promise;
			}
		),
		getEmails: () => scheduledEmails,
		updateEmailTemplate: (id, patch) => {
			scheduledEmails = scheduledEmails.map((row) => (row.id === id ? { ...row, ...patch } : row));
		},
		buildContextSnapshot: () => ({ metadata: { title: 'Solstice Ride' } })
	});

	const pendingScheduledCompose = composeScheduled('sched-ai-1');
	assert.equal(inFlightAiCalls.length, 3);
	composeScheduled.cancel('sched-ai-1');
	scheduledEmails = scheduledEmails.map((row) =>
		row.id === 'sched-ai-1'
			? {
					...row,
					lastSentAt: '2026-12-02T16:00:00.000Z',
					aiPrompt: '',
					aiComposerOpen: false,
					aiLoading: false,
					aiError: ''
				}
			: row
	);
	assert.equal(inFlightAiCalls[2].signal?.aborted, true);
	inFlightAiCalls[2].deferred.resolve({
		ok: true,
		json: async () => ({
			draft: {
				subject: 'Overwritten sent reminder',
				body: 'Overwritten sent body'
			}
		})
	});
	await pendingScheduledCompose;
	assert.equal(scheduledEmails[0].subject, 'Original reminder');
	assert.equal(scheduledEmails[0].body, 'Original body');
	assert.equal(scheduledEmails[0].lastSentAt, '2026-12-02T16:00:00.000Z');
});

test('deliverVolunteerBroadcastEmail skips earlier recipients across a reload after scheduled delivery succeeds and history write fails', async () => {
	const eventId = '00000000-0000-4000-8000-000000000101';
	const templateId = '00000000-0000-4000-8000-000000000202';
	const aliceId = '00000000-0000-4000-8000-000000000301';
	const bobId = '00000000-0000-4000-8000-000000000302';
	const carolId = '00000000-0000-4000-8000-000000000303';

	/** @type {Map<string, string>} */
	const rawSessionMap = new Map();
	const sessionStorageMock = {
		getItem: (/** @type {string} */ key) => rawSessionMap.get(key) ?? null,
		setItem: (/** @type {string} */ key, /** @type {string} */ value) => {
			rawSessionMap.set(key, value);
		},
		removeItem: (/** @type {string} */ key) => {
			rawSessionMap.delete(key);
		}
	};

	const volunteers = [
		{
			id: aliceId,
			name: 'Alice Cyclist',
			email: 'alice@example.org',
			status: 'approved',
			assignments: [{ id: 'a-1', shiftId: 'shift-1', status: 'approved' }]
		},
		{
			id: bobId,
			name: 'Bob Marshal',
			email: 'bob@example.org',
			status: 'approved',
			assignments: [{ id: 'a-2', shiftId: 'shift-1', status: 'approved' }]
		}
	];

	/** @type {any[]} */
	let eventEmails = [
		{
			id: templateId,
			emailType: 'reminder',
			isActive: true,
			subject: 'Safety check: {{event_title}}',
			body: 'Helmets required.',
			lastSentAt: null
		}
	];
	/** @type {any[]} */
	const sentPayloads = [];
	/** @type {any[]} */
	const updatedHistoryCalls = [];
	let failHistoryWrite = true;

	const buildDeps = (/** @type {any} */ storageOverride = sessionStorageMock) => ({
		volunteers,
		event: { id: eventId, title: 'Desert Century' },
		getEmails: () => eventEmails,
		deliveryStorage: storageOverride,
		createMergeContextFn: ({ volunteer, eventDetails }) => ({
			volunteerName: volunteer.name,
			eventTitle: eventDetails.title
		}),
		renderSubjectFn: (tpl, ctx) => tpl.replace('{{event_title}}', ctx.eventTitle),
		renderEmailBodyFn: (tpl, ctx) => ({
			html: `<p>${ctx.volunteerName}: ${tpl}</p>`,
			text: `${ctx.volunteerName}: ${tpl}`
		}),
		sendEmailFn: async (payload) => {
			sentPayloads.push(payload);
			return { ok: true };
		},
		updateVolunteerEventEmailFn: async (id, patch) => {
			if (failHistoryWrite) {
				throw new Error('Transient DB error writing last_sent_at');
			}
			updatedHistoryCalls.push({ id, patch });
			return { data: { id, last_sent_at: patch.last_sent_at } };
		},
		upsertEmail: (record) => {
			eventEmails = eventEmails.map((item) =>
				item.id === record.id
					? { ...item, lastSentAt: record.last_sent_at ?? record.lastSentAt ?? null }
					: item
			);
		},
		updateEmailLocal: (id, patch) => {
			eventEmails = eventEmails.map((item) => (item.id === id ? { ...item, ...patch } : item));
		},
		nowFn: () => '2026-12-02T17:00:00.000Z'
	});

	// 1. Initial scheduled send: delivery succeeds for Alice + Bob, but last_sent_at DB write fails
	const firstOutcome = await deliverVolunteerBroadcastEmail({
		...buildDeps(),
		emailId: templateId,
		subject: 'Safety check: {{event_title}}',
		body: 'Helmets required.',
		targetStatuses: ['approved', 'checked_in']
	});
	assert.equal(firstOutcome.sentCount, 2);
	assert.equal(firstOutcome.historyRecorded, false);
	assert.match(firstOutcome.warning, /Sent History could not be updated/);
	assert.equal(sentPayloads.length, 2);

	// Verify scheduled delivery tags carry valid UUIDs and sessionStorage stores zero PII
	assert.deepEqual(sentPayloads[0].tags, [
		{ Name: 'context', Value: 'volunteer-manager' },
		{ Name: 'volunteer_event_id', Value: eventId },
		{ Name: 'volunteer_email_template_id', Value: templateId },
		{ Name: 'volunteer_signup_id', Value: aliceId }
	]);
	assert.equal(rawSessionMap.size, 1);
	const serializedLedger = Array.from(rawSessionMap.values())[0];
	assert.equal(serializedLedger.includes('@'), false, 'sessionStorage ledger must never store PII');
	assert.equal(serializedLedger.includes('alice'), false);
	assert.equal(serializedLedger.includes('bob'), false);

	// 2. Simulate browser page reload: in-memory eventEmails reloads from DB with lastSentAt: null, while sessionStorage survives
	eventEmails = [
		{
			id: templateId,
			emailType: 'reminder',
			isActive: true,
			subject: 'Safety check: {{event_title}}',
			body: 'Helmets required.',
			lastSentAt: null
		}
	];
	failHistoryWrite = false;

	const retryAfterReload = await deliverVolunteerBroadcastEmail({
		...buildDeps(),
		emailId: templateId,
		subject: 'Safety check: {{event_title}}',
		body: 'Helmets required.',
		targetStatuses: ['approved', 'checked_in']
	});
	assert.equal(retryAfterReload.sentCount, 0, 'must not resend to Alice or Bob after reload');
	assert.equal(retryAfterReload.skippedAlreadyDeliveredCount, 2);
	assert.equal(retryAfterReload.reconciledExistingDelivery, true);
	assert.equal(retryAfterReload.historyRecorded, true);
	assert.equal(sentPayloads.length, 2, 'zero duplicate sendEmailFn calls on reload retry');
	assert.equal(updatedHistoryCalls.length, 1);
	assert.equal(eventEmails[0].lastSentAt, '2026-12-02T17:00:00.000Z');

	// 3. Simulate cross-tab/cleared-storage reload where server volunteer_event_email_deliveries returns alreadyDelivered: true for Alice & Bob while newly approved Carol receives the email once
	clearScheduledBroadcastDeliveryLedger(eventId, templateId, {
		deliveryStorage: sessionStorageMock
	});
	assert.equal(rawSessionMap.size, 0);
	eventEmails = [{ ...eventEmails[0], lastSentAt: null }];
	volunteers.push({
		id: carolId,
		name: 'Carol Sweeper',
		email: 'carol@example.org',
		status: 'approved',
		assignments: [{ id: 'a-3', shiftId: 'shift-1', status: 'approved' }]
	});
	const alreadyDeliveredSignupIds = new Set([aliceId, bobId]);
	/** @type {string[]} */
	const sesDeliveredRecipients = [];

	const crossSessionRetry = await deliverVolunteerBroadcastEmail({
		...buildDeps(null),
		sendEmailFn: async (payload) => {
			const signupTag = payload.tags?.find(
				(/** @type {any} */ t) => t.Name === 'volunteer_signup_id'
			)?.Value;
			if (signupTag && alreadyDeliveredSignupIds.has(signupTag)) {
				return { alreadyDelivered: true };
			}
			sesDeliveredRecipients.push(payload.to);
			return { ok: true };
		},
		emailId: templateId,
		subject: 'Safety check: {{event_title}}',
		body: 'Helmets required.',
		targetStatuses: ['approved', 'checked_in']
	});
	assert.deepEqual(sesDeliveredRecipients, ['carol@example.org']);
	assert.equal(crossSessionRetry.sentCount, 1);
	assert.equal(crossSessionRetry.skippedAlreadyDeliveredCount, 2);
	assert.equal(crossSessionRetry.historyRecorded, true);
});

test('claimVolunteerEmailDelivery, finalizeAcceptedVolunteerEmailDelivery, and recordFailedVolunteerEmailDelivery reconcile accepted sends and fail closed on expired unconfirmed claims', async () => {
	/** @type {Map<string, any>} */
	const rowsById = new Map();
	/** @type {Map<string, string>} */
	const idByCompositeKey = new Map();
	let seq = 0;
	let remainingSentWriteFailures = 0;

	const mockSupabase = {
		from(/** @type {string} */ table) {
			assert.equal(table, 'volunteer_event_email_deliveries');
			return {
				insert(/** @type {any} */ payload) {
					return {
						select() {
							return {
								async maybeSingle() {
									const composite = `${payload.template_id}:${payload.volunteer_signup_id}`;
									if (idByCompositeKey.has(composite)) {
										return { data: null, error: { code: '23505', message: 'duplicate key' } };
									}
									const id = `deliv-${++seq}`;
									const row = { id, sent_at: null, error_text: null, ...payload };
									rowsById.set(id, row);
									idByCompositeKey.set(composite, id);
									return { data: { id }, error: null };
								}
							};
						}
					};
				},
				select() {
					/** @type {Record<string, any>} */
					const filters = {};
					const query = {
						eq(/** @type {string} */ col, /** @type {any} */ val) {
							filters[col] = val;
							return query;
						},
						async maybeSingle() {
							if (filters.id) {
								const byId = rowsById.get(filters.id);
								return { data: byId ? { ...byId } : null, error: null };
							}
							const composite = `${filters.template_id}:${filters.volunteer_signup_id}`;
							const id = idByCompositeKey.get(composite);
							const row = id ? rowsById.get(id) : null;
							return { data: row ? { ...row } : null, error: null };
						}
					};
					return query;
				},
				update(/** @type {any} */ patch) {
					/** @type {Record<string, any>} */
					const filters = {};
					/** @type {string | null} */
					let lteUpdatedAt = null;
					const executeUpdate = () => {
						if (patch.send_state === 'sent' && remainingSentWriteFailures > 0) {
							remainingSentWriteFailures -= 1;
							return { updated: null, error: { message: 'Transient DB failure writing sent' } };
						}
						const row = rowsById.get(filters.id);
						if (!row) return { updated: null, error: null };
						if (filters.send_state && row.send_state !== filters.send_state) {
							return { updated: null, error: null };
						}
						if (filters.error_text !== undefined && row.error_text !== filters.error_text) {
							return { updated: null, error: null };
						}
						if (lteUpdatedAt && Date.parse(row.updated_at) > Date.parse(lteUpdatedAt)) {
							return { updated: null, error: null };
						}
						const updated = { ...row, ...patch };
						rowsById.set(row.id, updated);
						return { updated, error: null };
					};
					const builder = {
						eq(/** @type {string} */ col, /** @type {any} */ val) {
							filters[col] = val;
							return builder;
						},
						lte(/** @type {string} */ col, /** @type {string} */ val) {
							if (col === 'updated_at') lteUpdatedAt = val;
							return builder;
						},
						select() {
							return {
								async maybeSingle() {
									const { updated, error } = executeUpdate();
									return { data: updated ? { id: updated.id } : null, error };
								}
							};
						},
						then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
							const { error } = executeUpdate();
							return Promise.resolve({ error }).then(onFulfilled, onRejected);
						}
					};
					return builder;
				}
			};
		}
	};

	const t0 = new Date('2026-12-02T18:00:00.000Z');
	const sharedJournal = new Map();

	// 1. Normal claim -> concurrent claim returns 'pending' -> immediate retry succeeds on transient sent write glitch
	const claim1 = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-alice',
		'alice@example.org',
		{ now: t0, reconciliationJournal: sharedJournal }
	);
	assert.deepEqual(claim1, { id: 'deliv-1', state: 'claimed' });

	const concurrentClaim = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-alice',
		'alice@example.org',
		{ now: new Date(t0.getTime() + 5_000), reconciliationJournal: sharedJournal }
	);
	assert.deepEqual(concurrentClaim, { id: 'deliv-1', state: 'pending' });

	remainingSentWriteFailures = 1;
	const finalizedAlice = await finalizeAcceptedVolunteerEmailDelivery(
		mockSupabase,
		{
			id: String(claim1.id),
			templateId: 'tpl-1',
			volunteerSignupId: 'signup-alice',
			recipientEmail: 'alice@example.org'
		},
		{ now: new Date(t0.getTime() + 2_000), reconciliationJournal: sharedJournal }
	);
	assert.equal(finalizedAlice.ok, true, 'immediate retry recovers single transient sent failure');
	assert.equal(sharedJournal.size, 0);

	const afterReloadClaim = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-alice',
		'alice@example.org',
		{ now: new Date(t0.getTime() + 60_000), reconciliationJournal: sharedJournal }
	);
	assert.deepEqual(afterReloadClaim, {
		id: 'deliv-1',
		state: 'sent',
		sentAt: '2026-12-02T18:00:02.000Z'
	});

	// 2. Provider accepts, BOTH finalization attempts fail -> row stays 'sending', then 20m later (>15m) reconciles before reclaiming
	const carolClaim = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-carol',
		'carol@example.org',
		{ now: t0, reconciliationJournal: sharedJournal }
	);
	assert.equal(carolClaim.state, 'claimed');
	remainingSentWriteFailures = 2;
	const carolFinalized = await finalizeAcceptedVolunteerEmailDelivery(
		mockSupabase,
		{
			id: String(carolClaim.id),
			templateId: 'tpl-1',
			volunteerSignupId: 'signup-carol',
			recipientEmail: 'carol@example.org'
		},
		{ now: new Date(t0.getTime() + 3_000), reconciliationJournal: sharedJournal }
	);
	assert.equal(carolFinalized.ok, false);
	assert.equal(rowsById.get(String(carolClaim.id))?.send_state, 'sending');
	assert.equal(sharedJournal.size, 1);

	const carolReconciledPastLease = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-carol',
		'carol@example.org',
		{
			now: new Date(t0.getTime() + 20 * 60 * 1000),
			reconciliationJournal: sharedJournal
		}
	);
	assert.deepEqual(carolReconciledPastLease, {
		id: String(carolClaim.id),
		state: 'sent',
		sentAt: '2026-12-02T18:00:03.000Z',
		reconciled: true
	});
	assert.equal(rowsById.get(String(carolClaim.id))?.send_state, 'sent');
	assert.equal(sharedJournal.size, 0);

	// 3. Provider accepts, finalization fails, and worker restarts (empty journal) -> past 15m fails closed ('ambiguous'), never reclaims
	const daveJournal = new Map();
	const daveClaim = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-dave',
		'dave@example.org',
		{ now: t0, reconciliationJournal: daveJournal }
	);
	assert.equal(daveClaim.state, 'claimed');
	remainingSentWriteFailures = 2;
	const daveFinalized = await finalizeAcceptedVolunteerEmailDelivery(
		mockSupabase,
		{
			id: String(daveClaim.id),
			templateId: 'tpl-1',
			volunteerSignupId: 'signup-dave',
			recipientEmail: 'dave@example.org'
		},
		{ now: new Date(t0.getTime() + 4_000), reconciliationJournal: daveJournal }
	);
	assert.equal(daveFinalized.ok, false);
	assert.equal(rowsById.get(String(daveClaim.id))?.send_state, 'sending');

	const restartedJournal = new Map();
	const daveBeforeExpiry = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-dave',
		'dave@example.org',
		{ now: new Date(t0.getTime() + 5 * 60 * 1000), reconciliationJournal: restartedJournal }
	);
	assert.deepEqual(daveBeforeExpiry, { id: String(daveClaim.id), state: 'pending' });

	const daveAfterExpiry = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-dave',
		'dave@example.org',
		{
			now: new Date(t0.getTime() + 16 * 60 * 1000),
			reconciliationJournal: restartedJournal
		}
	);
	assert.equal(daveAfterExpiry.id, String(daveClaim.id));
	assert.equal(daveAfterExpiry.state, 'ambiguous');
	assert.match(String(daveAfterExpiry.errorText ?? ''), /^ambiguous_delivery:/i);
	assert.equal(rowsById.get(String(daveClaim.id))?.send_state, 'failed');
	assert.match(
		String(rowsById.get(String(daveClaim.id))?.error_text ?? ''),
		/^ambiguous_delivery:/i
	);

	// Subsequent retry at +45m still fails closed ('ambiguous') without reclaiming
	const daveRetryLater = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-dave',
		'dave@example.org',
		{ now: new Date(t0.getTime() + 45 * 60 * 1000), reconciliationJournal: restartedJournal }
	);
	assert.equal(daveRetryLater.state, 'ambiguous');

	// 4. Confirmed pre-accept provider failure CAN be reclaimed on retry
	const bobClaim1 = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-bob',
		'bob@example.org',
		{ now: t0, reconciliationJournal: restartedJournal }
	);
	assert.equal(bobClaim1.state, 'claimed');
	await recordFailedVolunteerEmailDelivery(mockSupabase, String(bobClaim1.id), 'SES throttled', {
		now: t0
	});
	const bobReclaim = await claimVolunteerEmailDelivery(
		mockSupabase,
		'tpl-1',
		'signup-bob',
		'bob@example.org',
		{ now: new Date(t0.getTime() + 10_000), reconciliationJournal: restartedJournal }
	);
	assert.deepEqual(bobReclaim, { id: String(bobClaim1.id), state: 'claimed' });
});

test('manual (/api/v1/email) and cron (/api/cron/volunteer-emails) scheduled sends never duplicate emails after SES accepts and recording sent state fails (reconciling or failing closed after 15 minutes)', async () => {
	const eventId = '00000000-0000-4000-8000-000000000501';
	const oppId = '00000000-0000-4000-8000-000000000502';
	const shiftId = '00000000-0000-4000-8000-000000000503';
	const aliceSignupId = '00000000-0000-4000-8000-000000000601';
	const bobSignupId = '00000000-0000-4000-8000-000000000602';
	const tplManualReconcile = '00000000-0000-4000-8000-000000000701';
	const tplManualFailClosed = '00000000-0000-4000-8000-000000000702';
	const tplCronReconcile = '00000000-0000-4000-8000-000000000703';
	const tplCronFailClosed = '00000000-0000-4000-8000-000000000704';

	const baseNow = new Date('2026-12-02T18:00:00.000Z');
	const eventStartIso = '2026-12-02T19:00:00.000Z';
	const eventEndIso = '2026-12-02T22:00:00.000Z';

	const eventRow = {
		id: eventId,
		title: 'Tempe Sunset Ride',
		slug: 'tempe-sunset-ride',
		status: 'published',
		event_start: eventStartIso,
		event_end: eventEndIso,
		timezone: 'America/Phoenix',
		location_name: 'Tempe Beach Park',
		location_address: '80 W Rio Salado Pkwy',
		contact_email: 'host@3fp.org',
		contact_phone: '480-555-0199',
		host_group_id: null
	};

	const opportunityRows = [
		{
			id: oppId,
			event_id: eventId,
			title: 'Route Marshal',
			location_name: 'Tempe Beach Park',
			locationNotes: '',
			description: 'Keep riders safe',
			shifts: [
				{
					id: shiftId,
					starts_at: eventStartIso,
					ends_at: eventEndIso,
					timezone: 'America/Phoenix',
					location_name: 'North Arch',
					location_address: '80 W Rio Salado Pkwy',
					notes: ''
				}
			]
		}
	];

	const signupRows = [
		{
			id: aliceSignupId,
			event_id: eventId,
			volunteer_email: 'alice@example.org',
			volunteer_name: 'Alice Rider',
			volunteer_user_id: null
		},
		{
			id: bobSignupId,
			event_id: eventId,
			volunteer_email: 'bob@example.org',
			volunteer_name: 'Bob Sweeper',
			volunteer_user_id: null
		}
	];

	const assignmentRows = [
		{ id: 'asg-alice', signup_id: aliceSignupId, shift_id: shiftId, status: 'approved' },
		{ id: 'asg-bob', signup_id: bobSignupId, shift_id: shiftId, status: 'approved' }
	];

	/** @type {Map<string, any>} */
	const emailTemplatesById = new Map();
	/** @type {Map<string, any>} */
	const deliveriesById = new Map();
	/** @type {Map<string, string>} */
	const deliveryIdByKey = new Map();
	let deliverySeq = 0;
	let failDeliverySentWrites = false;

	const seedTemplate = (/** @type {string} */ id, /** @type {string} */ subject) => {
		emailTemplatesById.set(id, {
			id,
			event_id: eventId,
			email_type: 'reminder',
			subject,
			body: 'Please arrive 15 minutes early for briefing.',
			send_offset_minutes: 120,
			require_confirmation: false,
			last_sent_at: null,
			is_active: true
		});
	};
	seedTemplate(tplManualReconcile, 'Manual Reconcile Reminder');
	seedTemplate(tplManualFailClosed, 'Manual FailClosed Reminder');
	seedTemplate(tplCronReconcile, 'Cron Reconcile Reminder');
	seedTemplate(tplCronFailClosed, 'Cron FailClosed Reminder');

	let activeTemplateIds = new Set([tplManualReconcile]);

	const buildSupabaseMock = () => ({
		from(/** @type {string} */ table) {
			/** @type {Record<string, any>} */
			const eqFilters = {};
			/** @type {Record<string, any[]>} */
			const inFilters = {};
			/** @type {string | null} */
			let lteUpdatedAt = null;
			/** @type {any} */
			let pendingPatch = null;

			const matchesFilters = (/** @type {any} */ row) => {
				for (const [col, val] of Object.entries(eqFilters)) {
					if (row?.[col] !== val) return false;
				}
				for (const [col, vals] of Object.entries(inFilters)) {
					if (!vals.includes(row?.[col])) return false;
				}
				if (lteUpdatedAt && Date.parse(row?.updated_at) > Date.parse(lteUpdatedAt)) {
					return false;
				}
				return true;
			};

			const resolveRows = () => {
				if (table === 'volunteer_events') {
					return [eventRow].filter(matchesFilters);
				}
				if (table === 'volunteer_opportunities') {
					return opportunityRows.filter(matchesFilters);
				}
				if (table === 'volunteer_signups') {
					return signupRows.filter(matchesFilters);
				}
				if (table === 'volunteer_signup_shifts') {
					return assignmentRows.filter(matchesFilters);
				}
				if (table === 'profiles') {
					return [];
				}
				if (table === 'volunteer_event_emails') {
					return Array.from(emailTemplatesById.values())
						.filter((row) => activeTemplateIds.has(row.id) || eqFilters.id === row.id)
						.filter(matchesFilters)
						.map((row) => ({ ...row, event: { ...eventRow } }));
				}
				if (table === 'volunteer_event_email_deliveries') {
					return Array.from(deliveriesById.values())
						.filter(matchesFilters)
						.map((row) => ({ ...row }));
				}
				return [];
			};

			const applyMutation = () => {
				if (table === 'volunteer_event_email_deliveries') {
					if (pendingPatch?.send_state === 'sent' && failDeliverySentWrites) {
						return {
							updated: null,
							error: { message: 'Simulated DB write failure storing sent state' }
						};
					}
					const matched = Array.from(deliveriesById.values()).find(matchesFilters) ?? null;
					if (!matched) return { updated: null, error: null };
					const next = { ...matched, ...pendingPatch };
					deliveriesById.set(next.id, next);
					return { updated: next, error: null };
				}
				if (table === 'volunteer_event_emails') {
					const matched = emailTemplatesById.get(eqFilters.id);
					if (!matched) return { updated: null, error: null };
					const next = { ...matched, ...pendingPatch };
					emailTemplatesById.set(next.id, next);
					return { updated: next, error: null };
				}
				return { updated: null, error: null };
			};

			const query = {
				select() {
					return query;
				},
				eq(/** @type {string} */ col, /** @type {any} */ val) {
					eqFilters[col] = val;
					return query;
				},
				in(/** @type {string} */ col, /** @type {any[]} */ vals) {
					inFilters[col] = vals;
					return query;
				},
				lte(/** @type {string} */ col, /** @type {string} */ val) {
					if (col === 'updated_at') lteUpdatedAt = val;
					return query;
				},
				order() {
					return query;
				},
				limit() {
					return query;
				},
				insert(/** @type {any} */ payload) {
					return {
						select() {
							return {
								async maybeSingle() {
									assert.equal(table, 'volunteer_event_email_deliveries');
									const key = `${payload.template_id}:${payload.volunteer_signup_id}`;
									if (deliveryIdByKey.has(key)) {
										return { data: null, error: { code: '23505', message: 'duplicate key' } };
									}
									const id = `00000000-0000-4000-8000-${String(++deliverySeq).padStart(12, '0')}`;
									const row = { id, sent_at: null, error_text: null, ...payload };
									deliveriesById.set(id, row);
									deliveryIdByKey.set(key, id);
									return { data: { id }, error: null };
								}
							};
						}
					};
				},
				update(/** @type {any} */ patch) {
					pendingPatch = patch;
					return {
						eq(/** @type {string} */ col, /** @type {any} */ val) {
							eqFilters[col] = val;
							return this;
						},
						lte(/** @type {string} */ col, /** @type {string} */ val) {
							if (col === 'updated_at') lteUpdatedAt = val;
							return this;
						},
						select() {
							return {
								async maybeSingle() {
									const { updated, error } = applyMutation();
									return { data: updated ? { id: updated.id } : null, error };
								}
							};
						},
						then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
							const { error } = applyMutation();
							return Promise.resolve({ error }).then(onFulfilled, onRejected);
						}
					};
				},
				async maybeSingle() {
					const rows = resolveRows();
					return { data: rows[0] ?? null, error: null };
				},
				then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
					const rows = resolveRows();
					return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
				}
			};
			return query;
		}
	});

	const supabaseMock = buildSupabaseMock();
	const prevRequestSupabase = globalThis.__volunteerManageApiHarness.requestSupabase;
	const prevServiceSupabase = globalThis.__volunteerManageApiHarness.serviceSupabase;
	const prevSesSend = globalThis.__volunteerManageApiHarness.sesSend;

	/** @type {Array<{ to: string[], subject: string, tags: any[] }>} */
	const sesCommands = [];
	let currentNow = baseNow;
	/** @type {Map<string, any>} */
	let currentJournal = new Map();

	const invokeEmailRouteFetch = /** @type {typeof fetch} */ (
		async (input, init) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			assert.equal(url, '/api/v1/email');
			const req = new Request(`https://3fp.org${url}`, init);
			return postEmailApi(
				/** @type {any} */ ({
					request: req,
					cookies: { get: () => 'session-cookie' },
					getClientAddress: () => '127.0.0.1',
					locals: {
						now: currentNow,
						volunteerDeliveryJournal: currentJournal
					}
				})
			);
		}
	);

	const runManualBroadcast = async (
		/** @type {string} */ templateId,
		/** @type {{ failTemplateHistoryWrite?: boolean }} */ opts = {}
	) => {
		const tpl = emailTemplatesById.get(templateId);
		return deliverVolunteerBroadcastEmail({
			emailId: templateId,
			subject: tpl.subject,
			body: tpl.body,
			targetStatuses: ['approved', 'checked_in'],
			volunteers: [
				{
					id: aliceSignupId,
					signupId: aliceSignupId,
					name: 'Alice Rider',
					email: 'alice@example.org',
					status: 'approved',
					assignments: [{ id: 'asg-alice', shiftId, status: 'approved' }]
				}
			],
			event: { id: eventId, title: eventRow.title },
			getEmails: () => [emailTemplatesById.get(templateId)],
			deliveryStorage: null, // Simulate fresh reload / another tab with empty sessionStorage
			createMergeContextFn: ({ volunteer, eventDetails }) => ({
				volunteerName: volunteer.name,
				eventTitle: eventDetails.title
			}),
			renderSubjectFn: (s) => s,
			renderEmailBodyFn: (b, ctx) => ({
				html: `<p>${ctx.volunteerName}: ${b}</p>`,
				text: `${ctx.volunteerName}: ${b}`
			}),
			sendEmailFn: (payload) => sendClientEmail(payload, { fetch: invokeEmailRouteFetch }),
			updateVolunteerEventEmailFn: async (id, patch) => {
				if (opts.failTemplateHistoryWrite) {
					throw new Error('Simulated failure updating volunteer_event_emails.last_sent_at');
				}
				const existing = emailTemplatesById.get(id);
				const updated = { ...existing, ...patch };
				emailTemplatesById.set(id, updated);
				return { data: updated };
			},
			nowFn: () => currentNow.toISOString()
		});
	};

	const runCronTick = async () => {
		const req = new Request('https://3fp.org/api/cron/volunteer-emails', {
			method: 'POST',
			headers: { 'x-cron-secret': 'test-cron-secret' }
		});
		const response = await postVolunteerEmailsCron(
			/** @type {any} */ ({
				request: req,
				fetch: invokeEmailRouteFetch,
				locals: {
					now: currentNow,
					volunteerDeliveryJournal: currentJournal
				}
			})
		);
		return {
			status: response.status,
			body: await response.json()
		};
	};

	try {
		globalThis.__volunteerManageApiHarness.requestSupabase = supabaseMock;
		globalThis.__volunteerManageApiHarness.serviceSupabase = supabaseMock;
		globalThis.__volunteerManageApiHarness.sesSend = async (/** @type {any} */ command) => {
			sesCommands.push({
				to: command.input?.Destination?.ToAddresses ?? [],
				subject: command.input?.Content?.Simple?.Subject?.Data ?? '',
				tags: command.input?.EmailTags ?? []
			});
			return { MessageId: `ses-msg-${sesCommands.length}` };
		};

		// =========================================================================
		// A. Manual send: SES accepts, per-recipient sent write fails + last_sent_at fails,
		//    reconciled 20 minutes later in another tab without resending
		// =========================================================================
		activeTemplateIds = new Set([tplManualReconcile]);
		signupRows.length = 1; // Alice only for isolated recipient assertion
		currentNow = baseNow;
		currentJournal = new Map();
		failDeliverySentWrites = true;

		const manualFirst = await runManualBroadcast(tplManualReconcile, {
			failTemplateHistoryWrite: true
		});
		assert.equal(manualFirst.sentCount, 1);
		assert.equal(manualFirst.historyRecorded, false);
		assert.equal(sesCommands.length, 1, 'SES accepted Alice once on initial manual send');
		const manualReconcileDeliveryId = deliveryIdByKey.get(`${tplManualReconcile}:${aliceSignupId}`);
		assert.equal(
			deliveriesById.get(String(manualReconcileDeliveryId))?.send_state,
			'sending',
			'per-recipient row remained sending when sent-state DB write failed'
		);

		// 20 minutes later (> 15m stale window), DB recovers, organizer retries in another tab
		failDeliverySentWrites = false;
		currentNow = new Date(baseNow.getTime() + 20 * 60 * 1000);
		const manualSecondTabRetry = await runManualBroadcast(tplManualReconcile);
		assert.equal(manualSecondTabRetry.sentCount, 0);
		assert.equal(manualSecondTabRetry.skippedAlreadyDeliveredCount, 1);
		assert.equal(manualSecondTabRetry.reconciledExistingDelivery, true);
		assert.equal(sesCommands.length, 1, 'reconciled before reclaiming: zero duplicate SES sends');
		assert.equal(deliveriesById.get(String(manualReconcileDeliveryId))?.send_state, 'sent');
		assert.ok(emailTemplatesById.get(tplManualReconcile)?.last_sent_at);

		// =========================================================================
		// B. Manual send: SES accepts, per-recipient sent write fails, server restarts (empty journal),
		//    20 minutes later fails closed in another tab AND on cron without resending
		// =========================================================================
		activeTemplateIds = new Set([tplManualFailClosed]);
		currentNow = baseNow;
		currentJournal = new Map();
		failDeliverySentWrites = true;

		await runManualBroadcast(tplManualFailClosed, { failTemplateHistoryWrite: true });
		assert.equal(sesCommands.length, 2, 'SES accepted Alice once for tplManualFailClosed');
		const manualFailClosedDeliveryId = deliveryIdByKey.get(
			`${tplManualFailClosed}:${aliceSignupId}`
		);
		assert.equal(deliveriesById.get(String(manualFailClosedDeliveryId))?.send_state, 'sending');

		// Simulate server restart (empty journal) + DB write recovery + 20m elapsed (> 15m lease)
		failDeliverySentWrites = false;
		currentJournal = new Map();
		currentNow = new Date(baseNow.getTime() + 20 * 60 * 1000);

		await assert.rejects(
			() => runManualBroadcast(tplManualFailClosed),
			(/** @type {any} */ err) => {
				assert.equal(err.code, 'DELIVERY_OUTCOME_AMBIGUOUS');
				assert.equal(err.status, 409);
				assert.equal(err.sentCount, 0);
				return /could not be confirmed/i.test(err.message);
			}
		);
		assert.equal(sesCommands.length, 2, 'manual retry in another tab after 20m did NOT resend');
		assert.equal(deliveriesById.get(String(manualFailClosedDeliveryId))?.send_state, 'failed');
		assert.match(
			String(deliveriesById.get(String(manualFailClosedDeliveryId))?.error_text ?? ''),
			/^ambiguous_delivery:/i
		);

		// Subsequent cron run at +35m also sees fail-closed ambiguous row and skips resending
		currentNow = new Date(baseNow.getTime() + 35 * 60 * 1000);
		const cronAfterManualAmbiguous = await runCronTick();
		assert.equal(cronAfterManualAmbiguous.status, 502);
		assert.equal(cronAfterManualAmbiguous.body.results[0].sent, 0);
		assert.equal(
			cronAfterManualAmbiguous.body.results[0].errors[0].code,
			'DELIVERY_OUTCOME_AMBIGUOUS'
		);
		assert.equal(sesCommands.length, 2, 'cron tick after fail-closed manual send did NOT resend');

		// =========================================================================
		// C. Cron send: SES accepts, per-recipient sent write fails, reconciled 20 minutes later
		//    without resending and completing template last_sent_at
		// =========================================================================
		activeTemplateIds = new Set([tplCronReconcile]);
		currentNow = baseNow;
		currentJournal = new Map();
		failDeliverySentWrites = true;

		const cronFirst = await runCronTick();
		assert.equal(cronFirst.status, 502);
		assert.equal(cronFirst.body.results[0].sent, 1);
		assert.equal(sesCommands.length, 3, 'SES accepted Alice once on initial cron send');
		const cronReconcileDeliveryId = deliveryIdByKey.get(`${tplCronReconcile}:${aliceSignupId}`);
		assert.equal(deliveriesById.get(String(cronReconcileDeliveryId))?.send_state, 'sending');
		assert.equal(emailTemplatesById.get(tplCronReconcile)?.last_sent_at, null);

		// 20 minutes later (> 15m lease), DB recovers, next cron run reconciles to 'sent' without resending
		failDeliverySentWrites = false;
		currentNow = new Date(baseNow.getTime() + 20 * 60 * 1000);
		const cronReconciled = await runCronTick();
		assert.equal(cronReconciled.status, 200);
		assert.equal(cronReconciled.body.results[0].sent, 0);
		assert.equal(cronReconciled.body.results[0].errors.length, 0);
		assert.equal(sesCommands.length, 3, 'cron retry reconciled without repeating SES send');
		assert.equal(deliveriesById.get(String(cronReconcileDeliveryId))?.send_state, 'sent');
		assert.equal(
			emailTemplatesById.get(tplCronReconcile)?.last_sent_at,
			currentNow.toISOString(),
			'cron marked template last_sent_at once reconciled'
		);

		// =========================================================================
		// D. Cron send: SES accepts, per-recipient sent write fails, worker restarts (empty journal),
		//    20 minutes later fails closed across both cron and manual tab retries
		// =========================================================================
		activeTemplateIds = new Set([tplCronFailClosed]);
		signupRows.push({
			id: bobSignupId,
			event_id: eventId,
			volunteer_email: 'bob@example.org',
			volunteer_name: 'Bob Sweeper',
			volunteer_user_id: null
		});
		// Initially only Alice is approved when cron runs at t0; Bob becomes approved before +20m
		assignmentRows[1].status = 'pending';
		currentNow = baseNow;
		currentJournal = new Map();
		failDeliverySentWrites = true;

		const cronFailClosedFirst = await runCronTick();
		assert.equal(cronFailClosedFirst.status, 502);
		assert.equal(cronFailClosedFirst.body.results[0].sent, 1);
		assert.equal(sesCommands.length, 4, 'SES accepted Alice once on initial cron send');
		const cronFailClosedDeliveryId = deliveryIdByKey.get(`${tplCronFailClosed}:${aliceSignupId}`);
		assert.equal(deliveriesById.get(String(cronFailClosedDeliveryId))?.send_state, 'sending');

		// Worker restarts (empty journal), Bob is approved, 20m elapses (> 15m lease):
		// Alice fails closed (0 duplicate sends) while Bob receives the email once!
		failDeliverySentWrites = false;
		currentJournal = new Map();
		assignmentRows[1].status = 'approved';
		currentNow = new Date(baseNow.getTime() + 20 * 60 * 1000);

		const cronFailClosedSecond = await runCronTick();
		assert.equal(cronFailClosedSecond.status, 502);
		assert.equal(cronFailClosedSecond.body.results[0].sent, 1, 'only newly approved Bob was sent');
		assert.deepEqual(sesCommands[4].to, ['bob@example.org']);
		assert.equal(sesCommands.length, 5, 'Alice was NOT sent a duplicate email');
		assert.equal(deliveriesById.get(String(cronFailClosedDeliveryId))?.send_state, 'failed');
		assert.match(
			String(deliveriesById.get(String(cronFailClosedDeliveryId))?.error_text ?? ''),
			/^ambiguous_delivery:/i
		);

		// Manual send in another tab at +30m also fails closed on Alice without resending
		currentNow = new Date(baseNow.getTime() + 30 * 60 * 1000);
		await assert.rejects(
			() => runManualBroadcast(tplCronFailClosed),
			(/** @type {any} */ err) => {
				assert.equal(err.code, 'DELIVERY_OUTCOME_AMBIGUOUS');
				assert.equal(err.status, 409);
				return true;
			}
		);
		assert.equal(sesCommands.length, 5, 'manual retry after fail-closed cron send did NOT resend');
	} finally {
		globalThis.__volunteerManageApiHarness.requestSupabase = prevRequestSupabase;
		globalThis.__volunteerManageApiHarness.serviceSupabase = prevServiceSupabase;
		globalThis.__volunteerManageApiHarness.sesSend = prevSesSend;
	}
});

test('volunteer-signup-shifts PUT and DELETE fail closed with HTTP 400 on 42703 and PGRST204 without retrying or mutating a newer revision', async () => {
	const apiFetch = createApiV1Fetch();
	const prevRequestSupabase = globalThis.__volunteerManageApiHarness.requestSupabase;

	const errorCases = [
		{
			label: 'PostgreSQL 42703 undefined column',
			error: {
				code: '42703',
				message: 'column volunteer_signup_shifts.revision does not exist'
			}
		},
		{
			label: 'PostgREST PGRST204 schema cache miss',
			error: {
				code: 'PGRST204',
				message:
					"Could not find the 'revision' column of 'volunteer_signup_shifts' in the schema cache"
			}
		}
	];

	try {
		for (const { label, error: simulatedError } of errorCases) {
			const rowId = 'asgn-fail-closed-1';
			/** @type {Map<string, Record<string, any>>} */
			const rows = new Map([
				[
					rowId,
					{
						id: rowId,
						signup_id: 'signup-fc-1',
						shift_id: 'shift-1',
						status: 'approved',
						revision: 3
					}
				]
			]);
			let updateQueries = 0;
			let deleteQueries = 0;

			/**
			 * @param {Record<string, any>} row
			 * @param {Array<{ op: string, col: string, val: any }>} filters
			 */
			const matchesFilters = (row, filters) =>
				filters.every((filter) => {
					const actual = row?.[filter.col];
					if (filter.op === 'is') {
						return actual === null || actual === undefined;
					}
					return actual !== null && actual !== undefined && String(actual) === String(filter.val);
				});

			globalThis.__volunteerManageApiHarness.requestSupabase = {
				/** @param {string} tableName */
				from(tableName) {
					assert.equal(tableName, 'volunteer_signup_shifts');
					return {
						/** @param {Record<string, any>} patch */
						update(patch) {
							/** @type {Array<{ op: string, col: string, val: any }>} */
							const filters = [];
							const builder = {
								/**
								 * @param {string} col
								 * @param {any} val
								 */
								eq(col, val) {
									filters.push({ op: 'eq', col, val });
									return builder;
								},
								/**
								 * @param {string} col
								 * @param {any} val
								 */
								is(col, val) {
									filters.push({ op: 'is', col, val });
									return builder;
								},
								async select() {
									updateQueries += 1;
									if (filters.some((filter) => filter.col === 'revision')) {
										return { data: null, error: simulatedError };
									}
									// If a fallback retry stripped `revision`, it would match and overwrite the rev 3 row.
									/** @type {Record<string, any>[]} */
									const updated = [];
									for (const [id, current] of rows.entries()) {
										if (matchesFilters(current, filters)) {
											const next = { ...current, ...patch, revision: current.revision + 1 };
											rows.set(id, next);
											updated.push({ ...next });
										}
									}
									return { data: updated, error: null };
								}
							};
							return builder;
						},
						delete() {
							/** @type {Array<{ op: string, col: string, val: any }>} */
							const filters = [];
							const builder = {
								/**
								 * @param {string} col
								 * @param {any} val
								 */
								eq(col, val) {
									filters.push({ op: 'eq', col, val });
									return builder;
								},
								/**
								 * @param {string} col
								 * @param {any} val
								 */
								is(col, val) {
									filters.push({ op: 'is', col, val });
									return builder;
								},
								async select() {
									deleteQueries += 1;
									if (filters.some((filter) => filter.col === 'revision')) {
										return { data: null, error: simulatedError };
									}
									// If a fallback retry stripped `revision`, it would match and delete the rev 3 row.
									/** @type {Record<string, any>[]} */
									const deleted = [];
									for (const [id, current] of [...rows.entries()]) {
										if (matchesFilters(current, filters)) {
											rows.delete(id);
											deleted.push({ ...current });
										}
									}
									return { data: deleted, error: null };
								}
							};
							return builder;
						}
					};
				}
			};

			const putResponse = await apiFetch(
				`/api/v1/volunteer-signup-shifts/${rowId}?revision=eq.1&status=eq.approved&shift_id=eq.shift-1`,
				{
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ status: 'waitlisted' })
				}
			);
			assert.equal(putResponse.status, 400, `${label}: PUT must fail closed with HTTP 400`);
			assert.deepEqual(await putResponse.json(), { error: 'Unable to complete request.' });
			assert.equal(
				updateQueries,
				1,
				`${label}: PUT must not issue a second query without revision`
			);
			assert.deepEqual(
				rows.get(rowId),
				{
					id: rowId,
					signup_id: 'signup-fc-1',
					shift_id: 'shift-1',
					status: 'approved',
					revision: 3
				},
				`${label}: stale revision=eq.1 PUT must never overwrite revision 3 row`
			);

			const deleteResponse = await apiFetch(
				`/api/v1/volunteer-signup-shifts/${rowId}?revision=eq.1&status=eq.approved&shift_id=eq.shift-1`,
				{
					method: 'DELETE'
				}
			);
			assert.equal(deleteResponse.status, 400, `${label}: DELETE must fail closed with HTTP 400`);
			assert.deepEqual(await deleteResponse.json(), { error: 'Unable to complete request.' });
			assert.equal(
				deleteQueries,
				1,
				`${label}: DELETE must not issue a second query without revision`
			);
			assert.deepEqual(
				rows.get(rowId),
				{
					id: rowId,
					signup_id: 'signup-fc-1',
					shift_id: 'shift-1',
					status: 'approved',
					revision: 3
				},
				`${label}: stale revision=eq.1 DELETE must never delete revision 3 row`
			);
		}
	} finally {
		globalThis.__volunteerManageApiHarness.requestSupabase = prevRequestSupabase;
	}
});

test('manual volunteer form helpers preserve manually typed contact fields across email edits and clear only untouched profile fields', () => {
	const initialForm = {
		email: '',
		name: '',
		phone: '',
		emergencyContactName: '',
		emergencyContactPhone: '',
		shiftActivityId: 'opp-1',
		shiftId: 'shift-1',
		status: 'approved'
	};
	let form = initialForm;
	let sources = createAddVolunteerContactSources();

	// 1. Typing name, phone, and emergency contact before email marks them manual
	({ form, sources } = updateAddVolunteerContactField(form, sources, 'name', 'Alex Rivera'));
	({ form, sources } = updateAddVolunteerContactField(form, sources, 'phone', '(602) 555-0142'));
	({ form, sources } = updateAddVolunteerContactField(
		form,
		sources,
		'emergencyContactName',
		'Sam Rivera'
	));
	({ form, sources } = updateAddVolunteerContactField(
		form,
		sources,
		'emergencyContactPhone',
		'(602) 555-0199'
	));

	// 2. Typing and fixing typos in email preserves all manually typed fields
	for (const draftEmail of ['a', 'alex@exmple.com', 'alex@example.com', '']) {
		const next = applyEmailInputToAddVolunteerForm(form, sources, null, draftEmail);
		form = next.form;
		sources = next.sources;
		assert.equal(form.name, 'Alex Rivera');
		assert.equal(form.phone, '(602) 555-0142');
		assert.equal(form.emergencyContactName, 'Sam Rivera');
		assert.equal(form.emergencyContactPhone, '(602) 555-0199');
		assert.equal(form.shiftActivityId, 'opp-1');
		assert.equal(form.shiftId, 'shift-1');
		assert.equal(form.status, 'approved');
	}

	// 3. Applying a profile fills only blank fields and preserves manually typed fields
	let partialForm = { ...initialForm };
	let partialSources = createAddVolunteerContactSources();
	({ form: partialForm, sources: partialSources } = updateAddVolunteerContactField(
		partialForm,
		partialSources,
		'name',
		'Typed Name'
	));

	const matchedProfile = {
		email: 'jane@example.org',
		name: 'Jane Profile',
		phone: '(480) 555-0111',
		emergencyContactName: 'Morgan Profile',
		emergencyContactPhone: '(480) 555-0122'
	};

	({ form: partialForm, sources: partialSources } = applyProfileToAddVolunteerForm(
		partialForm,
		partialSources,
		matchedProfile
	));
	assert.equal(partialForm.email, 'jane@example.org');
	assert.equal(partialForm.name, 'Typed Name', 'Manual name must not be silently overwritten');
	assert.equal(partialForm.phone, '(480) 555-0111', 'Blank phone should populate from profile');
	assert.equal(
		partialForm.emergencyContactName,
		'Morgan Profile',
		'Blank emergency contact name should populate from profile'
	);
	assert.equal(
		partialForm.emergencyContactPhone,
		'(480) 555-0122',
		'Blank emergency contact phone should populate from profile'
	);
	assert.equal(
		hasManualProfileFieldConflicts(partialForm, partialSources, matchedProfile),
		true,
		'Should detect conflict between manually typed name and profile name'
	);

	// 4. Changing email away from selectedProfile clears only untouched profile fields
	const switched = applyEmailInputToAddVolunteerForm(
		partialForm,
		partialSources,
		matchedProfile,
		'different@example.org'
	);
	assert.equal(switched.matchedSelectedProfile, false);
	assert.equal(switched.selectedProfile, null);
	assert.equal(switched.form.name, 'Typed Name', 'Manual name must survive switching profiles');
	assert.equal(switched.form.phone, '', 'Untouched profile phone must clear');
	assert.equal(
		switched.form.emergencyContactName,
		'',
		'Untouched profile emergency name must clear'
	);
	assert.equal(
		switched.form.emergencyContactPhone,
		'',
		'Untouched profile emergency phone must clear'
	);
	assert.deepEqual(switched.sources, {
		name: 'manual',
		phone: 'empty',
		emergencyContactName: 'empty',
		emergencyContactPhone: 'empty'
	});

	// 5. Explicit overwrite replaces manual fields and marks them profile-sourced
	({ form: partialForm, sources: partialSources } = applyProfileToAddVolunteerForm(
		switched.form,
		switched.sources,
		matchedProfile,
		{ overwriteManual: true }
	));
	assert.equal(partialForm.name, 'Jane Profile');
	assert.equal(partialForm.phone, '(480) 555-0111');
	assert.equal(hasManualProfileFieldConflicts(partialForm, partialSources, matchedProfile), false);

	// 6. Editing one profile-populated field marks only that field manual before switching away
	({ form: partialForm, sources: partialSources } = updateAddVolunteerContactField(
		partialForm,
		partialSources,
		'phone',
		'(480) 555-9999'
	));
	const switchedAgain = applyEmailInputToAddVolunteerForm(
		partialForm,
		partialSources,
		matchedProfile,
		'another@example.org'
	);
	assert.equal(switchedAgain.form.name, '', 'Unedited profile name should clear');
	assert.equal(switchedAgain.form.phone, '(480) 555-9999', 'Manually edited phone must stay');
	assert.equal(switchedAgain.form.emergencyContactName, '');
	assert.equal(switchedAgain.form.emergencyContactPhone, '');
});
